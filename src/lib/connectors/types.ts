/**
 * Єдиний стандарт даних MARQ і контракт адаптера магазину або CRM.
 *
 * Гроші — цілі копійки. Дати — ISO 8601 в UTC. Телефони — `+<цифри>`.
 * `null` означає «платформа цього не повідомляє», а не нуль.
 */
import { z } from "zod";

export type UnifiedCustomer = {
  externalId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  tags: string[];
  /** null — платформа не передає згоду на розсилку. */
  marketingConsent: boolean | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export type UnifiedOrderStatus = "pending" | "paid" | "fulfilled" | "cancelled" | "refunded";

export type UnifiedLineItem = {
  productExternalId: string | null;
  variantExternalId: string | null;
  sku: string | null;
  name: string;
  quantity: number;
  unitPriceCents: number;
  unitCostCents: number | null;
};

export type UnifiedOrder = {
  externalId: string;
  number: string;
  status: UnifiedOrderStatus;
  /** Назва статусу так, як її бачить магазин: «Виконано», «Відмова». */
  rawStatus: string;
  currency: string;
  totalCents: number;
  discountCents: number | null;
  refundedCents: number | null;
  couponCodes: string[];
  /** Справжня дата замовлення, а не дата імпорту. */
  orderedAt: string;
  updatedAt: string | null;
  customer: {
    externalId: string | null;
    name: string | null;
    email: string | null;
    phone: string | null;
  };
  items: UnifiedLineItem[];
  tags: string[];
};

/** Один рядок на варіант: ціна, залишок і собівартість живуть саме на варіанті. */
export type UnifiedProduct = {
  externalId: string;
  variantExternalId: string | null;
  sku: string | null;
  name: string;
  description: string | null;
  imageUrl: string | null;
  priceCents: number;
  compareAtCents: number | null;
  costCents: number | null;
  stock: number | null;
  /** null — платформа не повідомила валюту; тоді береться валюта магазину. */
  currency: string | null;
  isActive: boolean;
  updatedAt: string | null;
};

export type UnifiedAbandonedCart = {
  externalId: string;
  customer: UnifiedOrder["customer"];
  items: UnifiedLineItem[];
  totalCents: number;
  currency: string;
  recoveryUrl: string | null;
  createdAt: string;
  updatedAt: string | null;
};

export type EntityMap = {
  products: UnifiedProduct;
  customers: UnifiedCustomer;
  orders: UnifiedOrder;
  abandoned_carts: UnifiedAbandonedCart;
};
export type ConnectorEntity = keyof EntityMap;
export const CONNECTOR_ENTITIES = ["products", "customers", "orders", "abandoned_carts"] as const;

export type PullRequest = {
  /** Непрозорий курсор із попередньої сторінки. */
  cursor?: string | null;
  /** Лише записи, змінені після цього моменту (ISO). */
  updatedSince?: string | null;
  limit?: number;
};

export type Page<T> = {
  items: T[];
  /** Записи, які не вдалося привести до стандарту: не губимо мовчки. */
  rejected: Array<{ externalId: string; reason: string }>;
  nextCursor: string | null;
};

// ─── Дії ─────────────────────────────────────────────────────────────────────

const externalId = z.string().trim().min(1).max(200);
const cents = z.number().int().min(1).max(2_147_483_647);
const isoDate = z.string().datetime({ offset: true });

const customerRef = z
  .object({
    externalId: externalId.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    email: z.string().email().optional(),
    phone: z
      .string()
      .regex(/^\+\d{9,15}$/)
      .optional(),
  })
  .strict();

const createPromoCode = z
  .object({
    kind: z.literal("create_promo_code"),
    code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{4,40}$/),
    discountType: z.enum(["percent", "fixed"]),
    /** Відсоток (1–90) або сума в копійках. */
    value: z.number().int().min(1).max(100_000_000),
    expiresAt: isoDate,
    usageLimit: z.number().int().min(1).max(100_000),
    customerEmail: z.string().email().optional(),
  })
  .strict();

