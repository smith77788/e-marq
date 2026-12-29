/** WayForPay returns the browser with a POST; turn it into a normal page view. */
import { createFileRoute } from "@tanstack/react-router";

function back(request: Request): Response {
  const tenant = new URL(request.url).searchParams.get("tenant") ?? "";
  const query = /^[0-9a-f-]{36}$/i.test(tenant)
    ? `?tenant=${tenant}&payment=done`
    : "?payment=done";
  return new Response(null, { status: 303, headers: { Location: `/brand/billing${query}` } });
}

export const Route = createFileRoute("/api/public/billing/return")({
  server: {
    handlers: {
      GET: async ({ request }) => back(request),
      POST: async ({ request }) => back(request),
    },
  },
});
