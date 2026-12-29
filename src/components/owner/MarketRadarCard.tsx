/** «Ринковий радар»: показники магазину поруч зі знеособленою статистикою його ніші. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Radar } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/integrations/supabase/client";
import {
  MARKET_NICHES,
  MARKET_REGIONS,
  NICHE_LABELS,
  REGION_LABELS,
  type MarketNiche,
  type MarketRegion,
} from "@/lib/market/profile";
import {
  buildRadarView,
  formatGap,
  formatMarketValue,
  marketRadarSchema,
  WEEKDAYS,
  type Comparison,
  type MarketRadar,
} from "@/lib/market/radar";
import { cn } from "@/lib/utils";

const MAX_CATEGORIES = 5;

export function MarketRadarCard({ tenantId }: { tenantId: string }) {
  const [editing, setEditing] = useState(false);
  const queryKey = ["market-radar", tenantId];
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey,
    staleTime: 10 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_market_radar", { _tenant_id: tenantId });
      if (error) throw error;
      return marketRadarSchema.parse(data);
    },
  });

  if (isLoading) return <Skeleton className="h-56 w-full rounded-xl" />;

  const needsProfile = !!data && (!data.niche || !data.region);
  return (
    <Card data-testid="market-radar">
      <CardHeader className="flex-row items-start justify-between gap-3 space-y-0 pb-3">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <Radar className="h-4 w-4 text-primary" aria-hidden />
            Ринковий радар
          </CardTitle>
          <CardDescription>
            {data?.niche && data.region
              ? `${NICHE_LABELS[data.niche]}, ${REGION_LABELS[data.region]}`
              : "Де ви випереджаєте магазини своєї ніші, а де відстаєте"}
          </CardDescription>
        </div>
        {data && !needsProfile && !editing && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Змінити нішу або регіон"
            onClick={() => setEditing(true)}
          >
            <Pencil className="h-4 w-4" />
          </Button>
        )}
      </CardHeader>
      <CardContent>
        {isError || !data ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
            Не вдалося завантажити порівняння з ринком.
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              Спробувати ще раз
            </Button>
          </div>
        ) : needsProfile || editing ? (
          <ProfileForm tenantId={tenantId} radar={data} onClose={() => setEditing(false)} />
        ) : (
          <RadarBody radar={data} />
        )}
      </CardContent>
    </Card>
  );
}

function ProfileForm({
  tenantId,
  radar,
  onClose,
}: {
  tenantId: string;
  radar: MarketRadar;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [niche, setNiche] = useState<MarketNiche | null>(radar.niche);
  const [region, setRegion] = useState<MarketRegion | null>(radar.region);
  const [share, setShare] = useState(radar.share);

  const save = useMutation({
    mutationFn: async (p: { niche: MarketNiche; region: MarketRegion }) => {
      const { data, error } = await supabase.rpc("set_market_profile", {
        _tenant_id: tenantId,
        _niche: p.niche,
        _region: p.region,
        _share: share,
      });
      if (error) throw error;
      return marketRadarSchema.parse(data);
    },
    onSuccess: (next) => {
      qc.setQueryData(["market-radar", tenantId], next);
      onClose();
    },
    onError: () => toast.error("Не вдалося зберегти нішу. Спробуйте ще раз."),
  });

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (niche && region) save.mutate({ niche, region });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="market-niche">Що ви продаєте</Label>
          <Select value={niche ?? ""} onValueChange={(v) => setNiche(v as MarketNiche)}>
            <SelectTrigger id="market-niche">
              <SelectValue placeholder="Оберіть нішу" />
            </SelectTrigger>
            <SelectContent>
              {MARKET_NICHES.map((n) => (
                <SelectItem key={n} value={n}>
                  {NICHE_LABELS[n]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="market-region">Де більшість покупців</Label>
          <Select value={region ?? ""} onValueChange={(v) => setRegion(v as MarketRegion)}>
            <SelectTrigger id="market-region">
              <SelectValue placeholder="Оберіть регіон" />
            </SelectTrigger>
            <SelectContent>
              {MARKET_REGIONS.map((r) => (
                <SelectItem key={r} value={r}>
                  {REGION_LABELS[r]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="flex items-start gap-3">
        <Switch id="market-share" checked={share} onCheckedChange={setShare} />
        <div>
          <Label htmlFor="market-share">Враховувати мій магазин у статистиці ніші</Label>
          <p className="mt-1 text-xs text-muted-foreground">
            Інші магазини бачать лише округлений показник щонайменше п'яти власників. Назва, товари
            й клієнти нікому не передаються.
          </p>
        </div>
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!niche || !region || save.isPending}>
          {save.isPending ? "Рахуємо ваші показники…" : "Порівняти з ринком"}
        </Button>
        {radar.niche && radar.region && (
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Скасувати
          </Button>
        )}
      </div>
    </form>
  );
}

function RadarBody({ radar }: { radar: MarketRadar }) {
  const { comparisons, categories, bestViberDay } = buildRadarView(radar);
  const ahead = comparisons.filter((c) => c.verdict === "ahead");
  const behind = comparisons.filter((c) => c.verdict === "behind");
  const even = comparisons.filter((c) => c.verdict === "even");
  const open = comparisons.filter((c) => c.verdict === null);
  const compared = comparisons.length - open.length;
  const hasMarket = radar.rows.some((r) => r.market !== null);

  return (
    <div className="space-y-5">
      {!hasMarket && (
        <p className="text-sm text-muted-foreground">
          {radar.niche === "other"
            ? "Для змішаного асортименту порівняння немає: оберіть нішу, яка дає вам найбільше продажів."
            : "У вашій ніші поки замало магазинів для чесного порівняння: потрібно щонайменше п'ять власників. Радар оновлюється щопонеділка."}
        </p>
      )}
      {hasMarket && compared === 0 && (
        <p className="text-sm text-muted-foreground">
          Ринок уже відомий, а ваших даних поки замало. Порівняння з'явиться, щойно набереться
          історія замовлень.
        </p>
      )}
      <Group title="Відстаєте від ринку" items={behind} />
      <Group title="Випереджаєте ринок" items={ahead} />
      <Group title="На рівні ринку" items={even} />
      <Group title={compared > 0 ? "Поки без порівняння" : "Показники"} items={open} />

      {categories.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-medium">Попит за категоріями в ніші, 28 днів</h3>
          <ul className="flex flex-wrap gap-2">
            {categories.slice(0, MAX_CATEGORIES).map((c) => (
              <li key={c.category}>
                <Badge variant="outline" className="font-normal">
                  {c.category} {formatMarketValue("change", c.market, "")}
                  {c.own !== null && (
                    <span className="ml-1 text-muted-foreground">
                      (у вас {formatMarketValue("change", c.own, "")})
                    </span>
                  )}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      )}
      {bestViberDay && (
        <p className="text-sm">
          Найкращий день для Viber-розсилок у ніші: {WEEKDAYS[bestViberDay.weekday - 1]}, конверсія{" "}
          {formatMarketValue("share", bestViberDay.market, "")}.
        </p>
      )}
      {radar.snapshot_date && hasMarket && (
        <p className="text-xs text-muted-foreground">
          «Ринок» — типовий магазин ніші за знеособленими даними MARQ. Оновлено{" "}
          {new Date(radar.snapshot_date).toLocaleDateString("uk-UA")}.
          {!radar.verified && " Ваш магазин увійде до статистики після перевірки."}
        </p>
      )}
    </div>
  );
}

function Group({ title, items }: { title: string; items: Comparison[] }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h3 className="mb-1 text-sm font-medium">{title}</h3>
      <ul className="divide-y divide-border">
        {items.map((c) => (
          <li
            key={`${c.metric}:${c.currency}`}
            className="grid grid-cols-2 items-baseline gap-x-4 gap-y-1 py-2 text-sm sm:grid-cols-[minmax(0,2fr)_1fr_1fr_minmax(0,1.4fr)]"
          >
            <div className="col-span-2 sm:col-span-1">
              {c.label}
              <span className="block text-xs text-muted-foreground">{c.hint}</span>
            </div>
            <Value label="Ви" unit={c.unit} value={c.own} currency={c.currency} strong />
            <Value
              label={c.scope === "ALL" ? "Ринок, усі регіони" : "Ринок"}
              unit={c.unit}
              value={c.market}
              currency={c.currency}
            />
            <div
              className={cn(
                "col-span-2 text-sm sm:col-span-1 sm:text-right",
                c.verdict === "ahead" && "text-success",
                c.verdict === "behind" && "text-destructive",
                c.verdict === "even" && "text-muted-foreground",
              )}
            >
              {formatGap(c)}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Value({
  label,
  unit,
  value,
  currency,
  strong,
}: {
  label: string;
  unit: Comparison["unit"];
  value: number | null;
  currency: string;
  strong?: boolean;
}) {
  return (
    <div>
      <span className="block text-xs text-muted-foreground">{label}</span>
      <span className={cn("tabular-nums", strong && "font-semibold")}>
        {value === null ? "замало даних" : formatMarketValue(unit, value, currency)}
      </span>
    </div>
  );
}
