import { optionalAuthenticateCustomer } from '../../shared/customer-session.js';
import {
  confirmAdmission,
  confirmSubscriptionPayment,
  createEnquiry,
  createSubscriptionCheckout,
  getOldAgeHome,
  getPlan,
  getSubscription,
  getSubscriptionCheckout,
  listEnquiries,
  listOldAgeHomes,
} from './senior-living.controller.js';
import {
  admissionConfirmSchema,
  checkoutIdParamsSchema,
  createEnquirySchema,
  createSubscriptionCheckoutSchema,
  homeIdParamsSchema,
  listHomesQuerySchema,
  razorpayConfirmationSchema,
} from './senior-living.schema.js';

export const seniorLivingRoutes = [
  {
    method: 'get',
    path: '/old-age-homes',
    auth: false,
    middleware: [optionalAuthenticateCustomer],
    query: listHomesQuerySchema,
    handler: listOldAgeHomes,
  },
  {
    method: 'get',
    path: '/old-age-homes/:id',
    auth: false,
    middleware: [optionalAuthenticateCustomer],
    params: homeIdParamsSchema,
    handler: getOldAgeHome,
  },
  {
    method: 'get',
    path: '/senior-living/plan',
    auth: false,
    handler: getPlan,
  },
  {
    method: 'get',
    path: '/senior-living/subscription',
    handler: getSubscription,
  },
  {
    method: 'post',
    path: '/senior-living/subscription/checkout',
    schema: createSubscriptionCheckoutSchema,
    handler: createSubscriptionCheckout,
  },
  {
    method: 'get',
    path: '/senior-living/subscription/checkout/:id',
    params: checkoutIdParamsSchema,
    handler: getSubscriptionCheckout,
  },
  {
    method: 'post',
    path: '/senior-living/subscription/checkout/:id/payment-confirmation',
    params: checkoutIdParamsSchema,
    schema: razorpayConfirmationSchema,
    handler: confirmSubscriptionPayment,
  },
  {
    method: 'post',
    path: '/senior-living/subscription/admission-confirm',
    schema: admissionConfirmSchema,
    handler: confirmAdmission,
  },
  {
    method: 'post',
    path: '/senior-living/enquiries',
    auth: false,
    middleware: [optionalAuthenticateCustomer],
    schema: createEnquirySchema,
    handler: createEnquiry,
  },
  {
    method: 'get',
    path: '/senior-living/enquiries',
    handler: listEnquiries,
  },
];
