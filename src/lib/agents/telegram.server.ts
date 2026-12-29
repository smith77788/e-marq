/**
 * «Так», «Ні» та «Відкотити» з Telegram. Право вирішувати доводить база: код привʼязки,
 * який власник створив у своєму кабінеті, і його поточна роль у магазині.
 * Виконує та сама функція, що й кнопка в кабінеті.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Tables } from "@/integrations/supabase/types";
import { formatMoney } from "@/lib/money";
import { markInsightApplied, proposeFromInsight } from "./applyInsight.server";
import {
  executeApprovedProposal,
  failure,
  finishRollback,
  preflight,
  type ProposalActionResult,
} from "./execute.server";
import { proposalErrorText } from "./proposalErrors";

export type TgButton = { text: string; callback_data: string };
export type TgCard = { html: string; buttons: TgButton[][] };
export type TgReply = { toast: string } & Partial<TgCard>;

export async function decideFromTelegram(input: {
  /** id того, хто натиснув (callback_query.from.id), а не чату. */
  chatId: string;
  proposalId: string;
  action: "approve" | "reject" | "rollback";
  reason?: string;
}): Promise<ProposalActionResult> {
  const press = async (action: string) => {
    const { error } = await supabaseAdmin.rpc("decide_proposal_from_telegram", {
      _telegram_user_id: input.chatId,
      _proposal_id: input.proposalId,
      _action: action,
      _reason: input.reason,
    });
    return error ? failure(error.message) : null;
  };

  if (input.action === "approve") {
    // Спершу доводимо право, щоб причина відмови не дісталася сторонньому.
    const blocked = (await press("check")) ?? (await preflight(input.proposalId));
    if (blocked) return blocked;
  }
  const refused = await press(input.action);
  if (refused) return refused;
  switch (input.action) {
    case "approve":
      return executeApprovedProposal(input.proposalId);
    case "reject":
      return { ok: true, outcome: "rejected" };
    case "rollback":
      return finishRollback(input.proposalId);
  }
}

const BUTTON = /^prop:(yes|no|undo):([0-9a-f-]{36})$/;
const ACTION = { yes: "approve", no: "reject", undo: "rollback" } as const;

export const isProposalButton = (data: string) => data.startsWith("prop:");

export async function handleProposalButton(telegramUserId: string, data: string): Promise<TgReply> {
  const m = BUTTON.exec(data);
  if (!m) return { toast: "Невірний запит" };
  const proposalId = m[2];
  const action = ACTION[m[1] as keyof typeof ACTION];
  return answer(proposalId, () =>
    decideFromTelegram({ chatId: telegramUserId, proposalId, action }),
  );
}

/** «Зробити» під підказкою: свіжа пропозиція й одразу «Так» від того, хто натиснув. */
export async function applyInsightFromTelegram(
  telegramUserId: string,
  tenantId: string,
  insightId: string,
): Promise<TgReply> {
  let proposed: Awaited<ReturnType<typeof proposeFromInsight>>;
  try {
    proposed = await proposeFromInsight(tenantId, insightId);
  } catch (e) {
    console.error("[telegram.insight]", insightId, e);
    proposed = { ok: false, code: "internal_error" };
  }
  if (!proposed.ok) return refusal(proposed);
  const { proposalId } = proposed;
  return answer(proposalId, async () => {
    const result = await decideFromTelegram({
      chatId: telegramUserId,
      proposalId,
      action: "approve",
    });
    if (result.ok) await markInsightApplied(tenantId, insightId);
    return result;
  });
}

function refusal(r: { code: string; details?: string[] }): TgReply {
  // Telegram обмежує підказку 200 символами.
  const text = [proposalErrorText(r.code), ...(r.details ?? [])].join(" ");
  return { toast: text.length <= 200 ? text : `${text.slice(0, 199)}…` };
}

async function answer(
  proposalId: string,
  decide: () => Promise<ProposalActionResult>,
): Promise<TgReply> {
  let result: ProposalActionResult;
  try {
    result = await decide();
  } catch (e) {
    console.error("[telegram.proposal]", proposalId, e);
    result = { ok: false, code: "internal_error" };
  }
  if (!result.ok) return refusal(result);
  const { data: p, error } = await supabaseAdmin
    .from("agent_proposals")
    .select("title")
    .eq("id", proposalId)
    .maybeSingle();
  // Дію вже виконано: через невдалий перемальовок не можна показувати помилку.
  if (error) console.error("[telegram.proposal] title", proposalId, error);
  const title = `<b>${escapeHtml(p?.title ?? "Пропозиція")}</b>`;
  switch (result.outcome) {
    case "executed":
      return {
        toast: "Готово, дію виконано",
        html: `✅ ${title}\n${escapeHtml(executedText(result.result))}`,
        buttons: [[{ text: "↩️ Відкотити", callback_data: `prop:undo:${proposalId}` }]],
      };
    case "rejected":
      return { toast: "Відхилено. Агенти це запамʼятають", html: `❌ ${title}`, buttons: [] };
    case "rolled_back":
      return {
        toast: "Відкочено",
        html:
          `↩️ ${title}\nВідкочено.` +
          (result.messagesAlreadySent > 0
            ? ` ${result.messagesAlreadySent} повідомлень уже надіслано: їх не можна відкликати.`
            : ""),
        buttons: [],
      };
  }
}

export async function pendingProposalCards(tenantId: string, limit = 3): Promise<TgCard[]> {
  const { data, error } = await supabaseAdmin
    .from("agent_proposals")
    .select("id, title, summary, expected_revenue_cents, confidence_score")
    .eq("tenant_id", tenantId)
    .eq("status", "PENDING")
    .gt("expires_at", new Date().toISOString())
    .order("expected_revenue_cents", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data.map(proposalCard);
}

export function proposalCard(
  p: Pick<
    Tables<"agent_proposals">,
    "id" | "title" | "summary" | "expected_revenue_cents" | "confidence_score"
  >,
): TgCard {
  return {
    html: [
      `<b>${escapeHtml(p.title)}</b>`,
      escapeHtml(p.summary),
      `💰 ${formatMoney(p.expected_revenue_cents)} · впевненість ${Math.round(p.confidence_score * 100)}%`,
    ].join("\n\n"),
    buttons: [
      [
        { text: "✅ Так", callback_data: `prop:yes:${p.id}` },
        { text: "❌ Ні", callback_data: `prop:no:${p.id}` },
      ],
    ],
  };
}

function executedText(result: Record<string, unknown>): string {
  const messages = Number(result.messages_queued ?? 0);
  if (messages > 0) {
    return `У черзі ${messages} повідомлень. Перші підуть за 10 хвилин, до того їх можна скасувати.`;
  }
  const requests = Number(result.requests_created ?? 0);
  if (requests > 0) return `Створено заявок на закупівлю: ${requests}.`;
  if (typeof result.promo_code === "string") return `Промокод: ${result.promo_code}.`;
  return "Виконано.";
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
