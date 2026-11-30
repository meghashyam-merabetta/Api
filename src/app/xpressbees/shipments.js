import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { HttpError } from '../../shared/errors.js';
import { createXpressbeesClient } from './client.js';
import { recordProviderCall } from '../../shared/provider-log.js';

const queryOptions = replacements => ({ replacements, type: QueryTypes.SELECT });
let courierClient;
export const courierProvider = () => courierClient ||= createXpressbeesClient({ token: env.XPRESSBEES_TOKEN, email: env.XPRESSBEES_EMAIL, password: env.XPRESSBEES_PASSWORD, logCall: recordProviderCall });
const client = courierProvider;

function measurement(value, kind) {
  const match = String(value ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(kg|g|gm|grams?|cm|mm|m|in|inch|inches)$/i);
  if (!match) return null;
  const unit = match[2].toLowerCase();
  const factors = kind === 'weight' ? { kg: 1000, g: 1, gm: 1, gram: 1, grams: 1 } : { cm: 1, mm: 0.1, m: 100, in: 2.54, inch: 2.54, inches: 2.54 };
  return factors[unit] ? Number(match[1]) * factors[unit] : null;
}

export function shipmentPayload(row, input, warehouse) {
  const p = row.payload;
  const a = p.addressSnapshot || p.deliveryAddress;
  const person = p.orderedBy;
  const phone = String(person?.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  if (!a || !person?.name || person.name.length > 200 || !/^\d{10}$/.test(phone) || !Array.isArray(p.items) || !p.items.length)
    throw new HttpError(422, 'Order is missing shipment recipient or item details.');
  const address = [a.houseNumber, a.buildingName, a.line1].filter(Boolean).join(', ');
  const address2 = [a.line2, a.landmark].filter(Boolean).join(', ');
  if (!address || address.length > 200 || address2.length > 200 || !a.city || a.city.length > 40 || !a.state || a.state.length > 40 || !/^[1-9]\d{5}$/.test(a.postalCode))
    throw new HttpError(422, 'Order address is incomplete or exceeds courier limits.');
  const items = p.items.map(item => ({ name: item.snapshot?.name, qty: item.quantity, price: item.snapshot?.price, sku: item.snapshot?.sku || item.id }));
  if (items.some(item => !item.name || !Number.isInteger(item.qty) || item.qty < 1 || item.price === null || item.price === undefined)) throw new HttpError(422, 'Order item details are incomplete.');
  const amount = Number(row.amount_paise) / 100;
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(422, 'Order amount is invalid.');
  const weights = p.items.map(item => measurement(item.snapshot?.attributes?.product_weight ?? item.snapshot?.attributes?.weight, 'weight'));
  const totalWeight = weights.every(Boolean) ? weights.reduce((sum, weight, i) => sum + weight * p.items[i].quantity, 0) : null;
  const attributes = p.items.length === 1 && p.items[0].quantity === 1 ? p.items[0].snapshot?.attributes || {} : {};
  const dimensions = [attributes.product_length ?? attributes.length, attributes.product_width ?? attributes.width, attributes.product_height ?? attributes.height].map(value => measurement(value, 'length'));
  const weight = input.package_weight ?? totalWeight;
  const length = input.package_length ?? dimensions[0];
  const breadth = input.package_breadth ?? dimensions[1];
  const height = input.package_height ?? dimensions[2];
  if (![weight, length, breadth, height].every(value => Number.isFinite(value) && value > 0))
    throw new HttpError(422, 'Package weight (grams) and dimensions (cm) are required; supply them if product details are missing or this is a multi-item package.');
  return {
    order_number: row.id, payment_type: row.payment_status === 'COD' ? 'cod' : 'prepaid',
    order_amount: amount, collectable_amount: row.payment_status === 'COD' ? amount : 0,
    package_weight: weight, package_length: length, package_breadth: breadth, package_height: height,
    request_auto_pickup: input.request_auto_pickup, ...(input.courier_id ? { courier_id: input.courier_id } : {}),
    consignee: { name: person.name, address, address_2: address2, city: a.city, state: a.state, pincode: a.postalCode, phone },
    pickup: { warehouse_name: warehouse.warehouse_name, name: warehouse.contact_name, address: warehouse.address, address_2: warehouse.address_2, city: warehouse.city, state: warehouse.state, pincode: warehouse.pincode, phone: warehouse.phone },
    order_items: items,
  };
}

export async function shipmentResponse(req, res, customer) {
  res.set('Cache-Control', 'no-store');
  const [row] = await sequelize.query(`SELECT s.state,s.awb,s.courier_name,s.tracking_status,s.delivered_at FROM orders o LEFT JOIN xpressbees_shipments s ON s.order_id=o.id WHERE o.id=:id ${customer ? 'AND o.customer_id=:customer' : ''}`, queryOptions({ id: req.validatedParams.id, customer }));
  if (!row) throw new HttpError(404, 'Order not found.');
  if (!row.awb) return res.json({ orderId: req.validatedParams.id, state: row.state || 'not_created' });
  const { data, updated, status } = await syncTracking(req.validatedParams.id, row.awb);
  res.json({ orderId: req.validatedParams.id, state: row.state, awb: row.awb, courierName: row.courier_name, tracking: { status: updated?.tracking_status || status, deliveredAt: updated?.delivered_event_at || null, providerStatus: data.status || null, history: Array.isArray(data.history) ? data.history.map(event => ({ status: event.status_code, location: event.location, time: event.event_time, message: event.message })) : [] } });
}

export async function syncTracking(id, awb) {
  const data = await client().track(awb);
  if (String(data?.awb_number || '') !== awb || (data?.order_number && String(data.order_number) !== id)) throw new HttpError(502, 'Courier tracking response could not be verified.');
  const status = trackingStatus(data);
  const deliveredEvent = deliveryEventTime(data);
  const [updated] = await sequelize.query(`UPDATE xpressbees_shipments SET tracking_status=CASE WHEN tracking_status='delivered' THEN tracking_status ELSE :status END,
    delivered_at=CASE WHEN :status='delivered' THEN COALESCE(delivered_at,now()) ELSE delivered_at END,
    delivered_event_at=CASE WHEN :status='delivered' THEN COALESCE(delivered_event_at,CAST(:deliveredEvent AS timestamptz)) ELSE delivered_event_at END,
    tracking_checked_at=now(),updated_at=now() WHERE order_id=:id AND awb=:awb RETURNING tracking_status,delivered_at,delivered_event_at`,
  queryOptions({ id, awb, status, deliveredEvent }));
  return { data, updated, status };
}

export function deliveryEventTime(data) {
  if (trackingStatus(data) !== 'delivered') return null;
  const value = String(data?.history?.at(-1)?.event_time || '').trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(value)) return null;
  const timestamp = new Date(value.replace(' ', 'T') + '+05:30');
  if (!Number.isFinite(timestamp.getTime()) || timestamp.getTime() > Date.now()) return null;
  const local = new Date(timestamp.getTime() + 330 * 60000).toISOString().slice(0, value.length === 16 ? 16 : 19).replace('T', ' ');
  if (local !== value) return null;
  return timestamp.toISOString();
}

export function trackingStatus(data) {
  const history = Array.isArray(data?.history) ? data.history : [];
  const code = String(history.at(-1)?.status_code || '').trim().toUpperCase();
  const providerStatus = String(data?.status || '').trim().toLowerCase();
  if (providerStatus.includes('rto') || code.startsWith('RT')) return 'return_to_origin';
  return ({ PP: 'pending_pickup', IT: 'in_transit', EX: 'exception', FD: 'out_for_delivery', DL: 'delivered' })[code] || 'unknown';
}
export const getCustomerShipment = (req, res) => shipmentResponse(req, res, req.credential.id);

