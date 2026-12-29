/**
 * Turns raw text cells into typed records. Pure and shared: the browser runs it
 * to preview problems, the server runs it again before writing.
 *
 * A value that cannot be read is an error with a reason, never a silent 0 or
 * today's date.
 */
import { z } from "zod";

export type SaleStatus = "pending" | "paid" | "fulfilled" | "cancelled" | "refunded";
export const SALE_STATUSES = ["pending", "paid", "fulfilled", "cancelled", "refunded"] as const;

export type NormalizeOptions = {
  /** How to read 05/06/2024. Decided once per file, never per row. */
  dateOrder: "dmy" | "mdy";
  defaultCurrency: string;
  /** Status texts of this store that are not in the built-in list, lower-cased. */
  statusMap: Record<string, SaleStatus>;
  now: Date;
};

export type RawRow = Record<string, string | undefined>;
export type Normalized<T> =
  | { ok: true; value: T; warnings: string[] }
  | { ok: false; message: string };

/** PostgreSQL integer, the type of every *_cents column on orders. */
const MAX_CENTS = 2_147_483_647;

// ── scalars ────────────────────────────────────────────────────────────────

/** "1 200,50 грн" -> 120050. Digits are handled as text, so no float rounding. */
export function parseMoney(raw: string): number | null {
  const s = raw
    .replace(/(грн|uah|usd|eur|pln|руб|zł|[₴$€£₽])\.?/gi, "")
    .replace(/[\s\u00A0\u202F']/g, "");
  if (!/^\d[\d.,]*$/.test(s)) return null;

  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let decimalAt = Math.max(lastDot, lastComma);
  if (decimalAt >= 0 && (lastDot < 0 || lastComma < 0)) {
    const separator = s[decimalAt];
    const count = s.split(separator).length - 1;
    const tail = s.length - decimalAt - 1;
    // 1,234,567 and 1,234 are thousands; 99.500 is a decimal
    if (count > 1 || (separator === "," && tail === 3)) decimalAt = -1;
  }
  const whole = (decimalAt < 0 ? s : s.slice(0, decimalAt)).replace(/[.,]/g, "");
  const fraction = decimalAt < 0 ? "" : s.slice(decimalAt + 1);
  const groups = (decimalAt < 0 ? s : s.slice(0, decimalAt)).split(/[.,]/);
  if (groups.length > 1 && groups.slice(1).some((g) => g.length !== 3)) return null;

  const cents =
    Number(whole) * 100 +
    Number(fraction.slice(0, 2).padEnd(2, "0")) +
    (Number(fraction[2] ?? "0") >= 5 ? 1 : 0);
  return cents <= MAX_CENTS ? cents : null;
}

function utc(y: number, mo: number, d: number, h: number, mi: number, s: number): Date | null {
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  // Date.UTC accepts 31.02 and moves it to March
  const same =
    date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
  return same && h < 24 && mi < 60 && s < 60 ? date : null;
}

/** Times without a zone are read as UTC; a date alone becomes noon, so no zone shifts the day. */
export function parseDate(raw: string, dateOrder: "dmy" | "mdy"): Date | null {
  const s = raw.trim();
  const iso =
    /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(Z|UTC|[+-]\d{2}:?\d{2})?)?$/i.exec(
      s,
    );
  if (iso) {
    const [, y, mo, d, h, mi, sec, zone] = iso;
    const date = utc(+y, +mo, +d, h ? +h : 12, +(mi ?? 0), +(sec ?? 0));
    const offset = zone && /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
    if (!date || !offset) return date;
    const minutes = (+offset[2] * 60 + +offset[3]) * (offset[1] === "-" ? -1 : 1);
    return new Date(date.getTime() - minutes * 60_000);
  }
  const local =
    /^(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i.exec(
      s,
    );
  if (!local) return null;
  const [, a, separator, b, year, h, mi, sec, half] = local;
  // Dots are always day first; only slashes and dashes are ambiguous.
  const monthFirst = separator !== "." && dateOrder === "mdy";
  let hour = h ? +h : 12;
  if (half) hour = (hour % 12) + (/pm/i.test(half) ? 12 : 0);
  return utc(
    year.length === 2 ? 2000 + +year : +year,
    monthFirst ? +a : +b,
    monthFirst ? +b : +a,
    hour,
    +(mi ?? 0),
    +(sec ?? 0),
  );
}

/** What one ambiguous date says about the order used in its file. */
export function dateOrderHint(raw: string): "dmy" | "mdy" | null {
  const m = /^(\d{1,2})[/-](\d{1,2})[/-]\d{2,4}\b/.exec(raw.trim());
  if (!m) return null;
  if (+m[1] > 12) return "dmy";
  return +m[2] > 12 ? "mdy" : null;
}

/** International form; ten digits starting with 0 are a Ukrainian number. */
export function normalizePhone(raw: string): string | null {
  if (/e\+?\d+$/i.test(raw.trim())) return null; // 3.80671E+11: Excel lost the digits
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (!raw.trim().startsWith("+")) {
    if (/^0\d{9}$/.test(digits)) digits = `38${digits}`;
    else if (/^80\d{9}$/.test(digits)) digits = `3${digits}`;
    else if (/^\d{9}$/.test(digits)) digits = `380${digits}`;
  }
  return /^[1-9]\d{9,14}$/.test(digits) ? `+${digits}` : null;
}

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/.test(email) ? email : null;
}

function parseCurrency(raw: string, fallback: string): string | null {
  const s = raw.trim().replace(/\.$/, "").toUpperCase();
  if (!s) return fallback;
  const symbols: Record<string, string> = {
    ГРН: "UAH",
    "₴": "UAH",
    $: "USD",
    "€": "EUR",
    ZŁ: "PLN",
  };
  return symbols[s] ?? (/^[A-Z]{3}$/.test(s) ? s : null);
}

const STATUS_WORDS: Record<SaleStatus, string[]> = {
  pending: [
    "pending",
    "new",
    "processing",
    "on hold",
    "on-hold",
    "authorized",
    "unpaid",
    "нове",
    "новий",
    "новый",
    "в обробці",
    "в обработке",
    "очікує оплати",
    "ожидает оплаты",
    "не оплачено",
    "прийнято",
    "принят",
  ],
  paid: ["paid", "partially refunded", "оплачено", "оплачен", "сплачено", "оплачено повністю"],
  fulfilled: [
    "fulfilled",
    "completed",
    "complete",
    "delivered",
    "shipped",
    "виконано",
    "виконаний",
    "выполнен",
    "доставлено",
    "доставлен",
    "отримано",
    "получен",
    "завершено",
    "завершен",
    "відправлено",
    "отправлен",
  ],
  cancelled: [
    "cancelled",
    "canceled",
    "voided",
    "failed",
    "expired",
    "скасовано",
    "скасований",
    "отменен",
    "отменён",
    "відмова",
    "отказ",
    "анульовано",
  ],
  refunded: ["refunded", "returned", "повернено", "повернення", "возврат", "возвращен"],
};
const STATUS_BY_WORD = new Map(
  SALE_STATUSES.flatMap((status) => STATUS_WORDS[status].map((w) => [w, status] as const)),
);

export const statusKey = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, " ");

