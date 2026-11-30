import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

if (!/^\/tmp\/mbpay\.[a-zA-Z0-9]+$/.test(process.env.DB_HOST ?? '') ||
    process.env.NODE_ENV !== 'test' || process.env.DB_NAME !== 'postgres' ||
    process.env.DB_USER !== 'postgres' || process.env.DB_PASSWORD !== 'local-only') {
  throw new Error('Run through bash scripts/check-payment-schema-local.sh --application');
}
const { env } = await import('../src/config/env.js');
const { sequelize } = await import('../src/config/database.js');
const { razorpaySdk } = await import('../src/app/razorpay/client.js');
const { confirmOrderPayment, applyPaymentStatus } = await import('../src/app/orders/orders.controller.js');
const { razorpayWebhook } = await import('../src/app/razorpay/webhook.js');
const { processRazorpayWebhook } = await import('../src/app/razorpay/reconcile.js');
const { app } = await import('../src/app.js');
const { default: request } = await import('supertest');

const account = 'acct_fixture';
const accountId = 'acc_fixture';
const customer = '00000000-0000-0000-0000-000000000001';
const keySecret = 'fixture-only-api-secret';
const webhookSecret = 'fixture-only-webhook-secret';
Object.assign(env, {
  RAZORPAY_ENABLED: false, RAZORPAY_ENVIRONMENT: 'production', RAZORPAY_ACCOUNT_REF: account,
  RAZORPAY_KEY_ID: 'rzp_live_fixture', RAZORPAY_KEY_SECRET: keySecret,
  RAZORPAY_WEBHOOK_ACCOUNT_ID: accountId, RAZORPAY_WEBHOOK_SECRET: webhookSecret,
});
const orders = new Map();
const payments = new Map();
let creationCalls = 0;
let gatewayUnavailable = false;
razorpaySdk.create = () => ({
  orders: {
    create: async (input) => {
      creationCalls++;
      if (gatewayUnavailable) throw new Error('fixture gateway unavailable');
      const order = { ...input, id: 'order_http', entity: 'order', status: 'created' };
      orders.set(order.id, order);
      return order;
    },
    fetch: async (id) => {
      if (gatewayUnavailable) throw new Error('fixture gateway unavailable');
      return orders.get(id);
    },
    fetchPayments: async (id) => ({ entity: 'collection', items: [...payments.values()].filter((p) => p.order_id === id) }),
  },
  payments: { fetch: async (id) => payments.get(id) },
});
const sql = (statement, replacements) => sequelize.query(statement, { replacements, logging: false });
const one = async (statement, replacements) => (await sql(statement, replacements))[0][0];
const sign = (secret, value) => createHmac('sha256', secret).update(value).digest('hex');
const response = () => ({ json(value) { return value; } });
const capture = (id, orderId) => payments.set(id, {
  id, entity: 'payment', order_id: orderId, amount: 100, currency: 'INR', status: 'captured', captured: true,
});
async function fixture(id, orderId, inventoryId, { rollback = false, released = false, available = 2 } = {}) {
  orders.set(orderId, { id: orderId, entity: 'order', receipt: id, amount: 100, currency: 'INR', status: 'paid' });
  const payload = {
    paymentProvider: 'razorpay', paymentEnvironment: env.RAZORPAY_ENVIRONMENT, gatewayAccountRef: account,
    gatewayOrderId: orderId, items: [{ id: 'product:' + inventoryId, quantity: 1, snapshot: { price: 1 } }],
  };
  await sql(`INSERT INTO product_checkouts(id,customer_id,request_key,fingerprint,amount_paise,payload,payment_status,stock_state)
    VALUES (:id,:customer,:id,:id,100,CAST(:payload AS jsonb),:status,:stock)`, {
    id, customer, payload: JSON.stringify(payload), status: released ? 'FAILED' : 'PENDING',
    stock: released ? 'released' : 'reserved',
  });
  await sql('INSERT INTO product_inventory VALUES (:n,:n,:available,:reserved,2,true,now())', {
    n: inventoryId, available: released ? available : 1, reserved: released ? 0 : 1,
  });
  if (!released) await sql("INSERT INTO product_inventory_reservations VALUES (:id,:n,1,'reserved',now())", { id, n: inventoryId });
  if (rollback) await sql(`ALTER TABLE orders ADD CHECK (id <> :id)`, { id });
}
const confirm = (id, orderId, paymentId, customerId = customer) => confirmOrderPayment({
  credential: { id: customerId }, validatedParams: { id },
  validated: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sign(keySecret, `${orderId}|${paymentId}`) },
}, response());
const body = (orderId, paymentId) => Buffer.from(JSON.stringify({
  account_id: accountId, event: 'payment.captured', payload: { payment: { entity: { id: paymentId, order_id: orderId } } },
}));
const deliver = (id, bytes, signature = sign(webhookSecret, bytes)) => razorpayWebhook({
  body: bytes, get: (key) => ({ 'x-razorpay-signature': signature, 'x-razorpay-event-id': id })[key],
}, response());

