-- Disposable cockpit DB only; apply operator migrations through 027 first.
BEGIN;
SET LOCAL ROLE service_role;
DO $stripe_refunds$
DECLARE
  setup_org UUID := gen_random_uuid();
  subscription_org UUID := gen_random_uuid();
  checkout_org UUID := gen_random_uuid();
  setup_order UUID;
  paid_setup JSONB;
  first_refund JSONB := '{"stripe_refund_id":"re_setup_partial","amount_cents":100000,"status":"succeeded","stripe_created_at":"2026-01-01T10:00:00Z"}';
  second_refund JSONB := '{"stripe_refund_id":"re_setup_final","amount_cents":150000,"status":"pending","stripe_created_at":"2026-01-01T11:00:00Z"}';
  full_snapshot JSONB;
  subscription_payment JSONB := '{"stripe_charge_id":"ch_sub","stripe_payment_intent_id":"pi_sub","captured_amount_cents":5000,"livemode":false,"currency":"eur","stripe_invoice_id":"in_sub","stripe_subscription_id":"sub_proof","stripe_customer_id":"cus_shared"}';
  subscription_refunds JSONB := '[{"stripe_refund_id":"re_sub","amount_cents":5000,"status":"succeeded","stripe_created_at":"2026-01-01T11:00:00Z"}]';
  proof_at TIMESTAMPTZ := '2026-01-01T12:00:00Z';
  digest TEXT := repeat('a',64);
  result TEXT;
