BEGIN;

-- Manual supplier invoices have no PDP message identity or receipt timestamp.
-- NULL keeps the PA ingestion identity honest while its existing UNIQUE key remains
-- idempotent for non-null PA message IDs.
ALTER TABLE public.received_invoices
  ALTER COLUMN pa_message_id DROP NOT NULL,
  ALTER COLUMN pa_received_at DROP NOT NULL,
  ALTER COLUMN supplier_siren DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'pdp',
  ADD COLUMN IF NOT EXISTS original_source_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS original_source_name TEXT,
  ADD CONSTRAINT received_invoices_source_name_check
    CHECK (original_source_name IS NULL OR length(btrim(original_source_name)) BETWEEN 1 AND 180);
ALTER TABLE public.received_invoices
  ADD CONSTRAINT received_invoice_original_source_path_check
  CHECK (
    (original_source_storage_path IS NULL) = (original_source_name IS NULL)
    AND (
      original_source_storage_path IS NULL
      OR original_source_storage_path ~ (
        '^' || organization_id::TEXT || '/received-invoices/' || id::TEXT
        || '/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.]pdf$'
      )
    )
  );

CREATE OR REPLACE FUNCTION public.prevent_received_invoice_source_replacement()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.original_source_storage_path IS NOT NULL
     AND (
       NEW.original_source_storage_path IS DISTINCT FROM OLD.original_source_storage_path
       OR NEW.original_source_name IS DISTINCT FROM OLD.original_source_name
     ) THEN
    RAISE EXCEPTION 'La pièce originale d’une facture reçue est immuable.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS received_invoice_source_immutable ON public.received_invoices;
CREATE TRIGGER received_invoice_source_immutable
  BEFORE UPDATE OF original_source_storage_path, original_source_name
  ON public.received_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_received_invoice_source_replacement();

DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'received_invoices_source_type_check'
      AND conrelid = 'public.received_invoices'::pg_catalog.regclass
  ) THEN
    ALTER TABLE public.received_invoices
      ADD CONSTRAINT received_invoices_source_type_check
      CHECK (source_type IN ('pdp', 'manual'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'received_invoices_id_organization_key'
      AND conrelid = 'public.received_invoices'::pg_catalog.regclass
  ) THEN
    ALTER TABLE public.received_invoices
      ADD CONSTRAINT received_invoices_id_organization_key UNIQUE (id, organization_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chantiers_id_organization_key'
      AND conrelid = 'public.chantiers'::pg_catalog.regclass
  ) THEN
    ALTER TABLE public.chantiers
      ADD CONSTRAINT chantiers_id_organization_key UNIQUE (id, organization_id);
  END IF;
END;
$constraint$;

CREATE TABLE IF NOT EXISTS public.received_invoice_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  received_invoice_id UUID NOT NULL,
  chantier_id UUID NOT NULL,
  label TEXT NOT NULL,
  amount_ht_cents BIGINT NOT NULL CHECK (amount_ht_cents BETWEEN 1 AND 9999999999),
  vat_rate NUMERIC(5,2) NOT NULL CHECK (vat_rate IN (0, 5.5, 10, 20)),
  category TEXT NOT NULL DEFAULT 'autre',
  position SMALLINT NOT NULL CHECK (position BETWEEN 0 AND 99),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT received_invoice_allocations_label_check CHECK (length(btrim(label)) BETWEEN 1 AND 200),
  CONSTRAINT received_invoice_allocations_category_check CHECK (category IN ('materiel', 'sous_traitance', 'location', 'transport', 'autre')),
  CONSTRAINT received_invoice_allocations_invoice_org_fkey
    FOREIGN KEY (received_invoice_id, organization_id)
    REFERENCES public.received_invoices(id, organization_id) ON DELETE CASCADE,
  CONSTRAINT received_invoice_allocations_chantier_org_fkey
    FOREIGN KEY (chantier_id, organization_id)
    REFERENCES public.chantiers(id, organization_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT received_invoice_allocations_invoice_position_key UNIQUE (received_invoice_id, position)
);

-- Safe to apply if the earlier unpublished form of 227 already created the table.
ALTER TABLE public.received_invoice_allocations
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'autre';
DO $category_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'received_invoice_allocations_category_check'
      AND conrelid = 'public.received_invoice_allocations'::pg_catalog.regclass
  ) THEN
    ALTER TABLE public.received_invoice_allocations
      ADD CONSTRAINT received_invoice_allocations_category_check
      CHECK (category IN ('materiel', 'sous_traitance', 'location', 'transport', 'autre'));
  END IF;
