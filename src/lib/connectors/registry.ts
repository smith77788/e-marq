import { HoroshopAdapter } from "./adapters/horoshop";
import { KeyCrmAdapter } from "./adapters/keycrm";
import { SalesDriveAdapter } from "./adapters/salesdrive";
import { ShopifyAdapter } from "./adapters/shopify";
import { WooCommerceAdapter } from "./adapters/woocommerce";
import { ConnectorError } from "./errors";
import type { AdapterContext, ConnectorActionKind, EcommerceAdapter } from "./types";

type AdapterClass = new (ctx: AdapterContext) => EcommerceAdapter;

/** Нова платформа — це один файл адаптера і один рядок тут. */
export const ADAPTERS = {
  shopify: ShopifyAdapter,
  woocommerce: WooCommerceAdapter,
  horoshop: HoroshopAdapter,
  keycrm: KeyCrmAdapter,
  salesdrive: SalesDriveAdapter,
} as const satisfies Record<string, AdapterClass>;

export type AdapterProvider = keyof typeof ADAPTERS;

export function isAdapterProvider(provider: string): provider is AdapterProvider {
  return Object.hasOwn(ADAPTERS, provider);
}

/** Що яка платформа вміє. Доступно без ключів, тож придатне і для інтерфейсу. */
export const ACTION_SUPPORT: Record<AdapterProvider, readonly ConnectorActionKind[]> = {
  shopify: ["create_promo_code", "update_prices", "update_customer_tags"],
  woocommerce: ["create_promo_code", "update_prices"],
  horoshop: ["grant_personal_discount", "update_prices", "create_bundle"],
  keycrm: ["create_crm_task", "update_customer_tags", "start_funnel"],
  salesdrive: ["create_crm_task", "start_funnel"],
};

export function providersSupporting(kind: ConnectorActionKind): AdapterProvider[] {
  return (Object.keys(ACTION_SUPPORT) as AdapterProvider[]).filter((p) =>
    ACTION_SUPPORT[p].includes(kind),
  );
}

export function createAdapter(provider: string, ctx: AdapterContext): EcommerceAdapter {
  if (!isAdapterProvider(provider)) {
    throw new ConnectorError("unsupported", `Немає адаптера для «${provider}».`);
  }
  return new ADAPTERS[provider](ctx);
}
