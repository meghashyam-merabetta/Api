import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import sharp from 'sharp';
import { app } from '../src/app.js';
import { sequelize } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { models } from '../src/models/index.js';
import { ProductImageCleanup } from '../src/models/catalog-reliability.model.js';
import { s3, MAX_IMAGE_FILE_BYTES } from '../src/shared/image_upload.js';
import {
  imageStorageScope,
  managedImageKeyFromUrl,
} from '../src/shared/image-storage.js';
import { signToken } from '../src/shared/tokens.js';
import {
  brandSchema,
  patchSchema,
} from '../src/admin/notifications/notifications.schema.js';

test('notification media authenticates, validates, stores immutable assets and checks public URLs', async (t) => {
  const [png, jpeg, webp] = await Promise.all(
    ['png', 'jpeg', 'webp'].map((format) =>
      sharp({ create: { width: 8, height: 8, channels: 3, background: '#345678' } })
        .toFormat(format)
        .toBuffer(),
    ),
  );
  const userId = randomUUID();
  const sessionId = randomUUID();
  const cookie = 'admin_auth=' + signToken('admin', userId, sessionId);
  const origin = env.ALLOWED_ORIGINS[0];
  let permissions = ['notifications.manage'];
  const reserved = [];
  const writes = [];
  let released = 0;
  let isPublic = true;
  t.mock.method(models.session, 'findOne', async () => ({ id: sessionId }));
  t.mock.method(models.user, 'findOne', async () => ({
    id: userId,
    active: true,
    get: () => ({ id: userId }),
  }));
  t.mock.method(models.adminProfile, 'findOne', async () => ({ permissions }));
  t.mock.method(sequelize, 'transaction', async (work) =>
    work({ LOCK: { UPDATE: 'UPDATE' } }),
  );
  t.mock.method(ProductImageCleanup, 'create', async (row) => {
    reserved.push(row);
  });
  t.mock.method(ProductImageCleanup, 'findByPk', async () => ({
    storage_scope: imageStorageScope,
    destroy: async () => {
      released++;
    },
  }));
  t.mock.method(s3, 'send', async (command) => {
    writes.push(command.input);
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'HEAD');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    assert.equal(managedImageKeyFromUrl(url), writes.at(-1).Key);
    return new Response(null, {
      status: isPublic ? 200 : 403,
      headers: {
        'Content-Type': writes.at(-1).ContentType,
      },
    });
  });
  const path = '/api/admin/notifications/media';
  const upload = ({
    auth = true,
    purpose = 'logo',
    image = png,
    type = 'image/png',
    from = origin,
  } = {}) => {
    const req = request(app).post(path).set('Origin', from);
    if (auth) req.set('Cookie', cookie);
    return req
      .field('purpose', purpose)
      .attach('uploadimage', image, { filename: 'ignored-file', contentType: type });
  };

  await upload({ auth: false }).expect(401);
  await upload({ from: 'https://untrusted.invalid' }).expect(403);
  await request(app)
    .post(path)
    .set('Origin', origin)
    .set('Cookie', cookie)
    .send({})
    .expect(415);
  permissions = ['notifications.read'];
  await upload().expect(403);
  permissions = ['notifications.manage'];
  await upload({ purpose: 'invalid' }).expect(422);
  await upload({ type: 'image/svg+xml' }).expect(400);
  await upload({ type: 'image/jpeg' }).expect(400);
  await upload({ image: png.subarray(0, 33) }).expect(400);
  await upload({ image: Buffer.alloc(MAX_IMAGE_FILE_BYTES + 1) }).expect(400);
  assert.equal(writes.length, 0);

  if (env.IMAGE_STORAGE_MODE !== 's3') {
    await upload().expect(503);
    assert.equal(reserved.length, 0);
    return;
  }

  for (const [purpose, image, type, suffix] of [
    ['logo', png, 'image/png', 'png'],
    ['banner', jpeg, 'image/jpeg', 'jpg'],
    ['banner', webp, 'image/webp', 'webp'],
  ]) {
    const response = await upload({ purpose, image, type }).expect(201);
    const { url } = response.body.data;
    assert.equal(new URL(url).protocol, 'https:');
    assert.equal(writes.at(-1).Key, managedImageKeyFromUrl(url));
    assert.match(
      writes.at(-1).Key,
      new RegExp('^upload/notifications/' + purpose + '/[0-9a-f-]{36}\\.' + suffix + '$'),
    );
    assert.equal(writes.at(-1).IfNoneMatch, '*');
    assert.equal(writes.at(-1).ContentType, type);
    if (purpose === 'logo')
      assert.equal(brandSchema.parse({ iconUrl: url }).iconUrl, url);
    else assert.equal(patchSchema.parse({ imageUrl: url }).imageUrl, url);
  }
  assert.equal(new Set(writes.map(({ Key }) => Key)).size, 3);
  assert.equal(released, 3);
  isPublic = false;
  await upload().expect(503);
  assert.equal(reserved.length, 4);
  assert.equal(released, 3);
});
