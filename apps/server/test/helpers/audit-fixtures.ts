import { randomUUID } from 'node:crypto';
import type { AuditAction, AuditMethod } from '@stockcounter/shared';
import type { TestApp } from './create-test-app.js';

export interface FixtureUser {
  id: string;
  username: string;
  displayName: string;
}

export interface EventSpec {
  user: FixtureUser;
  action: AuditAction;
  /** ISO instant (UTC), e.g. `2026-03-10T08:00:05Z`. */
  at: string;
  /** Rows of one operation share this id. Default: a fresh id (one operation per row). */
  operationId?: string;
  countSessionId?: string | null;
  productId?: string | null;
  barcode?: string | null;
  method?: AuditMethod | null;
  qtyBefore?: number | null;
  qtyDelta?: number | null;
  qtyAfter?: number | null;
  unitsPerScan?: number | null;
  priceBeforeAgorot?: number | null;
  priceAfterAgorot?: number | null;
  reason?: string | null;
  prevValue?: unknown;
  newValue?: unknown;
  meta?: Record<string, unknown> | null;
}

const json = (value: unknown): string | null => (value === undefined || value === null ? null : JSON.stringify(value));

/** Insert ONE hand-built audit row at an exact instant (the metrics tests build their data from these). */
export async function addEvent(t: TestApp, spec: EventSpec) {
  return t.prisma.auditEvent.create({
    data: {
      operationId: spec.operationId ?? `op-${randomUUID()}`,
      createdAt: new Date(spec.at),
      userId: spec.user.id,
      username: spec.user.username,
      displayName: spec.user.displayName,
      countSessionId: spec.countSessionId ?? null,
      productId: spec.productId ?? null,
      barcode: spec.barcode ?? null,
      action: spec.action,
      method: spec.method ?? null,
      prevValue: json(spec.prevValue),
      newValue: json(spec.newValue),
      qtyBefore: spec.qtyBefore ?? null,
      qtyDelta: spec.qtyDelta ?? null,
      qtyAfter: spec.qtyAfter ?? null,
      unitsPerScan: spec.unitsPerScan ?? null,
      priceBeforeAgorot: spec.priceBeforeAgorot ?? null,
      priceAfterAgorot: spec.priceAfterAgorot ?? null,
      reason: spec.reason ?? null,
      meta: json(spec.meta),
    },
  });
}
