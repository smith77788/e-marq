/**
 * Етапи живого аудиту. Кожна подія описує вже виконану роботу над реальними
 * даними: штучних пауз і заздалегідь записаних чисел тут немає.
 */
import { buildVerdict, classifyProducts, dormantCustomers, vipIds } from "./losses";
import type {
  AuditChurning,
  AuditCustomer,
  AuditEvent,
  AuditGap,
  AuditProduct,
  AuditStageDetail,
  AuditStageId,
  AuditStageStatus,
} from "./types";

type SaleStatus = "pending" | "paid" | "fulfilled" | "cancelled" | "refunded";
export type AuditOrderItem = {
  productKey: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
};
export type AuditOrder = {
  id: string;
  customerId: string | null;
  /** Коли покупку зроблено насправді, а не коли її імпортували. */
  placedAt: string;
  status: SaleStatus;
  currency: string;
  totalCents: number;
  items: AuditOrderItem[];
};
export type AuditCatalogItem = {
  productKey: string;
  productId: string | null;
  name: string;
  stock: number | null;
  priceCents: number | null;
};

export type ImportProgress = {
  active: boolean;
  /** Останній імпорт завершився помилкою. */
  failed: boolean;
  processed: number;
  total: number;
};
export type Page<T> = { rows: T[]; total: number };

