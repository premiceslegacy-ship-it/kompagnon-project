-- Retire les clés vocales de la configuration applicative sans modifier les lignes historiques.
-- Les payloads récents peuvent omettre ces clés; les anciennes valeurs explicites restent contrôlées.
DO $$
DECLARE
  v_definition TEXT;
  v_modules_guard CONSTANT TEXT := $guard$p_modules->'voice_live' IS DISTINCT FROM 'false'::JSONB$guard$;
  v_modules_compatible CONSTANT TEXT := $compatible$COALESCE(p_modules->'voice_live', 'false'::JSONB) IS DISTINCT FROM 'false'::JSONB$compatible$;
  v_quota_guard CONSTANT TEXT := $guard$p_quota_config->'voice_live_minutes' IS DISTINCT FROM '0'::JSONB$guard$;
  v_quota_compatible CONSTANT TEXT := $compatible$COALESCE(p_quota_config->'voice_live_minutes', '0'::JSONB) IS DISTINCT FROM '0'::JSONB$compatible$;
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.apply_operator_config(uuid,jsonb,jsonb,text,text,jsonb,jsonb)'::regprocedure
  );

  IF pg_catalog.strpos(v_definition, v_modules_guard) > 0 THEN
    v_definition := pg_catalog.replace(v_definition, v_modules_guard, v_modules_compatible);
  ELSIF pg_catalog.strpos(v_definition, v_modules_compatible) = 0 THEN
    RAISE EXCEPTION 'apply_operator_config voice module guard was not found';
  END IF;

  IF pg_catalog.strpos(v_definition, v_quota_guard) > 0 THEN
    v_definition := pg_catalog.replace(v_definition, v_quota_guard, v_quota_compatible);
  ELSIF pg_catalog.strpos(v_definition, v_quota_compatible) = 0 THEN
    RAISE EXCEPTION 'apply_operator_config voice quota guard was not found';
  END IF;

  EXECUTE v_definition;
END $$;
