import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { lockActiveCustomerSession } from '../../shared/customer-session.js';

const hash = (value) => createHash('sha256').update(value).digest();

async function query(sql, bind, transaction) {
  const [rows] = await sequelize.query(sql, { bind, transaction, logging: false });
  return rows;
}

async function deviceTransaction(work) {
  try {
    return await sequelize.transaction({ logging: false }, work);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const cause = error.original ?? error.parent;
    if (cause?.code === '23505' && cause.constraint === 'push_devices_fcm_token_key')
      throw new HttpError(409, 'FCM token already registered to another installation');
    // PostgreSQL error details can contain the FCM token.
    throw new HttpError(503, 'Push device storage unavailable');
  }
}

function installationCredential(req) {
  const token = req.get('X-Installation-Token');
  if (token !== undefined && !/^[0-9a-f]{64}$/.test(token))
    throw new HttpError(403, 'Invalid installation credential');
  return token;
}

async function requireOwnership(installationId, token, transaction) {
  if (!token) throw new HttpError(403, 'Installation credential required');
  const [device] = await query(
    'SELECT installation_token_hash FROM public.push_devices WHERE installation_id = $1 FOR UPDATE',
    [installationId],
    transaction,
  );
  if (
    !device ||
    !timingSafeEqual(hash(token), Buffer.from(device.installation_token_hash, 'hex'))
  )
    throw new HttpError(403, 'Invalid installation credential');
}

export async function register(req, res) {
  const { installationId, platform, fcmToken, notificationsEnabled, marketingOptIn } =
    req.validated;
  const customerId = req.auth?.userId ?? null;
  const token = installationCredential(req);
  const bind = [
    installationId,
    customerId,
    platform,
    fcmToken,
    notificationsEnabled,
    marketingOptIn,
  ];

  const installationToken = await deviceTransaction(async (transaction) => {
    if (req.auth) await lockActiveCustomerSession(req.auth, transaction);
    if (!token) {
      const createdToken = randomBytes(32).toString('hex');
      const [created] = await query(
        `INSERT INTO public.push_devices
          (installation_id, customer_id, platform, fcm_token, is_enabled,
           marketing_opt_in, last_seen_at, installation_token_hash)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), $7)
         ON CONFLICT (installation_id) DO NOTHING
         RETURNING installation_id`,
        [...bind, hash(createdToken).toString('hex')],
        transaction,
      );
      if (!created) throw new HttpError(403, 'Installation credential required');
      return createdToken;
    }

    await requireOwnership(installationId, token, transaction);
    await query(
      `UPDATE public.push_devices
       SET customer_id = COALESCE($2, customer_id), platform = $3, fcm_token = $4,
           is_enabled = $5, marketing_opt_in = $6, last_seen_at = clock_timestamp()
       WHERE installation_id = $1`,
      bind,
      transaction,
    );
    return null;
  });

  res
    .set('Cache-Control', 'no-store')
    .status(installationToken ? 201 : 200)
    .json({
      installationId,
      ...(installationToken ? { installationToken } : {}),
    });
}

async function mutate(req, res, sql) {
  const { installationId } = req.validated;
  const token = installationCredential(req);
  await deviceTransaction(async (transaction) => {
    await requireOwnership(installationId, token, transaction);
    await query(sql, [installationId], transaction);
  });
  res.status(204).end();
}

export async function unlinkCustomerInstallation(req, installationId, transaction) {
  await requireOwnership(installationId, installationCredential(req), transaction);
  await query(
    'UPDATE public.push_devices SET customer_id = NULL WHERE installation_id = $1 AND customer_id = $2',
    [installationId, req.auth.userId],
    transaction,
  );
}

export function unlink(req, res) {
  return mutate(
    req,
    res,
    'UPDATE public.push_devices SET customer_id = NULL WHERE installation_id = $1',
  );
}

export function unregister(req, res) {
  return mutate(
    req,
    res,
    'UPDATE public.push_devices SET is_enabled = FALSE WHERE installation_id = $1',
  );
}
