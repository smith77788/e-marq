-- ШІ-черговий інтеграцій: стан перевірок, лічильники відхилених вебхуків, розклад.

-- 1. Останній стан кожної інтеграції. Окрема таблиця, бо зміни в
--    tenant_integrations потрапляють в audit_log разом із ключами доступу.
CREATE TABLE IF NOT EXISTS public.integration_health (
  integration_id uuid PRIMARY KEY REFERENCES public.tenant_integrations(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('healthy','degraded','failing')),
  code text,
  http_status integer,
  message text,
  consecutive_failures integer NOT NULL DEFAULT 0,
  checked_at timestamptz NOT NULL DEFAULT now(),
  last_ok_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_integration_health_tenant ON public.integration_health(tenant_id);
CREATE INDEX IF NOT EXISTS idx_integration_health_checked ON public.integration_health(checked_at);

ALTER TABLE public.integration_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.integration_health FROM anon, authenticated;
GRANT SELECT ON public.integration_health TO authenticated;
GRANT ALL ON public.integration_health TO service_role;
DROP POLICY IF EXISTS integration_health_select ON public.integration_health;
CREATE POLICY integration_health_select ON public.integration_health
  FOR SELECT TO authenticated
  USING (public.is_super_admin() OR public.is_tenant_admin(tenant_id));

-- 2. Відхилені вебхуки: один рядок на годину, а не на запит.
CREATE TABLE IF NOT EXISTS public.integration_error_stats (
  integration_id uuid NOT NULL REFERENCES public.tenant_integrations(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code IN ('webhook_signature','webhook_format')),
  bucket_hour timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 1,
  last_message text NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (integration_id, code, bucket_hour)
);
CREATE INDEX IF NOT EXISTS idx_integration_error_stats_tenant ON public.integration_error_stats(tenant_id);
CREATE INDEX IF NOT EXISTS idx_integration_error_stats_bucket ON public.integration_error_stats(bucket_hour);

ALTER TABLE public.integration_error_stats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.integration_error_stats FROM anon, authenticated;
GRANT SELECT ON public.integration_error_stats TO authenticated;
GRANT ALL ON public.integration_error_stats TO service_role;
DROP POLICY IF EXISTS integration_error_stats_select ON public.integration_error_stats;
CREATE POLICY integration_error_stats_select ON public.integration_error_stats
  FOR SELECT TO authenticated
  USING (public.is_super_admin() OR public.is_tenant_admin(tenant_id));

CREATE OR REPLACE FUNCTION public.record_integration_error(
  _tenant_id uuid, _integration_id uuid, _code text, _message text
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO public.integration_error_stats
    (integration_id, tenant_id, code, bucket_hour, last_message)
  VALUES (_integration_id, _tenant_id, _code, date_trunc('hour', now()), left(_message, 300))
  ON CONFLICT (integration_id, code, bucket_hour) DO UPDATE
    SET count = LEAST(integration_error_stats.count + 1, 1000000),
        last_message = excluded.last_message,
        last_seen_at = now();
$$;
REVOKE EXECUTE ON FUNCTION public.record_integration_error(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_integration_error(uuid, uuid, text, text) TO service_role;

-- 3. Кого час перевірити: спершу ті, кого ще не перевіряли, далі найдавніші.
CREATE OR REPLACE FUNCTION public.list_due_integrations(
  _checked_before timestamptz, _tenant_statuses text[], _limit integer
) RETURNS TABLE (
  id uuid, tenant_id uuid, provider text, credentials_encrypted text, config jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT i.id, i.tenant_id, i.provider, i.credentials_encrypted, i.config
  FROM public.tenant_integrations i
  JOIN public.tenants t ON t.id = i.tenant_id
  LEFT JOIN public.integration_health h ON h.integration_id = i.id
  WHERE i.is_active
    AND t.status::text = ANY (_tenant_statuses)
    AND (h.checked_at IS NULL OR h.checked_at < _checked_before)
  ORDER BY h.checked_at ASC NULLS FIRST, i.id
  LIMIT LEAST(GREATEST(_limit, 1), 500);
$$;
-- Функція повертає ключі доступу: лише для сервера.
REVOKE EXECUTE ON FUNCTION public.list_due_integrations(timestamptz, text[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_due_integrations(timestamptz, text[], integer) TO service_role;

-- 4. Власник бачить інциденти лише своїх інтеграцій.
DROP POLICY IF EXISTS "Tenant admins read integration incidents" ON public.self_heal_incidents;
CREATE POLICY "Tenant admins read integration incidents"
  ON public.self_heal_incidents FOR SELECT TO authenticated
  USING (detector = 'integration_health' AND tenant_id IS NOT NULL AND public.is_tenant_admin(tenant_id));

CREATE INDEX IF NOT EXISTS idx_owner_notifications_incident
  ON public.owner_notifications ((metadata->>'incident_id'))
  WHERE kind = 'integration_health';

-- 5. Розклад. Секрет береться з Vault (імʼя marq_cron_secret, те саме значення,
--    що й CRON_SECRET у застосунку), щоб не зберігати його у файлі міграції.
CREATE OR REPLACE FUNCTION public.trigger_integration_health_monitor()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_secret text;
BEGIN
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets WHERE name = 'marq_cron_secret' LIMIT 1;
  IF v_secret IS NULL THEN
    RAISE EXCEPTION 'vault secret marq_cron_secret is not set';
  END IF;
  PERFORM net.http_post(
    url := 'https://e-marq.lovable.app/hooks/integrations/health-monitor',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.trigger_integration_health_monitor() FROM PUBLIC, anon, authenticated;

SELECT cron.schedule('marq-integration-health-10min', '4-59/10 * * * *',
  $$ SELECT public.trigger_integration_health_monitor(); $$);
SELECT cron.schedule('marq-integration-error-stats-cleanup', '41 3 * * *',
  $$ DELETE FROM public.integration_error_stats WHERE bucket_hour < now() - interval '30 days'; $$);

-- 6. Імпорт клієнтів робить ON CONFLICT (tenant_id, email), але в базі є лише
--    індекси по lower(email), тож кожен клієнт з email падав з помилкою.
--    Наявний унікальний lower(email) гарантує, що дублів для цього індексу немає.
CREATE UNIQUE INDEX IF NOT EXISTS customers_tenant_email_plain_uq
  ON public.customers (tenant_id, email);
