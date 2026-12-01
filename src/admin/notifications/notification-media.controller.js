import sharp from 'sharp';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { createImageUpload, MAX_IMAGE_FILE_BYTES } from '../../shared/image_upload.js';
import { imageUrl, reserveImage, stageImage } from '../../shared/image-storage.js';
import { notificationImageSchema } from '../../shared/notification-media.js';

export const parseNotificationMedia = createImageUpload({ maxFields: 1 });
const fields = z.strictObject({ purpose: z.enum(['logo', 'banner']) });
const maxDimension = 4096;
const formatByType = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

async function normalize(file) {
  try {
    const image = sharp(file.buffer, {
      limitInputPixels: maxDimension ** 2,
      failOn: 'warning',
    });
    const meta = await image.metadata();
    if (
      meta.format !== formatByType[file.mimetype] ||
      !meta.width ||
      !meta.height ||
      meta.width > maxDimension ||
      meta.height > maxDimension ||
      (meta.pages ?? 1) !== 1
    )
      throw new Error();
    const buffer = await image.autoOrient().toFormat(meta.format).toBuffer();
    if (buffer.length > MAX_IMAGE_FILE_BYTES) throw new Error();
    return { mimetype: file.mimetype, buffer };
  } catch {
    throw new HttpError(
      400,
      'Use a valid static image within 4096 × 4096 pixels and 5 MiB',
    );
  }
}

export async function uploadNotificationMedia(req, res) {
  const { purpose } = fields.parse(req.body);
  const file = await normalize(req.files[0]);
  if (env.IMAGE_STORAGE_MODE !== 's3')
    throw new HttpError(503, 'Notification uploads require public HTTPS image storage');

  let url;
  try {
    const key = await reserveImage('notifications', purpose, file);
    url = imageUrl(key);
    if (!notificationImageSchema.safeParse(url).success) throw new Error();
    await sequelize.transaction(async (transaction) => {
      const staged = await stageImage(key, file, transaction);
      // Check the exact public object URL without credentials or redirection.
      const response = await fetch(url, {
        method: 'HEAD',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (
        !response.ok ||
        response.headers.get('content-type')?.split(';')[0] !== file.mimetype
      )
        throw new Error();
      // Successful standalone uploads remain reusable. Only uncommitted uploads
      // remain in the cleanup journal; replacing branding never deletes a file.
      await staged.journal.destroy({ transaction });
    });
  } catch {
    throw new HttpError(
      503,
      'Notification media storage is unavailable or the image is not publicly accessible',
    );
  }
  res.status(201).json({ data: { url } });
}