export function parseStatus(raw: string, custom: Record<string, SaleStatus>): SaleStatus | null {
  const key = statusKey(raw);
  return (Object.hasOwn(custom, key) ? custom[key] : undefined) ?? STATUS_BY_WORD.get(key) ?? null;
}

function parseConsent(raw: string): boolean | null {
  const s = raw.trim().toLowerCase();
  if (["1", "true", "yes", "y", "так", "да", "+", "subscribed"].includes(s)) return true;
  if (["0", "false", "no", "n", "ні", "нет", "-", "unsubscribed"].includes(s)) return false;
  return null;
}

// ── records ────────────────────────────────────────────────────────────────

const text = (max: number) => z.string().min(1).max(max);
const cents = z.number().int().min(0).max(MAX_CENTS);
const contact = {
  email: z.string().nullable(),
  phone: z.string().nullable(),
  name: text(200).nullable(),
};

/** The shape `import_batch` accepts. Connectors can produce it directly. */
export const customerRecordSchema = z.object({
  ...contact,
  externalId: text(200).nullable(),
  telegramUsername: text(64).nullable(),
  /** null = the source does not say; never treated as consent */
  consentMarketing: z.boolean().nullable(),
});
export const orderRecordSchema = z.object({
  externalId: text(200),
  placedAt: z.string().datetime(),
  status: z.enum(SALE_STATUSES),
  currency: z.string().regex(/^[A-Z]{3}$/),
  totalCents: cents,
  subtotalCents: cents,
  customer: z.object({ ...contact, externalId: text(200).nullable().optional() }),
  items: z
    .array(
      z.object({
        name: text(500),
        sku: text(200).nullable(),
        quantity: z.number().int().min(1).max(1_000_000),
        unitPriceCents: cents,
      }),
    )
    .max(500),
});
export type CustomerRecord = z.infer<typeof customerRecordSchema>;
export type OrderRecord = z.infer<typeof orderRecordSchema>;

