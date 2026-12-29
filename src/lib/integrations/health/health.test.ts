import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

import {
  CONNECTION_CODES,
  SYNC_CODES,
  WEBHOOK_CODES,
  classifyConnectorError,
  redactSecrets,
} from "./errors";
import { evaluate, type EvaluateInput, type JobFact } from "./evaluate";
import { readSyncReply } from "./heal.server";
import { getPlaybook } from "./playbook";
import { missingWebhookFields } from "./webhookErrors.server";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3600_000).toISOString();

const input = (over: Partial<EvaluateInput> = {}): EvaluateInput => ({
  probe: { state: "ok" },
  consecutiveFailures: 0,
  jobs: [],
  progressAt: {},
  webhookErrors: [],
  fixedAt: {},
  now: NOW,
  ...over,
});
const job = (over: Partial<JobFact> = {}): JobFact => ({
  id: "j",
  entity_kind: "orders",
  source_kind: "manual",
  status: "completed",
  rows_imported: 1,
  rows_failed: 0,
  error_summary: [],
  created_at: ago(2),
  finished_at: ago(2),
  ...over,
});
const failed = (code: "auth_expired" | "network", consecutiveFailures: number) =>
  input({
    probe: { state: "failed", error: { code, httpStatus: null, message: "x" } },
    consecutiveFailures,
  });
const codes = (i: EvaluateInput) => evaluate(i).problems.map((p) => p.code);

describe("classifyConnectorError", () => {
  it.each([
    ["Shopify API 401: Invalid API key", "auth_expired"],
    ["WooCommerce API 403: no", "missing_scope"],
    ["Shopify API 402: frozen", "account_suspended"],
    ["Shopify API 404: Not Found", "bad_config"],
    ["Stripe API 429: slow down", "rate_limited"],
    ["REST 503: down", "provider_down"],
    ["DN Trade 401: bad key", "auth_expired"],
    ["Не вдалось завантажити Google Sheet (404). Перевірте URL", "bad_config"],
    ["Google Sheet не відкритий для імпорту.", "missing_scope"],
    ["Не задано: Shopify Admin API access token", "bad_config"],
    ["Очікувано масив у відповіді або поле data/results.", "format_changed"],
    ["Не вдалось підʼєднатись до сервера. Перевірте домен", "network"],
    ["щось дивне", "unknown"],
  ])("%s → %s", (message, code) => {
    expect(classifyConnectorError(new Error(message)).code).toBe(code);
  });

  it("trusts an explicit ConnectorError over its text", () => {
    const err = (code: string) =>
      Object.assign(new Error("KeyCRM API 401"), { name: "ConnectorError", code, httpStatus: 429 });
    expect(classifyConnectorError(err("rate_limited"))).toMatchObject({
      code: "rate_limited",
      httpStatus: 429,
    });
    expect(classifyConnectorError(err("conflict")).code).toBe("unknown");
  });
});

describe("redactSecrets", () => {
  it("removes known and recognisable credentials", () => {
    const text = redactSecrets(
      "key my-secret-value shpat_abc123 Bearer zzz.yyy https://x.ua/api?token=qwerty&a=1 https://b.ua/rest/1/k3y/",
      ["my-secret-value"],
    );
    for (const s of ["my-secret-value", "abc123", "zzz.yyy", "qwerty", "k3y"]) {
      expect(text).not.toContain(s);
    }
  });
});

describe("evaluate", () => {
  it("alerts on an expired key immediately, on network trouble after three failures", () => {
    expect(codes(failed("auth_expired", 1))).toEqual(["auth_expired"]);
    expect(codes(failed("network", 2))).toEqual([]);
    expect(codes(failed("network", 3))).toEqual(["network"]);
  });

  it("does not close an open connection problem on one inconclusive failure", () => {
    expect(evaluate(failed("network", 1)).settled).toEqual(["webhook"]);
  });

  it("looks only at the latest import of each kind", () => {
    const old = job({ status: "failed", created_at: ago(5), finished_at: ago(5) });
    expect(codes(input({ jobs: [old, job()] }))).toEqual([]);
    const result = evaluate(input({ jobs: [job({ status: "failed" })] }));
    expect(result.problems[0]).toMatchObject({ code: "sync_failed", entities: ["orders"] });
  });

  it("detects imports stuck for over an hour", () => {
    const running = { status: "running", finished_at: null };
    expect(codes(input({ jobs: [job({ ...running, created_at: ago(0.5) })] }))).toEqual([]);
    expect(codes(input({ jobs: [job({ ...running, created_at: ago(1.5) })] }))).toEqual([
      "sync_stuck",
    ]);
  });

  it("does not call a long import stuck while it keeps saving pages", () => {
    const jobs = [job({ status: "running", finished_at: null, created_at: ago(5) })];
    expect(codes(input({ jobs, progressAt: { orders: ago(0.2) } }))).toEqual([]);
    expect(codes(input({ jobs, progressAt: { orders: ago(2) } }))).toEqual(["sync_stuck"]);
  });

  it("ignores rejected webhooks older than the last good one or the last fix", () => {
    const webhookErrors = [
      { code: "webhook_format" as const, count: 1, last_seen_at: ago(3), message: "m" },
    ];
    expect(codes(input({ webhookErrors }))).toEqual(["webhook_format"]);
    expect(codes(input({ webhookErrors, jobs: [job({ source_kind: "webhook" })] }))).toEqual([]);
    expect(codes(input({ webhookErrors, fixedAt: { webhook_format: ago(1) } }))).toEqual([]);
  });

  it("ignores a couple of bad signatures, which anyone can send", () => {
    const sig = (count: number) => [
      { code: "webhook_signature" as const, count, last_seen_at: ago(1), message: "m" },
    ];
    expect(codes(input({ webhookErrors: sig(2) }))).toEqual([]);
    expect(codes(input({ webhookErrors: sig(3) }))).toEqual(["webhook_signature"]);
  });
});

describe("missingWebhookFields", () => {
  it("accepts valid payloads and names what is missing", () => {
    expect(missingWebhookFields("shopify", "orders", { id: 1, total_price: "0.00" })).toEqual([]);
    expect(missingWebhookFields("shopify", "orders", { id: 1 })).toEqual(["total_price"]);
    expect(missingWebhookFields("generic", "products", { Назва: "x" }, { name: "Назва" })).toEqual(
      [],
    );
    expect(missingWebhookFields("generic", "orders", { name: "x" })).toEqual([
      "total_cents/total/amount",
    ]);
  });
});

describe("readSyncReply", () => {
  it.each([
    [200, { ok: true, imported: 3, failed: 0 }, null, false],
    [200, { ok: true, done: false, imported: 3 }, null, true],
    [409, { code: "busy" }, null, true],
    [409, { error: "Вимкнено" }, "Вимкнено", false],
    [200, { ok: true, done: true, imported: 0, updated: 5, failed: 1 }, null, false],
    [200, { ok: true, imported: 0, failed: 2 }, "2 рядків з помилками", false],
    [502, null, "помилка 502", false],
  ])("%s %j", (status, body, failure, inBackground) => {
    expect(readSyncReply(status, body)).toEqual({ failure, inBackground });
  });
});

describe("getPlaybook", () => {
  it("has instructions for every problem, including unknown providers", () => {
    for (const code of [...CONNECTION_CODES, ...WEBHOOK_CODES, ...SYNC_CODES]) {
      for (const provider of ["shopify", "keycrm", "new_provider"]) {
        const book = getPlaybook(provider, code);
        expect(book.title.length).toBeGreaterThan(0);
        expect(book.steps.length).toBeGreaterThan(0);
      }
    }
  });
});
