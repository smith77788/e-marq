-- Run against a database with all migrations applied:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/partner_cabinet.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'agency@test.invalid'),
  ('00000000-0000-0000-0000-0000000000a2', 'client@test.invalid'),
  ('00000000-0000-0000-0000-0000000000a3', 'other@test.invalid'),
  ('00000000-0000-0000-0000-0000000000a9', 'admin@test.invalid');
INSERT INTO public.user_roles (user_id, role) VALUES ('00000000-0000-0000-0000-0000000000a9', 'super_admin');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-0000-0000-00000000000b', 'pc-client', 'Client', '00000000-0000-0000-0000-0000000000a2'),
  ('00000000-0000-0000-0000-00000000000c', 'pc-other', 'Other', '00000000-0000-0000-0000-0000000000a3'),
  ('00000000-0000-0000-0000-00000000000d', 'pc-own', 'Agency own', '00000000-0000-0000-0000-0000000000a1');

CREATE SCHEMA t;
CREATE TABLE t.v (k text PRIMARY KEY, v text);
CREATE FUNCTION t.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
CREATE FUNCTION t.login(_n text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000' || _n, true);
$$;
CREATE FUNCTION t.available() RETURNS bigint LANGUAGE sql AS $$
  SELECT available_cents FROM public.get_partner_balances() WHERE currency = 'UAH' $$;
GRANT USAGE ON SCHEMA t TO authenticated, service_role, anon;
GRANT ALL ON t.v TO authenticated, service_role;

-- Registration
SET LOCAL ROLE authenticated;
SELECT t.login('a1');
SELECT public.register_partner('agency', 'Test Agency', 'Agency@Test.invalid', 'https://agency.test');
SELECT t.expect_error($$SELECT public.register_partner('agency', 'Again', 'a@b.co')$$, 'partner_already_registered');
INSERT INTO t.v SELECT 'code', code FROM public.referral_codes;
DO $$ BEGIN ASSERT (SELECT commission_bps FROM public.partners) = 3000, 'rate'; END $$;
SELECT t.expect_error($$UPDATE public.partners SET commission_bps = 9000$$, 'permission denied');
SELECT t.expect_error(format('SELECT public.claim_referral(%L, %L)', '00000000-0000-0000-0000-00000000000d', (SELECT v FROM t.v WHERE k='code')), 'referral_self');
SELECT t.expect_error(format('SELECT public.claim_referral(%L, %L)', '00000000-0000-0000-0000-00000000000b', (SELECT v FROM t.v WHERE k='code')), 'forbidden');

-- The public page sees the partner's name and nothing else.
SET LOCAL ROLE anon;
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.get_referral_info('NOPE1234')) = 0; END $$;
SELECT t.expect_error($$SELECT * FROM public.referral_codes$$, 'permission denied');

-- The client links the store. Linking alone gives no access to its data.
SET LOCAL ROLE authenticated;
SELECT t.login('a2');
SELECT t.expect_error($$SELECT public.claim_referral('00000000-0000-0000-0000-00000000000b', 'ZZZZZZZZ')$$, 'referral_code_invalid');
SELECT public.claim_referral('00000000-0000-0000-0000-00000000000b', (SELECT lower(v) FROM t.v WHERE k='code'), 'connect');
SELECT public.claim_referral('00000000-0000-0000-0000-00000000000b', (SELECT v FROM t.v WHERE k='code'));
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.partners) = 0, 'client reads partners table';
  ASSERT (SELECT partner_name || coalesce(access_role, '-') FROM public.get_tenant_partner('00000000-0000-0000-0000-00000000000b')) = 'Test Agency-';
END $$;
SELECT t.login('a1');
DO $$ BEGIN
  ASSERT NOT public.is_tenant_member('00000000-0000-0000-0000-00000000000b'), 'access without consent';
  ASSERT (SELECT count(*) FROM public.get_partner_clients()) = 1;
END $$;
SELECT t.expect_error($$SELECT public.set_partner_access('00000000-0000-0000-0000-00000000000b', 'admin')$$, 'forbidden');

-- Store referral codes: another code cannot replace the first referrer.
SELECT t.login('a3');
INSERT INTO t.v SELECT 'store', public.get_or_create_store_referral_code('00000000-0000-0000-0000-00000000000c');
DO $$ BEGIN
  ASSERT public.get_or_create_store_referral_code('00000000-0000-0000-0000-00000000000c') = (SELECT v FROM t.v WHERE k='store'), 'second code';
END $$;
SELECT t.expect_error($$SELECT public.get_or_create_store_referral_code('00000000-0000-0000-0000-00000000000b')$$, 'forbidden');
SELECT t.login('a2');
SELECT t.expect_error(format('SELECT public.claim_referral(%L, %L)', '00000000-0000-0000-0000-00000000000b', (SELECT v FROM t.v WHERE k='store')), 'referral_already_claimed');

