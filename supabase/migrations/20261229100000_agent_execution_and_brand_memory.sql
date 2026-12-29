-- ============================================================================
-- Agents: executors and rollback for each action_type, brand memory, results.
-- The approval state machine and audit live in 20261229050000 (agent_proposals).
--
-- One rule holds this file together: everything an approval creates is written
-- in ONE transaction with the state change, and messages leave only through
-- claim_outbound_messages(), which re-checks the approval.
-- ============================================================================

-- 1. What an action creates points back at its proposal ------------------------
ALTER TABLE public.outbound_messages
  ADD COLUMN IF NOT EXISTS proposal_id uuid REFERENCES public.agent_proposals(id) ON DELETE SET NULL;
ALTER TABLE public.promotions
  ADD COLUMN IF NOT EXISTS proposal_id uuid REFERENCES public.agent_proposals(id) ON DELETE SET NULL;
ALTER TABLE public.product_bundles
  ADD COLUMN IF NOT EXISTS proposal_id uuid REFERENCES public.agent_proposals(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_outbound_proposal
  ON public.outbound_messages (proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_promotions_proposal
  ON public.promotions (proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bundles_proposal
  ON public.product_bundles (proposal_id) WHERE proposal_id IS NOT NULL;

CREATE TABLE public.purchase_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  proposal_id     uuid REFERENCES public.agent_proposals(id) ON DELETE SET NULL,
  product_id      uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  quantity        integer NOT NULL CHECK (quantity > 0),
  unit_cost_cents integer CHECK (unit_cost_cents >= 0),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'received', 'cancelled')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  received_at     timestamptz
);
CREATE INDEX idx_purchase_requests_open
  ON public.purchase_requests (tenant_id, product_id) WHERE status = 'open';
CREATE INDEX idx_purchase_requests_proposal ON public.purchase_requests (proposal_id);
ALTER TABLE public.purchase_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purchase_requests FROM anon, authenticated;
GRANT SELECT ON public.purchase_requests TO authenticated;
GRANT ALL ON public.purchase_requests TO service_role;
CREATE POLICY purchase_requests_member_read ON public.purchase_requests
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));
CREATE TRIGGER trg_purchase_requests_updated BEFORE UPDATE ON public.purchase_requests
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER trg_purchase_requests_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.purchase_requests
  FOR EACH ROW EXECUTE FUNCTION public._audit_log_capture('purchase_requests');

-- 2. Brand memory ---------------------------------------------------------------
-- One row per owner decision. Written by a trigger, so no UI path can skip it.
CREATE TABLE public.brand_preferences (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  proposal_id      uuid REFERENCES public.agent_proposals(id) ON DELETE SET NULL,
  agent_type       text NOT NULL,
  action_type      text NOT NULL,
  signal           text NOT NULL CHECK (signal IN ('APPROVED', 'REJECTED', 'ROLLED_BACK')),
  reason           text CHECK (length(reason) <= 1000),
  title            text NOT NULL,
  discount_pct     integer,
  product_ids      uuid[] NOT NULL DEFAULT '{}',
  message_template text,
  decided_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (proposal_id, signal)
);
CREATE INDEX idx_brand_preferences_recent
  ON public.brand_preferences (tenant_id, created_at DESC);
ALTER TABLE public.brand_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.brand_preferences FROM anon, authenticated;
GRANT SELECT, DELETE ON public.brand_preferences TO authenticated;
GRANT ALL ON public.brand_preferences TO service_role;
CREATE POLICY brand_preferences_member_read ON public.brand_preferences
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));
-- The owner may make the system forget a decision.
CREATE POLICY brand_preferences_admin_delete ON public.brand_preferences
  FOR DELETE TO authenticated USING (public.is_tenant_admin(tenant_id));

CREATE OR REPLACE FUNCTION public._remember_proposal_decision()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p jsonb := NEW.execution_payload;
  v_products uuid[];
BEGIN
  -- An autopilot approval is not the owner's taste. The column comes with a later migration.
  IF NEW.status = 'APPROVED' AND to_jsonb(NEW)->>'approval_mode' = 'autopilot' THEN RETURN NEW; END IF;

  SELECT COALESCE(array_agg(DISTINCT x.id::uuid), '{}') INTO v_products
    FROM (
      SELECT jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p->'product_ids') = 'array' THEN p->'product_ids' ELSE '[]' END) AS id
      UNION ALL
      SELECT i->>'product_id' FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(p->'items') = 'array' THEN p->'items' ELSE '[]' END) i
      UNION ALL
      SELECT p->>'product_id'
    ) x
   WHERE x.id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

  INSERT INTO public.brand_preferences
    (tenant_id, proposal_id, agent_type, action_type, signal, reason, title,
     discount_pct, product_ids, message_template, decided_by)
  VALUES
    (NEW.tenant_id, NEW.id, NEW.agent_type, NEW.action_type, NEW.status::text,
     CASE WHEN NEW.status = 'REJECTED' THEN NULLIF(left(btrim(NEW.rejection_reason), 1000), '') END,
     NEW.title,
     CASE WHEN p->>'discount_pct' ~ '^\d{1,3}$' THEN (p->>'discount_pct')::int END,
     v_products, left(p->>'message_template', 600),
     CASE WHEN NEW.status = 'ROLLED_BACK' THEN NEW.rolled_back_by ELSE NEW.decided_by END)
  ON CONFLICT (proposal_id, signal) DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_agent_proposals_remember
  AFTER UPDATE OF status ON public.agent_proposals
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public._remember_proposal_decision();

