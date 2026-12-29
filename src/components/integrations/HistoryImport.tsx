/** Import of customers or orders from a file: columns, check, progress, result. */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  fieldsOf,
  mappingProblems,
  suggestMapping,
  type ImportKind,
  type Mapping,
} from "@/lib/ingestion/fields";
import {
  checkFile,
  importFile,
  type FileCheck,
  type ImportOutcome,
  type OpenedFile,
} from "@/lib/ingestion/importFile";
import type { SaleStatus } from "@/lib/ingestion/normalize";
import type { RowIssue } from "@/lib/ingestion/protocol";
import { sendIngestion } from "@/lib/ingestion/sendBatch";

const NONE = "__none__";
const STATUS_LABELS: Record<SaleStatus, string> = {
  pending: "Ще не оплачено",
  paid: "Оплачено",
  fulfilled: "Виконано",
  cancelled: "Скасовано",
  refunded: "Повернено",
};
const format = (n: number) => n.toLocaleString("uk-UA");

type Props = {
  file: OpenedFile;
  kind: ImportKind;
  tenantId: string;
  source: string;
  onBusyChange: (busy: boolean) => void;
};

export function HistoryImport({ file, kind, tenantId, source, onBusyChange }: Props) {
  const queryClient = useQueryClient();
  const [mapping, setMapping] = useState<Mapping>(() => suggestMapping(file.headers, kind));
  const [statusMap, setStatusMap] = useState<Record<string, SaleStatus>>({});
  /** Keeps every status row on screen after it has been explained. */
  const [askedStatuses, setAskedStatuses] = useState<FileCheck["unknownStatuses"]>([]);
  const [dateOrder, setDateOrder] = useState<"dmy" | "mdy" | null>(null);
  const [check, setCheck] = useState<FileCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ imported: number; failed: number } | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);

  const problems = mappingProblems(mapping, file.headers, kind);
  const mappingIsUsable = problems.length === 0;

  useEffect(() => {
    let current = true;
    setCheck(null);
    setError(null);
    if (!mappingIsUsable) return;
    checkFile(file, kind, mapping, statusMap, dateOrder)
      .then((result) => {
        if (!current) return;
        setCheck(result);
        setAskedStatuses((asked) => [
          ...asked,
          ...result.unknownStatuses.filter((u) => !asked.some((a) => a.status === u.status)),
        ]);
      })
      .catch((e: unknown) => current && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      current = false;
    };
  }, [file, kind, mapping, mappingIsUsable, statusMap, dateOrder]);

  async function run(ready: FileCheck) {
    setError(null);
    setProgress({ imported: 0, failed: 0 });
    onBusyChange(true);
    try {
      const result = await importFile({
        file,
        kind,
        mapping,
        tenantId,
        source,
        options: { dateOrder: ready.dateOrder, defaultCurrency: "UAH", statusMap },
        send: sendIngestion,
        onProgress: setProgress,
      });
      setOutcome(result);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      setError(`${reason} Уже записані рядки збережено, повторний імпорт не створить дублів.`);
    } finally {
      setProgress(null);
      onBusyChange(false);
      // Orders, customers and every figure derived from them have changed.
      void queryClient.invalidateQueries();
    }
  }

  if (outcome) {
    return (
      <Alert className={outcome.failed === 0 ? "border-success/40 bg-success/5" : ""}>
        <CheckCircle2 className="h-4 w-4 text-success" />
        <AlertDescription className="space-y-2">
          <div>
            Записано:{" "}
            <strong data-testid="history-import-imported">{format(outcome.imported)}</strong>
            {outcome.failed > 0 && (
              <>
                , не прийнято:{" "}
                <strong data-testid="history-import-failed" className="text-destructive">
                  {format(outcome.failed)}
                </strong>
              </>
            )}
          </div>
          <Issues title="Чому не прийнято" issues={outcome.errors} />
        </AlertDescription>
      </Alert>
    );
  }

  const busy = progress !== null;
  return (
    <div className="space-y-4 py-2">
      <div className="space-y-2">
        {fieldsOf(kind).map((field) => (
          <div key={field.id} className="grid grid-cols-2 items-center gap-3">
            <Label htmlFor={`map-${field.id}`} className="text-sm">
              {field.label}
              {field.required && <span className="ml-1 text-destructive">*</span>}
            </Label>
            <Select
              disabled={busy}
              value={mapping[field.id] || NONE}
              onValueChange={(v) => setMapping((m) => ({ ...m, [field.id]: v === NONE ? "" : v }))}
            >
              <SelectTrigger id={`map-${field.id}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>немає у файлі</SelectItem>
                {file.headers.map((h) => (
                  <SelectItem key={h} value={h}>
                    {h}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      </div>

      {askedStatuses.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Що означають ці статуси у вашому магазині?</p>
          {askedStatuses.map(({ status, count }) => (
            <div key={status} className="grid grid-cols-2 items-center gap-3">
              <span className="truncate text-sm">
                {status} <span className="text-muted-foreground">({format(count)})</span>
              </span>
              <Select
                disabled={busy}
                value={statusMap[status] ?? ""}
                onValueChange={(v) => setStatusMap((m) => ({ ...m, [status]: v as SaleStatus }))}
              >
                <SelectTrigger aria-label={`Статус «${status}»`}>
                  <SelectValue placeholder="Виберіть значення" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(STATUS_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
      )}

      {check?.dateOrderIsGuess && (
        <div className="grid grid-cols-2 items-center gap-3">
          <Label htmlFor="date-order" className="text-sm">
            Як читати дату 05/06/2024?
          </Label>
          <Select
            disabled={busy}
            value={check.dateOrder}
            onValueChange={(v) => setDateOrder(v as "dmy" | "mdy")}
          >
            <SelectTrigger id="date-order">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dmy">5 червня (день, місяць)</SelectItem>
              <SelectItem value="mdy">6 травня (місяць, день)</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}

      {problems.length > 0 && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            {problems.map((p) => (
              <div key={p}>{p}</div>
            ))}
          </AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {mappingIsUsable && !check && !error && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Перевіряємо весь файл…
        </p>
      )}
      {check && (
        <Alert>
          <AlertDescription className="space-y-2">
            <div>
              Можна записати <strong>{format(check.valid)}</strong> з {format(check.records)}{" "}
              {kind === "orders" ? "замовлень" : "клієнтів"}. Рядків у файлі: {format(check.rows)}.
            </div>
            {kind === "orders" && !mapping.status && (
              <div>Колонки зі статусом немає, тому всі замовлення вважаємо оплаченими.</div>
            )}
            {kind === "orders" && !mapping.currency && (
              <div>Колонки з валютою немає, тому всі суми вважаємо гривнями.</div>
            )}
            {kind === "customers" && !mapping.consentMarketing && (
              <div>Згоди на розсилку у файлі немає, тому цим клієнтам нічого не надсилатимемо.</div>
            )}
            <Issues title={`Не буде записано: ${format(check.issueCount)}`} issues={check.issues} />
            <Issues
              title={`Зверніть увагу: ${format(check.warningCount)}`}
              issues={check.warnings}
            />
          </AlertDescription>
        </Alert>
      )}

      <Button
        data-testid="history-import-start"
        className="w-full gap-2"
        disabled={!check || check.valid === 0 || busy}
        onClick={() => check && void run(check)}
      >
        {progress && check ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            Записано {format(progress.imported)} з {format(check.valid)}
          </>
        ) : (
          "Запустити імпорт"
        )}
      </Button>
      {busy && (
        <p className="text-center text-xs text-muted-foreground">
          Не закривайте сторінку, поки триває імпорт.
        </p>
      )}
    </div>
  );
}

function Issues({ title, issues }: { title: string; issues: RowIssue[] }) {
  if (!issues.length) return null;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer">{title}</summary>
      <ul className="mt-1 space-y-0.5 text-muted-foreground">
        {issues.map((i, n) => (
          <li key={`${i.row}-${n}`}>
            Рядок {i.row}: {i.message}
          </li>
        ))}
      </ul>
    </details>
  );
}
