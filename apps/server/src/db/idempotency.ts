import { createHash } from 'node:crypto';
import type { PrismaClient } from '../generated/prisma/client.js';
import { Errors } from '../errors.js';
import { withTransaction } from './transaction.js';
import type { AfterCommit } from './transaction.js';
import type { Tx } from './types.js';

export interface IdempotentOutcome<T> {
  status: number;
  body: T;
}

export interface IdempotentResult<T> extends IdempotentOutcome<T> {
  /** True when the stored result of an earlier identical request was returned. */
  replayed: boolean;
}

class DuplicateOperation extends Error {}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/** JSON with object keys sorted recursively and `undefined` dropped: equal requests give equal text. */
export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, inner]) => inner !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, inner]) => [k, normalize(inner)]),
      );
    }
    return v;
  };
  return JSON.stringify(normalize(value));
}

export interface RequestIdentity {
  /** Operation type, e.g. `product.quantity`. */
  scope: string;
  /** The resource the request acts on (product id, session id, ...), or null for creates. */
  target?: string | null | undefined;
  /** The VALIDATED request body (zod output, so defaults are applied). `clientOpId` is ignored. */
  body: unknown;
}

/**
 * sha256 of (scope + target resource + canonical validated body, minus `clientOpId`). Two requests
 * share a fingerprint only if they are the same operation on the same resource with the same input.
 */
export function requestFingerprint({ scope, target, body }: RequestIdentity): string {
  const { clientOpId: _ignored, ...rest } = (body ?? {}) as Record<string, unknown>;
  return createHash('sha256')
    .update(canonicalJson({ scope, target: target ?? null, body: rest }))
    .digest('hex');
}

interface StoredOperation {
  scope: string;
  fingerprint?: string;
  status: number;
  body: unknown;
}

/**
 * Run a mutation exactly once per `clientOpId`.
 *
 * Inside ONE transaction: (1) insert the ProcessedOperation row FIRST (a write, so the
 * transaction takes the write lock immediately and never hits SQLITE_BUSY_SNAPSHOT),
 * (2) run `fn`, (3) store its result AND the request fingerprint on that row. A second request
 * with the same `clientOpId` (double tap, network retry, even a concurrent duplicate) fails the
 * insert, rolls back, and:
 * - with the SAME fingerprint (same user, operation, target and body) gets the FIRST result back
 *   with `replayed: true`;
 * - with a DIFFERENT fingerprint (another product, another op, another body, another user) gets
 *   409 IDEMPOTENCY_CONFLICT and is NOT applied: a reused id can never silently drop or replay
 *   the wrong operation.
 * A failed operation rolls back the marker too, so it can be retried.
 */
export async function runIdempotent<T>(
  prisma: PrismaClient,
  args: { clientOpId: string; userId: string } & RequestIdentity,
  fn: (tx: Tx, after: AfterCommit) => Promise<IdempotentOutcome<T>>,
): Promise<IdempotentResult<T>> {
  const { clientOpId, userId, scope } = args;
  const fingerprint = requestFingerprint(args);
  try {
    const outcome = await withTransaction(prisma, async (tx, after) => {
      try {
        await tx.processedOperation.create({ data: { clientOpId, userId, responseJson: '' } });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DuplicateOperation();
        throw error;
      }
      const result = await fn(tx, after);
      const stored: StoredOperation = { scope, fingerprint, status: result.status, body: result.body };
      await tx.processedOperation.update({
        where: { clientOpId },
        data: { responseJson: JSON.stringify(stored) },
      });
      return result;
    });
    return { ...outcome, replayed: false };
  } catch (error) {
    if (!(error instanceof DuplicateOperation)) throw error;
  }

  const existing = await prisma.processedOperation.findUnique({ where: { clientOpId } });
  if (!existing || existing.responseJson === '') throw Errors.idempotencyConflict();
  const stored = JSON.parse(existing.responseJson) as StoredOperation;
  if (existing.userId !== userId || stored.scope !== scope || stored.fingerprint !== fingerprint) {
    throw Errors.idempotencyConflict();
  }
  return { status: stored.status, body: stored.body as T, replayed: true };
}
