import { asyncHandler } from '../../shared/async-handler.js';
import { optionallyAuthenticateCustomer } from '../../shared/customer-session.js';
import { register, unlink, unregister } from './push-devices.controller.js';
import { installationSchema, registerSchema } from './push-devices.schema.js';

export const pushDeviceRoutes = [
  { path: '/register', schema: registerSchema, handler: register },
  { path: '/unlink', schema: installationSchema, handler: unlink },
  { path: '/unregister', schema: installationSchema, handler: unregister },
].map((route) => ({
  method: 'post',
  auth: false,
  middleware: [asyncHandler(optionallyAuthenticateCustomer)],
  ...route,
}));