-- Access: the owner grants it, a partner admin cannot take the store over.
SELECT public.set_partner_access('00000000-0000-0000-0000-00000000000b', 'admin');
SELECT t.login('a1');
DO $$ BEGIN ASSERT public.is_tenant_admin('00000000-0000-0000-0000-00000000000b'); END $$;
SELECT t.expect_error($$UPDATE public.tenant_memberships SET role='owner' WHERE tenant_id='00000000-0000-0000-0000-00000000000b' AND user_id=auth.uid()$$, 'only_owner_can_manage_owners');
SELECT t.expect_error($$DELETE FROM public.tenant_memberships WHERE tenant_id='00000000-0000-0000-0000-00000000000b' AND role='owner'$$, 'only_owner_can_manage_owners');
SELECT t.expect_error($$UPDATE public.tenants SET owner_user_id=auth.uid() WHERE id='00000000-0000-0000-0000-00000000000b'$$, 'only_owner_can_transfer_store');
UPDATE public.tenants SET name = 'Client 2' WHERE id = '00000000-0000-0000-0000-00000000000b';
SELECT t.login('a2');
SELECT public.set_partner_access('00000000-0000-0000-0000-00000000000b', NULL);
SELECT t.login('a1');
DO $$ BEGIN ASSERT NOT public.is_tenant_member('00000000-0000-0000-0000-00000000000b'), 'access not revoked'; END $$;

-- A store member cannot mint commission by writing a top-up directly.
SELECT t.login('a2');
INSERT INTO public.topup_requests (id, tenant_id, credits, amount_cents, status)
  VALUES ('00000000-0000-0000-0000-0000000000f0', '00000000-0000-0000-0000-00000000000b', 100, 999900, 'paid');
RESET ROLE;
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.partner_commissions) = 0, 'forged top-up paid commission'; END $$;

-- Every real payment pays 30%, once; pending and free ones pay nothing.
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE service_role;
INSERT INTO public.subscription_payments (id, tenant_id, subscription_id, plan_id, amount_cents, currency, status)
SELECT ('00000000-0000-0000-0000-0000000000' || x.n)::uuid, s.tenant_id, s.id, s.plan_id, x.amount, 'UAH', 'pending'
  FROM public.tenant_subscriptions s,
       (VALUES ('e1', 370001), ('e2', 370000), ('e3', 0)) x(n, amount)
 WHERE s.tenant_id = '00000000-0000-0000-0000-00000000000b';
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.partner_commissions) = 0, 'pending paid'; END $$;
UPDATE public.subscription_payments SET status = 'completed' WHERE tenant_id = '00000000-0000-0000-0000-00000000000b';
UPDATE public.subscription_payments SET status = 'processing' WHERE id = '00000000-0000-0000-0000-0000000000e1';
UPDATE public.subscription_payments SET status = 'completed' WHERE id = '00000000-0000-0000-0000-0000000000e1';
DO $$ BEGIN
  ASSERT (SELECT array_agg(amount_cents ORDER BY amount_cents) FROM public.partner_commissions) = ARRAY[111000, 111000]::bigint[], 'amounts';
END $$;
SELECT t.expect_error($$UPDATE public.partner_commissions SET amount_cents = 1$$, 'partner_commissions_is_append_only');
-- A store without a partner produces nothing.
INSERT INTO public.subscription_payments (tenant_id, subscription_id, plan_id, amount_cents, currency, status)
SELECT tenant_id, id, plan_id, 100000, 'UAH', 'completed' FROM public.tenant_subscriptions
 WHERE tenant_id = '00000000-0000-0000-0000-00000000000c';
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.partner_commissions) = 2; END $$;

-- A top-up confirmed by a super admin counts.
RESET ROLE;
INSERT INTO public.topup_requests (id, tenant_id, credits, amount_cents)
  VALUES ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-00000000000b', 100, 10000);
SET LOCAL ROLE authenticated;
SELECT t.login('a9');
UPDATE public.topup_requests SET status = 'paid' WHERE id = '00000000-0000-0000-0000-0000000000f1';

-- After a payment the store can no longer be attributed.
SELECT t.login('a3');
SELECT t.expect_error(format('SELECT public.claim_referral(%L, %L)', '00000000-0000-0000-0000-00000000000c', (SELECT v FROM t.v WHERE k='code')), 'referral_already_paid');
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.partner_commissions) = 0, 'stranger reads ledger';
  ASSERT (SELECT count(*) FROM public.get_partner_balances()) = 0;
END $$;
SELECT t.expect_error($$SELECT public.request_partner_payout(1, 'UAH', 'X Y', 'GB82WEST12345698765432')$$, 'not_a_partner');

