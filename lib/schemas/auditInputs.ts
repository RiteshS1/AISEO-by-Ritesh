import { z } from 'zod';

export const auditInputsSchema = z.object({
  brandName: z.string().min(1, 'Brand name is required').max(1000),
  industry: z.string().min(1, 'Industry is required').max(1000),
  websiteUrl: z.string().min(1, 'Website URL is required').max(2048),
  keywords: z.string().max(1000),
  location: z.string().max(1000),
  serviceCategories: z.string().max(1000),
});

export type AuditInputs = z.infer<typeof auditInputsSchema>;
