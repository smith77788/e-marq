/**
 * Trend Sniper: коли інтерес до типу товару різко зростає, пропонує або замовити
 * його раніше, або тимчасово підняти ціну. Зовнішній сигнал лише привертає увагу:
 * кожна пропозиція має ще й підтвердження у власних продажах магазину.
 */
import {
  blendedMargin,
  evidenceConfidence,
  marginNote,
  type Candidate,
  type GrowthAgent,
} from "../core/agent";
import { computeRoi, MAX_PRICE_RISE_PCT, rollbackPlanFor } from "../core/contracts";
import { formatMoney } from "@/lib/money";
import type { TrendSignal } from "@/lib/trends/signals";

const DEFAULT_LEAD_TIME_DAYS = 14;
const COVER_DAYS = 30;
const PRICE_DAYS = 14;
const MIN_UNITS_7D = 3;
/** Власні продажі прискорились принаймні так: лише тоді пропонуємо ціну. */
const MIN_OWN_GROWTH = 1.2;
const STRONG_OWN_GROWTH = 1.5;
const MAX_CANDIDATES = 10;

type Spike = TrendSignal & { reading: Extract<TrendSignal["reading"], { status: "ok" }> };
const isSpike = (s: TrendSignal): s is Spike => s.reading.status === "ok" && s.reading.spike;

/** Нова ціна: +5% або +10%, до цілої гривні вниз. null — товар задешевий для кроку. */
export function raisedPrice(oldCents: number, ownGrowth: number): number | null {
  const pct = ownGrowth >= STRONG_OWN_GROWTH ? MAX_PRICE_RISE_PCT : MAX_PRICE_RISE_PCT / 2;
  const next = Math.floor((oldCents * (100 + pct)) / 100 / 100) * 100;
  return next > oldCents ? next : null;
}

export const trendSniperAgent: GrowthAgent = {
  type: "trend_sniper",
  aiTask: "inventory_forecast",
  role: "Ти Trend Sniper. Помічаєш сплеск інтересу до товару й пропонуєш ціну або закупівлю, поки попит високий.",

  analyze(summary, memory) {
    const skipped: string[] = [];
    const candidates: Candidate[] = [];
    const costs = new Map(summary.products.map((p) => [p.product_id, p.unit_cost_cents]));

    for (const s of summary.trends.filter(isSpike)) {
      const p = s.product;
      if (p.units_7d < MIN_UNITS_7D) {
        skipped.push(
          `${p.name}: інтерес зріс, але у вас за тиждень продано лише ${p.units_7d} шт.`,
        );
        continue;
      }
      const recentPerDay = p.units_7d / 7;
      const usualPerDay = p.units_prior_28d / 28;
      // Товар без попередніх продажів не має з чим порівнювати: ціну не чіпаємо.
      const ownGrowth = usualPerDay > 0 ? recentPerDay / usualPerDay : null;
      const lead = Math.max(1, p.lead_time_days ?? DEFAULT_LEAD_TIME_DAYS);
      const available = Math.max(0, p.stock) + p.units_on_order;
      const coverage = available / recentPerDay;
      const cost = costs.get(p.product_id) ?? null;
      const make = coverage < lead + COVER_DAYS / 2 ? restock : price;

      if (
        memory.isRejected(make === restock ? "restock_request" : "price_change", [p.product_id])
      ) {
        skipped.push(`${p.name}: власник нещодавно відхилив таку пропозицію`);
        continue;
      }
      const c = make({
        s,
        recentPerDay,
        usualPerDay,
        ownGrowth,
        lead,
        available,
        coverage,
        cost,
        summary,
      });
      if (typeof c === "string") skipped.push(`${p.name}: ${c}`);
      else candidates.push(c);
    }

    candidates.sort((a, b) => b.draft.roi.net_profit_cents - a.draft.roi.net_profit_cents);
    if (candidates.length === 0 && skipped.length === 0)
      skipped.push("Сплесків попиту зараз немає");
    return { candidates: candidates.slice(0, MAX_CANDIDATES), skipped };
  },
};

type Input = {
  s: Spike;
  recentPerDay: number;
  usualPerDay: number;
  ownGrowth: number | null;
  lead: number;
  available: number;
  coverage: number;
  cost: number | null;
  summary: { promo_codes_supported: boolean };
};

const round1 = (n: number) => Math.round(n * 10) / 10;
/** Число для тексту: «2,4». */
const show = (n: number) => String(round1(n)).replace(".", ",");
const interestNote = (s: Spike) =>
  `Інтерес до теми «${s.topic.title}» за тиждень у ${show(s.reading.ratio)} раза вищий за звичайний ` +
  `(${s.reading.weekViews} переглядів у Вікіпедії проти ${s.reading.typicalWeekViews}).`;
const salesNote = (i: Input) =>
  `У вас продано ${i.s.product.units_7d} шт. за 7 днів і ${i.s.product.units_prior_28d} шт. за 28 днів до того.`;

