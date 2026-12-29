/** GET /api/ai-catalog/<slug or id> — public catalogue of one shop, for AI agents. */
import { createFileRoute } from "@tanstack/react-router";
import { guarded, preflight, serveCatalog } from "@/lib/ai-catalog/http.server";

export const Route = createFileRoute("/api/ai-catalog/$shopId/")({
  server: {
    handlers: {
      GET: ({ request, params }) => guarded(request, () => serveCatalog(request, params.shopId)),
      OPTIONS: () => preflight(),
    },
  },
});
