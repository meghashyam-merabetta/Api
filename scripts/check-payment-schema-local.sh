#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C
bin="$(pg_config --bindir)"
tmp="$(mktemp -d /tmp/mbpay.XXXXXX)"
trap '"$bin/pg_ctl" -D "$tmp/data" -m immediate stop >/dev/null 2>&1 || true; rm -r "$tmp"' EXIT
"$bin/initdb" -D "$tmp/data" -A trust --no-locale -U postgres >/dev/null
"$bin/pg_ctl" -D "$tmp/data" -l "$tmp/server.log" -o "-c listen_addresses='' -k $tmp" -w start >/dev/null
db=("$bin/psql" -X -v ON_ERROR_STOP=1 -d "host=$tmp port=5432 dbname=postgres user=postgres")

# Pull the actual checkout column definitions from the checked-in schema.
awk '/^CREATE TABLE "product_checkouts" \(/ { copy=1 } copy { print } copy && /^\);/ { exit }' test-support/team-schema.sql | "${db[@]}"
"${db[@]}" -c 'ALTER TABLE product_checkouts ADD PRIMARY KEY (id)'
apply() {
  "${db[@]}" -f sql/041-razorpay-payment-persistence.sql -f sql/041-razorpay-order-index.sql
}
apply
# Rehearse an empty rollback and reapply before inserting payment data.
"${db[@]}" -c 'DROP INDEX CONCURRENTLY public.product_checkouts_razorpay_order_uidx'
"${db[@]}" -c 'BEGIN; DROP TABLE payment_webhook_events, checkout_gateway_payments; ALTER TABLE product_checkouts DROP CONSTRAINT product_checkouts_razorpay_metadata_check; COMMIT;'
apply
"${db[@]}" <<'SQL'
CREATE FUNCTION pg_temp.checkout(key text, meta jsonb, status text DEFAULT 'NEW')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO product_checkouts(id,customer_id,request_key,fingerprint,amount_paise,payload,payment_status)
  VALUES (key,'00000000-0000-0000-0000-000000000001',key,key,100,meta,status)
$$;
SELECT pg_temp.checkout('hdfc', '{"gatewayAuthMode":"jwt","paymentEnvironment":"sandbox"}');
SELECT pg_temp.checkout('cod', '{"paymentMethod":"cod"}', 'COD');
DO $$
DECLARE
  base jsonb := '{"paymentProvider":"razorpay","paymentEnvironment":"sandbox","gatewayAccountRef":"acct","gatewayOrderId":"order_1"}';
  bad jsonb;
BEGIN
  PERFORM pg_temp.checkout('pending', base - 'gatewayOrderId');
  PERFORM pg_temp.checkout('test', base);
  PERFORM pg_temp.checkout('live', base || '{"paymentEnvironment":"production"}');
  PERFORM pg_temp.checkout('other', base || '{"gatewayAccountRef":"other"}');
  FOREACH bad IN ARRAY ARRAY[
    base - 'paymentEnvironment', base - 'gatewayAccountRef',
    base || '{"paymentEnvironment":"test"}', base || '{"gatewayAccountRef":42}',
    base || '{"gatewayAccountRef":" "}', base || '{"gatewayOrderId":[]}',
    base || '{"gatewayOrderId":" "}'
  ] LOOP
    BEGIN
      PERFORM pg_temp.checkout('invalid', bad);
      RAISE EXCEPTION 'invalid metadata accepted: %', bad;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM pg_temp.checkout('duplicate', base);
    RAISE EXCEPTION 'duplicate gateway order accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;

INSERT INTO checkout_gateway_payments
  (id,checkout_id,provider,environment,account_ref,gateway_payment_id,amount_paise,currency,status,verified_at)
VALUES
  ('00000000-0000-0000-0000-000000000001','test','razorpay','sandbox','acct','pay_1',100,'INR','captured',now()),
  ('00000000-0000-0000-0000-000000000002','test','razorpay','sandbox','acct','pay_2',100,'INR','captured',now()),
  ('00000000-0000-0000-0000-000000000003','live','razorpay','production','acct','pay_1',100,'INR','captured',now());
INSERT INTO payment_webhook_events
  (id,provider,environment,account_ref,gateway_event_id,event_type,payload_digest,signature_verified_at)
VALUES ('00000000-0000-0000-0000-000000000001','razorpay','sandbox','acct','evt_1','payment.captured',decode(repeat('aa',32),'hex'),now());
DO $$
BEGIN
  BEGIN
    UPDATE checkout_gateway_payments SET gateway_payment_id='pay_1' WHERE gateway_payment_id='pay_2';
    RAISE EXCEPTION 'duplicate payment accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE checkout_gateway_payments SET review_code='amount_mismatch', is_fulfillment_payment=true WHERE gateway_payment_id='pay_2';
    RAISE EXCEPTION 'review payment accepted as winner';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO payment_webhook_events
    SELECT '00000000-0000-0000-0000-000000000002', provider, environment, account_ref, gateway_event_id,
      event_type, gateway_order_id, gateway_payment_id, payload_digest, signature_verified_at, digest_conflict_at,
      processing_status, attempt_count, next_attempt_at, lease_token, lease_until, error_code, received_at, processed_at
    FROM payment_webhook_events;
    RAISE EXCEPTION 'duplicate event accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE payment_webhook_events SET processing_status='processing';
    RAISE EXCEPTION 'processing without lease accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE payment_webhook_events SET processing_status='processing',
    lease_token='00000000-0000-0000-0000-000000000003', lease_until=now()-interval '1 second';
  UPDATE payment_webhook_events SET processing_status='retryable', lease_token=NULL, lease_until=NULL,
    digest_conflict_at=now()
    WHERE processing_status='processing' AND lease_until < now();
  IF NOT FOUND OR NOT EXISTS (SELECT FROM payment_webhook_events
    WHERE processing_status='retryable' AND payload_digest=decode(repeat('aa',32),'hex')) THEN
    RAISE EXCEPTION 'lease recovery or digest preservation failed';
  END IF;
END $$;
BEGIN;
UPDATE checkout_gateway_payments SET is_fulfillment_payment=true WHERE gateway_payment_id='pay_2';
ROLLBACK;
SQL

# Independent connections race for the same checkout's winner.
claim() {
  "${db[@]}" -c "BEGIN; UPDATE checkout_gateway_payments SET is_fulfillment_payment=true WHERE checkout_id='test' AND gateway_payment_id='$1'; SELECT pg_sleep(1); COMMIT;"
}
claim pay_1 >"$tmp/first" 2>&1 &
first=$!
claim pay_2 >"$tmp/second" 2>&1 &
second=$!
success=0
if wait "$first"; then success=$((success + 1)); fi
if wait "$second"; then success=$((success + 1)); fi
test "$success" -eq 1
rg -q 'checkout_gateway_payments_one_winner_idx' "$tmp/first" "$tmp/second"
test "$("${db[@]}" -Atc "SELECT count(*) FROM checkout_gateway_payments WHERE checkout_id='test' AND is_fulfillment_payment")" -eq 1
echo "Disposable PostgreSQL payment schema checks passed."

if [[ "${1:-}" == "--application" ]]; then
  NODE_ENV=test DB_HOST="$tmp" DB_PORT=5432 DB_NAME=postgres DB_USER=postgres DB_PASSWORD=local-only DB_SSL=false \
    node --import ./test-support/env.js scripts/check-razorpay-settlement-local.js
fi
