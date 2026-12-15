-- Stripe purchase reservation, payment proof, and one-time setup entitlement.
-- This is separate from the historical/manual setup_3000 approval ledger.

CREATE TABLE public.operator_setup_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_instance TEXT NOT NULL DEFAULT 'atelier-app' CHECK (source_instance = 'atelier-app'),
  organization_id UUID NOT NULL CHECK (organization_id <> '00000000-0000-0000-0000-000000000000'::UUID),
  account_id UUID NOT NULL CHECK (account_id <> '00000000-0000-0000-0000-000000000000'::UUID),
  app_url TEXT NOT NULL CHECK (length(btrim(app_url)) BETWEEN 9 AND 300),
  offer_key TEXT NOT NULL DEFAULT 'setup_2500' CHECK (offer_key = 'setup_2500'),
  price_id TEXT NOT NULL CHECK (length(btrim(price_id)) BETWEEN 8 AND 120),
  consent_version TEXT NOT NULL CHECK (consent_version = 'setup_2500_v1'),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(btrim(idempotency_key)) BETWEEN 8 AND 255),
  checkout_session_id TEXT UNIQUE,
  payment_intent_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'creating'
    CHECK (status IN ('creating', 'checkout_pending', 'paid', 'expired', 'payment_failed', 'rejected')),
  currency TEXT,
  amount_subtotal BIGINT,
  amount_tax BIGINT,
  amount_total BIGINT,
  automatic_tax_enabled BOOLEAN NOT NULL DEFAULT false,
  automatic_tax_status TEXT,
  terms_accepted BOOLEAN NOT NULL DEFAULT false,
  terms_accepted_at TIMESTAMPTZ,
  evidence_source TEXT,
  evidence_id TEXT,
  evidence_event_type TEXT,
  evidence_digest TEXT,
  rejection_code TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT operator_setup_orders_amounts_check CHECK (
    (amount_subtotal IS NULL OR amount_subtotal >= 0)
    AND (amount_tax IS NULL OR amount_tax >= 0)
    AND (amount_total IS NULL OR amount_total >= 0)
  ),
  CONSTRAINT operator_setup_orders_evidence_digest_check CHECK (
    evidence_digest IS NULL OR evidence_digest ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT operator_setup_orders_paid_proof_check CHECK (
    status <> 'paid' OR (
      checkout_session_id IS NOT NULL AND payment_intent_id IS NOT NULL
      AND currency = 'eur' AND amount_subtotal = 250000
      AND amount_tax IS NOT NULL AND amount_tax >= 0
      AND amount_total IS NOT NULL AND amount_total = amount_subtotal + amount_tax
      AND automatic_tax_enabled AND automatic_tax_status IS NOT NULL AND automatic_tax_status = 'complete'
      AND terms_accepted AND terms_accepted_at IS NOT NULL
      AND evidence_source IS NOT NULL AND evidence_source IN ('stripe_webhook', 'stripe_api_recovery')
      AND evidence_id IS NOT NULL AND evidence_digest IS NOT NULL AND paid_at IS NOT NULL
    )
  )
);

CREATE UNIQUE INDEX operator_setup_orders_one_active_per_org
  ON public.operator_setup_orders (source_instance, organization_id)
  WHERE status IN ('creating', 'checkout_pending', 'paid', 'rejected');
CREATE INDEX operator_setup_orders_account_created
  ON public.operator_setup_orders (account_id, created_at DESC);
CREATE INDEX operator_setup_orders_org_created
  ON public.operator_setup_orders (source_instance, organization_id, created_at DESC);

CREATE TABLE public.operator_setup_webhook_events (
  event_id TEXT PRIMARY KEY CHECK (length(btrim(event_id)) BETWEEN 3 AND 255),
  order_id UUID NOT NULL REFERENCES public.operator_setup_orders(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'checkout.session.completed',
    'checkout.session.async_payment_succeeded',
    'checkout.session.async_payment_failed',
    'checkout.session.expired'
  )),
  payload_digest TEXT NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'duplicate', 'unpaid', 'expired', 'payment_failed', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.operator_setup_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.operator_setup_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.operator_setup_orders, public.operator_setup_webhook_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.operator_setup_orders TO service_role;
