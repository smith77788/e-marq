/**
 * Stateless MCP server over Streamable HTTP.
 *
 * Speaks revision 2026-07-28 (no handshake, metadata on every request) and the earlier
 * revisions with `initialize`, because most chat assistants still use those.
 * Protocol only: the tools are passed in.
 */
import { z } from "zod/v4";

export const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const META = "io.modelcontextprotocol/";

export type Tool = {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  run: (args: unknown) => Promise<Record<string, unknown>>;
};

/** Wraps a tool so that `run` receives arguments already checked against its schema. */
export function defineTool<S extends z.ZodObject>(
  tool: Omit<Tool, "input" | "run"> & {
    input: S;
    run: (args: z.output<S>) => Promise<Record<string, unknown>>;
  },
): Tool {
  return { ...tool, run: (args) => tool.run(tool.input.parse(args)) };
}

export type McpServer = {
  name: string;
  version: string;
  instructions: string;
  tools: Tool[];
  /** Text the model may see for an expected refusal, or null to hide the error. */
  explain: (error: unknown) => string | null;
};

const messageSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const MAX_BODY = 64 * 1024;

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

type Id = string | number | undefined;

function fail(status: number, id: Id, code: number, message: string, data?: unknown): Response {
  const error = data === undefined ? { code, message } : { code, message, data };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error }), {
    status,
    headers: HEADERS,
  });
}

/** Header values that are not plain ASCII arrive as `=?base64?...?=`. */
function decodeHeader(value: string | null): string | null {
  const encoded = value === null ? null : /^=\?base64\?(.*)\?=$/.exec(value);
  if (!encoded) return value;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export async function handleMcp(request: Request, server: McpServer): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return fail(413, undefined, -32600, "Request is too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail(400, undefined, -32700, "Parse error");
  }
  const parsed = messageSchema.safeParse(json);
  if (!parsed.success) return fail(400, undefined, -32600, "Invalid request");
  const { id, method, params = {} } = parsed.data;

  // Notifications need no answer; this server keeps no state for them to change.
  if (id === undefined) return new Response(null, { status: 202, headers: HEADERS });

  const meta = (params._meta ?? {}) as Record<string, unknown>;
  const headerVersion = request.headers.get("mcp-protocol-version");
  const metaVersion = meta[`${META}protocolVersion`];
  const modern =
    metaVersion !== undefined ||
    method === "server/discover" ||
    (headerVersion !== null && !LEGACY_VERSIONS.includes(headerVersion));

  if (modern) {
    if (headerVersion !== metaVersion) {
      return fail(
        400,
        id,
        -32020,
        "MCP-Protocol-Version header and _meta must both be set and match",
      );
    }
    if (metaVersion !== MODERN_VERSION) {
      return fail(400, id, -32022, "Unsupported protocol version", {
        supported: [MODERN_VERSION, ...LEGACY_VERSIONS],
        requested: metaVersion,
      });
    }
    if (typeof meta[`${META}clientCapabilities`] !== "object") {
      return fail(400, id, -32602, `Missing _meta field ${META}clientCapabilities`);
    }
    if (request.headers.get("mcp-method") !== method) {
      return fail(400, id, -32020, "Mcp-Method header does not match the request");
    }
    if (method === "tools/call" && decodeHeader(request.headers.get("mcp-name")) !== params.name) {
      return fail(400, id, -32020, "Mcp-Name header does not match the request");
    }
  }

  const info = { name: server.name, version: server.version };
  const ok = (result: Record<string, unknown>, cacheable = false) =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: modern
          ? {
              resultType: "complete",
              ...result,
              ...(cacheable ? { ttlMs: 300_000, cacheScope: "public" } : {}),
              _meta: { [`${META}serverInfo`]: info },
            }
          : result,
      }),
      { status: 200, headers: HEADERS },
    );

  switch (method) {
    case "server/discover":
      return ok(
        {
          supportedVersions: [MODERN_VERSION, ...LEGACY_VERSIONS],
          capabilities: { tools: {} },
          instructions: server.instructions,
        },
        true,
      );
    case "initialize":
      if (modern) break;
      return ok({
        protocolVersion: LEGACY_VERSIONS.includes(String(params.protocolVersion))
          ? params.protocolVersion
          : LEGACY_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: info,
        instructions: server.instructions,
      });
    case "ping":
      if (modern) break;
      return ok({});
    case "tools/list":
      return ok(
        {
          tools: server.tools.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: z.toJSONSchema(t.input, { io: "input" }),
            annotations: { title: t.title, ...t.annotations },
          })),
        },
        true,
      );
    case "tools/call": {
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool)
        return fail(modern ? 400 : 200, id, -32602, `Unknown tool: ${String(params.name)}`);
      try {
        const result = await tool.run(params.arguments ?? {});
        return ok({
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        });
      } catch (error) {
        let text = server.explain(error);
        if (error instanceof z.ZodError) text = `Invalid arguments. ${z.prettifyError(error)}`;
        if (text === null) {
          console.error(
            `[ai-catalog] ${tool.name}`,
            error instanceof Error ? error.message : error,
          );
          text = "The shop could not answer. Try again later.";
        }
        return ok({ content: [{ type: "text", text }], isError: true });
      }
    }
  }
  return fail(modern ? 404 : 200, id, -32601, `Method not found: ${method}`);
}
