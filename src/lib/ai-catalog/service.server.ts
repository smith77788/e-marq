/** Database access for the AI storefront. Every call goes through a function that returns public columns only. */
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { catalogRowSchema, toProduct, type CatalogProduct, type Shop } from "./model";

export async function listShops(limit = 50, offset = 0): Promise<Shop[]> {
  return queryShops({ _limit: limit, _offset: offset });
}

/** `shop` is a slug or an id. Null when it does not exist, is not active, or its catalogue is closed. */
export async function getShop(shop: string): Promise<Shop | null> {
  if (!/^[a-z0-9_-]{1,100}$/i.test(shop)) return null;
  return (await queryShops({ _shop: shop }))[0] ?? null;
}

async function queryShops(args: { _shop?: string; _limit?: number; _offset?: number }) {
  const { data, error } = await supabaseAdmin.rpc("list_ai_catalog_shops", args);
  if (error) throw new Error(`list_ai_catalog_shops: ${error.message}`);
  return data.map(
    (s): Shop => ({
      tenantId: s.tenant_id,
      slug: s.slug,
      name: s.brand_name,
      description: s.description,
      productCount: s.product_count,
      orderingEnabled: s.ordering_enabled,
      offersDiscounts: s.offers_discounts,
      paymentMethods: s.payment_methods,
      senderCityRef: s.sender_city_ref,
      senderCityName: s.sender_city_name,
      handlingDays: s.handling_days,
    }),
  );
}

export type CatalogSearch = {
  tenantId?: string;
  query?: string;
  size?: string;
  minPrice?: number;
  maxPrice?: number;
  currency?: string;
  inStockOnly?: boolean;
  productId?: string;
  limit?: number;
  page?: number;
};

const toCents = (value: number | undefined) =>
  value === undefined ? undefined : Math.round(value * 100);

export async function searchCatalog(
  search: CatalogSearch,
): Promise<{ total: number; products: CatalogProduct[] }> {
  const limit = search.limit ?? 20;
  const { data, error } = await supabaseAdmin.rpc("search_ai_catalog", {
    _tenant_id: search.tenantId,
    _query: search.query,
    _size: search.size,
    _min_price_cents: toCents(search.minPrice),
    _max_price_cents: toCents(search.maxPrice),
    _currency: search.currency,
    _in_stock_only: search.inStockOnly ?? true,
    _product_id: search.productId,
    _limit: limit,
    _offset: ((search.page ?? 1) - 1) * limit,
  });
  if (error) throw new Error(`search_ai_catalog: ${error.message}`);
  return {
    total: data[0]?.total_count ?? 0,
    products: data.map((r) => toProduct(catalogRowSchema.parse(r.item))),
  };
}

export type CartItem = { product_id: string; variant_id?: string; quantity: number };

const offerSchema = z.discriminatedUnion("offered", [
  z.object({ offered: z.literal(false) }),
  z.object({
    offered: z.literal(true),
    code: z.string(),
    percent: z.number(),
    expires_at: z.string(),
    discount_cents: z.number(),
    total_cents: z.number(),
  }),
]);

/** Refusals the caller can act on. Any other database error is logged and hidden. */
const REFUSALS: Record<string, string> = {
  invalid_items: "The item list is empty, too long or malformed.",
  invalid_product: "A product does not exist in this shop or is no longer sold.",
  invalid_quantity: "Quantity must be from 1 to 10 for each product.",
  duplicate_product: "Each product may appear once. Place a second order for another size.",
  variant_required: "This product has sizes or options: pass variant_id from get_product.",
  variant_price_differs:
    "This option is priced separately. Send the buyer to the product page to order it.",
  insufficient_stock: "Not enough stock for the requested quantity.",
  invalid_email: "The e-mail address is not valid.",
  invalid_idempotency_key: "Use a new idempotency_key.",
  promo_expired:
    "The discount code has expired or does not fit these items. Ask for a new offer and show the buyer the new total.",
  too_many_unpaid_orders: "There are too many unpaid orders. Pay or cancel the earlier ones first.",
  ordering_unavailable:
    "This shop does not take orders from assistants with this payment method. Use create_cart_link.",
  checkout_not_ready:
    "Direct ordering is temporarily unavailable. Use create_cart_link or the product page.",
  plan_limit_exceeded: "This shop cannot take more orders right now.",
};

export class StoreRefusal extends Error {}

function refuse(operation: string, message: string): never {
  const code = Object.keys(REFUSALS).find((key) => message.startsWith(key));
  if (code) throw new StoreRefusal(REFUSALS[code]);
  throw new Error(`${operation}: ${message}`);
}

export async function createDiscountOffer(tenantId: string, items: CartItem[]) {
  const { data, error } = await supabaseAdmin.rpc("create_ai_discount_offer", {
    _tenant_id: tenantId,
    _items: items.map(({ product_id, quantity }) => ({ product_id, quantity })),
  });
  if (error) refuse("create_ai_discount_offer", error.message);
  return offerSchema.parse(data);
}

const placedSchema = z.object({
  order_id: z.string(),
  access_token: z.string(),
  total_cents: z.number(),
  currency: z.string(),
  repeat: z.boolean(),
});

export async function placeOrder(input: {
  tenantId: string;
  name: string;
  email: string;
  phone: string;
  items: CartItem[];
  paymentMethod: string;
  shipping: Record<string, string>;
  idempotencyKey: string;
  promoCode?: string;
  agentName?: string;
}) {
  const { data, error } = await supabaseAdmin.rpc("place_ai_storefront_order", {
    _tenant_id: input.tenantId,
    _customer_name: input.name,
    _customer_email: input.email,
    _customer_phone: input.phone,
    _items: input.items,
    _payment_method: input.paymentMethod,
    _shipping: input.shipping,
    _idempotency_key: input.idempotencyKey,
    _promo_code: input.promoCode,
    _agent_name: input.agentName,
  });
  if (error) refuse("place_ai_storefront_order", error.message);
  return placedSchema.parse(data);
}

/** Order state without the buyer's name, e-mail or address. */
export async function getOrderStatus(tenantId: string, orderId: string, accessToken: string) {
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("status, total_cents, currency, tracking_number")
    .eq("tenant_id", tenantId)
    .eq("id", orderId)
    .eq("access_token", accessToken)
    .maybeSingle();
  if (error) throw new Error(`orders: ${error.message}`);
  return data;
}
