import type { CountSessionDto, CountSessionStatus, CountSessionTotals } from '@stockcounter/shared';
import type { Prisma } from '../../db/types.js';

type SessionRow = Prisma.CountSessionGetPayload<{ include: { createdBy: { select: { displayName: true } } } }>;

export const EMPTY_TOTALS: CountSessionTotals = { productCount: 0, unitCount: 0, valueAgorot: 0 };

export function toCountSessionDto(
  row: SessionRow,
  totals: CountSessionTotals = EMPTY_TOTALS,
  deletedByName: string | null = null,
): CountSessionDto {
  return {
    id: row.id,
    name: row.name,
    status: row.status as CountSessionStatus,
    createdById: row.createdById,
    createdByName: row.createdBy.displayName,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    copiedFromId: row.copiedFromId,
    totals,
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString(), deletedByName } : {}),
  };
}
