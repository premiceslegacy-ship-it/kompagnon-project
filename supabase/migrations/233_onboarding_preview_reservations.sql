-- Les compteurs de 077 gardent leurs clés et leurs fenêtres. Le compte ne paie
-- qu'un résultat utilisable ; l'IP et le plafond journalier bornent les tentatives.
CREATE TABLE public.onboarding_preview_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  account_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  account_limit integer NOT NULL CHECK (account_limit > 0),
  -- Les deux appels successifs du devis ont des délais de 35 puis 45 secondes.
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '3 minutes')
);
ALTER TABLE public.onboarding_preview_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.onboarding_preview_reservations FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.reserve_onboarding_preview(
  p_scope text, p_account_hash text, p_ip_hash text, p_global_hash text,
  p_account_limit integer, p_ip_limit integer, p_global_limit integer
) RETURNS TABLE (reservation_id uuid, reason text, global_used integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  day_start timestamptz := date_bin('1 day', now(), '1970-01-01 00:00:00+00'::timestamptz);
  trial_start timestamptz := date_bin('7 days', now(), '1970-01-01 00:00:00+00'::timestamptz);
  used integer;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('ai:quote_preview', 'ai:dictation_preview')
    OR coalesce(p_account_limit, 0) <= 0 OR coalesce(p_ip_limit, 0) <= 0 OR coalesce(p_global_limit, 0) <= 0 THEN
    RAISE EXCEPTION 'Invalid preview limits';
  END IF;

  -- Comme reserve_quota, sérialiser le contrôle et la réservation par titulaire.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_scope || ':' || p_account_hash, 0));
  DELETE FROM public.onboarding_preview_reservations WHERE expires_at <= clock_timestamp();
  SELECT coalesce((SELECT r.count FROM public.rate_limits r
      WHERE r.scope = p_scope || ':user' AND r.identifier_hash = p_account_hash AND r.window_start = trial_start), 0)
    + (SELECT count(*) FROM public.onboarding_preview_reservations r
      WHERE r.scope = p_scope AND r.account_hash = p_account_hash AND r.window_start = trial_start)
    INTO used;
  IF used >= p_account_limit THEN
    reason := 'account';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Le sous-bloc annule aussi le premier incrément si le second refuse.
  BEGIN
    reason := 'ip';
    IF NOT public.check_rate_limit(p_scope || ':ip', p_ip_hash, p_ip_limit, day_start) THEN
      RAISE SQLSTATE 'P0429';
    END IF;
    reason := 'global';
    IF NOT public.check_rate_limit(p_scope || ':global', p_global_hash, p_global_limit, day_start) THEN
      RAISE SQLSTATE 'P0429';
    END IF;
  EXCEPTION WHEN SQLSTATE 'P0429' THEN
    RETURN NEXT;
    RETURN;
  END;

  reason := NULL;
  SELECT r.count INTO STRICT global_used FROM public.rate_limits r
    WHERE r.scope = p_scope || ':global' AND r.identifier_hash = p_global_hash AND r.window_start = day_start;
  INSERT INTO public.onboarding_preview_reservations (scope, account_hash, window_start, account_limit)
    VALUES (p_scope, p_account_hash, trial_start, p_account_limit) RETURNING id INTO reservation_id;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.settle_onboarding_preview(
  p_scope text, p_account_hash text, p_reservation_id uuid, p_success boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  held public.onboarding_preview_reservations%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_scope || ':' || p_account_hash, 0));
  DELETE FROM public.onboarding_preview_reservations
    WHERE id = p_reservation_id AND scope = p_scope AND account_hash = p_account_hash
    RETURNING * INTO held;
  -- Un abandon, une clôture rejouée ou tardive ne touche jamais une autre place.
  IF NOT FOUND OR held.expires_at <= clock_timestamp() THEN RETURN false; END IF;
  IF p_success IS NOT TRUE THEN RETURN true; END IF;
  IF NOT public.check_rate_limit(held.scope || ':user', held.account_hash, held.account_limit, held.window_start) THEN
    RAISE EXCEPTION 'Preview account limit changed during generation';
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_onboarding_preview(text, text, text, text, integer, integer, integer),
  public.settle_onboarding_preview(text, text, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_onboarding_preview(text, text, text, text, integer, integer, integer),
  public.settle_onboarding_preview(text, text, uuid, boolean) TO service_role;
