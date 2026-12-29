/**
 * Детектор сплеску: чиста функція над щоденним рядом. Порівнює останні 7 днів
 * з вісьмома попередніми тижнями тієї самої теми. Повні тижні прибирають вплив
 * дня тижня, медіана — вплив старих випадкових піків.
 */
export type DailyViews = { day: string; views: number };

export type TrendReading =
  | { status: "insufficient_data"; reason: "short_history" | "gaps" | "too_few_views" | "stale" }
  | {
      status: "ok";
      spike: boolean;
      /** Останній день у розрахунку, YYYY-MM-DD. */
      asOf: string;
      weekViews: number;
      /** Медіана тижневих сум за базовий період. */
      typicalWeekViews: number;
      /** weekViews / typicalWeekViews, до сотих. */
      ratio: number;
      /** У скількох із 7 днів інтерес був вищим за звичайний для цього дня тижня. */
      daysAbove: number;
      /** Відхилення в одиницях звичайного розкиду тижнів, до десятих. */
      strength: number;
    };

export const BASELINE_WEEKS = 8;
export const HISTORY_DAYS = (BASELINE_WEEKS + 1) * 7;
export const MIN_RATIO = 1.5;
const MIN_STRENGTH = 4;
/** Новина на один-два дні — ще не попит. */
const MIN_DAYS_ABOVE = 5;
const DAY_ABOVE_RATIO = 1.25;
/** На менших числах відсоток зростання нічого не означає. */
const MIN_TYPICAL_WEEK = 70;
/** Джерело публікує дані із затримкою; старіші за це вже не «прямо зараз». */
const MAX_AGE_DAYS = 4;
const DAY_MS = 86_400_000;

export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const sum = (a: readonly number[]) => a.reduce((x, y) => x + y, 0);

export function readTrend(rows: readonly DailyViews[], now: Date): TrendReading {
  if (rows.length === 0) return { status: "insufficient_data", reason: "short_history" };
  const byDay = new Map(rows.map((r) => [r.day, r.views]));
  const last = [...byDay.keys()].sort().at(-1) as string;
  const lastMs = Date.parse(`${last}T00:00:00Z`);
  if (now.getTime() - lastMs > (MAX_AGE_DAYS + 1) * DAY_MS) {
    return { status: "insufficient_data", reason: "stale" };
  }
  const first = [...byDay.keys()].sort()[0];
  if (Date.parse(`${first}T00:00:00Z`) > lastMs - (HISTORY_DAYS - 1) * DAY_MS) {
    return { status: "insufficient_data", reason: "short_history" };
  }

  // weeks[0] — останній тиждень; усередині тижня дні йдуть від нового до старого.
  const weeks: number[][] = [];
  for (let w = 0; w <= BASELINE_WEEKS; w++) {
    const week: number[] = [];
    for (let d = 0; d < 7; d++) {
      const v = byDay.get(isoDay(lastMs - (w * 7 + d) * DAY_MS));
      if (v === undefined) return { status: "insufficient_data", reason: "gaps" };
      week.push(v);
    }
    weeks.push(week);
  }
  const [current, ...baseline] = weeks;
  const sums = baseline.map(sum);
  const typical = median(sums);
  if (typical < MIN_TYPICAL_WEEK) return { status: "insufficient_data", reason: "too_few_views" };

  const weekViews = sum(current);
  // Розкид не менший за випадковий (√n) і за 5% рівня, щоб рівний ряд не давав хибних піків.
  const mad = 1.4826 * median(sums.map((s) => Math.abs(s - typical)));
  const spread = Math.max(mad, Math.sqrt(typical), typical * 0.05);
  const ratio = weekViews / typical;
  const strength = (weekViews - typical) / spread;
  const daysAbove = current.filter(
    (v, d) => v > DAY_ABOVE_RATIO * median(baseline.map((week) => week[d])),
  ).length;

  return {
    status: "ok",
    spike: ratio >= MIN_RATIO && strength >= MIN_STRENGTH && daysAbove >= MIN_DAYS_ABOVE,
    asOf: last,
    weekViews,
    typicalWeekViews: Math.round(typical),
    ratio: Math.round(ratio * 100) / 100,
    daysAbove,
    strength: Math.round(strength * 10) / 10,
  };
}
