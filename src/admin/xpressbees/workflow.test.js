import test from 'node:test';
import assert from 'node:assert/strict';
import { bookReverse, confirmWarehouseReceipt } from './controller.js';
import { courierAdminRoutes } from './routes.js';

const input = { categories: 'Selection', package_weight: 500, package_length: 10, package_breadth: 10, package_height: 10, product_usage: '0', product_damage: '0' };
const order = { id: 'MB12345678901', payment_status: 'CHARGED', amount_paise: 10000, payload: { orderedBy: { name: 'Test', phone: '9999999999' }, addressSnapshot: { line1: 'Test address', city: 'Pune', state: 'Maharashtra', postalCode: '411041' }, items: [{ id: 'product:1', quantity: 1, snapshot: { name: 'Product', price: 100 } }] } };
const warehouse = { warehouse_name: 'Pune', contact_name: 'Warehouse', address: 'Warehouse address', city: 'Pune', state: 'Maharashtra', pincode: '411051', phone: '9999999999' };

function fixture(fail = false) {
  let state = 'requested';
  let calls = 0;
  const db = { async query(sql, options) {
    if (sql.startsWith('SELECT * FROM orders')) return [order];
    if (sql.includes('SELECT * FROM courier_warehouses')) return [warehouse];
    if (sql.startsWith('SELECT * FROM product_returns')) return [{ status: state, refundable_paise: 10000 }];
    if (sql.includes("SET status='pickup_submitting'")) { if (state !== 'requested') return []; assert.equal(options.replacements.admin, 'admin-id'); state = 'pickup_submitting'; return [{}]; }
    if (sql.includes("SET status='pickup_booked'")) { state = 'pickup_booked'; return [{ order_id: order.id, status: state, refund_status: 'pending', refundable_paise: 10000 }]; }
    if (sql.includes("SET status='pickup_unknown'")) { state = 'pickup_unknown'; return []; }
    throw Error('Unexpected query');
  } };
  const provider = () => ({ prepare: async () => {}, createReverseShipment: async payload => { calls++; assert.equal(payload.consignee.pincode, '411041'); assert.equal(payload.pickup.pincode, '411051'); if (fail) throw Error('timeout'); return { awb_number: 'ABC123' }; } });
  const req = { validatedParams: { id: order.id }, validated: input, auth: { userId: 'admin-id' } };
  let response;
  const res = { status(code) { assert.equal(code, 201); return this; }, json(value) { response = value; } };
  return { db, provider, req, res, state: () => state, calls: () => calls, response: () => response };
}

test('acceptance books a reverse pickup in one operation', async () => {
  const f = fixture();
  await bookReverse(f.req, f.res, f);
  assert.equal(f.state(), 'pickup_booked');
  assert.equal(f.response().data.status, 'pickup_booked');
  await assert.rejects(bookReverse(f.req, f.res, f), error => error.status === 409);
  assert.equal(f.calls(), 1);
});

test('an uncertain pickup is not automatically submitted a second time', async () => {
  const f = fixture(true);
  await assert.rejects(bookReverse(f.req, f.res, f), error => error.status === 502);
  assert.equal(f.state(), 'pickup_unknown');
  await assert.rejects(bookReverse(f.req, f.res, f), error => error.status === 409);
  assert.equal(f.calls(), 1);
});

test('receipt and refund approval share one handler, as do acceptance and booking', () => {
  const route = path => courierAdminRoutes.find(item => item.path === path);
  assert.equal(route('/orders/:id/return/accept').handler, route('/orders/:id/return/book-pickup').handler);
  assert.equal(route('/orders/:id/return/received').handler, route('/orders/:id/return/refund-approve').handler);
  assert.equal(route('/orders/:id/return/accept').schema.safeParse(input).success, true);
  assert.equal(route('/orders/:id/return/accept').schema.safeParse({}).success, false);
});

test('receipt confirms and approves together; missing delivery is rejected', async () => {
  const req = { validatedParams: { id: order.id }, auth: { userId: 'admin-id' } };
  let response, calls = 0;
  const res = { json(value) { response = value; } };
  const db = { async query(sql, options) {
    calls++;
    assert.match(sql, /status='received'.*refund_status='approved'/);
    assert.match(sql, /status='courier_delivered'/);
    assert.equal(options.replacements.admin, 'admin-id');
    return calls === 1 ? [] : [{ order_id: order.id, status: 'received', refund_status: 'approved', refundable_paise: 10000 }];
  } };
  await assert.rejects(confirmWarehouseReceipt(req, res, { db }), error => error.status === 409);
  await confirmWarehouseReceipt(req, res, { db });
  assert.equal(response.data.status, 'received');
  assert.equal(response.data.refundStatus, 'approved');
});
