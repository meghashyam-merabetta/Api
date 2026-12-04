import { QueryTypes } from 'sequelize';
import { createHash } from 'node:crypto';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { courierProvider, trackingStatus, shipmentPayload, shipmentResponse } from '../../app/xpressbees/shipments.js';
import { returnView as view } from '../../app/xpressbees/returns.js';

const opts = replacements => ({ replacements, type: QueryTypes.SELECT });
const queryOptions = opts;
const client = courierProvider;
const validAwb = value => typeof value === 'string' && /^[a-z0-9-]{1,60}$/i.test(value);
export const getShipment = (req, res) => shipmentResponse(req, res);

export async function listShipments(req, res, dependencies = {}) {
  const db = dependencies.db || sequelize;
  const { page, limit } = req.validatedQuery;
  const replacements = { limit, offset: (page - 1) * limit };
  const [count] = await db.query("SELECT count(*)::int AS total FROM orders WHERE payment_status IN ('COD', 'CHARGED')", opts({}));
  const data = await db.query(`SELECT o.id AS "orderId", o.created_at AS "createdAt", o.payment_status AS "paymentStatus",
    o.amount_paise AS "amountPaise", o.payload->>'status' AS "orderStatus", o.payload#>>'{orderedBy,name}' AS "customerName",
    (COALESCE(o.payload->>'paymentEnvironment','')='sandbox' OR COALESCE(o.payload->>'isTestOrder','false')='true') AS "isTestOrder",
    COALESCE(s.state,'not_created') AS state, s.awb, s.courier_name AS "courierName", s.tracking_status AS "trackingStatus"
    FROM orders o LEFT JOIN xpressbees_shipments s ON s.order_id=o.id
    WHERE o.payment_status IN ('COD', 'CHARGED') ORDER BY o.created_at DESC,o.id DESC LIMIT :limit OFFSET :offset`, opts(replacements));
  const total = Number(count.total);
  res.set('Cache-Control', 'no-store');
  res.json({ data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasNext: page * limit < total } });
}

export async function createShipment(req, res) {
  const [row] = await sequelize.query('SELECT * FROM orders WHERE id=:id', queryOptions({ id: req.validatedParams.id }));
  if (!row) throw new HttpError(404, 'Order not found.');
  if (!['COD', 'CHARGED'].includes(row.payment_status) || row.stock_state !== 'deducted' || row.payload?.isTestOrder || row.payload?.paymentEnvironment === 'sandbox' || row.payload?.fulfillmentBlocked)
    throw new HttpError(409, 'Order is not eligible for fulfilment.');
  const [warehouse] = await sequelize.query("SELECT * FROM courier_warehouses WHERE id='merabetta-pune' AND is_active", queryOptions({}));
  if (!warehouse) throw new HttpError(503, 'Pickup warehouse is not configured.');
  const payload = shipmentPayload(row, req.validated, warehouse);
  const provider = client();
  await provider.prepare();
  const services = await provider.serviceability({
    origin: payload.pickup.pincode,
    destination: payload.consignee.pincode,
    payment_type: payload.payment_type,
    order_amount: String(payload.order_amount),
    weight: String(payload.package_weight),
    length: String(payload.package_length),
    breadth: String(payload.package_breadth),
    height: String(payload.package_height),
  });
  const available = Array.isArray(services) ? services.filter(service => /^\d{1,20}$/.test(String(service?.id))) : [];
  const selected = payload.courier_id
    ? available.find(service => String(service.id) === payload.courier_id)
    : available[0];
  if (!selected) throw new HttpError(422, 'No matching Xpressbees service for this parcel, payment method and pincode pair.');
  payload.courier_id = String(selected.id);
  const retry = req.validated.retry_attempt;
  const claimSql = retry
    ? "UPDATE xpressbees_shipments SET state='submitting',updated_at=clock_timestamp() WHERE order_id=:id AND state='unknown' AND awb IS NULL AND updated_at::text=:retry RETURNING order_id"
    : "INSERT INTO xpressbees_shipments(order_id,state) VALUES(:id,'submitting') ON CONFLICT DO NOTHING RETURNING order_id";
  const claim = await sequelize.query(claimSql, queryOptions({ id: row.id, retry: retry || null }));
  if (!claim.length) throw new HttpError(409, 'Shipment already exists or requires provider reconciliation.');
  try {
    const result = await provider.createShipment(payload);
    const awb = String(result?.awb_number || '');
    if (!validAwb(awb)) throw new Error('Provider did not confirm an AWB');
    const name = typeof result.courier_name === 'string' ? result.courier_name.slice(0, 200) : null;
    await sequelize.query("UPDATE xpressbees_shipments SET state='booked',awb=:awb,courier_name=:name,updated_at=now() WHERE order_id=:id", { replacements: { id: row.id, awb, name } });
    res.status(201).json({ orderId: row.id, state: 'booked', awb, courierName: name });
  } catch (error) {
    await sequelize.query("UPDATE xpressbees_shipments SET state='unknown',updated_at=now() WHERE order_id=:id AND state='submitting'", { replacements: { id: row.id } });
    const reason = error instanceof HttpError ? error.message + ' ' : '';
    throw new HttpError(502, reason + 'No AWB was confirmed. Verify this order in Xpressbees before retrying.');
  }
}

