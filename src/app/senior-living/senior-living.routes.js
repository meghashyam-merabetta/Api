import { optionalAuthenticateCustomer } from '../../shared/customer-session.js';
import {
  confirmAdmission,
  createEnquiry,
  getOldAgeHome,
  getSubscription,
  listEnquiries,
  listOldAgeHomes,
} from './senior-living.controller.js';
import {
  admissionConfirmSchema,
  createEnquirySchema,
  homeIdParamsSchema,
  listHomesQuerySchema,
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
    path: '/senior-living/subscription',
    handler: getSubscription,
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