try {
  await sql(`CREATE TABLE orders (LIKE product_checkouts INCLUDING DEFAULTS);
    ALTER TABLE orders ADD PRIMARY KEY(id);
    CREATE TABLE order_details(order_id varchar(20), product_id text, quantity int, unit_price_paise bigint,
      snapshot jsonb, independent_product_id bigint, PRIMARY KEY(order_id, product_id));
    CREATE TABLE product_inventory(id bigint PRIMARY KEY, product_id bigint, available_quantity int,
      reserved_quantity int, total_quantity int, is_active boolean, updated_at timestamptz);
    CREATE TABLE product_inventory_reservations(order_id varchar(20), inventory_id bigint, quantity int,
      state text, updated_at timestamptz, PRIMARY KEY(order_id, inventory_id));`);
  const first = 'MB000000000000000001';
  const rollback = 'MB000000000000000002';
  const missing = 'MB000000000000000003';
  const shortage = 'MB000000000000000004';
  const sandbox = 'MB000000000000000005';
  await fixture(first, 'order_first', 1);
  capture('pay_first', 'order_first');
  capture('pay_second', 'order_first');
  await assert.rejects(confirm(first, 'order_first', 'pay_first', '00000000-0000-0000-0000-000000000099'), { status: 404 });
  await assert.rejects(confirm('hdfc', 'order_first', 'pay_first'), { status: 409 });
  await assert.rejects(applyPaymentStatus(first, {}), { status: 409 });
  await request(app).post('/api/app/orders/' + first + '/payment-confirmation')
    .set('Origin', env.ALLOWED_ORIGINS[0]).send({}).expect(401);
  const bytes = body('order_first', 'pay_second');
  const webhook = () => request(app).post('/api/payments/razorpay/webhook').set('Content-Type', 'application/json');
  await webhook().set('X-Razorpay-Event-Id', 'evt_unsigned').send(bytes.toString()).expect(401);
  await webhook().set('X-Razorpay-Event-Id', 'evt_invalid')
    .set('X-Razorpay-Signature', '0'.repeat(64)).send(bytes.toString()).expect(401);
  assert.equal((await one("SELECT count(*)::int AS n FROM payment_webhook_events WHERE gateway_event_id IN ('evt_unsigned','evt_invalid')")).n, 0);
  await request(app).post('/api/app/orders/' + first + '/payment-confirmation')
    .set('Cookie', 'customer_auth=' + 'a'.repeat(64)).send({}).expect(403);
  for (const file of ['012-third-party-api-logs.sql', '019-provider-response-body.sql']) {
    await sql(readFileSync(new URL('../sql/' + file, import.meta.url), 'utf8'));
  }
  Object.assign(env, { HDFC_WEBHOOK_USER: 'fixture', HDFC_WEBHOOK_PASSWORD: 'fixture-only' });
  await request(app).post('/api/payments/hdfc/webhook').auth('fixture', 'fixture-only')
    .send({}).expect(200, { received: true });
  await assert.rejects(deliver('evt_raw', Buffer.concat([bytes, Buffer.from(' ')]), sign(webhookSecret, bytes)), { status: 401 });
  await webhook()
    .set('X-Razorpay-Event-Id', 'evt_first').set('X-Razorpay-Signature', sign(webhookSecret, bytes))
    .send(bytes.toString()).expect(200, { received: true });
  assert.equal((await one("SELECT processing_status FROM payment_webhook_events WHERE gateway_event_id='evt_first'")).processing_status, 'received');
  await deliver('evt_first', bytes);
  await Promise.all([processRazorpayWebhook(), confirm(first, 'order_first', 'pay_first'), confirm(first, 'order_first', 'pay_second')]);
  await confirm(first, 'order_first', 'pay_first');
  assert.deepEqual(await one(`SELECT count(*)::int AS total,
    count(*) FILTER (WHERE is_fulfillment_payment)::int AS winners,
    count(*) FILTER (WHERE review_code='additional_capture')::int AS extras
    FROM checkout_gateway_payments WHERE checkout_id=:id`, { id: first }), { total: 2, winners: 1, extras: 1 });
  assert.equal((await one('SELECT total_quantity FROM product_inventory WHERE id=1')).total_quantity, 1);
  assert.equal((await one('SELECT count(*)::int AS n FROM orders')).n, 1);
  assert.equal((await one('SELECT count(*)::int AS n FROM order_details')).n, 1);
  payments.set('pay_first', { ...payments.get('pay_first'), status: 'failed', captured: false });
  await confirm(first, 'order_first', 'pay_first');
  assert.equal((await one("SELECT status FROM checkout_gateway_payments WHERE gateway_payment_id='pay_first'")).status, 'captured');
  await deliver('evt_first', body('order_first', 'pay_first'));
  assert.deepEqual(await one(`SELECT processing_status, error_code, encode(payload_digest,'hex') AS digest
    FROM payment_webhook_events WHERE gateway_event_id='evt_first'`), {
    processing_status: 'review', error_code: 'digest_conflict',
    digest: createHash('sha256').update(bytes).digest('hex'),
  });

  await fixture(rollback, 'order_rollback', 2, { rollback: true });
  capture('pay_rollback', 'order_rollback');
  await assert.rejects(confirm(rollback, 'order_rollback', 'pay_rollback'));
  assert.equal((await one('SELECT total_quantity FROM product_inventory WHERE id=2')).total_quantity, 2);
  assert.equal((await one('SELECT payment_status FROM product_checkouts WHERE id=:id', { id: rollback })).payment_status, 'PENDING');
  assert.equal((await one('SELECT count(*)::int AS n FROM checkout_gateway_payments WHERE checkout_id=:id', { id: rollback })).n, 0);

  await deliver('evt_missing', body('order_missing', 'pay_missing'));
  await processRazorpayWebhook();
  assert.equal((await one("SELECT error_code FROM payment_webhook_events WHERE gateway_event_id='evt_missing'")).error_code, 'checkout_unmatched');
  await fixture(missing, 'order_missing', 3, { released: true });
  capture('pay_missing', 'order_missing');
  await sql(`UPDATE payment_webhook_events SET processing_status='processing',
    lease_token='00000000-0000-0000-0000-000000000099', lease_until=now()-interval '1 second'
    WHERE gateway_event_id='evt_missing'`);
  await processRazorpayWebhook();
  assert.equal((await one("SELECT processing_status FROM payment_webhook_events WHERE gateway_event_id='evt_missing'")).processing_status, 'processed');
  assert.equal((await one('SELECT stock_state FROM product_checkouts WHERE id=:id', { id: missing })).stock_state, 'deducted');

  await fixture(shortage, 'order_shortage', 4, { released: true, available: 0 });
  capture('pay_shortage', 'order_shortage');
  await confirm(shortage, 'order_shortage', 'pay_shortage');
  assert.equal((await one('SELECT stock_state FROM product_checkouts WHERE id=:id', { id: shortage })).stock_state, 'review');
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE id=:id', { id: shortage })).n, 0);

  Object.assign(env, { RAZORPAY_ENVIRONMENT: 'sandbox', RAZORPAY_KEY_ID: 'rzp_test_fixture' });
  await fixture(sandbox, 'order_sandbox', 5);
  capture('pay_sandbox', 'order_sandbox');
  await confirm(sandbox, 'order_sandbox', 'pay_sandbox');
  assert.equal((await one('SELECT total_quantity FROM product_inventory WHERE id=5')).total_quantity, 2);
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE id=:id', { id: sandbox })).n, 0);

  const snapshot = readFileSync(new URL('../test-support/team-schema.sql', import.meta.url), 'utf8');
  for (const table of ['customers', 'customer_login_logs', 'categories', 'brands', 'products',
    'product_details', 'product_images', 'coupons', 'pricing_settings']) {
    const definition = snapshot.match(new RegExp(`CREATE TABLE "${table}" \\([\\s\\S]*?\\n\\);`));
    assert.ok(definition, table);
    // The snapshot omits the bpchar typmod. The model and customer migration use CHAR(64).
    await sql(table === 'customer_login_logs'
      ? definition[0].replace('"token_hash" character NOT NULL', '"token_hash" character(64) NOT NULL')
      : definition[0]);
  }
  const token = 'a'.repeat(64);
  await sql(`INSERT INTO customers(id,first_name,phone,email) VALUES (:customer,'Fixture','9999900000','fixture@example.test');
    INSERT INTO customer_login_logs(id,customer_id,token_hash) VALUES (:customer,:customer,:hash);
    INSERT INTO categories(name,slug) VALUES ('Fixture','fixture');
    INSERT INTO products(id,product_code,product_name,slug,category_id,product_status,selling_price,mrp)
      OVERRIDING SYSTEM VALUE SELECT 101,'fixture','Fixture','fixture',id,'active',100,100 FROM categories;
    INSERT INTO product_inventory SELECT 101,id,2,0,2,true,now() FROM products;
    INSERT INTO coupons(code,scope,percent,max_discount_paise,active) VALUES ('SAVE10','products',10,1000,true);
    INSERT INTO pricing_settings(id,product_delivery_charge_paise) VALUES (1,0);`,
    { customer, hash: createHash('sha256').update(token).digest('hex') });
  Object.assign(env, {
    RAZORPAY_ENVIRONMENT: 'production', RAZORPAY_KEY_ID: 'rzp_live_fixture',
    PAYMENT_DEFAULT_PROVIDER: 'hdfc', PAYMENT_WEB_PROVIDER: 'razorpay',
    PAYMENT_WEB_ORIGIN: env.ALLOWED_ORIGINS[0], RAZORPAY_ENABLED: true,
  });
  const http = request(app);
  const checkoutRequest = {
    requestKey: 'http-fixture-001', paymentMethod: 'online', couponCode: 'SAVE10',
    items: [{ id: 'product:101', quantity: 1 }],
    address: { line1: '1 Test Lane', state: 'Delhi', city: 'Delhi', postalCode: '110001' },
  };
  const native = (req) => req.set('X-App-Client', 'native').set('Authorization', 'Bearer ' + token);
  const browser = (req) => req.set('Origin', env.ALLOWED_ORIGINS[0]).set('Cookie', 'customer_auth=' + token);
  env.RAZORPAY_KEY_SECRET = '';
  const missingCredentials = await browser(http.post('/api/app/orders')).send(checkoutRequest).expect(503);
  assert.equal(missingCredentials.body.error, 'Razorpay checkout is unavailable.');
  env.RAZORPAY_KEY_SECRET = keySecret;
  env.HDFC_JWT_KEY_ID = '';
  const nativeUnavailable = await native(http.post('/api/app/orders')).send(checkoutRequest).expect(503);
  assert.match(nativeUnavailable.body.error, /Payments are not configured/);
  assert.equal(creationCalls, 0);
  await sql('ALTER INDEX product_checkouts_razorpay_order_uidx RENAME TO unavailable_order_index');
  await browser(http.post('/api/app/orders')).send(checkoutRequest).expect(503);
  assert.equal(creationCalls, 0);
  await sql('ALTER INDEX unavailable_order_index RENAME TO product_checkouts_razorpay_order_uidx');
  const launched = (await browser(http.post('/api/app/orders')).send(checkoutRequest).expect(201)).body;
  assert.deepEqual(launched.razorpay, { key: 'rzp_live_fixture', order_id: 'order_http', amount: 9000, currency: 'INR' });
  assert.equal(launched.gatewayAccountRef, undefined);
  assert.equal(launched.discount, 10);
  const readyReplay = await native(http.post('/api/app/orders')).send(checkoutRequest).expect(200);
  assert.deepEqual(readyReplay.body.razorpay, launched.razorpay);
  assert.equal((await one("SELECT payload->>'gatewayOrderId' AS remote FROM product_checkouts WHERE id=:id", { id: launched.id })).remote, 'order_http');
  assert.equal((await one('SELECT reserved_quantity FROM product_inventory WHERE id=101')).reserved_quantity, 1);
  const statusPath = '/api/app/orders/' + launched.id;
  const pending = await native(http.get(statusPath)).expect(200);
  assert.equal(pending.body.paymentStatus, 'Pending');
  gatewayUnavailable = true;
  await native(http.get(statusPath)).expect(502);
  gatewayUnavailable = false;
  capture('pay_http', 'order_http');
  const httpPayment = { ...payments.get('pay_http'), amount: 9000 };
  const confirmationBody = {
    razorpay_order_id: 'order_http', razorpay_payment_id: 'pay_http',
    razorpay_signature: sign(keySecret, 'order_http|pay_http'),
  };
  for (const status of ['authorized', 'failed']) {
    payments.set('pay_http', { ...httpPayment, status, captured: false });
    const result = await native(http.post(statusPath + '/payment-confirmation')).send(confirmationBody).expect(200);
    assert.equal(result.body.paymentStatus, 'Pending');
  }
  Object.assign(env, { PAYMENT_DEFAULT_PROVIDER: 'hdfc', RAZORPAY_ENABLED: false });
  const disabledReplay = await browser(http.post('/api/app/orders')).send(checkoutRequest).expect(202);
  assert.equal(disabledReplay.body.id, launched.id);
  assert.equal(disabledReplay.body.razorpay, undefined);
  payments.set('pay_http', httpPayment);
  const confirmed = await native(http.post(statusPath + '/payment-confirmation')).send(confirmationBody).expect(200);
  assert.equal(confirmed.body.paymentStatus, 'Paid');
  await deliver('evt_http_delayed', body('order_http', 'pay_http'));
  await processRazorpayWebhook();
  assert.equal((await native(http.get(statusPath)).expect(200)).body.status, 'Confirmed');
  assert.ok((await browser(http.get('/api/app/orders')).expect(200)).body.data.some((row) => row.id === launched.id));
  assert.equal((await one('SELECT total_quantity FROM product_inventory WHERE id=101')).total_quantity, 1);
  assert.equal(creationCalls, 1);

  env.RAZORPAY_ENABLED = true;
  const uncertain = { ...checkoutRequest, requestKey: 'http-fixture-timeout' };
  gatewayUnavailable = true;
  await browser(http.post('/api/app/orders')).send(uncertain).expect(502);
  gatewayUnavailable = false;
  const fenced = await browser(http.post('/api/app/orders')).send(uncertain).expect(202);
  assert.equal(fenced.body.razorpay, undefined);
  assert.equal(creationCalls, 2);
  assert.deepEqual(await one(`SELECT session_state, payload->>'gatewayOrderId' AS remote
    FROM product_checkouts WHERE id=:id`, { id: fenced.body.id }), { session_state: 'unknown', remote: null });

  await sql('ALTER TABLE payment_webhook_events RENAME TO unavailable_fixture');
  await assert.rejects(deliver('evt_unavailable', body('order_sandbox', 'pay_sandbox')), { status: 503 });
  console.log('Disposable PostgreSQL Razorpay application checks passed.');
} finally {
  await sequelize.close();
}
