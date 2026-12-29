/**
 * "Поділитися результатом": the owner turns the revenue that agents brought into
 * a public card, and invites colleagues. All figures come from the database.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Download, Eye, Gift, Loader2, Share2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/integrations/supabase/client";
import { sharePanelSchema, shareErrorText, shareTargets, type SharePanel } from "@/lib/share/panel";
import {
  formatCardAmount,
  plural,
  referralPath,
  resultImagePath,
  resultPath,
} from "@/lib/share/resultCard";

const actionsText = (n: number) => `${n} ${plural(n, "AI-дія", "AI-дії", "AI-дій")}`;

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("Посилання скопійовано");
  } catch {
    toast.error("Браузер не дозволив копіювання. Виділіть посилання вручну.");
  }
}

export function ShareResultButton({ tenantId }: { tenantId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Share2 className="mr-1.5 h-3.5 w-3.5" />
          Поділитися результатом
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Поділитися результатом</DialogTitle>
          <DialogDescription>
            Публічна картка показує суму, кількість замовлень і період. Товари, покупці та назва
            магазину на неї не потрапляють, якщо ви самі не додасте назву.
          </DialogDescription>
        </DialogHeader>
        {open && <SharePanelBody key={tenantId} tenantId={tenantId} />}
      </DialogContent>
    </Dialog>
  );
}

function SharePanelBody({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const [showBrand, setShowBrand] = useState(false);
  const queryKey = ["result-share-panel", tenantId];

  const panel = useQuery({
    queryKey,
    queryFn: async (): Promise<SharePanel> => {
      const { data, error } = await supabase.rpc("get_result_share_panel", {
        _tenant_id: tenantId,
      });
      if (error) throw new Error(error.message);
      return sharePanelSchema.parse(data);
    },
  });
  const create = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.rpc("create_result_card", {
        _tenant_id: tenantId,
        _show_brand: showBrand,
      });
      if (error) throw new Error(error.message);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey }),
    onError: (e) => toast.error(shareErrorText(e)),
  });
  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.rpc("revoke_result_card", { _card_id: id });
      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      toast.success("Картку закрито, посилання більше не працює");
      return qc.invalidateQueries({ queryKey });
    },
    onError: (e) => toast.error(shareErrorText(e)),
  });

  if (panel.isLoading) return <Skeleton className="h-56 w-full" />;
  if (!panel.data) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-destructive">{shareErrorText(panel.error)}</p>
        <Button size="sm" variant="outline" onClick={() => void panel.refetch()}>
          Спробувати ще раз
        </Button>
      </div>
    );
  }

  const { stats, cards, rules, rewards, is_demo, visitors_needed } = panel.data;
  if (is_demo) {
    return (
      <p className="text-sm text-muted-foreground">
        {shareErrorText(new Error("demo_workspace"))} Підключіть свій магазин, щоб ділитися
        справжнім результатом.
      </p>
    );
  }
  const latest = cards[0];

  return (
    <div className="min-w-0 space-y-5">
      {stats.status === "ok" ? (
        <section className="rounded-xl border border-border p-4">
          <p className="text-3xl font-bold tracking-tight text-foreground">
            +{formatCardAmount(stats.revenue_cents, stats.currency)}
          </p>
          <p className="text-sm text-muted-foreground">
            за {stats.period_days} днів, {stats.orders_count}{" "}
            {plural(stats.orders_count, "замовлення", "замовлення", "замовлень")} за промокодами
            агентів і після їхніх повідомлень
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Switch id="share-brand" checked={showBrand} onCheckedChange={setShowBrand} />
              <Label htmlFor="share-brand">Показати назву магазину</Label>
            </div>
            <Button size="sm" disabled={create.isPending} onClick={() => create.mutate()}>
              {create.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {latest ? "Створити нову картку" : "Створити картку"}
            </Button>
          </div>
        </section>
      ) : (
        <section className="rounded-xl border border-dashed border-border p-4 text-sm">
          <p className="font-medium text-foreground">Для картки ще замало даних</p>
          <p className="mt-1 text-muted-foreground">
            Потрібно щонайменше {stats.orders_needed} оплачені замовлення від дій агентів за{" "}
            {stats.period_days} днів, зараз {stats.orders_count}. Схваліть пропозиції агентів, і
            картка з&apos;явиться тут.
          </p>
        </section>
      )}

      {latest && (
        <section className="space-y-3">
          <img
            src={resultImagePath(latest.token)}
            width={1200}
            height={630}
            alt={`Картка: +${formatCardAmount(latest.revenue_cents, latest.currency)}`}
            className="h-auto w-full rounded-xl border border-border"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => void copy(window.location.origin + resultPath(latest.token))}
            >
              <Copy className="mr-1.5 h-3.5 w-3.5" />
              Копіювати посилання
            </Button>
            <Button asChild size="sm" variant="outline">
              <a href={resultImagePath(latest.token)} download="marq-result.png">
                <Download className="mr-1.5 h-3.5 w-3.5" />
                Завантажити PNG
              </a>
            </Button>
            {shareTargets(
              window.location.origin + resultPath(latest.token),
              `+${formatCardAmount(latest.revenue_cents, latest.currency)} завдяки MARQ`,
            ).map((s) => (
              <Button key={s.name} asChild size="sm" variant="outline">
                <a href={s.href} target="_blank" rel="noopener noreferrer">
                  {s.name}
                </a>
              </Button>
            ))}
          </div>
          <ul className="divide-y divide-border text-sm">
            {cards.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-2 py-2">
                <a
                  href={resultPath(c.token)}
                  target="_blank"
                  rel="noreferrer"
                  className="underline-offset-4 hover:underline"
                >
                  {new Date(c.created_at).toLocaleDateString("uk-UA")}, +
                  {formatCardAmount(c.revenue_cents, c.currency)}
                </a>
                <span className="flex items-center gap-2 text-muted-foreground">
                  <Eye className="h-3.5 w-3.5" aria-hidden />
                  <span aria-label="Відвідувачів">{c.visitors}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={revoke.isPending}
                    onClick={() => revoke.mutate(c.id)}
                  >
                    <XCircle className="mr-1 h-3.5 w-3.5" />
                    Закрити
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-3 rounded-xl bg-muted/50 p-4 text-sm">
        <h3 className="flex items-center gap-1.5 font-semibold text-foreground">
          <Gift className="h-4 w-4 text-primary" />
          Бонуси для ваших агентів
        </h3>
        <ul className="space-y-1 text-muted-foreground">
          {rules.result_share && (
            <li>
              +{actionsText(rules.result_share.ai_actions)} раз на місяць, коли опубліковану картку
              відкриють {visitors_needed} різні відвідувачі.
            </li>
          )}
          {rules.store_referral && (
            <li>
              +{actionsText(rules.store_referral.ai_actions)} за кожен запрошений магазин після його
              першої оплати.
            </li>
          )}
        </ul>
        <InviteLink tenantId={tenantId} />
        {rewards.map((r) => (
          <div key={r.id} className="flex items-center justify-between gap-2">
            <span>
              {r.kind === "result_share" ? "Публікація результату" : "Запрошений магазин"},{" "}
              {new Date(r.created_at).toLocaleDateString("uk-UA")}
            </span>
            <Badge variant={r.status === "GRANTED" ? "default" : "outline"}>
              +{r.ai_actions} {r.status === "GRANTED" ? "нараховано" : "нараховується"}
            </Badge>
          </div>
        ))}
      </section>
    </div>
  );
}

function InviteLink({ tenantId }: { tenantId: string }) {
  const code = useQuery({
    queryKey: ["store-referral-code", tenantId],
    staleTime: Infinity,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_or_create_store_referral_code", {
        _tenant_id: tenantId,
      });
      if (error) throw new Error(error.message);
      return data;
    },
  });
  if (code.isLoading) return <Skeleton className="h-8 w-full" />;
  if (!code.data) {
    return <p className="text-destructive">Не вдалося отримати посилання для запрошення.</p>;
  }
  const url = window.location.origin + referralPath(code.data);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="min-w-0 flex-1 basis-48 truncate rounded bg-background px-2 py-1.5 text-xs">
        {url}
      </code>
      <Button size="sm" variant="outline" onClick={() => void copy(url)}>
        <Copy className="mr-1.5 h-3.5 w-3.5" />
        Запросити колегу
      </Button>
    </div>
  );
}