GRANT SELECT, INSERT ON TABLE public.operator_setup_webhook_events TO service_role;

CREATE FUNCTION public.protect_operator_setup_order()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Stripe setup order evidence is immutable';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source_instance IS DISTINCT FROM OLD.source_instance
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.app_url IS DISTINCT FROM OLD.app_url
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.offer_key IS DISTINCT FROM OLD.offer_key
     OR NEW.price_id IS DISTINCT FROM OLD.price_id
     OR NEW.consent_version IS DISTINCT FROM OLD.consent_version
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Stripe setup order identity is immutable';
  END IF;

  IF OLD.status IN ('paid', 'expired', 'payment_failed', 'rejected') THEN
    RAISE EXCEPTION 'Terminal Stripe setup order cannot be changed';
  END IF;
  IF NEW.status NOT IN ('creating', 'checkout_pending', 'paid', 'expired', 'payment_failed', 'rejected')
     OR (OLD.status = 'creating' AND NEW.status NOT IN ('creating', 'checkout_pending', 'expired', 'payment_failed', 'rejected'))
     OR (OLD.status = 'checkout_pending' AND NEW.status NOT IN ('checkout_pending', 'paid', 'expired', 'payment_failed', 'rejected')) THEN
    RAISE EXCEPTION 'Invalid Stripe setup order state transition';
  END IF;
  IF OLD.checkout_session_id IS NOT NULL AND NEW.checkout_session_id IS DISTINCT FROM OLD.checkout_session_id THEN
    RAISE EXCEPTION 'Stripe Checkout session identity is immutable';
  END IF;
  IF OLD.payment_intent_id IS NOT NULL AND NEW.payment_intent_id IS DISTINCT FROM OLD.payment_intent_id THEN
    RAISE EXCEPTION 'Stripe PaymentIntent identity is immutable';
  END IF;
  IF OLD.status = 'checkout_pending' AND NEW.status = 'paid' THEN
    NEW.paid_at := COALESCE(NEW.paid_at, now());
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER protect_operator_setup_order
  BEFORE UPDATE OR DELETE ON public.operator_setup_orders
  FOR EACH ROW EXECUTE FUNCTION public.protect_operator_setup_order();

CREATE FUNCTION public.protect_operator_setup_webhook_event()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'Stripe setup webhook evidence is append-only';
END;
$$;
CREATE TRIGGER protect_operator_setup_webhook_event
  BEFORE UPDATE OR DELETE ON public.operator_setup_webhook_events
  FOR EACH ROW EXECUTE FUNCTION public.protect_operator_setup_webhook_event();

