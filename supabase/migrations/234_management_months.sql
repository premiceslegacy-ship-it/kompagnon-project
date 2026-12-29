-- Working papers only, never a payroll declaration or an accounting entry.
CREATE TABLE public.management_months (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  period date NOT NULL CHECK (extract(day FROM period) = 1 AND period BETWEEN '2000-01-01' AND '2099-12-01'),
  revision integer NOT NULL CHECK (revision > 0),
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object' AND octet_length(draft::text) <= 262144),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, period)
);
ALTER TABLE public.management_months ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.management_months FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.management_months TO authenticated;
GRANT ALL ON public.management_months TO service_role;

CREATE FUNCTION public.owns_management_month(org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT org = public.get_user_org_id() AND EXISTS (
    SELECT 1 FROM public.memberships m JOIN public.roles r
      ON r.id = m.role_id AND r.organization_id = m.organization_id
    WHERE m.organization_id = org AND m.user_id = auth.uid() AND m.is_active AND r.slug = 'owner' AND r.is_active
  ) AND (SELECT count(*) FROM public.memberships WHERE user_id = auth.uid() AND is_active) = 1;
$$;
REVOKE ALL ON FUNCTION public.owns_management_month(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.owns_management_month(uuid) TO authenticated;
CREATE POLICY monthly_owner ON public.management_months FOR SELECT TO authenticated
USING (public.owns_management_month(organization_id));

-- Only the server action receives write privileges. The membership is checked again at the point of effect.
CREATE FUNCTION public.save_management_month(p_user uuid, p_org uuid, p_period date, p_revision integer, p_draft jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE saved integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.memberships m JOIN public.roles r
    ON m.role_id = r.id AND m.organization_id = r.organization_id
    WHERE m.user_id = p_user AND m.organization_id = p_org AND m.is_active AND r.is_active AND r.slug = 'owner'
    FOR SHARE OF m, r) OR (SELECT count(*) FROM public.memberships WHERE user_id = p_user AND is_active) <> 1 THEN
    RAISE EXCEPTION 'Owner required' USING ERRCODE = '42501';
  END IF;
  IF p_revision = 0 THEN
    INSERT INTO public.management_months (organization_id, period, revision, draft) VALUES (p_org,p_period,1,p_draft)
    ON CONFLICT DO NOTHING RETURNING revision INTO saved;
  ELSE
    UPDATE public.management_months SET draft = p_draft, revision = revision + 1, updated_at = now()
    WHERE organization_id = p_org AND period = p_period AND revision = p_revision RETURNING revision INTO saved;
  END IF;
  RETURN saved;
END $$;
REVOKE ALL ON FUNCTION public.save_management_month(uuid,uuid,date,integer,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_management_month(uuid,uuid,date,integer,jsonb) TO service_role;
