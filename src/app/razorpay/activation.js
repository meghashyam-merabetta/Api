import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';
import { accountFor } from './client.js';
import { webhookScope } from './webhook.js';

export async function requireRazorpayActivation(transaction) {
  if (!env.RAZORPAY_ENABLED || !webhookScope())
    throw new HttpError(503, 'Razorpay checkout is unavailable.');
  const [schema] = await sequelize.query(
    `SELECT to_regclass('public.checkout_gateway_payments') IS NOT NULL
        AND to_regclass('public.payment_webhook_events') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM (VALUES
            ('product_checkouts_razorpay_order_uidx','product_checkouts'),
            ('checkout_gateway_payments_one_winner_idx','checkout_gateway_payments')
          ) AS expected(index_name,table_name)
          WHERE NOT EXISTS (SELECT 1 FROM pg_index
            WHERE indexrelid=to_regclass('public.'||expected.index_name)
              AND indrelid=to_regclass('public.'||expected.table_name)
              AND indisvalid AND indisready AND indisunique)
        )
        AND EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid=to_regclass('public.product_checkouts')
            AND conname='product_checkouts_razorpay_metadata_check' AND convalidated)
        AS ready`,
    { type: QueryTypes.SELECT, transaction, logging: false },
  );
  if (!schema?.ready) throw new HttpError(503, 'Razorpay checkout schema is not ready.');
}

export function razorpayLaunchData(checkout) {
  const account = accountFor(checkout);
  return { key: account.key_id, order_id: checkout.payload.gatewayOrderId,
    amount: Number(checkout.amount_paise), currency: checkout.currency };
}
