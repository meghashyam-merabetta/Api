import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { models } from '../../models/index.js';
import {
  buildPushPayload,
  pushMessaging,
} from '../../app/push-devices/push-messaging.js';
import { HttpError } from '../../shared/errors.js';
import { ADMIN_PERMISSIONS } from '../permissions.js';
import { notificationSchema } from './notifications.schema.js';
import {
  defaultNotificationIcon,
  notificationImageSchema,
} from '../../shared/notification-media.js';

export function requireNotificationPermission(permission) {
  return async (req, _res, next) => {
    const profile = await models.adminProfile.findOne({
      where: { userId: req.auth.userId },
    });
    const permissions = profile?.permissions;
    if (
      !Array.isArray(permissions) ||
      !permissions.some((value) =>
        ['*', ADMIN_PERMISSIONS.manage, permission].includes(value),
      )
    )
      throw new HttpError(403, 'Insufficient notification permission');
    next();
  };
}

const base = 'public.notification_management';
const columns = `notification_id::text, notification_type, target_audience, title,
  message, notification_status, schedule_date, schedule_time, created_at, updated_at,
  created_by, updated_by, notification_audience,
  to_jsonb(n)->>'image_url' AS "imageUrl", to_jsonb(n)->>'click_url' AS "clickUrl"`;
const updateTime = 'updated_at = GREATEST(updated_at, CURRENT_TIMESTAMP)';

async function rows(sql, bind, transaction) {
  try {
    return await sequelize.query(sql, {
      bind,
      transaction,
      type: QueryTypes.SELECT,
      logging: false,
    });
  } catch {
    throw new HttpError(503, 'Notification storage unavailable');
  }
}

function fields(row) {
  return {
    title: row.title,
    message: row.message,
    notificationType: row.notification_type,
    targetAudience: row.target_audience,
    notificationAudience: row.notification_audience,
    imageUrl: row.imageUrl,
    clickUrl: row.clickUrl,
  };
}

function audienceOf(data) {
  return data.notificationType === 'promotional'
    ? { kind: 'promotional' }
    : { kind: 'customers', customerIds: data.notificationAudience };
}

function values(data) {
  return [
    data.notificationType,
    data.targetAudience,
    data.title,
    data.message,
    JSON.stringify(data.notificationAudience),
  ];
}

async function verifyCustomers(data, transaction) {
  if (data.notificationType !== 'personal') return;
  const [result] = await rows(
    'SELECT count(*)::int AS count FROM public.customers WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
    [data.notificationAudience],
    transaction,
  );
  if (result.count !== data.notificationAudience.length)
    throw new HttpError(422, 'Audience includes an unavailable customer');
}

async function find(id, transaction) {
  const [record] = await rows(
    `SELECT ${columns} FROM ${base} n WHERE notification_id = $1${transaction ? ' FOR UPDATE' : ''}`,
    [id],
    transaction,
  );
  if (!record) throw new HttpError(404, 'Notification not found');
  return record;
}

function ensureDraft(record) {
  if (record.notification_status !== 'draft')
    throw new HttpError(409, 'Only draft notifications can be edited or sent');
}

async function tableAvailable(name, transaction) {
  const [row] = await rows(
    'SELECT to_regclass($1) IS NOT NULL AS available',
    [name],
    transaction,
  );
  return row.available;
}

async function branding(transaction) {
  const [saved] = (await tableAvailable('public.notification_branding', transaction))
    ? await rows(
        'SELECT icon_url FROM public.notification_branding WHERE id = 1',
        [],
        transaction,
      )
    : [];
  const icon = notificationImageSchema.safeParse(saved?.icon_url);
  return {
    iconUrl: icon.success ? icon.data : defaultNotificationIcon(),
    configured: icon.success,
  };
}

async function detail(record, transaction) {
  const { iconUrl } = await branding(transaction);
  return { ...record, iconUrl };
}

async function saveMedia(record, changes, transaction) {
  const entries = Object.entries({
    image_url: changes.imageUrl,
    click_url: changes.clickUrl,
  }).filter(([, value]) => value !== undefined);
  if (!entries.length) return record;
  const [updated] = await rows(
    `UPDATE ${base} n SET ${entries.map(([key], index) => key + '=$' + (index + 2)).join(', ')}
     WHERE notification_id=$1 RETURNING ${columns}`,
    [record.notification_id, ...entries.map(([, value]) => value)],
    transaction,
  );
  return updated;
}

