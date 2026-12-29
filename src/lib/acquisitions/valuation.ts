/**
 * AssetValuationEngine: DCF value of a store and the "undervalued asset" screen.
 * Pure and deterministic. Every figure comes from the store's own data or from
 * the assumptions below, and the assumptions are stored with each valuation.
 */
import type { AssetFacts, Assumptions, Criterion, Range, ValuationResult } from "./types";

export const ENGINE_VERSION = "dcf-1";

const YEARS = 5;
const DAY_MS = 86_400_000;

/**
 * Hryvnia discount rate, checked 2026-12-29:
 *   16.5%  NBU key rate since 2026-10-30, used as the risk-free proxy
 * + 19.77% equity risk premium for Ukraine (Damodaran, January 2026)
 * ≈ 36%. Update when either source changes; an admin can also override it per run.
 * Other currencies have no default on purpose: the admin must enter a rate.
 */
const DEFAULT_DISCOUNT_RATE: Record<string, number> = { UAH: 0.36 };

const ASSUMPTIONS = {
  /** NBU inflation target: long-run growth of prices only, not of volume. */
  terminal_growth: 0.05,
  cost_inflation: 0.05,
  /** Ukraine's basic corporate profit tax. */
  tax_rate: 0.18,
  /** Stock and receivables tied up per unit of extra revenue. */
  working_capital_ratio: 0.1,
  /** Low and high cases: growth and discount rate moved by this much. */
  growth_spread: 0.1,
  rate_spread: 0.05,
};

/** Share of lost traffic won back, and of lapsed customers who order again, in 60 days. */
const TRAFFIC_RECOVERY: Range = { low: 0.25, base: 0.5, high: 1 };
const LAPSED_RETURN: Range = { low: 0.01, base: 0.03, high: 0.05 };

export const THRESHOLDS = {
  retention: 0.35,
  /** Weak marketing: fewer than this share of reachable customers contacted in 90 days. */
  marketing: 0.2,
  /** Falling traffic: sessions changed by this much or worse. */
  traffic: -0.1,
  uplift: 2,
};
const MIN_COHORT = 30;
const MIN_SESSIONS = 300;
const MIN_COST_COVERAGE = 0.8;
/** Above this, sessions clearly do not cover all sales channels. */
const MAX_PLAUSIBLE_CONVERSION = 0.1;

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function mapRange(r: Range, f: (x: number) => number): Range {
  return { low: f(r.low), base: f(r.base), high: f(r.high) };
}

type DcfInput = {
  revenue: number;
  /** Gross margin minus advertising, as a share of revenue. */
  contribution: number;
  fixedCosts: number;
  growth: number;
  a: Assumptions;
};

/** Enterprise value, year-end discounting, Gordon terminal value. */
export function dcf({ revenue, contribution, fixedCosts, growth, a }: DcfInput): number {
  let rev = revenue;
  let value = 0;
  let after = 0;
  for (let t = 1; t <= YEARS; t++) {
    // Growth fades in a straight line to the long-run rate.
    const g = growth + ((a.terminal_growth - growth) * (t - 1)) / (YEARS - 1);
    const next = rev * (1 + g);
    const profit = next * contribution - fixedCosts * (1 + a.cost_inflation) ** t;
    after = profit - Math.max(0, profit) * a.tax_rate;
    value += (after - (next - rev) * a.working_capital_ratio) / (1 + a.discount_rate) ** t;
    rev = next;
  }
  const steady =
    after * (1 + a.terminal_growth) - rev * a.terminal_growth * a.working_capital_ratio;
  const terminal = Math.max(0, steady) / (a.discount_rate - a.terminal_growth);
  return value + terminal / (1 + a.discount_rate) ** YEARS;
}

function screen(facts: AssetFacts, multiple: number | null): Criterion[] {
  const retention =
    facts.retention_cohort >= MIN_COHORT ? facts.retention_returned / facts.retention_cohort : null;
  const contacted =
    facts.reachable_customers >= MIN_COHORT
      ? facts.contacted_90d / facts.reachable_customers
      : null;
  const traffic = trafficChange(facts);
  return [
    {
      key: "retention",
      value: retention,
      threshold: THRESHOLDS.retention,
      passed: retention === null ? null : retention > THRESHOLDS.retention,
    },
    {
      key: "marketing",
      value: contacted,
      threshold: THRESHOLDS.marketing,
      passed: contacted === null ? null : contacted < THRESHOLDS.marketing,
    },
    {
      key: "traffic",
      value: traffic,
      threshold: THRESHOLDS.traffic,
      passed: traffic === null ? null : traffic <= THRESHOLDS.traffic,
    },
    {
      key: "uplift",
      value: multiple,
      threshold: THRESHOLDS.uplift,
      passed: multiple === null ? null : multiple >= THRESHOLDS.uplift,
    },
  ];
}

/** null when visits were not tracked for the whole 180 days: a new counter is not growth. */
function trafficChange(f: AssetFacts): number | null {
  if (!f.traffic_since || f.sessions_prior_90d < MIN_SESSIONS) return null;
  if (Date.parse(f.traffic_since) > Date.parse(f.as_of) - 180 * DAY_MS) return null;
  return f.sessions_recent_90d / f.sessions_prior_90d - 1;
}

