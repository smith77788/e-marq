import { Link } from "@tanstack/react-router";
import { Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatMoney } from "@/lib/money";
import { ProposalCard } from "./ProposalCard";
import { useProposals, type Proposal } from "./useProposals";

type Props = {
  tenantId: string;
  /** Лише кілька карток, які чекають рішення, з посиланням на всі. */
  compact?: boolean;
};

const isOpen = (p: Proposal) => p.status === "PENDING" && new Date(p.expires_at) > new Date();
/** Незавершений відкат або виконання потребують уваги так само, як нова картка. */
const isStuck = (p: Proposal) =>
  p.status === "APPROVED" &&
  (p.execution_status === "NOT_STARTED" || p.execution_status === "ROLLING_BACK");
const COMPACT_LIMIT = 3;

export function ProposalInbox({ tenantId, compact = false }: Props) {
  const { list, totals, approve, reject, rollback, run, busyId } = useProposals(tenantId);

  if (list.isPending) return <Skeleton className="h-48 w-full" />;
  if (list.isError) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 p-4 text-sm">
          <span>Не вдалося завантажити пропозиції.</span>
          <Button size="sm" variant="outline" onClick={() => void list.refetch()}>
            Спробувати ще раз
          </Button>
        </CardContent>
      </Card>
    );
  }

  const card = (p: Proposal) => (
    <ProposalCard
      key={p.id}
      proposal={p}
      busy={busyId === p.id}
      onApprove={() => approve.mutate(p.id)}
      onReject={(reason) => reject.mutate({ id: p.id, reason })}
      onRollback={() => rollback.mutate(p.id)}
    />
  );
  const waiting = list.data.filter((p) => isOpen(p) || isStuck(p));
  const rest = list.data.filter((p) => !isOpen(p) && !isStuck(p));

  if (compact) {
    // Щойно схвалена картка лишається на екрані, щоб її можна було одразу відкотити.
    const recent = rest.filter(
      (p) =>
        p.status === "APPROVED" &&
        p.decided_at !== null &&
        Date.now() - new Date(p.decided_at).getTime() < 10 * 60_000,
    );
    const shown = [...recent, ...waiting].slice(0, COMPACT_LIMIT);
    if (shown.length === 0) return null;
    return (
      <section className="space-y-3" aria-label="Пропозиції агентів">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Пропозиції агентів</h2>
          <Button asChild variant="link" size="sm">
            <Link to="/brand/proposals">Усі ({waiting.length})</Link>
          </Button>
        </div>
        <div className="grid gap-3 lg:grid-cols-2">{shown.map(card)}</div>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          <Total label="Прогноз за виконаними" cents={totals.data?.active_expected_cents} />
          <Total label="Фактичний виторг після дій" cents={totals.data?.actual_cents} />
        </dl>
        <Button onClick={() => run.mutate()} disabled={run.isPending} data-testid="proposals-run">
          {run.isPending ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
          ) : (
            <Play className="mr-2 h-4 w-4" aria-hidden />
          )}
          Запустити аналіз
        </Button>
      </div>

      {waiting.length > 0 ? (
        <div className="grid gap-3 lg:grid-cols-2">{waiting.map(card)}</div>
      ) : (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Нових пропозицій немає. Агенти перевіряють магазин щодня, або запустіть аналіз зараз.
          </CardContent>
        </Card>
      )}

      {rest.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Історія</h2>
          <div className="grid gap-3 lg:grid-cols-2">{rest.map(card)}</div>
        </section>
      )}
    </div>
  );
}

function Total({ label, cents }: { label: string; cents: number | undefined }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums">
        {cents === undefined ? "…" : formatMoney(cents)}
      </dd>
    </div>
  );
}
