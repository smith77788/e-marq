-- ============================================================================
-- Anonymous market benchmarks ("Ринковий радар").
--
-- tenant_configs.market_*    what the store sells and where (chosen by its owner)
-- market_store_metrics       one store's own figures, never readable by clients
-- market_benchmarks          published figures: no store id, no name, no counts
--
-- Privacy rules, all enforced in refresh_market_benchmarks():
--   * a figure needs at least 5 different owners (several stores of one owner
--     count once), otherwise it is not written at all;
--   * the published figure is the mean of the values around the middle, then
--     rounded, so it is never the exact figure of a single store;
--   * the cross-region figure is withheld when comparing it with a published
--     region would expose a group of fewer than 5 owners;
--   * only stores verified by the platform (status 'active') contribute, so
--     nobody can fill a niche with accounts of their own;
--   * demo orders are ignored, and an owner can stop contributing.
-- ============================================================================

ALTER TABLE public.tenant_configs
  ADD COLUMN IF NOT EXISTS market_niche text
    CONSTRAINT tenant_configs_market_niche_check CHECK (market_niche IN (
      'clothing', 'footwear', 'accessories', 'cosmetics', 'electronics', 'home',
      'kids', 'food', 'health', 'sports', 'pets', 'auto', 'books_hobby', 'other')),
  ADD COLUMN IF NOT EXISTS market_region text
    CONSTRAINT tenant_configs_market_region_check CHECK (market_region IN ('UA', 'PL', 'EU')),
  ADD COLUMN IF NOT EXISTS market_share_enabled boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.tenant_configs.market_share_enabled IS
  'false: the store still sees the benchmarks but its figures are not part of them';

-- Money is in minor units, shares and changes are fractions (0.18 = 18%).
CREATE TABLE IF NOT EXISTS public.market_store_metrics (
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  metric      text NOT NULL,
  dimension   text NOT NULL DEFAULT '',
  currency    text NOT NULL DEFAULT '',
  value       numeric NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, metric, dimension, currency)
);
ALTER TABLE public.market_store_metrics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.market_store_metrics FROM anon, authenticated;
GRANT ALL ON public.market_store_metrics TO service_role;

CREATE TABLE IF NOT EXISTS public.market_benchmarks (
  snapshot_date date NOT NULL,
  niche         text NOT NULL,
  region        text NOT NULL,               -- UA, PL, EU or ALL
  metric        text NOT NULL,
  dimension     text NOT NULL DEFAULT '',
  currency      text NOT NULL DEFAULT '',
  value         numeric NOT NULL,
  stores_band   text NOT NULL,               -- '5-9', '10-24', '25+': never the exact count
  PRIMARY KEY (snapshot_date, niche, region, metric, dimension, currency)
);
ALTER TABLE public.market_benchmarks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.market_benchmarks FROM anon, authenticated;
GRANT ALL ON public.market_benchmarks TO service_role;

-- ----------------------------------------------------------------------------
-- One store's own figures. A metric without enough data is simply absent.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._compute_market_store_metrics(_tenant_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _region   text;
  _tz       text;
  _currency text;
