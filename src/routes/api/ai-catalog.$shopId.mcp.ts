/** POST /api/ai-catalog/<slug or id>/mcp — MCP server of one shop. */
import { createFileRoute } from "@tanstack/react-router";
import { guarded, methodNotAllowed, preflight, serveMcp } from "@/lib/ai-catalog/http.server";

export const Route = createFileRoute("/api/ai-catalog/$shopId/mcp")({
  server: {
    handlers: {
      POST: ({ request, params }) => guarded(request, () => serveMcp(request, params.shopId)),
      GET: () => methodNotAllowed(),
      DELETE: () => methodNotAllowed(),
      OPTIONS: () => preflight(),
    },
  },
});
