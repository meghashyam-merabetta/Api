import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { env } from '../src/config/env.js';
import { sequelize } from '../src/config/database.js';
import { orderView, createOrder } from '../src/app/orders/orders.controller.js';
import { checkoutPaymentProvider, newCheckoutPaymentProvider, resolvePaymentGateway } from '../src/app/payments/gateways.js';
import { razorpaySdk } from '../src/app/razorpay/client.js';

const strategy = resolvePaymentGateway('razorpay');

test('website rollout requires an authenticated cookie session and the configured allowed origin', (t) => {
  const original = { ...env };
  t.after(() => Object.assign(env, original));
  const origin = 'https://website.example.test';
  Object.assign(env, {
    PAYMENT_DEFAULT_PROVIDER: 'hdfc', PAYMENT_WEB_PROVIDER: 'razorpay',
    PAYMENT_WEB_ORIGIN: origin, ALLOWED_ORIGINS: [origin, 'https://other.example.test'],
    RAZORPAY_ENABLED: true,
  });
  const select = (headers = {}, overrides = {}) => newCheckoutPaymentProvider({
    get: (name) => ({ origin, ...headers })[name],
    auth: { realm: 'app', sessionId: 'fixture-session' },
    cookies: { customer_auth: 'fixture-cookie' },
    validated: { paymentMethod: 'online' },
    ...overrides,
  });
  assert.equal(select(), 'razorpay');
  assert.equal(select({ 'x-app-client': 'native' }), 'hdfc');
  assert.equal(select({ authorization: 'Bearer fixture', 'x-app-client': 'web' }), 'hdfc');
  assert.equal(select({ 'x-app-client': 'web' }, { auth: undefined }), 'hdfc');
  assert.equal(select({}, { cookies: {} }), 'hdfc');
  assert.equal(select({ origin: 'https://other.example.test' }), 'hdfc');
  assert.equal(select({ origin: undefined }), 'hdfc');
  assert.equal(select({}, { validated: { paymentMethod: 'cod' } }), null);
  assert.equal(checkoutPaymentProvider({ payload: { paymentProvider: 'hdfc' } }, select()), 'hdfc');
  env.RAZORPAY_ENABLED = false;
  assert.equal(select(), 'hdfc');
  assert.equal(checkoutPaymentProvider({ payload: { paymentProvider: 'razorpay' } }, select()), 'razorpay');
});
const secret = 'mock-signing-key';
const id = 'MB1234567890abcdef12';
const order = { id: 'order_fixture', entity: 'order', receipt: id, amount: 12500, currency: 'INR', status: 'attempted' };
const captured = { id: 'pay_fixture', entity: 'payment', order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured', captured: true };
const confirmation = {
  razorpay_order_id: order.id,
  razorpay_payment_id: captured.id,
  razorpay_signature: createHmac('sha256', secret).update(`${order.id}|${captured.id}`).digest('hex'),
};

function fixture(t) {
  const original = { ...env };
  t.after(() => Object.assign(env, original));
  Object.assign(env, {
    RAZORPAY_ENABLED: true, RAZORPAY_ACCOUNT_REF: 'fixture', RAZORPAY_ENVIRONMENT: 'sandbox',
    RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: secret,
  });
  const checkout = {
    id, amount_paise: '12500', currency: 'INR',
    payload: { paymentProvider: 'razorpay', paymentEnvironment: 'sandbox', gatewayAccountRef: 'fixture', gatewayOrderId: order.id },
  };
  const provider = { order, payment: captured, creates: 0, reads: 0, timeout: false };
  t.mock.method(razorpaySdk, 'create', (account) => {
    assert.equal(account.key_id, 'rzp_test_fixture');
    return {
      orders: {
        create: async (body) => {
          provider.creates++;
          assert.deepEqual(body, { amount: 12500, currency: 'INR', receipt: id, partial_payment: false });
          if (provider.timeout) throw new Error('socket timeout with sensitive diagnostics');
          return provider.order;
        },
        fetch: async () => { provider.reads++; return provider.order; },
        fetchPayments: async () => ({ entity: 'collection', items: [provider.payment] }),
      },
      payments: { fetch: async () => provider.payment },
    };
  });
  return { checkout, provider };
}

test('HDFC defaults and COD routing work without Razorpay credentials', () => {
  assert.equal(env.RAZORPAY_ENABLED, false);
  assert.equal(checkoutPaymentProvider(), 'hdfc');
  assert.equal(checkoutPaymentProvider({ payload: {} }, 'razorpay'), 'hdfc');
  assert.equal(checkoutPaymentProvider({ payment_status: 'COD' }), null);
  assert.throws(() => checkoutPaymentProvider(null, 'razorpay'), /disabled/);
  assert.throws(() => checkoutPaymentProvider({ payload: { paymentProvider: 'unknown' } }), /Unsupported/);
});

test('public createOrder still uses HDFC when Razorpay is enabled and requested', async (t) => {
  fixture(t);
  env.HDFC_API_KEY = '';
  t.mock.method(sequelize, 'query', async () => []);
  t.mock.method(sequelize, 'transaction', async (run) => run({}));
  await assert.rejects(createOrder({
    validated: { paymentMethod: 'online', paymentProvider: 'razorpay', items: [{ id: 'product:1', quantity: 1 }] },
    credential: { id, phone: '9999900000', email: 'fixture@example.test' },
    get: () => undefined,
  }, {}), { status: 503, message: /Payments are not configured/ });
  assert.equal(razorpaySdk.create.mock.callCount(), 0);
});

test('creation claims once, stores the order, and returns only launch fields', async (t) => {
  const { checkout, provider } = fixture(t);
  delete checkout.payload.gatewayOrderId;
  let state = 'created';
  t.mock.method(sequelize, 'query', async (sql, { replacements }) => {
    if (sql.includes("session_state='created'")) {
      if (state !== 'created') return [];
      state = 'unknown';
      return [{ id }];
    }
    assert.equal(state, 'unknown');
    assert.equal(replacements.orderId, order.id);
    state = 'ready';
    return [{ id }];
  });
  const results = await Promise.allSettled([strategy.createPayment({ checkout }), strategy.createPayment({ checkout })]);
  assert.deepEqual(results[0].value, { key: 'rzp_test_fixture', order_id: order.id, amount: 12500, currency: 'INR' });
  assert.equal(results[1].reason.status, 409);
  assert.equal(provider.creates, 1);
  assert.equal(state, 'ready');
  assert.equal(orderView(checkout).gatewayAccountRef, undefined);
});

for (const mode of ['timeout', 'invalid response']) {
  test(`creation ${mode} leaves the claim uncertain and blocks repeat submission`, async (t) => {
    const { checkout, provider } = fixture(t);
    delete checkout.payload.gatewayOrderId;
    if (mode === 'timeout') provider.timeout = true;
    else provider.order = { ...order, receipt: 'wrong' };
    let claims = 0;
    t.mock.method(sequelize, 'query', async (sql) => {
      assert.match(sql, /SET session_state='unknown'/);
      return ++claims === 1 ? [{ id }] : [];
    });
    await assert.rejects(strategy.createPayment({ checkout }), (error) =>
      error.status === 502 && !error.message.includes('sensitive diagnostics'));
    await assert.rejects(strategy.createPayment({ checkout }), { status: 409 });
    assert.equal(provider.creates, 1);
  });
}

test('confirmation authenticates before fetching and yields only trusted captured evidence', async (t) => {
  const { checkout, provider } = fixture(t);
  for (const overrides of [{ razorpay_order_id: 'order_other' }, { razorpay_signature: '0'.repeat(64) }]) {
    await assert.rejects(strategy.getPaymentStatus({ checkout, confirmation: { ...confirmation, ...overrides } }), { status: 422 });
  }
  assert.equal(provider.reads, 0);
  assert.throws(() => strategy.verifyPayment({ checkout }, { payments: [captured] }), { status: 422 });
  const result = await strategy.reconcilePayment({ checkout, confirmation });
  assert.equal(result.status, 'CHARGED');
  assert.equal(result.transactionId, captured.id);
  assert.throws(() => strategy.verifyPayment({ checkout: { ...checkout, amount_paise: 1 } }, result.evidence), { status: 422 });
});

test('wrong provider evidence and checkout scope fail verification', async (t) => {
  const { checkout, provider } = fixture(t);
  for (const overrides of [{ id: 'pay_wrong' }, { order_id: 'order_wrong' }, { amount: 1 }, { currency: 'USD' }, { captured: false }]) {
    provider.payment = { ...captured, ...overrides };
    await assert.rejects(strategy.reconcilePayment({ checkout, confirmation }), { status: 502 });
  }
  for (const overrides of [{ paymentEnvironment: 'production' }, { gatewayAccountRef: 'other' }, { paymentProvider: 'hdfc' }]) {
    await assert.rejects(strategy.reconcilePayment({ checkout: { ...checkout, payload: { ...checkout.payload, ...overrides } } }), { status: 503 });
  }
});

test('authorized and failed payments stay pending and disabling creation preserves reconciliation', async (t) => {
  const { checkout, provider } = fixture(t);
  env.RAZORPAY_ENABLED = false;
  assert.equal(checkoutPaymentProvider(checkout, 'hdfc'), 'razorpay');
  await assert.rejects(strategy.createPayment({ checkout }), { status: 503 });
  for (const status of ['authorized', 'failed']) {
    provider.payment = { ...captured, status, captured: false };
    assert.equal((await strategy.reconcilePayment({ checkout })).status, 'PENDING');
  }
});
