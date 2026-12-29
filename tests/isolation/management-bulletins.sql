BEGIN;
DO $test$
DECLARE
  org_a uuid := gen_random_uuid(); org_b uuid := gen_random_uuid();
  owner_a uuid := gen_random_uuid(); owner_b uuid := gen_random_uuid(); staff uuid := gen_random_uuid();
  role_a uuid := gen_random_uuid(); role_b uuid := gen_random_uuid(); staff_role uuid := gen_random_uuid();
  period_a date := '2026-02-01';
  worker jsonb := jsonb_build_object('id', gen_random_uuid(), 'person', 'user:' || gen_random_uuid(), 'base', 16000, 'notes', 'Ne pas archiver');
  renamed_worker jsonb := worker || jsonb_build_object('id', gen_random_uuid(), 'base', 17000);
  second_worker jsonb := worker || jsonb_build_object('id', gen_random_uuid(), 'person', null);
  original jsonb := jsonb_build_object('month', '2026-02', 'pay', worker || '{"notes":""}', 'details', '{"employeeCode":"EX-001"}'::jsonb, 'totals', '{"gross":200000}'::jsonb);
  corrected jsonb := original || jsonb_build_object('pay', renamed_worker || '{"notes":""}', 'details', '{"employeeCode":"EX-002"}'::jsonb, 'totals', '{"gross":212500}'::jsonb);
  second_doc jsonb := original || jsonb_build_object('pay', second_worker || '{"notes":""}', 'details', '{"employeeCode":"EX-003"}'::jsonb);
  a1 uuid; a2 uuid; b1 uuid; head uuid; cursor_at bigint;
  page_ids uuid[]; page_two_ids uuid[]; archive_constraint text;
  issued record;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', owner_a::text, true);
  INSERT INTO public.organizations(id,name,slug,email,sector,is_vat_subject) VALUES
    (org_a,'Paie A','bulletins-'||org_a,org_a||'@example.invalid','construction',true),
    (org_b,'Paie B','bulletins-'||org_b,org_b||'@example.invalid','construction',true);
  INSERT INTO public.roles(id,organization_id,name,slug) VALUES
    (role_a,org_a,'Direction','owner'),(role_b,org_b,'Direction','owner'),(staff_role,org_a,'Administration','admin');
  INSERT INTO auth.users(id,aud,role,email,email_confirmed_at) VALUES
    (owner_a,'authenticated','authenticated',owner_a||'@example.invalid',now()),
    (owner_b,'authenticated','authenticated',owner_b||'@example.invalid',now()),
    (staff,'authenticated','authenticated',staff||'@example.invalid',now());
  UPDATE public.memberships SET is_active=false WHERE user_id IN (owner_a,owner_b,staff);
  INSERT INTO public.memberships(organization_id,user_id,role_id,accepted_at,is_active) VALUES
    (org_a,owner_a,role_a,now(),true),(org_b,owner_b,role_b,now(),true),(org_a,staff,staff_role,now(),true),
    (org_b,owner_a,role_b,now(),true);

  EXECUTE 'SET LOCAL ROLE service_role';
  INSERT INTO public.management_months(organization_id,period,revision,draft) VALUES
    (org_a,period_a,1,jsonb_build_object('pay', jsonb_build_array(worker))),
    (org_b,period_a,1,jsonb_build_object('pay', jsonb_build_array(worker)));
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,1,NULL,original);
    RAISE EXCEPTION 'ambiguous owner issued payroll';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  EXECUTE 'RESET ROLE';
  UPDATE public.memberships SET is_active=false WHERE organization_id=org_b AND user_id=owner_a;
  EXECUTE 'SET LOCAL ROLE service_role';
  BEGIN
    PERFORM public.issue_management_bulletin(staff,org_a,period_a,1,NULL,original);
    RAISE EXCEPTION 'non-owner issued payroll';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_b,period_a,1,NULL,original);
    RAISE EXCEPTION 'cross-tenant issuance';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,1,NULL,jsonb_set(original,'{pay,base}','18000'));
    RAISE EXCEPTION 'forged payroll source';
  EXCEPTION WHEN no_data_found THEN NULL; END;

  SELECT * INTO STRICT issued FROM public.issue_management_bulletin(owner_a,org_a,period_a,1,NULL,original);
  a1 := issued.id;
  IF issued.chain_id <> a1 OR issued.version <> 1 OR issued.bulletin IS DISTINCT FROM original THEN
    RAISE EXCEPTION 'first issue did not freeze the verified snapshot';
  END IF;
  SELECT id INTO STRICT b1 FROM public.issue_management_bulletin(owner_b,org_b,period_a,1,NULL,original);
  BEGIN
    UPDATE public.memberships SET organization_id=org_a, role_id=role_a
    WHERE organization_id=org_b AND user_id=owner_b;
    RAISE EXCEPTION 'active owner moved away from its archive';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,1,b1,original);
    RAISE EXCEPTION 'foreign predecessor accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,1,NULL,original);
    RAISE EXCEPTION 'duplicate first issue';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;

  IF public.save_management_month(owner_a,org_a,period_a,1,jsonb_build_object('pay',jsonb_build_array(renamed_worker,second_worker))) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'working month did not advance';
  END IF;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,1,a1,original);
    RAISE EXCEPTION 'stale working month issued';
  EXCEPTION WHEN no_data_found THEN NULL; END;
  SELECT * INTO STRICT issued FROM public.issue_management_bulletin(owner_a,org_a,period_a,2,a1,corrected);
  a2 := issued.id;
  IF issued.chain_id <> a1 OR issued.version <> 2 OR issued.bulletin IS DISTINCT FROM corrected THEN
    RAISE EXCEPTION 'stable person did not carry the corrected version';
  END IF;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,2,a1,corrected);
    RAISE EXCEPTION 'two corrections of the same predecessor';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,2,NULL,jsonb_set(second_doc,'{details,employeeCode}','"ex-001"'));
    RAISE EXCEPTION 'historical employee code allowed a duplicate first issue';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,2,NULL,second_doc);
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,2,a2,jsonb_set(corrected,'{details,employeeCode}','"EX-003"'));
    RAISE EXCEPTION 'contradictory identifiers joined two employees';
  EXCEPTION WHEN unique_violation THEN NULL; END;

  head := a2;
  FOR seq IN 1..100 LOOP
    SELECT id INTO STRICT head FROM public.issue_management_bulletin(owner_a,org_a,period_a,2,head,corrected);
  END LOOP;
  DELETE FROM public.management_months WHERE organization_id=org_a AND period=period_a;
  BEGIN
    DELETE FROM public.management_bulletins WHERE id=a1;
    RAISE EXCEPTION 'service role erased payroll directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  EXECUTE 'RESET ROLE';
  BEGIN
    UPDATE public.management_bulletins SET bulletin='{}' WHERE id=a1;
    RAISE EXCEPTION 'archive overwrite allowed';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
  BEGIN
    DELETE FROM public.organizations WHERE id=org_a;
    RAISE EXCEPTION 'organization deletion erased archive';
  EXCEPTION WHEN foreign_key_violation OR restrict_violation THEN
    GET STACKED DIAGNOSTICS archive_constraint = CONSTRAINT_NAME;
    IF archive_constraint <> 'management_bulletins_organization_id_fkey' THEN RAISE; END IF;
  END;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT array_agg(b.id ORDER BY b.ordinal::bigint DESC), min(b.ordinal::bigint)
    INTO page_ids, cursor_at FROM public.list_management_bulletins(org_a,period_a,NULL) b;
  SELECT array_agg(b.id ORDER BY b.ordinal::bigint DESC) INTO page_two_ids
    FROM public.list_management_bulletins(org_a,period_a,cursor_at) b;
  IF cardinality(page_ids) IS DISTINCT FROM 100 OR page_ids[1] IS DISTINCT FROM head
    OR cardinality(page_two_ids) IS DISTINCT FROM 3 OR page_two_ids[3] IS DISTINCT FROM a1
    OR page_ids && page_two_ids OR b1 = ANY(page_ids || page_two_ids) THEN
    RAISE EXCEPTION 'missing, repeated, unordered or cross-tenant monthly history';
  END IF;
  SELECT * INTO STRICT issued FROM public.read_management_bulletin(org_a,period_a,a1);
  IF issued.bulletin IS DISTINCT FROM original OR issued.version <> 1 THEN
    RAISE EXCEPTION 'editing or deleting the working month changed archived payroll';
  END IF;
  IF EXISTS (SELECT FROM public.read_management_bulletin(org_a,period_a,b1))
    OR EXISTS (SELECT FROM public.read_management_bulletin(org_a,'2026-03-01',a1)) THEN
    RAISE EXCEPTION 'PDF lookup was not scoped to both organization and period';
  END IF;
  BEGIN
    PERFORM public.list_management_bulletins(org_b,period_a,NULL);
    RAISE EXCEPTION 'foreign history readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.issue_management_bulletin(owner_a,org_a,period_a,1,a1,original);
    RAISE EXCEPTION 'browser can impersonate owner in issue RPC';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    UPDATE public.management_bulletins SET version=42 WHERE id=a1;
    RAISE EXCEPTION 'browser can overwrite payroll';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM set_config('request.jwt.claim.sub', staff::text, true);
  BEGIN
    PERFORM public.read_management_bulletin(org_a,period_a,a1);
    RAISE EXCEPTION 'non-owner can read a known bulletin id';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  EXECUTE 'RESET ROLE';
  -- Account anonymization updates the active flag without moving the membership.
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  EXECUTE 'SET LOCAL ROLE service_role';
  UPDATE public.memberships SET is_active=false WHERE organization_id=org_b AND user_id=owner_b;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner deactivation did not run'; END IF;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', owner_b::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    PERFORM public.read_management_bulletin(org_b,period_a,b1);
    RAISE EXCEPTION 'deactivated owner retained access';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN
    PERFORM public.list_management_bulletins(org_a,period_a,NULL);
    RAISE EXCEPTION 'anonymous archive read';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  EXECUTE 'RESET ROLE';
END $test$;
ROLLBACK;