BEGIN
  SELECT market_region INTO _region FROM public.tenant_configs WHERE tenant_id = _tenant_id;
  _tz := CASE _region WHEN 'PL' THEN 'Europe/Warsaw' WHEN 'EU' THEN 'Europe/Brussels' ELSE 'Europe/Kyiv' END;

  -- Currencies are never added up: money metrics use the store's main one.
  SELECT o.currency INTO _currency
    FROM public.orders o
   WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
     AND o.created_at >= now() - interval '365 days'
     AND COALESCE(o.metadata->>'demo', '') <> 'true'
   GROUP BY o.currency ORDER BY count(*) DESC, o.currency LIMIT 1;

  DELETE FROM public.market_store_metrics WHERE tenant_id = _tenant_id;

  -- Average order, 90 days
  INSERT INTO public.market_store_metrics (tenant_id, metric, currency, value)
  SELECT _tenant_id, 'aov', _currency, round(avg(o.total_cents))
    FROM public.orders o
   WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled') AND o.currency = _currency
     AND o.total_cents > 0 AND o.created_at >= now() - interval '90 days'
     AND COALESCE(o.metadata->>'demo', '') <> 'true'
  HAVING count(*) >= 20;

  -- Units per order, 90 days, orders with known line items
  INSERT INTO public.market_store_metrics (tenant_id, metric, value)
  SELECT _tenant_id, 'items_per_order', round(avg(x.units), 3)
    FROM (SELECT sum(i.quantity) AS units
            FROM public.orders o JOIN public.order_items i ON i.order_id = o.id
           WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
             AND o.created_at >= now() - interval '90 days'
             AND COALESCE(o.metadata->>'demo', '') <> 'true'
           GROUP BY o.id) x
  HAVING count(*) >= 20;

  -- Revenue per customer and repeat buyers over a full year of history
  IF EXISTS (SELECT 1 FROM public.orders o
              WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
                AND o.created_at < now() - interval '365 days'
                AND COALESCE(o.metadata->>'demo', '') <> 'true') THEN
    WITH per_customer AS (
      SELECT o.customer_id, count(*) AS orders,
             sum(o.total_cents) FILTER (WHERE o.currency = _currency) AS spent
        FROM public.orders o
       WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled') AND o.customer_id IS NOT NULL
         AND o.created_at >= now() - interval '365 days'
         AND COALESCE(o.metadata->>'demo', '') <> 'true'
       GROUP BY o.customer_id)
    INSERT INTO public.market_store_metrics (tenant_id, metric, currency, value)
    SELECT _tenant_id, 'ltv_365', _currency, round(avg(spent)) FROM per_customer
     WHERE spent IS NOT NULL HAVING count(*) >= 20
    UNION ALL
    SELECT _tenant_id, 'repeat_rate', '', round(avg((orders >= 2)::int), 4) FROM per_customer HAVING count(*) >= 20;
  END IF;

  -- Returns, 90 days. A store that has never recorded a return most likely
  -- doesn't track them, so its zero says nothing and is left out.
  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = _tenant_id AND o.status = 'refunded'
                AND COALESCE(o.metadata->>'demo', '') <> 'true') THEN
    INSERT INTO public.market_store_metrics (tenant_id, metric, value)
    SELECT _tenant_id, 'return_rate', round(avg((o.status = 'refunded')::int), 4)
      FROM public.orders o
     WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled', 'refunded')
       AND o.created_at >= now() - interval '90 days'
       AND COALESCE(o.metadata->>'demo', '') <> 'true'
    HAVING count(*) >= 30;
  END IF;

  -- Site conversion, 30 days: visits with a purchase among all visits
  INSERT INTO public.market_store_metrics (tenant_id, metric, value)
  SELECT _tenant_id, 'site_conversion', round(avg(s.bought::int), 5)
    FROM (SELECT bool_or(e.type = 'purchase_completed') AS bought
            FROM public.events e
           WHERE e.tenant_id = _tenant_id AND e.session_id IS NOT NULL
             AND e.created_at >= now() - interval '30 days'
             AND e.type IN ('session_start', 'page_viewed', 'product_viewed', 'purchase_completed')
           GROUP BY e.session_id
          HAVING bool_or(e.type <> 'purchase_completed')) s
  HAVING count(*) >= 200 AND bool_or(s.bought);

  -- Viber campaigns, 180 days: a paid order by the same customer within 7 days
  -- (the window agents.feedback-loop uses). Dimension: '' or ISO weekday 1-7.
  WITH sent AS (
    SELECT extract(isodow FROM m.sent_at AT TIME ZONE _tz)::int AS dow,
           EXISTS (SELECT 1 FROM public.orders o
                    WHERE o.tenant_id = _tenant_id AND o.customer_id = m.customer_id
                      AND o.status IN ('paid', 'fulfilled')
                      AND o.created_at > m.sent_at AND o.created_at <= m.sent_at + interval '7 days') AS won
      FROM public.outbound_messages m
     WHERE m.tenant_id = _tenant_id AND m.channel = 'viber' AND m.customer_id IS NOT NULL
       AND m.status NOT IN ('failed', 'cancelled', 'simulated', 'skipped')
       AND m.sent_at >= now() - interval '180 days' AND m.sent_at < now() - interval '7 days')
  INSERT INTO public.market_store_metrics (tenant_id, metric, dimension, value)
  SELECT _tenant_id, 'viber_conversion', COALESCE(dow::text, ''), round(avg(won::int), 4)
    FROM sent GROUP BY GROUPING SETS ((), (dow))
  HAVING count(*) >= CASE WHEN GROUPING(dow) = 1 THEN 100 ELSE 30 END;

  -- Demand: last 28 days against the 28 days before
  INSERT INTO public.market_store_metrics (tenant_id, metric, value)
  SELECT _tenant_id, 'order_trend', round(x.recent::numeric / x.prior - 1, 4)
    FROM (SELECT count(*) FILTER (WHERE o.created_at >= now() - interval '28 days') AS recent,
                 count(*) FILTER (WHERE o.created_at < now() - interval '28 days') AS prior
            FROM public.orders o
           WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
             AND o.created_at >= now() - interval '56 days'
             AND COALESCE(o.metadata->>'demo', '') <> 'true') x
   WHERE x.prior >= 20;

  INSERT INTO public.market_store_metrics (tenant_id, metric, dimension, value)
  SELECT _tenant_id, 'category_trend', x.category, round(x.recent::numeric / x.prior - 1, 4)
    FROM (SELECT lower(btrim(p.metadata->>'category')) AS category,
                 COALESCE(sum(i.quantity) FILTER (WHERE o.created_at >= now() - interval '28 days'), 0) AS recent,
                 COALESCE(sum(i.quantity) FILTER (WHERE o.created_at < now() - interval '28 days'), 0) AS prior
            FROM public.orders o
            JOIN public.order_items i ON i.order_id = o.id
            JOIN public.products p ON p.id = i.product_id AND p.tenant_id = _tenant_id
           WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
             AND o.created_at >= now() - interval '56 days'
             AND COALESCE(o.metadata->>'demo', '') <> 'true'
             AND length(btrim(p.metadata->>'category')) BETWEEN 2 AND 60
           GROUP BY 1) x
   WHERE x.prior >= 20;
