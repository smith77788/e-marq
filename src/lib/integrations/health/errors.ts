/**
 * Єдиний словник збоїв інтеграцій.
 *
 * Нові адаптери кидають `ConnectorError` з явним кодом. Старі конектори кидають
 * звичайний Error з HTTP-статусом у тексті ("Shopify API 401: ..."), тому
 * `classifyConnectorError` вміє розпізнати обидва варіанти.
 *
 * Файл чистий (без серверних імпортів) — його можна використовувати всюди.
 */
export const CONNECTION_CODES = [
  "auth_expired",
  "missing_scope",
  "account_suspended",
  "bad_config",
  "format_changed",
  "rate_limited",
  "provider_down",
  "network",
  "unknown",
] as const;
export type ConnectionCode = (typeof CONNECTION_CODES)[number];

export const WEBHOOK_CODES = ["webhook_signature", "webhook_format"] as const;
export type WebhookCode = (typeof WEBHOOK_CODES)[number];

export const SYNC_CODES = ["sync_failed", "sync_stuck"] as const;
export type SyncCode = (typeof SYNC_CODES)[number];

export type ProblemCode = ConnectionCode | WebhookCode | SyncCode;

/** Збої, що часто минають самі: турбуємо власника лише після кількох поспіль. */
export const TRANSIENT_CODES: ReadonlySet<ProblemCode> = new Set<ProblemCode>([
  "rate_limited",
  "provider_down",
  "network",
  "unknown",
]);

export class ConnectorError extends Error {
  readonly code: ConnectionCode;
  readonly httpStatus: number | null;
  readonly provider: string | null;
  constructor(
    code: ConnectionCode,
    message: string,
    opts: { httpStatus?: number; provider?: string } = {},
  ) {
    super(message);
    this.name = "ConnectorError";
    this.code = code;
    this.httpStatus = opts.httpStatus ?? null;
    this.provider = opts.provider ?? null;
  }
}

export type ClassifiedError = {
  code: ConnectionCode;
  httpStatus: number | null;
  /** Текст без ключів і токенів, безпечний для БД та UI. */
  message: string;
};

const MAX_MESSAGE = 300;

/** Прибирає з тексту ключі: відомі значення, токени за форматом, параметри URL. */
export function redactSecrets(
  text: string,
  secrets: Array<string | null | undefined> = [],
): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const part of [secret, ...secret.split(":")]) {
      if (part.length >= 6) out = out.split(part).join("***");
    }
  }
  return out
    .replace(/\b(shp[a-z]{2}|[rs]k_(?:live|test)|ck|cs)_[A-Za-z0-9]+/g, "$1_***")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    .replace(/([?&](?:token|key|api_key|access_token|secret)=)[^&\s"']+/gi, "$1***")
    .replace(/(\/rest\/\d+\/)[A-Za-z0-9]+/g, "$1***")
    .slice(0, MAX_MESSAGE);
}

function codeFromStatus(status: number): ConnectionCode {
  if (status === 401) return "auth_expired";
  if (status === 403) return "missing_scope";
  if (status === 402 || status === 423) return "account_suspended";
  if (status === 404 || status === 410) return "bad_config";
  if (status === 408) return "network";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "provider_down";
  return "unknown";
}

function statusOf(err: unknown, message: string): number | null {
  if (typeof err === "object" && err !== null) {
    const e = err as { httpStatus?: unknown; status?: unknown };
    if (typeof e.httpStatus === "number") return e.httpStatus;
    if (typeof e.status === "number") return e.status;
  }
  const m = message.match(/(?:\bAPI|\bREST|\bHTTP|DN Trade)\s+(\d{3})\b|\((\d{3})\)/);
  const n = Number(m?.[1] ?? m?.[2]);
  return n >= 400 && n < 600 ? n : null;
}

export function classifyConnectorError(
  err: unknown,
  secrets: Array<string | null | undefined> = [],
): ClassifiedError {
  const raw = err instanceof Error ? err.message : String(err);
  const message = redactSecrets(raw, secrets);
  const httpStatus = statusOf(err, raw);

  if (err instanceof ConnectorError) return { code: err.code, httpStatus, message };
  if (httpStatus !== null) return { code: codeFromStatus(httpStatus), httpStatus, message };

  let code: ConnectionCode = "unknown";
  if (/Google Sheet не відкритий/i.test(raw)) code = "missing_scope";
  else if (
    /invalid.{0,10}token|token.{0,20}(expired|invalid)|unauthori[sz]ed|access denied/i.test(raw)
  )
    code = "auth_expired";
  else if (/Очікувано масив|Unexpected (token|end)|not valid JSON/i.test(raw))
    code = "format_changed";
  else if (/Не задано|мають бути у форматі|URL|Не вставляйте логін/i.test(raw)) code = "bad_config";
  else if (/підʼєднатись|aborted|timed? ?out|ETIMEDOUT|ENOTFOUND|ECONN|fetch failed/i.test(raw))
    code = "network";
  return { code, httpStatus, message };
}
