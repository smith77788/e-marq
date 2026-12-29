-- One-click demo workspaces ("Подивитись на реальному прикладі магазину").
--
-- The demo is a real tenant with real rows, served by the same code as any other.
-- What makes it a sandbox is enforced here, in the database:
--   1. status 'demo' is set at creation and can never change, in either direction;
--   2. rows that lead to an outside service can't be written for a demo tenant;
--   3. an anonymous visitor can own a demo tenant and nothing else.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS is_demo boolean GENERATED ALWAYS AS (status = 'demo') STORED;

COMMENT ON COLUMN public.tenants.is_demo IS
  'Sandbox workspace with generated data. Derived from status, so it cannot be edited.';

CREATE UNIQUE INDEX IF NOT EXISTS tenants_one_demo_per_owner
  ON public.tenants (owner_user_id) WHERE status = 'demo';

-- ---------------------------------------------------------------------------
-- 1 and 3. Who may create a demo tenant, and what an anonymous user may create
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_demo_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER -- reads auth.users
SET search_path TO 'public'
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.status = 'demo') IS DISTINCT FROM (NEW.status = 'demo') THEN
      RAISE EXCEPTION 'demo_status_immutable';
    END IF;
    IF OLD.status = 'demo' AND NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id THEN
      RAISE EXCEPTION 'demo_owner_immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'demo' THEN
    IF coalesce(auth.role(), '') IN ('authenticated', 'anon') THEN
      RAISE EXCEPTION 'demo_requires_seed_function';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM auth.users u WHERE u.id = NEW.owner_user_id AND u.is_anonymous
  ) THEN
    RAISE EXCEPTION 'signup_required' USING HINT = 'Anonymous users can only use the demo workspace';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_demo_tenant ON public.tenants;
CREATE TRIGGER trg_guard_demo_tenant
  BEFORE INSERT OR UPDATE OF status, owner_user_id ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.guard_demo_tenant();

-- The onboarding agent is an outside HTTP call and may spend AI budget.
DROP TRIGGER IF EXISTS on_tenant_created_run_onboarding ON public.tenants;
CREATE TRIGGER on_tenant_created_run_onboarding
  AFTER INSERT ON public.tenants
  FOR EACH ROW WHEN (NEW.status <> 'demo')
  EXECUTE FUNCTION public.trigger_onboarding_agent();