export async function manifestShipment(req, res, dependencies = {}) {
  const db = dependencies.db || sequelize;
  const provider = (dependencies.provider || courierProvider)();
  const id = req.validatedParams.id;
  const [shipment] = await db.query('SELECT state,awb FROM xpressbees_shipments WHERE order_id=:id', opts({ id }));
  if (!shipment || shipment.state !== 'booked' || !validAwb(shipment.awb)) throw new HttpError(409, 'A booked shipment with a valid AWB is required.');
  return submitManifest(db, provider, id, shipment.awb, 'courier_manifests', res);
}

export async function manifestReturn(req, res, dependencies = {}) {
  const db = dependencies.db || sequelize;
  const id = req.validatedParams.id;
  const [row] = await db.query('SELECT status,reverse_awb FROM product_returns WHERE order_id=:id', opts({ id }));
  if (!row || !['pickup_booked','courier_delivered','received'].includes(row.status) || !validAwb(row.reverse_awb))
    throw new HttpError(409, 'A booked return pickup with a valid AWB is required.');
  return submitManifest(db, (dependencies.provider || courierProvider)(), id, row.reverse_awb, 'courier_return_manifests', res);
}

async function submitManifest(db, provider, id, awb, table, res) {
  const [existing] = await db.query(`SELECT state,response FROM ${table} WHERE order_id=:id`, opts({ id }));
  if (existing?.state === 'completed') return res.json({ orderId: id, awb, state: 'completed', data: existing.response });
  if (existing) throw new HttpError(409, 'Manifest outcome is unconfirmed. Check Xpressbees before retrying.');
  await provider.prepare();
  const [claim] = await db.query(`INSERT INTO ${table}(order_id,awb,state) VALUES(:id,:awb,'submitting') ON CONFLICT DO NOTHING RETURNING order_id`, opts({ id, awb }));
  if (!claim) throw new HttpError(409, 'Manifest request already exists. Check its status before retrying.');
  try {
    const data = await provider.manifest([awb]);
    await db.query(`UPDATE ${table} SET state='completed',response=CAST(:response AS jsonb),updated_at=now() WHERE order_id=:id AND state='submitting'`, { replacements: { id, response: JSON.stringify(data ?? null) } });
    res.json({ orderId: id, awb, state: 'completed', data: data ?? null });
  } catch {
    await db.query(`UPDATE ${table} SET state='unknown',updated_at=now() WHERE order_id=:id AND state='submitting'`, { replacements: { id } });
    throw new HttpError(502, 'Manifest outcome is unconfirmed. Check Xpressbees before retrying.');
  }
}

