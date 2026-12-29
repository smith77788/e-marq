-- Shared referral model: one link format (/r/<code>) for store referrals (bonus
-- limits) and partner referrals (recurring commission). A store has at most one
-- referrer, so the two rewards never stack. No reward is granted in this file.

CREATE TABLE public.referral_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{6,16}$'),
  kind text NOT NULL CHECK (kind IN ('store', 'partner')),
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  partner_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT referral_codes_one_owner CHECK (
    (kind = 'store' AND tenant_id IS NOT NULL AND partner_id IS NULL)
    OR (kind = 'partner' AND partner_id IS NOT NULL AND tenant_id IS NULL)
  )
);
CREATE UNIQUE INDEX referral_codes_active_store ON public.referral_codes (tenant_id)
  WHERE is_active AND kind = 'store';
CREATE UNIQUE INDEX referral_codes_active_partner ON public.referral_codes (partner_id)
  WHERE is_active AND kind = 'partner';

CREATE TABLE public.referral_attributions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referred_tenant_id uuid NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  referral_code_id uuid NOT NULL REFERENCES public.referral_codes(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('signup', 'connect')),
  attributed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  attributed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_referral_attributions_code ON public.referral_attributions (referral_code_id);

ALTER TABLE public.referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_attributions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.referral_codes, public.referral_attributions FROM anon, authenticated;
GRANT SELECT ON public.referral_codes, public.referral_attributions TO authenticated;

-- The partner-side policy is added together with the partners table.
CREATE POLICY referral_codes_store_read ON public.referral_codes FOR SELECT TO authenticated
  USING (public.is_super_admin() OR (tenant_id IS NOT NULL AND public.is_tenant_admin(tenant_id)));
CREATE POLICY referral_attributions_read ON public.referral_attributions FOR SELECT TO authenticated
  USING (public.is_super_admin() OR public.is_tenant_admin(referred_tenant_id));

CREATE FUNCTION public._new_referral_code(_kind text, _tenant_id uuid, _partner_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_code text;
BEGIN
  LOOP
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.referral_codes WHERE code = v_code);
  END LOOP;
  INSERT INTO public.referral_codes (code, kind, tenant_id, partner_id, created_by)
  VALUES (v_code, _kind, _tenant_id, _partner_id, auth.uid());
  RETURN v_code;
END $$;

CREATE FUNCTION public.get_or_create_store_referral_code(_tenant_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_code text;
BEGIN
  IF NOT public.is_tenant_admin(_tenant_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  -- Serialises concurrent first calls for the same store.
  PERFORM 1 FROM public.tenants WHERE id = _tenant_id FOR UPDATE;
  SELECT code INTO v_code FROM public.referral_codes
   WHERE tenant_id = _tenant_id AND kind = 'store' AND is_active;
  RETURN COALESCE(v_code, public._new_referral_code('store', _tenant_id, NULL));
END $$;

REVOKE EXECUTE ON FUNCTION public._new_referral_code(text, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_or_create_store_referral_code(uuid) FROM PUBLIC, anon;
