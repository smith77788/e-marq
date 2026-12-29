/**
 * Єдина помилка всіх конекторів. `code` — для логіки (моніторинг, повтори),
 * `message` — людською мовою для власника магазину. Ключі доступу сюди не потрапляють.
 */
export const CONNECTOR_ERROR_CODES = [
  "auth_expired",
  "missing_scope",
  "bad_config",
  "rate_limited",
  "provider_down",
  "network",
  "format_changed",
  "rejected",
  "unsupported",
  "not_approved",
  "conflict",
  "outcome_unknown",
  "unknown",
] as const;
export type ConnectorErrorCode = (typeof CONNECTOR_ERROR_CODES)[number];

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  readonly httpStatus?: number;
  readonly provider?: string;
  readonly retryAfterMs?: number;

  constructor(
    code: ConnectorErrorCode,
    message: string,
    details: {
      httpStatus?: number;
      provider?: string;
      retryAfterMs?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "ConnectorError";
    this.code = code;
    this.httpStatus = details.httpStatus;
    this.provider = details.provider;
    this.retryAfterMs = details.retryAfterMs;
  }
}

export function toConnectorError(err: unknown, provider?: string): ConnectorError {
  if (err instanceof ConnectorError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ConnectorError("unknown", message.slice(0, 500), { provider, cause: err });
}
