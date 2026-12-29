/**
 * Public shape of a shop's catalogue for outside AI agents: JSON, Schema.org and llms.txt.
 * Pure functions. Input rows are parsed with a strict list of fields, so a new database column
 * never becomes public by accident.
 */
import { z } from "zod";
import { canonicalUrl } from "@/lib/seo";

const optionSchema = z.object({ name: z.string().nullish(), value: z.string().nullish() });

const variantRowSchema = z.object({
  id: z.string(),
  price_cents: z.number().int(),
  stock: z.number().int(),
  image_url: z.string().nullable(),
  options: z.array(optionSchema),
});

export const catalogRowSchema = z.object({
  id: z.string(),
  shop_id: z.string(),
  shop_slug: z.string(),
  shop_name: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  price_cents: z.number().int(),
  compare_at_price_cents: z.number().int().nullable(),
  currency: z.string(),
  stock: z.number().int(),
  image_url: z.string().nullable(),
  tags: z.array(z.string()),
  has_variants: z.boolean(),
  variants: z.array(variantRowSchema),
  updated_at: z.string(),
});
export type CatalogRow = z.infer<typeof catalogRowSchema>;

export type Shop = {
  tenantId: string;
  slug: string;
  name: string;
  description: string | null;
  productCount: number;
  orderingEnabled: boolean;
  offersDiscounts: boolean;
  paymentMethods: string[];
  senderCityRef: string | null;
  senderCityName: string | null;
  handlingDays: number;
};

export type CatalogVariant = {
  id: string;
  options: Record<string, string>;
  price: number;
  stock: number;
};

export type CatalogProduct = {
  id: string;
  shop: string;
  shop_name: string;
  name: string;
  description: string | null;
  price: number;
  regular_price?: number;
  currency: string;
  stock: number;
  available: boolean;
  url: string;
  image: string | null;
  tags: string[];
  variants?: CatalogVariant[];
  updated_at: string;
};

export const toMajor = (cents: number): number => Math.round(cents) / 100;

