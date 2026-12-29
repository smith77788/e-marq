-- Run against a database with all migrations applied:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/acquisitions.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-0000000000a2', 'admin@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'stranger@test.invalid'),
  ('00000000-0000-0000-0000-0000000000f0', 'platform@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'acq-a', 'A', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-00000000000b', 'acq-b', 'B', '00000000-0000-0000-0000-0000000000b2');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'admin');
INSERT INTO public.user_roles (user_id, role) VALUES ('00000000-0000-0000-0000-0000000000f0', 'super_admin');

CREATE SCHEMA t_acq;
CREATE FUNCTION t_acq.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%' || _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
CREATE FUNCTION t_acq.login(_suffix text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub',
    CASE WHEN _suffix = '' THEN '' ELSE '00000000-0000-0000-0000-0000000000' || _suffix END, true);
$$;
GRANT USAGE ON SCHEMA t_acq TO authenticated, service_role;

-- Two customers bought 400 days ago; one came back. Fixed clock: 2026-12-15.
INSERT INTO public.products (id, tenant_id, name, price_cents, currency) VALUES
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-00000000000a', 'P', 1000, 'UAH');
INSERT INTO public.product_economics (tenant_id, product_id, cogs_cents) VALUES
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000e1', 400);
SELECT set_config('marq.bulk_import', 'on', true);
INSERT INTO public.customers (id, tenant_id, email, consent_marketing) VALUES
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000000a', 'c1@x.test', true),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-00000000000a', 'c2@x.test', false);
INSERT INTO public.orders (id, tenant_id, customer_id, status, total_cents, shipping_cost_cents, currency, created_at) VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000c1', 'paid', 1000, 0, 'UAH', '2025-11-10Z'),
  ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000c1', 'fulfilled', 1900, 100, 'UAH', '2026-02-10Z'),
  ('00000000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000c2', 'paid', 1000, 0, 'UAH', '2025-11-10Z'),
  ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000c2', 'refunded', 9000, 0, 'UAH', '2026-02-11Z');
-- d2: two items for 2000, 1800 received after a 10% discount.
INSERT INTO public.order_items (tenant_id, order_id, product_id, product_name, quantity, unit_price_cents) VALUES
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-0000000000e1', 'P', 2, 1000);

-- No consent, no facts and no valuation, also for the backend.
SET LOCAL ROLE service_role;
SELECT t_acq.expect_error($$SELECT public.get_asset_facts('00000000-0000-0000-0000-00000000000a')$$, 'valuation_consent_required');
SELECT t_acq.expect_error($$INSERT INTO public.asset_valuations (tenant_id, status, currency, facts, result, engine_version)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'insufficient_data', 'UAH', '{}', '{}', 't')$$, 'valuation_consent_required');
SELECT t_acq.expect_error($$INSERT INTO public.asset_valuation_consents (tenant_id, currency, monthly_fixed_costs_cents, monthly_ad_spend_cents)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'UAH', 0, 0)$$, 'permission denied');

-- Only the owner consents: not an admin, a stranger or the platform.
SET LOCAL ROLE authenticated;
SELECT t_acq.login(s), t_acq.expect_error($$SELECT public.set_valuation_consent('00000000-0000-0000-0000-00000000000a', true, 'UAH', 100, 50)$$, 'only_owner_can_decide')
  FROM unnest(ARRAY['a2', 'b2', 'f0']) s;
SELECT t_acq.login('a1');
SELECT public.set_valuation_consent('00000000-0000-0000-0000-00000000000a', true, 'UAH', 100, 50);
SELECT t_acq.expect_error($$SELECT public.get_asset_facts('00000000-0000-0000-0000-00000000000a')$$, 'permission denied');

SET LOCAL ROLE service_role;
SELECT t_acq.login('');
DO $$ DECLARE f jsonb := public.get_asset_facts('00000000-0000-0000-0000-00000000000a', '2026-12-15Z'); BEGIN
  ASSERT jsonb_array_length(f->'months') = 24, 'months';
  ASSERT f->'months'->11 = '{"month": "2025-11", "revenue_cents": 2000, "orders": 2}', 'month: ' || (f->'months'->11)::text;
  ASSERT f->'months'->14 = '{"month": "2026-02", "revenue_cents": 1800, "orders": 1}', 'refund or shipping counted: ' || (f->'months'->14)::text;
  ASSERT (f->>'costed_net_cents')::int = 1800 AND (f->>'costed_cost_cents')::int = 800, 'margin ' || f::text;
  ASSERT (f->>'retention_cohort')::int = 2 AND (f->>'retention_returned')::int = 1, 'retention';
  ASSERT (f->>'reachable_customers')::int = 1 AND (f->>'lapsed_reachable')::int = 1, 'consent ignored';
  ASSERT f::text NOT LIKE '%x.test%', 'personal data in facts';
