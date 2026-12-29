import { describe, expect, it } from "vitest";
import { buildRevenueForecast } from "./forecast";

describe("buildRevenueForecast", () => {
  it("is flat at zero with nothing approved", () => {
    expect(buildRevenueForecast([]).every((p) => p.cents === 0)).toBe(true);
  });

  it("adds proposals up, each capped at its own horizon", () => {
    const points = buildRevenueForecast([
      { expectedRevenueCents: 10_000, horizonDays: 10 },
      { expectedRevenueCents: 30_000, horizonDays: 30 },
    ]);
    expect(points[0].cents).toBe(0);
    expect(points[5].cents).toBe(10_000);
    expect(points[30].cents).toBe(40_000);
  });
});
