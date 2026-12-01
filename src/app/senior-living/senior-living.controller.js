import { createHash, randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';
import { recordProviderCall } from '../../shared/provider-log.js';
import { paymentUrl, requireGateway } from '../hdfc/client.js';
import { paymentReturnUrl } from '../hdfc/return-token.js';
import { nextOrderId } from '../orders/order-number.js';
import { orderView, paymentGatewayMode, syncOrder } from '../orders/orders.controller.js';
import { paise } from '../payments/amount.js';
import {
  checkoutPaymentProvider,
  newCheckoutPaymentProvider,
  resolvePaymentGateway,
} from '../payments/gateways.js';
import {
  razorpayLaunchData,
  requireRazorpayActivation,
} from '../razorpay/activation.js';
import { settleRazorpay } from '../razorpay/settle.js';
import {
  allowTestSubscriptions,
  geocodeLocation,
  getSeniorLivingPlan,
  serializePlan,
} from './senior-living.service.js';

const objectOrEmpty = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const arrayOrEmpty = (value) => (Array.isArray(value) ? value.filter(Boolean) : []);

const HOME_COLUMNS = `
  c.id::text AS id, c.home_name, c.year_established, c.organization_type,
  c.address, c.city, c.state, c.pin_code, c.website,
  c.total_capacity, c.current_residents, c.medical_facilities,
  c.services_offered, c.facility_pricing,
  COALESCE(c.facility_photographs, ARRAY[]::text[]) AS facility_photographs,
  c.facility_video, c.latitude, c.longitude
`;

function serializeFullHome(row) {
  const images = [...new Set(arrayOrEmpty(row.facility_photographs))].slice(0, 10);
  const totalCapacity = Number(row.total_capacity) || 0;
  const currentResidents = Number(row.current_residents) || 0;
  const medicalFacilities = objectOrEmpty(row.medical_facilities);
  const servicesOffered = objectOrEmpty(row.services_offered);
  const facilityPricing = objectOrEmpty(row.facility_pricing);
  return {
    id: row.id,
    locked: false,
    name: row.home_name,
    subtitle: [row.city, row.state].filter(Boolean).join(', '),
    homeName: row.home_name,
    yearEstablished: row.year_established,
    organizationType: row.organization_type,
    address: row.address,
    city: row.city,
    state: row.state,
    pinCode: row.pin_code,
    website: row.website ?? null,
    totalCapacity,
    currentResidents,
    availableCapacity: Math.max(0, totalCapacity - currentResidents),
    medicalFacilities,
    servicesOffered,
    facilityPricing,
    image: images[0] ?? null,
    images,
    video: row.facility_video ?? null,
    facilityPhotographs: images,
    facilityVideo: row.facility_video ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
  };
}

function serializeLockedHome(row) {
  return {
    id: row.id,
    locked: true,
    organizationType: row.organization_type,
    city: row.city,
    state: row.state,
  };
}

function encodeCursor(row) {
  return Buffer.from(
    JSON.stringify({ homeName: row.home_name, id: row.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!parsed?.homeName || !parsed?.id) throw new Error('Invalid');
    return parsed;
  } catch {
    throw new HttpError(400, 'Invalid cursor');
  }
}

async function getActiveSubscriptionRow(customerId, transaction) {
  if (!customerId) return null;
  const rows = await sequelize.query(
    `SELECT id, plan_code, amount_paise, duration_months, unlock_limit,
            search_radius_km, area, city, state, pin_code, unlocked_home_ids,
            status, is_test, payment_order_id, request_key, starts_at, expires_at,
            admission_home_id, admission_status, admission_reported_at,
            admission_notes, refund_status, refund_reference
     FROM oldagehome.senior_living_subscriptions
     WHERE customer_id = :customerId
       AND status = 'active'
       AND expires_at > NOW()
       AND (NOT is_test OR :allowTest)
     ORDER BY expires_at DESC
     LIMIT 1`,
    {
      replacements: { customerId, allowTest: allowTestSubscriptions() },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return rows[0] ?? null;
}

async function getUnlockedHomeIds(customerId) {
  const activeSub = await getActiveSubscriptionRow(customerId);
  if (activeSub) {
    const ids = Array.isArray(activeSub.unlocked_home_ids)
      ? activeSub.unlocked_home_ids
      : [];
    return new Set(ids);
  }

  // Free / unauthenticated / unsubscribed: first 3 ACTIVE Trust/NGO homes
  const freeRows = await sequelize.query(
    `SELECT c.id::text AS id
     FROM oldagehome.poc_client c
     JOIN oldagehome.poc_admin a ON a.id = c.id
     WHERE c.status = 'ACTIVE'
       AND a.status = 'ACTIVE'
       AND a.deleted_at IS NULL
       AND c.organization_type = 'Trust/NGO'
     ORDER BY c.home_name, c.id
     LIMIT 3`,
    { type: QueryTypes.SELECT },
  );
  return new Set(freeRows.map((r) => r.id));
}

// GET /api/app/old-age-homes
export async function listOldAgeHomes(req, res) {
  const { limit, offset, cursor, city, state, service, q } = req.validatedQuery;
  const unlockedIds = await getUnlockedHomeIds(req.auth?.userId ?? null);
  const unlockedArray = [...unlockedIds];

  const conditions = [
    `c.status = 'ACTIVE'`,
    `a.status = 'ACTIVE'`,
    'a.deleted_at IS NULL',
  ];
  const replacements = {
    limit: cursor ? limit + 1 : limit,
    offset,
    unlockedIds: unlockedArray.length
      ? unlockedArray
      : ['00000000-0000-0000-0000-000000000000'],
  };

  if (city) {
    conditions.push('c.city ILIKE :city');
    replacements.city = city;
  }
  if (state) {
    conditions.push('c.state ILIKE :state');
    replacements.state = state;
  }
  if (service) {
    // Only filter on private service details for unlocked homes so locked attributes cannot be probed
    conditions.push(
      `(c.id::text IN (:unlockedIds) AND COALESCE(c.services_offered ->> :service, 'false') = 'true')`,
    );
    replacements.service = service;
  }
  if (q) {
    // Public fields (city/state) match all homes; private name/address match only unlocked homes
    conditions.push(
      `(c.city ILIKE :q OR c.state ILIKE :q OR (c.id::text IN (:unlockedIds) AND (c.home_name ILIKE :q OR c.address ILIKE :q)))`,
    );
    replacements.q = `%${q}%`;
  }
  if (cursor) {
    const decoded = decodeCursor(cursor);
    conditions.push('(c.home_name, c.id) > (:cursorHomeName, CAST(:cursorId AS uuid))');
    replacements.cursorHomeName = decoded.homeName;
    replacements.cursorId = decoded.id;
  }

  const rows = await sequelize.query(
    `SELECT ${HOME_COLUMNS}, count(*) OVER()::int AS total
     FROM oldagehome.poc_client c
     JOIN oldagehome.poc_admin a ON a.id = c.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY c.home_name, c.id
     LIMIT :limit ${cursor ? '' : 'OFFSET :offset'}`,
    { replacements, type: QueryTypes.SELECT },
  );

  if (cursor) {
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? encodeCursor(items[items.length - 1]) : null;
    return res.json({
      data: items.map((row) =>
        unlockedIds.has(row.id) ? serializeFullHome(row) : serializeLockedHome(row),
      ),
      nextCursor,
    });
  }

  res.json({
    data: rows.map((row) =>
      unlockedIds.has(row.id) ? serializeFullHome(row) : serializeLockedHome(row),
    ),
    total: rows[0]?.total ?? 0,
    nextCursor: null,
  });
}

// GET /api/app/old-age-homes/:id
export async function getOldAgeHome(req, res) {
  const { id } = req.validatedParams;

  const [rows, unlockedIds] = await Promise.all([
    sequelize.query(
      `SELECT ${HOME_COLUMNS}
       FROM oldagehome.poc_client c
       JOIN oldagehome.poc_admin a ON a.id = c.id
       WHERE c.id = :id
         AND c.status = 'ACTIVE'
         AND a.status = 'ACTIVE'
         AND a.deleted_at IS NULL`,
      { replacements: { id }, type: QueryTypes.SELECT },
    ),
    getUnlockedHomeIds(req.auth?.userId ?? null),
  ]);

  if (!rows[0]) throw new HttpError(404, 'Old age home not found');

  if (!unlockedIds.has(id)) {
    return res.status(403).json({
      error: 'Subscription required to view this home',
      code: 'SUBSCRIPTION_REQUIRED',
    });
  }

  res.json({ data: serializeFullHome(rows[0]) });
}

function serializeSubscription(row) {
  if (!row) return null;
  return {
    id: row.id,
    planId: row.plan_code,
    status: row.status,
    isTest: Boolean(row.is_test),
    priceInr: Math.round((Number(row.amount_paise) || 0) / 100),
    durationMonths: Number(row.duration_months),
    unlockLimit: Number(row.unlock_limit),
    searchRadiusKm: Number(row.search_radius_km),
    area: row.area,
    city: row.city,
    state: row.state,
    pinCode: row.pin_code,
    unlockedHomeIds: Array.isArray(row.unlocked_home_ids) ? row.unlocked_home_ids : [],
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    admissionHomeId: row.admission_home_id,
    admissionStatus: row.admission_status,
    admissionReportedAt: row.admission_reported_at,
    refundStatus: row.refund_status,
    refundReference: row.refund_reference,
  };
}

// GET /api/app/senior-living/plan
export async function getPlan(_req, res) {
  const plan = await getSeniorLivingPlan();
  if (!plan) {
    throw new HttpError(503, 'Senior Living subscription plan is not configured.');
  }
  res.json({ data: serializePlan(plan) });
}

// GET /api/app/senior-living/subscription
export async function getSubscription(req, res) {
  const customerId = req.auth.userId;
  const row = await getActiveSubscriptionRow(customerId);
  res.json({ data: serializeSubscription(row) });
}

async function findSubscriptionCheckout(id, customerId) {
  const [row] = await sequelize.query(
    `SELECT *
     FROM product_checkouts
     WHERE id = :id
       AND customer_id = :customerId
       AND payload->>'kind' = 'senior_living_subscription'`,
    { replacements: { id, customerId }, type: QueryTypes.SELECT },
  );
  if (!row) throw new HttpError(404, 'Subscription checkout not found');
  return row;
}

async function buildCheckoutResponse(checkoutRow, customerId, razorpayLaunch = undefined) {
  const view = orderView(checkoutRow);
  const [subRow] = await sequelize.query(
    `SELECT id, plan_code, amount_paise, duration_months, unlock_limit,
            search_radius_km, area, city, state, pin_code, unlocked_home_ids,
            status, is_test, starts_at, expires_at, admission_home_id,
            admission_status, admission_reported_at, refund_status, refund_reference
     FROM oldagehome.senior_living_subscriptions
     WHERE payment_order_id = :orderId
       AND customer_id = :customerId
     LIMIT 1`,
    {
      replacements: { orderId: checkoutRow.id, customerId },
      type: QueryTypes.SELECT,
    },
  );

  return {
    checkoutId: checkoutRow.id,
    orderNumber: view.orderNumber,
    status: view.status,
    paymentStatus: view.paymentStatus,
    paymentProvider:
      checkoutRow.payload?.paymentProvider === 'razorpay' ? 'razorpay' : 'hdfc',
    isTestOrder: view.isTestOrder,
    total: view.total,
    paymentUrl: view.paymentUrl,
    paymentReturnUrl: view.paymentReturnUrl,
    receiptUrl: view.receiptUrl,
    ...(razorpayLaunch ? { razorpay: razorpayLaunch } : {}),
    subscription:
      subRow?.status === 'active' ? serializeSubscription(subRow) : null,
  };
}

// POST /api/app/senior-living/subscription/checkout
export async function createSubscriptionCheckout(req, res) {
  const b = req.validated;
  const customer = req.credential;
  if (!customer.phone || !customer.email) {
    throw new HttpError(
      422,
      'Add your mobile number and email to your profile before payment.',
    );
  }

  const provider = newCheckoutPaymentProvider(req);
  const environment =
    provider === 'razorpay' ? env.RAZORPAY_ENVIRONMENT : env.HDFC_ENVIRONMENT;
  const testOrder = environment === 'sandbox';
  const gatewayAuthMode = paymentGatewayMode(req);

  async function requireHdfc() {
    try {
      requireGateway(gatewayAuthMode);
    } catch (error) {
      await recordProviderCall({
        provider: 'hdfc',
        providerRequestId: randomUUID(),
        endpoint: '/session',
        method: 'POST',
        failure: 'gateway_configuration_error',
        responseBody: JSON.stringify({
          environment: env.HDFC_ENVIRONMENT,
          stage: 'configuration',
          reason: error.message,
        }),
      });
      throw error;
    }
  }

  const coords = await geocodeLocation({
    area: b.area,
    city: b.city,
    state: b.state,
    pinCode: b.pinCode,
  });

  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        kind: 'senior_living_subscription',
        planCode: env.SENIOR_LIVING_PLAN_CODE,
        area: b.area.trim(),
        city: b.city.trim(),
        state: b.state.trim(),
        pinCode: b.pinCode.trim(),
      }),
    )
    .digest('hex');

  let row;
  let hdfcChecked = false;

  await sequelize.transaction(async (transaction) => {
    // Per-customer lock prevents concurrent duplicate subscription payments
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', {
      replacements: { key: 'senior-living-sub:' + customer.id },
      transaction,
    });

    const activeSub = await getActiveSubscriptionRow(customer.id, transaction);
    if (activeSub && activeSub.request_key !== b.requestKey) {
      throw new HttpError(409, 'You already have an active Senior Living subscription.');
    }

    const [old] = await sequelize.query(
      `SELECT *
       FROM product_checkouts
       WHERE customer_id = :customer
         AND payload->>'kind' = 'senior_living_subscription'
         AND (
           request_key = :key
           OR (fingerprint = :fingerprint AND payment_status NOT IN ('CHARGED', 'FAILED'))
         )
       ORDER BY (request_key = :key) DESC
       LIMIT 1`,
      {
        replacements: { customer: customer.id, key: b.requestKey, fingerprint },
        type: QueryTypes.SELECT,
        transaction,
      },
    );

    if (old) {
      if (old.fingerprint !== fingerprint) {
        throw new HttpError(409, 'This checkout request contains different details.');
      }
      row = old;
      return;
    }

    const plan = await getSeniorLivingPlan(transaction, { lock: true });
    if (!plan || !plan.is_active) {
      throw new HttpError(503, 'Senior Living subscription is currently unavailable.');
    }

    if (provider === 'razorpay') {
      await requireRazorpayActivation(transaction);
    } else if (provider === 'hdfc') {
      await requireHdfc();
      hdfcChecked = true;
    }

    const total = Number(plan.amount_paise);
    const id = await nextOrderId(transaction);
    const payload = {
      id,
      kind: 'senior_living_subscription',
      planId: plan.plan_code,
      planName: plan.plan_name,
      durationMonths: Number(plan.duration_months),
      unlockLimit: Number(plan.unlock_limit),
      searchRadiusKm: Number(plan.search_radius_km),
      seniorLivingLocation: {
        area: b.area.trim(),
        city: b.city.trim(),
        state: b.state.trim(),
        pinCode: b.pinCode.trim(),
      },
      paymentReturnUrl: provider === 'razorpay' ? null : paymentReturnUrl({ id }),
      date: new Date().toISOString(),
      status: 'Payment pending',
      paymentMethod: 'online',
      ...(provider ? { paymentProvider: provider } : {}),
      paymentEnvironment: environment,
      ...(provider === 'razorpay' ? { gatewayAccountRef: env.RAZORPAY_ACCOUNT_REF } : {}),
      gatewayAuthMode,
      isTestOrder: testOrder,
      fulfillmentBlocked: false,
      paymentStatus: 'Pending',
      total: total / 100,
      subtotal: total / 100,
      discount: 0,
      couponCode: null,
      coupon: null,
      delivery: 0,
      handling: 0,
      items: [],
      orderedBy: {
        name:
          customer.name ||
          [customer.firstName, customer.lastName].filter(Boolean).join(' '),
        phone: customer.phone,
        email: customer.email,
      },
    };

    await sequelize.query(
      `INSERT INTO product_checkouts (
         id, order_number, customer_id, request_key, fingerprint,
         amount_paise, payload, stock_state
       ) VALUES (
         :id, :id, :customer, :key, :fingerprint,
         :amount, CAST(:payload AS jsonb), 'subscription'
       )`,
      {
        replacements: {
          id,
          customer: customer.id,
          key: b.requestKey,
          fingerprint,
          amount: total,
          payload: JSON.stringify(payload),
        },
        transaction,
      },
    );

    await sequelize.query(
      `INSERT INTO oldagehome.senior_living_subscriptions (
         customer_id, plan_code, amount_paise, duration_months,
         unlock_limit, search_radius_km, area, city, state, pin_code,
         target_lat, target_lng, status, is_test, payment_order_id, request_key
       ) VALUES (
         :customerId, :planCode, :amountPaise, :durationMonths,
         :unlockLimit, :searchRadiusKm, :area, :city, :state, :pinCode,
         :targetLat, :targetLng, 'pending', :isTest, :paymentOrderId, :requestKey
       )`,
      {
        replacements: {
          customerId: customer.id,
          planCode: plan.plan_code,
          amountPaise: total,
          durationMonths: Number(plan.duration_months),
          unlockLimit: Number(plan.unlock_limit),
          searchRadiusKm: Number(plan.search_radius_km),
          area: b.area.trim(),
          city: b.city.trim(),
          state: b.state.trim(),
          pinCode: b.pinCode.trim(),
          targetLat: coords.lat,
          targetLng: coords.lng,
          isTest: testOrder,
          paymentOrderId: id,
          requestKey: b.requestKey,
        },
        transaction,
      },
    );

    row = {
      id,
      customer_id: customer.id,
      payload,
      amount_paise: total,
      currency: 'INR',
      payment_status: 'NEW',
      session_state: 'created',
      stock_state: 'subscription',
    };
  });

  if (checkoutPaymentProvider(row) === 'razorpay') {
    if (['CHARGED', 'FAILED'].includes(row.payment_status)) {
      return res.json({ data: await buildCheckoutResponse(row, customer.id) });
    }
    if (!env.RAZORPAY_ENABLED || !['ready', 'created'].includes(row.session_state)) {
      return res
        .status(202)
        .json({ data: await buildCheckoutResponse(row, customer.id) });
    }
    await requireRazorpayActivation();
    if (row.session_state === 'ready' && row.payload.gatewayOrderId) {
      return res.json({
        data: await buildCheckoutResponse(row, customer.id, razorpayLaunchData(row)),
      });
    }
    const launch = await resolvePaymentGateway('razorpay').createPayment({
      checkout: row,
    });
    row = await findSubscriptionCheckout(row.id, customer.id);
    if (row.payment_status === 'CHARGED') {
      return res.json({ data: await buildCheckoutResponse(row, customer.id) });
    }
    return res
      .status(201)
      .json({ data: await buildCheckoutResponse(row, customer.id, launch) });
  }

  if (['CHARGED', 'FAILED'].includes(row.payment_status) || row.payment_url) {
    return res.json({ data: await buildCheckoutResponse(row, customer.id) });
  }
  if (!hdfcChecked) await requireHdfc();

  if (row.session_state === 'unknown') {
    try {
      row = await syncOrder(row);
      if (row.payment_url || ['CHARGED', 'FAILED'].includes(row.payment_status)) {
        return res.json({ data: await buildCheckoutResponse(row, customer.id) });
      }
      throw new HttpError(
        503,
        'Payment is still being verified. Please try again shortly.',
      );
    } catch (error) {
      if (error.gatewayStatus !== 404) throw error;
      await sequelize.query(
        "UPDATE product_checkouts SET session_state='created', last_error=NULL WHERE id=:id AND session_state='unknown'",
        { replacements: { id: row.id } },
      );
    }
  }

  const claim = await sequelize.query(
    "UPDATE product_checkouts SET session_state='submitting', updated_at=now() WHERE id=:id AND session_state='created' RETURNING id",
    { replacements: { id: row.id }, type: QueryTypes.SELECT },
  );
  if (!claim.length) {
    return res
      .status(202)
      .json({ data: await buildCheckoutResponse(row, customer.id) });
  }

  try {
    const result = await resolvePaymentGateway('hdfc').createPayment({
      checkout: row,
      customer,
    });
    const url = paymentUrl(result.payment_links?.web);
    if (result.order_id !== row.id || !url) throw new Error('Invalid gateway session');
    if (
      result.sdk_payload &&
      typeof result.sdk_payload === 'object' &&
      result.sdk_payload.payload
    ) {
      const sdk = result.sdk_payload.payload;
      if (
        sdk.orderId !== row.id ||
        sdk.clientId !== env.HDFC_CLIENT_ID ||
        sdk.merchantId !== env.HDFC_MERCHANT_ID ||
        sdk.action !== 'paymentPage' ||
        (sdk.amount !== undefined && paise(sdk.amount) !== Number(row.amount_paise))
      ) {
        throw new Error('Gateway SDK session does not match the checkout');
      }
      await sequelize.query(
        `INSERT INTO hdfc_sdk_sessions (order_id, sdk_payload, client_id)
         VALUES (:id, CAST(:payload AS jsonb), :client)
         ON CONFLICT (order_id) DO UPDATE
           SET sdk_payload = EXCLUDED.sdk_payload,
               client_id = EXCLUDED.client_id,
               created_at = now()`,
        {
          replacements: {
            id: row.id,
            payload: JSON.stringify(result.sdk_payload),
            client: env.HDFC_CLIENT_ID,
          },
          logging: false,
        },
      );
    }
    await sequelize.query(
      "UPDATE product_checkouts SET session_state='ready', payment_url=:url, updated_at=now() WHERE id=:id",
      { replacements: { id: row.id, url } },
    );
    row.payment_url = url;
  } catch (error) {
    const rejected = [401, 403].includes(error.gatewayStatus);
    await sequelize.query(
      'UPDATE product_checkouts SET session_state=:state, last_error=:error, updated_at=now() WHERE id=:id',
      {
        replacements: {
          id: row.id,
          state: rejected ? 'created' : 'unknown',
          error: rejected
            ? 'Gateway authentication rejected'
            : 'Gateway session unverified',
        },
      },
    );
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      502,
      'Could not open HDFC payment. Please try again in a moment.',
    );
  }

  row = await findSubscriptionCheckout(row.id, customer.id);
  res
    .status(row.payment_url ? 201 : 202)
    .json({ data: await buildCheckoutResponse(row, customer.id) });
}

