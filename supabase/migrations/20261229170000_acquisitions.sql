-- ============================================================================
-- Acquisitions: valuation of a store with its owner's consent, term sheet
-- drafts, and autopilot for a store whose deal is signed.
--
-- Three rules live here, in the database, so no code path can skip them:
--   1. No consent, no facts: get_asset_facts() refuses.
--   2. An offer is a draft until a named lawyer has reviewed it, and nothing in
--      this file sends it to anyone.
--   3. Autopilot is off by default. The store's owner switches it on once, for a
--      signed deal. Every automatic approval is still audited and reversible.
-- ============================================================================

-- 1. Consent -------------------------------------------------------------------
-- The owner also states the costs that orders cannot show. A valuation without
-- them would present turnover as profit.
CREATE TABLE public.asset_valuation_consents (
  tenant_id                 uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  granted_by                uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  granted_at                timestamptz NOT NULL DEFAULT now(),
  revoked_at                timestamptz,
  currency                  text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  monthly_fixed_costs_cents bigint NOT NULL CHECK (monthly_fixed_costs_cents >= 0),
  monthly_ad_spend_cents    bigint NOT NULL CHECK (monthly_ad_spend_cents >= 0),
  net_debt_cents            bigint NOT NULL DEFAULT 0,
  updated_at                timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.asset_valuation_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.asset_valuation_consents FROM anon, authenticated, service_role;
GRANT SELECT ON public.asset_valuation_consents TO authenticated, service_role;
CREATE POLICY valuation_consents_read ON public.asset_valuation_consents
  FOR SELECT TO authenticated USING (public.is_tenant_admin(tenant_id) OR public.is_super_admin());

CREATE OR REPLACE FUNCTION public.has_valuation_consent(_tenant_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.asset_valuation_consents
                  WHERE tenant_id = _tenant_id AND revoked_at IS NULL);
$$;

-- Selling a business is the owner's decision, not an admin's.
CREATE OR REPLACE FUNCTION public._is_store_owner(_tenant_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.tenant_memberships
                  WHERE tenant_id = _tenant_id AND user_id = auth.uid() AND role = 'owner');
$$;

-- 2. Valuations and offers -------------------------------------------------------
CREATE TABLE public.asset_valuations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  status             text NOT NULL CHECK (status IN ('ok', 'insufficient_data')),
  currency           text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  equity_low_cents   bigint,
  equity_base_cents  bigint,
  equity_high_cents  bigint,
  is_candidate       boolean NOT NULL DEFAULT false,
  facts              jsonb NOT NULL,
  result             jsonb NOT NULL,
  engine_version     text NOT NULL,
  created_by         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'ok' OR (equity_low_cents <= equity_base_cents AND equity_base_cents <= equity_high_cents)),
  CHECK (status = 'ok' OR (equity_base_cents IS NULL AND NOT is_candidate))
);
CREATE INDEX idx_asset_valuations_latest ON public.asset_valuations (tenant_id, created_at DESC);
ALTER TABLE public.asset_valuations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.asset_valuations FROM anon, authenticated, service_role;
GRANT SELECT ON public.asset_valuations TO authenticated;
GRANT SELECT, INSERT ON public.asset_valuations TO service_role;
CREATE POLICY asset_valuations_super_read ON public.asset_valuations
  FOR SELECT TO authenticated USING (public.is_super_admin());

CREATE OR REPLACE FUNCTION public._asset_valuations_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_valuation_consent(NEW.tenant_id) THEN
    RAISE EXCEPTION 'valuation_consent_required' USING ERRCODE = '42501';
  END IF;
  -- The owner can see in the audit log each time the store was valued.
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, actor_type)
  VALUES (NEW.created_by, NEW.tenant_id, 'asset_valuations', NEW.id::text, 'valuation.created',
          CASE WHEN NEW.created_by IS NULL THEN 'system' ELSE 'user' END);
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_asset_valuations_guard BEFORE INSERT ON public.asset_valuations
  FOR EACH ROW EXECUTE FUNCTION public._asset_valuations_guard();

