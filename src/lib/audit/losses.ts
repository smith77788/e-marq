/**
 * Формула «магазин втрачає X на місяць». Чиста, детермінована, без БД.
 *
 *  dormant  — постійні покупці, яких RFM-аналіз позначив як "churning".
 *             Втрата = їхні звичні витрати за місяць.
 *  stockout — товар продавався, а зараз залишок 0. Втрата = темп × ціна × 30.
 *  falling  — товар є, але аналіз підтвердив падіння попиту.
 *             Втрата = різниця виручки між двома періодами, зведена до місяця.
 *
 * Покупець, що пішов, і товар, що просів, часто є одними й тими самими
 * грошима. Тому підсумок — це більша зі сторін (клієнти / товари), а не сума.
 */
import type {
  AuditChurning,
  AuditCustomer,
  AuditGap,
  AuditProduct,
  AuditStep,
  AuditVerdict,
} from "./types";

export const DAYS_IN_MONTH = 30;
/** Мовчить довше року — це вже не втрата цього місяця. */
export const DORMANT_MAX_DAYS = 365;
export const AT_RISK_DAYS = 14;
export const VIP_SHARE = 0.2;
const ONE_TIME_MIN_DAYS = 30;
const STALE_DAYS = 14;
const DAY_MS = 86_400_000;

export function dormantCustomers(churning: readonly AuditChurning[]): AuditChurning[] {
  return churning.filter((c) => c.stage === "churning" && c.recencyDays <= DORMANT_MAX_DAYS);
}

/** VIP — верхні 20% покупців за витратами. */
export function vipIds(customers: readonly AuditCustomer[]): Set<string> {
  const ranked = [...customers].sort(
    (a, b) => b.monetaryCents - a.monetaryCents || a.customerId.localeCompare(b.customerId),
  );
  return new Set(ranked.slice(0, Math.ceil(ranked.length * VIP_SHARE)).map((c) => c.customerId));
}

export function classifyProducts(products: readonly AuditProduct[]) {
  const stockout: AuditProduct[] = [];
  const falling: AuditProduct[] = [];
  const atRisk: AuditProduct[] = [];
  for (const p of products) {
    if (p.stock !== null && p.stock <= 0) {
      if (p.unitsPerDay > 0) stockout.push(p);
      continue;
    }
    if (p.trend === "falling") falling.push(p);
    if (p.daysOfStock !== null && p.daysOfStock < AT_RISK_DAYS) atRisk.push(p);
  }
  return { stockout, falling, atRisk };
}

const dormantLoss = (c: AuditChurning) => (c.runRate90dCents * DAYS_IN_MONTH) / 90;

function stockoutLoss(p: AuditProduct): number {
  const units = p.unitsRecent + p.unitsPrior;
  if (units === 0) return 0;
  const avgPrice = (p.revenueRecentCents + p.revenuePriorCents) / units;
  return p.unitsPerDay * DAYS_IN_MONTH * avgPrice;
}

function total<T>(items: readonly T[], loss: (item: T) => number): number {
  return Math.round(items.reduce((sum, item) => sum + loss(item), 0));
}

function topNames<T>(
  items: readonly T[],
  weight: (item: T) => number,
  name: (item: T) => string | undefined,
): string[] {
  return [...items]
    .sort((a, b) => weight(b) - weight(a))
    .map(name)
    .filter((n): n is string => !!n)
    .slice(0, 3);
}

export type VerdictInput = {
  customers: readonly AuditCustomer[];
  churning: readonly AuditChurning[];
  /** Імена покупців для прикладів. */
  names: ReadonlyMap<string, string>;
  products: readonly AuditProduct[];
  /** Довжина періоду, за який рахуються unitsRecent і unitsPrior. */
  windowDays: number;
  currency: string;
  asOf: Date | null;
  now: Date;
  gaps: readonly AuditGap[];
};

export function buildVerdict(input: VerdictInput): AuditVerdict {
  const { customers, products, currency, asOf, now } = input;
  const dormant = dormantCustomers(input.churning);
  const oneTime = customers.filter(
    (c) =>
      c.frequency === 1 && c.recencyDays >= ONE_TIME_MIN_DAYS && c.recencyDays <= DORMANT_MAX_DAYS,
  );
  const fallingLoss = (p: AuditProduct) =>
    (Math.max(0, p.revenuePriorCents - p.revenueRecentCents) * DAYS_IN_MONTH) / input.windowDays;
  const customerName = (c: AuditCustomer) => input.names.get(c.customerId);
  const productName = (p: AuditProduct) => p.name;
  const { stockout, falling, atRisk } = classifyProducts(products);

  const losses = {
    dormant: { count: dormant.length, monthlyCents: total(dormant, dormantLoss) },
    stockout: { count: stockout.length, monthlyCents: total(stockout, stockoutLoss) },
    falling: { count: falling.length, monthlyCents: total(falling, fallingLoss) },
  };
  const monthlyLossCents = Math.max(
    losses.dormant.monthlyCents,
    losses.stockout.monthlyCents + losses.falling.monthlyCents,
  );

  const lossSteps: AuditStep[] = [
    {
      kind: "dormant",
      count: dormant.length,
      monthlyLossCents: losses.dormant.monthlyCents,
      examples: topNames(dormant, dormantLoss, customerName),
    },
    {
      kind: "stockout",
      count: stockout.length,
      monthlyLossCents: losses.stockout.monthlyCents,
      examples: topNames(stockout, stockoutLoss, productName),
    },
    {
      kind: "falling",
      count: falling.length,
      monthlyLossCents: losses.falling.monthlyCents,
      examples: topNames(falling, fallingLoss, productName),
    },
  ];
  // Втрати за розміром, далі — ризики й можливості, якщо втрат менше трьох.
  const steps: AuditStep[] = [
    ...lossSteps.sort((a, b) => (b.monthlyLossCents ?? 0) - (a.monthlyLossCents ?? 0)),
    {
      kind: "at_risk" as const,
      count: atRisk.length,
      monthlyLossCents: null,
      examples: topNames(atRisk, stockoutLoss, productName),
    },
    {
      kind: "one_time" as const,
      count: oneTime.length,
      monthlyLossCents: null,
      examples: topNames(oneTime, (c) => c.monetaryCents, customerName),
    },
  ]
    .filter((s) => s.count > 0 && s.monthlyLossCents !== 0)
    .slice(0, 3);

  // «Все добре» можна сказати лише тоді, коли обидві сторони справді перевірено.
  const blind = input.gaps.some((g) =>
    ["no_orders", "short_history", "few_orders", "no_repeat_customers", "no_line_items"].includes(
      g,
    ),
  );
  return {
    outcome: monthlyLossCents > 0 ? "loss" : blind ? "insufficient" : "healthy",
    currency,
    asOf: asOf?.toISOString() ?? null,
    isStale: asOf !== null && now.getTime() - asOf.getTime() > STALE_DAYS * DAY_MS,
    monthlyLossCents,
    losses,
    steps,
    gaps: [...input.gaps],
  };
}
