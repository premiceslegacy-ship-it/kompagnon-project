-- Disposable app database only. Never leave issuance guards disabled.
BEGIN;
SET LOCAL ROLE service_role;
DO $$
BEGIN
  IF public.assert_atelier_app_schema_complete() IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Application schema not confirmed';
  END IF;
END;
$$;
DO $$
DECLARE
  org UUID := gen_random_uuid();
  state JSONB := '{"billing_model":"subscription","access_status":"unpaid","effective_tier":"pro",
    "preferred_tier":"pro","trial_started_at":null,"trial_ends_at":null,"access_ends_at":null,"revision":7}';
  late JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug, email, sector)
    VALUES (org, 'Sync fixture', 'sync-' || org, org || '@example.invalid', 'construction');
  INSERT INTO public.organization_exports (organization_id, requested_by_email) VALUES (org, 'owner@example.invalid');
  BEGIN
    INSERT INTO public.organization_exports (organization_id, requested_by_email) VALUES (org, 'owner@example.invalid');
    RAISE EXCEPTION 'Two overlapping exports accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  UPDATE public.organization_exports SET status = 'failed' WHERE organization_id = org;
  INSERT INTO public.organization_exports (organization_id, requested_by_email) VALUES (org, 'owner@example.invalid');
  PERFORM public.apply_subscription_config(org, '{"quote_ai":false}', '{}', 'block', 'orsayn_shared', NULL, state);
  FOREACH late IN ARRAY ARRAY[state, state || '{"revision":6}'::jsonb, state - 'revision'] LOOP
    BEGIN
      PERFORM public.apply_subscription_config(org, '{"quote_ai":true}', '{}', 'block', 'orsayn_shared',
        NULL, late || '{"access_status":"active"}'::jsonb);
      RAISE EXCEPTION 'A delayed delivery reopened access';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
    END;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM public.organization_entitlements e
    JOIN public.organization_modules m USING (organization_id)
    WHERE e.organization_id = org AND e.subscription_revision = 7 AND e.access_status = 'unpaid'
      AND m.modules->>'quote_ai' = 'false') THEN
    RAISE EXCEPTION 'Subscription and modules diverged after a late delivery';
  END IF;
  PERFORM public.apply_subscription_config(org, '{"quote_ai":true}', '{}', 'block', 'orsayn_shared',
    NULL, state || '{"access_status":"active","revision":8}'::jsonb);
  IF NOT EXISTS (SELECT 1 FROM public.organization_entitlements
    WHERE organization_id = org AND subscription_revision = 8 AND access_status = 'active') THEN
    RAISE EXCEPTION 'A newer payment did not restore access';
  END IF;
END;
$$;
RESET ROLE;
ALTER TABLE public.quotes DISABLE TRIGGER require_quote_issuer;
ALTER TABLE public.invoices DISABLE TRIGGER require_invoice_issuer;
SET LOCAL ROLE service_role;
DO $$
BEGIN
  BEGIN
    PERFORM public.assert_atelier_app_schema_complete();
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%trigger require_quote_issuer%trigger require_invoice_issuer%' THEN
      RAISE;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'Disabled issuance guards passed the deployment gate';
END;
$$;
ROLLBACK;
