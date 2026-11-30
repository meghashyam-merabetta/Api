import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { settleVerifiedPayment } from '../payments/settlement.js';
import { razorpayPaymentStrategy } from './payment-strategy.js';

export async function settleRazorpay(checkout, evidence, lease) {
  return settleVerifiedPayment(checkout.id, async (locked, transaction) => {
    razorpayPaymentStrategy.verifyPayment({ checkout: locked }, evidence);
    if (lease) {
      const [active] = await sequelize.query(
        `SELECT id FROM payment_webhook_events
         WHERE id=:id AND lease_token=:token AND lease_until>clock_timestamp()
           AND processing_status='processing' AND digest_conflict_at IS NULL FOR UPDATE`,
        { replacements: lease, type: QueryTypes.SELECT, transaction, logging: false },
      );
      if (!active) throw new HttpError(409, 'Webhook claim is no longer active.');
    }
    const scope = {
      checkoutId: locked.id, amount: locked.amount_paise, currency: locked.currency,
      environment: locked.payload.paymentEnvironment, account: locked.payload.gatewayAccountRef,
    };
    let winner = null;
    for (const payment of evidence.payments) {
      if (payment.status === 'created' || payment.status === 'refunded') continue;
      const [saved] = await sequelize.query(
        `INSERT INTO checkout_gateway_payments AS p
           (id,checkout_id,provider,environment,account_ref,gateway_payment_id,amount_paise,currency,status,verified_at)
         VALUES (:id,:checkoutId,'razorpay',:environment,:account,:paymentId,:amount,:currency,:status,now())
         ON CONFLICT (provider,environment,account_ref,gateway_payment_id) DO UPDATE
           SET status=CASE WHEN p.status='captured' THEN p.status ELSE EXCLUDED.status END,
               verified_at=now(), updated_at=now()
           WHERE p.checkout_id=EXCLUDED.checkout_id AND p.amount_paise=EXCLUDED.amount_paise
             AND p.currency=EXCLUDED.currency
         RETURNING id, status, review_code, is_fulfillment_payment`,
        { replacements: { ...scope, id: randomUUID(), paymentId: payment.id, status: payment.status },
          type: QueryTypes.SELECT, transaction, logging: false },
      );
      if (!saved) throw new HttpError(409, 'Razorpay payment identity conflicts with an existing record.');
      // A stale observation cannot select a winner or undo a prior capture.
      if (payment.status !== 'captured' || saved.review_code || saved.is_fulfillment_payment) continue;
      const additional = locked.payment_status === 'CHARGED' || winner !== null;
      await sequelize.query(
        `UPDATE checkout_gateway_payments SET is_fulfillment_payment=:winning,
           review_code=:review, updated_at=now() WHERE id=:id`,
        { replacements: { id: saved.id, winning: !additional, review: additional ? 'additional_capture' : null },
          transaction, logging: false },
      );
      if (!additional) winner = payment.id;
    }
    return { status: winner ? 'CHARGED' : 'PENDING', transactionId: winner, pendingPaymentUrl: null };
  });
}