END;
$category_constraint$;

CREATE INDEX IF NOT EXISTS idx_received_invoice_allocations_chantier
  ON public.received_invoice_allocations (organization_id, chantier_id, received_invoice_id);
CREATE INDEX IF NOT EXISTS idx_received_invoice_allocations_invoice
  ON public.received_invoice_allocations (received_invoice_id, organization_id);
ALTER TABLE public.received_invoice_allocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS received_invoice_allocations_select ON public.received_invoice_allocations;
CREATE POLICY received_invoice_allocations_select
  ON public.received_invoice_allocations FOR SELECT TO authenticated
  USING (
    organization_id = public.get_user_org_id()
    AND public.user_has_permission('received_invoices.view')
  );
REVOKE ALL PRIVILEGES ON TABLE public.received_invoice_allocations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.received_invoice_allocations TO authenticated;

-- All document bytes remain private and are transferred through authenticated
-- server routes/actions; browser roles receive no direct Storage policies.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'received-invoice-sources',
  'received-invoice-sources',
  false,
  10485760,
  ARRAY['application/pdf']::TEXT[]
)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

CREATE OR REPLACE FUNCTION public.guard_received_invoice_legacy_chantier()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.chantier_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.received_invoice_allocations AS allocation
       WHERE allocation.received_invoice_id = NEW.id
         AND allocation.organization_id = NEW.organization_id
     ) THEN
    RAISE EXCEPTION 'Une facture ventilée ne peut pas conserver de chantier legacy.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_guard_received_invoice_legacy_chantier ON public.received_invoices;
CREATE TRIGGER trg_guard_received_invoice_legacy_chantier
  BEFORE INSERT OR UPDATE OF chantier_id ON public.received_invoices
  FOR EACH ROW EXECUTE FUNCTION public.guard_received_invoice_legacy_chantier();

CREATE OR REPLACE FUNCTION public.prevent_received_invoice_allocated_total_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF (
       NEW.total_ht IS DISTINCT FROM OLD.total_ht
       OR NEW.total_tva IS DISTINCT FROM OLD.total_tva
     )
     AND EXISTS (
       SELECT 1
       FROM public.received_invoice_allocations AS allocation
       WHERE allocation.received_invoice_id = OLD.id
         AND allocation.organization_id = OLD.organization_id
     ) THEN
    RAISE EXCEPTION 'Les totaux d’une facture ventilée ne peuvent pas changer sans une nouvelle ventilation.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_prevent_received_invoice_allocated_total_change ON public.received_invoices;
CREATE TRIGGER trg_prevent_received_invoice_allocated_total_change
  BEFORE UPDATE OF total_ht, total_tva ON public.received_invoices
  FOR EACH ROW EXECUTE FUNCTION public.prevent_received_invoice_allocated_total_change();

