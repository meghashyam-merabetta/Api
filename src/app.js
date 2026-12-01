import { assertTeamSchemaReady } from './catalog/readiness.js';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { rateLimit } from 'express-rate-limit';
import { ZodError } from 'zod';
import { UniqueConstraintError } from 'sequelize';
import { env } from './config/env.js';
import { sequelize } from './config/database.js';
import { logger } from './config/logger.js';
import { logRequestPayload } from './shared/request-logging.js';
import { csrfGuard } from './shared/security.js';
import { isTrustedOrigin } from './config/origins.js';
import { apiRoutes } from './routes/index.js';
import { HttpError } from './shared/errors.js';
import { paymentWebhook, paymentReturn } from './app/hdfc/callbacks.js';
import { razorpayWebhook } from './app/razorpay/webhook.js';
import { localImageDirectory } from './shared/image-client.js';
import { notificationLogoPath } from './shared/notification-media.js';
import { fileURLToPath } from 'node:url';

const safeLogUrl = (url) =>
  url.split('?')[0].replace(/(\/payments\/hdfc\/return)\/[^/]+/, '$1/[redacted]');

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', env.TRUST_PROXY_HOPS);
app.use(
  pinoHttp({
    logger,
    customLogLevel: (_req, res, error) => {
      if (error || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      if (['GET', 'HEAD', 'OPTIONS'].includes(_req.method)) return 'debug';
      return 'info';
    },
    customSuccessMessage: (req, res) =>
      `${req.method} ${safeLogUrl(req.url)} → ${res.statusCode}`,
    customErrorMessage: (req, res) =>
      `${req.method} ${safeLogUrl(req.url)} → ${res.statusCode} Request failed`,
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: safeLogUrl(req.url) }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  }),
);
app.use(logRequestPayload);
app.use(helmet());
app.get(notificationLogoPath, (_req, res) =>
  res.set('Cross-Origin-Resource-Policy', 'cross-origin').sendFile(
    fileURLToPath(new URL('./app/email/assets/merabetta-logo.png', import.meta.url)),
    { maxAge: '1d' },
  ),
);

app.use(
  cors((req, callback) => {
    const allowAll = env.ALLOWED_ORIGINS.includes('*');
    const trusted = isTrustedOrigin(req.get('origin'), req.path);

    callback(null, {
      origin: allowAll ? '*' : trusted,
      credentials: !allowAll,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      exposedHeaders: ['Idempotency-Replayed'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-App-Client',
        'X-Installation-Token',
        'Idempotency-Key',
      ],
    });
  }),
);

if (env.IMAGE_STORAGE_MODE === 'local') {
  app.use(
    new URL(env.IMAGE_LOCAL_BASE_URL).pathname,
    express.static(localImageDirectory, {
      dotfiles: 'deny',
      index: false,
      immutable: true,
      maxAge: '1y',
      setHeaders: (res) => res.set('Cross-Origin-Resource-Policy', 'cross-origin'),
    }),
  );
}

app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
app.get('/api/app/version-policy', (_req, res) => {
  const policy = (minimumBuild, storeUrl, host) => {
    let valid = false;
    try {
      const url = new URL(storeUrl);
      valid = url.protocol === 'https:' && url.hostname === host;
    } catch {
      /* Unconfigured store listing: do not lock users out. */
    }
    return { minimumBuild: valid ? minimumBuild : 0, storeUrl: valid ? storeUrl : '' };
  };
  res.set('Cache-Control', 'no-store').json({
    android: policy(env.ANDROID_MIN_BUILD, env.ANDROID_STORE_URL, 'play.google.com'),
    ios: policy(env.IOS_MIN_BUILD, env.IOS_STORE_URL, 'apps.apple.com'),
  });
});
app.get('/health/ready', async (req, res) => {
  try {
    await sequelize.authenticate();
    await assertTeamSchemaReady();
    res.json({ status: 'ready' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});
app.use(
  '/api',
  rateLimit({
    windowMs: 60000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  }),
);
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.post('/api/payments/hdfc/webhook', express.json({ limit: '64kb' }), paymentWebhook);
const razorpayRawBody = express.raw({ type: 'application/json', limit: '64kb', inflate: false });
app.post('/api/payments/razorpay/webhook', (req, res, next) => {
  razorpayRawBody(req, res, (error) => {
    if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: 'Invalid Razorpay webhook body' });
    return next();
  });
}, razorpayWebhook);
app.get(['/api/payments/hdfc/return', '/api/payments/hdfc/return/:token'], paymentReturn);
app.post(
  ['/api/payments/hdfc/return', '/api/payments/hdfc/return/:token'],
  express.urlencoded({ extended: false, limit: '16kb' }),
  paymentReturn,
);
app.use(csrfGuard);
// Full product specifications can legitimately exceed the default JSON limit.
app.use('/api/admin/products', express.json({ limit: '128kb' }));
app.use('/api/admin/variable-products', express.json({ limit: '1mb' }));
app.use(express.json({ limit: '16kb' }));
app.use(cookieParser());
app.use('/api', apiRoutes);
app.use((req, res) => res.status(404).json({ error: 'Endpoint not found' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof ZodError)
    return res.status(422).json({
      error: 'Validation failed',
      details: err.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  if (
    err instanceof UniqueConstraintError &&
    req.path.startsWith('/api/admin/products')
  ) {
    const labels = { slug: 'Slug', sku: 'SKU', product_code: 'Product code' };
    const fields = Object.keys(err.fields ?? {}).filter((field) =>
      Object.hasOwn(labels, field),
    );
    return res.status(409).json({
      error: fields.length
        ? `${fields.map((field) => labels[field]).join(', ')} already in use`
        : 'A record with these unique fields already exists',
      details: fields.map((field) => ({ path: field, message: 'Already in use' })),
    });
  }
  if (err instanceof UniqueConstraintError)
    return res.status(409).json({
      error:
        req.path.startsWith('/api/admin/products') ||
        req.path.startsWith('/api/admin/brands') ||
        req.path.startsWith('/api/admin/variant-attributes')
          ? 'A record with these unique fields already exists'
          : 'Account already exists',
    });
  const status =
    Number.isInteger(err.status) &&
    err.status >= 400 &&
    (err.status < 500 || (err instanceof HttpError && err.status < 600))
      ? err.status
      : 500;
  if (status === 500) req.log.error({ err }, 'Request failed');
  res.status(status).json({
    error:
      status >= 500 && !(err instanceof HttpError)
        ? 'Internal server error'
        : err.message,
  });
});
app.use('/api', apiRoutes);
