/** AOV Booster: набори та рекомендації на основі реальних спільних покупок. */
import {
  blendedMargin,
  evidenceConfidence,
  marginNote,
  posteriorRate,
  type Candidate,
  type GrowthAgent,
} from "../core/agent";
import type { BrandMemory } from "../core/brandMemory";
import {
  computeRoi,
  discountedCents,
  MAX_CAMPAIGN_AUDIENCE,
  rollbackPlanFor,
} from "../core/contracts";
import type { AgentSummary, ProductDemand, ProductPair } from "../core/summary";
import { formatMoney } from "@/lib/money";

const HORIZON_DAYS = 30;
const MIN_CO_ORDERS = 3;
const MIN_LIFT = 1.2;
const MIN_STOCK = 5;
const MIN_AUDIENCE = 5;
/** Частка покупців лише одного товару, які додадуть другий завдяки набору. */
const BUNDLE_ATTACH_RATE = 0.05;
const UPSELL_PRIOR = 0.02;
const UPSELL_PRIOR_WEIGHT = 50;
const BUNDLE_DISCOUNTS = [10, 7, 5] as const;

type Pair = { pair: ProductPair; a: ProductDemand; b: ProductDemand };

export const aovBoosterAgent: GrowthAgent = {
  type: "aov_booster",
  aiTask: "bundle_strategy",
  role: "Ти AOV Booster. Підвищуєш середній чек наборами та доречними рекомендаціями товарів.",

  analyze(summary, memory, _now, focus) {
    const only = focus?.productIds;
    const skipped: string[] = [];
    const byId = new Map(summary.products.map((p) => [p.product_id, p]));
    const pairs: Pair[] = [];
    for (const pair of summary.pairs) {
      if (only && !(only.includes(pair.product_a_id) && only.includes(pair.product_b_id))) continue;
      const a = byId.get(pair.product_a_id);
      const b = byId.get(pair.product_b_id);
      if (!a || !b || pair.co_orders < MIN_CO_ORDERS || pair.lift < MIN_LIFT) continue;
      if (Math.min(a.stock, b.stock) < MIN_STOCK) continue;
      pairs.push({ pair, a, b });
    }
    if (pairs.length === 0) {
      return { candidates: [], skipped: ["Немає пар товарів, які достатньо часто купують разом"] };
    }

    const candidates: Candidate[] = [];
    for (const p of pairs) {
      const c = bundleCandidate(p, summary, memory);
      if (typeof c === "string") skipped.push(`${p.a.name} + ${p.b.name}: ${c}`);
      else candidates.push(c);
    }
    // Підказка про набір — це дозвіл на набір, а не на розсилку.
    for (const audience of only ? [] : summary.cross_sell) {
      const bought = byId.get(audience.bought_product_id);
      const target = byId.get(audience.target_product_id);
      const pair = pairs.find(
        ({ a, b }) => (a === bought && b === target) || (a === target && b === bought),
      );
      if (!bought || !target || !pair) continue;
      const c = upsellCandidate(bought, target, pair.pair, audience.customer_ids, summary, memory);
      if (typeof c === "string") skipped.push(`${bought.name} → ${target.name}: ${c}`);
      else candidates.push(c);
    }
    candidates.sort(
      (x, y) =>
        y.draft.roi.net_profit_cents * y.draft.confidence_score -
        x.draft.roi.net_profit_cents * x.draft.confidence_score,
    );
    return { candidates, skipped: skipped.slice(0, 20) };
  },
};