CREATE OR REPLACE FUNCTION public.save_received_invoice_allocations(
  p_invoice_id UUID,
  p_allocations JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id UUID;
  v_active_membership_count BIGINT;
  v_organization_id UUID;
  v_invoice RECORD;
  v_line_count BIGINT;
  v_total_ht_cents BIGINT;
  v_total_tva_cents BIGINT;
  v_org RECORD;
  v_membership RECORD;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL OR auth.role() IS DISTINCT FROM 'authenticated' THEN
    RAISE EXCEPTION 'Non authentifié.' USING ERRCODE = '42501';
  END IF;

  SELECT count(*), (array_agg(m.organization_id ORDER BY m.created_at, m.id))[1]
  INTO v_active_membership_count, v_organization_id
  FROM public.memberships AS m
  WHERE m.user_id = v_user_id
    AND m.is_active IS TRUE;
  IF v_active_membership_count <> 1 OR v_organization_id IS NULL THEN
    RAISE EXCEPTION 'Organisation active introuvable.' USING ERRCODE = '42501';
  END IF;

  SELECT o.id INTO v_org
  FROM public.organizations AS o
  WHERE o.id = v_organization_id
    AND o.anonymized_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Organisation indisponible.' USING ERRCODE = '42501';
  END IF;

  SELECT m.id INTO v_membership
  FROM public.memberships AS m
  JOIN public.roles AS r
    ON r.id = m.role_id
   AND r.organization_id = m.organization_id
  WHERE m.user_id = v_user_id
    AND m.organization_id = v_organization_id
    AND m.is_active IS TRUE
  FOR SHARE OF m;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appartenance active introuvable.' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_permission('received_invoices.process')
     OR NOT public.user_has_permission('chantiers.expenses.edit') THEN
    RAISE EXCEPTION 'Permission refusée.' USING ERRCODE = '42501';
  END IF;

  IF p_invoice_id IS NULL OR jsonb_typeof(p_allocations) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'La facture et ses lignes sont requises.' USING ERRCODE = '22023';
  END IF;
  v_line_count := jsonb_array_length(p_allocations);
  IF v_line_count < 1 OR v_line_count > 100 THEN
    RAISE EXCEPTION 'La ventilation doit contenir entre 1 et 100 lignes.' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_allocations) AS item(value)
    WHERE jsonb_typeof(item.value) IS DISTINCT FROM 'object'
       OR item.value - ARRAY['chantier_id', 'label', 'amount_ht_cents', 'vat_rate', 'category']::TEXT[] <> '{}'::JSONB
       OR NOT (item.value ?& ARRAY['chantier_id', 'label', 'amount_ht_cents', 'vat_rate', 'category'])
       OR jsonb_typeof(item.value->'chantier_id') IS DISTINCT FROM 'string'
       OR (item.value->>'chantier_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       OR jsonb_typeof(item.value->'label') IS DISTINCT FROM 'string'
       OR length(btrim(item.value->>'label')) NOT BETWEEN 1 AND 200
       OR jsonb_typeof(item.value->'amount_ht_cents') IS DISTINCT FROM 'number'
       OR (item.value->>'amount_ht_cents') !~ '^[1-9][0-9]{0,9}$'
       OR jsonb_typeof(item.value->'vat_rate') IS DISTINCT FROM 'number'
       OR (item.value->>'vat_rate')::NUMERIC NOT IN (0, 5.5, 10, 20)
       OR jsonb_typeof(item.value->'category') IS DISTINCT FROM 'string'
       OR item.value->>'category' NOT IN ('materiel', 'sous_traitance', 'location', 'transport', 'autre')
  ) THEN
    RAISE EXCEPTION 'Une ligne de ventilation est invalide.' USING ERRCODE = '22023';
  END IF;

  SELECT ri.id, ri.total_ht, ri.total_tva, ri.status
  INTO v_invoice
  FROM public.received_invoices AS ri
  WHERE ri.id = p_invoice_id
    AND ri.organization_id = v_organization_id
  FOR UPDATE OF ri;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Facture introuvable ou non autorisée.' USING ERRCODE = 'P0002';
  END IF;
  IF v_invoice.status = 'rejected' THEN
    RAISE EXCEPTION 'Une facture rejetée ne peut pas être ventilée.' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(sum((item.value->>'amount_ht_cents')::BIGINT), 0)
  INTO v_total_ht_cents
  FROM jsonb_array_elements(p_allocations) AS item(value);
  IF v_total_ht_cents <> round(COALESCE(v_invoice.total_ht, 0) * 100)::BIGINT
     OR v_total_ht_cents <= 0 THEN
    RAISE EXCEPTION 'La somme HT des lignes doit correspondre au total HT de la facture.' USING ERRCODE = '23514';
  END IF;

  SELECT COALESCE(sum(round(bucket.amount_ht_cents * bucket.vat_rate / 100)), 0)::BIGINT
  INTO v_total_tva_cents
  FROM (
    SELECT (item.value->>'vat_rate')::NUMERIC(5,2) AS vat_rate,
           sum((item.value->>'amount_ht_cents')::BIGINT)::NUMERIC AS amount_ht_cents
    FROM jsonb_array_elements(p_allocations) AS item(value)
    GROUP BY (item.value->>'vat_rate')::NUMERIC(5,2)
  ) AS bucket;
  IF v_total_tva_cents <> round(COALESCE(v_invoice.total_tva, 0) * 100)::BIGINT THEN
    RAISE EXCEPTION 'La TVA ventilée doit correspondre au total TVA de la facture.' USING ERRCODE = '23514';
  END IF;

  FOR v_org IN
    SELECT DISTINCT (item.value->>'chantier_id')::UUID AS chantier_id
    FROM jsonb_array_elements(p_allocations) AS item(value)
  LOOP
    PERFORM 1
    FROM public.chantiers AS chantier
    WHERE chantier.id = v_org.chantier_id
      AND chantier.organization_id = v_organization_id
    FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Un chantier est introuvable ou non autorisé.' USING ERRCODE = '23503';
    END IF;
  END LOOP;

  -- All rejection checks precede the first write. The invoice lock serializes
  -- complete replacements; a failed write rolls back the legacy link and rows.
  UPDATE public.received_invoices
  SET chantier_id = NULL,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_invoice_id
    AND organization_id = v_organization_id;

  DELETE FROM public.received_invoice_allocations
  WHERE received_invoice_id = p_invoice_id
    AND organization_id = v_organization_id;

  INSERT INTO public.received_invoice_allocations (
    organization_id, received_invoice_id, chantier_id, label,
    amount_ht_cents, vat_rate, category, position
  )
  SELECT v_organization_id,
         p_invoice_id,
         (item.value->>'chantier_id')::UUID,
         btrim(item.value->>'label'),
         (item.value->>'amount_ht_cents')::BIGINT,
         (item.value->>'vat_rate')::NUMERIC(5,2),
         item.value->>'category',
         (item.ordinality - 1)::SMALLINT
  FROM jsonb_array_elements(p_allocations) WITH ORDINALITY AS item(value, ordinality);

  RETURN pg_catalog.jsonb_build_object('saved', true, 'count', v_line_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.save_received_invoice_allocations(UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_received_invoice_allocations(UUID, JSONB) TO authenticated;

-- PostgreSQL cannot change a RETURNS TABLE row type with CREATE OR REPLACE.
-- Drop/recreate the RPC so clients receive the added category column.
DROP FUNCTION IF EXISTS public.get_received_invoice_costs_for_chantiers(UUID[], UUID);
CREATE OR REPLACE FUNCTION public.get_received_invoice_costs_for_chantiers(
  p_chantier_ids UUID[],
  p_organization_id UUID DEFAULT NULL
)
RETURNS TABLE (
  chantier_id UUID,
  invoice_id UUID,
  invoice_number TEXT,
  supplier_name TEXT,
  invoice_date DATE,
  label TEXT,
  category TEXT,
  allocation_id UUID,
  allocation_position SMALLINT,
  amount_ht_cents BIGINT,
  vat_rate NUMERIC(5,2),
  source_available BOOLEAN,
  include_cost BOOLEAN,
  exclude_expenses BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id UUID;
  v_active_membership_count BIGINT;
  v_organization_id UUID;
  v_org RECORD;
  v_membership RECORD;
  v_requested_count BIGINT;
  v_role TEXT;
  v_can_view_received BOOLEAN := false;
BEGIN
  v_role := auth.role();
  v_user_id := auth.uid();
  IF v_role = 'service_role' THEN
    IF p_organization_id IS NULL THEN
      RAISE EXCEPTION 'Une organisation explicite est requise pour le service.' USING ERRCODE = '42501';
    END IF;
    v_organization_id := p_organization_id;
  ELSIF v_role = 'authenticated' AND v_user_id IS NOT NULL THEN
    SELECT count(*), (array_agg(m.organization_id ORDER BY m.created_at, m.id))[1]
    INTO v_active_membership_count, v_organization_id
    FROM public.memberships AS m
    WHERE m.user_id = v_user_id
      AND m.is_active IS TRUE;
    IF v_active_membership_count <> 1 OR v_organization_id IS NULL THEN
      RAISE EXCEPTION 'Organisation active introuvable.' USING ERRCODE = '42501';
    END IF;
    IF p_organization_id IS NOT NULL AND p_organization_id <> v_organization_id THEN
      RAISE EXCEPTION 'Organisation non autorisée.' USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'Non authentifié.' USING ERRCODE = '42501';
  END IF;

  SELECT o.id INTO v_org
  FROM public.organizations AS o
  WHERE o.id = v_organization_id
    AND o.anonymized_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Organisation indisponible.' USING ERRCODE = '42501';
  END IF;

  IF v_role = 'authenticated' THEN
    SELECT m.id INTO v_membership
    FROM public.memberships AS m
    JOIN public.roles AS r
      ON r.id = m.role_id
     AND r.organization_id = m.organization_id
    WHERE m.user_id = v_user_id
      AND m.organization_id = v_organization_id
      AND m.is_active IS TRUE
    FOR SHARE OF m;
    IF NOT FOUND
       OR NOT public.user_has_permission('chantiers.expenses.view')
       OR NOT public.user_has_permission('chantiers.view') THEN
      RAISE EXCEPTION 'Permission refusée.' USING ERRCODE = '42501';
    END IF;
    v_can_view_received := public.user_has_permission('received_invoices.view');
  END IF;


  IF p_chantier_ids IS NULL OR cardinality(p_chantier_ids) > 500 THEN
    RAISE EXCEPTION 'La liste de chantiers est invalide.' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_requested_count FROM unnest(p_chantier_ids) AS requested(id);
  IF EXISTS (SELECT 1 FROM unnest(p_chantier_ids) AS requested(id) WHERE requested.id IS NULL)
     OR v_requested_count <> (SELECT count(DISTINCT requested.id) FROM unnest(p_chantier_ids) AS requested(id)) THEN
    RAISE EXCEPTION 'La liste de chantiers est invalide.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(p_chantier_ids) AS requested(id)
    LEFT JOIN public.chantiers AS chantier
      ON chantier.id = requested.id
     AND chantier.organization_id = v_organization_id
    WHERE chantier.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Un chantier est introuvable ou non autorisé.' USING ERRCODE = 'P0002';
  END IF;

  RETURN QUERY
  WITH requested AS MATERIALIZED (
    SELECT unnest(p_chantier_ids) AS id
  ),
  cost_lines AS (
    SELECT allocation.chantier_id,
           ri.id AS invoice_id,
           ri.invoice_number,
           ri.supplier_name,
           ri.invoice_date,
           allocation.label,
           allocation.category,
           allocation.id AS allocation_id,
           allocation.position AS allocation_position,
           allocation.amount_ht_cents,
           allocation.vat_rate,
           (v_can_view_received AND ri.original_source_storage_path IS NOT NULL) AS source_available,
           true AS include_cost,
           true AS exclude_expenses
    FROM public.received_invoice_allocations AS allocation
    JOIN public.received_invoices AS ri
      ON ri.id = allocation.received_invoice_id
     AND ri.organization_id = allocation.organization_id
    JOIN requested ON requested.id = allocation.chantier_id
    WHERE allocation.organization_id = v_organization_id
      AND ri.status <> 'rejected'

    UNION ALL

    SELECT ri.chantier_id,
           ri.id AS invoice_id,
           ri.invoice_number,
           ri.supplier_name,
           ri.invoice_date,
           'Facture non ventilée'::TEXT AS label,
           'autre'::TEXT AS category,
           NULL::UUID AS allocation_id,
           0::SMALLINT AS allocation_position,
           round(COALESCE(ri.total_ht, 0) * 100)::BIGINT AS amount_ht_cents,
           NULL::NUMERIC(5,2) AS vat_rate,
           (v_can_view_received AND ri.original_source_storage_path IS NOT NULL) AS source_available,
           true AS include_cost,
           true AS exclude_expenses
    FROM public.received_invoices AS ri
    JOIN requested ON requested.id = ri.chantier_id
    WHERE ri.organization_id = v_organization_id
      AND ri.status <> 'rejected'
      AND NOT EXISTS (
        SELECT 1
        FROM public.received_invoice_allocations AS allocation
        WHERE allocation.received_invoice_id = ri.id
          AND allocation.organization_id = v_organization_id
      )
  ),
  expense_suppression_markers AS (
    SELECT NULL::UUID AS chantier_id,
           ri.id AS invoice_id,
           ri.invoice_number,
           ri.supplier_name,
           ri.invoice_date,
           NULL::TEXT AS label,
           'autre'::TEXT AS category,
           NULL::UUID AS allocation_id,
           0::SMALLINT AS allocation_position,
           0::BIGINT AS amount_ht_cents,
           NULL::NUMERIC(5,2) AS vat_rate,
           (v_can_view_received AND ri.original_source_storage_path IS NOT NULL) AS source_available,
           false AS include_cost,
           true AS exclude_expenses
    FROM public.received_invoices AS ri
    JOIN public.chantier_expenses AS expense
      ON expense.received_invoice_id = ri.id
     AND expense.organization_id = v_organization_id
    JOIN requested ON requested.id = expense.chantier_id
    WHERE ri.organization_id = v_organization_id
      AND ri.status <> 'rejected'
      AND (
        ri.chantier_id IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM public.received_invoice_allocations AS allocation
          WHERE allocation.received_invoice_id = ri.id
            AND allocation.organization_id = v_organization_id
        )
      )
    GROUP BY ri.id, ri.invoice_number, ri.supplier_name, ri.invoice_date,
             ri.original_source_storage_path, ri.facturx_url
  )
  SELECT * FROM cost_lines
  UNION ALL
  SELECT * FROM expense_suppression_markers;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_received_invoice_costs_for_chantiers(UUID[], UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_received_invoice_costs_for_chantiers(UUID[], UUID) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_received_invoice_costs_for_chantiers(UUID[], UUID)
IS 'Batch-only tenant-scoped received-invoice cost authority for chantier profitability and notifications; rows with include_cost=false are expense-deduplication markers.';

COMMIT;
