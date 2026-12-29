-- ============================================================================
-- Workspace access. Both functions below failed on every call.
--
-- get_my_tenants: "column reference tenant_id is ambiguous", and it also wrote
-- to a table from a STABLE function. The app fell back to a query for owned
-- workspaces only, so invited members saw none, and the page dropped its state
-- (for example a running import) whenever the list was read again.
-- accept_tenant_invitation: text was written to the tenant_role column, so no
-- invitation could be accepted.
-- ============================================================================

-- Owner memberships are created by trg_tenants_owner_membership. This only adds
-- the ones that older code could have missed.
INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
SELECT t.id, t.owner_user_id, 'owner'
  FROM public.tenants t
 WHERE t.owner_user_id IS NOT NULL
ON CONFLICT (tenant_id, user_id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.get_my_tenants()
RETURNS TABLE(tenant_id uuid, tenant_name text, tenant_slug text, membership_role text,
              plan_key text, plan_name text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.name, t.slug,
         CASE WHEN t.owner_user_id = auth.uid() THEN 'owner' ELSE m.role::text END,
         COALESCE(p.key, 'free'), COALESCE(p.name, 'Free'), t.status::text
    FROM public.tenants t
    LEFT JOIN public.tenant_memberships m ON m.tenant_id = t.id AND m.user_id = auth.uid()
    LEFT JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
    LEFT JOIN public.plans p ON p.id = s.plan_id
   WHERE t.owner_user_id = auth.uid() OR m.user_id = auth.uid()
   ORDER BY t.created_at DESC;
$$;
REVOKE ALL ON FUNCTION public.get_my_tenants() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_tenants() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.accept_tenant_invitation(_token text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _inv   public.tenant_invitations;
  _email text := COALESCE(auth.email(), '');
BEGIN
  IF auth.uid() IS NULL OR _email = '' THEN RAISE EXCEPTION 'Not authenticated'; END IF;

  SELECT * INTO _inv FROM public.tenant_invitations WHERE token = _token FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invitation not found'; END IF;
  IF _inv.status <> 'pending' THEN RAISE EXCEPTION 'Invitation is %', _inv.status; END IF;
  IF _inv.expires_at < now() THEN RAISE EXCEPTION 'Invitation expired'; END IF;
  IF lower(_inv.email) <> lower(_email) THEN RAISE EXCEPTION 'Invitation email mismatch'; END IF;

  -- An invitation never changes the role of the workspace's owner.
  INSERT INTO public.tenant_memberships AS m (tenant_id, user_id, role)
  VALUES (_inv.tenant_id, auth.uid(), _inv.role::public.tenant_role)
  ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role WHERE m.role <> 'owner';

  UPDATE public.tenant_invitations
     SET status = 'accepted', accepted_at = now(), accepted_by = auth.uid()
   WHERE id = _inv.id;
  RETURN jsonb_build_object('tenant_id', _inv.tenant_id, 'role', _inv.role);
END;
$$;
REVOKE ALL ON FUNCTION public.accept_tenant_invitation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_tenant_invitation(text) TO authenticated, service_role;
