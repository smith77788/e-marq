/** Приведення «сирих» значень платформ до стандарту. Чисті функції без мережі. */
import { ConnectorError } from "./errors";
import type { Page, UnifiedOrderStatus } from "./types";

export type Raw = Record<string, unknown>;

export function isRaw(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
export const obj = (v: unknown): Raw => (isRaw(v) ? v : {});
export const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRaw) : []);

/** Непорожній рядок або null. */
export function str(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = str(v)?.replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/** «1 234,50» → 123450. null, якщо це не число. */
export function toCents(v: unknown): number | null {
  const n = num(v);
  if (n === null) return null;
  const cents = Math.round(n * 100 + (n >= 0 ? 1e-6 : -1e-6));
  return Math.abs(cents) <= 2_147_483_647 ? cents : null;
}

/** Копійки → «1234.50» для API, які приймають суму рядком. */
export function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function stripHtml(v: unknown, max = 2000): string | null {
  const s = str(v);
  if (!s) return null;
  return (
    s
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max) || null
  );
}

export function email(v: unknown): string | null {
  const s = str(v)?.toLowerCase() ?? null;
  return s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

/** Український номер без коду країни доповнюємо; решту приймаємо лише з кодом. */
export function phone(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const digits = s.replace(/\D/g, "");
  if (/^0\d{9}$/.test(digits)) return `+38${digits}`;
  if (/^80\d{9}$/.test(digits)) return `+3${digits}`;
  if (/^380\d{9}$/.test(digits)) return `+${digits}`;
  return s.startsWith("+") && digits.length >= 9 && digits.length <= 15 ? `+${digits}` : null;
}

export function fullName(...parts: unknown[]): string | null {
  return (
    parts
      .map(str)
      .filter((p): p is string => p !== null)
      .join(" ") || null
  );
}

export function currency(v: unknown): string | null {
  const s = str(v)?.toUpperCase() ?? null;
  return s && /^[A-Z]{3}$/.test(s) ? s : null;
}

/**
 * Дата → ISO. Рядок без зони трактується в `timeZone` (UTC за замовчуванням),
 * бо інакше замовлення «пливуть» на кілька годин і потрапляють не в той день.
 */
export function isoDate(v: unknown, timeZone = "UTC"): string | null {
  const s = str(v);
  if (!s || s.startsWith("0000")) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/.exec(s);
  if (!local) {
    const t = /^\d{4}-\d{2}-\d{2}T/.test(s) ? Date.parse(s) : NaN;
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  const [, y, mo, d, h = "0", mi = "0", sec = "0"] = local;
  const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
  if (Number.isNaN(asUtc) || new Date(asUtc).getUTCDate() !== +d) return null;
  if (timeZone === "UTC") return new Date(asUtc).toISOString();
  // Двічі: перша оцінка зсуву може припасти на інший бік переведення годинника.
  let t = asUtc - zoneOffsetMs(asUtc, timeZone);
  t = asUtc - zoneOffsetMs(t, timeZone);
  return new Date(t).toISOString();
}

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const p = zoneParts(new Date(utcMs), timeZone);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

function zoneParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((x) => x.type === type)?.value);
  return {
    y: get("year"),
    mo: get("month"),
    d: get("day"),
    h: get("hour"),
    mi: get("minute"),
    s: get("second"),
  };
}

/** ISO → «YYYY-MM-DD HH:MM:SS» у зоні магазину: так фільтрують KeyCRM, SalesDrive, Хорошоп. */
export function localDateTime(iso: string, timeZone = "UTC"): string {
  const p = zoneParts(new Date(iso), timeZone);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${z(p.mo)}-${z(p.d)} ${z(p.h)}:${z(p.mi)}:${z(p.s)}`;
}

export function timeZoneOf(config: Record<string, unknown>, fallback = "Europe/Kyiv"): string {
  const tz = str(config.timezone);
  if (!tz) return fallback;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    throw new ConnectorError("bad_config", `Невідомий часовий пояс магазину: ${tz}`);
  }
}

// ─── Статуси замовлень ───────────────────────────────────────────────────────

// \b у JS не розуміє кирилицю, тому межі слів задаємо через \p{L}.
const word = (alternatives: string) => new RegExp(`(?<!\\p{L})(?:${alternatives})(?!\\p{L})`, "u");
const REFUNDED = /повернен|повернут|возврат|возвращ|refund|returned|zwrot|zwróc/u;
const CANCELLED =
  /відмов|отказ|скасован|отмен|анульован|аннулир|cancel|declin|failed|anulowan|дублікат|дубль|спам|(?<!\p{L})(?:не\s?доставлен|не\s?викуп|не\s?выкуп|не\s?забра)/u;
const UNPAID = /(?<!\p{L})не\s?оплачен|очіку\p{L}* (?:на )?оплат|ожида\p{L}* оплат|unpaid|not[_ ]paid/u;
const FULFILLED = word(
  "виконан[оийаі]|выполнен[оыа]?|доставлен[оиаы]?|завершен[оиаы]?|вручен[оаы]?|отриман[оаі]|получен[оаы]?|успішно|completed?|fulfilled|delivered|done|zrealizowane|dostarczone",
);
const PAID = word("оплачен[оиаы]?|paid|opłacone");

/**
 * Назва статусу → стандарт. Магазини перейменовують статуси, тому точний збіг
 * не працює, а невідома назва лишається `pending`, щоб не завищити продажі.
 */
export function classifyStatus(name: string): UnifiedOrderStatus {
  const s = name.toLowerCase().trim();
  if (REFUNDED.test(s)) return "refunded";
  if (CANCELLED.test(s)) return "cancelled";
  if (UNPAID.test(s)) return "pending";
  if (FULFILLED.test(s)) return "fulfilled";
  if (PAID.test(s)) return "paid";
  return "pending";
}

const STATUSES: readonly string[] = ["pending", "paid", "fulfilled", "cancelled", "refunded"];

/** Ручне налаштування власника (`config.status_map`: id статусу → стандарт) має перевагу. */
export function statusOverride(
  config: Record<string, unknown>,
  statusId: string | null,
): UnifiedOrderStatus | null {
  const v = statusId === null ? null : str(obj(config.status_map)[statusId]);
  return v !== null && STATUSES.includes(v) ? (v as UnifiedOrderStatus) : null;
}

// ─── Сторінка ────────────────────────────────────────────────────────────────

export class RowError extends Error {}

/** Обов'язкове поле запису: без нього рядок відхиляється з поясненням. */
export function need<T>(v: T | null | undefined, field: string): T {
  if (v === null || v === undefined) throw new RowError(`Немає або некоректне поле «${field}»`);
  return v;
}

/** Один зіпсований запис не має зупиняти імпорт решти. */
export function mapPage<T>(
  rows: Raw[],
  map: (row: Raw) => T | T[] | null,
  nextCursor: string | null,
  idOf: (row: Raw) => string | null = (r) => str(r.id),
): Page<T> {
  const page: Page<T> = { items: [], rejected: [], nextCursor };
  for (const row of rows) {
    try {
      const mapped = map(row);
      if (Array.isArray(mapped)) page.items.push(...mapped);
      else if (mapped !== null) page.items.push(mapped);
    } catch (e) {
      if (!(e instanceof RowError)) throw e;
      page.rejected.push({ externalId: idOf(row) ?? "?", reason: e.message });
    }
  }
  return page;
}

export function pageNumber(cursor: string | null | undefined): number {
  const n = Number(cursor ?? 1);
  return Number.isInteger(n) && n > 0 ? n : 1;
}
