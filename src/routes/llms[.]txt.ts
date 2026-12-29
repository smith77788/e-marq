/** GET /llms.txt — list of shops for language models, or one shop's guide on its own domain. */
import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { guarded, publicText } from "@/lib/ai-catalog/http.server";
import { platformLlmsTxt, shopLlmsTxt } from "@/lib/ai-catalog/model";
import { getShop, listShops, searchCatalog } from "@/lib/ai-catalog/service.server";

export const Route = createFileRoute("/llms.txt")({
  server: {
    handlers: {
      GET: ({ request }) =>
        guarded(request, async () => {
          const { data, error } = await supabaseAdmin.rpc("get_tenant_by_domain", {
            _domain: new URL(request.url).hostname,
          });
          if (error) throw new Error(`get_tenant_by_domain: ${error.message}`);
          const shop = data[0] ? await getShop(data[0].slug) : null;
          if (!shop) return publicText(platformLlmsTxt(await listShops(200)));
          const { products } = await searchCatalog({ tenantId: shop.tenantId, limit: 100 });
          return publicText(shopLlmsTxt(shop, products));
        }),
    },
  },
});
