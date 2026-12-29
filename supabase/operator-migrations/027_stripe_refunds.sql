-- Observation-only ledger. An entire refund snapshot and its signed delivery receipt commit together.
CREATE TABLE public.operator_stripe_refund_payments (
  stripe_charge_id TEXT PRIMARY KEY CHECK (stripe_charge_id ~ '^(ch|py)_[A-Za-z0-9_]{1,190}$'),
  stripe_payment_intent_id TEXT NOT NULL UNIQUE CHECK (stripe_payment_intent_id ~ '^pi_[A-Za-z0-9_]{1,190}$'),
  source_instance TEXT NOT NULL,
  organization_id UUID NOT NULL,
  payment_kind TEXT NOT NULL CHECK (payment_kind IN ('setup', 'subscription')),
  setup_order_id UUID REFERENCES public.operator_setup_orders (id),
  stripe_invoice_id TEXT CHECK (stripe_invoice_id ~ '^in_[A-Za-z0-9_]{1,190}$'),
  stripe_subscription_id TEXT CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9_]{1,190}$'),
  stripe_customer_id TEXT CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9_]{1,190}$'),
  livemode BOOLEAN NOT NULL,
  currency TEXT NOT NULL CHECK (currency = 'eur'),
  captured_amount_cents BIGINT NOT NULL CHECK (captured_amount_cents > 0),
  refunded_amount_cents BIGINT NOT NULL DEFAULT 0 CHECK (refunded_amount_cents BETWEEN 0 AND captured_amount_cents),
  review_required BOOLEAN GENERATED ALWAYS AS (refunded_amount_cents = captured_amount_cents) STORED,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (stripe_charge_id, source_instance, organization_id),
  CHECK (organization_id <> '00000000-0000-0000-0000-000000000000'::UUID),
  CHECK (
    (payment_kind = 'setup' AND setup_order_id IS NOT NULL AND stripe_invoice_id IS NULL
      AND stripe_subscription_id IS NULL AND stripe_customer_id IS NULL)
    OR (payment_kind = 'subscription' AND setup_order_id IS NULL AND stripe_invoice_id IS NOT NULL
      AND stripe_subscription_id IS NOT NULL AND stripe_customer_id IS NOT NULL)
  )
);
CREATE INDEX operator_stripe_refund_payments_tenant ON public.operator_stripe_refund_payments
  (source_instance, organization_id, updated_at DESC);

CREATE TABLE public.operator_stripe_refunds (
  stripe_refund_id TEXT PRIMARY KEY CHECK (stripe_refund_id ~ '^re_[A-Za-z0-9_]{1,190}$'),
  stripe_charge_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  organization_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  failure_reason TEXT CHECK (failure_reason IS NULL OR (length(failure_reason) <= 100 AND status = 'failed')),
  stripe_created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (stripe_charge_id, source_instance, organization_id)
    REFERENCES public.operator_stripe_refund_payments (stripe_charge_id, source_instance, organization_id)
);
CREATE INDEX operator_stripe_refunds_charge ON public.operator_stripe_refunds (stripe_charge_id, stripe_created_at DESC);

