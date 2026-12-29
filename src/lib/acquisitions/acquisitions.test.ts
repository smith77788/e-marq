import { describe, expect, it } from "vitest";
import { parseMoneyToCents } from "./labels";
import { buildTermSheet, buyoutPriceCents } from "./termSheet";
import { assetFactsSchema, valuationResultSchema, type AssetFacts } from "./types";
import { dcf, valueAsset } from "./valuation";

const months = Array.from({ length: 24 }, (_, i) => ({
  month: `${2025 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`,
  revenue_cents: 10_000_000,
  orders: 100,
}));

/** Loyal customers, no messages, traffic down by half, thin profit: a candidate. */
const facts = (over: Partial<AssetFacts> = {}): AssetFacts =>
  assetFactsSchema.parse({
    as_of: "2027-01-01T00:00:00Z",
    currency: "UAH",
    months,
    first_order_at: "2025-01-05T00:00:00Z",
    orders_12m_all_currencies: 1200,
    item_net_cents: 120_000_000,
    costed_net_cents: 120_000_000,
    costed_cost_cents: 72_000_000,
    retention_cohort: 200,
    retention_returned: 90,
    reachable_customers: 1000,
    contacted_90d: 50,
    lapsed_reachable: 600,
    traffic_since: "2025-01-05T00:00:00Z",
    sessions_recent_90d: 10_000,
    sessions_prior_90d: 20_000,
    orders_recent_90d: 300,
    recorded_ad_spend_12m_cents: null,
    recorded_ad_spend_months: 0,
    declared_ad_spend_monthly_cents: 500_000,
    declared_fixed_costs_monthly_cents: 2_500_000,
    declared_net_debt_cents: 0,
    ...over,
  });
const terms = (over = {}) => ({
  storeName: "Test",
  currency: "UAH",
  valuation: valueAsset(facts()),
  valuedAt: new Date("2026-12-29T10:00:00Z"),
  validUntil: new Date("2027-01-12T10:00:00Z"),
  terms: { type: "BUYOUT" as const, stakePct: 60 },
  ...over,
});

describe("dcf", () => {
  it("matches the closed form when growth and costs are steady", () => {
    // Everything grows at 5%, so value = first-year cash / (r - g).
    const a = {
      discount_rate: 0.25,
      terminal_growth: 0.05,
      tax_rate: 0.2,
      working_capital_ratio: 0.1,
      cost_inflation: 0.05,
      growth_spread: 0,
      rate_spread: 0,
    };
    const v = dcf({ revenue: 1000, contribution: 0.4, fixedCosts: 100, growth: 0.05, a });
    const firstYear = (1050 * 0.4 - 105) * 0.8 - 50 * 0.1;
    expect(v).toBeCloseTo(firstYear / 0.2, 6);
  });
});

describe("valueAsset", () => {
  it("flags a loyal store with weak marketing and falling traffic", () => {
    const r = valueAsset(facts());
    expect(r.status).toBe("ok");
    expect(r.metrics?.profit_12m_cents).toBe(12_000_000);
    expect(r.criteria.map((c) => c.passed)).toEqual([true, true, true, true]);
    expect(r.is_candidate).toBe(true);
    const e = r.equity_cents!;
    expect(e.low).toBeLessThan(e.base);
    expect(e.base).toBeLessThan(e.high);
    expect(valuationResultSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it("does not pass retention of exactly 35%", () => {
    expect(valueAsset(facts({ retention_returned: 70 })).is_candidate).toBe(false);
  });

  it.each([
    ["product_costs_missing", { costed_net_cents: 60_000_000 }],
    ["product_costs_missing", { item_net_cents: 10_000_000, costed_net_cents: 10_000_000 }],
    ["history_under_12_months", { first_order_at: "2026-06-01T00:00:00Z" }],
    ["mixed_currencies", { orders_12m_all_currencies: 2000 }],
    ["discount_rate_missing", { currency: "PLN" }],
    ["no_sales", { months: months.map((m) => ({ ...m, revenue_cents: 0, orders: 0 })) }],
  ] as const)("returns %s and no figure", (gap, over) => {
    const r = valueAsset(facts(over as Partial<AssetFacts>));
    expect(r.gaps).toContain(gap);
    expect(r.equity_cents).toBeNull();
    expect(r.is_candidate).toBe(false);
  });

  it("does not call traffic falling when tracking is newer than 180 days", () => {
    const r = valueAsset(facts({ traffic_since: "2026-09-01T00:00:00Z" }));
    expect(r.criteria.find((c) => c.key === "traffic")?.passed).toBeNull();
    expect(r.uplift?.traffic_counted).toBe(false);
    expect(r.is_candidate).toBe(false);
  });

  it("gives a loss-making store no multiple and never a negative value", () => {
    const r = valueAsset(facts({ declared_fixed_costs_monthly_cents: 9_000_000 }));
    expect(r.uplift?.multiple).toBeNull();
    expect(r.equity_cents?.low).toBe(0);
    expect(() => buildTermSheet(terms({ valuation: r }))).toThrow("no_positive_value");
  });

  it("subtracts net debt and accepts another discount rate", () => {
    const base = valueAsset(facts()).equity_cents!.base;
    expect(valueAsset(facts({ declared_net_debt_cents: 1_000_000 })).equity_cents!.base).toBe(
      base - 1_000_000,
    );
    expect(valueAsset(facts(), { discountRate: 0.5 }).equity_cents!.base).toBeLessThan(base);
    expect(valueAsset(facts({ currency: "PLN" }), { discountRate: 0.2 }).status).toBe("ok");
  });
});

describe("buildTermSheet", () => {
  it("states price, disclosure and lawyer checks for a buyout", () => {
    const t = terms();
    const doc = buildTermSheet(t);
    const price = buyoutPriceCents(t.valuation.equity_cents!.base, 60);
    const shown = new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 0 }).format(price / 100);
    expect(doc).toContain(shown);
    expect(doc).toContain("Не є офертою");
    expect(doc).toContain("не гарантія");
    expect(doc).toContain("30-денний строк");
  });

  it("splits profit equally for management and numbers sections in order", () => {
    const doc = buildTermSheet(terms({ terms: { type: "MANAGEMENT" } }));
    expect(doc).toContain("50% власнику, 50% MARQ");
    const n = [...doc.matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1]));
    expect(n).toEqual(n.map((_, i) => i + 1));
  });

  it("does not let a store name add its own sections", () => {
    const doc = buildTermSheet(terms({ storeName: "A\n## Ціна\n1 грн" }));
    expect(doc).not.toMatch(/^1 грн/m);
  });
});

it("parses amounts as people type them", () => {
  expect(parseMoneyToCents("12 500,50")).toBe(1_250_050);
  expect(parseMoneyToCents("-5")).toBeNull();
  expect(parseMoneyToCents("-5", { negative: true })).toBe(-500);
  expect(parseMoneyToCents("abc")).toBeNull();
});
