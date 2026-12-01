import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { syncOrder } from './orders.controller.js';
import { logger } from '../../config/logger.js';
import { processRazorpayWebhook } from '../razorpay/reconcile.js';

export function startPaymentReconciliation() {
  let running = false,
    stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      try { await processRazorpayWebhook(); }
      catch { logger.warn('Razorpay webhook processing deferred'); }
      // A process may die after sending the bank request. Recover by status lookup,
      // never by blindly submitting a second session.
      await sequelize.query("UPDATE product_checkouts SET session_state='unknown',updated_at=now() WHERE session_state='submitting' AND updated_at<now()-interval '2 minutes'");
      await sequelize.query("DELETE FROM hdfc_sdk_sessions WHERE created_at<now()-interval '1 hour'", { logging: false });
      // Claim a small batch so multiple API processes do not poll the same order.
      const rows = await sequelize.transaction(async (transaction) => {
        const claimed = await sequelize.query(
          `SELECT * FROM product_checkouts WHERE stock_state IN ('reserved','released','subscription')
           AND payment_status<>'CHARGED' AND COALESCE(payload->>'reconciliationCancelled','false')<>'true'
           AND (CASE WHEN payload->>'paymentProvider'='razorpay'
                THEN payload->>'gatewayOrderId' IS NOT NULL
                ELSE created_at>now()-interval '7 days' END)
           AND (payment_checked_at IS NULL OR payment_checked_at<now()-interval '2 minutes')
           ORDER BY payment_checked_at NULLS FIRST,created_at LIMIT 5 FOR UPDATE SKIP LOCKED`,
          { type: QueryTypes.SELECT, transaction },
        );
        for (const row of claimed)
          await sequelize.query(
            'UPDATE product_checkouts SET payment_checked_at=now() WHERE id=:id',
            { replacements: { id: row.id }, transaction },
          );
        return claimed;
      });
      for (const row of rows) {
        if (stopped) break;
        try {
          await syncOrder(row);
        } catch {
          logger.warn(
            { orderId: row.id },
            'Payment reconciliation deferred; stock unchanged',
          );
        }
      }
    } catch {
      logger.error('Payment reconciliation failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), 30000).unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
