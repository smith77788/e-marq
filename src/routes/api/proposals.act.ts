/**
 * POST /api/proposals/act — «Так», «Ні», «Відкотити» на картці агента.
 * Body: { action: "approve" | "reject" | "rollback", proposal_id, reason? }
 *    або { action: "apply_insight", insight_id }
 * Auth: Bearer JWT власника або адміністратора магазину.
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { applyInsight } from "@/lib/agents/applyInsight.server";
import {
  applyInsightRequestSchema,
  performProposalAction,
  proposalActionRequestSchema,
} from "@/lib/agents/execute.server";

const requestSchema = z.union([proposalActionRequestSchema, applyInsightRequestSchema]);

const HTTP_STATUS: Record<string, number> = {
  proposal_not_found: 404,
  insight_not_found: 404,
  forbidden: 403,
  internal_error: 500,
};

export const Route = createFileRoute("/api/proposals/act")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        if (!token) return Response.json({ ok: false, code: "unauthorized" }, { status: 401 });
        const url = process.env.SUPABASE_URL;
        const key = process.env.SUPABASE_PUBLISHABLE_KEY;
        if (!url || !key) {
          return Response.json({ ok: false, code: "server_not_configured" }, { status: 500 });
        }
        const body = requestSchema.safeParse(await request.json().catch(() => null));
        if (!body.success) {
          return Response.json({ ok: false, code: "invalid_request" }, { status: 400 });
        }
        const user = createClient<Database>(url, key, {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { persistSession: false, autoRefreshToken: false, storage: undefined },
        });
        const { data: auth, error } = await user.auth.getUser(token);
        if (error || !auth.user) {
          return Response.json({ ok: false, code: "unauthorized" }, { status: 401 });
        }
        try {
          const result =
            body.data.action === "apply_insight"
              ? await applyInsight(user, body.data.insight_id)
              : await performProposalAction(user, body.data);
          return Response.json(result, {
            status: result.ok ? 200 : (HTTP_STATUS[result.code] ?? 409),
          });
        } catch (e) {
          console.error("[proposals.act]", body.data, e);
          return Response.json({ ok: false, code: "internal_error" }, { status: 500 });
        }
      },
    },
  },
});
