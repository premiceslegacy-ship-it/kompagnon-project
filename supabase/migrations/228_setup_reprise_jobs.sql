BEGIN;

CREATE TABLE public.setup_reprise_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  idempotency_key UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploading'
    CHECK (status IN ('uploading', 'processing', 'ready', 'dispatch_failed', 'failed', 'deferred', 'confirmed', 'expired')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  proposal JSONB NOT NULL DEFAULT '[]'::JSONB
    CHECK (jsonb_typeof(proposal) = 'array' AND jsonb_array_length(proposal) <= 500),
  provider_name TEXT,
  external_consent_at TIMESTAMPTZ,
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
    'unsupported_file', 'extraction_failed', 'limit_exceeded', 'expired', 'invalid_source',
    'pdf_no_text_layer', 'provider_unavailable', 'dispatch_unavailable'
  )),
  result JSONB,
  hermes_payload_digest TEXT CHECK (hermes_payload_digest IS NULL OR hermes_payload_digest ~ '^[a-f0-9]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '1 hour'),
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  deferred_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (id, organization_id),
  CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL)),
  CHECK ((status = 'deferred') = (deferred_at IS NOT NULL))
);

CREATE INDEX setup_reprise_jobs_org_created_idx
  ON public.setup_reprise_jobs (organization_id, created_at DESC);
CREATE UNIQUE INDEX setup_reprise_jobs_active_org_idx
  ON public.setup_reprise_jobs (organization_id)
  WHERE status IN ('uploading', 'processing', 'ready', 'dispatch_failed');

CREATE TABLE public.setup_reprise_job_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  filename TEXT NOT NULL CHECK (octet_length(filename) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL CHECK (mime_type IN (
    'text/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/pdf'
  )),
  kind_hint TEXT NOT NULL CHECK (kind_hint IN ('auto', 'clients', 'quotes', 'catalog_material', 'catalog_labor')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10000000),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  storage_path TEXT NOT NULL UNIQUE CHECK (
    octet_length(storage_path) <= 512
    AND storage_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(csv|xlsx|pdf)$'
  ),
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
    'unsupported_file', 'invalid_utf8', 'empty_file', 'unreadable_file', 'no_rows',
    'pdf_no_text_layer', 'extraction_failed', 'limit_exceeded', 'expired', 'invalid_source', 'provider_unavailable'
  )),
  excluded_at TIMESTAMPTZ,
  excluded_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, organization_id)
    REFERENCES public.setup_reprise_jobs(id, organization_id) ON DELETE CASCADE,
  UNIQUE (job_id, id),
  UNIQUE (job_id, sha256, kind_hint)
);

CREATE INDEX setup_reprise_sources_job_idx
  ON public.setup_reprise_job_sources (organization_id, job_id, created_at);

CREATE TABLE public.setup_reprise_job_capabilities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, organization_id)
    REFERENCES public.setup_reprise_jobs(id, organization_id) ON DELETE CASCADE
);

CREATE INDEX setup_reprise_capability_lookup_idx
  ON public.setup_reprise_job_capabilities (job_id, token_hash)
  WHERE revoked_at IS NULL;

CREATE TABLE public.setup_reprise_effects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  record_id UUID NOT NULL,
  record_kind TEXT NOT NULL CHECK (record_kind IN ('client', 'quote', 'catalog_material', 'catalog_labor')),
  target_id UUID NOT NULL,
  source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  source_filename TEXT NOT NULL,
  source_mime_type TEXT NOT NULL,
  source_location JSONB NOT NULL CHECK (jsonb_typeof(source_location) = 'object'),
  source_excerpt TEXT NOT NULL CHECK (octet_length(source_excerpt) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, organization_id)
    REFERENCES public.setup_reprise_jobs(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (job_id, record_id)
);

CREATE UNIQUE INDEX setup_reprise_effects_source_identity_idx
  ON public.setup_reprise_effects (
    organization_id, source_sha256, record_kind, source_location, source_excerpt
  );

