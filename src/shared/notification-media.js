import { z } from 'zod';
import { env } from '../config/env.js';
import { imageUrl, managedImageKeyFromUrl } from './image-storage.js';

const logoPath = '/assets/notification-logo.png';
export const notificationLogoPath = logoPath;

function httpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash)
      return url;
  } catch {
    /* Invalid URL. */
  }
  return null;
}

export const notificationImageSchema = z
  .string()
  .max(1024)
  .refine((value) => {
    const url = httpsUrl(value);
    const key = url && !url.search && managedImageKeyFromUrl(value);
    return Boolean(
      key && !key.startsWith('upload/enrollments/') && imageUrl(key) === value,
    );
  }, 'Use a public HTTPS URL from the existing managed image uploads');

export const notificationClickSchema = z
  .string()
  .max(1024)
  .refine((value) => {
    const url = httpsUrl(value);
    return Boolean(
      url &&
      !url.search &&
      !url.pathname.startsWith('/api/') &&
      env.NOTIFICATION_CLICK_ORIGINS.split(',')
        .map((origin) => origin.trim())
        .includes(url.origin),
    );
  }, 'Use an HTTPS page on an approved storefront origin without query parameters');

export function defaultNotificationIcon() {
  const url = httpsUrl(env.NOTIFICATION_PUBLIC_ORIGIN);
  return url && url.origin === env.NOTIFICATION_PUBLIC_ORIGIN
    ? url.origin + logoPath
    : null;
}
