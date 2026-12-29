-- Needs the agent execution, referral and result sharing migrations:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/result_sharing.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'a@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'b@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'share-a', 'Store A', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-00000000000b', 'share-b', 'Store B', '00000000-0000-0000-0000-0000000000b2');

CREATE SCHEMA t_share;
CREATE TABLE t_share.v (k text PRIMARY KEY, val text);
CREATE TABLE t_share.grants (tenant_id uuid, actions int, source text, key text UNIQUE, expires_at timestamptz);
CREATE FUNCTION t_share.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
GRANT USAGE ON SCHEMA t_share TO anon, authenticated, service_role;
GRANT ALL ON t_share.v TO anon, authenticated, service_role;

-- Billing's grant function is recorded, not exercised: it has its own test.
CREATE OR REPLACE FUNCTION public.grant_ai_actions(uuid, int, text, text, timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF (SELECT val FROM t_share.v WHERE k = 'billing') = 'down' THEN RAISE EXCEPTION 'billing_down'; END IF;
  INSERT INTO t_share.grants VALUES ($1, $2, $3, $4, $5);
  RETURN gen_random_uuid();
END $$;

-- An agent's campaign with a promo code; orders follow it.
INSERT INTO public.agent_proposals
  (id, tenant_id, agent_type, action_type, title, summary, expected_revenue_cents, currency, confidence_score, execution_payload)
VALUES ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000000a',
        'retention', 'winback_campaign', 't', 's', 100, 'UAH', 0.5, '{}');
INSERT INTO public.promotions (tenant_id, code, name, value, proposal_id, created_at)
VALUES ('00000000-0000-0000-0000-00000000000a', 'MQTEST', 'n', 10, '00000000-0000-0000-0000-0000000000c1', now() - interval '90 days');
SELECT set_config('marq.bulk_import', 'on', true);
INSERT INTO public.orders (tenant_id, status, total_cents, currency, promo_code, created_at) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'paid',      100000, 'UAH', 'MQTEST', now() - interval '29 days'),
  ('00000000-0000-0000-0000-00000000000a', 'fulfilled', 200000, 'UAH', 'mqtest', now() - interval '1 day'),
  ('00000000-0000-0000-0000-00000000000a', 'paid',      700000, 'USD', 'MQTEST', now() - interval '2 days'),
  ('00000000-0000-0000-0000-00000000000a', 'refunded',  900000, 'UAH', 'MQTEST', now() - interval '2 days'),
  ('00000000-0000-0000-0000-00000000000a', 'paid',      900000, 'UAH', 'MQTEST', now() - interval '31 days'),
  ('00000000-0000-0000-0000-00000000000a', 'paid',      900000, 'UAH', NULL,     now() - interval '2 days');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
SELECT t_share.expect_error($$SELECT public.create_result_card('00000000-0000-0000-0000-00000000000a')$$, 'insufficient_data');
DO $$ BEGIN
  ASSERT public.get_result_share_panel('00000000-0000-0000-0000-00000000000a')#>>'{stats,orders_count}' = '2', 'two UAH orders count';
END $$;

RESET ROLE;
INSERT INTO public.orders (tenant_id, status, total_cents, currency, promo_code, created_at)
VALUES ('00000000-0000-0000-0000-00000000000a', 'paid', 300050, 'UAH', 'MQTEST', now() - interval '1 day');

SET LOCAL ROLE authenticated;
INSERT INTO t_share.v SELECT 'token', public.create_result_card('00000000-0000-0000-0000-00000000000a');
INSERT INTO t_share.v SELECT 'named', public.create_result_card('00000000-0000-0000-0000-00000000000a', true);
-- Figures cannot be written from outside.
SELECT t_share.expect_error($$UPDATE public.result_cards SET revenue_cents = 1$$, 'permission denied');
SELECT t_share.expect_error($$INSERT INTO public.growth_rewards DEFAULT VALUES$$, 'permission denied');
SELECT t_share.expect_error($$SELECT public.record_result_card_view('x', '1.1.1.1')$$, 'permission denied');
SELECT t_share.expect_error($$SELECT public._add_growth_reward('00000000-0000-0000-0000-00000000000a','result_share','k',NULL,NULL)$$, 'permission denied');
SELECT t_share.expect_error($$SELECT visitor_hash FROM public.result_card_visitors$$, 'permission denied');

-- Another store's owner gets nothing.
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', true);
SELECT t_share.expect_error($$SELECT public.create_result_card('00000000-0000-0000-0000-00000000000a')$$, 'forbidden');
SELECT t_share.expect_error($$SELECT public.get_result_share_panel('00000000-0000-0000-0000-00000000000a')$$, 'forbidden');
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.result_cards) = 0, 'cross-tenant read'; END $$;

