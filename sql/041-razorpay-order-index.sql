-- Execute with autocommit and stop on the first error.
SET lock_timeout = '3s';
CREATE UNIQUE INDEX CONCURRENTLY product_checkouts_razorpay_order_uidx
  ON public.product_checkouts (
    (payload->>'paymentEnvironment'),
    (payload->>'gatewayAccountRef'),
    (payload->>'gatewayOrderId')
  )
  WHERE payload->>'paymentProvider' = 'razorpay'
    AND payload->>'gatewayOrderId' IS NOT NULL;

ALTER TABLE public.product_checkouts
  VALIDATE CONSTRAINT product_checkouts_razorpay_metadata_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = 'public.product_checkouts_razorpay_order_uidx'::regclass
      AND indrelid = 'public.product_checkouts'::regclass
      AND indisvalid AND indisready AND indisunique
  ) THEN
    RAISE EXCEPTION 'Razorpay order index is not ready';
  END IF;
END $$;
RESET lock_timeout;
