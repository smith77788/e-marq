/**
 * Підказка (ai_insights) → пропозиція. Підказка каже лише ЩО перевірити: суми, знижку
 * й кількість рахує агент за свіжими даними, тож застаріла підказка нічого не запустить.
 */
import type { AgentAnalysisFocus, GrowthAgent } from "./core/agent";
import { aovBoosterAgent } from "./growth/aovBooster";
import { inventoryGuardAgent } from "./growth/inventoryGuard";
import { retentionAgent } from "./growth/retention";

const AGENT_FOR_INSIGHT: Record<string, GrowthAgent> = {
  churn_risk: retentionAgent,
  high_value_churn_risk: retentionAgent,
  stockout_predicted: inventoryGuardAgent,
  restock_alert_urgent: inventoryGuardAgent,
  inventory_forecast_warn: inventoryGuardAgent,
  bundle_opportunity: aovBoosterAgent,
};

export const isProposalInsight = (insightType: string) =>
  Object.prototype.hasOwnProperty.call(AGENT_FOR_INSIGHT, insightType);

export type InsightTarget = {
  agent: GrowthAgent;
  focus: AgentAnalysisFocus;
  /** Старі підказки знають клієнта лише за поштою: id треба знайти в базі. */
  customerEmail: string | null;
};

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** null — підказка не вказує, на що саме вона дивиться. */
export function insightTarget(
  insightType: string,
  metrics: Record<string, unknown>,
): InsightTarget | null {
  if (!isProposalInsight(insightType)) return null;
  const agent = AGENT_FOR_INSIGHT[insightType];
  if (agent.type === "retention") {
    const customerId = str(metrics.customer_id);
    const customerEmail = customerId ? null : str(metrics.email);
    if (!customerId && !customerEmail) return null;
    return { agent, focus: { customerIds: customerId ? [customerId] : [] }, customerEmail };
  }
  const productIds = (
    agent.type === "aov_booster"
      ? [str(metrics.product_a_id), str(metrics.product_b_id)]
      : [str(metrics.product_id)]
  ).filter((id): id is string => id !== null);
  if (productIds.length !== (agent.type === "aov_booster" ? 2 : 1)) return null;
  return { agent, focus: { productIds }, customerEmail: null };
}
