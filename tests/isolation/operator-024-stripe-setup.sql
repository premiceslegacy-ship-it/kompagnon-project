-- Disposable LOCAL cockpit DB only, migrations 001-024. Synthetic evidence only; all fixtures roll back.
BEGIN;
SET LOCAL ROLE service_role;
DO $stripe_setup$
DECLARE
  organization_id UUID := gen_random_uuid();
  account_id UUID := gen_random_uuid();
  other_account_id UUID := gen_random_uuid();
  reservation JSONB;
  replay JSONB;
  order_id UUID;
  session_id TEXT := 'cs_test_setup_' || replace(gen_random_uuid()::TEXT, '-', '_');
  unpaid_event TEXT := 'evt_setup_unpaid_' || replace(gen_random_uuid()::TEXT, '-', '_');
  paid_event TEXT := 'evt_setup_paid_' || replace(gen_random_uuid()::TEXT, '-', '_');
  result TEXT;
  order_row public.operator_setup_orders%ROWTYPE;
  subscription_row public.operator_client_subscriptions%ROWTYPE;
BEGIN
  reservation := public.reserve_stripe_setup_order(
    organization_id, account_id, 'owner@example.invalid', 'price_setup_2500', 'https://app.example.invalid'
  );
  IF reservation->>'result' <> 'reserved' THEN
    RAISE EXCEPTION 'A new synthetic setup order was not reserved';
  END IF;
  order_id := (reservation->>'order_id')::UUID;
  replay := public.reserve_stripe_setup_order(
    organization_id, account_id, 'owner@example.invalid', 'price_setup_2500', 'https://app.example.invalid'
  );
  IF replay->>'result' <> 'reserved' OR (replay->>'order_id')::UUID <> order_id
    OR replay->>'idempotency_key' <> reservation->>'idempotency_key' THEN
    RAISE EXCEPTION 'Checkout retry created a second reservation or idempotency key';
  END IF;
  IF public.reserve_stripe_setup_order(
    organization_id, other_account_id, 'other@example.invalid', 'price_setup_2500', 'https://app.example.invalid'
  )->>'result' <> 'account_conflict' THEN
    RAISE EXCEPTION 'A different authenticated owner reclaimed the order';
  END IF;

  IF NOT public.attach_stripe_setup_checkout(order_id, session_id)
    OR NOT public.attach_stripe_setup_checkout(order_id, session_id) THEN
    RAISE EXCEPTION 'Checkout session attachment was not idempotent';
  END IF;
  IF public.record_stripe_setup_webhook_state(
    order_id, session_id, unpaid_event, 'checkout.session.completed', repeat('a', 64), 'unpaid'
  ) <> 'unpaid' THEN
    RAISE EXCEPTION 'Unpaid Checkout event was not recorded';
  END IF;
  SELECT * INTO order_row FROM public.operator_setup_orders WHERE id = order_id;
  SELECT * INTO subscription_row FROM public.operator_client_subscriptions AS s
    WHERE s.source_instance = 'atelier-app' AND s.organization_id = order_row.organization_id;
  IF order_row.status <> 'checkout_pending' OR subscription_row.access_status <> 'locked'
    OR subscription_row.billing_model <> 'subscription' OR subscription_row.mrr_ht <> 0 THEN
    RAISE EXCEPTION 'An unpaid event granted setup access or changed subscription billing';
  END IF;

  BEGIN
    PERFORM public.apply_stripe_setup_payment(
      order_id, session_id, 'pi_test_taxed', 'eur', 250000, 50000, 300000, true, 'complete', true,
      'stripe_webhook', paid_event, paid_event, 'checkout.session.completed', repeat('b', 64)
    );
    RAISE EXCEPTION USING ERRCODE = 'XX001', MESSAGE = 'Unexpected VAT granted setup access';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Stripe setup payment proof is incomplete or inconsistent' THEN RAISE; END IF;
  END;

  result := public.apply_stripe_setup_payment(
    order_id, session_id, 'pi_test_setup_' || replace(gen_random_uuid()::TEXT, '-', '_'), 'eur',
    250000, 0, 250000, false, NULL, true,
    'stripe_webhook', paid_event, paid_event, 'checkout.session.completed', repeat('b', 64)
  );
  IF result <> 'activated' THEN RAISE EXCEPTION 'Verified payment did not activate setup'; END IF;
  SELECT * INTO order_row FROM public.operator_setup_orders WHERE id = order_id;
  SELECT * INTO subscription_row FROM public.operator_client_subscriptions AS s
    WHERE s.source_instance = 'atelier-app' AND s.organization_id = order_row.organization_id;
  IF order_row.status <> 'paid' OR order_row.amount_subtotal <> 250000 OR order_row.amount_tax IS DISTINCT FROM 0
    OR order_row.amount_total IS DISTINCT FROM 250000 OR order_row.currency <> 'eur' OR order_row.automatic_tax_enabled
    OR order_row.automatic_tax_status IS NOT NULL OR NOT order_row.terms_accepted
    OR subscription_row.billing_model <> 'setup' OR subscription_row.tier <> 'setup_only'
    OR subscription_row.access_status <> 'active' OR subscription_row.ai_billing_mode <> 'client_owned'
    OR subscription_row.mrr_ht <> 0 OR subscription_row.access_ends_at IS NOT NULL THEN
    RAISE EXCEPTION 'Payment proof or one-time entitlement projection was incomplete';
  END IF;
  IF public.apply_stripe_setup_payment(
    order_id, session_id, order_row.payment_intent_id, 'eur', 250000, 0, 250000,
    false, NULL, true, 'stripe_webhook', paid_event, paid_event,
    'checkout.session.completed', repeat('b', 64)
  ) <> 'duplicate' THEN
    RAISE EXCEPTION 'Repeated webhook did not resolve as duplicate';
  END IF;
  IF (SELECT count(*) FROM public.operator_client_events AS e
      WHERE e.source_instance = 'atelier-app' AND e.organization_id = order_row.organization_id
        AND e.event_type = 'setup_stripe_payment_verified') <> 1 THEN
    RAISE EXCEPTION 'Webhook replay created a second setup activation';
  END IF;
  BEGIN
    PERFORM public.apply_stripe_setup_payment(
      order_id, session_id, order_row.payment_intent_id, 'eur', 250000, 0, 250000,
      false, NULL, true, 'stripe_webhook', paid_event, paid_event,
      'checkout.session.completed', repeat('c', 64)
    );
    RAISE EXCEPTION USING ERRCODE = 'XX001', MESSAGE = 'Conflicting replay digest was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'Conflicting replay digest was accepted' THEN RAISE; END IF;
  END;
END;
$stripe_setup$;
RESET ROLE;
ROLLBACK;
