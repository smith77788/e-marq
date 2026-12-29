/**
 * HTTP-клієнт конекторів: SSRF-захист, ліміт розміру відповіді, пауза між
 * запитами, повтори з урахуванням Retry-After і зрозумілі помилки.
 *
 * Повторюються лише читання. Зміну (POST/PUT/DELETE) повторювати не можна:
 * після тайм-ауту невідомо, чи вона вже відбулася.
 */
import { safeFetch } from "@/lib/integrations/safeFetch";
import { ConnectorError } from "./errors";
import { str } from "./normalize";
import type { AdapterContext } from "./types";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
/** Довше чекати всередині запиту немає сенсу: синхронізація продовжиться з курсора. */
const MAX_INLINE_WAIT_MS = 10_000;

export type HttpRequest = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  json?: unknown;
  /** POST, який нічого не змінює (GraphQL-запит, API Хорошопа). */
  readOnly?: boolean;
  /** Статуси, які адаптер обробить сам. */
  accept?: number[];
};

export type HttpResponse = { status: number; text: string; headers: Headers };

export class ConnectorHttp {
  private lastRequestAt = 0;

  constructor(
    private readonly provider: string,
    private readonly label: string,
    private readonly ctx: AdapterContext,
    private readonly minIntervalMs = 0,
  ) {}

  private sleep(ms: number): Promise<void> {
    return this.ctx.sleep ? this.ctx.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  async send(req: HttpRequest): Promise<HttpResponse> {
    const method = req.method ?? "GET";
    const canRetry = method === "GET" || req.readOnly === true;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once(method, req, !canRetry);
      } catch (e) {
        if (!(e instanceof ConnectorError) || attempt >= MAX_ATTEMPTS) throw e;
        const throttled = e.code === "rate_limited";
        // 429 означає, що запит не виконано, тому його можна повторити завжди.
        const transient = e.code === "provider_down" || e.code === "network";
        if (!throttled && !(canRetry && transient)) throw e;
        const wait = e.retryAfterMs ?? 500 * 2 ** (attempt - 1);
        if (wait > MAX_INLINE_WAIT_MS) throw e;
        await this.sleep(wait);
      }
    }
  }

  async json(req: HttpRequest): Promise<unknown> {
    const res = await this.send(req);
    try {
      return JSON.parse(res.text) as unknown;
    } catch (cause) {
      throw new ConnectorError(
        "format_changed",
        `${this.label} повернув не JSON. Перевірте адресу магазину і чи увімкнено API.`,
        { provider: this.provider, httpStatus: res.status, cause },
      );
    }
  }

  private async once(
    method: NonNullable<HttpRequest["method"]>,
    req: HttpRequest,
    isWrite: boolean,
  ): Promise<HttpResponse> {
    const since = Date.now() - this.lastRequestAt;
    if (this.lastRequestAt > 0 && since < this.minIntervalMs) {
      await this.sleep(this.minIntervalMs - since);
    }
    this.lastRequestAt = Date.now();

    let res: Response;
    let text: string;
    try {
      res = await safeFetch(req.url, {
        method,
        headers: {
          Accept: "application/json",
          ...(req.json === undefined ? {} : { "Content-Type": "application/json" }),
          ...req.headers,
        },
        body: req.json === undefined ? undefined : JSON.stringify(req.json),
        noRedirects: true,
        timeoutMs: TIMEOUT_MS,
        fetchImpl: this.ctx.fetchImpl,
      });
      text = await readLimited(res);
    } catch (cause) {
      if (cause instanceof ConnectorError) throw cause;
      const reason = cause instanceof Error ? cause.message : String(cause);
      if (/URL|Дозволено лише|Заборонено/.test(reason)) {
        throw new ConnectorError("bad_config", `${this.label}: некоректна адреса. ${reason}`, {
          provider: this.provider,
          cause,
        });
      }
      throw new ConnectorError(
        isWrite ? "outcome_unknown" : "network",
        isWrite
          ? `${this.label} не відповів на зміну. Невідомо, чи вона застосувалась.`
          : `${this.label} не відповідає. Перевірте адресу і доступність сервера.`,
        { provider: this.provider, cause },
      );
    }
    if (res.ok || req.accept?.includes(res.status)) {
      return { status: res.status, text, headers: res.headers };
    }
    throw this.httpError(res, text, isWrite);
  }

  private httpError(res: Response, text: string, isWrite: boolean): ConnectorError {
    const details = { provider: this.provider, httpStatus: res.status };
    const tail = messageFrom(text);
    const say = (m: string) => `${this.label} ${res.status}: ${m}${tail ? ` (${tail})` : ""}`;
    if (res.status >= 300 && res.status < 400) {
      const target = res.headers.get("location");
      let host = "";
      try {
        host = target ? new URL(target).host : "";
      } catch {
        // Відносний редирект: домен той самий, підказати нічого.
      }
      return new ConnectorError(
        "bad_config",
        say(`адреса перенаправляє${host ? ` на ${host}. Вкажіть саме цей домен` : ""}`),
        details,
      );
    }
    if (res.status === 401) return new ConnectorError("auth_expired", say("ключ не діє"), details);
    if (res.status === 403) {
      return new ConnectorError("missing_scope", say("ключу бракує прав"), details);
    }
    if (res.status === 429) {
      return new ConnectorError("rate_limited", say("перевищено ліміт запитів"), {
        ...details,
        retryAfterMs: retryAfterMs(res.headers.get("retry-after")),
      });
    }
    if (res.status >= 500) {
      return isWrite
        ? new ConnectorError("outcome_unknown", say("збій під час зміни"), details)
        : new ConnectorError("provider_down", say("збій на боці платформи"), details);
    }
    if (res.status === 404) return new ConnectorError("rejected", say("не знайдено"), details);
    return new ConnectorError("rejected", say("запит відхилено"), details);
  }
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** Коротке пояснення платформи без HTML-сторінок помилок. */
function messageFrom(text: string): string {
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown; errors?: unknown };
    const m =
      str(body.message) ?? str(body.error) ?? (body.errors ? JSON.stringify(body.errors) : "");
    return m.slice(0, 200);
  } catch {
    return "";
  }
}

