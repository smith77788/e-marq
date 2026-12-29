import { describe, expect, it } from "vitest";
import { buildMarketContext } from "./promptContext";
import { buildRadarView, formatGap, type MarketRadar, type MarketRow } from "./radar";

const row = (r: Partial<MarketRow> & { metric: string }): MarketRow => ({
  dimension: "",
  currency: "",
  own: null,
  market: null,
  scope: r.market == null ? null : "UA",
  stores_band: r.market == null ? null : "5-9",
  ...r,
});
const radar = (rows: MarketRow[], over: Partial<MarketRadar> = {}): MarketRadar => ({
  niche: "footwear",
  region: "UA",
  share: true,
  verified: true,
  snapshot_date: "2026-12-28",
  rows,
  ...over,
});
const only = (r: MarketRow) => {
  const c = buildRadarView(radar([r])).comparisons[0];
  if (!c) throw new Error("no comparison");
  return c;
};

describe("buildRadarView", () => {
  it("compares money relatively", () => {
    const c = only(row({ metric: "aov", currency: "UAH", own: 98_400, market: 120_000 }));
    expect(c).toMatchObject({ gap: { value: -18, unit: "percent" }, verdict: "behind" });
    expect(formatGap(c)).toBe("на 18% нижче ринку");
  });

  it("treats fewer returns as better and measures shares in points", () => {
    const c = only(row({ metric: "return_rate", own: 0.021, market: 0.06 }));
    expect(c).toMatchObject({ gap: { value: -3.9, unit: "points" }, verdict: "ahead" });
  });

  it("calls a small difference even", () => {
    expect(only(row({ metric: "aov", currency: "UAH", own: 104, market: 100 })).verdict).toBe(
      "even",
    );
  });

  it("gives no verdict when either side is unknown", () => {
    expect(only(row({ metric: "aov", currency: "UAH", own: 100 }))).toMatchObject({
      gap: null,
      verdict: null,
    });
    expect(only(row({ metric: "aov", currency: "UAH", market: 100 })).verdict).toBeNull();
  });

  it("names a best Viber day only with enough days and a clear leader", () => {
    const day = (d: string, market: number) =>
      row({ metric: "viber_conversion", dimension: d, market });
    const best = (rows: MarketRow[]) => buildRadarView(radar(rows)).bestViberDay;
    expect(best([day("1", 0.02), day("4", 0.05)])).toBeNull();
    expect(best([day("1", 0.05), day("2", 0.02), day("4", 0.05)])).toBeNull();
    expect(best([day("1", 0.02), day("2", 0.03), day("4", 0.05)])).toEqual({
      weekday: 4,
      market: 0.05,
    });
  });
});

describe("buildMarketContext", () => {
  it("says nothing about the market without data, and says why", () => {
    expect(buildMarketContext(radar([], { niche: null }))).toEqual({
      status: "insufficient_data",
      reason: "profile_missing",
    });
    expect(
      buildMarketContext(radar([row({ metric: "aov", currency: "UAH", own: 100 })])),
    ).toMatchObject({ reason: "not_enough_stores" });
    expect(
      buildMarketContext(radar([row({ metric: "aov", currency: "UAH", market: 100 })])),
    ).toMatchObject({ reason: "store_history_too_short" });
  });

  it("puts only computed figures into the prompt", () => {
    const ctx = buildMarketContext(
      radar([row({ metric: "aov", currency: "UAH", own: 98_400, market: 120_000 })]),
    );
    if (ctx.status !== "ok") throw new Error(ctx.reason);
    expect(ctx.facts).toEqual([
      {
        metric: "aov",
        unit: "money",
        currency: "UAH",
        ownValue: 98_400,
        marketMedian: 120_000,
        gapPct: -18,
        gapUnit: "percent",
        niche: "footwear",
        region: "UA",
      },
    ]);
    const text = ctx.promptBlock.replace(/[\u00a0\u202f]/g, " ");
    expect(text).toContain("у магазину 984 ₴, типово в ніші 1 200 ₴ (Україна), на 18% нижче ринку");
  });
});