function restock(i: Input): Candidate | string {
  const { s, recentPerDay, lead, available, coverage, cost } = i;
  const p = s.product;
  const quantity = Math.ceil(recentPerDay * (lead + COVER_DAYS) - available);
  if (quantity < 1) return "запасу вистачає";
  // До приїзду товару закупівля нічого не рятує.
  const protectedUnits = recentPerDay * (lead + COVER_DAYS - Math.max(coverage, lead));
  const margin = blendedMargin([{ price_cents: p.price_cents, unit_cost_cents: cost, weight: 1 }]);
  const roi = computeRoi({
    expectedRevenueCents: protectedUnits * p.price_cents,
    grossMarginPct: margin.pct,
    marginSource: margin.source,
    capitalRequiredCents: quantity * (cost ?? (p.price_cents * (100 - margin.pct)) / 100),
    horizonDays: lead + COVER_DAYS,
    assumptions: [
      interestNote(s),
      salesNote(i),
      `Розрахунок тримається на темпі останнього тижня: ${show(recentPerDay)} шт. на день. Якщо сплеск мине, частина партії продаватиметься довше.`,
      p.lead_time_days === null
        ? `Строк поставки не вказаний, взято ${lead} днів.`
        : `Строк поставки: ${lead} днів.`,
      marginNote(margin),
    ],
  });
  const daysLeft = Math.floor(Math.max(0, p.stock) / recentPerDay);
  return {
    draft: {
      agent_type: "trend_sniper",
      title: `Попит зростає: замовити «${p.name}»`.slice(0, 160),
      summary:
        `${interestNote(s)} За нинішнього темпу ваших ${p.stock} шт. вистачить на ${daysLeft} дн. ` +
        `Створити заявку на закупівлю ${quantity} шт. Виторг, який це захистить: ${formatMoney(roi.expected_revenue_cents)}.`,
      expected_revenue_cents: roi.expected_revenue_cents,
      confidence_score: evidenceConfidence(p.units_7d, 20),
      roi,
      execution_payload: {
        action: "restock_request",
        items: [
          {
            product_id: p.product_id,
            quantity,
            unit_cost_cents: cost,
            days_until_stockout: round1(Math.max(0, p.stock) / recentPerDay),
          },
        ],
        pause_promotions: false,
      },
      rollback_payload: rollbackPlanFor("restock_request"),
      // Той самий ключ, що в Inventory Guard: на один товар одна відкрита закупівля.
      dedup_key: `restock:${p.product_id}`,
      expires_in_days: 5,
    },
    facts: { ...baseFacts(i), замовити_штук: quantity, вистачить_днів: daysLeft },
  };
}

function price(i: Input): Candidate | string {
  const { s, usualPerDay, ownGrowth, cost } = i;
  const p = s.product;
  if (!i.summary.promo_codes_supported)
    return "ціною керує зовнішній магазин, змінити її звідси поки не можна";
  if (p.has_variants) return "товар має варіанти з власними цінами";
  if (p.price_change_active) return "тимчасова ціна вже діє";
  if (ownGrowth === null) return "немає продажів за попередні тижні, щоб порівняти";
  if (ownGrowth < MIN_OWN_GROWTH) return "інтерес зріс, але ваші продажі поки ні";
  const next = raisedPrice(p.price_cents, ownGrowth);
  if (next === null) return "ціна замала для підвищення на цілу гривню";

  const gain = next - p.price_cents;
  // Обережно: рахуємо лише звичайний темп, без самого сплеску.
  const units = usualPerDay * PRICE_DAYS;
  const profitPerUnit = cost === null ? null : p.price_cents - cost;
  const roi = computeRoi({
    expectedRevenueCents: units * gain,
    // Собівартість одиниці не змінюється, тож уся надбавка — валовий прибуток.
    grossMarginPct: 100,
    marginSource: "measured",
    horizonDays: PRICE_DAYS,
    assumptions: [
      interestNote(s),
      salesNote(i),
      `Пораховано лише надбавку ${formatMoney(gain)} зі звичайного темпу ${show(usualPerDay)} шт. на день, без самого сплеску.`,
      profitPerUnit !== null && profitPerUnit > 0
        ? `Підвищення вигідне, поки продажі не впадуть більш ніж на ${Math.floor((gain / (profitPerUnit + gain)) * 100)}%.`
        : "Собівартість не вказана, тому межу вигідності за падіння продажів порахувати не можна.",
    ],
  });
  const pct = show((gain / p.price_cents) * 100);
  return {
    draft: {
      agent_type: "trend_sniper",
      title: `Попит зростає: підняти ціну «${p.name}» на ${pct}%`.slice(0, 160),
      summary:
        `${interestNote(s)} ${salesNote(i)} Підняти ціну з ${formatMoney(p.price_cents)} до ${formatMoney(next)} ` +
        `на ${PRICE_DAYS} днів, потім вона повернеться сама.`,
      expected_revenue_cents: roi.expected_revenue_cents,
      confidence_score: evidenceConfidence(p.units_7d, 30, 0.2),
      roi,
      execution_payload: {
        action: "price_change",
        product_id: p.product_id,
        old_price_cents: p.price_cents,
        new_price_cents: next,
        valid_days: PRICE_DAYS,
      },
      rollback_payload: rollbackPlanFor("price_change"),
      dedup_key: `price:${p.product_id}`,
      expires_in_days: 3,
    },
    facts: { ...baseFacts(i), нова_ціна: formatMoney(next), діє_днів: PRICE_DAYS },
  };
}

function baseFacts(i: Input): Record<string, string | number> {
  return {
    товар: i.s.product.name,
    тема: i.s.topic.title,
    зростання_інтересу_разів: i.s.reading.ratio,
    продано_за_7_днів: i.s.product.units_7d,
    залишок: i.s.product.stock,
    ціна: formatMoney(i.s.product.price_cents),
  };
}
