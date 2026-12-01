import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { paise } from '../orders/orders.controller.js';

const opts = replacements => ({ replacements, type: QueryTypes.SELECT });
export const returnView = row => ({ orderId: row.order_id, status: row.status, refundStatus: row.refund_status, reverseAwb: row.reverse_awb, createdAt: row.created_at, receivedAt: row.received_at, acceptedAt: row.accepted_at || null, refundApprovedAt: row.refund_approved_at || null, items: row.items || null, refundablePaise: row.refundable_paise === null ? null : Number(row.refundable_paise) });

export function selectReturnItems(order, requested) {
  const original = order.payload?.items;
  if (!Array.isArray(original) || !original.length) throw new HttpError(422, 'Order item details are unavailable.');
  const selected = requested.map(item => {
    const source = original.find(value => value.id === item.id);
    if (!source || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > source.quantity) throw new HttpError(422, 'Invalid return product or quantity.');
    return { id: source.id, quantity: item.quantity, snapshot: source.snapshot };
  });
  const subtotal = original.reduce((sum, item) => sum + paise(item.snapshot.price) * item.quantity, 0);
  const selectedGross = selected.reduce((sum, item) => sum + paise(item.snapshot.price) * item.quantity, 0);
  const discount = paise(order.payload.discount || 0);
  const total = Number(order.amount_paise);
  if (!subtotal || discount > subtotal || !Number.isSafeInteger(total)) throw new HttpError(422, 'Order pricing needs review.');
  const all = selected.length === original.length && selected.every(item => item.quantity === original.find(value => value.id === item.id).quantity);
  const refundable = all ? total : Math.min(total, selectedGross - Math.ceil(discount * selectedGross / subtotal));
  return { items: selected, refundable };
}

export async function customerReturn(req, res) {
  const id = req.validatedParams.id, customer = req.credential.id;
  const [order] = await sequelize.query('SELECT id FROM orders WHERE id=:id AND customer_id=:customer', opts({ id, customer }));
  if (!order) throw new HttpError(404, 'Order not found.');
  const [row] = await sequelize.query('SELECT * FROM product_returns WHERE order_id=:id AND customer_id=:customer', opts({ id, customer }));
  res.set('Cache-Control', 'no-store');
  res.json({ data: row ? returnView(row) : null });
}

export async function requestReturn(req, res) {
  const id = req.validatedParams.id, customer = req.credential.id;
  const result = await sequelize.transaction(async transaction => {
    const [order] = await sequelize.query('SELECT o.id,o.payload,o.amount_paise,s.tracking_status,s.delivered_event_at FROM orders o LEFT JOIN xpressbees_shipments s ON s.order_id=o.id WHERE o.id=:id AND o.customer_id=:customer FOR UPDATE OF o', { ...opts({ id, customer }), transaction });
    if (!order) throw new HttpError(404, 'Order not found.');
    const [existing] = await sequelize.query('SELECT * FROM product_returns WHERE order_id=:id', { ...opts({ id }), transaction });
    if (existing) throw new HttpError(409, 'A return request already exists for this order. Contact support for other items.');
    if (order.tracking_status !== 'delivered' || !order.delivered_event_at) throw new HttpError(409, 'Courier delivery date is not verified yet. Please contact support.');
    const delivery = new Date(order.delivered_event_at).getTime();
    if (!Number.isFinite(delivery) || Date.now() < delivery || Date.now() >= delivery + 7 * 86400000) throw new HttpError(409, 'The 7-day return window has ended.');
    const selection = selectReturnItems(order, req.validated.items);
    const [row] = await sequelize.query("INSERT INTO product_returns(order_id,customer_id,reason,items,refundable_paise) VALUES(:id,:customer,:reason,CAST(:items AS jsonb),:amount) RETURNING *", { ...opts({ id, customer, reason: req.validated.reason, items: JSON.stringify(selection.items), amount: selection.refundable }), transaction });
    return row;
  });
  res.status(201).json({ data: returnView(result) });
}