CREATE TABLE public.acquisition_offers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  valuation_id     uuid REFERENCES public.asset_valuations(id) ON DELETE SET NULL,
  deal_type        text NOT NULL CHECK (deal_type IN ('BUYOUT', 'MANAGEMENT')),
  stake_pct        numeric(5,2) CHECK (stake_pct BETWEEN 51 AND 100),
  price_cents      bigint CHECK (price_cents > 0),
  profit_share_pct numeric(5,2) CHECK (profit_share_pct > 0 AND profit_share_pct < 100),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  document_md      text NOT NULL CHECK (length(document_md) BETWEEN 1 AND 60000),
  status           text NOT NULL DEFAULT 'DRAFT'
                   CHECK (status IN ('DRAFT', 'LEGAL_APPROVED', 'SIGNED', 'DECLINED', 'WITHDRAWN')),
  valid_until      date NOT NULL,
  lawyer_name      text,
  signed_document  text,
  status_note      text,
  created_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((deal_type = 'BUYOUT' AND stake_pct IS NOT NULL AND price_cents IS NOT NULL AND profit_share_pct IS NULL)
      OR (deal_type = 'MANAGEMENT' AND profit_share_pct IS NOT NULL AND stake_pct IS NULL AND price_cents IS NULL)),
  CHECK (status NOT IN ('LEGAL_APPROVED', 'SIGNED') OR lawyer_name IS NOT NULL),
  CHECK (status <> 'SIGNED' OR signed_document IS NOT NULL)
);
CREATE INDEX idx_acquisition_offers_tenant ON public.acquisition_offers (tenant_id, created_at DESC);
CREATE INDEX idx_acquisition_offers_valuation ON public.acquisition_offers (valuation_id);
CREATE UNIQUE INDEX uq_acquisition_offers_signed ON public.acquisition_offers (tenant_id) WHERE status = 'SIGNED';
ALTER TABLE public.acquisition_offers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.acquisition_offers FROM anon, authenticated, service_role;
GRANT SELECT ON public.acquisition_offers TO authenticated, service_role;
-- A draft is not an offer to the owner yet; they see the deal once it is signed.
CREATE POLICY acquisition_offers_read ON public.acquisition_offers FOR SELECT TO authenticated
  USING (public.is_super_admin() OR (status = 'SIGNED' AND public._is_store_owner(tenant_id)));

