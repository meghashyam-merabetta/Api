import { z } from 'zod';
import {
  notificationClickSchema,
  notificationImageSchema,
} from '../../shared/notification-media.js';

const statuses = z.enum([
  'draft',
  'scheduled',
  'processing',
  'sent',
  'failed',
  'cancelled',
]);
const types = z.enum(['promotional', 'personal']);
const audienceFields = {
  notificationType: types,
  targetAudience: z.enum(['opted-in', 'customers']),
  notificationAudience: z
    .array(z.union([z.literal('opted-in'), z.uuid().transform((id) => id.toLowerCase())]))
    .min(1)
    .max(500),
};
const content = {
  imageUrl: notificationImageSchema.nullable().optional(),
  clickUrl: notificationClickSchema.nullable().optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !value.includes('\0')),
  message: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((value) => !value.includes('\0')),
};

export const notificationSchema = z
  .strictObject({ ...content, ...audienceFields })
  .superRefine((value, ctx) => {
    const { notificationType, targetAudience, notificationAudience, title, message } =
      value;
    const validAudience =
      notificationType === 'promotional'
        ? targetAudience === 'opted-in' &&
          notificationAudience.length === 1 &&
          notificationAudience[0] === 'opted-in'
        : targetAudience === 'customers' &&
          !notificationAudience.includes('opted-in') &&
          new Set(notificationAudience).size === notificationAudience.length;
    if (!validAudience)
      ctx.addIssue({
        code: 'custom',
        path: ['notificationAudience'],
        message: 'Invalid audience for notification type',
      });
    if (
      Buffer.byteLength(JSON.stringify({ notification: { title, body: message } })) > 4096
    )
      ctx.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'Push payload exceeds the size limit',
      });
  });
export const patchSchema = z
  .strictObject({ ...content, ...audienceFields })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Supply at least one editable field');
export const idSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .refine((id) => id.length < 19 || id <= '9223372036854775807'),
});
export const listSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
  status: statuses.optional(),
  type: types.optional(),
});

export const customerLookupSchema = z.strictObject({
  q: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .refine((value) => !value.includes('\0')),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(1000).default(0),
});

export const brandSchema = z.strictObject({
  iconUrl: notificationImageSchema.nullable(),
});
export const sendConfirmationSchema = z.strictObject({ confirm: z.literal(true) });
const uuid = z.uuid().transform((id) => id.toLowerCase());
export const testSendSchema = z.strictObject({ installationId: uuid, requestId: uuid });
