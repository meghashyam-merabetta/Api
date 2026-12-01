import { QueryTypes } from 'sequelize';
import { z } from 'zod';
import { sequelize } from '../../config/database.js';
import { getFirebaseMessaging } from '../../shared/firebase.js';
import {
  notificationClickSchema,
  notificationImageSchema,
} from '../../shared/notification-media.js';

const uuid = z.uuid().transform((id) => id.toLowerCase());
const audienceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal'), customerId: uuid }),
  z.strictObject({
    kind: z.literal('customers'),
    customerIds: z.array(uuid).min(1).max(500),
    platform: z.literal('web').optional(),
  }),
  z.strictObject({
    kind: z.literal('promotional'),
    platform: z.literal('web').optional(),
  }),
]);

function eligibleDevices(audience, installationIds, columns) {
  const customerIds =
    audience.kind === 'customers'
      ? audience.customerIds
      : audience.kind === 'personal'
        ? [audience.customerId]
        : null;
  return {
    sql: `SELECT ${columns} FROM public.push_devices
         WHERE is_enabled = TRUE
           AND (($1::uuid[] IS NOT NULL AND customer_id = ANY($1::uuid[])
                 AND EXISTS (SELECT 1 FROM public.customers c
                             WHERE c.id = customer_id AND c.deleted_at IS NULL))
                OR ($1::uuid[] IS NULL AND marketing_opt_in = TRUE))
           AND ($2::uuid[] IS NULL OR installation_id = ANY($2::uuid[]))
           AND (NOT $3::boolean OR marketing_opt_in = TRUE)
           AND ($4::text IS NULL OR platform = $4)`,
    options: {
      bind: [
        customerIds,
        installationIds,
        audience.kind === 'customers',
        audience.platform ?? null,
      ],
      type: QueryTypes.SELECT,
      logging: false,
    },
  };
}
const messageSchema = z.strictObject({
  imageUrl: notificationImageSchema.optional(),
  clickUrl: notificationClickSchema.optional(),
  iconUrl: z.url({ protocol: /^https$/ }).optional(),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(4096),
  data: z
    .record(
      z
        .string()
        .min(1)
        .refine(
          (key) =>
            !/^(?:from$|message_type$|google\.|gcm\.|__proto__$|constructor$|prototype$)/i.test(
              key,
            ),
        ),
      z.string(),
    )
    .optional(),
});

const permanent = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
]);
const retryable = new Set([
  'messaging/server-unavailable',
  'messaging/internal-error',
  'messaging/message-rate-exceeded',
  'messaging/device-message-rate-exceeded',
  'messaging/topics-message-rate-exceeded',
  'app/network-error',
  'app/network-timeout',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
]);
const rejected = new Set([
  'messaging/invalid-argument',
  'messaging/invalid-payload',
  'messaging/invalid-data-payload-key',
  'messaging/payload-size-limit-exceeded',
  'messaging/mismatched-credential',
  'messaging/authentication-error',
  'messaging/third-party-auth-error',
  'messaging/invalid-apns-credentials',
  'app/invalid-credential',
]);

function failure(error, perTarget) {
  const code = error?.code;
  if (perTarget && permanent.has(code))
    return { code, retryable: false, category: 'invalid-target' };
  if (retryable.has(code)) return { code, retryable: true, category: 'temporary' };
  if (rejected.has(code)) return { code, retryable: false, category: 'rejected' };
  return { code: 'fcm/unknown-error', retryable: true, category: 'unknown' };
}

export function buildPushPayload(message) {
  const { title, body, data, imageUrl, iconUrl, clickUrl } = messageSchema.parse(message);
  const payload = {
    notification: { title, body, ...(imageUrl && { imageUrl }) },
    ...(data && { data }),
    ...(imageUrl && {
      apns: { payload: { aps: { mutableContent: true } }, fcmOptions: { imageUrl } },
    }),
    ...((iconUrl || imageUrl || clickUrl) && {
      webpush: {
        ...((iconUrl || imageUrl) && {
          notification: {
            ...(iconUrl && { icon: iconUrl }),
            ...(imageUrl && { image: imageUrl }),
          },
        }),
        ...(clickUrl && { fcmOptions: { link: clickUrl } }),
      },
    }),
  };
  if (Buffer.byteLength(JSON.stringify(payload)) > 4096)
    throw new Error('Push notification payload exceeds the service size limit');
  return payload;
}