-- service_role. The amounts are checked against the stored valuation.
CREATE OR REPLACE FUNCTION public.create_acquisition_offer(
  _valuation_id uuid, _deal_type text, _stake_pct numeric, _price_cents bigint,
  _profit_share_pct numeric, _document_md text, _valid_until date, _created_by uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v  public.asset_valuations;
  id_ uuid;
BEGIN
  SELECT * INTO v FROM public.asset_valuations WHERE id = _valuation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'valuation_not_found'; END IF;
  IF NOT public.has_valuation_consent(v.tenant_id) THEN RAISE EXCEPTION 'valuation_consent_required'; END IF;
  IF v.status <> 'ok' THEN RAISE EXCEPTION 'valuation_insufficient_data'; END IF;
  IF v.created_at < now() - interval '30 days' THEN RAISE EXCEPTION 'valuation_outdated'; END IF;
  IF _deal_type = 'BUYOUT' AND _price_cents IS DISTINCT FROM round(v.equity_base_cents * _stake_pct / 100)::bigint THEN
    RAISE EXCEPTION 'price_does_not_match_valuation';
  END IF;
  INSERT INTO public.acquisition_offers
    (tenant_id, valuation_id, deal_type, stake_pct, price_cents, profit_share_pct, currency,
     document_md, valid_until, created_by)
  VALUES (v.tenant_id, v.id, _deal_type, _stake_pct, _price_cents, _profit_share_pct, v.currency,
          _document_md, _valid_until, _created_by)
  RETURNING id INTO id_;
  INSERT INTO public.audit_log (actor_user_id, entity_type, entity_id, action, metadata)
  VALUES (_created_by, 'acquisition_offers', id_::text, 'offer.drafted',
          jsonb_build_object('deal_type', _deal_type));
  RETURN id_;
END;
$$;

-- Platform owner's JWT. _note: the lawyer's name, the signed document's number or
-- link, or the reason, depending on the step.
CREATE OR REPLACE FUNCTION public.advance_acquisition_offer(_offer_id uuid, _to text, _note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  o      public.acquisition_offers;
  v_note text := NULLIF(btrim(_note), '');
BEGIN
  IF NOT public.is_super_admin() THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  SELECT * INTO o FROM public.acquisition_offers WHERE id = _offer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'offer_not_found'; END IF;
  IF (o.status || '>' || _to) NOT IN (
    'DRAFT>LEGAL_APPROVED', 'DRAFT>WITHDRAWN', 'LEGAL_APPROVED>SIGNED',
    'LEGAL_APPROVED>DECLINED', 'LEGAL_APPROVED>WITHDRAWN') THEN
    RAISE EXCEPTION 'invalid_offer_transition: % > %', o.status, _to;
  END IF;
  IF _to IN ('LEGAL_APPROVED', 'SIGNED') AND v_note IS NULL THEN RAISE EXCEPTION 'note_required'; END IF;
  UPDATE public.acquisition_offers
     SET status = _to, updated_at = now(),
         lawyer_name = CASE WHEN _to = 'LEGAL_APPROVED' THEN v_note ELSE lawyer_name END,
         signed_document = CASE WHEN _to = 'SIGNED' THEN v_note ELSE signed_document END,
         status_note = CASE WHEN _to IN ('DECLINED', 'WITHDRAWN') THEN v_note ELSE status_note END
   WHERE id = o.id;
  -- Before signing, the row stays out of the store's own log.
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, metadata)
  VALUES (auth.uid(), CASE WHEN _to = 'SIGNED' THEN o.tenant_id END, 'acquisition_offers', o.id::text,
          'offer.' || lower(_to), jsonb_strip_nulls(jsonb_build_object('from', o.status, 'note', v_note)));
END;
$$;

-- Owner's JWT. Withdrawing consent removes the valuations and unsigned offers.
CREATE OR REPLACE FUNCTION public.set_valuation_consent(
  _tenant_id uuid, _granted boolean, _currency text DEFAULT NULL,
  _monthly_fixed_costs_cents bigint DEFAULT NULL, _monthly_ad_spend_cents bigint DEFAULT NULL,
  _net_debt_cents bigint DEFAULT 0)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public._is_store_owner(_tenant_id) THEN RAISE EXCEPTION 'only_owner_can_decide' USING ERRCODE = '42501'; END IF;
  IF _granted IS NULL THEN RAISE EXCEPTION 'decision_required'; END IF;
  IF _granted THEN
    INSERT INTO public.asset_valuation_consents AS c
      (tenant_id, granted_by, currency, monthly_fixed_costs_cents, monthly_ad_spend_cents, net_debt_cents)
    VALUES (_tenant_id, auth.uid(), _currency, _monthly_fixed_costs_cents, _monthly_ad_spend_cents,
            COALESCE(_net_debt_cents, 0))
    ON CONFLICT (tenant_id) DO UPDATE
       SET granted_by = EXCLUDED.granted_by, currency = EXCLUDED.currency,
           granted_at = CASE WHEN c.revoked_at IS NULL THEN c.granted_at ELSE now() END,
           revoked_at = NULL, updated_at = now(),
           monthly_fixed_costs_cents = EXCLUDED.monthly_fixed_costs_cents,
           monthly_ad_spend_cents = EXCLUDED.monthly_ad_spend_cents,
           net_debt_cents = EXCLUDED.net_debt_cents;
  ELSE
    UPDATE public.asset_valuation_consents SET revoked_at = now(), updated_at = now()
     WHERE tenant_id = _tenant_id AND revoked_at IS NULL;
    DELETE FROM public.acquisition_offers WHERE tenant_id = _tenant_id AND status <> 'SIGNED';
    DELETE FROM public.asset_valuations WHERE tenant_id = _tenant_id;
  END IF;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action)
  VALUES (auth.uid(), _tenant_id, 'asset_valuation_consents', _tenant_id::text,
          CASE WHEN _granted THEN 'valuation_consent.granted' ELSE 'valuation_consent.revoked' END);
END;
$$;

