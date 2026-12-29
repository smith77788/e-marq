/**
 * /admin/acquisitions: value consenting stores, find undervalued ones and prepare
 * term sheets. Drafts stay here: the platform owner sends them outside MARQ.
 */
import { createFileRoute, Link, Navigate } from "@tanstack/react-router";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { uk } from "date-fns/locale";
import { toast } from "sonner";
import { Check, Download, HelpCircle, Loader2, RefreshCw, Scale, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";
import { authHeaders } from "@/lib/auth/ensureSession";
import {
  acquisitionError,
  CRITERION_LABEL,
  GAP_LABEL,
  OFFER_STATUS_LABEL,
  stopReasonLabel,
} from "@/lib/acquisitions/labels";
import {
  valuationResultSchema,
  type Criterion,
  type Range,
  type ValuationResult,
} from "@/lib/acquisitions/types";

export const Route = createFileRoute("/_authenticated/admin/acquisitions")({
  head: () => ({ meta: [{ title: "Купівля брендів — MARQ" }] }),
  component: AdminAcquisitions,
});

const QUERY_KEY = ["admin-acquisitions"];

async function load() {
  const consents = await supabase
    .from("asset_valuation_consents")
    .select("tenant_id, currency, tenants(name)")
    .is("revoked_at", null)
    .order("granted_at")
    .limit(500);
  if (consents.error) throw consents.error;
  const [offers, autopilots, ...latest] = await Promise.all([
    supabase
      .from("acquisition_offers")
      .select("*, tenants(name)")
      .order("created_at", { ascending: false })
      .limit(100),
    supabase.from("store_autopilot").select("*, tenants(name)"),
    ...consents.data.map((c) =>
      supabase
        .from("asset_valuations")
        .select("id, tenant_id, currency, result, created_at")
        .eq("tenant_id", c.tenant_id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ),
  ]);
  if (offers.error) throw offers.error;
  if (autopilots.error) throw autopilots.error;
  const stores = consents.data.map((c, i) => {
    const { data, error } = latest[i];
    if (error) throw error;
    // A row from an older engine may not parse: treat it as "not valued yet".
    const parsed = data ? valuationResultSchema.safeParse(data.result) : null;
    return {
      tenantId: c.tenant_id,
      name: c.tenants?.name ?? c.tenant_id.slice(0, 8),
      currency: c.currency,
      valuation:
        data && parsed?.success
          ? { id: data.id, createdAt: data.created_at, currency: data.currency, ...parsed.data }
          : null,
    };
  });
  stores.sort(
    (a, b) =>
      Number(b.valuation?.is_candidate ?? false) - Number(a.valuation?.is_candidate ?? false),
  );
  return { stores, offers: offers.data, autopilots: autopilots.data };
}
type Store = Awaited<ReturnType<typeof load>>["stores"][number];
type Offer = Awaited<ReturnType<typeof load>>["offers"][number];

async function post(body: object): Promise<Record<string, unknown>> {
  const res = await fetch("/api/acquisitions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify(body),
  });
  const json: { ok?: boolean; error?: string } & Record<string, unknown> = await res
    .json()
    .catch(() => ({}));
  if (!res.ok || !json.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat("uk-UA", { style: "currency", currency, maximumFractionDigits: 0 }).format(
    cents / 100,
  );
const percent = (x: number) => `${Math.round(x * 100)}%`;
const times = (x: number) => `×${x.toLocaleString("uk-UA", { maximumFractionDigits: 1 })}`;

function AdminAcquisitions() {
  const { isSuperAdmin, loading } = useAuth();
  const qc = useQueryClient();
  const [open, setOpen] = useState<Offer | null>(null);
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: load, enabled: isSuperAdmin });
  const refresh = () => qc.invalidateQueries({ queryKey: QUERY_KEY });

  const scan = useMutation({
    mutationFn: () => post({ action: "scan" }),
    onSuccess: (r) => {
      const failed = Array.isArray(r.failed) ? r.failed.length : 0;
      toast[failed ? "warning" : "success"](
        `Оцінено: ${String(r.valued)}. Недооцінених: ${String(r.candidates)}.` +
          (failed ? ` Помилок: ${failed}.` : ""),
      );
      void refresh();
    },
    onError: (e) => toast.error(acquisitionError(e)),
  });

  if (loading) return <Skeleton className="h-64 w-full" />;
  if (!isSuperAdmin) return <Navigate to="/dashboard" />;

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Scale className="h-6 w-6 text-primary" /> Купівля брендів
          </h1>
          <p className="text-sm text-muted-foreground">
            Оцінка магазинів, власники яких дали на це згоду, і чернетки угод.
          </p>
        </div>
        <Button
          onClick={() => scan.mutate()}
          disabled={scan.isPending || !query.data?.stores.length}
        >
          {scan.isPending ? (
            <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="mr-1.5 h-4 w-4" />
          )}
          Оцінити всі зараз
        </Button>
      </header>

      {query.isLoading && <Skeleton className="h-64 w-full" />}
      {query.isError && (
        <p className="text-sm text-destructive">
          Не вдалося завантажити: {acquisitionError(query.error)}
        </p>
      )}
      {query.data && (
        <>
          {query.data.stores.length === 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Поки немає магазинів для оцінки</CardTitle>
                <CardDescription>
                  Власник дає згоду в налаштуваннях магазину, вкладка «Оцінка бізнесу».
                </CardDescription>
              </CardHeader>
            </Card>
          )}
          <div className="grid gap-4 xl:grid-cols-2">
            {query.data.stores.map((s) => (
              <StoreCard key={s.tenantId} store={s} onChanged={refresh} />
            ))}
          </div>
          {query.data.offers.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Угоди</CardTitle>
                <CardDescription>
                  MARQ не надсилає ці документи. Перед відправленням потрібна перевірка юриста.
                </CardDescription>
              </CardHeader>
              <CardContent className="divide-y">
                {query.data.offers.map((o) => (
                  <button
                    type="button"
                    key={o.id}
                    onClick={() => setOpen(o)}
                    className="flex w-full flex-wrap items-center justify-between gap-2 py-3 text-left text-sm hover:text-primary"
                  >
                    <span>
                      {o.tenants?.name}: {offerTitle(o)}
                    </span>
                    <Badge variant="outline">{OFFER_STATUS_LABEL[o.status] ?? o.status}</Badge>
                  </button>
                ))}
              </CardContent>
            </Card>
          )}
          {query.data.autopilots.map((a) => (
            <AutopilotRow
              key={a.tenant_id}
              tenantId={a.tenant_id}
              name={a.tenants?.name ?? a.tenant_id.slice(0, 8)}
              active={a.is_active}
              reason={a.stop_reason}
              canResume={a.stopped_by_kind !== "owner"}
              onChanged={refresh}
            />
          ))}
        </>
      )}
      <p className="text-sm text-muted-foreground">
        Магазини поза MARQ тут не оцінюються: з відкритих джерел не видно продажів і повторних
        покупок. Знайти й запросити їх можна в{" "}
        <Link to="/admin/lead-radar" className="underline">
          Lead Radar
        </Link>
        .
      </p>
      {open && <OfferDialog offer={open} onClose={() => setOpen(null)} onChanged={refresh} />}
    </div>
  );
}

