-- Partner cabinet: agencies, media buyers and integrators bring client stores
-- and earn a recurring share of every payment those stores make to MARQ.
--
-- Money rules
--   * partner_commissions is an append-only ledger. A payment produces at most
--     one accrual, and its refund at most one reversal.
--   * The balance is never stored: accruals + reversals - payouts not rejected.
--   * A payout is money leaving the platform: requested by the partner, APPROVED
--     by a super admin, then marked paid with the bank reference. Every step
--     writes audit_log in the same transaction.
-- Access rules
--   * A referral gives a partner no access to store data. Access is a separate
--     decision of the store owner, stored as a normal tenant_memberships row.

CREATE TABLE public.partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('agency', 'media_buyer', 'integrator')),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  contact_email text NOT NULL CHECK (contact_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND length(contact_email) <= 254),
  website text CHECK (website ~ '^https?://' AND length(website) <= 300),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  commission_bps integer NOT NULL DEFAULT 3000 CHECK (commission_bps BETWEEN 0 AND 10000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_partners_updated_at BEFORE UPDATE ON public.partners
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.referral_codes
  ADD CONSTRAINT referral_codes_partner_id_fkey FOREIGN KEY (partner_id)
  REFERENCES public.partners(id) ON DELETE CASCADE;

-- tenant_id has no foreign key: the ledger must survive deletion of a store.
CREATE TABLE public.partner_commissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES public.partners(id) ON DELETE RESTRICT,
  tenant_id uuid NOT NULL,
  tenant_name text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('subscription', 'topup')),
  source_id uuid NOT NULL,
  entry_type text NOT NULL CHECK (entry_type IN ('accrual', 'reversal')),
  payment_amount_cents bigint NOT NULL CHECK (payment_amount_cents > 0),
  rate_bps integer NOT NULL,
  amount_cents bigint NOT NULL,
  currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_kind, source_id, entry_type),
  CHECK ((entry_type = 'accrual' AND amount_cents >= 0) OR (entry_type = 'reversal' AND amount_cents <= 0))
);
CREATE INDEX idx_partner_commissions_partner ON public.partner_commissions (partner_id, created_at DESC);
CREATE INDEX idx_partner_commissions_tenant ON public.partner_commissions (tenant_id);

-- `method` leaves room for automatic payouts next to manual bank transfers.
CREATE TABLE public.partner_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES public.partners(id) ON DELETE RESTRICT,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  currency text NOT NULL,
  method text NOT NULL DEFAULT 'manual_iban' CHECK (method IN ('manual_iban')),
  recipient_name text NOT NULL CHECK (length(btrim(recipient_name)) BETWEEN 2 AND 200),
  iban text NOT NULL,
  tax_id text CHECK (length(tax_id) <= 20),
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'approved', 'paid', 'rejected', 'cancelled')),
  admin_note text,
  payment_reference text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  paid_at timestamptz,
  CHECK (status <> 'paid' OR (paid_at IS NOT NULL AND payment_reference IS NOT NULL))
);
CREATE INDEX idx_partner_payouts_partner ON public.partner_payouts (partner_id, requested_at DESC);
CREATE INDEX idx_partner_payouts_status ON public.partner_payouts (status, requested_at);

CREATE FUNCTION public.my_partner_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.partners WHERE user_id = auth.uid()
$$;

ALTER TABLE public.partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_payouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.partners, public.partner_commissions, public.partner_payouts FROM anon, authenticated;
GRANT SELECT ON public.partners, public.partner_commissions, public.partner_payouts TO authenticated;

CREATE POLICY partners_read ON public.partners FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_super_admin());
CREATE POLICY partner_commissions_read ON public.partner_commissions FOR SELECT TO authenticated
  USING (partner_id = public.my_partner_id() OR public.is_super_admin());
CREATE POLICY partner_payouts_read ON public.partner_payouts FOR SELECT TO authenticated
  USING (partner_id = public.my_partner_id() OR public.is_super_admin());
CREATE POLICY referral_codes_partner_read ON public.referral_codes FOR SELECT TO authenticated
  USING (partner_id = public.my_partner_id());