CREATE TABLE public.operator_stripe_refund_events (
  event_id TEXT PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,190}$'),
  event_type TEXT NOT NULL CHECK (event_type IN ('refund.created', 'refund.updated', 'refund.failed')),
  stripe_refund_id TEXT NOT NULL REFERENCES public.operator_stripe_refunds (stripe_refund_id),
  stripe_charge_id TEXT NOT NULL REFERENCES public.operator_stripe_refund_payments (stripe_charge_id),
  event_created_at TIMESTAMPTZ NOT NULL,
  livemode BOOLEAN NOT NULL,
  payload_digest TEXT NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  observed_status TEXT NOT NULL CHECK (observed_status IN ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  refunded_amount_cents BIGINT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX operator_stripe_refund_events_charge ON public.operator_stripe_refund_events (stripe_charge_id, observed_at DESC);

ALTER TABLE public.operator_stripe_refund_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.operator_stripe_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.operator_stripe_refund_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.operator_stripe_refund_payments, public.operator_stripe_refunds,
  public.operator_stripe_refund_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.operator_stripe_refund_payments, public.operator_stripe_refunds,
  public.operator_stripe_refund_events TO service_role;

CREATE INDEX operator_client_events_stripe_subscription_evidence
  ON public.operator_client_events ((metadata->>'subscription_id'))
  WHERE event_category = 'subscription' AND actor_email = 'stripe@webhook';
CREATE INDEX operator_subscription_checkouts_stripe_evidence
  ON public.operator_subscription_checkouts (checkout_session_id) WHERE checkout_session_id IS NOT NULL;

CREATE FUNCTION public.apply_operator_stripe_refund_event(
  p_event_id TEXT,
  p_event_type TEXT,
  p_event_created_at TIMESTAMPTZ,
  p_payload_digest TEXT,
  p_trigger_refund_id TEXT,
  p_expected_revision BIGINT,
  p_payment JSONB,
  p_refunds JSONB,
  p_checkout_session_id TEXT
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_payment public.operator_stripe_refund_payments%ROWTYPE;
  v_head public.operator_stripe_refund_payments%ROWTYPE;
  v_event public.operator_stripe_refund_events%ROWTYPE;
  v_observed_status TEXT;
  v_candidates BIGINT;
  v_count BIGINT;
  v_total BIGINT;
  v_largest BIGINT;
BEGIN
  IF p_event_id IS NULL OR p_event_id !~ '^evt_[A-Za-z0-9_]{1,190}$'
    OR p_event_type IS NULL OR p_event_type NOT IN ('refund.created', 'refund.updated', 'refund.failed')
    OR p_event_created_at IS NULL OR p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$'
    OR p_trigger_refund_id IS NULL OR p_trigger_refund_id !~ '^re_[A-Za-z0-9_]{1,190}$'
    OR p_expected_revision IS NULL OR p_expected_revision < 0 OR jsonb_typeof(p_payment) IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_refunds) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid Stripe refund evidence';
  END IF;
  v_payment := jsonb_populate_record(NULL::public.operator_stripe_refund_payments, p_payment);
  IF v_payment.stripe_charge_id IS NULL OR v_payment.stripe_charge_id !~ '^(ch|py)_[A-Za-z0-9_]{1,190}$'
    OR v_payment.stripe_payment_intent_id IS NULL OR v_payment.stripe_payment_intent_id !~ '^pi_[A-Za-z0-9_]{1,190}$'
    OR v_payment.livemode IS NULL OR v_payment.currency IS DISTINCT FROM 'eur'
    OR v_payment.captured_amount_cents IS NULL OR v_payment.captured_amount_cents <= 0
    OR jsonb_array_length(p_refunds) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Invalid Stripe refund snapshot';
  END IF;
  IF (SELECT count(DISTINCT stripe_refund_id) <> jsonb_array_length(p_refunds)
      OR count(*) FILTER (WHERE stripe_refund_id = p_trigger_refund_id) <> 1
      FROM jsonb_to_recordset(p_refunds) AS r(stripe_refund_id TEXT)) THEN
    RAISE EXCEPTION 'Invalid Stripe refund snapshot identities';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('stripe-refunds:' || v_payment.stripe_charge_id, 0));
  SELECT * INTO v_event FROM public.operator_stripe_refund_events WHERE event_id = p_event_id;
  IF FOUND THEN
    IF (v_event.stripe_charge_id, v_event.stripe_refund_id, v_event.event_type, v_event.livemode)
      IS DISTINCT FROM (v_payment.stripe_charge_id, p_trigger_refund_id, p_event_type, v_payment.livemode) THEN
      RAISE EXCEPTION 'Conflicting Stripe refund event identity';
    END IF;
    RETURN 'duplicate';
  END IF;

  SELECT * INTO v_head FROM public.operator_stripe_refund_payments WHERE stripe_charge_id = v_payment.stripe_charge_id;
  -- The expected revision is read before Stripe is queried. A concurrent commit invalidates
  -- the snapshot; Stripe must retry from a new read instead of overwriting with stale data.
  IF COALESCE(v_head.revision, 0) <> p_expected_revision THEN
    RAISE EXCEPTION 'Concurrent Stripe refund snapshot' USING ERRCODE = '40001';
  END IF;
  IF v_head.revision IS NOT NULL THEN
    IF (v_head.stripe_payment_intent_id, v_head.livemode, v_head.currency, v_head.captured_amount_cents,
        v_head.stripe_invoice_id, v_head.stripe_subscription_id, v_head.stripe_customer_id)
      IS DISTINCT FROM (v_payment.stripe_payment_intent_id, v_payment.livemode, v_payment.currency, v_payment.captured_amount_cents,
        v_payment.stripe_invoice_id, v_payment.stripe_subscription_id, v_payment.stripe_customer_id) THEN
      RAISE EXCEPTION 'Conflicting Stripe charge evidence';
    END IF;
    v_payment := v_head;
  ELSE
    -- These fields come from cockpit evidence, never from webhook metadata or RPC JSON.
    v_payment.setup_order_id := NULL;
    SELECT o.id, o.source_instance, o.organization_id
      INTO v_payment.setup_order_id, v_payment.source_instance, v_payment.organization_id
      FROM public.operator_setup_orders o WHERE o.payment_intent_id = v_payment.stripe_payment_intent_id
        AND o.status = 'paid' AND o.currency = v_payment.currency AND o.amount_total = v_payment.captured_amount_cents
        AND o.checkout_session_id ~ (CASE WHEN v_payment.livemode THEN '^cs_live_' ELSE '^cs_test_' END);
    IF FOUND THEN
      v_payment.payment_kind := 'setup';
    ELSIF v_payment.stripe_invoice_id IS NOT NULL AND v_payment.stripe_subscription_id IS NOT NULL
      AND v_payment.stripe_customer_id IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM public.operator_client_subscriptions s
        WHERE s.stripe_subscription_id = v_payment.stripe_subscription_id
          AND s.stripe_customer_id IS NOT NULL AND s.stripe_customer_id <> v_payment.stripe_customer_id) THEN
        RAISE EXCEPTION 'Conflicting Stripe subscription customer evidence';
      END IF;
      WITH owners AS (
        SELECT s.source_instance, s.organization_id FROM public.operator_client_subscriptions s
          WHERE s.stripe_subscription_id = v_payment.stripe_subscription_id AND s.billing_model = 'subscription'
        UNION
        SELECT e.source_instance, e.organization_id FROM public.operator_client_events e
          WHERE e.event_category = 'subscription' AND e.actor_email = 'stripe@webhook'
            AND e.metadata->>'subscription_id' = v_payment.stripe_subscription_id
        UNION
        SELECT c.source_instance, c.organization_id FROM public.operator_subscription_checkouts c
          WHERE c.checkout_session_id = p_checkout_session_id
            AND c.checkout_session_id ~ (CASE WHEN v_payment.livemode THEN '^cs_live_' ELSE '^cs_test_' END)
      ) SELECT count(*), min(source_instance), min(organization_id::TEXT)::UUID
          INTO v_candidates, v_payment.source_instance, v_payment.organization_id
        FROM owners WHERE organization_id <> '00000000-0000-0000-0000-000000000000'::UUID;
      IF v_candidates = 0 THEN RETURN 'unmatched'; END IF;
      IF v_candidates <> 1 THEN RAISE EXCEPTION 'Conflicting Stripe subscription ownership evidence'; END IF;
      v_payment.payment_kind := 'subscription';
    ELSE
      RETURN 'unmatched';
    END IF;
    INSERT INTO public.operator_stripe_refund_payments (
      stripe_charge_id, stripe_payment_intent_id, source_instance, organization_id,
      payment_kind, setup_order_id, stripe_invoice_id, stripe_subscription_id, stripe_customer_id,
      livemode, currency, captured_amount_cents
    ) VALUES (
      v_payment.stripe_charge_id, v_payment.stripe_payment_intent_id, v_payment.source_instance, v_payment.organization_id,
      v_payment.payment_kind, v_payment.setup_order_id, v_payment.stripe_invoice_id, v_payment.stripe_subscription_id,
      v_payment.stripe_customer_id, v_payment.livemode, v_payment.currency, v_payment.captured_amount_cents
    );
  END IF;

  INSERT INTO public.operator_stripe_refunds AS r (
    stripe_refund_id, stripe_charge_id, source_instance, organization_id, amount_cents, status, stripe_created_at, failure_reason
  ) SELECT s.stripe_refund_id, v_payment.stripe_charge_id, v_payment.source_instance, v_payment.organization_id,
      s.amount_cents, s.status, s.stripe_created_at, s.failure_reason
    FROM jsonb_to_recordset(p_refunds) AS s(stripe_refund_id TEXT, amount_cents BIGINT, status TEXT, stripe_created_at TIMESTAMPTZ, failure_reason TEXT)
  ON CONFLICT (stripe_refund_id) DO UPDATE SET status = excluded.status, failure_reason = excluded.failure_reason, updated_at = now()
    WHERE (r.stripe_charge_id, r.amount_cents, r.stripe_created_at) = (excluded.stripe_charge_id, excluded.amount_cents, excluded.stripe_created_at)
      AND (r.status, r.failure_reason) IS DISTINCT FROM (excluded.status, excluded.failure_reason);

  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_refunds) AS s(stripe_refund_id TEXT, amount_cents BIGINT, stripe_created_at TIMESTAMPTZ)
    JOIN public.operator_stripe_refunds r USING (stripe_refund_id)
    WHERE (r.stripe_charge_id, r.amount_cents, r.stripe_created_at)
      IS DISTINCT FROM (v_payment.stripe_charge_id, s.amount_cents, s.stripe_created_at)) THEN
    RAISE EXCEPTION 'Conflicting Stripe refund identity';
  END IF;
  SELECT count(*), COALESCE(sum(amount_cents) FILTER (WHERE status = 'succeeded'), 0), max(amount_cents),
    max(status) FILTER (WHERE stripe_refund_id = p_trigger_refund_id)
    INTO v_count, v_total, v_largest, v_observed_status
    FROM public.operator_stripe_refunds WHERE stripe_charge_id = v_payment.stripe_charge_id;
  IF v_count <> jsonb_array_length(p_refunds) OR v_largest > v_payment.captured_amount_cents
     OR v_total > v_payment.captured_amount_cents OR v_observed_status IS NULL THEN
    RAISE EXCEPTION 'Incomplete or invalid Stripe refund amounts';
  END IF;
  UPDATE public.operator_stripe_refund_payments SET refunded_amount_cents = v_total, revision = p_expected_revision + 1, updated_at = now()
    WHERE stripe_charge_id = v_payment.stripe_charge_id;
  INSERT INTO public.operator_stripe_refund_events (event_id, event_type, stripe_refund_id, stripe_charge_id,
    event_created_at, livemode, payload_digest, observed_status, refunded_amount_cents)
  VALUES (p_event_id, p_event_type, p_trigger_refund_id, v_payment.stripe_charge_id,
    p_event_created_at, v_payment.livemode, p_payload_digest, v_observed_status, v_total);
  RETURN 'recorded';
END;
$$;

REVOKE ALL ON FUNCTION public.apply_operator_stripe_refund_event(TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, BIGINT, JSONB, JSONB, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_operator_stripe_refund_event(TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, BIGINT, JSONB, JSONB, TEXT)
  TO service_role;
