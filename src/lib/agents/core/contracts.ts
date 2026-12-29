/**
 * Контракт агента: єдина строга Zod-схема, через яку проходить КОЖНА пропозиція
 * перед записом в agent_proposals. Модуль чистий (без серверних імпортів), тож
 * його можна використовувати і в UI, і в тестах.
 *
 * Гроші — лише цілі копійки. Усі суми рахує код агента, ніколи не LLM.
 */
import { z } from "zod";

export const AGENT_TYPES = ["retention", "aov_booster", "inventory_guard", "trend_sniper"] as const;
export const agentTypeSchema = z.enum(AGENT_TYPES);
export type AgentType = z.infer<typeof agentTypeSchema>;

export const PROPOSAL_STATUSES = ["PENDING", "APPROVED", "REJECTED", "ROLLED_BACK"] as const;
export const proposalStatusSchema = z.enum(PROPOSAL_STATUSES);
export type ProposalStatus = z.infer<typeof proposalStatusSchema>;

/** int4 у PostgreSQL: усі *_cents колонки цього проєкту мають саме цей тип. */
const MAX_CENTS = 2_147_483_647;
const cents = z.number().int().min(0).max(MAX_CENTS);
const signedCents = z.number().int().min(-MAX_CENTS).max(MAX_CENTS);
const uuid = z.string().uuid();
const uniqueUuids = (min: number, max: number) =>
  z
    .array(uuid)
    .min(min)
    .max(max)
    .refine((a) => new Set(a).size === a.length, "Ідентифікатори не мають повторюватися");

/** Верхня межа знижки, яку агент узагалі може запропонувати. Дублюється у SQL. */
export const MAX_DISCOUNT_PCT = 30;
export const MAX_CAMPAIGN_AUDIENCE = 200;
/** Стеля підвищення ціни. Дублюється у SQL (_apply_price_change). */
export const MAX_PRICE_RISE_PCT = 10;

// ─── ROI ─────────────────────────────────────────────────────────────────────

export const roiSchema = z
  .object({
    expected_revenue_cents: cents,
    gross_margin_pct: z.number().min(0).max(100),
    /** measured — із собівартості товарів; assumed — собівартість не заповнена. */
    margin_source: z.enum(["measured", "assumed"]),
    gross_profit_cents: signedCents,
    /** Витрати на саму дію (вартість знижок). */
    action_cost_cents: cents,
    /** Гроші, заморожені в закупівлі (лише Inventory Guard). */
    capital_required_cents: cents,
    net_profit_cents: signedCents,
    /** net_profit / (action_cost + capital) × 100; null, коли вкладень немає. */
    roi_pct: z.number().finite().nullable(),
    horizon_days: z.number().int().min(1).max(365),
    /** Пояснення кожного припущення людською мовою для картки. */
    assumptions: z.array(z.string().min(1).max(300)).min(1).max(8),
  })
  .strict()
  .superRefine((r, ctx) => {
    const gross = Math.round((r.expected_revenue_cents * r.gross_margin_pct) / 100);
    if (Math.abs(gross - r.gross_profit_cents) > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["gross_profit_cents"],
        message: "Не збігається з маржею",
      });
    }
    if (r.net_profit_cents !== r.gross_profit_cents - r.action_cost_cents) {
      ctx.addIssue({
        code: "custom",
        path: ["net_profit_cents"],
        message: "Не збігається з витратами",
      });
    }
    const expected = roiPct(r.net_profit_cents, r.action_cost_cents + r.capital_required_cents);
    if (expected !== r.roi_pct) {
      ctx.addIssue({
        code: "custom",
        path: ["roi_pct"],
        message: "ROI не збігається з розрахунком",
      });
    }
  });
export type Roi = z.infer<typeof roiSchema>;

export function roiPct(netProfitCents: number, investedCents: number): number | null {
  if (investedCents <= 0) return null;
  return Math.round((netProfitCents / investedCents) * 1000) / 10;
}

