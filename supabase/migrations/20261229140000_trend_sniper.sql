-- ============================================================================
-- Trend Sniper: outside demand signals, and a temporary price rise that the
-- owner approves. The proposal flow itself lives in 20261229050000 (approval)
-- and 20261229100000 (execute / rollback), which call the two functions
-- _apply_price_change and _undo_price_change defined here.
-- ============================================================================

-- 1. What is watched. Topics and their daily numbers are public data shared by
--    all workspaces; which product maps to which topic belongs to a workspace.
CREATE TABLE public.trend_topics (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source            text NOT NULL CHECK (source IN ('wikipedia')),
  project           text NOT NULL CHECK (project ~ '^[a-z-]{2,12}\.wikipedia\.org$'),
  article           text NOT NULL CHECK (length(article) BETWEEN 1 AND 255),
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_attempted_at timestamptz,
  last_error        text,
  UNIQUE (source, project, article)
);
CREATE TABLE public.trend_observations (
  topic_id uuid NOT NULL REFERENCES public.trend_topics(id) ON DELETE CASCADE,
  day      date NOT NULL,
  views    integer NOT NULL CHECK (views >= 0),
  PRIMARY KEY (topic_id, day)
);
CREATE TABLE public.product_trend_topics (
  product_id uuid PRIMARY KEY REFERENCES public.products(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  -- NULL: looked for a topic and found none, so the search is not repeated daily.
  topic_id   uuid REFERENCES public.trend_topics(id) ON DELETE SET NULL,
  chosen_by  text NOT NULL CHECK (chosen_by IN ('ai', 'owner')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_product_trend_topics_tenant ON public.product_trend_topics (tenant_id);
CREATE INDEX idx_product_trend_topics_topic ON public.product_trend_topics (topic_id);

-- 2. Every price an approved proposal changed, and when it goes back.
CREATE TABLE public.price_changes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  proposal_id     uuid NOT NULL REFERENCES public.agent_proposals(id) ON DELETE CASCADE,
  product_id      uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  old_price_cents integer NOT NULL CHECK (old_price_cents > 0),
  new_price_cents integer NOT NULL CHECK (new_price_cents > 0),
  ends_at         timestamptz NOT NULL,
  -- superseded: the owner set another price meanwhile, so theirs was kept.
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended', 'undone', 'superseded')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz
);
CREATE UNIQUE INDEX uq_price_changes_active ON public.price_changes (product_id) WHERE status = 'active';
CREATE INDEX idx_price_changes_tenant ON public.price_changes (tenant_id, created_at DESC);
CREATE INDEX idx_price_changes_due ON public.price_changes (ends_at) WHERE status = 'active';
CREATE INDEX idx_price_changes_proposal ON public.price_changes (proposal_id);
CREATE TRIGGER trg_price_changes_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.price_changes
  FOR EACH ROW EXECUTE FUNCTION public._audit_log_capture('price_changes');

ALTER TABLE public.trend_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trend_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_trend_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.trend_topics, public.trend_observations, public.product_trend_topics,
  public.price_changes FROM anon, authenticated;
GRANT ALL ON public.trend_topics, public.trend_observations, public.product_trend_topics,
  public.price_changes TO service_role;
GRANT SELECT ON public.product_trend_topics, public.price_changes TO authenticated;
CREATE POLICY product_trend_topics_member_read ON public.product_trend_topics
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));
CREATE POLICY price_changes_member_read ON public.price_changes
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));

-- 3. Price rise -----------------------------------------------------------------
-- The ceiling is repeated from src/lib/agents/growth/trendSniper.ts on purpose:
-- no payload, however it was made, may exceed it.
CREATE OR REPLACE FUNCTION public._apply_price_change(v public.agent_proposals)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  p      jsonb := v.execution_payload;
  v_old  int := (p->>'old_price_cents')::int;
  v_new  int := (p->>'new_price_cents')::int;
  v_days int := (p->>'valid_days')::int;
  x      public.products;
  v_id   uuid;
