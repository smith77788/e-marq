-- ============================================================================
-- "Поділитися результатом": public result cards and bonus AI actions.
--
-- Uses, by name, objects from other migrations:
--   agent_attributed_orders                       (agent execution, 20261229100000)
--   get_or_create_store_referral_code(uuid),
--   referral_codes, referral_attributions         (referrals)
--   grant_ai_actions(uuid, int, text, text, timestamptz)   (billing)
--
-- A card is a frozen snapshot made here from paid orders. The browser never
-- supplies a figure, and a card holds no product, customer or order data.
-- ============================================================================

-- 1. Bonus sizes: a table, so that they change without a deploy --------------
CREATE TABLE public.growth_reward_rules (
  kind       text PRIMARY KEY CHECK (kind IN ('result_share', 'store_referral')),
  ai_actions integer NOT NULL CHECK (ai_actions > 0),
  valid_days integer NOT NULL CHECK (valid_days > 0),
  is_active  boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.growth_reward_rules (kind, ai_actions, valid_days) VALUES
  ('result_share', 100, 60),
  ('store_referral', 500, 90);
ALTER TABLE public.growth_reward_rules ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.growth_reward_rules FROM anon, authenticated;
GRANT SELECT, UPDATE ON public.growth_reward_rules TO authenticated;
GRANT ALL ON public.growth_reward_rules TO service_role;
CREATE POLICY growth_reward_rules_read ON public.growth_reward_rules
  FOR SELECT TO authenticated USING (true);
CREATE POLICY growth_reward_rules_super_update ON public.growth_reward_rules
  FOR UPDATE TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

-- 2. Cards ---------------------------------------------------------------------
CREATE TABLE public.result_cards (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  token         text NOT NULL UNIQUE
                  DEFAULT substr(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 13, 20),
  revenue_cents bigint NOT NULL CHECK (revenue_cents > 0),
  currency      text NOT NULL CHECK (length(currency) = 3),
  orders_count  integer NOT NULL CHECK (orders_count > 0),
  trend         integer[] NOT NULL,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  period_days   integer NOT NULL CHECK (period_days > 0),
  brand_name    text CHECK (length(brand_name) <= 200),
  referral_code text NOT NULL,
  created_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz
);
CREATE INDEX idx_result_cards_tenant ON public.result_cards (tenant_id, created_at DESC);
ALTER TABLE public.result_cards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.result_cards FROM anon, authenticated;
GRANT SELECT ON public.result_cards TO authenticated;
GRANT ALL ON public.result_cards TO service_role;
CREATE POLICY result_cards_member_read ON public.result_cards
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));
CREATE TRIGGER trg_result_cards_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.result_cards
  FOR EACH ROW EXECUTE FUNCTION public._audit_log_capture('result_cards');

-- Different people who opened a card. Only a keyed hash of the network address
-- is stored; the key is random per card, never leaves this table and goes with it.
CREATE TABLE public.result_card_keys (
  card_id uuid PRIMARY KEY REFERENCES public.result_cards(id) ON DELETE CASCADE,
  key     text NOT NULL DEFAULT gen_random_uuid()::text || gen_random_uuid()::text
);
CREATE TABLE public.result_card_visitors (
  card_id      uuid NOT NULL REFERENCES public.result_cards(id) ON DELETE CASCADE,
  visitor_hash text NOT NULL,
  first_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, visitor_hash)
);
ALTER TABLE public.result_card_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.result_card_visitors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.result_card_keys, public.result_card_visitors FROM anon, authenticated;
GRANT ALL ON public.result_card_keys, public.result_card_visitors TO service_role;

-- 3. Rewards ---------------------------------------------------------------------
-- Why a bonus was given. The balance itself lives with billing.
CREATE TABLE public.growth_rewards (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  kind               text NOT NULL REFERENCES public.growth_reward_rules(kind),
  ai_actions         integer NOT NULL CHECK (ai_actions > 0),
  valid_days         integer NOT NULL CHECK (valid_days > 0),
  idempotency_key    text NOT NULL UNIQUE,
  result_card_id     uuid REFERENCES public.result_cards(id) ON DELETE SET NULL,
  -- Never shown to the referrer: which store paid is that store's business.
  referred_tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  status             text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'GRANTED')),
  granted_at         timestamptz,
  last_error         text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_growth_rewards_tenant ON public.growth_rewards (tenant_id, created_at DESC);
