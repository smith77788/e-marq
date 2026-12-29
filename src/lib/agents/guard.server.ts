/**
 * Перевірка пропозиції за живими даними магазину: товари й клієнти існують і належать
 * йому, ціни не змінилися, знижка не опускає ціну нижче собівартості з мінімальною маржею.
 * Ту саму перевірку база повторює під час виконання, в одній транзакції з дією.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { ExecutionPayload } from "./core/contracts";
import { proposalErrorText } from "./proposalErrors";

/** Порожній список — усе гаразд. */
export async function checkPayload(tenantId: string, payload: ExecutionPayload): Promise<string[]> {
  const { data, error } = await supabaseAdmin.rpc("check_agent_payload", {
    _tenant_id: tenantId,
    _payload: payload,
  });
  if (error) throw new Error(`check_agent_payload: ${error.message}`);
  return data.map(proposalErrorText);
}
