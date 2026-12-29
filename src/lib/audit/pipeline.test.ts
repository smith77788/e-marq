import { describe, expect, it, vi } from "vitest";
import {
  runAudit,
  type AuditAnalytics,
  type AuditOrder,
  type AuditSource,
  type Page,
  type PipelineOptions,
} from "./pipeline";
import { encodeSse, readSse } from "./sse";
import type { AuditEvent } from "./types";
import { auditReducer, INITIAL_AUDIT_STATE } from "./useLiveAudit";

vi.mock("@/lib/auth/ensureSession", () => ({ authHeaders: async () => ({}) }));

const NOW = new Date("2026-12-29T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const order = (id: string, days: number, over: Partial<AuditOrder> = {}): AuditOrder => ({
  id,
  customerId: null,
  placedAt: daysAgo(days).toISOString(),
  status: "paid",
  currency: "UAH",
  totalCents: 10_000,
  items: [],
  ...over,
});
async function* once<T>(rows: T[], total = rows.length): AsyncGenerator<Page<T>> {
  if (rows.length) yield { rows, total };
}
const source = (over: Partial<AuditSource> = {}): AuditSource => ({
  importProgress: async () => ({ active: false, failed: false, processed: 0, total: 0 }),
  orders: () => once([order("a", 100), order("b", 1)]),
  items: () =>
    once([
      {
        orderId: "a",
        item: { productKey: "p", name: "Сукня", quantity: 1, unitPriceCents: 10_000 },
      },
    ]),
  customerNames: async () => new Map(),
  catalog: () =>
    once([{ productKey: "p", productId: "p", name: "Сукня", stock: 0, priceCents: 10_000 }]),
  ...over,
});
const analytics = (over: Partial<AuditAnalytics> = {}): AuditAnalytics => ({
  rfm: () => ({ status: "ok", customers: [], churning: [] }),
  products: () => ({ status: "ok", demand: [] }),
  windowDays: 30,
  ...over,
});
async function collect(s: AuditSource, a = analytics(), o: PipelineOptions = {}) {
  const events: AuditEvent[] = [];
  for await (const e of runAudit(s, a, { now: NOW, sleep: async () => {}, ...o })) events.push(e);
  return events;
}
const verdictOf = (events: AuditEvent[]) => {
  const last = events[events.length - 1];
  if (last.type !== "verdict") throw new Error(`expected verdict, got ${last.type}`);
  return last.verdict;
};

