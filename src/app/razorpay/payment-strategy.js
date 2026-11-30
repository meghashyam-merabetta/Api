import { createHmac, timingSafeEqual } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';
import {
  accountFor, createOrder, fetchOrder, fetchOrderPayments, fetchPayment,
  isOrderId, isPaymentId, validateOrder, validatePayment,
} from './client.js';

// Only SDK results validated by this module can reach verifyPayment.
const verifiedEvidence = new WeakMap();
const binding = (row) => JSON.stringify([
  row.id, String(row.amount_paise), row.currency, row.payload.paymentProvider,
  row.payload.paymentEnvironment, row.payload.gatewayAccountRef, row.payload.gatewayOrderId,
]);

function verifyConfirmation(confirmation, orderId, secret) {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = confirmation;
  if (razorpay_order_id !== orderId || !isPaymentId(razorpay_payment_id) ||
      typeof razorpay_signature !== 'string' || !/^[a-f0-9]{64}$/i.test(razorpay_signature)) {
    throw new HttpError(422, 'Invalid Razorpay payment confirmation.');
  }
  const expected = createHmac('sha256', secret).update(`${orderId}|${razorpay_payment_id}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(razorpay_signature, 'hex')))
    throw new HttpError(422, 'Invalid Razorpay payment confirmation.');
  return razorpay_payment_id;
}

async function createPayment({ checkout }) {
  if (!env.RAZORPAY_ENABLED) throw new HttpError(503, 'Razorpay creation is disabled.');
  const account = accountFor(checkout);
  const { id, currency } = checkout;
  const amount = Number(checkout.amount_paise);
  if (!/^MB(?:[0-9]{11}|[a-f0-9]{18})$/.test(id) || !Number.isSafeInteger(amount) || amount <= 0 || currency !== 'INR')
    throw new HttpError(422, 'Invalid Razorpay checkout.');

  const scope = `id=:id AND amount_paise=:amount AND currency=:currency
    AND payload->>'paymentProvider'='razorpay' AND payload->>'paymentEnvironment'=:environment
    AND payload->>'gatewayAccountRef'=:accountRef AND payload->>'gatewayOrderId' IS NULL
    AND payment_status IN ('NEW','PENDING')`;
  const replacements = { id, amount, currency, environment: checkout.payload.paymentEnvironment, accountRef: checkout.payload.gatewayAccountRef };
  // Commit the uncertainty marker before sending the remote request. Only an
  // explicit recovery operation can reopen a checkout with no stored order ID.
  const [claim] = await sequelize.query(
    `UPDATE product_checkouts SET session_state='unknown',last_error='Razorpay order creation unconfirmed',updated_at=now()
      WHERE ${scope} AND session_state='created' RETURNING id`,
    { replacements, type: QueryTypes.SELECT, logging: false },
  );
  if (!claim) throw new HttpError(409, 'Razorpay order creation is unavailable for this checkout.');

  const order = validateOrder(await createOrder(account, { amount, currency, receipt: id, partial_payment: false }), checkout);
  const [saved] = await sequelize.query(
    `UPDATE product_checkouts SET payload=jsonb_set(payload,'{gatewayOrderId}',to_jsonb(CAST(:orderId AS text))),
      session_state='ready',last_error=NULL,updated_at=now()
      WHERE ${scope} AND session_state='unknown' RETURNING id`,
    { replacements: { ...replacements, orderId: order.id }, type: QueryTypes.SELECT, logging: false },
  );
  if (!saved) throw new HttpError(409, 'Razorpay order could not be attached to the checkout.');
  return { key: account.key_id, order_id: order.id, amount, currency };
}

async function getPaymentStatus({ checkout, confirmation }) {
  const account = accountFor(checkout);
  const orderId = checkout.payload.gatewayOrderId;
  if (!isOrderId(orderId)) throw new HttpError(409, 'Razorpay order creation has not been confirmed.');
  const paymentId = confirmation === undefined ? null : verifyConfirmation(confirmation ?? {}, orderId, account.key_secret);
  const expectedBinding = binding(checkout);
  const order = validateOrder(await fetchOrder(account, orderId), checkout, orderId);
  let payments;
  if (paymentId) {
    payments = [validatePayment(await fetchPayment(account, paymentId), checkout, paymentId)];
  } else {
    const collection = await fetchOrderPayments(account, orderId);
    if (collection?.entity !== 'collection' || !Array.isArray(collection.items))
      throw new HttpError(502, 'Invalid Razorpay payment collection.');
    payments = collection.items.map((payment) => validatePayment(payment, checkout));
  }
  if (expectedBinding !== binding(checkout))
    throw new HttpError(409, 'Razorpay checkout changed during verification.');
  const evidence = Object.freeze({ orderId: order.id, payments: Object.freeze(payments) });
  verifiedEvidence.set(evidence, expectedBinding);
  return evidence;
}

function verifyPayment({ checkout }, evidence) {
  accountFor(checkout);
  if (verifiedEvidence.get(evidence) !== binding(checkout))
    throw new HttpError(422, 'Razorpay payment evidence does not match the checkout.');
  const transactionId = evidence.payments.find((payment) => payment.status === 'captured')?.id ?? null;
  return { status: transactionId ? 'CHARGED' : 'PENDING', transactionId, pendingPaymentUrl: null };
}

export const razorpayPaymentStrategy = Object.freeze({
  createPayment,
  getPaymentStatus,
  verifyPayment,
  async reconcilePayment(context) {
    const evidence = await getPaymentStatus(context);
    return { evidence, ...verifyPayment(context, evidence) };
  },
});
