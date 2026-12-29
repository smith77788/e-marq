/**
 * Лічильник відхилених вебхуків.
 *
 * Endpoint публічний, тому не пишемо рядок на кожен запит: RPC збільшує
 * лічильник у погодинному кошику, і зловмисник не може роздути таблицю.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { redactSecrets, type WebhookCode } from "./errors";

/** Ніколи не кидає: збій обліку не повинен зламати прийом вебхука. */
export async function recordWebhookError(input: {
  tenantId: string;
  integrationId: string;
  code: WebhookCode;
  message: string;
}): Promise<void> {
  try {
    const { error } = await supabaseAdmin.rpc("record_integration_error", {
      _tenant_id: input.tenantId,
      _integration_id: input.integrationId,
      _code: input.code,
      _message: redactSecrets(input.message),
    });
    if (error) console.error("[integration-health] record failed:", error.message);
  } catch (err) {
    console.error("[integration-health] record failed:", err instanceof Error ? err.message : err);
  }
}

type Entity = "products" | "customers" | "orders";

/** Поля, без яких рядок неможливо зберегти. Групи: досить одного поля з кожної. */
const SHOPIFY_REQUIRED: Record<Entity, string[][]> = {
  products: [["title"]],
  customers: [["id"]],
  orders: [["id"], ["total_price"]],
};
const GENERIC_REQUIRED: Record<Entity, string[][]> = {
  products: [["name"]],
  customers: [["name"]],
  orders: [
    ["customer_name", "name"],
    ["total_cents", "total", "amount"],
  ],
};

/** Повертає назви відсутніх полів. Перевіряє лише наявність ключа, не значення. */
export function missingWebhookFields(
  kind: "shopify" | "generic",
  entity: Entity,
  payload: Record<string, unknown>,
  mapping?: Record<string, string>,
): string[] {
  const required = (kind === "shopify" ? SHOPIFY_REQUIRED : GENERIC_REQUIRED)[entity];
  return required
    .filter((group) => !group.some((field) => (mapping?.[field] ?? field) in payload))
    .map((group) => group.join("/"));
}
