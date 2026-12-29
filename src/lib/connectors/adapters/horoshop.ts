/**
 * Хорошоп API (https://horoshop.notion.site/api-doc).
 *
 * Особливості платформи:
 *  - ключів немає: логін і пароль адміністратора обмінюються на токен на 10 хвилин;
 *  - усе — POST із токеном у тілі; помилки приходять у полі `status`;
 *  - у документації API немає промокодів і покинутих кошиків. Замість промокоду —
 *    особиста знижка покупця з датою завершення (users/import → discount_card);
 *  - замовлення фільтруються лише за датою створення, тож зміни статусів старих
 *    замовлень ловимо, перечитуючи останні тижні.
 */
import { ConnectorError } from "../errors";
import { ConnectorHttp, hostFrom, splitCredentials } from "../http";
import {
  classifyStatus,
  currency,
  email,
  fromCents,
  isoDate,
  isRaw,
  list,
  localDateTime,
  mapPage,
  need,
  num,
  obj,
  phone,
  statusOverride,
  str,
  stripHtml,
  timeZoneOf,
  toCents,
  type Raw,
} from "../normalize";
import { unsupportedAction } from "../steps";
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
  UnifiedCustomer,
  UnifiedOrder,
  UnifiedOrderStatus,
  UnifiedProduct,
} from "../types";

const LABEL = "Хорошоп";
const PAGE = 100;
const TOKEN_TTL_MS = 9 * 60_000;
const STATUS_LOOKBACK_MS = 45 * 86_400_000;
const AUTH_FAILURES = ["UNAUTHORIZED", "AUTHORIZATION_ERROR"];
const BUILT_IN_STATUSES: Record<string, { name: string; status: UnifiedOrderStatus }> = {
  "1": { name: "Нове", status: "pending" },
  "2": { name: "В обробці", status: "pending" },
  "3": { name: "Доставлено", status: "fulfilled" },
  "4": { name: "Не доставлено", status: "cancelled" },
  "6": { name: "Доставляється", status: "pending" },
};

type PriceSnapshot = {
  article: string;
  price: string;
  priceOld: string;
  newPrice: string;
};

/** Назви приходять рядком або об'єктом {ua, ru}. */
function text(v: unknown): string | null {
  if (!isRaw(v)) return str(v);
  return str(v.ua) ?? str(v.uk) ?? str(v.ru) ?? str(v.value) ?? str(v.title) ?? null;
}

export class HoroshopAdapter implements EcommerceAdapter {
  readonly provider = "horoshop";
  readonly entities = ["products", "customers", "orders"] as const;
  readonly actions = ["grant_personal_discount", "update_prices", "create_bundle"] as const;
  private readonly http: ConnectorHttp;
  private readonly base: string;
  private readonly login: string;
  private readonly password: string;
  private readonly tz: string;
  private token: { value: string; until: number } | null = null;
  private statuses: Map<string, string> | null = null;

  constructor(private readonly ctx: AdapterContext) {
    [this.login, this.password] = splitCredentials(ctx.credentials, "логін:пароль");
    this.base = `https://${hostFrom(ctx.config, LABEL)}/api`;
    this.tz = timeZoneOf(ctx.config);
    this.http = new ConnectorHttp(this.provider, LABEL, ctx, 300);
  }

  private async auth(): Promise<string> {
    if (this.token && Date.now() < this.token.until) return this.token.value;
    const body = obj(
      await this.http.json({
        url: `${this.base}/auth/`,
        method: "POST",
        readOnly: true,
        json: { login: this.login, password: this.password },
      }),
    );
    const value = str(obj(body.response).token);
    if (body.status !== "OK" || !value) {
      throw new ConnectorError("auth_expired", "Хорошоп не прийняв логін або пароль.", {
        provider: this.provider,
      });
    }
    this.token = { value, until: Date.now() + TOKEN_TTL_MS };
    return value;
  }

  private async call(fn: string, params: JsonObject, write = false): Promise<Raw> {
    for (let attempt = 1; ; attempt++) {
      const token = await this.auth();
      const body = obj(
        await this.http.json({
          url: `${this.base}/${fn}/`,
          method: "POST",
          readOnly: !write,
          json: { token, ...params },
        }),
      );
      const status = str(body.status) ?? "";
      if (["OK", "WARNING", "EMPTY"].includes(status)) return obj(body.response);
      if (AUTH_FAILURES.includes(status) && attempt === 1) {
        this.token = null;
        continue;
      }
      const message = str(obj(body.response).message) ?? status;
      const code = AUTH_FAILURES.includes(status)
        ? "missing_scope"
        : status === "UNDEFINED_FUNCTION"
          ? "unsupported"
          : status === ""
            ? "format_changed"
            : "rejected";
      throw new ConnectorError(code, `Хорошоп (${fn}): ${message.slice(0, 200)}`, {
        provider: this.provider,
      });
    }
  }