BEGIN
  setup_order := (public.reserve_stripe_setup_order(setup_org, gen_random_uuid(), 'refund@example.invalid',
    'price_setup_refunds', 'https://app.example.invalid')->>'order_id')::UUID;
  PERFORM public.attach_stripe_setup_checkout(setup_order, 'cs_test_refund_setup');
  IF public.apply_stripe_setup_payment(setup_order, 'cs_test_refund_setup', 'pi_setup', 'eur', 250000,
    0, 250000, false, NULL, true, 'stripe_webhook', 'evt_setup_paid', 'evt_setup_paid',
    'checkout.session.completed', digest) IS DISTINCT FROM 'activated' THEN
    RAISE EXCEPTION 'Missing setup purchase fixture';
  END IF;
  paid_setup := jsonb_build_object('stripe_charge_id','ch_setup','stripe_payment_intent_id','pi_setup','currency','eur',
    'livemode',false,'captured_amount_cents',250000,'organization_id',subscription_org,'source_instance','wrong');

  IF public.apply_operator_stripe_refund_event('evt_setup_pending', 'refund.created', proof_at, digest, 're_setup_final',
      0, paid_setup, jsonb_build_array(first_refund, second_refund), NULL) IS DISTINCT FROM 'recorded' THEN
    RAISE EXCEPTION 'A verified setup payment was not reconciled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_setup'
      AND refunded_amount_cents = 100000 AND NOT review_required AND organization_id = setup_org
      AND source_instance = 'atelier-app' AND setup_order_id = setup_order AND payment_kind = 'setup') THEN
    RAISE EXCEPTION 'Pending money was counted, or scope came from caller JSON instead of the paid order';
  END IF;

  -- A delayed creation delivery can observe success already. Its signed timestamp is not an observation clock.
  full_snapshot := jsonb_build_array(first_refund, second_refund || '{"status":"succeeded"}');
  IF public.apply_operator_stripe_refund_event('evt_setup_reverse', 'refund.updated', proof_at - interval '1 minute', digest, 're_setup_final',
      1, paid_setup, full_snapshot, NULL) IS DISTINCT FROM 'recorded' THEN
    RAISE EXCEPTION 'The reversed delivery did not reconcile current evidence';
  END IF;
  IF public.apply_operator_stripe_refund_event('evt_setup_reverse', 'refund.updated', proof_at - interval '1 minute', repeat('b',64), 're_setup_final',
      0, paid_setup, full_snapshot, NULL) IS DISTINCT FROM 'duplicate' THEN
    RAISE EXCEPTION 'Transport replay was not deduplicated atomically';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_setup'
      AND refunded_amount_cents = 250000 AND review_required AND revision = 2)
    OR NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_events WHERE event_id = 'evt_setup_reverse' AND payload_digest = digest
      AND observed_status = 'succeeded' AND refunded_amount_cents = 250000) THEN
    RAISE EXCEPTION 'Cumulative full refund or original signed receipt was not preserved';
  END IF;

  BEGIN
    PERFORM public.apply_operator_stripe_refund_event('evt_setup_race', 'refund.failed', proof_at, digest, 're_setup_final',
      1, paid_setup, jsonb_build_array(first_refund, second_refund || '{"status":"failed"}'), NULL);
    RAISE EXCEPTION 'A concurrent stale snapshot overwrote the latest projection';
  EXCEPTION WHEN serialization_failure THEN NULL;
  END;
  BEGIN
    PERFORM public.apply_operator_stripe_refund_event('evt_setup_race', 'refund.failed', proof_at, digest, 're_setup_final',
      2, paid_setup, jsonb_build_array(second_refund || '{"status":"failed"}'), NULL);
    RAISE EXCEPTION USING ERRCODE = 'XX001', MESSAGE = 'Incomplete snapshot modified refund state';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Incomplete or invalid Stripe refund amounts' THEN RAISE; END IF;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_setup'
      AND refunded_amount_cents = 250000 AND revision = 2)
    OR NOT EXISTS (SELECT 1 FROM public.operator_stripe_refunds WHERE stripe_refund_id = 're_setup_final' AND status = 'succeeded')
    OR EXISTS (SELECT 1 FROM public.operator_stripe_refund_events WHERE event_id = 'evt_setup_race') THEN
    RAISE EXCEPTION 'A failed transaction left a mutated refund or a processed receipt';
  END IF;
  IF public.apply_operator_stripe_refund_event('evt_setup_race', 'refund.failed', proof_at, digest, 're_setup_final',
      2, paid_setup, jsonb_build_array(first_refund, second_refund || '{"status":"failed","failure_reason":"declined"}'), NULL)
      IS DISTINCT FROM 'recorded' THEN
    RAISE EXCEPTION 'A failed delivery could not be replayed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_setup'
      AND refunded_amount_cents = 100000 AND NOT review_required)
    OR NOT EXISTS (SELECT 1 FROM public.operator_stripe_refunds WHERE stripe_refund_id = 're_setup_final'
      AND status = 'failed' AND failure_reason = 'declined')
    OR NOT EXISTS (SELECT 1 FROM public.operator_setup_orders WHERE id = setup_order AND status = 'paid')
    OR NOT EXISTS (SELECT 1 FROM public.operator_client_subscriptions WHERE organization_id = setup_org
      AND billing_model = 'setup' AND access_status = 'active') THEN
    RAISE EXCEPTION 'A failed refund counted as returned money or changed the original setup proof/access';
  END IF;

  INSERT INTO public.operator_client_settings (source_instance, organization_id) VALUES
    ('atelier-app', subscription_org), ('atelier-app', checkout_org);
  INSERT INTO public.operator_client_subscriptions (source_instance, organization_id, tier, mrr_ht, access_status,
    stripe_subscription_id, stripe_customer_id, stripe_status) VALUES
    ('atelier-app', subscription_org, 'pro', 149, 'active', 'sub_proof', 'cus_shared', 'active');
  result := public.apply_operator_stripe_refund_event('evt_foreign', 'refund.created', proof_at, digest, 're_sub', 0,
      subscription_payment || '{"stripe_subscription_id":"sub_foreign"}', subscription_refunds, NULL);
  IF result IS DISTINCT FROM 'unmatched'
    OR EXISTS (SELECT 1 FROM public.operator_stripe_refund_events WHERE event_id = 'evt_foreign')
    OR EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_sub') THEN
    RAISE EXCEPTION 'A different subscription on a shared customer was attributed to Atelier';
  END IF;
  result := public.apply_operator_stripe_refund_event('evt_subscription', 'refund.created', proof_at, digest, 're_sub', 0,
      subscription_payment, subscription_refunds, NULL);
  IF result IS DISTINCT FROM 'recorded'
    OR NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_sub' AND review_required
      AND payment_kind = 'subscription' AND stripe_invoice_id = 'in_sub' AND organization_id = subscription_org)
    OR NOT EXISTS (SELECT 1 FROM public.operator_client_subscriptions WHERE organization_id = subscription_org
      AND stripe_subscription_id = 'sub_proof' AND stripe_status = 'active' AND access_status = 'active' AND mrr_ht = 149) THEN
    RAISE EXCEPTION 'Full subscription refund was not flagged for review, or it changed billing/access';
  END IF;

  -- A renewal of a retired subscription keeps its original owner through the existing signed event journal.
  INSERT INTO public.operator_client_events (source_instance, organization_id, event_category, event_type, actor_email, metadata)
    VALUES ('atelier-app', subscription_org, 'subscription', 'payment_succeeded', 'stripe@webhook', '{"subscription_id":"sub_retired"}');
  result := public.apply_operator_stripe_refund_event('evt_retired', 'refund.updated', proof_at, digest, 're_retired', 0,
      subscription_payment || '{"stripe_charge_id":"ch_retired","stripe_payment_intent_id":"pi_retired","stripe_subscription_id":"sub_retired"}',
      jsonb_build_array((subscription_refunds->0) || '{"stripe_refund_id":"re_retired","status":"canceled"}'), NULL);
  IF result IS DISTINCT FROM 'recorded'
    OR NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_retired'
      AND organization_id = subscription_org AND refunded_amount_cents = 0 AND NOT review_required) THEN
    RAISE EXCEPTION 'A canceled historical refund was lost or counted as money returned';
  END IF;

  -- A paid attached Checkout can precede ingestion of the first invoice/subscription delivery.
  INSERT INTO public.operator_subscription_checkouts (source_instance, organization_id, reservation_id, tier, checkout_session_id, expires_at)
    VALUES ('atelier-app', checkout_org, gen_random_uuid(), 'pro', 'cs_test_refund_subscription', now());
  result := public.apply_operator_stripe_refund_event('evt_checkout_first', 'refund.created', proof_at, digest, 're_checkout_first', 0,
      subscription_payment || '{"stripe_charge_id":"ch_checkout_first","stripe_payment_intent_id":"pi_checkout_first","stripe_subscription_id":"sub_checkout_first"}',
      jsonb_build_array((subscription_refunds->0) || '{"stripe_refund_id":"re_checkout_first","status":"requires_action"}'),
      'cs_test_refund_subscription');
  IF result IS DISTINCT FROM 'recorded'
    OR NOT EXISTS (SELECT 1 FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = 'ch_checkout_first'
      AND organization_id = checkout_org AND refunded_amount_cents = 0 AND NOT review_required) THEN
    RAISE EXCEPTION 'The reversed Checkout delivery was lost or counted as complete';
  END IF;

  BEGIN
    UPDATE public.operator_stripe_refund_events SET observed_status = 'failed' WHERE event_id = 'evt_subscription';
    RAISE EXCEPTION 'The operator service role rewrote the append-only refund journal';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$stripe_refunds$;
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM public.operator_stripe_refund_payments;
    RAISE EXCEPTION 'A tenant could read cockpit refund payments';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.operator_stripe_refunds;
    RAISE EXCEPTION 'A tenant could read cockpit refund details';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.operator_stripe_refund_events;
    RAISE EXCEPTION 'A tenant could read the cockpit refund payload journal';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.apply_operator_stripe_refund_event(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    RAISE EXCEPTION 'A tenant could execute the Stripe refund ingestion RPC';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
ROLLBACK;
