import test from 'node:test';
import assert from 'node:assert/strict';
import { shipmentPayload, trackingStatus, deliveryEventTime } from './shipments.js';

const warehouse = { warehouse_name: 'Pune', contact_name: 'Company', address: 'Shop 6', city: 'Pune', state: 'Maharashtra', pincode: '411051', phone: '8999188267' };
const order = { id: 'MB12345678901', payment_status: 'COD', amount_paise: 125000, payload: {
  addressSnapshot: { line1: '123 Main Street', city: 'Pune', state: 'Maharashtra', postalCode: '411051' },
  orderedBy: { name: 'Customer', phone: '919999999999' },
  items: [{ id: 'product:1', quantity: 1, snapshot: { name: 'Product', sku: 'SKU1', price: 1250, attributes: { product_weight: '1 kg', product_length: '20 cm', product_width: '100 mm', product_height: '2 in' } } }],
} };

test('builds a COD shipment from the order, warehouse and product measurements', () => {
  const result = shipmentPayload(order, { request_auto_pickup: 'yes' }, warehouse);
  assert.equal(result.collectable_amount, 1250);
  assert.equal(result.package_weight, 1000);
  assert.equal(result.package_breadth, 10);
  assert.equal(result.package_height, 5.08);
  assert.equal(result.pickup.pincode, '411051');
  assert.equal(result.consignee.phone, '9999999999');
});

test('only a courier delivery event marks delivery, while RTO stays separate', () => {
  assert.equal(trackingStatus({ status: 'delivered', history: [{ status_code: 'DL' }] }), 'delivered');
  assert.equal(trackingStatus({ status: 'rto', history: [{ status_code: 'RT-DL' }] }), 'return_to_origin');
  assert.equal(trackingStatus({ status: 'delivered', history: [] }), 'unknown');
  assert.equal(trackingStatus({ history: [{ status_code: 'FD' }] }), 'out_for_delivery');
});

test('return eligibility uses a courier delivery timestamp in India time', () => {
  assert.equal(deliveryEventTime({ history: [{ status_code: 'DL', event_time: '2026-01-02 15:30' }] }), '2026-01-02T10:00:00.000Z');
  assert.equal(deliveryEventTime({ history: [{ status_code: 'DL', event_time: 'not-a-date' }] }), null);
  assert.equal(deliveryEventTime({ history: [{ status_code: 'RT-DL', event_time: '2026-01-02 15:30' }] }), null);
});

test('requires actual parcel dimensions for multiple items and never infers ambiguous units', () => {
  const multiple = structuredClone(order);
  multiple.payload.items[0].quantity = 2;
  assert.throws(() => shipmentPayload(multiple, {}, warehouse), /Package weight/);
  const result = shipmentPayload(multiple, { package_length: 20, package_breadth: 10, package_height: 10 }, warehouse);
  assert.equal(result.package_weight, 2000);
  const ambiguous = structuredClone(order);
  ambiguous.payload.items[0].snapshot.attributes.product_weight = '1';
  assert.throws(() => shipmentPayload(ambiguous, {}, warehouse), /Package weight/);
});
