/**
 * Winback engine — autonomous.
 *
 * Targets customers in `at_risk` or quiet stage:
 *   - last_order_at older than 60 days
 *   - total_orders >= 1
 *   - last_contacted_at older than 30 days (or null)
 *
 * Generates a personal AI offer referencing their favorite product.
 *
 * Body: { tenant_id }
 */
import { createFileRoute } from "@tanstack/react-router";
import {
  authorizeAgentRequest,
  jsonError,
  jsonOk,
  startAgentRun,
  finishAgentRun,
  failAgentRun,
} from "@/lib/acos/agentRuntime";
import { dispatchTenantOutbound } from "@/lib/acos/channels";
import { runWinbackForTenant, WINBACK_AGENT_ID } from "@/lib/acos/winbackEngine";

export const Route = createFileRoute("/hooks/engines/winback")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        let tenantId: string | null = null;
        try {
          const body = (await request.json()) as { tenant_id?: string };
          tenantId = body.tenant_id ?? null;
        } catch {
          return jsonError("Invalid JSON body", 400);
        }
        if (!tenantId) return jsonError("tenant_id required", 400);

        const ctx = await authorizeAgentRequest(token, tenantId);
        if ("error" in ctx) return jsonError(ctx.error, ctx.status);

        const handle = await startAgentRun(WINBACK_AGENT_ID, tenantId, ctx);
        try {
          const { queued, skipped } = await runWinbackForTenant(tenantId);
          const dispatch = await dispatchTenantOutbound(tenantId, 100);
          await finishAgentRun(handle, queued, {
            queued,
            skipped,
            sent: dispatch.sent,
            failed: dispatch.failed,
          });
          return jsonOk({ queued, skipped, sent: dispatch.sent, failed: dispatch.failed });
        } catch (err) {
          await failAgentRun(handle, err);
          return jsonError("Winback engine failed", 500, {
            details: err instanceof Error ? err.message : String(err),
          });
        }
      },
    },
  },
});
