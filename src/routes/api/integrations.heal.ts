/**
 * POST /api/integrations/heal { tenantId, incidentId }
 *
 * Кнопка «Полагодити в 1 клік». Доступ: owner/admin бренду або super_admin.
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { HealError, healIncident } from "@/lib/integrations/health/heal.server";

const BodySchema = z.object({ tenantId: z.string().uuid(), incidentId: z.string().uuid() });

const fail = (error: string, status: number) => Response.json({ ok: false, error }, { status });

export const Route = createFileRoute("/api/integrations/heal")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        if (!token) return fail("Unauthorized", 401);
        const url = process.env.SUPABASE_URL;
        const anon = process.env.SUPABASE_PUBLISHABLE_KEY;
        if (!url || !anon) return fail("Server not configured", 500);

        const parsed = BodySchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return fail("Invalid payload", 400);
        const { tenantId, incidentId } = parsed.data;

        try {
          const sb = createClient<Database>(url, anon, {
            global: { headers: { Authorization: `Bearer ${token}` } },
            auth: { persistSession: false, autoRefreshToken: false },
          });
          const { data: user, error: userErr } = await sb.auth.getUser(token);
          if (userErr || !user.user) return fail("Invalid token", 401);

          const [admin, superAdmin] = await Promise.all([
            sb.rpc("is_tenant_admin", { _tenant_id: tenantId }),
            sb.rpc("is_super_admin"),
          ]);
          if (admin.data !== true && superAdmin.data !== true) return fail("Forbidden", 403);

          const result = await healIncident({
            tenantId,
            incidentId,
            userId: user.user.id,
            userToken: token,
            origin: new URL(request.url).origin,
          });
          return Response.json({ ok: true, ...result });
        } catch (err) {
          if (err instanceof HealError) return fail(err.message, err.status);
          console.error("[integration-heal]", err instanceof Error ? err.message : err);
          return fail("Не вдалося виконати перевірку. Спробуйте ще раз.", 500);
        }
      },
    },
  },
});