CREATE FUNCTION public._partner_commissions_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'partner_commissions_is_append_only';
END $$;
CREATE TRIGGER trg_partner_commissions_append_only BEFORE UPDATE OR DELETE ON public.partner_commissions
  FOR EACH ROW EXECUTE FUNCTION public._partner_commissions_append_only();

CREATE FUNCTION public._partner_audit(_tenant_id uuid, _entity text, _entity_id uuid, _action text, _before jsonb, _after jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.audit_log (actor_user_id, tenant_id, entity_type, entity_id, action, before, after, actor_type)
  VALUES (auth.uid(), _tenant_id, _entity, _entity_id::text, _action, _before, _after,
          CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'user' END)
$$;

-- ---------------------------------------------------------------- registration
CREATE FUNCTION public.register_partner(_kind text, _name text, _contact_email text, _website text DEFAULT NULL)
RETURNS public.partners LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.partners;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.partners (user_id, kind, name, contact_email, website)
  VALUES (auth.uid(), _kind, btrim(_name), lower(btrim(_contact_email)), NULLIF(btrim(_website), ''))
  ON CONFLICT (user_id) DO NOTHING
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'partner_already_registered'; END IF;
  PERFORM public._new_referral_code('partner', NULL, v_row.id);
  PERFORM public._partner_audit(NULL, 'partner', v_row.id, 'registered', NULL,
    jsonb_build_object('kind', v_row.kind, 'commission_bps', v_row.commission_bps));
  RETURN v_row;
END $$;

-- ------------------------------------------------------------------- referrals
-- Public: what the /r/<code> page may show. The name of a referring store is
-- not disclosed; a partner's name is, because the owner has to know who it is.
CREATE FUNCTION public.get_referral_info(_code text)
RETURNS TABLE (kind text, partner_name text, partner_kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.kind, p.name, p.kind
    FROM public.referral_codes c LEFT JOIN public.partners p ON p.id = c.partner_id
   WHERE c.code = upper(btrim(_code)) AND c.is_active
     AND (c.kind = 'store' OR p.status = 'active')
$$;

CREATE FUNCTION public.claim_referral(_tenant_id uuid, _code text, _source text DEFAULT 'signup')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_tenant public.tenants;
  v_code public.referral_codes;
  v_partner public.partners;
  v_existing uuid;
BEGIN
  SELECT * INTO v_tenant FROM public.tenants WHERE id = _tenant_id AND owner_user_id = v_uid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;

  SELECT * INTO v_code FROM public.referral_codes WHERE code = upper(btrim(_code)) AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'referral_code_invalid'; END IF;
  IF v_code.kind = 'partner' THEN
    SELECT * INTO v_partner FROM public.partners WHERE id = v_code.partner_id;
    IF v_partner.status <> 'active' THEN RAISE EXCEPTION 'referral_code_invalid'; END IF;
  END IF;

  IF v_code.created_by = v_uid OR v_partner.user_id = v_uid
     OR (v_code.kind = 'store' AND public.is_tenant_member(v_code.tenant_id)) THEN
    RAISE EXCEPTION 'referral_self';
  END IF;
  IF v_tenant.status::text = 'demo' THEN RAISE EXCEPTION 'referral_demo'; END IF;

  SELECT referral_code_id INTO v_existing FROM public.referral_attributions WHERE referred_tenant_id = _tenant_id;
  IF v_existing IS NOT NULL AND v_existing <> v_code.id THEN
    RAISE EXCEPTION 'referral_already_claimed';
  END IF;
  IF v_existing IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.subscription_payments
                WHERE tenant_id = _tenant_id AND status::text IN ('completed', 'refunded') AND amount_cents > 0)
       OR EXISTS (SELECT 1 FROM public.topup_requests WHERE tenant_id = _tenant_id AND status = 'paid') THEN
      RAISE EXCEPTION 'referral_already_paid';
    END IF;
    INSERT INTO public.referral_attributions (referred_tenant_id, referral_code_id, source, attributed_by)
    VALUES (_tenant_id, v_code.id, _source, v_uid);
    PERFORM public._partner_audit(_tenant_id, 'referral', v_code.id, 'claimed', NULL,
      jsonb_build_object('kind', v_code.kind, 'source', _source));
  END IF;
  RETURN jsonb_build_object('kind', v_code.kind, 'partner_name', v_partner.name);
END $$;

-- -------------------------------------------------- partner access to a store
CREATE FUNCTION public._tenant_partner(_tenant_id uuid) RETURNS public.partners
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.* FROM public.referral_attributions a
    JOIN public.referral_codes c ON c.id = a.referral_code_id
    JOIN public.partners p ON p.id = c.partner_id
   WHERE a.referred_tenant_id = _tenant_id
$$;

CREATE FUNCTION public.get_tenant_partner(_tenant_id uuid)
RETURNS TABLE (partner_id uuid, partner_name text, partner_kind text, contact_email text, access_role text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_tenant_admin(_tenant_id) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT p.id, p.name, p.kind, p.contact_email, m.role::text
      FROM public._tenant_partner(_tenant_id) p
      LEFT JOIN public.tenant_memberships m ON m.tenant_id = _tenant_id AND m.user_id = p.user_id
     WHERE p.id IS NOT NULL;
END $$;

-- _role NULL takes the access away. Only the owner decides.
CREATE FUNCTION public.set_partner_access(_tenant_id uuid, _role text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_partner public.partners;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = _tenant_id AND owner_user_id = auth.uid()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF _role IS NOT NULL AND _role NOT IN ('member', 'admin') THEN
    RAISE EXCEPTION 'invalid_role' USING ERRCODE = '22023';
  END IF;
  v_partner := public._tenant_partner(_tenant_id);
  IF v_partner.id IS NULL THEN RAISE EXCEPTION 'partner_not_linked'; END IF;

  -- trg_audit_tenant_memberships records both cases in audit_log.
  IF _role IS NULL THEN
    DELETE FROM public.tenant_memberships
     WHERE tenant_id = _tenant_id AND user_id = v_partner.user_id AND role <> 'owner';
  ELSE
    IF v_partner.status <> 'active' THEN RAISE EXCEPTION 'partner_suspended'; END IF;
    INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
    VALUES (_tenant_id, v_partner.user_id, _role::public.tenant_role)
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role
      WHERE tenant_memberships.role <> 'owner';
  END IF;
END $$;

-- An admin could until now promote themselves to owner or remove the owner.
-- With outside partners holding the admin role that would be a store takeover.
CREATE FUNCTION public._is_store_owner_or_system(_tenant_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NULL OR public.is_super_admin()
      OR EXISTS (SELECT 1 FROM public.tenants WHERE id = _tenant_id AND owner_user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.tenant_memberships
                  WHERE tenant_id = _tenant_id AND user_id = auth.uid() AND role = 'owner')
$$;

CREATE FUNCTION public._guard_owner_membership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF ((TG_OP <> 'DELETE' AND NEW.role = 'owner') OR (TG_OP <> 'INSERT' AND OLD.role = 'owner'))
     AND NOT public._is_store_owner_or_system(COALESCE(NEW.tenant_id, OLD.tenant_id)) THEN
    RAISE EXCEPTION 'only_owner_can_manage_owners' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER trg_guard_owner_membership BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION public._guard_owner_membership();

CREATE FUNCTION public._guard_tenant_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public._is_store_owner_or_system(OLD.id) THEN
    RAISE EXCEPTION 'only_owner_can_transfer_store' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_guard_tenant_owner BEFORE UPDATE ON public.tenants
  FOR EACH ROW WHEN (NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id)
  EXECUTE FUNCTION public._guard_tenant_owner();

-- ----------------------------------------------------------------- commissions
-- Runs inside the payment's own transaction. Only payments written by the
-- backend (provider callback) or a super admin count: a store member can write
-- topup_requests directly, and that must not create money for a partner.
CREATE FUNCTION public._partner_commission_on_payment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_kind text := TG_ARGV[0];
  v_new text := NEW.status::text;
  v_old text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.status::text END;
  v_partner public.partners;
BEGIN
  IF v_new IS NOT DISTINCT FROM v_old THEN RETURN NEW; END IF;
  IF NOT (public.is_super_admin()
          OR (auth.uid() IS NULL AND COALESCE(auth.role(), '') <> 'anon')) THEN
    RETURN NEW;
  END IF;

  IF v_new IN ('completed', 'paid') AND NEW.amount_cents > 0 THEN
    v_partner := public._tenant_partner(NEW.tenant_id);
    IF v_partner.id IS NULL THEN RETURN NEW; END IF;
    INSERT INTO public.partner_commissions
      (partner_id, tenant_id, tenant_name, source_kind, source_id, entry_type,
       payment_amount_cents, rate_bps, amount_cents, currency)
    SELECT v_partner.id, t.id, t.name, v_kind, NEW.id, 'accrual', NEW.amount_cents,
           v_partner.commission_bps, NEW.amount_cents::bigint * v_partner.commission_bps / 10000, NEW.currency
      FROM public.tenants t WHERE t.id = NEW.tenant_id
    ON CONFLICT (source_kind, source_id, entry_type) DO NOTHING;
  ELSIF v_new IN ('refunded', 'cancelled') THEN
    INSERT INTO public.partner_commissions
      (partner_id, tenant_id, tenant_name, source_kind, source_id, entry_type,
       payment_amount_cents, rate_bps, amount_cents, currency)
    SELECT partner_id, tenant_id, tenant_name, source_kind, source_id, 'reversal',
           payment_amount_cents, rate_bps, -amount_cents, currency
      FROM public.partner_commissions
     WHERE source_kind = v_kind AND source_id = NEW.id AND entry_type = 'accrual'
    ON CONFLICT (source_kind, source_id, entry_type) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_partner_commission AFTER INSERT OR UPDATE OF status ON public.subscription_payments
  FOR EACH ROW EXECUTE FUNCTION public._partner_commission_on_payment('subscription');
CREATE TRIGGER trg_partner_commission AFTER INSERT OR UPDATE OF status ON public.topup_requests
  FOR EACH ROW EXECUTE FUNCTION public._partner_commission_on_payment('topup');

-- --------------------------------------------------------------------- balance
CREATE FUNCTION public.get_partner_balances(_partner_id uuid DEFAULT NULL)
RETURNS TABLE (currency text, earned_cents bigint, reserved_cents bigint, paid_cents bigint, available_cents bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := COALESCE(_partner_id, public.my_partner_id());
BEGIN
  IF v_id IS NULL THEN RETURN; END IF;
  IF v_id IS DISTINCT FROM public.my_partner_id() AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT x.cur, sum(x.earned)::bigint, sum(x.reserved)::bigint, sum(x.paid)::bigint,
           (sum(x.earned) - sum(x.reserved) - sum(x.paid))::bigint
      FROM (
        SELECT c.currency AS cur, c.amount_cents AS earned, 0::bigint AS reserved, 0::bigint AS paid
          FROM public.partner_commissions c WHERE c.partner_id = v_id
        UNION ALL
        SELECT p.currency, 0,
               CASE WHEN p.status IN ('requested', 'approved') THEN p.amount_cents ELSE 0 END,
               CASE WHEN p.status = 'paid' THEN p.amount_cents ELSE 0 END
          FROM public.partner_payouts p WHERE p.partner_id = v_id
      ) x GROUP BY x.cur ORDER BY x.cur;
END $$;

CREATE FUNCTION public.get_partner_clients()
RETURNS TABLE (tenant_id uuid, tenant_name text, tenant_status text, plan_name text,
               subscription_status text, connected_at timestamptz, access_role text, earned jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.name, t.status::text, pl.name, s.status::text, a.attributed_at, m.role::text,
         COALESCE((SELECT jsonb_object_agg(e.currency, e.total) FROM (
            SELECT c.currency, sum(c.amount_cents) AS total FROM public.partner_commissions c
             WHERE c.partner_id = rc.partner_id AND c.tenant_id = t.id GROUP BY c.currency) e), '{}'::jsonb)
    FROM public.referral_codes rc
    JOIN public.referral_attributions a ON a.referral_code_id = rc.id
    JOIN public.tenants t ON t.id = a.referred_tenant_id
    LEFT JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
    LEFT JOIN public.plans pl ON pl.id = s.plan_id
    LEFT JOIN public.tenant_memberships m ON m.tenant_id = t.id AND m.user_id = auth.uid()
   WHERE rc.partner_id = public.my_partner_id()
   ORDER BY a.attributed_at DESC
$$;

-- --------------------------------------------------------------------- payouts
CREATE FUNCTION public._iban_is_valid(_iban text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE v_rest text; v_digits text := ''; v_ch text;
BEGIN
  IF _iban IS NULL OR _iban !~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$' THEN RETURN false; END IF;
  IF left(_iban, 2) = 'UA' AND length(_iban) <> 29 THEN RETURN false; END IF;
  v_rest := substr(_iban, 5) || left(_iban, 4);
  FOREACH v_ch IN ARRAY string_to_array(v_rest, NULL) LOOP
    v_digits := v_digits || CASE WHEN v_ch ~ '[0-9]' THEN v_ch ELSE (ascii(v_ch) - 55)::text END;
  END LOOP;
  RETURN v_digits::numeric % 97 = 1;
END $$;
ALTER TABLE public.partner_payouts
  ADD CONSTRAINT partner_payouts_iban_valid CHECK (public._iban_is_valid(iban));

CREATE FUNCTION public.request_partner_payout(
  _amount_cents bigint, _currency text, _recipient_name text, _iban text, _tax_id text DEFAULT NULL)
RETURNS public.partner_payouts LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_partner public.partners;
  v_iban text := upper(regexp_replace(COALESCE(_iban, ''), '\s', '', 'g'));
  v_available bigint;
  v_row public.partner_payouts;
BEGIN
  -- The lock makes two parallel requests see each other's reservation.
  SELECT * INTO v_partner FROM public.partners WHERE user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_a_partner' USING ERRCODE = '42501'; END IF;
  IF v_partner.status <> 'active' THEN RAISE EXCEPTION 'partner_suspended'; END IF;
  IF _amount_cents IS NULL OR _amount_cents <= 0 THEN RAISE EXCEPTION 'invalid_amount'; END IF;
  IF NOT public._iban_is_valid(v_iban) THEN RAISE EXCEPTION 'invalid_iban'; END IF;

  SELECT available_cents INTO v_available FROM public.get_partner_balances(v_partner.id) b
   WHERE b.currency = _currency;
  IF COALESCE(v_available, 0) < _amount_cents THEN RAISE EXCEPTION 'insufficient_balance'; END IF;

  INSERT INTO public.partner_payouts (partner_id, amount_cents, currency, recipient_name, iban, tax_id)
  VALUES (v_partner.id, _amount_cents, _currency, btrim(_recipient_name), v_iban, NULLIF(btrim(_tax_id), ''))
  RETURNING * INTO v_row;
  PERFORM public._partner_audit(NULL, 'partner_payout', v_row.id, 'requested', NULL,
    jsonb_build_object('amount_cents', v_row.amount_cents, 'currency', v_row.currency));
  RETURN v_row;
END $$;

CREATE FUNCTION public._set_partner_payout_status(
  _payout_id uuid, _from text[], _to text, _note text, _reference text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_before text; v_partner uuid;
BEGIN
  SELECT status, partner_id INTO v_before, v_partner
    FROM public.partner_payouts WHERE id = _payout_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payout_not_found'; END IF;
  IF NOT v_before = ANY (_from) THEN RAISE EXCEPTION 'invalid_payout_transition'; END IF;
  UPDATE public.partner_payouts
     SET status = _to,
         admin_note = COALESCE(NULLIF(btrim(_note), ''), admin_note),
         payment_reference = COALESCE(_reference, payment_reference),
         decided_by = CASE WHEN _to IN ('approved', 'rejected') THEN auth.uid() ELSE decided_by END,
         decided_at = CASE WHEN _to IN ('approved', 'rejected') THEN now() ELSE decided_at END,
         paid_at = CASE WHEN _to = 'paid' THEN now() ELSE paid_at END
   WHERE id = _payout_id;
  PERFORM public._partner_audit(NULL, 'partner_payout', _payout_id, _to,
    jsonb_build_object('status', v_before), jsonb_build_object('status', _to, 'reference', _reference));
END $$;

CREATE FUNCTION public.cancel_partner_payout(_payout_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.partner_payouts
                  WHERE id = _payout_id AND partner_id = public.my_partner_id()) THEN
    RAISE EXCEPTION 'payout_not_found';
  END IF;
  PERFORM public._set_partner_payout_status(_payout_id, ARRAY['requested'], 'cancelled', NULL, NULL);
END $$;

-- An approved request can still be rejected until it is marked paid.
CREATE FUNCTION public.admin_review_partner_payout(_payout_id uuid, _approve boolean, _note text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_payout public.partner_payouts;
BEGIN
  IF NOT public.is_super_admin() THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF _approve THEN
    SELECT * INTO v_payout FROM public.partner_payouts WHERE id = _payout_id;
    PERFORM 1 FROM public.partners WHERE id = v_payout.partner_id FOR UPDATE;
    -- A refund after the request may have pushed the balance below zero.
    IF EXISTS (SELECT 1 FROM public.get_partner_balances(v_payout.partner_id) b
                WHERE b.currency = v_payout.currency AND b.available_cents < 0) THEN
      RAISE EXCEPTION 'insufficient_balance';
    END IF;
    PERFORM public._set_partner_payout_status(_payout_id, ARRAY['requested'], 'approved', _note, NULL);
  ELSE
    IF COALESCE(btrim(_note), '') = '' THEN RAISE EXCEPTION 'rejection_reason_required'; END IF;
    PERFORM public._set_partner_payout_status(_payout_id, ARRAY['requested', 'approved'], 'rejected', _note, NULL);
  END IF;
END $$;

CREATE FUNCTION public.admin_mark_partner_payout_paid(_payout_id uuid, _payment_reference text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_super_admin() THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF COALESCE(btrim(_payment_reference), '') = '' THEN RAISE EXCEPTION 'payment_reference_required'; END IF;
  PERFORM public._set_partner_payout_status(_payout_id, ARRAY['approved'], 'paid', NULL, btrim(_payment_reference));
END $$;

-- Suspension closes the referral link and payouts. Commission keeps accruing,
-- and access that store owners granted stays theirs to revoke.
CREATE FUNCTION public.admin_set_partner_status(_partner_id uuid, _status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_before text;
BEGIN
  IF NOT public.is_super_admin() THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  SELECT status INTO v_before FROM public.partners WHERE id = _partner_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'partner_not_found'; END IF;
  UPDATE public.partners SET status = _status WHERE id = _partner_id;
  PERFORM public._partner_audit(NULL, 'partner', _partner_id, 'status_changed',
    jsonb_build_object('status', v_before), jsonb_build_object('status', _status));
END $$;

-- ---------------------------------------------------------------------- grants
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
       '_partner_commissions_append_only', '_partner_audit', '_tenant_partner', '_is_store_owner_or_system',
       '_guard_owner_membership', '_guard_tenant_owner', '_partner_commission_on_payment',
       '_iban_is_valid', '_set_partner_payout_status',
       'my_partner_id', 'register_partner', 'claim_referral', 'get_tenant_partner', 'set_partner_access',
       'get_partner_balances', 'get_partner_clients', 'request_partner_payout', 'cancel_partner_payout',
       'admin_review_partner_payout', 'admin_mark_partner_payout_paid', 'admin_set_partner_status')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f);
    IF f::text LIKE '\_%' OR f::text LIKE 'public.\_%' THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM authenticated', f);
    END IF;
  END LOOP;
END $$;
-- Used by a CHECK constraint, which runs with the rights of the writer.
GRANT EXECUTE ON FUNCTION public._iban_is_valid(text) TO service_role;
