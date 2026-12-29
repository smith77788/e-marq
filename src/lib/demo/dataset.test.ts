import { describe, expect, it } from "vitest";
import { buildDemoDataset } from "./dataset";

const now = new Date("2026-12-29T10:00:00Z");
function build() {
  let n = 0;
  return buildDemoDataset({ now, uuid: () => `id-${n++}` });
}
const DAY = 86_400_000;

describe("buildDemoDataset", () => {
  const data = build();

  it("is deterministic", () => {
    expect(build()).toEqual(data);
  });

  it("has consistent references, unique ids and exact order totals", () => {
    const productIds = new Set(data.products.map((p) => p.id));
    const customerIds = new Set(data.customers.map((c) => c.id));
    const totals = new Map<string, number>();
    for (const item of data.items) {
      expect(productIds.has(item.product_id)).toBe(true);
      totals.set(
        item.order_id,
        (totals.get(item.order_id) ?? 0) + item.quantity * item.unit_price_cents,
      );
    }
    for (const order of data.orders) {
      expect(customerIds.has(order.customer_id)).toBe(true);
      expect(totals.get(order.id)).toBe(order.total_cents);
      expect(Date.parse(order.created_at)).toBeLessThan(now.getTime());
    }
    const ids = [...productIds, ...customerIds, ...data.orders.map((o) => o.id)];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("only uses addresses that cannot reach a person", () => {
    for (const c of data.customers) expect(c.email).toMatch(/@example\.com$/);
    expect(new Set(data.customers.map((c) => c.email)).size).toBe(data.customers.length);
  });

  it("contains lapsed loyal customers, an ongoing stockout and a frequent pair", () => {
    const byCustomer = new Map<string, number[]>();
    for (const o of data.orders) {
      const days = (now.getTime() - Date.parse(o.created_at)) / DAY;
      byCustomer.set(o.customer_id, [...(byCustomer.get(o.customer_id) ?? []), days]);
    }
    const lapsed = [...byCustomer.values()].filter((d) => d.length >= 4 && Math.min(...d) > 60);
    expect(lapsed.length).toBe(41);

    const recent = new Set(
      data.orders
        .filter((o) => now.getTime() - Date.parse(o.created_at) <= 30 * DAY)
        .map((o) => o.id),
    );
    const hoodie = data.products.find((p) => p.sku === "TN-HUD-01")!;
    const sold = data.items
      .filter((i) => i.product_id === hoodie.id && recent.has(i.order_id))
      .reduce((s, i) => s + i.quantity, 0);
    expect(hoodie.stock / (sold / 30)).toBeLessThan(8);

    const ordersWith = (sku: string) => {
      const id = data.products.find((p) => p.sku === sku)!.id;
      return new Set(data.items.filter((i) => i.product_id === id).map((i) => i.order_id));
    };
    const dress = ordersWith("TN-SUK-01");
    const belt = ordersWith("TN-POY-01");
    const both = [...dress].filter((id) => belt.has(id)).length;
    expect(both / dress.size).toBeGreaterThan(0.3);
  });
});