  /** Імпорт відповідає OK/WARNING, а справжній результат — у журналі по кожному запису. */
  private assertImported(response: Raw, expected: number, what: string): void {
    const log = list(response.log);
    const failed = log.flatMap((entry) => {
      const info = list(entry.info);
      if (info.some((i) => num(i.code) === 0)) return [];
      return [str(info[0]?.message) ?? "невідома причина"];
    });
    if (failed.length > 0 || log.length < expected) {
      throw new ConnectorError(
        "rejected",
        `Хорошоп не прийняв ${what}: ${failed[0] ?? "немає підтвердження"}`.slice(0, 300),
        { provider: this.provider },
      );
    }
  }

  async verify(): Promise<void> {
    await this.auth();
  }

  async pull<E extends ConnectorEntity>(
    entity: E,
    request: PullRequest,
  ): Promise<Page<EntityMap[E]>> {
    const offset = Math.max(0, Math.floor(num(request.cursor) ?? 0));
    const limit = Math.min(request.limit ?? PAGE, 500);
    const next = (rows: Raw[]) => (rows.length >= limit ? String(offset + rows.length) : null);

    let result: Page<EntityMap[ConnectorEntity]>;
    if (entity === "products") {
      const rows = list((await this.call("catalog/export", { limit, offset })).products);
      result = mapPage(
        rows,
        (r) => this.product(r),
        next(rows),
        (r) => str(r.article),
      );
    } else if (entity === "customers") {
      const rows = list((await this.call("users/export", { limit, offset })).users);
      result = mapPage(rows, (r) => this.customer(r), next(rows));
    } else if (entity === "orders") {
      const params: JsonObject = { limit, offset };
      if (request.updatedSince) {
        const from = new Date(Date.parse(request.updatedSince) - STATUS_LOOKBACK_MS);
        params.from = localDateTime(from.toISOString(), this.tz).slice(0, 10);
      }
      const names = await this.statusNames();
      const rows = list((await this.call("orders/get", params)).orders);
      result = mapPage(
        rows,
        (r) => this.order(r, names),
        next(rows),
        (r) => str(r.order_id),
      );
    } else {
      throw new ConnectorError("unsupported", "Хорошоп не передає покинуті кошики через API.");
    }
    return result as Page<EntityMap[E]>;
  }

  private async statusNames(): Promise<Map<string, string>> {
    if (this.statuses) return this.statuses;
    let rows: Raw[] = [];
    try {
      const response = await this.call("orders/get_available_statuses", {});
      rows = list(Object.values(response).find(Array.isArray));
    } catch (e) {
      // До версії 4.0 цієї функції немає: лишаються вбудовані статуси.
      if (!(e instanceof ConnectorError) || !["unsupported", "rejected"].includes(e.code)) throw e;
    }
    this.statuses = new Map(
      rows.map((s) => [str(s.id) ?? "", text(s.title) ?? text(s.titles) ?? text(s.name) ?? ""]),
    );
    return this.statuses;
  }

  private product(r: Raw): UnifiedProduct {
    const article = need(str(r.article), "article");
    const residues = Array.isArray(r.residues) ? list(r.residues) : null;
    const presence = text(r.presence) ?? "";
    const soldOut = /немає|нет в нал|відсут|отсут|out of stock/i.test(presence);
    const costField = str(this.ctx.config.cost_field);
    const image = Array.isArray(r.images) ? r.images[0] : null;
    return {
      externalId: article,
      variantExternalId: null,
      sku: article,
      name: need(text(r.title), "title"),
      description: stripHtml(text(r.description)),
      imageUrl: str(image) ?? str(obj(image).link) ?? str(obj(image).url),
      priceCents: need(toCents(r.price), "price"),
      compareAtCents: toCents(r.price_old) || null,
      // Окремого поля собівартості в документації немає: власник вказує своє.
      costCents: costField ? toCents(r[costField] ?? obj(r.characteristics)[costField]) : null,
      stock:
        residues && residues.length > 0
          ? Math.max(
              0,
              residues.reduce((sum, x) => sum + Math.floor(num(x.quantity) ?? 0), 0),
            )
          : soldOut
            ? 0
            : null,
      currency: currency(text(r.currency)),
      isActive: num(r.display_in_showcase) !== 0 && r.display_in_showcase !== false,
      updatedAt: null,
    };
  }

