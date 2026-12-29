/** Cumulative revenue forecast of the approved proposals, day by day. */

export type ForecastInput = { expectedRevenueCents: number; horizonDays: number };
export type ForecastPoint = { day: number; cents: number };

export const FORECAST_DAYS = 30;

/** Each proposal brings its expected revenue evenly over its own horizon. */
export function buildRevenueForecast(
  approved: readonly ForecastInput[],
  days = FORECAST_DAYS,
): ForecastPoint[] {
  return Array.from({ length: days + 1 }, (_, day) => ({
    day,
    cents: Math.round(
      approved.reduce(
        (sum, p) => sum + p.expectedRevenueCents * Math.min(1, day / Math.max(1, p.horizonDays)),
        0,
      ),
    ),
  }));
}