END $$;
INSERT INTO public.asset_valuations (id, tenant_id, status, currency, equity_low_cents, equity_base_cents, equity_high_cents, facts, result, engine_version)
VALUES ('00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-00000000000a', 'ok', 'UAH', 500, 1000, 2000, '{}', '{}', 't');

-- The price must match the valuation, the stake must be 51 to 100.
SELECT t_acq.expect_error($$SELECT public.create_acquisition_offer('00000000-0000-0000-0000-000000000011', 'BUYOUT', 60, 100, NULL, 'x', '2099-01-01', NULL)$$, 'price_does_not_match_valuation');
SELECT t_acq.expect_error($$SELECT public.create_acquisition_offer('00000000-0000-0000-0000-000000000011', 'BUYOUT', 50, 500, NULL, 'x', '2099-01-01', NULL)$$, 'stake_pct');
SELECT set_config('t.buyout', public.create_acquisition_offer('00000000-0000-0000-0000-000000000011', 'BUYOUT', 60, 600, NULL, 'x', '2099-01-01', NULL)::text, true);
SELECT set_config('t.manage', public.create_acquisition_offer('00000000-0000-0000-0000-000000000011', 'MANAGEMENT', NULL, NULL, 50, 'x', '2099-01-01', NULL)::text, true);
SELECT t_acq.expect_error($$UPDATE public.acquisition_offers SET status = 'SIGNED'$$, 'permission denied');

-- The store's owner sees no draft, cannot advance one, and has no autopilot yet.
SET LOCAL ROLE authenticated;
SELECT t_acq.login('a1');
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.acquisition_offers) = 0, 'draft visible';
  ASSERT (SELECT count(*) FROM public.asset_valuations) = 0, 'valuation visible';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE action LIKE 'offer.%') = 0, 'draft visible in audit';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE action = 'valuation.created') = 1, 'valuation must be logged for the owner';
END $$;
SELECT t_acq.expect_error($$SELECT public.advance_acquisition_offer(current_setting('t.manage')::uuid, 'LEGAL_APPROVED', 'L')$$, 'forbidden');
SELECT t_acq.expect_error($$SELECT public.activate_store_autopilot('00000000-0000-0000-0000-00000000000a')$$, 'no_signed_deal');

-- No signature without a named lawyer first.
SELECT t_acq.login('f0');
SELECT t_acq.expect_error($$SELECT public.advance_acquisition_offer(current_setting('t.manage')::uuid, 'SIGNED', 'doc')$$, 'invalid_offer_transition');
SELECT t_acq.expect_error($$SELECT public.advance_acquisition_offer(current_setting('t.manage')::uuid, 'LEGAL_APPROVED', ' ')$$, 'note_required');
SELECT public.advance_acquisition_offer(current_setting('t.manage')::uuid, 'LEGAL_APPROVED', 'Lawyer');
SELECT public.advance_acquisition_offer(current_setting('t.manage')::uuid, 'SIGNED', 'No. 1');
-- The platform cannot take control by itself, even with a signed deal.
SELECT t_acq.expect_error($$SELECT public.activate_store_autopilot('00000000-0000-0000-0000-00000000000a')$$, 'only_owner_can_hand_over');

-- Autopilot.
SET LOCAL ROLE service_role;
SELECT t_acq.login('');
INSERT INTO public.agent_proposals
  (id, tenant_id, agent_type, action_type, title, summary, expected_revenue_cents, currency, confidence_score, execution_payload, rollback_payload)
SELECT ('00000000-0000-0000-0001-0000000000' || lpad(n::text, 2, '0'))::uuid,
       ('00000000-0000-0000-0000-00000000000' || CASE WHEN n = 9 THEN 'b' ELSE 'a' END)::uuid,
       't', 'price', 't', 's', 1, 'UAH', 0.5, '{}', CASE WHEN n <> 8 THEN '{}'::jsonb END
  FROM generate_series(1, 9) n;
CREATE FUNCTION pg_temp.try(n int) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(r->>'reason', r->>'approved')
    FROM public.autopilot_approve_proposal(('00000000-0000-0000-0001-0000000000' || lpad(n::text, 2, '0'))::uuid) r;