ALTER TABLE public.growth_rewards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.growth_rewards FROM anon, authenticated;
GRANT ALL ON public.growth_rewards TO service_role;

-- Hands a reward to billing. A failure stays visible in last_error and is
-- retried the next time the owner opens the share window.
CREATE OR REPLACE FUNCTION public._settle_growth_reward(_reward_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.growth_rewards;
BEGIN
  SELECT * INTO v FROM public.growth_rewards WHERE id = _reward_id AND status = 'PENDING' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  BEGIN
    PERFORM public.grant_ai_actions(
      v.tenant_id, v.ai_actions, v.kind, v.idempotency_key, now() + make_interval(days => v.valid_days));
    UPDATE public.growth_rewards
       SET status = 'GRANTED', granted_at = now(), last_error = NULL WHERE id = v.id;
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.growth_rewards SET last_error = left(SQLERRM, 500) WHERE id = v.id;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION public._add_growth_reward(
  _tenant_id uuid, _kind text, _key text, _card_id uuid, _referred_tenant_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.growth_rewards
    (tenant_id, kind, ai_actions, valid_days, idempotency_key, result_card_id, referred_tenant_id)
  SELECT _tenant_id, r.kind, r.ai_actions, r.valid_days, _key, _card_id, _referred_tenant_id
    FROM public.growth_reward_rules r WHERE r.kind = _kind AND r.is_active
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN PERFORM public._settle_growth_reward(v_id); END IF;
END;
$$;

-- 4. The figures --------------------------------------------------------------------
-- Paid orders attributed to agents' approved actions, each order once, in the one
-- currency that most of them use: currencies are never added up. Below three
-- orders there is no card, because the sum would reveal a single purchase.
CREATE OR REPLACE FUNCTION public._result_share_stats(_tenant_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c_days    constant int := 30;
  c_min     constant int := 3;
  c_buckets constant int := 10;
  v_from    timestamptz := now() - make_interval(days => c_days);
  r         record;
  v_trend   int[];
BEGIN
  SELECT o.currency, count(*)::int AS orders, sum(o.total_cents)::bigint AS cents INTO r
    FROM public.orders o
   WHERE o.tenant_id = _tenant_id AND o.created_at >= v_from AND o.created_at <= now()
     AND o.status IN ('paid', 'fulfilled') AND o.total_cents > 0
     AND o.id IN (SELECT a.order_id FROM public.agent_attributed_orders a WHERE a.tenant_id = _tenant_id)
   GROUP BY o.currency
   ORDER BY count(*) DESC, sum(o.total_cents) DESC, o.currency
   LIMIT 1;

  IF r IS NULL OR r.orders < c_min THEN
    RETURN jsonb_build_object('status', 'insufficient_data', 'orders_count', COALESCE(r.orders, 0),
      'orders_needed', c_min, 'period_days', c_days);
  END IF;

  SELECT array_agg(round(100.0 * s.cents / m.top)::int ORDER BY s.b) INTO v_trend
    FROM (
      SELECT b, COALESCE(sum(o.total_cents), 0) AS cents
        FROM generate_series(1, c_buckets) b
        LEFT JOIN public.orders o
          ON o.tenant_id = _tenant_id AND o.currency = r.currency
         AND o.created_at >= v_from AND o.created_at <= now()
         AND o.status IN ('paid', 'fulfilled')
         AND LEAST(c_buckets, 1 + floor(extract(epoch FROM o.created_at - v_from)
               / (c_days * 86400.0 / c_buckets))::int) = b
         AND o.id IN (SELECT a.order_id FROM public.agent_attributed_orders a WHERE a.tenant_id = _tenant_id)
       GROUP BY b) s
   CROSS JOIN LATERAL (
      SELECT max(x.cents) AS top FROM (
        SELECT sum(o.total_cents) AS cents FROM public.orders o
         WHERE o.tenant_id = _tenant_id AND o.currency = r.currency
           AND o.created_at >= v_from AND o.created_at <= now()
           AND o.status IN ('paid', 'fulfilled')
           AND o.id IN (SELECT a.order_id FROM public.agent_attributed_orders a WHERE a.tenant_id = _tenant_id)
         GROUP BY LEAST(c_buckets, 1 + floor(extract(epoch FROM o.created_at - v_from)
               / (c_days * 86400.0 / c_buckets))::int)) x) m;

  RETURN jsonb_build_object('status', 'ok', 'revenue_cents', r.cents, 'currency', r.currency,
    'orders_count', r.orders, 'trend', to_jsonb(v_trend), 'period_days', c_days,
    'period_start', v_from::date, 'period_end', now()::date);
END;
$$;

-- 5. Owner's side ----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_result_card(_tenant_id uuid, _show_brand boolean DEFAULT false)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s       jsonb;
  v_id    uuid;
  v_token text;
BEGIN
  IF NOT public.is_tenant_admin(_tenant_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  -- One creation at a time per store, so the daily limit cannot be raced.
  PERFORM pg_advisory_xact_lock(hashtextextended('result_card:' || _tenant_id, 0));
  -- Compared as text: the 'demo' value belongs to another migration.
  IF EXISTS (SELECT 1 FROM public.tenants WHERE id = _tenant_id AND status::text = 'demo') THEN
    RAISE EXCEPTION 'demo_workspace';
  END IF;
  IF (SELECT count(*) FROM public.result_cards
       WHERE tenant_id = _tenant_id AND created_at > now() - interval '1 day') >= 10 THEN
    RAISE EXCEPTION 'too_many_cards';
  END IF;
  s := public._result_share_stats(_tenant_id);
  IF s->>'status' <> 'ok' THEN RAISE EXCEPTION 'insufficient_data'; END IF;

  INSERT INTO public.result_cards
    (tenant_id, revenue_cents, currency, orders_count, trend, period_start, period_end, period_days,
     brand_name, referral_code, created_by)
  SELECT _tenant_id, (s->>'revenue_cents')::bigint, s->>'currency', (s->>'orders_count')::int,
         ARRAY(SELECT x::int FROM jsonb_array_elements_text(s->'trend') WITH ORDINALITY t(x, n) ORDER BY n),
         (s->>'period_start')::date, (s->>'period_end')::date, (s->>'period_days')::int,
         CASE WHEN _show_brand THEN (
           SELECT left(COALESCE(NULLIF(btrim(c.brand_name), ''), t.name), 200)
             FROM public.tenants t LEFT JOIN public.tenant_configs c ON c.tenant_id = t.id
            WHERE t.id = _tenant_id) END,
         public.get_or_create_store_referral_code(_tenant_id), auth.uid()
  RETURNING id, token INTO v_id, v_token;
  INSERT INTO public.result_card_keys (card_id) VALUES (v_id);
  RETURN v_token;
END;
$$;

-- Closes the public page and image. The numbers stay for the audit log.
CREATE OR REPLACE FUNCTION public.revoke_result_card(_card_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.result_cards SET revoked_at = now()
   WHERE id = _card_id AND revoked_at IS NULL AND public.is_tenant_admin(tenant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'card_not_found'; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_result_share_panel(_tenant_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT public.is_tenant_admin(_tenant_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  FOR v_id IN SELECT id FROM public.growth_rewards WHERE tenant_id = _tenant_id AND status = 'PENDING' LOOP
    PERFORM public._settle_growth_reward(v_id);
  END LOOP;
  RETURN jsonb_build_object(
    'is_demo', EXISTS (SELECT 1 FROM public.tenants WHERE id = _tenant_id AND status::text = 'demo'),
    'stats', public._result_share_stats(_tenant_id),
    'cards', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id, 'token', c.token, 'revenue_cents', c.revenue_cents, 'currency', c.currency,
               'brand_name', c.brand_name, 'referral_code', c.referral_code, 'created_at', c.created_at,
               'visitors', (SELECT count(*) FROM public.result_card_visitors v WHERE v.card_id = c.id))
             ORDER BY c.created_at DESC)
        FROM (SELECT * FROM public.result_cards
               WHERE tenant_id = _tenant_id AND revoked_at IS NULL
               ORDER BY created_at DESC LIMIT 5) c), '[]'::jsonb),
    'rules', COALESCE((
      SELECT jsonb_object_agg(kind, jsonb_build_object('ai_actions', ai_actions, 'valid_days', valid_days))
        FROM public.growth_reward_rules WHERE is_active), '{}'::jsonb),
    'visitors_needed', public._result_share_visitors_needed(),
    'rewards', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', w.id, 'kind', w.kind, 'ai_actions', w.ai_actions,
                                          'status', w.status, 'created_at', w.created_at)
             ORDER BY w.created_at DESC)
        FROM (SELECT * FROM public.growth_rewards WHERE tenant_id = _tenant_id
               ORDER BY created_at DESC LIMIT 10) w), '[]'::jsonb));
