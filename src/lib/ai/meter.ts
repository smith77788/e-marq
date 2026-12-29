/**
 * The single point where model usage is limited and recorded per workspace.
 * For each runAiTask call the router calls `authorize` once, `record` for every
 * attempt that used tokens, and `finish` once at the end if the call was allowed.
 */
import type { AiProvider, AiTier } from "./models";

export type AiAuthorizeRequest = {
  /** One per runAiTask call. */
  requestId: string;
  tenantId: string;
  task: string;
  agent: string | null;
  /** The tier the task asks for. */
  tier: AiTier;
  /** True when nobody is waiting for the answer. */
  background: boolean;
  /** Worst case for the whole request on each tier, fallback attempts included. */
  estimatedCostMicroUsd: { fast: number; flagship: number };
};

export type AiAuthorization =
  /** `tier` is the one to use. "fast" moves a flagship task to the economical models. */
  { allowed: true; tier: AiTier } | { allowed: false; reason: string };

export type AiUsageEvent = {
  requestId: string;
  /** Starts at 1. (requestId, attempt) is unique. */
  attempt: number;
  tenantId: string;
  task: string;
  agent: string | null;
  tier: AiTier;
  provider: AiProvider;
  model: string;
  /** All prompt tokens, cached ones included. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  /** True when the provider never reported token counts, e.g. after a timeout. */
  estimated: boolean;
  latencyMs: number;
  status: "ok" | "error" | "invalid_output" | "refused";
};

export interface AiMeter {
  /** If this throws, the call is blocked. */
  authorize(request: AiAuthorizeRequest): Promise<AiAuthorization>;
  record(event: AiUsageEvent): Promise<void>;
  /** Releases what is left of the reservation made by `authorize`. */
  finish(requestId: string): Promise<void>;
}

/** Writes usage to the server log and sets no limits. */
const logMeter: AiMeter = {
  async authorize({ tier }) {
    return { allowed: true, tier };
  },
  async record(event) {
    console.info(JSON.stringify({ event: "ai_usage", ...event }));
  },
  async finish() {},
};

/** The billing module replaces this with its database-backed meter. */
export const activeMeter: AiMeter = logMeter;
