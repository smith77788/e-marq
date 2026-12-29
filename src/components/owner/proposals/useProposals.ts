/**
 * Дані й дії карток агентів. Усі екрани («Рішення», кабінет, демо) користуються
 * цим хуком, тож клік в одному місці оновлює решту.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";
import { proposalErrorText } from "@/lib/agents/proposalErrors";

export type Proposal = Pick<
  Tables<"agent_proposals">,
  | "id"
  | "agent_type"
  | "action_type"
  | "title"
  | "summary"
  | "evidence"
  | "expected_revenue_cents"
  | "confidence_score"
  | "status"
  | "execution_status"
  | "execution_payload"
  | "execution_result"
  | "execution_error"
  | "rollback_payload"
  | "rejection_reason"
  | "expires_at"
  | "decided_at"
  | "created_at"
>;

export type ProposalTotals = z.infer<typeof totalsSchema>;
const totalsSchema = z.object({
  pending_count: z.number(),
  pending_expected_cents: z.number(),
  active_count: z.number(),
  active_expected_cents: z.number(),
  actual_cents: z.number(),
});

export const proposalKeys = {
  all: (tenantId: string) => ["agent-proposals", tenantId] as const,
  list: (tenantId: string) => ["agent-proposals", tenantId, "list"] as const,
  totals: (tenantId: string) => ["agent-proposals", tenantId, "totals"] as const,
};

const COLUMNS =
  "id, agent_type, action_type, title, summary, evidence, expected_revenue_cents, confidence_score, status, execution_status, execution_payload, execution_result, execution_error, rollback_payload, rejection_reason, expires_at, decided_at, created_at" as const;

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error(proposalErrorText("unauthorized"));
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Немає звʼязку із сервером. Перевірте інтернет і спробуйте ще раз.");
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(proposalErrorText(typeof json.code === "string" ? json.code : null));
  return json;
}

export function useProposals(tenantId: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: proposalKeys.all(tenantId) });

  const list = useQuery({
    queryKey: proposalKeys.list(tenantId),
    enabled: !!tenantId,
    refetchInterval: 60_000,
    queryFn: async (): Promise<Proposal[]> => {
      const { data, error } = await supabase
        .from("agent_proposals")
        .select(COLUMNS)
        .eq("tenant_id", tenantId)
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return data;
    },
  });

  const totals = useQuery({
    queryKey: proposalKeys.totals(tenantId),
    enabled: !!tenantId,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_agent_proposal_totals", {
        _tenant_id: tenantId,
      });
      if (error) throw error;
      return totalsSchema.parse(data);
    },
  });

  const approve = useMutation({
    mutationFn: (id: string) => post("/api/proposals/act", { action: "approve", proposal_id: id }),
    onSuccess: () => toast.success("Готово, дію виконано"),
    onError: (e: Error) => toast.error(e.message),
    onSettled: refresh,
  });
  const reject = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      post("/api/proposals/act", {
        action: "reject",
        proposal_id: id,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      }),
    onSuccess: () => toast.success("Відхилено. Агенти врахують це наступного разу"),
    onError: (e: Error) => toast.error(e.message),
    onSettled: refresh,
  });
  const rollback = useMutation({
    mutationFn: (id: string) => post("/api/proposals/act", { action: "rollback", proposal_id: id }),
    onSuccess: (r) => {
      const sent = Number(r.messagesAlreadySent ?? 0);
      if (sent > 0) {
        toast.warning(`Відкочено, але ${sent} повідомлень уже надіслано: їх не можна відкликати`);
      } else {
        toast.success("Відкочено");
      }
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: refresh,
  });
  const run = useMutation({
    mutationFn: async () => {
      const r = await post("/hooks/agents/orchestrator", { tenant_id: tenantId });
      return reportsSchema.parse(r.agents);
    },
    onSuccess: (reports) => {
      const created = reports.reduce((n, a) => n + a.created.length, 0);
      const failed = reports.filter((a) => a.status === "failed").length;
      if (failed > 0) toast.error("Частина агентів не змогла завершити аналіз. Спробуйте пізніше");
      else if (created > 0) toast.success(`Нових пропозицій: ${created}`);
      else toast.info("Нових пропозицій немає: даних замало або все вже запропоновано");
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: refresh,
  });

  const busyId = approve.isPending
    ? approve.variables
    : reject.isPending
      ? reject.variables.id
      : rollback.isPending
        ? rollback.variables
        : null;

  return { list, totals, approve, reject, rollback, run, busyId };
}

const reportsSchema = z.array(
  z.object({ status: z.enum(["ok", "failed"]), created: z.array(z.string()) }).passthrough(),
);