export async function reconcileShipment(req, res) {
  const id = req.validatedParams.id;
  const awb = req.validated.awb;
  const [row] = await sequelize.query('SELECT state FROM xpressbees_shipments WHERE order_id=:id', queryOptions({ id }));
  if (!row) throw new HttpError(404, 'Shipment attempt not found.');
  if (row.state !== 'unknown') throw new HttpError(409, 'Shipment is not awaiting reconciliation.');
  const tracking = await client().track(awb);
  if (String(tracking?.awb_number || '') !== awb || String(tracking?.order_number || '') !== id)
    throw new HttpError(422, 'The courier shipment does not match this order.');
  const updated = await sequelize.query("UPDATE xpressbees_shipments SET state='booked',awb=:awb,updated_at=now() WHERE order_id=:id AND state='unknown' RETURNING awb", queryOptions({ id, awb }));
  if (!updated.length) throw new HttpError(409, 'Shipment changed while reconciling.');
  res.json({ orderId: id, state: 'booked', awb });
}

export async function adminReturn(req, res) {
  const [row] = await sequelize.query('SELECT * FROM product_returns WHERE order_id=:id', opts({ id: req.validatedParams.id }));
  if (!row) throw new HttpError(404, 'Return request not found.');
  res.json({ data: { ...view(row), reason: row.reason, reverseOrderNumber: row.reverse_order_number, refundReference: row.refund_reference } });
}

export async function listReturns(_req, res) {
  const rows = await sequelize.query('SELECT * FROM product_returns ORDER BY created_at DESC LIMIT 100', opts({}));
  res.json({ data: rows.map(row => ({ ...view(row), reason: row.reason })) });
}

export async function registerReverse(req, res) {
  const id = req.validatedParams.id, { awb, providerOrderNumber } = req.validated;
  const [row] = await sequelize.query('SELECT * FROM product_returns WHERE order_id=:id', opts({ id }));
  if (!row) throw new HttpError(404, 'Return request not found.');
  if (row.status !== 'pickup_unknown' || row.reverse_order_number !== providerOrderNumber) throw new HttpError(409, 'Return pickup is not awaiting reconciliation for this reference.');
  const data = await courierProvider().track(awb);
  if (String(data?.awb_number || '') !== awb || String(data?.order_number || '') !== providerOrderNumber)
    throw new HttpError(422, 'Courier tracking does not match the provided return reference.');
  const [updated] = await sequelize.query("UPDATE product_returns SET status='pickup_booked',reverse_awb=:awb,updated_at=now() WHERE order_id=:id AND status='pickup_unknown' AND reverse_order_number=:number RETURNING *", opts({ id, awb, number: providerOrderNumber }));
  if (!updated) throw new HttpError(409, 'Return request changed.');
  res.json({ data: view(updated) });
}

