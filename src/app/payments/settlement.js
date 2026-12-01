import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { reserveStock, settleStock } from '../orders/inventory.js';
import {
  activateSubscriptionForOrder,
  failSubscriptionForOrder,
} from '../senior-living/senior-living.service.js';
import { paise } from './amount.js';

export function isTestCheckout(row) {
  return (
    row.payload?.paymentEnvironment === 'sandbox' || row.payload?.isTestOrder === true
  );
}

// Called under the checkout row lock, in the same transaction as stock settlement.
export async function promoteCheckout(id, transaction) {
  const [promoted] = await sequelize.query(
    `INSERT INTO orders(id,customer_id,request_key,fingerprint,amount_paise,currency,payment_status,session_state,payment_url,payment_expiry,payload,transaction_id,last_error,created_at,updated_at,stock_state,payment_checked_at,order_number)
       SELECT id,customer_id,request_key,fingerprint,amount_paise,currency,payment_status,session_state,payment_url,payment_expiry,payload,transaction_id,last_error,created_at,updated_at,stock_state,payment_checked_at,order_number FROM product_checkouts WHERE id=:id AND payment_status IN ('CHARGED','COD')
       AND COALESCE(payload->>'paymentEnvironment','')<>'sandbox' AND COALESCE(payload->>'isTestOrder','false')<>'true' AND COALESCE(payload->>'fulfillmentBlocked','false')<>'true'
     ON CONFLICT(id) DO UPDATE SET payment_status=EXCLUDED.payment_status,stock_state=EXCLUDED.stock_state,
       payload=EXCLUDED.payload,payment_url=EXCLUDED.payment_url,transaction_id=EXCLUDED.transaction_id,updated_at=EXCLUDED.updated_at RETURNING id`,
    { replacements: { id }, type: QueryTypes.SELECT, transaction },
  );
  if (!promoted) return;
  const [checkout] = await sequelize.query(
    'SELECT payload FROM product_checkouts WHERE id=:id',
    { replacements: { id }, type: QueryTypes.SELECT, transaction },
  );
  for (const item of checkout.payload.items) {
    await sequelize.query(
      'INSERT INTO order_details(order_id,product_id,quantity,unit_price_paise,snapshot' +
        ',independent_product_id' +
        ') VALUES(:id,:product,:qty,:unit,CAST(:snapshot AS jsonb)' +
        ',:exactProduct' +
        ') ON CONFLICT(order_id,product_id) DO NOTHING',
      {
        replacements: {
          id,
          product: item.id,
          exactProduct: item.snapshot.productId ?? null,
          qty: item.quantity,
          unit: paise(item.snapshot.price),
          snapshot: JSON.stringify(item.snapshot),
        },
        transaction,
      },
    );
  }
}

// verifyLocked verifies gateway evidence against the locked checkout and may
// persist observations in this transaction. Fetch network evidence beforehand.
// It returns { status, transactionId, pendingPaymentUrl } for verified evidence.
export async function settleVerifiedPayment(id, verifyLocked) {
  return sequelize.transaction(async (transaction) => {
    const [row] = await sequelize.query(
      'SELECT * FROM product_checkouts WHERE id=:id FOR UPDATE',
      {
        replacements: { id },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    if (!row) throw new HttpError(404, 'Order not found');
    if (row.payment_status === 'COD') return row;
    const payment = await verifyLocked(row, transaction);
    if (!['CHARGED', 'FAILED', 'PENDING'].includes(payment.status))
      throw new Error('Invalid verified payment status');
    if (row.payment_status === 'CHARGED') return row;
    return applySettlement(row, payment, transaction);
  });
}

async function applySettlement(row, { status, transactionId, pendingPaymentUrl }, transaction) {
  const { id } = row;
  const isSubscription = row.payload?.kind === 'senior_living_subscription';
  let stock = isSubscription ? 'subscription' : row.stock_state;
  const testOrder = isTestCheckout(row);
  if (!isSubscription) {
    const legacyItems = !Array.isArray(row.payload?.items) || row.payload.items.some(item => !/^product:\d+$/.test(item.id));
    if (legacyItems && status !== 'PENDING' && (stock === 'reserved' || stock === 'released')) {
      stock = 'review';
    }
    if (!legacyItems && testOrder && stock === 'reserved' && status !== 'PENDING') {
      await settleStock(row.id, false, transaction);
      stock = 'released';
    }
    if (status === 'CHARGED' && row.payload?.cancelled) {
      stock = 'review';
    } else if (status === 'CHARGED' && !testOrder) {
      if (stock === 'released') {
        try {
          await reserveStock(row.id, row.payload.items, transaction);
          stock = 'reserved';
        } catch (error) {
          if (![409, 422].includes(error.status)) throw error;
          stock = 'review';
        }
      }
      if (stock === 'reserved') {
        await settleStock(row.id, true, transaction);
        stock = 'deducted';
      }
      // Old orders predate inventory tracking: never silently deduct them twice.
      else if (stock === 'legacy') stock = 'review';
    } else if (status === 'FAILED' && stock === 'reserved') {
      await settleStock(row.id, false, transaction);
      stock = 'released';
    }
  }
  // A stale pending response must not revive an already failed payment link.
  if (row.payment_status === 'FAILED' && status === 'PENDING') return row;
  const label =
    status === 'CHARGED'
      ? stock === 'review'
        ? 'Payment received - stock review'
        : 'Confirmed'
      : status === 'FAILED'
        ? 'Cancelled'
        : 'Payment pending';
  const payment =
    status === 'CHARGED' ? 'Paid' : status === 'FAILED' ? 'Failed' : 'Pending';
  const payload = {
    ...row.payload,
    isTestOrder: testOrder,
    fulfillmentBlocked:
      isSubscription
        ? row.payload?.cancelled === true
        : testOrder || stock === 'review' || row.payload?.cancelled === true,
    status:
      !isSubscription && testOrder && status === 'CHARGED'
        ? 'Test payment successful - not for fulfilment'
        : label,
    paymentStatus: payment,
  };
  const url =
    status === 'FAILED' || status === 'CHARGED'
      ? null
      : pendingPaymentUrl || row.payment_url;
  await sequelize.query(
    'UPDATE product_checkouts SET payment_status=:status,stock_state=:stock,transaction_id=:txn,payment_url=:url,payload=CAST(:payload AS jsonb),payment_checked_at=now(),updated_at=now() WHERE id=:id',
    {
      replacements: {
        id,
        status,
        stock,
        txn: transactionId,
        url,
        payload: JSON.stringify(payload),
      },
      transaction,
    },
  );
  if (isSubscription) {
    if (status === 'CHARGED' && !row.payload?.cancelled) {
      await activateSubscriptionForOrder(id, transaction, { isTest: testOrder });
    } else if (status === 'FAILED') {
      await failSubscriptionForOrder(id, transaction);
    }
  } else if (status === 'CHARGED' && !testOrder) {
    await promoteCheckout(id, transaction);
  }
  return {
    ...row,
    payment_status: status,
    stock_state: stock,
    payload,
    payment_url: url,
  };
}
