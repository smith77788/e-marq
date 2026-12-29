-- Run against a database with all migrations applied:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/demo_workspaces.sql
BEGIN;
INSERT INTO auth.users (id, email, is_anonymous) VALUES
  ('00000000-0000-0000-0000-0000000000a1', NULL, true),
  ('00000000-0000-0000-0000-0000000000b2', 'owner@test.invalid', false);

CREATE SCHEMA t_demo;
CREATE FUNCTION t_demo.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%' || _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
-- Both claim formats, so that the test runs on Supabase and on plain stubs.
CREATE FUNCTION t_demo.sign_in(_role text, _sub text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_strip_nulls(json_build_object('role', _role, 'sub', _sub))::text, true),
         set_config('request.jwt.claim.role', coalesce(_role, ''), true),
         set_config('request.jwt.claim.sub', coalesce(_sub, ''), true);
$$;
CREATE TABLE t_demo.dataset AS SELECT jsonb_build_object(
  'brandName', 'Demo',
  'products', '[{"id":"00000000-0000-0000-0000-0000000000d1","sku":"A","name":"Shirt","description":"x","price_cents":1000,"cost_cents":400,"stock":5,"created_at":"2020-01-01T00:00:00Z"}]'::jsonb,
  'customers', jsonb_build_array(jsonb_build_object('id', '00000000-0000-0000-0000-0000000000c1', 'email', 'demo.1@example.com', 'name', 'N', 'created_at', now() - interval '100 days')),
  'orders', jsonb_build_array(jsonb_build_object('id', '00000000-0000-0000-0000-0000000000e1', 'customer_id', '00000000-0000-0000-0000-0000000000c1', 'total_cents', 2000, 'created_at', now() - interval '90 days')),
  'items', '[{"order_id":"00000000-0000-0000-0000-0000000000e1","product_id":"00000000-0000-0000-0000-0000000000d1","quantity":2,"unit_price_cents":1000}]'::jsonb,
  'proposals', '[]'::jsonb) AS d;
GRANT USAGE ON SCHEMA t_demo TO anon, authenticated, service_role;
GRANT SELECT ON t_demo.dataset TO service_role;

SET LOCAL ROLE service_role;
SELECT t_demo.sign_in('service_role', NULL);
SELECT public.seed_demo_workspace('00000000-0000-0000-0000-0000000000a1', d) AS demo FROM t_demo.dataset \gset
SELECT set_config('t.demo', :'demo', true);

DO $$
DECLARE demo uuid := current_setting('t.demo')::uuid; again uuid;
BEGIN
  ASSERT (SELECT is_demo FROM public.tenants WHERE id = demo);
  ASSERT (SELECT (total_orders, total_spent_cents, lifecycle_stage) = (1, 2000, 'at_risk')
          FROM public.customers WHERE tenant_id = demo), 'customer totals';
  ASSERT (SELECT stock FROM public.products WHERE tenant_id = demo) = 5, 'history must not change stock';
  ASSERT (SELECT ai_credits_balance FROM public.tenant_balances WHERE tenant_id = demo) = 0, 'no AI credits';
  ASSERT NOT EXISTS (SELECT 1 FROM public.owner_notifications WHERE tenant_id = demo);
  SELECT public.seed_demo_workspace('00000000-0000-0000-0000-0000000000a1', d) INTO again FROM t_demo.dataset;
  ASSERT again = demo, 'a second click returns the same workspace';
END $$;

-- Nothing that leads outside can be stored, not even by backend code.
SELECT t_demo.expect_error(format($$INSERT INTO public.tenant_integrations (tenant_id, provider) VALUES (%L, 'shopify')$$, :'demo'), 'demo_workspace_isolated');
SELECT t_demo.expect_error(format($$UPDATE public.tenant_configs SET owner_telegram_chat_id = '1' WHERE tenant_id = %L$$, :'demo'), 'demo_workspace_isolated');
SELECT t_demo.expect_error(format($$UPDATE public.tenants SET status = 'active' WHERE id = %L$$, :'demo'), 'demo_status_immutable');
INSERT INTO public.outbound_messages (tenant_id, channel, trigger_kind, body, status)
  VALUES (:'demo', 'email', 'winback', 'hi', 'pending');
DO $$ BEGIN
  ASSERT (SELECT status FROM public.outbound_messages WHERE tenant_id = current_setting('t.demo')::uuid) = 'simulated';
END $$;

-- An anonymous visitor: owns the demo, and can create neither a real shop nor a demo by hand.
SET LOCAL ROLE authenticated;
SELECT t_demo.sign_in('authenticated', '00000000-0000-0000-0000-0000000000a1');
SELECT t_demo.expect_error($$SELECT public.create_my_tenant('Shop', 'demo-test-shop')$$, 'signup_required');
SELECT t_demo.expect_error($$INSERT INTO public.tenants (name, slug, owner_user_id, status) VALUES ('X', 'demo-test-x', '00000000-0000-0000-0000-0000000000a1', 'demo')$$, 'demo_requires_seed_function');
SELECT t_demo.expect_error($$SELECT public.seed_demo_workspace('00000000-0000-0000-0000-0000000000a1', '{}')$$, 'permission denied');
SELECT t_demo.expect_error(format($$UPDATE public.tenants SET status = 'active' WHERE id = %L$$, :'demo'), 'demo_status_immutable');
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.orders) = 1; END $$;

-- Someone else's demo is invisible; a real account still creates a real shop.
SELECT t_demo.sign_in('authenticated', '00000000-0000-0000-0000-0000000000b2');
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.orders) = 0;
  ASSERT NOT (SELECT public.delete_my_demo_workspace());
  ASSERT NOT (SELECT is_demo FROM public.create_my_tenant('Shop', 'demo-test-shop'));
END $$;

-- Clean-up takes old demos and their anonymous owners, and nothing else.
RESET ROLE;
SELECT t_demo.sign_in(NULL, NULL);
DO $$ BEGIN
  ASSERT public.cleanup_demo_workspaces() = 0, 'a fresh demo stays';
  UPDATE public.tenants SET created_at = now() - interval '8 days';
  UPDATE auth.users SET created_at = now() - interval '8 days';
  ASSERT public.cleanup_demo_workspaces() = 1;
  ASSERT (SELECT count(*) FROM public.tenants WHERE slug = 'demo-test-shop') = 1;
  ASSERT NOT EXISTS (SELECT 1 FROM auth.users WHERE id = '00000000-0000-0000-0000-0000000000a1');
  ASSERT EXISTS (SELECT 1 FROM auth.users WHERE id = '00000000-0000-0000-0000-0000000000b2');
END $$;
ROLLBACK;
