/**
 * Profit Guard: every LLM request of a workspace is authorized before it runs and
 * recorded after it. Limits, reservations and the ledger live in the database
 * (ai_authorize / ai_record / ai_release), so parallel workers share one budget.
 *
 * Costs are integer micro-USD.
 */
import { billingDb } from "./db.server";

export type AiTier = "fast" | "flagship";

export interface AiAuthorizeRequest {
  requestId: string;
  tenantId: string;
  task: string;
  agent: string | null;
  tier: AiTier;
  /** true: nobody is waiting, so the call may be moved to a cheaper model. */
  background: boolean;
  /** Worst case for the whole request, fallback attempts included. */
  estimatedCostMicroUsd: { fast: number; flagship: number };
}

export type AiAuthorization = { allowed: true; tier: AiTier } | { allowed: false; reason: string };

export interface AiUsageRecord {
  requestId: string;
  attempt: number;
  tenantId: string;
  task: string;
  agent: string | null;
  tier: AiTier;
  provider: string;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  estimated: boolean;
  latencyMs: number;
  status: "ok" | "error" | "invalid_output" | "refused";
}

export interface AiMeter {
  authorize(req: AiAuthorizeRequest): Promise<AiAuthorization>;
  record(ev: AiUsageRecord): Promise<void>;
  finish(requestId: string): Promise<void>;
}

const RECORD_TRIES = 3;

export const supabaseAiMeter: AiMeter = {
  /** An unreachable meter blocks the call: unmetered spending is worse than a missed one. */
  async authorize(req) {
    try {
      const { data, error } = await billingDb.rpc("ai_authorize", {
        _request_id: req.requestId,
        _attempt: 1,
        _tenant_id: req.tenantId,
        _agent: req.agent,
        _tier: req.tier,
        _background: req.background,
        _estimate_fast: Math.ceil(req.estimatedCostMicroUsd.fast),
        _estimate_flagship: Math.ceil(req.estimatedCostMicroUsd.flagship),
      });
      if (error) throw new Error(error.message);
      if (data?.allowed && data.tier) return { allowed: true, tier: data.tier };
      return { allowed: false, reason: data?.reason ?? "meter_unavailable" };
    } catch (e) {
      console.error("[aiMeter] authorize failed:", e instanceof Error ? e.message : e);
      return { allowed: false, reason: "meter_unavailable" };
    }
  },

  /** Safe to retry: the database ignores a repeated (requestId, attempt). */
  async record(ev) {
    let message = "";
    for (let i = 0; i < RECORD_TRIES; i++) {
      const { error } = await billingDb.rpc("ai_record", {
        _request_id: ev.requestId,
        _attempt: ev.attempt,
        _tenant_id: ev.tenantId,
        _task: ev.task,
        _agent: ev.agent,
        _tier: ev.tier,
        _provider: ev.provider,
        _model: ev.model,
        _input_tokens: ev.inputTokens,
        _cached_input_tokens: ev.cachedInputTokens,
        _output_tokens: ev.outputTokens,
        _cost_micro_usd: Math.ceil(ev.costMicroUsd),
        _estimated: ev.estimated,
        _latency_ms: Math.round(ev.latencyMs),
        _status: ev.status,
      });
      if (!error) return;
      message = error.message;
    }
    // The money is already spent, so the full record goes to the log for a manual entry.
    console.error("[aiMeter] UNRECORDED COST:", message, JSON.stringify(ev));
  },

  async finish(requestId) {
    const { error } = await billingDb.rpc("ai_release", { _request_id: requestId });
    // Not fatal: a reservation expires on its own after 15 minutes.
    if (error) console.error("[aiMeter] finish failed:", error.message);
  },
};
