BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.product_checkouts
  ADD CONSTRAINT product_checkouts_razorpay_metadata_check CHECK (
    payload->>'paymentProvider' IS DISTINCT FROM 'razorpay'
    OR (
      COALESCE(payload->>'paymentEnvironment' IN ('sandbox', 'production'), false)
      AND COALESCE(jsonb_typeof(payload->'gatewayAccountRef') = 'string', false)
      AND length(btrim(payload->>'gatewayAccountRef')) BETWEEN 1 AND 160
      AND (
        payload->>'gatewayOrderId' IS NULL
        OR (
          jsonb_typeof(payload->'gatewayOrderId') = 'string'
          AND length(btrim(payload->>'gatewayOrderId')) BETWEEN 1 AND 255
        )
      )
    )
  ) NOT VALID;

CREATE TABLE public.checkout_gateway_payments (
  id uuid PRIMARY KEY,
  checkout_id varchar(20) NOT NULL REFERENCES public.product_checkouts(id),
  provider text NOT NULL CHECK (provider = 'razorpay'),
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  account_ref text NOT NULL CHECK (length(btrim(account_ref)) BETWEEN 1 AND 160),
  gateway_payment_id text NOT NULL CHECK (length(btrim(gateway_payment_id)) BETWEEN 1 AND 255),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL CHECK (status IN ('authorized', 'captured', 'failed')),
  verified_at timestamptz NOT NULL,
  review_code text CHECK (review_code IN ('amount_mismatch', 'currency_mismatch', 'account_mismatch', 'environment_mismatch', 'additional_capture')),
  is_fulfillment_payment boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (currency = 'INR' OR review_code IS NOT DISTINCT FROM 'currency_mismatch'),
  CHECK (NOT is_fulfillment_payment OR (status = 'captured' AND review_code IS NULL AND currency = 'INR')),
  UNIQUE (provider, environment, account_ref, gateway_payment_id)
);

CREATE INDEX checkout_gateway_payments_checkout_idx
  ON public.checkout_gateway_payments (checkout_id);
CREATE UNIQUE INDEX checkout_gateway_payments_one_winner_idx
  ON public.checkout_gateway_payments (checkout_id) WHERE is_fulfillment_payment;

CREATE TABLE public.payment_webhook_events (
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (provider = 'razorpay'),
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  account_ref text NOT NULL CHECK (length(btrim(account_ref)) BETWEEN 1 AND 160),
  gateway_event_id text NOT NULL CHECK (length(btrim(gateway_event_id)) BETWEEN 1 AND 255),
  event_type text NOT NULL CHECK (length(btrim(event_type)) BETWEEN 1 AND 100),
  gateway_order_id text CHECK (length(btrim(gateway_order_id)) BETWEEN 1 AND 255),
  gateway_payment_id text CHECK (length(btrim(gateway_payment_id)) BETWEEN 1 AND 255),
  payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
  signature_verified_at timestamptz NOT NULL,
  digest_conflict_at timestamptz,
  processing_status text NOT NULL DEFAULT 'received'
    CHECK (processing_status IN ('received', 'processing', 'retryable', 'processed', 'ignored', 'review')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  error_code varchar(100) CHECK (error_code ~ '^[a-z0-9_]+$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, environment, account_ref, gateway_event_id),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK ((processing_status = 'processing') = (lease_token IS NOT NULL)),
  CHECK ((processing_status IN ('processed', 'ignored')) = (processed_at IS NOT NULL))
);

CREATE INDEX payment_webhook_events_due_idx
  ON public.payment_webhook_events (next_attempt_at, id)
  WHERE processing_status IN ('received', 'retryable');
CREATE INDEX payment_webhook_events_expired_lease_idx
  ON public.payment_webhook_events (lease_until, id)
  WHERE processing_status = 'processing';

COMMIT;
