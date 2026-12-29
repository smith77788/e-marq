/** POST /api/ai-catalog/mcp — MCP server over all shops. */
import { createFileRoute } from "@tanstack/react-router";
import { guarded, methodNotAllowed, preflight, serveMcp } from "@/lib/ai-catalog/http.server";

export const Route = createFileRoute("/api/ai-catalog/mcp")({
  server: {
    handlers: {
      POST: ({ request }) => guarded(request, () => serveMcp(request, null)),
      GET: () => methodNotAllowed(),
      DELETE: () => methodNotAllowed(),
      OPTIONS: () => preflight(),
    },
  },
});