-- ---------------------------------------------------------------------------
-- 2. Nothing that reaches an outside service can be stored for a demo tenant
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_demo_tenant(_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (SELECT 1 FROM public.tenants WHERE id = _tenant_id AND status = 'demo');
$$;

CREATE OR REPLACE FUNCTION public.forbid_in_demo_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF public.is_demo_tenant(NEW.tenant_id) THEN
    RAISE EXCEPTION 'demo_workspace_isolated'
      USING HINT = format('%s is not available in a demo workspace', TG_TABLE_NAME);
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenant_integrations', 'tenant_api_keys', 'tenant_domains', 'tenant_invitations',
    'telegram_chat_routing', 'telegram_owner_pairings', 'owner_telegram_outbox',
    'tg_user_sessions', 'tg_user_actions',
    'email_campaigns', 'email_sends', 'outreach_actions',
    'payment_intents', 'subscription_payments', 'topup_requests'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_forbid_in_demo ON public.%I', t);
    EXECUTE format(
      'CREATE TRIGGER trg_forbid_in_demo BEFORE INSERT ON public.%I '
      'FOR EACH ROW EXECUTE FUNCTION public.forbid_in_demo_tenant()', t);
  END LOOP;
END;
$$;

-- outbound_messages is both the send queue and the history that charts read. In a
-- demo tenant a message that is ready to send becomes 'simulated', a status that
-- no sender picks up; the owner still sees who would have got what.
CREATE OR REPLACE FUNCTION public.simulate_demo_outbound()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF public.is_demo_tenant(NEW.tenant_id) THEN
    NEW.status := 'simulated';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_simulate_demo_outbound ON public.outbound_messages;
CREATE TRIGGER trg_simulate_demo_outbound
  BEFORE INSERT OR UPDATE OF status ON public.outbound_messages
  FOR EACH ROW WHEN (NEW.status IN ('pending', 'queued', 'approved', 'sending'))
  EXECUTE FUNCTION public.simulate_demo_outbound();

DROP TRIGGER IF EXISTS trg_forbid_in_demo ON public.tenant_configs;
CREATE TRIGGER trg_forbid_in_demo
  BEFORE INSERT OR UPDATE OF owner_telegram_chat_id ON public.tenant_configs
  FOR EACH ROW WHEN (NEW.owner_telegram_chat_id IS NOT NULL AND NEW.owner_telegram_chat_id <> '')
  EXECUTE FUNCTION public.forbid_in_demo_tenant();

-- ---------------------------------------------------------------------------
-- Seeding: one transaction, so a visitor never sees a half-filled workspace
-- ---------------------------------------------------------------------------
-- The dataset comes from src/lib/demo/dataset.ts, which owns the ids, so rows
-- can refer to each other without lookups.
CREATE OR REPLACE FUNCTION public.seed_demo_workspace(_user_id uuid, _dataset jsonb, _reset boolean DEFAULT false)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _tenant_id uuid;
BEGIN
  -- Two clicks at once must not race on the one-demo-per-owner index.
  PERFORM pg_advisory_xact_lock(hashtextextended('demo:' || _user_id::text, 0));

  SELECT id INTO _tenant_id FROM public.tenants WHERE owner_user_id = _user_id AND status = 'demo';
  IF _tenant_id IS NOT NULL THEN
    IF NOT _reset THEN RETURN _tenant_id; END IF;
    DELETE FROM public.tenants WHERE id = _tenant_id AND status = 'demo';
  END IF;

  INSERT INTO public.tenants (name, slug, owner_user_id, status)
  VALUES (
    _dataset->>'brandName',
    'demo-' || replace(gen_random_uuid()::text, '-', ''),
    _user_id,
    'demo'
  )
  RETURNING id INTO _tenant_id;

  -- The generated history is larger than the Free plan allows; AI spend stays at zero.
  UPDATE public.tenant_subscriptions
  SET overrides = overrides || jsonb_build_object(
    'max_products', 1000, 'max_customers', 10000, 'max_orders_per_month', 100000,
    'max_ai_credits_monthly_grant', 0, 'max_ai_runs_per_month', 0,
    'max_outbound_messages_per_month', 0)
  WHERE tenant_id = _tenant_id;
  UPDATE public.tenant_balances SET ai_credits_balance = 0 WHERE tenant_id = _tenant_id;

  INSERT INTO public.products
    (id, tenant_id, sku, name, description, price_cents, currency, stock, metadata, created_at)
  SELECT p.id, _tenant_id, p.sku, p.name, p.description, p.price_cents, 'UAH', p.stock,
         '{"demo":"true"}'::jsonb, p.created_at
  FROM jsonb_to_recordset(_dataset->'products')
    AS p(id uuid, sku text, name text, description text, price_cents int, stock int, created_at timestamptz);

  INSERT INTO public.product_costs (tenant_id, product_id, cost_cents, effective_from)
  SELECT _tenant_id, p.id, p.cost_cents, p.created_at
  FROM jsonb_to_recordset(_dataset->'products') AS p(id uuid, cost_cents int, created_at timestamptz);

  INSERT INTO public.customers (id, tenant_id, email, name, metadata, created_at)
  SELECT c.id, _tenant_id, c.email, c.name, '{"demo":"true"}'::jsonb, c.created_at
  FROM jsonb_to_recordset(_dataset->'customers') AS c(id uuid, email text, name text, created_at timestamptz);

  -- History is loaded in bulk: customers are linked here and totals computed once.
  PERFORM set_config('marq.bulk_import', 'on', true);

  -- 'fulfilled' also keeps the per-order "new paid order" triggers from firing.
  INSERT INTO public.orders
    (id, tenant_id, customer_id, customer_email, customer_name, status, payment_status, payment_method,
     subtotal_cents, total_cents, currency, metadata, created_at, paid_at, fulfilled_at)
  SELECT o.id, _tenant_id, c.id, c.email, c.name, 'fulfilled', 'paid', 'manual',
         o.total_cents, o.total_cents, 'UAH', '{"demo":"true"}'::jsonb,
         o.created_at, o.created_at, o.created_at
  FROM jsonb_to_recordset(_dataset->'orders')
         AS o(id uuid, customer_id uuid, total_cents int, created_at timestamptz)
  JOIN public.customers c ON c.id = o.customer_id AND c.tenant_id = _tenant_id;

  INSERT INTO public.order_items
    (tenant_id, order_id, product_id, product_name, sku, quantity, unit_price_cents, total_cents, created_at)
  SELECT _tenant_id, i.order_id, p.id, p.name, p.sku, i.quantity, i.unit_price_cents,
         i.quantity * i.unit_price_cents, o.created_at
  FROM jsonb_to_recordset(_dataset->'items')
         AS i(order_id uuid, product_id uuid, quantity int, unit_price_cents int)
  JOIN public.orders o ON o.id = i.order_id AND o.tenant_id = _tenant_id
  JOIN public.products p ON p.id = i.product_id AND p.tenant_id = _tenant_id;

  PERFORM public.recompute_customer_stats(
    ARRAY(SELECT id FROM public.customers WHERE tenant_id = _tenant_id));

  UPDATE public.customers
  SET lifecycle_stage = CASE
    WHEN last_order_at < now() - interval '180 days' THEN 'churned'
    WHEN last_order_at < now() - interval '60 days' THEN 'at_risk'
    WHEN total_orders >= 5 THEN 'vip'
    WHEN total_orders >= 2 THEN 'active'
    ELSE 'new'
  END
  WHERE tenant_id = _tenant_id;

  -- The cards enter the queue the same way an agent's do: PENDING, with an audit row.
  PERFORM public.create_agent_proposal(_tenant_id, d.value)
  FROM jsonb_array_elements(_dataset->'proposals') WITH ORDINALITY AS d(value, n)
  ORDER BY d.n;

  PERFORM set_config('marq.bulk_import', '', true);
  RETURN _tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.seed_demo_workspace(uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seed_demo_workspace(uuid, jsonb, boolean) TO service_role;

-- ---------------------------------------------------------------------------
-- Removal: by the owner in one click, and by age
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_my_demo_workspace()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH d AS (
    DELETE FROM public.tenants WHERE owner_user_id = auth.uid() AND status = 'demo' RETURNING 1
  ) SELECT EXISTS (SELECT 1 FROM d);
$$;
REVOKE ALL ON FUNCTION public.delete_my_demo_workspace() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_my_demo_workspace() TO authenticated;

-- Deletes demo workspaces older than 7 days, then anonymous users of the same age
-- that own no workspace. Real accounts and real workspaces never match.
CREATE OR REPLACE FUNCTION public.cleanup_demo_workspaces()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _n integer;
BEGIN
  DELETE FROM public.tenants WHERE status = 'demo' AND created_at < now() - interval '7 days';
  GET DIAGNOSTICS _n = ROW_COUNT;
  DELETE FROM auth.users u
  WHERE u.is_anonymous
    AND u.created_at < now() - interval '7 days'
    AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.owner_user_id = u.id);
  RETURN _n;
END;
$$;
REVOKE ALL ON FUNCTION public.cleanup_demo_workspaces() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_demo_workspaces() TO service_role;

SELECT cron.schedule('cleanup-demo-workspaces-daily', '25 2 * * *',
  $$ SELECT public.cleanup_demo_workspaces(); $$);
