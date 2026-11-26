import { z } from 'zod';

export const homeIdParamsSchema = z.object({
  id: z.uuid(),
});

export const listHomesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(30).default(10),
  cursor: z.string().optional(),
});

export const admissionConfirmSchema = z.object({
  homeId: z.uuid(),
  notes: z.string().trim().max(500).optional(),
});

export const createEnquirySchema = z.object({
  homeId: z.uuid(),
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().regex(/^\d{10,15}$/, 'Phone must be 10 to 15 digits'),
  email: z.email().max(254),
  residentRelation: z.string().trim().min(1).max(40),
  serviceInterested: z.string().trim().min(1).max(120),
  preferredVisitDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .optional(),
  message: z.string().trim().max(2000).optional(),
});
