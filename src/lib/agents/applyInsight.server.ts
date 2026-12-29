/**
 * «Застосувати» на підказці: свіжий розрахунок → пропозиція → те саме «Так», що й на картці.
 * Тож кожна дія з підказки має запис у журналі та кнопку «Відкотити».
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database, Json } from "@/integrations/supabase/types";
import { failure, performProposalAction, type ProposalActionResult } from "./execute.server";
import { insightTarget } from "./insights";
import { analyzeOne, saveProposal } from "./run.server";

type Failure = Extract<ProposalActionResult, { ok: false }>;
export type ApplyInsightResult = (ProposalActionResult & { proposal_id: string }) | Failure;

export async function applyInsight(
  user: SupabaseClient<Database>,
  insightId: string,
): Promise<ApplyInsightResult> {
  // Читаємо від імені користувача: чужу підказку RLS не покаже.
  const { data: insight, error } = await user
    .from("ai_insights")
    .select("tenant_id")
    .eq("id", insightId)
    .maybeSingle();
  if (error) throw error;
  if (!insight) return failure("insight_not_found");
  const { data: isAdmin, error: adminError } = await user.rpc("is_tenant_admin", {
    _tenant_id: insight.tenant_id,
  });
  if (adminError) throw adminError;
  if (!isAdmin) return failure("forbidden");

  const proposed = await proposeFromInsight(insight.tenant_id, insightId);
  if (!proposed.ok) return proposed;
  const result = await performProposalAction(user, {
    action: "approve",
    proposal_id: proposed.proposalId,
  });
  if (result.ok) await markInsightApplied(insight.tenant_id, insightId);
  return { ...result, proposal_id: proposed.proposalId };
}

/** Створює або знаходить відкриту пропозицію. Нічого не виконує. */
export async function proposeFromInsight(
  tenantId: string,
  insightId: string,
): Promise<{ ok: true; proposalId: string } | Failure> {
  const { data: insight, error } = await supabaseAdmin
    .from("ai_insights")
    .select("id, insight_type, metrics, status")
    .eq("id", insightId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw error;
  if (!insight) return failure("insight_not_found");
  if (insight.status === "applied") return failure("already_processed");
  const target = insightTarget(insight.insight_type, asRecord(insight.metrics));
  if (!target) return failure("insight_outdated");

  if (target.customerEmail) {
    const { data: customers, error: e } = await supabaseAdmin
      .from("customers")
      .select("id")
      .eq("tenant_id", tenantId)
      .ilike("email", target.customerEmail.replace(/[\\%_]/g, "\\$&"))
      .limit(1);
    if (e) throw e;
    if (customers.length === 0) return failure("insight_outdated");
    target.focus.customerIds = [customers[0].id];
  }

  const found = await analyzeOne(tenantId, target.agent, target.focus);
  if ("rejected" in found) {
    return { ok: false, code: "insight_outdated", details: found.rejected.slice(0, 3) };
  }
  const created = await saveProposal(tenantId, found.draft, {
    ...found.facts,
    insight_id: insight.id,
  });
  if (created) return { ok: true, proposalId: created };

  // Така сама картка вже чекає рішення: вирішуємо її, а не створюємо другу.
  const { data: open, error: openError } = await supabaseAdmin
    .from("agent_proposals")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("dedup_key", found.draft.dedup_key)
    .eq("status", "PENDING")
    .maybeSingle();
  if (openError) throw openError;
  return open ? { ok: true, proposalId: open.id } : failure("already_processed");
}

export async function markInsightApplied(tenantId: string, insightId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("ai_insights")
    .update({ status: "applied" })
    .eq("id", insightId)
    .eq("tenant_id", tenantId);
  // Дію вже виконано й записано в журнал: помилка тут не робить її невдалою.
  if (error) console.error("[applyInsight] status", insightId, error);
}

const asRecord = (v: Json): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v : {};
