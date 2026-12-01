import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { env } from '../config/env.js';

const appName = 'merabetta-fcm';

export function createFirebaseMessagingProvider(
  config,
  sdk = { cert, getApps, initializeApp, getMessaging },
) {
  let messaging;
  return function getFirebaseMessaging() {
    if (messaging) return messaging;
    const projectId = config.FCM_PROJECT_ID;
    const clientEmail = config.FCM_CLIENT_EMAIL;
    const privateKey = config.FCM_PRIVATE_KEY;
    if (!projectId || !clientEmail || !privateKey?.trim())
      throw new Error(
        'Firebase messaging requires FCM_PROJECT_ID, FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY',
      );
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId))
      throw new Error('Invalid Firebase messaging project ID');

    const apps = sdk.getApps();
    const existing = apps.find((app) => app.name === appName);
    if (existing && existing.options.projectId !== projectId)
      throw new Error('Existing Firebase messaging app has a different project ID');

    try {
      const app =
        existing ??
        apps.find((candidate) => candidate.options.projectId === projectId) ??
        sdk.initializeApp(
          {
            projectId,
            credential: sdk.cert({
              projectId,
              clientEmail,
              privateKey: privateKey.replace(/\\n/g, '\n'),
            }),
          },
          appName,
        );
      messaging = sdk.getMessaging(app);
      return messaging;
    } catch {
      throw new Error(
        'Firebase messaging initialization failed. Check the staging service account configuration.',
      );
    }
  };
}

export const getFirebaseMessaging = createFirebaseMessagingProvider(env);
