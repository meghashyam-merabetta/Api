import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';
import { paise } from '../payments/amount.js';
import { gatewayRequest } from './client.js';

export function verifiedStatus(row, data) {
  if (
    data.order_id !== row.id ||
    data.merchant_id !== env.HDFC_MERCHANT_ID ||
    data.currency !== 'INR' ||
    paise(data.amount) !== Number(row.amount_paise)
  )
    throw new HttpError(
      502,
      'Payment details could not be verified. Please contact support.',
    );
  // Gateway environment, not Node runtime mode, separates UAT from live payments.
  if (data.status === 'CHARGED' && !isLivePayment(row, data) && !isSandboxPayment(row, data))
    throw new HttpError(502, 'Payment success could not be verified. Please check the order status again.');
  return data.status === 'CHARGED'
    ? 'CHARGED'
    : ['AUTHENTICATION_FAILED', 'AUTHORIZATION_FAILED', 'JUSPAY_DECLINED'].includes(
          data.status,
        )
      ? 'FAILED'
      : 'PENDING';
}
export function isSandboxPayment(row, data) {
  if (
    env.HDFC_ENVIRONMENT !== 'sandbox' ||
    row.payload?.paymentEnvironment !== 'sandbox' ||
    typeof data.txn_id !== 'string' ||
    !data.txn_id.trim()
  )
    return false;
  try {
    if (!row.payment_url && row.payment_status === 'CHARGED') return true;
    const url = new URL(row.payment_url);
    return (
      url.origin === 'https://smartgateway.hdfcuat.bank.in' &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}
export function isLivePayment(row, data) {
  const gateway = String(data.txn_detail?.gateway || data.gateway || '')
    .trim()
    .toUpperCase();
  const test = (value) =>
    value === true || value === 'true' || value === 1 || value === '1';
  return (
    env.HDFC_ENVIRONMENT === 'production' &&
    row.payload?.paymentEnvironment !== 'sandbox' &&
    !String(row.payment_url || '').includes('hdfcuat.') &&
    !!gateway &&
    !['DUMMY', 'TEST', 'SANDBOX'].includes(gateway) &&
    String(data.gateway_id) !== '100' &&
    String(data.txn_detail?.gateway_id) !== '100' &&
    !test(data.test_mode) &&
    !test(data.txn_detail?.test_mode) &&
    typeof data.txn_id === 'string' &&
    !!data.txn_id.trim()
  );
}

export const hdfcPaymentStrategy = Object.freeze({
  createPayment({ checkout: row, customer }) {
    return gatewayRequest('/session', customer.id, {
      order_id: row.id,
      amount: (Number(row.amount_paise) / 100).toFixed(2),
      customer_id: customer.id,
      customer_email: customer.email,
      customer_phone: customer.phone,
      payment_page_client_id: env.HDFC_CLIENT_ID,
      action: 'paymentPage',
      currency: 'INR',
      return_url: row.payload.paymentReturnUrl || env.HDFC_RETURN_URL,
      description: 'Merabetta product order',
      first_name: customer.firstName || '',
      last_name: customer.lastName || '',
    }, row.payload.gatewayAuthMode || 'jwt');
  },
  getPaymentStatus({ checkout: row }) {
    return gatewayRequest('/orders/' + row.id, row.customer_id, undefined, row.payload?.gatewayAuthMode || 'jwt');
  },
  verifyPayment({ checkout }, evidence) {
    return verifiedStatus(checkout, evidence);
  },
  async reconcilePayment(context) {
    const evidence = await hdfcPaymentStrategy.getPaymentStatus(context);
    return { evidence, status: hdfcPaymentStrategy.verifyPayment(context, evidence) };
  },
});