-- 3. Storing a validated draft --------------------------------------------------
-- _draft is the output of proposalDraftSchema (src/lib/agents/core/contracts.ts).
-- Returns NULL when the same finding is already open.
CREATE OR REPLACE FUNCTION public.create_agent_proposal(
  _tenant_id uuid, _draft jsonb, _facts jsonb DEFAULT '{}'::jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  -- An expired card must not block a fresh one with the same key.
  UPDATE public.agent_proposals SET dedup_key = NULL
   WHERE tenant_id = _tenant_id AND dedup_key = _draft->>'dedup_key'
     AND status = 'PENDING' AND expires_at <= now();

  INSERT INTO public.agent_proposals
    (tenant_id, agent_type, action_type, title, summary, evidence, expected_revenue_cents,
     currency, confidence_score, execution_payload, rollback_payload, dedup_key, expires_at)
  VALUES
    (_tenant_id, _draft->>'agent_type', _draft#>>'{execution_payload,action}',
     _draft->>'title', _draft->>'summary',
     jsonb_build_object('roi', _draft->'roi', 'facts', _facts),
     (_draft->>'expected_revenue_cents')::bigint, 'UAH',
     round((_draft->>'confidence_score')::numeric, 3),
     _draft->'execution_payload', _draft->'rollback_payload', _draft->>'dedup_key',
     now() + make_interval(days => (_draft->>'expires_in_days')::int))
  ON CONFLICT (tenant_id, dedup_key) WHERE status = 'PENDING' AND dedup_key IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- 4. Execution --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._new_promo_code(_tenant_id uuid)
RETURNS text LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  -- No 0/O/1/I: customers retype these codes by hand.
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code text;
BEGIN
  LOOP
    SELECT 'MQ' || string_agg(substr(v_alphabet, 1 + (get_byte(b.bytes, i) % 32), 1), '')
      INTO v_code
      FROM (SELECT decode(replace(gen_random_uuid()::text, '-', ''), 'hex') AS bytes) b,
           generate_series(9, 15) i;
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.promotions WHERE tenant_id = _tenant_id AND upper(code) = v_code);
  END LOOP;
  RETURN v_code;
END;
$$;

-- Marketing messages wait this long, so "undo" can still stop all of them.
CREATE OR REPLACE FUNCTION public._agent_send_delay()
RETURNS interval LANGUAGE sql IMMUTABLE AS $$ SELECT interval '10 minutes' $$;

CREATE OR REPLACE FUNCTION public._queue_proposal_messages(
  v public.agent_proposals, _code text, _product_id uuid, _kind text)
RETURNS uuid[] LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_ids uuid[];
BEGIN
  -- Consent, reachability and workspace are checked again: days may have passed.
  WITH audience AS (
    SELECT c.id, c.telegram_chat_id,
           COALESCE(NULLIF(regexp_replace(split_part(btrim(c.name), ' ', 1), '[<>&{}]', '', 'g'), ''),
                    'Вітаємо') AS first_name
      FROM public.customers c
     WHERE c.tenant_id = v.tenant_id
       AND c.id IN (SELECT x::uuid FROM jsonb_array_elements_text(v.execution_payload->'customer_ids') x)
       AND c.consent_marketing
       AND (c.telegram_chat_id IS NOT NULL OR c.email IS NOT NULL)
  ), ins AS (
    INSERT INTO public.outbound_messages
      (tenant_id, customer_id, channel, trigger_kind, template_key, body, status,
       scheduled_for, related_product_id, proposal_id, metadata)
    SELECT v.tenant_id, a.id,
           CASE WHEN a.telegram_chat_id IS NOT NULL THEN 'telegram' ELSE 'email' END,
           _kind, 'agent.' || _kind || '.v1',
           replace(replace(replace(v.execution_payload->>'message_template', '&', 'та'),
                           '{code}', COALESCE(_code, '')), '{name}', a.first_name),
           'pending', now() + public._agent_send_delay(), _product_id, v.id,
           jsonb_strip_nulls(jsonb_build_object('proposal_id', v.id, 'promo_code', _code))
      FROM audience a
    RETURNING id
  )
  SELECT array_agg(id) INTO v_ids FROM ins;
  IF v_ids IS NULL THEN RAISE EXCEPTION 'no_reachable_customers'; END IF;
  RETURN v_ids;
END;
$$;

CREATE OR REPLACE FUNCTION public._product_cost(_tenant_id uuid, _product_id uuid)
RETURNS int LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE(
    (SELECT e.cogs_cents FROM public.product_economics e
      WHERE e.product_id = _product_id AND e.tenant_id = _tenant_id),
    (SELECT c.cost_cents FROM public.product_costs c
      WHERE c.product_id = _product_id AND c.tenant_id = _tenant_id AND c.effective_from <= now()
        AND (c.effective_to IS NULL OR c.effective_to > now())
      ORDER BY c.effective_from DESC LIMIT 1));
$$;

-- Another module adds an action by creating two functions, without editing this file:
--   _apply_<action_type>(v agent_proposals) RETURNS jsonb  {result, rollback, needs_store?}
--   _undo_<action_type>(v agent_proposals, _rollback jsonb) RETURNS jsonb  (extra counters or {})
CREATE OR REPLACE FUNCTION public._action_plugin(_prefix text, _action text, _args text)
RETURNS regprocedure LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE WHEN _action ~ '^[a-z][a-z0-9_]{2,40}$' AND _action <> 'proposal'
              THEN to_regprocedure('public.' || _prefix || _action || '(' || _args || ')') END;
$$;

-- Creates the action's rows. Returns {result, rollback}. Raises on any problem.
CREATE OR REPLACE FUNCTION public._apply_proposal(v public.agent_proposals)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  p          jsonb := v.execution_payload;
  v_discount int := COALESCE((p->>'discount_pct')::int, 0);
  v_code     text;
  v_promo    uuid;
  v_bundle   uuid;
  v_ids      uuid[];
  v_products uuid[];
  v_promos   uuid[] := '{}';
  v_bundles  uuid[] := '{}';
  v_full     bigint;
  v_plugin   regprocedure;
  v_violation text;
  r          jsonb;
