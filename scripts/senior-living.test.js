import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/config/env.js';
import { sequelize } from '../src/config/database.js';
import { productValues } from '../src/admin/products/products.controller.js';
import { applyPaymentStatus } from '../src/app/orders/orders.controller.js';
import {
  createEnquiry,
  getOldAgeHome,
  getPlan,
  listOldAgeHomes,
} from '../src/app/senior-living/senior-living.controller.js';
import { seniorLivingRoutes } from '../src/app/senior-living/senior-living.routes.js';
import {
  createSubscriptionCheckoutSchema,
  listHomesQuerySchema,
} from '../src/app/senior-living/senior-living.schema.js';

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('CMS productValues rejects reserved SENIOR-LIVING-6M code and SKU', () => {
  assert.throws(
    () =>
      productValues({
        product_code: 'SENIOR-LIVING-6M',
        product_name: 'Tampered Plan',
        mrp: 1,
        selling_price: 1,
      }),
    { status: 403 },
  );
  assert.throws(
    () =>
      productValues({
        product_code: 'OTHER-CODE',
        sku: 'senior-living-6m',
        product_name: 'Tampered Plan',
        mrp: 1,
        selling_price: 1,
      }),
    { status: 403 },
  );
});

test('dedicated subscription checkout schema blocks coupons, items, and price tampering', () => {
  const valid = createSubscriptionCheckoutSchema.safeParse({
    requestKey: 'sl-checkout-key-0001',
    area: 'Wakad',
    city: 'Pune',
    state: 'Maharashtra',
    pinCode: '411057',
  });
  assert.equal(valid.success, true);

  for (const extra of [
    { couponCode: 'SAVE50' },
    { amount: 100 },
    { priceInr: 1 },
    { items: [{ id: 'product:78', quantity: 1 }] },
    { paymentProvider: 'hdfc' },
  ]) {
    const res = createSubscriptionCheckoutSchema.safeParse({
      requestKey: 'sl-checkout-key-0001',
      area: 'Wakad',
      city: 'Pune',
      state: 'Maharashtra',
      pinCode: '411057',
      ...extra,
    });
    assert.equal(res.success, false);
  }

  const listQuery = listHomesQuerySchema.safeParse({ limit: '500', offset: '0' });
  assert.equal(listQuery.success, true);
  assert.equal(
    seniorLivingRoutes.some((r) => r.path.includes('catalog')),
    false,
  );
});

test('GET /senior-living/plan serializes live DB plan row', async (t) => {
  t.mock.method(sequelize, 'query', async (sql) => {
    assert.match(sql, /FROM oldagehome\.senior_living_plans/);
    return [
      {
        plan_code: 'senior-living-6m',
        plan_name: 'Senior Living Plus - 6-Month Area Access',
        description: '6-month access',
        amount_paise: 99900,
        mrp_paise: 99900,
        currency: 'INR',
        duration_months: 6,
        unlock_limit: 10,
        search_radius_km: 20,
        is_active: true,
      },
    ];
  });

  const res = mockRes();
  await getPlan({}, res);
  assert.equal(res.body.data.planId, 'senior-living-6m');
  assert.equal(res.body.data.priceInr, 999);
  assert.equal(res.body.data.amountPaise, 99900);
  assert.equal(res.body.data.durationMonths, 6);
  assert.equal(res.body.data.unlockLimit, 10);
  assert.equal(res.body.data.active, true);
});

