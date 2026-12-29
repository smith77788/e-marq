-- psql -v ON_ERROR_STOP=1 -f supabase/tests/micro_production.sql   (all migrations applied)
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'stranger@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'prod-a', 'A', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-00000000000b', 'prod-b', 'B', '00000000-0000-0000-0000-0000000000b2');
INSERT INTO public.orders (id, tenant_id, status, total_cents, currency) VALUES
  ('00000000-0000-0000-0000-000000000d01', '00000000-0000-0000-0000-00000000000a', 'pending', 90000, 'UAH');
INSERT INTO public.order_items (id, order_id, tenant_id, product_name, quantity, unit_price_cents)
SELECT ('00000000-0000-0000-0000-000000000e0' || n)::uuid, '00000000-0000-0000-0000-000000000d01',
       '00000000-0000-0000-0000-00000000000a', 'Insole', 1, 45000 FROM generate_series(1, 4) n;

CREATE SCHEMA t_prod;
CREATE FUNCTION t_prod.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
-- Shorthands used by the test only.
CREATE FUNCTION t_prod.job(n int) RETURNS uuid LANGUAGE sql AS
  $$ SELECT ('00000000-0000-0000-0000-000000000f0' || n)::uuid $$;
CREATE FUNCTION t_prod.proposal(n int) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS
  $$ SELECT proposal_id FROM public.production_jobs WHERE id = t_prod.job(n) $$;
CREATE FUNCTION t_prod.propose(n int) RETURNS uuid LANGUAGE sql AS
  $$ SELECT public.propose_production_job(t_prod.job(n), '00000000-0000-0000-0000-000000000c01', 'hash' || n, '{}', 't', 's', '{}') $$;
CREATE FUNCTION t_prod.act_as(_user text) RETURNS void LANGUAGE sql AS
  $$ SELECT set_config('request.jwt.claim.sub', _user, true) $$;
GRANT USAGE ON SCHEMA t_prod TO authenticated, service_role;

SET LOCAL ROLE service_role;
INSERT INTO public.production_nodes (id, tenant_id, name, country, city, machine, token_prefix, token_hash)
VALUES ('00000000-0000-0000-0000-000000000c01', '00000000-0000-0000-0000-00000000000a', 'N', 'UA', 'Kyiv', '{}', 'pfx', 'secret-hash');
INSERT INTO public.production_jobs (id, tenant_id, order_id, order_item_id, product_type, side, material, measures, consent_at, consent_method)
SELECT t_prod.job(n), '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000d01',
       ('00000000-0000-0000-0000-000000000e0' || n)::uuid, 'insole', 'left', 'TPU_95A',
       '{"lengthMm":262}', now(), 'written' FROM generate_series(1, 4) n;