BEGIN
  IF v_discount NOT BETWEEN 0 AND 30 THEN RAISE EXCEPTION 'discount_out_of_range'; END IF;
  -- Prices, costs and products may have changed since the agent's calculation.
  v_violation := (public.check_agent_payload(v.tenant_id, p))[1];
  IF v_violation IS NOT NULL THEN RAISE EXCEPTION '%', v_violation; END IF;

  CASE v.action_type
  WHEN 'winback_campaign' THEN
    IF v_discount > 0 THEN
      v_code := public._new_promo_code(v.tenant_id);
      INSERT INTO public.promotions
        (tenant_id, code, name, promo_type, value, ends_at, usage_limit, usage_per_customer, agent, proposal_id)
      VALUES (v.tenant_id, v_code, left(v.title, 200), 'percent_off', v_discount,
              now() + make_interval(days => (p->>'promo_valid_days')::int),
              jsonb_array_length(p->'customer_ids'), 1, 'growth.retention', v.id)
      RETURNING id INTO v_promo;
    END IF;
    v_ids := public._queue_proposal_messages(v, v_code, NULL, 'winback');
    RETURN jsonb_build_object(
      'result', jsonb_strip_nulls(jsonb_build_object(
        'messages_queued', cardinality(v_ids), 'promo_code', v_code, 'discount_pct', NULLIF(v_discount, 0))),
      'rollback', jsonb_build_object(
        'action', 'cancel_winback', 'promotion_id', v_promo, 'message_ids', to_jsonb(v_ids)));

  WHEN 'upsell_campaign' THEN
    IF NOT EXISTS (SELECT 1 FROM public.products
                    WHERE id = (p->>'product_id')::uuid AND tenant_id = v.tenant_id
                      AND is_active AND COALESCE(stock, 1) > 0) THEN
      RAISE EXCEPTION 'product_unavailable';
    END IF;
    v_ids := public._queue_proposal_messages(v, NULL, (p->>'product_id')::uuid, 'upsell');
    RETURN jsonb_build_object(
      'result', jsonb_build_object('messages_queued', cardinality(v_ids)),
      'rollback', jsonb_build_object('action', 'cancel_upsell', 'message_ids', to_jsonb(v_ids)));

  WHEN 'create_bundle' THEN
    SELECT array_agg(x::uuid) INTO v_products FROM jsonb_array_elements_text(p->'product_ids') x;
    SELECT sum(price_cents) INTO v_full FROM public.products
     WHERE id = ANY (v_products) AND tenant_id = v.tenant_id AND is_active
    HAVING count(*) = cardinality(v_products);
    IF v_full IS NULL THEN RAISE EXCEPTION 'product_unavailable'; END IF;
    -- The owner approved a specific price; if prices moved, that approval is void.
    IF v_full <> (p->>'individual_price_cents')::bigint THEN RAISE EXCEPTION 'price_changed'; END IF;

    v_code := public._new_promo_code(v.tenant_id);
    INSERT INTO public.promotions
      (tenant_id, code, name, promo_type, value, applies_to_product_ids, min_order_cents,
       ends_at, agent, proposal_id)
    VALUES (v.tenant_id, v_code, left(p->>'name', 200), 'percent_off', v_discount, v_products, v_full,
            now() + make_interval(days => (p->>'valid_days')::int), 'growth.aov_booster', v.id)
    RETURNING id INTO v_promo;
    INSERT INTO public.product_bundles
      (tenant_id, name, product_ids, bundle_price_cents, individual_price_cents,
       is_active, is_auto_generated, agent, proposal_id)
    VALUES (v.tenant_id, p->>'name', v_products, (p->>'bundle_price_cents')::int, v_full,
            true, true, 'growth.aov_booster', v.id)
    RETURNING id INTO v_bundle;
    RETURN jsonb_build_object(
      'result', jsonb_build_object('bundle_id', v_bundle, 'promo_code', v_code, 'discount_pct', v_discount),
      'rollback', jsonb_build_object(
        'action', 'remove_bundle', 'bundle_id', v_bundle, 'promotion_id', v_promo));

  WHEN 'restock_request' THEN
    SELECT array_agg((i->>'product_id')::uuid) INTO v_products FROM jsonb_array_elements(p->'items') i;
    IF (SELECT count(*) FROM public.products WHERE id = ANY (v_products) AND tenant_id = v.tenant_id)
       <> cardinality(v_products) THEN
      RAISE EXCEPTION 'product_unavailable';
    END IF;
    WITH ins AS (
      INSERT INTO public.purchase_requests (tenant_id, proposal_id, product_id, quantity, unit_cost_cents)
      SELECT v.tenant_id, v.id, (i->>'product_id')::uuid, (i->>'quantity')::int, (i->>'unit_cost_cents')::int
        FROM jsonb_array_elements(p->'items') i
      RETURNING id)
    SELECT array_agg(id) INTO v_ids FROM ins;

    IF COALESCE((p->>'pause_promotions')::boolean, false) THEN
      WITH upd AS (
        UPDATE public.promotions SET is_active = false
         WHERE tenant_id = v.tenant_id AND is_active AND applies_to_product_ids && v_products
        RETURNING id)
      SELECT COALESCE(array_agg(id), '{}') INTO v_promos FROM upd;
      WITH upd AS (
        UPDATE public.product_bundles SET is_active = false
         WHERE tenant_id = v.tenant_id AND is_active AND product_ids && v_products
        RETURNING id)
      SELECT COALESCE(array_agg(id), '{}') INTO v_bundles FROM upd;
    END IF;

    INSERT INTO public.owner_notifications (tenant_id, kind, severity, title, body, link, metadata)
    VALUES (v.tenant_id, 'purchase_request', 'info', v.title, v.summary, '/brand/proposals',
            jsonb_build_object('proposal_id', v.id));
    RETURN jsonb_build_object(
      'result', jsonb_build_object('requests_created', cardinality(v_ids),
        'promotions_paused', cardinality(v_promos), 'bundles_paused', cardinality(v_bundles)),
      'rollback', jsonb_build_object('action', 'cancel_restock', 'request_ids', to_jsonb(v_ids),
        'paused_promotion_ids', to_jsonb(v_promos), 'paused_bundle_ids', to_jsonb(v_bundles)));
  ELSE
    v_plugin := public._action_plugin('_apply_', v.action_type, 'public.agent_proposals');
    IF v_plugin IS NULL THEN RAISE EXCEPTION 'unknown_action_type: %', v.action_type; END IF;
    EXECUTE format('SELECT %s($1)', v_plugin::regproc) INTO r USING v;
    IF jsonb_typeof(r->'result') IS DISTINCT FROM 'object' OR jsonb_typeof(r->'rollback') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_action_result: %', v.action_type;
    END IF;
    RETURN r;
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION public._uuids(_a jsonb)
RETURNS uuid[] LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT COALESCE(array_agg(x::uuid), '{}')
    FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(_a) = 'array' THEN _a ELSE '[]' END) x;