END $$;

-- Coarse rounding, by metric. Part of the anonymisation, not only of the look.
CREATE OR REPLACE FUNCTION public._round_market_value(_metric text, _v numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE
    WHEN _metric IN ('aov', 'ltv_365') AND _v > 0 THEN round(_v, 1 - floor(log(_v))::int)  -- two significant digits
    WHEN _metric = 'items_per_order' THEN round(_v, 1)
    WHEN _metric = 'site_conversion' THEN round(_v, 3)
    WHEN _metric IN ('return_rate', 'viber_conversion') THEN round(round(_v * 200) / 200, 3) -- half a point
    ELSE round(_v, 2)
  END
$$;

-- ----------------------------------------------------------------------------
-- The pipeline. Run weekly by pg_cron, or by a super admin.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_market_benchmarks()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _min_owners constant int := 5;
  _today   date := (now() AT TIME ZONE 'UTC')::date;
  _t       record;
  _stores  int := 0;
  _failed  int := 0;
  _written int;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('refresh_market_benchmarks'));

  FOR _t IN
    SELECT t.id FROM public.tenants t JOIN public.tenant_configs c ON c.tenant_id = t.id
     WHERE t.status IN ('active', 'pending') AND c.market_niche IS NOT NULL AND c.market_region IS NOT NULL
  LOOP
    BEGIN
      PERFORM public._compute_market_store_metrics(_t.id);
      _stores := _stores + 1;
    EXCEPTION WHEN OTHERS THEN
      -- One broken store must not stop the market. Its old figures are dropped
      -- below because they are no longer fresh.
      _failed := _failed + 1;
      RAISE WARNING 'market metrics failed for tenant %: %', _t.id, SQLERRM;
    END;
  END LOOP;

  DELETE FROM public.market_benchmarks
   WHERE snapshot_date = _today OR snapshot_date < _today - 365;

  WITH shared AS (
    SELECT c.market_niche AS niche, c.market_region AS region, t.owner_user_id AS owner,
           m.metric, m.dimension, m.currency, m.value
      FROM public.market_store_metrics m
      JOIN public.tenants t ON t.id = m.tenant_id
      JOIN public.tenant_configs c ON c.tenant_id = m.tenant_id
     WHERE t.status = 'active' AND c.market_share_enabled
       AND c.market_niche <> 'other' AND c.market_region IS NOT NULL
       AND m.computed_at >= now()                    -- computed in this transaction
  ), per_owner AS (
    SELECT niche, COALESCE(region, 'ALL') AS region, metric, dimension, currency, owner, avg(value) AS value
      FROM shared
     GROUP BY GROUPING SETS ((niche, region, metric, dimension, currency, owner),
                             (niche, metric, dimension, currency, owner))
  ), ranked AS (
    SELECT *, row_number() OVER w AS rn, count(*) OVER (PARTITION BY niche, region, metric, dimension, currency) AS n
      FROM per_owner
    WINDOW w AS (PARTITION BY niche, region, metric, dimension, currency ORDER BY value, owner)
  ), cells AS (
    SELECT niche, region, metric, dimension, currency, max(n) AS n,
           -- at least three values around the middle
           avg(value) FILTER (WHERE rn BETWEEN ceil(n / 2.0) - 1 AND floor(n / 2.0) + 2) AS value
      FROM ranked WHERE n >= _min_owners
     GROUP BY niche, region, metric, dimension, currency
  )
  INSERT INTO public.market_benchmarks (snapshot_date, niche, region, metric, dimension, currency, value, stores_band)
  SELECT _today, a.niche, a.region, a.metric, a.dimension, a.currency,
         public._round_market_value(a.metric, a.value),
         CASE WHEN a.n >= 25 THEN '25+' WHEN a.n >= 10 THEN '10-24' ELSE '5-9' END
    FROM cells a
   WHERE a.region <> 'ALL'
      OR NOT EXISTS (
        SELECT 1 FROM cells r
         WHERE r.region <> 'ALL' AND r.niche = a.niche AND r.metric = a.metric
           AND r.dimension = a.dimension AND r.currency = a.currency
           AND a.n - r.n BETWEEN 1 AND _min_owners - 1);
  GET DIAGNOSTICS _written = ROW_COUNT;

  RETURN jsonb_build_object('stores', _stores, 'failed', _failed, 'published', _written);
