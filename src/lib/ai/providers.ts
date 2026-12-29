import Anthropic from "@anthropic-ai/sdk";
import type { AiEffort, AiModel, AiProvider, TokenUsage } from "./models";
import type { OutputSchema } from "./schema";

export type AiMessage = { role: "user" | "assistant"; content: string };

export type ProviderRequest = {
  model: AiModel;
  effort: AiEffort;
  system: string;
  messages: AiMessage[];
  schema: OutputSchema | null;
  /** Ceiling for everything the model generates, reasoning included. */
  maxTokens: number;
  signal: AbortSignal;
};

export type ProviderReply = {
  text: string;
  usage: TokenUsage;
  /** "truncated" also covers a provider giving up on the requested schema. */
  outcome: "complete" | "truncated" | "refused";
};

export type FailureKind =
  | "network"
  | "rate_limit"
  | "server"
  | "auth"
  | "billing"
  | "bad_request"
  | "bad_response";

export class ProviderError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

function kindForStatus(status: number): FailureKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "billing";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 409 || status >= 500) return "server";
  return "bad_request";
}

function flag(name: string): boolean {
  return ["1", "true", "yes", "on"].includes((process.env[name] ?? "").trim().toLowerCase());
}

/** Lovable credits are spent only on an explicit opt-in, and ACOS_AI_DISABLED always wins. */
export function isLovableAiEnabled(): boolean {
  return !!process.env.LOVABLE_API_KEY && flag("ACOS_AI_ENABLED") && !flag("ACOS_AI_DISABLED");
}

export function isProviderConfigured(provider: AiProvider): boolean {
  switch (provider) {
    case "anthropic":
      return !!process.env.ANTHROPIC_API_KEY;
    case "openai":
      return !!process.env.OPENAI_API_KEY;
    case "mimo":
      return !!process.env.MIMO_API_KEY;
    case "lovable":
      return isLovableAiEnabled();
  }
}

export function callProvider(request: ProviderRequest): Promise<ProviderReply> {
  switch (request.model.provider) {
    case "anthropic":
      return callAnthropic(request);
    case "openai":
      return callOpenAi(request);
    case "mimo":
      return callChatCompletions(
        request,
        process.env.MIMO_API_URL || "https://api.xiaomimimo.com/v1/chat/completions",
        process.env.MIMO_API_KEY ?? "",
      );
    case "lovable":
      return callChatCompletions(
        request,
        "https://ai.gateway.lovable.dev/v1/chat/completions",
        process.env.LOVABLE_API_KEY ?? "",
      );
  }
}

function systemWithSchema(system: string, schema: OutputSchema): string {
  return `${system}\n\nReply with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(schema.json)}`;
}

async function callAnthropic(request: ProviderRequest): Promise<ProviderReply> {
  const { model, effort, schema } = request;
  // The router owns retries and fallback, so the SDK must not add its own.
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const enforced = schema?.enforceable;
  // Only Haiku accepts disabled thinking; Sonnet 5.6 and Opus 5.6 return a 400 for it.
  const canSkipThinking = model.id.startsWith("claude-haiku");

  let message: Anthropic.Message;
  try {
    message = await client.messages.create(
      {
        model: model.id,
        max_tokens: request.maxTokens,
        system: schema && !enforced ? systemWithSchema(request.system, schema) : request.system,
        messages: request.messages,
        ...(canSkipThinking ? { thinking: { type: "disabled" as const } } : {}),
        output_config: {
          effort: effort === "none" ? "low" : effort,
          ...(enforced ? { format: { type: "json_schema" as const, schema: enforced } } : {}),
        },
      },
      { signal: request.signal },
    );
  } catch (error) {
    if (error instanceof Anthropic.APIConnectionError) {
      throw new ProviderError("network", error.message);
    }
    if (error instanceof Anthropic.APIError && typeof error.status === "number") {
      throw new ProviderError(kindForStatus(error.status), error.message);
    }
    throw error;
  }

  const { usage } = message;
  const cachedInputTokens = usage.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
  return {
    text: message.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim(),
    usage: {
      inputTokens: usage.input_tokens + cachedInputTokens + cacheWriteTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens: usage.output_tokens,
    },
    outcome:
      message.stop_reason === "refusal"
        ? "refused"
        : message.stop_reason === "end_turn"
          ? "complete"
          : "truncated",
  };
}

async function postJson(
  url: string,
  apiKey: string,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  let response: Response;
  let raw: string;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    raw = await response.text();
  } catch (error) {
    throw new ProviderError("network", error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    throw new ProviderError(
      kindForStatus(response.status),
      `HTTP ${response.status}: ${raw.slice(0, 300)}`,
    );
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ProviderError("bad_response", "The provider returned a body that is not JSON");
  }
}

type OpenAiResponse = {
  status?: string;
  output?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: {
    input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens?: number;
  };
};

async function callOpenAi(request: ProviderRequest): Promise<ProviderReply> {
  const { schema } = request;
  const enforced = schema?.enforceable;
  const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const data = (await postJson(
    `${base}/responses`,
    process.env.OPENAI_API_KEY ?? "",
    {
      model: request.model.id,
      instructions: schema && !enforced ? systemWithSchema(request.system, schema) : request.system,
      input: request.messages,
      max_output_tokens: request.maxTokens,
      reasoning: { effort: request.effort },
      // Customer data must not be kept as retrievable responses on the provider's side.
      store: false,
      ...(enforced
        ? {
            text: {
              format: {
                type: "json_schema",
                name: "result",
                schema: enforced,
                strict: schema.strict,
              },
            },
          }
        : {}),
    },
    request.signal,
  )) as OpenAiResponse;

  if (!data.usage || !Array.isArray(data.output)) {
    throw new ProviderError("bad_response", "The OpenAI response has no output or usage");
  }
  const parts = data.output.flatMap((item) =>
    item.type === "message" ? (item.content ?? []) : [],
  );
  return {
    text: parts
      .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
      .join("")
      .trim(),
    usage: {
      inputTokens: data.usage.input_tokens ?? 0,
      cachedInputTokens: data.usage.input_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: data.usage.input_tokens_details?.cache_write_tokens ?? 0,
      outputTokens: data.usage.output_tokens ?? 0,
    },
    outcome: parts.some((part) => part.type === "refusal")
      ? "refused"
      : data.status === "completed"
        ? "complete"
        : "truncated",
  };
}

type ChatCompletion = {
  choices?: Array<{ finish_reason?: string; message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    completion_tokens?: number;
  };
};

async function callChatCompletions(
  request: ProviderRequest,
  url: string,
  apiKey: string,
): Promise<ProviderReply> {
  const system = request.schema ? systemWithSchema(request.system, request.schema) : request.system;
  const data = (await postJson(
    url,
    apiKey,
    {
      model: request.model.id,
      messages: [{ role: "system", content: system }, ...request.messages],
      max_tokens: request.maxTokens,
    },
    request.signal,
  )) as ChatCompletion;

  const choice = data.choices?.[0];
  if (!choice) throw new ProviderError("bad_response", "The provider returned no choices");
  return {
    text: (choice.message?.content ?? "").trim(),
    usage: {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    },
    outcome:
      choice.finish_reason === "content_filter"
        ? "refused"
        : choice.finish_reason === "length"
          ? "truncated"
          : "complete",
  };
}