-- The public sees the snapshot and nothing that identifies the store.
SET LOCAL ROLE anon;
DO $$ DECLARE c jsonb; BEGIN
  c := public.get_public_result_card((SELECT val FROM t_share.v WHERE k = 'token'));
  ASSERT c->>'revenue_cents' = '600050' AND c->>'currency' = 'UAH' AND c->>'orders_count' = '3', c::text;
  ASSERT jsonb_array_length(c->'trend') = 10 AND c#>>'{trend,0}' = '20' AND c#>>'{trend,9}' = '100', c::text;
  ASSERT c->>'brand_name' IS NULL AND NOT c ? 'tenant_id' AND NOT c ? 'id', c::text;
  c := public.get_public_result_card((SELECT val FROM t_share.v WHERE k = 'named'));
  ASSERT c->>'brand_name' = 'Store A', c::text;
END $$;
SELECT t_share.expect_error($$SELECT * FROM public.result_cards$$, 'permission denied');

-- Bonus after the third different network; repeats and one IPv6 /64 count once.
SET LOCAL ROLE service_role;
SELECT public.record_result_card_view((SELECT val FROM t_share.v WHERE k = 'token'), x::inet)
  FROM unnest(ARRAY['1.1.1.1', '1.1.1.1', '2001:db8::1', '2001:db8::2']) x;
RESET ROLE;
DO $$ BEGIN ASSERT (SELECT count(*) FROM t_share.grants) = 0, 'granted too early'; END $$;
INSERT INTO t_share.v VALUES ('billing', 'down');
SET LOCAL ROLE service_role;
SELECT public.record_result_card_view((SELECT val FROM t_share.v WHERE k = 'token'), '3.3.3.3');
SELECT public.record_result_card_view((SELECT val FROM t_share.v WHERE k = 'token'), '4.4.4.4');
SELECT public.record_result_card_view((SELECT val FROM t_share.v WHERE k = 'named'), x::inet)
  FROM unnest(ARRAY['1.1.1.1', '2.2.2.2', '3.3.3.3']) x;
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) = 1 AND bool_and(status = 'PENDING' AND last_error = 'billing_down') FROM public.growth_rewards),
    'one pending reward a month, with its error kept';
END $$;
UPDATE t_share.v SET val = 'up' WHERE k = 'billing';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
DO $$ DECLARE p jsonb; BEGIN
  p := public.get_result_share_panel('00000000-0000-0000-0000-00000000000a');
  ASSERT p#>>'{rewards,0,status}' = 'GRANTED' AND jsonb_array_length(p->'cards') = 2, p::text;
END $$;

-- Referral: only a completed, non-zero payment, and only the first one.
RESET ROLE;
INSERT INTO public.referral_attributions (referred_tenant_id, referral_code_id, source)
SELECT '00000000-0000-0000-0000-00000000000b', id, 'signup' FROM public.referral_codes
 WHERE tenant_id = '00000000-0000-0000-0000-00000000000a';
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.sub', '', true);
INSERT INTO public.subscription_payments (id, tenant_id, subscription_id, plan_id, amount_cents, status)
SELECT i::uuid, s.tenant_id, s.id, s.plan_id, a, 'pending'
  FROM public.tenant_subscriptions s,
       (VALUES ('00000000-0000-0000-0000-0000000000d1', 0), ('00000000-0000-0000-0000-0000000000d2', 370000),
               ('00000000-0000-0000-0000-0000000000d3', 370000)) p(i, a)
 WHERE s.tenant_id = '00000000-0000-0000-0000-00000000000b';
UPDATE public.subscription_payments SET status = 'completed' WHERE id = '00000000-0000-0000-0000-0000000000d1';
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.growth_rewards WHERE kind = 'store_referral') = 0, 'free plan paid a bonus'; END $$;
UPDATE public.subscription_payments SET status = 'completed' WHERE id::text LIKE '%d2';
UPDATE public.subscription_payments SET status = 'completed' WHERE id::text LIKE '%d3';
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT array_agg(actions ORDER BY actions) FROM t_share.grants
           WHERE tenant_id = '00000000-0000-0000-0000-00000000000a') = ARRAY[100, 500], 'one share bonus, one referral bonus';
END $$;

-- Closing a card hides it at once and leaves a trace.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', true);
SELECT t_share.expect_error(format('SELECT public.revoke_result_card(%L)', gen_random_uuid()), 'card_not_found');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
SELECT public.revoke_result_card(id) FROM public.result_cards WHERE token = (SELECT val FROM t_share.v WHERE k = 'token');
DO $$ BEGIN
  ASSERT public.get_public_result_card((SELECT val FROM t_share.v WHERE k = 'token')) IS NULL, 'closed card is still public';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE entity_type = 'result_cards') = 3, 'audit rows';
END $$;

-- Daily limit.
SELECT public.create_result_card('00000000-0000-0000-0000-00000000000a') FROM generate_series(1, 8);
SELECT t_share.expect_error($$SELECT public.create_result_card('00000000-0000-0000-0000-00000000000a')$$, 'too_many_cards');
ROLLBACK;