END $$;

-- ----------------------------------------------------------------------------
-- Reading
-- ----------------------------------------------------------------------------

-- One store beside its market. The regional figure wins over the ALL one.
CREATE OR REPLACE FUNCTION public.market_radar_for(_tenant_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH profile AS (
    SELECT c.market_niche AS niche, c.market_region AS region, c.market_share_enabled AS share,
           t.status = 'active' AS verified
      FROM public.tenants t LEFT JOIN public.tenant_configs c ON c.tenant_id = t.id
     WHERE t.id = _tenant_id
  ), snap AS (
    SELECT max(b.snapshot_date) AS d FROM public.market_benchmarks b
     WHERE b.snapshot_date >= (now() AT TIME ZONE 'UTC')::date - 21     -- stale is worse than nothing
  ), market AS (
    SELECT DISTINCT ON (b.metric, b.dimension, b.currency) b.*
      FROM public.market_benchmarks b, snap, profile p
     WHERE b.snapshot_date = snap.d AND b.niche = p.niche AND b.region IN (p.region, 'ALL')
     ORDER BY b.metric, b.dimension, b.currency, (b.region = 'ALL')
  ), own AS (
    SELECT * FROM public.market_store_metrics WHERE tenant_id = _tenant_id
  ), rows AS (
    SELECT COALESCE(o.metric, m.metric) AS metric, COALESCE(o.dimension, m.dimension) AS dimension,
           COALESCE(o.currency, m.currency) AS currency, o.value AS own, m.value AS market,
           m.region AS scope, m.stores_band
      FROM own o FULL JOIN market m
        ON m.metric = o.metric AND m.dimension = o.dimension AND m.currency = o.currency
     CROSS JOIN profile p
     WHERE o.metric IS NOT NULL OR m.currency = ''
        OR (m.currency = CASE p.region WHEN 'UA' THEN 'UAH' WHEN 'PL' THEN 'PLN' ELSE 'EUR' END
            AND NOT EXISTS (SELECT 1 FROM own x WHERE x.metric = m.metric))
  )
  SELECT jsonb_build_object(
    'niche', p.niche, 'region', p.region, 'share', COALESCE(p.share, true), 'verified', p.verified,
    'snapshot_date', (SELECT d FROM snap),
    'rows', COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.metric, r.dimension) FROM rows r), '[]'::jsonb))
    FROM profile p