$$;

-- Promotions/bundles come back only if their own proposal is still in force.
CREATE OR REPLACE FUNCTION public._resume_paused(_tenant_id uuid, _rollback jsonb)
RETURNS void LANGUAGE sql SET search_path = public AS $$
  UPDATE public.promotions x SET is_active = true
   WHERE x.tenant_id = _tenant_id AND x.id = ANY (public._uuids(_rollback->'paused_promotion_ids'))
     AND (x.ends_at IS NULL OR x.ends_at > now())
     AND NOT EXISTS (SELECT 1 FROM public.agent_proposals a
                      WHERE a.id = x.proposal_id AND a.status = 'ROLLED_BACK');
  UPDATE public.product_bundles x SET is_active = true
   WHERE x.tenant_id = _tenant_id AND x.id = ANY (public._uuids(_rollback->'paused_bundle_ids'))
     AND NOT EXISTS (SELECT 1 FROM public.agent_proposals a
                      WHERE a.id = x.proposal_id AND a.status = 'ROLLED_BACK');
$$;

-- Undoes the rows an execution created. Idempotent. Returns what could not be undone.
CREATE OR REPLACE FUNCTION public._undo_proposal(v public.agent_proposals, _rollback jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_cancelled int := 0;
  v_sent      int := 0;
  v_plugin    regprocedure := public._action_plugin('_undo_', v.action_type, 'public.agent_proposals, jsonb');
  v_extra     jsonb := '{}';
BEGIN
  -- Row locks make this wait for a concurrent claim, so counts are exact.
  UPDATE public.outbound_messages SET status = 'cancelled'
   WHERE proposal_id = v.id AND status IN ('pending', 'simulated');
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  SELECT count(*) INTO v_sent FROM public.outbound_messages
   WHERE proposal_id = v.id AND status NOT IN ('pending', 'simulated', 'cancelled', 'failed', 'skipped');

  IF v_plugin IS NOT NULL THEN
    EXECUTE format('SELECT %s($1, $2)', v_plugin::regproc) INTO v_extra USING v, _rollback;
  ELSIF v.action_type NOT IN ('winback_campaign', 'upsell_campaign', 'create_bundle', 'restock_request') THEN
    RAISE EXCEPTION 'unknown_action_type: %', v.action_type;
  END IF;

  IF v.action_type = 'restock_request' THEN
    IF EXISTS (SELECT 1 FROM public.purchase_requests WHERE proposal_id = v.id AND status = 'received') THEN
      RAISE EXCEPTION 'goods_already_received';
    END IF;
    UPDATE public.purchase_requests SET status = 'cancelled' WHERE proposal_id = v.id AND status = 'open';
    PERFORM public._resume_paused(v.tenant_id, _rollback);
  END IF;

  UPDATE public.promotions SET is_active = false WHERE proposal_id = v.id AND is_active;
  UPDATE public.product_bundles SET is_active = false WHERE proposal_id = v.id AND is_active;
  RETURN COALESCE(v_extra, '{}')
    || jsonb_build_object('messages_cancelled', v_cancelled, 'messages_already_sent', v_sent);
END;
$$;

CREATE OR REPLACE FUNCTION public.tenant_has_external_store(_tenant_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.tenant_integrations
                  WHERE tenant_id = _tenant_id AND is_active
                    AND provider IN ('shopify', 'woocommerce', 'horoshop'));
$$;

-- service_role. Runs an APPROVED proposal exactly once.
-- {state: 'succeeded' | 'failed' | 'awaiting_store' | 'not_claimable', ...}
-- 'awaiting_store': the promo code must first be created in the external store;
-- the caller then calls settle_agent_proposal(). Messages stay blocked until then.
CREATE OR REPLACE FUNCTION public.execute_agent_proposal(_proposal_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v public.agent_proposals;
  r jsonb;
BEGIN
  v := public.claim_proposal_execution(_proposal_id);
  IF v.id IS NULL THEN RETURN jsonb_build_object('state', 'not_claimable'); END IF;
  BEGIN
    r := public._apply_proposal(v);
  EXCEPTION WHEN OTHERS THEN
    -- The inner block is rolled back whole: a failed action leaves no half-made rows.
    PERFORM public.complete_proposal_execution(v.id, false, NULL, NULL, SQLERRM);
    RETURN jsonb_build_object('state', 'failed', 'error', SQLERRM);
  END;
  IF (r->'result' ? 'promo_code' OR COALESCE((r->>'needs_store')::boolean, false))
     AND public.tenant_has_external_store(v.tenant_id) THEN
    UPDATE public.agent_proposals
       SET execution_result = r->'result', rollback_payload = r->'rollback' WHERE id = v.id;
    RETURN jsonb_build_object('state', 'awaiting_store', 'result', r->'result');
  END IF;
  PERFORM public.complete_proposal_execution(v.id, true, r->'result', r->'rollback', NULL);
  RETURN jsonb_build_object('state', 'succeeded', 'result', r->'result');
END;
$$;

-- service_role. Closes an 'awaiting_store' execution; on failure everything is undone.
CREATE OR REPLACE FUNCTION public.settle_agent_proposal(
  _proposal_id uuid, _ok boolean, _error text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.agent_proposals;
BEGIN
  SELECT * INTO v FROM public.agent_proposals
   WHERE id = _proposal_id AND execution_status = 'EXECUTING' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal_not_executing'; END IF;
  IF NOT _ok THEN PERFORM public._undo_proposal(v, v.rollback_payload); END IF;
  PERFORM public.complete_proposal_execution(v.id, _ok, v.execution_result, NULL, _error);
END;
$$;

-- service_role. Call after request_proposal_rollback() (the owner's own request).
CREATE OR REPLACE FUNCTION public.rollback_agent_proposal(_proposal_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v public.agent_proposals;
  r jsonb;
BEGIN
  SELECT * INTO v FROM public.agent_proposals
   WHERE id = _proposal_id AND execution_status = 'ROLLING_BACK' FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'not_claimable'); END IF;
  BEGIN
    r := public._undo_proposal(v, v.rollback_payload);
  EXCEPTION WHEN OTHERS THEN
    PERFORM public.complete_proposal_rollback(v.id, false, SQLERRM);
    RETURN jsonb_build_object('state', 'failed', 'error', SQLERRM);
  END;
  PERFORM public.complete_proposal_rollback(v.id, true, NULL);
  RETURN jsonb_build_object('state', 'rolled_back') || r;
END;
$$;

-- service_role. The owner's press in Telegram. The user is proved by the pairing code
-- they created while signed in, and is recorded as the one who decided.
-- _telegram_user_id is the presser, never the chat: others may read a group chat.
CREATE OR REPLACE FUNCTION public.decide_proposal_from_telegram(
  _telegram_user_id text, _proposal_id uuid, _action text, _reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v        public.agent_proposals;
  v_user   uuid;
  v_sub    text := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_claims text := COALESCE(current_setting('request.jwt.claims', true), '');
BEGIN
  SELECT a.* INTO v FROM public.agent_proposals a
    JOIN public.tenant_configs c ON c.tenant_id = a.tenant_id AND c.owner_telegram_chat_id = _telegram_user_id
   WHERE a.id = _proposal_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal_not_found'; END IF;
  SELECT created_by INTO v_user FROM public.telegram_owner_pairings
   WHERE tenant_id = v.tenant_id AND consumed_chat_id = _telegram_user_id AND consumed_at IS NOT NULL
   ORDER BY consumed_at DESC LIMIT 1;
  IF v_user IS NULL THEN RAISE EXCEPTION 'telegram_relink_required'; END IF;

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  IF NOT public.is_tenant_admin(v.tenant_id) THEN RAISE EXCEPTION 'forbidden'; END IF;

  -- 'check' only proves the presser. A repeated press after a crash continues the same decision.
  IF _action = 'check'
     OR _action = 'approve' AND (v.status, v.execution_status::text) = ('APPROVED', 'NOT_STARTED')
     OR _action = 'rollback' AND v.execution_status = 'ROLLING_BACK' THEN
    NULL;
  ELSE
    CASE _action
      WHEN 'approve'  THEN PERFORM public.review_agent_proposal(v.id, true);
      WHEN 'reject'   THEN PERFORM public.review_agent_proposal(v.id, false, _reason);
      WHEN 'rollback' THEN PERFORM public.request_proposal_rollback(v.id);
      ELSE RAISE EXCEPTION 'invalid_request';
    END CASE;
    INSERT INTO public.audit_log
      (actor_user_id, tenant_id, entity_type, entity_id, action, metadata, proposal_id, actor_type)
    VALUES (v_user, v.tenant_id, 'agent_proposals', v.id::text, 'proposal.pressed_in_telegram',
            jsonb_build_object('source', 'telegram', 'decision', _action), v.id, 'user');
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_sub, true);
  PERFORM set_config('request.jwt.claims', v_claims, true);
END;
$$;

-- service_role. A worker that died mid-call must not leave a proposal hanging.
CREATE OR REPLACE FUNCTION public.recover_stuck_proposals()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
  n    int := 0;
BEGIN
  FOR v_id IN SELECT id FROM public.agent_proposals
               WHERE execution_status = 'EXECUTING' AND updated_at < now() - interval '15 minutes'
               FOR UPDATE SKIP LOCKED LOOP
    PERFORM public.settle_agent_proposal(v_id, false, 'execution_timeout');
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;

-- Goods arrived: stock goes up, paused promotions come back.
CREATE OR REPLACE FUNCTION public.receive_purchase_request(_request_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  q public.purchase_requests;
  v public.agent_proposals;
BEGIN
  SELECT * INTO q FROM public.purchase_requests WHERE id = _request_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_tenant_admin(q.tenant_id) THEN RAISE EXCEPTION 'request_not_found'; END IF;
  IF q.status <> 'open' THEN RAISE EXCEPTION 'request_already_closed'; END IF;
  UPDATE public.purchase_requests SET status = 'received', received_at = now() WHERE id = q.id;
  UPDATE public.products SET stock = COALESCE(stock, 0) + q.quantity WHERE id = q.product_id;
  IF NOT EXISTS (SELECT 1 FROM public.purchase_requests
                  WHERE proposal_id = q.proposal_id AND status = 'open') THEN
    SELECT * INTO v FROM public.agent_proposals WHERE id = q.proposal_id;
    IF FOUND THEN PERFORM public._resume_paused(v.tenant_id, v.rollback_payload); END IF;
  END IF;
END;
$$;

-- 5. Outbox --------------------------------------------------------------------------
-- The only way to take messages for sending. Two cron jobs dispatch in parallel, and
-- before this both could read the same 'pending' row and message a customer twice.
CREATE OR REPLACE FUNCTION public.claim_outbound_messages(_tenant_id uuid, _limit int DEFAULT 50)
RETURNS SETOF public.outbound_messages LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- Sent or not is unknown here, so never retry: silence beats a duplicate.
  UPDATE public.outbound_messages SET status = 'failed', error = 'delivery_unknown'
   WHERE tenant_id = _tenant_id AND status = 'sending' AND updated_at < now() - interval '30 minutes';

  RETURN QUERY
  WITH due AS (
    SELECT m.id FROM public.outbound_messages m
     WHERE m.tenant_id = _tenant_id AND m.status = 'pending' AND m.scheduled_for <= now()
       AND m.channel IN ('telegram', 'email')
       AND (NOT (m.metadata ? 'proposal_id') OR EXISTS (
             SELECT 1 FROM public.agent_proposals a
              WHERE a.id = m.proposal_id AND a.tenant_id = m.tenant_id
                AND a.status = 'APPROVED' AND a.execution_status = 'SUCCEEDED'))
     ORDER BY m.scheduled_for
     LIMIT GREATEST(1, LEAST(_limit, 200))
     FOR UPDATE OF m SKIP LOCKED
  )
  UPDATE public.outbound_messages m SET status = 'sending'
    FROM due WHERE m.id = due.id
  RETURNING m.*;
END;
$$;

-- 6. Numbers for the agents and for the owner ----------------------------------------
-- Orders that followed an action: by its promo code, or from a messaged customer
-- within 30 days (for an upsell, only if the recommended product was bought).
CREATE VIEW public.agent_attributed_orders WITH (security_invoker = true) AS
  SELECT DISTINCT p.proposal_id, o.tenant_id, o.id AS order_id, o.customer_id,
         o.total_cents, o.created_at
    FROM public.promotions p
    JOIN public.orders o ON o.tenant_id = p.tenant_id AND upper(o.promo_code) = upper(p.code)
     AND o.created_at >= p.created_at AND o.status IN ('paid', 'fulfilled')
   WHERE p.proposal_id IS NOT NULL
  UNION
  SELECT m.proposal_id, o.tenant_id, o.id, o.customer_id, o.total_cents, o.created_at
    FROM public.outbound_messages m
    JOIN public.orders o ON o.tenant_id = m.tenant_id AND o.customer_id = m.customer_id
     AND o.created_at BETWEEN m.sent_at AND m.sent_at + interval '30 days'
     AND o.status IN ('paid', 'fulfilled')
   WHERE m.proposal_id IS NOT NULL
     AND (m.related_product_id IS NULL OR EXISTS (
           SELECT 1 FROM public.order_items i
            WHERE i.order_id = o.id AND i.product_id = m.related_product_id));
REVOKE ALL ON public.agent_attributed_orders FROM anon, authenticated;
GRANT SELECT ON public.agent_attributed_orders TO service_role;

CREATE OR REPLACE FUNCTION public.get_agent_proposal_totals(_tenant_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_tenant_member(_tenant_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  RETURN (
    SELECT jsonb_build_object(
      'pending_count', count(*) FILTER (WHERE status = 'PENDING' AND expires_at > now()),
      'pending_expected_cents',
        COALESCE(sum(expected_revenue_cents) FILTER (WHERE status = 'PENDING' AND expires_at > now()), 0),
      'active_count', count(*) FILTER (WHERE status = 'APPROVED' AND execution_status = 'SUCCEEDED'),
      'active_expected_cents',
        COALESCE(sum(expected_revenue_cents) FILTER (WHERE status = 'APPROVED' AND execution_status = 'SUCCEEDED'), 0),
      'actual_cents', COALESCE((
        SELECT sum(t.total_cents) FROM (
          SELECT DISTINCT order_id, total_cents FROM public.agent_attributed_orders
           WHERE tenant_id = _tenant_id) t), 0))
      FROM public.agent_proposals WHERE tenant_id = _tenant_id);
END;
$$;

-- The largest whole percent off that keeps a price at or above cost + minimum margin.
-- 0 when the cost is unknown: a sale at a loss could not be ruled out.
CREATE OR REPLACE FUNCTION public._product_discount_cap(_tenant_id uuid, _product_id uuid, _price_cents int)
RETURNS int LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE((
    SELECT CASE WHEN _price_cents > 0 AND x.margin < 100 THEN
             GREATEST(0, floor(100 - 100 * (x.cost / (1 - x.margin / 100)) / _price_cents))::int ELSE 0 END
      FROM (SELECT public._product_cost(_tenant_id, _product_id)::numeric AS cost,
                   COALESCE((SELECT e.min_margin_pct FROM public.product_economics e
                              WHERE e.product_id = _product_id AND e.tenant_id = _tenant_id), 10) AS margin) x
     WHERE x.cost IS NOT NULL), 0);
$$;

-- What is wrong with a payload right now, as codes. Empty: it may be saved or run.
-- Agents call it before saving; execution calls it again, days later, in its own transaction.
CREATE OR REPLACE FUNCTION public.check_agent_payload(_tenant_id uuid, _payload jsonb)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_products  uuid[] := public._uuids(_payload->'product_ids')
    || public._uuids(jsonb_path_query_array(_payload, '$.items[*].product_id'))
    || COALESCE(ARRAY[(_payload->>'product_id')::uuid], '{}');
  v_customers uuid[] := public._uuids(_payload->'customer_ids');
  v_discount  int := COALESCE((_payload->>'discount_pct')::int, 0);
  v_bad       text[] := '{}';
BEGIN
  v_products := array_remove(v_products, NULL);
  IF EXISTS (SELECT 1 FROM unnest(v_products) x WHERE NOT EXISTS (
       SELECT 1 FROM public.products p WHERE p.id = x AND p.tenant_id = _tenant_id AND p.is_active)) THEN
    v_bad := v_bad || 'product_unavailable'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_customers) x WHERE NOT EXISTS (
       SELECT 1 FROM public.customers c WHERE c.id = x AND c.tenant_id = _tenant_id)) THEN
    v_bad := v_bad || 'customer_not_found'::text;
  END IF;
  IF _payload ? 'individual_price_cents' AND (_payload->>'individual_price_cents')::bigint IS DISTINCT FROM
     (SELECT sum(price_cents) FROM public.products WHERE id = ANY (v_products) AND tenant_id = _tenant_id) THEN
    v_bad := v_bad || 'price_changed'::text;
  END IF;
  -- Without a product list the promo code works on the whole catalogue.
  IF v_discount > 0 AND EXISTS (
       SELECT 1 FROM public.products p
        WHERE p.tenant_id = _tenant_id AND p.is_active
          AND (cardinality(v_products) = 0 OR p.id = ANY (v_products))
          AND public._product_discount_cap(_tenant_id, p.id, p.price_cents) < v_discount) THEN
    v_bad := v_bad || 'margin_guard'::text;
  END IF;
  RETURN v_bad;
END;
$$;

-- service_role. The mathematical summary the agents work from: AgentSummary in
-- src/lib/agents/core/summary.ts. Counted here, so no order leaves the database.
-- Only the store's main currency is counted: currencies are never added up. 'USD' is
-- the column default, and the app shows it as hryvnia (src/lib/money.ts).
CREATE OR REPLACE FUNCTION public.get_agent_summary(_tenant_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_orders int;
  v_days   int;
  v_first  timestamptz;
  v_base   jsonb;
  v_currency text;
BEGIN
  SELECT currency, count(*), min(created_at) INTO v_currency, v_orders, v_first FROM public.orders
   WHERE tenant_id = _tenant_id AND status IN ('paid', 'fulfilled')
   GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 1;
  v_base := jsonb_build_object(
    'toggles', COALESCE((SELECT features->'growth_agents' FROM public.tenant_configs
                          WHERE tenant_id = _tenant_id), '{}'::jsonb),
    'total_orders', COALESCE(v_orders, 0));
  IF v_currency NOT IN ('UAH', 'USD') THEN
    RETURN v_base || jsonb_build_object('status', 'unsupported_currency');
  END IF;
  IF COALESCE(v_orders, 0) < 20 OR v_first > now() - interval '14 days' THEN
    RETURN v_base || jsonb_build_object('status', 'insufficient_data');
  END IF;
  v_days := LEAST(90, ceil(extract(epoch FROM now() - v_first) / 86400))::int;

  RETURN v_base || jsonb_build_object('status', 'ok', 'summary', (
    WITH sales AS MATERIALIZED (
      SELECT id, customer_id, total_cents, created_at,
             created_at > now() - make_interval(days => v_days) AS recent
        FROM public.orders
       WHERE tenant_id = _tenant_id AND status IN ('paid', 'fulfilled') AND currency = v_currency
    ), catalogue AS MATERIALIZED (
      SELECT p.id, p.name, p.sku, p.price_cents, p.stock, p.metadata,
             public._product_cost(_tenant_id, p.id) AS cost,
             public._product_discount_cap(_tenant_id, p.id, p.price_cents) AS cap
        FROM public.products p
       WHERE p.tenant_id = _tenant_id AND p.is_active AND p.price_cents > 0
         AND p.currency IN (v_currency, 'USD')
    ), by_sku AS (
      SELECT DISTINCT ON (sku) sku, id FROM catalogue WHERE NULLIF(sku, '') IS NOT NULL ORDER BY sku, id
    ), lines AS MATERIALIZED (
      -- Imported history may name a product only by its SKU.
      SELECT s.id AS order_id, s.customer_id, s.recent, COALESCE(i.product_id, k.id) AS product_id,
             sum(i.quantity) AS qty
        FROM sales s
        JOIN public.order_items i ON i.order_id = s.id
        LEFT JOIN by_sku k ON i.product_id IS NULL AND k.sku = i.sku
       WHERE COALESCE(i.product_id, k.id) IS NOT NULL
       GROUP BY 1, 2, 3, 4
    ), sold AS MATERIALIZED (
      SELECT product_id, sum(qty) AS units, count(*) AS orders FROM lines WHERE recent GROUP BY 1
    ), reachable AS MATERIALIZED (
      SELECT c.id FROM public.customers c
       WHERE c.tenant_id = _tenant_id AND c.consent_marketing
         AND (c.telegram_chat_id IS NOT NULL OR c.email IS NOT NULL)
         AND (c.last_contacted_at IS NULL OR c.last_contacted_at < now() - interval '14 days')
         AND NOT EXISTS (SELECT 1 FROM public.outbound_messages m
                          WHERE m.customer_id = c.id AND m.status IN ('pending', 'sending'))
    ), buyers AS (
      SELECT s.customer_id, count(*) AS frequency, round(avg(s.total_cents))::bigint AS avg_cents,
             floor(extract(epoch FROM now() - max(s.created_at)) / 86400)::int AS recency,
             CASE WHEN count(*) > 1 THEN
               round((extract(epoch FROM max(s.created_at) - min(s.created_at)) / 86400 / (count(*) - 1))::numeric, 1) END AS cycle
        FROM sales s JOIN reachable r ON r.id = s.customer_id
       GROUP BY 1 HAVING max(s.created_at) < now() - interval '14 days'
       ORDER BY avg(s.total_cents) * count(*) DESC LIMIT 2000
    ), baskets AS (
      -- A wholesale order of 100 articles says nothing about pairs and costs 5,000 of them.
      SELECT order_id FROM lines WHERE recent GROUP BY 1 HAVING count(*) BETWEEN 2 AND 30
    ), pairs AS MATERIALIZED (
      SELECT a.product_id AS a, b.product_id AS b, count(*) AS co
        FROM baskets k
        JOIN lines a ON a.order_id = k.order_id JOIN catalogue ca ON ca.id = a.product_id
        JOIN lines b ON b.order_id = k.order_id AND b.product_id > a.product_id
        JOIN catalogue cb ON cb.id = b.product_id
       GROUP BY 1, 2 HAVING count(*) >= 3 ORDER BY count(*) DESC, 1, 2 LIMIT 50
    ), total AS (SELECT count(DISTINCT order_id) AS n FROM lines WHERE recent
    ), directions AS (
      SELECT a AS bought, b AS target FROM (SELECT * FROM pairs ORDER BY co DESC, a, b LIMIT 10) x
      UNION ALL
      SELECT b, a FROM (SELECT * FROM pairs ORDER BY co DESC, a, b LIMIT 10) x
    ), cross_sell AS (
      SELECT d.bought, d.target, (
        SELECT COALESCE(jsonb_agg(q.customer_id), '[]') FROM (
          SELECT DISTINCT l.customer_id FROM lines l JOIN reachable r ON r.id = l.customer_id
           WHERE l.recent AND l.product_id = d.bought
             AND NOT EXISTS (SELECT 1 FROM lines n WHERE n.customer_id = l.customer_id AND n.product_id = d.target)
           ORDER BY 1 LIMIT 200) q) AS customers
        FROM directions d
    ), history AS (
      SELECT m.trigger_kind AS kind, count(*) AS sent,
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM public.agent_attributed_orders o
                WHERE o.proposal_id = m.proposal_id AND o.customer_id = m.customer_id)) AS converted
        FROM public.outbound_messages m
       WHERE m.tenant_id = _tenant_id AND m.proposal_id IS NOT NULL AND m.status = 'sent'
         AND m.sent_at < now() - interval '14 days'
       GROUP BY 1
    )
    SELECT jsonb_build_object(
      'tenant_id', _tenant_id,
      'brand_name', COALESCE((SELECT brand_name FROM public.tenant_configs WHERE tenant_id = _tenant_id), ''),
      'window_days', v_days,
      'paid_orders', (SELECT count(*) FROM sales WHERE recent),
      'promo_codes_supported', NOT public.tenant_has_external_store(_tenant_id),
      'catalogue_max_discount_pct', COALESCE((SELECT min(cap) FROM catalogue), 0),
      'dormant_customers', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'customer_id', customer_id, 'recency_days', recency, 'frequency', frequency,
          'avg_order_cents', avg_cents, 'cycle_days', cycle)) FROM buyers), '[]'),
      'products', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'product_id', c.id, 'name', c.name, 'price_cents', c.price_cents, 'stock', c.stock,
          'unit_cost_cents', c.cost, 'max_discount_pct', c.cap,
          'units_sold', s.units, 'velocity_per_day', round(s.units::numeric / v_days, 4),
          'units_on_order', COALESCE((SELECT sum(q.quantity) FROM public.purchase_requests q
                                       WHERE q.product_id = c.id AND q.tenant_id = _tenant_id AND q.status = 'open'), 0),
          'lead_time_days', CASE WHEN c.metadata->>'lead_time_days' ~ '^\d{1,3}$'
                                 THEN (c.metadata->>'lead_time_days')::int END))
          FROM catalogue c JOIN sold s ON s.product_id = c.id), '[]'),
      'pairs', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'product_a_id', p.a, 'product_b_id', p.b, 'orders_a', sa.orders, 'orders_b', sb.orders,
          'co_orders', p.co, 'lift', round(p.co::numeric * t.n / (sa.orders * sb.orders), 3)))
          FROM pairs p JOIN sold sa ON sa.product_id = p.a JOIN sold sb ON sb.product_id = p.b
          CROSS JOIN total t), '[]'),
      'cross_sell', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'bought_product_id', bought, 'target_product_id', target, 'customer_ids', customers))
          FROM cross_sell WHERE jsonb_array_length(customers) > 0), '[]'),
      'winback_history', COALESCE((SELECT jsonb_build_object('sent', sent, 'converted', converted)
          FROM history WHERE kind = 'winback'), '{"sent":0,"converted":0}'),
      'upsell_history', COALESCE((SELECT jsonb_build_object('sent', sent, 'converted', converted)
          FROM history WHERE kind = 'upsell'), '{"sent":0,"converted":0}'))));
