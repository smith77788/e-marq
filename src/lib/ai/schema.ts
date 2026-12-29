import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

type JsonObject = { [key: string]: unknown };

export type OutputSchema = {
  /** Plain JSON Schema, for providers that only get it in the prompt. */
  json: JsonObject;
  /** The form providers can enforce, or null when they can't express this schema. */
  enforceable: JsonObject | null;
  /** Every property is required, which OpenAI's strict mode demands. */
  strict: boolean;
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function anyNode(node: unknown, test: (n: JsonObject) => boolean): boolean {
  if (Array.isArray(node)) return node.some((n) => anyNode(n, test));
  if (!isObject(node)) return false;
  return test(node) || Object.values(node).some((n) => anyNode(n, test));
}

/** z.record() and .passthrough(): enforcing them would silently forbid every extra key. */
const hasOpenKeys = (n: JsonObject) =>
  n.type === "object" && n.additionalProperties !== undefined && n.additionalProperties !== false;

const hasOptionalKeys = (n: JsonObject) => {
  if (n.type !== "object" || !isObject(n.properties)) return false;
  const required = Array.isArray(n.required) ? n.required : [];
  return Object.keys(n.properties).some((key) => !required.includes(key));
};

/** Null when the schema's root is not an object, which no provider accepts. */
export function toOutputSchema(schema: z.ZodTypeAny): OutputSchema | null {
  const { $schema: _dialect, ...json } = zodToJsonSchema(schema, {
    $refStrategy: "none",
  }) as JsonObject;
  if (json.type !== "object") return null;

  let enforceable: JsonObject | null = null;
  if (!anyNode(json, hasOpenKeys)) {
    try {
      enforceable = jsonSchemaOutputFormat(json as { type: "object" }).schema as JsonObject;
    } catch {
      // For example z.any(): the schema goes into the prompt, and Zod still checks the answer.
    }
  }
  return {
    json,
    enforceable,
    strict:
      enforceable !== null &&
      !anyNode(enforceable, (n) => hasOptionalKeys(n) || n.format === "uri"),
  };
}

/** Parses a reply that may wrap its JSON in a code fence or a sentence. Undefined if none parses. */
export function parseJsonReply(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  for (const candidate of [text, start >= 0 && end > start ? text.slice(start, end + 1) : null]) {
    if (candidate === null) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next form.
    }
  }
  return undefined;
}