$$;

CREATE OR REPLACE FUNCTION public.get_market_radar(_tenant_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_tenant_admin(_tenant_id) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN public.market_radar_for(_tenant_id);
END $$;

CREATE OR REPLACE FUNCTION public.set_market_profile(_tenant_id uuid, _niche text, _region text, _share boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_tenant_admin(_tenant_id) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF _niche IS NULL OR _region IS NULL OR _share IS NULL THEN
    RAISE EXCEPTION 'market_profile_incomplete' USING ERRCODE = '22004';
  END IF;
  INSERT INTO public.tenant_configs (tenant_id, brand_name, market_niche, market_region, market_share_enabled)
  SELECT t.id, t.name, _niche, _region, _share FROM public.tenants t WHERE t.id = _tenant_id
  ON CONFLICT (tenant_id) DO UPDATE
    SET market_niche = EXCLUDED.market_niche, market_region = EXCLUDED.market_region,
        market_share_enabled = EXCLUDED.market_share_enabled;
  -- The owner sees their own figures at once, without waiting for the weekly run.
  PERFORM public._compute_market_store_metrics(_tenant_id);
  RETURN public.market_radar_for(_tenant_id);
END $$;

-- Platform view: how close each niche is to having benchmarks.
CREATE OR REPLACE FUNCTION public.get_market_overview()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE _d date;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT max(snapshot_date) INTO _d FROM public.market_benchmarks;
  RETURN jsonb_build_object(
    'min_stores', 5,
    'snapshot_date', _d,
    'without_niche', (SELECT count(*) FROM public.tenants t LEFT JOIN public.tenant_configs c ON c.tenant_id = t.id
                       WHERE t.status = 'active' AND (c.market_niche IS NULL OR c.market_region IS NULL)),
    'coverage', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.stores DESC, x.niche, x.region) FROM (
        SELECT c.market_niche AS niche, c.market_region AS region, count(DISTINCT t.owner_user_id) AS stores
          FROM public.tenants t JOIN public.tenant_configs c ON c.tenant_id = t.id
         WHERE t.status = 'active' AND c.market_share_enabled
           AND c.market_niche <> 'other' AND c.market_region IS NOT NULL
         GROUP BY 1, 2) x), '[]'::jsonb),
    'benchmarks', COALESCE((SELECT jsonb_agg(to_jsonb(b) - 'snapshot_date' ORDER BY b.niche, b.region, b.metric)
        FROM public.market_benchmarks b WHERE b.snapshot_date = _d AND b.dimension = ''), '[]'::jsonb));
END $$;

REVOKE ALL ON FUNCTION public._compute_market_store_metrics(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.market_radar_for(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._round_market_value(text, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refresh_market_benchmarks() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_market_radar(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_market_profile(uuid, text, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_market_overview() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.market_radar_for(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.refresh_market_benchmarks() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_market_radar(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_market_profile(uuid, text, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_market_overview() TO authenticated;

-- Weekly on purpose: frequent snapshots would show how a figure moves when one
-- store joins or leaves.
SELECT cron.schedule('marq-market-benchmarks', '40 2 * * 1', $$ SELECT public.refresh_market_benchmarks(); $$);