const cellOf = (row: RawRow, field: string) => (row[field] ?? "").trim();
const clip = (s: string, max: number) => (s ? s.slice(0, max) : null);

function readContact(get: (field: string) => string, warnings: string[]) {
  const email = get("email");
  const phone = get("phone");
  const result = {
    email: email ? normalizeEmail(email) : null,
    phone: phone ? normalizePhone(phone) : null,
  };
  if (email && !result.email) warnings.push(`не вдалося прочитати email «${email.slice(0, 60)}»`);
  if (phone && !result.phone) warnings.push(`не вдалося прочитати телефон «${phone.slice(0, 40)}»`);
  return result;
}

export function normalizeCustomer(row: RawRow): Normalized<CustomerRecord> {
  const warnings: string[] = [];
  const get = (f: string) => cellOf(row, f);
  const { email, phone } = readContact(get, warnings);
  const externalId = clip(get("externalId"), 200);
  if (!email && !phone && !externalId) {
    return { ok: false, message: warnings[0] ?? "немає email, телефону або коду клієнта" };
  }
  const consentRaw = get("consentMarketing");
  const consentMarketing = consentRaw ? parseConsent(consentRaw) : null;
  if (consentRaw && consentMarketing === null) {
    warnings.push(
      `незрозуміла згода на розсилку «${consentRaw.slice(0, 40)}», вважаємо, що згоди немає`,
    );
  }
  return {
    ok: true,
    warnings,
    value: {
      email,
      phone,
      externalId,
      name: clip(get("name"), 200),
      telegramUsername: clip(get("telegramUsername").replace(/^@/, ""), 64),
      consentMarketing,
    },
  };
}

