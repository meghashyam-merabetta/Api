import Razorpay from 'razorpay';
import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';

export const razorpaySdk = {
  create: (credentials) => new Razorpay(credentials),
};

export const isOrderId = (id) => typeof id === 'string' && /^order_[a-zA-Z0-9]+$/.test(id) && id.length <= 255;
export const isPaymentId = (id) => typeof id === 'string' && /^pay_[a-zA-Z0-9]+$/.test(id) && id.length <= 255;

export function accountFor(checkout) {
  const { paymentProvider, paymentEnvironment, gatewayAccountRef } = checkout.payload ?? {};
  const prefix = paymentEnvironment === 'sandbox' ? 'rzp_test_' : 'rzp_live_';
  if (
    paymentProvider !== 'razorpay' ||
    paymentEnvironment !== env.RAZORPAY_ENVIRONMENT ||
    !gatewayAccountRef || gatewayAccountRef !== env.RAZORPAY_ACCOUNT_REF ||
    !env.RAZORPAY_KEY_ID.startsWith(prefix) || !env.RAZORPAY_KEY_SECRET
  ) throw new HttpError(503, 'Razorpay checkout account is unavailable.');
  return { key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET };
}

async function request(account, operation) {
  let timer;
  try {
    const sdk = razorpaySdk.create(account);
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Gateway deadline')), 10000).unref();
    });
    return await Promise.race([operation(sdk), deadline]);
  } catch {
    throw new HttpError(502, 'Razorpay request could not be confirmed. Check payment status before retrying.');
  } finally {
    clearTimeout(timer);
  }
}

export function validateOrder(order, checkout, expectedId) {
  if (
    !isOrderId(order?.id) || (expectedId && order.id !== expectedId) ||
    order.entity !== 'order' || order.receipt !== checkout.id ||
    order.amount !== Number(checkout.amount_paise) || order.currency !== checkout.currency ||
    !['created', 'attempted', 'paid'].includes(order.status)
  ) throw new HttpError(502, 'Razorpay order does not match the checkout.');
  return order;
}

export function validatePayment(payment, checkout, expectedId) {
  if (
    !isPaymentId(payment?.id) || (expectedId && payment.id !== expectedId) ||
    payment.entity !== 'payment' || payment.order_id !== checkout.payload.gatewayOrderId ||
    !['created', 'authorized', 'captured', 'refunded', 'failed'].includes(payment.status) ||
    typeof payment.captured !== 'boolean' || (payment.status === 'captured' && !payment.captured)
  ) throw new HttpError(502, 'Razorpay payment does not match the checkout.');
  if (payment.amount !== Number(checkout.amount_paise) || payment.currency !== checkout.currency) {
    const error = new HttpError(502, 'Razorpay payment does not match the checkout.');
    error.paymentReviewCode = payment.currency !== checkout.currency ? 'currency_mismatch' : 'amount_mismatch';
    throw error;
  }
  return Object.freeze({ id: payment.id, status: payment.status });
}

export const createOrder = (account, body) => request(account, (sdk) => sdk.orders.create(body));
export const fetchOrder = (account, id) => request(account, (sdk) => sdk.orders.fetch(id));
export const fetchPayment = (account, id) => request(account, (sdk) => sdk.payments.fetch(id));
export const fetchOrderPayments = (account, id) => request(account, (sdk) => sdk.orders.fetchPayments(id));