function offerTitle(o: Offer): string {
  return o.deal_type === "BUYOUT"
    ? `викуп ${o.stake_pct}% за ${money(o.price_cents ?? 0, o.currency)}`
    : `управління, прибуток ${o.profit_share_pct}/${100 - (o.profit_share_pct ?? 0)}`;
}

function StoreCard({ store, onChanged }: { store: Store; onChanged: () => void }) {
  const v = store.valuation;
  const [stake, setStake] = useState("100");
  const [rate, setRate] = useState("");
  const value = useMutation({
    mutationFn: () => {
      const r = rate.trim() === "" ? undefined : Number(rate.replace(",", ".")) / 100;
      if (r !== undefined && !(r >= 0.12 && r <= 0.9)) {
        throw new Error("Ставка має бути від 12 до 90%");
      }
      return post({ action: "value", tenantId: store.tenantId, discountRate: r });
    },
    onSuccess: onChanged,
    onError: (e) => toast.error(acquisitionError(e)),
  });
  const draft = useMutation({
    mutationFn: (type: "BUYOUT" | "MANAGEMENT") => {
      const stakePct = Number(stake);
      if (type === "BUYOUT" && !(Number.isInteger(stakePct) && stakePct >= 51 && stakePct <= 100)) {
        throw new Error("Частка має бути цілим числом від 51 до 100%");
      }
      return post({
        action: "draft",
        valuationId: v?.id,
        terms: type === "BUYOUT" ? { type, stakePct } : { type },
      });
    },
    onSuccess: () => {
      toast.success("Чернетку створено. Вона є в списку угод нижче");
      onChanged();
    },
    onError: (e) => toast.error(acquisitionError(e)),
  });
  const id = `store-${store.tenantId}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {store.name}
          {v?.is_candidate && <Badge>Недооцінений</Badge>}
        </CardTitle>
        <CardDescription>
          {v
            ? `Оцінено ${formatDistanceToNow(new Date(v.createdAt), { addSuffix: true, locale: uk })}`
            : "Ще не оцінено"}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {v && <ValuationView v={v} currency={v.currency} />}
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-rate`} className="text-xs">
              Ставка дисконтування, %
            </Label>
            <Input
              id={`${id}-rate`}
              className="w-40"
              inputMode="decimal"
              placeholder={store.currency === "UAH" ? "36 (типова)" : "вкажіть"}
              value={rate}
              onChange={(e) => setRate(e.target.value)}
            />
          </div>
          <Button variant="outline" disabled={value.isPending} onClick={() => value.mutate()}>
            {value.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            Оцінити
          </Button>
        </div>
        {v?.status === "ok" && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor={`${id}-stake`} className="text-xs">
                Частка, %
              </Label>
              <Input
                id={`${id}-stake`}
                className="w-24"
                inputMode="numeric"
                value={stake}
                onChange={(e) => setStake(e.target.value)}
              />
            </div>
            <Button disabled={draft.isPending} onClick={() => draft.mutate("BUYOUT")}>
              Чернетка викупу
            </Button>
            <Button
              variant="secondary"
              disabled={draft.isPending}
              onClick={() => draft.mutate("MANAGEMENT")}
            >
              Чернетка управління 50/50
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ValuationView({ v, currency }: { v: ValuationResult; currency: string }) {
  const span = (r: Range) => `від ${money(r.low, currency)} до ${money(r.high, currency)}`;
  return (
    <>
      {v.equity_cents ? (
        <div>
          <p className="text-2xl font-semibold">{money(v.equity_cents.base, currency)}</p>
          <p className="text-sm text-muted-foreground">
            Вартість 100% бізнесу, {span(v.equity_cents)}
          </p>
          {v.metrics && (
            <p className="mt-1 text-sm">
              Прибуток до податків за рік: {money(v.metrics.profit_12m_cents, currency)}, валова
              маржа {percent(v.metrics.gross_margin)}
              {v.metrics.growth_known
                ? `, продажі рік до року ${v.metrics.growth > 0 ? "+" : ""}${percent(v.metrics.growth)}`
                : ". Тренд невідомий: історії менше 18 місяців"}
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm text-destructive">
          Недостатньо даних: {v.gaps.map((g) => GAP_LABEL[g]).join("; ")}.
        </p>
      )}
      <ul className="space-y-1 text-sm">
        {v.criteria.map((c) => (
          <CriterionRow key={c.key} c={c} />
        ))}
      </ul>
      {v.uplift?.multiple && (
        <p className="text-xs text-muted-foreground">
          Прогноз за 60 днів: від {times(v.uplift.multiple.low)} до {times(v.uplift.multiple.high)}.
          Це модель, а не гарантія.
        </p>
      )}
    </>
  );
}

function CriterionRow({ c }: { c: Criterion }) {
  const Icon = c.passed === null ? HelpCircle : c.passed ? Check : X;
  const tone =
    c.passed === null ? "text-muted-foreground" : c.passed ? "text-success" : "text-destructive";
  const show = (x: number) => (c.key === "uplift" ? times(x) : percent(x));
  const rule = { retention: "понад", marketing: "менше", traffic: "не вище", uplift: "від" }[c.key];
  return (
    <li className="flex items-start gap-2">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone}`} />
      <span>
        {CRITERION_LABEL[c.key]}: {c.value === null ? "немає даних" : show(c.value)}{" "}
        <span className="text-muted-foreground">
          (потрібно {rule} {show(c.threshold)})
        </span>
      </span>
    </li>
  );
}

function OfferDialog({
  offer,
  onClose,
  onChanged,
}: {
  offer: Offer;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [note, setNote] = useState("");
  const move = useMutation({
    mutationFn: async (to: string) => {
      const { error } = await supabase.rpc("advance_acquisition_offer", {
        _offer_id: offer.id,
        _to: to,
        _note: note,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      onChanged();
      onClose();
    },
    onError: (e) => toast.error(acquisitionError(e)),
  });
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([offer.document_md], { type: "text/markdown;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `term-sheet-${offer.id.slice(0, 8)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const step =
    offer.status === "DRAFT"
      ? { to: "LEGAL_APPROVED", field: "Юрист, який перевірив документ", button: "Перевірено" }
      : offer.status === "LEGAL_APPROVED"
        ? { to: "SIGNED", field: "Номер або посилання на підписаний договір", button: "Підписано" }
        : null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[90vh] max-w-3xl flex-col">
        <DialogHeader>
          <DialogTitle>
            {offer.tenants?.name}: {offerTitle(offer)}
          </DialogTitle>
          <DialogDescription>
            {OFFER_STATUS_LABEL[offer.status] ?? offer.status}
            {offer.lawyer_name && `. Юрист: ${offer.lawyer_name}`}
            {offer.signed_document && `. Договір: ${offer.signed_document}`}
          </DialogDescription>
        </DialogHeader>
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-4 font-sans text-sm">
          {offer.document_md}
        </pre>
        {step && (
          <div className="space-y-1">
            <Label htmlFor="offer-note">{step.field}</Label>
            <Input id="offer-note" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={download}>
            <Download className="mr-1.5 h-4 w-4" /> Завантажити
          </Button>
          {step && (
            <>
              <Button
                variant="ghost"
                disabled={move.isPending}
                onClick={() => move.mutate("WITHDRAWN")}
              >
                Відкликати
              </Button>
              {offer.status === "LEGAL_APPROVED" && (
                <Button
                  variant="ghost"
                  disabled={move.isPending}
                  onClick={() => move.mutate("DECLINED")}
                >
                  Власник відмовився
                </Button>
              )}
              <Button
                disabled={move.isPending || !note.trim()}
                onClick={() => move.mutate(step.to)}
              >
                {step.button}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AutopilotRow(props: {
  tenantId: string;
  name: string;
  active: boolean;
  reason: string | null;
  canResume: boolean;
  onChanged: () => void;
}) {
  const toggle = useMutation({
    mutationFn: async () => {
      const { error } = props.active
        ? await supabase.rpc("stop_store_autopilot", { _tenant_id: props.tenantId })
        : await supabase.rpc("activate_store_autopilot", { _tenant_id: props.tenantId });
      if (error) throw error;
    },
    onSuccess: props.onChanged,
    onError: (e) => toast.error(acquisitionError(e)),
  });
  return (
    <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
        <span>
          Автопілот «{props.name}»: {props.active ? "працює" : "зупинено"}
          {!props.active && props.reason && `. ${stopReasonLabel(props.reason)}`}
          {!props.active && !props.canResume && ". Увімкнути знову може лише власник магазину."}
        </span>
        {(props.active || props.canResume) && (
          <Button
            size="sm"
            variant="outline"
            disabled={toggle.isPending}
            onClick={() => toggle.mutate()}
          >
            {props.active ? "Зупинити" : "Увімкнути знову"}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