END;
$$;

-- 6. Public side ----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_public_result_card(_token text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
           'token', c.token, 'revenue_cents', c.revenue_cents, 'currency', c.currency,
           'orders_count', c.orders_count, 'trend', to_jsonb(c.trend),
           'period_start', c.period_start, 'period_end', c.period_end, 'period_days', c.period_days,
           'brand_name', c.brand_name, 'referral_code', c.referral_code)
    FROM public.result_cards c
   WHERE c.token = _token AND c.revoked_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION public._result_share_visitors_needed()
RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 3 $$;

-- service_role. Publishing cannot be observed directly, so it is proven by its
-- effect: three different networks opened the card. One bonus per store and
-- calendar month, however many cards it publishes.
CREATE OR REPLACE FUNCTION public.record_result_card_view(_token text, _ip inet)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v      public.result_cards;
  v_net  text := host(network(set_masklen(_ip, CASE WHEN family(_ip) = 6 THEN 64 ELSE 32 END)));
  v_seen int;
BEGIN
  SELECT * INTO v FROM public.result_cards WHERE token = _token AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR _ip IS NULL THEN RETURN; END IF;
  SELECT count(*) INTO v_seen FROM public.result_card_visitors WHERE card_id = v.id;
  IF v_seen >= 10000 THEN RETURN; END IF;

  INSERT INTO public.result_card_visitors (card_id, visitor_hash)
  SELECT v.id, encode(sha256(convert_to(k.key || v_net, 'UTF8')), 'hex')
    FROM public.result_card_keys k WHERE k.card_id = v.id
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;

  IF v_seen + 1 >= public._result_share_visitors_needed() THEN
    PERFORM public._add_growth_reward(v.tenant_id, 'result_share',
      'result_share:' || v.tenant_id || ':' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), v.id, NULL);
  END IF;
