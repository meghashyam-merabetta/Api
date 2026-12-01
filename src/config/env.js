import 'dotenv/config';
import { z } from 'zod';

const secret = z
  .string()
  .min(32)
  .refine((v) => !v.startsWith('replace-'), 'Generate a random secret');
const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    INDEPENDENT_PRODUCTS_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    PRODUCT_IMAGE_BASE_URL: z.string().trim().default(''),
    IMAGE_STORAGE_MODE: z.enum(['s3', 'local']).default('s3'),
    IMAGE_S3_BUCKET: z.string().trim().min(3).default('prod-merabetta'),
    IMAGE_S3_REGION: z.string().trim().min(1).default('ap-south-1'),
    IMAGE_LOCAL_DIRECTORY: z.string().trim().min(1).default('.local-images'),
    IMAGE_LOCAL_BASE_URL: z.url().default('http://localhost:3000/uploads'),
    LOCATIONIQ_API_KEY: z.string().trim().default(''),
    REDCLIFFE_BASE_URL: z.string().trim().default(''),
    REDCLIFFE_API_KEY: z.string().trim().default(''),
    HDFC_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
    HDFC_MERCHANT_ID: z.string().trim().default(''),
    HDFC_API_KEY: z.string().trim().default(''),
    HDFC_JWT_KEY_ID: z.string().trim().default(''),
    HDFC_JWT_PRIVATE_KEY_PATH: z.string().trim().default(''),
    HDFC_JWT_BANK_PUBLIC_KEY_PATH: z.string().trim().default(''),
    HDFC_CLIENT_ID: z.string().trim().default(''),
    HDFC_RETURN_URL: z.string().trim().default(''),
    HDFC_WEBHOOK_USER: z.string().trim().default(''),
    HDFC_WEBHOOK_PASSWORD: z.string().default(''),
    RAZORPAY_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
    PAYMENT_DEFAULT_PROVIDER: z.enum(['hdfc', 'razorpay']).default('hdfc'),
    PAYMENT_WEB_PROVIDER: z.enum(['hdfc', 'razorpay']).default('hdfc'),
    PAYMENT_WEB_ORIGIN: z.union([z.literal(''), z.url().refine((url) => new URL(url).origin === url)]).default(''),
    RAZORPAY_KEY_ID: z.string().trim().default(''),
    RAZORPAY_KEY_SECRET: z.string().default(''),
    RAZORPAY_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
    RAZORPAY_ACCOUNT_REF: z.string().trim().max(160).default(''),
    RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
    RAZORPAY_WEBHOOK_ACCOUNT_ID: z.string().trim().default(''),
    ANDROID_MIN_BUILD: z.coerce.number().int().min(0).default(0),
    IOS_MIN_BUILD: z.coerce.number().int().min(0).default(0),
    ANDROID_STORE_URL: z
      .string()
      .trim()
      .default('https://play.google.com/store/apps/details?id=com.merabetta.app'),
    IOS_STORE_URL: z.string().trim().default(''),
    OTP_MODE: z.enum(['development', 'disabled', 'stpl', 'msg91']).default('disabled'),
    EMAIL_OTP_MODE: z.enum(['inherit', 'disabled', 'smtp']).default('inherit'),
    APP_REVIEW_EMAIL: z.union([z.literal(''), z.email()]).default(''),
    APP_REVIEW_OTP: z.union([z.literal(''), z.string().regex(/^\d{6}$/)]).default(''),
    SMTP_HOST: z.string().trim().default(''),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
    SMTP_SECURE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    SMTP_USER: z.string().trim().default(''),
    SMTP_PASSWORD: z.string().default(''),
    SMTP_FROM: z.string().trim().default(''),
    MSG91_AUTH_KEY: z.string().trim().default(''),
    MSG91_TEMPLATE_ID: z.string().trim().default(''),
    STPL_BASE_URL: z.string().trim().default(''),
    STPL_USERNAME: z.string().trim().default(''),
    STPL_PASSWORD: z.string().default(''),
    STPL_SENDER_ID: z.string().trim().default(''),
    STPL_TEMPLATE_ID: z.string().trim().default(''),
    STPL_DLT_CONTENT_ID: z.string().trim().default(''),
    STPL_OTP_TEMPLATE: z.string().default(''),
    STPL_UNICODE: z.enum(['true', 'false']).default('false'),
    FCM_PROJECT_ID: z.string().trim().default(''),
    FCM_CLIENT_EMAIL: z.union([z.literal(''), z.email()]).default(''),
    FCM_PRIVATE_KEY: z.string().default(''),
    NOTIFICATION_PUBLIC_ORIGIN: z.string().trim().default(''),
    NOTIFICATION_CLICK_ORIGINS: z.string().default(''),
    LOG_API_PAYLOADS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    LOG_SQL: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    DB_HOST: z.string().trim().min(1),
    DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
    DB_NAME: z.string().trim().min(1),
    DB_USER: z.string().trim().min(1),
    DB_PASSWORD: z.string(),
    DB_SSL: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    DB_SSL_CA_FILE: z.string().optional(),
    APP_JWT_SECRET: secret,
    ADMIN_JWT_SECRET: secret,
    ALLOWED_ORIGINS: z
      .string()
      .transform((v) => v.split(',').map((s) => s.trim()))
      .pipe(
        z
          .array(
            z
              .url()
              .refine((v) => new URL(v).origin === v, 'Use exact origins without paths'),
          )
          .min(1),
      ),
    COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
    SENIOR_LIVING_PLAN_CODE: z.string().trim().min(1).default('senior-living-6m'),
    SENIOR_LIVING_SEARCH_RADIUS_KM: z.coerce.number().int().min(1).max(500).default(20),
    SENIOR_LIVING_UNLOCK_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
    SENIOR_LIVING_FALLBACK_NEARBY: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    SENIOR_LIVING_PRODUCT_CODE: z.string().trim().min(1).default('SENIOR-LIVING-6M'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
  })
  .superRefine((v, ctx) => {
    if (v.NODE_ENV === 'production' && v.IMAGE_STORAGE_MODE === 'local')
      ctx.addIssue({
        code: 'custom',
        path: ['IMAGE_STORAGE_MODE'],
        message: 'Local image storage is for development and tests only',
      });
    if (Boolean(v.APP_REVIEW_EMAIL) !== Boolean(v.APP_REVIEW_OTP))
      ctx.addIssue({
        code: 'custom',
        message: 'Set both APP_REVIEW_EMAIL and APP_REVIEW_OTP, or leave both empty',
      });
    const firebaseValues = [v.FCM_PROJECT_ID, v.FCM_CLIENT_EMAIL, v.FCM_PRIVATE_KEY];
    if (firebaseValues.some(Boolean) && !firebaseValues.every(Boolean))
      ctx.addIssue({
        code: 'custom',
        message: 'Set FCM_PROJECT_ID, FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY together',
      });
    if (v.APP_JWT_SECRET === v.ADMIN_JWT_SECRET)
      ctx.addIssue({ code: 'custom', message: 'JWT secrets must differ' });
    if (v.COOKIE_SAME_SITE === 'none' && v.NODE_ENV !== 'production')
      ctx.addIssue({
        code: 'custom',
        message: 'SameSite=None requires production HTTPS',
      });
    if (
      v.NODE_ENV === 'production' &&
      v.ALLOWED_ORIGINS.some((o) => !o.startsWith('https://'))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Production origins require HTTPS',
      });
  });
const result = schema.safeParse(process.env);
if (!result.success)
  throw new Error(
    `Invalid environment: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
  );
export const env = result.data;
