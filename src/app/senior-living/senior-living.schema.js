import { z } from 'zod';

const homeService = z.enum([
  'assistedLiving',
  'independentLiving',
  'dementiaCare',
  'palliativeCare',
  'homeHospital',
  'dayCareServices',
  'meals',
  'recreationalActivities',
  'other',
]);

export const homeIdParamsSchema = z
  .object({
    id: z.uuid(),
  })
  .strict();

export const checkoutIdParamsSchema = z
  .object({
    id: z.string().regex(/^MB(?:[0-9]{11}|[a-f0-9]{18})$/, 'Invalid checkout ID'),
  })
  .strict();

export const listHomesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).default(0),
    cursor: z.string().trim().min(1).max(500).optional(),
    city: z.string().trim().min(1).max(200).optional(),
    state: z.string().trim().min(1).max(200).optional(),
    service: homeService.optional(),
    q: z.string().trim().min(1).max(150).optional(),
  })
  .strict();

export const createSubscriptionCheckoutSchema = z
  .object({
    requestKey: z.string().trim().min(10).max(100),
    area: z.string().trim().min(1).max(160),
    city: z.string().trim().min(1).max(100),
    state: z.string().trim().min(1).max(100),
    pinCode: z
      .string()
      .trim()
      .regex(/^[1-9]\d{5}$/, 'PIN code must be a valid 6-digit Indian PIN'),
  })
  .strict();

export const razorpayConfirmationSchema = z
  .object({
    razorpay_order_id: z
      .string()
      .regex(/^order_[a-zA-Z0-9]+$/, 'Invalid Razorpay order ID'),
    razorpay_payment_id: z
      .string()
      .regex(/^pay_[a-zA-Z0-9]+$/, 'Invalid Razorpay payment ID'),
    razorpay_signature: z
      .string()
      .regex(/^[a-f0-9]{64}$/i, 'Invalid Razorpay signature'),
  })
  .strict();

export const admissionConfirmSchema = z
  .object({
    homeId: z.uuid(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createEnquirySchema = z
  .object({
    homeId: z.uuid(),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().regex(/^\d{10,15}$/, 'Phone must be 10 to 15 digits'),
    email: z.email().max(254),
    residentRelation: z.string().trim().min(1).max(40),
    serviceInterested: z.string().trim().min(1).max(120),
    preferredVisitDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
      .optional(),
    message: z.string().trim().max(2000).optional(),
  })
  .strict();
