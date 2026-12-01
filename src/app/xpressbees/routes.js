import { z } from 'zod';
import { getCustomerShipment } from './shipments.js';
import { customerReturn, requestReturn } from './returns.js';

const order = z.object({ id: z.string().regex(/^MB(?:[0-9]{11}|[a-f0-9]{18})$/) });
export const courierCustomerRoutes = [
  { method: 'get', path: '/orders/:id/shipment', params: order, handler: getCustomerShipment },
  { method: 'get', path: '/orders/:id/return', params: order, handler: customerReturn },
  { method: 'post', path: '/orders/:id/return', params: order, schema: z.object({ reason: z.string().trim().min(3).max(500), items: z.array(z.object({ id: z.string().min(1).max(100), quantity: z.number().int().min(1).max(99) }).strict()).min(1).max(50).refine(items => new Set(items.map(item => item.id)).size === items.length) }).strict(), handler: requestReturn },
];
