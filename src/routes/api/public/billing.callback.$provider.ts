/**
 * POST /api/public/billing/callback/{monobank|wayforpay|stripe}
 *
 * Payments for MARQ plans and top-ups (shop orders use /api/public/payments/*).
 * Every message is verified before use; a non-2xx answer makes the provider retry.
 */
import { createFileRoute } from "@tanstack/react-router";
import { applyResult, findPaymentByOrderId } from "@/lib/billing/billing.server";
import type { BillingProvider } from "@/lib/billing/db.server";
import { readWebhook, wayForPaySecret } from "@/lib/billing/providers.server";
import { buildWayForPayAck } from "@/lib/payments/wayforpay.server";

const PROVIDERS: readonly string[] = ["monobank", "wayforpay", "stripe"] satisfies BillingProvider[];
const MAX_BODY = 256 * 1024;

export const Route = createFileRoute("/api/public/billing/callback/$provider")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        if (!PROVIDERS.includes(params.provider)) return new Response("not_found", { status: 404 });
        const provider = params.provider as BillingProvider;
        try {
          const rawBody = await request.text();
          if (rawBody.length > MAX_BODY) return new Response("too_large", { status: 413 });
          const hook = await readWebhook(provider, rawBody, request.headers);
          if (!hook) return new Response("not_verified", { status: 400 });
          if (hook.orderId) {
            const payment = await findPaymentByOrderId(provider, hook.orderId);
            if (!payment) return new Response("payment_not_found", { status: 404 });
            await applyResult(payment, hook.result(payment));
          }
          return provider === "wayforpay" && hook.orderId
            ? Response.json(buildWayForPayAck(wayForPaySecret(), hook.orderId))
            : Response.json({ ok: true });
        } catch (e) {
          console.error(`[billing.callback] ${provider}:`, e instanceof Error ? e.message : e);
          return new Response("error", { status: 500 });
        }
      },
    },
  },
});
