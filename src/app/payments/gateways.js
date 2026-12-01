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
