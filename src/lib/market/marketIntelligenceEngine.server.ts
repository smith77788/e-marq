/**
 * MarketIntelligenceEngine: знеособлені бенчмарки ніш.
 *
 * Агрегація й правила анонімності живуть у БД (refresh_market_benchmarks, щотижневий
 * pg_cron): сирі замовлення магазинів ніколи не залишають Postgres. Тут — читання для
 * агентів. Кабінет власника викликає get_market_radar зі своїм JWT.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { buildMarketContext, type MarketContext } from "./promptContext";
import { marketRadarSchema, type MarketRadar } from "./radar";

export const MarketIntelligenceEngine = {
  async getRadar(tenantId: string): Promise<MarketRadar> {
    const { data, error } = await supabaseAdmin.rpc("market_radar_for", { _tenant_id: tenantId });
    if (error) throw new Error(`market_radar_for: ${error.message}`);
    return marketRadarSchema.parse(data);
  },

  /** Перевірку доступу до магазину робить той, хто викликає. */
  async getMarketContext(tenantId: string): Promise<MarketContext> {
    return buildMarketContext(await MarketIntelligenceEngine.getRadar(tenantId));
  },
};

export const getMarketContext = MarketIntelligenceEngine.getMarketContext;
