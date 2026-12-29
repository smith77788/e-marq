-- psql -v ON_ERROR_STOP=1 -f supabase/tests/bulk_import.sql   (all migrations applied)
BEGIN;
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-0000000000a1', 'owner@test.invalid');
INSERT INTO public.tenants (id, slug, name, owner_user_id)
VALUES ('00000000-0000-0000-0000-00000000000a', 'imp-a', 'A', '00000000-0000-0000-0000-0000000000a1');
INSERT INTO public.products (id, tenant_id, sku, name, stock, price_cents)
VALUES ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-00000000000a', 'S1', 'Сукня', 7, 100);
INSERT INTO public.import_jobs (id, tenant_id, source_provider, entity_kind, status) VALUES
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-00000000000a', 'csv', 'orders', 'running'),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-00000000000a', 'csv', 'customers', 'running');

SET LOCAL ROLE service_role;
CREATE TEMP TABLE batch AS SELECT '[
  {"externalId":"1","placedAt":"2024-01-10T10:00:00Z","status":"paid","currency":"UAH","totalCents":300,"subtotalCents":300,
   "customer":{"email":"a@x.test","phone":"+380501112233","name":"А"},
   "items":[{"name":"Сукня","sku":"S1","quantity":3,"unitPriceCents":100}]},
  {"externalId":"2","placedAt":"2024-03-10T10:00:00Z","status":"fulfilled","currency":"UAH","totalCents":500,"subtotalCents":500,
   "customer":{"phone":"+380501112233"},"items":[]},
  {"externalId":"3","placedAt":"2024-04-10T10:00:00Z","status":"cancelled","currency":"UAH","totalCents":900,"subtotalCents":900,
   "customer":{"email":"b@x.test","phone":"+380501112233"},"items":[]},
  {"externalId":"4","placedAt":"2024-04-11T10:00:00Z","status":"paid","currency":"UAH","totalCents":900,"subtotalCents":900,
   "customer":{"name":"Гість"},"items":[]}]'::jsonb AS j;

DO $$
DECLARE t uuid := '00000000-0000-0000-0000-00000000000a'; job uuid := '00000000-0000-0000-0000-0000000000e1'; res jsonb; c record;
BEGIN
  res := public.import_batch(t, job, 1, (SELECT j FROM batch), '[{"row":9,"message":"bad"}]');
  ASSERT res = '{"duplicate":false,"imported":4,"failed":1}', res::text;
  -- Lost response: the same batch again changes nothing.
  res := public.import_batch(t, job, 1, (SELECT j FROM batch), '[]');
  ASSERT (res->>'duplicate')::boolean AND (res->>'imported')::int = 4, 'retry';
  -- The same file imported once more updates and does not duplicate.
  PERFORM public.import_batch(t, job, 2, (SELECT j FROM batch), '[]');
  ASSERT (SELECT count(*) FROM public.orders WHERE tenant_id = t) = 4, 'orders duplicated';
  ASSERT (SELECT count(*) FROM public.order_items WHERE tenant_id = t) = 1, 'items duplicated';
  ASSERT (SELECT count(*) FROM public.customers WHERE tenant_id = t) = 2, 'customers';

  SELECT * INTO c FROM public.customers WHERE tenant_id = t AND email = 'a@x.test';
  ASSERT c.total_orders = 2 AND c.total_spent_cents = 800, 'phone match and fulfilled count';
  ASSERT c.last_order_at = '2024-03-10T10:00:00Z' AND c.avg_cycle_days = 60, 'dates';
  ASSERT NOT c.consent_marketing, 'consent must not be assumed';
  ASSERT (SELECT bool_and(created_at < '2025-01-01') FROM public.orders WHERE tenant_id = t), 'original dates';
  ASSERT (SELECT product_id IS NOT NULL FROM public.order_items WHERE tenant_id = t), 'sku match';
  ASSERT (SELECT stock FROM public.products WHERE tenant_id = t) = 7, 'stock moved';
  ASSERT (SELECT COALESCE(sum((to_jsonb(u)->>'orders_count')::int), 0) FROM public.tenant_usage_counters u WHERE tenant_id = t) = 0, 'plan usage';
  ASSERT jsonb_array_length(public.analytics_orders_page(t, '2020-01-01')) = 4, 'analytics page';
  ASSERT public.analytics_orders_page(t, '2020-01-01', '2024-04-10T10:00:00Z',
    (SELECT id FROM public.orders WHERE tenant_id = t AND external_id = '3'))->0->>'totalCents' = '900', 'keyset';

  -- Consent: explicit yes is stored, a later opt-out wins, an old file cannot undo it.
  job := '00000000-0000-0000-0000-0000000000e2';
  PERFORM public.import_batch(t, job, 1, '[{"email":"a@x.test","consentMarketing":true}]');
  ASSERT (SELECT consent_marketing FROM public.customers WHERE id = c.id), 'opt-in';
  PERFORM public.import_batch(t, job, 2, '[{"email":"a@x.test","consentMarketing":false}]');
  PERFORM public.import_batch(t, job, 3, '[{"email":"a@x.test","consentMarketing":true}]');
  ASSERT NOT (SELECT consent_marketing FROM public.customers WHERE id = c.id), 'opt-out must win';

  BEGIN
    PERFORM public.import_batch(t, job, 9, '[]');
    RAISE EXCEPTION 'gap accepted';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM = 'import_batch_out_of_order', SQLERRM;
  END;
END $$;
ROLLBACK;
\echo bulk_import: ok