END;
$$;

-- finishAgentRun() writes 'noop' for a run that found nothing, but the constraint
-- refused it, so every quiet run was recorded as a crash.
ALTER TABLE public.acos_agent_runs DROP CONSTRAINT IF EXISTS acos_agent_runs_status_check;
ALTER TABLE public.acos_agent_runs ADD CONSTRAINT acos_agent_runs_status_check
  CHECK (status IN ('running', 'success', 'failed', 'failure', 'skipped', 'noop'));

-- "Сховати" writes 'dismissed', which the constraint refused, so hiding never worked.
ALTER TABLE public.ai_insights DROP CONSTRAINT IF EXISTS ai_insights_status_check;
ALTER TABLE public.ai_insights ADD CONSTRAINT ai_insights_status_check CHECK
  (status IN ('new', 'in_review', 'approved', 'rejected', 'applied', 'reverted', 'dismissed'));

-- Daily run. As in the other jobs, admin_repair_cron_auth() puts the real secret in.
SELECT cron.schedule('marq-growth-agents-daily', '20 5 * * *', $$
  SELECT net.http_post(
    url := 'https://e-marq.lovable.app/hooks/agents/orchestrator',
    headers := '{"Content-Type":"application/json","Authorization":"Bearer <CRON_SECRET>"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000);
$$);

-- 7. Privileges ------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public._remember_proposal_decision(), public._new_promo_code(uuid), public._agent_send_delay(),
  public._queue_proposal_messages(public.agent_proposals, text, uuid, text),
  public._apply_proposal(public.agent_proposals), public._uuids(jsonb),
  public._action_plugin(text, text, text), public._product_cost(uuid, uuid),
  public._product_discount_cap(uuid, uuid, int),
  public.decide_proposal_from_telegram(text, uuid, text, text),
  public._resume_paused(uuid, jsonb), public._undo_proposal(public.agent_proposals, jsonb),
  public.tenant_has_external_store(uuid), public.create_agent_proposal(uuid, jsonb, jsonb),
  public.execute_agent_proposal(uuid), public.settle_agent_proposal(uuid, boolean, text),
  public.rollback_agent_proposal(uuid), public.recover_stuck_proposals(),
  public.receive_purchase_request(uuid), public.claim_outbound_messages(uuid, int),
  public.get_agent_proposal_totals(uuid), public.get_agent_summary(uuid), public.check_agent_payload(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.create_agent_proposal(uuid, jsonb, jsonb), public.execute_agent_proposal(uuid),
  public.settle_agent_proposal(uuid, boolean, text), public.rollback_agent_proposal(uuid),
  public.recover_stuck_proposals(), public.claim_outbound_messages(uuid, int),
  public.decide_proposal_from_telegram(text, uuid, text, text),
  public.tenant_has_external_store(uuid),
  public.get_agent_summary(uuid), public.check_agent_payload(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.receive_purchase_request(uuid),
  public.get_agent_proposal_totals(uuid) TO authenticated;