-- 3. Facts for the DCF -------------------------------------------------------------
-- service_role. Aggregates only: no customer leaves this function.
CREATE OR REPLACE FUNCTION public.get_asset_facts(_tenant_id uuid, _as_of timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c        public.asset_valuation_consents;
  v_month  timestamptz := date_trunc('month', _as_of);
  r        jsonb;
BEGIN
  SELECT * INTO c FROM public.asset_valuation_consents WHERE tenant_id = _tenant_id AND revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'valuation_consent_required' USING ERRCODE = '42501'; END IF;

  WITH sales AS MATERIALIZED (
    -- Delivery paid by the customer is passed on to the carrier, so it is not revenue.
    SELECT id, customer_id, created_at, currency,
           GREATEST(total_cents - shipping_cost_cents, 0)::bigint AS net_cents
      FROM public.orders
     WHERE tenant_id = _tenant_id AND status IN ('paid', 'fulfilled') AND created_at < _as_of
  ), own AS MATERIALIZED (
    SELECT * FROM sales WHERE currency = c.currency
  ), months AS (
    SELECT m, COALESCE(sum(o.net_cents), 0)::bigint AS revenue, count(o.id) AS orders
      FROM generate_series(v_month - interval '24 months', v_month - interval '1 month', interval '1 month') m
      LEFT JOIN own o ON o.created_at >= m AND o.created_at < m + interval '1 month'
     GROUP BY m
  ), year_items AS (
    -- An order's discount is spread over its items, so margin is on money received.
    SELECT i.product_id, i.quantity,
           i.quantity::numeric * i.unit_price_cents
             * o.net_cents / NULLIF(sum(i.quantity::numeric * i.unit_price_cents) OVER (PARTITION BY i.order_id), 0) AS net
      FROM own o JOIN public.order_items i ON i.order_id = o.id
     WHERE o.created_at >= v_month - interval '12 months' AND o.created_at < v_month
  ), costed AS (
    SELECT y.net, y.quantity * COALESCE(
             NULLIF(e.cogs_cents, 0),
             (SELECT NULLIF(p.cost_cents, 0) + p.fulfillment_cost_cents FROM public.product_costs p
               WHERE p.tenant_id = _tenant_id AND p.product_id = y.product_id
                 AND p.effective_from <= _as_of AND (p.effective_to IS NULL OR p.effective_to > _as_of)
               ORDER BY p.effective_from DESC LIMIT 1)) AS cost
      FROM year_items y
      LEFT JOIN public.product_economics e ON e.tenant_id = _tenant_id AND e.product_id = y.product_id
  ), firsts AS (
    SELECT customer_id, min(created_at) AS first_at, max(created_at) AS last_at
      FROM sales WHERE customer_id IS NOT NULL GROUP BY customer_id
  ), cohort AS (
    -- Only customers who already had a full 180 days to come back.
    SELECT f.customer_id, EXISTS (
             SELECT 1 FROM sales s WHERE s.customer_id = f.customer_id AND s.created_at > f.first_at
                AND s.created_at <= f.first_at + interval '180 days') AS returned
      FROM firsts f
     WHERE f.first_at >= _as_of - interval '545 days' AND f.first_at < _as_of - interval '180 days'
  ), reachable AS (
    SELECT cu.id, f.last_at,
           EXISTS (SELECT 1 FROM public.outbound_messages m
                    WHERE m.tenant_id = _tenant_id AND m.customer_id = cu.id
                      AND m.sent_at >= _as_of - interval '90 days' AND m.sent_at < _as_of)
        OR EXISTS (SELECT 1 FROM public.email_campaign_recipients m
                    WHERE m.tenant_id = _tenant_id AND m.customer_id = cu.id
                      AND m.sent_at >= _as_of - interval '90 days' AND m.sent_at < _as_of) AS contacted
      FROM public.customers cu JOIN firsts f ON f.customer_id = cu.id
     WHERE cu.tenant_id = _tenant_id AND cu.consent_marketing
       AND (cu.email IS NOT NULL OR cu.phone IS NOT NULL OR cu.telegram_chat_id IS NOT NULL)
  ), traffic AS (
    SELECT count(DISTINCT session_id) FILTER (WHERE created_at >= _as_of - interval '90 days') AS recent,
           count(DISTINCT session_id) FILTER (WHERE created_at < _as_of - interval '90 days') AS prior
      FROM public.events
     WHERE tenant_id = _tenant_id AND session_id IS NOT NULL
       AND type IN ('session_start', 'page_viewed', 'content_viewed', 'product_viewed', 'add_to_cart', 'checkout_started')
       AND created_at >= _as_of - interval '180 days' AND created_at < _as_of
  )
  SELECT jsonb_build_object(
    'as_of', _as_of, 'currency', c.currency,
    'months', (SELECT jsonb_agg(jsonb_build_object('month', to_char(m AT TIME ZONE 'UTC', 'YYYY-MM'),
                 'revenue_cents', revenue, 'orders', orders) ORDER BY m) FROM months),
    'first_order_at', (SELECT min(created_at) FROM own),
    'orders_12m_all_currencies', (SELECT count(*) FROM sales WHERE created_at >= v_month - interval '12 months' AND created_at < v_month),
    'item_net_cents', (SELECT COALESCE(round(sum(net)), 0) FROM costed),
    'costed_net_cents', (SELECT COALESCE(round(sum(net)), 0) FROM costed WHERE cost IS NOT NULL),
    'costed_cost_cents', (SELECT COALESCE(round(sum(cost)), 0) FROM costed WHERE cost IS NOT NULL AND net IS NOT NULL),
    'retention_cohort', (SELECT count(*) FROM cohort),
    'retention_returned', (SELECT count(*) FROM cohort WHERE returned),
    'reachable_customers', (SELECT count(*) FROM reachable),
    'contacted_90d', (SELECT count(*) FROM reachable WHERE contacted),
    'lapsed_reachable', (SELECT count(*) FROM reachable WHERE last_at < _as_of - interval '180 days'),
    'traffic_since', (SELECT min(created_at) FROM public.events WHERE tenant_id = _tenant_id AND session_id IS NOT NULL),
    'sessions_recent_90d', (SELECT recent FROM traffic),
    'sessions_prior_90d', (SELECT prior FROM traffic),
    'orders_recent_90d', (SELECT count(*) FROM own WHERE created_at >= _as_of - interval '90 days'),
    'recorded_ad_spend_12m_cents', (SELECT sum(spend_cents) FROM public.acquisition_costs
        WHERE tenant_id = _tenant_id AND period_month >= (v_month - interval '12 months')::date AND period_month < v_month::date),
    'recorded_ad_spend_months', (SELECT count(DISTINCT date_trunc('month', period_month)) FROM public.acquisition_costs
        WHERE tenant_id = _tenant_id AND period_month >= (v_month - interval '12 months')::date AND period_month < v_month::date),
    'declared_ad_spend_monthly_cents', c.monthly_ad_spend_cents,
    'declared_fixed_costs_monthly_cents', c.monthly_fixed_costs_cents,
    'declared_net_debt_cents', c.net_debt_cents
  ) INTO r;
  RETURN r;
END;
$$;

-- 4. Autopilot ------------------------------------------------------------------------
CREATE TABLE public.store_autopilot (
  tenant_id      uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  offer_id       uuid NOT NULL REFERENCES public.acquisition_offers(id),
  is_active      boolean NOT NULL DEFAULT false,
  daily_limit    integer NOT NULL DEFAULT 20 CHECK (daily_limit BETWEEN 1 AND 200),
  activated_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  activated_at   timestamptz NOT NULL DEFAULT now(),
  stopped_at     timestamptz,
  stopped_by_kind text CHECK (stopped_by_kind IN ('owner', 'platform', 'system')),
  stop_reason    text,
  CHECK (is_active = (stopped_at IS NULL))
);
CREATE INDEX idx_store_autopilot_offer ON public.store_autopilot (offer_id);
ALTER TABLE public.store_autopilot ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_autopilot FROM anon, authenticated, service_role;
GRANT SELECT ON public.store_autopilot TO authenticated, service_role;
CREATE POLICY store_autopilot_read ON public.store_autopilot
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id) OR public.is_super_admin());

