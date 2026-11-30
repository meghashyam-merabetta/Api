import { z } from 'zod';
import { createShipment, getShipment, reconcileShipment, adminReturn, registerReverse, refreshReverse, confirmWarehouseReceipt, listReturns, recordRefund, bookReverse } from './controller.js';

const order = z.object({ id: z.string().regex(/^MB(?:[0-9]{11}|[a-f0-9]{18})$/) });
const shipment = z.object({
  package_weight: z.number().positive().max(1000000).optional(),
  package_length: z.number().positive().max(1000).optional(),
  package_breadth: z.number().positive().max(1000).optional(),
  package_height: z.number().positive().max(1000).optional(),
  courier_id: z.string().regex(/^\d{1,20}$/).optional(),
  request_auto_pickup: z.enum(['yes', 'no']).default('yes'),
}).strict();
const reversePickup = z.object({ categories: z.enum(['Appliances', 'Beauty', 'Selection']), package_length: z.number().positive().max(1000), package_breadth: z.number().positive().max(1000), package_height: z.number().positive().max(1000), package_weight: z.number().positive().max(1000000).optional(), product_usage: z.enum(['0','1']), product_damage: z.enum(['0','1']) }).strict();
export const courierAdminRoutes = [
  { method: 'get', path: '/returns', handler: listReturns },
  { method: 'post', path: '/orders/:id/shipment', params: order, schema: shipment, handler: createShipment },
  { method: 'get', path: '/orders/:id/shipment', params: order, handler: getShipment },
  { method: 'post', path: '/orders/:id/shipment/reconcile', params: order, schema: z.object({ awb: z.string().regex(/^[a-z0-9-]{1,60}$/i) }).strict(), handler: reconcileShipment },
  { method: 'get', path: '/orders/:id/return', params: order, handler: adminReturn },
  { method: 'post', path: '/orders/:id/return/accept', params: order, schema: reversePickup, handler: bookReverse },
  { method: 'post', path: '/orders/:id/return/pickup', params: order, schema: z.object({ awb: z.string().regex(/^[a-z0-9-]{1,60}$/i), providerOrderNumber: z.string().trim().min(1).max(40) }).strict(), handler: registerReverse },
  { method: 'post', path: '/orders/:id/return/book-pickup', params: order, schema: reversePickup, handler: bookReverse },
  { method: 'post', path: '/orders/:id/return/refresh', params: order, schema: z.object({}).strict(), handler: refreshReverse },
  { method: 'post', path: '/orders/:id/return/received', params: order, schema: z.object({}).strict(), handler: confirmWarehouseReceipt },
  { method: 'post', path: '/orders/:id/return/refund-approve', params: order, schema: z.object({}).strict(), handler: confirmWarehouseReceipt },
  { method: 'post', path: '/orders/:id/return/refund-record', params: order, schema: z.object({ reference: z.string().trim().min(3).max(200), amountPaise: z.number().int().positive().safe() }).strict(), handler: recordRefund },
];
