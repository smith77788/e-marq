-- AI storefront: what outside shopping agents (ChatGPT, Perplexity, any MCP client) may see and do.
--
-- Every function that reads the catalogue returns an explicit list of public columns. Cost prices,
-- margins, metadata, supplier ids and customer data are never selected, so they cannot leak.
-- Orders and margin checks are delegated to place_storefront_order and quote_storefront_discount,
-- which other migrations own. When either is missing, the functions here refuse and change nothing.

CREATE TABLE IF NOT EXISTS public.ai_storefront_settings (
  tenant_id        uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  catalog_enabled  boolean NOT NULL DEFAULT true,
  ordering_enabled boolean NOT NULL DEFAULT true,
  -- 0 means no discounts: a price cut needs the owner's explicit decision.
  max_discount_pct integer NOT NULL DEFAULT 0 CHECK (max_discount_pct BETWEEN 0 AND 50),
  offer_minutes    integer NOT NULL DEFAULT 60 CHECK (offer_minutes BETWEEN 10 AND 1440),
  sender_city_ref  text CHECK (length(sender_city_ref) <= 64),
  sender_city_name text CHECK (length(sender_city_name) <= 200),
  handling_days    integer NOT NULL DEFAULT 1 CHECK (handling_days BETWEEN 0 AND 14),
  updated_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ai_storefront_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_storefront_settings FROM anon, authenticated;
GRANT SELECT ON public.ai_storefront_settings TO authenticated;
GRANT ALL ON public.ai_storefront_settings TO service_role;
DROP POLICY IF EXISTS ai_storefront_settings_member_read ON public.ai_storefront_settings;
CREATE POLICY ai_storefront_settings_member_read ON public.ai_storefront_settings
  FOR SELECT TO authenticated
  USING (public.is_super_admin() OR public.is_tenant_member(tenant_id));


-- Owner's decision about the AI channel, with its audit record in the same transaction.
CREATE OR REPLACE FUNCTION public.save_ai_storefront_settings(
  _tenant_id uuid,
  _catalog_enabled boolean,
  _ordering_enabled boolean,
  _max_discount_pct integer,
  _offer_minutes integer,
  _handling_days integer,
  _sender_city_ref text DEFAULT NULL,
  _sender_city_name text DEFAULT NULL
) RETURNS public.ai_storefront_settings
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_before jsonb;
  v_row public.ai_storefront_settings;
BEGIN
  IF auth.uid() IS NULL OR NOT (public.is_super_admin() OR public.is_tenant_admin(_tenant_id)) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT to_jsonb(s) INTO v_before FROM ai_storefront_settings s WHERE s.tenant_id = _tenant_id FOR UPDATE;

  INSERT INTO ai_storefront_settings AS s (
    tenant_id, catalog_enabled, ordering_enabled, max_discount_pct, offer_minutes,
    handling_days, sender_city_ref, sender_city_name, updated_by, updated_at
  ) VALUES (
    _tenant_id, _catalog_enabled, _ordering_enabled, _max_discount_pct, _offer_minutes,
    _handling_days, nullif(trim(_sender_city_ref), ''), nullif(trim(_sender_city_name), ''),
    auth.uid(), now()
  )
  ON CONFLICT (tenant_id) DO UPDATE SET
    catalog_enabled = EXCLUDED.catalog_enabled,
    ordering_enabled = EXCLUDED.ordering_enabled,
    max_discount_pct = EXCLUDED.max_discount_pct,
    offer_minutes = EXCLUDED.offer_minutes,
    handling_days = EXCLUDED.handling_days,
    sender_city_ref = EXCLUDED.sender_city_ref,
    sender_city_name = EXCLUDED.sender_city_name,
    updated_by = EXCLUDED.updated_by,
    updated_at = EXCLUDED.updated_at
  RETURNING s.* INTO v_row;

  -- Offers issued under the previous decision stop working once the owner lowers the limit.
  UPDATE promotions SET is_active = false, updated_at = now()
  WHERE tenant_id = _tenant_id AND agent = 'ai_storefront' AND is_active
    AND (value > _max_discount_pct OR NOT _catalog_enabled);

  INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, entity_type, entity_id, action, before, after)
  VALUES (_tenant_id, auth.uid(), 'user', 'ai_storefront_settings', _tenant_id::text,
          'ai_storefront.settings_saved', v_before, to_jsonb(v_row));
  RETURN v_row;
