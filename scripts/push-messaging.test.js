import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createFirebaseMessagingProvider } from '../src/shared/firebase.js';
import { createPushMessagingService } from '../src/app/push-devices/push-messaging.js';

const message = { title: 'Test', body: 'Synthetic message', data: { path: '/test' } };
const promotional = { kind: 'promotional' };
const makeDevice = (customer = null, optedIn = true, enabled = true) => ({
  installation_id: randomUUID(),
  fcm_token: randomUUID(),
  customer,
  optedIn,
  enabled,
});
const failed = (code) => ({
  success: false,
  error: { code, message: 'sensitive provider details' },
});

function fixture(
  rows,
  respond = (token) => ({
    success: true,
    messageId: 'test-' + rows.findIndex((row) => row.fcm_token === token),
  }),
) {
  const batches = [];
  const updates = [];
  const database = {
    async query(sql, { bind, logging }) {
      assert.equal(logging, false);
      if (sql.startsWith('SELECT')) {
        assert.match(sql, /is_enabled = TRUE/);
        assert.match(sql, /customer_id = ANY\(\$1::uuid\[\]\)/);
        assert.match(sql, /marketing_opt_in = TRUE/);
        assert.match(sql, /installation_id = ANY\(\$2::uuid\[\]\)/);
        const [customer, ids, needsConsent] = bind;
        return rows
          .filter(
            (row) =>
              row.enabled &&
              (customer ? customer.includes(row.customer) : row.optedIn) &&
              (!needsConsent || row.optedIn) &&
              (!ids || ids.includes(row.installation_id)),
          )
          .map(({ installation_id, fcm_token }) => ({ installation_id, fcm_token }));
      }
      assert.match(sql, /installation_id = \$1 AND fcm_token = \$2/);
      updates.push(bind);
      const row = rows.find(
        (row) => row.installation_id === bind[0] && row.fcm_token === bind[1],
      );
      if (row) row.enabled = false;
      return [row ? [row] : []];
    },
  };
  const service = createPushMessagingService({
    database,
    messagingProvider: () => ({
      async sendEachForMulticast(payload) {
        batches.push(payload);
        return { responses: payload.tokens.map(respond) };
      },
    }),
  });
  return { service, batches, updates };
}

test('Firebase loads lazily, normalizes PEM newlines, and reuses the matching app', () => {
  const config = {
    FCM_PROJECT_ID: 'staging-project',
    FCM_CLIENT_EMAIL: 'mock@example.test',
    FCM_PRIVATE_KEY: 'begin\\nend',
  };
  const apps = [];
  const client = {};
  let initialized = 0;
  const sdk = {
    getApps: () => apps,
    cert: ({ privateKey }) => assert.equal(privateKey, 'begin\nend'),
    initializeApp: (options, name) => {
      initialized++;
      const app = { name, options };
      apps.push(app);
      return app;
    },
    getMessaging: () => client,
  };
  const provider = createFirebaseMessagingProvider(config, sdk);
  assert.equal(initialized, 0);
  assert.throws(createFirebaseMessagingProvider({}, sdk), /requires FCM_PROJECT_ID/);
  assert.equal(provider(), client);
  assert.equal(provider(), client);
  assert.equal(createFirebaseMessagingProvider(config, sdk)(), client);
  assert.equal(initialized, 1);
  assert.throws(
    createFirebaseMessagingProvider(
      { ...config, FCM_PROJECT_ID: 'another-project' },
      sdk,
    ),
    /different project/,
  );
});

test('installation and customer sends honor enablement, identity and independent marketing consent', async () => {
  const customer = randomUUID();
  const personal = makeDevice(customer, false);
  const guest = makeDevice();
  const disabled = makeDevice(customer, true, false);
  const optedOut = makeDevice(null, false);
  const other = makeDevice(randomUUID());
  const { service, batches } = fixture([personal, guest, disabled, optedOut, other]);
  assert.equal((await service.sendToCustomer(customer, message)).accepted, 1);
  assert.deepEqual(batches[0].tokens, [personal.fcm_token]);
  const result = await service.sendToInstallation(
    guest.installation_id,
    promotional,
    message,
  );
  assert.deepEqual(
    result.results.map((row) => row.installationId),
    [guest.installation_id],
  );
  assert.deepEqual(batches[1].data, message.data);
  const all = await service.sendToInstallations(
    [personal, guest, disabled, optedOut, other].map((row) => row.installation_id),
    promotional,
    message,
  );
  assert.equal(all.accepted, 2);
  assert.deepEqual(batches[2].tokens, [guest.fcm_token, other.fcm_token]);
  assert.equal(
    (await service.sendToInstallations([], promotional, message)).attempted,
    0,
  );
  assert.equal(
    (
      await service.sendToInstallation(
        guest.installation_id,
        { kind: 'personal', customerId: customer },
        message,
      )
    ).attempted,
    0,
  );
  assert.equal(batches.length, 3);
});

