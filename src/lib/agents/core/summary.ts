/**
 * Математична сводка, яку отримують агенти. Усі числа вже пораховані в БД
 * або чистими функціями аналітики; сирих таблиць тут немає.
 */
import type { TrendSignal } from "@/lib/trends/signals";

export type DormantCustomer = {
  customer_id: string;
  recency_days: number;
  frequency: number;
  avg_order_cents: number;
  /** Звичайний інтервал між покупками; null, якщо покупка була одна. */
  cycle_days: number | null;
};

export type ProductDemand = {
  product_id: string;
  name: string;
  price_cents: number;
  stock: number;
  /** Собівартість одиниці; null, якщо власник її не вказав. */
  unit_cost_cents: number | null;
  units_sold: number;
  velocity_per_day: number;
  /** Уже замовлено в постачальника за відкритими заявками. */
  units_on_order: number;
  lead_time_days: number | null;
};

export type ProductPair = {
  product_a_id: string;
  product_b_id: string;
  orders_a: number;
  orders_b: number;
  co_orders: number;
  lift: number;
};

/** Клієнти з дозволом і каналом, які купили A, але не купували B. */
export type CrossSellAudience = {
  bought_product_id: string;
  target_product_id: string;
  customer_ids: string[];
};

export type AgentSummary = {
  tenant_id: string;
  brand_name: string;
  window_days: number;
  paid_orders: number;
  /** Лише досяжні: згода на маркетинг, є канал, давно не писали. */
  dormant_customers: DormantCustomer[];
  /** Скільки кампаній-повідомлень було й скільки з них дали покупку. */
  winback_history: { sent: number; converted: number };
  upsell_history: { sent: number; converted: number };
  products: ProductDemand[];
  pairs: ProductPair[];
  cross_sell: CrossSellAudience[];
  /** Зовнішні сигнали попиту на товари магазину; порожньо, поки тем немає. */
  trends: TrendSignal[];
  /** false — магазин зовнішній, і промокод MARQ у ньому не спрацює. */
  promo_codes_supported: boolean;
};
