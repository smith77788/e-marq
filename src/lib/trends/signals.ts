/** Спільні типи радару: сервер рахує, агент і кабінет лише читають. */
import type { TrendReading } from "./detect";

export type TrendProduct = {
  product_id: string;
  name: string;
  price_cents: number;
  currency: string;
  stock: number;
  has_variants: boolean;
  lead_time_days: number | null;
  units_on_order: number;
  price_change_active: boolean;
  /** Продано за останні 7 днів і за 28 днів перед ними. */
  units_7d: number;
  units_prior_28d: number;
};

export type TrendSignal = {
  product: TrendProduct;
  topic: { id: string; title: string; url: string; chosen_by: "ai" | "owner" };
  reading: TrendReading;
};

export const articleUrl = (project: string, article: string) =>
  `https://${project}/wiki/${encodeURIComponent(article.replaceAll(" ", "_"))}`;
