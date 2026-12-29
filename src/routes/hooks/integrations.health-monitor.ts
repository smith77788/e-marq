/**
 * POST /hooks/integrations/health-monitor
 *
 * Воркер ШІ-чергового. pg_cron викликає його кожні 10 хвилин; кожна активна
 * інтеграція перевіряється раз на годину. Авторизація: cron-токен.
 */
import { createFileRoute } from "@tanstack/react-router";
import { jsonError, jsonOk } from "@/lib/acos/agentRuntime";
import { isCronToken } from "@/lib/acos/cronAuth";
import { runIntegrationHealthCycle } from "@/lib/integrations/health/monitor.server";

export const Route = createFileRoute("/hooks/integrations/health-monitor")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = (request.headers.get("authorization") ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
        if (!isCronToken(token)) return jsonError("Unauthorized", 401);
        try {
          const summary = await runIntegrationHealthCycle();
          // Усі перевірки впали — це збій воркера, cron має побачити помилку.
          if (summary.due > 0 && summary.checked === 0) {
            console.error("[integration-health] all checks failed", summary.errors[0]);
            return jsonError("all_checks_failed", 500);
          }
          return jsonOk({ summary });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error("[integration-health] cycle failed:", message);
          return jsonError("cycle_failed", 500);
        }
      },
    },
  },
});
