import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { sequelize } from '../src/config/database.js';
import { models } from '../src/models/index.js';
import { signToken } from '../src/shared/tokens.js';
import {
  createPushMessagingService,
  pushMessaging,
} from '../src/app/push-devices/push-messaging.js';
import { notificationSchema } from '../src/admin/notifications/notifications.schema.js';
import { imageUrl } from '../src/shared/image-storage.js';

const promo = {
  title: 'Synthetic campaign',
  message: 'Test only',
  notificationType: 'promotional',
  targetAudience: 'opted-in',
  notificationAudience: ['opted-in'],
};
const path = '/api/admin/notifications';

test('campaign schema accepts only canonical audience combinations and server-owned audit fields', () => {
  assert.equal(notificationSchema.safeParse(promo).success, true);
  for (const changes of [
    { notificationAudience: [] },
    { targetAudience: 'all' },
    { clickUrl: 'https://unapproved.invalid/' },
    { imageUrl: 'http://localhost/logo.png' },
    {
      notificationType: 'personal',
      targetAudience: 'customers',
      notificationAudience: ['bad-uuid'],
    },
    { created_by: randomUUID() },
    { notificationStatus: 'sent' },
  ])
    assert.equal(notificationSchema.safeParse({ ...promo, ...changes }).success, false);
});

