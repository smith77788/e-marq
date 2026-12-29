/**
 * Живий аудит магазину: спільні типи сервера (SSE) і клієнта.
 *
 * Усі суми в копійках. Жодне число тут не вигадується: якщо даних бракує,
 * етап отримує статус "skipped" із причиною, а вердикт — "insufficient".
 */

/**
 * Лише ті поля RFM і товарного аналізу (src/lib/analytics), які потрібні аудиту.
 * Власних порогів «клієнт пішов» чи «товар просів» аудит не має.
 */
export type AuditCustomer = {
  customerId: string;
  recencyDays: number;
  frequency: number;
  monetaryCents: number;
};
export type AuditChurning = AuditCustomer & {
  stage: "slipping" | "churning";
  /** Звичні витрати покупця за 90 днів. */
  runRate90dCents: number;
};
export type AuditProduct = {
  productKey: string;
  name: string;
  stock: number | null;
  unitsPerDay: number;
  daysOfStock: number | null;
  trend: "falling" | "rising" | "stable" | "insufficient_data";
  unitsRecent: number;
  unitsPrior: number;
  revenueRecentCents: number;
  revenuePriorCents: number;
};

export const AUDIT_STAGES = ["import", "orders", "customers", "products", "losses"] as const;
export type AuditStageId = (typeof AUDIT_STAGES)[number];
export type AuditStageStatus = "running" | "done" | "skipped";

export type AuditLossKind = "dormant" | "stockout" | "falling";
export type AuditStepKind = AuditLossKind | "at_risk" | "one_time";

export type AuditStep = {
  kind: AuditStepKind;
  /** Кількість клієнтів або товарів, яких стосується крок. */
  count: number;
  /** Втрати за місяць; null — це ризик або можливість, а не втрата. */
  monthlyLossCents: number | null;
  /** До трьох реальних назв для прикладу. */
  examples: string[];
};

export type AuditVerdict = {
  outcome: "loss" | "healthy" | "insufficient";
  currency: string;
  /** Дата зрізу: день останнього продажу в даних (ISO). */
  asOf: string | null;
  /** Дані закінчуються раніше, ніж два тижні тому. */
  isStale: boolean;
  monthlyLossCents: number;
  losses: Record<AuditLossKind, { count: number; monthlyCents: number }>;
  steps: AuditStep[];
  /** Чого бракує, щоб порахувати точніше. */
  gaps: AuditGap[];
};

export type AuditGap =
  | "import_failed"
  | "no_orders"
  | "short_history"
  | "few_orders"
  | "no_repeat_customers"
  | "no_line_items"
  | "no_stock"
  | "other_currency"
  | "truncated";

export type AuditStageDetail = {
  processed?: number;
  total?: number;
  /** Іменовані лічильники для підпису етапу. */
  facts?: Record<string, number>;
  gap?: AuditGap;
};

export type AuditEvent =
  | { type: "stage"; stage: AuditStageId; status: AuditStageStatus; detail: AuditStageDetail }
  | { type: "verdict"; verdict: AuditVerdict }
  | { type: "error"; message: string };
