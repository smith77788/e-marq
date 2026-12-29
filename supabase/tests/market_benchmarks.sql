-- psql -v ON_ERROR_STOP=1 -f supabase/tests/market_benchmarks.sql   (all migrations applied)
BEGIN;
CREATE FUNCTION pg_temp.uid(_kind text, _n int) RETURNS uuid LANGUAGE sql AS
  $$ SELECT (_kind || '000000-0000-0000-0000-' || lpad(_n::text, 12, '0'))::uuid $$;

-- Stores 1-5: clothing UA, average order 1000..5000. 6: same niche, PL. 7: same owner as 5.
-- 8: clothing UA but not verified. 9: opted out. 10-13: only four stores in pets UA.
INSERT INTO auth.users (id, email)
SELECT pg_temp.uid('aa', n), 'o' || n || '@test.invalid' FROM generate_series(1, 20) n;
INSERT INTO public.tenants (id, slug, name, status, owner_user_id)
SELECT pg_temp.uid('bb', n), 'mb-' || n, 'Secret brand ' || n,
       CASE WHEN n = 8 THEN 'pending' ELSE 'active' END::public.tenant_status,
       pg_temp.uid('aa', CASE WHEN n = 7 THEN 5 ELSE n END)
  FROM generate_series(1, 13) n;
INSERT INTO public.tenant_configs (tenant_id, brand_name, market_niche, market_region, market_share_enabled)
SELECT pg_temp.uid('bb', n), 'x', CASE WHEN n >= 10 THEN 'pets' ELSE 'clothing' END,
       CASE WHEN n = 6 THEN 'PL' ELSE 'UA' END, n <> 9
  FROM generate_series(1, 13) n
ON CONFLICT (tenant_id) DO UPDATE SET market_niche = EXCLUDED.market_niche,
  market_region = EXCLUDED.market_region, market_share_enabled = EXCLUDED.market_share_enabled;
SELECT set_config('marq.bulk_import', 'on', true);
INSERT INTO public.orders (tenant_id, status, currency, total_cents, created_at)
SELECT pg_temp.uid('bb', n), 'paid', 'UAH', CASE WHEN n IN (8, 9) THEN 99999900 WHEN n = 7 THEN 500000 ELSE n * 100000 END,
       now() - make_interval(days => s)
  FROM generate_series(1, 13) n, generate_series(1, 25) s;
-- Demo orders must not move store 1.
INSERT INTO public.orders (tenant_id, status, currency, total_cents, created_at, metadata)
SELECT pg_temp.uid('bb', 1), 'paid', 'UAH', 77777700, now() - interval '1 day', '{"demo":"true"}' FROM generate_series(1, 50);

-- Messages: store 1, 100 Viber messages on one weekday, 10 of them followed by an order in 7 days.
INSERT INTO public.customers (id, tenant_id, email)
SELECT pg_temp.uid('cc', n), pg_temp.uid('bb', 1), 'c' || n || '@test.invalid' FROM generate_series(1, 100) n;
INSERT INTO public.outbound_messages (tenant_id, customer_id, channel, trigger_kind, body, status, sent_at)
SELECT pg_temp.uid('bb', 1), pg_temp.uid('cc', n), 'viber', 'test', 'b', 'sent', now() - interval '20 days'
  FROM generate_series(1, 100) n;
INSERT INTO public.orders (tenant_id, customer_id, status, currency, total_cents, created_at)
SELECT pg_temp.uid('bb', 1), pg_temp.uid('cc', n), 'paid', 'UAH', 100000,
       now() - interval '20 days' + CASE WHEN n <= 10 THEN interval '3 days' ELSE interval '8 days' END
  FROM generate_series(1, 20) n;