-- The owner hands over control once. After an automatic or platform stop, the
-- platform may resume; after the owner's own stop, only the owner may.
CREATE OR REPLACE FUNCTION public.activate_store_autopilot(_tenant_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_offer uuid;
  a       public.store_autopilot;
BEGIN
  SELECT id INTO v_offer FROM public.acquisition_offers WHERE tenant_id = _tenant_id AND status = 'SIGNED';
  SELECT * INTO a FROM public.store_autopilot WHERE tenant_id = _tenant_id FOR UPDATE;
  IF NOT public._is_store_owner(_tenant_id)
     -- NULL (never handed over before) must mean "no".
     AND NOT COALESCE(public.is_super_admin() AND a.offer_id = v_offer
                      AND a.stopped_by_kind IN ('system', 'platform'), false) THEN
    RAISE EXCEPTION 'only_owner_can_hand_over' USING ERRCODE = '42501';
  END IF;
  IF v_offer IS NULL THEN RAISE EXCEPTION 'no_signed_deal'; END IF;
  IF a.is_active THEN RETURN; END IF;
  INSERT INTO public.store_autopilot (tenant_id, offer_id, is_active, activated_by)
  VALUES (_tenant_id, v_offer, true, auth.uid())
  ON CONFLICT (tenant_id) DO UPDATE
     SET offer_id = EXCLUDED.offer_id, is_active = true, activated_by = EXCLUDED.activated_by,
         activated_at = now(), stopped_at = NULL, stopped_by_kind = NULL, stop_reason = NULL;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, metadata)
  VALUES (auth.uid(), _tenant_id, 'store_autopilot', _tenant_id::text, 'autopilot.activated',
          jsonb_build_object('offer_id', v_offer));