ALTER TABLE public.setup_reprise_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.setup_reprise_job_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.setup_reprise_job_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.setup_reprise_effects ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.setup_reprise_jobs,
  public.setup_reprise_job_sources,
  public.setup_reprise_job_capabilities,
  public.setup_reprise_effects
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.setup_reprise_jobs,
  public.setup_reprise_job_sources,
  public.setup_reprise_job_capabilities,
  public.setup_reprise_effects TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'setup-reprise-source',
  'setup-reprise-source',
  false,
  10000000,
  ARRAY[
    'text/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/pdf'
  ]
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 10000000,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

CREATE OR REPLACE FUNCTION public.confirm_setup_reprise(
  p_organization_id UUID,
  p_job_id UUID,
  p_actor_id UUID,
  p_expected_revision INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.setup_reprise_jobs%ROWTYPE;
  v_record JSONB;
  v_data JSONB;
  v_item JSONB;
  v_source_id UUID;
  v_source_sha TEXT;
  v_source_name TEXT;
  v_source_mime TEXT;
  v_location JSONB;
  v_excerpt TEXT;
  v_identity TEXT;
  v_target_id UUID;
  v_client_id UUID;
  v_client_candidates UUID[];
  v_record_id UUID;
  v_kind TEXT;
  v_number TEXT;
  v_title TEXT;
  v_issue_date DATE;
  v_valid_until DATE;
  v_status TEXT;
  v_item_rows JSONB;
  v_position INTEGER;
  v_quantity NUMERIC(10,3);
  v_unit_price NUMERIC(10,2);
  v_vat NUMERIC(5,2);
  v_total_ht NUMERIC(10,2);
  v_validity_days INTEGER;
  v_client_name TEXT;
  v_client_email TEXT;
  v_client_phone TEXT;
  v_client_siret TEXT;
  v_client_address TEXT;
  v_client_type TEXT;
  v_results JSONB := jsonb_build_object(
    'clients', 0, 'quotes', 0, 'catalogMaterials', 0, 'catalogLabor', 0,
    'excluded', 0, 'alreadyImported', 0
  );
  v_included INTEGER := 0;
  v_excluded INTEGER := 0;
BEGIN
  IF COALESCE(auth.role() = 'service_role', false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Setup reprise finalization requires the service role' USING ERRCODE = '42501';
  END IF;
  IF p_organization_id IS NULL OR p_job_id IS NULL OR p_actor_id IS NULL OR p_expected_revision IS NULL THEN
    RAISE EXCEPTION 'Setup reprise identity is required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.organizations AS o
  WHERE o.id = p_organization_id AND o.anonymized_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Setup reprise organization is unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM 1
  FROM public.memberships AS m
  JOIN public.roles AS r ON r.id = m.role_id AND r.organization_id = m.organization_id
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_id
    AND m.is_active IS TRUE
    AND r.slug = 'owner'
  FOR SHARE OF m;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Setup reprise actor is not the active organization owner' USING ERRCODE = '42501';
  END IF;

  SELECT j.* INTO v_job
  FROM public.setup_reprise_jobs AS j
  WHERE j.id = p_job_id AND j.organization_id = p_organization_id AND j.created_by = p_actor_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Setup reprise job is unavailable' USING ERRCODE = '42501';
  END IF;
  IF v_job.status = 'confirmed' THEN
    RETURN v_job.result;
  END IF;
  IF v_job.status NOT IN ('ready') OR v_job.expires_at <= now() THEN
    RAISE EXCEPTION 'Setup reprise job is not ready' USING ERRCODE = '55000';
  END IF;
  IF v_job.revision <> p_expected_revision THEN
    RAISE EXCEPTION 'Setup reprise revision changed' USING ERRCODE = '40001';
  END IF;
  IF jsonb_array_length(v_job.proposal) > 500 THEN
    RAISE EXCEPTION 'Setup reprise proposal exceeds the record limit' USING ERRCODE = '22023';
  END IF;

  IF (
    SELECT count(*) > 5 OR COALESCE(sum(s.size_bytes), 0) > 10000000
    FROM public.setup_reprise_job_sources AS s
    WHERE s.job_id = p_job_id AND s.organization_id = p_organization_id
  ) THEN
    RAISE EXCEPTION 'Setup reprise source limit exceeded' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.setup_reprise_job_sources AS s
    WHERE s.job_id = p_job_id AND s.organization_id = p_organization_id
      AND s.mime_type = 'application/pdf'
  ) AND (v_job.external_consent_at IS NULL OR NULLIF(btrim(v_job.provider_name), '') IS NULL) THEN
    RAISE EXCEPTION 'Setup reprise PDF consent or provider is missing' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.setup_reprise_job_sources AS s
    WHERE s.job_id = p_job_id AND s.organization_id = p_organization_id
      AND s.failure_code IS NOT NULL AND s.excluded_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Setup reprise has unresolved source failures' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_job.proposal) AS entry(value)
    JOIN public.setup_reprise_job_sources AS s
      ON s.id = (entry.value->'source'->>'sourceId')::UUID
     AND s.job_id = p_job_id AND s.organization_id = p_organization_id
    WHERE s.excluded_at IS NOT NULL
      AND COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'Setup reprise has included records from an excluded source' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) FILTER (WHERE COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS TRUE),
         count(*) FILTER (WHERE COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS NOT TRUE)
  INTO v_excluded, v_included
  FROM jsonb_array_elements(v_job.proposal) AS entry(value);
  IF v_included = 0 THEN
    RAISE EXCEPTION 'Setup reprise has no records selected' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_job.proposal) AS entry(value)
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(entry.value->'questions', '[]'::JSONB)) AS q(value)
    WHERE COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS NOT TRUE
      AND q.value->>'resolved' IS DISTINCT FROM 'true'
  ) THEN
    RAISE EXCEPTION 'Setup reprise has unresolved questions' USING ERRCODE = '22023';
  END IF;
  v_results := jsonb_set(v_results, '{excluded}', to_jsonb(v_excluded), true);

  -- Clients are created first so a quote can reuse a matching client from this batch.
  FOR v_record IN
    SELECT entry.value
    FROM jsonb_array_elements(v_job.proposal) AS entry(value)
    WHERE entry.value->>'kind' = 'client'
      AND COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS NOT TRUE
    ORDER BY entry.value->>'id'
  LOOP
    v_record_id := (v_record->>'id')::UUID;
    v_data := v_record->'data';
    v_kind := v_record->>'kind';
    v_source_id := (v_record->'source'->>'sourceId')::UUID;
    v_location := v_record->'source'->'location';
    v_excerpt := v_record->'source'->>'excerpt';
    SELECT s.sha256, s.filename, s.mime_type INTO v_source_sha, v_source_name, v_source_mime
    FROM public.setup_reprise_job_sources AS s
    WHERE s.id = v_source_id AND s.job_id = p_job_id AND s.organization_id = p_organization_id;
    IF NOT FOUND OR v_source_sha IS DISTINCT FROM v_record->'source'->>'sourceSha256'
       OR v_source_name IS DISTINCT FROM v_record->'source'->>'sourceName'
       OR v_excerpt IS NULL OR octet_length(v_excerpt) NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'Setup reprise source provenance is invalid' USING ERRCODE = '22023';
    END IF;
    v_identity := v_source_sha || ':' || v_kind || ':' || v_location::TEXT || ':' || v_excerpt;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_organization_id::TEXT), pg_catalog.hashtext(v_identity));
    SELECT e.target_id INTO v_target_id
    FROM public.setup_reprise_effects AS e
    WHERE e.organization_id = p_organization_id AND e.source_sha256 = v_source_sha
      AND e.record_kind = v_kind AND e.source_location = v_location AND e.source_excerpt = v_excerpt;
    IF FOUND THEN
      v_results := jsonb_set(v_results, '{alreadyImported}', to_jsonb((v_results->>'alreadyImported')::INTEGER + 1), true);
      CONTINUE;
    END IF;
    IF COALESCE(NULLIF(btrim(v_data->>'company_name'), ''), NULLIF(btrim(v_data->>'first_name'), ''), NULLIF(btrim(v_data->>'last_name'), '')) IS NULL THEN
      RAISE EXCEPTION 'Setup reprise client name is required' USING ERRCODE = '22023';
    END IF;
    IF NULLIF(v_data->>'email', '') IS NOT NULL AND v_data->>'email' !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$' THEN
      RAISE EXCEPTION 'Setup reprise client email is invalid' USING ERRCODE = '22023';
    END IF;
    IF NULLIF(v_data->>'status', '') IS NOT NULL AND v_data->>'status' NOT IN ('active', 'prospect', 'lead_hot', 'lead_cold', 'subcontractor', 'inactive') THEN
      RAISE EXCEPTION 'Setup reprise client status is invalid' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.clients (
      organization_id, created_by, type, company_name, contact_name, first_name, last_name,
      email, phone, siret, siren, vat_number, address_line1, postal_code, city,
      payment_terms_days, notes, source, status
    ) VALUES (
      p_organization_id, p_actor_id,
      CASE WHEN NULLIF(btrim(v_data->>'company_name'), '') IS NOT NULL THEN 'company' ELSE 'individual' END,
      NULLIF(btrim(v_data->>'company_name'), ''), NULLIF(btrim(v_data->>'contact_name'), ''),
      NULLIF(btrim(v_data->>'first_name'), ''), NULLIF(btrim(v_data->>'last_name'), ''),
      NULLIF(btrim(v_data->>'email'), ''), NULLIF(btrim(v_data->>'phone'), ''),
      NULLIF(regexp_replace(v_data->>'siret', '\s', '', 'g'), ''),
      NULLIF(regexp_replace(v_data->>'siren', '\s', '', 'g'), ''),
      NULLIF(btrim(v_data->>'vat_number'), ''), NULLIF(btrim(v_data->>'address_line1'), ''),
      NULLIF(btrim(v_data->>'postal_code'), ''), NULLIF(btrim(v_data->>'city'), ''),
      CASE WHEN NULLIF(v_data->>'payment_terms_days', '') IS NULL THEN NULL ELSE (v_data->>'payment_terms_days')::INTEGER END,
      NULLIF(btrim(v_data->>'notes'), ''), NULLIF(btrim(v_data->>'source'), ''), NULLIF(v_data->>'status', '')
    ) RETURNING id INTO v_target_id;
    INSERT INTO public.setup_reprise_effects (
      job_id, organization_id, record_id, record_kind, target_id, source_sha256,
      source_filename, source_mime_type, source_location, source_excerpt
    ) VALUES (
      p_job_id, p_organization_id, v_record_id, v_kind, v_target_id, v_source_sha,
      v_source_name, v_source_mime, v_location, v_excerpt
    );
    v_results := jsonb_set(v_results, '{clients}', to_jsonb((v_results->>'clients')::INTEGER + 1), true);
  END LOOP;

  FOR v_record IN
    SELECT entry.value
    FROM jsonb_array_elements(v_job.proposal) AS entry(value)
    WHERE entry.value->>'kind' IN ('quote', 'catalog_material', 'catalog_labor')
      AND COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS NOT TRUE
    ORDER BY entry.value->>'id'
  LOOP
    v_record_id := (v_record->>'id')::UUID;
    v_data := v_record->'data';
    v_kind := v_record->>'kind';
    v_source_id := (v_record->'source'->>'sourceId')::UUID;
    v_location := v_record->'source'->'location';
    v_excerpt := v_record->'source'->>'excerpt';
    SELECT s.sha256, s.filename, s.mime_type INTO v_source_sha, v_source_name, v_source_mime
    FROM public.setup_reprise_job_sources AS s
    WHERE s.id = v_source_id AND s.job_id = p_job_id AND s.organization_id = p_organization_id;
    IF NOT FOUND OR v_source_sha IS DISTINCT FROM v_record->'source'->>'sourceSha256'
       OR v_source_name IS DISTINCT FROM v_record->'source'->>'sourceName'
       OR v_excerpt IS NULL OR octet_length(v_excerpt) NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'Setup reprise source provenance is invalid' USING ERRCODE = '22023';
    END IF;
    v_identity := v_source_sha || ':' || v_kind || ':' || v_location::TEXT || ':' || v_excerpt;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_organization_id::TEXT), pg_catalog.hashtext(v_identity));
    SELECT e.target_id INTO v_target_id
    FROM public.setup_reprise_effects AS e
    WHERE e.organization_id = p_organization_id AND e.source_sha256 = v_source_sha
      AND e.record_kind = v_kind AND e.source_location = v_location AND e.source_excerpt = v_excerpt;
    IF FOUND THEN
      v_results := jsonb_set(v_results, '{alreadyImported}', to_jsonb((v_results->>'alreadyImported')::INTEGER + 1), true);
      CONTINUE;
    END IF;

    IF v_kind = 'catalog_material' THEN
      IF NULLIF(btrim(v_data->>'name'), '') IS NULL OR v_data->>'item_kind' NOT IN ('article', 'service') THEN
        RAISE EXCEPTION 'Setup reprise catalog article name or type is required' USING ERRCODE = '22023';
      END IF;
      INSERT INTO public.materials (
        organization_id, name, reference, item_kind, unit, category, supplier,
        purchase_price, margin_rate, sale_price, vat_rate
      ) VALUES (
        p_organization_id, btrim(v_data->>'name'), NULLIF(btrim(v_data->>'reference'), ''), v_data->>'item_kind',
        NULLIF(btrim(v_data->>'unit'), ''), NULLIF(btrim(v_data->>'category'), ''), NULLIF(btrim(v_data->>'supplier'), ''),
        CASE WHEN NULLIF(v_data->>'purchase_price', '') IS NULL THEN NULL ELSE (v_data->>'purchase_price')::NUMERIC(10,2) END,
        CASE WHEN NULLIF(v_data->>'margin_rate', '') IS NULL THEN NULL ELSE (v_data->>'margin_rate')::NUMERIC(5,2) END,
        CASE WHEN NULLIF(v_data->>'sale_price', '') IS NULL THEN NULL ELSE (v_data->>'sale_price')::NUMERIC(10,2) END,
        CASE WHEN NULLIF(v_data->>'vat_rate', '') IS NULL THEN NULL ELSE (v_data->>'vat_rate')::NUMERIC(5,2) END
      ) RETURNING id INTO v_target_id;
      INSERT INTO public.setup_reprise_effects (
        job_id, organization_id, record_id, record_kind, target_id, source_sha256,
        source_filename, source_mime_type, source_location, source_excerpt
      ) VALUES (
        p_job_id, p_organization_id, v_record_id, v_kind, v_target_id, v_source_sha,
        v_source_name, v_source_mime, v_location, v_excerpt
      );
      v_results := jsonb_set(v_results, '{catalogMaterials}', to_jsonb((v_results->>'catalogMaterials')::INTEGER + 1), true);
    ELSIF v_kind = 'catalog_labor' THEN
      IF NULLIF(btrim(v_data->>'designation'), '') IS NULL THEN
        RAISE EXCEPTION 'Setup reprise catalog labor designation is required' USING ERRCODE = '22023';
      END IF;
      IF NULLIF(v_data->>'type', '') IS NOT NULL AND v_data->>'type' NOT IN ('human', 'machine', 'equipment', 'subcontractor', 'other') THEN
        RAISE EXCEPTION 'Setup reprise catalog labor type is invalid' USING ERRCODE = '22023';
      END IF;
      INSERT INTO public.labor_rates (
        organization_id, designation, reference, type, unit, category, cost_rate, rate, vat_rate, margin_rate
      ) VALUES (
        p_organization_id, btrim(v_data->>'designation'), NULLIF(btrim(v_data->>'reference'), ''),
        COALESCE(NULLIF(v_data->>'type', ''), 'human'), NULLIF(btrim(v_data->>'unit'), ''),
        NULLIF(btrim(v_data->>'category'), ''),
        CASE WHEN NULLIF(v_data->>'cost_rate', '') IS NULL THEN NULL ELSE (v_data->>'cost_rate')::NUMERIC(10,2) END,
        CASE WHEN NULLIF(v_data->>'rate', '') IS NULL THEN NULL ELSE (v_data->>'rate')::NUMERIC(10,2) END,
        CASE WHEN NULLIF(v_data->>'vat_rate', '') IS NULL THEN NULL ELSE (v_data->>'vat_rate')::NUMERIC(5,2) END,
        0
      ) RETURNING id INTO v_target_id;
      INSERT INTO public.setup_reprise_effects (
        job_id, organization_id, record_id, record_kind, target_id, source_sha256,
        source_filename, source_mime_type, source_location, source_excerpt
      ) VALUES (
        p_job_id, p_organization_id, v_record_id, v_kind, v_target_id, v_source_sha,
        v_source_name, v_source_mime, v_location, v_excerpt
      );
      v_results := jsonb_set(v_results, '{catalogLabor}', to_jsonb((v_results->>'catalogLabor')::INTEGER + 1), true);
    ELSE
      v_number := NULLIF(btrim(v_data->>'number'), '');
      v_title := NULLIF(btrim(v_data->>'title'), '');
      v_client_name := NULLIF(btrim(v_data->'client'->>'name'), '');
      v_client_email := NULLIF(btrim(v_data->'client'->>'email'), '');
      v_client_phone := NULLIF(btrim(v_data->'client'->>'phone'), '');
      v_client_siret := NULLIF(regexp_replace(v_data->'client'->>'siret', '\s', '', 'g'), '');
      v_client_address := NULLIF(btrim(v_data->'client'->>'address_line1'), '');
      v_client_type := NULLIF(v_data->'client'->>'type', '');
      IF v_number IS NULL OR v_title IS NULL OR v_client_name IS NULL
         OR NULLIF(v_data->>'issue_date', '') IS NULL
         OR NULLIF(v_data->>'status', '') NOT IN ('draft', 'sent', 'accepted', 'refused') THEN
        RAISE EXCEPTION 'Setup reprise historical quote has missing required values' USING ERRCODE = '22023';
      END IF;
      IF v_client_email IS NOT NULL AND v_client_email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$' THEN
        RAISE EXCEPTION 'Setup reprise historical quote client email is invalid' USING ERRCODE = '22023';
      END IF;
      v_issue_date := (v_data->>'issue_date')::DATE;
      v_valid_until := CASE WHEN NULLIF(v_data->>'valid_until', '') IS NULL THEN NULL ELSE (v_data->>'valid_until')::DATE END;
      v_status := v_data->>'status';
      IF EXISTS (
        SELECT 1 FROM public.quotes q
        WHERE q.organization_id = p_organization_id AND q.number = v_number AND q.is_archived IS FALSE
      ) THEN
        RAISE EXCEPTION 'Setup reprise quote number already exists' USING ERRCODE = '23505';
      END IF;
      SELECT array_agg(c.id ORDER BY c.created_at DESC) INTO v_client_candidates
      FROM public.clients AS c
      WHERE c.organization_id = p_organization_id AND c.is_archived IS FALSE
        AND (
          (v_client_email IS NOT NULL AND lower(c.email) = lower(v_client_email))
          OR lower(COALESCE(NULLIF(c.company_name, ''), concat_ws(' ', c.first_name, c.last_name))) = lower(v_client_name)
        );
      IF COALESCE(cardinality(v_client_candidates), 0) > 1 THEN
        RAISE EXCEPTION 'Setup reprise quote client match is ambiguous' USING ERRCODE = '23505';
      ELSIF COALESCE(cardinality(v_client_candidates), 0) = 1 THEN
        v_client_id := v_client_candidates[1];
      ELSE
        IF v_client_type NOT IN ('company', 'individual') THEN
          RAISE EXCEPTION 'Setup reprise quote client type is required when no client matches' USING ERRCODE = '22023';
        END IF;
        INSERT INTO public.clients (
          organization_id, created_by, type, company_name, first_name, last_name,
          email, phone, siret, address_line1, status
        ) VALUES (
          p_organization_id, p_actor_id, v_client_type,
          CASE WHEN v_client_type = 'company' THEN v_client_name ELSE NULL END,
          CASE WHEN v_client_type = 'individual' THEN split_part(v_client_name, ' ', 1) ELSE NULL END,
          CASE WHEN v_client_type = 'individual' THEN NULLIF(substr(v_client_name, length(split_part(v_client_name, ' ', 1)) + 2), '') ELSE NULL END,
          v_client_email, v_client_phone, v_client_siret, v_client_address, NULL
        ) RETURNING id INTO v_client_id;
        v_results := jsonb_set(v_results, '{clients}', to_jsonb((v_results->>'clients')::INTEGER + 1), true);
      END IF;

      v_item_rows := COALESCE(v_data->'items', '[]'::JSONB);
      IF jsonb_typeof(v_item_rows) IS DISTINCT FROM 'array'
         OR jsonb_array_length(v_item_rows) < 1 OR jsonb_array_length(v_item_rows) > 100 THEN
        RAISE EXCEPTION 'Setup reprise quote item count is invalid' USING ERRCODE = '22023';
      END IF;
      v_position := 0;
      v_total_ht := 0;
      FOR v_item IN SELECT entry.value FROM jsonb_array_elements(v_item_rows) AS entry(value)
      LOOP
        v_position := v_position + 1;
        IF NULLIF(btrim(v_item->>'description'), '') IS NULL OR NULLIF(btrim(v_item->>'unit'), '') IS NULL
           OR NULLIF(v_item->>'quantity', '') IS NULL OR NULLIF(v_item->>'unit_price', '') IS NULL
           OR NULLIF(v_item->>'vat_rate', '') IS NULL THEN
          RAISE EXCEPTION 'Setup reprise quote line has missing values' USING ERRCODE = '22023';
        END IF;
        v_quantity := (v_item->>'quantity')::NUMERIC(10,3);
        v_unit_price := (v_item->>'unit_price')::NUMERIC(10,2);
        v_vat := (v_item->>'vat_rate')::NUMERIC(5,2);
        IF v_quantity <= 0 OR v_unit_price < 0 OR v_vat < 0 OR v_vat > 100 THEN
          RAISE EXCEPTION 'Setup reprise quote line values are invalid' USING ERRCODE = '22023';
        END IF;
        v_total_ht := v_total_ht + pg_catalog.round(v_quantity * v_unit_price, 2);
      END LOOP;
      v_validity_days := CASE
        WHEN v_valid_until IS NULL THEN 30
        ELSE GREATEST(0, (v_valid_until - v_issue_date))
      END;
      v_target_id := public.import_historical_document(
        'quote', p_organization_id, p_actor_id,
        jsonb_build_object(
          'client_id', v_client_id, 'number', v_number, 'title', v_title,
          'status', v_status, 'issue_date', v_issue_date,
          'valid_until', v_valid_until, 'validity_days', v_validity_days,
          'notes_client', NULLIF(btrim(v_data->>'notes'), ''), 'currency', 'EUR'
        ),
        v_item_rows
      );
      INSERT INTO public.setup_reprise_effects (
        job_id, organization_id, record_id, record_kind, target_id, source_sha256,
        source_filename, source_mime_type, source_location, source_excerpt
      ) VALUES (
        p_job_id, p_organization_id, v_record_id, v_kind, v_target_id, v_source_sha,
        v_source_name, v_source_mime, v_location, v_excerpt
      );
      v_results := jsonb_set(v_results, '{quotes}', to_jsonb((v_results->>'quotes')::INTEGER + 1), true);
    END IF;
  END LOOP;

  UPDATE public.setup_reprise_jobs
  SET status = 'confirmed', confirmed_at = now(), result = v_results,
      revision = revision + 1, updated_at = now()
  WHERE id = p_job_id AND organization_id = p_organization_id;
  UPDATE public.setup_reprise_job_capabilities
  SET revoked_at = now()
  WHERE job_id = p_job_id AND organization_id = p_organization_id AND revoked_at IS NULL;
  RETURN v_results;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_setup_reprise(UUID, UUID, UUID, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_setup_reprise(UUID, UUID, UUID, INTEGER)
  TO service_role;

CREATE OR REPLACE FUNCTION public.exclude_setup_reprise_source(
  p_organization_id UUID,
  p_job_id UUID,
  p_actor_id UUID,
  p_expected_revision INTEGER,
  p_source_id UUID,
  p_proposal JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.setup_reprise_jobs%ROWTYPE;
BEGIN
  IF COALESCE(auth.role() = 'service_role', false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Setup reprise source exclusion requires the service role' USING ERRCODE = '42501';
  END IF;
  PERFORM 1
  FROM public.memberships AS m
  JOIN public.roles AS r ON r.id = m.role_id AND r.organization_id = m.organization_id
  JOIN public.organizations AS o ON o.id = m.organization_id
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_id
    AND m.is_active IS TRUE
    AND r.slug = 'owner'
    AND o.anonymized_at IS NULL
  FOR SHARE OF m;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Setup reprise actor is not the active organization owner' USING ERRCODE = '42501';
  END IF;
  SELECT j.* INTO v_job
  FROM public.setup_reprise_jobs AS j
  WHERE j.id = p_job_id AND j.organization_id = p_organization_id AND j.created_by = p_actor_id
  FOR UPDATE;
  IF NOT FOUND OR v_job.status NOT IN ('failed', 'ready') OR v_job.revision <> p_expected_revision
     OR v_job.expires_at <= now() THEN
    RAISE EXCEPTION 'Setup reprise source exclusion is stale' USING ERRCODE = '40001';
  END IF;
  IF jsonb_typeof(p_proposal) IS DISTINCT FROM 'array' OR jsonb_array_length(p_proposal) > 500
     OR EXISTS (
       SELECT 1
       FROM jsonb_array_elements(p_proposal) AS entry(value)
       WHERE entry.value->'source'->>'sourceId' = p_source_id::TEXT
         AND COALESCE((entry.value->>'excluded')::BOOLEAN, false) IS NOT TRUE
     ) THEN
    RAISE EXCEPTION 'Setup reprise excluded source still has included records' USING ERRCODE = '22023';
  END IF;
  IF v_job.status = 'failed' AND v_job.failure_code IS NOT NULL THEN
    UPDATE public.setup_reprise_job_sources
    SET failure_code = COALESCE(failure_code, v_job.failure_code)
    WHERE job_id = p_job_id AND organization_id = p_organization_id
      AND mime_type = 'application/pdf' AND failure_code IS NULL;
  END IF;
  UPDATE public.setup_reprise_job_sources
  SET excluded_at = now(), excluded_by = p_actor_id
  WHERE id = p_source_id AND job_id = p_job_id AND organization_id = p_organization_id
    AND failure_code IS NOT NULL AND excluded_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Setup reprise source cannot be excluded' USING ERRCODE = '22023';
  END IF;
  UPDATE public.setup_reprise_jobs AS j
  SET proposal = p_proposal,
      status = CASE
        WHEN j.status = 'failed' AND NOT EXISTS (
          SELECT 1 FROM public.setup_reprise_job_sources AS s
          WHERE s.job_id = p_job_id AND s.organization_id = p_organization_id
            AND s.failure_code IS NOT NULL AND s.excluded_at IS NULL
        ) THEN 'ready'
        ELSE j.status
      END,
      failure_code = CASE
        WHEN j.status = 'failed' AND NOT EXISTS (
          SELECT 1 FROM public.setup_reprise_job_sources AS s
          WHERE s.job_id = p_job_id AND s.organization_id = p_organization_id
            AND s.failure_code IS NOT NULL AND s.excluded_at IS NULL
        ) THEN NULL
        ELSE j.failure_code
      END,
      revision = j.revision + 1,
      reviewed_at = now(),
      reviewed_by = p_actor_id,
      updated_at = now()
  WHERE j.id = p_job_id AND j.organization_id = p_organization_id AND j.revision = p_expected_revision;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Setup reprise source exclusion is stale' USING ERRCODE = '40001';
  END IF;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.exclude_setup_reprise_source(UUID, UUID, UUID, INTEGER, UUID, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.exclude_setup_reprise_source(UUID, UUID, UUID, INTEGER, UUID, JSONB)
  TO service_role;

COMMENT ON TABLE public.setup_reprise_jobs IS
  'Tenant-scoped staging proposals for setup data imports. Business tables remain unchanged until the owner explicitly confirms.';
COMMENT ON TABLE public.setup_reprise_job_capabilities IS
  'SHA-256 digests of job-scoped, expiring Hermes capabilities. Raw bearer capabilities are never stored.';
COMMENT ON TABLE public.setup_reprise_effects IS
  'Idempotent links from a reviewed source record and provenance to exactly one created business record.';
COMMENT ON FUNCTION public.confirm_setup_reprise(UUID, UUID, UUID, INTEGER) IS
  'Atomically imports a reviewed setup proposal. Repeated confirmation returns the stored result; historical quotes use the existing archival import path and are never issued.';

COMMIT;