/** One order; exports with line items repeat the order number on several rows. */
export function normalizeOrder(rows: RawRow[], options: NormalizeOptions): Normalized<OrderRecord> {
  const fail = (message: string): Normalized<OrderRecord> => ({ ok: false, message });
  const warnings: string[] = [];
  // Shopify fills order-level columns only on the first row of an order.
  const first = (f: string) => rows.map((r) => cellOf(r, f)).find((v) => v !== "") ?? "";

  const externalId = first("externalId");
  if (!externalId) return fail("немає номера замовлення");
  if (externalId.length > 200) return fail("занадто довгий номер замовлення");

  const dateRaw = first("placedAt");
  if (!dateRaw) return fail("немає дати замовлення");
  const placedAt = parseDate(dateRaw, options.dateOrder);
  if (!placedAt) return fail(`не вдалося прочитати дату «${dateRaw.slice(0, 40)}»`);
  if (placedAt.getUTCFullYear() < 2000 || placedAt.getTime() > options.now.getTime() + 86_400_000) {
    return fail(`неможлива дата замовлення «${dateRaw.slice(0, 40)}»`);
  }

  const statusRaw = first("status");
  // No status column: the file is a list of completed sales.
  const status = statusRaw ? parseStatus(statusRaw, options.statusMap) : "paid";
  if (!status) return fail(`невідомий статус «${statusRaw.slice(0, 60)}»`);

  const currencyRaw = first("currency");
  const currency = parseCurrency(currencyRaw, options.defaultCurrency);
  if (!currency) return fail(`невідома валюта «${currencyRaw.slice(0, 20)}»`);

  const totals = [...new Set(rows.map((r) => cellOf(r, "total")).filter((v) => v !== ""))];
  const parsedTotals = new Set(totals.map(parseMoney));
  if (parsedTotals.has(null)) {
    if (totals.some((t) => /^[-−(]\s*\d/.test(t))) {
      return fail("відʼємна сума: повернення позначайте статусом, а не мінусом");
    }
    return fail(
      `не вдалося прочитати суму «${totals.find((t) => parseMoney(t) === null)?.slice(0, 40)}»`,
    );
  }
  if (parsedTotals.size > 1) {
    return fail(
      "у рядках одного замовлення різні суми: схоже, вибрано суму за товар, а не за замовлення",
    );
  }
  const fileTotal = [...parsedTotals][0] ?? null;

  const lineRows = rows.filter((r) => cellOf(r, "productName") || cellOf(r, "sku"));
  const items: OrderRecord["items"] = [];
  for (const row of lineRows) {
    const label = cellOf(row, "productName") || cellOf(row, "sku");
    const quantityRaw = cellOf(row, "quantity");
    const quantityMatch = /^(\d{1,7})(?:[.,]0+)?$/.exec(quantityRaw || "1");
    const quantity = quantityMatch ? Number(quantityMatch[1]) : 0;
    if (quantity < 1 || quantity > 1_000_000) {
      return fail(
        `кількість товару «${label.slice(0, 60)}» має бути цілим числом, а не «${quantityRaw}»`,
      );
    }
    const priceRaw = cellOf(row, "unitPrice");
    let unitPriceCents = priceRaw ? parseMoney(priceRaw) : null;
    if (priceRaw && unitPriceCents === null) {
      return fail(`не вдалося прочитати ціну товару «${priceRaw.slice(0, 40)}»`);
    }
    if (unitPriceCents === null && lineRows.length === 1 && fileTotal !== null) {
      unitPriceCents = Math.round(fileTotal / quantity);
    }
    if (unitPriceCents === null) return fail(`немає ціни товару «${label.slice(0, 60)}»`);
    items.push({
      name: label.slice(0, 500),
      sku: clip(cellOf(row, "sku"), 200),
      quantity,
      unitPriceCents,
    });
  }
  if (items.length > 500) return fail("понад 500 товарів в одному замовленні");

  const itemsTotal = items.reduce((sum, i) => sum + i.quantity * i.unitPriceCents, 0);
  const totalCents = fileTotal ?? (items.length ? itemsTotal : null);
  if (totalCents === null) return fail("немає суми замовлення");
  const subtotalCents = items.length ? itemsTotal : totalCents;
  if (Math.max(totalCents, subtotalCents) > MAX_CENTS)
    return fail("занадто велика сума замовлення");

  const { email, phone } = readContact(first, warnings);
  if (!email && !phone)
    warnings.push("немає email і телефону: замовлення не потрапить до аналізу клієнтів");

  return {
    ok: true,
    warnings,
    value: {
      externalId,
      placedAt: placedAt.toISOString(),
      status,
      currency,
      totalCents,
      subtotalCents,
      customer: { email, phone, name: clip(first("customerName"), 200) },
      items,
    },
  };
}
