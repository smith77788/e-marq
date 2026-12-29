-- ============================================================================
-- Hybrid billing: three plans, 14-day trial, AI top-ups, Profit Guard, payments
-- ============================================================================
-- Builds on plans / tenant_subscriptions / subscription_payments.
--
-- Money units: *_cents = hundredths of the currency; *_micro_usd = 1/1,000,000 USD.
-- AI budget of a period (micro-USD) = price_cents_monthly * ai_cost_share_bps,
-- because 1 USD cent = 10,000 micro-USD and 10,000 bps = 100 %.
-- The shares live in plan_ai_policy: public.plans is world-readable, the margin is not.
--
-- Every function that moves money or meters AI is callable by service_role only.
-- ============================================================================

-- ─── 1. Plan catalogue ──────────────────────────────────────────────────────

ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS price_uah_cents_monthly integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ai_actions_per_month integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_active_customers integer,
  ADD COLUMN IF NOT EXISTS max_brands integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS trial_days integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS trial_ai_actions integer NOT NULL DEFAULT 0;

DO $$ BEGIN
  ALTER TABLE public.plans ADD CONSTRAINT plans_billing_sane CHECK (
    price_uah_cents_monthly >= 0 AND ai_actions_per_month >= 0 AND trial_days >= 0 AND trial_ai_actions >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.plan_ai_policy (
  plan_id uuid PRIMARY KEY REFERENCES public.plans(id) ON DELETE CASCADE,
  -- Hard cap on LLM cost as a share of the plan price; also applied to top-ups.
  cost_share_bps integer NOT NULL DEFAULT 2500 CHECK (cost_share_bps BETWEEN 0 AND 10000),
  -- From this share on, background work runs on the fast model tier.
  economy_share_bps integer NOT NULL DEFAULT 2000,
  -- Budgets that do not follow from a price: the trial, and plans priced by contract.
  trial_budget_micro_usd bigint NOT NULL DEFAULT 0 CHECK (trial_budget_micro_usd >= 0),
  fixed_budget_micro_usd bigint CHECK (fixed_budget_micro_usd >= 0),
  CHECK (economy_share_bps BETWEEN 0 AND cost_share_bps)
);
ALTER TABLE public.plan_ai_policy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.plan_ai_policy FROM anon;
DROP POLICY IF EXISTS plan_ai_policy_admin ON public.plan_ai_policy;
CREATE POLICY plan_ai_policy_admin ON public.plan_ai_policy FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

COMMENT ON COLUMN public.plans.max_active_customers IS
  'Customers with an order in the last 365 days. NULL = unlimited.';

-- Keys stay (starter/growth/scale) so existing subscriptions keep their plan.
UPDATE public.plans SET
  name = 'Start',
  description = 'До 2 000 активних клієнтів, 3 базові агенти, 500 AI-дій на місяць',
  price_cents_monthly = 2900, price_uah_cents_monthly = 120000, currency = 'USD',
  price_cents_yearly = 0,
  ai_actions_per_month = 500, max_active_customers = 2000, max_brands = 1,
  max_products = NULL, max_orders_per_month = NULL, max_customers = NULL,
  max_ai_runs_per_month = NULL, max_team_members = 3,
  features_enabled = ARRAY['bot','reorder','analytics','attribution'],
  agents_allowed = ARRAY['retention','aov_booster','inventory_guard'],
  is_public = true, is_active = true, sort_order = 1
WHERE key = 'starter';

UPDATE public.plans SET
  name = 'Growth',
  description = 'До 15 000 активних клієнтів, усі агенти, каскадні розсилки, пам''ять бренду, 3 000 AI-дій на місяць',
  price_cents_monthly = 8900, price_uah_cents_monthly = 370000, currency = 'USD',
  price_cents_yearly = 0,
  ai_actions_per_month = 3000, max_active_customers = 15000, max_brands = 1,
  max_products = NULL, max_orders_per_month = NULL, max_customers = NULL,
  max_ai_runs_per_month = NULL, max_team_members = 10,
  features_enabled = ARRAY['bot','reorder','analytics','attribution','seo_autopilot',
    'fraud_detection','segments','cohorts','cascade_messaging','brand_memory'],
  agents_allowed = '{}',
  trial_days = 14, trial_ai_actions = 300,
  is_public = true, is_active = true, sort_order = 2
WHERE key = 'growth';

UPDATE public.plans SET
  name = 'Scale / Agency',
  description = 'Безліміт брендів, API-доступ, white-label звіти, 15 000 AI-дій на місяць',
  price_cents_monthly = 24900, price_uah_cents_monthly = 1050000, currency = 'USD',
  price_cents_yearly = 0,
  ai_actions_per_month = 15000, max_active_customers = NULL, max_brands = NULL,
  max_products = NULL, max_orders_per_month = NULL, max_customers = NULL,
  max_ai_runs_per_month = NULL, max_team_members = 50,
  features_enabled = ARRAY['bot','reorder','analytics','attribution','seo_autopilot',
    'fraud_detection','segments','cohorts','cascade_messaging','brand_memory',
    'priority_support','custom_agents','api_access','white_label','unlimited_brands'],
  agents_allowed = '{}',
  is_public = true, is_active = true, sort_order = 3
WHERE key = 'scale';

-- Free and Enterprise leave the public price list; brands already on them stay.
UPDATE public.plans SET is_public = false WHERE key IN ('free', 'enterprise');
UPDATE public.plans SET ai_actions_per_month = 15000, max_brands = NULL WHERE key = 'enterprise';

INSERT INTO public.plan_ai_policy (plan_id, trial_budget_micro_usd, fixed_budget_micro_usd)
SELECT id, CASE key WHEN 'growth' THEN 3000000 ELSE 0 END, CASE key WHEN 'enterprise' THEN 62250000 END
  FROM public.plans
ON CONFLICT (plan_id) DO NOTHING;

-- ─── 2. Subscriptions ───────────────────────────────────────────────────────
-- status: trial | active | past_due | expired | suspended | cancelled
-- 'expired' (trial over, unpaid, or cancelled at period end) turns AI off but never
-- blocks incoming shop orders, which 'suspended'/'cancelled' do in check_plan_limit.

ALTER TABLE public.tenant_subscriptions
  ADD COLUMN IF NOT EXISTS billing_mode text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS billed_via_tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pending_plan_id uuid REFERENCES public.plans(id),
  ADD COLUMN IF NOT EXISTS trial_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS grace_until timestamptz,
  ADD COLUMN IF NOT EXISTS next_charge_at timestamptz,
  ADD COLUMN IF NOT EXISTS charge_attempts integer NOT NULL DEFAULT 0;

DO $$ BEGIN
  ALTER TABLE public.tenant_subscriptions ADD CONSTRAINT tsub_billing_mode_known
    CHECK (billing_mode IN ('manual', 'auto'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.tenant_subscriptions ADD CONSTRAINT tsub_not_billed_via_self
    CHECK (billed_via_tenant_id IS NULL OR billed_via_tenant_id <> tenant_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS tsub_due_idx ON public.tenant_subscriptions (next_charge_at)
  WHERE billing_mode = 'auto';
CREATE INDEX IF NOT EXISTS tsub_billed_via_idx ON public.tenant_subscriptions (billed_via_tenant_id)
  WHERE billed_via_tenant_id IS NOT NULL;

-- The workspace whose subscription pays for _tenant_id (an agency pays for its brands).
CREATE OR REPLACE FUNCTION public.billing_root(_tenant_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(
    (SELECT s.billed_via_tenant_id FROM public.tenant_subscriptions s WHERE s.tenant_id = _tenant_id),
    _tenant_id)
$$;

-- New brand: 14-day Growth trial without a card. One trial per owner account.
CREATE OR REPLACE FUNCTION public.bootstrap_tenant_subscription()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _plan public.plans;
  _used boolean;
BEGIN
  SELECT * INTO _plan FROM public.plans
   WHERE trial_days > 0 AND is_active ORDER BY sort_order LIMIT 1;
  IF _plan.id IS NULL THEN RAISE EXCEPTION 'no_trial_plan_configured'; END IF;

  -- Demo sandboxes get no trial and no AI budget, and do not use up the owner's trial.
  IF to_jsonb(NEW) ->> 'status' = 'demo' THEN
    INSERT INTO public.tenant_subscriptions (tenant_id, plan_id)
    SELECT NEW.id, id FROM public.plans WHERE key = 'free' ON CONFLICT (tenant_id) DO NOTHING;
    INSERT INTO public.tenant_balances (tenant_id) VALUES (NEW.id) ON CONFLICT (tenant_id) DO NOTHING;
    RETURN NEW;
  END IF;

  -- Two brands created at once by one owner must not both see "no trial yet".
  PERFORM pg_advisory_xact_lock(hashtext('trial:' || NEW.owner_user_id::text));
  SELECT EXISTS (
    SELECT 1 FROM public.tenant_subscriptions s JOIN public.tenants t ON t.id = s.tenant_id
     WHERE t.owner_user_id = NEW.owner_user_id AND s.trial_started_at IS NOT NULL
  ) INTO _used;

  INSERT INTO public.tenant_subscriptions
    (tenant_id, plan_id, status, trial_started_at, trial_ends_at, current_period_start, current_period_end)
  VALUES (
    NEW.id, _plan.id,
    CASE WHEN _used THEN 'expired' ELSE 'trial' END,
    CASE WHEN _used THEN NULL ELSE now() END,
    CASE WHEN _used THEN NULL ELSE now() + make_interval(days => _plan.trial_days) END,
    now(),
    now() + CASE WHEN _used THEN interval '0' ELSE make_interval(days => _plan.trial_days) END
  ) ON CONFLICT (tenant_id) DO NOTHING;

  INSERT INTO public.tenant_balances (tenant_id) VALUES (NEW.id) ON CONFLICT (tenant_id) DO NOTHING;
  RETURN NEW;
END $$;

-- Brands that existed before trials (on the old Free plan) can start one once.
CREATE OR REPLACE FUNCTION public.start_trial(_tenant_id uuid)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _plan public.plans;
  _owner uuid;
  _ends timestamptz;
BEGIN
  IF NOT (public.is_tenant_admin(_tenant_id) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT owner_user_id INTO _owner FROM public.tenants WHERE id = _tenant_id;
  PERFORM pg_advisory_xact_lock(hashtext('trial:' || _owner::text));
  IF EXISTS (SELECT 1 FROM public.tenant_subscriptions s JOIN public.tenants t ON t.id = s.tenant_id
              WHERE t.owner_user_id = _owner AND s.trial_started_at IS NOT NULL) THEN
    RAISE EXCEPTION 'trial_already_used';
  END IF;
  SELECT * INTO _plan FROM public.plans WHERE trial_days > 0 AND is_active ORDER BY sort_order LIMIT 1;
  IF _plan.id IS NULL THEN RAISE EXCEPTION 'no_trial_plan_configured'; END IF;

  _ends := now() + make_interval(days => _plan.trial_days);
  UPDATE public.tenant_subscriptions s SET
    plan_id = _plan.id, status = 'trial', trial_started_at = now(), trial_ends_at = _ends,
    current_period_start = now(), current_period_end = _ends
  FROM public.plans p
  WHERE s.tenant_id = _tenant_id AND p.id = s.plan_id AND p.price_cents_monthly = 0
    AND s.billing_mode = 'manual' AND s.billed_via_tenant_id IS NULL AND p.key = 'free';
  IF NOT FOUND THEN RAISE EXCEPTION 'trial_not_available_on_this_plan'; END IF;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, after)
  VALUES (auth.uid(), _tenant_id, 'subscription', _tenant_id::text, 'trial_started',
          jsonb_build_object('ends_at', _ends));
  RETURN _ends;
END $$;

-- Agency: attach a brand to the subscription of another brand the same person runs.
CREATE OR REPLACE FUNCTION public.set_brand_payer(_tenant_id uuid, _payer_tenant_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _payer record;
  _own public.tenant_subscriptions;
BEGIN
  IF NOT public.is_super_admin() AND NOT (
    public.is_tenant_admin(_tenant_id)
    AND (_payer_tenant_id IS NULL OR public.is_tenant_admin(_payer_tenant_id))
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO _own FROM public.tenant_subscriptions WHERE tenant_id = _tenant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'subscription_not_found'; END IF;

  IF _payer_tenant_id IS NOT NULL THEN
    SELECT s.status, s.billed_via_tenant_id, p.max_brands INTO _payer
      FROM public.tenant_subscriptions s JOIN public.plans p ON p.id = s.plan_id
     WHERE s.tenant_id = _payer_tenant_id FOR UPDATE OF s;
    IF NOT FOUND OR _payer.status <> 'active' OR _payer.max_brands IS NOT NULL
       OR _payer.billed_via_tenant_id IS NOT NULL THEN
      RAISE EXCEPTION 'payer_plan_does_not_cover_brands';
    END IF;
    IF _own.billing_mode = 'auto' AND _own.status IN ('active','past_due') THEN
      RAISE EXCEPTION 'brand_has_own_paid_subscription';
    END IF;
    IF EXISTS (SELECT 1 FROM public.tenant_subscriptions WHERE billed_via_tenant_id = _tenant_id) THEN
      RAISE EXCEPTION 'brand_pays_for_others';
    END IF;
  END IF;

  UPDATE public.tenant_subscriptions SET billed_via_tenant_id = _payer_tenant_id WHERE tenant_id = _tenant_id;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, before, after)
  VALUES (auth.uid(), _tenant_id, 'subscription', _tenant_id::text, 'payer_changed',
          jsonb_build_object('payer', _own.billed_via_tenant_id), jsonb_build_object('payer', _payer_tenant_id));
END $$;

-- Whether the paying subscription currently gives access.
CREATE OR REPLACE FUNCTION public.subscription_is_live(_s public.tenant_subscriptions)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE _s.status
    WHEN 'active' THEN true
    WHEN 'trial' THEN coalesce(_s.trial_ends_at > now(), false)
    WHEN 'past_due' THEN coalesce(_s.grace_until > now(), false)
    ELSE false END
$$;

-- Features resolve through the payer, so an agency's brands get the agency's features.
CREATE OR REPLACE FUNCTION public.check_feature_enabled(_tenant_id uuid, _feature text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _s public.tenant_subscriptions;
  _features text[];
BEGIN
  SELECT * INTO _s FROM public.tenant_subscriptions WHERE tenant_id = public.billing_root(_tenant_id);
  IF NOT FOUND OR NOT public.subscription_is_live(_s) THEN RETURN false; END IF;
  IF jsonb_typeof(_s.overrides -> 'features_enabled') = 'array' THEN
    RETURN (_s.overrides -> 'features_enabled') ? _feature;
  END IF;
  SELECT features_enabled INTO _features FROM public.plans WHERE id = _s.plan_id;
  RETURN _feature = ANY (coalesce(_features, '{}'));
END $$;

-- ─── 3. AI metering (Profit Guard) ──────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.ai_topup_packs (
  key text PRIMARY KEY,
  name text NOT NULL,
  ai_actions integer NOT NULL CHECK (ai_actions > 0),
  price_cents integer NOT NULL CHECK (price_cents > 0),
  price_uah_cents integer NOT NULL CHECK (price_uah_cents > 0),
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0
);
INSERT INTO public.ai_topup_packs (key, name, ai_actions, price_cents, price_uah_cents, sort_order) VALUES
  ('pack_500',  '500 AI-дій',    500, 1500,  62000, 1),
  ('pack_2000', '2 000 AI-дій', 2000, 4900, 204000, 2),
  ('pack_5000', '5 000 AI-дій', 5000, 9900, 412000, 3)
ON CONFLICT (key) DO NOTHING;
ALTER TABLE public.ai_topup_packs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_topup_packs_read ON public.ai_topup_packs;
CREATE POLICY ai_topup_packs_read ON public.ai_topup_packs FOR SELECT TO anon, authenticated
  USING (is_active OR public.is_super_admin());
DROP POLICY IF EXISTS ai_topup_packs_admin ON public.ai_topup_packs;
CREATE POLICY ai_topup_packs_admin ON public.ai_topup_packs FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

-- Running totals per paying workspace and period. Row lock = the metering mutex.
CREATE TABLE IF NOT EXISTS public.ai_cost_periods (
  billing_tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  cost_micro_usd bigint NOT NULL DEFAULT 0,
  actions_used integer NOT NULL DEFAULT 0,
  economy_since timestamptz,
  budget_exhausted_at timestamptz,
  quota_exhausted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (billing_tenant_id, period_start)
);

CREATE TABLE IF NOT EXISTS public.ai_topup_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  payment_id uuid UNIQUE REFERENCES public.subscription_payments(id),   -- NULL for a bonus
  source text NOT NULL DEFAULT 'payment',
  idempotency_key text UNIQUE,
  expires_at timestamptz,
  actions_total integer NOT NULL CHECK (actions_total > 0),
  actions_used integer NOT NULL DEFAULT 0,
  budget_micro_usd bigint NOT NULL,   -- 0 for a bonus: it adds actions, never cost budget
  cost_micro_usd bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_topup_purchases_tenant ON public.ai_topup_purchases (tenant_id, created_at);

-- One row per authorized request (attempt 1..n). Deleted when settled.
CREATE TABLE IF NOT EXISTS public.ai_reservations (
  request_id text NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  billing_tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  topup_id uuid REFERENCES public.ai_topup_purchases(id) ON DELETE CASCADE,         -- pays the cost
  counts_action boolean NOT NULL DEFAULT false,
  action_topup_id uuid REFERENCES public.ai_topup_purchases(id) ON DELETE CASCADE,  -- gives the action
  amount_micro_usd bigint NOT NULL CHECK (amount_micro_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  PRIMARY KEY (request_id, attempt)
);
CREATE INDEX IF NOT EXISTS ai_reservations_root ON public.ai_reservations (billing_tenant_id, period_start);

-- Immutable ledger of every billed model call.
CREATE TABLE IF NOT EXISTS public.ai_usage_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL,
  attempt integer NOT NULL,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  billing_tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  topup_id uuid REFERENCES public.ai_topup_purchases(id) ON DELETE SET NULL,
  task text NOT NULL,
  agent text,
  tier text NOT NULL CHECK (tier IN ('fast', 'flagship')),
  provider text NOT NULL,
  model text NOT NULL,
  input_tokens bigint NOT NULL CHECK (input_tokens >= 0),
  cached_input_tokens bigint NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
  output_tokens bigint NOT NULL CHECK (output_tokens >= 0),
  cost_micro_usd bigint NOT NULL CHECK (cost_micro_usd >= 0),
  estimated boolean NOT NULL DEFAULT false,
  latency_ms integer,
  status text NOT NULL CHECK (status IN ('ok', 'error', 'invalid_output', 'refused')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, attempt)
);
CREATE INDEX IF NOT EXISTS ai_usage_events_tenant ON public.ai_usage_events (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_usage_events_root ON public.ai_usage_events (billing_tenant_id, period_start);

-- Actions that are not model calls: an approved agent proposal. The key prevents double charges.
CREATE TABLE IF NOT EXISTS public.ai_action_charges (
  idempotency_key text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  billing_tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  topup_id uuid REFERENCES public.ai_topup_purchases(id) ON DELETE SET NULL,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Internal alerts for the platform owner (margin, unclear charges).
CREATE TABLE IF NOT EXISTS public.billing_alerts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  kind text NOT NULL,
  dedup_key text NOT NULL UNIQUE,
  details jsonb NOT NULL DEFAULT '{}',
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Cost figures reveal the platform margin, so only super admins read them.
DO $$
DECLARE _t text;
BEGIN
  FOREACH _t IN ARRAY ARRAY['ai_cost_periods','ai_topup_purchases','ai_reservations','ai_usage_events',
    'ai_action_charges','billing_alerts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', _t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', _t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', _t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', _t || '_super_read', _t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.is_super_admin())',
                   _t || '_super_read', _t);
  END LOOP;
END $$;

-- Limits of the paying subscription. Trial has its own quota and budget.
CREATE OR REPLACE FUNCTION public.ai_limits(_s public.tenant_subscriptions,
  OUT actions integer, OUT budget_micro bigint, OUT economy_micro bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _p public.plans;
  _pol public.plan_ai_policy;
BEGIN
  SELECT * INTO _p FROM public.plans WHERE id = _s.plan_id;
  SELECT * INTO _pol FROM public.plan_ai_policy WHERE plan_id = _s.plan_id;
  IF _s.status = 'trial' THEN
    actions := _p.trial_ai_actions;
    budget_micro := coalesce(_pol.trial_budget_micro_usd, 0);
  ELSE
    actions := _p.ai_actions_per_month;
    budget_micro := coalesce(
      _pol.fixed_budget_micro_usd, _p.price_cents_monthly::bigint * coalesce(_pol.cost_share_bps, 2500));
  END IF;
  -- Per-brand overrides win in every status.
  actions := coalesce((_s.overrides ->> 'ai_actions_per_month')::integer, actions);
  budget_micro := coalesce((_s.overrides ->> 'ai_budget_micro_usd')::bigint, budget_micro);
  economy_micro := CASE WHEN coalesce(_pol.cost_share_bps, 2500) = 0 THEN 0
    ELSE budget_micro * coalesce(_pol.economy_share_bps, 2000) / coalesce(_pol.cost_share_bps, 2500) END;
END $$;

CREATE OR REPLACE FUNCTION public.billing_notify_owner(
  _tenant_id uuid, _kind text, _severity text, _title text, _body text, _dedup text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.owner_notifications
              WHERE tenant_id = _tenant_id AND kind = _kind AND metadata ->> 'dedup' = _dedup) THEN
    RETURN;
  END IF;
  INSERT INTO public.owner_notifications (tenant_id, kind, severity, title, body, link, metadata)
  VALUES (_tenant_id, _kind, _severity, _title, _body, '/brand/billing', jsonb_build_object('dedup', _dedup));
END $$;

/*
 * Where the next AI action comes from: the plan, else the bonus or top-up that ends first.
 * Actions of calls still in flight count as used. The caller holds the period row lock.
 */
CREATE OR REPLACE FUNCTION public.ai_action_source(
  _root uuid, _period public.ai_cost_periods, _limit integer, OUT available boolean, OUT topup_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE _held integer;
BEGIN
  SELECT count(DISTINCT r.request_id) INTO _held FROM public.ai_reservations r
   WHERE r.billing_tenant_id = _root AND r.period_start = _period.period_start
     AND r.counts_action AND r.action_topup_id IS NULL AND r.expires_at > now()
     AND NOT EXISTS (SELECT 1 FROM public.ai_usage_events e WHERE e.request_id = r.request_id AND e.status = 'ok');
  available := _period.actions_used + _held < _limit;
  IF available THEN RETURN; END IF;

  SELECT p.id INTO topup_id FROM public.ai_topup_purchases p
   WHERE p.tenant_id = _root AND (p.expires_at IS NULL OR p.expires_at > now())
     AND p.actions_used + (
       SELECT count(DISTINCT r.request_id) FROM public.ai_reservations r
        WHERE r.action_topup_id = p.id AND r.expires_at > now()
          AND NOT EXISTS (SELECT 1 FROM public.ai_usage_events e WHERE e.request_id = r.request_id AND e.status = 'ok')
     ) < p.actions_total
   ORDER BY p.expires_at NULLS LAST, p.created_at, p.id LIMIT 1;
  available := topup_id IS NOT NULL;
END $$;

-- Mark the quota as used up and tell the owner, unless calls in flight are the only cause.
CREATE OR REPLACE FUNCTION public.ai_quota_refusal(_root uuid, _period public.ai_cost_periods, _limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF _period.actions_used < _limit THEN RETURN jsonb_build_object('allowed', false, 'reason', 'busy'); END IF;
  UPDATE public.ai_cost_periods SET quota_exhausted_at = coalesce(quota_exhausted_at, now())
   WHERE billing_tenant_id = _root AND period_start = _period.period_start;
  PERFORM public.billing_notify_owner(_root, 'ai_quota_exhausted', 'warning', 'AI-дії тарифу використано',
    'Докупіть пакет AI-дій або перейдіть на вищий тариф.', _period.period_start::text);
  RETURN jsonb_build_object('allowed', false, 'reason', 'action_quota_exceeded');
END $$;

-- Count one action and warn the owner at 80 %.
CREATE OR REPLACE FUNCTION public.ai_count_action(_root uuid, _start timestamptz, _topup_id uuid, _limit integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _used integer;
BEGIN
  IF _topup_id IS NOT NULL THEN
    UPDATE public.ai_topup_purchases SET actions_used = actions_used + 1 WHERE id = _topup_id;
    RETURN;
  END IF;
  UPDATE public.ai_cost_periods SET actions_used = actions_used + 1, updated_at = now()
   WHERE billing_tenant_id = _root AND period_start = _start RETURNING actions_used INTO _used;
  IF _used = ceil(_limit * 0.8) THEN
    PERFORM public.billing_notify_owner(_root, 'ai_quota_80', 'info', 'Використано 80% AI-дій',
      format('Використано %s з %s AI-дій цього періоду.', _used, _limit), _start::text);
  END IF;
END $$;

-- Locks and returns the current period row of a paying workspace.
CREATE OR REPLACE FUNCTION public.ai_lock_period(_root uuid, _start timestamptz)
RETURNS public.ai_cost_periods LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _period public.ai_cost_periods;
BEGIN
  INSERT INTO public.ai_cost_periods (billing_tenant_id, period_start) VALUES (_root, _start) ON CONFLICT DO NOTHING;
  SELECT * INTO _period FROM public.ai_cost_periods
   WHERE billing_tenant_id = _root AND period_start = _start FOR UPDATE;
  RETURN _period;
END $$;

/*
 * Reserve worst-case cost before a model call.
 *
 * AI action = something the owner asked for: a successful interactive request, or an
 * approved proposal (consume_ai_action). Background analysis uses no actions; its cost
 * is limited by the budget alone.
 *
 * Returns {allowed, tier, reason}. tier = 'fast' may be a downgrade:
 *  - background flagship work past the economy threshold, or paid from a top-up;
 *  - any flagship call that no longer fits the budget while the fast one does.
 */
CREATE OR REPLACE FUNCTION public.ai_authorize(
  _request_id text, _attempt integer, _tenant_id uuid, _agent text, _tier text, _background boolean,
  _estimate_fast bigint, _estimate_flagship bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _root uuid := public.billing_root(_tenant_id);
  _s public.tenant_subscriptions;
  _lim record;
  _period public.ai_cost_periods;
  _allowed_agents text[];
  _held bigint;
  _action boolean;
  _source record;
  _action_topup uuid;
  _use text := _tier;
  _need bigint;
  _pack record;
  _pack_id uuid;
BEGIN
  IF _tier NOT IN ('fast','flagship') OR _estimate_fast IS NULL OR _estimate_flagship IS NULL
     OR _estimate_fast < 0 OR _estimate_flagship < 0 OR _background IS NULL OR coalesce(_request_id,'') = '' THEN
    RAISE EXCEPTION 'invalid_meter_request';
  END IF;

  SELECT * INTO _s FROM public.tenant_subscriptions WHERE tenant_id = _root;
  IF NOT FOUND OR NOT public.subscription_is_live(_s) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'subscription_inactive');
  END IF;
  SELECT agents_allowed INTO _allowed_agents FROM public.plans WHERE id = _s.plan_id;
  IF _agent IS NOT NULL AND cardinality(_allowed_agents) > 0 AND NOT (_agent = ANY (_allowed_agents)) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'agent_not_in_plan');
  END IF;
  SELECT * INTO _lim FROM public.ai_limits(_s);
  IF _lim.actions = 0 THEN RETURN jsonb_build_object('allowed', false, 'reason', 'plan_without_ai'); END IF;

  -- Parallel calls of one subscription queue here, so they cannot overspend together.
  _period := public.ai_lock_period(_root, _s.current_period_start);

  IF EXISTS (SELECT 1 FROM public.ai_reservations WHERE request_id = _request_id AND attempt = _attempt)
     OR EXISTS (SELECT 1 FROM public.ai_usage_events WHERE request_id = _request_id AND attempt = _attempt) THEN
    RAISE EXCEPTION 'duplicate_meter_request';
  END IF;

  _action := NOT _background AND NOT EXISTS (
    SELECT 1 FROM public.ai_usage_events WHERE request_id = _request_id AND status = 'ok');
  IF _action THEN
    SELECT * INTO _source FROM public.ai_action_source(_root, _period, _lim.actions);
    IF NOT _source.available THEN RETURN public.ai_quota_refusal(_root, _period, _lim.actions); END IF;
    _action_topup := _source.topup_id;
  END IF;

  SELECT coalesce(sum(amount_micro_usd), 0) INTO _held FROM public.ai_reservations
   WHERE billing_tenant_id = _root AND period_start = _s.current_period_start
     AND topup_id IS NULL AND expires_at > now();

  IF _use = 'flagship' AND (
       (_background AND _period.cost_micro_usd + _held >= _lim.economy_micro)
       OR _period.cost_micro_usd + _held + _estimate_flagship > _lim.budget_micro) THEN
    _use := 'fast';
  END IF;
  _need := CASE _use WHEN 'fast' THEN _estimate_fast ELSE _estimate_flagship END;

  IF _period.cost_micro_usd + _held + _need > _lim.budget_micro THEN
    -- The plan's budget is used up: continue on the oldest paid top-up that has room.
    SELECT p.id, p.budget_micro_usd - p.cost_micro_usd - r.held AS room INTO _pack
      FROM public.ai_topup_purchases p
      CROSS JOIN LATERAL (SELECT coalesce(sum(amount_micro_usd), 0) AS held FROM public.ai_reservations
                           WHERE topup_id = p.id AND expires_at > now()) r
     WHERE p.tenant_id = _root AND p.budget_micro_usd > 0
       AND p.budget_micro_usd - p.cost_micro_usd - r.held >= _estimate_fast
     ORDER BY p.created_at, p.id LIMIT 1;

    IF _pack.id IS NULL THEN
      IF _period.cost_micro_usd + _need <= _lim.budget_micro THEN
        RETURN jsonb_build_object('allowed', false, 'reason', 'busy');   -- only calls in flight are in the way
      END IF;
      UPDATE public.ai_cost_periods SET budget_exhausted_at = coalesce(budget_exhausted_at, now())
       WHERE billing_tenant_id = _root AND period_start = _period.period_start;
      INSERT INTO public.billing_alerts (tenant_id, kind, dedup_key, details)
      VALUES (_root, 'ai_budget_exhausted', 'ai_budget_exhausted:' || _root || ':' || _period.period_start,
              jsonb_build_object('cost_micro_usd', _period.cost_micro_usd, 'budget_micro_usd', _lim.budget_micro))
      ON CONFLICT (dedup_key) DO NOTHING;
      PERFORM public.billing_notify_owner(_root, 'ai_quota_exhausted', 'warning', 'AI-обсяг тарифу використано',
        'Докупіть пакет AI-дій або перейдіть на вищий тариф.', _period.period_start::text);
      RETURN jsonb_build_object('allowed', false, 'reason', 'cost_budget_exceeded');
    END IF;

    _pack_id := _pack.id;
    _use := CASE WHEN _tier = 'flagship' AND NOT _background AND _pack.room >= _estimate_flagship
                 THEN 'flagship' ELSE 'fast' END;
    _need := CASE _use WHEN 'fast' THEN _estimate_fast ELSE _estimate_flagship END;
  END IF;

  INSERT INTO public.ai_reservations (request_id, attempt, tenant_id, billing_tenant_id, period_start,
    topup_id, counts_action, action_topup_id, amount_micro_usd)
  VALUES (_request_id, _attempt, _tenant_id, _root, _s.current_period_start, _pack_id, _action, _action_topup, _need);

  RETURN jsonb_build_object('allowed', true, 'tier', _use);
END $$;

/* Write the real cost of one call. Idempotent on (request_id, attempt). */
CREATE OR REPLACE FUNCTION public.ai_record(
  _request_id text, _attempt integer, _tenant_id uuid, _task text, _agent text, _tier text,
  _provider text, _model text, _input_tokens bigint, _cached_input_tokens bigint, _output_tokens bigint,
  _cost_micro_usd bigint, _estimated boolean, _latency_ms integer, _status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _res public.ai_reservations;
  _root uuid;
  _start timestamptz;
  _s public.tenant_subscriptions;
  _lim record;
  _period public.ai_cost_periods;
  _action boolean;
BEGIN
  -- The reservation knows which period or top-up pays, even if the period rolled since.
  -- With one reservation per request, later attempts settle against the first one.
  SELECT * INTO _res FROM public.ai_reservations
   WHERE request_id = _request_id AND attempt <= _attempt ORDER BY attempt DESC LIMIT 1;
  _root := coalesce(_res.billing_tenant_id, public.billing_root(_tenant_id));
  SELECT * INTO _s FROM public.tenant_subscriptions WHERE tenant_id = _root;
  _start := coalesce(_res.period_start, _s.current_period_start);
  PERFORM public.ai_lock_period(_root, _start);

  -- A request is one action however many attempts it takes; failures are free of charge.
  _action := coalesce(_res.counts_action, false) AND _status = 'ok' AND NOT EXISTS (
    SELECT 1 FROM public.ai_usage_events WHERE request_id = _request_id AND status = 'ok');

  INSERT INTO public.ai_usage_events
    (request_id, attempt, tenant_id, billing_tenant_id, period_start, topup_id, task, agent, tier, provider,
     model, input_tokens, cached_input_tokens, output_tokens, cost_micro_usd, estimated, latency_ms, status)
  VALUES (_request_id, _attempt, _tenant_id, _root, _start, _res.topup_id, _task, _agent, _tier, _provider,
     _model, _input_tokens, _cached_input_tokens, _output_tokens, _cost_micro_usd, _estimated, _latency_ms, _status)
  ON CONFLICT (request_id, attempt) DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;

  -- Spent money leaves the reservation, so it is not counted twice.
  UPDATE public.ai_reservations SET amount_micro_usd = greatest(0, amount_micro_usd - _cost_micro_usd)
   WHERE request_id = _res.request_id AND attempt = _res.attempt;

  SELECT * INTO _lim FROM public.ai_limits(_s);
  IF _action THEN PERFORM public.ai_count_action(_root, _start, _res.action_topup_id, _lim.actions); END IF;

  IF _res.topup_id IS NOT NULL THEN
    UPDATE public.ai_topup_purchases SET cost_micro_usd = cost_micro_usd + _cost_micro_usd WHERE id = _res.topup_id;
    RETURN;
  END IF;
  UPDATE public.ai_cost_periods SET cost_micro_usd = cost_micro_usd + _cost_micro_usd, updated_at = now()
   WHERE billing_tenant_id = _root AND period_start = _start RETURNING * INTO _period;

  IF _start = _s.current_period_start AND _period.economy_since IS NULL
     AND _lim.budget_micro > 0 AND _period.cost_micro_usd >= _lim.economy_micro THEN
    UPDATE public.ai_cost_periods SET economy_since = now() WHERE billing_tenant_id = _root AND period_start = _start;
    INSERT INTO public.billing_alerts (tenant_id, kind, dedup_key, details)
    VALUES (_root, 'ai_economy_mode', 'ai_economy_mode:' || _root || ':' || _start,
            jsonb_build_object('cost_micro_usd', _period.cost_micro_usd, 'budget_micro_usd', _lim.budget_micro))
    ON CONFLICT (dedup_key) DO NOTHING;
  END IF;
END $$;

/*
 * Charge one AI action that is not a model call, e.g. an approved proposal:
 *   consume_ai_action(tenant, 'proposal:' || proposal_id, 'proposal_approved')
 * Repeating a key charges nothing. Call it in the transaction that executes the action.
 */
CREATE OR REPLACE FUNCTION public.consume_ai_action(_tenant_id uuid, _idempotency_key text, _kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _root uuid := public.billing_root(_tenant_id);
  _s public.tenant_subscriptions;
  _lim record;
  _period public.ai_cost_periods;
  _source record;
BEGIN
  SELECT * INTO _s FROM public.tenant_subscriptions WHERE tenant_id = _root;
  IF NOT FOUND OR NOT public.subscription_is_live(_s) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'subscription_inactive');
  END IF;
  SELECT * INTO _lim FROM public.ai_limits(_s);
  IF _lim.actions = 0 THEN RETURN jsonb_build_object('allowed', false, 'reason', 'plan_without_ai'); END IF;
  _period := public.ai_lock_period(_root, _s.current_period_start);
  IF EXISTS (SELECT 1 FROM public.ai_action_charges WHERE idempotency_key = _idempotency_key) THEN
    RETURN jsonb_build_object('allowed', true, 'duplicate', true);
  END IF;
  SELECT * INTO _source FROM public.ai_action_source(_root, _period, _lim.actions);
  IF NOT _source.available THEN RETURN public.ai_quota_refusal(_root, _period, _lim.actions); END IF;
  INSERT INTO public.ai_action_charges (idempotency_key, tenant_id, billing_tenant_id, period_start, topup_id, kind)
  VALUES (_idempotency_key, _tenant_id, _root, _s.current_period_start, _source.topup_id, _kind);
  PERFORM public.ai_count_action(_root, _s.current_period_start, _source.topup_id, _lim.actions);
  RETURN jsonb_build_object('allowed', true, 'duplicate', false);
END $$;

-- Approving a proposal is an AI action. AFTER the state machine has accepted the approval,
-- in the same transaction: without a free action the approval itself is rolled back.
-- Demo workspaces have no quota and approve for free, because nothing real is executed there.
CREATE OR REPLACE FUNCTION public._agent_proposals_charge_action()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _r jsonb;
BEGIN
  IF (SELECT status::text FROM public.tenants WHERE id = NEW.tenant_id) = 'demo' THEN RETURN NEW; END IF;
  _r := public.consume_ai_action(NEW.tenant_id, 'proposal:' || NEW.id, 'proposal_approved');
  IF NOT (_r ->> 'allowed')::boolean THEN
    RAISE EXCEPTION '%', _r ->> 'reason' USING ERRCODE = 'P0001',
      HINT = 'Дії тарифу закінчились або тариф не активний. Оновіть тариф чи докупіть AI-дії в розділі «Тариф».';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_agent_proposals_charge_action ON public.agent_proposals;
CREATE TRIGGER trg_agent_proposals_charge_action
  AFTER UPDATE OF status ON public.agent_proposals
  FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status = 'APPROVED')
  EXECUTE FUNCTION public._agent_proposals_charge_action();

-- Bonus actions (referrals, goodwill). They add actions but no cost budget.
CREATE OR REPLACE FUNCTION public.grant_ai_actions(
  p_tenant_id uuid, p_actions integer, p_source text, p_idempotency_key text, p_expires_at timestamptz DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _id uuid;
BEGIN
  IF p_source = 'payment' OR coalesce(p_source, '') = '' OR coalesce(p_idempotency_key, '') = '' THEN
    RAISE EXCEPTION 'invalid_grant';
  END IF;
  INSERT INTO public.ai_topup_purchases (tenant_id, source, idempotency_key, actions_total, budget_micro_usd, expires_at)
  VALUES (public.billing_root(p_tenant_id), p_source, p_idempotency_key, p_actions, 0, p_expires_at)
  ON CONFLICT (idempotency_key) DO NOTHING RETURNING id INTO _id;
  IF _id IS NULL THEN
    SELECT id INTO _id FROM public.ai_topup_purchases WHERE idempotency_key = p_idempotency_key;
    RETURN _id;
  END IF;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, after)
  VALUES (auth.uid(), p_tenant_id, 'ai_actions_grant', _id::text, 'ai_actions_granted',
          jsonb_build_object('actions', p_actions, 'source', p_source, 'expires_at', p_expires_at));
  RETURN _id;
END $$;

-- Drop what is left of the reservation(s) of a finished request.
CREATE OR REPLACE FUNCTION public.ai_release(_request_id text, _attempt integer DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  DELETE FROM public.ai_reservations
   WHERE request_id = _request_id AND (_attempt IS NULL OR attempt = _attempt)
$$;

-- Agent runs are deterministic SQL/TS jobs. They are counted for statistics and no
-- longer charge credits: only model calls cost money, and those go through ai_authorize.
CREATE OR REPLACE FUNCTION public.count_and_charge_agent_run()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.increment_usage(NEW.tenant_id, 'ai_runs_count', 1);
  RETURN NEW;
END $$;

-- ─── 4. Payments ────────────────────────────────────────────────────────────

ALTER TABLE public.subscription_payments
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'subscription',
  ADD COLUMN IF NOT EXISTS pack_key text REFERENCES public.ai_topup_packs(key),
  ADD COLUMN IF NOT EXISTS renewal_key text,
  ADD COLUMN IF NOT EXISTS error text,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS period_start timestamptz,
  ADD COLUMN IF NOT EXISTS period_end timestamptz;
DO $$ BEGIN
  ALTER TABLE public.subscription_payments ADD CONSTRAINT spay_kind_known
    CHECK (kind IN ('subscription','topup') AND (kind = 'topup') = (pack_key IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS spay_renewal_key ON public.subscription_payments (renewal_key)
  WHERE renewal_key IS NOT NULL;

-- Saved card tokens. Nobody but the server can read this table.
CREATE TABLE IF NOT EXISTS public.billing_payment_methods (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('monobank','wayforpay','stripe')),
  token text NOT NULL,
  -- What the provider wants next to the token: Stripe customerId; WayForPay email, phone, ip.
  payer jsonb NOT NULL DEFAULT '{}',
  card_mask text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.billing_payment_methods ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.billing_payment_methods FROM anon, authenticated;

-- These two let any signed-in user activate a paid plan without paying.
DROP FUNCTION IF EXISTS public.complete_subscription_payment(text, text, text);
DROP FUNCTION IF EXISTS public.create_subscription_payment(uuid, text, text);

CREATE OR REPLACE FUNCTION public.billing_create_payment(
  _tenant_id uuid, _kind text, _item_key text, _provider text, _renewal_key text DEFAULT NULL)
RETURNS public.subscription_payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _s public.tenant_subscriptions;
  _plan public.plans;
  _pack public.ai_topup_packs;
  _usd boolean := _provider = 'stripe';
  _pay public.subscription_payments;
  _id uuid := gen_random_uuid();
BEGIN
  IF _provider NOT IN ('monobank','wayforpay','stripe') THEN RAISE EXCEPTION 'unknown_provider'; END IF;
  SELECT * INTO _s FROM public.tenant_subscriptions WHERE tenant_id = _tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'subscription_not_found'; END IF;
  IF _s.billed_via_tenant_id IS NOT NULL THEN RAISE EXCEPTION 'brand_billed_by_agency'; END IF;

  IF _kind = 'subscription' THEN
    SELECT * INTO _plan FROM public.plans
     WHERE key = _item_key AND is_active AND (is_public OR _renewal_key IS NOT NULL) AND price_cents_monthly > 0;
    IF NOT FOUND THEN RAISE EXCEPTION 'plan_not_available'; END IF;
  ELSIF _kind = 'topup' THEN
    SELECT * INTO _pack FROM public.ai_topup_packs WHERE key = _item_key AND is_active;
    IF NOT FOUND THEN RAISE EXCEPTION 'pack_not_available'; END IF;
    IF _s.status NOT IN ('active','past_due') THEN RAISE EXCEPTION 'topup_requires_paid_plan'; END IF;
    SELECT * INTO _plan FROM public.plans WHERE id = _s.plan_id;
  ELSE
    RAISE EXCEPTION 'unknown_payment_kind';
  END IF;

  INSERT INTO public.subscription_payments
    (id, tenant_id, subscription_id, plan_id, kind, pack_key, amount_cents, currency, provider,
     provider_order_id, renewal_key, status)
  VALUES (_id, _tenant_id, _s.id, _plan.id, _kind, _pack.key,
    CASE WHEN _kind = 'topup' THEN CASE WHEN _usd THEN _pack.price_cents ELSE _pack.price_uah_cents END
         ELSE CASE WHEN _usd THEN _plan.price_cents_monthly ELSE _plan.price_uah_cents_monthly END END,
    CASE WHEN _usd THEN 'USD' ELSE 'UAH' END, _provider, 'marq_' || replace(_id::text, '-', ''), _renewal_key,
    (CASE WHEN _renewal_key IS NULL THEN 'pending' ELSE 'processing' END)::public.subscription_payment_status)
  RETURNING * INTO _pay;
  IF _pay.amount_cents <= 0 THEN RAISE EXCEPTION 'price_not_configured'; END IF;
  RETURN _pay;
END $$;

/*
 * Apply a confirmed payment. The caller has already verified it with the provider;
 * amount and currency are checked again here. Safe to call many times.
 * Returns 'completed' | 'already_completed'.
 */
CREATE OR REPLACE FUNCTION public.billing_complete_payment(
  _payment_id uuid, _amount_cents integer, _currency text, _transaction_id text,
  _token text DEFAULT NULL, _payer jsonb DEFAULT NULL, _card_mask text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _pay public.subscription_payments;
  _s public.tenant_subscriptions;
  _old_price integer;
  _new_price integer;
  _start timestamptz;
  _end timestamptz;
  _credit interval := interval '0';
  _pack public.ai_topup_packs;
BEGIN
  SELECT * INTO _pay FROM public.subscription_payments WHERE id = _payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment_not_found'; END IF;
  IF _pay.status IN ('completed','refunded') THEN RETURN 'already_completed'; END IF;
  IF _pay.amount_cents <> _amount_cents OR _pay.currency <> upper(_currency) THEN
    INSERT INTO public.billing_alerts (tenant_id, kind, dedup_key, details)
    VALUES (_pay.tenant_id, 'payment_amount_mismatch', 'payment_amount_mismatch:' || _pay.id,
            jsonb_build_object('payment_id', _pay.id, 'got_cents', _amount_cents, 'got_currency', _currency))
    ON CONFLICT (dedup_key) DO NOTHING;
    RETURN 'amount_mismatch';
  END IF;

  SELECT * INTO _s FROM public.tenant_subscriptions WHERE id = _pay.subscription_id FOR UPDATE;

  IF _pay.kind = 'topup' THEN
    SELECT * INTO _pack FROM public.ai_topup_packs WHERE key = _pay.pack_key;
    INSERT INTO public.ai_topup_purchases (tenant_id, payment_id, actions_total, budget_micro_usd)
    VALUES (_pay.tenant_id, _pay.id, _pack.ai_actions, _pack.price_cents::bigint * coalesce(
      (SELECT cost_share_bps FROM public.plan_ai_policy WHERE plan_id = _pay.plan_id), 2500));
  ELSE
    SELECT price_cents_monthly INTO _new_price FROM public.plans WHERE id = _pay.plan_id;
    IF _pay.renewal_key IS NOT NULL AND _s.status IN ('active','past_due') THEN
      _start := _s.current_period_end;           -- renewal continues the paid period
    ELSE
      _start := now();
      IF _s.status = 'active' AND _s.billing_mode = 'auto' AND _s.current_period_end > now() THEN
        -- Plan change mid-period: unused paid time is converted at the price ratio.
        SELECT price_cents_monthly INTO _old_price FROM public.plans WHERE id = _s.plan_id;
        _credit := (_s.current_period_end - now()) * (_old_price::double precision / _new_price);
      END IF;
    END IF;
    _end := _start + interval '1 month' + _credit;

    UPDATE public.tenant_subscriptions SET
      plan_id = _pay.plan_id, pending_plan_id = NULL, status = 'active', billing_mode = 'auto',
      current_period_start = _start, current_period_end = _end, next_charge_at = _end,
      charge_attempts = 0, grace_until = NULL, cancel_at_period_end = false
    WHERE id = _s.id;

    IF _s.plan_id <> _pay.plan_id THEN
      INSERT INTO public.plan_change_log (tenant_id, from_plan_id, to_plan_id, reason)
      VALUES (_pay.tenant_id, _s.plan_id, _pay.plan_id, 'payment ' || _pay.id);
    END IF;
  END IF;

  IF _token IS NOT NULL THEN
    INSERT INTO public.billing_payment_methods (tenant_id, provider, token, payer, card_mask)
    VALUES (_pay.tenant_id, _pay.provider, _token, coalesce(_payer, '{}'), _card_mask)
    ON CONFLICT (tenant_id) DO UPDATE SET provider = excluded.provider, token = excluded.token,
      payer = excluded.payer, card_mask = excluded.card_mask, updated_at = now();
  END IF;

  UPDATE public.subscription_payments SET status = 'completed', error = NULL, paid_at = now(),
    provider_transaction_id = coalesce(_transaction_id, provider_transaction_id),
    period_start = _start, period_end = _end
  WHERE id = _pay.id;

  INSERT INTO public.audit_log (tenant_id, entity_type, entity_id, action, before, after)
  VALUES (_pay.tenant_id, 'billing_payment', _pay.id::text, 'payment_completed',
    jsonb_build_object('plan_id', _s.plan_id, 'status', _s.status, 'period_end', _s.current_period_end),
    jsonb_build_object('kind', _pay.kind, 'provider', _pay.provider, 'amount_cents', _pay.amount_cents,
      'currency', _pay.currency, 'plan_id', _pay.plan_id, 'pack', _pay.pack_key, 'period_end', _end));
  RETURN 'completed';
END $$;

-- A declined payment. Failed renewals are retried on day 1, 3 and 5; access lasts 7 days.
CREATE OR REPLACE FUNCTION public.billing_fail_payment(_payment_id uuid, _error text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _pay public.subscription_payments;
BEGIN
  UPDATE public.subscription_payments SET status = 'failed', error = left(_error, 500)
   WHERE id = _payment_id AND status IN ('pending','processing') RETURNING * INTO _pay;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.audit_log (tenant_id, entity_type, entity_id, action, after)
  VALUES (_pay.tenant_id, 'billing_payment', _pay.id::text, 'payment_failed',
          jsonb_build_object('error', left(_error, 500), 'renewal', _pay.renewal_key IS NOT NULL));
  IF _pay.renewal_key IS NULL THEN RETURN; END IF;

  UPDATE public.tenant_subscriptions SET
    status = 'past_due',
    grace_until = coalesce(grace_until, current_period_end + interval '7 days'),
    next_charge_at = CASE charge_attempts WHEN 1 THEN now() + interval '1 day'
                                          WHEN 2 THEN now() + interval '2 days'
                                          WHEN 3 THEN now() + interval '2 days' END
  WHERE id = _pay.subscription_id AND status IN ('active','past_due');
  PERFORM public.billing_notify_owner(_pay.tenant_id, 'payment_failed', 'critical',
    'Не вдалося списати оплату за тариф',
    'Оновіть картку на сторінці тарифу, щоб не втратити доступ до AI.', _pay.id::text);
END $$;

/*
 * A full refund or reversal reported by the provider. Status becomes 'refunded'. If the
 * payment covers the running period, access ends; an unused top-up is withdrawn.
 */
CREATE OR REPLACE FUNCTION public.billing_refund_payment(_payment_id uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _pay public.subscription_payments;
BEGIN
  UPDATE public.subscription_payments SET status = 'refunded', error = left(_reason, 500)
   WHERE id = _payment_id AND status = 'completed' RETURNING * INTO _pay;
  IF NOT FOUND THEN RETURN; END IF;
  IF _pay.kind = 'topup' THEN
    UPDATE public.ai_topup_purchases SET expires_at = now(), budget_micro_usd = cost_micro_usd WHERE payment_id = _pay.id;
  ELSE
    UPDATE public.tenant_subscriptions SET status = 'expired', next_charge_at = NULL
     WHERE id = _pay.subscription_id AND current_period_start = _pay.period_start AND status IN ('active','past_due');
  END IF;
  INSERT INTO public.audit_log (tenant_id, entity_type, entity_id, action, after)
  VALUES (_pay.tenant_id, 'billing_payment', _pay.id::text, 'payment_refunded', jsonb_build_object('reason', _reason));
  INSERT INTO public.billing_alerts (tenant_id, kind, dedup_key, details)
  VALUES (_pay.tenant_id, 'payment_refunded', 'payment_refunded:' || _pay.id, jsonb_build_object('payment_id', _pay.id))
  ON CONFLICT (dedup_key) DO NOTHING;
END $$;

/*
 * Take due renewals for charging. Each gets a payment in status 'processing' with a
 * unique renewal_key, so one period cannot be charged twice by overlapping runs.
 */
CREATE OR REPLACE FUNCTION public.billing_claim_renewals(_limit integer DEFAULT 20)
RETURNS TABLE (payment_id uuid, tenant_id uuid, provider text, provider_order_id text, amount_cents integer,
  currency text, plan_name text, tenant_name text, token text, payer jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  _s public.tenant_subscriptions;
  _m public.billing_payment_methods;
  _plan public.plans;
  _pay public.subscription_payments;
BEGIN
  FOR _s IN
    SELECT s.* FROM public.tenant_subscriptions s
     WHERE s.billing_mode = 'auto' AND s.status IN ('active','past_due') AND s.billed_via_tenant_id IS NULL
       AND NOT s.cancel_at_period_end AND s.next_charge_at <= now()
       AND NOT EXISTS (SELECT 1 FROM public.subscription_payments p
                        WHERE p.subscription_id = s.id AND p.status = 'processing')
     ORDER BY s.next_charge_at LIMIT _limit FOR UPDATE OF s SKIP LOCKED
  LOOP
    SELECT * INTO _m FROM public.billing_payment_methods m WHERE m.tenant_id = _s.tenant_id;
    IF NOT FOUND THEN
      UPDATE public.tenant_subscriptions SET status = 'past_due', next_charge_at = NULL,
        grace_until = coalesce(grace_until, current_period_end + interval '7 days') WHERE id = _s.id;
      PERFORM public.billing_notify_owner(_s.tenant_id, 'payment_failed', 'critical', 'Немає картки для оплати тарифу',
        'Оплатіть тариф на сторінці оплати, щоб не втратити доступ до AI.', _s.current_period_end::text);
      CONTINUE;
    END IF;
    SELECT * INTO _plan FROM public.plans WHERE id = coalesce(_s.pending_plan_id, _s.plan_id);
    _pay := public.billing_create_payment(_s.tenant_id, 'subscription', _plan.key, _m.provider,
      _s.id || ':' || extract(epoch FROM _s.current_period_end)::bigint || ':' || (_s.charge_attempts + 1));
    UPDATE public.tenant_subscriptions SET charge_attempts = charge_attempts + 1 WHERE id = _s.id;

    payment_id := _pay.id; tenant_id := _s.tenant_id; provider := _m.provider;
    provider_order_id := _pay.provider_order_id; amount_cents := _pay.amount_cents; currency := _pay.currency;
    plan_name := _plan.name; token := _m.token; payer := _m.payer;
    tenant_name := (SELECT t.name FROM public.tenants t WHERE t.id = _s.tenant_id);
    RETURN NEXT;
  END LOOP;
END $$;

-- Downgrade (or upgrade) from the next period; NULL plan = keep the current one.
CREATE OR REPLACE FUNCTION public.schedule_plan_change(_tenant_id uuid, _plan_key text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _plan_id uuid;
BEGIN
  IF NOT (public.is_tenant_admin(_tenant_id) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF _plan_key IS NOT NULL THEN
    SELECT id INTO _plan_id FROM public.plans
     WHERE key = _plan_key AND is_active AND is_public AND price_cents_monthly > 0;
    IF _plan_id IS NULL THEN RAISE EXCEPTION 'plan_not_available'; END IF;
  END IF;
  UPDATE public.tenant_subscriptions SET pending_plan_id = nullif(_plan_id, plan_id)
   WHERE tenant_id = _tenant_id AND billing_mode = 'auto' AND status IN ('active','past_due');
  IF NOT FOUND THEN RAISE EXCEPTION 'no_paid_subscription'; END IF;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, after)
  VALUES (auth.uid(), _tenant_id, 'subscription', _tenant_id::text, 'plan_change_scheduled',
          jsonb_build_object('plan', _plan_key));
END $$;

CREATE OR REPLACE FUNCTION public.set_subscription_cancellation(_tenant_id uuid, _cancel boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_tenant_admin(_tenant_id) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE public.tenant_subscriptions SET cancel_at_period_end = _cancel
   WHERE tenant_id = _tenant_id AND billing_mode = 'auto' AND status IN ('active','past_due');
  IF NOT FOUND THEN RAISE EXCEPTION 'no_paid_subscription'; END IF;
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, after)
  VALUES (auth.uid(), _tenant_id, 'subscription', _tenant_id::text, 'cancellation_changed',
          jsonb_build_object('cancel_at_period_end', _cancel));
END $$;

-- ─── 5. Invoices and acts ───────────────────────────────────────────────────

-- Seller details (one row). Filled in by a super admin; nothing is issued without them.
CREATE TABLE IF NOT EXISTS public.billing_seller (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  legal_name text NOT NULL CHECK (btrim(legal_name) <> ''),
  tax_id text NOT NULL CHECK (btrim(tax_id) <> ''),
  address text NOT NULL,
  iban text NOT NULL,
  bank_name text NOT NULL DEFAULT '',
  signatory text NOT NULL,
  tax_note text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.billing_seller ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS billing_seller_admin ON public.billing_seller;
CREATE POLICY billing_seller_admin ON public.billing_seller FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

CREATE TABLE IF NOT EXISTS public.billing_profiles (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  legal_name text NOT NULL CHECK (btrim(legal_name) <> ''),
  tax_id text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT 'UA' CHECK (country ~ '^[A-Z]{2}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.billing_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS billing_profiles_admin ON public.billing_profiles;
CREATE POLICY billing_profiles_admin ON public.billing_profiles FOR ALL TO authenticated
  USING (public.is_tenant_admin(tenant_id) OR public.is_super_admin())
  WITH CHECK (public.is_tenant_admin(tenant_id) OR public.is_super_admin());

CREATE SEQUENCE IF NOT EXISTS public.billing_document_seq;
CREATE TABLE IF NOT EXISTS public.billing_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  payment_id uuid NOT NULL REFERENCES public.subscription_payments(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('invoice','act')),
  issued_on date NOT NULL,
  seller jsonb NOT NULL,
  buyer jsonb NOT NULL,
  description text NOT NULL,
  amount_cents integer NOT NULL,
  currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payment_id, kind)
);
ALTER TABLE public.billing_documents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.billing_documents FROM anon, authenticated;
GRANT SELECT ON public.billing_documents TO authenticated;
DROP POLICY IF EXISTS billing_documents_read ON public.billing_documents;
CREATE POLICY billing_documents_read ON public.billing_documents FOR SELECT TO authenticated
  USING (public.is_tenant_admin(tenant_id) OR public.is_super_admin());

/*
 * Issue every missing document. An invoice follows the payment. An act (UAH payments
 * only) confirms a rendered service: at once for a top-up, at period end for a plan.
 */
CREATE OR REPLACE FUNCTION public.billing_issue_documents()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _seller jsonb;
  _r record;
  _n integer := 0;
BEGIN
  SELECT to_jsonb(s) - 'id' - 'updated_at' INTO _seller FROM public.billing_seller s;
  IF _seller IS NULL THEN RETURN 0; END IF;
  FOR _r IN
    SELECT p.id, p.tenant_id, p.amount_cents, p.currency, k.kind,
      to_jsonb(b) - 'tenant_id' - 'updated_at' AS buyer,
      (CASE WHEN k.kind = 'act' AND p.kind = 'subscription' THEN p.period_end ELSE p.paid_at END
        AT TIME ZONE 'Europe/Kyiv')::date AS issued_on,
      CASE WHEN p.kind = 'topup' THEN 'MARQ: пакет ' || k2.name
           ELSE format('MARQ: тариф %s, %s – %s', pl.name,
             to_char(p.period_start AT TIME ZONE 'Europe/Kyiv', 'DD.MM.YYYY'),
             to_char(p.period_end AT TIME ZONE 'Europe/Kyiv', 'DD.MM.YYYY')) END AS description
    FROM public.subscription_payments p
    JOIN public.billing_profiles b ON b.tenant_id = p.tenant_id
    JOIN public.plans pl ON pl.id = p.plan_id
    LEFT JOIN public.ai_topup_packs k2 ON k2.key = p.pack_key
    CROSS JOIN (VALUES ('invoice'), ('act')) k(kind)
    WHERE p.status = 'completed' AND p.paid_at IS NOT NULL
      AND (k.kind = 'invoice' OR (p.currency = 'UAH' AND (p.kind = 'topup' OR p.period_end <= now())))
      AND NOT EXISTS (SELECT 1 FROM public.billing_documents d WHERE d.payment_id = p.id AND d.kind = k.kind)
    ORDER BY p.paid_at, k.kind DESC
    LIMIT 500
  LOOP
    INSERT INTO public.billing_documents
      (number, tenant_id, payment_id, kind, issued_on, seller, buyer, description, amount_cents, currency)
    VALUES (format('MQ-%s-%s', to_char(_r.issued_on, 'YYYY'), lpad(nextval('public.billing_document_seq')::text, 6, '0')),
      _r.tenant_id, _r.id, _r.kind, _r.issued_on, _seller, _r.buyer, _r.description, _r.amount_cents, _r.currency)
    ON CONFLICT (payment_id, kind) DO NOTHING;
    _n := _n + 1;
  END LOOP;
  RETURN _n;
END $$;

-- ─── 6. Lifecycle (hourly, in the database, no HTTP needed) ─────────────────

CREATE OR REPLACE FUNCTION public.billing_lifecycle_tick()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _r record;
  _expired integer := 0;
  _rolled integer;
BEGIN
  FOR _r IN
    UPDATE public.tenant_subscriptions s SET status = 'expired', next_charge_at = NULL
    FROM public.tenant_subscriptions o
    WHERE o.id = s.id AND (
      (s.status = 'trial' AND s.trial_ends_at <= now())
      OR (s.status = 'past_due' AND s.grace_until <= now())
      OR (s.status IN ('active','past_due') AND s.billing_mode = 'auto'
          AND s.cancel_at_period_end AND s.current_period_end <= now())
    )
    -- A charge whose outcome is unknown may still turn out to be paid.
    AND NOT EXISTS (SELECT 1 FROM public.subscription_payments p
                     WHERE p.subscription_id = s.id AND p.status = 'processing')
    RETURNING s.tenant_id, o.status AS old_status
  LOOP
    _expired := _expired + 1;
    INSERT INTO public.audit_log (tenant_id, entity_type, entity_id, action, before, after)
    VALUES (_r.tenant_id, 'subscription', _r.tenant_id::text, 'subscription_expired',
            jsonb_build_object('status', _r.old_status), jsonb_build_object('status', 'expired'));
    PERFORM public.billing_notify_owner(_r.tenant_id, 'subscription_expired', 'critical',
      CASE WHEN _r.old_status = 'trial' THEN 'Пробний період завершився' ELSE 'Підписку зупинено' END,
      'Оберіть тариф, щоб AI-агенти знову працювали. Дані та замовлення збережено.', now()::date::text);
  END LOOP;

  FOR _r IN SELECT tenant_id, trial_ends_at FROM public.tenant_subscriptions
             WHERE status = 'trial' AND trial_ends_at BETWEEN now() AND now() + interval '3 days' LOOP
    PERFORM public.billing_notify_owner(_r.tenant_id, 'trial_ending', 'warning', 'Пробний період скоро завершиться',
      'Доступ до AI діє до ' || to_char(_r.trial_ends_at AT TIME ZONE 'Europe/Kyiv', 'DD.MM.YYYY HH24:MI') || '.',
      _r.trial_ends_at::text);
  END LOOP;

  -- Subscriptions without automatic charges get a fresh monthly allowance.
  UPDATE public.tenant_subscriptions s SET
    current_period_start = n.start, current_period_end = n.start + interval '1 month'
  FROM (SELECT id, (SELECT max(g) FROM generate_series(current_period_start, now(), interval '1 month') g) AS start
          FROM public.tenant_subscriptions
         WHERE status = 'active' AND billing_mode = 'manual' AND current_period_end <= now()) n
  WHERE n.id = s.id AND n.start > s.current_period_start;
  GET DIAGNOSTICS _rolled = ROW_COUNT;

  DELETE FROM public.ai_reservations WHERE expires_at < now() - interval '1 day';
  UPDATE public.subscription_payments SET status = 'failed', error = 'checkout_abandoned'
   WHERE status = 'pending' AND created_at < now() - interval '3 days';

  RETURN jsonb_build_object('expired', _expired, 'rolled', _rolled, 'documents', public.billing_issue_documents());
END $$;

SELECT cron.schedule('billing-lifecycle-hourly', '3 * * * *', $$SELECT public.billing_lifecycle_tick();$$);
-- The secret stays in Vault (marq_cron_secret, same as the integration health monitor):
-- the text of a cron job is readable by every database user with access to the cron schema.
CREATE OR REPLACE FUNCTION public.trigger_billing_renewals()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _secret text;
BEGIN
  SELECT decrypted_secret INTO _secret FROM vault.decrypted_secrets WHERE name = 'marq_cron_secret' LIMIT 1;
  IF _secret IS NULL THEN RAISE EXCEPTION 'vault secret marq_cron_secret is not set'; END IF;
  PERFORM net.http_post(
    url := 'https://e-marq.lovable.app/hooks/billing/renew',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || _secret),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
END $$;
SELECT cron.schedule('billing-renewals-hourly', '13 * * * *', $$SELECT public.trigger_billing_renewals();$$);

-- ─── 7. Owner-facing summary ────────────────────────────────────────────────
-- Same shape as before plus 'ai', 'billing' and 'subscription' fields. No cost figures.

CREATE OR REPLACE FUNCTION public.get_tenant_plan_summary(_tenant_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _root uuid := public.billing_root(_tenant_id);
  _plan public.plans;
  _sub public.tenant_subscriptions;
  _own public.tenant_subscriptions;
  _bal public.tenant_balances;
  _lim record;
  _period public.ai_cost_periods;
  _active_customers bigint;
  _packs_left bigint;
  _pack_budget boolean;
BEGIN
  IF NOT (public.is_super_admin() OR public.is_tenant_member(_tenant_id)) THEN RETURN NULL; END IF;
  SELECT * INTO _own FROM public.tenant_subscriptions WHERE tenant_id = _tenant_id;
  SELECT * INTO _sub FROM public.tenant_subscriptions WHERE tenant_id = _root;
  IF _sub.id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO _plan FROM public.plans WHERE id = _sub.plan_id;
  SELECT * INTO _bal FROM public.tenant_balances WHERE tenant_id = _tenant_id;
  SELECT * INTO _lim FROM public.ai_limits(_sub);
  SELECT * INTO _period FROM public.ai_cost_periods
   WHERE billing_tenant_id = _root AND period_start = _sub.current_period_start;
  SELECT count(*) INTO _active_customers FROM public.customers
   WHERE tenant_id = _tenant_id AND last_order_at >= now() - interval '365 days';
  SELECT coalesce(sum(greatest(actions_total - actions_used, 0)), 0), coalesce(bool_or(cost_micro_usd < budget_micro_usd), false)
    INTO _packs_left, _pack_budget FROM public.ai_topup_purchases
   WHERE tenant_id = _root AND (expires_at IS NULL OR expires_at > now());

  RETURN jsonb_build_object(
    'plan', jsonb_build_object('id', _plan.id, 'key', _plan.key, 'name', _plan.name,
      'price_cents_monthly', _plan.price_cents_monthly, 'price_uah_cents_monthly', _plan.price_uah_cents_monthly,
      'currency', _plan.currency, 'features_enabled', _plan.features_enabled, 'agents_allowed', _plan.agents_allowed),
    'subscription', jsonb_build_object('status', _sub.status, 'is_live', public.subscription_is_live(_sub),
      'trial_ends_at', _sub.trial_ends_at, 'grace_until', _sub.grace_until,
      'current_period_start', _sub.current_period_start, 'current_period_end', _sub.current_period_end,
      'billing_mode', _sub.billing_mode, 'cancel_at_period_end', _sub.cancel_at_period_end,
      'pending_plan_key', (SELECT key FROM public.plans WHERE id = _sub.pending_plan_id),
      'billed_via_tenant_id', _own.billed_via_tenant_id,
      'can_start_trial', _plan.key = 'free' AND _own.billed_via_tenant_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM public.tenant_subscriptions s JOIN public.tenants t ON t.id = s.tenant_id
         WHERE s.trial_started_at IS NOT NULL
           AND t.owner_user_id = (SELECT owner_user_id FROM public.tenants WHERE id = _tenant_id)),
      'overrides', _sub.overrides),
    'ai', jsonb_build_object('actions_used', coalesce(_period.actions_used, 0), 'actions_limit', _lim.actions,
      'topup_actions_left', _packs_left,
      'paused', (_period.quota_exhausted_at IS NOT NULL AND _packs_left = 0)
        OR (_period.budget_exhausted_at IS NOT NULL AND NOT _pack_budget)),
    'card', (SELECT jsonb_build_object('provider', provider, 'mask', card_mask)
               FROM public.billing_payment_methods WHERE tenant_id = _root
                AND (_root = _tenant_id AND public.is_tenant_admin(_tenant_id) OR public.is_super_admin())),
    'balances', jsonb_build_object(
      'ai_credits_balance', coalesce(_bal.ai_credits_balance, 0),
      'ai_credits_granted_this_period', coalesce(_bal.ai_credits_granted_this_period, 0),
      'ai_credits_consumed_this_period', coalesce(_bal.ai_credits_consumed_this_period, 0),
      'money_balance_cents', coalesce(_bal.money_balance_cents, 0),
      'currency', coalesce(_bal.currency, _plan.currency)),
    'limits', jsonb_build_object(
      'max_products', public.get_effective_limit(_tenant_id, 'max_products'),
      'max_orders_per_month', public.get_effective_limit(_tenant_id, 'max_orders_per_month'),
      'max_customers', public.get_effective_limit(_tenant_id, 'max_customers'),
      'max_active_customers', _plan.max_active_customers,
      'max_ai_runs_per_month', public.get_effective_limit(_tenant_id, 'max_ai_runs_per_month'),
      'max_outbound_messages_per_month', public.get_effective_limit(_tenant_id, 'max_outbound_messages_per_month'),
      'max_storage_mb', public.get_effective_limit(_tenant_id, 'max_storage_mb'),
      'max_team_members', public.get_effective_limit(_tenant_id, 'max_team_members')),
    'usage', jsonb_build_object(
      'products_count', public.get_current_usage(_tenant_id, 'products_count'),
      'orders_count', public.get_current_usage(_tenant_id, 'orders_count'),
      'customers_count', public.get_current_usage(_tenant_id, 'customers_count'),
      'active_customers_count', _active_customers,
      'ai_runs_count', public.get_current_usage(_tenant_id, 'ai_runs_count'),
      'outbound_messages_count', public.get_current_usage(_tenant_id, 'outbound_messages_count')));
END $$;

-- Model spend of the current period in USD. NULL for everyone but MARQ's own staff and
-- the server: next to the plan price it would show a shop owner the platform margin.
CREATE OR REPLACE FUNCTION public.workspace_llm_cost_usd(_tenant_id uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN public.is_super_admin() OR auth.role() = 'service_role' THEN coalesce((
    SELECT sum(e.cost_micro_usd) FROM public.ai_usage_events e
      JOIN public.tenant_subscriptions s ON s.tenant_id = public.billing_root(_tenant_id)
     WHERE e.tenant_id = _tenant_id AND e.period_start = s.current_period_start), 0) / 1000000.0 END
$$;
CREATE OR REPLACE VIEW public.workspaces WITH (security_invoker = true) AS
  SELECT id, slug, name, status, owner_user_id, created_at, updated_at,
         public.workspace_llm_cost_usd(id) AS internal_llm_cost_usd
    FROM public.tenants;

-- ─── 8. Privileges ──────────────────────────────────────────────────────────
-- Functions are executable by everyone unless revoked. add_balance and
-- consume_ai_credits were open too: anyone could grant credits to any brand.

-- Any member could mark a manual top-up request as paid. Confirming money is MARQ's job.
DROP POLICY IF EXISTS "topup_requests update by member" ON public.topup_requests;
DROP POLICY IF EXISTS "topup_requests update by admin" ON public.topup_requests;
CREATE POLICY "topup_requests update by admin" ON public.topup_requests FOR UPDATE TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());
DROP POLICY IF EXISTS "topup_requests insert" ON public.topup_requests;
CREATE POLICY "topup_requests insert" ON public.topup_requests FOR INSERT TO authenticated
  WITH CHECK (public.is_super_admin() OR (public.is_tenant_member(tenant_id) AND status = 'new' AND handled_by IS NULL));

DO $$
DECLARE _f regprocedure;
BEGIN
  FOR _f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
    'ai_authorize','ai_record','ai_release','ai_limits','billing_root','billing_notify_owner',
    'billing_create_payment','billing_complete_payment','billing_fail_payment','billing_refund_payment',
    'billing_claim_renewals','ai_action_source','ai_quota_refusal','ai_count_action','ai_lock_period',
    'consume_ai_action','grant_ai_actions','_agent_proposals_charge_action','trigger_billing_renewals',
    'billing_issue_documents','billing_lifecycle_tick','add_balance','consume_ai_credits','increment_usage',
    'owner_topup_ai_credits') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', _f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', _f);
  END LOOP;
  FOR _f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
    'workspace_llm_cost_usd','start_trial','set_brand_payer','schedule_plan_change','set_subscription_cancellation') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', _f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', _f);
  END LOOP;
END $$;
