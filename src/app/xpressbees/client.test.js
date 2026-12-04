import test from 'node:test';
import assert from 'node:assert/strict';
import { createXpressbeesClient } from './client.js';

test('tracking sends the AWB to the documented endpoint with bearer authorization', async () => {
  let captured;
  const client = createXpressbeesClient({ token: 'token', fetchImpl: async (url, options) => {
    captured = { url, options };
    return { ok: true, json: async () => ({ status: true, data: { status: 'delivered' } }) };
  } });
  assert.deepEqual(await client.track('XBC123'), { status: 'delivered' });
  assert.equal(captured.url, 'https://shipment.xpressbees.com/api/shipments2/track/XBC123');
  assert.equal(captured.options.headers.Authorization, 'Bearer token');
  assert.equal(captured.options.method, 'GET');
});

test('provider rejection and ambiguous network errors never count as success or trigger a retry', async () => {
  let calls = 0;
  const client = createXpressbeesClient({ token: 'token', fetchImpl: async () => { calls++; throw Error('timeout'); } });
  await assert.rejects(client.createShipment({ order_number: 'MB123' }), /could not be confirmed/);
  assert.equal(calls, 1);
  const rejected = createXpressbeesClient({ token: 'token', fetchImpl: async () => ({ ok: true, json: async () => ({ status: false }) }) });
  await assert.rejects(rejected.cancel('XBC123'), /rejected/);
  assert.throws(() => client.track('../orders'), /Invalid courier AWB/);
});

test('logs in, caches token and refreshes once when tracking receives 401', async () => {
  const calls = [];
  let logins = 0;
  const client = createXpressbeesClient({ email: 'courier@example.com', password: 'secret', fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/users/login')) return { ok: true, json: async () => ({ status: true, data: { token: `token${++logins}` } }) };
    if (options.headers.Authorization === 'Bearer token1') return { status: 401, ok: false };
    return { status: 200, ok: true, json: async () => ({ status: true, data: { status: 'delivered' } }) };
  } });
  await client.track('XBC123');
  await client.track('XBC124');
  assert.equal(logins, 2);
  assert.equal(calls.filter(call => call.url.includes('/track/')).length, 3);
  assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer token2');
});

test('a 401 on a shipment mutation never resends that mutation', async () => {
  let logins = 0, shipments = 0;
  const client = createXpressbeesClient({ email: 'courier@example.com', password: 'secret', fetchImpl: async url => {
    if (url.endsWith('/users/login')) return { ok: true, json: async () => ({ status: true, data: `token${++logins}` }) };
    shipments++;
    return { status: 401, ok: false, json: async () => ({ status: false }) };
  } });
  await assert.rejects(client.createShipment({ order_number: 'MB1' }));
  assert.equal(shipments, 1);
  await client.prepare();
  assert.equal(logins, 2);
});

test('provider logs omit credentials, AWBs and response data', async () => {
  const events = [];
  const client = createXpressbeesClient({ token: 'private-token', logCall: async event => events.push(event), fetchImpl: async () => ({
    ok: true, status: 200, clone: () => ({ json: async () => ({ status: true, data: { phone: '9999999999' } }) }),
    json: async () => ({ status: true, data: {} }),
  }) });
  await client.track('PRIVATEAWB');
  assert.equal(events[0].endpoint, '/api/shipments2/track/:awb');
  assert.equal(events[0].providerStatus, 'success');
  assert.doesNotMatch(JSON.stringify(events), /private-token|PRIVATEAWB|9999999999/);
});

test('reverse pickup uses the documented ReverseShipments endpoint', async () => {
  let call;
  const client = createXpressbeesClient({ token: 'token', fetchImpl: async (url, options) => {
    call = { url, options };
    return { ok: true, json: async () => ({ status: true, data: { awb_number: '12345' } }) };
  } });
  await client.createReverseShipment({ order_id: 'R123', consignee: { name: 'Customer' }, pickup: { warehouse_name: 'Warehouse' } });
  assert.equal(call.url, 'https://shipment.xpressbees.com/api/ReverseShipments');
  assert.equal(call.options.method, 'POST');
  assert.equal(JSON.parse(call.options.body).order_id, 'R123');
});