CREATE FUNCTION public.reserve_stripe_setup_order(
  p_organization_id UUID,
  p_account_id UUID,
  p_account_email TEXT,
  p_price_id TEXT,
  p_app_url TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_subscription public.operator_client_subscriptions%ROWTYPE;
  v_settings public.operator_client_settings%ROWTYPE;
  v_order public.operator_setup_orders%ROWTYPE;
  v_has_settings BOOLEAN;
  v_has_subscription BOOLEAN;
BEGIN
  IF p_organization_id IS NULL OR p_organization_id = '00000000-0000-0000-0000-000000000000'::UUID
     OR p_account_id IS NULL OR p_account_id = '00000000-0000-0000-0000-000000000000'::UUID
     OR p_price_id IS NULL OR p_price_id !~ '^price_[A-Za-z0-9_]{3,100}$'
     OR p_app_url IS NULL OR length(p_app_url) NOT BETWEEN 9 AND 300
     OR NOT (p_app_url ~ '^https://[^/?#]+$'
       OR p_app_url ~ '^http://(localhost|127\.0\.0\.1|::1)(:[0-9]{1,5})?$')
     OR p_account_email IS NULL OR length(btrim(p_account_email)) NOT BETWEEN 3 AND 320
     OR position('@' IN p_account_email) < 2 THEN
    RAISE EXCEPTION 'A verified setup owner and exact checkout configuration are required';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('stripe-setup:atelier-app:' || p_organization_id::TEXT, 0));

  SELECT * INTO v_settings FROM public.operator_client_settings
    WHERE source_instance = 'atelier-app' AND organization_id = p_organization_id FOR UPDATE;
  v_has_settings := FOUND;
  IF v_has_settings AND v_settings.app_url IS NOT NULL
     AND rtrim(v_settings.app_url, '/') <> rtrim(p_app_url, '/') THEN
    RETURN jsonb_build_object('result', 'app_origin_mismatch');
  END IF;

  SELECT * INTO v_subscription FROM public.operator_client_subscriptions
    WHERE source_instance = 'atelier-app' AND organization_id = p_organization_id FOR UPDATE;
  v_has_subscription := FOUND;
  IF v_has_subscription AND (v_subscription.tier IN ('pro', 'expert')
    OR v_subscription.trial_tier IN ('pro', 'expert') OR v_subscription.stripe_subscription_id IS NOT NULL) THEN
    RETURN jsonb_build_object('result', 'incompatible_subscription');
  END IF;

  SELECT * INTO v_order FROM public.operator_setup_orders
    WHERE source_instance = 'atelier-app' AND organization_id = p_organization_id
      AND status IN ('creating', 'checkout_pending', 'paid', 'rejected')
    ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF v_order.account_id <> p_account_id THEN
      RETURN jsonb_build_object('result', 'account_conflict');
    END IF;
    IF v_order.app_url <> p_app_url THEN
      RETURN jsonb_build_object('result', 'app_origin_mismatch');
    END IF;
    RETURN jsonb_build_object(
      'result', CASE WHEN v_order.status = 'paid' THEN 'already_paid' WHEN v_order.status = 'rejected' THEN 'rejected' ELSE 'reserved' END,
      'order_id', v_order.id,
      'status', v_order.status,
      'checkout_session_id', v_order.checkout_session_id,
      'idempotency_key', v_order.idempotency_key,
      'price_id', v_order.price_id,
      'offer_key', v_order.offer_key,
      'consent_version', v_order.consent_version,
      'source_instance', v_order.source_instance,
      'organization_id', v_order.organization_id,
      'account_id', v_order.account_id
    );
  END IF;

  IF v_has_subscription AND v_subscription.billing_model = 'setup' THEN
    IF v_subscription.access_status = 'active'
      AND EXISTS (SELECT 1 FROM public.operator_setup_purchases
        WHERE source_instance = 'atelier-app' AND organization_id = p_organization_id) THEN
      RETURN jsonb_build_object('result', 'already_active');
    END IF;
    RETURN jsonb_build_object('result', 'setup_reconciliation_required');
  END IF;

  INSERT INTO public.operator_clients (source_instance, organization_id, label, metadata)
  VALUES ('atelier-app', p_organization_id, 'Atelier clé en main', jsonb_build_object('billing_model', 'setup'))
  ON CONFLICT (source_instance, organization_id) DO NOTHING;
  IF NOT v_has_settings THEN
    INSERT INTO public.operator_client_settings (
      source_instance, organization_id, label, app_url, contact_email, signup_source,
      monthly_fee_ht, billing_currency, is_active, config_sync_status
    ) VALUES (
      'atelier-app', p_organization_id, 'Atelier clé en main', rtrim(p_app_url, '/'),
      lower(btrim(p_account_email)), 'setup_2500', 0, 'EUR', true, 'pending'
    );
  ELSE
    UPDATE public.operator_client_settings SET
      app_url = COALESCE(app_url, rtrim(p_app_url, '/')),
      contact_email = COALESCE(contact_email, lower(btrim(p_account_email))),
      signup_source = COALESCE(signup_source, 'setup_2500'),
      updated_at = now()
    WHERE source_instance = 'atelier-app' AND organization_id = p_organization_id;
  END IF;

  INSERT INTO public.operator_client_subscriptions (
    source_instance, organization_id, tier, mrr_ht, billing_currency, is_active,
    preferred_tier, access_status, ai_billing_mode, billing_model, trial_converted,
    overflow_mode
  ) VALUES (
    'atelier-app', p_organization_id, 'setup_only', 0, 'EUR', true,
    'pro', 'locked', 'client_owned', 'subscription', false, 'block'
  ) ON CONFLICT (source_instance, organization_id) DO NOTHING;

  SELECT * INTO v_subscription FROM public.operator_client_subscriptions
    WHERE source_instance = 'atelier-app' AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND OR v_subscription.tier IN ('pro', 'expert') OR v_subscription.trial_tier IN ('pro', 'expert')
     OR v_subscription.stripe_subscription_id IS NOT NULL OR v_subscription.billing_model <> 'subscription' THEN
    RETURN jsonb_build_object('result', 'incompatible_subscription');
  END IF;

  INSERT INTO public.operator_setup_orders (
    source_instance, organization_id, account_id, app_url, offer_key, price_id, consent_version,
    idempotency_key, status
  ) VALUES (
    'atelier-app', p_organization_id, p_account_id, rtrim(p_app_url, '/'),
    'setup_2500', p_price_id, 'setup_2500_v1', 'setup_' || gen_random_uuid()::TEXT, 'creating'
  ) RETURNING * INTO v_order;
  RETURN jsonb_build_object(
    'result', 'reserved',
    'order_id', v_order.id,
    'status', v_order.status,
    'checkout_session_id', v_order.checkout_session_id,
    'idempotency_key', v_order.idempotency_key,
    'price_id', v_order.price_id,
    'offer_key', v_order.offer_key,
    'consent_version', v_order.consent_version,
    'source_instance', v_order.source_instance,
    'organization_id', v_order.organization_id,
    'account_id', v_order.account_id
  );