  private customer(r: Raw): UnifiedCustomer {
    const consent = num(r.newsletter_subscription);
    return {
      externalId: need(str(r.id), "id"),
      name: str(r.title) ?? str(r.name),
      email: email(r.email),
      phone: phone(r.phone),
      tags: [],
      marketingConsent: consent === null ? null : consent === 1,
      createdAt: null,
      updatedAt: null,
    };
  }

  private order(r: Raw, names: Map<string, string>): UnifiedOrder {
    const id = need(str(r.order_id), "order_id");
    const statusId = str(r.stat_status);
    const builtIn = statusId ? BUILT_IN_STATUSES[statusId] : undefined;
    const rawStatus = (statusId && names.get(statusId)) || builtIn?.name || statusId || "";
    let status =
      statusOverride(this.ctx.config, statusId) ?? builtIn?.status ?? classifyStatus(rawStatus);
    if (status === "pending" && num(r.payed) === 1) status = "paid";
    const total = need(toCents(r.total_sum), "total_sum");
    const beforeDiscount = toCents(r.total_default);
    return {
      externalId: id,
      number: id,
      status,
      rawStatus,
      currency: currency(r.currency) ?? "UAH",
      totalCents: total,
      discountCents: beforeDiscount === null ? null : Math.max(0, beforeDiscount - total),
      refundedCents: null,
      couponCodes: [str(r.coupon_code)].filter((c): c is string => c !== null),
      orderedAt: need(isoDate(r.stat_created, this.tz), "stat_created"),
      updatedAt: null,
      customer: {
        // Гість має user = 0, і всі гості злилися б в одного клієнта.
        externalId: num(r.user) ? str(r.user) : null,
        name: str(r.delivery_name),
        email: email(r.delivery_email),
        phone: phone(r.delivery_phone),
      },
      items: list(r.products)
        // Складові набору йдуть окремими рядками; сам набір подвоїв би кількість.
        .filter((i) => i.type !== "set_main")
        .map((i) => ({
          productExternalId: str(i.article),
          variantExternalId: null,
          sku: str(i.article),
          name: text(i.title) ?? str(i.article) ?? "—",
          quantity: num(i.quantity) ?? 1,
          unitPriceCents: need(toCents(i.price), "products.price"),
          unitCostCents: null,
        })),
      tags: [],
    };
  }

  // ─── Дії ───────────────────────────────────────────────────────────────────

  async prepare(action: ConnectorAction): Promise<PreparedAction> {
    switch (action.kind) {
      case "grant_personal_discount":
        return this.prepareDiscount(action);
      case "update_prices":
        return this.preparePrices(action);
      case "create_bundle":
        return {
          rollback: { kind: "remove_bundle", article: action.article },
          idempotent: true,
          commit: async () => {
            const response = await this.call(
              "productSet/import",
              {
                items: [
                  {
                    article: action.article,
                    title: action.title,
                    products: action.productSkus,
                    discountPercent: action.discountPercent,
                    enabled: true,
                  },
                ],
              },
              true,
            );
            this.assertImported(response, 1, "набір");
            return { result: { article: action.article } };
          },
        };
      case "create_promo_code":
        throw new ConnectorError(
          "unsupported",
          "API Хорошопа не створює промокодів. Використайте особисту знижку покупця.",
        );
      default:
        throw unsupportedAction(LABEL, action.kind);
    }
  }

  private async findUser(address: string): Promise<Raw> {
    const wanted = address.toLowerCase();
    const limit = 500;
    for (let offset = 0; offset < 100_000; offset += limit) {
      const rows = list((await this.call("users/export", { limit, offset })).users);
      const found = rows.find((u) => email(u.email) === wanted);
      if (found) return found;
      if (rows.length < limit) break;
    }
    throw new ConnectorError("rejected", "Цей покупець не зареєстрований у магазині на Хорошопі.");
  }

