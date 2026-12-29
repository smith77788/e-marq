-- ============================================================================
-- Micro-production: workshops ("nodes") and jobs made to a customer's measures.
--
-- A paid order becomes a job, a person approves the proposal, and only then is
-- the encrypted recipe offered to one workshop. Body measurements are kept only
-- while the job is open and never reach the audit log or the browser.
-- ============================================================================

CREATE TABLE public.production_nodes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  country      text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  city         text NOT NULL CHECK (length(city) BETWEEN 1 AND 120),
  -- Limits of the machine: bed, nozzle, temperatures, materials.
  machine      jsonb NOT NULL CHECK (jsonb_typeof(machine) = 'object'),
  is_active    boolean NOT NULL DEFAULT true,
  -- P-256 public key created at the workshop. Set once, by its first heartbeat.
  public_key   jsonb,
  token_prefix text NOT NULL UNIQUE,
  token_hash   text NOT NULL,
  last_seen_at timestamptz,
  created_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_production_nodes_tenant ON public.production_nodes (tenant_id);

CREATE TYPE public.production_job_status AS ENUM
  ('QUEUED', 'WAITING_APPROVAL', 'OFFERED', 'PRODUCING', 'NEEDS_REVIEW', 'COMPLETED', 'FAILED', 'CANCELLED');

CREATE TABLE public.production_jobs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  order_id       uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  order_item_id  uuid NOT NULL REFERENCES public.order_items(id) ON DELETE CASCADE,
  product_type   text NOT NULL CHECK (product_type = 'insole'),
  side           text NOT NULL CHECK (side IN ('left', 'right')),
  material       text NOT NULL,
  -- Body measurements: cleared by the guard trigger when the job ends.
  measures       jsonb,
  consent_at     timestamptz NOT NULL,
  consent_method text NOT NULL CHECK (consent_method IN ('written', 'online', 'in_person')),
  consent_recorded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  status         public.production_job_status NOT NULL DEFAULT 'QUEUED',
  -- Why a queued job is not moving: not_paid, no_nodes, none_online, none_capable.
  waiting_for    text,
  node_id        uuid REFERENCES public.production_nodes(id) ON DELETE SET NULL,
  proposal_id    uuid REFERENCES public.agent_proposals(id) ON DELETE SET NULL,
  design_hash    text,
  estimate       jsonb,
  sealed_recipe  jsonb,
  inspection     jsonb,
  failure_reason text,
  reviewed_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz
);
CREATE INDEX idx_production_jobs_tenant ON public.production_jobs (tenant_id, status, created_at DESC);
CREATE INDEX idx_production_jobs_node ON public.production_jobs (node_id, status) WHERE node_id IS NOT NULL;
CREATE INDEX idx_production_jobs_order ON public.production_jobs (order_id);
CREATE INDEX idx_production_jobs_proposal ON public.production_jobs (proposal_id) WHERE proposal_id IS NOT NULL;
-- The same insole is never made twice by accident; a failed or cancelled one may be repeated.
CREATE UNIQUE INDEX uq_production_jobs_live_part
  ON public.production_jobs (order_item_id, side) WHERE status NOT IN ('FAILED', 'CANCELLED');

ALTER TABLE public.production_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.production_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.production_nodes, public.production_jobs FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.production_nodes, public.production_jobs TO service_role;
-- Column grants: no token hash, no body measurements, no recipe in the browser.
GRANT SELECT (id, tenant_id, name, country, city, machine, is_active, public_key, token_prefix,
              last_seen_at, created_at, updated_at) ON public.production_nodes TO authenticated;
GRANT SELECT (id, tenant_id, order_id, order_item_id, product_type, side, material, consent_at,
              consent_method, status, waiting_for, node_id, proposal_id, design_hash, estimate,
              inspection, failure_reason, reviewed_by, created_at, updated_at, finished_at)
  ON public.production_jobs TO authenticated;
CREATE POLICY production_nodes_member_read ON public.production_nodes
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));
CREATE POLICY production_jobs_member_read ON public.production_jobs
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));

