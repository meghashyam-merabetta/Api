import { vendorRoutes } from '../catalog/vendors.js';
import { brandsRoutes } from '../admin/brands/brands.routes.js';
import { variantAttributeRoutes } from '../admin/variants/variants.routes.js';
import { contactRoutes } from '../app/contact/routes.js';
import { bannerRoutes } from '../app/banners/routes.js';
import { couponRoutes } from '../app/coupons/routes.js';
import { bookingRoutes } from '../app/bookings/bookings.routes.js';
import { orderRoutes } from '../app/orders/orders.routes.js';
import { redcliffeRoutes } from '../app/redcliffe-labs/routes.js';
import { locationRoutes } from '../app/locations/locations.routes.js';
import { Router } from 'express';
import { buildRouter } from '../shared/routes.js';
import { authenticateCustomer } from '../shared/customer-session.js';
import { adminAuth } from '../admin/auth/auth.controller.js';
import { authRoutes as customerAuth } from '../app/auth/auth.routes.js';
import { customerRoutes } from '../app/customers/customer.routes.js';
import { pushDeviceRoutes } from '../app/push-devices/push-devices.routes.js';
import { productRoutes } from '../app/products/products.routes.js';
import { cartRoutes } from '../app/cart/cart.routes.js';
import { wishlistRoutes } from '../app/wishlist/wishlist.routes.js';
import { masterRoutes } from '../app/masters/master.routes.js';
import { authRoutes as adminAuthRoutes } from '../admin/auth/auth.routes.js';
import { productsRoutes as adminProducts } from '../admin/products/products.routes.js';
import { variableProductRoutes } from '../admin/variable-products/variable-products.routes.js';
import { variableProductHandlers } from '../admin/variable-products/variable-products.controller.js';
import { categoriesRoutes as adminCategories } from '../admin/categories/categories.routes.js';
import { userRoutes as adminUsers } from '../admin/users/users.routes.js';
import { adminManagementRoutes } from '../admin/management/admin.routes.js';
import { notificationRoutes } from '../admin/notifications/notifications.routes.js';
import { labRoutes } from '../app/labs/lab.routes.js';
import { orderingRoutes } from '../admin/ordering/ordering.routes.js';
import { warehousesRoutes } from '../admin/warehouses/warehouses.routes.js';
import { env } from '../config/env.js';
import { getSettings, updateSettings, settingsSchema } from '../app/pricing/settings.js';
import { bannerRoutes as adminBanners } from '../admin/banners/banners.routes.js';
import { couponRoutes as adminCoupons } from '../admin/coupons/coupons.routes.js';
import { labsRoutes as adminLabs } from '../admin/labs/labs.routes.js';
import { enrollmentsRoutes as adminEnrollments } from '../admin/enrollments/enrollments.routes.js';
import { appEnrollmentsRoutes } from '../app/enrollments/enrollments.routes.js';
import { oldAgeHomeRoutes } from '../app/old-age-homes/old-age-homes.routes.js';

// Register new modules here. Realm chooses authentication centrally.
const modules = [
  { path: '/admin/vendors', realm: 'admin', routes: vendorRoutes },
  { path: '/admin/warehouses', realm: 'admin', routes: warehousesRoutes },
  {
    path: '/admin/orders',
    realm: 'admin',
    routes: orderingRoutes
      .filter((route) => route.path.startsWith('/products'))
      .map((route) => ({ ...route, path: route.path.slice('/products'.length) || '/' })),
  },
  {
    path: '/admin/image-storage',
    realm: 'admin',
    routes: [
      {
        method: 'get',
        path: '/',
        handler: (_req, res) =>
          res.json({
            data: {
              mode: env.IMAGE_STORAGE_MODE,
              isolated: env.IMAGE_STORAGE_MODE === 'local',
              bucket: env.IMAGE_STORAGE_MODE === 's3' ? env.IMAGE_S3_BUCKET : null,
            },
          }),
      },
    ],
  },
  {
    path: '/app',
    realm: 'app',
    routes: [
      { method: 'get', path: '/pricing-settings', auth: false, handler: getSettings },
    ],
  },
  {
    path: '/admin/pricing-settings',
    realm: 'admin',
    routes: [
      { method: 'get', path: '/', handler: getSettings },
      { method: 'patch', path: '/', schema: settingsSchema, handler: updateSettings },
    ],
  },
  { path: '/admin/ordering', realm: 'admin', routes: orderingRoutes },
  { path: '/app', realm: 'app', routes: bannerRoutes },
  { path: '/app', realm: 'app', routes: contactRoutes },
  { path: '/app', realm: 'app', routes: couponRoutes },
  { path: '/app', realm: 'app', routes: orderRoutes },
  { path: '/app/redcliffe', realm: 'app', routes: redcliffeRoutes },
  { path: '/app/locations', realm: 'app', routes: locationRoutes },
  { path: '/app', realm: 'app', routes: bookingRoutes },
  { path: '/app/labs', realm: 'app', routes: labRoutes },
  // Older clients call lablisting directly under /api or /api/app.
  // Reuse the same public GET handler and strict query validation.
  { path: '/app', realm: 'app', routes: labRoutes },
  { path: '/', realm: 'app', routes: labRoutes },
  { path: '/app/auth', realm: 'app', routes: customerAuth },
  { path: '/app/customers', realm: 'app', routes: customerRoutes },
  { path: '/app/push-devices', realm: 'app', routes: pushDeviceRoutes },
  { path: '/app/products', realm: 'app', routes: productRoutes },
  { path: '/app/cart', realm: 'app', routes: cartRoutes },
  { path: '/app/wishlist', realm: 'app', routes: wishlistRoutes },
  { path: '/app', realm: 'app', routes: masterRoutes },
  { path: '/app/enrollments', realm: 'app', routes: appEnrollmentsRoutes },
  { path: '/app/old-age-homes', realm: 'app', routes: oldAgeHomeRoutes },
  { path: '/admin/auth', realm: 'admin', routes: adminAuthRoutes },
  { path: '/admin/brands', realm: 'admin', routes: brandsRoutes },
  { path: '/admin/variant-attributes', realm: 'admin', routes: variantAttributeRoutes },
  { path: '/admin/products', realm: 'admin', routes: adminProducts },
  {
    path: '/admin/variable-products',
    realm: 'admin',
    routes: variableProductRoutes(variableProductHandlers),
  },
  { path: '/admin/categories', realm: 'admin', routes: adminCategories },
  { path: '/admin/users', realm: 'admin', routes: adminUsers },
  { path: '/admin/management', realm: 'admin', routes: adminManagementRoutes },
  { path: '/admin/notifications', realm: 'admin', routes: notificationRoutes },
  { path: '/admin/banners', realm: 'admin', routes: adminBanners },
  { path: '/admin/coupons', realm: 'admin', routes: adminCoupons },
  { path: '/admin/labs', realm: 'admin', routes: adminLabs },
  { path: '/admin/enrollments', realm: 'admin', routes: adminEnrollments },
];

const authentication = { app: authenticateCustomer, admin: adminAuth.authenticate };
export const apiRoutes = Router();

for (const module of modules) {
  const authenticate = authentication[module.realm];
  if (!authenticate) throw new Error('Unknown route realm: ' + module.realm);
  apiRoutes.use(module.path, buildRouter(authenticate, module.routes));
}
