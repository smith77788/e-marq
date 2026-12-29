/**
 * SalesDrive API (https://<акаунт>.salesdrive.me, довідник: api.salesdrive.me/api/docs).
 *
 * Особливості платформи:
 *  - ліміти 10 запитів на хвилину, 100 на годину, 1000 на добу;
 *  - окремого списку клієнтів немає: контакт приходить у складі заявки;
 *  - залишки віддає лише YML-експорт із власним публічним ключем;
 *  - тегів клієнтів і задач API не має. Задача менеджеру — нова заявка з коментарем,
 *    а тригерна воронка запускається переведенням заявки в потрібний статус;
 *  - помилки приходять з HTTP 200 і `status: "error"`.
 */
import { ConnectorError } from "../errors";
import { ConnectorHttp, requireKey } from "../http";
import {
  classifyStatus,
  currency,
  email,
  fullName,
  isoDate,
  list,
  localDateTime,
  mapPage,
  need,
  num,
  obj,
  pageNumber,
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
  UnifiedOrder,
  UnifiedProduct,
} from "../types";

const LABEL = "SalesDrive";
const PAGE = 100;
/** Заявки-задачі, створені MARQ, — не продажі. */
const TASK_PREFIX = "marq-task-";

const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);

export class SalesDriveAdapter implements EcommerceAdapter {
  readonly provider = "salesdrive";
  readonly entities = ["orders", "products"] as const;
  readonly actions = ["create_crm_task", "start_funnel"] as const;
  private readonly http: ConnectorHttp;
  private readonly key: string;
  private readonly base: string;
  private readonly tz: string;
  private statuses: Map<string, string> | null = null;

