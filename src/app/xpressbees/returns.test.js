import test from 'node:test';
import assert from 'node:assert/strict';
import { selectReturnItems } from './returns.js';

const order = { amount_paise: 18500, payload: { discount: 30, items: [
  { id: 'product:1', quantity: 2, snapshot: { name: 'A', price: 100 } },
  { id: 'product:2', quantity: 1, snapshot: { name: 'B', price: 100 } },
] } };

test('one returned unit receives its share of the coupon without full-order charges', () => {
  const result = selectReturnItems(order, [{ id: 'product:1', quantity: 1 }]);
  assert.equal(result.refundable, 9000);
  assert.equal(result.items[0].quantity, 1);
  assert.equal(result.items.length, 1);
});

test('whole-order return uses the charged total and rejects invalid quantities', () => {
  assert.equal(selectReturnItems(order, [{ id: 'product:1', quantity: 2 }, { id: 'product:2', quantity: 1 }]).refundable, 18500);
  assert.throws(() => selectReturnItems(order, [{ id: 'product:1', quantity: 3 }]), /quantity/);
  assert.throws(() => selectReturnItems(order, [{ id: 'product:other', quantity: 1 }]), /product/);
});
