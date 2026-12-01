import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { sequelize } from '../src/config/database.js';
import { Customer, CustomerLoginLog } from '../src/models/customer.model.js';

const path = '/api/app/push-devices';
const origin = env.ALLOWED_ORIGINS[0];
const registration = () => ({
  installationId: randomUUID(),
  platform: 'android',
  fcmToken: randomUUID(),
  notificationsEnabled: true,
  marketingOptIn: true,
});
const post = (action, body) =>
  request(app)
    .post(path + '/' + action)
    .set('Origin', origin)
    .send(body);

test('push routes enforce origin, validate input and reject malformed authorization', async () => {
  await request(app)
    .post(path + '/register')
    .send(registration())
    .expect(403);
  await post('register', {}).expect(422);
  await post('register', { ...registration(), fcmToken: 'invalid\0token' }).expect(422);
  await post('register', { ...registration(), customer_id: randomUUID() }).expect(422);
  await post('register', registration())
    .set('Authorization', 'Bearer malformed')
    .expect(401);
  await post('register', registration())
    .set('Authorization', 'Basic invalid')
    .expect(401);
  await request(app)
    .options(path + '/register')
    .set('Origin', origin)
    .set('Access-Control-Request-Method', 'POST')
    .expect('Access-Control-Allow-Headers', /X-Installation-Token/i);
});

test('push storage failures return a sanitized response', async (t) => {
  const body = registration();
  t.mock.method(sequelize, 'transaction', async () => {
    throw new Error(body.fcmToken);
  });
  const result = await post('register', body).expect(503);
  assert.deepEqual(result.body, { error: 'Push device storage unavailable' });
});

