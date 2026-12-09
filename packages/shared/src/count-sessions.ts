import { z } from 'zod';
import { clientOpIdSchema, idSchema, paginationQuerySchema, queryBooleanSchema } from './common.js';
import type { Page } from './common.js';

/** An inventory session ("CountSession" in code; a *login* session is an AuthSession). */
export const COUNT_SESSION_STATUSES = ['ACTIVE', 'COMPLETED', 'ARCHIVED'] as const;
export type CountSessionStatus = (typeof COUNT_SESSION_STATUSES)[number];
export const countSessionStatusSchema = z.enum(COUNT_SESSION_STATUSES);

/** Totals are computed with aggregate queries, never stored. */
export interface CountSessionTotals {
  productCount: number;
  unitCount: number;
  /** Σ quantity × unit price, integer agorot. */
  valueAgorot: number;
}

export interface CountSessionDto {
  id: string;
  name: string;
  status: CountSessionStatus;
  createdById: string;
  createdByName: string | null;
  createdAt: string;
  startedAt: string;
  endedAt: string | null;
  copiedFromId: string | null;
  totals: CountSessionTotals;
  /** Only on a session that is in the trash (`?deleted=1` and the answer of a delete). */
  deletedAt?: string;
  deletedByName?: string | null;
}

export const createCountSessionSchema = z.object({
  clientOpId: clientOpIdSchema,
  name: z.string().trim().min(1).max(120),
  /** Clone products and barcodes (quantities reset to 0) from this earlier session. */
  copyFromSessionId: idSchema.optional(),
});
export type CreateCountSessionInput = z.infer<typeof createCountSessionSchema>;

/** Body for complete / reopen / archive / delete / restore. */
export const countSessionTransitionSchema = z.object({
  clientOpId: clientOpIdSchema,
  reason: z.string().trim().max(500).optional(),
});
export type CountSessionTransitionInput = z.infer<typeof countSessionTransitionSchema>;

export const countSessionListQuerySchema = paginationQuerySchema.extend({
  status: countSessionStatusSchema.optional(),
  /** `?deleted=1` lists the trash instead (administrators only). */
  deleted: queryBooleanSchema.optional(),
});
export type CountSessionListQuery = z.infer<typeof countSessionListQuerySchema>;

export type CountSessionListResponse = Page<CountSessionDto>;

export interface CountSessionResponse {
  session: CountSessionDto;
  /** True when this response is the stored result of an earlier identical clientOpId. */
  replayed?: boolean;
}
