/**
 * Читання даних магазину для аудиту. Працює від імені користувача, тож
 * доступ до чужого магазину відсікає RLS, а не код.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { AuditCatalogItem, AuditOrder, AuditOrderItem, AuditSource, Page } from "./pipeline";

const PAGE_SIZE = 1000;
/** Імпорт, який «триває» довше, вважаємо покинутим і не чекаємо на нього. */
const IMPORT_FRESH_MS = 30 * 60_000;
const SALE_STATUSES = ["paid", "fulfilled"] as const;

/** Той самий ключ, що й у src/lib/analytics. */
function productKey(productId: string | null, sku: string | null, name: string): string {
  return productId ?? (sku ? `sku:${sku}` : `name:${name.trim().toLowerCase()}`);
}

type Row = { id: string };
type PageResult<T> = { data: T[] | null; count: number | null; error: { message: string } | null };

/** Посторінкове читання за id: без OFFSET, тож великі таблиці не сповільнюються. */
async function* pages<R extends Row, T>(
  fetchPage: (afterId: string | null) => PromiseLike<PageResult<R>>,
  map: (row: R) => T,
): AsyncGenerator<Page<T>> {
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const { data, count, error } = await fetchPage(after);
    if (error) throw new Error(error.message);
    if (after === null) total = count ?? 0;
    const rows = data ?? [];
    if (rows.length === 0) return;
    yield { rows: rows.map(map), total };
    if (rows.length < PAGE_SIZE) return;
    after = rows[rows.length - 1].id;
  }
}

export function createSupabaseSource(
  sb: SupabaseClient<Database>,
  tenantId: string,
  now: Date = new Date(),
): AuditSource {
  return {
    async importProgress() {
      const { data, error } = await sb
        .from("import_jobs")
        .select("status, rows_total, rows_imported, rows_skipped, rows_failed")
        .eq("tenant_id", tenantId)
        .gte("created_at", new Date(now.getTime() - IMPORT_FRESH_MS).toISOString())
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      const jobs = data ?? [];
      return {
        active: jobs.some((j) => j.status === "queued" || j.status === "running"),
        failed: jobs[0]?.status === "failed",
        processed: jobs.reduce((s, j) => s + j.rows_imported + j.rows_skipped + j.rows_failed, 0),
        total: jobs.reduce((s, j) => s + j.rows_total, 0),
      };
    },

    orders: () =>
      pages(
        (after) => {
          let q = sb
            .from("orders")
            .select(
              "id, created_at, total_cents, currency, status, customer_id",
              after === null ? { count: "exact" } : undefined,
            )
            .eq("tenant_id", tenantId)
            .in("status", [...SALE_STATUSES]);
          if (after !== null) q = q.gt("id", after);
          return q.order("id").limit(PAGE_SIZE);
        },
        (o): AuditOrder => ({
          id: o.id,
          customerId: o.customer_id,
          placedAt: o.created_at,
          status: o.status,
          currency: o.currency,
          totalCents: o.total_cents,
          items: [],
        }),
      ),

    items: () =>
      pages(
        (after) => {
          let q = sb
            .from("order_items")
            .select(
              "id, order_id, product_id, sku, product_name, quantity, unit_price_cents",
              after === null ? { count: "exact" } : undefined,
            )
            .eq("tenant_id", tenantId);
          if (after !== null) q = q.gt("id", after);
          return q.order("id").limit(PAGE_SIZE);
        },
        (i): { orderId: string; item: AuditOrderItem } => ({
          orderId: i.order_id,
          item: {
            productKey: productKey(i.product_id, i.sku, i.product_name),
            name: i.product_name,
            quantity: i.quantity,
            unitPriceCents: i.unit_price_cents,
          },
        }),
      ),

    async customerNames(ids) {
      if (ids.length === 0) return new Map();
      const { data, error } = await sb
        .from("customers")
        .select("id, name")
        .eq("tenant_id", tenantId)
        .in("id", [...ids]);
      if (error) throw new Error(error.message);
      return new Map((data ?? []).flatMap((c) => (c.name ? [[c.id, c.name] as const] : [])));
    },

    catalog: () =>
      pages(
        (after) => {
          let q = sb
            .from("products")
            .select("id, name, stock, price_cents", after === null ? { count: "exact" } : undefined)
            .eq("tenant_id", tenantId)
            .eq("is_active", true);
          if (after !== null) q = q.gt("id", after);
          return q.order("id").limit(PAGE_SIZE);
        },
        (p): AuditCatalogItem => ({
          productKey: p.id,
          productId: p.id,
          name: p.name,
          stock: p.stock,
          priceCents: p.price_cents,
        }),
      ),
  };
}
