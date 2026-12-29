-- Billing and AI metering checks. Run on a migrated database; leaves no data behind:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/billing.test.sql
BEGIN;
CREATE FUNCTION pg_temp.ok(_cond boolean, _what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF _cond IS NOT TRUE THEN RAISE EXCEPTION 'FAILED: %', _what; END IF; RAISE NOTICE 'ok: %', _what; END $$;
CREATE FUNCTION pg_temp.auth(_req text, _t uuid, _tier text, _bg boolean, _fast bigint, _flag bigint, _agent text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql AS $$ SELECT public.ai_authorize(_req, 1, _t, _agent, _tier, _bg, _fast, _flag) $$;
CREATE FUNCTION pg_temp.rec(_req text, _t uuid, _cost bigint, _status text DEFAULT 'ok', _attempt int DEFAULT 1)
RETURNS void LANGUAGE sql AS $$ SELECT public.ai_record(_req, _attempt, _t, 'test', NULL, 'fast', 'anthropic', 'm',
  100, 0, 10, _cost, false, 5, _status); $$;

-- In an empty database the first user becomes super admin; keep that away from the brand owners.
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-4000-8000-0000000000a0','root@test.local');
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-0000000000a1','a@test.local'), ('00000000-0000-4000-8000-0000000000a2','b@test.local');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-4000-8000-0000000000b1','bt-one','One','00000000-0000-4000-8000-0000000000a1'),
  ('00000000-0000-4000-8000-0000000000b2','bt-two','Two','00000000-0000-4000-8000-0000000000a1'),
  ('00000000-0000-4000-8000-0000000000b3','bt-three','Three','00000000-0000-4000-8000-0000000000a2');
\set one '''00000000-0000-4000-8000-0000000000b1'''
\set two '''00000000-0000-4000-8000-0000000000b2'''
\set three '''00000000-0000-4000-8000-0000000000b3'''

-- Trial
SELECT pg_temp.ok(status = 'trial' AND trial_ends_at = now() + interval '14 days', 'new brand gets a 14-day trial')
  FROM public.tenant_subscriptions WHERE tenant_id = :one;
SELECT pg_temp.ok(status = 'expired', 'second brand of the same owner gets no second trial')
  FROM public.tenant_subscriptions WHERE tenant_id = :two;
SELECT pg_temp.ok(pg_temp.auth('t2', :two, 'fast', true, 1, 1) ->> 'reason' = 'subscription_inactive', 'no trial, no AI');
SELECT pg_temp.ok((pg_temp.auth('t1', :one, 'flagship', false, 100, 1000) ->> 'allowed')::boolean, 'trial can use AI');
SELECT public.ai_release('t1');
SELECT pg_temp.ok(pg_temp.auth('t1b', :one, 'fast', true, 3000001, 3000001) ->> 'reason' = 'cost_budget_exceeded',
  'trial budget is capped');

-- Payment
CREATE TEMP TABLE p AS SELECT * FROM public.billing_create_payment(:one, 'subscription', 'starter', 'monobank');
SELECT pg_temp.ok(amount_cents = 120000 AND currency = 'UAH', 'price comes from the plan') FROM p;
SELECT pg_temp.ok(public.billing_complete_payment(id, 100, 'UAH', 'x') = 'amount_mismatch', 'wrong amount is rejected') FROM p;
SELECT pg_temp.ok(status = 'trial', 'wrong amount activates nothing') FROM public.tenant_subscriptions WHERE tenant_id = :one;
SELECT pg_temp.ok(public.billing_complete_payment(id, 120000, 'UAH', 'x', 'tok', NULL, '4444****1111') = 'completed', 'payment completes') FROM p;
SELECT pg_temp.ok(public.billing_complete_payment(id, 120000, 'UAH', 'x') = 'already_completed', 'repeat webhook changes nothing') FROM p;
SELECT pg_temp.ok(s.status = 'active' AND s.billing_mode = 'auto' AND pl.key = 'starter'
  AND s.current_period_end = now() + interval '1 month', 'plan is active for one month')
  FROM public.tenant_subscriptions s JOIN public.plans pl ON pl.id = s.plan_id WHERE s.tenant_id = :one;

-- Profit Guard: Start = $29, cap 25% = 7,250,000, economy from 20% = 5,800,000
SELECT pg_temp.ok(pg_temp.auth('g0', :one, 'fast', true, 1, 1, 'seo') ->> 'reason' = 'agent_not_in_plan', 'Start has three agents only');
SELECT pg_temp.ok((pg_temp.auth('g1', :one, 'flagship', true, 100, 5800000, 'retention') ->> 'tier') = 'flagship', 'flagship below 20%');
SELECT pg_temp.rec('g1', :one, 5799999); SELECT public.ai_release('g1');
SELECT pg_temp.ok((pg_temp.auth('g2', :one, 'flagship', true, 100, 1000) ->> 'tier') = 'flagship', 'still flagship one micro-dollar below 20%');
SELECT pg_temp.rec('g2', :one, 1); SELECT pg_temp.rec('g2', :one, 1); SELECT public.ai_release('g2');
SELECT pg_temp.ok(cost_micro_usd = 5800000 AND actions_used = 0, 'background work uses no actions; a repeat record is ignored')
  FROM public.ai_cost_periods c WHERE billing_tenant_id = :one AND period_start =
    (SELECT current_period_start FROM public.tenant_subscriptions WHERE tenant_id = :one);
SELECT pg_temp.ok(count(*) = 1, 'economy mode raises one internal alert') FROM public.billing_alerts WHERE tenant_id = :one AND kind = 'ai_economy_mode';
SELECT pg_temp.ok((pg_temp.auth('g3', :one, 'flagship', true, 100, 1000) ->> 'tier') = 'fast', 'background work moves to the fast tier at 20%');
SELECT pg_temp.ok((pg_temp.auth('g4', :one, 'flagship', false, 100, 1000) ->> 'tier') = 'flagship', 'interactive work stays on flagship');
SELECT public.ai_release('g3'), public.ai_release('g4');
SELECT pg_temp.ok((pg_temp.auth('g5', :one, 'flagship', false, 1000000, 1450001) ->> 'tier') = 'fast', 'flagship that does not fit becomes fast');
SELECT pg_temp.ok(pg_temp.auth('g6', :one, 'fast', false, 1000000, 1) ->> 'reason' = 'busy', 'parallel calls cannot overspend together');
SELECT pg_temp.rec('g5', :one, 200, 'error', 1); SELECT pg_temp.rec('g5', :one, 300, 'ok', 2);
SELECT pg_temp.ok(cost_micro_usd = 5800500 AND actions_used = 1, 'two attempts bill twice and count as one action')
  FROM public.ai_cost_periods WHERE billing_tenant_id = :one AND cost_micro_usd > 0;
SELECT pg_temp.ok(amount_micro_usd = 999500, 'spent money leaves the reservation') FROM public.ai_reservations WHERE request_id = 'g5';
SELECT public.ai_release('g5');
SELECT pg_temp.ok(pg_temp.auth('g7', :one, 'fast', false, 1449501, 1449501) ->> 'reason' = 'cost_budget_exceeded', 'hard stop at 25%');

-- Quota and top-up
UPDATE public.ai_cost_periods SET actions_used = 500, cost_micro_usd = 7250000 WHERE billing_tenant_id = :one AND cost_micro_usd > 0;
SELECT pg_temp.ok(pg_temp.auth('q1', :one, 'fast', false, 1, 1) ->> 'reason' = 'action_quota_exceeded', 'action 501 is refused');
SELECT pg_temp.ok(count(*) = 1, 'owner is told once') FROM public.owner_notifications WHERE tenant_id = :one AND kind = 'ai_quota_exhausted'
  AND metadata ->> 'dedup' = (SELECT current_period_start::text FROM public.tenant_subscriptions WHERE tenant_id = :one);
CREATE TEMP TABLE tp AS SELECT * FROM public.billing_create_payment(:one, 'topup', 'pack_500', 'stripe');
SELECT pg_temp.ok(public.billing_complete_payment(id, 1500, 'usd', 'pi') = 'completed', 'top-up is paid') FROM tp;
SELECT pg_temp.ok((pg_temp.auth('q2', :one, 'fast', false, 1000, 1000) ->> 'allowed')::boolean, 'top-up reopens AI');
SELECT pg_temp.rec('q2', :one, 900); SELECT public.ai_release('q2');
SELECT pg_temp.ok(actions_used = 1 AND cost_micro_usd = 900 AND budget_micro_usd = 3750000, 'top-up gives the action and pays the cost')
  FROM public.ai_topup_purchases WHERE tenant_id = :one;
SELECT pg_temp.ok(public.grant_ai_actions(:one, 1, 'referral_bonus', 'ref-1', now() + interval '30 days')
  = public.grant_ai_actions(:one, 1, 'referral_bonus', 'ref-1', now() + interval '30 days'), 'a bonus is granted once');
SELECT pg_temp.ok(public.consume_ai_action(:one, 'proposal:1', 'proposal_approved') = '{"allowed": true, "duplicate": false}', 'approval is one action');
SELECT pg_temp.ok((public.consume_ai_action(:one, 'proposal:1', 'proposal_approved') ->> 'duplicate')::boolean, 'approving twice charges once');
SELECT pg_temp.ok((SELECT actions_used FROM public.ai_topup_purchases WHERE source = 'referral_bonus' AND tenant_id = :one) = 1
  AND (SELECT actions_used FROM public.ai_topup_purchases WHERE source = 'payment' AND tenant_id = :one) = 1, 'the expiring bonus is used before the paid pack');
SELECT pg_temp.ok(public.consume_ai_action(:two, 'proposal:2', 'proposal_approved') ->> 'reason' = 'subscription_inactive', 'no plan, no approval charge');

-- Renewal
UPDATE public.tenant_subscriptions SET current_period_start = now() - interval '1 month', current_period_end = now(), next_charge_at = now()
 WHERE tenant_id = :one;
CREATE TEMP TABLE r1 AS SELECT * FROM public.billing_claim_renewals();
SELECT pg_temp.ok((SELECT count(*) FROM r1) = 1 AND (SELECT count(*) FROM public.billing_claim_renewals()) = 0, 'one period is claimed once');
SELECT public.billing_fail_payment(payment_id, 'declined') FROM r1;
SELECT pg_temp.ok(status = 'past_due' AND public.subscription_is_live(s) AND next_charge_at = now() + interval '1 day'
  AND grace_until = current_period_end + interval '7 days', 'declined renewal: retry tomorrow, access for 7 days')
  FROM public.tenant_subscriptions s WHERE tenant_id = :one;
UPDATE public.tenant_subscriptions SET next_charge_at = now() WHERE tenant_id = :one;
CREATE TEMP TABLE r2 AS SELECT * FROM public.billing_claim_renewals();
SELECT pg_temp.ok(public.billing_complete_payment(payment_id, 120000, 'UAH', 'y') = 'completed', 'second try succeeds') FROM r2;
SELECT pg_temp.ok(status = 'active' AND current_period_start = now() AND charge_attempts = 0, 'renewal continues the paid period')
  FROM public.tenant_subscriptions WHERE tenant_id = :one;

-- Upgrade mid-period keeps the value of unused time
CREATE TEMP TABLE u AS SELECT * FROM public.billing_create_payment(:one, 'subscription', 'scale', 'monobank');
SELECT pg_temp.ok(public.billing_complete_payment(id, 1050000, 'UAH', 'z') = 'completed', 'upgrade is paid') FROM u;
SELECT pg_temp.ok(current_period_end > now() + interval '1 month 3 days' AND current_period_end < now() + interval '1 month 4 days',
  'unused Start time becomes extra Scale days') FROM public.tenant_subscriptions WHERE tenant_id = :one;

-- Agency brands share the payer's allowance
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
SELECT public.set_brand_payer(:two, :one);
SELECT pg_temp.ok((pg_temp.auth('a1', :two, 'fast', false, 10, 10) ->> 'allowed')::boolean, 'agency brand uses AI');
SELECT pg_temp.rec('a1', :two, 7);
SELECT pg_temp.ok(tenant_id = :two AND billing_tenant_id = :one, 'cost is charged to the agency') FROM public.ai_usage_events WHERE request_id = 'a1';
SELECT pg_temp.ok(public.check_feature_enabled(:two, 'white_label'), 'agency brand gets agency features');
DO $$ BEGIN
  PERFORM public.set_brand_payer('00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000b1');
  RAISE EXCEPTION 'FAILED: attached a brand of another owner';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: cannot attach a brand of another owner'; END $$;

-- Documents
SELECT pg_temp.ok(public.billing_issue_documents() = 0, 'no documents without seller details');
INSERT INTO public.billing_seller (legal_name, tax_id, address, iban, signatory) VALUES ('S','1','A','UA1','X');
INSERT INTO public.billing_profiles (tenant_id, legal_name) VALUES (:one, 'Buyer');
SELECT public.billing_issue_documents();
SELECT pg_temp.ok(count(*) FILTER (WHERE kind = 'invoice') = 4 AND count(*) FILTER (WHERE kind = 'act') = 0,
  'an invoice per payment, no act before the period ends') FROM public.billing_documents WHERE tenant_id = :one;
UPDATE public.subscription_payments SET period_end = now() WHERE id = (SELECT id FROM p);
SELECT pg_temp.ok(public.billing_issue_documents() = 1, 'the act follows the end of the period');
SELECT pg_temp.ok(public.billing_issue_documents() = 0, 'documents are issued once');

-- Refund
SELECT public.billing_refund_payment(id, 'reversed') FROM tp;
SELECT pg_temp.ok(expires_at <= now(), 'a refunded top-up stops working') FROM public.ai_topup_purchases WHERE payment_id = (SELECT id FROM tp);

-- Expiry
UPDATE public.tenant_subscriptions SET trial_ends_at = now() - interval '1 minute' WHERE tenant_id = :three;
SELECT pg_temp.ok(pg_temp.auth('e1', :three, 'fast', false, 1, 1) ->> 'reason' = 'subscription_inactive', 'trial ends on time, before the hourly job');
SELECT public.billing_lifecycle_tick();
SELECT pg_temp.ok(status = 'expired', 'trial expires') FROM public.tenant_subscriptions WHERE tenant_id = :three;
SELECT pg_temp.ok(public.check_plan_limit(:three, 'orders_count', 'max_orders_per_month'), 'an expired brand still receives shop orders');

-- Nobody but the server moves money or reads costs
SET LOCAL ROLE authenticated;
DO $$ DECLARE q text; BEGIN
  FOREACH q IN ARRAY ARRAY[
    $q$SELECT public.billing_complete_payment(gen_random_uuid(), 1, 'UAH', 'x')$q$,
    $q$SELECT public.add_balance('00000000-0000-4000-8000-0000000000b1','ai_credits',1,'x','plan_grant')$q$,
    $q$SELECT public.owner_topup_ai_credits('00000000-0000-4000-8000-0000000000b1',1)$q$,
    $q$SELECT public.ai_release('x')$q$,
    $q$SELECT token FROM public.billing_payment_methods$q$] LOOP
    BEGIN EXECUTE q; RAISE EXCEPTION 'FAILED: allowed %', q;
    EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: denied %', left(q, 50); END;
  END LOOP; END $$;
SELECT pg_temp.ok((SELECT count(*) FROM public.ai_cost_periods) = 0 AND (SELECT count(*) FROM public.plan_ai_policy) = 0, 'owners do not see costs');
SELECT pg_temp.ok(public.get_tenant_plan_summary(:one) -> 'plan' ->> 'key' = 'scale'
  AND public.get_tenant_plan_summary(:one)::text NOT LIKE '%micro%', 'owner summary works and hides costs');
ROLLBACK;
