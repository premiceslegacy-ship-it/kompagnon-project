-- Disposable operator database only. No provider calls; roll back the reservations.
BEGIN;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  org UUID := gen_random_uuid();
  first_id UUID;
  second_id UUID;
  reservation JSONB;
  gate RECORD;
  state JSONB := jsonb_build_object(
    'source_instance', 'test-a', 'organization_id', org, 'tier', 'pro', 'preferred_tier', 'pro',
    'access_status', 'unpaid', 'access_ends_at', now(), 'cancel_at', NULL, 'stripe_status', 'unpaid',
    'stripe_customer_id', 'cus_test', 'stripe_subscription_id', 'sub_test', 'mrr_ht', 100,
    'is_active', false, 'renews_at', NULL, 'trial_converted', true,
    'payment_failed_at', now(), 'updated_at', now()
  );
BEGIN
  INSERT INTO public.operator_client_settings (source_instance, organization_id) VALUES ('test-a', org);
  IF public.apply_stripe_subscription_event('test-a', org, now(), 'evt_current', state) IS DISTINCT FROM 'applied'
    OR public.apply_stripe_subscription_event('test-a', org, now(), 'evt_current', state) IS DISTINCT FROM 'applied' THEN
    RAISE EXCEPTION 'A subscription update or its retry failed';
  END IF;
  IF public.apply_stripe_subscription_event('test-a', org, now() - interval '1 second', 'evt_older',
    state || '{"access_status":"active","stripe_status":"active","is_active":true}'::jsonb) IS DISTINCT FROM 'stale'
    OR NOT EXISTS (SELECT 1 FROM public.operator_client_subscriptions WHERE source_instance = 'test-a'
      AND organization_id = org AND access_status = 'unpaid' AND stripe_last_event_id = 'evt_current') THEN
    RAISE EXCEPTION 'A delayed subscription event changed the current access';
  END IF;
  SELECT * INTO STRICT gate FROM public.assert_subscription_checkout_schema();
  IF gate.ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Subscription schema rejected: %', gate.failures;
  END IF;
  reservation := public.claim_subscription_checkout('test-a', org, 'pro');
  first_id := (reservation->>'reservation_id')::uuid;
  IF first_id IS NULL OR reservation->>'result' IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'Checkout was not reserved';
  END IF;
  IF NOT public.attach_subscription_checkout('test-a', org, first_id, 'cs_test_first', 'https://checkout.stripe.com/c/pay/cs_test_first') THEN
    RAISE EXCEPTION 'Checkout attachment failed';
  END IF;
  reservation := public.claim_subscription_checkout('test-a', org, 'expert');
  IF reservation->>'checkout_session_id' IS DISTINCT FROM 'cs_test_first' THEN
    RAISE EXCEPTION 'Plan change lost the previous checkout';
  END IF;
  reservation := public.claim_subscription_checkout('test-b', org, 'expert');
  IF reservation->>'result' IS DISTINCT FROM 'reserved' OR reservation->>'checkout_session_id' IS NOT NULL THEN
    RAISE EXCEPTION 'Checkout leaked across instances';
  END IF;
  reservation := public.replace_subscription_checkout('test-a', org, 'expert', 'cs_test_first', 'pro');
  second_id := (reservation->>'reservation_id')::uuid;
  IF second_id IS NULL OR second_id = first_id OR reservation->>'result' IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'Plan change did not rotate the reservation';
  END IF;
  IF public.attach_subscription_checkout('test-a', org, first_id, 'cs_test_late', 'https://checkout.stripe.com/c/pay/cs_test_late') THEN
    RAISE EXCEPTION 'Late completion replaced the current checkout';
  END IF;
  IF NOT public.attach_subscription_checkout('test-a', org, second_id, 'cs_test_new', NULL) THEN
    RAISE EXCEPTION 'Current checkout was not attachable after stale completion';
  END IF;
  reservation := public.claim_subscription_checkout('test-a', org, 'expert');
  IF reservation->>'checkout_session_id' IS DISTINCT FROM 'cs_test_new' OR reservation->>'checkout_url' IS NOT NULL THEN
    RAISE EXCEPTION 'Elements checkout must resume by ID without a hosted URL';
  END IF;
END;
$$;
ROLLBACK;
