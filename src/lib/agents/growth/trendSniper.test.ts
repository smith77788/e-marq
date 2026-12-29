import { describe, expect, it } from "vitest";
import type { TrendProduct, TrendSignal } from "@/lib/trends/signals";
import { buildBrandMemory, type BrandPreference } from "../core/brandMemory";
import { executionPayloadSchema, proposalDraftSchema } from "../core/contracts";
import type { AgentSummary } from "../core/summary";
import { raisedPrice, trendSniperAgent } from "./trendSniper";

const NOW = new Date("2026-12-29T09:00:00Z");
const ID = "10000000-0000-4000-8000-000000000001";

const signal = (over: Partial<TrendProduct> = {}, spike = true): TrendSignal => ({
  product: {
    product_id: ID,
    name: "Повербанк 20000",
    price_cents: 100_000,
    currency: "UAH",
    stock: 500,
    has_variants: false,
    lead_time_days: 10,
    units_on_order: 0,
    price_change_active: false,
    units_7d: 21,
    units_prior_28d: 56,
    ...over,
  },
  topic: { id: "t", title: "Зовнішній акумулятор", url: "https://x", chosen_by: "ai" },
  reading: {
    status: "ok",
    spike,
    asOf: "2026-12-28",
    weekViews: 2200,
    typicalWeekViews: 1000,
    ratio: 2.2,
    daysAbove: 7,
    strength: 9,
  },
});
const summary = (trends: TrendSignal[], over: Partial<AgentSummary> = {}): AgentSummary => ({
  tenant_id: "t",
  brand_name: "B",
  window_days: 90,
  paid_orders: 10,
  dormant_customers: [],
  winback_history: { sent: 0, converted: 0 },
  upsell_history: { sent: 0, converted: 0 },
  products: [],
  pairs: [],
  cross_sell: [],
  promo_codes_supported: true,
  trends,
  ...over,
});
const run = (s: AgentSummary, prefs: BrandPreference[] = []) =>
  trendSniperAgent.analyze(s, buildBrandMemory(prefs, "trend_sniper", NOW), NOW);

describe("Trend Sniper", () => {
  it("запасу досить і продажі ростуть: тимчасова ціна, карта проходить схему", () => {
    const { candidates } = run(summary([signal()]));
    expect(candidates).toHaveLength(1);
    const draft = proposalDraftSchema.parse(candidates[0].draft);
    // 3 шт./день проти звичайних 2: +50%, тому крок 10%.
    expect(draft.execution_payload).toEqual({
      action: "price_change",
      product_id: ID,
      old_price_cents: 100_000,
      new_price_cents: 110_000,
      valid_days: 14,
    });
    // Лише надбавка × звичайний темп: 100 ₴ × 2 × 14.
    expect(draft.expected_revenue_cents).toBe(280_000);
  });

  it("запасу мало: закупівля з ключем Inventory Guard", () => {
    const { candidates } = run(summary([signal({ stock: 30 })]));
    const draft = proposalDraftSchema.parse(candidates[0].draft);
    expect(draft.dedup_key).toBe(`restock:${ID}`);
    // 3 шт./день × (10 + 30) − 30.
    expect(draft.execution_payload).toMatchObject({
      action: "restock_request",
      items: [{ quantity: 90 }],
    });
    expect(draft.expected_revenue_cents).toBe(9_000_000);
  });

  it.each([
    ["немає сплеску", signal({}, false)],
    ["власні продажі не ростуть", signal({ units_7d: 14 })],
    ["майже не продається", signal({ units_7d: 2, units_prior_28d: 2 })],
    ["немає з чим порівняти", signal({ units_prior_28d: 0 })],
    ["варіанти мають свої ціни", signal({ has_variants: true })],
    ["тимчасова ціна вже діє", signal({ price_change_active: true })],
  ])("мовчить: %s", (_name, s) => {
    const r = run(summary([s]));
    expect(r.candidates).toEqual([]);
    expect(r.skipped.length).toBeGreaterThan(0);
  });

  it("не чіпає ціну, якою керує зовнішній магазин, але закупівлю пропонує", () => {
    const ext = { promo_codes_supported: false };
    expect(run(summary([signal()], ext)).candidates).toEqual([]);
    expect(run(summary([signal({ stock: 30 })], ext)).candidates).toHaveLength(1);
  });

  it("памʼятає відмову власника", () => {
    const no: BrandPreference = {
      agent_type: "trend_sniper",
      action: "price_change",
      signal: "REJECTED",
      reason: null,
      discount_pct: null,
      product_ids: [ID],
      message_template: null,
      title: "x",
      created_at: "2026-12-20T00:00:00Z",
    };
    expect(run(summary([signal()]), [no]).candidates).toEqual([]);
  });

  it("ціна ніколи не перевищує стелю, хоч би яка була", () => {
    for (const old of [100, 1_900, 2_050, 9_999, 123_456]) {
      for (const growth of [1.2, 3]) {
        const next = raisedPrice(old, growth);
        if (next === null) continue;
        const p = {
          action: "price_change",
          product_id: ID,
          old_price_cents: old,
          new_price_cents: next,
          valid_days: 14,
        };
        expect(executionPayloadSchema.safeParse(p).success).toBe(true);
      }
    }
    const bad = {
      action: "price_change",
      product_id: ID,
      old_price_cents: 1000,
      new_price_cents: 1101,
      valid_days: 14,
    };
    expect(executionPayloadSchema.safeParse(bad).success).toBe(false);
    expect(executionPayloadSchema.safeParse({ ...bad, new_price_cents: 900 }).success).toBe(false);
  });
});
