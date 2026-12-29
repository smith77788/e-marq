/**
 * KeyCRM Open API (https://docs.keycrm.app, ключ: Налаштування → Загальні).
 *
 * Особливості платформи, від яких залежить логіка:
 *  - окремих «задач» API не має. Задача менеджеру — картка у воронці з
 *    відповідальним і датою наступного контакту (communicate_at);
 *  - теги є лише в замовлень, тож тег клієнта ставиться на його останнє замовлення;
 *  - нові теги через API не створюються: тег має вже існувати в CRM;
 *  - усі дати — UTC.
 */
import { ConnectorError } from "../errors";
import { ConnectorHttp, requireKey } from "../http";
import {
  classifyStatus,
  currency,
  email,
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
  UnifiedCustomer,
  UnifiedOrder,
  UnifiedProduct,
} from "../types";

const BASE = "https://openapi.keycrm.app/v1";
const PAGE = 50;
const LABEL = "KeyCRM";
const CANCELLED_PREFIX = "[Скасовано в MARQ] ";

const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);

export class KeyCrmAdapter implements EcommerceAdapter {
  readonly provider = "keycrm";
  readonly entities = ["products", "customers", "orders"] as const;
  readonly actions = ["create_crm_task", "update_customer_tags", "start_funnel"] as const;
  private readonly http: ConnectorHttp;
  private readonly key: string;

  constructor(private readonly ctx: AdapterContext) {
    this.key = requireKey(ctx.credentials, LABEL);
    this.http = new ConnectorHttp(this.provider, LABEL, ctx, 1000);
  }

  private async call(
    path: string,
    params: Record<string, string | number> = {},
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
    json?: unknown,
  ): Promise<Raw> {
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const req = {
      method,
      url: url.toString(),
      json,
      headers: { Authorization: `Bearer ${this.key}` },
    };
    if (method === "GET") return obj(await this.http.json(req));
    // Видалення тегу може повернути порожнє тіло.
    const res = await this.http.send(req);
    try {
      return obj(JSON.parse(res.text));
    } catch {
      return {};
    }
  }

  async verify(): Promise<void> {
    await this.call("/order/status", { limit: 1 });
  }

  async pull<E extends ConnectorEntity>(
    entity: E,
    request: PullRequest,
  ): Promise<Page<EntityMap[E]>> {
    const page = pageNumber(request.cursor);
    const params: Record<string, string | number> = {
      page,
      limit: Math.min(request.limit ?? PAGE, PAGE),
    };
    if (request.updatedSince && entity !== "products") {
      const to = (this.ctx.now?.() ?? new Date()).toISOString();
      params["filter[updated_between]"] =
        `${localDateTime(request.updatedSince)}, ${localDateTime(to)}`;
    }
    const load = async (path: string) => {
      const body = await this.call(path, params);
      if (!Array.isArray(body.data)) {
        throw new ConnectorError("format_changed", "KeyCRM повернув відповідь без списку data.", {
          provider: this.provider,
        });
      }
      const rows = list(body.data);
      const lastPage = num(body.last_page);
      const more = lastPage === null ? rows.length === params.limit : page < lastPage;
      return { rows, next: more ? String(page + 1) : null };
    };

    let result: Page<EntityMap[ConnectorEntity]>;
    if (entity === "products") {
      params.include = "product";
      const { rows, next } = await load("/offers");
      result = mapPage(rows, (r) => this.product(r), next);
    } else if (entity === "customers") {
      const { rows, next } = await load("/buyer");
      result = mapPage(rows, (r) => this.customer(r), next);
    } else if (entity === "orders") {
      params.include = "buyer,products.offer,tags,status";
      params.sort = "id";
      const { rows, next } = await load("/order");
      result = mapPage(rows, (r) => this.order(r), next);
    } else {
      throw new ConnectorError("unsupported", "KeyCRM не передає покинуті кошики через API.");
    }
    return result as Page<EntityMap[E]>;
  }

  private product(r: Raw): UnifiedProduct {
    const p = obj(r.product);
    const quantity = num(r.quantity);
    const props = list(r.properties)
      .map((x) => str(x.value))
      .filter(Boolean)
      .join(", ");
    const name = need(str(p.name) ?? str(r.name) ?? str(r.sku), "name");
    return {
      externalId: need(str(r.product_id) ?? str(p.id), "product_id"),
      variantExternalId: need(str(r.id), "id"),
      sku: str(r.sku),
      name: props ? `${name} (${props})` : name,
      description: stripHtml(p.description),
      imageUrl: str(r.thumbnail_url) ?? str(p.thumbnail_url),
      priceCents: need(toCents(r.price), "price"),
      compareAtCents: null,
      costCents: toCents(r.purchased_price),
      // Зарезервоване вже продано, тож доступним його вважати не можна.
      stock: quantity === null ? null : Math.max(0, Math.floor(quantity - (num(r.in_reserve) ?? 0))),
      currency: currency(p.currency_code),
      isActive: r.is_archived !== true && p.is_archived !== true,
      updatedAt: isoDate(r.updated_at),
    };
  }

