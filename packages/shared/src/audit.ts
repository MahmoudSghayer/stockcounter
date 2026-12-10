import { z } from 'zod';
import { isoDateTimeSchema, paginationQuerySchema, queryBooleanSchema } from './common.js';
import type { Page } from './common.js';

/**
 * FROZEN audit action list (ARCHITECTURE.md → Data model). Changing it needs the
 * orchestrator: the analytics metric definitions depend on these exact names.
 */
export const AUDIT_ACTIONS = [
  // Auth and users
  'LOGIN',
  'LOGIN_FAILED',
  'LOGOUT',
  'USER_CREATE',
  'USER_UPDATE',
  'USER_ACTIVATE',
  'USER_DEACTIVATE',
  'PASSWORD_RESET',
  // Inventory sessions
  'SESSION_CREATE',
  'SESSION_COMPLETE',
  'SESSION_REOPEN',
  'SESSION_ARCHIVE',
  // Trash (soft delete): the session and its history stay in the database
  'SESSION_DELETE',
  'SESSION_RESTORE',
  // Products and scans
  'BARCODE_SCAN',
  'PRODUCT_CREATE',
  'PRODUCT_NAME_CHANGE',
  'PRICE_CHANGE',
  'PRODUCT_EDIT',
  'PACK_LINK_ADD',
  'PACK_LINK_REMOVE',
  // Quantity
  'QTY_ADD',
  'QTY_REMOVE',
  'QTY_SET',
  'QTY_CORRECTION',
  // AI
  'AI_RECOGNITION',
  // Excel
  'EXCEL_IMPORT',
  'IMPORT_PRODUCT_CREATE',
  'IMPORT_PRODUCT_UPDATE',
  'EXCEL_EXPORT',
  'REPORT_EXPORT',
  // The shop's own product catalog (no count involved)
  'CATALOG_ADD',
  'CATALOG_EDIT',
  'CATALOG_DELETE',
  'CATALOG_IMPORT',
  // Admin
  'BACKUP_CREATE',
  'BACKUP_RESTORE',
  'SETTINGS_CHANGE',
  'SERVER_RESTART',
  // An admin marked a product that two workers counted as checked (or took the mark away). Never changes a quantity.
  'DOUBLE_COUNT_REVIEWED',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];
export const auditActionSchema = z.enum(AUDIT_ACTIONS);

/** Action groups for charts / the activity filter. */
export const AUDIT_ACTION_CATEGORIES = {
  AUTH: ['LOGIN', 'LOGIN_FAILED', 'LOGOUT'],
  USERS: ['USER_CREATE', 'USER_UPDATE', 'USER_ACTIVATE', 'USER_DEACTIVATE', 'PASSWORD_RESET'],
  SESSIONS: ['SESSION_CREATE', 'SESSION_COMPLETE', 'SESSION_REOPEN', 'SESSION_ARCHIVE', 'SESSION_DELETE', 'SESSION_RESTORE'],
  PRODUCTS: [
    'BARCODE_SCAN',
    'PRODUCT_CREATE',
    'PRODUCT_NAME_CHANGE',
    'PRICE_CHANGE',
    'PRODUCT_EDIT',
    'PACK_LINK_ADD',
    'PACK_LINK_REMOVE',
  ],
  QUANTITY: ['QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION'],
  AI: ['AI_RECOGNITION'],
  EXCEL: [
    'EXCEL_IMPORT',
    'IMPORT_PRODUCT_CREATE',
    'IMPORT_PRODUCT_UPDATE',
    'EXCEL_EXPORT',
    'REPORT_EXPORT',
  ],
  CATALOG: ['CATALOG_ADD', 'CATALOG_EDIT', 'CATALOG_DELETE', 'CATALOG_IMPORT'],
  ADMIN: ['BACKUP_CREATE', 'BACKUP_RESTORE', 'SETTINGS_CHANGE', 'SERVER_RESTART', 'DOUBLE_COUNT_REVIEWED'],
} as const satisfies Record<string, readonly AuditAction[]>;

export type AuditActionCategory = keyof typeof AUDIT_ACTION_CATEGORIES;

