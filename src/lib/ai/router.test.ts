import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AiAuthorization, AiAuthorizeRequest, AiMeter, AiUsageEvent } from "./meter";
import { costMicroUsd, routeFor } from "./models";
import { resetAiHealth, runAiTask } from "./router";
import { parseJsonReply, toOutputSchema } from "./schema";

// The router talks to a local HTTP server that speaks both providers' wire formats.
type Body = Record<string, unknown> & { model: string };
type Reply = (res: ServerResponse) => void;
let server: Server;
let calls: Array<{ url: string; body: Body }>;
let handlers: Record<string, Reply>;

const json =
  (status: number, payload: unknown): Reply =>
  (res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
const claude = (text: string, stop_reason = "end_turn", usage = {}) =>
  json(200, {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text }],
    stop_reason,
    usage: { input_tokens: 100, output_tokens: 10, ...usage },
  });
const openai = (text: string, status = "completed", type = "output_text") =>
  json(200, {
    status,
    output: [{ type: "reasoning" }, { type: "message", content: [{ type, text }] }],
    usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20 },
  });
const down = json(529, { type: "error", error: { type: "overloaded_error", message: "busy" } });
const hang: Reply = () => {};

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as Body;
      calls.push({ url: req.url ?? "", body });
      handlers[body.model](res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

let events: AiUsageEvent[];
let authorized: AiAuthorizeRequest[];
let finished: string[];
let decide: (r: AiAuthorizeRequest) => AiAuthorization;
const meter: AiMeter = {
  async authorize(r) {
    authorized.push(r);
    return decide(r);
  },
  async record(e) {
    events.push(e);
  },
  async finish(id) {
    finished.push(id);
  },
};

beforeEach(() => {
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const key of ["MIMO_API_KEY", "LOVABLE_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    vi.stubEnv(key, "");
  }
  vi.stubEnv("ANTHROPIC_API_KEY", "test-a");
  vi.stubEnv("OPENAI_API_KEY", "test-o");
  vi.stubEnv("ANTHROPIC_BASE_URL", origin);
  vi.stubEnv("OPENAI_BASE_URL", `${origin}/v1`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  resetAiHealth();
  calls = [];
  events = [];
  authorized = [];
  finished = [];
  handlers = {};
  decide = (r) => ({ allowed: true, tier: r.tier });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const base = { tenantId: "t1", system: "s", user: "u", meter };
const models = () => calls.map((c) => c.body.model);

describe("model choice", () => {
  it("sends routine work to the cheap model without reasoning", async () => {
    handlers["claude-haiku-5-5"] = claude("hi");
    const r = await runAiTask({ ...base, task: "classification" });
    expect(r).toMatchObject({ ok: true, data: "hi", tier: "fast", model: "claude-haiku-5-5" });
    expect(calls[0].url).toBe("/v1/messages");
    expect(calls[0].body).toMatchObject({ thinking: { type: "disabled" }, max_tokens: 1000 });
    expect(calls[0].body).not.toHaveProperty("temperature");
  });

  it("sends strategy to Opus and copywriting to Sonnet", async () => {
    handlers["claude-opus-5-6"] = claude("a");
    handlers["claude-sonnet-5-6"] = claude("b");
    await runAiTask({ ...base, task: "bundle_strategy" });
    await runAiTask({ ...base, task: "brand_copywriting" });
    expect(models()).toEqual(["claude-opus-5-6", "claude-sonnet-5-6"]);
    // Both reject disabled thinking.
    expect(calls.every((c) => !("thinking" in c.body))).toBe(true);
  });
});

describe("fallback", () => {
  it("moves to OpenAI when Anthropic is overloaded", async () => {
    handlers["claude-haiku-5-5"] = down;
    handlers["gpt-6-luna"] = openai("ok");
    const r = await runAiTask({ ...base, task: "short_reply" });
    expect(r).toMatchObject({ ok: true, data: "ok", provider: "openai" });
    expect(r.failures).toMatchObject([{ reason: "server" }]);
    expect(calls[1].url).toBe("/v1/responses");
    expect(calls[1].body).toMatchObject({ store: false, reasoning: { effort: "none" } });
    expect(events).toMatchObject([{ attempt: 2, provider: "openai", costMicroUsd: 30 }]);
  });

  it("moves on after a timeout and counts the lost request's input", async () => {
    handlers["claude-haiku-5-5"] = hang;
    handlers["gpt-6-luna"] = openai("ok");
    const r = await runAiTask({ ...base, task: "short_reply", deadlineMs: 1500 });
    expect(r).toMatchObject({ ok: true, provider: "openai" });
    expect(r.failures).toMatchObject([{ reason: "timeout" }]);
    expect(events[0]).toMatchObject({ status: "error", estimated: true, outputTokens: 0 });
  });

  it("moves on when the connection drops, the key is wrong or the model declines", async () => {
    handlers["gpt-6-luna"] = openai("ok");
    const broken: Array<[Reply, string]> = [
      [(res) => void res.destroy(), "network"],
      [
        json(401, { type: "error", error: { type: "authentication_error", message: "no" } }),
        "auth",
      ],
      [claude("", "refusal"), "refused"],
    ];
    for (const [handler, reason] of broken) {
      resetAiHealth();
      handlers["claude-haiku-5-5"] = handler;
      const r = await runAiTask({ ...base, task: "short_reply" });
      expect(r).toMatchObject({ ok: true, provider: "openai", failures: [{ reason }] });
    }
  });

  it("retries transient failures once when every provider is down", async () => {
    handlers["claude-haiku-5-5"] = down;
    let n = 0;
    handlers["gpt-6-luna"] = (res) => (n++ === 0 ? down : openai("late"))(res);
    const r = await runAiTask({ ...base, task: "short_reply" });
    expect(r).toMatchObject({ ok: true, data: "late" });
    expect(calls).toHaveLength(4);
  });

  it("returns an error instead of throwing when nothing works", async () => {
    handlers["claude-haiku-5-5"] = down;
    handlers["gpt-6-luna"] = down;
    const r = await runAiTask({ ...base, task: "short_reply" });
    expect(r).toMatchObject({ ok: false, error: "all_providers_failed", costMicroUsd: 0 });
    expect(finished).toHaveLength(1);
  });

  it("skips a model that keeps failing", async () => {
    handlers["claude-haiku-5-5"] = down;
    handlers["gpt-6-luna"] = openai("ok");
    for (let i = 0; i < 4; i++) await runAiTask({ ...base, task: "short_reply" });
    expect(models().filter((m) => m === "claude-haiku-5-5")).toHaveLength(3);
  });

  it("keeps the total time under the deadline", async () => {
    handlers["claude-haiku-5-5"] = hang;
    handlers["gpt-6-luna"] = hang;
    const start = Date.now();
    const r = await runAiTask({ ...base, task: "short_reply", deadlineMs: 1300 });
    expect(r.ok).toBe(false);
    expect(Date.now() - start).toBeLessThan(1900);
  });

  it("stops at once when the caller cancels", async () => {
    handlers["claude-haiku-5-5"] = hang;
    const c = new AbortController();
    setTimeout(() => c.abort(), 50);
    const r = await runAiTask({ ...base, task: "short_reply", signal: c.signal });
    expect(r).toMatchObject({ ok: false, error: "aborted" });
    expect(calls).toHaveLength(1);
  });

  it("reports a missing configuration without calling anyone", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("LOVABLE_API_KEY", "x");
    vi.stubEnv("ACOS_AI_ENABLED", "true");
    vi.stubEnv("ACOS_AI_DISABLED", "true");
    const r = await runAiTask({ ...base, task: "short_reply" });
    expect(r).toMatchObject({ ok: false, error: "not_configured" });
    expect(authorized).toHaveLength(0);
  });
});

describe("structured output", () => {
  const schema = z.object({ sku: z.string(), qty: z.number().int().min(1) });

  it("asks both providers to enforce the schema and returns typed data", async () => {
    handlers["claude-haiku-5-5"] = down;
    handlers["gpt-6-luna"] = openai('{"sku":"A1","qty":2}');
    const r = await runAiTask({ ...base, task: "csv_cleanup", schema });
    expect(r.ok && r.data.qty).toBe(2);
    expect(calls[0].body).toMatchObject({
      output_config: { format: { type: "json_schema", schema: { additionalProperties: false } } },
    });
    expect(calls[1].body).toMatchObject({ text: { format: { strict: true, name: "result" } } });
  });

  it("falls over when the answer breaks the schema or is cut off, and pays for both", async () => {
    handlers["gpt-6-luna"] = openai('{"sku":"A1","qty":2}');
    for (const bad of [
      claude('{"sku":"A1","qty":0}'),
      claude("not json"),
      claude('{"sku":"A1","qty":2}', "max_tokens"),
      claude('{"sku":"A1","qty":2}', "schema_enforcement_failed"),
    ]) {
      events = [];
      handlers["claude-haiku-5-5"] = bad;
      const r = await runAiTask({ ...base, task: "csv_cleanup", schema });
      expect(r).toMatchObject({ ok: true, provider: "openai", costMicroUsd: 45 });
      expect(events.map((e) => e.status)).toEqual(["invalid_output", "ok"]);
    }
  });

  it("puts schemas that providers can't enforce into the prompt", async () => {
    handlers["claude-haiku-5-5"] = claude('```json\n{"map":{"Назва":"name"}}\n```');
    const r = await runAiTask({
      ...base,
      task: "csv_cleanup",
      schema: z.object({ map: z.record(z.string()) }),
    });
    expect(r).toMatchObject({ ok: true, data: { map: { Назва: "name" } } });
    expect(calls[0].body.system).toContain("JSON Schema");
    expect(calls[0].body.output_config).not.toHaveProperty("format");
  });

  it("recognises optional fields, non-object roots and wrapped JSON", () => {
    expect(toOutputSchema(z.object({ a: z.string().optional() }))?.strict).toBe(false);
    expect(toOutputSchema(z.object({ a: z.string().nullable() }))?.strict).toBe(true);
    expect(toOutputSchema(z.array(z.string()))).toBeNull();
    expect(parseJsonReply('Here: {"a":1} done')).toEqual({ a: 1 });
    expect(parseJsonReply("nope")).toBeUndefined();
  });
});

describe("metering", () => {
  it("moves a flagship task to the cheap model when the meter says so", async () => {
    decide = () => ({ allowed: true, tier: "fast" });
    handlers["claude-haiku-5-5"] = claude("ok");
    const r = await runAiTask({ ...base, task: "bundle_strategy", background: true, agent: "aov" });
    expect(r).toMatchObject({ ok: true, tier: "fast", model: "claude-haiku-5-5" });
    expect(authorized).toMatchObject([{ tier: "flagship", background: true, agent: "aov" }]);
    const { fast, flagship } = authorized[0].estimatedCostMicroUsd;
    expect(flagship).toBeGreaterThan(fast);
    expect(finished).toEqual([authorized[0].requestId]);
  });

  it("calls no provider when the budget is spent or the meter is broken", async () => {
    decide = () => ({ allowed: false, reason: "cost_budget_exceeded" });
    expect(await runAiTask({ ...base, task: "short_reply" })).toMatchObject({
      error: "budget_exceeded",
      reason: "cost_budget_exceeded",
    });
    decide = () => {
      throw new Error("db down");
    };
    expect(await runAiTask({ ...base, task: "short_reply" })).toMatchObject({
      error: "budget_exceeded",
      reason: "meter_unavailable",
    });
    expect(calls).toHaveLength(0);
  });

  it("prices cached tokens and long prompts", async () => {
    handlers["claude-opus-5-6"] = claude("ok", "end_turn", {
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 10,
    });
    await runAiTask({ ...base, task: "bundle_strategy" });
    // 100*4 + 1000*0.2 + 10*5 + 10*20
    expect(events[0]).toMatchObject({
      inputTokens: 1110,
      cachedInputTokens: 1000,
      costMicroUsd: 850,
    });
    const haiku = routeFor("classification").models[0];
    const usage = { cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1000 };
    expect(costMicroUsd(haiku, { ...usage, inputTokens: 100_000 })).toBe(10_500);
    expect(costMicroUsd(haiku, { ...usage, inputTokens: 200_000 })).toBe(102_500);
  });
});
