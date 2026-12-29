import { describe, expect, it } from "vitest";
import {
  buildVerdict,
  classifyProducts,
  dormantCustomers,
  vipIds,
  type VerdictInput,
} from "./losses";
import type { AuditChurning, AuditProduct } from "./types";

const churner = (over: Partial<AuditChurning> = {}): AuditChurning => ({
  customerId: "c1",
  frequency: 4,
  monetaryCents: 400_000,
  recencyDays: 100,
  stage: "churning",
  runRate90dCents: 300_000,
  ...over,
});
const product = (over: Partial<AuditProduct> = {}): AuditProduct => ({
  productKey: "p1",
  name: "Сукня",
  stock: 100,
  unitsPerDay: 1,
  daysOfStock: 100,
  trend: "stable",
  unitsRecent: 30,
  unitsPrior: 30,
  revenueRecentCents: 300_000,
  revenuePriorCents: 300_000,
  ...over,
});
const now = new Date("2026-12-29T00:00:00Z");
const verdict = (over: Partial<VerdictInput>) =>
  buildVerdict({
    customers: [],
    churning: [],
    names: new Map([["c1", "Олена"]]),
    products: [],
    windowDays: 30,
    currency: "UAH",
    asOf: now,
    now,
    gaps: [],
    ...over,
  });

describe("dormantCustomers", () => {
  it("skips customers who are only slipping or gone for over a year", () => {
    const list = [
      churner(),
      churner({ customerId: "c2", stage: "slipping" }),
      churner({ customerId: "c3", recencyDays: 400 }),
    ];
    expect(dormantCustomers(list).map((c) => c.customerId)).toEqual(["c1"]);
  });
});

describe("classifyProducts", () => {
  it("separates stockouts, falling and at-risk products", () => {
    const r = classifyProducts([
      product({ productKey: "out", stock: 0, daysOfStock: 0, trend: "falling" }),
      product({ productKey: "dead", stock: 0, unitsPerDay: 0 }),
      product({ productKey: "fall", trend: "falling" }),
      product({ productKey: "risk", stock: 5, daysOfStock: 5 }),
      product({ productKey: "ok" }),
    ]);
    expect(r.stockout.map((p) => p.productKey)).toEqual(["out"]);
    expect(r.falling.map((p) => p.productKey)).toEqual(["fall"]);
    expect(r.atRisk.map((p) => p.productKey)).toEqual(["risk"]);
  });
  it("does not call unknown stock a stockout", () => {
    expect(classifyProducts([product({ stock: null, daysOfStock: null })])).toEqual({
      stockout: [],
      falling: [],
      atRisk: [],
    });
  });
});

describe("buildVerdict", () => {
  const out = product({ productKey: "out", stock: 0, daysOfStock: 0 });
  const fall = product({ productKey: "f", trend: "falling", revenueRecentCents: 100_000 });

  it("takes the larger side instead of adding overlapping losses", () => {
    const v = verdict({ customers: [churner()], churning: [churner()], products: [out, fall] });
    expect(v.losses.dormant.monthlyCents).toBe(100_000);
    expect(v.losses.stockout.monthlyCents).toBe(300_000);
    expect(v.losses.falling.monthlyCents).toBe(200_000);
    expect(v.monthlyLossCents).toBe(500_000);
    expect(v.steps.map((s) => s.kind)).toEqual(["stockout", "falling", "dormant"]);
    expect(v.steps[2].examples).toEqual(["Олена"]);
  });
  it("scales the falling loss to a month", () => {
    expect(verdict({ products: [fall], windowDays: 60 }).monthlyLossCents).toBe(100_000);
  });
  it("fills steps with real opportunities only", () => {
    const oneTime = { customerId: "c2", frequency: 1, monetaryCents: 5_000, recencyDays: 60 };
    const v = verdict({ customers: [churner(), oneTime], churning: [churner()] });
    expect(v.steps.map((s) => s.kind)).toEqual(["dormant", "one_time"]);
    expect(v.steps[1].monthlyLossCents).toBeNull();
  });
  it("says healthy only when both sides were checked", () => {
    expect(verdict({ products: [product()] }).outcome).toBe("healthy");
    expect(verdict({ gaps: ["no_line_items"] }).outcome).toBe("insufficient");
  });
});

describe("vipIds", () => {
  it("keeps the top fifth by spend", () => {
    const list = Array.from({ length: 10 }, (_, i) =>
      churner({ customerId: `c${i}`, monetaryCents: i * 100 }),
    );
    expect([...vipIds(list)].sort()).toEqual(["c8", "c9"]);
  });
});