  private async prepareDiscount(
    action: ActionOf<"grant_personal_discount">,
  ): Promise<PreparedAction> {
    const user = await this.findUser(action.customerEmail);
    // Не можна мовчки затерти постійну знижку покупця: відкат її не поверне.
    if ("discount_card" in user) {
      const card = obj(user.discount_card);
      if ((num(card.discount) ?? 0) > 0) {
        throw new ConnectorError("conflict", "Покупець уже має особисту знижку. Не змінюємо її.");
      }
    } else if (this.ctx.config.personal_discounts_unused !== true) {
      throw new ConnectorError(
        "conflict",
        "Хорошоп не повідомляє поточну знижку покупця. Підтвердіть у налаштуваннях, що особисті знижки в магазині не використовуються.",
      );
    }
    const title = str(user.title) ?? str(user.name) ?? action.customerEmail;
    // Хорошоп зберігає лише дату, тож знижка діє до кінця цього дня за часом магазину.
    const dateLimit = localDateTime(action.expiresAt, this.tz).slice(0, 10);
    const base = { title, email: action.customerEmail };
    return {
      rollback: { kind: "disable_discount", ...base, dateLimit },
      idempotent: true,
      commit: async () => {
        await this.saveDiscount(base, action.percent, true, dateLimit);
        return { result: { email: action.customerEmail, dateLimit } };
      },
    };
  }

  private async saveDiscount(
    user: { title: string; email: string },
    discount: number,
    active: boolean,
    dateLimit: string,
  ): Promise<void> {
    const response = await this.call(
      "users/import",
      { users: [{ ...user, discount_card: { discount, active, date_limit: dateLimit, status: 1 } }] },
      true,
    );
    this.assertImported(response, 1, "знижку");
  }

  private async currentPrices(articles: string[]): Promise<Map<string, Raw>> {
    const response = await this.call("catalog/export", {
      expr: { article: articles },
      includedParams: ["price", "price_old", "discount"],
      limit: 500,
    });
    return new Map(list(response.products).map((p) => [str(p.article) ?? "", p]));
  }

  private async preparePrices(action: ActionOf<"update_prices">): Promise<PreparedAction> {
    const articles = action.items.map((i) => i.externalId);
    const live = await this.currentPrices(articles);
    const items = action.items.map((i): PriceSnapshot => {
      const p = live.get(i.externalId);
      const price = p ? toCents(p.price) : null;
      if (!p || price === null) {
        throw new ConnectorError("rejected", `Хорошоп: товар ${i.externalId} не знайдено.`);
      }
      if ((num(p.discount) ?? 0) > 0) {
        throw new ConnectorError(
          "conflict",
          `Товар ${i.externalId} уже має знижку в магазині. Приберіть її перед зміною ціни.`,
        );
      }
      return {
        article: i.externalId,
        price: fromCents(price),
        priceOld: fromCents(toCents(p.price_old) ?? 0),
        newPrice: fromCents(i.priceCents),
      };
    });
    return {
      rollback: { kind: "restore_prices", items },
      idempotent: true,
      commit: async () => {
        await this.savePrices(
          action.items.map((i) => ({
            article: i.externalId,
            price: fromCents(i.priceCents),
            price_old: fromCents(i.compareAtCents ?? 0),
          })),
        );
        return { result: { updated: articles } };
      },
    };
  }

  private async savePrices(
    products: Array<{ article: string; price: string; price_old: string }>,
  ): Promise<void> {
    const response = await this.call(
      "catalog/import",
      {
        products: products.map((p) => ({
          article: p.article,
          price: Number(p.price),
          price_old: Number(p.price_old),
        })),
      },
      true,
    );
    this.assertImported(response, products.length, "ціни");
  }

  async rollback(data: RollbackData): Promise<JsonObject> {
    if (data.kind === "remove_bundle" && typeof data.article === "string") {
      await this.call("productSet/remove", { articles: [data.article] }, true);
      return { removed: data.article };
    }
    if (
      data.kind === "disable_discount" &&
      typeof data.email === "string" &&
      typeof data.title === "string" &&
      typeof data.dateLimit === "string"
    ) {
      await this.saveDiscount({ title: data.title, email: data.email }, 0, false, data.dateLimit);
      return { email: data.email };
    }
    if (data.kind === "restore_prices") {
      const items = list(data.items) as unknown as PriceSnapshot[];
      const live = await this.currentPrices(items.map((i) => i.article));
      const mine = items.filter(
        (i) => toCents(live.get(i.article)?.price) === toCents(i.newPrice),
      );
      const skipped = items.filter((i) => !mine.includes(i)).map((i) => i.article);
      if (mine.length === 0) {
        throw new ConnectorError("conflict", "Ціни вже змінив хтось інший. Відкат їх не чіпає.");
      }
      await this.savePrices(
        mine.map((i) => ({ article: i.article, price: i.price, price_old: i.priceOld })),
      );
      return { restored: mine.map((i) => i.article), skipped };
    }
    throw new ConnectorError("unsupported", `Невідомий план відкату Хорошопа: ${data.kind}`);
  }
}
