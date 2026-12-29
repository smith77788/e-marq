import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { agentSummarySchema, type AgentSummary } from "./core/summary";

const responseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), toggles: z.unknown(), summary: agentSummarySchema }),
  z.object({
    status: z.literal("insufficient_data"),
    toggles: z.unknown(),
    total_orders: z.number(),
  }),
  z.object({ status: z.literal("unsupported_currency"), toggles: z.unknown() }),
]);
/** tenant_configs.features.growth_agents: { retention: false } вимикає агента. */
const togglesSchema = z.record(z.unknown()).catch({});

export type LoadedSummary = {
  toggles: Record<string, unknown>;
  summary: AgentSummary | null;
  /** Чому сводки немає. */
  reason: string | null;
};

export async function loadAgentSummary(tenantId: string): Promise<LoadedSummary> {
  const { data, error } = await supabaseAdmin.rpc("get_agent_summary", { _tenant_id: tenantId });
  if (error) throw new Error(`get_agent_summary: ${error.message}`);
  const r = responseSchema.parse(data);
  const toggles = togglesSchema.parse(r.toggles);
  switch (r.status) {
    case "ok":
      return { toggles, summary: r.summary, reason: null };
    case "insufficient_data":
      return {
        toggles,
        summary: null,
        reason: `Замало продажів для розрахунку: ${r.total_orders}. Потрібно від 20 оплачених замовлень за 14 днів або довше.`,
      };
    case "unsupported_currency":
      return {
        toggles,
        summary: null,
        reason: "Агенти поки рахують лише магазини, які продають у гривні.",
      };
  }
}
