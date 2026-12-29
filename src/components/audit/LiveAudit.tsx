/** Живий прогрес аудиту та екран-вердикт. */
import { Link } from "@tanstack/react-router";
import { AlertCircle, ArrowRight, Check, Loader2, Minus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import {
  GAP_TEXT,
  STAGE_TITLES,
  STEP_COPY,
  formatAuditMoney,
  stageLine,
  stepsHeading,
} from "@/lib/audit/copy";
import { AUDIT_STAGES, type AuditStageId, type AuditVerdict } from "@/lib/audit/types";
import { useLiveAudit, type AuditStageState, type AuditState } from "@/lib/audit/useLiveAudit";

export function LiveAudit({ tenantId }: { tenantId: string }) {
  const { state, restart } = useLiveAudit(tenantId);
  return <LiveAuditView state={state} tenantId={tenantId} onRestart={() => void restart()} />;
}

export function LiveAuditView({
  state,
  tenantId,
  onRestart,
}: {
  state: AuditState;
  tenantId: string;
  onRestart: () => void;
}) {
  const verdict = state.verdict;
  // Без замовлень усі етапи мають одну причину, і її вже названо у вердикті.
  const showStages = !verdict?.gaps.includes("no_orders");
  return (
    <div className="space-y-8">
      {verdict && <Verdict verdict={verdict} tenantId={tenantId} />}

      {state.phase === "error" && (
        <div
          role="alert"
          className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          <p>{state.error}</p>
        </div>
      )}

      {showStages && (
        <section aria-labelledby="audit-progress">
          <h2 id="audit-progress" className={cn("text-base font-semibold", !verdict && "sr-only")}>
            Що ми перевірили
          </h2>
          <ol className={cn("divide-y divide-border/60", verdict && "mt-2")} aria-live="polite">
            {AUDIT_STAGES.filter((id) => id !== "import" || state.stages.import).map((id) => (
              <StageRow
                key={id}
                id={id}
                state={state.stages[id]}
                stopped={state.phase === "error"}
              />
            ))}
          </ol>
        </section>
      )}

      {(state.phase === "done" || state.phase === "error") && (
        <Button variant="outline" onClick={onRestart}>
          <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
          Перевірити ще раз
        </Button>
      )}
    </div>
  );
}

function StageRow({
  id,
  state,
  stopped,
}: {
  id: AuditStageId;
  state: AuditStageState | undefined;
  stopped: boolean;
}) {
  const running = state?.status === "running" && !stopped;
  const line = state ? stageLine(id, state) : null;
  const { processed = 0, total = 0 } = state?.detail ?? {};
  const percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : null;
  return (
    <li className="flex gap-3 py-3">
      <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center" aria-hidden="true">
        {running ? (
          <Loader2 className="h-4 w-4 animate-spin text-primary motion-reduce:animate-none" />
        ) : state?.status === "done" ? (
          <Check className="h-4 w-4 text-success" />
        ) : state?.status === "skipped" ? (
          <Minus className="h-4 w-4 text-muted-foreground" />
        ) : (
          <span className="h-2 w-2 rounded-full bg-border" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className={cn("text-sm font-medium", !state && "text-muted-foreground")}>
          {STAGE_TITLES[id]}
        </p>
        {line && <p className="mt-0.5 text-sm tabular-nums text-muted-foreground">{line}</p>}
        {running && percent !== null && processed > 0 && (
          <Progress value={percent} className="mt-2 h-1.5" aria-label={STAGE_TITLES[id]} />
        )}
      </div>
    </li>
  );
}

function Verdict({ verdict, tenantId }: { verdict: AuditVerdict; tenantId: string }) {
  const { outcome, currency, losses, steps, gaps } = verdict;
  const money = (cents: number) => formatAuditMoney(cents, currency);
  const productLoss = losses.stockout.monthlyCents + losses.falling.monthlyCents;
  const overlap = losses.dormant.monthlyCents > 0 && productLoss > 0;
  const asOf = verdict.asOf
    ? new Date(verdict.asOf)
        .toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric" })
        .replace(/\s*р\.$/, " року")
    : null;

  return (
    <section aria-labelledby="audit-verdict" className="space-y-6">
      <div>
        {outcome === "loss" ? (
          <>
            <h2 id="audit-verdict" className="text-lg font-medium">
              Ваш магазин прямо зараз втрачає приблизно
            </h2>
            <p className="mt-1 text-4xl font-bold tracking-tight text-destructive tabular-nums sm:text-5xl">
              {money(verdict.monthlyLossCents)}
              <span className="text-xl font-semibold sm:text-2xl"> на місяць</span>
            </p>
          </>
        ) : (
          <h2 id="audit-verdict" className="text-2xl font-bold tracking-tight">
            {outcome === "healthy"
              ? "Помітних втрат не знайдено"
              : "Поки що замало даних для вердикту"}
          </h2>
        )}
        {asOf && (
          <p className="mt-2 text-sm text-muted-foreground">
            {verdict.isStale
              ? `Останній продаж у даних був ${asOf}, тому рахуємо станом на цей день. Завантажте свіжі замовлення для точнішої картини.`
              : `За даними про продажі до ${asOf}.`}
          </p>
        )}
      </div>

      {steps.length > 0 && (
        <div>
          <h3 className="text-base font-semibold">
            {stepsHeading(steps, outcome === "loss" ? "loss" : "other")}
          </h3>
          <ol className="mt-3 space-y-3">
            {steps.map((step, i) => {
              const copy = STEP_COPY[step.kind];
              return (
                <li key={step.kind} className="rounded-lg border bg-card p-4">
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
                    <p className="font-medium">
                      {i + 1}. {copy.title(step.count)}
                    </p>
                    {step.monthlyLossCents !== null && (
                      <p className="shrink-0 text-sm font-semibold tabular-nums">
                        {money(step.monthlyLossCents)} на місяць
                      </p>
                    )}
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{copy.how}</p>
                  {step.examples.length > 0 && (
                    <p className="mt-1 text-sm">Наприклад: {step.examples.join(", ")}</p>
                  )}
                  <Button
                    asChild
                    size="sm"
                    className="mt-3"
                    variant={i === 0 ? "default" : "outline"}
                  >
                    <Link to={copy.to} search={{ tenant: tenantId }}>
                      {copy.cta}
                      <ArrowRight className="ml-1 h-4 w-4" aria-hidden="true" />
                    </Link>
                  </Button>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {outcome === "insufficient" && (
        <Button asChild>
          <Link to="/brand/integrations" search={{ tenant: tenantId }}>
            Додати дані
          </Link>
        </Button>
      )}

      {(gaps.length > 0 || outcome === "loss") && (
        <details className="text-sm" open={outcome === "insufficient"}>
          <summary className="cursor-pointer font-medium">
            {outcome === "loss" ? "Як ми це порахували" : "Чого бракує"}
          </summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
            {losses.dormant.monthlyCents > 0 && (
              <li>
                Клієнти, які замовкли: {money(losses.dormant.monthlyCents)}. Стільки вони в
                середньому витрачали за місяць, коли купували.
              </li>
            )}
            {losses.stockout.monthlyCents > 0 && (
              <li>
                Товари, яких немає: {money(losses.stockout.monthlyCents)}. Попередній темп продажів,
                помножений на ціну.
              </li>
            )}
            {losses.falling.monthlyCents > 0 && (
              <li>
                Товари, що просіли: {money(losses.falling.monthlyCents)}. Різниця з їхнім попереднім
                темпом.
              </li>
            )}
            {overlap && (
              <li>
                Втрати клієнтів і товарів частково збігаються, тому в підсумку взято більшу з двох
                сум, а не їхню суму.
              </li>
            )}
            {gaps.map((g) => (
              <li key={g}>{GAP_TEXT[g]}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
