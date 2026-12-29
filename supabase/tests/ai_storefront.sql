-- Run against a database with all migrations applied:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/ai_storefront.sql
BEGIN;

-- The checkout and the margin guard belong to other migrations. Where one is not installed yet,
-- the test uses the repository's own checkout definition and a minimal guard. Nothing is committed.
SELECT NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'place_storefront_order' AND prorettype = 'jsonb'::regtype) AS no_checkout,
       to_regproc('public.quote_storefront_discount') IS NULL AS no_guard \gset
\if :no_checkout
  DO $$ DECLARE f text; BEGIN
    FOR f IN SELECT oid::regprocedure::text FROM pg_proc WHERE proname = 'place_storefront_order' AND pronargs <> 9 LOOP
      EXECUTE 'DROP FUNCTION ' || f;
    END LOOP; END $$;
  \ir ../migrations/20260616000002_security_hardening.sql
  DROP FUNCTION public.place_storefront_order(uuid, text, text, jsonb, text, jsonb, text, integer, integer);
\endif

INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'stranger@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'ai-a', 'A', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-00000000000b', 'ai-b', 'B', '00000000-0000-0000-0000-0000000000b2');
INSERT INTO public.products (id, tenant_id, name, description, price_cents, currency, stock, is_active, tags, metadata, has_variants) VALUES
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'Кросівки бігові Alpha', 'Для асфальту', 350000, 'UAH', 10, true, '{}', '{"cost_cents": 123456}', true),
  ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', 'Кросівки для бігу Beta 42', 'Легкі', 390000, 'UAH', 3, true, '{}', '{"cost_cents": 380000}', false),
  ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000a', 'Кросівки бігові Gamma 42', '', 450000, 'UAH', 5, true, '{}', '{}', false),
  ('00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000a', 'Чернетка кросівки 42', '', 100000, 'UAH', 5, false, '{}', '{}', false),
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000b', 'Кросівки бігові Other 42', '', 200000, 'UAH', 5, true, '{}', '{}', false);
INSERT INTO public.product_variants (id, tenant_id, product_id, option_1_name, option_1_value, price_cents, stock, metadata) VALUES
  ('00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'Розмір', 'EU 42', 350000, 2, '{"cost_cents": 123456}'),
  ('00000000-0000-0000-0000-000000000012', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'Розмір', '42.5', 350000, 0, '{}'),
  ('00000000-0000-0000-0000-000000000013', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'Розмір', '43', 360000, 4, '{}');
INSERT INTO public.product_economics (tenant_id, product_id, cogs_cents, min_margin_pct) VALUES
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 123456, 10),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000002', 380000, 10);

