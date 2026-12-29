-- Run on a clean database with all migrations applied. Leaves nothing behind.
BEGIN;

-- The first user of an empty database becomes super admin, so it must not be an owner here.
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-4000-8000-0000000000c1', 'ih-first@test.local');
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-0000000000a1', 'ih-a@test.local'),
  ('00000000-0000-4000-8000-0000000000b1', 'ih-b@test.local');
INSERT INTO public.tenants (id, name, slug, status, owner_user_id) VALUES
  ('00000000-0000-4000-8000-0000000000a2', 'A', 'ih-a', 'active', '00000000-0000-4000-8000-0000000000a1'),
  ('00000000-0000-4000-8000-0000000000b2', 'B', 'ih-b', 'active', '00000000-0000-4000-8000-0000000000b1');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a1', 'owner'),
  ('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000b1', 'owner')
ON CONFLICT DO NOTHING;
INSERT INTO public.tenant_integrations (id, tenant_id, provider, credentials_encrypted) VALUES
  ('00000000-0000-4000-8000-0000000000a3', '00000000-0000-4000-8000-0000000000a2', 'shopify', 'k');
INSERT INTO public.self_heal_incidents (inc_code, tenant_id, detector, severity, title, fingerprint) VALUES
  ('', '00000000-0000-4000-8000-0000000000a2', 'integration_health', 'p1', 't', 'ih-1'),
  ('', '00000000-0000-4000-8000-0000000000a2', 'agent_runs_failing', 'p1', 't', 'ih-2');

DO $$
DECLARE
  a constant uuid := '00000000-0000-4000-8000-0000000000a2';
  i constant uuid := '00000000-0000-4000-8000-0000000000a3';
BEGIN
  PERFORM public.record_integration_error(a, i, 'webhook_format', 'one');
  PERFORM public.record_integration_error(a, i, 'webhook_format', 'two');
  ASSERT (SELECT count = 2 AND last_message = 'two' FROM public.integration_error_stats
          WHERE integration_id = i), 'errors are counted in one hourly row';

  ASSERT EXISTS (SELECT 1 FROM public.list_due_integrations(now(), ARRAY['active'], 500) d WHERE d.id = i),
    'a never checked integration is due';
  INSERT INTO public.integration_health (integration_id, tenant_id, status) VALUES (i, a, 'healthy');
  ASSERT NOT EXISTS (SELECT 1 FROM public.list_due_integrations(now() - interval '55 minutes', ARRAY['active'], 500) d
                     WHERE d.id = i), 'a freshly checked integration is not due';

  INSERT INTO public.customers (tenant_id, name, email) VALUES (a, 'x', 'x@test.local')
  ON CONFLICT (tenant_id, email) DO NOTHING;
END $$;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-0000000000a1","role":"authenticated"}';
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.self_heal_incidents) = 1, 'owner sees only integration incidents';
  ASSERT (SELECT count(*) FROM public.integration_health) = 1, 'owner sees own health';
  BEGIN
    PERFORM public.list_due_integrations(now(), ARRAY['active'], 1);
    RAISE EXCEPTION 'list_due_integrations must not be callable by users';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-0000000000b1","role":"authenticated"}';
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.self_heal_incidents) = 0, 'other owner sees nothing';
  ASSERT (SELECT count(*) FROM public.integration_health) = 0, 'other owner sees no health';
END $$;

ROLLBACK;
