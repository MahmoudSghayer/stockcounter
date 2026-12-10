import { z } from 'zod';
import { clientOpIdSchema } from './common.js';

/**
 * Double-count warning. A worker's quantity for a product is the sum of THEIR OWN quantity changes (`qtyDelta` of the
 * QTY_* events) in one session, the same definition the printable count book uses. A worker whose net is 0 is left out.
 */
export interface WorkerCountDto {
  userId: string;
  name: string;
  /** The worker's own net count of the product (can be negative for someone who only corrected downward). */
  quantity: number;
  /** When this worker last changed the product's quantity (ISO). */
  lastAt: string;
}

/** Per-worker sums of several products (the offline snapshot): only products somebody counted are present. */
export type WorkerCountsByProduct = Record<string, WorkerCountDto[]>;

/**
 * What the scanner's panel shows: `mine` is the caller's own count so far, `others` the OTHER workers who counted the
 * product (only those with a positive count: somebody who only took units off is not a second counter).
 */
export interface WorkerCountSplit {
  mine: number;
  others: WorkerCountDto[];
}

export function splitWorkerCounts(counts: readonly WorkerCountDto[] | undefined, userId: string | null | undefined): WorkerCountSplit {
  let mine = 0;
  const others: WorkerCountDto[] = [];
  for (const entry of counts ?? []) {
    if (entry.userId === userId) mine += entry.quantity;
    else if (entry.quantity > 0) others.push(entry);
  }
  others.sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return { mine, others };
}

/** One row of the admin's "counted by more than one worker" list. */
export interface DoubleCountItem {
  productId: string;
  name: string;
  barcode: string;
  unitLabel: string | null;
  /** Every worker with a non-zero count, biggest first. */
  workers: WorkerCountDto[];
  /** The sum of the workers' counts. */
  total: number;
  /** The latest count by any of them (ISO). */
  lastCountedAt: string;
  reviewed: boolean;
  reviewedByName: string | null;
  reviewedAt: string | null;
}

/** `GET /api/count-sessions/:id/double-counts` (administrators). */
export interface DoubleCountsResponse {
  items: DoubleCountItem[];
  /** Rows that are not marked reviewed yet (the badge). */
  pendingCount: number;
}

/** `POST /api/count-sessions/:id/double-counts/:productId/review`: the "reviewed ✓" toggle. */
export const reviewDoubleCountSchema = z.object({
  clientOpId: clientOpIdSchema,
  reviewed: z.boolean(),
});
export type ReviewDoubleCountInput = z.infer<typeof reviewDoubleCountSchema>;

export interface ReviewDoubleCountResponse {
  productId: string;
  reviewed: boolean;
  replayed?: boolean;
}