/** Content-Length може бракувати, тому рахуємо байти під час читання. */
async function readLimited(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  // Таймер safeFetch спиняється на заголовках, а тіло теж може зависнути.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, TIMEOUT_MS);
  try {
    return await readBody(reader, () => timedOut);
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timedOut: () => boolean,
): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (timedOut()) throw new Error("Час очікування відповіді вичерпано");
    if (done) return out + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new ConnectorError("format_changed", "Відповідь платформи більша за 10 МБ.");
    }
    out += decoder.decode(value, { stream: true });
  }
}

/** `https://Shop.ua/uk/` → `shop.ua`. */
export function hostFrom(config: Record<string, unknown>, label: string): string {
  const raw = str(config.domain);
  if (!raw) throw new ConnectorError("bad_config", `Вкажіть домен магазину ${label}.`);
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).host;
  } catch (cause) {
    throw new ConnectorError("bad_config", `Некоректний домен магазину ${label}.`, { cause });
  }
}

/** Ділить «логін:секрет» лише по першій двокрапці: пароль може її містити. */
export function splitCredentials(credentials: string | null, hint: string): [string, string] {
  const raw = credentials?.trim() ?? "";
  const at = raw.indexOf(":");
  if (at < 1 || at === raw.length - 1) {
    throw new ConnectorError("bad_config", `Ключ доступу має бути у форматі ${hint}.`);
  }
  return [raw.slice(0, at), raw.slice(at + 1)];
}

export function requireKey(credentials: string | null, label: string): string {
  const key = credentials?.trim();
  if (!key) throw new ConnectorError("bad_config", `Не вказано ключ доступу ${label}.`);
  return key;
}
