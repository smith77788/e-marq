/**
 * POST /api/acquisitions: value stores and draft term sheets. Super admin only.
 * Consent is enforced in the database. No action here contacts a store's owner.
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { draftOffer, scanStores, valueStore } from "@/lib/acquisitions/acquisitions.server";

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("scan") }).strict(),
  z
    .object({
      action: z.literal("value"),
      tenantId: z.string().uuid(),
      discountRate: z.number().min(0.12).max(0.9).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("draft"),
      valuationId: z.string().uuid(),
      terms: z.discriminatedUnion("type", [
        z
          .object({ type: z.literal("BUYOUT"), stakePct: z.number().int().min(51).max(100) })
          .strict(),
        z.object({ type: z.literal("MANAGEMENT") }).strict(),
      ]),
    })
    .strict(),
]);

/** Errors the screen can explain. Anything else is logged and stays generic. */
const KNOWN_ERRORS = [
  "valuation_consent_required",
  "valuation_not_found",
  "valuation_insufficient_data",
  "valuation_outdated",
  "no_positive_value",
];

const fail = (error: string, status: number) => Response.json({ ok: false, error }, { status });

async function superAdminId(request: Request): Promise<string | Response> {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return fail("unauthorized", 401);
  const url = process.env.SUPABASE_URL;
  const anon = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !anon) return fail("server_not_configured", 500);
  const sb = createClient<Database>(url, anon, {
    auth: { persistSession: false, autoRefreshToken: false, storage: undefined },
  });
  const { data, error } = await sb.auth.getClaims(token);
  if (error || !data?.claims?.sub) return fail("unauthorized", 401);
  const { data: role, error: roleError } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", data.claims.sub)
    .eq("role", "super_admin")
    .maybeSingle();
  if (roleError) return fail("role_check_failed", 500);
  return role ? data.claims.sub : fail("forbidden", 403);
}

export const Route = createFileRoute("/api/acquisitions")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const userId = await superAdminId(request);
        if (userId instanceof Response) return userId;
        const body = bodySchema.safeParse(await request.json().catch(() => null));
        if (!body.success) return fail("invalid_request", 400);
        try {
          switch (body.data.action) {
            case "scan":
              return Response.json({ ok: true, ...(await scanStores(userId)) });
            case "value":
              return Response.json({
                ok: true,
                ...(await valueStore(body.data.tenantId, {
                  discountRate: body.data.discountRate,
                  userId,
                })),
              });
            case "draft":
              return Response.json({
                ok: true,
                ...(await draftOffer(body.data.valuationId, body.data.terms, userId)),
              });
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          const known = KNOWN_ERRORS.find((k) => message.includes(k));
          if (known) return fail(known, 409);
          console.error("[acquisitions]", body.data.action, message);
          return fail("internal_error", 500);
        }
      },
    },
  },
});
