import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/config/env.js';
import { sequelize } from '../src/config/database.js';
import { gatewayTransport } from '../src/app/hdfc/transport.js';
import { hdfcPaymentStrategy } from '../src/app/hdfc/payment-strategy.js';
import { resolvePaymentGateway } from '../src/app/payments/gateways.js';
import { setupHdfc, bankRead, bankResponse } from '../test-support/hdfc.js';

test('the registry resolves the HDFC strategy', () => {
  assert.equal(resolvePaymentGateway('hdfc'), hdfcPaymentStrategy);
});

test('the registry rejects unsupported providers', () => {
  for (const provider of ['unsupported', '__proto__', undefined]) {
    assert.throws(() => resolvePaymentGateway(provider), /Unsupported payment provider/);
  }
});

const id = 'MB1234567890abcdef12';
const customer = { id: 'test-customer', email: 'fixture@example.test', phone: '9000000000' };

for (const mode of ['basic', 'jwt']) {
  test(`HDFC strategy preserves ${mode} session and status contracts`, async (t) => {
    setupHdfc(t);
    env.HDFC_API_KEY = 'fixture-only-key';
    t.mock.method(sequelize, 'query', async () => []);
    const checkout = {
      id, customer_id: customer.id, amount_paise: 12345,
      payload: { gatewayAuthMode: mode },
    };
    const session = { order_id: id, payment_links: { web: 'https://example.test/pay' }, sdk_payload: { payload: { orderId: id } } };
    const evidence = { order_id: id, merchant_id: env.HDFC_MERCHANT_ID, amount: '123.45', currency: 'INR', status: 'AUTHORIZING' };
    const calls = [];
    t.mock.method(gatewayTransport, 'request', async (url, options) => {
      const path = new URL(url).pathname;
      calls.push([path, options.method]);
      assert.equal(options.headers['x-customerid'], customer.id);
      assert.equal(Boolean(options.headers.Authorization), mode === 'basic');
      const body = options.body && JSON.parse(options.body);
      const request = mode === 'jwt' ? bankRead(body) : body;
      const creating = path.endsWith('/session');
      if (creating) {
        assert.equal(request.order_id, id);
        assert.equal(request.amount, '123.45');
        assert.equal(request.return_url, env.HDFC_RETURN_URL);
      } else if (mode === 'jwt') {
        assert.deepEqual(request, { order_id: id });
      } else {
        assert.equal(request, undefined);
      }
      const response = creating ? session : evidence;
      return { status: 200, text: JSON.stringify(mode === 'jwt' ? bankResponse(response) : response) };
    });
    const gateway = resolvePaymentGateway('hdfc');
    assert.deepEqual(await gateway.createPayment({ checkout, customer }), session);
    assert.deepEqual(await gateway.reconcilePayment({ checkout }), { evidence, status: 'PENDING' });
    assert.deepEqual(calls, mode === 'jwt'
      ? [['/v4/session', 'POST'], ['/v4/order-status', 'POST']]
      : [['/session', 'POST'], [`/orders/${id}`, 'GET']]);
    assert.throws(() => gateway.verifyPayment({ checkout }, { ...evidence, amount: '1.00' }), { status: 502 });
  });
}

test('HDFC strategy propagates gateway errors with their original status', async (t) => {
  setupHdfc(t);
  t.mock.method(sequelize, 'query', async () => []);
  t.mock.method(gatewayTransport, 'request', async () => ({ status: 401, text: '{}' }));
  await assert.rejects(resolvePaymentGateway('hdfc').reconcilePayment({
    checkout: { id, customer_id: customer.id, payload: {} },
  }), { status: 502, gatewayStatus: 401, message: /HDFC payment access was rejected/ });
});
