-- "Так", "Ні" and "Відкотити" for every action, plus outbox and brand memory.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/agent_execution.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'stranger@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id, status) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'exec-a', 'A', '00000000-0000-0000-0000-0000000000a1', 'active'),
  ('00000000-0000-0000-0000-00000000000b', 'exec-b', 'B', '00000000-0000-0000-0000-0000000000b2', 'active');
INSERT INTO public.products (id, tenant_id, name, price_cents, stock, currency) VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'Чай', 10000, 5, 'UAH'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', 'Чашка', 20000, 50, 'UAH'),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'Чужий', 20000, 50, 'UAH');
INSERT INTO public.product_economics (tenant_id, product_id, cogs_cents, min_margin_pct) VALUES
  ('00000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000001', 5000, 10),
  ('00000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000002', 10000, 10);
INSERT INTO public.customers (id, tenant_id, name, email, consent_marketing) VALUES
  ('20000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'Олена <b>', 'o@test.invalid', true),
  ('20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', NULL, 'n@test.invalid', true),
  ('20000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000a', 'Без згоди', 'x@test.invalid', false),
  ('20000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000b', 'Чужий', 'y@test.invalid', true);

CREATE SCHEMA t;
CREATE TABLE t.p (k text PRIMARY KEY, id uuid);
CREATE FUNCTION t.pid(_k text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM t.p WHERE k = _k $$;
CREATE FUNCTION t.make(_k text, _agent text, _exec jsonb, _undo text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  v := public.create_agent_proposal('00000000-0000-0000-0000-00000000000a', jsonb_build_object(
    'agent_type', _agent, 'title', 'Картка ' || _k, 'summary', 'Опис картки', 'expected_revenue_cents', 5000,
    'confidence_score', 0.5, 'roi', '{}'::jsonb, 'execution_payload', _exec,
    'rollback_payload', jsonb_build_object('action', _undo), 'dedup_key', _k, 'expires_in_days', 7));
  INSERT INTO t.p VALUES (_k, v);
  RETURN v;
END $$;
-- Owner's click runs with the user's identity, execution with the backend's.
CREATE FUNCTION t.yes(_k text) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
  PERFORM public.review_agent_proposal(t.pid(_k), true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN public.execute_agent_proposal(t.pid(_k));
END $$;
CREATE FUNCTION t.undo(_k text) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
  PERFORM public.request_proposal_rollback(t.pid(_k));
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN public.rollback_agent_proposal(t.pid(_k));
END $$;
CREATE FUNCTION t.st(_k text) RETURNS text LANGUAGE sql AS
  $$ SELECT status || '/' || execution_status FROM public.agent_proposals WHERE id = t.pid(_k) $$;

SELECT t.make('win', 'retention', '{"action":"winback_campaign","discount_pct":10,"promo_valid_days":14,
  "message_template":"{name}, ваш код {code} для чаю & кави",
  "customer_ids":["20000000-0000-0000-0000-000000000001","20000000-0000-0000-0000-000000000002","20000000-0000-0000-0000-000000000003"]}', 'cancel_winback');

DO $$
DECLARE r jsonb; v_code text; n int;
BEGIN
  ASSERT public.create_agent_proposal('00000000-0000-0000-0000-00000000000a',
    '{"agent_type":"retention","title":"x","summary":"y","expected_revenue_cents":1,"confidence_score":0.1,"execution_payload":{"action":"winback_campaign"},"rollback_payload":{"action":"cancel_winback"},"dedup_key":"win","expires_in_days":1}') IS NULL, 'duplicate open card';
  -- Nothing runs before the owner approves.
  ASSERT public.execute_agent_proposal(t.pid('win'))->>'state' = 'not_claimable', 'ran without approval';
  ASSERT NOT EXISTS (SELECT 1 FROM public.outbound_messages WHERE proposal_id = t.pid('win'));

  r := t.yes('win');
  ASSERT r->>'state' = 'succeeded', r::text;
  ASSERT (r#>>'{result,messages_queued}')::int = 2, 'no consent, but messaged: ' || r;
  v_code := r#>>'{result,promo_code}';
  ASSERT v_code ~ '^MQ[A-Z2-9]{7}$', v_code;
  ASSERT EXISTS (SELECT 1 FROM public.outbound_messages WHERE body = 'Олена, ваш код ' || v_code || ' для чаю та кави'), 'body';
  ASSERT EXISTS (SELECT 1 FROM public.outbound_messages WHERE body LIKE 'Вітаємо, ваш код %'), 'nameless';
  -- A double click changes nothing.
  ASSERT public.execute_agent_proposal(t.pid('win'))->>'state' = 'not_claimable', 'ran twice';

  -- Undo window: not due yet.
  SELECT count(*) INTO n FROM public.claim_outbound_messages('00000000-0000-0000-0000-00000000000a', 50);
  ASSERT n = 0, 'sent inside the undo window';
  -- One leaves, then the owner undoes: the rest stops, the code dies, the count is honest.
  UPDATE public.outbound_messages SET scheduled_for = now() - interval '1 minute'
   WHERE proposal_id = t.pid('win') AND customer_id = '20000000-0000-0000-0000-000000000001';
  SELECT count(*) INTO n FROM public.claim_outbound_messages('00000000-0000-0000-0000-00000000000a', 50);
  ASSERT n = 1, 'due message not claimed';
  SELECT count(*) INTO n FROM public.claim_outbound_messages('00000000-0000-0000-0000-00000000000a', 50);
  ASSERT n = 0, 'claimed twice';
  r := t.undo('win');
  ASSERT r @> '{"state":"rolled_back","messages_cancelled":1,"messages_already_sent":1}', r::text;
  ASSERT t.st('win') = 'ROLLED_BACK/SUCCEEDED', t.st('win');
  ASSERT NOT (SELECT is_active FROM public.promotions WHERE code = v_code), 'code still works';
  UPDATE public.outbound_messages SET scheduled_for = now() - interval '1 minute' WHERE proposal_id = t.pid('win');
  SELECT count(*) INTO n FROM public.claim_outbound_messages('00000000-0000-0000-0000-00000000000a', 50);
  ASSERT n = 0, 'sent after rollback';
  ASSERT (SELECT array_agg(action ORDER BY id) FROM public.audit_log WHERE proposal_id = t.pid('win'))
    = ARRAY['proposal.created','proposal.approved','proposal.execution_started','proposal.executed','proposal.rollback_started','proposal.rolled_back'], 'audit trail';
END $$;

-- Bundle, then a shortage that pauses it, then goods arrive.
SELECT t.make('bun', 'aov_booster', '{"action":"create_bundle","name":"Чай + Чашка","product_ids":["10000000-0000-0000-0000-000000000001","10000000-0000-0000-0000-000000000002"],"individual_price_cents":30000,"bundle_price_cents":27000,"discount_pct":10,"valid_days":30}', 'remove_bundle');
SELECT t.make('stock', 'inventory_guard', '{"action":"restock_request","pause_promotions":true,"items":[{"product_id":"10000000-0000-0000-0000-000000000001","quantity":40,"unit_cost_cents":null,"days_until_stockout":2}]}', 'cancel_restock');
SELECT t.make('stock2', 'inventory_guard', '{"action":"restock_request","pause_promotions":true,"items":[{"product_id":"10000000-0000-0000-0000-000000000001","quantity":7,"unit_cost_cents":100,"days_until_stockout":2}]}', 'cancel_restock');
DO $$
DECLARE r jsonb;
BEGIN
  r := t.yes('bun');
  ASSERT r->>'state' = 'succeeded', r::text;
  ASSERT (SELECT is_active AND bundle_price_cents = 27000 FROM public.product_bundles WHERE proposal_id = t.pid('bun'));

  r := t.yes('stock');
  ASSERT r->'result' @> '{"requests_created":1,"promotions_paused":1,"bundles_paused":1}', r::text;
  r := t.undo('stock');
  ASSERT r->>'state' = 'rolled_back', r::text;
  ASSERT (SELECT is_active FROM public.product_bundles WHERE proposal_id = t.pid('bun')), 'bundle not resumed';
  ASSERT (SELECT is_active FROM public.promotions WHERE proposal_id = t.pid('bun')), 'promo not resumed';

  PERFORM t.yes('stock2');
  PERFORM t.undo('bun');   -- undone while paused: must stay off after the goods arrive
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
  PERFORM public.receive_purchase_request(id) FROM public.purchase_requests WHERE proposal_id = t.pid('stock2');
  ASSERT (SELECT stock FROM public.products WHERE id = '10000000-0000-0000-0000-000000000001') = 12, 'stock';
  ASSERT NOT (SELECT is_active FROM public.product_bundles WHERE proposal_id = t.pid('bun')), 'resurrected bundle';
  r := t.undo('stock2');
  ASSERT r @> '{"state":"failed","error":"goods_already_received"}', r::text;
  ASSERT t.st('stock2') = 'APPROVED/SUCCEEDED', t.st('stock2');
END $$;

-- Failures leave no half-made rows.
SELECT t.make('moved', 'aov_booster', '{"action":"create_bundle","name":"Старa ціна","product_ids":["10000000-0000-0000-0000-000000000001","10000000-0000-0000-0000-000000000002"],"individual_price_cents":100,"bundle_price_cents":90,"discount_pct":10,"valid_days":30}', 'remove_bundle');
SELECT t.make('foreign', 'aov_booster', '{"action":"upsell_campaign","product_id":"10000000-0000-0000-0000-000000000003","message_template":"Привіт, {name}! Є новинка","customer_ids":["20000000-0000-0000-0000-000000000001"]}', 'cancel_upsell');
SELECT t.make('alien', 'retention', '{"action":"winback_campaign","discount_pct":0,"promo_valid_days":14,"message_template":"{name}, вітаємо","customer_ids":["20000000-0000-0000-0000-000000000004"]}', 'cancel_winback');
-- Cost 5000, minimum margin 10%: the floor is 5556 of 10000, so 44% is the most, and 30% is fine
-- until the cost rises.
SELECT t.make('loss', 'aov_booster', '{"action":"create_bundle","name":"Дорога собівартість","product_ids":["10000000-0000-0000-0000-000000000001","10000000-0000-0000-0000-000000000002"],"individual_price_cents":30000,"bundle_price_cents":21000,"discount_pct":30,"valid_days":30}', 'remove_bundle');
SELECT t.make('nobody', 'retention', '{"action":"winback_campaign","discount_pct":10,"promo_valid_days":14,"message_template":"{name} {code}","customer_ids":["20000000-0000-0000-0000-000000000003"]}', 'cancel_winback');
DO $$
BEGIN
  ASSERT t.yes('moved') @> '{"state":"failed","error":"price_changed"}';
  ASSERT t.yes('alien') @> '{"state":"failed","error":"customer_not_found"}', 'another shop''s customer';
  ASSERT public._product_discount_cap('00000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000001', 10000) = 44;
  ASSERT public.check_agent_payload('00000000-0000-0000-0000-00000000000a',
    (SELECT execution_payload FROM public.agent_proposals WHERE id = t.pid('loss'))) = '{}';
  UPDATE public.product_economics SET cogs_cents = 8000 WHERE product_id = '10000000-0000-0000-0000-000000000001';
  ASSERT t.yes('loss') @> '{"state":"failed","error":"margin_guard"}', 'sold below cost plus margin';
  UPDATE public.product_economics SET cogs_cents = 5000 WHERE product_id = '10000000-0000-0000-0000-000000000001';
  ASSERT t.yes('foreign') @> '{"state":"failed","error":"product_unavailable"}';
  ASSERT t.yes('nobody') @> '{"state":"failed","error":"no_reachable_customers"}';
  ASSERT NOT EXISTS (SELECT 1 FROM public.promotions WHERE proposal_id IN (t.pid('moved'), t.pid('nobody'))), 'orphan promo';
  ASSERT t.st('nobody') = 'APPROVED/FAILED', t.st('nobody');
END $$;

-- External store: messages stay blocked until its promo code exists; failure undoes all.
INSERT INTO public.tenant_integrations (tenant_id, provider, is_active)
VALUES ('00000000-0000-0000-0000-00000000000a', 'shopify', true);
SELECT t.make('ext', 'retention', '{"action":"winback_campaign","discount_pct":5,"promo_valid_days":14,"message_template":"{name}, код {code} чекає","customer_ids":["20000000-0000-0000-0000-000000000002"]}', 'cancel_winback');
DO $$
DECLARE n int;
BEGIN
  ASSERT t.yes('ext')->>'state' = 'awaiting_store';
  UPDATE public.outbound_messages SET scheduled_for = now() - interval '1 minute' WHERE proposal_id = t.pid('ext');
  SELECT count(*) INTO n FROM public.claim_outbound_messages('00000000-0000-0000-0000-00000000000a', 50);
  ASSERT n = 0, 'dead code sent';
  PERFORM public.settle_agent_proposal(t.pid('ext'), false, 'store_down');
  ASSERT t.st('ext') = 'APPROVED/FAILED', t.st('ext');
  ASSERT (SELECT bool_and(status = 'cancelled') FROM public.outbound_messages WHERE proposal_id = t.pid('ext'));
  ASSERT NOT (SELECT is_active FROM public.promotions WHERE proposal_id = t.pid('ext'));
END $$;

-- "Ні" with a reason is remembered; approvals and rollbacks too.
SELECT t.make('no', 'aov_booster', '{"action":"upsell_campaign","product_id":"10000000-0000-0000-0000-000000000002","message_template":"{name}, візьміть чашку до чаю","customer_ids":["20000000-0000-0000-0000-000000000001"]}', 'cancel_upsell');
DO $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
  PERFORM public.review_agent_proposal(t.pid('no'), false, '  Не пишіть так фамільярно ');
  ASSERT EXISTS (SELECT 1 FROM public.brand_preferences WHERE proposal_id = t.pid('no') AND signal = 'REJECTED'
    AND reason = 'Не пишіть так фамільярно' AND product_ids = ARRAY['10000000-0000-0000-0000-000000000002'::uuid]), 'memory';
  ASSERT (SELECT array_agg(signal ORDER BY signal) FROM public.brand_preferences WHERE proposal_id = t.pid('win'))
    = ARRAY['APPROVED', 'ROLLED_BACK'], 'memory of undo';
  ASSERT (SELECT cardinality(product_ids) FROM public.brand_preferences WHERE proposal_id = t.pid('bun') AND signal = 'APPROVED') = 2;
END $$;

-- Another module's action: two functions, no edits to the executor.
CREATE FUNCTION public._apply_test_action(v public.agent_proposals) RETURNS jsonb LANGUAGE sql AS
  $$ SELECT '{"result":{"done":1},"rollback":{"action":"undo_test","was":7},"needs_store":false}'::jsonb $$;
CREATE FUNCTION public._undo_test_action(v public.agent_proposals, _rollback jsonb) RETURNS jsonb LANGUAGE sql AS
  $$ SELECT jsonb_build_object('restored', _rollback->'was') $$;
SELECT t.make('plug', 'retention', '{"action":"test_action"}', 'undo_test');
SELECT t.make('unknown', 'retention', '{"action":"proposal"}', 'x');
DO $$
DECLARE r jsonb;
BEGIN
  ASSERT t.yes('plug') @> '{"state":"succeeded","result":{"done":1}}';
  r := t.undo('plug');
  ASSERT r @> '{"state":"rolled_back","restored":7,"messages_cancelled":0}', r::text;
  r := t.yes('unknown');
  ASSERT r->>'error' LIKE 'unknown_action_type%', r::text;
END $$;

-- Telegram: only the person who paired this shop's bot may decide, and is recorded as such.
INSERT INTO public.tenant_configs (tenant_id, brand_name, owner_telegram_chat_id)
VALUES ('00000000-0000-0000-0000-00000000000a', 'A', '777')
ON CONFLICT (tenant_id) DO UPDATE SET owner_telegram_chat_id = '777';
SELECT t.make('tg', 'inventory_guard', '{"action":"restock_request","pause_promotions":false,"items":[{"product_id":"10000000-0000-0000-0000-000000000002","quantity":1,"unit_cost_cents":null,"days_until_stockout":2}]}', 'cancel_restock');
CREATE FUNCTION t.tg(_from text, _k text, _a text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM public.decide_proposal_from_telegram(_from, t.pid(_k), _a);
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN RETURN SQLERRM;
END $$;
DO $$
BEGIN
  ASSERT t.tg('777', 'tg', 'approve') = 'telegram_relink_required', 'unproved chat';
  INSERT INTO public.telegram_owner_pairings (tenant_id, pairing_code, created_by, consumed_at, consumed_chat_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'STRANGER', '00000000-0000-0000-0000-0000000000b2', now() - interval '1 day', '777');
  ASSERT t.tg('777', 'tg', 'approve') = 'forbidden', 'not an admin of this shop';
  INSERT INTO public.telegram_owner_pairings (tenant_id, pairing_code, created_by, consumed_at, consumed_chat_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'OWNERTST', '00000000-0000-0000-0000-0000000000a1', now(), '777');
  ASSERT t.tg('778', 'tg', 'approve') = 'proposal_not_found', 'other chat';
  ASSERT t.tg('777', 'tg', 'check') = 'ok';
  ASSERT t.st('tg') = 'PENDING/NOT_STARTED', 'decided without proof';
  ASSERT t.tg('777', 'tg', 'approve') = 'ok';
  ASSERT t.tg('777', 'tg', 'approve') = 'ok', 'repeat before execution continues';
  ASSERT COALESCE(current_setting('request.jwt.claim.sub', true), '') = '', 'identity leaked';
  ASSERT (SELECT decided_by FROM public.agent_proposals WHERE id = t.pid('tg')) = '00000000-0000-0000-0000-0000000000a1';
  ASSERT public.execute_agent_proposal(t.pid('tg'))->>'state' = 'succeeded';
  ASSERT t.tg('777', 'tg', 'reject') = 'proposal_already_reviewed';
  ASSERT t.tg('777', 'tg', 'rollback') = 'ok';
  ASSERT public.rollback_agent_proposal(t.pid('tg'))->>'state' = 'rolled_back';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE proposal_id = t.pid('tg') AND metadata->>'source' = 'telegram') = 2, 'audit source';
END $$;

-- Paid order with the code counts as actual revenue, once.
INSERT INTO public.orders (tenant_id, customer_email, status, total_cents, currency, promo_code, created_at)
SELECT tenant_id, 'n@test.invalid', 'paid', 7700, 'UAH', lower(code), now() + interval '1 minute'
  FROM public.promotions WHERE proposal_id = t.pid('win');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
DO $$ DECLARE r jsonb := public.get_agent_proposal_totals('00000000-0000-0000-0000-00000000000a');
BEGIN
  ASSERT r @> '{"actual_cents":7700,"active_count":1,"active_expected_cents":5000,"pending_count":0}', r::text;
END $$;

-- Another workspace's owner sees nothing and can touch nothing.
GRANT USAGE ON SCHEMA t TO authenticated;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', true);
DO $$
DECLARE f text;
BEGIN
  ASSERT (SELECT count(*) FROM public.brand_preferences) = 0, 'cross-tenant memory';
  ASSERT (SELECT count(*) FROM public.purchase_requests) = 0, 'cross-tenant requests';
  FOREACH f IN ARRAY ARRAY[
    $q$SELECT public.get_agent_proposal_totals('00000000-0000-0000-0000-00000000000a')$q$,
    $q$SELECT public.execute_agent_proposal(gen_random_uuid())$q$,
    $q$SELECT public.rollback_agent_proposal(gen_random_uuid())$q$,
    $q$SELECT * FROM public.claim_outbound_messages('00000000-0000-0000-0000-00000000000a')$q$,
    $q$SELECT public.decide_proposal_from_telegram('777', gen_random_uuid(), 'approve')$q$,
    $q$SELECT * FROM public.agent_attributed_orders$q$] LOOP
    BEGIN
      EXECUTE f;
    EXCEPTION WHEN insufficient_privilege THEN CONTINUE;
    END;
    RAISE EXCEPTION 'allowed: %', f;
  END LOOP;
END $$;
ROLLBACK;
\echo agent_execution: ok