BEGIN
  IF v_old IS NULL OR v_new IS NULL OR v_new <= v_old OR v_new::bigint * 100 > v_old::bigint * 110 THEN
    RAISE EXCEPTION 'price_out_of_range';
  END IF;
  IF v_days IS NULL OR v_days NOT BETWEEN 1 AND 30 THEN RAISE EXCEPTION 'invalid_period'; END IF;
  IF public.tenant_has_external_store(v.tenant_id) THEN RAISE EXCEPTION 'price_is_managed_by_external_store'; END IF;

  SELECT * INTO x FROM public.products
   WHERE id = (p->>'product_id')::uuid AND tenant_id = v.tenant_id AND is_active FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'product_unavailable'; END IF;
  IF x.has_variants THEN RAISE EXCEPTION 'product_has_variants'; END IF;
  -- The owner approved a move from one exact price; otherwise the approval is void.
  IF x.price_cents <> v_old THEN RAISE EXCEPTION 'price_changed'; END IF;

  INSERT INTO public.price_changes
    (tenant_id, proposal_id, product_id, old_price_cents, new_price_cents, ends_at)
  VALUES (v.tenant_id, v.id, x.id, v_old, v_new, now() + make_interval(days => v_days))
  RETURNING id INTO v_id;
  UPDATE public.products SET price_cents = v_new WHERE id = x.id;

  RETURN jsonb_build_object(
    'result', jsonb_build_object('old_price_cents', v_old, 'new_price_cents', v_new,
                                 'ends_at', now() + make_interval(days => v_days)),
    'rollback', jsonb_build_object('action', 'restore_price', 'price_change_id', v_id));
END;
$$;

-- Puts the old price back unless somebody has set another one since.
CREATE OR REPLACE FUNCTION public._close_price_change(_id uuid, _status text)
RETURNS boolean LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  c public.price_changes;
  v_restored boolean;
BEGIN
  SELECT * INTO c FROM public.price_changes WHERE id = _id AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.products SET price_cents = c.old_price_cents
   WHERE id = c.product_id AND tenant_id = c.tenant_id AND price_cents = c.new_price_cents;
  v_restored := FOUND;
  UPDATE public.price_changes
     SET status = CASE WHEN v_restored THEN _status ELSE 'superseded' END, closed_at = now()
   WHERE id = c.id;
  RETURN v_restored;
END;
$$;

-- {price_restored: false} when the period had already ended or the owner's own price stands.
CREATE OR REPLACE FUNCTION public._undo_price_change(v public.agent_proposals, _rollback jsonb)
RETURNS jsonb LANGUAGE sql SET search_path = public AS $$
  SELECT jsonb_build_object('price_restored', COALESCE((
    SELECT public._close_price_change(c.id, 'undone')
      FROM public.price_changes c WHERE c.proposal_id = v.id AND c.status = 'active'), false));
$$;

-- The end date is part of what the owner approved, so no second approval is needed.
CREATE OR REPLACE FUNCTION public.end_due_price_changes()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c record;
  n int := 0;
BEGIN
  FOR c IN SELECT pc.id, pc.tenant_id, pc.proposal_id, pc.old_price_cents, p.name
             FROM public.price_changes pc JOIN public.products p ON p.id = pc.product_id
            WHERE pc.status = 'active' AND pc.ends_at <= now()
            FOR UPDATE OF pc SKIP LOCKED LOOP
    IF public._close_price_change(c.id, 'ended') THEN
      INSERT INTO public.owner_notifications (tenant_id, kind, severity, title, body, link, metadata)
      VALUES (c.tenant_id, 'price_restored', 'info', left('Ціну повернуто: ' || c.name, 200),
              'Строк тимчасової ціни минув. Товар знову коштує '
                || to_char(c.old_price_cents / 100.0, 'FM999999990.00') || ' ₴.',
              '/brand/proposals', jsonb_build_object('proposal_id', c.proposal_id));
    END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;
SELECT cron.schedule('trend-price-changes-end', '*/15 * * * *', $$ SELECT public.end_due_price_changes(); $$);

