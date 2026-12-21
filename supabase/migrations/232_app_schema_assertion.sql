-- Refuse overlapping exports even if two requests arrive in the same instant.
-- Do not silently discard existing in-flight jobs on upgrade.
CREATE UNIQUE INDEX organization_exports_one_processing
  ON public.organization_exports (organization_id) WHERE status = 'processing';

-- Operator commits can reach the app out of order across different workers.
-- Serialize the revision check with the existing atomic modules/entitlement write.
ALTER TABLE public.organization_entitlements
  ADD COLUMN subscription_revision BIGINT CHECK (subscription_revision >= 0);

CREATE FUNCTION public.apply_subscription_config(
  p_organization_id UUID, p_modules JSONB, p_quota_config JSONB,
  p_overflow_mode TEXT, p_ai_billing_mode TEXT,
  p_einvoicing_config JSONB, p_entitlement JSONB
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  incoming BIGINT := (p_entitlement->>'revision')::BIGINT;
  previous public.organization_entitlements%ROWTYPE;
  result TEXT;
BEGIN
  IF p_entitlement->>'billing_model' IS DISTINCT FROM 'subscription'
    OR incoming < 0 OR incoming > 9007199254740991 THEN
    RAISE EXCEPTION 'Invalid subscription configuration' USING ERRCODE = 'PT400';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('atelier-operator-config:' || p_organization_id::TEXT, 0)
  );
  SELECT * INTO previous FROM public.organization_entitlements
    WHERE organization_id = p_organization_id FOR UPDATE;
  -- During rollout an older cockpit can sync only until the first versioned write.
  IF previous.subscription_revision IS NOT NULL AND (
    incoming IS NULL OR incoming < previous.subscription_revision
    OR (incoming = previous.subscription_revision AND (
      previous.access_status IS DISTINCT FROM p_entitlement->>'access_status'
      OR previous.effective_tier IS DISTINCT FROM p_entitlement->>'effective_tier'
    ))
  ) THEN
    RAISE EXCEPTION 'Newer subscription already applied' USING ERRCODE = 'PT409';
  END IF;
  result := public.apply_operator_config(
    p_organization_id, p_modules, p_quota_config, p_overflow_mode, p_ai_billing_mode,
    p_einvoicing_config, p_entitlement - 'revision'
  );
  UPDATE public.organization_entitlements SET subscription_revision = incoming
    WHERE organization_id = p_organization_id AND subscription_revision IS DISTINCT FROM incoming;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.apply_subscription_config(UUID, JSONB, JSONB, TEXT, TEXT, JSONB, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_subscription_config(UUID, JSONB, JSONB, TEXT, TEXT, JSONB, JSONB)
  TO service_role;

-- Deploy-time schema gate: refuse promotion when a target lacks recent
-- application migrations instead of discovering it at first request.
CREATE OR REPLACE FUNCTION public.assert_atelier_app_schema_complete()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  missing text[] := '{}';
BEGIN
  IF to_regclass('public.organization_exports_one_processing') IS NULL THEN
    missing := array_append(missing, 'index organization_exports_one_processing');
  END IF;
  IF to_regclass('public.setup_reprise_jobs') IS NULL THEN
    missing := array_append(missing, 'table setup_reprise_jobs');
  END IF;
  IF to_regclass('public.setup_reprise_job_sources') IS NULL THEN
    missing := array_append(missing, 'table setup_reprise_job_sources');
  END IF;
  IF to_regclass('public.setup_reprise_job_capabilities') IS NULL THEN
    missing := array_append(missing, 'table setup_reprise_job_capabilities');
  END IF;
  IF to_regclass('public.setup_reprise_effects') IS NULL THEN
    missing := array_append(missing, 'table setup_reprise_effects');
  END IF;
  IF to_regprocedure('public.apply_subscription_config(uuid,jsonb,jsonb,text,text,jsonb,jsonb)') IS NULL THEN
    missing := array_append(missing, 'function apply_subscription_config');
  END IF;
  IF to_regprocedure('public.confirm_setup_reprise(uuid,uuid,uuid,integer)') IS NULL THEN
    missing := array_append(missing, 'function confirm_setup_reprise');
  END IF;
  IF to_regprocedure('public.exclude_setup_reprise_source(uuid,uuid,uuid,integer,uuid,jsonb)') IS NULL THEN
    missing := array_append(missing, 'function exclude_setup_reprise_source');
  END IF;
  IF to_regclass('public.organization_openrouter_oauth_attempts') IS NULL THEN
    missing := array_append(missing, 'table organization_openrouter_oauth_attempts');
  END IF;
  IF to_regprocedure('public.finish_setup_company(uuid,uuid,text,text,jsonb,jsonb,timestamptz)') IS NULL THEN
    missing := array_append(missing, 'function finish_setup_company');
  END IF;
  IF to_regprocedure('public.guard_invoice_payment_write_authority_v225()') IS NULL THEN
    missing := array_append(missing, 'function guard_invoice_payment_write_authority_v225');
  END IF;
  IF to_regclass('public.received_invoice_allocations') IS NULL THEN
    missing := array_append(missing, 'table received_invoice_allocations');
  END IF;
  IF to_regprocedure('public.save_received_invoice_allocations(uuid,jsonb)') IS NULL THEN
    missing := array_append(missing, 'function save_received_invoice_allocations');
  END IF;
  IF to_regprocedure('public.get_received_invoice_costs_for_chantiers(uuid[],uuid)') IS NULL THEN
    missing := array_append(missing, 'function get_received_invoice_costs_for_chantiers');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'received_invoices'
      AND column_name = 'original_source_storage_path'
  ) THEN
    missing := array_append(missing, 'column received_invoices.original_source_storage_path');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'received_invoices'
      AND column_name = 'original_source_name'
  ) THEN
    missing := array_append(missing, 'column received_invoices.original_source_name');
  END IF;
  IF to_regprocedure('public.require_document_issuer()') IS NULL THEN
    missing := array_append(missing, 'function require_document_issuer');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'require_quote_issuer' AND NOT tgisinternal
      AND tgrelid = to_regclass('public.quotes')
      AND tgfoid = to_regprocedure('public.require_document_issuer()')
      AND tgenabled IN ('O', 'A')
  ) THEN
    missing := array_append(missing, 'trigger require_quote_issuer');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'require_invoice_issuer' AND NOT tgisinternal
      AND tgrelid = to_regclass('public.invoices')
      AND tgfoid = to_regprocedure('public.require_document_issuer()')
      AND tgenabled IN ('O', 'A')
  ) THEN
    missing := array_append(missing, 'trigger require_invoice_issuer');
  END IF;

  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Application schema incomplete: %', array_to_string(missing, ', ');
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.assert_atelier_app_schema_complete()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_atelier_app_schema_complete()
  TO service_role;
