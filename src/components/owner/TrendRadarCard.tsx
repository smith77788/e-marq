/** «Радар трендів»: зовнішній інтерес до товарів магазину поруч із його власними продажами. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { supabase } from "@/integrations/supabase/client";
import type { TrendSignal } from "@/lib/trends/signals";

const VISIBLE = 8;

async function post<T>(path: string, body: unknown): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const res = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${data.session?.access_token ?? ""}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !json) throw new Error(json?.error ?? `HTTP ${res.status}`);
  return json;
}

const NO_DATA: Record<string, string> = {
  short_history: "збираємо історію",
  gaps: "у джерелі є пропуски",
  too_few_views: "тему читають надто рідко для висновків",
  stale: "джерело давно не оновлювалось",
};
const SAVE_ERRORS: Record<string, string> = {
  article_not_found: "Такої статті у Вікіпедії немає. Скопіюйте точну назву.",
  source_unavailable: "Вікіпедія зараз не відповідає. Спробуйте за кілька хвилин.",
  country_not_supported: "Для країни вашого магазину джерела сигналів ще немає.",
};

/** Сплески першими, далі за силою зростання, наприкінці теми без даних. */
function rank(s: TrendSignal): number {
  if (s.reading.status !== "ok") return -1;
  return (s.reading.spike ? 1000 : 0) + s.reading.ratio;
}

function changeLabel(ratio: number): string {
  const pct = Math.round((ratio - 1) * 100);
  if (pct === 0) return "як зазвичай";
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct)}% до звичайного`;
}

export function TrendRadarCard({ tenantId }: { tenantId: string }) {
  const [showAll, setShowAll] = useState(false);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["trend-radar", tenantId],
    queryFn: () => post<{ signals: TrendSignal[] }>("/api/trends/radar", { tenant_id: tenantId }),
    staleTime: 10 * 60_000,
  });
  const signals = [...(data?.signals ?? [])].sort((a, b) => rank(b) - rank(a));
  const shown = showAll ? signals : signals.slice(0, VISIBLE);

  return (
    <Card data-testid="trend-radar">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <TrendingUp className="h-4 w-4 text-primary" />
          Радар трендів
        </CardTitle>
        <CardDescription>
          Як змінився інтерес до ваших товарів за тиждень, за відкритою статистикою Вікіпедії. Це
          інтерес, а не продажі, тому пропозицію щодо ціни чи закупівлі ви отримаєте лише тоді, коли
          її підтверджують і ваші замовлення.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading && <Skeleton className="h-24 w-full" />}
        {isError && (
          <div className="flex items-center justify-between gap-3 text-sm">
            <span>Не вдалося завантажити радар.</span>
            <Button size="sm" variant="outline" onClick={() => void refetch()}>
              Спробувати ще раз
            </Button>
          </div>
        )}
        {data && signals.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Тем поки немає. Раз на день система підбирає їх для ваших товарів, починаючи з тих, що
            продаються найкраще.
          </p>
        )}
        <ul className="divide-y">
          {shown.map((s) => (
            <SignalRow key={s.product.product_id} signal={s} tenantId={tenantId} />
          ))}
        </ul>
        {signals.length > VISIBLE && (
          <Button size="sm" variant="ghost" className="mt-2" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Згорнути" : `Показати всі (${signals.length})`}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function SignalRow({ signal: s, tenantId }: { signal: TrendSignal; tenantId: string }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(s.topic.title);
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (article: string | null) =>
      post("/api/trends/topic", { tenant_id: tenantId, product_id: s.product.product_id, article }),
    onSuccess: () => {
      setEditing(false);
      toast.success("Збережено. Дані нової теми зʼявляться після наступного збору.");
      void queryClient.invalidateQueries({ queryKey: ["trend-radar", tenantId] });
    },
    onError: (e: Error) => toast.error(SAVE_ERRORS[e.message] ?? "Не вдалося зберегти тему."),
  });
  const r = s.reading;

  return (
    <li className="py-3" data-testid="trend-row">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{s.product.name}</p>
          <p className="text-xs text-muted-foreground">
            Тема:{" "}
            <a className="underline" href={s.topic.url} target="_blank" rel="noreferrer">
              {s.topic.title}
            </a>
            {s.topic.chosen_by === "ai" && " (підібрано ШІ)"}. Продано: {s.product.units_7d} шт. за
            7 днів, {s.product.units_prior_28d} шт. за 28 днів до того.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {r.status === "ok" ? (
            <Badge variant={r.spike ? "default" : "outline"}>
              {r.spike ? "Сплеск: " : ""}
              {changeLabel(r.ratio)}
            </Badge>
          ) : (
            <Badge variant="secondary">{NO_DATA[r.reason] ?? "мало даних"}</Badge>
          )}
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Змінити тему для ${s.product.name}`}
            onClick={() => setEditing((v) => !v)}
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {editing && (
        <form
          className="mt-2 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) save.mutate(title.trim());
          }}
        >
          <Input
            className="h-9 max-w-xs"
            value={title}
            maxLength={200}
            aria-label="Назва статті у Вікіпедії"
            onChange={(e) => setTitle(e.target.value)}
          />
          <Button size="sm" type="submit" disabled={save.isPending}>
            Зберегти
          </Button>
          <Button
            size="sm"
            type="button"
            variant="ghost"
            disabled={save.isPending}
            onClick={() => save.mutate(null)}
          >
            Не стежити
          </Button>
        </form>
      )}
    </li>
  );
}