-- State machine, binding for every role ---------------------------------------
CREATE OR REPLACE FUNCTION public._production_jobs_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'QUEUED' THEN RAISE EXCEPTION 'production_job_must_start_queued'; END IF;
    IF NEW.measures IS NULL THEN RAISE EXCEPTION 'production_job_needs_measures'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.order_items i JOIN public.orders o ON o.id = i.order_id
                    WHERE i.id = NEW.order_item_id AND o.id = NEW.order_id
                      AND o.tenant_id = NEW.tenant_id AND i.tenant_id = NEW.tenant_id) THEN
      RAISE EXCEPTION 'order_item_not_found';
    END IF;
    RETURN NEW;
  END IF;

  NEW.updated_at := now();
  IF (NEW.tenant_id, NEW.order_id, NEW.order_item_id, NEW.product_type, NEW.side, NEW.material,
      NEW.consent_at, NEW.consent_method)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.order_id, OLD.order_item_id, OLD.product_type, OLD.side, OLD.material,
      OLD.consent_at, OLD.consent_method) THEN
    RAISE EXCEPTION 'production_job_is_immutable';
  END IF;
  IF OLD.status <> 'QUEUED' AND NEW.design_hash IS DISTINCT FROM OLD.design_hash THEN
    RAISE EXCEPTION 'approved_design_is_immutable';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF (OLD.status || '>' || NEW.status) NOT IN (
      'QUEUED>WAITING_APPROVAL', 'QUEUED>CANCELLED',
      'WAITING_APPROVAL>OFFERED', 'WAITING_APPROVAL>CANCELLED',
      'OFFERED>PRODUCING', 'OFFERED>CANCELLED', 'OFFERED>FAILED',
      'PRODUCING>COMPLETED', 'PRODUCING>NEEDS_REVIEW', 'PRODUCING>FAILED',
      'NEEDS_REVIEW>COMPLETED', 'NEEDS_REVIEW>FAILED') THEN
      RAISE EXCEPTION 'invalid_production_transition: %>%', OLD.status, NEW.status;
    END IF;
    IF NEW.status = 'OFFERED' AND NOT EXISTS (
         SELECT 1 FROM public.agent_proposals p
          WHERE p.id = NEW.proposal_id AND p.tenant_id = NEW.tenant_id
            AND p.action_type = 'production.dispatch' AND p.status = 'APPROVED'
            AND p.execution_status = 'EXECUTING'
            AND p.execution_payload->>'job_id' = NEW.id::text
            AND p.execution_payload->>'node_id' = NEW.node_id::text
            AND p.execution_payload->>'design_hash' = NEW.design_hash) THEN
      RAISE EXCEPTION 'production_requires_approved_proposal' USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'NEEDS_REVIEW' AND (auth.uid() IS NULL OR NEW.reviewed_by IS DISTINCT FROM auth.uid()
         OR NOT public.is_tenant_admin(NEW.tenant_id)) THEN
      RAISE EXCEPTION 'part_review_requires_workspace_admin' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IN ('COMPLETED', 'FAILED', 'CANCELLED') THEN
      NEW.measures := NULL;
      NEW.sealed_recipe := NULL;
      NEW.waiting_for := NULL;
      NEW.finished_at := now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_production_jobs_guard
  BEFORE INSERT OR UPDATE ON public.production_jobs
  FOR EACH ROW EXECUTE FUNCTION public._production_jobs_guard();

CREATE OR REPLACE FUNCTION public._production_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_hidden text[] := ARRAY['measures', 'sealed_recipe', 'token_hash', 'last_seen_at', 'updated_at'];
  v_before jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - v_hidden END;
  v_after  jsonb := to_jsonb(NEW) - v_hidden;
BEGIN
  IF v_before = v_after THEN RETURN NEW; END IF;
  INSERT INTO public.audit_log
    (actor_user_id, tenant_id, entity_type, entity_id, action, before, after, proposal_id, actor_type)
  VALUES
    (auth.uid(), NEW.tenant_id, TG_TABLE_NAME, NEW.id::text, TG_ARGV[0] || '.' || lower(TG_OP),
     v_before, v_after, (v_after->>'proposal_id')::uuid,
     CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'user' END);
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_production_jobs_audit AFTER INSERT OR UPDATE ON public.production_jobs
  FOR EACH ROW EXECUTE FUNCTION public._production_audit('production_job');
CREATE TRIGGER trg_production_nodes_audit AFTER INSERT OR UPDATE ON public.production_nodes
  FOR EACH ROW EXECUTE FUNCTION public._production_audit('production_node');