function bundleCandidate(
  { pair, a, b }: Pair,
  summary: AgentSummary,
  memory: BrandMemory,
): Candidate | string {
  if (!summary.promo_codes_supported) return "промокод MARQ не діє в зовнішньому магазині";
  if (memory.isRejected("create_bundle", [a.product_id, b.product_id])) {
    return "власник нещодавно відхилив цей набір";
  }
  const margin = blendedMargin([
    { ...a, weight: 1 },
    { ...b, weight: 1 },
  ]);
  if (margin.source === "assumed") return "не вказана собівартість";

  const scale = HORIZON_DAYS / summary.window_days;
  const full = a.price_cents + b.price_cents;
  const singles = Math.max(0, pair.orders_a + pair.orders_b - 2 * pair.co_orders) * scale;
  const extraBundles = singles * BUNDLE_ATTACH_RATE;
  const existing = pair.co_orders * scale;
  // До вже наявної покупки додається другий товар, у середньому половина ціни набору.
  const revenue = (extraBundles * full) / 2;

  let best: { discount: number; roi: ReturnType<typeof computeRoi> } | null = null;
  for (const discount of BUNDLE_DISCOUNTS) {
    const cap = Math.min(memory.maxDiscountPct, a.max_discount_pct, b.max_discount_pct);
    if (discount > cap || discount > margin.pct / 2) continue;
    const perBundle = full - discountedCents(full, discount);
    const roi = computeRoi({
      expectedRevenueCents: revenue,
      grossMarginPct: margin.pct,
      marginSource: margin.source,
      // Знижку отримають і ті, хто купив би обидва товари без неї.
      actionCostCents: (extraBundles + existing) * perBundle,
      horizonDays: HORIZON_DAYS,
      assumptions: [
        `Разом ці товари купили ${pair.co_orders} разів за ${summary.window_days} днів.`,
        `Припущення: ${BUNDLE_ATTACH_RATE * 100}% покупців одного товару додадуть другий.`,
        "У витрати включено знижку для тих, хто й так купує обидва товари.",
        marginNote(margin),
      ],
    });
    if (roi.net_profit_cents > 0 && (!best || roi.net_profit_cents > best.roi.net_profit_cents)) {
      best = { discount, roi };
    }
  }
  if (!best) return "знижка зʼїла б прибуток або не подобається власнику";

  const price = discountedCents(full, best.discount);
  const name = `${a.name} + ${b.name}`.slice(0, 120);
  return {
    draft: {
      agent_type: "aov_booster",
      title: `Набір: ${name}`.slice(0, 160),
      summary: clip(
        `Ці товари часто купують разом. Продавати їх набором за ${formatMoney(price)} ` +
          `замість ${formatMoney(full)}, знижка ${best.discount}%. ` +
          `Очікуваний додатковий виторг за ${HORIZON_DAYS} днів: ${formatMoney(best.roi.expected_revenue_cents)}.`,
      ),
      expected_revenue_cents: best.roi.expected_revenue_cents,
      confidence_score: evidenceConfidence(pair.co_orders, 30),
      roi: best.roi,
      execution_payload: {
        action: "create_bundle",
        name,
        product_ids: [a.product_id, b.product_id],
        individual_price_cents: full,
        bundle_price_cents: price,
        discount_pct: best.discount,
        valid_days: HORIZON_DAYS,
      },
      rollback_payload: rollbackPlanFor("create_bundle"),
      dedup_key: `bundle:${[a.product_id, b.product_id].sort().join(":")}`,
      expires_in_days: 14,
    },
    facts: {
      дія: "набір",
      товари: `${a.name} + ${b.name}`,
      спільних_покупок: pair.co_orders,
      період_днів: summary.window_days,
      знижка_відсотків: best.discount,
      ціна_окремо: formatMoney(full),
      ціна_набору: formatMoney(price),
      очікуваний_виторг: formatMoney(best.roi.expected_revenue_cents),
      очікуваний_прибуток: formatMoney(best.roi.net_profit_cents),
    },
  };
}

function upsellCandidate(
  bought: ProductDemand,
  target: ProductDemand,
  pair: ProductPair,
  customerIds: readonly string[],
  summary: AgentSummary,
  memory: BrandMemory,
): Candidate | string {
  if (memory.isRejected("upsell_campaign", [target.product_id])) {
    return "власник нещодавно відхилив рекомендацію цього товару";
  }
  const audience = [...new Set(customerIds)].slice(0, MAX_CAMPAIGN_AUDIENCE);
  if (audience.length < MIN_AUDIENCE) return `замало клієнтів: ${audience.length}`;

  const h = summary.upsell_history;
  const rate = posteriorRate(h.converted, h.sent, UPSELL_PRIOR, UPSELL_PRIOR_WEIGHT);
  const expectedUnits = Math.min(target.stock, audience.length * rate);
  const margin = blendedMargin([{ ...target, weight: 1 }]);
  const roi = computeRoi({
    expectedRevenueCents: expectedUnits * target.price_cents,
    grossMarginPct: margin.pct,
    marginSource: margin.source,
    horizonDays: HORIZON_DAYS,
    assumptions: [
      `Обидва товари разом купили ${pair.co_orders} разів за ${summary.window_days} днів.`,
      h.sent > 0
        ? `Конверсія ${Math.round(rate * 1000) / 10}%: ${h.converted} покупок після ${h.sent} рекомендацій, згладжено.`
        : `Конверсія ${Math.round(rate * 1000) / 10}%: обережне припущення, своєї історії ще немає.`,
      marginNote(margin),
    ],
  });
  if (roi.net_profit_cents <= 0) return "очікуваний прибуток не додатний";

  return {
    draft: {
      agent_type: "aov_booster",
      title: `Порадити «${target.name}» покупцям «${bought.name}»`.slice(0, 160),
      summary: clip(
        `${audience.length} клієнтів купили «${bought.name}», але ще не мають «${target.name}», ` +
          `хоча ці товари часто беруть разом. Надіслати їм рекомендацію без знижки. ` +
          `Очікуваний виторг за ${HORIZON_DAYS} днів: ${formatMoney(roi.expected_revenue_cents)}.`,
      ),
      expected_revenue_cents: roi.expected_revenue_cents,
      confidence_score: evidenceConfidence(h.sent, 200),
      roi,
      execution_payload: {
        action: "upsell_campaign",
        product_id: target.product_id,
        customer_ids: audience,
        message_template: `{name}, дякуємо, що обрали «${plain(bought.name)}»! До нього часто беруть «${plain(target.name)}». Показати вам?`,
      },
      rollback_payload: rollbackPlanFor("upsell_campaign"),
      dedup_key: `upsell:${bought.product_id}:${target.product_id}`,
      expires_in_days: 7,
    },
    facts: {
      дія: "рекомендація товару",
      куплений_товар: bought.name,
      рекомендований_товар: target.name,
      клієнтів: audience.length,
      ціна_товару: formatMoney(target.price_cents),
      очікуваний_виторг: formatMoney(roi.expected_revenue_cents),
    },
  };
}

/** Назва товару в тексті повідомлення: без символів, які заборонені в шаблоні. */
function plain(name: string): string {
  return name
    .replace(/[<>{}]/g, "")
    .trim()
    .slice(0, 100);
}

const clip = (s: string) => (s.length <= 800 ? s : `${s.slice(0, 799)}…`);
