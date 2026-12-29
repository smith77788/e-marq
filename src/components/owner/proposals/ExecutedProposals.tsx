import { formatDistanceToNow } from "date-fns";
import { uk } from "date-fns/locale";
import { Loader2, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { formatMoney } from "@/lib/money";
import { proposalState } from "./ProposalCard";
import { useProposals } from "./useProposals";

/** Виконані пропозиції для журналу дій: стан і відкат в один клік. */
export function ExecutedProposals({ tenantId }: { tenantId: string }) {
  const { list, rollback, busyId } = useProposals(tenantId);
  if (list.isError) {
    return <p className="text-sm text-destructive">Не вдалося завантажити дії агентів.</p>;
  }
  const done = (list.data ?? []).filter(
    (p) => p.status === "ROLLED_BACK" || (p.status === "APPROVED" && p.decided_at),
  );
  if (done.length === 0) return null;
  return (
    <ScrollArea className="max-h-[320px] pr-3">
      <ul className="space-y-1.5" aria-label="Схвалені пропозиції агентів">
        {done.map((p) => {
          const state = proposalState(p);
          return (
            <li
              key={p.id}
              data-testid="executed-proposal"
              data-proposal-id={p.id}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/20 px-2.5 py-2 text-xs"
            >
              <Badge variant={state.tone}>{state.label}</Badge>
              <span className="min-w-0 flex-1 basis-48 font-medium">{p.title}</span>
              <span className="text-muted-foreground">
                очікували {formatMoney(p.expected_revenue_cents)},{" "}
                {p.decided_at &&
                  formatDistanceToNow(new Date(p.decided_at), { addSuffix: true, locale: uk })}
              </span>
              {p.status === "APPROVED" &&
                (p.execution_status === "SUCCEEDED" || p.execution_status === "ROLLING_BACK") &&
                p.rollback_payload !== null && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={busyId !== null}
                    onClick={() => rollback.mutate(p.id)}
                  >
                    {busyId === p.id ? (
                      <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden />
                    ) : (
                      <Undo2 className="mr-1 h-3 w-3" aria-hidden />
                    )}
                    Відкотити
                  </Button>
                )}
            </li>
          );
        })}
      </ul>
    </ScrollArea>
  );
}