END;
$$;

CREATE FUNCTION public.attach_stripe_setup_checkout(p_order_id UUID, p_checkout_session_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_order public.operator_setup_orders%ROWTYPE;
BEGIN
  IF p_order_id IS NULL OR p_checkout_session_id !~ '^cs_(test|live)_[A-Za-z0-9_]+$' THEN
    RAISE EXCEPTION 'Valid Stripe Checkout session required';
  END IF;
  SELECT * INTO v_order FROM public.operator_setup_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.source_instance <> 'atelier-app' THEN
    RAISE EXCEPTION 'Stripe setup reservation not found';
  END IF;
  IF v_order.status = 'checkout_pending' AND v_order.checkout_session_id = p_checkout_session_id THEN RETURN true; END IF;
  IF v_order.status <> 'creating' OR v_order.checkout_session_id IS NOT NULL THEN
    RAISE EXCEPTION 'Stripe setup reservation is no longer attachable';
  END IF;
  UPDATE public.operator_setup_orders SET checkout_session_id = p_checkout_session_id, status = 'checkout_pending'
    WHERE id = p_order_id;
  RETURN true;
END;
$$;

CREATE FUNCTION public.expire_stripe_setup_checkout(p_order_id UUID, p_checkout_session_id TEXT, p_terminal_status TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_order public.operator_setup_orders%ROWTYPE;
BEGIN
  IF p_terminal_status NOT IN ('expired', 'payment_failed') THEN RAISE EXCEPTION 'Invalid terminal checkout state'; END IF;
  SELECT * INTO v_order FROM public.operator_setup_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.checkout_session_id IS DISTINCT FROM p_checkout_session_id THEN RETURN false; END IF;
  IF v_order.status IN ('expired', 'payment_failed') THEN RETURN true; END IF;
  IF v_order.status <> 'checkout_pending' THEN RETURN false; END IF;
  UPDATE public.operator_setup_orders SET status = p_terminal_status WHERE id = p_order_id;
  RETURN true;
END;
$$;
CREATE FUNCTION public.reject_stripe_setup_order(
  p_order_id UUID,
  p_checkout_session_id TEXT,
  p_rejection_code TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_order public.operator_setup_orders%ROWTYPE;
BEGIN
  IF p_order_id IS NULL OR p_checkout_session_id IS NULL
     OR p_checkout_session_id !~ '^cs_(test|live)_[A-Za-z0-9_]+$'
     OR p_rejection_code IS NULL OR p_rejection_code !~ '^[a-z0-9_]{3,80}$' THEN
    RAISE EXCEPTION 'Invalid rejected setup payment evidence';
  END IF;
  SELECT * INTO v_order FROM public.operator_setup_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.source_instance <> 'atelier-app'
     OR v_order.checkout_session_id IS DISTINCT FROM p_checkout_session_id THEN
    RETURN false;
  END IF;
  IF v_order.status = 'rejected' THEN RETURN v_order.rejection_code = p_rejection_code; END IF;
  IF v_order.status <> 'checkout_pending' THEN RETURN false; END IF;
  UPDATE public.operator_setup_orders SET status = 'rejected', rejection_code = p_rejection_code
    WHERE id = p_order_id;
  RETURN true;
END;
$$;

CREATE FUNCTION public.record_stripe_setup_webhook_state(
  p_order_id UUID,
  p_checkout_session_id TEXT,
  p_event_id TEXT,
  p_event_type TEXT,
  p_payload_digest TEXT,
  p_state TEXT
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_order public.operator_setup_orders%ROWTYPE;
  v_existing public.operator_setup_webhook_events%ROWTYPE;
  v_outcome TEXT;
BEGIN
  IF p_order_id IS NULL OR p_checkout_session_id IS NULL
     OR p_checkout_session_id !~ '^cs_(test|live)_[A-Za-z0-9_]+$'
     OR p_event_id IS NULL OR length(btrim(p_event_id)) NOT BETWEEN 3 AND 255
     OR p_event_type IS NULL OR p_event_type NOT IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired')
     OR p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$'
     OR p_state IS NULL OR p_state NOT IN ('unpaid', 'expired', 'payment_failed', 'rejected')
     OR (p_state = 'unpaid' AND p_event_type <> 'checkout.session.completed')
     OR (p_state = 'expired' AND p_event_type <> 'checkout.session.expired')
     OR (p_state = 'payment_failed' AND p_event_type <> 'checkout.session.async_payment_failed')
     OR (p_state = 'rejected' AND p_event_type NOT IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')) THEN
    RAISE EXCEPTION 'Invalid Stripe setup webhook evidence';
  END IF;
  SELECT * INTO v_order FROM public.operator_setup_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.checkout_session_id IS DISTINCT FROM p_checkout_session_id THEN
    RAISE EXCEPTION 'Stripe setup webhook does not match its reserved checkout';
  END IF;
  SELECT * INTO v_existing FROM public.operator_setup_webhook_events WHERE event_id = p_event_id;
  IF FOUND THEN
    IF v_existing.order_id <> p_order_id OR v_existing.payload_digest <> p_payload_digest THEN
      RAISE EXCEPTION 'Stripe setup webhook event identity conflict';
    END IF;
    RETURN 'duplicate';
  END IF;

  IF v_order.status = 'paid' THEN
    v_outcome := 'duplicate';
  ELSIF p_state = 'unpaid' THEN
    v_outcome := 'unpaid';
  ELSE
    IF v_order.status = 'checkout_pending' THEN
      UPDATE public.operator_setup_orders SET
        status = p_state,
        rejection_code = CASE WHEN p_state = 'rejected' THEN 'webhook_evidence_mismatch' ELSE rejection_code END
      WHERE id = p_order_id;
    END IF;
    v_outcome := p_state;
  END IF;
  INSERT INTO public.operator_setup_webhook_events (event_id, order_id, event_type, payload_digest, outcome)
  VALUES (p_event_id, p_order_id, p_event_type, p_payload_digest, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.apply_stripe_setup_payment(
  p_order_id UUID,
  p_checkout_session_id TEXT,
  p_payment_intent_id TEXT,
  p_currency TEXT,
  p_amount_subtotal BIGINT,
  p_amount_tax BIGINT,
  p_amount_total BIGINT,
  p_automatic_tax_enabled BOOLEAN,
  p_automatic_tax_status TEXT,
  p_terms_accepted BOOLEAN,
  p_evidence_source TEXT,
  p_evidence_id TEXT,
  p_event_id TEXT,
  p_event_type TEXT,
  p_evidence_digest TEXT
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_order public.operator_setup_orders%ROWTYPE;
  v_subscription public.operator_client_subscriptions%ROWTYPE;
  v_existing public.operator_setup_webhook_events%ROWTYPE;
  v_outcome TEXT;
BEGIN
  IF p_order_id IS NULL OR p_checkout_session_id IS NULL
     OR p_checkout_session_id !~ '^cs_(test|live)_[A-Za-z0-9_]+$'
     OR p_payment_intent_id IS NULL OR p_payment_intent_id !~ '^pi_[A-Za-z0-9_]+$'
     OR p_currency IS DISTINCT FROM 'eur'
     OR p_amount_subtotal IS DISTINCT FROM 250000 OR p_amount_tax IS NULL OR p_amount_tax < 0
     OR p_amount_total IS NULL OR p_amount_total <> p_amount_subtotal + p_amount_tax
     OR p_automatic_tax_enabled IS DISTINCT FROM true
     OR p_automatic_tax_status IS DISTINCT FROM 'complete'
     OR p_terms_accepted IS DISTINCT FROM true
     OR p_evidence_source IS NULL OR p_evidence_source NOT IN ('stripe_webhook', 'stripe_api_recovery')
     OR p_evidence_id IS NULL OR length(btrim(p_evidence_id)) NOT BETWEEN 3 AND 255
     OR p_evidence_digest IS NULL OR p_evidence_digest !~ '^[0-9a-f]{64}$'
     OR (p_evidence_source = 'stripe_webhook' AND (
       p_event_id IS NULL OR length(btrim(p_event_id)) NOT BETWEEN 3 AND 255
       OR p_event_type IS NULL OR p_event_type NOT IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')
       OR p_evidence_id <> p_event_id
     ))
     OR (p_evidence_source = 'stripe_api_recovery' AND (
       p_event_id IS NOT NULL OR p_event_type IS NOT NULL OR p_evidence_id <> p_checkout_session_id
     )) THEN
    RAISE EXCEPTION 'Stripe setup payment proof is incomplete or inconsistent';
  END IF;
  SELECT * INTO v_order FROM public.operator_setup_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.source_instance <> 'atelier-app'
     OR v_order.offer_key <> 'setup_2500' OR v_order.consent_version <> 'setup_2500_v1'
     OR v_order.checkout_session_id IS DISTINCT FROM p_checkout_session_id THEN
    RAISE EXCEPTION 'Stripe setup payment does not match a reserved order';
  END IF;

  IF p_event_id IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.operator_setup_webhook_events WHERE event_id = p_event_id;
    IF FOUND THEN
      IF v_existing.order_id <> p_order_id OR v_existing.payload_digest <> p_evidence_digest THEN
        RAISE EXCEPTION 'Stripe setup webhook event identity conflict';
      END IF;
      RETURN 'duplicate';
    END IF;
  END IF;

  IF v_order.status = 'paid' THEN
    IF v_order.checkout_session_id <> p_checkout_session_id OR v_order.payment_intent_id <> p_payment_intent_id THEN
      RAISE EXCEPTION 'Conflicting Stripe setup payment for an already paid order';
    END IF;
    IF p_event_id IS NOT NULL THEN
      INSERT INTO public.operator_setup_webhook_events (event_id, order_id, event_type, payload_digest, outcome)
      VALUES (p_event_id, p_order_id, p_event_type, p_evidence_digest, 'duplicate');
    END IF;
    RETURN 'duplicate';
  END IF;
  IF v_order.status <> 'checkout_pending' THEN
    RAISE EXCEPTION 'Stripe setup order is not payable';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.operator_setup_orders AS other
    WHERE other.source_instance = v_order.source_instance
      AND other.organization_id = v_order.organization_id
      AND other.id <> v_order.id
      AND other.status IN ('checkout_pending', 'paid', 'rejected')
  ) THEN
    RAISE EXCEPTION 'Another setup checkout must be reconciled before activation';
  END IF;

  SELECT * INTO v_subscription FROM public.operator_client_subscriptions
    WHERE source_instance = v_order.source_instance AND organization_id = v_order.organization_id FOR UPDATE;
  IF NOT FOUND OR v_subscription.tier IN ('pro', 'expert') OR v_subscription.trial_tier IN ('pro', 'expert')
     OR v_subscription.stripe_subscription_id IS NOT NULL OR v_subscription.billing_model <> 'subscription' THEN
    RAISE EXCEPTION 'Setup activation conflicts with the existing subscription';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.operator_client_settings
    WHERE source_instance = v_order.source_instance AND organization_id = v_order.organization_id
  ) THEN
    RAISE EXCEPTION 'Setup organization registry is missing';
  END IF;

  UPDATE public.operator_setup_orders SET
    status = 'paid', payment_intent_id = p_payment_intent_id,
    currency = p_currency, amount_subtotal = p_amount_subtotal, amount_tax = p_amount_tax, amount_total = p_amount_total,
    automatic_tax_enabled = p_automatic_tax_enabled, automatic_tax_status = p_automatic_tax_status,
    terms_accepted = p_terms_accepted, terms_accepted_at = now(), evidence_source = p_evidence_source,
    evidence_id = p_evidence_id, evidence_event_type = p_event_type, evidence_digest = p_evidence_digest,
    paid_at = now(), rejection_code = NULL
  WHERE id = p_order_id;
  UPDATE public.operator_client_subscriptions SET
    billing_model = 'setup', tier = 'setup_only', preferred_tier = 'pro',
    access_status = 'active', access_ends_at = NULL, ai_billing_mode = 'client_owned',
    mrr_ht = 0, billing_currency = 'EUR', is_active = true, renews_at = NULL,
    trial_tier = NULL, trial_started_at = NULL, trial_ends_at = NULL,
    trial_converted = true, trial_reminders_sent = '{}', cancel_at = NULL,
    cancel_requested_at = NULL, payment_failed_at = NULL, overflow_mode = 'block', updated_at = now()
  WHERE source_instance = v_order.source_instance AND organization_id = v_order.organization_id;
  UPDATE public.operator_client_settings SET
    monthly_fee_ht = 0, billing_currency = 'EUR', is_active = true,
    config_sync_status = 'pending', config_sync_error = NULL, updated_at = now()
  WHERE source_instance = v_order.source_instance AND organization_id = v_order.organization_id;
  INSERT INTO public.operator_client_events (
    source_instance, organization_id, event_category, event_type, metadata
  ) VALUES (
    v_order.source_instance, v_order.organization_id, 'subscription', 'setup_stripe_payment_verified',
    jsonb_build_object(
      'offer_key', 'setup_2500', 'billing_model', 'setup', 'mrr_ht', 0,
      'checkout_session_id', p_checkout_session_id, 'payment_intent_id', p_payment_intent_id,
      'currency', p_currency, 'amount_subtotal', p_amount_subtotal, 'amount_tax', p_amount_tax,
      'amount_total', p_amount_total, 'automatic_tax_status', p_automatic_tax_status,
      'terms_accepted', true, 'evidence_source', p_evidence_source,
      'evidence_id', p_evidence_id, 'evidence_digest', p_evidence_digest
    )
  );
  IF p_event_id IS NOT NULL THEN
    INSERT INTO public.operator_setup_webhook_events (event_id, order_id, event_type, payload_digest, outcome)
    VALUES (p_event_id, p_order_id, p_event_type, p_evidence_digest, 'applied');
  END IF;
  RETURN 'activated';
END;
$$;

REVOKE ALL ON FUNCTION public.protect_operator_setup_order() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_operator_setup_webhook_event() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_stripe_setup_order(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attach_stripe_setup_checkout(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_stripe_setup_checkout(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reject_stripe_setup_order(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_stripe_setup_webhook_state(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_stripe_setup_payment(UUID, TEXT, TEXT, TEXT, BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_stripe_setup_order(UUID, UUID, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.attach_stripe_setup_checkout(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_stripe_setup_checkout(UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.reject_stripe_setup_order(UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_stripe_setup_webhook_state(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_stripe_setup_payment(UUID, TEXT, TEXT, TEXT, BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.assert_stripe_setup_orders_schema()
RETURNS TABLE (ok BOOLEAN, failures TEXT[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH checks(label, valid) AS (VALUES
    ('orders_table', to_regclass('public.operator_setup_orders') IS NOT NULL),
    ('orders_app_url', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'operator_setup_orders' AND column_name = 'app_url' AND is_nullable = 'NO')),
    ('orders_rls', COALESCE((SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = to_regclass('public.operator_setup_orders')), false)),
    ('orders_no_policies', NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = to_regclass('public.operator_setup_orders'))),
    ('orders_state_guard', EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = to_regclass('public.operator_setup_orders') AND tgname = 'protect_operator_setup_order' AND tgenabled <> 'D')),
    ('orders_one_active_index', EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('public.operator_setup_orders_one_active_per_org') AND indisunique)),
    ('webhook_table_rls', COALESCE((SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = to_regclass('public.operator_setup_webhook_events')), false)),
    ('webhook_table_no_policies', NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = to_regclass('public.operator_setup_webhook_events'))),
    ('webhook_append_only', EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = to_regclass('public.operator_setup_webhook_events') AND tgname = 'protect_operator_setup_webhook_event' AND tgenabled <> 'D')),
    ('order_roles', NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']) r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, 'public.operator_setup_orders', p))),
    ('webhook_roles', NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']) r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, 'public.operator_setup_webhook_events', p))),
    ('service_order_privileges', has_table_privilege('service_role', 'public.operator_setup_orders', 'SELECT') AND has_table_privilege('service_role', 'public.operator_setup_orders', 'INSERT') AND has_table_privilege('service_role', 'public.operator_setup_orders', 'UPDATE') AND NOT has_table_privilege('service_role', 'public.operator_setup_orders', 'DELETE') AND NOT has_table_privilege('service_role', 'public.operator_setup_orders', 'TRUNCATE')),
    ('service_webhook_privileges', has_table_privilege('service_role', 'public.operator_setup_webhook_events', 'SELECT') AND has_table_privilege('service_role', 'public.operator_setup_webhook_events', 'INSERT') AND NOT has_table_privilege('service_role', 'public.operator_setup_webhook_events', 'UPDATE') AND NOT has_table_privilege('service_role', 'public.operator_setup_webhook_events', 'DELETE')),
    ('reserve_rpc_roles', has_function_privilege('service_role', 'public.reserve_stripe_setup_order(uuid,uuid,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.reserve_stripe_setup_order(uuid,uuid,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.reserve_stripe_setup_order(uuid,uuid,text,text,text)', 'EXECUTE')),
    ('attach_rpc_roles', has_function_privilege('service_role', 'public.attach_stripe_setup_checkout(uuid,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.attach_stripe_setup_checkout(uuid,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.attach_stripe_setup_checkout(uuid,text)', 'EXECUTE')),
    ('apply_rpc_roles', has_function_privilege('service_role', 'public.apply_stripe_setup_payment(uuid,text,text,text,bigint,bigint,bigint,boolean,text,boolean,text,text,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.apply_stripe_setup_payment(uuid,text,text,text,bigint,bigint,bigint,boolean,text,boolean,text,text,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.apply_stripe_setup_payment(uuid,text,text,text,bigint,bigint,bigint,boolean,text,boolean,text,text,text,text,text)', 'EXECUTE')),
    ('reject_rpc_roles', has_function_privilege('service_role', 'public.reject_stripe_setup_order(uuid,text,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.reject_stripe_setup_order(uuid,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.reject_stripe_setup_order(uuid,text,text)', 'EXECUTE')),
    ('webhook_state_rpc_roles', has_function_privilege('service_role', 'public.record_stripe_setup_webhook_state(uuid,text,text,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.record_stripe_setup_webhook_state(uuid,text,text,text,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.record_stripe_setup_webhook_state(uuid,text,text,text,text,text)', 'EXECUTE'))
  )
  SELECT COALESCE(bool_and(valid), false),
    COALESCE(array_agg(label) FILTER (WHERE valid IS DISTINCT FROM true), '{}'::TEXT[]) FROM checks;
$$;
REVOKE ALL ON FUNCTION public.assert_stripe_setup_orders_schema() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_stripe_setup_orders_schema() TO service_role;

COMMENT ON TABLE public.operator_setup_orders IS
  'Service-only Stripe setup_2500 orders, verified tax/consent/payment evidence, and account/owner binding. Separate from historical manual setup_3000 approvals.';
COMMENT ON TABLE public.operator_setup_webhook_events IS
  'Append-only idempotency and digest ledger for Stripe setup Checkout events; entitlement mutation shares the same SQL transaction.';
NOTIFY pgrst, 'reload schema';
