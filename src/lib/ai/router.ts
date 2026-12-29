/**
 * The one entry point for calling AI models. Server-only.
 *
 * It picks a model by task, and when a provider is down, slow, rate-limited or
 * returns unusable output, it moves the same request to the next model. It never
 * throws for provider trouble: check `ok` and keep a path that works without AI.
 *
 *   const r = await runAiTask({ tenantId, task: "classification", system, user, schema });
 *   if (r.ok) use(r.data);
 */
import type { z } from "zod";
import { activeMeter, type AiMeter, type AiUsageEvent } from "./meter";
import {
  costMicroUsd,
  estimateTokens,
  routeFor,
  type AiModel,
  type AiProvider,
  type AiTask,
  type AiTier,
  type Route,
  type TokenUsage,
} from "./models";
import {
  callProvider,
  isProviderConfigured,
  ProviderError,
  type AiMessage,
  type FailureKind,
  type ProviderReply,
} from "./providers";
import { parseJsonReply, toOutputSchema } from "./schema";

export type { AiMessage, AiTask, AiTier, AiProvider };

export type AiTaskOptions = {
  tenantId: string;
  task: AiTask;
  system: string;
  /** Ceiling for the visible answer. Room for the model's reasoning is added on top. */
  maxOutputTokens?: number;
  /** Total time for all attempts together. */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** True when nobody is waiting; the meter may move such work to cheaper models. */
  background?: boolean;
  /** Label for usage reports. */
  agent?: string;
  /** Defaults to the project's meter. */
  meter?: AiMeter;
} & ({ user: string; messages?: undefined } | { messages: AiMessage[]; user?: undefined });

export type AiErrorCode =
  | "not_configured"
  | "invalid_request"
  | "budget_exceeded"
  | "all_providers_failed"
  | "invalid_output"
  | "refused"
  | "deadline_exceeded"
  | "aborted";

export type AiAttemptFailure = {
  provider: AiProvider;
  model: string;
  reason: FailureKind | "timeout" | "invalid_output" | "refused";
  detail: string;
};

export type AiTaskResult<T> =
  | {
      ok: true;
      data: T;
      provider: AiProvider;
      model: string;
      tier: AiTier;
      usage: TokenUsage;
      /** All attempts of this request, failed ones included. */
      costMicroUsd: number;
      failures: AiAttemptFailure[];
    }
  | {
      ok: false;
      error: AiErrorCode;
      /** For budget_exceeded, the meter's reason. */
      reason: string;
      costMicroUsd: number;
      failures: AiAttemptFailure[];
    };

const LIMITS = {
  fast: { maxOutputTokens: 1_000, attemptMs: 15_000, deadlineMs: 35_000 },
  flagship: { maxOutputTokens: 4_000, attemptMs: 60_000, deadlineMs: 120_000 },
} as const;
const REASONING_TOKENS = 6_000;
const MIN_ATTEMPT_MS = 500;
const MAX_ROUNDS = 2;
const ROUND_PAUSE_MS = 400;

/** Failures that a second try could fix. */
const TRANSIENT: ReadonlySet<AiAttemptFailure["reason"]> = new Set([
  "network",
  "rate_limit",
  "server",
  "timeout",
  "bad_response",
]);

// A model that keeps failing is skipped for a minute, so requests don't wait on it.
// The state lives in one server instance and resets when it restarts.
const COOLDOWN_AFTER = 3;
const COOLDOWN_MS = 60_000;
const health = new Map<string, { failures: number; until: number }>();

const healthKey = (model: AiModel) => `${model.provider}:${model.id}`;

function noteFailure(model: AiModel): void {
  const key = healthKey(model);
  const failures = (health.get(key)?.failures ?? 0) + 1;
  health.set(key, { failures, until: failures >= COOLDOWN_AFTER ? Date.now() + COOLDOWN_MS : 0 });
}

function isCoolingDown(model: AiModel): boolean {
  return (health.get(healthKey(model))?.until ?? 0) > Date.now();
}

export function resetAiHealth(): void {
  health.clear();
}

/** Whether at least one provider has a key. */
export function isAiConfigured(): boolean {
  return (["anthropic", "openai", "mimo", "lovable"] as const).some(isProviderConfigured);
}