$$;
DO $$ BEGIN ASSERT pg_temp.try(1) = 'autopilot_off', 'approved without autopilot'; END $$;
SELECT t_acq.expect_error($$UPDATE public.agent_proposals SET status = 'APPROVED', approval_mode = 'autopilot'$$, 'proposal_autopilot_not_allowed');
SELECT t_acq.expect_error($$UPDATE public.agent_proposals SET approval_mode = 'autopilot'$$, 'proposal_review_is_immutable');

SET LOCAL ROLE authenticated;
SELECT t_acq.login('a2');
SELECT t_acq.expect_error($$SELECT public.activate_store_autopilot('00000000-0000-0000-0000-00000000000a')$$, 'only_owner_can_hand_over');
SELECT t_acq.expect_error($$SELECT public.autopilot_approve_proposal('00000000-0000-0000-0001-000000000001')$$, 'permission denied');
SELECT t_acq.login('a1');
SELECT public.activate_store_autopilot('00000000-0000-0000-0000-00000000000a');

SET LOCAL ROLE service_role;
SELECT t_acq.login('');
DO $$ BEGIN
  ASSERT pg_temp.try(1) = 'true', 'not approved';
  ASSERT pg_temp.try(1) = 'not_pending', 'approved twice';
  ASSERT pg_temp.try(8) = 'not_reversible', 'irreversible action approved';
  ASSERT pg_temp.try(9) = 'autopilot_off', 'another store approved';
  ASSERT (public.claim_proposal_execution('00000000-0000-0000-0001-000000000001')).id IS NOT NULL, 'claim';
  PERFORM public.complete_proposal_execution('00000000-0000-0000-0001-000000000001', true);
END $$;
-- The owner can still undo what autopilot did.
SET LOCAL ROLE authenticated;
SELECT t_acq.login('a1');
SELECT public.request_proposal_rollback('00000000-0000-0000-0001-000000000001');
SET LOCAL ROLE service_role;
SELECT t_acq.login('');
SELECT public.complete_proposal_rollback('00000000-0000-0000-0001-000000000001', true);

-- Three failures stop it; the platform may resume after that, not after the owner's stop.
DO $$ DECLARE n int; BEGIN
  FOR n IN 2..4 LOOP
    ASSERT pg_temp.try(n) = 'true', 'approve ' || n;
    PERFORM public.claim_proposal_execution(('00000000-0000-0000-0001-00000000000' || n)::uuid);
    PERFORM public.complete_proposal_execution(('00000000-0000-0000-0001-00000000000' || n)::uuid, false);
  END LOOP;
END $$;
RESET ROLE;
-- One transaction has one now(): age the activation so the failures come after it.
UPDATE public.store_autopilot SET activated_at = now() - interval '1 hour';
SET LOCAL ROLE service_role;
DO $$ BEGIN
  ASSERT pg_temp.try(5) = 'circuit_breaker', 'no breaker';
  ASSERT pg_temp.try(5) = 'autopilot_off', 'still on';
END $$;
SET LOCAL ROLE authenticated;
SELECT t_acq.login('f0');
SELECT public.activate_store_autopilot('00000000-0000-0000-0000-00000000000a');
RESET ROLE;
UPDATE public.store_autopilot SET daily_limit = 4;
SET LOCAL ROLE service_role;
SELECT t_acq.login('');
DO $$ BEGIN ASSERT pg_temp.try(5) = 'daily_limit', 'no daily limit'; END $$;
SET LOCAL ROLE authenticated;
SELECT t_acq.login('a1');
SELECT public.stop_store_autopilot('00000000-0000-0000-0000-00000000000a', 'enough');
SELECT t_acq.login('f0');
SELECT t_acq.expect_error($$SELECT public.activate_store_autopilot('00000000-0000-0000-0000-00000000000a')$$, 'only_owner_can_hand_over');

-- Withdrawing consent removes valuations and unsigned offers, and keeps the signed deal.
SELECT t_acq.login('a1');
SELECT public.set_valuation_consent('00000000-0000-0000-0000-00000000000a', false);
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.asset_valuations) = 0, 'valuations kept';
  ASSERT (SELECT string_agg(status, ',') FROM public.acquisition_offers) = 'SIGNED', 'offers';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE proposal_id IS NOT NULL AND action = 'proposal.approved'
           AND after->>'approval_mode' = 'autopilot') = 4, 'automatic approvals must be audited';
  ASSERT (SELECT string_agg(action, ',' ORDER BY id) FROM public.audit_log WHERE entity_type = 'store_autopilot')
       = 'autopilot.activated,autopilot.stopped,autopilot.activated,autopilot.stopped', 'autopilot audit';
END $$;
ROLLBACK;
\echo acquisitions: ok
