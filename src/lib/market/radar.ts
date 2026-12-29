/**
 * Порівняння магазину з ринком. Усі числа рахує SQL (get_market_radar), тут лише
 * різниця, оцінка «краще / гірше» та підписи. Чисті функції без доступу до БД.
 */
import { z } from "zod";
import { marketNicheSchema, marketRegionSchema } from "./profile";

const rowSchema = z.object({
  metric: z.string(),
  dimension: z.string(),
  currency: z.string(),
  own: z.number().nullable(),
  market: z.number().nullable(),
  scope: marketRegionSchema.or(z.literal("ALL")).nullable(),
  stores_band: z.string().nullable(),
});
export type MarketRow = z.infer<typeof rowSchema>;

export const marketRadarSchema = z.object({
  niche: marketNicheSchema.nullable(),
  region: marketRegionSchema.nullable(),
  share: z.boolean(),
  verified: z.boolean(),
  snapshot_date: z.string().nullable(),
  rows: z.array(rowSchema),
});
export type MarketRadar = z.infer<typeof marketRadarSchema>;

type Unit = "money" | "count" | "share" | "change";
type MetricDef = {
  label: string;
  hint: string;
  unit: Unit;
  better: "higher" | "lower";
  /** Менша різниця означає «на рівні ринку»: частка для money/count, пункти для решти. */
  tolerance: number;
};

/** Показники, які порівнюються рядок у рядок. Порядок — порядок на екрані. */
export const METRICS = {
  aov: {
    label: "Середній чек",
    hint: "за 90 днів",
    unit: "money",
    better: "higher",
    tolerance: 0.05,
  },
  ltv_365: {
    label: "Виторг з клієнта за рік",
    hint: "за 12 місяців",
    unit: "money",
    better: "higher",
    tolerance: 0.05,
  },
  items_per_order: {
    label: "Товарів у замовленні",
    hint: "за 90 днів",
    unit: "count",
    better: "higher",
    tolerance: 0.05,
  },
  repeat_rate: {
    label: "Клієнти, які купили повторно",
    hint: "за 12 місяців",
    unit: "share",
    better: "higher",
    tolerance: 1,
  },
  return_rate: {
    label: "Повернення",
    hint: "за 90 днів",
    unit: "share",
    better: "lower",
    tolerance: 0.5,
  },
  site_conversion: {
    label: "Конверсія сайту",
    hint: "за 30 днів",
    unit: "share",
    better: "higher",
    tolerance: 0.2,
  },
  viber_conversion: {
    label: "Конверсія Viber-розсилок",
    hint: "замовлення протягом 7 днів",
    unit: "share",
    better: "higher",
    tolerance: 0.5,
  },
  order_trend: {
    label: "Зміна кількості замовлень",
    hint: "28 днів до попередніх 28",
    unit: "change",
    better: "higher",
    tolerance: 3,
  },
} as const satisfies Record<string, MetricDef>;
export type MarketMetric = keyof typeof METRICS;

export type Comparison = {
  metric: MarketMetric;
  label: string;
  hint: string;
  unit: Unit;
  currency: string;
  own: number | null;
  market: number | null;
  scope: MarketRow["scope"];
  storesBand: string | null;
  /** percent — відносна різниця, points — різниця у відсоткових пунктах. */
  gap: { value: number; unit: "percent" | "points" } | null;
  verdict: "ahead" | "behind" | "even" | null;
};

const isMetric = (m: string): m is MarketMetric => Object.hasOwn(METRICS, m);

function gapOf(unit: Unit, own: number, market: number): Comparison["gap"] {
  if (unit === "money" || unit === "count") {
    if (market <= 0) return null;
    return { value: Math.round((own / market - 1) * 100), unit: "percent" };
  }
  // Тренди показуємо цілими відсотками, тож і різницю в них.
  const step = unit === "change" ? 1 : 10;
  return { value: Math.round((own - market) * 100 * step) / step, unit: "points" };
}

