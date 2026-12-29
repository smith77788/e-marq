/** Бенчмарки ніш для супер-адміна: що вже опубліковано і де бракує магазинів. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { supabase } from "@/integrations/supabase/client";
import {
  marketNicheSchema,
  marketRegionSchema,
  NICHE_LABELS,
  REGION_LABELS,
} from "@/lib/market/profile";
import { formatMarketValue, METRICS, type MarketMetric } from "@/lib/market/radar";

const overviewSchema = z.object({
  min_stores: z.number(),
  snapshot_date: z.string().nullable(),
  without_niche: z.number(),
  coverage: z.array(
    z.object({ niche: marketNicheSchema, region: marketRegionSchema, stores: z.number() }),
  ),
  benchmarks: z.array(
    z.object({
      niche: marketNicheSchema,
      region: marketRegionSchema.or(z.literal("ALL")),
      metric: z.string(),
      currency: z.string(),
      value: z.number(),
      stores_band: z.string(),
    }),
  ),
});
type Overview = z.infer<typeof overviewSchema>;
type Benchmark = Overview["benchmarks"][number];

const COLUMNS: MarketMetric[] = ["aov", "ltv_365", "site_conversion", "return_rate"];
const regionLabel = (r: Benchmark["region"]) => (r === "ALL" ? "Усі регіони" : REGION_LABELS[r]);

export function MarketBenchmarks() {
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["market-overview"],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_market_overview");
      if (error) throw error;
      return overviewSchema.parse(data);
    },
  });
  const refresh = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.rpc("refresh_market_benchmarks");
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Бенчмарки перераховано");
      void qc.invalidateQueries({ queryKey: ["market-overview"] });
    },
    onError: () => toast.error("Не вдалося перерахувати бенчмарки"),
  });

  if (isLoading) return <Skeleton className="h-32 w-full" />;
  if (isError || !data) {
    return <p className="text-sm text-destructive">Не вдалося завантажити бенчмарки ніш.</p>;
  }

  const cells = new Map<string, Benchmark[]>();
  for (const b of data.benchmarks) {
    const key = `${b.niche}:${b.region}`;
    cells.set(key, [...(cells.get(key) ?? []), b]);
  }
  const waiting = data.coverage.filter((c) => !cells.has(`${c.niche}:${c.region}`));

  return (
    <section className="space-y-3 text-sm" data-testid="market-benchmarks">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Знеособлені бенчмарки ніш</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
        >
          {refresh.isPending ? "Рахуємо…" : "Перерахувати"}
        </Button>
      </div>
      {cells.size === 0 ? (
        <p className="text-muted-foreground">
          Жодна ніша ще не має даних від {data.min_stores} власників, тому показників поки немає.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-left">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-normal">Ніша</th>
                {COLUMNS.map((m) => (
                  <th key={m} className="py-1 pr-3 text-right font-normal">
                    {METRICS[m].label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {[...cells.values()].map((rows) => (
                <tr key={`${rows[0].niche}:${rows[0].region}`}>
                  <td className="py-2 pr-3">
                    {NICHE_LABELS[rows[0].niche]}
                    <span className="block text-xs text-muted-foreground">
                      {regionLabel(rows[0].region)}
                    </span>
                  </td>
                  {COLUMNS.map((m) => {
                    const found = rows.filter((r) => r.metric === m);
                    return (
                      <td key={m} className="py-2 pr-3 text-right tabular-nums">
                        {found.length === 0
                          ? "—"
                          : found
                              .map((r) => formatMarketValue(METRICS[m].unit, r.value, r.currency))
                              .join(" · ")}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {waiting.length > 0 && (
        <p className="text-muted-foreground">
          Ще збираємо:{" "}
          {waiting
            .map(
              (c) =>
                `${NICHE_LABELS[c.niche]}, ${REGION_LABELS[c.region]} (власників: ${c.stores})`,
            )
            .join("; ")}
          .
        </p>
      )}
      {data.without_niche > 0 && (
        <p className="text-muted-foreground">
          Активних магазинів без обраної ніші: {data.without_niche}. Власник обирає її в блоці
          «Ринковий радар».
        </p>
      )}
    </section>
  );
}
