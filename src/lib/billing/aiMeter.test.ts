import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
vi.mock("./db.server", () => ({ billingDb: { rpc } }));
const { supabaseAiMeter: meter } = await import("./aiMeter.server");

const request = {
  requestId: "r1",
  tenantId: "t1",
  task: "classification",
  agent: null,
  tier: "flagship" as const,
  background: true,
  estimatedCostMicroUsd: { fast: 10.2, flagship: 99.9 },
};
const usage = {
  requestId: "r1",
  attempt: 1,
  tenantId: "t1",
  task: "transcription",
  agent: null,
  tier: "fast" as const,
  provider: "openai" as const,
  model: "whisper",
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  costMicroUsd: 600.1,
  estimated: false,
  latencyMs: 12.7,
  status: "ok" as const,
};

beforeEach(() => {
  rpc.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("supabaseAiMeter", () => {
  it("returns the tier the database allows and rounds costs up", async () => {
    rpc.mockResolvedValue({ data: { allowed: true, tier: "fast" }, error: null });
    expect(await meter.authorize(request)).toEqual({ allowed: true, tier: "fast" });
    expect(rpc.mock.calls[0][1]).toMatchObject({ _estimate_fast: 11, _estimate_flagship: 100 });
  });

  it("blocks the call when limits cannot be checked", async () => {
    const refused = { allowed: false, reason: "meter_unavailable" };
    rpc.mockResolvedValueOnce({ data: null, error: { message: "down" } });
    expect(await meter.authorize(request)).toEqual(refused);
    rpc.mockRejectedValueOnce(new Error("network"));
    expect(await meter.authorize(request)).toEqual(refused);
    rpc.mockResolvedValueOnce({ data: null, error: null });
    expect(await meter.authorize(request)).toEqual(refused);
  });

  it("retries a failed record and logs a cost it could not save", async () => {
    rpc.mockResolvedValueOnce({ error: { message: "x" } }).mockResolvedValueOnce({ error: null });
    await meter.record(usage);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[1][1]).toMatchObject({ _cost_micro_usd: 601, _input_tokens: 0 });

    rpc.mockResolvedValue({ error: { message: "x" } });
    await meter.record(usage);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("UNRECORDED"),
      "x",
      expect.stringContaining('"requestId":"r1"'),
    );
  });
});