/** Єдине місце, де складається ROI. Агенти передають лише вхідні величини. */
export function computeRoi(input: {
  expectedRevenueCents: number;
  grossMarginPct: number;
  marginSource: Roi["margin_source"];
  actionCostCents?: number;
  capitalRequiredCents?: number;
  horizonDays: number;
  assumptions: string[];
}): Roi {
  const revenue = Math.min(MAX_CENTS, Math.max(0, Math.round(input.expectedRevenueCents)));
  const margin = Math.round(input.grossMarginPct * 10) / 10;
  const gross = Math.round((revenue * margin) / 100);
  const cost = Math.min(MAX_CENTS, Math.max(0, Math.round(input.actionCostCents ?? 0)));
  const capital = Math.min(MAX_CENTS, Math.max(0, Math.round(input.capitalRequiredCents ?? 0)));
  const net = gross - cost;
  return {
    expected_revenue_cents: revenue,
    gross_margin_pct: margin,
    margin_source: input.marginSource,
    gross_profit_cents: gross,
    action_cost_cents: cost,
    capital_required_cents: capital,
    net_profit_cents: net,
    roi_pct: roiPct(net, cost + capital),
    horizon_days: input.horizonDays,
    assumptions: input.assumptions,
  };
}

// ─── Payload виконання ───────────────────────────────────────────────────────

/**
 * Текст повідомлення. Дозволені лише плейсхолдери {name} та {code}: їх підставляє
 * SQL під час виконання, тому інші фігурні дужки клієнт побачив би як сміття.
 */
export const messageTemplateSchema = z
  .string()
  .trim()
  .min(20)
  .max(600)
  .refine((s) => !/[<>]/.test(s), "HTML у тексті заборонено")
  .refine((s) => !/[{}]/.test(s.replace(/\{(name|code)\}/g, "")), "Невідомий плейсхолдер");

export const winbackPayloadSchema = z
  .object({
    action: z.literal("winback_campaign"),
    customer_ids: uniqueUuids(1, MAX_CAMPAIGN_AUDIENCE),
    message_template: messageTemplateSchema,
    discount_pct: z.number().int().min(0).max(MAX_DISCOUNT_PCT),
    promo_valid_days: z.number().int().min(1).max(90),
  })
  .strict();

export const bundlePayloadSchema = z
  .object({
    action: z.literal("create_bundle"),
    name: z.string().trim().min(3).max(120),
    product_ids: uniqueUuids(2, 5),
    individual_price_cents: cents.min(1),
    bundle_price_cents: cents.min(1),
    discount_pct: z.number().int().min(1).max(MAX_DISCOUNT_PCT),
    valid_days: z.number().int().min(1).max(90),
  })
  .strict();

/** Персональна рекомендація товару тим, хто купив пару до нього. Без знижки. */
export const upsellPayloadSchema = z
  .object({
    action: z.literal("upsell_campaign"),
    product_id: uuid,
    customer_ids: uniqueUuids(1, MAX_CAMPAIGN_AUDIENCE),
    message_template: messageTemplateSchema,
  })
  .strict();

export const restockPayloadSchema = z
  .object({
    action: z.literal("restock_request"),
    items: z
      .array(
        z
          .object({
            product_id: uuid,
            quantity: z.number().int().min(1).max(1_000_000),
            unit_cost_cents: cents.nullable(),
            days_until_stockout: z.number().min(0).max(3650),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .refine((a) => new Set(a.map((i) => i.product_id)).size === a.length, "Товари повторюються"),
    /** Призупинити промо й набори з цими товарами, щоб не прискорювати дефіцит. */
    pause_promotions: z.boolean(),
  })
  .strict();

/** Тимчасове підвищення ціни; через valid_days ціна повертається сама. */
export const priceChangePayloadSchema = z
  .object({
    action: z.literal("price_change"),
    product_id: uuid,
    old_price_cents: cents.min(1),
    new_price_cents: cents.min(1),
    valid_days: z.number().int().min(1).max(30),
  })
  .strict();

export const executionPayloadSchema = z
  .discriminatedUnion("action", [
    winbackPayloadSchema,
    bundlePayloadSchema,
    upsellPayloadSchema,
    restockPayloadSchema,
    priceChangePayloadSchema,
  ])
  .superRefine((p, ctx) => {
    if (p.action === "winback_campaign") {
      const hasCode = p.message_template.includes("{code}");
      if (hasCode !== p.discount_pct > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["message_template"],
          message: "{code} має бути в тексті тоді й лише тоді, коли є знижка",
        });
      }
    }
    if (p.action === "upsell_campaign" && p.message_template.includes("{code}")) {
      ctx.addIssue({
        code: "custom",
        path: ["message_template"],
        message: "Апсейл не має промокоду",
      });
    }
    if (
      p.action === "price_change" &&
      (p.new_price_cents <= p.old_price_cents ||
        p.new_price_cents * 100 > p.old_price_cents * (100 + MAX_PRICE_RISE_PCT))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["new_price_cents"],
        message: `Ціну можна лише підняти й не більше ніж на ${MAX_PRICE_RISE_PCT}%`,
      });
    }
    if (p.action === "create_bundle") {
      const expected = discountedCents(p.individual_price_cents, p.discount_pct);
      if (p.bundle_price_cents !== expected) {
        ctx.addIssue({
          code: "custom",
          path: ["bundle_price_cents"],
          message: "Ціна набору не відповідає знижці",
        });
      }
    }
  });
