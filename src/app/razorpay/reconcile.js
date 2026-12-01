import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { razorpayPaymentStrategy } from './payment-strategy.js';
import { settleRazorpay } from './settle.js';
import { webhookScope } from './webhook.js';

export async function processRazorpayWebhook() {
  const scope = webhookScope();
  if (!scope) return;
  const token = randomUUID();
  const [event] = await sequelize.query(
    `WITH candidate AS (
       SELECT id FROM payment_webhook_events WHERE provider='razorpay'
         AND environment=:environment AND account_ref=:account AND digest_conflict_at IS NULL
         AND ((processing_status IN ('received','retryable') AND next_attempt_at<=now())
              OR (processing_status='processing' AND lease_until<=now()))
       ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE payment_webhook_events AS inbox SET processing_status='processing',
       lease_token=:token, lease_until=now()+interval '90 seconds', attempt_count=attempt_count+1
     FROM candidate WHERE inbox.id=candidate.id RETURNING inbox.*`,
    { replacements: { ...scope, token }, type: QueryTypes.SELECT, logging: false },
  );
  if (!event) return;

  let errorCode = null;
  try {
    const [checkout] = await sequelize.query(
      `SELECT * FROM product_checkouts WHERE payload->>'paymentProvider'='razorpay'
        AND payload->>'paymentEnvironment'=:environment AND payload->>'gatewayAccountRef'=:account
        AND payload->>'gatewayOrderId'=:orderId`,
      { replacements: { ...scope, orderId: event.gateway_order_id }, type: QueryTypes.SELECT, logging: false },
    );
    if (!checkout) errorCode = 'checkout_unmatched';
    else {
      const evidence = await razorpayPaymentStrategy.getPaymentStatus({ checkout });
      if (event.gateway_payment_id && !evidence.payments.some(({ id }) => id === event.gateway_payment_id))
        errorCode = 'payment_unmatched';
      else await settleRazorpay(checkout, evidence, { id: event.id, token });
    }
  } catch (error) {
    errorCode = error.paymentReviewCode ?? 'verification_deferred';
  }
  const status = !errorCode ? 'processed'
    : event.attempt_count >= 10 || errorCode.endsWith('_mismatch') ? 'review' : 'retryable';
  // If this write fails or the worker crashes after settlement, the next worker
  // replays the same event after expiry. The checkout/payment writes are idempotent.
  await sequelize.query(
    `UPDATE payment_webhook_events SET processing_status=:status, error_code=:errorCode,
       processed_at=CASE WHEN :status = 'processed' THEN now() END,
       next_attempt_at=now()+make_interval(secs => :delay),
       lease_token=NULL, lease_until=NULL
     WHERE id=:id AND lease_token=:token AND lease_until>clock_timestamp()
       AND processing_status='processing'`,
    { replacements: { id: event.id, token, status, errorCode, delay: Math.min(3600, 15 * 2 ** event.attempt_count) },
      logging: false },
  );
}