END $$;
REVOKE ALL ON FUNCTION public.save_ai_storefront_settings(uuid, boolean, boolean, integer, integer, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_ai_storefront_settings(uuid, boolean, boolean, integer, integer, integer, text, text) TO authenticated;


-- Public shops. _shop is a slug or an id; NULL lists every shop with an open catalogue.
CREATE OR REPLACE FUNCTION public.list_ai_catalog_shops(
  _shop text DEFAULT NULL, _limit integer DEFAULT 50, _offset integer DEFAULT 0
) RETURNS TABLE (
  tenant_id uuid, slug text, brand_name text, description text, product_count bigint,
  ordering_enabled boolean, offers_discounts boolean, payment_methods text[],
  sender_city_ref text, sender_city_name text, handling_days integer
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.slug, coalesce(nullif(c.brand_name, ''), t.name), nullif(c.seo->>'description', ''),
         n.cnt, coalesce(s.ordering_enabled, true), coalesce(s.max_discount_pct, 0) > 0,
         array_remove(ARRAY[
           CASE WHEN coalesce(p.cfg->>'manual_enabled', 'true') <> 'false' THEN 'manual' END,
           CASE WHEN p.cfg->>'liqpay_enabled' = 'true' THEN 'liqpay' END,
           CASE WHEN p.cfg->>'wayforpay_enabled' = 'true' THEN 'wayforpay' END,
           CASE WHEN p.cfg->>'monobank_enabled' = 'true' THEN 'monobank' END
         ], NULL),
         s.sender_city_ref, s.sender_city_name, coalesce(s.handling_days, 1)
  FROM tenants t
  LEFT JOIN tenant_configs c ON c.tenant_id = t.id
  LEFT JOIN ai_storefront_settings s ON s.tenant_id = t.id
  CROSS JOIN LATERAL (SELECT coalesce(c.features->'payments', '{}'::jsonb) AS cfg) p
  CROSS JOIN LATERAL (
    SELECT count(*) AS cnt FROM products pr
    WHERE pr.tenant_id = t.id AND pr.is_active AND pr.price_cents > 0
  ) n
  WHERE t.status = 'active' AND coalesce(s.catalog_enabled, true)
    AND (CASE WHEN _shop IS NULL THEN n.cnt > 0
              ELSE t.slug = lower(trim(_shop)) OR t.id::text = lower(trim(_shop)) END)
  ORDER BY t.slug
  LIMIT least(greatest(coalesce(_limit, 50), 1), 200) OFFSET greatest(coalesce(_offset, 0), 0);
$$;
REVOKE ALL ON FUNCTION public.list_ai_catalog_shops(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_ai_catalog_shops(text, integer, integer) TO service_role;


-- Splits an option value such as "EU 42 / 26.5 см" into comparable words.
CREATE OR REPLACE FUNCTION public._ai_catalog_words(_value text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT coalesce(array_agg(w), '{}')
  FROM (SELECT trim(both '.' FROM x) AS w
        FROM regexp_split_to_table(replace(lower(coalesce(_value, '')), ',', '.'), '[^[:alnum:].]+') x) q
  WHERE w <> '';
$$;
REVOKE ALL ON FUNCTION public._ai_catalog_words(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._ai_catalog_words(text) TO service_role;


-- Catalogue search. Prices and stock are read live from products and product_variants.
-- With a size, only variants of that size decide the price and availability of a product.
CREATE OR REPLACE FUNCTION public.search_ai_catalog(
  _tenant_id uuid DEFAULT NULL,
  _query text DEFAULT NULL,
  _size text DEFAULT NULL,
  _min_price_cents integer DEFAULT NULL,
  _max_price_cents integer DEFAULT NULL,
  _currency text DEFAULT NULL,
  _in_stock_only boolean DEFAULT true,
  _product_id uuid DEFAULT NULL,
  _limit integer DEFAULT 20,
  _offset integer DEFAULT 0
) RETURNS TABLE (total_count bigint, item jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  -- Word endings change in Ukrainian and Russian, so longer words are compared without the last two letters.
  v_terms text[] := ARRAY(
    SELECT DISTINCT CASE WHEN length(w) >= 5 THEN left(w, length(w) - 2) ELSE w END
    FROM unnest(_ai_catalog_words(left(_query, 200))) w WHERE length(w) >= 2 LIMIT 12);
  v_size text[] := _ai_catalog_words(left(_size, 40));
BEGIN
  RETURN QUERY
  WITH base AS (
    SELECT p.id, p.tenant_id, t.slug, coalesce(nullif(c.brand_name, ''), t.name) AS brand,
           p.name, p.description, p.price_cents, p.compare_at_price_cents, upper(p.currency) AS currency,
           p.stock, p.image_url, p.tags, p.updated_at, v.variants, v.has_any,
           v.match_count, v.min_price, v.max_stock,
           (SELECT count(*) FROM unnest(v_terms) term
            WHERE position(term IN lower(p.name || ' ' || array_to_string(p.tags, ' ') || ' ' ||
                                         coalesce(v.option_text, ''))) > 0) AS strong_hits,
           (SELECT count(*) FROM unnest(v_terms) term
            WHERE position(term IN lower(p.name || ' ' || array_to_string(p.tags, ' ') || ' ' ||
                                         coalesce(v.option_text, '') || ' ' || coalesce(p.description, ''))) > 0) AS hits
    FROM products p
    JOIN tenants t ON t.id = p.tenant_id AND t.status = 'active'
    LEFT JOIN tenant_configs c ON c.tenant_id = t.id
    LEFT JOIN ai_storefront_settings s ON s.tenant_id = t.id
    CROSS JOIN LATERAL (
      SELECT count(*) > 0 AS has_any,
             string_agg(concat_ws(' ', pv.option_1_value, pv.option_2_value, pv.option_3_value), ' ') AS option_text,
             count(*) FILTER (WHERE m.ok) AS match_count,
             coalesce(min(pv.price_cents) FILTER (WHERE m.ok AND pv.stock > 0),
                      min(pv.price_cents) FILTER (WHERE m.ok)) AS min_price,
             max(pv.stock) FILTER (WHERE m.ok) AS max_stock,
             coalesce(jsonb_agg(jsonb_build_object(
               'id', pv.id, 'price_cents', pv.price_cents, 'compare_at_price_cents', pv.compare_at_price_cents,
               'stock', pv.stock, 'image_url', pv.image_url,
               'options', jsonb_strip_nulls(jsonb_build_array(
                 jsonb_build_object('name', pv.option_1_name, 'value', pv.option_1_value),
                 jsonb_build_object('name', pv.option_2_name, 'value', pv.option_2_value),
                 jsonb_build_object('name', pv.option_3_name, 'value', pv.option_3_value)))
             ) ORDER BY pv.created_at, pv.id) FILTER (WHERE m.ok), '[]'::jsonb) AS variants
      FROM product_variants pv
      CROSS JOIN LATERAL (SELECT cardinality(v_size) = 0 OR
        _ai_catalog_words(concat_ws(' ', pv.option_1_value, pv.option_2_value, pv.option_3_value)) @> v_size AS ok) m
      WHERE pv.product_id = p.id AND pv.tenant_id = p.tenant_id AND pv.is_active AND pv.price_cents > 0
    ) v
    WHERE p.is_active AND p.price_cents > 0
      AND coalesce(s.catalog_enabled, true)
      AND (_tenant_id IS NULL OR p.tenant_id = _tenant_id)
      AND (_product_id IS NULL OR p.id = _product_id)
      AND (_currency IS NULL OR upper(p.currency) = upper(_currency))
  ), matched AS (
    SELECT b.*, CASE WHEN b.has_any THEN b.min_price ELSE b.price_cents END AS eff_price,
           CASE WHEN b.has_any THEN coalesce(b.max_stock, 0) ELSE b.stock END AS eff_stock
    FROM base b
    WHERE (cardinality(v_terms) = 0 OR b.hits * 2 >= cardinality(v_terms))
      AND (cardinality(v_size) = 0
           OR (b.has_any AND b.match_count > 0)
           OR (NOT b.has_any AND _ai_catalog_words(b.name || ' ' || array_to_string(b.tags, ' ')) @> v_size))
  ), filtered AS (
    SELECT m.*, count(*) OVER () AS total FROM matched m
    WHERE (_min_price_cents IS NULL OR m.eff_price >= _min_price_cents)
      AND (_max_price_cents IS NULL OR m.eff_price <= _max_price_cents)
      AND (NOT coalesce(_in_stock_only, true) OR m.eff_stock > 0)
  )
  SELECT f.total, jsonb_build_object(
    'id', f.id, 'shop_id', f.tenant_id, 'shop_slug', f.slug, 'shop_name', f.brand,
    'name', f.name, 'description', left(f.description, 5000), 'price_cents', f.eff_price,
    'compare_at_price_cents', f.compare_at_price_cents, 'currency', f.currency, 'stock', f.eff_stock,
    'image_url', f.image_url, 'tags', to_jsonb(f.tags), 'has_variants', f.has_any,
    'variants', f.variants, 'updated_at', f.updated_at)
  FROM filtered f
  ORDER BY f.strong_hits DESC, f.hits DESC, (f.eff_stock > 0) DESC, f.eff_price, f.id
  LIMIT least(greatest(coalesce(_limit, 20), 1), 100) OFFSET greatest(coalesce(_offset, 0), 0);
END $$;
REVOKE ALL ON FUNCTION public.search_ai_catalog(uuid, text, text, integer, integer, text, boolean, uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_ai_catalog(uuid, text, text, integer, integer, text, boolean, uuid, integer, integer) TO service_role;


-- Personal discount: a single-use code bound to these products and valid for a short time.
-- Items that sell slowly (stock covers more than 60 days) get the owner's full limit, other carts half of it.
-- It is all or nothing. A discount trimmed to the margin floor would let a caller work out the cost price,
-- so when the margin guard does not accept the whole percentage there is no offer and no reason is given.
CREATE OR REPLACE FUNCTION public.create_ai_discount_offer(_tenant_id uuid, _items jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_none constant jsonb := jsonb_build_object('offered', false);
  v_set ai_storefront_settings;
  v_ids uuid[];
  v_count integer;
  v_currencies integer;
  v_subtotal bigint;
  v_slow boolean;
  v_pct integer;
  v_expected bigint;
  v_code text;
  v_ends timestamptz;
  v_quote jsonb;
BEGIN
  SELECT s.* INTO v_set FROM ai_storefront_settings s JOIN tenants t ON t.id = s.tenant_id
  WHERE s.tenant_id = _tenant_id AND s.catalog_enabled AND t.status = 'active';
  IF NOT FOUND OR v_set.max_discount_pct = 0 THEN RETURN v_none; END IF;
  IF jsonb_typeof(_items) IS DISTINCT FROM 'array' OR jsonb_array_length(_items) NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'invalid_items';
  END IF;

  WITH i AS (
    SELECT (x->>'product_id')::uuid AS product_id, sum((x->>'quantity')::integer) AS qty
    FROM jsonb_array_elements(_items) x GROUP BY 1
  ), sold AS (
    SELECT oi.product_id, sum(oi.quantity) AS units FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.tenant_id = _tenant_id AND o.status IN ('paid', 'fulfilled')
      AND o.created_at >= now() - interval '30 days' AND oi.product_id IN (SELECT product_id FROM i)
    GROUP BY 1
  )
  SELECT array_agg(p.id), count(*), count(DISTINCT p.currency), sum(p.price_cents::bigint * i.qty),
         bool_and(p.stock > 2 * coalesce(sold.units, 0))
  INTO v_ids, v_count, v_currencies, v_subtotal, v_slow
  FROM i JOIN products p ON p.id = i.product_id AND p.tenant_id = _tenant_id AND p.is_active AND p.price_cents > 0
  LEFT JOIN sold ON sold.product_id = p.id
  WHERE i.qty BETWEEN 1 AND 99;
  IF v_count <> (SELECT count(DISTINCT x->>'product_id') FROM jsonb_array_elements(_items) x) THEN
    RAISE EXCEPTION 'invalid_product';
  END IF;
  IF v_currencies <> 1 THEN RETURN v_none; END IF;

  v_pct := CASE WHEN v_slow THEN v_set.max_discount_pct ELSE v_set.max_discount_pct / 2 END;
  IF v_pct < 1 THEN RETURN v_none; END IF;

  -- One caller at a time per shop, so the hourly limit holds under parallel requests.
  PERFORM pg_advisory_xact_lock(hashtextextended('ai_offer:' || _tenant_id, 0));
  DELETE FROM promotions WHERE tenant_id = _tenant_id AND agent = 'ai_storefront'
    AND times_used = 0 AND ends_at < now() - interval '1 hour';
  IF (SELECT count(*) FROM promotions WHERE tenant_id = _tenant_id AND agent = 'ai_storefront'
        AND created_at > now() - interval '1 hour') >= 300 THEN
    RETURN v_none;
  END IF;

  v_code := 'AI-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  v_ends := now() + make_interval(mins => v_set.offer_minutes);
  v_expected := floor(v_subtotal * v_pct / 100.0);
  BEGIN
    INSERT INTO promotions (tenant_id, code, name, promo_type, value, applies_to_product_ids,
                            starts_at, ends_at, usage_limit, usage_per_customer, agent, is_active)
    VALUES (_tenant_id, v_code, 'Персональна пропозиція через ШІ-помічника', 'percent_off', v_pct, v_ids,
            now(), v_ends, 1, 1, 'ai_storefront', true);
    v_quote := public.quote_storefront_discount(
      _tenant_id => _tenant_id, _items => _items, _promo_code => v_code,
      _customer_email => NULL::text, _loyalty_redeem_points => NULL::integer);
    IF coalesce((v_quote->>'discount_cents')::bigint, 0) < v_expected THEN
      RAISE EXCEPTION 'margin_guard_refused' USING ERRCODE = 'P0A01';
    END IF;
  EXCEPTION
    -- Both cases undo the INSERT above: the guard refused, or the guard is not installed.
    WHEN SQLSTATE 'P0A01' OR undefined_function THEN RETURN v_none;
  END;

  INSERT INTO audit_log (tenant_id, actor_type, entity_type, entity_id, action, after)
  VALUES (_tenant_id, 'agent', 'promotion', v_code, 'ai_storefront.discount_offered',
          jsonb_build_object('percent', v_pct, 'product_ids', to_jsonb(v_ids), 'ends_at', v_ends,
                             'approved_by', v_set.updated_by, 'approved_at', v_set.updated_at));
  RETURN jsonb_build_object('offered', true, 'code', v_code, 'percent', v_pct, 'expires_at', v_ends,
                            'discount_cents', (v_quote->>'discount_cents')::bigint,
                            'total_cents', v_subtotal - (v_quote->>'discount_cents')::bigint);
END $$;
REVOKE ALL ON FUNCTION public.create_ai_discount_offer(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_ai_discount_offer(uuid, jsonb) TO service_role;


CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_ai_idempotency
  ON public.orders (tenant_id, (metadata->>'ai_idempotency_key'))
  WHERE metadata->>'ai_idempotency_key' IS NOT NULL;

-- Order placed by a buyer's assistant. It is unpaid: the buyer pays on the shop's own page.
-- Totals, stock and discounts come from place_storefront_order; this adds sizes, limits and the audit record.
CREATE OR REPLACE FUNCTION public.place_ai_storefront_order(
  _tenant_id uuid,
  _customer_name text,
  _customer_email text,
  _customer_phone text,
  _items jsonb,
  _payment_method text,
  _shipping jsonb,
  _idempotency_key text,
  _promo_code text DEFAULT NULL,
  _agent_name text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email text := lower(trim(_customer_email));
  v_item record;
  v_has_variants boolean;
  v_variant product_variants;
  v_result jsonb;
  v_order orders;
  v_token text;
BEGIN
  IF length(coalesce(_idempotency_key, '')) < 16 THEN RAISE EXCEPTION 'invalid_idempotency_key'; END IF;
  IF NOT EXISTS (SELECT 1 FROM list_ai_catalog_shops(_tenant_id::text) s
                 WHERE s.ordering_enabled AND _payment_method = ANY (s.payment_methods)) THEN
    RAISE EXCEPTION 'ordering_unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ai_order:' || _tenant_id, 0));

  SELECT * INTO v_order FROM orders
  WHERE tenant_id = _tenant_id AND metadata->>'ai_idempotency_key' = _idempotency_key;
  IF FOUND THEN
    -- The key alone must not open someone else's order.
    IF v_order.customer_email IS DISTINCT FROM v_email THEN RAISE EXCEPTION 'invalid_idempotency_key'; END IF;
    RETURN jsonb_build_object('order_id', v_order.id, 'access_token', to_jsonb(v_order)->>'access_token',
      'total_cents', v_order.total_cents, 'currency', v_order.currency, 'repeat', true);
  END IF;

  -- Unpaid orders hold stock, so a script cannot be allowed to reserve the whole shop.
  IF (SELECT count(*) FROM orders WHERE tenant_id = _tenant_id AND status = 'pending'
        AND metadata->>'channel' = 'ai_agent' AND created_at > now() - interval '24 hours') >= 20
     OR (SELECT count(*) FROM orders WHERE tenant_id = _tenant_id AND status = 'pending'
        AND metadata->>'channel' = 'ai_agent' AND customer_email = v_email
        AND created_at > now() - interval '24 hours') >= 3 THEN
    RAISE EXCEPTION 'too_many_unpaid_orders';
  END IF;

  IF jsonb_typeof(_items) IS DISTINCT FROM 'array' OR jsonb_array_length(_items) NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'invalid_items';
  END IF;
  IF (SELECT count(DISTINCT x->>'product_id') <> count(*) FROM jsonb_array_elements(_items) x) THEN
    RAISE EXCEPTION 'duplicate_product';
  END IF;

  FOR v_item IN SELECT (x->>'product_id')::uuid AS product_id, nullif(x->>'variant_id', '')::uuid AS variant_id,
                       (x->>'quantity')::integer AS qty FROM jsonb_array_elements(_items) x LOOP
    IF v_item.qty IS NULL OR v_item.qty NOT BETWEEN 1 AND 10 THEN RAISE EXCEPTION 'invalid_quantity'; END IF;
    SELECT EXISTS (SELECT 1 FROM product_variants WHERE product_id = v_item.product_id
                   AND tenant_id = _tenant_id AND is_active) INTO v_has_variants;
    IF v_has_variants AND v_item.variant_id IS NULL THEN RAISE EXCEPTION 'variant_required'; END IF;
    IF v_item.variant_id IS NOT NULL THEN
      UPDATE product_variants v SET stock = v.stock - v_item.qty
      WHERE v.id = v_item.variant_id AND v.product_id = v_item.product_id AND v.tenant_id = _tenant_id
        AND v.is_active AND v.stock >= v_item.qty RETURNING v.* INTO v_variant;
      IF NOT FOUND THEN RAISE EXCEPTION 'insufficient_stock'; END IF;
      -- place_storefront_order charges the product price, so a variant priced differently cannot go through it.
      IF NOT EXISTS (SELECT 1 FROM products p WHERE p.id = v_item.product_id AND p.price_cents = v_variant.price_cents) THEN
        RAISE EXCEPTION 'variant_price_differs';
      END IF;
    END IF;
  END LOOP;

  BEGIN
    SELECT to_jsonb(public.place_storefront_order(
      _tenant_id => _tenant_id, _customer_name => _customer_name, _customer_email => v_email, _items => _items,
      _payment_method => _payment_method, _shipping => _shipping, _promo_code => _promo_code,
      _loyalty_redeem_points => NULL::integer)) INTO v_result;
  EXCEPTION WHEN undefined_function OR ambiguous_function THEN
    -- The checkout repair is not installed: old overloads make the call ambiguous.
    RAISE EXCEPTION 'checkout_not_ready';
  END;
  v_token := CASE WHEN jsonb_typeof(v_result) = 'object' THEN v_result->>'access_token' END;
  -- Without a token the buyer could not open the payment page. The exception undoes the order.
  IF v_token IS NULL THEN RAISE EXCEPTION 'checkout_not_ready'; END IF;

  UPDATE orders SET customer_phone = _customer_phone,
    metadata = metadata || jsonb_build_object('channel', 'ai_agent', 'ai_idempotency_key', _idempotency_key,
      'ai_agent_name', left(coalesce(nullif(trim(_agent_name), ''), 'unknown'), 80), 'ai_variant_stock_held', true)
  WHERE id = (v_result->>'order_id')::uuid AND tenant_id = _tenant_id RETURNING * INTO v_order;
  -- The code was valid when offered. If it no longer applies, the buyer must see the new total first.
  IF nullif(trim(_promo_code), '') IS NOT NULL AND v_order.discount_cents = 0 THEN
    RAISE EXCEPTION 'promo_expired';
  END IF;

  UPDATE order_items oi SET variant_id = v.id, sku = coalesce(v.sku, oi.sku),
    product_name = oi.product_name || coalesce(' (' || nullif(concat_ws(', ', v.option_1_value, v.option_2_value, v.option_3_value), '') || ')', '')
  FROM jsonb_array_elements(_items) x JOIN product_variants v ON v.id = nullif(x->>'variant_id', '')::uuid
  WHERE oi.order_id = v_order.id AND oi.product_id = v.product_id;

  INSERT INTO audit_log (tenant_id, actor_type, entity_type, entity_id, action, after)
  VALUES (_tenant_id, 'agent', 'order', v_order.id::text, 'ai_storefront.order_placed',
          jsonb_build_object('total_cents', v_order.total_cents, 'discount_cents', v_order.discount_cents,
            'currency', v_order.currency, 'agent', v_order.metadata->>'ai_agent_name', 'promo_code', v_order.promo_code));
  RETURN jsonb_build_object('order_id', v_order.id, 'access_token', v_token,
    'total_cents', v_order.total_cents, 'currency', v_order.currency, 'repeat', false);
END $$;
REVOKE ALL ON FUNCTION public.place_ai_storefront_order(uuid, text, text, text, jsonb, text, jsonb, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_ai_storefront_order(uuid, text, text, text, jsonb, text, jsonb, text, text, text) TO service_role;


-- Gives size stock back when an AI order is cancelled or refunded. Product stock is handled elsewhere.
CREATE OR REPLACE FUNCTION public._ai_order_release_variants() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE product_variants v SET stock = v.stock + oi.quantity
  FROM order_items oi WHERE oi.order_id = NEW.id AND oi.variant_id = v.id AND v.tenant_id = NEW.tenant_id;
  NEW.metadata := NEW.metadata || '{"ai_variant_stock_held": false}'::jsonb;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public._ai_order_release_variants() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_ai_order_release_variants ON public.orders;
CREATE TRIGGER trg_ai_order_release_variants BEFORE UPDATE OF status ON public.orders
FOR EACH ROW WHEN (NEW.status IN ('cancelled', 'refunded') AND OLD.status NOT IN ('cancelled', 'refunded')
                   AND NEW.metadata->>'ai_variant_stock_held' = 'true')
EXECUTE FUNCTION public._ai_order_release_variants();
