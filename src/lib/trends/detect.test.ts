import { describe, expect, it } from "vitest";
import { HISTORY_DAYS, isoDay, readTrend, type DailyViews } from "./detect";

const NOW = new Date("2026-12-29T09:00:00Z");
const DAY = 86_400_000;
/** views(i): i — скільки днів тому від останнього дня ряду (0 — найновіший). */
const series = (views: (i: number) => number, days = HISTORY_DAYS, lagDays = 1): DailyViews[] =>
  Array.from({ length: days }, (_, i) => ({
    day: isoDay(NOW.getTime() - (lagDays + i) * DAY),
    views: views(i),
  }));
/** Детермінований шум ±20%. */
const noisy = (base: number, i: number) => Math.round(base * (1 + (((i * 7919) % 41) - 20) / 100));

describe("readTrend", () => {
  it("бачить тривале зростання", () => {
    const r = readTrend(
      series((i) => noisy(i < 7 ? 220 : 100, i)),
      NOW,
    );
    expect(r).toMatchObject({ status: "ok", spike: true, asOf: "2026-12-28", daysAbove: 7 });
    if (r.status === "ok") expect(r.ratio).toBeCloseTo(2.2, 1);
  });

  it("не реагує на рівний ряд із шумом і тижневим ритмом", () => {
    const r = readTrend(
      series((i) => noisy(i % 7 < 2 ? 160 : 100, i)),
      NOW,
    );
    expect(r).toMatchObject({ status: "ok", spike: false });
  });

  it("не вважає одноденну новину попитом", () => {
    const r = readTrend(
      series((i) => (i === 2 ? 3000 : 100)),
      NOW,
    );
    expect(r).toMatchObject({ status: "ok", spike: false, daysAbove: 1 });
  });

  it("старий пік у базовому періоді не ховає новий сплеск", () => {
    const r = readTrend(
      series((i) => (i < 7 ? 200 : i >= 21 && i < 28 ? 900 : 100)),
      NOW,
    );
    expect(r).toMatchObject({ status: "ok", spike: true, ratio: 2 });
  });

  it("не каже нічого, коли даних мало, вони старі, з пропуском або тему майже не читають", () => {
    const flat = () => 100;
    expect(readTrend([], NOW)).toEqual({ status: "insufficient_data", reason: "short_history" });
    expect(readTrend(series(flat, 40), NOW)).toEqual({
      status: "insufficient_data",
      reason: "short_history",
    });
    expect(readTrend(series(flat, HISTORY_DAYS, 8), NOW)).toEqual({
      status: "insufficient_data",
      reason: "stale",
    });
    expect(
      readTrend(
        series(flat).filter((_, i) => i !== 10),
        NOW,
      ),
    ).toEqual({ status: "insufficient_data", reason: "gaps" });
    expect(
      readTrend(
        series((i) => (i < 7 ? 20 : 2)),
        NOW,
      ),
    ).toEqual({ status: "insufficient_data", reason: "too_few_views" });
  });
});