export type ExecutionPayload = z.infer<typeof executionPayloadSchema>;
export type ProposalAction = ExecutionPayload["action"];

/** Та сама формула, що й у checkout: знижка заокруглюється, потім віднімається. */
export function discountedCents(price: number, discountPct: number): number {
  return price - Math.round((price * discountPct) / 100);
}

// ─── Payload відкату ─────────────────────────────────────────────────────────

/**
 * До виконання rollback_payload містить лише `action` (план відкату).
 * SQL-виконавець дописує id реально створених або змінених рядків.
 */
export const rollbackPayloadSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("cancel_winback"),
      promotion_id: uuid.nullable().optional(),
      message_ids: z.array(uuid).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("remove_bundle"),
      bundle_id: uuid.optional(),
      promotion_id: uuid.optional(),
    })
    .strict(),
  z.object({ action: z.literal("cancel_upsell"), message_ids: z.array(uuid).optional() }).strict(),
  z
    .object({
      action: z.literal("cancel_restock"),
      request_ids: z.array(uuid).optional(),
      paused_promotion_ids: z.array(uuid).optional(),
      paused_bundle_ids: z.array(uuid).optional(),
    })
    .strict(),
  z.object({ action: z.literal("restore_price"), price_change_id: uuid.optional() }).strict(),
]);
export type RollbackPayload = z.infer<typeof rollbackPayloadSchema>;

const ROLLBACK_FOR: Record<ProposalAction, RollbackPayload["action"]> = {
  winback_campaign: "cancel_winback",
  create_bundle: "remove_bundle",
  upsell_campaign: "cancel_upsell",
  restock_request: "cancel_restock",
  price_change: "restore_price",
};
const ACTIONS_FOR: Record<AgentType, readonly ProposalAction[]> = {
  retention: ["winback_campaign"],
  aov_booster: ["create_bundle", "upsell_campaign"],
  inventory_guard: ["restock_request"],
  trend_sniper: ["restock_request", "price_change"],
};

export function rollbackPlanFor(action: ProposalAction): RollbackPayload {
  return { action: ROLLBACK_FOR[action] };
}

// ─── Пропозиція ──────────────────────────────────────────────────────────────

export const proposalDraftSchema = z
  .object({
    agent_type: agentTypeSchema,
    title: z.string().trim().min(5).max(160),
    summary: z.string().trim().min(10).max(800),
    expected_revenue_cents: cents,
    confidence_score: z.number().min(0).max(1),
    roi: roiSchema,
    execution_payload: executionPayloadSchema,
    rollback_payload: rollbackPayloadSchema,
    /** Стабільний ключ: не більше однієї відкритої картки на ту саму знахідку. */
    dedup_key: z.string().min(3).max(200),
    expires_in_days: z.number().int().min(1).max(30),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (!ACTIONS_FOR[p.agent_type].includes(p.execution_payload.action)) {
      ctx.addIssue({
        code: "custom",
        path: ["execution_payload", "action"],
        message: `Агент ${p.agent_type} не має права на дію ${p.execution_payload.action}`,
      });
    }
    if (ROLLBACK_FOR[p.execution_payload.action] !== p.rollback_payload.action) {
      ctx.addIssue({
        code: "custom",
        path: ["rollback_payload", "action"],
        message: "План відкату не відповідає дії",
      });
    }
    if (p.expected_revenue_cents !== p.roi.expected_revenue_cents) {
      ctx.addIssue({
        code: "custom",
        path: ["expected_revenue_cents"],
        message: "Сума картки не збігається з ROI",
      });
    }
  });
export type ProposalDraft = z.infer<typeof proposalDraftSchema>;
