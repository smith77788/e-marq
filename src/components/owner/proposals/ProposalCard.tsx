import { formatDistanceToNow } from "date-fns";
import { uk } from "date-fns/locale";
import { Loader2, PackageSearch, ShoppingBasket, Undo2, UserRoundCheck } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { executionPayloadSchema, roiSchema } from "@/lib/agents/core/contracts";
import { proposalErrorText } from "@/lib/agents/proposalErrors";
import { formatMoney } from "@/lib/money";
import type { Proposal } from "./useProposals";

const AGENTS: Record<string, { label: string; Icon: typeof UserRoundCheck }> = {
  retention: { label: "Повернення клієнтів", Icon: UserRoundCheck },
  aov_booster: { label: "Середній чек", Icon: ShoppingBasket },
  inventory_guard: { label: "Склад", Icon: PackageSearch },
};

type Props = {
  proposal: Proposal;
  busy: boolean;
  onApprove: () => void;
  onReject: (reason: string) => void;
  onRollback: () => void;
};

export function proposalState(p: Proposal): {
  label: string;
  tone: "outline" | "default" | "secondary" | "destructive";
} {
  if (p.status === "PENDING") {
    return new Date(p.expires_at) > new Date()
      ? { label: "Чекає на вас", tone: "default" }
      : { label: "Застаріла", tone: "outline" };
  }
  if (p.status === "REJECTED") return { label: "Відхилено", tone: "outline" };
  if (p.status === "ROLLED_BACK") return { label: "Відкочено", tone: "outline" };
  switch (p.execution_status) {
    case "SUCCEEDED":
      return { label: "Виконано", tone: "secondary" };
    case "FAILED":
      return { label: "Не виконано", tone: "destructive" };
    case "ROLLING_BACK":
      return { label: "Відкат не завершено", tone: "destructive" };
    default:
      return { label: "Виконується", tone: "secondary" };
  }
}

export function ProposalCard({ proposal: p, busy, onApprove, onReject, onRollback }: Props) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const agent = AGENTS[p.agent_type] ?? { label: p.agent_type, Icon: PackageSearch };
  const state = proposalState(p);
  const evidence = p.evidence as { roi?: unknown } | null;
  const roi = roiSchema.safeParse(evidence?.roi);
  const payload = executionPayloadSchema.safeParse(p.execution_payload);
  const message =
    payload.success && "message_template" in payload.data ? payload.data.message_template : null;

  const open = p.status === "PENDING" && new Date(p.expires_at) > new Date();
  // Сервер міг упасти між рішенням і виконанням: той самий запит доводить справу до кінця.
  const resumable = p.status === "APPROVED" && p.execution_status === "NOT_STARTED";
  const undoable =
    p.status === "APPROVED" &&
    (p.execution_status === "SUCCEEDED" || p.execution_status === "ROLLING_BACK") &&
    p.rollback_payload !== null;

  return (
    <Card data-testid="proposal-card" data-proposal-id={p.id} data-status={p.status}>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <agent.Icon className="h-4 w-4 text-primary" aria-hidden />
          <span>{agent.label}</span>
          <Badge variant={state.tone}>{state.label}</Badge>
          <span className="ml-auto">
            {formatDistanceToNow(new Date(p.created_at), { addSuffix: true, locale: uk })}
          </span>
        </div>
        <CardTitle className="text-base leading-snug">{p.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-foreground/90">{p.summary}</p>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
          <Fact label="Очікуваний виторг" value={formatMoney(p.expected_revenue_cents)} />
          {roi.success && (
            <>
              <Fact label="Чистий прибуток" value={formatMoney(roi.data.net_profit_cents)} />
              <Fact
                label="ROI"
                value={roi.data.roi_pct === null ? "без витрат" : `${roi.data.roi_pct}%`}
              />
            </>
          )}
          <Fact label="Впевненість" value={`${Math.round(p.confidence_score * 100)}%`} />
        </dl>

        {message && (
          <blockquote className="rounded-md border-l-2 border-primary/50 bg-muted/40 px-3 py-2 text-sm">
            {message.replace("{name}", "Імʼя клієнта").replace("{code}", "ПРОМОКОД")}
          </blockquote>
        )}

        {roi.success && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">Як пораховано</summary>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              {roi.data.assumptions.map((a) => (
                <li key={a}>{a}</li>
              ))}
              {roi.data.action_cost_cents > 0 && (
                <li>Вартість знижок: {formatMoney(roi.data.action_cost_cents)}.</li>
              )}
              {roi.data.capital_required_cents > 0 && (
                <li>Гроші на закупівлю: {formatMoney(roi.data.capital_required_cents)}.</li>
              )}
            </ul>
          </details>
        )}

        <Outcome proposal={p} />

        {(open || resumable) && !rejecting && (
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={onApprove}
              disabled={busy}
              data-testid="proposal-approve"
              className="min-w-24"
            >
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
              {resumable ? "Виконати" : "Так"}
            </Button>
            {open && (
              <Button
                variant="outline"
                onClick={() => setRejecting(true)}
                disabled={busy}
                data-testid="proposal-reject"
                className="min-w-24"
              >
                Ні
              </Button>
            )}
          </div>
        )}

        {open && rejecting && (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              onReject(reason);
            }}
          >
            <Textarea
              autoFocus
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={1000}
              rows={2}
              aria-label="Чому ні"
              placeholder="Чому ні? Наприклад: ми не даємо знижок на чай. Необовʼязково, але агенти запамʼятають."
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="destructive"
                disabled={busy}
                data-testid="proposal-reject-confirm"
              >
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
                Відхилити
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setRejecting(false)}
                disabled={busy}
              >
                Назад
              </Button>
            </div>
          </form>
        )}

        {undoable && (
          <Button
            variant="outline"
            onClick={onRollback}
            disabled={busy}
            data-testid="proposal-rollback"
          >
            {busy ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Undo2 className="mr-2 h-4 w-4" aria-hidden />
            )}
            Відкотити
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function Outcome({ proposal: p }: { proposal: Proposal }) {
  if (p.execution_status === "FAILED") {
    return <p className="text-sm text-destructive">{proposalErrorText(p.execution_error)}</p>;
  }
  if (p.status === "REJECTED") {
    return p.rejection_reason ? (
      <p className="text-sm text-muted-foreground">Ваша причина: {p.rejection_reason}</p>
    ) : null;
  }
  if (p.status !== "APPROVED" || p.execution_status !== "SUCCEEDED") return null;
  const r = (p.execution_result ?? {}) as {
    messages_queued?: number;
    promo_code?: string;
    requests_created?: number;
    promotions_paused?: number;
    bundles_paused?: number;
  };
  const parts = [
    r.messages_queued
      ? `У черзі ${r.messages_queued} повідомлень. Перші підуть за 10 хвилин після «Так», до того їх можна повністю скасувати.`
      : null,
    r.promo_code ? `Промокод: ${r.promo_code}.` : null,
    r.requests_created ? `Створено заявок на закупівлю: ${r.requests_created}.` : null,
    (r.promotions_paused ?? 0) + (r.bundles_paused ?? 0) > 0
      ? `Призупинено промо: ${(r.promotions_paused ?? 0) + (r.bundles_paused ?? 0)}.`
      : null,
  ].filter(Boolean);
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      {parts.length > 0 && <p>{parts.join(" ")}</p>}
      {p.execution_error && (
        <p className="text-destructive">
          Відкотити не вдалося: {proposalErrorText(p.execution_error)}
        </p>
      )}
    </div>
  );
}