SELECT public.refresh_market_benchmarks();
DO $$
DECLARE _v numeric; _n int;
BEGIN
  SELECT value INTO _v FROM public.market_benchmarks WHERE niche = 'clothing' AND region = 'UA' AND metric = 'aov';
  ASSERT _v = 300000, format('middle of five owners: %s', _v);
  SELECT count(*) INTO _n FROM public.market_benchmarks WHERE niche = 'clothing' AND region = 'ALL' AND metric = 'aov';
  ASSERT _n = 0, 'ALL would expose the only PL store';
  SELECT count(*) INTO _n FROM public.market_benchmarks WHERE region = 'PL' OR niche = 'pets';
  ASSERT _n = 0, 'cells with fewer than five owners are never written';
  SELECT value INTO _v FROM public.market_store_metrics WHERE tenant_id = pg_temp.uid('bb', 1) AND metric = 'aov';
  ASSERT _v = 100000, format('demo orders ignored: %s', _v);
  SELECT value INTO _v FROM public.market_store_metrics
   WHERE tenant_id = pg_temp.uid('bb', 1) AND metric = 'viber_conversion' AND dimension = '';
  ASSERT _v = 0.1, format('viber conversion: %s', _v);
  SELECT count(*) INTO _n FROM public.market_store_metrics
   WHERE tenant_id = pg_temp.uid('bb', 1) AND metric = 'viber_conversion';
  ASSERT _n = 2, 'total and one weekday';
END $$;

-- Two stores of one owner count once: without owner 4 only four owners are left.
UPDATE public.tenant_configs SET market_share_enabled = false WHERE tenant_id = pg_temp.uid('bb', 4);
SELECT public.refresh_market_benchmarks();
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.market_benchmarks WHERE region = 'UA' AND metric = 'aov'),
    'five stores of four owners must not be published';
END $$;
UPDATE public.tenant_configs SET market_share_enabled = true WHERE tenant_id = pg_temp.uid('bb', 4);
SELECT public.refresh_market_benchmarks();

-- Access
SELECT set_config('request.jwt.claim.sub', pg_temp.uid('aa', 1)::text, true),
       set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('aa', 1), 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
DO $$
DECLARE _r jsonb; _denied int := 0; _q text;
BEGIN
  _r := public.get_market_radar('bb000000-0000-0000-0000-000000000001');
  ASSERT (SELECT (x->>'own')::numeric = 100000 AND (x->>'market')::numeric = 300000 AND x->>'scope' = 'UA'
            FROM jsonb_array_elements(_r->'rows') x WHERE x->>'metric' = 'aov'), _r::text;
  ASSERT _r::text NOT LIKE '%Secret%' AND _r::text NOT LIKE '%bb0000%', 'no identity in the answer';
  FOREACH _q IN ARRAY ARRAY[
    $q$SELECT public.get_market_radar('bb000000-0000-0000-0000-000000000002')$q$,
    $q$SELECT public.set_market_profile('bb000000-0000-0000-0000-000000000002', 'pets', 'UA', true)$q$,
    $q$SELECT public.market_radar_for('bb000000-0000-0000-0000-000000000002')$q$,
    $q$SELECT public.refresh_market_benchmarks()$q$,
    $q$SELECT public.get_market_overview()$q$,
    $q$SELECT * FROM public.market_store_metrics$q$,
    $q$SELECT * FROM public.market_benchmarks$q$]
  LOOP
    BEGIN EXECUTE _q; EXCEPTION WHEN insufficient_privilege THEN _denied := _denied + 1; END;
  END LOOP;
  ASSERT _denied = 7, format('denied %s of 7', _denied);
  _r := public.set_market_profile('bb000000-0000-0000-0000-000000000001', 'pets', 'UA', false);
  ASSERT _r->>'niche' = 'pets' AND (_r->>'share')::boolean = false, _r::text;
  BEGIN
    PERFORM public.set_market_profile('bb000000-0000-0000-0000-000000000001', 'nonsense', 'UA', true);
    RAISE EXCEPTION 'unknown niche accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
ROLLBACK;
\echo market_benchmarks: ok
