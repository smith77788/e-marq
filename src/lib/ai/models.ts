/**
 * Which model serves which task, and what it costs.
 *
 * Prices are USD per 1M tokens, which equals micro-USD per token.
 * Checked 2026-12-29 against:
 *   https://platform.claude.com/docs/en/about-claude/pricing
 *   https://developers.openai.com/api/docs/pricing
 */
export type AiTier = "fast" | "flagship";
export type AiProvider = "anthropic" | "openai" | "mimo" | "lovable";
export type AiEffort = "none" | "low" | "medium";

type Rates = { input: number; cachedInput: number; cacheWrite: number; output: number };

export type AiModel = {
  provider: AiProvider;
  id: string;
  rates: Rates;
  /** Rates for the whole request once the prompt is longer than `above` tokens. */
  longPrompt?: { above: number; rates: Rates };
};

export type TokenUsage = {
  /** All prompt tokens, cached ones included. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** All generated tokens, reasoning included. */
  outputTokens: number;
};

const HAIKU: AiModel = {
  provider: "anthropic",
  id: "claude-haiku-5-5",
  rates: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  longPrompt: {
    above: 100_000,
    rates: { input: 0.5, cachedInput: 0.05, cacheWrite: 0.625, output: 2.5 },
  },
};
const SONNET: AiModel = {
  provider: "anthropic",
  id: "claude-sonnet-5-6",
  rates: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
};
const OPUS: AiModel = {
  provider: "anthropic",
  id: "claude-opus-5-6",
  rates: { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 },
};
const LUNA: AiModel = {
  provider: "openai",
  id: "gpt-6-luna",
  rates: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  longPrompt: {
    above: 272_000,
    rates: { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 0.75 },
  },
};
const SOL: AiModel = {
  provider: "openai",
  id: "gpt-6.2-sol",
  rates: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  longPrompt: {
    above: 272_000,
    rates: { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 15 },
  },
};

/**
 * Providers the project used before the router. They come last in every chain,
 * so installations that only have these keys keep working.
 */
function legacyModels(): AiModel[] {
  return [
    {
      provider: "mimo",
      id: process.env.MIMO_MODEL || "mimo-auto",
      rates: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 },
    },
    {
      // Billed in Lovable credits; these are Google's list prices for the default model.
      provider: "lovable",
      id: process.env.ACOS_AI_MODEL || "google/gemini-2.5-flash-lite",
      rates: { input: 0.1, cachedInput: 0.1, cacheWrite: 0.1, output: 0.4 },
    },
  ];
}

type TaskProfile = { tier: AiTier; effort: AiEffort; chain: AiModel[] };

const fast: TaskProfile = { tier: "fast", effort: "none", chain: [HAIKU, LUNA] };
const strategy: TaskProfile = { tier: "flagship", effort: "medium", chain: [OPUS, SOL, SONNET] };
const writing: TaskProfile = { tier: "flagship", effort: "low", chain: [SONNET, SOL, HAIKU] };

const TASKS = {
  csv_cleanup: fast,
  classification: fast,
  basic_scoring: fast,
  short_reply: fast,
  bundle_strategy: strategy,
  retention_strategy: strategy,
  inventory_forecast: strategy,
  financial_forecast: strategy,
  brand_copywriting: writing,
} satisfies Record<string, TaskProfile>;

export type AiTask = keyof typeof TASKS;

export type Route = { tier: AiTier; effort: AiEffort; models: AiModel[] };

/** Models to try for a task, best first. `tier: "fast"` forces the economical route. */
export function routeFor(task: AiTask, tier?: AiTier): Route {
  const profile = tier === "fast" ? fast : TASKS[task];
  return {
    tier: profile.tier,
    effort: profile.effort,
    models: [...profile.chain, ...legacyModels()],
  };
}

/** Exact cost in whole micro-USD, rounded up. */
export function costMicroUsd(model: AiModel, usage: TokenUsage): number {
  const rates =
    model.longPrompt && usage.inputTokens > model.longPrompt.above
      ? model.longPrompt.rates
      : model.rates;
  const uncached = Math.max(
    0,
    usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens,
  );
  const cost =
    uncached * rates.input +
    usage.cachedInputTokens * rates.cachedInput +
    usage.cacheWriteTokens * rates.cacheWrite +
    usage.outputTokens * rates.output;
  // Trim floating-point noise before rounding up, so 0.3 + 0.6 does not become an extra unit.
  return Math.ceil(Number(cost.toFixed(6)));
}

/** Deliberately high: Cyrillic text runs at roughly 2-3 characters per token. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 2);
}
