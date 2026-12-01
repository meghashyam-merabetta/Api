import { z } from 'zod';
import { couponCodeSchema } from '../coupons/routes.js';
import { addressSchema } from '../customers/customer.schema.js';
import { createOrder, getOrder, listOrders, getPaymentSession, confirmOrderPayment } from './orders.controller.js';
export const orderSchema = z
  .object({
    paymentMethod: z.enum(['online', 'cod']).default('online'),
    couponCode: couponCodeSchema,
    requestKey: z.string().min(10).max(100),
    items: z
      .array(
        z
          .object({
            id: z.string().min(1).max(100),
            quantity: z.number().int().min(1).max(99),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .refine((items) => new Set(items.map((i) => i.id)).size === items.length),
    address: addressSchema,
    seniorLivingLocation: z
      .object({
        area: z.string().trim().min(1).max(160),
        city: z.string().trim().min(1).max(100),
        state: z.string().trim().min(1).max(100),
        pinCode: z.string().trim().regex(/^\d{6}$/, 'PIN code must be 6 digits'),
      })
      .optional(),
    notes: z.string().trim().max(1000).default(''),
    coupon: z.literal(false).optional(),
  })
  .strict();
export const orderRoutes = [
  {
    method: 'post', path: '/orders/:id/payment-confirmation',
    params: z.object({ id: z.string().regex(/^MB(?:[0-9]{11}|[a-f0-9]{18})$/) }),
    schema: z.object({
      razorpay_order_id: z.string().max(255).regex(/^order_[a-zA-Z0-9]+$/),
      razorpay_payment_id: z.string().max(255).regex(/^pay_[a-zA-Z0-9]+$/),
      razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/i),
    }).strict(),
    handler: confirmOrderPayment,
  },
  {
    method: 'get', path: '/orders/:id/payment-session',
    params: z.object({ id: z.string().regex(/^MB(?:[0-9]{11}|[a-f0-9]{18})$/) }),
    handler: getPaymentSession,
  },
  { method: 'post', path: '/orders', schema: orderSchema, handler: createOrder },
  { method: 'get', path: '/orders', handler: listOrders },
  {
    method: 'get',
    path: '/orders/:id',
    params: z.object({ id: z.string().regex(/^MB(?:[0-9]{11}|[a-f0-9]{18})$/) }),
    handler: getOrder,
  },
];
