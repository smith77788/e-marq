/** POST /api/trends/radar { tenant_id } — «Радар трендів» для кабінету. Bearer JWT учасника магазину. */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { authorizeAgentRequest, jsonError, jsonOk } from "@/lib/acos/agentRuntime";
import { loadTrendSignals } from "@/lib/trends/signals.server";

const bodySchema = z.object({ tenant_id: z.string().uuid() });

export const Route = createFileRoute("/api/trends/radar")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const body = bodySchema.safeParse(await request.json().catch(() => null));
        if (!body.success) return jsonError("tenant_id required", 400);
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        const ctx = await authorizeAgentRequest(token, body.data.tenant_id);
        if ("error" in ctx) return jsonError(ctx.error, ctx.status);
        try {
          return jsonOk({ signals: await loadTrendSignals(body.data.tenant_id) });
        } catch (e) {
          console.error("[trends.radar]", e instanceof Error ? e.message : e);
          return jsonError("Trend radar failed", 500);
        }
      },
    },
  },
});