-- Another store's order, a duplicate part, an unpaid order.
SELECT t_prod.expect_error($$INSERT INTO public.production_jobs (tenant_id, order_id, order_item_id, product_type, side, material, measures, consent_at, consent_method)
  VALUES ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000d01', '00000000-0000-0000-0000-000000000e01', 'insole', 'right', 'TPU_95A', '{}', now(), 'written')$$, 'order_item_not_found');
SELECT t_prod.expect_error($$INSERT INTO public.production_jobs (tenant_id, order_id, order_item_id, product_type, side, material, measures, consent_at, consent_method)
  VALUES ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000d01', '00000000-0000-0000-0000-000000000e01', 'insole', 'left', 'TPU_95A', '{}', now(), 'written')$$, 'duplicate key');
SELECT t_prod.expect_error('SELECT t_prod.propose(1)', 'order_not_paid');
RESET ROLE;
UPDATE public.orders SET status = 'paid', paid_at = now() WHERE id = '00000000-0000-0000-0000-000000000d01';
SET LOCAL ROLE service_role;
SELECT t_prod.propose(n) FROM generate_series(1, 4) n;
DO $$ BEGIN ASSERT t_prod.propose(1) IS NULL, 'proposed twice'; END $$;

-- Without approval the backend can offer nothing.
SELECT t_prod.expect_error($$UPDATE public.production_jobs SET status = 'OFFERED'$$, 'production_requires_approved_proposal');
SELECT t_prod.expect_error($$UPDATE public.production_jobs SET design_hash = 'other'$$, 'approved_design_is_immutable');
DO $$ BEGIN ASSERT NOT public.dispatch_production_job(t_prod.proposal(1), '{"v":1}'), 'dispatched without approval'; END $$;

-- A stranger sees nothing; a member never sees measures, recipe or token hash.
SET LOCAL ROLE authenticated;
SELECT t_prod.act_as('00000000-0000-0000-0000-0000000000b2');
DO $$ BEGIN
  ASSERT (SELECT count(id) FROM public.production_jobs) = 0, 'cross-tenant jobs';
  ASSERT (SELECT count(id) FROM public.production_nodes) = 0, 'cross-tenant nodes';
END $$;
SELECT t_prod.act_as('00000000-0000-0000-0000-0000000000a1');
DO $$ BEGIN ASSERT (SELECT count(id) FROM public.production_jobs) = 4, 'owner sees jobs'; END $$;
SELECT t_prod.expect_error('SELECT measures FROM public.production_jobs', 'permission denied');
SELECT t_prod.expect_error('SELECT sealed_recipe FROM public.production_jobs', 'permission denied');
SELECT t_prod.expect_error('SELECT token_hash FROM public.production_nodes', 'permission denied');
SELECT t_prod.expect_error($$UPDATE public.production_jobs SET status = 'CANCELLED'$$, 'permission denied');
SELECT t_prod.expect_error($$SELECT public.dispatch_production_job(gen_random_uuid(), '{}')$$, 'permission denied');
SELECT public.review_agent_proposal(t_prod.proposal(n), true) FROM generate_series(1, 4) n;

SET LOCAL ROLE service_role;
SELECT t_prod.act_as('');
DO $$ BEGIN
  ASSERT public.dispatch_production_job(t_prod.proposal(1), '{"v":1}'), 'dispatch 1';
  ASSERT NOT public.dispatch_production_job(t_prod.proposal(1), '{"v":1}'), 'dispatched twice';
  ASSERT public.dispatch_production_job(t_prod.proposal(2), '{"v":1}'), 'dispatch 2';
  ASSERT public.dispatch_production_job(t_prod.proposal(3), NULL, 'design_changed'), 'failed dispatch 3';
  ASSERT (SELECT status = 'CANCELLED' AND measures IS NULL FROM public.production_jobs WHERE id = t_prod.job(3)), 'job 3';
  ASSERT (SELECT execution_status = 'FAILED' FROM public.agent_proposals WHERE id = t_prod.proposal(3)), 'proposal 3';
  ASSERT public.dispatch_production_job(t_prod.proposal(4), '{"v":1}'), 'dispatch 4';
END $$;

-- Undo: possible before the machine starts, refused afterwards.
UPDATE public.production_jobs SET status = 'PRODUCING' WHERE id IN (t_prod.job(2), t_prod.job(4));
SET LOCAL ROLE authenticated;
SELECT t_prod.act_as('00000000-0000-0000-0000-0000000000a1');
SELECT public.request_proposal_rollback(t_prod.proposal(1));
SELECT public.request_proposal_rollback(t_prod.proposal(2));
SET LOCAL ROLE service_role;
SELECT t_prod.act_as('');
DO $$ BEGIN
  ASSERT public.rollback_production_dispatch(t_prod.proposal(1)), 'recall';
  ASSERT NOT public.rollback_production_dispatch(t_prod.proposal(2)), 'recalled a running job';
  ASSERT (SELECT status FROM public.agent_proposals WHERE id = t_prod.proposal(1)) = 'ROLLED_BACK', 'p1';
  ASSERT (SELECT status FROM public.agent_proposals WHERE id = t_prod.proposal(2)) = 'APPROVED', 'p2';
  ASSERT (SELECT status FROM public.production_jobs WHERE id = t_prod.job(2)) = 'PRODUCING', 'j2';
END $$;

-- A borderline part is decided by the owner only; then the measures are gone.
UPDATE public.production_jobs SET status = 'NEEDS_REVIEW' WHERE id = t_prod.job(2);
SELECT t_prod.expect_error($$UPDATE public.production_jobs SET status = 'COMPLETED' WHERE id = t_prod.job(2)$$, 'part_review_requires_workspace_admin');
UPDATE public.production_jobs SET status = 'COMPLETED' WHERE id = t_prod.job(4);
SELECT t_prod.expect_error($$UPDATE public.production_jobs SET status = 'QUEUED' WHERE id = t_prod.job(4)$$, 'invalid_production_transition');
SET LOCAL ROLE authenticated;
SELECT t_prod.act_as('00000000-0000-0000-0000-0000000000b2');
SELECT t_prod.expect_error('SELECT public.review_production_part(t_prod.job(2), true)', 'production_job_not_found');
SELECT t_prod.act_as('00000000-0000-0000-0000-0000000000a1');
SELECT public.review_production_part(t_prod.job(2), true);
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.production_jobs WHERE measures IS NOT NULL OR sealed_recipe IS NOT NULL) = 0, 'measures kept';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE entity_type = 'production_jobs') >= 12, 'audit rows';
  ASSERT (SELECT count(*) FROM public.audit_log WHERE entity_type LIKE 'production%'
           AND (before::text || after::text ~ 'lengthMm|secret-hash' OR after ? 'measures' OR after ? 'token_hash')) = 0, 'secret in audit';
END $$;
ROLLBACK;
\echo micro_production: ok
