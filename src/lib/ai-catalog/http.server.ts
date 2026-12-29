/** Request handlers shared by the AI catalogue routes. */
import { z } from "zod";
import { clientIp, createIpRateLimiter } from "@/lib/http/rateLimit";
import { handleMcp } from "./mcp";
import { publicShop, shopLinks, toSchemaOrgCatalog, type Shop } from "./model";
import { getShop, listShops, searchCatalog } from "./service.server";
import { createStoreServer } from "./tools.server";

// Assistants call from a few shared addresses, so this only stops floods.
// The limits that protect a shop (unpaid orders, discount codes) are in the database.
const limiter = createIpRateLimiter({ limit: 600 });

const PUBLIC = { "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" };

export function publicJson(body: unknown, status = 200, type = "application/json"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...PUBLIC,
      "Content-Type": `${type}; charset=utf-8`,
      "Cache-Control": status === 200 ? "public, max-age=30" : "no-store",
    },
  });
}

export function publicText(body: string): Response {
  return new Response(body, {
    headers: {
      ...PUBLIC,
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}

export function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...PUBLIC,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
      "Access-Control-Max-Age": "86400",
    },
  });
}

/** Runs a public handler with the flood limit; internal errors never reach the caller. */
export async function guarded(request: Request, run: () => Promise<Response>): Promise<Response> {
  if (!limiter.check(clientIp(request))) return publicJson({ error: "rate_limited" }, 429);
  try {
    return await run();
  } catch (error) {
    console.error("[ai-catalog]", error instanceof Error ? error.message : error);
    return publicJson({ error: "temporarily_unavailable" }, 503);
  }
}

const price = z.coerce.number().min(0).max(10_000_000).optional();
const querySchema = z.object({
  q: z.string().max(200).optional(),
  size: z.string().max(40).optional(),
  min_price: price,
  max_price: price,
  currency: z.string().length(3).optional(),
  in_stock: z.enum(["true", "false"]).default("true"),
  page: z.coerce.number().int().min(1).max(500).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  format: z.enum(["json", "schema.org"]).default("json"),
});

/** GET /api/ai-catalog and /api/ai-catalog/<shop>. */
export async function serveCatalog(request: Request, shopId: string | null): Promise<Response> {
  const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) {
    return publicJson({ error: "invalid_query", details: parsed.error.flatten().fieldErrors }, 400);
  }
  const q = parsed.data;
  let shop: Shop | null = null;
  if (shopId !== null) {
    shop = await getShop(shopId);
    if (!shop) return publicJson({ error: "shop_not_found" }, 404);
  }
  const { total, products } = await searchCatalog({
    tenantId: shop?.tenantId,
    query: q.q,
    size: q.size,
    minPrice: q.min_price,
    maxPrice: q.max_price,
    currency: q.currency,
    inStockOnly: q.in_stock === "true",
    page: q.page,
    limit: q.limit,
  });
  if (shop && q.format === "schema.org") {
    return publicJson(toSchemaOrgCatalog(shop, products, total), 200, "application/ld+json");
  }
  return publicJson({
    generated_at: new Date().toISOString(),
    ...(shop
      ? { shop: publicShop(shop) }
      : {
          shops: (await listShops(200)).map((s) => ({
            slug: s.slug,
            name: s.name,
            links: shopLinks(s.slug),
          })),
        }),
    total,
    page: q.page,
    limit: q.limit,
    products,
  });
}

/** POST /api/ai-catalog/mcp and /api/ai-catalog/<shop>/mcp. */
export async function serveMcp(request: Request, shopId: string | null): Promise<Response> {
  let shop: Shop | null = null;
  if (shopId !== null) {
    shop = await getShop(shopId);
    if (!shop) return publicJson({ error: "shop_not_found" }, 404);
  }
  const agent = (request.headers.get("user-agent") ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 80);
  return handleMcp(request, createStoreServer(shop, agent));
}

/** This server never opens a stream on its own, which the protocol expresses as 405 for GET. */
export function methodNotAllowed(): Response {
  return new Response(null, { status: 405, headers: { ...PUBLIC, Allow: "POST, OPTIONS" } });
}