async function outgoing(data, transaction) {
  const { iconUrl } = await branding(transaction);
  const message = {
    title: data.title,
    body: data.message,
    ...(iconUrl && { iconUrl }),
    ...(data.imageUrl && { imageUrl: data.imageUrl }),
    ...(data.clickUrl && { clickUrl: data.clickUrl }),
  };
  try {
    buildPushPayload(message);
  } catch {
    throw new HttpError(
      422,
      'Notification content or media exceeds the push payload limits',
    );
  }
  return message;
}

export function createNotificationHandlers(messaging = pushMessaging) {
  return {
    async getBranding(_req, res) {
      res.json({ data: await branding() });
    },
    async setBranding(req, res) {
      const { iconUrl } = req.validated;
      if (iconUrl === null) {
        await rows('DELETE FROM public.notification_branding WHERE id=1', []);
      } else {
        await rows(
          `INSERT INTO public.notification_branding (id, icon_url) VALUES (1, $1)
          ON CONFLICT (id) DO UPDATE SET icon_url=EXCLUDED.icon_url`,
          [iconUrl],
        );
      }
      res.json({ data: await branding() });
    },
    async eligibleCustomers(req, res) {
      const { q, limit, offset } = req.validatedQuery;
      const name = "trim(concat_ws(' ', c.first_name, c.last_name))";
      const records = await rows(
        `SELECT c.id, COALESCE(NULLIF(${name}, ''), 'Unnamed customer') AS label
         FROM public.customers c
         WHERE c.deleted_at IS NULL
           AND (strpos(lower(${name}), lower($1)) > 0 OR c.id::text = lower($1))
           AND EXISTS (
             SELECT 1 FROM public.push_devices d
             WHERE d.customer_id = c.id AND d.is_enabled = TRUE AND d.marketing_opt_in = TRUE
           )
         ORDER BY label, c.id LIMIT $2 OFFSET $3`,
        [q, limit + 1, offset],
      );
      res.set('Cache-Control', 'no-store').json({
        data: records.slice(0, limit),
        pagination: {
          limit,
          offset,
          hasMore: offset + limit <= 1000 && records.length > limit,
        },
      });
    },
    async list(req, res) {
      const { limit, offset, status, type } = req.validatedQuery;
      const records = await rows(
        `SELECT ${columns} FROM ${base} n
         WHERE ($1::text IS NULL OR notification_status = $1)
           AND ($2::text IS NULL OR notification_type = $2)
         ORDER BY notification_id DESC LIMIT $3 OFFSET $4`,
        [status ?? null, type ?? null, limit + 1, offset],
      );
      res.json({
        data: records.slice(0, limit),
        pagination: { limit, offset, hasMore: records.length > limit },
      });
    },
    async get(req, res) {
      res.json({ data: await detail(await find(req.validatedParams.id)) });
    },
    async create(req, res) {
      const data = req.validated;
      const record = await sequelize.transaction(async (transaction) => {
        await verifyCustomers(data, transaction);
        const [created] = await rows(
          `INSERT INTO ${base} AS n (notification_type, target_audience, title, message,
            notification_audience, notification_status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5::jsonb, 'draft', $6, $6) RETURNING ${columns}`,
          [...values(data), req.auth.userId],
          transaction,
        );
        return detail(await saveMedia(created, data, transaction), transaction);
      });
      res.status(201).json({ data: record });
    },
    async update(req, res) {
      const { id } = req.validatedParams;
      const record = await sequelize.transaction(async (transaction) => {
        const draft = await find(id, transaction);
        ensureDraft(draft);
        const data = notificationSchema.parse({ ...fields(draft), ...req.validated });
        await verifyCustomers(data, transaction);
        const [updated] = await rows(
          `UPDATE ${base} n SET notification_type = $1, target_audience = $2, title = $3,
             message = $4, notification_audience = $5::jsonb, updated_by = $6, ${updateTime}
           WHERE notification_id = $7 RETURNING ${columns}`,
          [...values(data), req.auth.userId, id],
          transaction,
        );
        return detail(await saveMedia(updated, req.validated, transaction), transaction);
      });
      res.json({ data: record });
    },
    async preview(req, res) {
      const record = await find(req.validatedParams.id);
      const audience = audienceOf(notificationSchema.parse(fields(record)));
      let eligible;
      try {
        eligible = await messaging.countAudience(audience);
      } catch {
        throw new HttpError(503, 'Notification preview unavailable');
      }
      res.json({ data: { eligible, estimate: true } });
    },
    async send(req, res) {
      const { id } = req.validatedParams;
      const adminId = req.auth.userId;
      const data = await sequelize.transaction(async (transaction) => {
        const record = await find(id, transaction);
        ensureDraft(record);
        const validated = notificationSchema.parse(fields(record));
        await rows(
          `UPDATE ${base} SET notification_status = 'processing', updated_by = $2, ${updateTime}
           WHERE notification_id = $1`,
          [id, adminId],
          transaction,
        );
        return {
          audience: audienceOf(validated),
          message: await outgoing(validated, transaction),
        };
      });
      let counts;
      try {
        const { attempted, accepted, failed } = await messaging.sendToAudience(
          data.audience,
          data.message,
        );
        counts = { attempted, accepted, failed };
      } catch {
        // The persisted claim prevents a retry when provider outcome is unknown.
        throw new HttpError(
          503,
          'Push sending could not be completed. Notification remains processing for review.',
        );
      }
      const status = counts.accepted > 0 ? 'sent' : 'failed';
      const outcome =
        counts.attempted === 0
          ? 'no-eligible-recipients'
          : counts.accepted === 0
            ? 'none-accepted'
            : counts.failed > 0
              ? 'partially-accepted'
              : 'accepted';
      const [record] = await rows(
        `UPDATE ${base} SET notification_status = $2, updated_by = $3, ${updateTime}
         WHERE notification_id = $1 AND notification_status = 'processing' RETURNING notification_id::text`,
        [id, status, adminId],
      );
      if (!record) throw new HttpError(409, 'Notification status changed while sending');
      res.json({ data: { notificationId: id, status, outcome, ...counts } });
    },
    async testSend(req, res) {
      const { id } = req.validatedParams;
      const { installationId, requestId } = req.validated;
      const adminId = req.auth.userId;
      const claim = await sequelize.transaction(async (transaction) => {
        await rows(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          ['notification-test:' + adminId],
          transaction,
        );
        const [previous] = await rows(
          `SELECT admin_id, notification_id::text, installation_id, result
           FROM public.notification_test_sends WHERE request_id=$1`,
          [requestId],
          transaction,
        );
        if (previous) {
          if (
            previous.admin_id === adminId &&
            previous.notification_id === id &&
            previous.installation_id === installationId &&
            previous.result
          )
            return { result: previous.result };
          throw new HttpError(409, 'Test request already claimed');
        }
        const [recent] = await rows(
          `SELECT 1 FROM public.notification_test_sends
           WHERE admin_id=$1 AND created_at > clock_timestamp() - interval '15 seconds' LIMIT 1`,
          [adminId],
          transaction,
        );
        if (recent)
          throw new HttpError(429, 'Wait before starting another notification test');
        const record = await find(id, transaction);
        ensureDraft(record);
        const data = notificationSchema.parse(fields(record));
        const [device] = await rows(
          `SELECT 1 FROM public.push_devices WHERE installation_id=$1 AND platform='web'
           AND is_enabled AND marketing_opt_in`,
          [installationId],
          transaction,
        );
        if (!device)
          throw new HttpError(422, 'The selected Web installation is not eligible');
        const message = await outgoing(data, transaction);
        const [claimed] = await rows(
          `INSERT INTO public.notification_test_sends (request_id,admin_id,notification_id,installation_id)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING request_id`,
          [requestId, adminId, id, installationId],
          transaction,
        );
        if (!claimed) throw new HttpError(409, 'Test request already claimed');
        return { audience: { ...audienceOf(data), platform: 'web' }, message };
      });
      if (claim.result) return res.json({ data: claim.result });
      let result;
      try {
        const { attempted, accepted, failed, results } =
          await messaging.sendToInstallation(
            installationId,
            claim.audience,
            claim.message,
          );
        const response = results[0];
        result = {
          installationId,
          attempted,
          accepted,
          failed,
          outcome: accepted ? 'accepted' : attempted ? 'not-accepted' : 'not-eligible',
          ...(response?.messageId && { messageId: response.messageId }),
          ...(response?.code && { errorCode: response.code }),
        };
      } catch {
        throw new HttpError(
          503,
          'Test outcome unavailable. This request will not be resent.',
        );
      }
      await rows(
        'UPDATE public.notification_test_sends SET result=$2::jsonb WHERE request_id=$1',
        [requestId, JSON.stringify(result)],
      );
      res.json({ data: result });
    },
  };
}
