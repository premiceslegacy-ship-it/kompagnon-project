-- Stripe subscription checkout reservations and monotonic event ordering.
ALTER TABLE public.operator_client_subscriptions
  ADD COLUMN IF NOT EXISTS stripe_last_event_created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS stripe_last_event_id TEXT;

CREATE TABLE IF NOT EXISTS public.operator_subscription_checkouts (
  source_instance TEXT NOT NULL,
  organization_id UUID NOT NULL,
  reservation_id UUID NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('pro', 'expert')),
  checkout_session_id TEXT,
  checkout_url TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_instance, organization_id)
);

ALTER TABLE public.operator_subscription_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.operator_subscription_checkouts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.operator_subscription_checkouts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.operator_subscription_checkouts TO service_role;

CREATE OR REPLACE FUNCTION public.claim_subscription_checkout(
  p_source_instance TEXT,
  p_organization_id UUID,
  p_tier TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_row public.operator_subscription_checkouts%ROWTYPE;
  v_reservation UUID := pg_catalog.gen_random_uuid();
  v_expires TIMESTAMPTZ := pg_catalog.now() + interval '23 hours';
BEGIN
  IF p_source_instance IS NULL OR length(btrim(p_source_instance)) = 0
     OR p_organization_id IS NULL
     OR p_tier IS NULL OR p_tier NOT IN ('pro', 'expert') THEN
    RAISE EXCEPTION 'Invalid checkout reservation';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stripe-checkout:' || p_source_instance || ':' || p_organization_id::TEXT, 0)
  );
  SELECT * INTO v_row
  FROM public.operator_subscription_checkouts
  WHERE source_instance = p_source_instance AND organization_id = p_organization_id
  FOR UPDATE;
  IF FOUND AND v_row.expires_at > pg_catalog.now()
     AND (v_row.checkout_session_id IS NOT NULL OR v_row.expires_at > pg_catalog.now() + interval '1 hour') THEN
    RETURN jsonb_build_object(
      'result', 'existing',
      'reservation_id', v_row.reservation_id,
      'tier', v_row.tier,
      'checkout_session_id', v_row.checkout_session_id,
      'checkout_url', v_row.checkout_url,
      'expires_at', v_row.expires_at
    );
  END IF;
  INSERT INTO public.operator_subscription_checkouts (
    source_instance, organization_id, reservation_id, tier, checkout_session_id, checkout_url, expires_at
  ) VALUES (
    p_source_instance, p_organization_id, v_reservation, p_tier, NULL, NULL, v_expires
  )
  ON CONFLICT (source_instance, organization_id) DO UPDATE
  SET reservation_id = excluded.reservation_id,
      tier = excluded.tier,
      checkout_session_id = NULL,
      checkout_url = NULL,
      expires_at = excluded.expires_at,
      updated_at = pg_catalog.now();
  RETURN jsonb_build_object(
    'result', 'reserved',
    'reservation_id', v_reservation,
    'tier', p_tier,
    'expires_at', v_expires
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.replace_subscription_checkout(
  p_source_instance TEXT,
  p_organization_id UUID,
  p_tier TEXT,
  p_previous_session_id TEXT,
  p_previous_tier TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_row public.operator_subscription_checkouts%ROWTYPE;
  v_reservation UUID := pg_catalog.gen_random_uuid();
  v_expires TIMESTAMPTZ := pg_catalog.now() + interval '23 hours';
BEGIN
  IF p_source_instance IS NULL OR length(btrim(p_source_instance)) = 0
     OR p_organization_id IS NULL
     OR p_tier IS NULL OR p_tier NOT IN ('pro', 'expert')
     OR p_previous_tier IS NULL OR p_previous_tier NOT IN ('pro', 'expert')
     OR p_previous_session_id IS NULL OR length(btrim(p_previous_session_id)) = 0 THEN
    RAISE EXCEPTION 'Invalid checkout replacement';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stripe-checkout:' || p_source_instance || ':' || p_organization_id::TEXT, 0)
  );
  SELECT * INTO v_row
  FROM public.operator_subscription_checkouts
  WHERE source_instance = p_source_instance AND organization_id = p_organization_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'conflict');
  END IF;
  IF v_row.tier <> p_previous_tier
     OR v_row.checkout_session_id IS DISTINCT FROM p_previous_session_id
     OR v_row.expires_at <= pg_catalog.now() THEN
    RETURN jsonb_build_object(
      'result', 'existing',
      'reservation_id', v_row.reservation_id,
      'tier', v_row.tier,
      'checkout_session_id', v_row.checkout_session_id,
      'checkout_url', v_row.checkout_url,
      'expires_at', v_row.expires_at
    );
  END IF;
  UPDATE public.operator_subscription_checkouts
  SET reservation_id = v_reservation,
      tier = p_tier,
      checkout_session_id = NULL,
      checkout_url = NULL,
      expires_at = v_expires,
      updated_at = pg_catalog.now()
  WHERE source_instance = p_source_instance AND organization_id = p_organization_id;
  RETURN jsonb_build_object(
    'result', 'reserved',
    'reservation_id', v_reservation,
    'tier', p_tier,
    'expires_at', v_expires
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.attach_subscription_checkout(
  p_source_instance TEXT,
  p_organization_id UUID,
  p_reservation_id UUID,
  p_checkout_session_id TEXT,
  p_checkout_url TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  IF p_source_instance IS NULL OR p_organization_id IS NULL OR p_reservation_id IS NULL
     OR p_checkout_session_id IS NULL OR length(btrim(p_checkout_session_id)) = 0
     OR p_checkout_url IS NULL OR length(btrim(p_checkout_url)) = 0 THEN
    RAISE EXCEPTION 'Invalid checkout attachment';
  END IF;
  UPDATE public.operator_subscription_checkouts
  SET checkout_session_id = p_checkout_session_id,
      checkout_url = p_checkout_url,
      updated_at = pg_catalog.now()
  WHERE source_instance = p_source_instance
    AND organization_id = p_organization_id
    AND reservation_id = p_reservation_id
    AND checkout_session_id IS NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_stripe_subscription_event(
  p_source_instance TEXT,
  p_organization_id UUID,
  p_event_created_at TIMESTAMPTZ,
  p_event_id TEXT,
  p_state JSONB
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_existing public.operator_client_subscriptions%ROWTYPE;
  v_state public.operator_client_subscriptions%ROWTYPE;
BEGIN
  IF p_source_instance IS NULL OR length(btrim(p_source_instance)) = 0
     OR p_organization_id IS NULL
     OR p_event_created_at IS NULL
     OR p_event_id IS NULL OR length(btrim(p_event_id)) = 0
     OR pg_catalog.jsonb_typeof(p_state) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid Stripe subscription event';
  END IF;
  v_state := pg_catalog.jsonb_populate_record(NULL::public.operator_client_subscriptions, p_state);
  IF v_state.source_instance IS DISTINCT FROM p_source_instance
     OR v_state.organization_id IS DISTINCT FROM p_organization_id
     OR v_state.tier IS NULL
     OR v_state.preferred_tier IS NULL
     OR v_state.access_status IS NULL
     OR v_state.is_active IS NULL
     OR v_state.trial_converted IS NULL
     OR v_state.updated_at IS NULL
     OR v_state.stripe_status IS NULL THEN
    RAISE EXCEPTION 'Incomplete Stripe subscription state';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stripe-subscription:' || p_source_instance || ':' || p_organization_id::TEXT, 0)
  );
  SELECT * INTO v_existing
  FROM public.operator_client_subscriptions
  WHERE source_instance = p_source_instance AND organization_id = p_organization_id
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.billing_model = 'setup' THEN
      RETURN 'setup';
    END IF;
    IF v_existing.stripe_last_event_created_at > p_event_created_at THEN
      RETURN 'stale';
    END IF;
    IF v_existing.stripe_subscription_id IS NOT NULL
       AND v_state.stripe_subscription_id IS DISTINCT FROM v_existing.stripe_subscription_id
       AND v_existing.stripe_status NOT IN ('canceled', 'incomplete_expired') THEN
      RETURN 'stale';
    END IF;
    IF v_existing.stripe_subscription_id IS NOT NULL
       AND v_existing.stripe_subscription_id = v_state.stripe_subscription_id
       AND v_existing.stripe_status IN ('canceled', 'incomplete_expired')
       AND v_state.stripe_status NOT IN ('canceled', 'incomplete_expired') THEN
      RETURN 'stale';
    END IF;
    UPDATE public.operator_client_subscriptions
    SET tier = v_state.tier,
        preferred_tier = v_state.preferred_tier,
        access_status = v_state.access_status,
        access_ends_at = v_state.access_ends_at,
        cancel_at = v_state.cancel_at,
        stripe_status = v_state.stripe_status,
        stripe_customer_id = v_state.stripe_customer_id,
        stripe_subscription_id = v_state.stripe_subscription_id,
        mrr_ht = v_state.mrr_ht,
        is_active = v_state.is_active,
        renews_at = v_state.renews_at,
        trial_converted = v_existing.trial_converted OR v_state.trial_converted,
        payment_failed_at = v_state.payment_failed_at,
        stripe_last_event_created_at = p_event_created_at,
        stripe_last_event_id = p_event_id,
        updated_at = v_state.updated_at
    WHERE source_instance = p_source_instance AND organization_id = p_organization_id;
  ELSE
    INSERT INTO public.operator_client_subscriptions (
      source_instance, organization_id, tier, preferred_tier, access_status,
      access_ends_at, cancel_at, stripe_status, stripe_customer_id, stripe_subscription_id,
      mrr_ht, is_active, renews_at, trial_converted, payment_failed_at,
      stripe_last_event_created_at, stripe_last_event_id, updated_at
    ) VALUES (
      p_source_instance, p_organization_id, v_state.tier, v_state.preferred_tier, v_state.access_status,
      v_state.access_ends_at, v_state.cancel_at, v_state.stripe_status, v_state.stripe_customer_id,
      v_state.stripe_subscription_id, v_state.mrr_ht, v_state.is_active, v_state.renews_at,
      v_state.trial_converted, v_state.payment_failed_at, p_event_created_at, p_event_id, v_state.updated_at
    );
  END IF;
  RETURN 'applied';
END;
$$;

REVOKE ALL ON FUNCTION public.apply_stripe_subscription_event(TEXT, UUID, TIMESTAMPTZ, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_stripe_subscription_event(TEXT, UUID, TIMESTAMPTZ, TEXT, JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.claim_subscription_checkout(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.replace_subscription_checkout(TEXT, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attach_subscription_checkout(TEXT, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_subscription_checkout(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.replace_subscription_checkout(TEXT, UUID, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.attach_subscription_checkout(TEXT, UUID, UUID, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.assert_subscription_checkout_schema()
RETURNS TABLE (ok BOOLEAN, failures TEXT[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH checks(label, valid) AS (VALUES
    ('event_order_columns', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'operator_client_subscriptions' AND column_name = 'stripe_last_event_created_at') AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'operator_client_subscriptions' AND column_name = 'stripe_last_event_id')),
    ('checkout_table', to_regclass('public.operator_subscription_checkouts') IS NOT NULL),
    ('checkout_rls', COALESCE((SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = to_regclass('public.operator_subscription_checkouts')), false)),
    ('checkout_no_policies', NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = to_regclass('public.operator_subscription_checkouts'))),
    ('checkout_roles', NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']) r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, 'public.operator_subscription_checkouts', p))),
    ('claim_rpc_roles', has_function_privilege('service_role', 'public.claim_subscription_checkout(text,uuid,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.claim_subscription_checkout(text,uuid,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.claim_subscription_checkout(text,uuid,text)', 'EXECUTE')),
    ('replace_rpc_roles', has_function_privilege('service_role', 'public.replace_subscription_checkout(text,uuid,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.replace_subscription_checkout(text,uuid,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.replace_subscription_checkout(text,uuid,text,text,text)', 'EXECUTE')),
    ('attach_rpc_roles', has_function_privilege('service_role', 'public.attach_subscription_checkout(text,uuid,uuid,text,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.attach_subscription_checkout(text,uuid,uuid,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.attach_subscription_checkout(text,uuid,uuid,text,text)', 'EXECUTE')),
    ('event_rpc_roles', has_function_privilege('service_role', 'public.apply_stripe_subscription_event(text,uuid,timestamptz,text,jsonb)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.apply_stripe_subscription_event(text,uuid,timestamptz,text,jsonb)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.apply_stripe_subscription_event(text,uuid,timestamptz,text,jsonb)', 'EXECUTE'))
  )
  SELECT COALESCE(bool_and(valid), false),
    COALESCE(array_agg(label) FILTER (WHERE valid IS DISTINCT FROM true), '{}'::TEXT[]) FROM checks;
$$;

REVOKE ALL ON FUNCTION public.assert_subscription_checkout_schema() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_subscription_checkout_schema() TO service_role;
