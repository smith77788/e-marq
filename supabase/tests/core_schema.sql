-- Run against a database with all migrations applied:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/core_schema.sql
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-0000000000b2', 'stranger@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'gate-a', 'A', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-00000000000b', 'gate-b', 'B', '00000000-0000-0000-0000-0000000000b2');

CREATE SCHEMA t_gate;
CREATE FUNCTION t_gate.expect_error(_sql text, _msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE _sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE _msg || '%' THEN RAISE EXCEPTION 'expected "%", got "%"', _msg, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected "%", but it succeeded: %', _msg, _sql;
END $$;
GRANT USAGE ON SCHEMA t_gate TO authenticated, service_role;

SET LOCAL ROLE service_role;
INSERT INTO public.agent_proposals
  (id, tenant_id, agent_type, action_type, title, summary, expected_revenue_cents, currency,
   confidence_score, execution_payload, rollback_payload)
SELECT ('00000000-0000-0000-0000-0000000000' || s)::uuid, '00000000-0000-0000-0000-00000000000a',
       'test', 'price', 't', 's', 100, 'UAH', 0.5, '{"to":2}', CASE WHEN s <> 'c3' THEN '{"to":1}'::jsonb END
  FROM unnest(ARRAY['c1', 'c2', 'c3']) s;

-- Backend code alone can neither approve nor execute.
SELECT t_gate.expect_error($$UPDATE public.agent_proposals SET status='APPROVED'$$, 'proposal_review_requires_workspace_admin');
SELECT t_gate.expect_error($$UPDATE public.agent_proposals SET status='APPROVED', decided_by='00000000-0000-0000-0000-0000000000a1'$$, 'proposal_review_requires_workspace_admin');
SELECT t_gate.expect_error($$UPDATE public.agent_proposals SET execution_status='EXECUTING'$$, 'invalid_proposal_transition');
SELECT t_gate.expect_error($$UPDATE public.agent_proposals SET execution_payload='{}'$$, 'proposal_content_is_immutable');
DO $$ BEGIN ASSERT (public.claim_proposal_execution('00000000-0000-0000-0000-0000000000c1')).id IS NULL, 'claimed a PENDING proposal'; END $$;

-- Another workspace's owner sees and decides nothing.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', true);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.agent_proposals) = 0, 'cross-tenant read';
  ASSERT (SELECT count(*) FROM public.workspaces) = 1, 'cross-tenant workspaces';
  ASSERT (SELECT count(*) FROM public.audit_logs WHERE proposal_id IS NOT NULL) = 0, 'cross-tenant audit';
END $$;
SELECT t_gate.expect_error($$SELECT public.review_agent_proposal('00000000-0000-0000-0000-0000000000c1', true)$$, 'proposal_not_found');
SELECT t_gate.expect_error($$UPDATE public.agent_proposals SET title='x'$$, 'permission denied');
SELECT t_gate.expect_error($$SELECT public.claim_proposal_execution('00000000-0000-0000-0000-0000000000c1')$$, 'permission denied');

-- Owner approves c1 and c3, rejects c2.
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
SELECT public.review_agent_proposal('00000000-0000-0000-0000-0000000000c1', true);
SELECT public.review_agent_proposal('00000000-0000-0000-0000-0000000000c2', false, 'no');
SELECT public.review_agent_proposal('00000000-0000-0000-0000-0000000000c3', true);
SELECT t_gate.expect_error($$SELECT public.review_agent_proposal('00000000-0000-0000-0000-0000000000c2', true)$$, 'proposal_already_reviewed');

SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$ BEGIN
  ASSERT (public.claim_proposal_execution('00000000-0000-0000-0000-0000000000c1')).id IS NOT NULL, 'first claim';
  ASSERT (public.claim_proposal_execution('00000000-0000-0000-0000-0000000000c1')).id IS NULL, 'double claim';
  ASSERT (public.claim_proposal_execution('00000000-0000-0000-0000-0000000000c2')).id IS NULL, 'claimed REJECTED';
  PERFORM public.claim_proposal_execution('00000000-0000-0000-0000-0000000000c3');
END $$;
SELECT public.complete_proposal_execution('00000000-0000-0000-0000-0000000000c1', true, '{"ok":1}', '{"to":7}');
SELECT public.complete_proposal_execution('00000000-0000-0000-0000-0000000000c3', true);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
SELECT t_gate.expect_error($$SELECT public.request_proposal_rollback('00000000-0000-0000-0000-0000000000c3')$$, 'proposal_not_reversible');
SELECT public.request_proposal_rollback('00000000-0000-0000-0000-0000000000c1');
SET LOCAL ROLE service_role;
SELECT public.complete_proposal_rollback('00000000-0000-0000-0000-0000000000c1', false, 'api down');
SET LOCAL ROLE authenticated;
SELECT public.request_proposal_rollback('00000000-0000-0000-0000-0000000000c1');
SET LOCAL ROLE service_role;
SELECT public.complete_proposal_rollback('00000000-0000-0000-0000-0000000000c1', true);

RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT status = 'ROLLED_BACK' AND rollback_payload = '{"to":7}' FROM public.agent_proposals
           WHERE id = '00000000-0000-0000-0000-0000000000c1'), 'final state';
  ASSERT (SELECT string_agg(action, ',' ORDER BY id) FROM public.audit_log
           WHERE proposal_id = '00000000-0000-0000-0000-0000000000c1')
       = 'proposal.created,proposal.approved,proposal.execution_started,proposal.executed,'
      || 'proposal.rollback_started,proposal.rollback_failed,proposal.rollback_started,proposal.rolled_back', 'audit trail';
END $$;
SELECT t_gate.expect_error($$DELETE FROM public.audit_log$$, 'audit_log_is_append_only');

INSERT INTO public.tenant_integrations (tenant_id, provider, credentials_encrypted)
VALUES ('00000000-0000-0000-0000-00000000000a', 'shopify', 'topsecret');
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.audit_log WHERE after::text LIKE '%topsecret%'), 'secret in audit log';
END $$;

-- Storefront orders get linked to a customer, and a refund lowers the totals.
INSERT INTO public.orders (id, tenant_id, customer_email, customer_name, total_cents, status) VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-00000000000a', 'Buyer@x.test', 'B', 1000, 'pending'),
  ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-00000000000a', 'buyer@x.test', 'B', 500, 'pending');
UPDATE public.orders SET status = 'paid' WHERE id::text LIKE '%d1' OR id::text LIKE '%d2';
UPDATE public.orders SET status = 'fulfilled' WHERE id::text LIKE '%d1';
UPDATE public.orders SET status = 'refunded' WHERE id::text LIKE '%d2';
DO $$ BEGIN
  ASSERT (SELECT count(*) = 1 AND min(total_orders) = 1 AND min(total_spent_cents) = 1000 FROM public.customers
           WHERE tenant_id = '00000000-0000-0000-0000-00000000000a'), 'customer totals';
  ASSERT (SELECT count(DISTINCT customer_id) = 1 AND count(customer_id) = 2 FROM public.orders
           WHERE tenant_id = '00000000-0000-0000-0000-00000000000a'), 'orders linked';
END $$;
ROLLBACK;
\echo core_schema: ok