  private customer(r: Raw): UnifiedCustomer {
    return {
      externalId: need(str(r.id), "id"),
      name: str(r.full_name),
      email: email(first(r.email)),
      phone: phone(first(r.phone)),
      tags: [],
      marketingConsent: null,
      createdAt: isoDate(r.created_at),
      updatedAt: isoDate(r.updated_at),
    };
  }

  private order(r: Raw): UnifiedOrder {
    const status = obj(r.status);
    const rawStatus = str(status.name) ?? str(r.status_id) ?? "";
    let unified =
      statusOverride(this.ctx.config, str(r.status_id) ?? str(status.id)) ??
      classifyStatus(`${rawStatus} ${str(status.alias) ?? ""}`);
    if (unified === "pending" && (r.payment_status === "paid" || r.payment_status === "overpaid")) {
      unified = "paid";
    }
    const buyer = obj(r.buyer);
    return {
      externalId: need(str(r.id), "id"),
      number: str(r.source_uuid) ?? need(str(r.id), "id"),
      status: unified,
      rawStatus,
      currency: currency(r.currency_code) ?? currency(this.ctx.config.currency) ?? "UAH",
      totalCents: need(toCents(r.grand_total), "grand_total"),
      discountCents: toCents(r.total_discount),
      refundedCents: null,
      couponCodes: [str(r.promocode)].filter((c): c is string => c !== null),
      orderedAt: need(isoDate(r.ordered_at) ?? isoDate(r.created_at), "ordered_at"),
      updatedAt: isoDate(r.updated_at),
      customer: {
        externalId: str(buyer.id) ?? str(r.client_id),
        name: str(buyer.full_name),
        email: email(first(buyer.email)),
        phone: phone(first(buyer.phone)),
      },
      items: list(r.products).map((i) => {
        const offer = obj(i.offer);
        return {
          productExternalId: str(offer.product_id),
          variantExternalId: str(offer.id) ?? str(i.offer_id),
          sku: str(i.sku),
          name: str(i.name) ?? str(i.sku) ?? "—",
          quantity: num(i.quantity) ?? 1,
          unitPriceCents: toCents(i.price_sold) ?? need(toCents(i.price), "products.price"),
          unitCostCents: toCents(i.purchased_price),
        };
      }),
      tags: list(r.tags)
        .map((t) => str(t.name))
        .filter((t): t is string => t !== null),
    };
  }

  // ─── Дії ───────────────────────────────────────────────────────────────────

  async prepare(action: ConnectorAction): Promise<PreparedAction> {
    switch (action.kind) {
      case "create_crm_task":
        return this.prepareCard({
          customer: action.customer,
          title: action.title,
          comment: action.orderExternalId
            ? `${action.text}\n\nЗамовлення №${action.orderExternalId}`
            : action.text,
          pipelineId: str(this.ctx.config.task_pipeline_id),
          stageId: null,
          managerId: action.managerId ?? str(this.ctx.config.manager_id),
          dueAt: action.dueAt ?? null,
        });
      case "start_funnel":
        return this.prepareCard({
          customer: action.customer,
          title: action.title,
          comment: action.comment,
          pipelineId: action.pipelineId,
          stageId: action.stageId ?? null,
          managerId: str(this.ctx.config.manager_id),
          dueAt: null,
        });
      case "update_customer_tags":
        return this.prepareTags(action);
      default:
        throw unsupportedAction(LABEL, action.kind);
    }
  }

