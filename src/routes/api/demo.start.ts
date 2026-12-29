/**
 * POST /api/demo/start
 *
 * Opens the caller's demo workspace, creating it on the first call. The database
 * function stores everything in one transaction and keeps one demo per user, so
 * a repeated click returns the same workspace.
 *
 * Body: { reset?: boolean } (reset rebuilds the demo from scratch)
 * Response: { tenant_id: string }
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { buildDemoDataset } from "@/lib/demo/dataset";
import { buildDemoProposals } from "@/lib/demo/proposals";
import { clientIp, createIpRateLimiter } from "@/lib/http/rateLimit";

const limiter = createIpRateLimiter({ limit: 6, windowMs: 60_000 });
const bodySchema = z.object({ reset: z.boolean().default(false) }).strict();

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const Route = createFileRoute("/api/demo/start")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!limiter.check(clientIp(request))) return json({ error: "rate_limited" }, 429);

        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
        if (!token) return json({ error: "unauthorized" }, 401);

        const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
        if (!parsed.success) return json({ error: "invalid_body" }, 400);

        try {
          const { data: auth, error: authError } = await supabaseAdmin.auth.getUser(token);
          if (authError || !auth.user) return json({ error: "unauthorized" }, 401);

          const now = new Date();
          const dataset = buildDemoDataset({ now, uuid: () => crypto.randomUUID() });
          const { data: tenantId, error } = await supabaseAdmin.rpc("seed_demo_workspace", {
            _user_id: auth.user.id,
            _dataset: { ...dataset, proposals: buildDemoProposals(dataset, now) },
            _reset: parsed.data.reset,
          });
          if (error) throw error;
          return json({ tenant_id: tenantId });
        } catch (err) {
          console.error("[demo.start] failed", err);
          return json({ error: "demo_failed" }, 500);
        }
      },
    },
  },
});
