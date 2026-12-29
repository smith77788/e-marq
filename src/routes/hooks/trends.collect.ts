/**
 * Щоденний збір зовнішніх сигналів попиту для Trend Sniper.
 * Авторизація: лише CRON_SECRET. Викликається з agents/cron-all.
 */
import { createFileRoute } from "@tanstack/react-router";
import { jsonError, jsonOk } from "@/lib/acos/agentRuntime";
import { isCronToken } from "@/lib/acos/cronAuth";
import { loadFanoutTenantIds } from "@/lib/acos/fanoutTenants";
import { collectObservations, matchNewProducts } from "@/lib/trends/collect.server";

/** Половина часу на нові товари, решта на перегляди тем. */
const MATCH_BUDGET_MS = 25_000;
const TOTAL_BUDGET_MS = 50_000;

export const Route = createFileRoute("/hooks/trends/collect")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        if (!isCronToken(token)) return jsonError("Unauthorized", 401);

        const started = Date.now();
        const matching = { matched: 0, unmatched: 0 };
        const problems: string[] = [];
        try {
          for (const tenantId of await loadFanoutTenantIds(500)) {
            if (Date.now() > started + MATCH_BUDGET_MS) break;
            try {
              const r = await matchNewProducts(tenantId, started + MATCH_BUDGET_MS);
              matching.matched += r.matched;
              matching.unmatched += r.unmatched;
              if (r.skipped) problems.push(`${tenantId}: ${r.skipped}`);
            } catch (e) {
              // Збій одного магазину не зупиняє решту.
              problems.push(`${tenantId}: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
          const observations = await collectObservations(started + TOTAL_BUDGET_MS);
          return jsonOk({ matching, observations, problems: problems.slice(0, 20) });
        } catch (e) {
          return jsonError("Trend collection failed", 500, {
            details: e instanceof Error ? e.message : String(e),
          });
        }
      },
    },
  },
});
