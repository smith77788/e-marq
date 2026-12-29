/**
 * Shopify GraphQL Admin API. REST у Shopify застарілий, тому лише GraphQL.
 *
 * Ключ доступу — одне з двох:
 *  - `shpat_…`: токен старого custom app;
 *  - `client_id:client_secret` застосунку з Dev Dashboard. З 1 січня 2026 Shopify не
 *    дає створювати старі custom apps; токен отримуємо самі, він живе добу.
 *
 * Без дозволу read_all_orders Shopify віддає замовлення лише за останні 60 днів.
 */
import { ConnectorError } from "../errors";
import { ConnectorHttp, hostFrom, requireKey, splitCredentials } from "../http";
import {
  currency,
  email,
  fromCents,
  isoDate,
  list,
  mapPage,
  need,
  num,
  obj,
  phone,
  statusOverride,
  str,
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

const API_VERSION = "2026-10";
const LABEL = "Shopify";
const MONEY = "{ shopMoney { amount currencyCode } }";
const LINE_ITEMS = `pageInfo { hasNextPage endCursor }
  nodes { title quantity sku discountedUnitPriceSet ${MONEY} variant { id } product { id } }`;
const PERSON = "id displayName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber }";

const QUERIES: Record<ConnectorEntity, { root: string; query: string }> = {
  products: {
    root: "productVariants",
    query: `query($first: Int!, $after: String, $query: String) {
      shop { currencyCode }
      productVariants(first: $first, after: $after, query: $query) {
        pageInfo { hasNextPage endCursor }
        nodes { id title sku price compareAtPrice inventoryQuantity updatedAt
          inventoryItem { tracked unitCost { amount } }
          product { id title status description(truncateAt: 2000)
            featuredMedia { preview { image { url } } } } } } }`,
  },
  customers: {
    root: "customers",
    query: `query($first: Int!, $after: String, $query: String) {
      customers(first: $first, after: $after, query: $query) {
        pageInfo { hasNextPage endCursor }
        nodes { ${PERSON} tags createdAt updatedAt
          consent: defaultEmailAddress { marketingState } } } }`,
  },
  orders: {
    root: "orders",
    query: `query($first: Int!, $after: String, $query: String) {
      orders(first: $first, after: $after, query: $query) {
        pageInfo { hasNextPage endCursor }
        nodes { id name email phone processedAt createdAt updatedAt cancelledAt
          displayFinancialStatus displayFulfillmentStatus discountCodes tags
          totalPriceSet ${MONEY} totalDiscountsSet ${MONEY} totalRefundedSet ${MONEY}
          customer { ${PERSON} }
          lineItems(first: 50) { ${LINE_ITEMS} } } } }`,
  },
  abandoned_carts: {
    root: "abandonedCheckouts",
    query: `query($first: Int!, $after: String, $query: String) {
      abandonedCheckouts(first: $first, after: $after, query: $query) {
        pageInfo { hasNextPage endCursor }
        nodes { id abandonedCheckoutUrl createdAt updatedAt completedAt
          totalPriceSet ${MONEY} customer { ${PERSON} }
          lineItems(first: 50) { nodes { title quantity sku
            discountedUnitPriceSet ${MONEY} variant { id } product { id } } } } } }`,
  },
};

/** `gid://shopify/Order/123` → `123`: такий самий id приходить у вебхуках. */
function shortId(v: unknown): string | null {
  return str(v)?.split("/").pop() ?? null;
}
function gid(type: string, id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/${type}/${id}`;
}
const money = (v: unknown) => obj(obj(v).shopMoney);

export function shopifyOrderStatus(financial: string, fulfillment: string, cancelled: boolean) {
  const f = financial.toUpperCase();
  let status: UnifiedOrderStatus = "pending";
  if (f === "REFUNDED") status = "refunded";
  else if (cancelled || f === "VOIDED" || f === "EXPIRED") status = "cancelled";
  else if (f === "PAID" || f === "PARTIALLY_REFUNDED") {
    status = fulfillment.toUpperCase() === "FULFILLED" ? "fulfilled" : "paid";
  }
  return status;
}

export class ShopifyAdapter implements EcommerceAdapter {
  readonly provider = "shopify";
  readonly entities = ["products", "customers", "orders", "abandoned_carts"] as const;
  readonly actions = ["create_promo_code", "update_prices", "update_customer_tags"] as const;
  private readonly http: ConnectorHttp;
  private readonly host: string;
  private readonly credentials: string;
  private token: { value: string; until: number } | null = null;

  constructor(private readonly ctx: AdapterContext) {
    this.credentials = requireKey(ctx.credentials, LABEL);
    this.host = hostFrom(ctx.config, LABEL);
    this.http = new ConnectorHttp(this.provider, LABEL, ctx);
  }

  private async accessToken(): Promise<string> {
    if (!this.credentials.includes(":")) return this.credentials;
    if (this.token && Date.now() < this.token.until) return this.token.value;
    const [clientId, clientSecret] = splitCredentials(this.credentials, "client_id:client_secret");
    const res = await this.http.send({
      url: `https://${this.host}/admin/oauth/access_token`,
      method: "POST",
      readOnly: true,
      accept: [400],
      json: {
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      },
    });
    let body: Raw = {};
    try {
      body = obj(JSON.parse(res.text));
    } catch {
      // Нижче повідомимо, що токена немає.
    }
    const value = str(body.access_token);
    if (!value) {
      const reason = str(body.error);
      throw new ConnectorError(
        "auth_expired",
        reason === "shop_not_permitted"
          ? "Shopify: застосунок і магазин належать до різних організацій."
          : "Shopify не прийняв Client ID або Client Secret.",
        { provider: this.provider, httpStatus: res.status },
      );
    }
    const seconds = num(body.expires_in) ?? 3600;
    this.token = { value, until: Date.now() + Math.max(60, seconds - 300) * 1000 };
    return value;
  }

  private async graphql(query: string, variables: JsonObject, write = false): Promise<Raw> {
    for (let attempt = 1; ; attempt++) {
      const body = obj(
        await this.http.json({
          url: `https://${this.host}/admin/api/${API_VERSION}/graphql.json`,
          method: "POST",
          readOnly: !write,
          headers: { "X-Shopify-Access-Token": await this.accessToken() },
          json: { query, variables },
        }),
      );
      const errors = list(body.errors);
      if (errors.length === 0) return obj(body.data);
      const code = str(obj(errors[0].extensions).code) ?? "";
      if (code === "THROTTLED" && attempt < 4) {
        await (this.ctx.sleep?.(2000 * attempt) ??
          new Promise((r) => setTimeout(r, 2000 * attempt)));
        continue;
      }
      const message = `Shopify: ${(str(errors[0].message) ?? code).slice(0, 250)}`;
      const kind =
        code === "THROTTLED"
          ? "rate_limited"
          : code === "ACCESS_DENIED"
            ? "missing_scope"
            : code === "INTERNAL_SERVER_ERROR"
              ? write
                ? "outcome_unknown"
                : "provider_down"
              : code === "MAX_COST_EXCEEDED"
                ? "rejected"
                : "format_changed";
      throw new ConnectorError(kind, message, { provider: this.provider, cause: { code } });
    }
  }

  /** Мутація «успішна» з HTTP 200 навіть тоді, коли її відхилено: дивимось userErrors. */
  private async mutate(name: string, query: string, variables: JsonObject): Promise<Raw> {
    const payload = obj((await this.graphql(query, variables, true))[name]);
    const failed = list(payload.userErrors)[0];
    if (failed) {
      throw new ConnectorError(
        str(failed.code) === "TAKEN" ? "conflict" : "rejected",
        `Shopify: ${(str(failed.message) ?? "запит відхилено").slice(0, 250)}`,
        { provider: this.provider },
      );
    }
    return payload;
  }

  async verify(): Promise<void> {
    await this.graphql("{ shop { name } }", {});
  }

  async pull<E extends ConnectorEntity>(
    entity: E,
    request: PullRequest,
  ): Promise<Page<EntityMap[E]>> {
    const { root, query } = QUERIES[entity];
    let first = Math.min(request.limit ?? 25, 100);
    let data: Raw;
    for (;;) {
      try {
        data = await this.graphql(query, {
          first,
          after: request.cursor ?? null,
          query: request.updatedSince ? `updated_at:>='${request.updatedSince}'` : null,
        });
        break;
      } catch (e) {
        const tooCostly =
          e instanceof ConnectorError && obj(e.cause).code === "MAX_COST_EXCEEDED" && first > 1;
        if (!tooCostly) throw e;
        first = Math.floor(first / 2);
      }
    }
    const connection = obj(data[root]);
    if (!Array.isArray(connection.nodes)) {
      throw new ConnectorError("format_changed", `Shopify не повернув список ${root}.`);
    }
    const info = obj(connection.pageInfo);
    const next = info.hasNextPage === true ? str(info.endCursor) : null;
    const rows = list(connection.nodes);

    let result: Page<EntityMap[ConnectorEntity]>;
    if (entity === "products") {
      const cur = currency(obj(data.shop).currencyCode);
      result = mapPage(rows, (r) => this.product(r, cur), next);
    } else if (entity === "customers") {
      result = mapPage(rows, (r) => this.customer(r), next);
    } else if (entity === "orders") {
      for (const r of rows) await this.completeLineItems(r);
      result = mapPage(rows, (r) => this.order(r), next);
    } else {
      result = mapPage(rows, (r) => this.cart(r), next);
    }
    return result as Page<EntityMap[E]>;
  }

  /** У великому замовленні понад 50 позицій: дочитуємо, щоб не загубити товари. */
  private async completeLineItems(order: Raw): Promise<void> {
    const items = obj(order.lineItems);
    const nodes = list(items.nodes);
    let info = obj(items.pageInfo);
    while (info.hasNextPage === true) {
      const data = await this.graphql(
        `query($id: ID!, $after: String) {
          order(id: $id) { lineItems(first: 100, after: $after) { ${LINE_ITEMS} } } }`,
        { id: str(order.id), after: str(info.endCursor) },
      );
      const more = obj(obj(data.order).lineItems);
      nodes.push(...list(more.nodes));
      info = obj(more.pageInfo);
    }
    order.lineItems = { nodes };
  }

  private product(r: Raw, cur: string | null): UnifiedProduct {
    const p = obj(r.product);
    const inventory = obj(r.inventoryItem);
    const title = need(str(p.title), "product.title");
    const option = str(r.title);
    const quantity = num(r.inventoryQuantity);
    return {
      externalId: need(shortId(p.id), "product.id"),
      variantExternalId: need(shortId(r.id), "id"),
      sku: str(r.sku),
      name: option && option !== "Default Title" ? `${title} (${option})` : title,
      description: str(p.description),
      imageUrl: str(obj(obj(obj(p.featuredMedia).preview).image).url),
      priceCents: need(toCents(r.price), "price"),
      compareAtCents: toCents(r.compareAtPrice),
      costCents: toCents(obj(inventory.unitCost).amount),
      // Без обліку Shopify показує 0, хоча товар продається без обмежень.
      stock: inventory.tracked === false || quantity === null ? null : Math.max(0, quantity),
      currency: cur,
      isActive: p.status === "ACTIVE",
      updatedAt: isoDate(r.updatedAt),
    };
  }

  private person(c: Raw): UnifiedOrder["customer"] {
    return {
      externalId: shortId(c.id),
      name: str(c.displayName),
      email: email(obj(c.defaultEmailAddress).emailAddress),
      phone: phone(obj(c.defaultPhoneNumber).phoneNumber),
    };
  }

  private customer(r: Raw): UnifiedCustomer {
    const state = str(obj(r.consent).marketingState);
    return {
      ...this.person(r),
      externalId: need(shortId(r.id), "id"),
      tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string") : [],
      marketingConsent: state === null ? null : state === "SUBSCRIBED",
      createdAt: isoDate(r.createdAt),
      updatedAt: isoDate(r.updatedAt),
    };
  }

  private items(v: unknown): UnifiedLineItem[] {
    return list(obj(v).nodes).map((i) => ({
      productExternalId: shortId(obj(i.product).id),
      variantExternalId: shortId(obj(i.variant).id),
      sku: str(i.sku),
      name: str(i.title) ?? "—",
      quantity: num(i.quantity) ?? 1,
      unitPriceCents: need(toCents(money(i.discountedUnitPriceSet).amount), "lineItems.price"),
      unitCostCents: null,
    }));
  }

  private order(r: Raw): UnifiedOrder {
    const id = need(shortId(r.id), "id");
    const financial = str(r.displayFinancialStatus) ?? "PENDING";
    const fulfillment = str(r.displayFulfillmentStatus) ?? "";
    const customer = this.person(obj(r.customer));
    const total = money(r.totalPriceSet);
    return {
      externalId: id,
      number: str(r.name) ?? id,
      status:
        statusOverride(this.ctx.config, financial) ??
        shopifyOrderStatus(financial, fulfillment, r.cancelledAt != null),
      rawStatus: [financial, fulfillment].filter(Boolean).join(" / "),
      currency: need(currency(total.currencyCode), "currencyCode"),
      totalCents: need(toCents(total.amount), "totalPriceSet"),
      discountCents: toCents(money(r.totalDiscountsSet).amount),
      refundedCents: toCents(money(r.totalRefundedSet).amount),
      couponCodes: Array.isArray(r.discountCodes)
        ? r.discountCodes.filter((c): c is string => typeof c === "string")
        : [],
      orderedAt: need(isoDate(r.processedAt) ?? isoDate(r.createdAt), "processedAt"),
      updatedAt: isoDate(r.updatedAt),
      customer: {
        ...customer,
        email: email(r.email) ?? customer.email,
        phone: phone(r.phone) ?? customer.phone,
      },
      items: this.items(r.lineItems),
      tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string") : [],
    };
  }

  private cart(r: Raw): UnifiedAbandonedCart | null {
    // Завершене оформлення стало замовленням.
    if (r.completedAt != null) return null;
    const total = money(r.totalPriceSet);
    return {
      externalId: need(shortId(r.id), "id"),
      customer: this.person(obj(r.customer)),
      items: this.items(r.lineItems),
      totalCents: need(toCents(total.amount), "totalPriceSet"),
      currency: need(currency(total.currencyCode), "currencyCode"),
      recoveryUrl: str(r.abandonedCheckoutUrl),
      createdAt: need(isoDate(r.createdAt), "createdAt"),
      updatedAt: isoDate(r.updatedAt),
    };
  }

  // ─── Дії ───────────────────────────────────────────────────────────────────

  async prepare(action: ConnectorAction): Promise<PreparedAction> {
    switch (action.kind) {
      case "create_promo_code":
        return this.preparePromo(action);
      case "update_prices":
        return this.preparePrices(action);
      case "update_customer_tags":
        return this.prepareTags(action);
      default:
        throw unsupportedAction(LABEL, action.kind);
    }
  }

  private async discountByCode(code: string): Promise<{ id: string; title: string } | null> {
    const data = await this.graphql(
      `query($code: String!) { codeDiscountNodeByCode(code: $code) {
        id codeDiscount { ... on DiscountCodeBasic { title } } } }`,
      { code },
    );
    const node = obj(data.codeDiscountNodeByCode);
    const id = str(node.id);
    return id ? { id, title: str(obj(node.codeDiscount).title) ?? "" } : null;
  }

  private async preparePromo(action: ActionOf<"create_promo_code">): Promise<PreparedAction> {
    const title = `MARQ ${action.code}`;
    const existing = await this.discountByCode(action.code);
    if (existing && existing.title !== title) {
      throw new ConnectorError("conflict", `Промокод ${action.code} уже існує в магазині.`);
    }
    let context: JsonObject = { all: "ALL" };
    if (action.customerEmail) {
      const data = await this.graphql(
        `query($query: String!) { customers(first: 1, query: $query) { nodes { id } } }`,
        { query: `email:"${action.customerEmail.replace(/["\\]/g, "")}"` },
      );
      const id = str(list(obj(data.customers).nodes)[0]?.id);
      if (!id) throw new ConnectorError("rejected", "Такого покупця немає в Shopify.");
      context = { customers: { add: [id] } };
    }
    return {
      rollback: { kind: "deactivate_discount", code: action.code, title },
      idempotent: true,
      commit: async () => {
        const again = await this.discountByCode(action.code);
        if (again) return { result: { discountId: again.id, code: action.code } };
        const payload = await this.mutate(
          "discountCodeBasicCreate",
          `mutation($input: DiscountCodeBasicInput!) {
            discountCodeBasicCreate(basicCodeDiscount: $input) {
              codeDiscountNode { id } userErrors { code message } } }`,
          {
            input: {
              title,
              code: action.code,
              startsAt: (this.ctx.now?.() ?? new Date()).toISOString(),
              endsAt: new Date(action.expiresAt).toISOString(),
              usageLimit: action.usageLimit,
              appliesOncePerCustomer: true,
              context,
              customerGets: {
                items: { all: true },
                value:
                  action.discountType === "percent"
                    ? { percentage: action.value / 100 }
                    : {
                        discountAmount: {
                          amount: fromCents(action.value),
                          appliesOnEachItem: false,
                        },
                      },
              },
            },
          },
        );
        return {
          result: { discountId: str(obj(payload.codeDiscountNode).id), code: action.code },
        };
      },
    };
  }

  private async variants(ids: string[]): Promise<Map<string, Raw>> {
    const data = await this.graphql(
      `query($ids: [ID!]!) { nodes(ids: $ids) {
        ... on ProductVariant { id price compareAtPrice product { id } } } }`,
      { ids: ids.map((id) => gid("ProductVariant", id)) },
    );
    return new Map(list(data.nodes).map((v) => [shortId(v.id) ?? "", v]));
  }

  private savePrices(productId: string, variants: JsonObject[]): Promise<Raw> {
    return this.mutate(
      "productVariantsBulkUpdate",
      `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          productVariants { id } userErrors { code message } } }`,
      { productId, variants },
    );
  }

  private async preparePrices(action: ActionOf<"update_prices">): Promise<PreparedAction> {
    const wanted = action.items.map((i) => {
      if (!i.variantExternalId) {
        throw new ConnectorError("rejected", "Shopify зберігає ціну на варіанті: вкажіть його id.");
      }
      return { ...i, variantId: i.variantExternalId };
    });
    const live = await this.variants(wanted.map((i) => i.variantId));
    const items = wanted.map((i) => {
      const v = live.get(shortId(i.variantId) ?? "");
      const price = str(v?.price);
      const productId = str(obj(v?.product).id);
      if (!v || !price || !productId) {
        throw new ConnectorError("rejected", `Shopify: варіант ${i.variantId} не знайдено.`);
      }
      const id = need(str(v.id), "id");
      return {
        productId,
        before: { id, price, compareAtPrice: str(v.compareAtPrice) },
        after: {
          id,
          price: fromCents(i.priceCents),
          compareAtPrice: i.compareAtCents ? fromCents(i.compareAtCents) : null,
        },
      };
    });
    const products = [...new Set(items.map((i) => i.productId))];
    const save = (productId: string, side: "before" | "after") => () =>
      this.savePrices(
        productId,
        items.filter((i) => i.productId === productId).map((i) => i[side]),
      );
    return {
      rollback: { kind: "restore_prices", items },
      idempotent: true,
      commit: async () => {
        await runSteps(
          products.map((p): Step => ({ run: save(p, "after"), undo: save(p, "before") })),
          this.provider,
        );
        return { result: { updated: items.length } };
      },
    };
  }

  private async prepareTags(action: ActionOf<"update_customer_tags">): Promise<PreparedAction> {
    const id = gid("Customer", action.customerExternalId);
    const data = await this.graphql(`query($id: ID!) { customer(id: $id) { id tags } }`, { id });
    const customer = obj(data.customer);
    if (!str(customer.id)) throw new ConnectorError("rejected", "Такого покупця немає в Shopify.");
    const present = new Set(
      (Array.isArray(customer.tags) ? customer.tags : []).map((t) => String(t).toLowerCase()),
    );
    const added = action.add.filter((t) => !present.has(t.toLowerCase()));
    const removed = action.remove.filter((t) => present.has(t.toLowerCase()));
    return {
      rollback: { kind: "customer_tags", id, added, removed },
      idempotent: true,
      commit: async () => {
        await runSteps(this.tagSteps(id, added, removed), this.provider);
        return { result: { added, removed } };
      },
    };
  }

  private tagSteps(id: string, add: string[], remove: string[]): Step[] {
    const change = (name: "tagsAdd" | "tagsRemove", tags: string[]) => () =>
      this.mutate(
        name,
        `mutation($id: ID!, $tags: [String!]!) {
          ${name}(id: $id, tags: $tags) { userErrors { message } } }`,
        { id, tags },
      );
    return [
      ...(add.length ? [{ run: change("tagsAdd", add), undo: change("tagsRemove", add) }] : []),
      ...(remove.length
        ? [{ run: change("tagsRemove", remove), undo: change("tagsAdd", remove) }]
        : []),
    ];
  }

  async rollback(data: RollbackData): Promise<JsonObject> {
    if (data.kind === "deactivate_discount" && typeof data.code === "string") {
      const found = await this.discountByCode(data.code);
      if (!found) return { deactivated: null };
      if (found.title !== data.title) {
        throw new ConnectorError("conflict", `Промокод ${data.code} створено не в MARQ.`);
      }
      await this.mutate(
        "discountCodeDeactivate",
        `mutation($id: ID!) { discountCodeDeactivate(id: $id) {
          codeDiscountNode { id } userErrors { code message } } }`,
        { id: found.id },
      );
      return { deactivated: found.id };
    }
    if (data.kind === "customer_tags" && typeof data.id === "string") {
      const tags = (v: unknown) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      await runSteps(this.tagSteps(data.id, tags(data.removed), tags(data.added)), this.provider);
      return { id: data.id };
    }
    if (data.kind === "restore_prices") {
      const items = list(data.items);
      const live = await this.variants(items.map((i) => shortId(obj(i.before).id) ?? ""));
      const mine = items.filter((i) => {
        const now = toCents(live.get(shortId(obj(i.before).id) ?? "")?.price);
        return now === toCents(obj(i.after).price) || now === toCents(obj(i.before).price);
      });
      if (mine.length === 0) {
        throw new ConnectorError("conflict", "Ціни вже змінив хтось інший. Відкат їх не чіпає.");
      }
      for (const productId of new Set(mine.map((i) => str(i.productId) ?? ""))) {
        await this.savePrices(
          productId,
          mine.filter((i) => i.productId === productId).map((i) => i.before as JsonObject),
        );
      }
      return { restored: mine.length, skipped: items.length - mine.length };
    }
    throw new ConnectorError("unsupported", `Невідомий план відкату Shopify: ${data.kind}`);
  }
}