export function valueAsset(
  facts: AssetFacts,
  opts: { discountRate?: number } = {},
): ValuationResult {
  const last = facts.months.slice(12);
  const revenue = sum(last.map((m) => m.revenue_cents));
  const orders = sum(last.map((m) => m.orders));
  const rate = opts.discountRate ?? DEFAULT_DISCOUNT_RATE[facts.currency];

  const gaps: ValuationResult["gaps"] = [];
  const firstOrder = facts.first_order_at ? Date.parse(facts.first_order_at) : null;
  const startOf = (i: number) => Date.parse(`${facts.months[i].month}-01T00:00:00Z`);
  // A shop's first month is rarely full, so one month of slack.
  const covers = (i: number) => firstOrder !== null && firstOrder < startOf(i) + 31 * DAY_MS;
  if (revenue <= 0 || orders === 0) gaps.push("no_sales");
  else if (!covers(12)) gaps.push("history_under_12_months");
  if (orders < facts.orders_12m_all_currencies * 0.95) gaps.push("mixed_currencies");
  if (
    revenue > 0 &&
    (facts.costed_net_cents <= 0 ||
      facts.costed_net_cents < facts.item_net_cents * MIN_COST_COVERAGE ||
      // Orders without line items hide their cost as well.
      facts.item_net_cents < revenue * MIN_COST_COVERAGE)
  ) {
    gaps.push("product_costs_missing");
  }
  if (rate === undefined || rate <= ASSUMPTIONS.terminal_growth + ASSUMPTIONS.rate_spread) {
    gaps.push("discount_rate_missing");
  }

  if (gaps.length > 0 || rate === undefined) {
    return {
      status: "insufficient_data",
      gaps,
      assumptions: null,
      metrics: null,
      enterprise_cents: null,
      equity_cents: null,
      uplift: null,
      criteria: screen(facts, null),
      is_candidate: false,
    };
  }

  const a: Assumptions = { ...ASSUMPTIONS, discount_rate: rate };
  const margin = 1 - facts.costed_cost_cents / facts.costed_net_cents;
  const recorded = facts.recorded_ad_spend_months >= 12 ? facts.recorded_ad_spend_12m_cents : null;
  const adSpend = recorded ?? facts.declared_ad_spend_monthly_cents * 12;
  const fixedCosts = facts.declared_fixed_costs_monthly_cents * 12;
  const contribution = margin - adSpend / revenue;
  const profit = revenue * contribution - fixedCosts;

  // The same six months a year apart, so the season does not look like a trend.
  const halfNow = sum(facts.months.slice(18).map((m) => m.revenue_cents));
  const halfAgo = sum(facts.months.slice(6, 12).map((m) => m.revenue_cents));
  const growthKnown = covers(6) && halfAgo > 0;
  const growth = growthKnown ? clamp(halfNow / halfAgo - 1, -0.5, 0.3) : 0;

  const run = (dg: number, dr: number) =>
    dcf({
      revenue,
      contribution,
      fixedCosts,
      growth: growth + dg,
      a: { ...a, discount_rate: rate + dr },
    });
  const [low, base, high] = [
    run(-a.growth_spread, a.rate_spread),
    run(0, 0),
    run(a.growth_spread, -a.rate_spread),
  ].map(Math.round);
  // Growth destroys value in a store that loses money on each sale, so order the cases.
  const enterprise: Range = {
    low: Math.min(low, base, high),
    base,
    high: Math.max(low, base, high),
  };
  const equity = mapRange(enterprise, (x) => Math.max(0, x - facts.declared_net_debt_cents));

  // What improves in 60 days, from the store's own traffic, conversion and basket.
  const profit60 = (profit * 60) / 365;
  const basket = revenue / orders;
  const conversion =
    facts.sessions_recent_90d > 0 ? facts.orders_recent_90d / facts.sessions_recent_90d : null;
  const change = trafficChange(facts);
  const trafficCounted =
    change !== null && conversion !== null && conversion <= MAX_PLAUSIBLE_CONVERSION;
  const lostSessions = trafficCounted
    ? (Math.max(0, facts.sessions_prior_90d - facts.sessions_recent_90d) * 60) / 90
    : 0;
  const gainFor = (k: keyof Range) =>
    Math.round(
      lostSessions * (conversion ?? 0) * basket * Math.max(0, contribution) * TRAFFIC_RECOVERY[k] +
        facts.lapsed_reachable * LAPSED_RETURN[k] * basket * Math.max(0, margin),
    );
  const gain: Range = { low: gainFor("low"), base: gainFor("base"), high: gainFor("high") };
  // A multiple of a loss means nothing.
  const multiple = profit60 > 0 ? mapRange(gain, (g) => 1 + g / profit60) : null;

  const criteria = screen(facts, multiple?.base ?? null);
  return {
    status: "ok",
    gaps: [],
    assumptions: a,
    metrics: {
      revenue_12m_cents: revenue,
      gross_margin: margin,
      ad_ratio: adSpend / revenue,
      ad_spend_source: recorded === null ? "declared" : "recorded",
      profit_12m_cents: Math.round(profit),
      growth,
      growth_known: growthKnown,
    },
    enterprise_cents: enterprise,
    equity_cents: equity,
    uplift: {
      profit_60d_cents: Math.round(profit60),
      gain_60d_cents: gain,
      multiple,
      traffic_counted: trafficCounted,
    },
    criteria,
    is_candidate: criteria.every((c) => c.passed === true),
  };
}
