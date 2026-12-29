/** Ринкові факти для системного промпту агентів. Без даних — жодного слова про ринок. */
import { NICHE_LABELS, REGION_LABELS, type MarketNiche, type MarketRegion } from "./profile";
import {
  buildRadarView,
  formatGap,
  formatMarketValue,
  WEEKDAYS,
  type MarketMetric,
  type MarketRadar,
} from "./radar";

export type MarketFact = {
  metric: MarketMetric;
  /** money — цілі копійки (див. currency), count — штуки, share і change — частка: 0.18 = 18%. */
  unit: "money" | "count" | "share" | "change";
  currency: string | null;
  ownValue: number;
  marketMedian: number;
  /** Для money і count — відсотки, для share і change — відсоткові пункти (див. gapUnit). */
  gapPct: number;
  gapUnit: "percent" | "points";
  niche: MarketNiche;
  /** ALL — даних регіону замало, показник по всіх регіонах разом. */
  region: MarketRegion | "ALL";
};

export type MarketContext =
  | { status: "ok"; promptBlock: string; facts: MarketFact[] }
  | {
      status: "insufficient_data";
      reason: "profile_missing" | "not_enough_stores" | "store_history_too_short";
    };

export function buildMarketContext(radar: MarketRadar): MarketContext {
  const { niche, region } = radar;
  if (!niche || !region) return { status: "insufficient_data", reason: "profile_missing" };

  const view = buildRadarView(radar);
  const facts: MarketFact[] = [];
  const lines: string[] = [];
  for (const c of view.comparisons) {
    if (c.own === null || c.market === null || !c.gap || !c.scope) continue;
    facts.push({
      metric: c.metric,
      unit: c.unit,
      currency: c.currency || null,
      ownValue: c.own,
      marketMedian: c.market,
      gapPct: c.gap.value,
      gapUnit: c.gap.unit,
      niche,
      region: c.scope,
    });
    const where = c.scope === "ALL" ? "усі регіони" : REGION_LABELS[c.scope];
    lines.push(
      `- ${c.label} (${c.hint}): у магазину ${formatMarketValue(c.unit, c.own, c.currency)}, ` +
        `типово в ніші ${formatMarketValue(c.unit, c.market, c.currency)} (${where}), ${formatGap(c)}.`,
    );
  }
  if (facts.length === 0) {
    const marketKnown = view.comparisons.some((c) => c.market !== null);
    return {
      status: "insufficient_data",
      reason: marketKnown ? "store_history_too_short" : "not_enough_stores",
    };
  }
  if (view.bestViberDay) {
    const { weekday, market } = view.bestViberDay;
    lines.push(
      `- Найкращий день для Viber-розсилок у ніші: ${WEEKDAYS[weekday - 1]}, ` +
        `конверсія ${formatMarketValue("share", market, "")}.`,
    );
  }

  return {
    status: "ok",
    facts,
    promptBlock: [
      `Ринок: ніша «${NICHE_LABELS[niche]}». Знеособлена статистика магазинів MARQ:`,
      ...lines,
      "Якщо факт стосується пропозиції, назви в summary різницю з ринком саме цими числами.",
      "Не називай причин різниці й не обіцяй, що магазин досягне рівня ринку: цих даних немає.",
    ].join("\n"),
  };
}