CREATE SCHEMA t_ai;
CREATE FUNCTION t_ai.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
CREATE FUNCTION t_ai.order(_items text, _key text, _email text DEFAULT 'buyer@test.invalid', _promo text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql AS $$ SELECT public.place_ai_storefront_order('00000000-0000-0000-0000-00000000000a', 'Buyer', _email,
  '+380501112233', _items::jsonb, 'manual', '{"city_name":"Київ"}', _key, _promo, 'test-agent') $$;
GRANT USAGE ON SCHEMA t_ai TO anon, authenticated, service_role;

-- Outsiders reach the functions only through the server.
SET LOCAL ROLE anon;
SELECT t_ai.expect_error($$SELECT * FROM public.search_ai_catalog()$$, 'permission denied');
SELECT t_ai.expect_error($$SELECT * FROM public.ai_storefront_settings$$, 'permission denied');
SELECT t_ai.expect_error($$SELECT public.create_ai_discount_offer('00000000-0000-0000-0000-00000000000a','[]')$$, 'permission denied');

SET LOCAL ROLE service_role;
DO $$
DECLARE r jsonb; n bigint;
BEGIN
  -- "running shoes, size 42, up to 4000 UAH": the 42.5, the dearer and the inactive ones stay out.
  SELECT jsonb_agg(item), max(total_count) INTO r, n FROM public.search_ai_catalog(
    _tenant_id => '00000000-0000-0000-0000-00000000000a', _query => 'бігові кросівки', _size => '42', _max_price_cents => 400000);
  ASSERT n = 2, 'size and price filter: ' || coalesce(n, 0);
  ASSERT r->0->>'id' = '00000000-0000-0000-0000-000000000001' AND (r->0->>'stock')::int = 2, 'variant stock';
  ASSERT jsonb_array_length(r->0->'variants') = 1, 'only the asked size';
  ASSERT r::text NOT LIKE '%123456%' AND r::text NOT LIKE '%380000%' AND r::text NOT LIKE '%cost%'
     AND r::text NOT LIKE '%metadata%', 'private data in the catalogue';
  ASSERT (SELECT count(*) FROM public.search_ai_catalog(_query => 'кросівки', _size => '42') WHERE item->>'shop_slug' LIKE 'ai-_') = 4, 'all shops';
  ASSERT (SELECT count(*) FROM public.search_ai_catalog(_tenant_id => '00000000-0000-0000-0000-00000000000a', _query => 'холодильник')) = 0, 'unrelated query';
  ASSERT (SELECT count(*) FROM public.search_ai_catalog(_tenant_id => '00000000-0000-0000-0000-00000000000a', _query => '%_%')) >= 0;
  ASSERT (SELECT count(*) FROM public.list_ai_catalog_shops('AI-A')) = 1, 'shop by slug';
  -- No owner decision: no discount.
  ASSERT public.create_ai_discount_offer('00000000-0000-0000-0000-00000000000a',
    '[{"product_id":"00000000-0000-0000-0000-000000000001","quantity":1}]') = '{"offered": false}', 'discount without permission';
END $$;

-- Settings: only the shop's own admin, always with an audit record.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', true);
SELECT t_ai.expect_error($$SELECT public.save_ai_storefront_settings('00000000-0000-0000-0000-00000000000a', true, true, 20, 60, 1)$$, 'forbidden');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
SELECT t_ai.expect_error($$SELECT public.save_ai_storefront_settings('00000000-0000-0000-0000-00000000000a', true, true, 60, 60, 1)$$, 'new row for relation');
SELECT public.save_ai_storefront_settings('00000000-0000-0000-0000-00000000000a', true, true, 10, 60, 1);
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.audit_log WHERE action = 'ai_storefront.settings_saved') = 1, 'settings audit'; END $$;

-- With no margin guard installed there is no discount.
\if :no_guard
  DO $$ BEGIN
    ASSERT public.create_ai_discount_offer('00000000-0000-0000-0000-00000000000a',
      '[{"product_id":"00000000-0000-0000-0000-000000000001","quantity":1}]') = '{"offered": false}', 'discount without a guard';
    ASSERT NOT EXISTS (SELECT 1 FROM public.promotions WHERE agent = 'ai_storefront'), 'leftover code';
  END $$;
  -- Stand-in that caps at cost + minimum margin, as a real guard might.
  CREATE FUNCTION public.quote_storefront_discount(_tenant_id uuid, _items jsonb, _promo_code text, _customer_email text, _loyalty_redeem_points integer)
  RETURNS jsonb LANGUAGE sql AS $$
    SELECT jsonb_build_object('discount_cents', sum(least(p.price_cents * promo.value / 100,
        greatest(0, p.price_cents - coalesce(e.cogs_cents * (1 + e.min_margin_pct / 100.0), p.price_cents))) * (x->>'quantity')::int)::int)
    FROM jsonb_array_elements(_items) x JOIN public.products p ON p.id = (x->>'product_id')::uuid
    LEFT JOIN public.product_economics e ON e.product_id = p.id
    JOIN public.promotions promo ON promo.code = _promo_code AND promo.tenant_id = _tenant_id $$;
\endif

SET LOCAL ROLE service_role;
DO $$
DECLARE o jsonb; r jsonb; r2 jsonb; ord public.orders;
  a constant uuid := '00000000-0000-0000-0000-00000000000a';