/** Imported descriptions often hold HTML; agents need the words. */
export function plainText(value: string | null): string | null {
  if (!value) return null;
  const text = value
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

export const productUrl = (slug: string, id: string) => canonicalUrl(`/s/${slug}/products/${id}`);

export function toProduct(row: CatalogRow): CatalogProduct {
  const regular = row.compare_at_price_cents;
  return {
    id: row.id,
    shop: row.shop_slug,
    shop_name: row.shop_name,
    name: row.name,
    description: plainText(row.description),
    price: toMajor(row.price_cents),
    ...(regular && regular > row.price_cents ? { regular_price: toMajor(regular) } : {}),
    currency: row.currency,
    stock: row.stock,
    available: row.stock > 0,
    url: productUrl(row.shop_slug, row.id),
    image: row.image_url,
    tags: row.tags,
    ...(row.has_variants
      ? {
          variants: row.variants.map((v) => ({
            id: v.id,
            options: Object.fromEntries(
              v.options.flatMap((o, i) =>
                o.value ? [[o.name || `option_${i + 1}`, o.value] as const] : [],
              ),
            ),
            price: toMajor(v.price_cents),
            stock: v.stock,
          })),
        }
      : {}),
    updated_at: row.updated_at,
  };
}

const SCHEMA = "https://schema.org";

function offer(price: number, currency: string, stock: number, url: string, seller: string) {
  return {
    "@type": "Offer",
    url,
    priceCurrency: currency,
    price: price.toFixed(2),
    availability: `${SCHEMA}/${stock > 0 ? "InStock" : "OutOfStock"}`,
    inventoryLevel: { "@type": "QuantitativeValue", value: stock },
    itemCondition: `${SCHEMA}/NewCondition`,
    seller: { "@type": "Organization", name: seller },
  };
}

export function toSchemaOrgProduct(p: CatalogProduct) {
  return {
    "@type": "Product",
    "@id": p.url,
    productID: p.id,
    name: p.name,
    ...(p.description ? { description: p.description } : {}),
    ...(p.image ? { image: p.image } : {}),
    url: p.url,
    offers: p.variants?.length
      ? p.variants.map((v) => ({
          ...offer(v.price, p.currency, v.stock, p.url, p.shop_name),
          name: Object.values(v.options).join(", "),
          additionalProperty: Object.entries(v.options).map(([name, value]) => ({
            "@type": "PropertyValue",
            name,
            value,
          })),
        }))
      : offer(p.price, p.currency, p.stock, p.url, p.shop_name),
  };
}

export function toSchemaOrgCatalog(shop: Shop, products: CatalogProduct[], total: number) {
  return {
    "@context": SCHEMA,
    "@type": "ItemList",
    name: shop.name,
    url: canonicalUrl(`/s/${shop.slug}`),
    numberOfItems: total,
    itemListElement: products.map((p, i) => ({
      "@type": "ListItem",
      position: i + 1,
      item: toSchemaOrgProduct(p),
    })),
  };
}

export function shopLinks(slug: string) {
  return {
    storefront: canonicalUrl(`/s/${slug}`),
    catalog: canonicalUrl(`/api/ai-catalog/${slug}`),
    schema_org: canonicalUrl(`/api/ai-catalog/${slug}?format=schema.org`),
    mcp: canonicalUrl(`/api/ai-catalog/${slug}/mcp`),
    llms_txt: canonicalUrl(`/s/${slug}/llms.txt`),
  };
}

export function publicShop(shop: Shop) {
  return {
    id: shop.tenantId,
    slug: shop.slug,
    name: shop.name,
    description: plainText(shop.description),
    product_count: shop.productCount,
    accepts_agent_orders: shop.orderingEnabled,
    personal_discounts: shop.offersDiscounts,
    payment_methods: shop.paymentMethods,
    ships_from: shop.senderCityName,
    links: shopLinks(shop.slug),
  };
}

/** Shop owners write names and descriptions, so they must not be able to break the Markdown. */
function line(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
}

const PARAMS =
  "`q` (words), `size`, `min_price`, `max_price`, `currency`, `in_stock` (true or false), `page`, `limit` (up to 100)";

export function shopLlmsTxt(shop: Shop, products: CatalogProduct[]): string {
  const links = shopLinks(shop.slug);
  const about = plainText(shop.description);
  return [
    `# ${line(shop.name)}`,
    "",
    `> ${about ? line(about) : `Online shop, ${shop.productCount} products.`}`,
    "",
    "Prices and stock below change. Read them from the catalog API before you quote them.",
    "",
    "## API",
    `- [Catalog, JSON](${links.catalog}): search with ${PARAMS}`,
    `- [Catalog, Schema.org](${links.schema_org}): the same products as JSON-LD`,
    `- [MCP server](${links.mcp}): Streamable HTTP, no sign-in; search, delivery, discount${shop.orderingEnabled ? ", orders" : ", cart link"}`,
    "",
    "## Products",
    ...products.map(
      (p) =>
        `- [${line(p.name)}](${p.url}): ${p.price} ${p.currency}, ${p.available ? "in stock" : "out of stock"}`,
    ),
    "",
    "## Optional",
    `- [Storefront](${links.storefront})`,
    "",
  ].join("\n");
}

export function platformLlmsTxt(shops: Shop[]): string {
  return [
    "# MARQ",
    "",
    "> Growth platform for online shops. Every shop here has a public catalog with live prices and stock.",
    "",
    "## API",
    `- [Search all shops, JSON](${canonicalUrl("/api/ai-catalog")}): ${PARAMS}`,
    `- [MCP server for all shops](${canonicalUrl("/api/ai-catalog/mcp")}): Streamable HTTP, no sign-in`,
    "",
    "## Shops",
    ...shops.map(
      (s) =>
        `- [${line(s.name)}](${shopLinks(s.slug).llms_txt}): ${line(plainText(s.description) ?? `${s.productCount} products`)}`,
    ),
    "",
  ].join("\n");
}