  constructor(private readonly ctx: AdapterContext) {
    this.key = requireKey(ctx.credentials, LABEL);
    const raw = str(ctx.config.domain)?.replace(/^https?:\/\//i, "").split(/[/.]/)[0] ?? "";
    if (!/^[a-z0-9-]+$/i.test(raw)) {
      throw new ConnectorError("bad_config", "Вкажіть адресу акаунта SalesDrive: назва.salesdrive.me");
    }
    this.base = `https://${raw}.salesdrive.me`;
    this.tz = timeZoneOf(ctx.config);
    this.http = new ConnectorHttp(this.provider, LABEL, ctx, 6100);
  }

  private async call(path: string, json?: unknown): Promise<Raw> {
    const body = obj(
      await this.http.json({
        url: this.base + path,
        method: json === undefined ? "GET" : "POST",
        json,
        // Нові акаунти читають X-Api-Key, довідка з бази знань — Form-Api-Key.
        headers: { "X-Api-Key": this.key, "Form-Api-Key": this.key },
      }),
    );
    if (body.status === "error" || body.success === false || body.error) {
      const message = str(body.message) ?? str(body.error) ?? "запит відхилено";
      const badKey = /api key|form-api-key|ключ/i.test(message);
      const limited = /limit|ліміт|лимит/i.test(message);
      throw new ConnectorError(
        badKey ? "auth_expired" : limited ? "rate_limited" : "rejected",
        `SalesDrive: ${message.slice(0, 200)}`,
        { provider: this.provider, retryAfterMs: limited ? 60_000 : undefined },
      );
    }
    return body;
  }

  async verify(): Promise<void> {
    await this.statusNames();
  }

  private async statusNames(): Promise<Map<string, string>> {
    if (!this.statuses) {
      const body = await this.call("/api/statuses/");
      this.statuses = new Map(
        list(body.data).map((s) => [str(s.id) ?? "", str(s.name) ?? ""] as const),
      );
    }
    return this.statuses;
  }

  async pull<E extends ConnectorEntity>(
    entity: E,
    request: PullRequest,
  ): Promise<Page<EntityMap[E]>> {
    let result: Page<EntityMap[ConnectorEntity]>;
    if (entity === "orders") result = await this.orders(request);
    else if (entity === "products") result = await this.products(request);
    else {
      throw new ConnectorError(
        "unsupported",
        entity === "customers"
          ? "SalesDrive не має окремого списку клієнтів: вони імпортуються із заявок."
          : "SalesDrive не передає покинуті кошики через API.",
      );
    }
    return result as Page<EntityMap[E]>;
  }

  private async orders(request: PullRequest): Promise<Page<UnifiedOrder>> {
    const page = pageNumber(request.cursor);
    const params = new URLSearchParams({
      page: String(page),
      limit: String(Math.min(request.limit ?? PAGE, PAGE)),
    });
    if (request.updatedSince) {
      params.set("filter[updateAt][from]", localDateTime(request.updatedSince, this.tz));
    }
    const names = await this.statusNames();
    const body = await this.call(`/api/order/list/?${params}`);
    if (!Array.isArray(body.data)) {
      throw new ConnectorError("format_changed", "SalesDrive повернув відповідь без списку data.");
    }
    const pageCount = num(obj(body.pagination).pageCount) ?? page;
    return mapPage(
      list(body.data),
      (r) => (str(r.externalId)?.startsWith(TASK_PREFIX) ? null : this.order(r, names)),
      page < pageCount ? String(page + 1) : null,
    );
  }

  private order(r: Raw, names: Map<string, string>): UnifiedOrder {
    const statusId = str(r.statusId);
    const rawStatus = (statusId && names.get(statusId)) || statusId || "";
    const total = need(toCents(r.paymentAmount), "paymentAmount");
    let status = statusOverride(this.ctx.config, statusId) ?? classifyStatus(rawStatus);
    const paid = toCents(r.payedAmount);
    if (status === "pending" && total > 0 && paid !== null && paid >= total) status = "paid";
    const c = obj(r.primaryContact ?? list(r.contacts)[0]);
    const id = need(str(r.id), "id");
    return {
      externalId: id,
      number: str(r.externalId) ?? id,
      status,
      rawStatus,
      currency: currency(this.ctx.config.currency) ?? "UAH",
      totalCents: total,
      discountCents: toCents(r.discountAmount),
      refundedCents: null,
      couponCodes: [],
      orderedAt: need(isoDate(r.orderTime, this.tz), "orderTime"),
      updatedAt: isoDate(r.updateAt, this.tz),
      customer: {
        externalId: str(c.id),
        name: fullName(c.lName, c.fName, c.mName),
        email: email(first(c.email)),
        phone: phone(first(c.phone)),
      },
      items: list(r.products).map((i) => ({
        productExternalId: str(i.parameter) ?? str(i.productId),
        variantExternalId: null,
        sku: str(i.sku),
        name: str(i.text) ?? str(i.name) ?? str(i.sku) ?? "—",
        quantity: num(i.amount) ?? 1,
        unitPriceCents: need(toCents(i.price), "products.price"),
        // Нуль у SalesDrive означає «собівартість не заповнена».
        unitCostCents: toCents(i.costPrice) || null,
      })),
      tags: [],
    };
  }

  private async products(request: PullRequest): Promise<Page<UnifiedProduct>> {
    const publicKey = str(this.ctx.config.yml_public_key);
    if (!publicKey) {
      throw new ConnectorError(
        "bad_config",
        "Щоб читати залишки, додайте публічний ключ YML-експорту SalesDrive.",
      );
    }
    const res = await this.http.send({
      url: `${this.base}/export/yml/export.yml?publicKey=${encodeURIComponent(publicKey)}`,
      headers: { Accept: "application/xml" },
    });
    const offers = parseYmlOffers(res.text);
    return mapPage(
      request.limit ? offers.slice(0, request.limit) : offers,
      (r): UnifiedProduct => ({
        externalId: need(str(r.id), "id"),
        variantExternalId: null,
        sku: str(r.vendorCode) ?? str(r.article),
        name: need(str(r.name) ?? str(r.name_ua) ?? str(r.model), "name"),
        description: stripHtml(r.description),
        imageUrl: str(r.picture),
        priceCents: need(toCents(r.price), "price"),
        compareAtCents: toCents(r.oldprice) ?? toCents(r.price_old),
        costCents: null,
        stock: num(r.quantity_in_stock) ?? num(r.stock_quantity) ?? num(r.quantity),
        currency: currency(r.currencyId),
        isActive: true,
        updatedAt: null,
      }),
      null,
    );
  }

  // ─── Дії ───────────────────────────────────────────────────────────────────

  async prepare(action: ConnectorAction): Promise<PreparedAction> {
    if (action.kind === "create_crm_task") {
      const lines = [action.title, action.text];
      if (action.orderExternalId) lines.push(`Заявка №${action.orderExternalId}`);
      if (action.dueAt) lines.push(`Зв'язатися до: ${localDateTime(action.dueAt, this.tz)}`);
      return this.prepareLead(action.customer, lines.join("\n"), null, action.managerId ?? null);
    }
    if (action.kind === "start_funnel") {
      const stage = action.stageId ?? action.pipelineId;
      if (!(await this.statusNames()).has(stage)) {
        throw new ConnectorError("bad_config", `У SalesDrive немає статусу з номером ${stage}.`);
      }
      const text = [action.title, action.comment].filter(Boolean).join("\n");
      return this.prepareLead(action.customer, text, stage, null);
    }
    throw unsupportedAction(LABEL, action.kind);
  }

  private async cancelledStatusId(): Promise<string> {
    const configured = str(this.ctx.config.cancelled_status_id);
    const names = await this.statusNames();
    if (configured && names.has(configured)) return configured;
    const found = [...names].find(([, name]) => classifyStatus(name) === "cancelled")?.[0];
    if (!found) {
      throw new ConnectorError(
        "bad_config",
        "У SalesDrive не знайдено статусу на кшталт «Відмова», тож дію не вийде відкотити.",
      );
    }
    return found;
  }

  private async prepareLead(
    customer: ActionOf<"start_funnel">["customer"],
    comment: string,
    statusId: string | null,
    managerId: string | null,
  ): Promise<PreparedAction> {
    if (!customer.phone) {
      throw new ConnectorError("rejected", "SalesDrive створює заявку лише за номером телефону.");
    }
    // Перевіряємо можливість відкату ще до зміни.
    const cancelledStatusId = await this.cancelledStatusId();
    const externalId = `${TASK_PREFIX}${crypto.randomUUID()}`;
    return {
      rollback: { kind: "cancel_lead", externalId, statusId: cancelledStatusId },
      idempotent: false,
      commit: async () => {
        const created = await this.call("/handler/", {
          getResultData: 1,
          fName: customer.name ?? "",
          phone: customer.phone,
          ...(customer.email ? { email: customer.email } : {}),
          comment,
          externalId,
          products: [],
          ...(managerId ? { salesdrive_manager: Number(managerId) } : {}),
        });
        const orderId = str(obj(created.data).orderId);
        if (statusId) {
          try {
            await this.setStatus(externalId, statusId);
          } catch (e) {
            await this.setStatus(externalId, cancelledStatusId);
            throw e;
          }
        }
        return { result: { orderId, externalId } };
      },
    };
  }

  private async setStatus(externalId: string, statusId: string): Promise<void> {
    const body = await this.call("/api/order/update/", {
      externalId,
      data: { statusId: Number(statusId) },
    });
    if (body.success !== true) {
      throw new ConnectorError("rejected", "SalesDrive не змінив статус заявки.");
    }
  }

  async rollback(data: RollbackData): Promise<JsonObject> {
    if (
      data.kind !== "cancel_lead" ||
      typeof data.externalId !== "string" ||
      typeof data.statusId !== "string"
    ) {
      throw new ConnectorError("unsupported", `Невідомий план відкату SalesDrive: ${data.kind}`);
    }
    await this.setStatus(data.externalId, data.statusId);
    return { cancelledLead: data.externalId };
  }
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
function decodeXml(s: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(s);
  if (cdata) return cdata[1];
  return s.replace(/&(#x?[\da-f]+|\w+);/gi, (all, e: string) => {
    if (!e.startsWith("#")) return ENTITIES[e.toLowerCase()] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** YML — плаский формат: у <offer> потрібні лише прості теги першого рівня. */
export function parseYmlOffers(xml: string): Raw[] {
  if (!/<yml_catalog|<offers/i.test(xml)) {
    throw new ConnectorError("format_changed", "SalesDrive повернув не YML-файл. Перевірте ключ.");
  }
  const offers: Raw[] = [];
  for (const m of xml.matchAll(/<offer\b([^>]*)>([\s\S]*?)<\/offer>/gi)) {
    const offer: Raw = {};
    const id = /\bid\s*=\s*"([^"]*)"/i.exec(m[1]);
    if (id) offer.id = decodeXml(id[1]);
    for (const t of m[2].matchAll(/<(\w+)>((?:<!\[CDATA\[[\s\S]*?\]\]>|[^<])*)<\/\1>/g)) {
      offer[t[1]] ??= decodeXml(t[2]);
    }
    offers.push(offer);
  }
  return offers;
}