// GET /api/app/senior-living/subscription/checkout/:id
export async function getSubscriptionCheckout(req, res) {
  const customerId = req.credential.id;
  const row = await findSubscriptionCheckout(req.validatedParams.id, customerId);
  const synced = await syncOrder(row);
  res.json({ data: await buildCheckoutResponse(synced, customerId) });
}

// POST /api/app/senior-living/subscription/checkout/:id/payment-confirmation
export async function confirmSubscriptionPayment(req, res) {
  const customerId = req.credential.id;
  const row = await findSubscriptionCheckout(req.validatedParams.id, customerId);
  if (checkoutPaymentProvider(row) !== 'razorpay') {
    throw new HttpError(409, 'Subscription checkout is not assigned to Razorpay.');
  }
  const evidence = await resolvePaymentGateway('razorpay').getPaymentStatus({
    checkout: row,
    confirmation: req.validated,
  });
  const settled = await settleRazorpay(row, evidence);
  res.json({ data: await buildCheckoutResponse(settled, customerId) });
}

// POST /api/app/senior-living/subscription/admission-confirm
export async function confirmAdmission(req, res) {
  const customerId = req.auth.userId;
  const { homeId, notes } = req.validated;

  const updated = await sequelize.transaction(async (transaction) => {
    const [sub] = await sequelize.query(
      `SELECT id, unlocked_home_ids, admission_status
       FROM oldagehome.senior_living_subscriptions
       WHERE customer_id = :customerId
         AND status = 'active'
         AND expires_at > NOW()
         AND (NOT is_test OR :allowTest)
       ORDER BY expires_at DESC
       LIMIT 1
       FOR UPDATE`,
      {
        replacements: { customerId, allowTest: allowTestSubscriptions() },
        type: QueryTypes.SELECT,
        transaction,
      },
    );

    if (!sub) {
      throw new HttpError(404, 'No active senior living subscription found');
    }

    const unlocked = Array.isArray(sub.unlocked_home_ids) ? sub.unlocked_home_ids : [];
    if (!unlocked.includes(homeId)) {
      throw new HttpError(
        400,
        'Selected home is not part of your unlocked subscription homes',
      );
    }

    const [row] = await sequelize.query(
      `UPDATE oldagehome.senior_living_subscriptions
       SET admission_home_id = :homeId,
           admission_status = 'reported',
           admission_reported_at = NOW(),
           admission_notes = COALESCE(:notes, admission_notes),
           refund_status = CASE WHEN refund_status = 'none' THEN 'pending' ELSE refund_status END,
           updated_at = NOW()
       WHERE id = :id
       RETURNING id, plan_code, amount_paise, duration_months, unlock_limit,
                 search_radius_km, area, city, state, pin_code, unlocked_home_ids,
                 status, is_test, starts_at, expires_at, admission_home_id,
                 admission_status, admission_reported_at, refund_status, refund_reference`,
      {
        replacements: { id: sub.id, homeId, notes: notes ?? null },
        type: QueryTypes.SELECT,
        transaction,
      },
    );

    return row;
  });

  res.json({ data: serializeSubscription(updated) });
}