test('subscription settlement activates senior_living_subscriptions without touching product stock or orders', async (t) => {
  const original = { ...env };
  Object.assign(env, { HDFC_ENVIRONMENT: 'production', HDFC_MERCHANT_ID: 'fixture' });
  t.after(() => Object.assign(env, original));

  const checkoutRow = {
    id: 'MB1234567890abcdef99',
    amount_paise: 99900,
    payment_status: 'PENDING',
    stock_state: 'subscription',
    payload: {
      kind: 'senior_living_subscription',
      paymentEnvironment: 'production',
      items: [],
    },
  };
  const paidEvidence = {
    order_id: checkoutRow.id,
    merchant_id: 'fixture',
    currency: 'INR',
    amount: '999.00',
    status: 'CHARGED',
    gateway: 'HDFC',
    txn_id: 'txn-sl-001',
  };

  const executedSql = [];
  t.mock.method(sequelize, 'transaction', async (fn) => fn({}));
  t.mock.method(sequelize, 'query', async (sql) => {
    executedSql.push(sql);
    if (sql.startsWith('SELECT * FROM product_checkouts')) return [checkoutRow];
    if (sql.includes('FROM oldagehome.senior_living_subscriptions')) {
      return [
        {
          id: '11111111-1111-4111-8111-111111111111',
          area: 'Wakad',
          city: 'Pune',
          state: 'Maharashtra',
          pin_code: '411057',
          target_lat: 18.598,
          target_lng: 73.762,
          search_radius_km: 20,
          unlock_limit: 10,
          duration_months: 6,
          status: 'pending',
        },
      ];
    }
    if (sql.includes('WITH ranked AS')) {
      return [{ id: '2e5ff950-94fd-4755-abde-8712be467e19' }];
    }
    return [];
  });

  const result = await applyPaymentStatus(checkoutRow.id, paidEvidence);
  assert.equal(result.payment_status, 'CHARGED');
  assert.equal(result.stock_state, 'subscription');
  assert.equal(result.payload.fulfillmentBlocked, false);
  assert.ok(
    executedSql.some((s) => s.includes('UPDATE oldagehome.senior_living_subscriptions')),
  );
  assert.ok(executedSql.every((s) => !s.startsWith('INSERT INTO orders')));
  assert.ok(executedSql.every((s) => !s.includes('product_inventory')));
});

test('locked homes return 403 SUBSCRIPTION_REQUIRED on detail and enquiry endpoints and join poc_admin', async (t) => {
  const lockedHomeId = '2e5ff950-94fd-4755-abde-8712be467e19';
  const freeNgoId = '3f5ff950-94fd-4755-abde-8712be467e20';

  const queries = [];
  t.mock.method(sequelize, 'query', async (sql) => {
    queries.push(sql);
    if (sql.includes("c.organization_type = 'Trust/NGO'")) {
      return [{ id: freeNgoId }];
    }
    if (sql.includes('count(*) OVER()')) {
      return [
        {
          id: lockedHomeId,
          home_name: 'Private Care Home',
          organization_type: 'Private',
          address: 'Secret Street',
          city: 'Pune',
          state: 'Maharashtra',
          pin_code: '411057',
          total: 1,
        },
      ];
    }
    return [
      {
        id: lockedHomeId,
        home_name: 'Private Care Home',
        organization_type: 'Private',
        address: 'Secret Street',
        city: 'Pune',
        state: 'Maharashtra',
        pin_code: '411057',
      },
    ];
  });

  const listRes = mockRes();
  await listOldAgeHomes(
    { validatedQuery: { limit: 500, offset: 0 }, auth: null },
    listRes,
  );
  assert.equal(listRes.body.data[0].locked, true);
  assert.equal('address' in listRes.body.data[0], false);
  assert.equal('homeName' in listRes.body.data[0], false);

  const detailRes = mockRes();
  await getOldAgeHome(
    { validatedParams: { id: lockedHomeId }, auth: null },
    detailRes,
  );
  assert.equal(detailRes.statusCode, 403);
  assert.equal(detailRes.body.code, 'SUBSCRIPTION_REQUIRED');

  const enquiryRes = mockRes();
  await createEnquiry(
    {
      validated: {
        homeId: lockedHomeId,
        name: 'Test User',
        phone: '9876543210',
        email: 'test@example.com',
        residentRelation: 'Parent',
        serviceInterested: 'Assisted Living',
      },
      auth: null,
    },
    enquiryRes,
  );
  assert.equal(enquiryRes.statusCode, 403);
  assert.equal(enquiryRes.body.code, 'SUBSCRIPTION_REQUIRED');
  assert.ok(queries.some((q) => q.includes('JOIN oldagehome.poc_admin a ON a.id = c.id')));
});