BEGIN
  o := public.create_ai_discount_offer(a, '[{"product_id":"00000000-0000-0000-0000-000000000001","quantity":1}]');
  ASSERT (o->>'offered')::boolean AND (o->>'percent')::int = 10 AND (o->>'total_cents')::int = 315000, 'offer: ' || o;
  -- Below cost + margin, or cost unknown: the same silent answer, and no code is left behind.
  ASSERT public.create_ai_discount_offer(a, '[{"product_id":"00000000-0000-0000-0000-000000000002","quantity":1}]') = '{"offered": false}', 'margin';
  ASSERT public.create_ai_discount_offer(a, '[{"product_id":"00000000-0000-0000-0000-000000000003","quantity":1}]') = '{"offered": false}', 'unknown cost';
  ASSERT (SELECT count(*) FROM public.promotions WHERE agent = 'ai_storefront') = 1, 'codes';
  PERFORM t_ai.expect_error($q$SELECT public.create_ai_discount_offer('00000000-0000-0000-0000-00000000000a','[{"product_id":"00000000-0000-0000-0000-000000000005","quantity":1}]')$q$, 'invalid_product');

  -- Order with a size and the personal code.
  PERFORM t_ai.expect_error($q$SELECT t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000001","quantity":1}]', 'key-000000000000-0')$q$, 'variant_required');
  r := t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000001","variant_id":"00000000-0000-0000-0000-000000000011","quantity":1}]', 'key-000000000000-1', _promo => o->>'code');
  ASSERT (r->>'total_cents')::int = 315000 AND r->>'access_token' IS NOT NULL, 'order: ' || r;
  SELECT * INTO ord FROM public.orders WHERE id = (r->>'order_id')::uuid;
  ASSERT ord.status = 'pending' AND ord.metadata->>'channel' = 'ai_agent' AND ord.customer_phone = '+380501112233', 'order row';
  ASSERT (SELECT product_name LIKE '%(EU 42)' AND variant_id IS NOT NULL FROM public.order_items WHERE order_id = ord.id), 'size on the order';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = '00000000-0000-0000-0000-000000000011') = 1, 'variant stock taken';
  ASSERT EXISTS (SELECT 1 FROM public.audit_log WHERE action = 'ai_storefront.order_placed' AND entity_id = ord.id::text), 'order audit';

  -- A retry returns the same order, and only to the same buyer.
  r2 := t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000001","variant_id":"00000000-0000-0000-0000-000000000011","quantity":1}]', 'key-000000000000-1');
  ASSERT r2->>'order_id' = r->>'order_id' AND (r2->>'repeat')::boolean, 'idempotency';
  PERFORM t_ai.expect_error($q$SELECT t_ai.order('[]', 'key-000000000000-1', 'other@test.invalid')$q$, 'invalid_idempotency_key');
  -- A used code must not silently become full price.
  PERFORM t_ai.expect_error(format($q$SELECT t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000002","quantity":1}]', 'key-000000000000-2', _promo => %L)$q$, o->>'code'), 'promo_expired');
  PERFORM t_ai.expect_error($q$SELECT t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000001","variant_id":"00000000-0000-0000-0000-000000000011","quantity":2}]', 'key-000000000000-3')$q$, 'insufficient_stock');
  PERFORM t_ai.expect_error($q$SELECT t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000001","variant_id":"00000000-0000-0000-0000-000000000013","quantity":1}]', 'key-000000000000-4')$q$, 'variant_price_differs');
  ASSERT (SELECT stock FROM public.product_variants WHERE id = '00000000-0000-0000-0000-000000000013') = 4, 'refused order took stock';

  -- Unpaid orders per buyer are limited.
  PERFORM t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000002","quantity":1}]', 'key-000000000000-5');
  PERFORM t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000002","quantity":1}]', 'key-000000000000-6');
  PERFORM t_ai.expect_error($q$SELECT t_ai.order('[{"product_id":"00000000-0000-0000-0000-000000000002","quantity":1}]', 'key-000000000000-7')$q$, 'too_many_unpaid_orders');

  -- Cancelling returns the size to stock once.
  UPDATE public.orders SET status = 'cancelled' WHERE id = ord.id;
  ASSERT (SELECT stock FROM public.product_variants WHERE id = '00000000-0000-0000-0000-000000000011') = 2, 'variant stock returned';
END $$;

-- Closing the catalogue removes the shop everywhere.
RESET ROLE;
UPDATE public.ai_storefront_settings SET catalog_enabled = false;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.list_ai_catalog_shops('ai-a')), 'closed shop listed';
  ASSERT NOT EXISTS (SELECT 1 FROM public.search_ai_catalog(_tenant_id => '00000000-0000-0000-0000-00000000000a')), 'closed shop searchable';
END $$;
ROLLBACK;
\echo ai_storefront: ok