  private async prepareCard(card: {
    customer: ActionOf<"start_funnel">["customer"];
    title: string;
    comment: string;
    pipelineId: string | null;
    stageId: string | null;
    managerId: string | null;
    dueAt: string | null;
  }): Promise<PreparedAction> {
    const id = (v: string, field: string) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0) {
        throw new ConnectorError("bad_config", `KeyCRM: некоректний ідентифікатор «${field}».`);
      }
      return n;
    };
    const c = card.customer;
    if (card.stageId && card.pipelineId) {
      const stages = await this.all(`/pipelines/${id(card.pipelineId, "воронка")}/statuses`);
      if (!stages.some((s) => str(s.id) === card.stageId)) {
        throw new ConnectorError("bad_config", "KeyCRM: такого етапу немає у вибраній воронці.");
      }
    }
    const body = {
      title: card.title,
      manager_comment: card.comment,
      contact: c.externalId
        ? { client_id: id(c.externalId, "клієнт") }
        : { full_name: c.name ?? c.phone ?? c.email, phone: c.phone, email: c.email },
      ...(card.pipelineId ? { pipeline_id: id(card.pipelineId, "воронка") } : {}),
      ...(card.managerId ? { manager_id: id(card.managerId, "менеджер") } : {}),
      ...(card.dueAt ? { communicate_at: localDateTime(card.dueAt) } : {}),
    };
    return {
      rollback: null,
      idempotent: false,
      commit: async () => {
        const created = await this.call("/pipelines/cards", {}, "POST", body);
        const cardId = str(created.id);
        if (!cardId) {
          throw new ConnectorError(
            "outcome_unknown",
            "KeyCRM не повернув номер картки. Перевірте воронку вручну.",
            { provider: this.provider },
          );
        }
        const rollback = { kind: "close_card", cardId, title: card.title };
        if (card.stageId) {
          const stage = id(card.stageId, "етап");
          try {
            await this.call(`/pipelines/cards/${cardId}`, {}, "PUT", { status_id: stage });
          } catch (e) {
            // Картка не в тому етапі запустила б не ту автоматизацію.
            await this.closeCard(cardId, card.title);
            throw e;
          }
        }
        return { result: { cardId }, rollback };
      },
    };
  }

  private async closeCard(cardId: string, title: string): Promise<void> {
    // Видалення карток API не має: позначаємо скасованою, щоб менеджер не взяв у роботу.
    const stage = num(this.ctx.config.cancelled_stage_id);
    await this.call(`/pipelines/cards/${encodeURIComponent(cardId)}`, {}, "PUT", {
      title: (CANCELLED_PREFIX + title).slice(0, 255),
      note: "Дію скасовано у MARQ. Виконувати не потрібно.",
      ...(stage === null ? {} : { status_id: stage }),
    });
  }

  private async all(path: string): Promise<Raw[]> {
    const rows: Raw[] = [];
    for (let page = 1; page <= 20; page++) {
      const body = await this.call(path, { page, limit: PAGE });
      const chunk = list(body.data);
      rows.push(...chunk);
      if (chunk.length < PAGE) break;
    }
    return rows;
  }

  private async prepareTags(action: ActionOf<"update_customer_tags">): Promise<PreparedAction> {
    const buyer = await this.call(`/buyer/${encodeURIComponent(action.customerExternalId)}`);
    const byPhone = str(first(buyer.phone));
    const byEmail = str(first(buyer.email));
    if (!byPhone && !byEmail) {
      throw new ConnectorError("rejected", "У клієнта в KeyCRM немає телефону чи email.");
    }
    const found = await this.call("/order", {
      ...(byPhone ? { "filter[buyer_phone]": byPhone } : { "filter[buyer_email]": byEmail ?? "" }),
      include: "buyer,tags",
      sort: "-id",
      limit: 10,
    });
    const order = list(found.data).find(
      (o) => (str(obj(o.buyer).id) ?? str(o.client_id)) === action.customerExternalId,
    );
    const orderId = order ? str(order.id) : null;
    if (!order || !orderId) {
      throw new ConnectorError(
        "rejected",
        "KeyCRM ставить теги лише на замовлення, а в цього клієнта їх немає.",
      );
    }
    const known = new Map((await this.all("/order/tag")).map((t) => [norm(str(t.name)), str(t.id)]));
    const present = new Set(list(order.tags).map((t) => str(t.id)));
    const ids = (names: string[], mustExist: boolean) =>
      names.flatMap((n) => {
        const tagId = known.get(norm(n));
        if (tagId) return [tagId];
        if (!mustExist) return [];
        throw new ConnectorError("bad_config", `Створіть у KeyCRM тег «${n}»: через API це неможливо.`);
      });
    // Лише те, що справді зміниться, інакше відкат зняв би чужий тег.
    const added = ids(action.add, true).filter((t) => !present.has(t));
    const removed = ids(action.remove, false).filter((t) => present.has(t));
    return {
      rollback: { kind: "order_tags", orderId, added, removed },
      idempotent: true,
      commit: async () => {
        await runSteps(this.tagSteps(orderId, added, removed), this.provider);
        return { result: { orderId, added, removed } };
      },
    };
  }

  private tagSteps(orderId: string, add: string[], remove: string[]): Step[] {
    const change = (method: "POST" | "DELETE", tagId: string) => () =>
      this.call(`/order/${encodeURIComponent(orderId)}/tag/${encodeURIComponent(tagId)}`, {}, method);
    return [
      ...add.map((t) => ({ run: change("POST", t), undo: change("DELETE", t) })),
      ...remove.map((t) => ({ run: change("DELETE", t), undo: change("POST", t) })),
    ];
  }

  async rollback(data: RollbackData): Promise<JsonObject> {
    if (data.kind === "close_card" && typeof data.cardId === "string") {
      await this.closeCard(data.cardId, typeof data.title === "string" ? data.title : "");
      return { closedCardId: data.cardId };
    }
    if (data.kind === "order_tags" && typeof data.orderId === "string") {
      const ids = (v: unknown) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      await runSteps(
        this.tagSteps(data.orderId, ids(data.removed), ids(data.added)),
        this.provider,
      );
      return { orderId: data.orderId };
    }
    throw new ConnectorError("unsupported", `Невідомий план відкату KeyCRM: ${data.kind}`);
  }
}

function norm(s: string | null): string {
  return (s ?? "").trim().toLowerCase();
}