END;
$$;

-- 7. An invited store paid for the first time -----------------------------------------
CREATE OR REPLACE FUNCTION public._reward_store_referral()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_referrer uuid;
BEGIN
  BEGIN
    SELECT c.tenant_id INTO v_referrer
      FROM public.referral_attributions a
      JOIN public.referral_codes c ON c.id = a.referral_code_id
     WHERE a.referred_tenant_id = NEW.tenant_id AND c.kind = 'store';
    IF v_referrer IS NOT NULL THEN
      PERFORM public._add_growth_reward(v_referrer, 'store_referral',
        'store_referral:' || NEW.tenant_id, NULL, NEW.tenant_id);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- A bonus must never undo somebody's payment.
    RAISE WARNING 'store referral reward failed for payment %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_subscription_payments_referral_reward
  AFTER INSERT OR UPDATE OF status ON public.subscription_payments
  FOR EACH ROW WHEN (NEW.status = 'completed' AND NEW.amount_cents > 0)
  EXECUTE FUNCTION public._reward_store_referral();

-- 8. Privileges --------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public._settle_growth_reward(uuid), public._add_growth_reward(uuid, text, text, uuid, uuid),
  public._result_share_stats(uuid), public._result_share_visitors_needed(),
  public._reward_store_referral(), public.create_result_card(uuid, boolean),
  public.revoke_result_card(uuid), public.get_result_share_panel(uuid),
  public.get_public_result_card(text), public.record_result_card_view(text, inet)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_result_card(uuid, boolean),
  public.revoke_result_card(uuid), public.get_result_share_panel(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_result_card(text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_result_card_view(text, inet) TO service_role;
