/** Shape and wording of a public result card, shared by the image and the page. */
import { z } from "zod";

export const resultCardSchema = z
  .object({
    token: z.string(),
    revenue_cents: z.number().int().positive(),
    currency: z.string().length(3),
    orders_count: z.number().int().positive(),
    trend: z.array(z.number().int().min(0).max(100)),
    period_start: z.string(),
    period_end: z.string(),
    period_days: z.number().int().positive(),
    brand_name: z.string().nullable(),
    referral_code: z.string(),
  })
  .transform((r) => ({
    token: r.token,
    revenueCents: r.revenue_cents,
    currency: r.currency,
    ordersCount: r.orders_count,
    trend: r.trend,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    periodDays: r.period_days,
    brandName: r.brand_name,
    referralCode: r.referral_code,
  }));
export type ResultCard = z.output<typeof resultCardSchema>;

/** Tokens are 20 hex characters: anything else never reaches the database. */
export const RESULT_TOKEN = /^[0-9a-f]{20}$/;

const SYMBOLS: Record<string, string> = { UAH: "₴", USD: "$", EUR: "€", PLN: "zł" };

/** Rounds down: a public claim may understate the result, never overstate it. */
export function formatCardAmount(cents: number, currency: string): string {
  const digits = String(Math.floor(cents / 100)).replace(/\B(?=(\d{3})+$)/g, " ");
  return `${digits} ${SYMBOLS[currency] ?? currency}`;
}

/** Ukrainian plural: 1 замовлення, 2 замовлення, 5 замовлень. */
export function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
}

function day(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}

export function cardLines(card: ResultCard) {
  const n = card.ordersCount;
  const days = card.periodDays;
  return {
    amount: `+${formatCardAmount(card.revenueCents, card.currency)}`,
    headline: [
      "додаткової виручки",
      `за ${days} ${plural(days, "день", "дні", "днів")} завдяки MARQ`,
    ] as const,
    details: `${n} ${plural(n, "оплачене замовлення", "оплачені замовлення", "оплачених замовлень")}`,
    period: `${day(card.periodStart)} – ${day(card.periodEnd)}`,
    method: "Замовлення за промокодами агентів і після їхніх повідомлень покупцям",
  };
}

export const resultPath = (token: string) => `/result/${token}`;
export const resultImagePath = (token: string) => `/api/public/result-card/${token}`;
export const referralPath = (code: string) => `/r/${code}`;
