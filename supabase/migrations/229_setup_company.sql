-- A verified purchase and an active owner must still exist at write time.
CREATE FUNCTION public.finish_setup_company(p_actor uuid, p_org uuid, p_name text, p_logo text, p_activity jsonb, p_details jsonb, p_version timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF p_name IS NULL OR char_length(btrim(p_name)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'Invalid business name' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.memberships m JOIN public.roles r ON r.id=m.role_id AND r.organization_id=m.organization_id
    JOIN public.organization_entitlements e ON e.organization_id=m.organization_id
    JOIN public.organizations o ON o.id=m.organization_id
    WHERE m.user_id=p_actor AND m.organization_id=p_org AND m.is_active AND r.slug='owner'
      AND e.billing_model='setup' AND e.access_status='active' AND o.deletion_requested_at IS NULL
    FOR SHARE OF m,r,e FOR UPDATE OF o;
  IF NOT FOUND THEN RAISE EXCEPTION 'Setup access denied' USING ERRCODE='42501'; END IF;
  UPDATE public.organizations SET name=btrim(p_name), logo_url=coalesce(p_logo,logo_url), updated_at=now(),
    email=coalesce(nullif(p_details->>'email',''),email),
    siret=CASE WHEN p_details ? 'siret' THEN p_details->>'siret' ELSE siret END,
    siren=CASE WHEN p_details ? 'siret' THEN p_details->>'siren' ELSE siren END,
    address_line1=CASE WHEN p_details ? 'address_line1' THEN nullif(p_details->>'address_line1','') ELSE address_line1 END,
    postal_code=CASE WHEN p_details ? 'postal_code' THEN p_details->>'postal_code' ELSE postal_code END,
    city=CASE WHEN p_details ? 'city' THEN nullif(p_details->>'city','') ELSE city END,
    forme_juridique=CASE WHEN p_details ? 'forme_juridique' THEN nullif(p_details->>'forme_juridique','') ELSE forme_juridique END,
    is_vat_subject=coalesce((p_details->>'is_vat_subject')::boolean,is_vat_subject),
    default_vat_rate=CASE WHEN p_details->>'is_vat_subject'='false' THEN 0
      WHEN NOT is_vat_subject AND p_details->>'is_vat_subject'='true' THEN 20 ELSE default_vat_rate END,
    vat_number=CASE WHEN p_details ? 'vat_number' THEN p_details->>'vat_number' ELSE vat_number END,
    iban=CASE WHEN p_details ? 'iban' THEN p_details->>'iban' ELSE iban END
    WHERE id=p_org AND updated_at=p_version;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stale company' USING ERRCODE='40001'; END IF;
  -- Do not reset customized catalogue defaults if the selected activity is unchanged.
  IF p_activity IS NOT NULL THEN
    UPDATE public.organizations SET business_activity_id=p_activity->>'id', business_profile=p_activity->>'profile',
      sector=p_activity->>'label', label_set=p_activity->'labels', unit_set=p_activity->'units',
      default_categories=p_activity->'categories', starter_presets=p_activity->'presets'
      WHERE id=p_org AND business_activity_id IS DISTINCT FROM p_activity->>'id';
  END IF;
  UPDATE public.profiles SET onboarding_done=true WHERE id=p_actor;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing setup owner profile'; END IF;
END; $$;
REVOKE ALL ON FUNCTION public.finish_setup_company(uuid,uuid,text,text,jsonb,jsonb,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_setup_company(uuid,uuid,text,text,jsonb,jsonb,timestamptz) TO service_role;
