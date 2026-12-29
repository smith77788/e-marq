/**
 * /s/<slug>/agent-cart?items=<id>:<qty>,...&promo=CODE
 * Cart prepared by the buyer's AI assistant. Nothing changes until the buyer confirms it here.
 */
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Bot, Package, Tag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  formatPrice,
  parseAgentItems,
  parsePromo,
  savePendingPromo,
} from "@/lib/storefront/agentCart";
import { useStorefrontCart } from "@/lib/storefront/cartContext";
import { loadStorefrontShell } from "@/lib/storefront/loaders";

type Search = { items?: string; promo?: string };

export const Route = createFileRoute("/s/$slug/agent-cart")({
  validateSearch: (s: Record<string, unknown>): Search => ({
    items: typeof s.items === "string" ? s.items : undefined,
    promo: typeof s.promo === "string" ? s.promo : undefined,
  }),
  loader: ({ params }) => loadStorefrontShell(params.slug),
  head: () => ({
    meta: [{ title: "Кошик від ШІ-помічника" }, { name: "robots", content: "noindex" }],
  }),
  component: AgentCartPage,
});

function AgentCartPage() {
  const { slug } = Route.useParams();
  const search = Route.useSearch();
  const { products, tenant } = Route.useLoaderData();
  const navigate = useNavigate();
  const cart = useStorefrontCart();

  const promo = parsePromo(search.promo);
  const requested = parseAgentItems(search.items);
  const lines = requested.flatMap((item) => {
    const product = products.find((p) => p.id === item.productId);
    // The cart cannot hold a size, so such products are chosen on their own page.
    return product && !product.has_variants && product.stock > 0
      ? [{ product, quantity: Math.min(item.quantity, product.stock) }]
      : [];
  });
  const changed =
    lines.length < requested.length ||
    lines.some(
      (l) => l.quantity < (requested.find((r) => r.productId === l.product.id)?.quantity ?? 0),
    );
  const totalCents = lines.reduce((sum, l) => sum + l.product.price_cents * l.quantity, 0);

  function accept() {
    for (const { product, quantity } of lines) {
      const current = cart.cart[product.id]?.quantity ?? 0;
      if (current === 0) cart.addToCart(product, quantity);
      else if (current !== quantity) cart.updateQty(product.id, quantity - current);
    }
    if (promo) savePendingPromo(tenant.id, promo);
    void navigate({ to: "/s/$slug/checkout", params: { slug } });
  }

  if (lines.length === 0) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <Package className="mx-auto h-10 w-10 text-muted-foreground" />
        <h1 className="mt-4 text-xl font-semibold text-foreground">Цих товарів зараз немає</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Вони закінчилися, зняті з продажу або потребують вибору розміру.
        </p>
        <Button asChild className="mt-6">
          <Link to="/s/$slug" params={{ slug }}>
            Перейти до каталогу
          </Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-8">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-xl">
            <Bot className="h-5 w-5 text-primary" />
            Ваш помічник зібрав кошик
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            Перевірте товари. Доставку й оплату оберете на наступному кроці.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="divide-y">
            {lines.map(({ product, quantity }) => (
              <li key={product.id} className="flex items-center gap-3 py-3">
                {product.image_url ? (
                  <img
                    src={product.image_url}
                    alt=""
                    className="h-14 w-14 shrink-0 rounded-md object-cover"
                  />
                ) : (
                  <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-md bg-muted">
                    <Package className="h-5 w-5 text-muted-foreground" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">{product.name}</p>
                  <p className="text-xs text-muted-foreground">Кількість: {quantity}</p>
                </div>
                <span className="shrink-0 text-sm font-medium text-foreground">
                  {formatPrice(product.price_cents * quantity, product.currency)}
                </span>
              </li>
            ))}
          </ul>
          {changed && (
            <p className="text-sm text-muted-foreground">
              Частини товарів немає в потрібній кількості, тому кошик менший, ніж запитував
              помічник.
            </p>
          )}
          {promo && (
            <p className="flex items-center gap-2 rounded-md bg-primary/5 p-3 text-sm text-foreground">
              <Tag className="h-4 w-4 shrink-0 text-primary" />
              <span>
                Код на знижку <span className="font-mono font-medium">{promo}</span> підставимо під
                час оформлення.
              </span>
            </p>
          )}
          <div className="flex justify-between border-t pt-4 font-semibold text-foreground">
            <span>Разом до знижки</span>
            <span>{formatPrice(totalCents, lines[0].product.currency)}</span>
          </div>
          <Button className="w-full" size="lg" onClick={accept}>
            Оформити замовлення
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