/** Actions that change a product's quantity (the `QTY_*` family). */
export const QTY_ACTIONS = ['QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION'] as const;

/** How an action was performed. */
export const AUDIT_METHODS = ['CAMERA', 'MANUAL', 'IMPORT', 'COPY', 'AI', 'SYSTEM'] as const;
export type AuditMethod = (typeof AUDIT_METHODS)[number];
export const auditMethodSchema = z.enum(AUDIT_METHODS);

/** Wire shape of one audit row. JSON columns are parsed; dates are ISO strings. */
export interface AuditEventDto {
  id: string;
  /** Shared by every row written by one operation (never count one operation twice). */
  operationId: string;
  createdAt: string;
  userId: string;
  username: string;
  displayName: string;
  countSessionId: string | null;
  productId: string | null;
  /** Current product name (joined at read time), when productId is set. */
  productName: string | null;
  barcode: string | null;
  action: AuditAction;
  method: AuditMethod | null;
  prevValue: unknown;
  newValue: unknown;
  qtyBefore: number | null;
  qtyDelta: number | null;
  qtyAfter: number | null;
  unitsPerScan: number | null;
  priceBeforeAgorot: number | null;
  priceAfterAgorot: number | null;
  reason: string | null;
  authSessionId: string | null;
  deviceId: string | null;
  ip: string | null;
  meta: Record<string, unknown> | null;
}

/**
 * What is BROADCAST to every socket in a session room (`activity:new`). It deliberately has no
 * `ip`, `deviceId`, `authSessionId` or `meta`: those identify devices and login sessions and are only
 * available to admins over HTTP (`GET /api/audit/:id`). Built by `toActivityDto` on the server by
 * WHITELISTING fields, so a field added to `AuditEventDto` later is not broadcast by accident.
 */
export type ActivityEventDto = Pick<
  AuditEventDto,
  | 'id'
  | 'operationId'
  | 'createdAt'
  | 'userId'
  | 'username'
  | 'displayName'
  | 'countSessionId'
  | 'productId'
  | 'productName'
  | 'barcode'
  | 'action'
  | 'method'
  | 'prevValue'
  | 'newValue'
  | 'qtyBefore'
  | 'qtyDelta'
  | 'qtyAfter'
  | 'unitsPerScan'
  | 'priceBeforeAgorot'
  | 'priceAfterAgorot'
  | 'reason'
>;

/** Alias used by the dashboard contract: the sanitized activity row (no ip / deviceId / authSessionId / meta). */
export type ActivityDto = ActivityEventDto;

/** GET /api/audit/mine?limit=50: the caller's OWN recent events, any logged-in user. */
export const myActivityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type MyActivityQuery = z.infer<typeof myActivityQuerySchema>;

/** Newest first. */
export interface MyActivityResponse {
  items: ActivityDto[];
}

/** GET /api/audit query. All filters are optional and combine with AND. */
export const auditListQuerySchema = paginationQuerySchema.extend({
  from: isoDateTimeSchema.optional(),
  to: isoDateTimeSchema.optional(),
  userId: z.string().min(1).optional(),
  countSessionId: z.string().min(1).optional(),
  /** One action or a comma-separated list. */
  action: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').filter(Boolean) : undefined))
    .pipe(z.array(auditActionSchema).optional()),
  barcode: z.string().min(1).max(64).optional(),
  productId: z.string().min(1).optional(),
  operationId: z.string().min(1).optional(),
  /** Free text: matches username, display name, barcode, reason, product name, action. */
  q: z.string().trim().min(1).max(100).optional(),
  order: z.enum(['asc', 'desc']).default('desc'),
  /** Leave out the events of sessions in the trash (the dashboard sends it). The full log shows everything by default. */
  hideDeletedSessions: queryBooleanSchema.optional(),
});
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

export type AuditListResponse = Page<AuditEventDto>;

export interface AuditEventDetailResponse {
  event: AuditEventDto;
  /** Other rows written by the same operation (same operationId), excluding this one. */
  related: AuditEventDto[];
}
