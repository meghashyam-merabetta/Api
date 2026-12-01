import { z } from 'zod';

const installation = { installationId: z.uuid() };

export const installationSchema = z.object(installation).strict();
export const registerSchema = z
  .object({
    ...installation,
    platform: z.enum(['android', 'ios', 'web']),
    fcmToken: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^\S+$/)
      .refine(
        (token) => !token.includes('\0'),
        'FCM token must not contain NUL characters',
      ),
    notificationsEnabled: z.boolean(),
    marketingOptIn: z.boolean(),
  })
  .strict();
