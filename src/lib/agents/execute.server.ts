/**
 * «Так», «Ні» та «Відкотити» на сервері.
 *
 * Рішення записується з JWT власника (база не приймає його ні від кого іншого),
 * виконання — від service_role. Обидва кроки ідемпотентні: повторний клік або обрив
 * звʼязку не виконає дію двічі, а незавершену можна довести до кінця тим самим запитом.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/types";
import { executionPayloadSchema } from "./core/contracts";
import { checkBeforeExecution } from "./guard.server";

export const proposalActionRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), proposal_id: z.string().uuid() }).strict(),
  z
    .object({
      action: z.literal("reject"),
      proposal_id: z.string().uuid(),
      reason: z.string().trim().max(1000).optional(),
    })
    .strict(),
  z.object({ action: z.literal("rollback"), proposal_id: z.string().uuid() }).strict(),
]);
export const applyInsightRequestSchema = z
  .object({ action: z.literal("apply_insight"), insight_id: z.string().uuid() })
  .strict();
export type ProposalActionRequest = z.infer<typeof proposalActionRequestSchema>;

const executionStateSchema = z.object({
  state: z.enum(["succeeded", "failed", "awaiting_store", "not_claimable"]),
  error: z.string().optional(),
  result: z.record(z.unknown()).optional(),
});
const rollbackStateSchema = z.object({
  state: z.enum(["rolled_back", "failed", "not_claimable"]),
  error: z.string().optional(),
  messages_cancelled: z.number().optional(),
  messages_already_sent: z.number().optional(),
});

export type ProposalActionResult =
  | { ok: true; outcome: "executed"; result: Record<string, unknown> }
  | { ok: true; outcome: "rejected" }
  | { ok: true; outcome: "rolled_back"; messagesCancelled: number; messagesAlreadySent: number }
  | { ok: false; code: string; details?: string[] };

type UserClient = SupabaseClient<Database>;
export type ExecutionOutcome = Extract<ProposalActionResult, { outcome: "executed" } | { ok: false }>;

export async function performProposalAction(
  user: UserClient,
  request: ProposalActionRequest,
): Promise<ProposalActionResult> {
  const { data: proposal, error } = await user
    .from("agent_proposals")
    .select("id, tenant_id, status, execution_status")
    .eq("id", request.proposal_id)
    .maybeSingle();
  if (error) throw error;
  if (!proposal) return failure("proposal_not_found");
  // RLS дозволяє читати всім учасникам, а вирішують лише власник і адміністратор.
  const { data: isAdmin, error: adminError } = await user.rpc("is_tenant_admin", {
    _tenant_id: proposal.tenant_id,
  });
  if (adminError) throw adminError;
  if (!isAdmin) return failure("forbidden");

  switch (request.action) {
    case "reject": {
      const { error: e } = await user.rpc("review_agent_proposal", {
        _proposal_id: proposal.id,
        _approve: false,
        _reason: request.reason,
      });
      return e ? failure(e.message) : { ok: true, outcome: "rejected" };
    }

    case "approve": {
      // APPROVED/NOT_STARTED — сервер упав між рішенням і виконанням: продовжуємо.
      if (proposal.status !== "APPROVED" || proposal.execution_status !== "NOT_STARTED") {
        const blocked = await preflight(proposal.id);
        if (blocked) return blocked;
        const { error: e } = await user.rpc("review_agent_proposal", {
          _proposal_id: proposal.id,
          _approve: true,
        });
        if (e) return failure(e.message);
      }
      return executeApprovedProposal(proposal.id);
    }

    case "rollback": {
      if (proposal.execution_status !== "ROLLING_BACK") {
        const { error: e } = await user.rpc("request_proposal_rollback", {
          _proposal_id: proposal.id,
        });
        if (e) return failure(e.message);
      }
      return finishRollback(proposal.id);
    }
  }
}

/**
 * Перевірка перед «Так»: за дні очікування могли змінитися ціни, собівартість чи товари.
 * Картка лишається відкритою, тож після виправлення даних її можна схвалити.
 */
export async function preflight(
  proposalId: string,
): Promise<Extract<ProposalActionResult, { ok: false }> | null> {
  const { data, error } = await supabaseAdmin
    .from("agent_proposals")
    .select("tenant_id, status, title, summary, evidence, execution_payload")
    .eq("id", proposalId)
    .maybeSingle();
  if (error) throw error;
  // Про відсутню чи вже вирішену картку точніше скаже база.
  if (!data || data.status !== "PENDING") return null;
  const payload = executionPayloadSchema.safeParse(data.execution_payload);
  if (!payload.success) return failure("invalid_payload");
  const violations = await checkBeforeExecution(data.tenant_id, payload.data, [
    data.title,
    data.summary,
  ]);
  if (violations.length === 0) return null;
  return { ok: false, code: "guardrail_violation", details: violations };
}

/** Лише для вже схваленої пропозиції: база не дасть виконати жодну іншу. */
export async function executeApprovedProposal(proposalId: string): Promise<ExecutionOutcome> {
  const { data, error } = await supabaseAdmin.rpc("execute_agent_proposal", {
    _proposal_id: proposalId,
  });
  if (error) throw error;
  const r = executionStateSchema.parse(data);
  if (r.state === "awaiting_store") {
    // Промокод має спершу зʼявитися у зовнішньому магазині. Поки конектор не вміє
    // цього, чесно скасовуємо все створене замість розсилки неробочого коду.
    const { error: e } = await supabaseAdmin.rpc("settle_agent_proposal", {
      _proposal_id: proposalId,
      _ok: false,
      _error: "store_promo_unsupported",
    });
    if (e) throw e;
    return failure("store_promo_unsupported");
  }
  if (r.state !== "succeeded") return failure(r.error ?? "already_processed");
  return { ok: true, outcome: "executed", result: r.result ?? {} };
}

/** Після запиту на відкат від власника (request_proposal_rollback). */
export async function finishRollback(proposalId: string): Promise<ProposalActionResult> {
  const { data, error } = await supabaseAdmin.rpc("rollback_agent_proposal", {
    _proposal_id: proposalId,
  });
  if (error) throw error;
  const r = rollbackStateSchema.parse(data);
  if (r.state !== "rolled_back") return failure(r.error ?? "already_processed");
  return {
    ok: true,
    outcome: "rolled_back",
    messagesCancelled: r.messages_cancelled ?? 0,
    messagesAlreadySent: r.messages_already_sent ?? 0,
  };
}

/** Postgres повертає «код: деталі»; назовні йде лише код. */
export function failure(message: string): Extract<ProposalActionResult, { ok: false }> {
  const code = /^[a-z_]+/.exec(message)?.[0] ?? "";
  return { ok: false, code: code.includes("_") || code === "forbidden" ? code : "internal_error" };
}
