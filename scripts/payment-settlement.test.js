import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/config/env.js';
import { sequelize } from '../src/config/database.js';
import { applyPaymentStatus, orderView } from '../src/app/orders/orders.controller.js';

function fixture(t, overrides = {}, { available = 2, failPromotion = false } = {}) {
  const original = { ...env };
  Object.assign(env, { HDFC_ENVIRONMENT: 'production', HDFC_MERCHANT_ID: 'fixture' });
  t.after(() => Object.assign(env, original));
  const row = {
    id: 'MB1234567890abcdef12', amount_paise: 10000,
    payment_status: 'PENDING', stock_state: 'reserved',
    payload: { paymentEnvironment: 'production', items: [{ id: 'product:7', quantity: 2, snapshot: { price: 50 } }] },
    ...overrides,
  };
  const paid = { order_id: row.id, merchant_id: 'fixture', currency: 'INR', amount: '100.00', status: 'CHARGED', gateway: 'HDFC', txn_id: 'fixture-payment' };
  const transaction = {};
  const calls = [];
  const outcomes = [];
  let checkoutPayload = row.payload;
  t.mock.method(sequelize, 'transaction', async (run) => {
    try {
      const result = await run(transaction);
      outcomes.push('commit');
      return result;
    } catch (error) {
      outcomes.push('rollback');
      throw error;
    }
  });
  t.mock.method(sequelize, 'query', async (sql, options) => {
    assert.equal(options.transaction, transaction);
    calls.push(sql);
    if (calls.length === 1) assert.match(sql, /FOR UPDATE$/);
    if (sql.startsWith('SELECT * FROM product_checkouts')) return [row];
    if (sql.startsWith('SELECT id,available_quantity')) return [{ id: 1, available_quantity: available }];
    if (sql.startsWith('SELECT r.inventory_id')) return [{ inventory_id: 1, quantity: 2 }];
    if (sql.startsWith('UPDATE product_inventory SET')) return [{ id: 1 }];
    if (sql.startsWith('UPDATE product_checkouts SET')) {
      checkoutPayload = JSON.parse(options.replacements.payload);
    }
    if (sql.startsWith('INSERT INTO orders')) {
      if (failPromotion) throw new Error('simulated database failure');
      return checkoutPayload.fulfillmentBlocked ? [] : [{ id: row.id }];
    }
    if (sql.startsWith('SELECT payload')) return [{ payload: row.payload }];
    return [];
  });
  return { row, paid, calls, outcomes };
}

test('verified failure releases reserved stock and keeps the HDFC order view', async (t) => {
  const { row, paid, calls } = fixture(t);
  const result = await applyPaymentStatus(row.id, { ...paid, status: 'AUTHORIZATION_FAILED' });
  assert.equal(result.stock_state, 'released');
  assert.equal(orderView(result).paymentStatus, 'Failed');
  assert.equal(orderView(result).paymentUrl, null);
  assert.ok(calls.some((sql) => sql.includes('available_quantity=available_quantity +')));
  assert.ok(calls.every((sql) => !sql.startsWith('INSERT INTO orders')));
});

test('mismatched evidence aborts before writes and COD skips gateway verification', async (t) => {
  const { row, paid, calls, outcomes } = fixture(t);
  await assert.rejects(applyPaymentStatus(row.id, { ...paid, order_id: 'wrong' }), { status: 502 });
  row.payment_status = 'COD';
  assert.equal(await applyPaymentStatus(row.id, undefined), row);
  assert.equal(calls.length, 2);
  assert.deepEqual(outcomes, ['rollback', 'commit']);
});

test('duplicate success and stale failure leave a charged checkout untouched', async (t) => {
  const { row, paid, calls } = fixture(t, { payment_status: 'CHARGED', stock_state: 'deducted' });
  assert.equal(await applyPaymentStatus(row.id, paid), row);
  assert.equal(await applyPaymentStatus(row.id, { ...paid, status: 'AUTHORIZATION_FAILED' }), row);
  assert.equal(calls.length, 2);
});

test('a promotion error rejects the transaction after inventory settlement', async (t) => {
  const { row, paid, calls, outcomes } = fixture(t, {}, { failPromotion: true });
  await assert.rejects(applyPaymentStatus(row.id, paid), /simulated database failure/);
  const deduction = calls.findIndex((sql) => sql.includes('total_quantity=total_quantity -'));
  assert.ok(deduction >= 0 && deduction < calls.findIndex((sql) => sql.startsWith('INSERT INTO orders')));
  assert.deepEqual(outcomes, ['rollback']);
});

for (const available of [2, 0]) {
  test(`late capture with ${available} available units follows existing stock policy`, async (t) => {
    const { row, paid, calls } = fixture(t, { payment_status: 'FAILED', stock_state: 'released' }, { available });
    const result = await applyPaymentStatus(row.id, paid);
    assert.equal(result.payment_status, 'CHARGED');
    assert.equal(result.stock_state, available ? 'deducted' : 'review');
    assert.equal(result.payload.fulfillmentBlocked, !available);
    assert.equal(calls.some((sql) => sql.startsWith('INSERT INTO product_inventory_reservations')), Boolean(available));
    assert.equal(calls.some((sql) => sql.includes('total_quantity=total_quantity -')), Boolean(available));
    assert.ok(calls.some((sql) => sql.startsWith('INSERT INTO orders') && sql.includes("payload->>'fulfillmentBlocked'")));
    assert.equal(calls.some((sql) => sql.startsWith('INSERT INTO order_details')), Boolean(available));
  });
}
