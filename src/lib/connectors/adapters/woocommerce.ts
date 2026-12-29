/**
 * WooCommerce REST API v3 (https://developer.woocommerce.com/docs/apis/rest-api/v3/).
 * Ключ: WooCommerce → Settings → Advanced → REST API. Для дій потрібен Read/Write.
 *
 * Покинуті кошики ядро WooCommerce не зберігає. Найближче — незавершені
 * оформлення: замовлення зі статусами checkout-draft, pending і failed.
 */
import { ConnectorError } from "../errors";
import { ConnectorHttp, splitCredentials } from "../http";
import {
  classifyStatus,
  currency,
  email,
  fromCents,
  fullName,
  isoDate,
  list,
  mapPage,
  need,
  num,
  obj,
  pageNumber,
  phone,
  RowError,
  str,
  statusOverride,
  stripHtml,
  toCents,
  type Raw,
} from "../normalize";
import { runSteps, unsupportedAction, type Step } from "../steps";
import type {
  ActionOf,
  AdapterContext,
  ConnectorAction,
  ConnectorEntity,
  EcommerceAdapter,
  EntityMap,
  JsonObject,
  Page,
  PreparedAction,
  PullRequest,
  RollbackData,
  UnifiedAbandonedCart,
  UnifiedCustomer,
  UnifiedLineItem,
  UnifiedOrder,
  UnifiedOrderStatus,
  UnifiedProduct,
} from "../types";

const LABEL = "WooCommerce";
/** «processing» у WooCommerce означає «оплату отримано». */
const STATUSES: Record<string, UnifiedOrderStatus> = {
  pending: "pending",
  "on-hold": "pending",
  processing: "paid",
  completed: "fulfilled",
  cancelled: "cancelled",
  failed: "cancelled",
  refunded: "refunded",
};
const PRICE_FIELDS = [
  "regular_price",
  "sale_price",
  "date_on_sale_from_gmt",
  "date_on_sale_to_gmt",
] as const;

export class WooCommerceAdapter implements EcommerceAdapter {
  readonly provider = "woocommerce";
  readonly entities = ["products", "customers", "orders", "abandoned_carts"] as const;
  readonly actions = ["create_promo_code", "update_prices"] as const;
  private readonly http: ConnectorHttp;
  private readonly base: string;
  private readonly auth: string;
  private shopCurrency: string | null = null;

  constructor(private readonly ctx: AdapterContext) {
    const [key, secret] = splitCredentials(ctx.credentials, "ck_…:cs_…");
    this.auth = `Basic ${btoa(`${key}:${secret}`)}`;
    this.base = siteUrl(ctx.config);
    this.http = new ConnectorHttp(this.provider, LABEL, ctx, 100);
  }

