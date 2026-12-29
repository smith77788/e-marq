/**
 * AI helpers for the existing engines. Model choice, fallback and usage metering
 * live in "@/lib/ai/router"; new code should call `runAiTask` directly.
 */
import { isAiConfigured, runAiTask, type AiMessage, type AiTask } from "@/lib/ai/router";

export { isLovableAiEnabled } from "@/lib/ai/providers";

type AiCall = {
  tenantId: string;
  task: AiTask;
  system: string;
  maxTokens?: number;
  /** True when nobody is waiting for the answer. */
  background?: boolean;
  agent?: string;
};

export type AiChatResult = { content: string | null; provider?: string; error?: string };

/** Any AI provider available */
export function isAnyAiEnabled(): boolean {
  return isAiConfigured();
}

/** One question, one text answer. `content` is null when no provider could answer. */
export function aiChat(opts: AiCall & { user: string }): Promise<AiChatResult> {
  const { user, ...call } = opts;
  return aiMultiTurn({ ...call, messages: [{ role: "user", content: user }] });
}

/** Same as aiChat, with the message history of a conversation. */
export async function aiMultiTurn(opts: AiCall & { messages: AiMessage[] }): Promise<AiChatResult> {
  const { maxTokens, messages, ...call } = opts;
  // A history window can open with our own reply, but providers expect the customer first.
  const start = messages.findIndex((m) => m.role === "user");
  if (start < 0) return { content: null, error: "invalid_request" };
  const result = await runAiTask({
    ...call,
    messages: messages.slice(start),
    maxOutputTokens: maxTokens,
  });
  return result.ok
    ? { content: result.data, provider: result.provider }
    : { content: null, error: result.error };
}