const updatePrices = z
  .object({
    kind: z.literal("update_prices"),
    items: z
      .array(
        z
          .object({
            externalId,
            variantExternalId: externalId.optional(),
            sku: z.string().max(200).optional(),
            /** Ціна, яку заплатить покупець. */
            priceCents: cents,
            /** Перекреслена «стара» ціна; має бути вищою за нову. */
            compareAtCents: cents.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

const createBundle = z
  .object({
    kind: z.literal("create_bundle"),
    /** Префікс marq- гарантує, що ми не перезапишемо набір, створений магазином. */
    article: z
      .string()
      .trim()
      .regex(/^marq-[A-Za-z0-9_-]{1,50}$/),
    title: z.string().trim().min(3).max(120),
    productSkus: z.array(z.string().trim().min(1).max(200)).min(2).max(5),
    discountPercent: z.number().int().min(1).max(90),
  })
  .strict();

/** Особиста знижка в кабінеті покупця: діє сама, без промокоду. */
const grantPersonalDiscount = z
  .object({
    kind: z.literal("grant_personal_discount"),
    customerEmail: z.string().email(),
    percent: z.number().int().min(1).max(90),
    expiresAt: isoDate,
  })
  .strict();

const createCrmTask = z
  .object({
    kind: z.literal("create_crm_task"),
    customer: customerRef,
    orderExternalId: externalId.optional(),
    title: z.string().trim().min(3).max(200),
    text: z.string().trim().min(1).max(2000),
    dueAt: isoDate.optional(),
    managerId: externalId.optional(),
  })
  .strict();

const updateCustomerTags = z
  .object({
    kind: z.literal("update_customer_tags"),
    customerExternalId: externalId,
    add: z.array(z.string().trim().min(1).max(100)).max(20),
    remove: z.array(z.string().trim().min(1).max(100)).max(20),
  })
  .strict();

const startFunnel = z
  .object({
    kind: z.literal("start_funnel"),
    pipelineId: externalId,
    stageId: externalId.optional(),
    customer: customerRef,
    title: z.string().trim().min(3).max(200),
    comment: z.string().trim().max(2000),
  })
  .strict();

export const connectorActionSchema = z
  .discriminatedUnion("kind", [
    createPromoCode,
    grantPersonalDiscount,
    updatePrices,
    createBundle,
    createCrmTask,
    updateCustomerTags,
    startFunnel,
  ])
  .superRefine((a, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    if (a.kind === "create_promo_code" && a.discountType === "percent" && a.value > 90) {
      issue(["value"], "Знижка понад 90% заборонена");
    }
    if (a.kind === "update_prices") {
      const keys = a.items.map((i) => `${i.externalId}/${i.variantExternalId ?? ""}`);
      if (new Set(keys).size !== keys.length) issue(["items"], "Товари повторюються");
      a.items.forEach((i, n) => {
        if (i.compareAtCents !== undefined && i.compareAtCents <= i.priceCents) {
          issue(["items", n, "compareAtCents"], "Стара ціна має бути вищою за нову");
        }
      });
    }
    if (a.kind === "update_customer_tags" && a.add.length + a.remove.length === 0) {
      issue(["add"], "Немає тегів для зміни");
    }
    if (a.kind === "create_crm_task" || a.kind === "start_funnel") {
      const c = a.customer;
      if (!c.externalId && !c.phone && !c.email) {
        issue(["customer"], "Потрібен ідентифікатор, телефон або email клієнта");
      }
    }
  });
export type ConnectorAction = z.infer<typeof connectorActionSchema>;
export type ConnectorActionKind = ConnectorAction["kind"];
export type ActionOf<K extends ConnectorActionKind> = Extract<ConnectorAction, { kind: K }>;

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** Що треба, щоб повернути все як було. Кожен адаптер розуміє лише свої записи. */
export type RollbackData = JsonObject & { kind: string };

/**
 * Дія готується у два кроки: спершу адаптер лише читає живий стан і повертає
 * план відкату, який зберігається в базі, і тільки потім виконується зміна.
 * Тож навіть після збою посередині відомо, що саме повертати.
 */
export type PreparedAction = {
  rollback: RollbackData | null;
  /** true — повторний commit безпечний, навіть якщо попередній обірвався. */
  idempotent: boolean;
  commit: () => Promise<{ result: JsonObject; rollback?: RollbackData | null }>;
};

export interface EcommerceAdapter {
  readonly provider: string;
  readonly entities: readonly ConnectorEntity[];
  readonly actions: readonly ConnectorActionKind[];
  /** Найдешевший запит, який доводить, що ключ робочий. */
  verify(): Promise<void>;
  pull<E extends ConnectorEntity>(entity: E, request: PullRequest): Promise<Page<EntityMap[E]>>;
  prepare(action: ConnectorAction): Promise<PreparedAction>;
  rollback(data: RollbackData): Promise<JsonObject>;
}

export type AdapterContext = {
  credentials: string | null;
  config: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};
