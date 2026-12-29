-- Trend Sniper: price rise, undo, automatic end, sales facts, access.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/trend_sniper.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'stranger@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id, status) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'trend-a', 'A', '00000000-0000-0000-0000-0000000000a1', 'active'),
  ('00000000-0000-0000-0000-00000000000b', 'trend-b', 'B', '00000000-0000-0000-0000-0000000000b2', 'active');
INSERT INTO public.products (id, tenant_id, name, price_cents, stock, currency, has_variants) VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'Повербанк', 10000, 50, 'UAH', false),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', 'Футболка', 10000, 50, 'UAH', true),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'Чужий', 10000, 50, 'UAH', false);

CREATE SCHEMA t;
-- Creates, approves as the owner and executes one price card.
CREATE FUNCTION t.raise(_product text, _old int, _new int, _days int, OUT id uuid, OUT r jsonb) LANGUAGE plpgsql AS $$
BEGIN
  id := public.create_agent_proposal('00000000-0000-0000-0000-00000000000a', jsonb_build_object(
    'agent_type', 'trend_sniper', 'title', 'Ціна', 'summary', 'Опис картки', 'expected_revenue_cents', 1,
    'confidence_score', 0.5, 'roi', '{}'::jsonb, 'dedup_key', gen_random_uuid(), 'expires_in_days', 3,
    'execution_payload', jsonb_build_object('action', 'price_change', 'product_id', _product,
      'old_price_cents', _old, 'new_price_cents', _new, 'valid_days', _days),
    'rollback_payload', '{"action":"restore_price"}'::jsonb));
  ASSERT public.execute_agent_proposal(id)->>'state' = 'not_claimable', 'price moved without approval';
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
  PERFORM public.review_agent_proposal(id, true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  r := public.execute_agent_proposal(id);
END $$;
CREATE FUNCTION t.undo(_id uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
  PERFORM public.request_proposal_rollback(_id);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN public.rollback_agent_proposal(_id);
END $$;
CREATE FUNCTION t.price() RETURNS int LANGUAGE sql AS
  $$ SELECT price_cents FROM public.products WHERE id = '10000000-0000-0000-0000-000000000001' $$;

DO $$
DECLARE a record; p1 constant text := '10000000-0000-0000-0000-000000000001';
BEGIN
  a := t.raise(p1, 10000, 11000, 14);
  ASSERT a.r->>'state' = 'succeeded' AND t.price() = 11000, a.r::text;
  ASSERT EXISTS (SELECT 1 FROM public.audit_log WHERE entity_type = 'price_changes' AND action = 'insert'), 'no audit';
  ASSERT public.end_due_price_changes() = 0 AND t.price() = 11000, 'ended early';
  -- A second rise cannot stack on the first.
  ASSERT (t.raise(p1, 11000, 12000, 14)).r->>'state' = 'failed' AND t.price() = 11000, 'stacked rise';
  ASSERT t.undo(a.id)->>'state' = 'rolled_back' AND t.price() = 10000, 'undo';

  -- The approved period ends: price returns by itself, a later undo changes nothing.
  a := t.raise(p1, 10000, 10500, 7);
  UPDATE public.price_changes SET ends_at = now() - interval '1 minute' WHERE proposal_id = a.id;
  ASSERT public.end_due_price_changes() = 1 AND t.price() = 10000, 'not ended';
  ASSERT public.end_due_price_changes() = 0, 'ended twice';
  UPDATE public.products SET price_cents = 9000 WHERE id = p1::uuid;
  ASSERT t.undo(a.id)->>'state' = 'rolled_back' AND t.price() = 9000, 'undo after the end touched the price';
  UPDATE public.products SET price_cents = 10000 WHERE id = p1::uuid;

  -- The owner's own price set meanwhile wins over both the timer and undo.
  a := t.raise(p1, 10000, 11000, 7);
  UPDATE public.products SET price_cents = 12345 WHERE id = p1::uuid;
  ASSERT t.undo(a.id)->>'state' = 'rolled_back' AND t.price() = 12345, 'owner price lost';
  ASSERT (SELECT status FROM public.price_changes WHERE proposal_id = a.id) = 'superseded';
  UPDATE public.products SET price_cents = 10000 WHERE id = p1::uuid;

  -- Refused, and nothing changes.
  ASSERT (t.raise(p1, 10000, 11001, 14)).r->>'error' = 'price_out_of_range', 'over the ceiling';
  ASSERT (t.raise(p1, 10000, 9000, 14)).r->>'error' = 'price_out_of_range', 'a cut';
  ASSERT (t.raise(p1, 9900, 10000, 14)).r->>'error' = 'price_changed', 'stale price';
  ASSERT (t.raise(p1, 10000, 10500, 31)).r->>'error' = 'invalid_period', 'too long';
  ASSERT (t.raise('10000000-0000-0000-0000-000000000002', 10000, 10500, 7)).r->>'error' = 'product_has_variants';
  ASSERT (t.raise('10000000-0000-0000-0000-000000000003', 10000, 10500, 7)).r->>'error' = 'product_unavailable', 'another shop';
  INSERT INTO public.tenant_integrations (tenant_id, provider, is_active)
    VALUES ('00000000-0000-0000-0000-00000000000a', 'shopify', true);
  ASSERT (t.raise(p1, 10000, 10500, 7)).r->>'error' = 'price_is_managed_by_external_store';
  ASSERT t.price() = 10000, 'a refused card changed the price';
END $$;

-- Topics and sales facts.
DO $$
DECLARE x record; ta constant uuid := '00000000-0000-0000-0000-00000000000a'; p1 constant uuid := '10000000-0000-0000-0000-000000000001';
BEGIN
  PERFORM set_config('marq.bulk_import', 'on', true);
  INSERT INTO public.orders (id, tenant_id, status, total_cents, currency, created_at) VALUES
    ('30000000-0000-0000-0000-000000000001', ta, 'paid', 1, 'UAH', now() - interval '2 days'),
    ('30000000-0000-0000-0000-000000000002', ta, 'fulfilled', 1, 'UAH', now() - interval '20 days'),
    ('30000000-0000-0000-0000-000000000003', ta, 'cancelled', 1, 'UAH', now() - interval '1 day'),
    ('30000000-0000-0000-0000-000000000004', ta, 'paid', 1, 'UAH', now() - interval '60 days');
  INSERT INTO public.order_items (order_id, tenant_id, product_id, product_name, quantity, unit_price_cents)
    SELECT o.id, ta, p1, 'Повербанк', 4, 1 FROM public.orders o WHERE o.tenant_id = ta;

  ASSERT (SELECT count(*) FROM public.get_products_without_topic(ta, 10)) = 2;
  PERFORM public.set_product_trend_topic(ta, p1, 'uk.wikipedia.org', 'Акумулятор', 'ai');
  PERFORM public.set_product_trend_topic(ta, p1, 'uk.wikipedia.org', 'Зовнішній акумулятор', 'owner');
  PERFORM public.set_product_trend_topic(ta, p1, 'uk.wikipedia.org', 'Акумулятор', 'ai');
  SELECT * INTO x FROM public.get_trend_products(ta);
  ASSERT x.article = 'Зовнішній акумулятор', 'AI replaced the owner''s choice';
  ASSERT x.units_7d = 4 AND x.units_prior_28d = 4, x::text;
  -- Only topics in use are collected; "found nothing" is remembered.
  ASSERT (SELECT array_agg(article) FROM public.get_trend_topics_to_collect(10, now())) = ARRAY['Зовнішній акумулятор'];
  PERFORM public.set_product_trend_topic(ta, '10000000-0000-0000-0000-000000000002', NULL, NULL, 'ai');
  ASSERT (SELECT count(*) FROM public.get_products_without_topic(ta, 10)) = 0;
  BEGIN
    PERFORM public.set_product_trend_topic(ta, '10000000-0000-0000-0000-000000000003', 'uk.wikipedia.org', 'X', 'owner');
    RAISE EXCEPTION 'another shop''s product accepted';
  EXCEPTION WHEN OTHERS THEN ASSERT SQLERRM = 'product_not_found', SQLERRM;
  END;
END $$;

-- Access: members read their own rows, nobody else's, and call no internal function.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', true);
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.price_changes) AND NOT EXISTS (SELECT 1 FROM public.product_trend_topics), 'leak';
  BEGIN PERFORM public.end_due_price_changes(); RAISE EXCEPTION 'callable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.get_trend_products('00000000-0000-0000-0000-00000000000a'); RAISE EXCEPTION 'callable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
DO $$ BEGIN ASSERT EXISTS (SELECT 1 FROM public.price_changes), 'owner cannot read'; END $$;
ROLLBACK;
\echo trend_sniper: ok
