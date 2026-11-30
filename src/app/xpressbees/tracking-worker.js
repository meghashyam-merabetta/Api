import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { syncTracking, courierProvider, trackingStatus } from './shipments.js';

export function startCourierTracking() {
  if (!(env.XPRESSBEES_TOKEN || (env.XPRESSBEES_EMAIL && env.XPRESSBEES_PASSWORD))) return () => {};
  let running = false, stopped = false;
  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      await sequelize.query("UPDATE product_returns SET status='pickup_unknown',updated_at=now() WHERE status='pickup_submitting' AND updated_at<now()-interval '2 minutes'");
      const rows = await sequelize.transaction(async transaction => {
        const claimed = await sequelize.query(`SELECT order_id,awb FROM xpressbees_shipments
          WHERE state='booked' AND awb IS NOT NULL AND tracking_status IS DISTINCT FROM 'delivered'
          AND (tracking_checked_at IS NULL OR tracking_checked_at < now()-interval '15 minutes')
          ORDER BY tracking_checked_at NULLS FIRST LIMIT 20 FOR UPDATE SKIP LOCKED`, { type: QueryTypes.SELECT, transaction });
        for (const row of claimed) await sequelize.query('UPDATE xpressbees_shipments SET tracking_checked_at=now() WHERE order_id=:id', { replacements: { id: row.order_id }, transaction });
        return claimed;
      });
      for (const row of rows) {
        if (stopped) break;
        try { await syncTracking(row.order_id, row.awb); }
        catch { logger.warn({ orderId: row.order_id }, 'Courier tracking refresh deferred'); }
      }
      const returns = await sequelize.transaction(async transaction => {
        const claimed = await sequelize.query("SELECT order_id,reverse_awb,reverse_order_number FROM product_returns WHERE status='pickup_booked' AND updated_at < now()-interval '15 minutes' ORDER BY updated_at LIMIT 20 FOR UPDATE SKIP LOCKED", { type: QueryTypes.SELECT, transaction });
        for (const row of claimed) await sequelize.query('UPDATE product_returns SET updated_at=now() WHERE order_id=:id', { replacements: { id: row.order_id }, transaction });
        return claimed;
      });
      for (const row of returns) {
        if (stopped) break;
        try {
          const data = await courierProvider().track(row.reverse_awb);
          if (String(data?.awb_number || '') === row.reverse_awb && String(data?.order_number || '') === row.reverse_order_number && trackingStatus(data) === 'delivered')
            await sequelize.query("UPDATE product_returns SET status='courier_delivered',updated_at=now() WHERE order_id=:id AND reverse_awb=:awb AND status='pickup_booked'", { replacements: { id: row.order_id, awb: row.reverse_awb } });
        } catch { logger.warn({ orderId: row.order_id }, 'Return tracking refresh deferred'); }
      }
    } catch { logger.error('Courier tracking worker failed'); }
    finally { running = false; }
  }
  const timer = setInterval(() => void tick(), 60000).unref();
  return () => { stopped = true; clearInterval(timer); };
}