test('deduplicates and maps partial results across the 500-target boundary', async () => {
  const rows = Array.from({ length: 501 }, () => makeDevice());
  const { service, batches, updates } = fixture([...rows, rows[0]], (token) =>
    token === rows[500].fcm_token
      ? failed('messaging/server-unavailable')
      : { success: true },
  );
  const result = await service.sendToInstallations(
    [...rows, rows[0]].map((row) => row.installation_id),
    promotional,
    message,
  );
  assert.deepEqual(
    batches.map((batch) => batch.tokens.length),
    [500, 1],
  );
  assert.deepEqual([result.attempted, result.accepted, result.failed], [501, 500, 1]);
  assert.equal(result.results[500].installationId, rows[500].installation_id);
  assert.equal(result.results[500].retryable, true);
  assert.equal(rows[500].enabled, true);
  assert.equal(updates.length, 0);
});

test('only target-specific permanent failures disable devices, with a rotation guard', async () => {
  const bad = makeDevice();
  const rotating = makeDevice();
  const rejected = makeDevice();
  const previous = rotating.fcm_token;
  const { service } = fixture([bad, rotating, rejected], (token) => {
    if (token === previous) rotating.fcm_token = randomUUID();
    return failed(
      token === rejected.fcm_token
        ? 'messaging/invalid-argument'
        : 'messaging/registration-token-not-registered',
    );
  });
  const result = await service.sendToInstallations(
    [bad, rotating, rejected].map((row) => row.installation_id),
    promotional,
    message,
  );
  assert.deepEqual(
    result.results.map((row) => row.cleanup),
    ['disabled', 'unchanged', undefined],
  );
  assert.deepEqual(
    [bad.enabled, rotating.enabled, rejected.enabled],
    [false, true, true],
  );
});

test('rechecks consent after a campaign has resolved its initial recipients', async () => {
  const rows = Array.from({ length: 501 }, () => makeDevice());
  const { service, batches } = fixture(rows, () => {
    rows[500].optedIn = false;
    return { success: true };
  });
  const result = await service.sendToAudience(promotional, message);
  assert.equal(result.attempted, 500);
  assert.deepEqual(
    batches.map((batch) => batch.tokens.length),
    [500],
  );
});

test('whole batch exceptions are sanitized and invalid payloads never dispatch', async () => {
  const row = makeDevice();
  const { service, batches, updates } = fixture([row], () => {
    throw Object.assign(new Error('sensitive provider details'), { code: 'ECONNRESET' });
  });
  const result = await service.sendToInstallation(
    row.installation_id,
    promotional,
    message,
  );
  assert.deepEqual(result.results, [
    {
      installationId: row.installation_id,
      status: 'failed',
      code: 'ECONNRESET',
      retryable: true,
      category: 'temporary',
    },
  ]);
  await assert.rejects(
    service.sendToInstallation(row.installation_id, promotional, {
      ...message,
      title: ' ',
    }),
  );
  await assert.rejects(
    service.sendToInstallation(row.installation_id, promotional, {
      ...message,
      data: { path: 1 },
    }),
  );
  await assert.rejects(
    service.sendToInstallation(row.installation_id, promotional, {
      ...message,
      data: { 'google.test': 'invalid' },
    }),
  );
  await assert.rejects(
    service.sendToInstallation(row.installation_id, promotional, {
      ...message,
      body: 'é'.repeat(3000),
    }),
    /size limit/,
  );
  assert.equal(batches.length, 1);
  assert.equal(updates.length, 0);
});
