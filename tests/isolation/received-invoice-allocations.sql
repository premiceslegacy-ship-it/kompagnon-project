-- Run only against a disposable local Supabase database migrated through 227.
-- Exercises allocation replacement, tenant/permission checks, legacy-link protection,
-- expense de-duplication, and the batch RPC. All fixtures roll back on success.
BEGIN;

DO $test$
DECLARE
  v_org_id UUID := gen_random_uuid();
  v_foreign_org_id UUID := gen_random_uuid();
  v_owner_id UUID := gen_random_uuid();
  v_reader_id UUID := gen_random_uuid();
  v_multi_org_id UUID := gen_random_uuid();
  v_expenses_only_id UUID := gen_random_uuid();
  v_owner_role_id UUID := gen_random_uuid();
  v_reader_role_id UUID := gen_random_uuid();
  v_expenses_only_role_id UUID := gen_random_uuid();
  v_foreign_role_id UUID := gen_random_uuid();
  v_chantier_one UUID := gen_random_uuid();
  v_chantier_two UUID := gen_random_uuid();
  v_foreign_chantier UUID := gen_random_uuid();
  v_invoice_id UUID := gen_random_uuid();
  v_legacy_invoice_id UUID := gen_random_uuid();
  v_rejected_invoice_id UUID := gen_random_uuid();
  v_expense_id UUID := gen_random_uuid();
  v_source_path TEXT;
  v_count BIGINT;
  v_blocked BOOLEAN;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::TEXT, true);

  INSERT INTO public.organizations (id, name, slug, email, sector, is_vat_subject)
  VALUES
    (v_org_id, 'Received allocation test', 'received-allocation-' || v_org_id::TEXT,
     'received-allocation-' || v_org_id::TEXT || '@example.invalid', 'construction', true),
    (v_foreign_org_id, 'Foreign received allocation test', 'received-allocation-foreign-' || v_foreign_org_id::TEXT,
     'received-allocation-foreign-' || v_foreign_org_id::TEXT || '@example.invalid', 'construction', true);

  INSERT INTO public.roles (id, organization_id, name, slug)
  VALUES
    (v_owner_role_id, v_org_id, 'Allocation test owner', 'owner'),
    (v_reader_role_id, v_org_id, 'Allocation test reader', 'allocation-reader'),
    (v_expenses_only_role_id, v_org_id, 'Expenses-only cost reader', 'expenses-only-cost-reader'),
    (v_foreign_role_id, v_foreign_org_id, 'Foreign allocation owner', 'owner');

  INSERT INTO auth.users (id, aud, role, email, email_confirmed_at)
  VALUES
    (v_owner_id, 'authenticated', 'authenticated', 'allocation-owner-' || v_owner_id::TEXT || '@example.invalid', now()),
    (v_reader_id, 'authenticated', 'authenticated', 'allocation-reader-' || v_reader_id::TEXT || '@example.invalid', now()),
    (v_multi_org_id, 'authenticated', 'authenticated', 'allocation-multi-' || v_multi_org_id::TEXT || '@example.invalid', now()),
    (v_expenses_only_id, 'authenticated', 'authenticated', 'allocation-expenses-only-' || v_expenses_only_id::TEXT || '@example.invalid', now());

  UPDATE public.memberships SET is_active = false
  WHERE user_id IN (v_owner_id, v_reader_id, v_multi_org_id, v_expenses_only_id);
  INSERT INTO public.memberships (organization_id, user_id, role_id, accepted_at, is_active)
  VALUES
    (v_org_id, v_owner_id, v_owner_role_id, now(), true),
    (v_org_id, v_reader_id, v_reader_role_id, now(), true),
    (v_org_id, v_multi_org_id, v_owner_role_id, now(), true),
    (v_foreign_org_id, v_multi_org_id, v_foreign_role_id, now(), true),
    (v_org_id, v_expenses_only_id, v_expenses_only_role_id, now(), true);
  INSERT INTO public.role_permissions (role_id, permission_key, is_allowed)
  VALUES
    (v_reader_role_id, 'chantiers.expenses.view', true),
    (v_reader_role_id, 'chantiers.view', true),
    (v_reader_role_id, 'received_invoices.process', true),
    (v_expenses_only_role_id, 'chantiers.expenses.view', true);

  INSERT INTO public.chantiers (id, organization_id, title, created_by)
  VALUES
    (v_chantier_one, v_org_id, 'Allocation chantier one', v_owner_id),
    (v_chantier_two, v_org_id, 'Allocation chantier two', v_owner_id),
    (v_foreign_chantier, v_foreign_org_id, 'Foreign allocation chantier', v_multi_org_id);

  INSERT INTO public.received_invoices (
    id, organization_id, pa_message_id, pa_received_at, supplier_siren, supplier_name,
    invoice_number, invoice_date, total_ht, total_tva, total_ttc, status, chantier_id
  ) VALUES
    (v_invoice_id, v_org_id, NULL, NULL, NULL, 'Allocation supplier',
     'ALLOC-' || v_invoice_id::TEXT, DATE '2026-11-01', 100.00, 20.00, 120.00, 'received', NULL),
    (v_legacy_invoice_id, v_org_id, NULL, NULL, NULL, 'Legacy supplier',
     'ALLOC-LEGACY-' || v_legacy_invoice_id::TEXT, DATE '2026-10-31', 100.00, 20.00, 120.00, 'received', v_chantier_one),
    (v_rejected_invoice_id, v_org_id, NULL, NULL, NULL, 'Rejected supplier',
     'ALLOC-REJECTED-' || v_rejected_invoice_id::TEXT, DATE '2026-11-02', 100.00, 20.00, 120.00, 'rejected', NULL);
  INSERT INTO public.chantier_expenses (
    id, organization_id, chantier_id, category, label, amount_ht, vat_rate,
    expense_date, supplier_name, received_invoice_id, created_by
  ) VALUES (
    v_expense_id, v_org_id, v_chantier_one, 'sous_traitance', 'Legacy linked expense',
    100.00, 20, DATE '2026-11-01', 'Allocation supplier', v_invoice_id, v_owner_id
  );

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::TEXT, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  PERFORM public.save_received_invoice_allocations(
    v_invoice_id,
    jsonb_build_array(
      jsonb_build_object('chantier_id', v_chantier_one, 'category', 'materiel', 'label', 'Part chantier 1', 'amount_ht_cents', 6000, 'vat_rate', 20),
      jsonb_build_object('chantier_id', v_chantier_two, 'category', 'sous_traitance', 'label', 'Part chantier 2', 'amount_ht_cents', 4000, 'vat_rate', 20)
    )
  );
  SELECT count(*) INTO v_count
  FROM public.received_invoice_allocations
  WHERE received_invoice_id = v_invoice_id AND organization_id = v_org_id;
  IF v_count <> 2 THEN RAISE EXCEPTION 'Expected two persisted allocation rows, got %', v_count; END IF;
  v_blocked := false;
  BEGIN
    UPDATE public.received_invoices SET total_ht = 101.00 WHERE id = v_invoice_id;
  EXCEPTION WHEN check_violation THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'The HT total changed while invoice allocations existed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.received_invoices
    WHERE id = v_invoice_id AND total_ht = 100.00 AND total_tva = 20.00
  ) THEN
    RAISE EXCEPTION 'A rejected invoice total change modified the original monetary totals';
  END IF;
  v_blocked := false;
  BEGIN
    UPDATE public.received_invoices SET total_tva = 21.00 WHERE id = v_invoice_id;
  EXCEPTION WHEN check_violation THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'The VAT total changed while invoice allocations existed'; END IF;

  v_blocked := false;
  BEGIN
    INSERT INTO public.received_invoice_allocations (
      organization_id, received_invoice_id, chantier_id, label, amount_ht_cents, vat_rate, position
    ) VALUES (
      v_org_id, v_invoice_id, v_chantier_one, 'Direct write', 10000, 20, 99
    );
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Direct authenticated allocation writes were accepted'; END IF;


  -- A failed total or VAT validation must preserve the prior allocation set.
  v_blocked := false;
  BEGIN
    PERFORM public.save_received_invoice_allocations(
      v_invoice_id,
      jsonb_build_array(jsonb_build_object('chantier_id', v_chantier_one, 'category', 'sous_traitance', 'label', 'Wrong HT', 'amount_ht_cents', 9900, 'vat_rate', 20))
    );
  EXCEPTION WHEN check_violation THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Mismatched HT total was accepted'; END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.save_received_invoice_allocations(
      v_invoice_id,
      jsonb_build_array(jsonb_build_object('chantier_id', v_chantier_one, 'category', 'sous_traitance', 'label', 'Wrong VAT', 'amount_ht_cents', 10000, 'vat_rate', 0))
    );
  EXCEPTION WHEN check_violation THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Mismatched VAT total was accepted'; END IF;
  SELECT count(*) INTO v_count
  FROM public.received_invoice_allocations
  WHERE received_invoice_id = v_invoice_id AND organization_id = v_org_id;
  IF v_count <> 2 THEN RAISE EXCEPTION 'A failed replacement changed existing allocation rows'; END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.save_received_invoice_allocations(
      v_invoice_id,
      jsonb_build_array(jsonb_build_object('chantier_id', v_foreign_chantier, 'category', 'sous_traitance', 'label', 'Foreign', 'amount_ht_cents', 10000, 'vat_rate', 20))
    );
  EXCEPTION WHEN foreign_key_violation THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'A foreign-tenant chantier was accepted'; END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.save_received_invoice_allocations(
      v_rejected_invoice_id,
      jsonb_build_array(jsonb_build_object('chantier_id', v_chantier_one, 'category', 'sous_traitance', 'label', 'Rejected', 'amount_ht_cents', 10000, 'vat_rate', 20))
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'A rejected received invoice was accepted'; END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.save_received_invoice_allocations(
      v_invoice_id,
      jsonb_build_array(jsonb_build_object('chantier_id', v_chantier_one, 'category', 'sous_traitance', 'label', 'String VAT', 'amount_ht_cents', 10000, 'vat_rate', '20'))
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'A string VAT rate was accepted'; END IF;

  -- The invoice itself cannot regain a legacy chantier after it is allocated.
  PERFORM set_config('request.jwt.claim.sub', v_reader_id::TEXT, true);
  BEGIN
    UPDATE public.received_invoices SET chantier_id = v_chantier_one WHERE id = v_invoice_id;
  EXCEPTION WHEN check_violation OR insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::TEXT, true);
  IF EXISTS (SELECT 1 FROM public.received_invoices WHERE id = v_invoice_id AND chantier_id IS NOT NULL) THEN
    RAISE EXCEPTION 'A reader restored a legacy chantier link after allocation';
  END IF;
  v_blocked := false;
  BEGIN
    UPDATE public.received_invoices SET chantier_id = v_chantier_one WHERE id = v_invoice_id;
  EXCEPTION WHEN check_violation THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'An owner restored a legacy chantier link after allocation'; END IF;

  SELECT count(*) INTO v_count
  FROM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one, v_chantier_two], v_org_id)
  WHERE invoice_id = v_invoice_id AND include_cost AND exclude_expenses;
  IF v_count <> 2 THEN RAISE EXCEPTION 'Expected one authoritative cost row per allocated chantier, got %', v_count; END IF;
  SELECT count(*) INTO v_count
  FROM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one, v_chantier_two], v_org_id)
  WHERE invoice_id = v_invoice_id
    AND include_cost
    AND ((chantier_id = v_chantier_one AND category = 'materiel' AND amount_ht_cents = 6000)
      OR (chantier_id = v_chantier_two AND category = 'sous_traitance' AND amount_ht_cents = 4000));
  IF v_count <> 2 THEN RAISE EXCEPTION 'Mixed allocation categories or cents were not preserved'; END IF;
  SELECT count(*) INTO v_count
  FROM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one], v_org_id)
  WHERE invoice_id = v_legacy_invoice_id AND include_cost
    AND category = 'autre' AND amount_ht_cents = 10000;
  IF v_count <> 1 THEN RAISE EXCEPTION 'A legacy unclassified supplier invoice was not categorized as autre'; END IF;
  SELECT count(*) INTO v_count
  FROM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one], v_org_id)
  WHERE invoice_id = v_invoice_id AND NOT include_cost AND exclude_expenses;
  IF v_count <> 1 THEN RAISE EXCEPTION 'Expected a linked-expense suppression marker, got %', v_count; END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.get_received_invoice_costs_for_chantiers(ARRAY[v_foreign_chantier], v_org_id);
  EXCEPTION WHEN no_data_found THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'The batch RPC silently accepted a foreign chantier'; END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.get_received_invoice_costs_for_chantiers(ARRAY[v_foreign_chantier], v_foreign_org_id);
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'An authenticated user spoofed another organization'; END IF;

  PERFORM set_config('request.jwt.claim.sub', v_reader_id::TEXT, true);
  v_blocked := false;
  BEGIN
    PERFORM public.save_received_invoice_allocations(
      v_invoice_id,
      jsonb_build_array(jsonb_build_object('chantier_id', v_chantier_one, 'category', 'sous_traitance', 'label', 'No permission', 'amount_ht_cents', 10000, 'vat_rate', 20))
    );
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'An expense viewer without edit/process permissions saved allocations'; END IF;
  PERFORM set_config('request.jwt.claim.sub', v_expenses_only_id::TEXT, true);
  IF NOT public.user_has_permission('chantiers.expenses.view')
     OR public.user_has_permission('chantiers.view') THEN
    RAISE EXCEPTION 'Expenses-only test role must have expenses.view and lack chantiers.view';
  END IF;
  v_blocked := false;
  BEGIN
    PERFORM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one], v_org_id);
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'An expenses.view-only role without chantiers.view read profitability costs';
  END IF;


  PERFORM set_config('request.jwt.claim.sub', v_multi_org_id::TEXT, true);
  v_blocked := false;
  BEGIN
    PERFORM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one], v_org_id);
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'A user with multiple active organizations was accepted'; END IF;

  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::TEXT, true);
  EXECUTE 'SET LOCAL ROLE service_role';
  v_blocked := false;
  BEGIN
    PERFORM public.get_received_invoice_costs_for_chantiers(ARRAY[]::UUID[], NULL);
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'service_role without explicit organization was accepted'; END IF;
  SELECT count(*) INTO v_count
  FROM public.get_received_invoice_costs_for_chantiers(ARRAY[]::UUID[], v_org_id);
  IF v_count <> 0 THEN RAISE EXCEPTION 'Empty scoped service batch unexpectedly returned rows'; END IF;

  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_source_path := v_org_id::TEXT || '/received-invoices/' || v_invoice_id::TEXT || '/' || gen_random_uuid()::TEXT || '.pdf';
  UPDATE public.received_invoices
  SET original_source_storage_path = v_source_path, original_source_name = 'original.pdf'
  WHERE id = v_invoice_id AND organization_id = v_org_id;
  v_blocked := false;
  BEGIN
    UPDATE public.received_invoices
    SET original_source_storage_path = v_org_id::TEXT || '/received-invoices/' || v_invoice_id::TEXT || '/' || gen_random_uuid()::TEXT || '.pdf'
    WHERE id = v_invoice_id AND organization_id = v_org_id;
  EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'The original source path was replaceable'; END IF;
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_reader_id::TEXT, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT count(*) INTO v_count
  FROM public.get_received_invoice_costs_for_chantiers(ARRAY[v_chantier_one], v_org_id)
  WHERE source_available;
  IF v_count <> 0 THEN RAISE EXCEPTION 'A reader without invoice-view permission received source availability'; END IF;
END;
$test$;

ROLLBACK;
