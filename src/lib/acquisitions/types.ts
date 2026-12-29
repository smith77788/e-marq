import { z } from "zod";

const cents = z.number().int();
const count = z.number().int().nonnegative();

/** Output of the SQL function get_asset_facts(). Aggregates only, no customer data. */
export const assetFactsSchema = z.object({
  as_of: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** The last 24 complete months, oldest first. */
  months: z
    .array(z.object({ month: z.string(), revenue_cents: cents.nonnegative(), orders: count }))
    .length(24),
  first_order_at: z.string().nullable(),
  orders_12m_all_currencies: count,
  item_net_cents: cents.nonnegative(),
  costed_net_cents: cents.nonnegative(),
  costed_cost_cents: cents.nonnegative(),
  retention_cohort: count,
  retention_returned: count,
  reachable_customers: count,
  contacted_90d: count,
  lapsed_reachable: count,
  traffic_since: z.string().nullable(),
  sessions_recent_90d: count,
  sessions_prior_90d: count,
  orders_recent_90d: count,
  recorded_ad_spend_12m_cents: cents.nullable(),
  recorded_ad_spend_months: count,
  declared_ad_spend_monthly_cents: cents.nonnegative(),
  declared_fixed_costs_monthly_cents: cents.nonnegative(),
  declared_net_debt_cents: cents,
});
export type AssetFacts = z.infer<typeof assetFactsSchema>;

const range = z.object({ low: z.number(), base: z.number(), high: z.number() });
export type Range = z.infer<typeof range>;

export const GAP_KEYS = [
  "history_under_12_months",
  "no_sales",
  "mixed_currencies",
  "product_costs_missing",
  "discount_rate_missing",
] as const;

export const CRITERION_KEYS = ["retention", "marketing", "traffic", "uplift"] as const;

const criterionSchema = z.object({
  key: z.enum(CRITERION_KEYS),
  value: z.number().nullable(),
  threshold: z.number(),
  /** null: there is not enough data to say. Never counts as passed. */
  passed: z.boolean().nullable(),
});
export type Criterion = z.infer<typeof criterionSchema>;

const assumptionsSchema = z.object({
  discount_rate: z.number(),
  terminal_growth: z.number(),
  tax_rate: z.number(),
  working_capital_ratio: z.number(),
  cost_inflation: z.number(),
  growth_spread: z.number(),
  rate_spread: z.number(),
});
export type Assumptions = z.infer<typeof assumptionsSchema>;

export const valuationResultSchema = z.object({
  status: z.enum(["ok", "insufficient_data"]),
  gaps: z.array(z.enum(GAP_KEYS)),
  assumptions: assumptionsSchema.nullable(),
  metrics: z
    .object({
      revenue_12m_cents: z.number(),
      gross_margin: z.number(),
      ad_ratio: z.number(),
      ad_spend_source: z.enum(["recorded", "declared"]),
      profit_12m_cents: z.number(),
      growth: z.number(),
      growth_known: z.boolean(),
    })
    .nullable(),
  enterprise_cents: range.nullable(),
  equity_cents: range.nullable(),
  /** Pre-tax profit over 60 days now, and with the modelled improvement. A forecast. */
  uplift: z
    .object({
      profit_60d_cents: z.number(),
      gain_60d_cents: range,
      multiple: range.nullable(),
      traffic_counted: z.boolean(),
    })
    .nullable(),
  criteria: z.array(criterionSchema),
  is_candidate: z.boolean(),
});
export type ValuationResult = z.infer<typeof valuationResultSchema>;