export function createPushMessagingService({
  database = sequelize,
  messagingProvider = getFirebaseMessaging,
} = {}) {
  // At most one multicast call per service instance, including concurrent callers.
  let pendingBatch = Promise.resolve();
  function queueBatch(work) {
    const batch = pendingBatch.then(work);
    pendingBatch = batch.catch(() => {});
    return batch;
  }

  async function resolveTargets(audience, installationIds) {
    try {
      const { sql, options } = eligibleDevices(
        audience,
        installationIds,
        'installation_id, fcm_token',
      );
      const rows = await database.query(sql + ' ORDER BY installation_id', options);
      return [...new Map(rows.map((row) => [row.fcm_token, row])).values()];
    } catch {
      throw new Error('Push recipient lookup failed');
    }
  }

  async function send(message, audience, installationIds = null) {
    const payload = buildPushPayload(message);
    if (installationIds?.length === 0)
      return { attempted: 0, accepted: 0, failed: 0, results: [] };

    const targets = await resolveTargets(audience, installationIds);
    const results = [];
    const attemptedTokens = new Set();
    if (targets.length) {
      for (let start = 0; start < targets.length; start += 500) {
        const ids = targets.slice(start, start + 500).map((row) => row.installation_id);
        const { batch, responses, batchFailure } = await queueBatch(async () => {
          // Consent, ownership and token rotation may change while a batch waits.
          const current = await resolveTargets(audience, ids);
          const batch = current.filter((row) => !attemptedTokens.has(row.fcm_token));
          if (!batch.length) return { batch, responses: [] };
          const messaging = messagingProvider();
          const tokens = batch.map((row) => row.fcm_token);
          for (const token of tokens) attemptedTokens.add(token);
          try {
            const { responses } = await messaging.sendEachForMulticast({
              ...payload,
              tokens,
            });
            if (!Array.isArray(responses) || responses.length !== batch.length)
              throw new Error();
            return { batch, responses };
          } catch (error) {
            return { batch, batchFailure: failure(error, false) };
          }
        });
        if (batchFailure) {
          for (const { installation_id: installationId } of batch)
            results.push({ installationId, status: 'failed', ...batchFailure });
          continue;
        }
        for (const [index, row] of batch.entries()) {
          const response = responses[index];
          const installationId = row.installation_id;
          if (response?.success) {
            results.push({
              installationId,
              status: 'accepted',
              messageId: response.messageId,
            });
            continue;
          }
          const result = {
            installationId,
            status: 'failed',
            ...failure(response?.error, true),
          };
          if (result.category === 'invalid-target') {
            try {
              const [updated] = await database.query(
                `UPDATE public.push_devices SET is_enabled = FALSE
                 WHERE installation_id = $1 AND fcm_token = $2 AND is_enabled = TRUE
                 RETURNING installation_id`,
                { bind: [installationId, row.fcm_token], logging: false },
              );
              result.cleanup = updated.length ? 'disabled' : 'unchanged';
            } catch {
              result.cleanup = 'failed';
            }
          }
          results.push(result);
        }
      }
    }
    const accepted = results.filter((result) => result.status === 'accepted').length;
    return {
      attempted: results.length,
      accepted,
      failed: results.length - accepted,
      results,
    };
  }

  return {
    countAudience: async (audience) => {
      const { sql, options } = eligibleDevices(
        audienceSchema.parse(audience),
        null,
        'count(DISTINCT fcm_token)::int AS count',
      );
      const [row] = await database.query(sql, options);
      return row.count;
    },
    sendToAudience: (audience, message) => send(message, audienceSchema.parse(audience)),
    sendToInstallation: (installationId, audience, message) =>
      send(message, audienceSchema.parse(audience), [uuid.parse(installationId)]),
    sendToInstallations: (installationIds, audience, message) =>
      send(message, audienceSchema.parse(audience), [
        ...new Set(z.array(uuid).parse(installationIds)),
      ]),
    sendToCustomer: (customerId, message) =>
      send(message, { kind: 'personal', customerId: uuid.parse(customerId) }),
  };
}

export const pushMessaging = createPushMessagingService();
