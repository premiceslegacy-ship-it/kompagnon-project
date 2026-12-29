BEGIN;
DO $test$
DECLARE
  org uuid := gen_random_uuid(); other_org uuid := gen_random_uuid();
  boss uuid := gen_random_uuid(); staff uuid := gen_random_uuid();
  owner_role uuid := gen_random_uuid(); admin_role uuid := gen_random_uuid();
  rev integer;
BEGIN
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  PERFORM set_config('request.jwt.claim.sub',boss::text,true);
  INSERT INTO public.organizations(id,name,slug,email,sector,is_vat_subject) VALUES
    (org,'Gestion','paie-'||org,org||'@example.invalid','construction',true),
    (other_org,'Autre','paie-'||other_org,other_org||'@example.invalid','construction',true);
  INSERT INTO public.roles(id,organization_id,name,slug) VALUES
    (owner_role,org,'Direction','owner'),(admin_role,org,'Administration','admin');
  INSERT INTO auth.users(id,aud,role,email,email_confirmed_at) VALUES
    (boss,'authenticated','authenticated',boss||'@example.invalid',now()),
    (staff,'authenticated','authenticated',staff||'@example.invalid',now());
  UPDATE public.memberships SET is_active=false WHERE user_id IN (boss,staff);
  INSERT INTO public.memberships(organization_id,user_id,role_id,accepted_at,is_active) VALUES
    (org,boss,owner_role,now(),true),(org,staff,admin_role,now(),true);
  EXECUTE 'SET LOCAL ROLE service_role';
  SELECT public.save_management_month(boss,org,'2026-02-01',0,'{"pay":[]}') INTO rev;
  IF rev IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'creation'; END IF;
  IF public.save_management_month(boss,org,'2026-02-01',0,'{}') IS NOT NULL THEN RAISE EXCEPTION 'duplicate'; END IF;
  IF public.save_management_month(boss,org,'2026-02-01',1,'{"complete":true}') IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'update'; END IF;
  IF public.save_management_month(boss,org,'2026-02-01',1,'{}') IS NOT NULL THEN RAISE EXCEPTION 'stale edit'; END IF;
  BEGIN
    PERFORM public.save_management_month(staff,org,'2026-02-01',2,'{}'); RAISE EXCEPTION 'admin wrote payroll';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.save_management_month(boss,other_org,'2026-02-01',0,'{}'); RAISE EXCEPTION 'cross-tenant write';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  INSERT INTO public.management_months(organization_id,period,revision,draft) VALUES(other_org,'2026-02-01',1,'{}');
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  IF (SELECT count(*) FROM public.management_months) <> 1 OR NOT EXISTS (SELECT FROM public.management_months WHERE organization_id=org AND revision=2) THEN RAISE EXCEPTION 'owner scope'; END IF;
  PERFORM set_config('request.jwt.claim.sub',staff::text,true);
  IF EXISTS (SELECT FROM public.management_months) THEN RAISE EXCEPTION 'employee read payroll'; END IF;
  BEGIN
    PERFORM public.save_management_month(boss,org,'2026-02-01',2,'{}'); RAISE EXCEPTION 'client impersonation';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  EXECUTE 'RESET ROLE';
END $test$;
ROLLBACK;
