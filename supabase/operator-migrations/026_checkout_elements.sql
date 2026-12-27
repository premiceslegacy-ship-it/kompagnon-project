-- Elements sessions have an ID but no Stripe-hosted URL. Never persist their client secret.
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
     OR p_checkout_session_id IS NULL OR p_checkout_session_id !~ '^cs_(test|live)_[A-Za-z0-9_]{3,190}$' THEN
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
REVOKE ALL ON FUNCTION public.attach_subscription_checkout(TEXT, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_subscription_checkout(TEXT, UUID, UUID, TEXT, TEXT) TO service_role;
