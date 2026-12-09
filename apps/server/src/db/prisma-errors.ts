/** Prisma known-request-error codes we translate into typed API errors. */
function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** P2002: unique constraint (including the partial "one ACTIVE session" index). */
export function isUniqueViolation(error: unknown): boolean {
  return codeOf(error) === 'P2002';
}

/** Text of a SQLite trigger/constraint failure, when Prisma exposes it. */
export function driverMessage(error: unknown): string {
  const meta = (error as { meta?: { driverAdapterError?: { cause?: { originalMessage?: string } } } } | null)?.meta;
  const original = meta?.driverAdapterError?.cause?.originalMessage;
  if (original) return original;
  return error instanceof Error ? error.message : String(error);
}