END;
$$;

CREATE OR REPLACE FUNCTION public.stop_store_autopilot(_tenant_id uuid, _reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_kind text;
BEGIN
  v_kind := CASE WHEN public.is_tenant_admin(_tenant_id) THEN 'owner'
                 WHEN public.is_super_admin() THEN 'platform' END;
  IF v_kind IS NULL THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  UPDATE public.store_autopilot
     SET is_active = false, stopped_at = now(), stopped_by_kind = v_kind, stop_reason = left(_reason, 500)
   WHERE tenant_id = _tenant_id AND is_active;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, metadata)
  VALUES (auth.uid(), _tenant_id, 'store_autopilot', _tenant_id::text, 'autopilot.stopped',
          jsonb_strip_nulls(jsonb_build_object('by', v_kind, 'reason', left(_reason, 500))));
END;
$$;

ALTER TABLE public.agent_proposals
  ADD COLUMN approval_mode text NOT NULL DEFAULT 'manual' CHECK (approval_mode IN ('manual', 'autopilot'));
CREATE INDEX idx_agent_proposals_autopilot
  ON public.agent_proposals (tenant_id, decided_at DESC) WHERE approval_mode = 'autopilot';

-- Same state machine as in 20261229050000 plus one branch: autopilot.
CREATE OR REPLACE FUNCTION public._agent_proposals_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_step text := OLD.status || '/' || OLD.execution_status || '>' || NEW.status || '/' || NEW.execution_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.execution_status <> 'NOT_STARTED' OR NEW.decided_by IS NOT NULL
       OR NEW.approval_mode <> 'manual' THEN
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

  -- 'autopilot' may only be set by the approval step itself.
  IF NEW.approval_mode IS DISTINCT FROM OLD.approval_mode
     AND v_step <> 'PENDING/NOT_STARTED>APPROVED/NOT_STARTED' THEN
    RAISE EXCEPTION 'proposal_review_is_immutable' USING ERRCODE = '42501';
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
      IF NEW.approval_mode = 'autopilot' THEN
        IF NEW.status <> 'APPROVED' OR NEW.decided_by IS NOT NULL
           OR NEW.rollback_payload IS NULL OR NEW.expires_at <= now()
           OR NOT EXISTS (SELECT 1 FROM public.store_autopilot a
                           WHERE a.tenant_id = NEW.tenant_id AND a.is_active) THEN
          RAISE EXCEPTION 'proposal_autopilot_not_allowed' USING ERRCODE = '42501';
        END IF;
      ELSIF auth.uid() IS NULL OR NEW.decided_by IS DISTINCT FROM auth.uid()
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