describe("runAudit", () => {
  it("reports each page as it arrives", async () => {
    const events = await collect(
      source({
        orders: async function* () {
          yield { rows: [order("a", 100)], total: 2 };
          yield { rows: [order("b", 1)], total: 2 };
        },
      }),
    );
    const progress = events.flatMap((e) =>
      e.type === "stage" && e.stage === "orders" && e.detail.total ? [e.detail.processed] : [],
    );
    expect(progress).toEqual([1, 2, 2]);
  });

  it("waits for a running import and shows its real row counts", async () => {
    const importProgress = vi
      .fn()
      .mockResolvedValueOnce({ active: true, failed: false, processed: 0, total: 50 })
      .mockResolvedValueOnce({ active: true, failed: false, processed: 20, total: 50 })
      .mockResolvedValue({ active: false, failed: false, processed: 50, total: 50 });
    const events = await collect(source({ importProgress }));
    expect(
      events.flatMap((e) =>
        e.type === "stage" && e.stage === "import" ? [e.detail.processed] : [],
      ),
    ).toEqual([0, 20, 50]);
  });

  it("stops with a clear message when the import never finishes", async () => {
    const events = await collect(
      source({
        importProgress: async () => ({ active: true, failed: false, processed: 1, total: 9 }),
      }),
      analytics(),
      { importPollMs: 100, importTimeoutMs: 300 },
    );
    expect(events[events.length - 1].type).toBe("error");
  });

  it("gives no verdict figure without orders", async () => {
    const v = verdictOf(await collect(source({ orders: () => once<AuditOrder>([]) })));
    expect(v).toMatchObject({ outcome: "insufficient", monthlyLossCents: 0, gaps: ["no_orders"] });
  });

  it("refuses to judge history that spans one day", async () => {
    const rfm = vi.fn(analytics().rfm);
    const v = verdictOf(
      await collect(
        source({ orders: () => once([order("a", 1), order("b", 1)]) }),
        analytics({ rfm }),
      ),
    );
    expect(v.gaps).toContain("short_history");
    expect(rfm).not.toHaveBeenCalled();
  });

  it("measures from the last sale, not from today", async () => {
    const rfm = vi.fn(analytics().rfm);
    const v = verdictOf(
      await collect(
        source({ orders: () => once([order("a", 200), order("b", 90)]) }),
        analytics({ rfm }),
      ),
    );
    expect(rfm).toHaveBeenCalledWith(expect.anything(), daysAgo(90));
    expect(v.isStale).toBe(true);
  });

  it("does not mix currencies", async () => {
    const rfm = vi.fn(analytics().rfm);
    const v = verdictOf(
      await collect(
        source({
          orders: () => once([order("a", 100), order("b", 1), order("c", 2, { currency: "USD" })]),
        }),
        analytics({ rfm }),
      ),
    );
    expect(rfm.mock.calls[0][0].map((o) => o.id)).toEqual(["a", "b"]);
    expect(v.gaps).toContain("other_currency");
  });

  it("treats a catalog of zeros as unknown stock", async () => {
    const products = vi.fn(analytics().products);
    const v = verdictOf(await collect(source(), analytics({ products })));
    expect(products.mock.calls[0][1][0].stock).toBeNull();
    expect(v.gaps).toContain("no_stock");
  });

  it("attaches line items to their orders", async () => {
    const products = vi.fn(analytics().products);
    await collect(source(), analytics({ products }));
    expect(products.mock.calls[0][0].map((o) => o.items.length)).toEqual([1, 0]);
  });

  it("explains insufficient data instead of a number", async () => {
    const v = verdictOf(
      await collect(
        source(),
        analytics({ rfm: () => ({ status: "insufficient_data", customers: [], churning: [] }) }),
      ),
    );
    expect(v).toMatchObject({ outcome: "insufficient", monthlyLossCents: 0 });
    expect(v.gaps).toContain("few_orders");
  });

  it("reports a failed import", async () => {
    const events = await collect(
      source({
        importProgress: async () => ({ active: false, failed: true, processed: 0, total: 5 }),
        orders: () => once<AuditOrder>([]),
      }),
    );
    expect(verdictOf(events).gaps).toEqual(["import_failed", "no_orders"]);
  });

  it("ignores orders dated in the future", async () => {
    const v = verdictOf(
      await collect(
        source({ orders: () => once([order("a", 100), order("b", 1), order("c", -5)]) }),
      ),
    );
    expect(v.asOf).toBe(daysAgo(1).toISOString());
  });
});

describe("SSE", () => {
  it("survives chunks that split frames and Cyrillic characters", async () => {
    const events: AuditEvent[] = [
      { type: "stage", stage: "orders", status: "running", detail: { processed: 1 } },
      { type: "error", message: "Немає зв’язку" },
    ];
    const bytes = new TextEncoder().encode(`: ping\n\n${events.map(encodeSse).join("")}`);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
        c.close();
      },
    });
    const out: AuditEvent[] = [];
    for await (const e of readSse(body)) out.push(e);
    expect(out).toEqual(events);
  });
});

describe("auditReducer", () => {
  it("clears the previous result on restart", () => {
    const failed = auditReducer(INITIAL_AUDIT_STATE, { type: "error", message: "x" });
    expect(auditReducer(failed, { type: "start" })).toMatchObject({
      phase: "running",
      error: null,
      stages: {},
    });
  });
});
