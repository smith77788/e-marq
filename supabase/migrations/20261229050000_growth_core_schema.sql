-- ============================================================================
-- MARQ core, phase 1: unified workspace model + human-in-the-loop proposals.
--
-- `workspaces`, `integrations` and `audit_logs` are read-only views over the
-- tables the product already runs on (tenants, tenant_integrations, audit_log),
-- so there is a single source of truth. `agent_proposals` is a new table.
-- ============================================================================

-- 1. Unified customers / orders ----------------------------------------------
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS phone text,
  ADD COLUMN IF NOT EXISTS source text,
  ADD COLUMN IF NOT EXISTS external_id text;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS customer_phone text,
  -- Existing code already keys imports by metadata; expose the same values as
  -- columns instead of storing them twice.
  ADD COLUMN IF NOT EXISTS source text GENERATED ALWAYS AS (metadata->>'import_source') STORED,
  ADD COLUMN IF NOT EXISTS external_id text GENERATED ALWAYS AS (metadata->>'external_id') STORED;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS source text GENERATED ALWAYS AS (metadata->>'import_source') STORED,
  ADD COLUMN IF NOT EXISTS external_id text GENERATED ALWAYS AS (metadata->>'external_id') STORED;

-- Two connected shops may both have an order "1001": the key includes the source.
DROP INDEX IF EXISTS public.uq_orders_tenant_external_id;
CREATE UNIQUE INDEX uq_orders_tenant_source_external
  ON public.orders (tenant_id, COALESCE(source, ''), external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX uq_products_tenant_source_external
  ON public.products (tenant_id, COALESCE(source, ''), external_id) WHERE external_id IS NOT NULL;

-- Old imports kept the phone in metadata. Keep only values that are clearly a
-- full number, in the +<digits> form used by src/lib/ingestion/normalize.ts.
UPDATE public.customers c
   SET phone = '+' || CASE WHEN d.digits ~ '^0[0-9]{9}$' THEN '38' || d.digits ELSE d.digits END
  FROM (SELECT id, regexp_replace(metadata->>'phone', '[^0-9]', '', 'g') AS digits
          FROM public.customers WHERE metadata->>'phone' IS NOT NULL) d
 WHERE c.id = d.id AND c.phone IS NULL AND d.digits ~ '^(0[0-9]{9}|380[0-9]{9})$';

UPDATE public.orders o
   SET customer_id = c.id
  FROM public.customers c
 WHERE o.customer_id IS NULL
   AND c.tenant_id = o.tenant_id
   AND o.customer_email IS NOT NULL
   AND lower(c.email) = lower(o.customer_email);

CREATE INDEX IF NOT EXISTS idx_customers_tenant_phone
  ON public.customers (tenant_id, phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_tenant_source_external
  ON public.customers (tenant_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_tenant_customer
  ON public.orders (tenant_id, customer_id) WHERE customer_id IS NOT NULL;

-- Customer totals have one definition: orders linked by customer_id that were
-- paid or fulfilled. (The old trigger matched by e-mail and ignored fulfilled.)
CREATE OR REPLACE FUNCTION public.recompute_customer_stats(_customer_ids uuid[])
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH stats AS (
    SELECT c.id,
           count(o.id)::int AS cnt,
           LEAST(COALESCE(sum(o.total_cents), 0), 2147483647)::int AS spent,
           min(COALESCE(o.paid_at, o.created_at)) AS first_at,
           max(COALESCE(o.paid_at, o.created_at)) AS last_at
      FROM public.customers c
      LEFT JOIN public.orders o ON o.customer_id = c.id AND o.status IN ('paid', 'fulfilled')
     WHERE c.id = ANY (_customer_ids)
     GROUP BY c.id
  ), derived AS (
    SELECT *, CASE WHEN cnt >= 2
                   THEN EXTRACT(EPOCH FROM last_at - first_at) / 86400.0 / (cnt - 1) END AS cycle
      FROM stats
  )
  UPDATE public.customers c
     SET total_orders = d.cnt,
         total_spent_cents = d.spent,
         avg_order_cents = CASE WHEN d.cnt > 0 THEN d.spent / d.cnt ELSE 0 END,
         first_order_at = d.first_at,
         last_order_at = d.last_at,
         avg_cycle_days = d.cycle,
         predicted_next_order_at = d.last_at + make_interval(secs => (d.cycle * 86400)::double precision),
         -- Same thresholds as before; stages set by agents are left alone.
         lifecycle_stage = CASE
           WHEN c.lifecycle_stage NOT IN ('new', 'active', 'vip') THEN c.lifecycle_stage
           WHEN d.cnt >= 5 OR d.spent >= 50000 THEN 'vip'
           WHEN d.cnt >= 2 THEN 'active'
           ELSE 'new' END
    FROM derived d
   WHERE c.id = d.id;
$$;
REVOKE ALL ON FUNCTION public.recompute_customer_stats(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recompute_customer_stats(uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public._orders_link_customer()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_customer uuid := NEW.customer_id;
BEGIN
  IF v_customer IS NULL THEN
    SELECT id INTO v_customer FROM public.customers
     WHERE tenant_id = NEW.tenant_id
       AND (lower(email) = lower(NEW.customer_email) OR user_id = NEW.customer_user_id)
     ORDER BY (lower(email) = lower(NEW.customer_email)) DESC NULLS LAST, created_at, id
     LIMIT 1;
    IF v_customer IS NULL THEN RETURN NEW; END IF;
    UPDATE public.orders SET customer_id = v_customer WHERE id = NEW.id;
  END IF;
  IF NEW.status <> 'pending' THEN
    PERFORM public.recompute_customer_stats(ARRAY[v_customer]);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public._orders_link_customer() FROM PUBLIC, anon, authenticated;

-- Fires after orders_upsert_customer (alphabetical order), which creates the
-- customer row for a paid order. Bulk import links rows itself.
DROP TRIGGER IF EXISTS zz_orders_link_customer ON public.orders;
CREATE TRIGGER zz_orders_link_customer
  AFTER INSERT OR UPDATE OF status ON public.orders
  FOR EACH ROW WHEN (current_setting('marq.bulk_import', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION public._orders_link_customer();

-- 2. Audit log: link to proposals, append-only, no secrets --------------------
ALTER TABLE public.audit_log
  ADD COLUMN IF NOT EXISTS proposal_id uuid,
  ADD COLUMN IF NOT EXISTS actor_type text NOT NULL DEFAULT 'user'
    CHECK (actor_type IN ('user', 'agent', 'system')),
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_audit_log_proposal
  ON public.audit_log (proposal_id, id) WHERE proposal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public._audit_log_append_only()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'audit_log_is_append_only' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_log_append_only ON public.audit_log;
CREATE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public._audit_log_append_only();

-- Same capture function as before, but integration secrets never reach the log.
CREATE OR REPLACE FUNCTION public._audit_log_capture()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_before jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_after  jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_row    jsonb := COALESCE(v_after, v_before);
  v_secret text;
BEGIN
  IF TG_OP = 'UPDATE' AND v_before = v_after THEN RETURN NEW; END IF;

  FOREACH v_secret IN ARRAY ARRAY['credentials_encrypted', 'webhook_secret'] LOOP
    IF v_before->>v_secret IS NOT NULL THEN
      v_before := jsonb_set(v_before, ARRAY[v_secret], '"[redacted]"');
    END IF;
    IF v_after->>v_secret IS NOT NULL THEN
      v_after := jsonb_set(v_after, ARRAY[v_secret], '"[redacted]"');
    END IF;
  END LOOP;

  INSERT INTO public.audit_log
    (actor_user_id, tenant_id, entity_type, entity_id, action, before, after, actor_type)
  VALUES
    (auth.uid(), (v_row->>'tenant_id')::uuid, TG_ARGV[0], COALESCE(v_row->>'id', ''),
     lower(TG_OP), v_before, v_after,
     CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'user' END);

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- 3. agent_proposals ----------------------------------------------------------
CREATE TYPE public.proposal_status AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'ROLLED_BACK');
CREATE TYPE public.proposal_execution_status AS ENUM
  ('NOT_STARTED', 'EXECUTING', 'SUCCEEDED', 'FAILED', 'ROLLING_BACK');

CREATE TABLE public.agent_proposals (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  agent_type             text NOT NULL CHECK (length(agent_type) BETWEEN 1 AND 64),
  action_type            text NOT NULL CHECK (length(action_type) BETWEEN 1 AND 64),
  title                  text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  summary                text NOT NULL,
  -- The numbers the recommendation is based on, as computed by the backend.
  evidence               jsonb NOT NULL DEFAULT '{}'::jsonb,
  expected_revenue_cents bigint NOT NULL CHECK (expected_revenue_cents >= 0),
  currency               text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  confidence_score       numeric(4,3) NOT NULL CHECK (confidence_score BETWEEN 0 AND 1),
  status                 public.proposal_status NOT NULL DEFAULT 'PENDING',
  execution_status       public.proposal_execution_status NOT NULL DEFAULT 'NOT_STARTED',
  execution_payload        jsonb NOT NULL CHECK (jsonb_typeof(execution_payload) = 'object'),
  -- NULL means the action cannot be undone; the UI must say so before approval.
  rollback_payload       jsonb CHECK (rollback_payload IS NULL OR jsonb_typeof(rollback_payload) = 'object'),
  execution_result       jsonb,
  execution_error             text,
  dedup_key              text,
  expires_at             timestamptz NOT NULL DEFAULT now() + interval '14 days',
  decided_by            uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at            timestamptz,
  rejection_reason       text,
  executed_at            timestamptz,
  rolled_back_by         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  rolled_back_at         timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_proposals_queue
  ON public.agent_proposals (tenant_id, status, created_at DESC);
CREATE UNIQUE INDEX uq_agent_proposals_pending_dedup
  ON public.agent_proposals (tenant_id, dedup_key)
  WHERE status = 'PENDING' AND dedup_key IS NOT NULL;

ALTER TABLE public.agent_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_proposals FROM anon, authenticated;
GRANT SELECT ON public.agent_proposals TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.agent_proposals TO service_role;
CREATE POLICY agent_proposals_member_read ON public.agent_proposals
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));

-- State machine. It binds every role, service_role included: an approval or a
-- rejection only passes when the signed-in user of the current request is the
-- reviewer and an owner/admin of the workspace.
CREATE OR REPLACE FUNCTION public._agent_proposals_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_step text := OLD.status || '/' || OLD.execution_status || '>' || NEW.status || '/' || NEW.execution_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.execution_status <> 'NOT_STARTED' OR NEW.decided_by IS NOT NULL THEN
      RAISE EXCEPTION 'proposal_must_start_pending' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  NEW.updated_at := now();

  IF (NEW.tenant_id, NEW.agent_type, NEW.action_type, NEW.execution_payload, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.agent_type, OLD.action_type, OLD.execution_payload, OLD.created_at)
     OR (OLD.status <> 'PENDING' AND
         (NEW.title, NEW.summary, NEW.evidence, NEW.expected_revenue_cents, NEW.currency, NEW.confidence_score)
         IS DISTINCT FROM
         (OLD.title, OLD.summary, OLD.evidence, OLD.expected_revenue_cents, OLD.currency, OLD.confidence_score))
  THEN
    RAISE EXCEPTION 'proposal_content_is_immutable' USING ERRCODE = '42501';
  END IF;

  -- The exact "before" state is only known while executing.
  IF NEW.rollback_payload IS DISTINCT FROM OLD.rollback_payload AND OLD.execution_status <> 'EXECUTING' THEN
    RAISE EXCEPTION 'rollback_payload_is_immutable' USING ERRCODE = '42501';
  END IF;

  IF (OLD.status, OLD.execution_status) IS NOT DISTINCT FROM (NEW.status, NEW.execution_status) THEN
    -- ON DELETE SET NULL of a user account may clear the reviewer; nothing else may change it.
    IF (NEW.decided_by IS DISTINCT FROM OLD.decided_by AND NEW.decided_by IS NOT NULL)
       OR (NEW.rolled_back_by IS DISTINCT FROM OLD.rolled_back_by AND NEW.rolled_back_by IS NOT NULL) THEN
      RAISE EXCEPTION 'proposal_review_is_immutable' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  CASE v_step
    WHEN 'PENDING/NOT_STARTED>APPROVED/NOT_STARTED', 'PENDING/NOT_STARTED>REJECTED/NOT_STARTED' THEN
      IF auth.uid() IS NULL OR NEW.decided_by IS DISTINCT FROM auth.uid()
         OR NOT public.is_tenant_admin(NEW.tenant_id) THEN
        RAISE EXCEPTION 'proposal_review_requires_workspace_admin' USING ERRCODE = '42501';
      END IF;
    WHEN 'APPROVED/NOT_STARTED>APPROVED/EXECUTING',
         'APPROVED/EXECUTING>APPROVED/SUCCEEDED',
         'APPROVED/EXECUTING>APPROVED/FAILED',
         'APPROVED/ROLLING_BACK>APPROVED/SUCCEEDED',      -- rollback attempt failed
         'APPROVED/ROLLING_BACK>ROLLED_BACK/SUCCEEDED' THEN
      NULL;
    WHEN 'APPROVED/SUCCEEDED>APPROVED/ROLLING_BACK' THEN
      IF auth.uid() IS NULL OR NEW.rolled_back_by IS DISTINCT FROM auth.uid()
         OR NOT public.is_tenant_admin(NEW.tenant_id) THEN
        RAISE EXCEPTION 'proposal_rollback_requires_workspace_admin' USING ERRCODE = '42501';
      END IF;
      IF NEW.rollback_payload IS NULL THEN RAISE EXCEPTION 'proposal_not_reversible'; END IF;
    ELSE
      RAISE EXCEPTION 'invalid_proposal_transition: %', v_step;
  END CASE;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_agent_proposals_guard
  BEFORE INSERT OR UPDATE ON public.agent_proposals
  FOR EACH ROW EXECUTE FUNCTION public._agent_proposals_guard();

-- Every state change lands in the audit log in the same transaction, so an
-- external action can never start without a record.
CREATE OR REPLACE FUNCTION public._agent_proposals_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_action text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_action := 'proposal.created';
  ELSIF (OLD.status, OLD.execution_status) IS NOT DISTINCT FROM (NEW.status, NEW.execution_status) THEN
    RETURN NEW;
  ELSE
    v_action := CASE
      WHEN NEW.status = 'REJECTED' THEN 'proposal.rejected'
      WHEN NEW.status = 'ROLLED_BACK' THEN 'proposal.rolled_back'
      WHEN OLD.status = 'PENDING' THEN 'proposal.approved'
      WHEN NEW.execution_status = 'EXECUTING' THEN 'proposal.execution_started'
      WHEN NEW.execution_status = 'FAILED' THEN 'proposal.execution_failed'
      WHEN NEW.execution_status = 'ROLLING_BACK' THEN 'proposal.rollback_started'
      WHEN OLD.execution_status = 'ROLLING_BACK' THEN 'proposal.rollback_failed'
      ELSE 'proposal.executed'
    END;
  END IF;

  INSERT INTO public.audit_log
    (actor_user_id, tenant_id, entity_type, entity_id, action, before, after, proposal_id, actor_type)
  VALUES
    (auth.uid(), NEW.tenant_id, 'agent_proposals', NEW.id::text, v_action,
     CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END, to_jsonb(NEW), NEW.id,
     CASE WHEN auth.uid() IS NOT NULL THEN 'user' WHEN TG_OP = 'INSERT' THEN 'agent' ELSE 'system' END);
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_agent_proposals_audit
  AFTER INSERT OR UPDATE ON public.agent_proposals
  FOR EACH ROW EXECUTE FUNCTION public._agent_proposals_audit();

-- 4. The only way through the gate --------------------------------------------
-- Called with the user's JWT.
CREATE OR REPLACE FUNCTION public.review_agent_proposal(
  _proposal_id uuid, _approve boolean, _reason text DEFAULT NULL)
RETURNS public.agent_proposals LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.agent_proposals;
BEGIN
  IF _approve IS NULL THEN RAISE EXCEPTION 'decision_required'; END IF;
  SELECT * INTO v FROM public.agent_proposals WHERE id = _proposal_id FOR UPDATE;
  -- Same answer for "missing" and "someone else's", so ids cannot be probed.
  IF NOT FOUND OR NOT public.is_tenant_admin(v.tenant_id) THEN RAISE EXCEPTION 'proposal_not_found'; END IF;
  IF v.status <> 'PENDING' THEN RAISE EXCEPTION 'proposal_already_reviewed'; END IF;
  IF _approve AND v.expires_at <= now() THEN RAISE EXCEPTION 'proposal_expired'; END IF;

  UPDATE public.agent_proposals
     SET status = CASE WHEN _approve THEN 'APPROVED' ELSE 'REJECTED' END::public.proposal_status,
         decided_by = auth.uid(), decided_at = now(),
         rejection_reason = CASE WHEN _approve THEN NULL ELSE _reason END
   WHERE id = _proposal_id RETURNING * INTO v;
  RETURN v;
END;
$$;

-- Called with the user's JWT when they press "undo".
CREATE OR REPLACE FUNCTION public.request_proposal_rollback(_proposal_id uuid)
RETURNS public.agent_proposals LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.agent_proposals;
BEGIN
  SELECT * INTO v FROM public.agent_proposals WHERE id = _proposal_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_tenant_admin(v.tenant_id) THEN RAISE EXCEPTION 'proposal_not_found'; END IF;
  UPDATE public.agent_proposals
     SET execution_status = 'ROLLING_BACK', rolled_back_by = auth.uid()
   WHERE id = _proposal_id RETURNING * INTO v;
  RETURN v;
END;
$$;

-- service_role: returns the row to exactly one caller; NULL id = nothing to do.
CREATE OR REPLACE FUNCTION public.claim_proposal_execution(_proposal_id uuid)
RETURNS public.agent_proposals LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.agent_proposals
     SET execution_status = 'EXECUTING'
   WHERE id = _proposal_id AND status = 'APPROVED' AND execution_status = 'NOT_STARTED'
  RETURNING *;
$$;

-- service_role: _rollback_payload replaces the draft with the state seen at execution.
CREATE OR REPLACE FUNCTION public.complete_proposal_execution(
  _proposal_id uuid, _ok boolean, _result jsonb DEFAULT NULL,
  _rollback_payload jsonb DEFAULT NULL, _error text DEFAULT NULL)
RETURNS public.agent_proposals LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.agent_proposals;
BEGIN
  UPDATE public.agent_proposals
     SET execution_status = CASE WHEN _ok THEN 'SUCCEEDED' ELSE 'FAILED' END::public.proposal_execution_status,
         executed_at = now(), execution_result = _result, execution_error = _error,
         rollback_payload = COALESCE(_rollback_payload, rollback_payload)
   WHERE id = _proposal_id AND execution_status = 'EXECUTING' RETURNING * INTO v;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal_not_executing'; END IF;
  RETURN v;
END;
$$;

-- service_role: a failed rollback returns to SUCCEEDED so it can be retried.
CREATE OR REPLACE FUNCTION public.complete_proposal_rollback(
  _proposal_id uuid, _ok boolean, _error text DEFAULT NULL)
RETURNS public.agent_proposals LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.agent_proposals;
BEGIN
  UPDATE public.agent_proposals
     SET status = CASE WHEN _ok THEN 'ROLLED_BACK' ELSE 'APPROVED' END::public.proposal_status,
         execution_status = 'SUCCEEDED',
         rolled_back_at = CASE WHEN _ok THEN now() END, execution_error = _error
   WHERE id = _proposal_id AND execution_status = 'ROLLING_BACK' RETURNING * INTO v;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal_not_rolling_back'; END IF;
  RETURN v;
END;
$$;

REVOKE ALL ON FUNCTION public._agent_proposals_guard(), public._agent_proposals_audit(),
  public._audit_log_append_only(),
  public.review_agent_proposal(uuid, boolean, text), public.request_proposal_rollback(uuid),
  public.claim_proposal_execution(uuid),
  public.complete_proposal_execution(uuid, boolean, jsonb, jsonb, text),
  public.complete_proposal_rollback(uuid, boolean, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_agent_proposal(uuid, boolean, text),
  public.request_proposal_rollback(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_proposal_execution(uuid),
  public.complete_proposal_execution(uuid, boolean, jsonb, jsonb, text),
  public.complete_proposal_rollback(uuid, boolean, text) TO service_role;

-- 5. Product-level names over the existing tables ------------------------------
CREATE VIEW public.workspaces WITH (security_invoker = true) AS
  SELECT id, slug, name, status, owner_user_id, created_at, updated_at FROM public.tenants;

CREATE VIEW public.integrations WITH (security_invoker = true) AS
  SELECT id, tenant_id AS workspace_id, provider, is_active, config,
         credentials_encrypted IS NOT NULL AS has_credentials,
         last_sync_at, last_sync_status, last_sync_error, created_at, updated_at
    FROM public.tenant_integrations;

CREATE VIEW public.audit_logs WITH (security_invoker = true) AS
  SELECT id, tenant_id AS workspace_id, proposal_id, actor_type, actor_user_id,
         entity_type, entity_id, action, before, after, metadata, created_at
    FROM public.audit_log;

REVOKE ALL ON public.workspaces, public.integrations, public.audit_logs FROM anon, authenticated;
GRANT SELECT ON public.workspaces, public.integrations, public.audit_logs TO authenticated, service_role;