-- 4. Reads and writes for the collector and the radar (service_role) ---------------
-- Active products with a watched topic, and their sales in the last 7 days and in
-- the 28 days before those. Days are counted back from _as_of.
CREATE OR REPLACE FUNCTION public.get_trend_products(_tenant_id uuid, _as_of timestamptz DEFAULT now())
RETURNS TABLE (
  product_id uuid, name text, price_cents integer, currency text, stock integer, has_variants boolean,
  lead_time_days integer, units_on_order bigint, price_change_active boolean,
  units_7d bigint, units_prior_28d bigint,
  topic_id uuid, project text, article text, chosen_by text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.name, p.price_cents, p.currency, p.stock, p.has_variants,
         CASE WHEN p.metadata->>'lead_time_days' ~ '^\d{1,3}$' THEN (p.metadata->>'lead_time_days')::int END,
         COALESCE((SELECT sum(r.quantity) FROM public.purchase_requests r
                    WHERE r.product_id = p.id AND r.status = 'open'), 0)::bigint,
         EXISTS (SELECT 1 FROM public.price_changes c WHERE c.product_id = p.id AND c.status = 'active'),
         COALESCE(s.recent, 0)::bigint, COALESCE(s.prior, 0)::bigint,
         t.id, t.project, t.article, m.chosen_by
    FROM public.product_trend_topics m
    JOIN public.products p ON p.id = m.product_id AND p.tenant_id = _tenant_id AND p.is_active
    JOIN public.trend_topics t ON t.id = m.topic_id
    LEFT JOIN LATERAL (
      SELECT sum(i.quantity) FILTER (WHERE o.created_at > _as_of - interval '7 days') AS recent,
             sum(i.quantity) FILTER (WHERE o.created_at <= _as_of - interval '7 days') AS prior
        FROM public.order_items i JOIN public.orders o ON o.id = i.order_id
       WHERE i.product_id = p.id AND o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
         AND o.created_at > _as_of - interval '35 days' AND o.created_at <= _as_of) s ON true
   WHERE m.tenant_id = _tenant_id;
$$;

-- Best sellers first: products nobody has matched to a topic yet.
CREATE OR REPLACE FUNCTION public.get_products_without_topic(_tenant_id uuid, _limit integer)
RETURNS TABLE (product_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.name FROM public.products p
    LEFT JOIN LATERAL (
      SELECT sum(i.quantity) AS units
        FROM public.order_items i JOIN public.orders o ON o.id = i.order_id
       WHERE i.product_id = p.id AND o.status IN ('paid', 'fulfilled')
         AND o.created_at > now() - interval '90 days') s ON true
   WHERE p.tenant_id = _tenant_id AND p.is_active
     AND NOT EXISTS (SELECT 1 FROM public.product_trend_topics m WHERE m.product_id = p.id)
   ORDER BY s.units DESC NULLS LAST, p.created_at DESC
   LIMIT LEAST(GREATEST(_limit, 0), 100);
$$;

-- _article NULL records "nothing suitable found". An AI guess never replaces the owner's choice.
CREATE OR REPLACE FUNCTION public.set_product_trend_topic(
  _tenant_id uuid, _product_id uuid, _project text, _article text, _chosen_by text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_topic uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = _product_id AND tenant_id = _tenant_id) THEN
    RAISE EXCEPTION 'product_not_found';
  END IF;
  IF _article IS NOT NULL THEN
    INSERT INTO public.trend_topics (source, project, article) VALUES ('wikipedia', _project, _article)
    ON CONFLICT (source, project, article) DO UPDATE SET article = EXCLUDED.article
    RETURNING id INTO v_topic;
  END IF;
  INSERT INTO public.product_trend_topics (product_id, tenant_id, topic_id, chosen_by)
  VALUES (_product_id, _tenant_id, v_topic, _chosen_by)
  ON CONFLICT (product_id) DO UPDATE
    SET topic_id = EXCLUDED.topic_id, chosen_by = EXCLUDED.chosen_by, updated_at = now()
    WHERE EXCLUDED.chosen_by = 'owner' OR product_trend_topics.chosen_by = 'ai';
END;
$$;

-- Topics still used by a product, longest-waiting first, with the last stored day.
CREATE OR REPLACE FUNCTION public.get_trend_topics_to_collect(_limit integer, _not_since timestamptz)
RETURNS TABLE (topic_id uuid, project text, article text, last_day date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.project, t.article,
         (SELECT max(o.day) FROM public.trend_observations o WHERE o.topic_id = t.id)
    FROM public.trend_topics t
   WHERE EXISTS (SELECT 1 FROM public.product_trend_topics m WHERE m.topic_id = t.id)
     AND (t.last_attempted_at IS NULL OR t.last_attempted_at < _not_since)
   ORDER BY t.last_attempted_at NULLS FIRST
   LIMIT LEAST(GREATEST(_limit, 0), 500);
$$;

REVOKE ALL ON FUNCTION public._apply_price_change(public.agent_proposals),
  public._undo_price_change(public.agent_proposals, jsonb),
  public._close_price_change(uuid, text), public.end_due_price_changes(),
  public.get_trend_products(uuid, timestamptz), public.get_products_without_topic(uuid, integer),
  public.set_product_trend_topic(uuid, uuid, text, text, text),
  public.get_trend_topics_to_collect(integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._apply_price_change(public.agent_proposals),
  public._undo_price_change(public.agent_proposals, jsonb),
  public._close_price_change(uuid, text), public.end_due_price_changes(),
  public.get_trend_products(uuid, timestamptz), public.get_products_without_topic(uuid, integer),
  public.set_product_trend_topic(uuid, uuid, text, text, text),
  public.get_trend_topics_to_collect(integer, timestamptz) TO service_role;
