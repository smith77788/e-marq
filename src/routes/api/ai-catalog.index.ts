/** GET /api/ai-catalog — public search over the catalogues of all shops, for AI agents. */
import { createFileRoute } from "@tanstack/react-router";
import { guarded, preflight, serveCatalog } from "@/lib/ai-catalog/http.server";

export const Route = createFileRoute("/api/ai-catalog/")({
  server: {
    handlers: {
      GET: ({ request }) => guarded(request, () => serveCatalog(request, null)),
      OPTIONS: () => preflight(),
    },
  },
});
