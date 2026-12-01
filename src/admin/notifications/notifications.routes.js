import { asyncHandler } from '../../shared/async-handler.js';
import { ADMIN_PERMISSIONS } from '../permissions.js';
import {
  parseNotificationMedia,
  uploadNotificationMedia,
} from './notification-media.controller.js';
import {
  createNotificationHandlers,
  requireNotificationPermission,
} from './notifications.controller.js';
import {
  idSchema,
  customerLookupSchema,
  listSchema,
  notificationSchema,
  patchSchema,
  brandSchema,
  sendConfirmationSchema,
  testSendSchema,
} from './notifications.schema.js';

export function buildNotificationRoutes(handlers = createNotificationHandlers()) {
  const {
    notificationsRead: read,
    notificationsManage: manage,
    notificationsSend: send,
  } = ADMIN_PERMISSIONS;
  return [
    {
      method: 'post',
      path: '/media',
      handler: uploadNotificationMedia,
      permission: manage,
      middleware: [parseNotificationMedia],
    },
    { method: 'get', path: '/branding', handler: handlers.getBranding, permission: read },
    {
      method: 'patch',
      path: '/branding',
      schema: brandSchema,
      handler: handlers.setBranding,
      permission: manage,
    },
    {
      method: 'get',
      path: '/',
      query: listSchema,
      handler: handlers.list,
      permission: read,
    },
    {
      method: 'post',
      path: '/',
      schema: notificationSchema,
      handler: handlers.create,
      permission: manage,
    },
    {
      method: 'get',
      path: '/eligible-customers',
      query: customerLookupSchema,
      handler: handlers.eligibleCustomers,
      permission: manage,
    },
    {
      method: 'get',
      path: '/:id',
      params: idSchema,
      handler: handlers.get,
      permission: read,
    },
    {
      method: 'patch',
      path: '/:id',
      params: idSchema,
      schema: patchSchema,
      handler: handlers.update,
      permission: manage,
    },
    {
      method: 'post',
      path: '/:id/preview',
      params: idSchema,
      handler: handlers.preview,
      permission: read,
    },
    {
      method: 'post',
      path: '/:id/send',
      params: idSchema,
      schema: sendConfirmationSchema,
      handler: handlers.send,
      permission: send,
    },
    {
      method: 'post',
      path: '/:id/test-send',
      params: idSchema,
      schema: testSendSchema,
      handler: handlers.testSend,
      permission: send,
    },
  ].map(({ permission, middleware = [], ...route }) => ({
    ...route,
    middleware: [asyncHandler(requireNotificationPermission(permission)), ...middleware],
  }));
}

export const notificationRoutes = buildNotificationRoutes();