-- Payouts
SELECT t.login('a1');
DO $$ BEGIN ASSERT t.available() = 225000, 'balance ' || t.available(); END $$;
SELECT t.expect_error($$SELECT public.request_partner_payout(225001, 'UAH', 'FOP Test', 'GB82WEST12345698765432')$$, 'insufficient_balance');
SELECT t.expect_error($$SELECT public.request_partner_payout(100, 'USD', 'FOP Test', 'GB82WEST12345698765432')$$, 'insufficient_balance');
SELECT t.expect_error($$SELECT public.request_partner_payout(100, 'UAH', 'FOP Test', 'GB82WEST12345698765431')$$, 'invalid_iban');
SELECT t.expect_error($$SELECT public.request_partner_payout(-5, 'UAH', 'FOP Test', 'GB82WEST12345698765432')$$, 'invalid_amount');
INSERT INTO t.v SELECT 'p1', id::text FROM public.request_partner_payout(200000, 'UAH', 'FOP Test', 'gb82 west 1234 5698 7654 32', '1234567890');
INSERT INTO t.v SELECT 'p2', id::text FROM public.request_partner_payout(25000, 'UAH', 'FOP Test', 'GB82WEST12345698765432');
DO $$ BEGIN ASSERT t.available() = 0, 'reserve'; END $$;
SELECT t.expect_error($$SELECT public.request_partner_payout(1, 'UAH', 'FOP Test', 'GB82WEST12345698765432')$$, 'insufficient_balance');
SELECT public.cancel_partner_payout((SELECT v::uuid FROM t.v WHERE k='p2'));
DO $$ BEGIN ASSERT t.available() = 25000, 'cancel returns money'; END $$;
SELECT t.expect_error(format('SELECT public.admin_review_partner_payout(%L, true)', (SELECT v FROM t.v WHERE k='p1')), 'forbidden');
SELECT t.expect_error($$UPDATE public.partner_payouts SET status='paid'$$, 'permission denied');

-- Not paid without approval; approval is refused once refunds ate the balance.
SELECT t.login('a9');
SELECT t.expect_error(format('SELECT public.admin_mark_partner_payout_paid(%L, %L)', (SELECT v FROM t.v WHERE k='p1'), 'REF'), 'invalid_payout_transition');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
UPDATE public.subscription_payments SET status = 'refunded' WHERE id = '00000000-0000-0000-0000-0000000000e1';
SET LOCAL ROLE authenticated;
SELECT t.login('a9');
SELECT t.expect_error(format('SELECT public.admin_review_partner_payout(%L, true)', (SELECT v FROM t.v WHERE k='p1')), 'insufficient_balance');
SELECT t.expect_error(format('SELECT public.admin_review_partner_payout(%L, false)', (SELECT v FROM t.v WHERE k='p1')), 'rejection_reason_required');
SELECT public.admin_review_partner_payout((SELECT v::uuid FROM t.v WHERE k='p1'), false, 'refund');
SELECT t.login('a1');
DO $$ BEGIN ASSERT t.available() = 114000, 'after refund ' || t.available(); END $$;
INSERT INTO t.v SELECT 'p3', id::text FROM public.request_partner_payout(114000, 'UAH', 'FOP Test', 'GB82WEST12345698765432');
SELECT t.login('a9');
SELECT public.admin_review_partner_payout((SELECT v::uuid FROM t.v WHERE k='p3'), true);
SELECT t.expect_error(format('SELECT public.admin_mark_partner_payout_paid(%L, %L)', (SELECT v FROM t.v WHERE k='p3'), ' '), 'payment_reference_required');
SELECT public.admin_mark_partner_payout_paid((SELECT v::uuid FROM t.v WHERE k='p3'), 'BANK-1');
SELECT t.expect_error(format('SELECT public.admin_review_partner_payout(%L, false, %L)', (SELECT v FROM t.v WHERE k='p3'), 'late'), 'invalid_payout_transition');
DO $$ BEGIN
  ASSERT (SELECT array_agg(action ORDER BY id) FROM public.audit_log
           WHERE entity_type = 'partner_payout' AND entity_id = (SELECT v FROM t.v WHERE k='p3')) = ARRAY['requested', 'approved', 'paid'], 'audit';
END $$;

-- Suspension closes the link and payouts.
SELECT public.admin_set_partner_status((SELECT id FROM public.partners), 'suspended');
SET LOCAL ROLE anon;
RESET ROLE;
DO $$ BEGIN ASSERT (SELECT count(*) FROM public.get_referral_info((SELECT v FROM t.v WHERE k='code'))) = 0; END $$;
SET LOCAL ROLE authenticated;
SELECT t.login('a1');
SELECT t.expect_error($$SELECT public.request_partner_payout(1, 'UAH', 'FOP Test', 'GB82WEST12345698765432')$$, 'partner_suspended');
SELECT t.expect_error($$SELECT public._partner_audit(NULL, 'x', NULL, 'x', NULL, NULL)$$, 'permission denied');
SELECT t.expect_error($$SELECT public._new_referral_code('partner', NULL, NULL)$$, 'permission denied');
RESET ROLE;
-- UA IBAN length and checksum
DO $$ BEGIN
  ASSERT public._iban_is_valid('UA213223130000026007233566001');
  ASSERT NOT public._iban_is_valid('UA21322313000002600723356600');
END $$;
ROLLBACK;
\echo partner_cabinet: ok
