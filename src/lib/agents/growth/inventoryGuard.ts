/** Inventory Guard: знаходить товари, які закінчаться раніше, ніж приїде поповнення. */
import { blendedMargin, evidenceConfidence, marginNote, type GrowthAgent } from "../core/agent";
import { computeRoi, rollbackPlanFor } from "../core/contracts";
import type { ProductDemand } from "../core/summary";
import { formatMoney } from "@/lib/money";

const DEFAULT_LEAD_TIME_DAYS = 14;
const SAFETY_DAYS = 7;
/** На скільки днів після приїзду має вистачити закупівлі. */
const COVER_DAYS = 30;
const MIN_UNITS_SOLD = 5;
const MAX_ITEMS = 10;

export type Shortage = {
  product: ProductDemand;
  leadTimeDays: number;
  daysUntilStockout: number;
  quantity: number;
  /** Одиниці, які будуть продані лише завдяки цій закупівлі. */
  protectedUnits: number;
};

export function findShortage(p: ProductDemand): Shortage | null {
  if (p.units_sold < MIN_UNITS_SOLD || p.velocity_per_day <= 0) return null;
  const lead = Math.max(1, p.lead_time_days ?? DEFAULT_LEAD_TIME_DAYS);
  const available = Math.max(0, p.stock) + Math.max(0, p.units_on_order);
  const coverage = available / p.velocity_per_day;
  if (coverage >= lead + SAFETY_DAYS) return null;
  const horizon = lead + COVER_DAYS;
  const quantity = Math.ceil(p.velocity_per_day * (horizon + SAFETY_DAYS) - available);
  if (quantity < 1) return null;
  return {
    product: p,
    leadTimeDays: lead,
    daysUntilStockout: Math.round((Math.max(0, p.stock) / p.velocity_per_day) * 10) / 10,
    quantity,
    // До приїзду товару закупівля нічого не рятує, тому рахуємо лише дні після нього.
    protectedUnits: p.velocity_per_day * (horizon - Math.max(coverage, lead)),
  };
}

export const inventoryGuardAgent: GrowthAgent = {
  type: "inventory_guard",
  aiTask: "inventory_forecast",
  role: "Ти Inventory Guard. Попереджаєш власника про дефіцит і пропонуєш заявку на закупівлю.",

  analyze(summary, memory, _now, focus) {
    const only = focus?.productIds;
    const skipped: string[] = [];
    const shortages = summary.products
      .filter((p) => !only || only.includes(p.product_id))
      .map(findShortage)
      .filter((s): s is Shortage => s !== null)
      .filter((s) => {
        const rejected = memory.isRejected("restock_request", [s.product.product_id]);
        if (rejected) skipped.push(`${s.product.name}: власник нещодавно відхилив закупівлю`);
        return !rejected;
      })
      .sort(
        (a, b) =>
          b.protectedUnits * b.product.price_cents - a.protectedUnits * a.product.price_cents,
      )
      .slice(0, MAX_ITEMS);
    if (shortages.length === 0) {
      return { candidates: [], skipped: [...skipped, "Дефіциту на горизонті поставки немає"] };
    }

    return {
      skipped,
      // Окрема картка на товар: власник може погодити один і відхилити інший.
      candidates: shortages.map((s) => {
        const p = s.product;
        const margin = blendedMargin([{ ...p, weight: 1 }]);
        const roi = computeRoi({
          expectedRevenueCents: s.protectedUnits * p.price_cents,
          grossMarginPct: margin.pct,
          marginSource: margin.source,
          capitalRequiredCents:
            s.quantity * (p.unit_cost_cents ?? (p.price_cents * (100 - margin.pct)) / 100),
          horizonDays: s.leadTimeDays + COVER_DAYS,
          assumptions: [
            `Темп продажів: ${round1(p.velocity_per_day)} шт. на день, продано ${p.units_sold} шт. за ${summary.window_days} днів.`,
            p.lead_time_days === null
              ? `Строк поставки не вказаний, взято ${s.leadTimeDays} днів.`
              : `Строк поставки: ${s.leadTimeDays} днів.`,
            "Враховано лише продажі після приїзду товару.",
            marginNote(margin),
          ],
        });
        const stockout =
          s.daysUntilStockout < 1
            ? "закінчується сьогодні"
            : `закінчиться за ${Math.floor(s.daysUntilStockout)} дн.`;
        return {
          draft: {
            agent_type: "inventory_guard" as const,
            title: `Замовити «${p.name}»: ${stockout}`.slice(0, 160),
            summary:
              `На складі ${p.stock} шт. Створити заявку на закупівлю ${s.quantity} шт. ` +
              `і призупинити промо на цей товар до поповнення. ` +
              `Виторг, який це захистить: ${formatMoney(roi.expected_revenue_cents)}.`,
            expected_revenue_cents: roi.expected_revenue_cents,
            confidence_score: evidenceConfidence(p.units_sold, 30, 0.4),
            roi,
            execution_payload: {
              action: "restock_request" as const,
              items: [
                {
                  product_id: p.product_id,
                  quantity: s.quantity,
                  unit_cost_cents: p.unit_cost_cents,
                  days_until_stockout: s.daysUntilStockout,
                },
              ],
              pause_promotions: true,
            },
            rollback_payload: rollbackPlanFor("restock_request"),
            dedup_key: `restock:${p.product_id}`,
            expires_in_days: 5,
          },
          facts: {
            товар: p.name,
            залишок: p.stock,
            продажів_на_день: round1(p.velocity_per_day),
            днів_до_дефіциту: s.daysUntilStockout,
            строк_поставки_днів: s.leadTimeDays,
            замовити_штук: s.quantity,
            захищений_виторг: formatMoney(roi.expected_revenue_cents),
          },
        };
      }),
    };
  },
};

const round1 = (n: number) => Math.round(n * 10) / 10;