-- service_role. Safe to call for every new proposal: without autopilot it changes
-- nothing. The caller executes an approved proposal exactly as after "Так", so
-- margin, frequency and quiet-hour checks apply here too.
CREATE OR REPLACE FUNCTION public.autopilot_approve_proposal(_proposal_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p        public.agent_proposals;
  a        public.store_autopilot;
  v_failed int;
BEGIN
  SELECT * INTO p FROM public.agent_proposals WHERE id = _proposal_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal_not_found'; END IF;
  -- This lock also makes the daily limit exact under parallel calls.
  SELECT * INTO a FROM public.store_autopilot WHERE tenant_id = p.tenant_id AND is_active FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"approved": false, "reason": "autopilot_off"}'; END IF;
  SELECT * INTO p FROM public.agent_proposals WHERE id = _proposal_id FOR UPDATE;
  IF p.status <> 'PENDING' OR p.expires_at <= now() THEN
    RETURN '{"approved": false, "reason": "not_pending"}';
  END IF;
  -- What cannot be undone still waits for a person.
  IF p.rollback_payload IS NULL THEN RETURN '{"approved": false, "reason": "not_reversible"}'; END IF;

  SELECT count(*) INTO v_failed FROM public.agent_proposals
   WHERE tenant_id = p.tenant_id AND approval_mode = 'autopilot' AND execution_status = 'FAILED'
     AND executed_at > GREATEST(now() - interval '24 hours', a.activated_at);
  IF v_failed >= 3 THEN
    UPDATE public.store_autopilot
       SET is_active = false, stopped_at = now(), stopped_by_kind = 'system', stop_reason = 'three_failures_in_24h'
     WHERE tenant_id = p.tenant_id;
    INSERT INTO public.audit_log (tenant_id, entity_type, entity_id, action, actor_type, metadata)
    VALUES (p.tenant_id, 'store_autopilot', p.tenant_id::text, 'autopilot.stopped', 'system',
            '{"by": "system", "reason": "three_failures_in_24h"}');
    INSERT INTO public.owner_notifications (tenant_id, kind, severity, title, body, link)
    VALUES (p.tenant_id, 'autopilot_stopped', 'critical', 'Автопілот зупинено',
            'Три дії за добу завершилися помилкою. Перевірте причину і ввімкніть автопілот знову.', '/brand/settings');
    RETURN '{"approved": false, "reason": "circuit_breaker"}';
  END IF;

  IF (SELECT count(*) FROM public.agent_proposals
       WHERE tenant_id = p.tenant_id AND approval_mode = 'autopilot'
         AND decided_at > now() - interval '24 hours') >= a.daily_limit THEN
    RETURN '{"approved": false, "reason": "daily_limit"}';
  END IF;

  UPDATE public.agent_proposals
     SET status = 'APPROVED', approval_mode = 'autopilot', decided_at = now() WHERE id = p.id;
  RETURN '{"approved": true}';
END;
$$;

-- 5. Who may call what ------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.has_valuation_consent(uuid), public._is_store_owner(uuid),
  public._asset_valuations_guard(), public._agent_proposals_guard(),
  public.create_acquisition_offer(uuid, text, numeric, bigint, numeric, text, date, uuid),
  public.advance_acquisition_offer(uuid, text, text),
  public.set_valuation_consent(uuid, boolean, text, bigint, bigint, bigint),
  public.get_asset_facts(uuid, timestamptz), public.activate_store_autopilot(uuid),
  public.stop_store_autopilot(uuid, text), public.autopilot_approve_proposal(uuid)
  FROM PUBLIC, anon, authenticated;
-- _is_store_owner runs inside an RLS policy, so signed-in users need it; it only
-- answers about the caller.
GRANT EXECUTE ON FUNCTION public._is_store_owner(uuid), public.advance_acquisition_offer(uuid, text, text),
  public.set_valuation_consent(uuid, boolean, text, bigint, bigint, bigint),
  public.activate_store_autopilot(uuid), public.stop_store_autopilot(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.has_valuation_consent(uuid),
  public.create_acquisition_offer(uuid, text, numeric, bigint, numeric, text, date, uuid),
  public.get_asset_facts(uuid, timestamptz), public.autopilot_approve_proposal(uuid) TO service_role;
