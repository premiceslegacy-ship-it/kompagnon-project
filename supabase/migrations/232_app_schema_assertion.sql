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
  ) THEN
    missing := array_append(missing, 'trigger require_quote_issuer');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'require_invoice_issuer' AND NOT tgisinternal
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
