-- Issued payroll is an append-only archive, independent of the working papers.
CREATE TABLE public.management_bulletins (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  period date NOT NULL CHECK (extract(day FROM period) = 1 AND period BETWEEN '2000-01-01' AND '2099-12-01'),
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  chain_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  previous_id uuid REFERENCES public.management_bulletins(id) ON DELETE RESTRICT,
  source_revision integer NOT NULL CHECK (source_revision > 0),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  bulletin jsonb NOT NULL CHECK (jsonb_typeof(bulletin) = 'object'),
  pay_id uuid GENERATED ALWAYS AS ((bulletin #>> '{pay,id}')::uuid) STORED NOT NULL,
  employee_code text GENERATED ALWAYS AS (lower(btrim(bulletin #>> '{details,employeeCode}'))) STORED NOT NULL,
  person text GENERATED ALWAYS AS (bulletin #>> '{pay,person}') STORED,
  CHECK (employee_code <> ''),
  CHECK ((version = 1 AND previous_id IS NULL AND chain_id = id) OR (version > 1 AND previous_id IS NOT NULL)),
  UNIQUE (organization_id, period, chain_id, version),
  UNIQUE (organization_id, period, ordinal),
  UNIQUE (previous_id)
);
CREATE INDEX management_bulletins_pay_id ON public.management_bulletins (organization_id, period, pay_id);
CREATE INDEX management_bulletins_employee_code ON public.management_bulletins (organization_id, period, employee_code);
CREATE INDEX management_bulletins_person ON public.management_bulletins (organization_id, period, person) WHERE person IS NOT NULL;

ALTER TABLE public.management_bulletins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.management_bulletins FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON SEQUENCE public.management_bulletins_ordinal_seq FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION public.prevent_management_bulletin_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'Issued payroll is immutable' USING ERRCODE = '55000';
END $$;
REVOKE ALL ON FUNCTION public.prevent_management_bulletin_change() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER management_bulletins_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.management_bulletins
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_management_bulletin_change();

CREATE FUNCTION public.issue_management_bulletin(
  p_user uuid, p_org uuid, p_period date, p_revision integer, p_previous uuid, p_bulletin jsonb
) RETURNS TABLE (id uuid, chain_id uuid, version integer, issued_at timestamptz, bulletin jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_draft jsonb;
  v_id uuid;
  v_pay_id uuid;
  v_employee_code text;
  v_person text;
  v_chains uuid[];
  v_head_id uuid;
  v_head_version integer;
BEGIN
  -- Lock the organization before its memberships, as in organization erasure.
  PERFORM 1 FROM public.organizations o WHERE o.id = p_org AND o.anonymized_at IS NULL FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Owner required' USING ERRCODE = '42501';
  END IF;

  -- The user row lock conflicts with the FK check of new memberships; row
  -- locks on the existing memberships also prevent concurrent activation.
  PERFORM 1 FROM auth.users u WHERE u.id = p_user FOR UPDATE;
  PERFORM 1 FROM public.memberships m WHERE m.user_id = p_user ORDER BY m.id FOR SHARE;
  IF (SELECT count(*) FROM public.memberships m WHERE m.user_id = p_user AND m.is_active) <> 1
    OR NOT EXISTS (
      SELECT FROM public.memberships m JOIN public.roles r
        ON r.id = m.role_id AND r.organization_id = m.organization_id
      WHERE m.user_id = p_user AND m.organization_id = p_org AND m.is_active AND r.is_active AND r.slug = 'owner'
      FOR SHARE OF r
    ) THEN
    RAISE EXCEPTION 'Owner required' USING ERRCODE = '42501';
  END IF;

  -- Serialize issuance for this month, including first versions, and exclude
  -- concurrent saves through the same row. The validated source must still match.
  SELECT m.draft INTO v_draft FROM public.management_months m
  WHERE m.organization_id = p_org AND m.period = p_period AND m.revision = p_revision FOR UPDATE;
  IF NOT FOUND OR jsonb_typeof(v_draft->'pay') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Working month changed' USING ERRCODE = 'P0002';
  END IF;
  IF p_bulletin->>'month' IS DISTINCT FROM to_char(p_period, 'YYYY-MM') OR NOT EXISTS (
    SELECT FROM jsonb_array_elements(v_draft->'pay') AS source(pay)
    WHERE (source.pay || '{"notes":""}'::jsonb) = p_bulletin->'pay'
  ) THEN
    RAISE EXCEPTION 'Payroll source changed' USING ERRCODE = 'P0002';
  END IF;

  v_pay_id := (p_bulletin #>> '{pay,id}')::uuid;
  v_employee_code := lower(btrim(p_bulletin #>> '{details,employeeCode}'));
  v_person := p_bulletin #>> '{pay,person}';
  -- Any identifier used by an earlier version still belongs to that chain.
  SELECT ARRAY(
    SELECT DISTINCT b.chain_id FROM public.management_bulletins b
    WHERE b.organization_id = p_org AND b.period = p_period
      AND (b.pay_id = v_pay_id OR b.employee_code = v_employee_code OR b.person = v_person)
    LIMIT 2
  ) INTO v_chains;
  IF cardinality(v_chains) > 1 THEN
    RAISE EXCEPTION 'Ambiguous employee identifiers' USING ERRCODE = '23505';
  END IF;

  SELECT b.id, b.version INTO v_head_id, v_head_version FROM public.management_bulletins b
  WHERE b.organization_id = p_org AND b.period = p_period AND b.chain_id = v_chains[1]
  ORDER BY b.version DESC LIMIT 1;
  IF v_head_id IS DISTINCT FROM p_previous THEN
    RAISE EXCEPTION 'Payroll archive changed' USING ERRCODE = 'PT409';
  END IF;

  v_id := gen_random_uuid();
  RETURN QUERY
    INSERT INTO public.management_bulletins AS b (
      id, organization_id, period, chain_id, version, previous_id, source_revision, bulletin
    ) VALUES (
      v_id, p_org, p_period, coalesce(v_chains[1], v_id), coalesce(v_head_version, 0) + 1, p_previous, p_revision, p_bulletin
    ) RETURNING b.id, b.chain_id, b.version, b.issued_at, b.bulletin;
END $$;
REVOKE ALL ON FUNCTION public.issue_management_bulletin(uuid,uuid,date,integer,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_management_bulletin(uuid,uuid,date,integer,uuid,jsonb) TO service_role;

CREATE FUNCTION public.list_management_bulletins(p_org uuid, p_period date, p_before bigint)
RETURNS TABLE (id uuid, chain_id uuid, version integer, issued_at timestamptz, bulletin jsonb, ordinal text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF public.owns_management_month(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'Owner required' USING ERRCODE = '42501';
  END IF;
  -- Append order within a month is also commit order (the working row lock
  -- above). Later emissions cannot shift an already-started descending scan.
  RETURN QUERY
    SELECT b.id, b.chain_id, b.version, b.issued_at, b.bulletin, b.ordinal::text
    FROM public.management_bulletins b
    WHERE b.organization_id = p_org AND b.period = p_period
      AND (p_before IS NULL OR b.ordinal < p_before)
    ORDER BY b.ordinal DESC LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION public.list_management_bulletins(uuid,date,bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.list_management_bulletins(uuid,date,bigint) TO authenticated;

CREATE FUNCTION public.read_management_bulletin(p_org uuid, p_period date, p_id uuid)
RETURNS TABLE (id uuid, chain_id uuid, version integer, issued_at timestamptz, bulletin jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF public.owns_management_month(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'Owner required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT b.id, b.chain_id, b.version, b.issued_at, b.bulletin
    FROM public.management_bulletins b
    WHERE b.id = p_id AND b.organization_id = p_org AND b.period = p_period;
END $$;
REVOKE ALL ON FUNCTION public.read_management_bulletin(uuid,date,uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.read_management_bulletin(uuid,date,uuid) TO authenticated;

-- The onboarding move must not strand an existing archive by transferring its owner.
CREATE FUNCTION public.prevent_management_archive_owner_move() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT FROM public.roles r
    WHERE r.id = OLD.role_id AND r.organization_id = OLD.organization_id AND r.slug = 'owner' AND r.is_active
  ) AND EXISTS (
    SELECT FROM public.management_bulletins b WHERE b.organization_id = OLD.organization_id
  ) THEN
    RAISE EXCEPTION 'Cannot move the owner of an organization with issued payroll' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.prevent_management_archive_owner_move() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER management_archive_owner_stays
BEFORE UPDATE OF organization_id ON public.memberships FOR EACH ROW
WHEN (OLD.organization_id IS DISTINCT FROM NEW.organization_id AND OLD.is_active)
EXECUTE FUNCTION public.prevent_management_archive_owner_move();

NOTIFY pgrst, 'reload schema';