  private async call(
    path: string,
    params: Record<string, string | number> = {},
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
    json?: unknown,
  ): Promise<{ body: unknown; totalPages: number | null }> {
    const url = new URL(`${this.base}/wp-json/wc/v3${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const res = await this.http.send({
      method,
      url: url.toString(),
      json,
      headers: { Authorization: this.auth },
    });
    try {
      return { body: JSON.parse(res.text), totalPages: num(res.headers.get("x-wp-totalpages")) };
    } catch (cause) {
      throw new ConnectorError(
        method === "GET" ? "format_changed" : "outcome_unknown",
        "WooCommerce повернув не JSON. Перевірте адресу сайту і постійні посилання WordPress.",
        { provider: this.provider, cause },
      );
    }
  }

  async verify(): Promise<void> {
    await this.call("/orders", { per_page: 1 });
  }

  private async currency(): Promise<string> {
    if (!this.shopCurrency) {
      const { body } = await this.call("/data/currencies/current");
      this.shopCurrency = currency(obj(body).code);
      if (!this.shopCurrency) {
        throw new ConnectorError("format_changed", "WooCommerce не повідомив валюту магазину.");
      }
    }
    return this.shopCurrency;
  }

  async pull<E extends ConnectorEntity>(
    entity: E,
    request: PullRequest,
  ): Promise<Page<EntityMap[E]>> {
    const page = pageNumber(request.cursor);
    const load = async (path: string, max: number, extra: Record<string, string> = {}) => {
      const perPage = Math.min(request.limit ?? max, max);
      const since = path !== "/customers" && request.updatedSince;
      const { body, totalPages } = await this.call(path, {
        page,
        per_page: perPage,
        // Сортування за id: нові записи не зсувають ще не прочитані сторінки.
        orderby: "id",
        order: "asc",
        ...(since ? { modified_after: since, dates_are_gmt: "true" } : {}),
        ...extra,
      });
      if (!Array.isArray(body)) {
        throw new ConnectorError("format_changed", "WooCommerce повернув не список.");
      }
      const more = totalPages === null ? body.length === perPage : page < totalPages;
      return { rows: list(body), next: more ? String(page + 1) : null };
    };

    let result: Page<EntityMap[ConnectorEntity]>;
    if (entity === "products") {
      const cur = await this.currency();
      const { rows, next } = await load("/products", 50);
      const variants = new Map<string, Raw[]>();
      for (const r of rows) {
        if (r.type === "variable") variants.set(str(r.id) ?? "", await this.variations(r));
      }
      result = mapPage(rows, (r) => this.products(r, variants.get(str(r.id) ?? ""), cur), next);
    } else if (entity === "customers") {
      const { rows, next } = await load("/customers", 100);
      result = mapPage(rows, (r) => this.customer(r), next);
    } else if (entity === "orders") {
      const { rows, next } = await load("/orders", 100);
      result = mapPage(rows, (r) => this.order(r), next);
    } else {
      const { rows, next } = await load("/orders", 100, {
        status: "checkout-draft,pending,failed",
      });
      result = mapPage(rows, (r) => this.cart(r), next);
    }
    return result as Page<EntityMap[E]>;
  }

  private async variations(product: Raw): Promise<Raw[]> {
    const all: Raw[] = [];
    for (let page = 1; page <= 10; page++) {
      const { body } = await this.call(`/products/${str(product.id)}/variations`, {
        page,
        per_page: 100,
      });
      const rows = list(body);
      all.push(...rows);
      if (rows.length < 100) break;
    }
    return all;
  }

  private products(r: Raw, variations: Raw[] | undefined, cur: string): UnifiedProduct[] {
    const id = need(str(r.id), "id");
    const name = need(str(r.name), "name");
    const one = (v: Raw, variantId: string | null): UnifiedProduct => {
      const price = toCents(v.price);
      const regular = toCents(v.regular_price);
      const quantity = num(v.stock_quantity);
      const options = list(v.attributes)
        .map((a) => str(a.option))
        .filter(Boolean)
        .join(", ");
      return {
        externalId: id,
        variantExternalId: variantId,
        sku: str(v.sku),
        name: variantId && options ? `${name} (${options})` : name,
        description: stripHtml(str(r.short_description) ?? r.description),
        imageUrl: str(obj(v.image).src) ?? str(list(r.images)[0]?.src),
        priceCents: need(price, "price"),
        compareAtCents: regular !== null && price !== null && regular > price ? regular : null,
        // Є, коли в магазині увімкнено Cost of Goods Sold.
        costCents: toCents(obj(v.cost_of_goods_sold).total_value) || null,
        // Без обліку кількості знаємо напевно лише «немає в наявності».
        stock:
          quantity !== null
            ? Math.max(0, Math.floor(quantity))
            : v.stock_status === "outofstock"
              ? 0
              : null,
        currency: cur,
        isActive: r.status === "publish" && (variantId === null || v.status === "publish"),
        updatedAt: isoDate(v.date_modified_gmt),
      };
    };
    if (!variations || variations.length === 0) return [one(r, null)];
    // Варіант без ціни не продається, але не має ховати решту.
    const priced = variations.filter((v) => toCents(v.price) !== null);
    if (priced.length === 0) throw new RowError("Жоден варіант не має ціни");
    return priced.map((v) => one(v, need(str(v.id), "variation.id")));
  }

  private customer(r: Raw): UnifiedCustomer {
    const b = obj(r.billing);
    return {
      externalId: need(str(r.id), "id"),
      name: fullName(r.first_name, r.last_name) ?? fullName(b.first_name, b.last_name),
      email: email(r.email) ?? email(b.email),
      phone: phone(b.phone),
      tags: [],
      marketingConsent: null,
      createdAt: isoDate(r.date_created_gmt),
      updatedAt: isoDate(r.date_modified_gmt),
    };
  }

  private buyer(r: Raw): UnifiedOrder["customer"] {
    const b = obj(r.billing);
    return {
      // customer_id = 0 — гість; інакше всі гості злилися б в одного клієнта.
      externalId: num(r.customer_id) ? str(r.customer_id) : null,
      name: fullName(b.first_name, b.last_name),
      email: email(b.email),
      phone: phone(b.phone),
    };
  }

  private items(r: Raw): UnifiedLineItem[] {
    return list(r.line_items).map((i) => {
      const quantity = num(i.quantity) ?? 1;
      const cost = toCents(obj(i.cost_of_goods_sold).value);
      return {
        productExternalId: num(i.product_id) ? str(i.product_id) : null,
        variantExternalId: num(i.variation_id) ? str(i.variation_id) : null,
        sku: str(i.sku),
        name: str(i.name) ?? "—",
        quantity,
        unitPriceCents: need(toCents(i.price), "line_items.price"),
        unitCostCents: cost && quantity > 0 ? Math.round(cost / quantity) : null,
      };
    });
  }

  private order(r: Raw): UnifiedOrder | null {
    const raw = need(str(r.status), "status");
    // Чернетка оформлення — це покинутий кошик, а не замовлення.
    if (["checkout-draft", "auto-draft", "trash"].includes(raw)) return null;
    const id = need(str(r.id), "id");
    const refunds = list(r.refunds);
    return {
      externalId: id,
      number: str(r.number) ?? id,
      status: statusOverride(this.ctx.config, raw) ?? STATUSES[raw] ?? classifyStatus(raw),
      rawStatus: raw,
      currency: need(currency(r.currency), "currency"),
      totalCents: need(toCents(r.total), "total"),
      discountCents: toCents(r.discount_total),
      refundedCents: refunds.reduce((s, x) => s + Math.abs(toCents(x.total) ?? 0), 0),
      couponCodes: list(r.coupon_lines)
        .map((c) => str(c.code))
        .filter((c): c is string => c !== null),
      orderedAt: need(isoDate(r.date_created_gmt), "date_created_gmt"),
      updatedAt: isoDate(r.date_modified_gmt),
      customer: this.buyer(r),
      items: this.items(r),
      tags: [],
    };
  }

  private cart(r: Raw): UnifiedAbandonedCart | null {
    const items = this.items(r);
    if (items.length === 0) return null;
    return {
      externalId: need(str(r.id), "id"),
      customer: this.buyer(r),
      items,
      totalCents: need(toCents(r.total), "total"),
      currency: need(currency(r.currency), "currency"),
      recoveryUrl: str(r.payment_url),
      createdAt: need(isoDate(r.date_created_gmt), "date_created_gmt"),
      updatedAt: isoDate(r.date_modified_gmt),
    };
  }

  // ─── Дії ───────────────────────────────────────────────────────────────────

  async prepare(action: ConnectorAction): Promise<PreparedAction> {
    if (action.kind === "create_promo_code") return this.preparePromo(action);
    if (action.kind === "update_prices") return this.preparePrices(action);
    throw unsupportedAction(LABEL, action.kind);
  }

  private async couponByCode(code: string): Promise<Raw | null> {
    const { body } = await this.call("/coupons", { code: code.toLowerCase() });
    return list(body)[0] ?? null;
  }

  private async preparePromo(action: ActionOf<"create_promo_code">): Promise<PreparedAction> {
    const marker = `MARQ ${action.code}`;
    const existing = await this.couponByCode(action.code);
    if (existing && existing.description !== marker) {
      throw new ConnectorError("conflict", `Промокод ${action.code} уже існує в магазині.`);
    }
    return {
      rollback: { kind: "delete_coupon", code: action.code, marker },
      idempotent: true,
      commit: async () => {
        const again = await this.couponByCode(action.code);
        if (again) {
          const result: JsonObject = { couponId: str(again.id), code: action.code };
          return { result };
        }
        const { body } = await this.call("/coupons", {}, "POST", {
          code: action.code,
          description: marker,
          discount_type: action.discountType === "percent" ? "percent" : "fixed_cart",
          amount:
            action.discountType === "percent" ? String(action.value) : fromCents(action.value),
          individual_use: true,
          usage_limit: action.usageLimit,
          ...(action.customerEmail
            ? { email_restrictions: [action.customerEmail], usage_limit_per_user: 1 }
            : {}),
          // Зі зміщенням «Z»: без зони WooCommerce взяв би час сайту.
          date_expires: new Date(action.expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
        });
        const coupon = obj(body);
        const id = str(coupon.id);
        const expires = isoDate(coupon.date_expires_gmt);
        const wanted = Date.parse(action.expiresAt);
        // Безстроковий код у клієнтів гірший за відсутній: перевіряємо, що термін прийнято.
        if (!id || !expires || Math.abs(Date.parse(expires) - wanted) > 60_000) {
          if (id) await this.deleteCoupon(id);
          throw new ConnectorError(
            "rejected",
            "WooCommerce не зберіг термін дії промокоду, тож код видалено.",
          );
        }
        const result: JsonObject = { couponId: id, code: action.code, expiresAt: expires };
        return { result };
      },
    };
  }

  private async deleteCoupon(id: string): Promise<void> {
    await this.call(`/coupons/${encodeURIComponent(id)}`, { force: "true" }, "DELETE");
  }

  private pricePath(item: { externalId: string; variantExternalId?: string | null }): string {
    const product = `/products/${encodeURIComponent(item.externalId)}`;
    return item.variantExternalId
      ? `${product}/variations/${encodeURIComponent(item.variantExternalId)}`
      : product;
  }

  private async preparePrices(action: ActionOf<"update_prices">): Promise<PreparedAction> {
    const items: Array<{ path: string; before: JsonObject; after: JsonObject }> = [];
    for (const i of action.items) {
      const path = this.pricePath(i);
      const live = obj((await this.call(path)).body);
      if (live.type === "variable") {
        throw new ConnectorError(
          "rejected",
          `Товар ${i.externalId} має варіанти: ціну треба міняти на варіанті.`,
        );
      }
      if (str(live.regular_price) === null) {
        throw new ConnectorError("rejected", `У товару ${i.externalId} немає звичайної ціни.`);
      }
      const before: JsonObject = {};
      for (const f of PRICE_FIELDS) before[f] = str(live[f]) ?? (f.startsWith("date") ? null : "");
      items.push({
        path,
        before,
        after: {
          regular_price: fromCents(i.compareAtCents ?? i.priceCents),
          sale_price: i.compareAtCents ? fromCents(i.priceCents) : "",
          // Старий графік розпродажу вимкнув би нову ціну.
          date_on_sale_from_gmt: null,
          date_on_sale_to_gmt: null,
        },
      });
    }
    return {
      rollback: { kind: "restore_prices", items },
      idempotent: true,
      commit: async () => {
        await runSteps(
          items.map((i): Step => ({
            run: () => this.call(i.path, {}, "PUT", i.after),
            undo: () => this.call(i.path, {}, "PUT", i.before),
          })),
          this.provider,
        );
        return { result: { updated: items.length } };
      },
    };
  }

  async rollback(data: RollbackData): Promise<JsonObject> {
    if (data.kind === "delete_coupon" && typeof data.code === "string") {
      const coupon = await this.couponByCode(data.code);
      // Немає купона — отже, повертати вже нічого.
      if (!coupon) return { deleted: null };
      const id = str(coupon.id);
      if (coupon.description !== data.marker || !id) {
        throw new ConnectorError("conflict", `Промокод ${data.code} створено не в MARQ.`);
      }
      await this.deleteCoupon(id);
      return { deleted: id };
    }
    if (data.kind === "restore_prices") {
      const restored: string[] = [];
      const skipped: string[] = [];
      for (const i of list(data.items)) {
        const path = need(str(i.path), "path");
        const live = obj((await this.call(path)).body);
        const after = obj(i.after);
        const untouched =
          toCents(live.regular_price) === toCents(after.regular_price) &&
          toCents(live.sale_price) === toCents(after.sale_price);
        const already =
          toCents(live.regular_price) === toCents(obj(i.before).regular_price) &&
          toCents(live.sale_price) === toCents(obj(i.before).sale_price);
        if (already) restored.push(path);
        else if (untouched) {
          await this.call(path, {}, "PUT", i.before);
          restored.push(path);
        } else skipped.push(path);
      }
      if (restored.length === 0) {
        throw new ConnectorError("conflict", "Ціни вже змінив хтось інший. Відкат їх не чіпає.");
      }
      return { restored, skipped };
    }
    throw new ConnectorError("unsupported", `Невідомий план відкату WooCommerce: ${data.kind}`);
  }
}

/** WordPress може стояти в підпапці, тому шлях зберігаємо. */
function siteUrl(config: Record<string, unknown>): string {
  const raw = str(config.domain);
  if (!raw) throw new ConnectorError("bad_config", "Вкажіть адресу сайту WooCommerce.");
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    // Basic Auth через http віддав би ключ будь-кому в мережі.
    return `https://${u.host}${u.pathname.replace(/\/(wp-json.*)?$/, "")}`;
  } catch (cause) {
    throw new ConnectorError("bad_config", "Некоректна адреса сайту WooCommerce.", { cause });
  }
}