function compare(row: MarketRow, metric: MarketMetric): Comparison {
  const def: MetricDef = METRICS[metric];
  const base = {
    metric,
    label: def.label,
    hint: def.hint,
    unit: def.unit,
    currency: row.currency,
    own: row.own,
    market: row.market,
    scope: row.scope,
    storesBand: row.stores_band,
  };
  const gap = row.own === null || row.market === null ? null : gapOf(def.unit, row.own, row.market);
  if (!gap) return { ...base, gap: null, verdict: null };
  const tolerance = gap.unit === "percent" ? def.tolerance * 100 : def.tolerance;
  if (Math.abs(gap.value) <= tolerance) return { ...base, gap, verdict: "even" };
  return {
    ...base,
    gap,
    verdict: gap.value > 0 === (def.better === "higher") ? "ahead" : "behind",
  };
}

export type RadarView = {
  comparisons: Comparison[];
  /** Попит за категоріями товарів у ніші, від найбільшого зростання. */
  categories: Array<{ category: string; own: number | null; market: number }>;
  /** День тижня (1 — понеділок), коли Viber-розсилки в ніші спрацьовують найкраще. */
  bestViberDay: { weekday: number; market: number } | null;
};

/** Менше днів не дає підстав називати котрийсь найкращим. */
const MIN_VIBER_DAYS = 3;

export function buildRadarView(radar: MarketRadar): RadarView {
  const order = Object.keys(METRICS);
  const comparisons = radar.rows
    .flatMap((r) => (r.dimension === "" && isMetric(r.metric) ? [compare(r, r.metric)] : []))
    .sort((a, b) => order.indexOf(a.metric) - order.indexOf(b.metric));

  const categories = radar.rows
    .flatMap((r) =>
      r.metric === "category_trend" && r.market !== null
        ? [{ category: r.dimension, own: r.own, market: r.market }]
        : [],
    )
    .sort((a, b) => b.market - a.market);

  const days = radar.rows
    .flatMap((r) =>
      r.metric === "viber_conversion" && /^[1-7]$/.test(r.dimension) && r.market !== null
        ? [{ weekday: Number(r.dimension), market: r.market }]
        : [],
    )
    .sort((a, b) => b.market - a.market);
  const [first, second] = days;
  const bestViberDay =
    days.length >= MIN_VIBER_DAYS && first && second && first.market > second.market ? first : null;

  return { comparisons, categories, bestViberDay };
}

const decimal = (v: number, digits: number) =>
  new Intl.NumberFormat("uk-UA", { maximumFractionDigits: digits }).format(v);

export function formatMarketValue(unit: Unit, value: number, currency: string): string {
  switch (unit) {
    case "money":
      return new Intl.NumberFormat("uk-UA", {
        style: "currency",
        currency,
        currencyDisplay: "narrowSymbol",
        maximumFractionDigits: 0,
      }).format(Math.round(value / 100));
    case "count":
      return decimal(value, 1);
    case "share":
      return `${decimal(value * 100, 1)}%`;
    case "change":
      return `${value > 0 ? "+" : value < 0 ? "−" : ""}${decimal(Math.abs(value) * 100, 0)}%`;
  }
}

/** «на 18% нижче ринку», «на 2,5 в. п. вище ринку», «як на ринку». */
export function formatGap(c: Pick<Comparison, "gap" | "verdict">): string | null {
  if (!c.gap) return null;
  if (c.verdict === "even") return "як на ринку";
  const size = decimal(Math.abs(c.gap.value), 1);
  return `на ${size}${c.gap.unit === "percent" ? "%" : " в. п."} ${c.gap.value > 0 ? "вище" : "нижче"} ринку`;
}

export const WEEKDAYS = [
  "понеділок",
  "вівторок",
  "середа",
  "четвер",
  "п'ятниця",
  "субота",
  "неділя",
] as const;
