import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';
import { isOrderId, isPaymentId } from './client.js';

const paymentEvents = new Set(['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid']);

export function webhookScope() {
  const environment = env.RAZORPAY_ENVIRONMENT;
  const prefix = environment === 'sandbox' ? 'rzp_test_' : 'rzp_live_';
  if (!env.RAZORPAY_WEBHOOK_SECRET || !/^acc_[a-zA-Z0-9]+$/.test(env.RAZORPAY_WEBHOOK_ACCOUNT_ID) ||
      !env.RAZORPAY_ACCOUNT_REF || !env.RAZORPAY_KEY_ID.startsWith(prefix) || !env.RAZORPAY_KEY_SECRET)
    return null;
  return { environment, account: env.RAZORPAY_ACCOUNT_REF };
}

export async function razorpayWebhook(req, res) {
  const scope = webhookScope();
  if (!scope) throw new HttpError(503, 'Razorpay webhook is not configured.');
  const signature = req.get('x-razorpay-signature');
  if (!Buffer.isBuffer(req.body) || !/^[a-f0-9]{64}$/i.test(signature ?? ''))
    throw new HttpError(401, 'Invalid Razorpay webhook signature.');
  const expected = createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(req.body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex')))
    throw new HttpError(401, 'Invalid Razorpay webhook signature.');

  let event;
  try { event = JSON.parse(req.body.toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid Razorpay webhook body.'); }
  if (event?.account_id !== env.RAZORPAY_WEBHOOK_ACCOUNT_ID)
    throw new HttpError(403, 'Razorpay webhook account mismatch.');
  const eventId = req.get('x-razorpay-event-id');
  if (!/^[a-zA-Z0-9_-]{1,255}$/.test(eventId ?? '') ||
      typeof event.event !== 'string' || !/^[a-z0-9_.]{1,100}$/.test(event.event))
    throw new HttpError(400, 'Invalid Razorpay event identity.');
  const payment = event.payload?.payment?.entity;
  const orderId = payment?.order_id ?? event.payload?.order?.entity?.id;
  const ignored = !paymentEvents.has(event.event);
  const digest = createHash('sha256').update(req.body).digest('hex');
  try {
    await sequelize.query(
      `INSERT INTO payment_webhook_events AS inbox
         (id,provider,environment,account_ref,gateway_event_id,event_type,gateway_order_id,
          gateway_payment_id,payload_digest,signature_verified_at,processing_status,processed_at)
       VALUES (:id,'razorpay',:environment,:account,:eventId,:eventType,:orderId,:paymentId,
               decode(:digest,'hex'),now(),:status,CASE WHEN :status = 'ignored' THEN now() END)
       ON CONFLICT (provider,environment,account_ref,gateway_event_id) DO UPDATE
         SET digest_conflict_at=COALESCE(inbox.digest_conflict_at,now()),
             processing_status='review', processed_at=NULL, lease_token=NULL, lease_until=NULL,
             error_code='digest_conflict'
         WHERE inbox.payload_digest<>EXCLUDED.payload_digest`,
      { replacements: { ...scope, id: randomUUID(), eventId, eventType: event.event,
        orderId: isOrderId(orderId) ? orderId : null, paymentId: isPaymentId(payment?.id) ? payment.id : null,
        digest, status: ignored ? 'ignored' : 'received' }, type: QueryTypes.INSERT, logging: false },
    );
  } catch {
    throw new HttpError(503, 'Razorpay webhook persistence is temporarily unavailable.');
  }
  res.json({ received: true });
}