-- service_role: job + proposal in one transaction ------------------------------
CREATE OR REPLACE FUNCTION public.propose_production_job(
  _job_id uuid, _node_id uuid, _design_hash text, _estimate jsonb,
  _title text, _summary text, _evidence jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job public.production_jobs;
  v_currency text;
  v_proposal uuid;
BEGIN
  SELECT * INTO v_job FROM public.production_jobs WHERE id = _job_id FOR UPDATE;
  IF NOT FOUND OR v_job.status <> 'QUEUED' THEN RETURN NULL; END IF;
  SELECT currency INTO v_currency FROM public.orders
   WHERE id = v_job.order_id AND status = 'paid';
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_paid'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.production_nodes
                  WHERE id = _node_id AND tenant_id = v_job.tenant_id AND is_active) THEN
    RAISE EXCEPTION 'production_node_not_found';
  END IF;
  -- The order is already paid, so carrying it out adds no revenue: 0, not a guess.
  INSERT INTO public.agent_proposals
    (tenant_id, agent_type, action_type, title, summary, evidence, expected_revenue_cents, currency,
     confidence_score, execution_payload, rollback_payload, dedup_key)
  VALUES
    (v_job.tenant_id, 'micro_production', 'production.dispatch', _title, _summary, _evidence, 0, v_currency, 1,
     jsonb_build_object('job_id', _job_id, 'node_id', _node_id, 'design_hash', _design_hash),
     jsonb_build_object('job_id', _job_id), 'production:' || _job_id)
  RETURNING id INTO v_proposal;
  UPDATE public.production_jobs
     SET status = 'WAITING_APPROVAL', waiting_for = NULL, node_id = _node_id, proposal_id = v_proposal,
         design_hash = _design_hash, estimate = _estimate
   WHERE id = _job_id;
  RETURN v_proposal;
END;
$$;

-- service_role: executes an approved proposal atomically. Without a recipe the
-- dispatch is recorded as failed and the job is cancelled. False = nothing to do.
CREATE OR REPLACE FUNCTION public.dispatch_production_job(
  _proposal_id uuid, _sealed_recipe jsonb, _error text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job uuid;
BEGIN
  SELECT id INTO v_job FROM public.production_jobs
   WHERE proposal_id = _proposal_id AND status = 'WAITING_APPROVAL' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (public.claim_proposal_execution(_proposal_id)).id IS NULL THEN RETURN false; END IF;
  IF _sealed_recipe IS NULL THEN
    UPDATE public.production_jobs
       SET status = 'CANCELLED', failure_reason = COALESCE(_error, 'dispatch_failed') WHERE id = v_job;
    PERFORM public.complete_proposal_execution(_proposal_id, false, NULL, NULL, COALESCE(_error, 'dispatch_failed'));
  ELSE
    UPDATE public.production_jobs SET status = 'OFFERED', sealed_recipe = _sealed_recipe WHERE id = v_job;
    PERFORM public.complete_proposal_execution(_proposal_id, true, jsonb_build_object('job_id', v_job));
  END IF;
  RETURN true;
END;
$$;

-- service_role: undo works until the workshop has started the machine.
CREATE OR REPLACE FUNCTION public.rollback_production_dispatch(_proposal_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_done boolean;
BEGIN
  UPDATE public.production_jobs SET status = 'CANCELLED', failure_reason = 'recalled_by_owner'
   WHERE proposal_id = _proposal_id AND status = 'OFFERED';
  v_done := FOUND;
  PERFORM public.complete_proposal_rollback(
    _proposal_id, v_done, CASE WHEN NOT v_done THEN 'production_already_started' END);
  RETURN v_done;
END;
$$;

-- Owner or admin decides on a part whose measurements are near the limit.
CREATE OR REPLACE FUNCTION public.review_production_part(_job_id uuid, _accept boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v public.production_jobs;
BEGIN
  IF _accept IS NULL THEN RAISE EXCEPTION 'decision_required'; END IF;
  SELECT * INTO v FROM public.production_jobs WHERE id = _job_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_tenant_admin(v.tenant_id) THEN RAISE EXCEPTION 'production_job_not_found'; END IF;
  IF v.status <> 'NEEDS_REVIEW' THEN RAISE EXCEPTION 'production_job_not_in_review'; END IF;
  UPDATE public.production_jobs
     SET status = CASE WHEN _accept THEN 'COMPLETED' ELSE 'FAILED' END::public.production_job_status,
         reviewed_by = auth.uid(),
         failure_reason = CASE WHEN NOT _accept THEN 'rejected_by_owner' END
   WHERE id = _job_id;
END;
$$;

REVOKE ALL ON FUNCTION public._production_jobs_guard(), public._production_audit(),
  public.propose_production_job(uuid, uuid, text, jsonb, text, text, jsonb),
  public.dispatch_production_job(uuid, jsonb, text), public.rollback_production_dispatch(uuid),
  public.review_production_part(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.propose_production_job(uuid, uuid, text, jsonb, text, text, jsonb),
  public.dispatch_production_job(uuid, jsonb, text),
  public.rollback_production_dispatch(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.review_production_part(uuid, boolean) TO authenticated;