/** Generated tokens allowed per attempt: the visible answer plus room for reasoning. */
function outputCeiling(route: Route, requested?: number): number {
  const visible = requested ?? LIMITS[route.tier].maxOutputTokens;
  return visible + (route.effort === "none" ? 0 : REASONING_TOKENS);
}

const configured = (route: Route) => route.models.filter((m) => isProviderConfigured(m.provider));

const NO_USAGE: TokenUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
};

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runAiTask<S extends z.ZodTypeAny>(
  options: AiTaskOptions & { schema: S },
): Promise<AiTaskResult<z.output<S>>>;
export function runAiTask(
  options: AiTaskOptions & { schema?: undefined },
): Promise<AiTaskResult<string>>;
export async function runAiTask(
  options: AiTaskOptions & { schema?: z.ZodTypeAny },
): Promise<AiTaskResult<unknown>> {
  const { tenantId, task, system, signal, schema: zodSchema } = options;
  const meter = options.meter ?? activeMeter;
  const messages: AiMessage[] = options.messages ?? [{ role: "user", content: options.user }];
  const requestId = crypto.randomUUID();
  const failures: AiAttemptFailure[] = [];
  let spent = 0;
  const fail = (error: AiErrorCode, reason: string): AiTaskResult<never> => {
    if (error !== "aborted" && error !== "budget_exceeded") {
      console.error(
        JSON.stringify({
          event: "ai_task_failed",
          requestId,
          tenantId,
          task,
          error,
          reason,
          failures,
        }),
      );
    }
    return { ok: false, error, reason, costMicroUsd: spent, failures };
  };

  const schema = zodSchema ? toOutputSchema(zodSchema) : null;
  if (zodSchema && !schema) {
    return fail("invalid_request", "The schema's root must be an object");
  }
  if (messages.length === 0 || messages[0].role !== "user") {
    return fail("invalid_request", "The conversation must start with a user message");
  }

  let route = routeFor(task);
  if (configured(route).length === 0) return fail("not_configured", "No AI provider key is set");
  const deadline = Date.now() + (options.deadlineMs ?? LIMITS[route.tier].deadlineMs);
  const estimatedInputTokens = estimateTokens(
    system.length +
      messages.reduce((sum, m) => sum + m.content.length, 0) +
      (schema ? JSON.stringify(schema.json).length : 0),
  );
  /** Every model is billed for a full answer at most once: only transient failures are retried. */
  const worstCase = (r: Route) =>
    configured(r).reduce(
      (sum, model) =>
        sum +
        costMicroUsd(model, {
          ...NO_USAGE,
          inputTokens: estimatedInputTokens,
          outputTokens: outputCeiling(r, options.maxOutputTokens),
        }),
      0,
    );
  const call = { requestId, tenantId, task, agent: options.agent ?? null };

  try {
    const economical = routeFor(task, "fast");
    const decision = await meter.authorize({
      ...call,
      tier: route.tier,
      background: options.background ?? false,
      estimatedCostMicroUsd: { fast: worstCase(economical), flagship: worstCase(route) },
    });
    if (!decision.allowed) return fail("budget_exceeded", decision.reason);
    if (decision.tier === "fast") route = economical;
  } catch (error) {
    console.error(JSON.stringify({ event: "ai_meter_error", ...call, error: String(error) }));
    return fail("budget_exceeded", "meter_unavailable");
  }

  try {
    return await tryModels();
  } finally {
    try {
      await meter.finish(requestId);
    } catch (error) {
      console.error(JSON.stringify({ event: "ai_meter_error", ...call, error: String(error) }));
    }
  }

  async function tryModels(): Promise<AiTaskResult<unknown>> {
    const limits = LIMITS[route.tier];
    const maxTokens = outputCeiling(route, options.maxOutputTokens);
    let attempt = 0;
    let models = configured(route);
    // If everything is cooling down, trying is still better than giving up.
    if (models.some((m) => !isCoolingDown(m))) models = models.filter((m) => !isCoolingDown(m));

    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const retryable: AiModel[] = [];

      for (const [i, model] of models.entries()) {
        if (signal?.aborted) return fail("aborted", "Cancelled by the caller");
        if (deadline - Date.now() < MIN_ATTEMPT_MS) {
          return fail("deadline_exceeded", "No time left for another attempt");
        }
        attempt++;
        const info = {
          ...call,
          attempt,
          tier: route.tier,
          provider: model.provider,
          model: model.id,
        };

        // Leave time for the reserve model when there is one.
        const remaining = deadline - Date.now();
        const isLast = i === models.length - 1;
        const timeoutMs = Math.max(
          1,
          Math.min(limits.attemptMs, isLast ? remaining : remaining * 0.6),
        );
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        const cancel = () => controller.abort();
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();

        const startedAt = Date.now();
        const record = async (
          status: AiUsageEvent["status"],
          usage: TokenUsage,
          estimated: boolean,
        ) => {
          const cost = costMicroUsd(model, usage);
          spent += cost;
          try {
            await meter.record({
              ...info,
              inputTokens: usage.inputTokens,
              cachedInputTokens: usage.cachedInputTokens,
              outputTokens: usage.outputTokens,
              costMicroUsd: cost,
              estimated,
              latencyMs: Date.now() - startedAt,
              status,
            });
          } catch (error) {
            // The answer is already paid for, so a bookkeeping error must not lose it.
            console.error(
              JSON.stringify({
                event: "ai_meter_error",
                ...info,
                costMicroUsd: cost,
                error: String(error),
              }),
            );
          }
        };
        const addFailure = (reason: AiAttemptFailure["reason"], detail: string) =>
          failures.push({ provider: model.provider, model: model.id, reason, detail });

        let reply: ProviderReply;
        try {
          reply = await callProvider({
            model,
            effort: route.effort,
            system,
            messages,
            schema,
            maxTokens,
            signal: controller.signal,
          });
        } catch (error) {
          const interrupted = controller.signal.aborted;
          // An interrupted request may still be billed, and its token counts never arrive.
          if (interrupted) {
            await record("error", { ...NO_USAGE, inputTokens: estimatedInputTokens }, true);
          }
          if (interrupted && !timedOut) return fail("aborted", "Cancelled by the caller");
          const detail = error instanceof Error ? error.message : String(error);
          const reason = timedOut
            ? "timeout"
            : error instanceof ProviderError
              ? error.kind
              : "bad_response";
          addFailure(reason, timedOut ? `No answer in ${Math.round(timeoutMs)} ms` : detail);
          // A malformed request says nothing about the provider's health.
          if (reason !== "bad_request") noteFailure(model);
          if (TRANSIENT.has(reason)) retryable.push(model);
          continue;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        }

        health.delete(healthKey(model));

        if (reply.outcome === "refused") {
          await record("refused", reply.usage, false);
          addFailure("refused", "The model declined the request");
          continue;
        }

        let data: unknown = reply.text;
        let problem: string | null = null;
        if (reply.outcome === "truncated") problem = "The answer was cut off";
        else if (!reply.text) problem = "The answer was empty";
        else if (zodSchema) {
          const parsed = await zodSchema.safeParseAsync(parseJsonReply(reply.text));
          if (parsed.success) data = parsed.data;
          else {
            problem = parsed.error.issues
              .slice(0, 5)
              .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
              .join("; ");
          }
        }
        if (problem !== null) {
          await record("invalid_output", reply.usage, false);
          addFailure("invalid_output", problem);
          continue;
        }

        await record("ok", reply.usage, false);
        return {
          ok: true,
          data,
          provider: model.provider,
          model: model.id,
          tier: route.tier,
          usage: reply.usage,
          costMicroUsd: spent,
          failures,
        };
      }

      if (retryable.length === 0 || round === MAX_ROUNDS) break;
      if (deadline - Date.now() < ROUND_PAUSE_MS + MIN_ATTEMPT_MS) break;
      await pause(ROUND_PAUSE_MS);
      models = retryable;
    }

    const summary = failures.map((f) => `${f.model}: ${f.reason}`).join(", ");
    if (failures.every((f) => f.reason === "refused")) return fail("refused", summary);
    if (failures.every((f) => f.reason === "invalid_output"))
      return fail("invalid_output", summary);
    return fail("all_providers_failed", summary);
  }
}
