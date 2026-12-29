/** POST /hooks/billing/renew — hourly cron: settle open payments, charge due renewals. */
import { createFileRoute } from "@tanstack/react-router";
import { isCronToken } from "@/lib/acos/cronAuth";
import { appBaseUrl, runRenewals } from "@/lib/billing/billing.server";
import { originUrl } from "@/lib/http/rateLimit";

export const Route = createFileRoute("/hooks/billing/renew")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!isCronToken(token)) return Response.json({ error: "unauthorized" }, { status: 401 });
        try {
          return Response.json({
            ok: true,
            ...(await runRenewals(appBaseUrl(originUrl(request)))),
          });
        } catch (e) {
          console.error("[billing.renew]", e instanceof Error ? e.message : e);
          return Response.json({ ok: false, error: "renewals_failed" }, { status: 500 });
        }
      },
    },
  },
});
