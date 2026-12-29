/**
 * GET  /api/billing/checkout → { providers } that are configured on this server.
 * POST /api/billing/checkout { tenantId, kind, itemKey, provider } → where to send the browser.
 *
 * Auth: Bearer JWT; brand owner/admin or super admin. The price is taken from the database.
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { appBaseUrl, createCheckout } from "@/lib/billing/billing.server";
import { configuredProviders } from "@/lib/billing/providers.server";
import { clientIp, createIpRateLimiter, originUrl } from "@/lib/http/rateLimit";

const limiter = createIpRateLimiter({ limit: 10 });

const BodySchema = z.object({
  tenantId: z.string().uuid(),
  kind: z.enum(["subscription", "topup"]),
  itemKey: z.string().min(1).max(50),
  provider: z.enum(["monobank", "wayforpay", "stripe"]),
});

/** Errors the page explains to the owner; anything else is logged and hidden. */
const PUBLIC_ERRORS = new Set([
  "provider_not_configured",
  "provider_unavailable",
  "plan_not_available",
  "pack_not_available",
  "topup_requires_paid_plan",
  "brand_billed_by_agency",
  "price_not_configured",
]);

const fail = (error: string, status: number) => Response.json({ ok: false, error }, { status });

async function canManage(userId: string, tenantId: string): Promise<boolean> {
  const [roles, membership] = await Promise.all([
    supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "super_admin")
      .maybeSingle(),
    supabaseAdmin
      .from("tenant_memberships")
      .select("role")
      .eq("user_id", userId)
      .eq("tenant_id", tenantId)
      .maybeSingle(),
  ]);
  return !!roles.data || membership.data?.role === "owner" || membership.data?.role === "admin";
}

export const Route = createFileRoute("/api/billing/checkout")({
  server: {
    handlers: {
      GET: async () => Response.json({ providers: configuredProviders() }),
      POST: async ({ request }) => {
        const ip = clientIp(request);
        if (!limiter.check(ip)) return fail("rate_limited", 429);

        const url = process.env.SUPABASE_URL;
        const anon = process.env.SUPABASE_PUBLISHABLE_KEY;
        if (!url || !anon) return fail("server_misconfigured", 500);
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
        if (!token) return fail("unauthorized", 401);
        const { data: auth, error: authError } = await createClient<Database>(url, anon, {
          auth: { persistSession: false, autoRefreshToken: false, storage: undefined },
        }).auth.getUser(token);
        if (authError || !auth.user) return fail("unauthorized", 401);

        const parsed = BodySchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return fail("invalid_request", 400);
        if (!(await canManage(auth.user.id, parsed.data.tenantId))) return fail("forbidden", 403);

        try {
          const checkout = await createCheckout({
            ...parsed.data,
            email: auth.user.email,
            ip,
            baseUrl: appBaseUrl(originUrl(request)),
          });
          return Response.json({ ok: true, url: checkout.url, fields: checkout.fields });
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          if (PUBLIC_ERRORS.has(reason)) return fail(reason, 400);
          console.error("[billing.checkout]", reason);
          return fail("checkout_failed", 500);
        }
      },
    },
  },
});
