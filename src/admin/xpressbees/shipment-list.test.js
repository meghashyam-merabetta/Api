import test from 'node:test';
import assert from 'node:assert/strict';
import { listShipments } from './controller.js';
import { courierAdminRoutes } from './routes.js';

test('shipment list uses bounded pages and returns booked and unbooked orders', async () => {
  const calls = [];
  const db = { async query(sql, options) { calls.push({ sql, options }); return calls.length === 1 ? [{ total: 21 }] : [{ orderId: 'MB12345678901', state: 'not_created' }, { orderId: 'MB12345678902', state: 'booked', awb: 'AWB1' }]; } };
  let response, cache;
  const res = { set(name, value) { cache = [name, value]; }, json(value) { response = value; } };
  await listShipments({ validatedQuery: { page: 1, limit: 20 } }, res, { db });
  assert.deepEqual(cache, ['Cache-Control', 'no-store']);
  assert.deepEqual(response.data.map(item => item.state), ['not_created', 'booked']);
  assert.equal(response.pagination.hasNext, true);
  assert.deepEqual(calls[1].options.replacements, { limit: 20, offset: 0 });
  assert.match(calls[1].sql, /LEFT JOIN xpressbees_shipments/);
});

test('shipment list route validates pagination and requires admin authentication', () => {
  const route = courierAdminRoutes.find(item => item.method === 'get' && item.path === '/shipments');
  assert.ok(route);
  assert.notEqual(route.auth, false);
  assert.deepEqual(route.query.parse({}), { page: 1, limit: 20 });
  assert.equal(route.query.safeParse({ limit: 101 }).success, false);
  assert.equal(route.query.safeParse({ page: 0 }).success, false);
});
