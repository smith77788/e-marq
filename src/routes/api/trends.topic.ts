/**
 * POST /api/trends/topic { tenant_id, product_id, article } — власник сам задає тему
 * товару. article: null — не стежити. Вибір власника автоматика не змінює.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { authorizeAgentRequest, jsonError, jsonOk } from "@/lib/acos/agentRuntime";
import { saveTopic } from "@/lib/trends/collect.server";
import { projectForCountry, resolveArticle, TrendSourceError } from "@/lib/trends/wikipedia.server";

const bodySchema = z.object({
  tenant_id: z.string().uuid(),
  product_id: z.string().uuid(),
  article: z.string().trim().min(1).max(200).nullable(),
});

export const Route = createFileRoute("/api/trends/topic")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const parsed = bodySchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return jsonError("Invalid body", 400);
        const { tenant_id, product_id, article } = parsed.data;
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        const ctx = await authorizeAgentRequest(token, tenant_id);
        if ("error" in ctx) return jsonError(ctx.error, ctx.status);
        try {
          const { data: config, error } = await supabaseAdmin
            .from("tenant_configs")
            .select("geo_targets")
            .eq("tenant_id", tenant_id)
            .maybeSingle();
          if (error) throw new Error(error.message);
          const geo = z.object({ country: z.string() }).safeParse(config?.geo_targets);
          const project = projectForCountry(geo.success ? geo.data.country : "UA");
          if (!project) return jsonError("country_not_supported", 422);
          const found = article === null ? null : await resolveArticle(project, article);
          if (article !== null && found === null) return jsonError("article_not_found", 404);
          await saveTopic(tenant_id, product_id, project, found, "owner");
          return jsonOk({ article: found });
        } catch (e) {
          if (e instanceof TrendSourceError) return jsonError("source_unavailable", 503);
          const message = e instanceof Error ? e.message : String(e);
          if (message.includes("product_not_found")) return jsonError("product_not_found", 404);
          console.error("[trends.topic]", message);
          return jsonError("Could not save topic", 500);
        }
      },
    },
  },
});
