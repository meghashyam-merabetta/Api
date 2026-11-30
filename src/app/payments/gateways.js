import { hdfcPaymentStrategy } from '../hdfc/payment-strategy.js';
import { razorpayPaymentStrategy } from '../razorpay/payment-strategy.js';
import { env } from '../../config/env.js';

const strategies = new Map([['hdfc', hdfcPaymentStrategy], ['razorpay', razorpayPaymentStrategy]]);

// configuredProvider comes from server rollout configuration, never request data.
export function checkoutPaymentProvider(checkout, configuredProvider = 'hdfc') {
  if (checkout?.payment_status === 'COD' || checkout?.payload?.paymentMethod === 'cod') return null;
  const provider = checkout ? checkout.payload?.paymentProvider ?? 'hdfc' : configuredProvider;
  resolvePaymentGateway(provider);
  if (!checkout && provider === 'razorpay' && !env.RAZORPAY_ENABLED)
    throw new Error('Razorpay creation is disabled');
  return provider;
}

export function resolvePaymentGateway(provider) {
  const strategy = strategies.get(provider);
  if (!strategy) throw new Error('Unsupported payment provider');
  return strategy;
}

export function newCheckoutPaymentProvider(req) {
  if (req.validated.paymentMethod === 'cod') return null;
  const origin = req.get('origin');
  // Match the existing customer-auth cookie branch and require an authenticated
  // session and the explicitly configured website origin.
  const website = req.auth?.realm === 'app' && req.auth.sessionId &&
    req.get('authorization') === undefined && req.get('x-app-client') !== 'native' &&
    req.cookies?.customer_auth && env.PAYMENT_WEB_ORIGIN &&
    origin === env.PAYMENT_WEB_ORIGIN && env.ALLOWED_ORIGINS.includes(origin);
  if (env.RAZORPAY_ENABLED && website && env.PAYMENT_WEB_PROVIDER === 'razorpay') return 'razorpay';
  return env.PAYMENT_DEFAULT_PROVIDER;
}
