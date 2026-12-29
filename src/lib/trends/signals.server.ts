/** Сигнали одного магазину: теми його товарів, збережений ряд і власні продажі. */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { HISTORY_DAYS, isoDay, readTrend, type DailyViews } from "./detect";
import { articleUrl, type TrendSignal } from "./signals";

const DAY_MS = 86_400_000;
const TOPICS_PER_QUERY = 10;

async function loadSeries(topicIds: string[], since: string): Promise<Map<string, DailyViews[]>> {
  const series = new Map<string, DailyViews[]>();
  // Невеликі порції, щоб відповідь не вперлася в ліміт 1000 рядків PostgREST.
  for (let i = 0; i < topicIds.length; i += TOPICS_PER_QUERY) {
    const { data, error } = await supabaseAdmin
      .from("trend_observations")
      .select("topic_id, day, views")
      .in("topic_id", topicIds.slice(i, i + TOPICS_PER_QUERY))
      .gte("day", since)
      .limit(1000);
    if (error) throw new Error(`trend_observations: ${error.message}`);
    for (const r of data ?? []) {
      const rows = series.get(r.topic_id) ?? [];
      rows.push({ day: r.day, views: r.views });
      series.set(r.topic_id, rows);
    }
  }
  return series;
}

export async function loadTrendSignals(tenantId: string, now = new Date()): Promise<TrendSignal[]> {
  const { data, error } = await supabaseAdmin.rpc("get_trend_products", {
    _tenant_id: tenantId,
    _as_of: now.toISOString(),
  });
  if (error) throw new Error(`get_trend_products: ${error.message}`);
  const products = data ?? [];
  if (products.length === 0) return [];

  const topicIds = [...new Set(products.map((p) => p.topic_id))];
  // Запас у 10 днів на затримку публікації даних.
  const series = await loadSeries(topicIds, isoDay(now.getTime() - (HISTORY_DAYS + 10) * DAY_MS));
  const readings = new Map(topicIds.map((id) => [id, readTrend(series.get(id) ?? [], now)]));

  return products.flatMap((p) => {
    const reading = readings.get(p.topic_id);
    if (!reading) return [];
    return [
      {
        product: {
          product_id: p.product_id,
          name: p.name,
          price_cents: p.price_cents,
          currency: p.currency,
          stock: p.stock,
          has_variants: p.has_variants,
          lead_time_days: p.lead_time_days,
          units_on_order: Number(p.units_on_order),
          price_change_active: p.price_change_active,
          units_7d: Number(p.units_7d),
          units_prior_28d: Number(p.units_prior_28d),
        },
        topic: {
          id: p.topic_id,
          title: p.article,
          url: articleUrl(p.project, p.article),
          chosen_by: p.chosen_by === "owner" ? ("owner" as const) : ("ai" as const),
        },
        reading,
      },
    ];
  });
}
