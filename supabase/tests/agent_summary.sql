-- The agents' mathematical summary, checked against numbers counted by hand.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/agent_summary.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id, status) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'sum-a', 'A', '00000000-0000-0000-0000-0000000000a1', 'active'),
  ('00000000-0000-0000-0000-00000000000b', 'sum-b', 'B', '00000000-0000-0000-0000-0000000000a1', 'active');
SELECT set_config('marq.bulk_import', 'on', true);
INSERT INTO public.products (id, tenant_id, sku, name, price_cents, stock, currency, metadata) VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'TEA', 'Чай', 10000, 5, 'UAH', '{"lead_time_days":"10"}'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', 'CUP', 'Чашка', 20000, 50, 'UAH', '{}'),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'TEA', 'Чужий чай', 10000, 5, 'UAH', '{}');
INSERT INTO public.product_economics (tenant_id, product_id, cogs_cents)
VALUES ('00000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000001', 5000);
INSERT INTO public.customers (id, tenant_id, email, consent_marketing)
SELECT ('20000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, '00000000-0000-0000-0000-00000000000a',
       n || '@test.invalid', n <> 3 FROM generate_series(1, 12) n;

DO $$ BEGIN
  ASSERT public.get_agent_summary('00000000-0000-0000-0000-00000000000a') @> '{"status":"insufficient_data","total_orders":0}', 'empty store';
END $$;

-- 40 orders of one tea over 80 days; every fourth also has a cup. Customers 1..10 in turn:
-- each buys every 20 days and last bought 2..20 days ago.
INSERT INTO public.orders (id, tenant_id, customer_id, customer_email, status, total_cents, currency, created_at)
SELECT ('30000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, '00000000-0000-0000-0000-00000000000a',
       ('20000000-0000-0000-0000-' || lpad((1 + n % 10)::text, 12, '0'))::uuid, 'x@test.invalid', 'paid',
       CASE WHEN n % 4 = 0 THEN 30000 ELSE 10000 END, 'UAH', now() - make_interval(days => 2 * n, hours => 1)
  FROM generate_series(1, 40) n;
INSERT INTO public.order_items (order_id, tenant_id, product_id, sku, product_name, quantity, unit_price_cents)
SELECT id, tenant_id, NULL, 'TEA', 'Чай', 1, 10000 FROM public.orders WHERE tenant_id = '00000000-0000-0000-0000-00000000000a';
INSERT INTO public.order_items (order_id, tenant_id, product_id, product_name, quantity, unit_price_cents)
SELECT id, tenant_id, '10000000-0000-0000-0000-000000000002', 'Чашка', 1, 20000
  FROM public.orders WHERE tenant_id = '00000000-0000-0000-0000-00000000000a' AND total_cents = 30000;
-- None of these may count: unpaid, another currency, another shop.
INSERT INTO public.orders (tenant_id, customer_id, customer_email, status, total_cents, currency, created_at) VALUES
  ('00000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000011', 'x@test.invalid', 'cancelled', 999999, 'UAH', now() - interval '40 days'),
  ('00000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000011', 'x@test.invalid', 'paid', 999999, 'EUR', now() - interval '40 days'),
  ('00000000-0000-0000-0000-00000000000b', NULL, 'x@test.invalid', 'paid', 999999, 'UAH', now() - interval '40 days');
INSERT INTO public.purchase_requests (tenant_id, product_id, quantity, status) VALUES
  ('00000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000001', 7, 'open'),
  ('00000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000001', 9, 'cancelled');

DO $$
DECLARE r jsonb := public.get_agent_summary('00000000-0000-0000-0000-00000000000a');
        s jsonb := r->'summary'; tea jsonb; c jsonb;
BEGIN
  ASSERT r @> '{"status":"ok","total_orders":40}', r::text;
  ASSERT s @> '{"window_days":81,"paid_orders":40,"promo_codes_supported":true}', s::text;
  SELECT x INTO tea FROM jsonb_array_elements(s->'products') x WHERE x->>'name' = 'Чай';
  -- Cost 5000, default minimum margin 10%: at most 44% off. SKU lines are matched to the product.
  ASSERT tea @> '{"units_sold":40,"stock":5,"unit_cost_cents":5000,"max_discount_pct":44,"units_on_order":7,"lead_time_days":10}', tea::text;
  ASSERT (tea->>'velocity_per_day')::numeric = round(40.0 / 81, 4), tea::text;
  ASSERT s->'catalogue_max_discount_pct' = '0', 'the cup has no known cost';
  ASSERT jsonb_array_length(s->'products') = 2, 'another shop''s product';
  -- lift = 10 * 40 / (40 * 10) = 1
  ASSERT s->'pairs' @> '[{"orders_a":40,"orders_b":10,"co_orders":10}]', s->>'pairs';
  ASSERT (s#>>'{pairs,0,lift}')::numeric = 1, s->>'pairs';
  -- Cup buyers are customers 1,3,5,7,9; tea-only: 2,4,6,8,10.
  ASSERT (SELECT array_agg(right(x #>> '{}', 2) ORDER BY right(x #>> '{}', 2)) FROM jsonb_array_elements(s->'cross_sell') d,
            jsonb_array_elements(d->'customer_ids') x WHERE d->>'target_product_id' = '10000000-0000-0000-0000-000000000002')
    = ARRAY['02','04','06','08','10'], s->>'cross_sell';
  -- Silent for 14+ days: n = 7..10, that is customers 8, 9, 10 and 1.
  ASSERT (SELECT array_agg(right(x->>'customer_id', 2) ORDER BY x->>'customer_id') FROM jsonb_array_elements(s->'dormant_customers') x)
    = ARRAY['01','08','09','10'], s->>'dormant_customers';
  SELECT x INTO c FROM jsonb_array_elements(s->'dormant_customers') x WHERE x->>'customer_id' LIKE '%08';
  ASSERT c @> '{"recency_days":14,"frequency":4,"avg_order_cents":10000,"cycle_days":20.0}', c::text;
  ASSERT public.get_agent_summary('00000000-0000-0000-0000-00000000000b')->>'status' = 'insufficient_data', 'other shop';
END $$;

-- Someone with a message already waiting is not offered again.
INSERT INTO public.outbound_messages (tenant_id, customer_id, channel, trigger_kind, template_key, body, status)
VALUES ('00000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000008', 'email', 'winback', 't', 'x', 'pending');
DO $$ BEGIN
  ASSERT jsonb_array_length(public.get_agent_summary('00000000-0000-0000-0000-00000000000a')#>'{summary,dormant_customers}') = 3;
END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM public.get_agent_summary('00000000-0000-0000-0000-00000000000a');
  RAISE EXCEPTION 'allowed';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
ROLLBACK;
\echo agent_summary: ok
