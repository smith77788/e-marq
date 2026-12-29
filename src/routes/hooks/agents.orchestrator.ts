/**
 * Запуск Retention Agent, AOV Booster та Inventory Guard.
 *
 * Body: { tenant_id } — один магазин (власник за своїм JWT або cron).
 * Без tenant_id — усі активні магазини (лише cron).
 */
import { createFileRoute } from "@tanstack/react-router";
import { authorizeAgentRequest, jsonError, jsonOk } from "@/lib/acos/agentRuntime";
import { isCronToken } from "@/lib/acos/cronAuth";
import { allSettledWithConcurrency, TENANT_FANOUT_CONCURRENCY } from "@/lib/acos/fanout";
import { loadFanoutTenantIds } from "@/lib/acos/fanoutTenants";
import { recoverStuckProposals, runGrowthAgents } from "@/lib/agents/run.server";

export const Route = createFileRoute("/hooks/agents/orchestrator")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        const body = (await request.json().catch(() => null)) as { tenant_id?: unknown } | null;
        if (!body) return jsonError("Invalid JSON body", 400);

        if (body.tenant_id === undefined) {
          if (!isCronToken(token)) return jsonError("Unauthorized", 401);
          try {
            const recovered = await recoverStuckProposals();
            const ids = await loadFanoutTenantIds(500);
            const settled = await allSettledWithConcurrency(ids, TENANT_FANOUT_CONCURRENCY, (id) =>
              runGrowthAgents(id, { kind: "cron" }),
            );
            const failed = settled.filter((r) => r.status === "rejected").length;
            return jsonOk({ tenants: ids.length, failed, recovered });
          } catch (e) {
            console.error("[agents.orchestrator] fan-out", e);
            return jsonError("orchestrator_failed", 500);
          }
        }

        if (typeof body.tenant_id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.tenant_id)) {
          return jsonError("tenant_id must be a uuid", 400);
        }
        const auth = await authorizeAgentRequest(token, body.tenant_id);
        if ("error" in auth) return jsonError(auth.error, auth.status);
        try {
          return jsonOk({ agents: await runGrowthAgents(body.tenant_id, auth) });
        } catch (e) {
          console.error("[agents.orchestrator]", body.tenant_id, e);
          return jsonError("orchestrator_failed", 500);
        }
      },
    },
  },
});