test(
  'push lifecycle and concurrency against isolated PostgreSQL',
  {
    skip: !process.env.PUSH_DATABASE_TEST,
  },
  async (t) => {
    assert.equal(env.NODE_ENV, 'test');
    assert.equal(env.DB_NAME, 'push_devices_test');
    assert.match(env.DB_HOST, /^\/(?:private\/)?tmp\/merabetta-push\.[a-zA-Z0-9]+$/);
    t.after(() => sequelize.close());
    await Customer.sync();
    await CustomerLoginLog.sync();
    await sequelize.query(`
    CREATE TABLE public.push_devices (
      installation_id UUID PRIMARY KEY,
      customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
      platform VARCHAR(10) NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
      fcm_token TEXT NOT NULL UNIQUE,
      is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
    await sequelize.query(
      await readFile(
        new URL('../sql/push-device-ownership.sql', import.meta.url),
        'utf8',
      ),
    );

    async function session(expiresAt = null, customerId) {
      const id = customerId ?? (await Customer.create({})).id;
      const token = randomBytes(32).toString('hex');
      await CustomerLoginLog.create({
        customerId: id,
        expiresAt,
        tokenHash: createHash('sha256').update(token).digest('hex'),
      });
      return {
        id,
        bearer: 'Bearer ' + token,
        cookie: 'customer_auth=' + token,
      };
    }
    async function device(id) {
      const [[row]] = await sequelize.query(
        'SELECT * FROM public.push_devices WHERE installation_id = $1',
        { bind: [id] },
      );
      return row;
    }

    const a = await session();
    const b = await session();
    const expired = await session(new Date(0));
    await post('register', registration())
      .set('Authorization', expired.bearer)
      .expect(401);
    const authenticated = registration();
    await request(app)
      .post(path + '/register')
      .set('X-App-Client', 'native')
      .set('Authorization', a.bearer)
      .send(authenticated)
      .expect(201);
    assert.equal((await device(authenticated.installationId)).customer_id, a.id);

    const body = registration();
    const responses = await Promise.all([post('register', body), post('register', body)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [201, 403]);
    const { installationToken } = responses.find(
      (response) => response.status === 201,
    ).body;
    assert.match(installationToken, /^[0-9a-f]{64}$/);
    const id = { installationId: body.installationId };
    const guest = await device(id.installationId);
    assert.equal(guest.customer_id, null);
    assert.equal(
      guest.installation_token_hash,
      createHash('sha256').update(installationToken).digest('hex'),
    );
    const owned = (action, payload = id) =>
      post(action, payload).set('X-Installation-Token', installationToken);
    await post('register', body)
      .set('Authorization', b.bearer)
      .set('X-Installation-Token', 'a'.repeat(64))
      .expect(403);
    await post('register', { ...body, installationId: randomUUID() }).expect(409);
    await owned('register', { ...body, fcmToken: authenticated.fcmToken }).expect(409);
    assert.equal((await device(id.installationId)).fcm_token, body.fcmToken);
    const rotated = { ...body, fcmToken: randomUUID() };
    const updated = await owned('register', rotated).set('Cookie', a.cookie).expect(200);
    assert.deepEqual(updated.body, id);
    assert.equal((await device(id.installationId)).customer_id, a.id);
    await owned('register', rotated).set('Authorization', b.bearer).expect(200);
    await owned('register', rotated).expect(200);
    const linked = await device(id.installationId);
    assert.equal(linked.customer_id, b.id);
    assert.equal(linked.fcm_token, rotated.fcmToken);
    assert.ok(linked.last_seen_at > guest.last_seen_at);
    await post('unlink', id).expect(403);
    await owned('unlink').expect(204);
    await owned('unlink').expect(204);
    const unlinked = await device(id.installationId);
    assert.equal(unlinked.customer_id, null);
    assert.equal(unlinked.marketing_opt_in, true);
    assert.equal(unlinked.is_enabled, true);
    await owned('unregister').expect(204);
    await owned('unregister').expect(204);
    const disabled = await device(id.installationId);
    assert.equal(disabled.is_enabled, false);
    assert.equal(disabled.marketing_opt_in, true);

    const logout = (account, payload = {}) =>
      request(app)
        .post('/api/app/auth/logout')
        .set('X-App-Client', 'native')
        .set('Authorization', account.bearer)
        .send(payload);
    const logoutDevice = (account, payload, proof) =>
      logout(account, { installationId: payload.installationId }).set(
        'X-Installation-Token',
        proof,
      );
    const first = await session();
    const second = await session(null, first.id);
    const firstDevice = registration();
    const secondDevice = registration();
    const firstCreated = await post('register', firstDevice)
      .set('Authorization', first.bearer)
      .expect(201);
    const secondCreated = await post('register', secondDevice)
      .set('Authorization', second.bearer)
      .expect(201);
    const proof = firstCreated.body.installationToken;
    const refresh = (account) =>
      post('register', firstDevice)
        .set('Authorization', account.bearer)
        .set('X-Installation-Token', proof);

    await logoutDevice(first, firstDevice, secondCreated.body.installationToken).expect(
      403,
    );
    assert.equal((await device(firstDevice.installationId)).customer_id, first.id);
    await logoutDevice(first, firstDevice, proof).expect(204);
    await logoutDevice(first, firstDevice, proof).expect(401);
    await refresh(first).expect(401);
    const loggedOut = await device(firstDevice.installationId);
    assert.equal(loggedOut.customer_id, null);
    assert.equal(loggedOut.marketing_opt_in, true);
    assert.equal(loggedOut.is_enabled, true);
    await post('register', secondDevice)
      .set('Authorization', second.bearer)
      .set('X-Installation-Token', secondCreated.body.installationToken)
      .expect(200);

    // A new account takes ownership before the former account logs out.
    const former = await session();
    const current = await session();
    await refresh(former).expect(200);
    await refresh(current).expect(200);
    await logoutDevice(former, firstDevice, proof).expect(204);
    assert.equal((await device(firstDevice.installationId)).customer_id, current.id);

    // Hold a request after middleware has verified its session, before it locks
    // that session inside the mutation transaction.
    const verified = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const findOne = CustomerLoginLog.findOne;
    let paused = false;
    const mock = t.mock.method(CustomerLoginLog, 'findOne', async function (options) {
      const session = await findOne.call(this, options);
      if (!paused && !options.transaction) {
        paused = true;
        verified.resolve();
        await resume.promise;
      }
      return session;
    });
    const delayed = refresh(current).then((response) => response.status);
    try {
      await Promise.race([
        verified.promise,
        delayed.then(() => {
          throw new Error('Registration finished before verification barrier');
        }),
      ]);
      await logoutDevice(current, firstDevice, proof).expect(204);
    } finally {
      resume.resolve();
      mock.mock.restore();
    }
    assert.equal(await delayed, 401);
    assert.equal((await device(firstDevice.installationId)).customer_id, null);

    const winner = await session();
    const locked = Promise.withResolvers();
    const logoutVerified = Promise.withResolvers();
    const finishRegistration = Promise.withResolvers();
    let registrationLocked = false;
    const lockMock = t.mock.method(CustomerLoginLog, 'findOne', async function (options) {
      const session = await findOne.call(this, options);
      if (options.transaction && !registrationLocked) {
        registrationLocked = true;
        locked.resolve();
        await finishRegistration.promise;
      } else if (!options.transaction && registrationLocked) {
        logoutVerified.resolve();
      }
      return session;
    });
    const registering = refresh(winner).then((response) => response.status);
    let loggingOut;
    try {
      await Promise.race([
        locked.promise,
        registering.then(() => {
          throw new Error('Registration finished before locking the session');
        }),
      ]);
      loggingOut = logoutDevice(winner, firstDevice, proof).then(
        (response) => response.status,
      );
      await Promise.race([
        logoutVerified.promise,
        loggingOut.then(() => {
          throw new Error('Logout finished before verifying its session');
        }),
      ]);
    } finally {
      finishRegistration.resolve();
      lockMock.mock.restore();
    }
    assert.equal(await registering, 200);
    assert.equal(await loggingOut, 204);
    assert.equal((await device(firstDevice.installationId)).customer_id, null);

    await logoutDevice(second, firstDevice, proof).expect(204);
    assert.equal((await device(firstDevice.installationId)).marketing_opt_in, true);
    assert.equal((await device(secondDevice.installationId)).customer_id, second.id);
    const legacy = await session();
    await request(app)
      .post('/api/app/auth/logout')
      .set('Origin', origin)
      .set('Cookie', legacy.cookie)
      .set('Content-Type', 'application/json')
      .expect(204);
    await post('register', registration()).set('Cookie', legacy.cookie).expect(401);
  },
);
