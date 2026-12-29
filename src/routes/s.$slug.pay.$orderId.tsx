/**
 * /s/<slug>/pay/<order>?tok=<token> — payment for an existing unpaid order.
 * An order placed by an AI assistant starts here, because its buyer has not seen the checkout.
 */
import { useState } from "react";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { Loader2, Lock } from "lucide-react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { startGatewayPayment } from "@/lib/payments/client";
import { formatPrice } from "@/lib/storefront/agentCart";

const orderSchema = z.object({
  order: z.object({
    id: z.string(),
    status: z.string(),
    payment_method: z.string(),
    total_cents: z.number(),
    currency: z.string(),
  }),
  items: z.array(
    z.object({
      id: z.string(),
      product_name: z.string(),
      quantity: z.number(),
      unit_price_cents: z.number(),
    }),
  ),
  tenant: z.object({ slug: z.string(), name: z.string() }),
});

const gatewaySchema = z.enum(["liqpay", "wayforpay", "monobank"]);

export const Route = createFileRoute("/s/$slug/pay/$orderId")({
  validateSearch: (s: Record<string, unknown>): { tok?: string } => ({
    tok: typeof s.tok === "string" ? s.tok : undefined,
  }),
  loaderDeps: ({ search }) => ({ tok: search.tok }),
  loader: async ({ params, deps }) => {
    if (!z.string().uuid().safeParse(deps.tok).success || !deps.tok) throw notFound();
    const { data, error } = await supabase.rpc("get_public_order_v2", {
      _order_id: params.orderId,
      _access_token: deps.tok,
    });
    if (error) throw error;
    const parsed = orderSchema.safeParse(data);
    if (!parsed.success || parsed.data.tenant.slug !== params.slug) throw notFound();
    return parsed.data;
  },
  head: () => ({
    meta: [{ title: "Оплата замовлення" }, { name: "robots", content: "noindex" }],
  }),
  notFoundComponent: () => (
    <p className="px-4 py-16 text-center text-sm text-muted-foreground">Замовлення не знайдено.</p>
  ),
  component: PayPage,
});

function PayPage() {
  const { slug, orderId } = Route.useParams();
  const { tok = "" } = Route.useSearch();
  const { order, items } = Route.useLoaderData();
  const [starting, setStarting] = useState(false);
  const [failed, setFailed] = useState(false);
  const gateway = gatewaySchema.safeParse(order.payment_method);
  const payable = order.status === "pending" && gateway.success;
  const subtotal = items.reduce((sum, i) => sum + i.unit_price_cents * i.quantity, 0);

  async function pay() {
    if (!gateway.success) return;
    setStarting(true);
    setFailed(false);
    try {
      await startGatewayPayment(gateway.data, orderId, tok);
    } catch (error) {
      console.error("[pay]", error);
      setFailed(true);
      setStarting(false);
    }
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-8">
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">Замовлення #{order.id.slice(0, 8)}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="space-y-2 text-sm">
            {items.map((i) => (
              <li key={i.id} className="flex justify-between gap-3">
                <span className="text-foreground">
                  {i.product_name} × {i.quantity}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {formatPrice(i.unit_price_cents * i.quantity, order.currency)}
                </span>
              </li>
            ))}
            {subtotal > order.total_cents && (
              <li className="flex justify-between gap-3 text-primary">
                <span>Знижка</span>
                <span>−{formatPrice(subtotal - order.total_cents, order.currency)}</span>
              </li>
            )}
          </ul>
          <div className="flex justify-between border-t pt-4 text-lg font-semibold text-foreground">
            <span>До сплати</span>
            <span>{formatPrice(order.total_cents, order.currency)}</span>
          </div>
          {payable ? (
            <Button className="w-full" size="lg" onClick={() => void pay()} disabled={starting}>
              {starting ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Lock className="mr-2 h-4 w-4" />
              )}
              Оплатити
            </Button>
          ) : (
            <Button asChild className="w-full" variant="outline">
              <Link to="/s/$slug/orders/$orderId" params={{ slug, orderId }} search={{ tok }}>
                Переглянути замовлення
              </Link>
            </Button>
          )}
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              Не вдалося відкрити оплату. Замовлення збережено, спробуйте ще раз за хвилину.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