export async function bookReverse(req, res, dependencies = {}) {
  const db = dependencies.db || sequelize;
  const id = req.validatedParams.id;
  const [order] = await db.query('SELECT * FROM orders WHERE id=:id', opts({ id }));
  if (!order) throw new HttpError(404, 'Order not found.');
  const [warehouse] = await db.query("SELECT * FROM courier_warehouses WHERE id='merabetta-pune' AND is_active", opts({}));
  if (!warehouse) throw new HttpError(503, 'Return warehouse is not configured.');
  const [returnRow] = await db.query('SELECT * FROM product_returns WHERE order_id=:id', opts({ id }));
  if (!returnRow) throw new HttpError(404, 'Return request not found.');
  const selectedOrder = returnRow.items ? { ...order, payload: { ...order.payload, items: returnRow.items } } : order;
  const forward = shipmentPayload(selectedOrder, { ...req.validated, request_auto_pickup: 'yes' }, warehouse);
  const name = forward.order_items.map(item => item.name).join(', ');
  if (name.length > 200) throw new HttpError(422, 'Product names exceed courier limits; contact support.');
  const number = 'R' + createHash('sha256').update(id).digest('hex').slice(0, 19);
  const provider = (dependencies.provider || courierProvider)();
  await provider.prepare();
  const [claim] = await db.query("UPDATE product_returns SET status='pickup_submitting',accepted_at=COALESCE(accepted_at,now()),accepted_by=COALESCE(accepted_by,:admin),reverse_order_number=:number,updated_at=now() WHERE order_id=:id AND status IN ('requested','accepted') RETURNING *", opts({ id, number, admin: req.auth.userId }));
  if (!claim) throw new HttpError(409, 'Return pickup is already booked or needs reconciliation.');
  try {
    const data = await provider.createReverseShipment({
      order_id: number, request_auto_pickup: 'yes', consignee: forward.consignee, pickup: forward.pickup,
      categories: req.validated.categories, product_name: name,
      product_qty: forward.order_items.reduce((sum, item) => sum + item.qty, 0), product_amount: Number(returnRow.refundable_paise ?? order.amount_paise) / 100,
      package_weight: forward.package_weight, package_length: forward.package_length, package_breadth: forward.package_breadth, package_height: forward.package_height,
      qccheck: '0', product_usage: req.validated.product_usage, product_damage: req.validated.product_damage,
      brandname: '0', productsize: '0', productcolor: '0',
    });
    const awb = String(data?.awb_number || '');
    if (!/^[a-z0-9-]{1,60}$/i.test(awb)) throw new Error('Missing AWB');
    const [saved] = await db.query("UPDATE product_returns SET status='pickup_booked',reverse_awb=:awb,updated_at=now() WHERE order_id=:id AND status='pickup_submitting' RETURNING *", opts({ id, awb }));
    if (!saved) throw new Error('Return changed while booking');
    res.status(201).json({ data: view(saved) });
  } catch {
    await db.query("UPDATE product_returns SET status='pickup_unknown',updated_at=now() WHERE order_id=:id AND status='pickup_submitting'", { replacements: { id } });
    throw new HttpError(502, 'Return pickup outcome is unconfirmed. Check Xpressbees before retrying.');
  }
}

export async function refreshReverse(req, res) {
  const id = req.validatedParams.id;
  const [row] = await sequelize.query('SELECT * FROM product_returns WHERE order_id=:id', opts({ id }));
  if (!row) throw new HttpError(404, 'Return request not found.');
  if (!row.reverse_awb) return res.json({ data: view(row) });
  if (row.status === 'received') return res.json({ data: view(row) });
  const data = await courierProvider().track(row.reverse_awb);
  if (String(data?.awb_number || '') !== row.reverse_awb || String(data?.order_number || '') !== row.reverse_order_number)
    throw new HttpError(502, 'Return tracking could not be verified.');
  if (trackingStatus(data) === 'delivered') {
    const [updated] = await sequelize.query("UPDATE product_returns SET status='courier_delivered',updated_at=now() WHERE order_id=:id AND reverse_awb=:awb AND status='pickup_booked' RETURNING *", opts({ id, awb: row.reverse_awb }));
    return res.json({ data: view(updated || row) });
  }
  res.json({ data: view(row) });
}

export async function confirmWarehouseReceipt(req, res, dependencies = {}) {
  const db = dependencies.db || sequelize;
  const [row] = await db.query("UPDATE product_returns SET status='received',received_at=COALESCE(received_at,now()),refund_status='approved',refund_approved_at=now(),refund_approved_by=:admin,updated_at=now() WHERE order_id=:id AND (status='courier_delivered' OR (status='received' AND received_at IS NOT NULL)) AND refund_status='pending' AND COALESCE(refundable_paise,(SELECT amount_paise FROM orders WHERE id=:id))>0 RETURNING *", opts({ id: req.validatedParams.id, admin: req.auth.userId }));
  if (!row) throw new HttpError(409, 'Courier delivery and a pending positive refund are required.');
  res.json({ data: view(row) });
}

export async function recordRefund(req, res) {
  const [row] = await sequelize.query("UPDATE product_returns SET refund_status='completed',refund_reference=:reference,refund_amount_paise=:amount,updated_at=now() WHERE order_id=:id AND status='received' AND refund_status='approved' AND :amount=COALESCE(refundable_paise,(SELECT amount_paise FROM orders WHERE id=:id)) RETURNING *", opts({ id: req.validatedParams.id, reference: req.validated.reference, amount: req.validated.amountPaise }));
  if (!row) throw new HttpError(409, 'Refund approval and the exact refundable amount are required.');
  res.json({ data: view(row) });
}

