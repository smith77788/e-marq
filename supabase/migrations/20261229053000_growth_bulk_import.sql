-- ============================================================================
-- Bulk import of customers and orders (CSV and store connectors).
-- One call = one batch = one transaction. Records are validated and normalised
-- by src/lib/ingestion before they get here.
-- ============================================================================

-- 1. Imported history must not behave like a live sale: no stock movement, no
-- plan limit, no notifications, no legacy customer totals.
DROP TRIGGER IF EXISTS adjust_stock_on_order_status_trg ON public.orders;
CREATE TRIGGER adjust_stock_on_order_status_trg
  BEFORE UPDATE OF status ON public.orders FOR EACH ROW
  WHEN (current_setting('marq.bulk_import', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION public.adjust_stock_on_order_status();

DROP TRIGGER IF EXISTS orders_enforce_limit ON public.orders;
CREATE TRIGGER orders_enforce_limit
  BEFORE INSERT ON public.orders FOR EACH ROW
  WHEN (current_setting('marq.bulk_import', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION public.enforce_orders_limit_and_count();

DROP TRIGGER IF EXISTS orders_upsert_customer ON public.orders;
CREATE TRIGGER orders_upsert_customer
  AFTER INSERT OR UPDATE OF status ON public.orders FOR EACH ROW
  WHEN (current_setting('marq.bulk_import', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION public.upsert_customer_from_order();

DROP TRIGGER IF EXISTS trg_orders_loyalty_award ON public.orders;
CREATE TRIGGER trg_orders_loyalty_award
  AFTER UPDATE OF paid_at ON public.orders FOR EACH ROW
  WHEN (NEW.paid_at IS NOT NULL AND OLD.paid_at IS DISTINCT FROM NEW.paid_at
        AND current_setting('marq.bulk_import', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION public.award_loyalty_points_on_paid();

DROP TRIGGER IF EXISTS trg_tg_notify_owner_new_paid_order ON public.orders;
CREATE TRIGGER trg_tg_notify_owner_new_paid_order
  AFTER INSERT OR UPDATE OF status ON public.orders FOR EACH ROW
  WHEN (current_setting('marq.bulk_import', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION public.tg_notify_owner_on_new_paid_order();

-- 2. Find or create one customer. _current is the customer the order already has:
-- it wins when several customers share a phone, so repeated imports are stable.
-- ---------------------------------------------
CREATE OR REPLACE FUNCTION public._import_upsert_customer(
  _tenant_id uuid, _source text, _c jsonb, _current uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_ext     text := _c->>'externalId';
  v_email   text := lower(_c->>'email');
  v_phone   text := _c->>'phone';
  v_consent boolean := (_c->>'consentMarketing')::boolean;
  v_id      uuid;
BEGIN
  IF v_ext IS NOT NULL THEN
    SELECT id INTO v_id FROM public.customers
     WHERE tenant_id = _tenant_id AND source = _source AND external_id = v_ext;
  END IF;
  IF v_id IS NULL AND v_email IS NOT NULL THEN
    SELECT id INTO v_id FROM public.customers
     WHERE tenant_id = _tenant_id AND lower(email) = v_email;
  END IF;
  -- A shared phone with a different e-mail is a different person.
  IF v_id IS NULL AND v_phone IS NOT NULL THEN
    SELECT id INTO v_id FROM public.customers
     WHERE tenant_id = _tenant_id AND phone = v_phone AND (email IS NULL OR v_email IS NULL)
     ORDER BY (id = _current) DESC NULLS LAST, created_at, id LIMIT 1;
  END IF;

  IF v_id IS NULL THEN
    IF v_ext IS NULL AND v_email IS NULL AND v_phone IS NULL THEN RETURN NULL; END IF;
    INSERT INTO public.customers
      (tenant_id, source, external_id, email, phone, name, telegram_username, consent_marketing, metadata, created_at)
    VALUES
      (_tenant_id, _source, v_ext, v_email, v_phone, _c->>'name', _c->>'telegramUsername',
       COALESCE(v_consent, false),
       jsonb_build_object('import_source', _source, 'consent_unknown', v_consent IS NULL), clock_timestamp())
    RETURNING id INTO v_id;
    RETURN v_id;
  END IF;

  -- Fill gaps, never overwrite. An opt-out always wins; an opt-in counts only
  -- while consent has never been known, so an old file cannot undo an unsubscribe.
  UPDATE public.customers c
     SET email = CASE WHEN c.email IS NULL AND NOT EXISTS (
                        SELECT 1 FROM public.customers x WHERE x.tenant_id = _tenant_id AND lower(x.email) = v_email)
                      THEN v_email ELSE c.email END,
         phone = COALESCE(c.phone, v_phone),
         name = COALESCE(c.name, _c->>'name'),
         telegram_username = COALESCE(c.telegram_username, _c->>'telegramUsername'),
         source = CASE WHEN c.external_id IS NULL AND v_ext IS NOT NULL THEN _source ELSE c.source END,
         external_id = COALESCE(c.external_id, v_ext),
         consent_marketing = CASE
           WHEN v_consent IS FALSE THEN false
           WHEN v_consent AND c.metadata->>'consent_unknown' = 'true' THEN true
           ELSE c.consent_marketing END,
         metadata = CASE WHEN v_consent IS NOT NULL
                         THEN c.metadata || '{"consent_unknown": false}' ELSE c.metadata END
   WHERE c.id = v_id;
  RETURN v_id;
END;
$$;

-- 3. One batch ------------------------------------------------------------------
-- _batch_no starts at 1 and must follow the last one stored. Sending a stored
-- batch again changes nothing, so the client can retry after a lost response.
CREATE OR REPLACE FUNCTION public.import_batch(
  _tenant_id uuid, _job_id uuid, _batch_no integer, _records jsonb, _rejected jsonb DEFAULT '[]')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job       public.import_jobs;
  v_last      integer;
  r           jsonb;
  v_customer  uuid;
  v_previous  uuid;
  v_order     uuid;
  v_ordered   timestamptz;
  v_status    public.order_status;
  v_touched   uuid[] := '{}';
BEGIN
  -- Serialises imports of one workspace, so two files cannot create the same customer.
  PERFORM pg_advisory_xact_lock(hashtextextended('marq.import:' || _tenant_id, 0));

  SELECT * INTO v_job FROM public.import_jobs WHERE id = _job_id AND tenant_id = _tenant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'import_job_not_found'; END IF;
  v_last := COALESCE((v_job.metadata->>'last_batch')::integer, 0);
  IF _batch_no <= v_last THEN
    RETURN jsonb_build_object('duplicate', true, 'imported', v_job.rows_imported, 'failed', v_job.rows_failed);
  END IF;
  IF v_job.status <> 'running' THEN RAISE EXCEPTION 'import_job_not_running'; END IF;
  IF _batch_no <> v_last + 1 THEN RAISE EXCEPTION 'import_batch_out_of_order'; END IF;

  PERFORM set_config('marq.bulk_import', 'on', true);

  FOR r IN SELECT value FROM jsonb_array_elements(_records) LOOP
    IF v_job.entity_kind = 'customers' THEN
      v_touched := v_touched || public._import_upsert_customer(_tenant_id, v_job.source_provider, r, NULL);
      CONTINUE;
    END IF;

    v_status := (r->>'status')::public.order_status;
    v_ordered := (r->>'placedAt')::timestamptz;

    SELECT id, customer_id INTO v_order, v_previous FROM public.orders
     WHERE tenant_id = _tenant_id AND COALESCE(source, '') = v_job.source_provider
       AND external_id = r->>'externalId';
    v_customer := public._import_upsert_customer(_tenant_id, v_job.source_provider, r->'customer', v_previous);

    IF v_order IS NULL THEN
      INSERT INTO public.orders
        (tenant_id, customer_id, customer_email, customer_phone, customer_name, status, payment_status,
         payment_method, total_cents, subtotal_cents, currency, created_at, paid_at, metadata)
      VALUES
        (_tenant_id, v_customer, r->'customer'->>'email', r->'customer'->>'phone', r->'customer'->>'name',
         v_status, CASE WHEN v_status = 'fulfilled' THEN 'paid' ELSE v_status::text END,
         'manual', (r->>'totalCents')::integer, (r->>'subtotalCents')::integer, r->>'currency', v_ordered,
         CASE WHEN v_status IN ('paid', 'fulfilled', 'refunded') THEN v_ordered END,
         jsonb_build_object('external_id', r->>'externalId', 'import_source', v_job.source_provider,
                            'import_job_id', _job_id))
      RETURNING id INTO v_order;
    ELSE
      UPDATE public.orders o
         SET customer_id = COALESCE(v_customer, o.customer_id),
             customer_email = COALESCE(r->'customer'->>'email', o.customer_email),
             customer_phone = COALESCE(r->'customer'->>'phone', o.customer_phone),
             customer_name = COALESCE(r->'customer'->>'name', o.customer_name),
             status = v_status,
             payment_status = CASE WHEN v_status = 'fulfilled' THEN 'paid' ELSE v_status::text END,
             total_cents = (r->>'totalCents')::integer,
             subtotal_cents = (r->>'subtotalCents')::integer,
             currency = r->>'currency',
             created_at = v_ordered,
             paid_at = CASE WHEN v_status IN ('paid', 'fulfilled', 'refunded') THEN v_ordered END,
             metadata = o.metadata || jsonb_build_object('import_job_id', _job_id)
       WHERE o.id = v_order;
    END IF;

    -- A file without line items must not erase items imported earlier.
    IF jsonb_array_length(r->'items') > 0 THEN
      DELETE FROM public.order_items WHERE order_id = v_order;
      INSERT INTO public.order_items
        (order_id, tenant_id, product_id, product_name, sku, quantity, unit_price_cents, total_cents, created_at)
      SELECT v_order, _tenant_id,
             COALESCE(
               (SELECT p.id FROM public.products p WHERE p.tenant_id = _tenant_id AND p.sku = i->>'sku'),
               -- By name only when exactly one product has it.
               (SELECT min(p.id::text)::uuid FROM public.products p
                 WHERE i->>'sku' IS NULL AND p.tenant_id = _tenant_id AND lower(p.name) = lower(i->>'name')
                HAVING count(*) = 1)),
             i->>'name', i->>'sku', (i->>'quantity')::integer, (i->>'unitPriceCents')::integer,
             LEAST((i->>'quantity')::bigint * (i->>'unitPriceCents')::bigint, 2147483647)::integer, v_ordered
        FROM jsonb_array_elements(r->'items') WITH ORDINALITY AS t(i, n) ORDER BY n;
    END IF;

    v_touched := v_touched || v_customer || CASE WHEN v_previous IS DISTINCT FROM v_customer THEN v_previous END;
  END LOOP;

  PERFORM public.recompute_customer_stats(
    ARRAY(SELECT DISTINCT x FROM unnest(v_touched) x WHERE x IS NOT NULL));

  UPDATE public.import_jobs
     SET rows_total = rows_total + jsonb_array_length(_records) + jsonb_array_length(_rejected),
         rows_imported = rows_imported + jsonb_array_length(_records),
         rows_failed = rows_failed + jsonb_array_length(_rejected),
         -- The first 100 rejected rows are enough to fix a file.
         error_summary = (SELECT COALESCE(jsonb_agg(e), '[]') FROM (
           SELECT e FROM jsonb_array_elements(error_summary || _rejected) WITH ORDINALITY t(e, n)
            ORDER BY n LIMIT 100) s),
         metadata = metadata || jsonb_build_object('last_batch', _batch_no)
   WHERE id = _job_id RETURNING * INTO v_job;

  RETURN jsonb_build_object('duplicate', false, 'imported', v_job.rows_imported, 'failed', v_job.rows_failed);
END;
$$;

-- 4. Data for the analytics engine: keyset pages of orders with their lines ----
CREATE OR REPLACE FUNCTION public.analytics_orders_page(
  _tenant_id uuid, _since timestamptz, _after_at timestamptz DEFAULT NULL, _after_id uuid DEFAULT NULL,
  _limit integer DEFAULT 5000)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', o.id, 'customerId', o.customer_id, 'placedAt', o.created_at, 'status', o.status,
           'currency', o.currency, 'totalCents', o.total_cents, 'items', COALESCE(i.items, '[]'))
         ORDER BY o.created_at, o.id), '[]')
    FROM (SELECT * FROM public.orders
           WHERE tenant_id = _tenant_id AND created_at >= _since
             AND (_after_at IS NULL OR (created_at, id) > (_after_at, _after_id))
           ORDER BY created_at, id LIMIT LEAST(_limit, 5000)) o
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
               'productKey', COALESCE(oi.product_id::text, 'sku:' || NULLIF(oi.sku, ''), 'name:' || lower(oi.product_name)),
               'name', oi.product_name, 'quantity', oi.quantity, 'unitPriceCents', oi.unit_price_cents)
             ORDER BY oi.id) AS items
        FROM public.order_items oi WHERE oi.order_id = o.id) i ON true;
$$;

REVOKE ALL ON FUNCTION public._import_upsert_customer(uuid, text, jsonb, uuid),
  public.import_batch(uuid, uuid, integer, jsonb, jsonb),
  public.analytics_orders_page(uuid, timestamptz, timestamptz, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_batch(uuid, uuid, integer, jsonb, jsonb),
  public.analytics_orders_page(uuid, timestamptz, timestamptz, uuid, integer) TO service_role;

CREATE INDEX IF NOT EXISTS idx_products_tenant_lower_name ON public.products (tenant_id, lower(name));

-- 5. Indexes from 20260610000004, which fails as a whole because its
-- ai_insights.dedup_key column does not exist.
CREATE INDEX IF NOT EXISTS idx_outbound_messages_related_product
  ON public.outbound_messages (related_product_id) WHERE related_product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_product_affinity_product_a ON public.product_affinity (product_a_id);
CREATE INDEX IF NOT EXISTS idx_product_affinity_product_b ON public.product_affinity (product_b_id);
CREATE INDEX IF NOT EXISTS idx_content_performance_page
  ON public.content_performance (page_id) WHERE page_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_decision_queue_status_expires
  ON public.decision_queue (status, expires_at) WHERE status IN ('pending', 'approved');
CREATE INDEX IF NOT EXISTS idx_cart_recovery_attempts_session ON public.cart_recovery_attempts (session_id);
CREATE INDEX IF NOT EXISTS idx_loyalty_transactions_order
  ON public.loyalty_transactions (order_id) WHERE order_id IS NOT NULL;
