/** GET /s/<slug>/llms.txt — guide to one shop for language models (llmstxt.org). */
import { createFileRoute } from "@tanstack/react-router";
import { guarded, publicText } from "@/lib/ai-catalog/http.server";
import { shopLlmsTxt } from "@/lib/ai-catalog/model";
import { getShop, searchCatalog } from "@/lib/ai-catalog/service.server";

export const Route = createFileRoute("/s/$slug/llms.txt")({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        guarded(request, async () => {
          const shop = await getShop(params.slug);
          if (!shop) return new Response("Not found", { status: 404 });
          const { products } = await searchCatalog({ tenantId: shop.tenantId, limit: 100 });
          return publicText(shopLlmsTxt(shop, products));
        }),
    },
  },
});