// POST /api/app/senior-living/enquiries (optional auth, restricted to unlocked homes)
export async function createEnquiry(req, res) {
  const {
    homeId,
    name,
    phone,
    email,
    residentRelation,
    serviceInterested,
    preferredVisitDate,
    message,
  } = req.validated;
  const customerId = req.auth?.userId ?? null;

  const [[home], unlockedIds] = await Promise.all([
    sequelize.query(
      `SELECT c.id::text AS id
       FROM oldagehome.poc_client c
       JOIN oldagehome.poc_admin a ON a.id = c.id
       WHERE c.id = :homeId
         AND c.status = 'ACTIVE'
         AND a.status = 'ACTIVE'
         AND a.deleted_at IS NULL`,
      { replacements: { homeId }, type: QueryTypes.SELECT },
    ),
    getUnlockedHomeIds(customerId),
  ]);

  if (!home) throw new HttpError(404, 'Old age home not found');
  if (!unlockedIds.has(home.id)) {
    return res.status(403).json({
      error: 'Subscription required to enquire about this home',
      code: 'SUBSCRIPTION_REQUIRED',
    });
  }

  const [created] = await sequelize.query(
    `INSERT INTO oldagehome.senior_living_enquiries (
       customer_id, home_id, contact_name, contact_phone, contact_email,
       resident_relation, service_interested, preferred_visit_date, message
     ) VALUES (
       :customerId, :homeId, :name, :phone, :email,
       :residentRelation, :serviceInterested, :preferredVisitDate, :message
     )
     RETURNING id, status, created_at`,
    {
      replacements: {
        customerId,
        homeId,
        name,
        phone,
        email,
        residentRelation,
        serviceInterested,
        preferredVisitDate: preferredVisitDate ?? null,
        message: message ?? null,
      },
      type: QueryTypes.SELECT,
    },
  );

  res.status(201).json({
    data: {
      id: created.id,
      status: created.status,
      createdAt: created.created_at,
    },
  });
}

// GET /api/app/senior-living/enquiries (customer auth required)
export async function listEnquiries(req, res) {
  const customerId = req.auth.userId;
  const rows = await sequelize.query(
    `SELECT e.id, e.home_id, h.home_name, h.city, h.state,
            e.contact_name, e.contact_phone, e.contact_email,
            e.resident_relation, e.service_interested,
            e.preferred_visit_date, e.message, e.status,
            e.created_at, e.updated_at
     FROM oldagehome.senior_living_enquiries e
     LEFT JOIN oldagehome.poc_client h ON h.id = e.home_id
     WHERE e.customer_id = :customerId
     ORDER BY e.created_at DESC`,
    { replacements: { customerId }, type: QueryTypes.SELECT },
  );

  res.json({
    data: rows.map((r) => ({
      id: r.id,
      homeId: r.home_id,
      homeName: r.home_name ?? null,
      city: r.city ?? null,
      state: r.state ?? null,
      name: r.contact_name,
      phone: r.contact_phone,
      email: r.contact_email,
      residentRelation: r.resident_relation,
      serviceInterested: r.service_interested,
      preferredVisitDate: r.preferred_visit_date,
      message: r.message,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  });
}