export interface AuditSource {
  /** Стан імпортів, що тривають. Викликається, доки active === true. */
  importProgress(): Promise<ImportProgress>;
  orders(): AsyncIterable<Page<AuditOrder>>;
  items(): AsyncIterable<Page<{ orderId: string; item: AuditOrderItem }>>;
  customerNames(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  catalog(): AsyncIterable<Page<AuditCatalogItem>>;
}

type Status = "ok" | "insufficient_data";
export interface AuditAnalytics {
  rfm(
    orders: AuditOrder[],
    asOf: Date,
  ): { status: Status; customers: AuditCustomer[]; churning: AuditChurning[] };
  products(
    orders: AuditOrder[],
    catalog: AuditCatalogItem[],
    asOf: Date,
  ): { status: Status; demand: AuditProduct[] };
  /** Довжина періоду, з яким порівнюється попит. */
  windowDays: number;
}

export type PipelineOptions = {
  now?: Date;
  maxOrders?: number;
  importPollMs?: number;
  importTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

const DAY_MS = 86_400_000;
const MIN_HISTORY_DAYS = 60;

function stage(
  id: AuditStageId,
  status: AuditStageStatus,
  detail: AuditStageDetail = {},
): AuditEvent {
  return { type: "stage", stage: id, status, detail };
}

/** Валюта, у якій магазин отримав найбільше замовлень. */
function mainCurrency(orders: readonly AuditOrder[]): string {
  const counts = new Map<string, number>();
  for (const o of orders) counts.set(o.currency, (counts.get(o.currency) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "UAH";
}

export async function* runAudit(
  source: AuditSource,
  analytics: AuditAnalytics,
  options: PipelineOptions = {},
): AsyncGenerator<AuditEvent> {
  const now = options.now ?? new Date();
  const maxOrders = options.maxOrders ?? 100_000;
  const pollMs = options.importPollMs ?? 1_500;
  const importTimeoutMs = options.importTimeoutMs ?? 5 * 60_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const gaps = new Set<AuditGap>();

  // 1. Імпорт, що ще триває.
  let progress = await source.importProgress();
  if (progress.active) {
    for (let waited = 0; progress.active; waited += pollMs) {
      if (waited >= importTimeoutMs) {
        yield {
          type: "error",
          message: "Імпорт ще триває. Запустіть аудит, коли він завершиться в журналі імпортів.",
        };
        return;
      }
      yield stage("import", "running", { processed: progress.processed, total: progress.total });
      await sleep(pollMs);
      progress = await source.importProgress();
    }
    if (!progress.failed) {
      yield stage("import", "done", { processed: progress.processed, total: progress.total });
    }
  }
  if (progress.failed) {
    gaps.add("import_failed");
    yield stage("import", "skipped", { gap: "import_failed" });
  }

  // 2. Замовлення.
  yield stage("orders", "running");
  const loaded: AuditOrder[] = [];
  for await (const page of source.orders()) {
    for (const o of page.rows) if (Date.parse(o.placedAt) <= now.getTime()) loaded.push(o);
    yield stage("orders", "running", { processed: loaded.length, total: page.total });
    if (loaded.length >= maxOrders) {
      if (page.total > loaded.length) gaps.add("truncated");
      break;
    }
  }
  if (loaded.length === 0) {
    gaps.add("no_orders");
    for (const id of ["orders", "customers", "products", "losses"] as const) {
      yield stage(id, "skipped", { gap: "no_orders" });
    }
    yield {
      type: "verdict",
      verdict: buildVerdict({
        customers: [],
        churning: [],
        names: new Map(),
        products: [],
        windowDays: analytics.windowDays,
        currency: "UAH",
        asOf: null,
        now,
        gaps: [...gaps],
      }),
    };
    return;
  }
  const currency = mainCurrency(loaded);
  const orders = loaded.filter((o) => o.currency === currency);
  if (orders.length < loaded.length) gaps.add("other_currency");

  // Відлік ведемо від останнього продажу: інакше у файлі тримісячної
  // давності всі клієнти виглядали б сплячими.
  let first = Infinity;
  let last = -Infinity;
  for (const o of orders) {
    const at = Date.parse(o.placedAt);
    first = Math.min(first, at);
    last = Math.max(last, at);
  }
  const asOf = new Date(last);
  const historyDays = Math.floor((last - first) / DAY_MS);
  const enoughHistory = historyDays >= MIN_HISTORY_DAYS;
  if (!enoughHistory) gaps.add("short_history");
  yield stage("orders", "done", {
    processed: loaded.length,
    total: loaded.length,
    facts: { historyDays },
  });

  // Мало історії за часом чи мало самих замовлень: різні поради власнику.
  const thinData: AuditGap = enoughHistory ? "few_orders" : "short_history";

  // 3. Клієнти.
  yield stage("customers", "running", { total: orders.length });
  const rfm = enoughHistory ? analytics.rfm(orders, asOf) : null;
  const customers = rfm?.status === "ok" ? rfm.customers : [];
  const churning = rfm?.status === "ok" ? rfm.churning : [];
  let names: ReadonlyMap<string, string> = new Map();
  if (rfm?.status === "ok") {
    if (!customers.some((c) => c.frequency >= 2)) gaps.add("no_repeat_customers");
    const vips = vipIds(customers);
    const dormant = dormantCustomers(churning);
    names = await source.customerNames(exampleCandidates(dormant, customers));
    yield stage("customers", "done", {
      processed: customers.length,
      facts: {
        customers: customers.length,
        dormant: dormant.length,
        dormantVip: dormant.filter((c) => vips.has(c.customerId)).length,
      },
    });
  } else {
    gaps.add(thinData);
    yield stage("customers", "skipped", { gap: thinData });
  }

  // 4. Товари.
  let products: AuditProduct[] = [];
  if (enoughHistory) {
    yield stage("products", "running");
    const byId = new Map(orders.map((o) => [o.id, o]));
    let seen = 0;
    let matched = 0;
    for await (const page of source.items()) {
      seen += page.rows.length;
      for (const { orderId, item } of page.rows) {
        const target = byId.get(orderId);
        if (!target) continue;
        target.items.push(item);
        matched++;
      }
      yield stage("products", "running", { processed: seen, total: page.total });
    }
    if (matched === 0) {
      gaps.add("no_line_items");
      yield stage("products", "skipped", { gap: "no_line_items" });
    } else {
      let catalog: AuditCatalogItem[] = [];
      for await (const page of source.catalog()) catalog.push(...page.rows);
      // Імпорт без колонки залишку пише 0 усім товарам. Це «не знаємо», а не дефіцит.
      if (!catalog.some((p) => (p.stock ?? 0) > 0)) {
        gaps.add("no_stock");
        catalog = catalog.map((p) => ({ ...p, stock: null }));
      }
      const result = analytics.products(orders, catalog, asOf);
      if (result.status === "ok") {
        products = result.demand;
        const { stockout, falling, atRisk } = classifyProducts(products);
        yield stage("products", "done", {
          processed: products.length,
          facts: {
            products: products.length,
            stockout: stockout.length,
            atRisk: atRisk.length,
            falling: falling.length,
          },
        });
      } else {
        gaps.add(thinData);
        yield stage("products", "skipped", { gap: thinData });
      }
    }
  } else {
    yield stage("products", "skipped", { gap: "short_history" });
  }

  // 5. Втрати.
  yield stage("losses", "running");
  const verdict = buildVerdict({
    customers,
    churning,
    names,
    products,
    windowDays: analytics.windowDays,
    currency,
    asOf,
    now,
    gaps: [...gaps],
  });
  yield stage("losses", verdict.outcome === "insufficient" ? "skipped" : "done");
  yield { type: "verdict", verdict };
}

/** Імена потрібні лише для прикладів, тому тягнемо їх для найпомітніших покупців. */
function exampleCandidates(
  dormant: readonly AuditChurning[],
  customers: readonly AuditCustomer[],
): string[] {
  const top = <T extends AuditCustomer>(list: readonly T[], weight: (c: T) => number) =>
    [...list]
      .sort((a, b) => weight(b) - weight(a))
      .slice(0, 20)
      .map((c) => c.customerId);
  return [
    ...new Set([
      ...top(dormant, (c) => c.runRate90dCents),
      ...top(
        customers.filter((c) => c.frequency === 1),
        (c) => c.monetaryCents,
      ),
    ]),
  ];
}