test(
  'CMS campaign lifecycle with database-backed authorization and mocked Firebase',
  {
    skip: !process.env.NOTIFICATIONS_DATABASE_TEST,
  },
  async (t) => {
    assert.equal(env.NODE_ENV, 'test');
    assert.equal(env.DB_NAME, 'notifications_test');
    assert.match(
      env.DB_HOST,
      /^\/(?:private\/)?tmp\/merabetta-notifications\.[a-zA-Z0-9]+$/,
    );
    t.after(() => sequelize.close());
    for (const model of [
      models.user,
      models.session,
      models.adminProfile,
      models.customer,
    ])
      await model.sync();
    await sequelize.query(`
    CREATE TABLE public.notification_management (
      notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      notification_type varchar(50) NOT NULL, target_audience varchar(50) NOT NULL,
      title varchar(200) NOT NULL CHECK (title <> 'force db failure'), message text NOT NULL,
      schedule_date date, schedule_time time, notification_status varchar(30) NOT NULL
        CHECK (notification_status IN ('draft','scheduled','processing','sent','failed','cancelled')),
      created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP CHECK (updated_at >= created_at),
      created_by uuid NOT NULL REFERENCES public.users(id), updated_by uuid REFERENCES public.users(id),
      notification_audience jsonb NOT NULL CHECK (jsonb_array_length(notification_audience) > 0)
    );
    CREATE TABLE public.push_devices (
      installation_id uuid PRIMARY KEY, customer_id uuid REFERENCES public.customers(id),
      fcm_token text NOT NULL UNIQUE, is_enabled boolean NOT NULL, marketing_opt_in boolean NOT NULL,
      platform varchar(10) NOT NULL DEFAULT 'web'
    );
  `);

    async function admin(permissions) {
      const user = await models.user.create({
        realm: 'admin',
        name: 'Fixture',
        email: randomUUID() + '@example.test',
        passwordHash: 'unused',
      });
      const id = randomUUID();
      await models.session.create({ id, realm: 'admin', userId: user.id });
      await models.adminProfile.create({ userId: user.id, permissions });
      return { id: user.id, cookie: 'admin_auth=' + signToken('admin', user.id, id) };
    }
    const ordinary = await admin([]);
    const editor = await admin(['notifications.manage', 'notifications.read']);
    const sender = await admin(['notifications.send']);
    const superAdmin = await admin(['*']);
    const call = (method, suffix, actor, body = {}) => {
      const client = request(app);
      const req = client[method](path + suffix).set('Origin', env.ALLOWED_ORIGINS[0]);
      if (actor) req.set('Cookie', actor.cookie);
      return method === 'get' ? req : req.send(body);
    };
    const customer = await models.customer.create({
      firstName: 'Fixture',
      lastName: 'Opted Out',
    });
    const other = await models.customer.create({
      firstName: 'Fixture',
      lastName: "O'Neil",
      email: 'synthetic@example.test',
    });
    const empty = await models.customer.create({});
    const deleted = await models.customer.create({});
    await deleted.destroy();
    async function device(customerId, enabled, optedIn) {
      const token = randomUUID();
      await sequelize.query('INSERT INTO public.push_devices VALUES ($1,$2,$3,$4,$5)', {
        bind: [randomUUID(), customerId, token, enabled, optedIn],
      });
      return token;
    }
    const guest = await device(null, true, true);
    await device(customer.id, true, false);
    const otherToken = await device(other.id, true, true);
    await device(null, true, false);
    await device(customer.id, false, true);
    await device(deleted.id, true, false);
    const search = (query, actor = editor) =>
      call('get', '/eligible-customers' + query, actor);
    await call('get', '/eligible-customers?q=Fixture', undefined).expect(401);
    await search('?q=Fixture', ordinary).expect(403);
    await search('?q=Fixture', sender).expect(403);
    await search('').expect(422);
    await search('?q=x').expect(422);
    await search('?q=Fixture&limit=51').expect(422);
    await search('?q=Fixture&offset=1001').expect(422);
    const match = { id: other.id, label: "Fixture O'Neil" };
    assert.deepEqual((await search('?q=Fixture&limit=1').expect(200)).body, {
      data: [match],
      pagination: { limit: 1, offset: 0, hasMore: false },
    });
    assert.deepEqual((await search('?q=Fixture&offset=1').expect(200)).body.data, []);
    assert.deepEqual(
      (await search('?q=' + encodeURIComponent("O'Neil")).expect(200)).body.data,
      [match],
    );
    assert.deepEqual((await search('?q=%25%5F').expect(200)).body.data, []);
    const attempted = [];
    const payloads = [];
    let providerMode = 'partial';
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const messaging = createPushMessagingService({
      messagingProvider: () => {
        if (providerMode === 'unconfigured') throw new Error('synthetic provider error');
        return {
          async sendEachForMulticast({ tokens, ...payload }) {
            attempted.push(tokens);
            payloads.push(payload);
            if (providerMode === 'unavailable')
              throw Object.assign(new Error('synthetic provider error'), {
                code: 'messaging/server-unavailable',
              });
            if (providerMode === 'partial') {
              started.resolve();
              await release.promise;
            }
            return {
              responses: tokens.map((token) =>
                token === guest
                  ? { success: false, error: { code: 'messaging/server-unavailable' } }
                  : { success: true },
              ),
            };
          },
        };
      },
    });
    t.mock.method(pushMessaging, 'countAudience', messaging.countAudience);
    t.mock.method(pushMessaging, 'sendToAudience', messaging.sendToAudience);
    t.mock.method(pushMessaging, 'sendToInstallation', messaging.sendToInstallation);

    const create = async (body) =>
      (await call('post', '', editor, body).expect(201)).body.data;
    const get = async (id) =>
      (await call('get', '/' + id, superAdmin).expect(200)).body.data;
    const preview = async (id) =>
      (await call('post', '/' + id + '/preview', editor).expect(200)).body.data;
    const send = (id, actor = sender) =>
      call('post', '/' + id + '/send', actor, { confirm: true });
    const personalCampaign = (ids) => ({
      ...promo,
      notificationType: 'personal',
      targetAudience: 'customers',
      notificationAudience: ids,
    });

    await call('get', '', undefined).expect(401);
    await call('get', '', ordinary).expect(403);
    await call('post', '', ordinary, promo).expect(403);
    await call('post', '', editor, { ...promo, notificationAudience: ['all'] }).expect(
      422,
    );
    await call('post', '', editor, personalCampaign([randomUUID()])).expect(422);
    await call('post', '', editor, personalCampaign([deleted.id])).expect(422);
    await call('post', '', editor, personalCampaign([customer.id, customer.id])).expect(
      422,
    );
    const broadcast = await create(promo);
    assert.equal(broadcast.imageUrl, null);
    const previousPublicOrigin = env.NOTIFICATION_PUBLIC_ORIGIN;
    env.NOTIFICATION_PUBLIC_ORIGIN = 'https://api.example.test';
    t.after(() => {
      env.NOTIFICATION_PUBLIC_ORIGIN = previousPublicOrigin;
    });
    assert.deepEqual((await call('get', '/branding', editor).expect(200)).body.data, {
      iconUrl: 'https://api.example.test/assets/notification-logo.png',
      configured: false,
    });
    await request(app)
      .get('/assets/notification-logo.png')
      .expect('Content-Type', /image\/png/)
      .expect(200);
    await sequelize.query(
      await readFile(
        new URL('../sql/notification-branding-and-test-send.sql', import.meta.url),
        'utf8',
      ),
    );
    const previousClickOrigins = env.NOTIFICATION_CLICK_ORIGINS;
    env.NOTIFICATION_CLICK_ORIGINS = 'https://shop.example.test';
    t.after(() => {
      env.NOTIFICATION_CLICK_ORIGINS = previousClickOrigins;
    });
    const image = imageUrl('upload/banners/1/' + randomUUID() + '.png');
    await call('patch', '/branding', ordinary, { iconUrl: image }).expect(403);
    await call('patch', '/branding', editor, { iconUrl: image }).expect(200);
    assert.deepEqual((await call('get', '/branding', superAdmin).expect(200)).body.data, {
      iconUrl: image,
      configured: true,
    });
    assert.equal((await get(broadcast.notification_id)).iconUrl, image);
    assert.equal((await get(broadcast.notification_id)).imageUrl, null);
    const targeted = await create(personalCampaign([customer.id, other.id]));
    await call('patch', '/' + targeted.notification_id, editor, {
      notificationAudience: [other.id],
    }).expect(200);
    await call('patch', '/' + targeted.notification_id, editor, {
      notificationAudience: [customer.id, other.id],
    }).expect(200);
    assert.equal(broadcast.created_by, editor.id);
    assert.equal(broadcast.updated_by, editor.id);
    assert.equal((await get(broadcast.notification_id)).notification_status, 'draft');
    const page = await call('get', '?status=draft&limit=1&offset=1', editor).expect(200);
    assert.equal(page.body.data[0].notification_id, broadcast.notification_id);
    const filtered = await call('get', '?type=personal', editor).expect(200);
    assert.equal(filtered.body.data.length, 1);
    await call('get', '/9999999999999999999', editor).expect(422);
    await call('get', '/99999999', editor).expect(404);
    const campaign = '/' + broadcast.notification_id;
    await call('patch', campaign, editor, { title: 'Edited' }).expect(200);
    await call('patch', campaign, editor, { title: 'force db failure' }).expect(503);
    await call('patch', campaign, editor, { notificationStatus: 'sent' }).expect(422);
    assert.equal((await get(broadcast.notification_id)).title, 'Edited');
    assert.deepEqual(await preview(broadcast.notification_id), {
      eligible: 2,
      estimate: true,
    });
    assert.deepEqual(await preview(targeted.notification_id), {
      eligible: 1,
      estimate: true,
    });
    await send(broadcast.notification_id, editor).expect(403);
    await send(broadcast.notification_id, ordinary).expect(403);
    await call('post', campaign + '/send', sender).expect(422);
    assert.equal(attempted.length, 0);

    const sending = send(broadcast.notification_id).then((response) => response);
    try {
      await Promise.race([
        started.promise,
        sending.then(() => {
          throw new Error('Send did not reach Firebase mock');
        }),
      ]);
      assert.equal(
        (await get(broadcast.notification_id)).notification_status,
        'processing',
      );
      await send(broadcast.notification_id).expect(409);
      await call('patch', campaign, editor, { title: 'Late edit' }).expect(409);
    } finally {
      release.resolve();
    }
    const result = await sending;
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data, {
      notificationId: broadcast.notification_id,
      status: 'sent',
      outcome: 'partially-accepted',
      attempted: 2,
      accepted: 1,
      failed: 1,
    });
    assert.deepEqual(new Set(attempted[0]), new Set([guest, otherToken]));
    assert.equal(payloads[0].webpush.notification.icon, image);
    await send(broadcast.notification_id).expect(409);
    await call('patch', campaign, editor, { title: 'Later edit' }).expect(409);

    providerMode = 'available';
    await send(targeted.notification_id).expect(200);
    assert.deepEqual(attempted[1], [otherToken]);
    const noDevices = await create(personalCampaign([empty.id]));
    assert.equal((await get(noDevices.notification_id)).notification_status, 'draft');
    assert.deepEqual(await preview(noDevices.notification_id), {
      eligible: 0,
      estimate: true,
    });
    assert.equal(attempted.length, 2);
    const noSend = await send(noDevices.notification_id).expect(200);
    assert.equal(noSend.body.data.outcome, 'no-eligible-recipients');
    assert.equal(noSend.body.data.status, 'failed');
    assert.equal(attempted.length, 2);

    const rich = await create({
      ...promo,
      imageUrl: image,
      clickUrl: 'https://shop.example.test/products',
    });
    const richPath = '/' + rich.notification_id;
    assert.equal((await get(rich.notification_id)).imageUrl, image);
    await call('patch', richPath, editor, {
      clickUrl: 'https://shop.example.test/products/new',
    }).expect(200);
    const [[{ installation_id: installationId }]] = await sequelize.query(
      'SELECT installation_id FROM public.push_devices WHERE fcm_token=$1',
      { bind: [otherToken] },
    );
    const testBody = { installationId, requestId: randomUUID() };
    const testSend = (actor, body = testBody) =>
      call('post', richPath + '/test-send', actor, body);
    await testSend(editor).expect(403);
    await testSend(sender, { ...testBody, installationId: randomUUID() }).expect(422);
    const firstTest = await testSend(sender).expect(200);
    assert.equal(firstTest.body.data.accepted, 1);
    assert.deepEqual((await testSend(sender).expect(200)).body, firstTest.body);
    await testSend(sender, { ...testBody, requestId: randomUUID() }).expect(429);
    assert.equal((await get(rich.notification_id)).notification_status, 'draft');
    assert.deepEqual(attempted[2], [otherToken]);
    assert.equal(attempted.length, 3);
    assert.deepEqual(payloads[2].webpush, {
      notification: { icon: image, image },
      fcmOptions: { link: 'https://shop.example.test/products/new' },
    });
    assert.equal(payloads[2].apns.fcmOptions.imageUrl, image);

    providerMode = 'unavailable';
    const outage = await create(promo);
    const outageResult = await send(outage.notification_id).expect(200);
    assert.equal(outageResult.body.data.status, 'failed');
    assert.equal(outageResult.body.data.failed, 2);
    await send(outage.notification_id).expect(409);
    providerMode = 'unconfigured';
    const uncertain = await create(promo);
    await send(uncertain.notification_id, superAdmin).expect(503);
    assert.equal(
      (await get(uncertain.notification_id)).notification_status,
      'processing',
    );
    await send(uncertain.notification_id).expect(409);
  },
);
