/** GET /api/public/production/jobs: sealed recipes offered to the calling workshop. */
import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { clientIp, createIpRateLimiter } from "@/lib/http/rateLimit";
import { json, ProductionError, requireNode, respond } from "@/lib/production/production.server";

const limiter = createIpRateLimiter({ limit: 60 });

export const Route = createFileRoute("/api/public/production/jobs")({
  server: {
    handlers: {
      GET: ({ request }) =>
        respond(async () => {
          if (!limiter.check(clientIp(request))) throw new ProductionError("rate_limited", 429);
          const node = await requireNode(request);
          const { data, error } = await supabaseAdmin
            .from("production_jobs")
            .select("id, design_hash, material, sealed_recipe")
            .eq("node_id", node.id)
            .eq("tenant_id", node.tenant_id)
            .eq("status", "OFFERED")
            .order("created_at")
            .limit(5);
          if (error) throw new Error(error.message);
          return json({
            jobs: data.map((j) => ({
              id: j.id,
              designHash: j.design_hash,
              material: j.material,
              sealedRecipe: j.sealed_recipe,
            })),
          });
        }),
    },
  },
});
