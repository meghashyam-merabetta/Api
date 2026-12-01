import { readPricingSettings, chargeBelow } from '../pricing/settings.js';
import { formatAddress } from '../../shared/address.js';
import { createHash, randomUUID } from 'node:crypto';
import { recordProviderCall } from '../../shared/provider-log.js';
import { nextOrderId } from './order-number.js';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { env } from '../../config/env.js';
import { paymentUrl, requireGateway } from '../hdfc/client.js';
import { paise } from '../payments/amount.js';
import { checkoutPaymentProvider, newCheckoutPaymentProvider, resolvePaymentGateway } from '../payments/gateways.js';
import { settleRazorpay } from '../razorpay/settle.js';
import { razorpayLaunchData, requireRazorpayActivation } from '../razorpay/activation.js';
import { isTestCheckout, promoteCheckout, settleVerifiedPayment } from '../payments/settlement.js';
import { resolveCoupon } from '../coupons/routes.js';
import { couponDiscount } from '../coupons/pricing.js';
import { reserveStock, settleStock } from './inventory.js';
import { sellableProduct } from '../products/catalog.js';
import { paymentReturnUrl } from '../hdfc/return-token.js';
export { isTestCheckout };
export { paise };
export { verifiedStatus, isSandboxPayment, isLivePayment } from '../hdfc/payment-strategy.js';
export async function findOrder(id, customer) {
  const [row] = await sequelize.query(
    'SELECT * FROM product_checkouts WHERE id=:id' +
      (customer ? ' AND customer_id=:customer' : ''),
    { replacements: { id, customer }, type: QueryTypes.SELECT },
  );
  if (!row) throw new HttpError(404, 'Order not found');
  return row;
}
export async function syncOrder(row, { force = false, expectedProvider } = {}) {
  const provider = checkoutPaymentProvider(row);
  if (expectedProvider && provider !== expectedProvider && provider !== null)
    throw new HttpError(409, 'Checkout belongs to a different payment provider.');
  if (row.payment_status === 'COD') return row;
  if (!provider) return row;
  if (provider === 'razorpay') {
    if (!row.payload.gatewayOrderId) return row;
    const evidence = await resolvePaymentGateway(provider).getPaymentStatus({ checkout: row });
    return settleRazorpay(row, evidence);
  }
  if (row.payment_status === 'CHARGED' && !force) return row;
  const { evidence: data, status } = await resolvePaymentGateway('hdfc').reconcilePayment({ checkout: row });
  if (row.payment_status === 'CHARGED' && status !== 'CHARGED')
    throw new HttpError(
      409,
      'Payment status changed. Please contact support before fulfilment.',
    );
  await applyPaymentStatus(row.id, data);

  return findOrder(row.id, row.customer_id);
}
export async function applyPaymentStatus(id, data) {
  return settleVerifiedPayment(id, (checkout) => {
    if (checkoutPaymentProvider(checkout) !== 'hdfc')
      throw new HttpError(409, 'Checkout belongs to a different payment provider.');
    return {
      status: resolvePaymentGateway('hdfc').verifyPayment({ checkout }, data),
      transactionId: typeof data.txn_id === 'string' ? data.txn_id : null,
      pendingPaymentUrl: paymentUrl(data.payment_links?.web),
    };
  });
}
export function orderView(row) {
  const payload = { ...row.payload };
  delete payload.gatewayAccountRef;
  const razorpay = payload.paymentProvider === 'razorpay';
  if (payload.paymentProvider === 'hdfc') delete payload.paymentProvider;
  return {
    ...payload,
    ...(row.payment_status === 'FAILED' ? { status: 'Cancelled', paymentStatus: 'Failed' } : {}),
    orderNumber: row.order_number || row.id,
    isTestOrder: isTestCheckout(row),
    fulfillmentBlocked:
      isTestCheckout(row) ||
      row.payload?.fulfillmentBlocked === true ||
      row.stock_state === 'review',
    paymentReturnUrl: razorpay ? null : row.payload?.paymentReturnUrl || env.HDFC_RETURN_URL || null,
    receiptUrl: !razorpay && row.payment_status === 'CHARGED' ? paymentReturnUrl(row) : null,
    paymentUrl: ['CHARGED', 'FAILED'].includes(row.payment_status)
      ? null
      : paymentUrl(row.payment_url),
  };
}
export function paymentGatewayMode(req) {
  return typeof req.get === 'function' && req.get('x-app-client') !== 'native' ? 'basic' : 'jwt';
}
export async function createOrder(req, res) {
  const b = req.validated;
  const cod = b.paymentMethod === 'cod';
  const provider = newCheckoutPaymentProvider(req);
  const environment = provider === 'razorpay' ? env.RAZORPAY_ENVIRONMENT : env.HDFC_ENVIRONMENT;
  const testOrder = environment === 'sandbox';
  const gatewayAuthMode = paymentGatewayMode(req);
  async function requireHdfc() {
    try { requireGateway(gatewayAuthMode); }
    catch (error) {
      await recordProviderCall({ provider: 'hdfc', providerRequestId: randomUUID(), endpoint: '/session', method: 'POST', failure: 'gateway_configuration_error', responseBody: JSON.stringify({ environment: env.HDFC_ENVIRONMENT, stage: 'configuration', reason: error.message }) });
      throw error;
    }
  }
  const customer = req.credential;
  if (!customer.phone || !customer.email)
    throw new HttpError(
      422,
      'Add your mobile number and email to your profile before payment.',
    );
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        ...b,
        requestKey: undefined,
        items: [...b.items].sort((a, b) => a.id.localeCompare(b.id)),
      }),
    )
    .digest('hex');
  let row;
  let hdfcChecked = false;
  await sequelize.transaction(async (transaction) => {
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', {
      replacements: { key: 'product-order:' + customer.id },
      transaction,
    });
    const [old] = await sequelize.query(
      "SELECT * FROM product_checkouts WHERE customer_id=:customer AND (request_key=:key OR (fingerprint=:fingerprint AND payment_status NOT IN ('CHARGED','FAILED','COD'))) ORDER BY (request_key=:key) DESC LIMIT 1",
      {
        replacements: { customer: customer.id, key: b.requestKey, fingerprint },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    if (old) {
      if (old.fingerprint !== fingerprint)
        throw new HttpError(409, 'This checkout request contains different details.');
      row = old;
      return;
    }
    if (provider === 'razorpay') await requireRazorpayActivation(transaction);
    if (provider === 'hdfc') {
      await requireHdfc();
      hdfcChecked = true;
    }
    const items = [];
    let subtotal = 0;
    for (const item of b.items) {
      if (
        item.id === 'product:78' ||
        item.id.toUpperCase() === env.SENIOR_LIVING_PRODUCT_CODE.toUpperCase()
      ) {
        throw new HttpError(
          400,
          'Senior Living subscriptions must be purchased via /api/app/senior-living/subscription/checkout.',
        );
      }
      const product = await sellableProduct(item.id, item.quantity, transaction);
      if (product.sku === env.SENIOR_LIVING_PRODUCT_CODE) {
        throw new HttpError(
          400,
          'Senior Living subscriptions must be purchased via /api/app/senior-living/subscription/checkout.',
        );
      }
      const unit = paise(product.price);
      subtotal += unit * item.quantity;
      items.push({ ...item, snapshot: product });
    }
    const coupon = await resolveCoupon(b.couponCode, 'products', transaction);
    const discount = couponDiscount(subtotal, coupon);
    const pricingSettings = await readPricingSettings(transaction);
    const delivery = chargeBelow(
      subtotal,
      pricingSettings.product_delivery_below_paise,
      pricingSettings.product_delivery_charge_paise,
    );
    const handling = chargeBelow(
      subtotal,
      pricingSettings.product_handling_below_paise,
      pricingSettings.product_handling_charge_paise,
    );
    const total = subtotal - discount + delivery + handling;
    const id = await nextOrderId(transaction);
    const payload = {
      id,
      kind: 'products',
      inventorySchema: 'team-v1',
      paymentReturnUrl: provider === 'razorpay' ? null : paymentReturnUrl({ id }),
      date: new Date().toISOString(),
      status: cod
        ? testOrder
          ? 'Test order - not for fulfilment'
          : 'Confirmed'
        : 'Payment pending',
      paymentMethod: cod ? 'cod' : 'online',
      ...(provider ? { paymentProvider: provider } : {}),
      paymentEnvironment: environment,
      ...(provider === 'razorpay' ? { gatewayAccountRef: env.RAZORPAY_ACCOUNT_REF } : {}),
      gatewayAuthMode,
      isTestOrder: testOrder,
      fulfillmentBlocked: testOrder,
      paymentStatus: cod ? 'Cash on delivery' : 'Pending',
      total: total / 100,
      subtotal: subtotal / 100,
      discount: discount / 100,
      couponCode: coupon?.code || null,
      coupon,
      delivery: delivery / 100,
      handling: handling / 100,
      pricingSettings,
      items,
      address: formatAddress(b.address),
      addressSnapshot: structuredClone(b.address),
      deliveryNotes: b.notes,
      orderedBy: {
        name:
          customer.name ||
          [customer.firstName, customer.lastName].filter(Boolean).join(' '),
        phone: customer.phone,
        email: customer.email,
      },
      slot: '',
      deliveryAddress: b.address,
    };
    await sequelize.query(
      'INSERT INTO product_checkouts(id,order_number,customer_id,request_key,fingerprint,amount_paise,payload,stock_state) VALUES(:id,:id,:customer,:key,:fingerprint,:amount,CAST(:payload AS jsonb),:stock)',
      {
        replacements: {
          id,
          customer: customer.id,
          key: b.requestKey,
          fingerprint,
          amount: total,
          stock: testOrder ? 'released' : 'reserved',
          payload: JSON.stringify(payload),
        },
        transaction,
      },
    );
    if (!testOrder) await reserveStock(id, items, transaction);
    if (cod) {
      if (!testOrder) await settleStock(id, true, transaction);
      await sequelize.query(
        "UPDATE product_checkouts SET payment_status='COD',session_state='not_required',stock_state=:stock WHERE id=:id",
        { replacements: { id, stock: testOrder ? 'released' : 'deducted' }, transaction },
      );
    }
    if (cod && !testOrder) await promoteCheckout(id, transaction);
    row = {
      id,
      customer_id: customer.id,
      payload,
      amount_paise: total,
      currency: 'INR',
      payment_status: cod ? 'COD' : 'NEW',
      session_state: 'created',
    };
  });
  if (checkoutPaymentProvider(row) === 'razorpay') {
    if (['CHARGED', 'FAILED'].includes(row.payment_status)) return res.json(orderView(row));
    if (!env.RAZORPAY_ENABLED || !['ready', 'created'].includes(row.session_state))
      return res.status(202).json(orderView(row));
    await requireRazorpayActivation();
    if (row.session_state === 'ready' && row.payload.gatewayOrderId)
      return res.json({ ...orderView(row), razorpay: razorpayLaunchData(row) });
    const launch = await resolvePaymentGateway('razorpay').createPayment({ checkout: row });
    row = await findOrder(row.id, customer.id);
    if (row.payment_status === 'CHARGED') return res.json(orderView(row));
    return res.status(201).json({ ...orderView(row), razorpay: launch });
  }
  if (['CHARGED', 'FAILED', 'COD'].includes(row.payment_status) || row.payment_url)
    return res.json(orderView(row));
  if (!hdfcChecked) await requireHdfc();
  // A previous timeout may have created a gateway session. Check it before retrying.
  if (row.session_state === 'unknown') {
    try {
      row = await syncOrder(row);
      if (row.payment_url || ['CHARGED', 'FAILED'].includes(row.payment_status))
        return res.json(orderView(row));
      throw new HttpError(
        503,
        'Payment is still being verified. Your cart is unchanged. Please try again later.',
      );
    } catch (error) {
      if (error.gatewayStatus !== 404) throw error;
      await sequelize.query(
        "UPDATE product_checkouts SET session_state='created',last_error=NULL WHERE id=:id AND session_state='unknown'",
        { replacements: { id: row.id } },
      );
    }
  }
  const claim = await sequelize.query(
    "UPDATE product_checkouts SET session_state='submitting',updated_at=now() WHERE id=:id AND session_state='created' RETURNING id",
    { replacements: { id: row.id }, type: QueryTypes.SELECT },
  );
  if (!claim.length) return res.status(202).json(orderView(row));
  try {
    const result = await resolvePaymentGateway('hdfc').createPayment({ checkout: row, customer });
    const url = paymentUrl(result.payment_links?.web);
    if (result.order_id !== row.id || !url) throw Error('Invalid gateway session');
    if (result.sdk_payload && typeof result.sdk_payload === 'object' && result.sdk_payload.payload) {
      const sdk = result.sdk_payload.payload;
      if (sdk.orderId !== row.id || sdk.clientId !== env.HDFC_CLIENT_ID || sdk.merchantId !== env.HDFC_MERCHANT_ID
        || sdk.action !== 'paymentPage' || (sdk.amount !== undefined && paise(sdk.amount) !== Number(row.amount_paise)))
        throw Error('Gateway SDK session does not match the checkout');
      await sequelize.query(
        `INSERT INTO hdfc_sdk_sessions(order_id,sdk_payload,client_id) VALUES(:id,CAST(:payload AS jsonb),:client)
         ON CONFLICT(order_id) DO UPDATE SET sdk_payload=EXCLUDED.sdk_payload,client_id=EXCLUDED.client_id,created_at=now()`,
        { replacements: { id: row.id, payload: JSON.stringify(result.sdk_payload), client: env.HDFC_CLIENT_ID }, logging: false },
      );
    }
    await sequelize.query(
      "UPDATE product_checkouts SET session_state='ready',payment_url=:url,updated_at=now() WHERE id=:id",
      { replacements: { id: row.id, url } },
    );
    row.payment_url = url;
  } catch (error) {
    const rejected = [401, 403].includes(error.gatewayStatus);
    await sequelize.query(
      'UPDATE product_checkouts SET session_state=:state,last_error=:error,updated_at=now() WHERE id=:id',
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
      'Could not open HDFC payment. Your cart is unchanged. Please try again later.',
    );
  }
  row = await findOrder(row.id, customer.id);
  res.status(row.payment_url ? 201 : 202).json(orderView(row));
}
export async function getOrder(req, res) {
  const row = await findOrder(req.validatedParams.id, req.credential.id);
  res.json(orderView(await syncOrder(row)));
}
export async function confirmOrderPayment(req, res) {
  const row = await findOrder(req.validatedParams.id, req.credential.id);
  if (checkoutPaymentProvider(row) !== 'razorpay')
    throw new HttpError(409, 'Checkout is not assigned to Razorpay.');
  const evidence = await resolvePaymentGateway('razorpay').getPaymentStatus({
    checkout: row, confirmation: req.validated,
  });
  res.json(orderView(await settleRazorpay(row, evidence)));
}
export async function getPaymentSession(req, res) {
  res.set('Cache-Control', 'no-store');
  const row = await findOrder(req.validatedParams.id, req.credential.id);
  if (checkoutPaymentProvider(row) === 'razorpay')
    throw new HttpError(409, 'This checkout does not have an HDFC payment session.');
  if (['CHARGED', 'FAILED', 'COD'].includes(row.payment_status)) {
    throw new HttpError(409, 'This order is not available for payment. Refresh its status.');
  }
  const [session] = await sequelize.query(
    `SELECT sdk_payload,client_id FROM hdfc_sdk_sessions
     WHERE order_id=:id AND created_at > now() - interval '10 minutes'`,
    { replacements: { id: row.id }, type: QueryTypes.SELECT },
  );
  const payload = session?.sdk_payload;
  const expiries = [payload?.expiry, payload?.payload?.clientAuthTokenExpiry].filter(value => value !== undefined && value !== null);
  const expired = expiries.some(value => !Number.isFinite(Date.parse(value)) || Date.parse(value) <= Date.now() + 30000);
  res.json({ orderId: row.id, sdkPayload: expired ? null : payload || null, clientId: session?.client_id || null });
}
export async function listOrders(req, res) {
  const rows = await sequelize.query(
    `SELECT * FROM orders WHERE customer_id=:id AND payment_status IN ('CHARGED','COD')
       AND COALESCE(payload->>'paymentEnvironment','')<>'sandbox' AND COALESCE(payload->>'isTestOrder','false')<>'true'
     UNION ALL
     SELECT * FROM product_checkouts c WHERE customer_id=:id
       AND COALESCE(c.payload->>'kind', 'products') = 'products'
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=c.id AND o.payment_status IN ('CHARGED','COD')
         AND COALESCE(o.payload->>'paymentEnvironment','')<>'sandbox' AND COALESCE(o.payload->>'isTestOrder','false')<>'true')
     ORDER BY created_at DESC`,
    { replacements: { id: req.credential.id }, type: QueryTypes.SELECT },
  );
  res.json({ data: rows.map(orderView) });
}
