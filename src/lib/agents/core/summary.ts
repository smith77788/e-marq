/**
 * Математична сводка, яку отримують агенти. Усі числа пораховані в базі функцією
 * get_agent_summary; сирих замовлень і контактів клієнтів тут немає.
 */
import { z } from "zod";

const count = z.number().int().min(0);

const dormantCustomerSchema = z.object({
  customer_id: z.string().uuid(),
  recency_days: count,
  frequency: count,
  avg_order_cents: count,
  /** Звичайний інтервал між покупками; null, якщо покупка була одна. */
  cycle_days: z.number().min(0).nullable(),
});
export type DormantCustomer = z.infer<typeof dormantCustomerSchema>;

const productDemandSchema = z.object({
  product_id: z.string().uuid(),
  name: z.string(),
  price_cents: count,
  stock: z.number().int(),
  /** Собівартість одиниці; null, якщо власник її не вказав. */
  unit_cost_cents: count.nullable(),
  /** Найбільша знижка, за якої ціна не нижча за собівартість і мінімальну маржу. */
  max_discount_pct: z.number().int().min(0).max(100),
  units_sold: count,
  velocity_per_day: z.number().min(0),
  /** Уже замовлено в постачальника за відкритими заявками. */
  units_on_order: count,
  lead_time_days: count.nullable(),
});
export type ProductDemand = z.infer<typeof productDemandSchema>;

const productPairSchema = z.object({
  product_a_id: z.string().uuid(),
  product_b_id: z.string().uuid(),
  orders_a: count,
  orders_b: count,
  co_orders: count,
  lift: z.number().min(0),
});
export type ProductPair = z.infer<typeof productPairSchema>;

const historySchema = z.object({ sent: count, converted: count });

export const agentSummarySchema = z.object({
  tenant_id: z.string().uuid(),
  brand_name: z.string(),
  window_days: z.number().int().min(1),
  paid_orders: count,
  /** Лише досяжні: згода на маркетинг, є канал, давно не писали. */
  dormant_customers: z.array(dormantCustomerSchema),
  /** Скільки кампаній-повідомлень було й скільки з них дали покупку. */
  winback_history: historySchema,
  upsell_history: historySchema,
  products: z.array(productDemandSchema),
  pairs: z.array(productPairSchema),
  /** Клієнти з дозволом і каналом, які купили A, але не купували B. */
  cross_sell: z.array(
    z.object({
      bought_product_id: z.string().uuid(),
      target_product_id: z.string().uuid(),
      customer_ids: z.array(z.string().uuid()),
    }),
  ),
  /** Знижка на весь каталог, наприклад промокод без списку товарів. */
  catalogue_max_discount_pct: z.number().int().min(0).max(100),
  /** false — магазин зовнішній, і промокод MARQ у ньому не спрацює. */
  promo_codes_supported: z.boolean(),
});
export type AgentSummary = z.infer<typeof agentSummarySchema>;
