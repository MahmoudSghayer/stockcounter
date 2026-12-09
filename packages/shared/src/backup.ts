import { z } from 'zod';
import { SETTING_DEFINITIONS, SETTING_KEYS } from './settings.js';

/**
 * OWNED BY WAVE 2 / SESSION D (Excel + Backups + Ops): backup/restore contracts and the Settings API contract.
 * (The Settings API lives here because `settings.ts` belongs to the orchestrator; fold it in at merge time.)
 */

// --- backup files ---------------------------------------------------------------------------------------------

export const BACKUP_KINDS = ['AUTO', 'MANUAL', 'PRE_RESTORE'] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

/** `stock-YYYYMMDD-HHmmss.db` (local time of the server); `-2`, `-3` ... when two backups share a second. */
export const BACKUP_FILE_PATTERN = /^stock-\d{8}-\d{6}(-\d{1,3})?\.db$/;

export function isBackupFileName(name: string): boolean {
  return BACKUP_FILE_PATTERN.test(name);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** The backup file name for a moment in time (server local time). `attempt` > 0 adds the `-N` suffix. */
export function backupFileName(date: Date, attempt = 0): string {
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `stock-${stamp}${attempt > 0 ? `-${attempt + 1}` : ''}.db`;
}

export interface BackupDto {
  /** File name inside DATA_DIR/backups (never a path). */
  file: string;
  sizeBytes: number;
  /** `UNTRACKED` = a .db file somebody dropped into the backups folder (no BackupRecord). */
  kind: BackupKind | 'UNTRACKED';
  /** Result of `PRAGMA integrity_check` on the copy right after it was taken; null when unknown. */
  integrityOk: boolean | null;
  createdAt: string;
  createdByName: string | null;
  note: string | null;
}

export const RESTORE_PHASES = ['idle', 'preparing', 'backing-up', 'checking', 'swapping', 'verifying', 'done', 'failed'] as const;
export type RestorePhase = (typeof RESTORE_PHASES)[number];

export interface BackupStatusDto {
  enabled: boolean;
  intervalHours: number;
  keepLast: number;
  keepDaily: number;
  /** Newest backup of any kind (ISO), or null. */
  lastBackupAt: string | null;
  /** When the scheduler will take the next automatic backup (ISO), or null when disabled. */
  nextBackupAt: string | null;
  /** A backup is being written right now. */
  running: boolean;
  lastError: { at: string; message: string } | null;
  integrity: {
    lastCheckAt: string | null;
    ok: boolean | null;
    message: string | null;
    nextCheckAt: string | null;
  };
  /** True while a restore is running: every API write answers 503 MAINTENANCE. */
  maintenance: boolean;
  restore: { phase: RestorePhase; startedAt: string | null; error: string | null };
  /** Absolute path of the backups folder (shown so the owner can copy it to a USB stick). */
  backupsDir: string;
  backupCount: number;
  totalSizeBytes: number;
  databaseSizeBytes: number;
}

export interface BackupListResponse {
  items: BackupDto[];
  status: BackupStatusDto;
}

export const createBackupSchema = z.object({ note: z.string().trim().max(200).optional() });
export type CreateBackupInput = z.infer<typeof createBackupSchema>;

export interface CreateBackupResponse {
  backup: BackupDto;
  /** Files deleted by the retention rule right after this backup. */
  pruned: string[];
}

export const backupFileParamSchema = z.object({
  file: z.string().regex(BACKUP_FILE_PATTERN, 'not a backup file name'),
});

/** What is inside a backup file (shown before a restore). */
export interface BackupInspectDto {
  file: string;
  sizeBytes: number;
  integrityOk: boolean;
  integrityMessages: string[];
  /** Looks like a StockCounter database (the core tables exist). */
  recognised: boolean;
  counts: { users: number; countSessions: number; products: number; auditEvents: number };
  newestAuditEventAt: string | null;
  migrations: {
    /** Migrations this file has applied, and how many the app knows. */
    applied: number;
    known: number;
    /** Migrations this app knows that the file lacks: they are applied automatically during the restore. */
    pending: string[];
    /** Migrations the file has that this app does not know (a NEWER app wrote it): the restore is refused. */
    unknown: string[];
  };
  /** False when the file cannot be restored (damaged, not a StockCounter database, written by a newer app). */
  restorable: boolean;
  /** English reason when `restorable` is false. */
  problem: string | null;
}

export const restoreBackupSchema = z.object({
  file: z.string().regex(BACKUP_FILE_PATTERN, 'not a backup file name'),
  /** Must be literally `true`: the UI asks the admin to confirm. */
  confirm: z.literal(true),
});
export type RestoreBackupInput = z.infer<typeof restoreBackupSchema>;

export interface RestoreResultDto {
  restoredFile: string;
  /** The automatic backup of the database as it was just before the restore. */
  preRestoreFile: string;
  migrationsApplied: string[];
  durationMs: number;
  /**
   * True when the admin who ran the restore does not exist in the restored database: the BACKUP_RESTORE event is
   * then written under the first active admin and `meta.requestedBy` names who really asked.
   */
  actorMissingInRestoredDb: boolean;
  /** The restored data may have no login for this admin: they may have to sign in again. */
  signInAgain: boolean;
}

// --- Restart (Settings page) ----------------------------------------------------------------------------------

export const restartServerSchema = z.object({
  /** Must be literally `true`: the UI asks the admin to confirm. */
  confirm: z.literal(true),
});
export type RestartServerInput = z.infer<typeof restartServerSchema>;

/** `GET /api/settings/restart`: false when nothing would start the server again after it exits. */
export interface RestartAvailabilityResponse {
  available: boolean;
}

/** `POST /api/settings/restart` (202): the server shuts down right after this answer. */
export interface RestartServerResponse {
  restarting: true;
}

// --- Settings API ---------------------------------------------------------------------------------------------

/** Settings that are not in `packages/shared/src/settings.ts` yet (the orchestrator may fold them in; the shared file wins). */
export const EXTRA_SETTING_DEFINITIONS = {
  /** Where Ollama listens. Falls back to the OLLAMA_URL environment variable when unset. */
  'ai.ollamaUrl': {
    schema: z
      .string()
      .trim()
      .min(8)
      .max(200)
      .refine((v) => {
        try {
          const url = new URL(v);
          return url.protocol === 'http:' || url.protocol === 'https:';
        } catch {
          return false;
        }
      }, 'must be an http(s) URL'),
    default: 'http://127.0.0.1:11434',
  },
} as const;

type AnySettingDefinition = { schema: z.ZodType; default: boolean | number | string };

/** Every editable key: the shared settings, plus the extras above (a key that also exists in settings.ts uses that one). */
export const EDITABLE_SETTING_DEFINITIONS: Readonly<Record<string, AnySettingDefinition>> = {
  ...EXTRA_SETTING_DEFINITIONS,
  ...(SETTING_DEFINITIONS as unknown as Record<string, AnySettingDefinition>),
};

export const EDITABLE_SETTING_KEYS: readonly string[] = [
  ...new Set<string>([...SETTING_KEYS, ...Object.keys(EXTRA_SETTING_DEFINITIONS)]),
];

export function isEditableSettingKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(EDITABLE_SETTING_DEFINITIONS, key);
}

export type SettingScalar = boolean | number | string;

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export interface SettingIssue {
  key: string;
  message: string;
}

/**
 * Validate a set of changes against the key schemas and the cross-field rules, given the CURRENT values.
 * Returns the validated (parsed) changes and the issues; an empty `issues` list means the change is acceptable.
 */
export function validateSettingsChanges(
  changes: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, SettingScalar>>,
): { parsed: Record<string, SettingScalar>; issues: SettingIssue[] } {
  const parsed: Record<string, SettingScalar> = {};
  const issues: SettingIssue[] = [];
  for (const [key, value] of Object.entries(changes)) {
    const definition = isEditableSettingKey(key) ? EDITABLE_SETTING_DEFINITIONS[key] : undefined;
    if (!definition) {
      issues.push({ key, message: 'Unknown setting' });
      continue;
    }
    const result = definition.schema.safeParse(value);
    if (!result.success) {
      issues.push({ key, message: result.error.issues[0]?.message ?? 'Invalid value' });
      continue;
    }
    if (key === 'app.timezone' && !isValidTimeZone(String(result.data))) {
      issues.push({ key, message: 'Unknown time zone' });
      continue;
    }
    parsed[key] = result.data as SettingScalar;
  }
  const merged = { ...current, ...parsed };
  const low = merged['ai.lowThreshold'];
  const high = merged['ai.highThreshold'];
  if (typeof low === 'number' && typeof high === 'number' && low > high) {
    issues.push({ key: 'ai.lowThreshold', message: 'The low threshold must not be above the high threshold' });
  }
  return { parsed, issues };
}

export interface SecretStatus {
  /** A key is available (set in Settings, or in the environment). The key itself is NEVER returned. */
  configured: boolean;
  /** Where it comes from: the database (Settings page) wins over the WIZSTORE_API_KEY environment variable. */
  source: 'settings' | 'environment' | null;
}

export interface SettingsResponse {
  /** The effective value of every editable setting (stored value, else the environment fallback, else the default). */
  values: Record<string, SettingScalar>;
  /** The defaults, so the UI can offer "reset". */
  defaults: Record<string, SettingScalar>;
  /** Keys that have an explicitly stored value. */
  stored: string[];
  secrets: { wizstoreApiKey: SecretStatus };
}

export const patchSettingsSchema = z
  .object({
    changes: z.record(z.string().max(80), z.union([z.boolean(), z.number(), z.string().max(500)])).default({}),
    /** WRITE-ONLY. A string stores the key, `null` removes it, omitted leaves it alone. */
    wizstoreApiKey: z.union([z.string().trim().min(8).max(200), z.null()]).optional(),
  })
  .refine((v) => Object.keys(v.changes).length > 0 || v.wizstoreApiKey !== undefined, {
    message: 'Nothing to change',
  });
export type PatchSettingsInput = z.infer<typeof patchSettingsSchema>;

export interface PatchSettingsResponse extends SettingsResponse {
  /** What this request really changed (keys; 'wizstoreApiKey' for the secret). Empty = nothing changed, nothing audited. */
  changed: string[];
}

/** The AppSetting row that holds the WizStore key (never returned by any endpoint, masked in the audit trail). */
export const WIZSTORE_SECRET_KEY = 'secret.wizstoreApiKey';
/** What the audit trail shows instead of a secret value. */
export const SECRET_MASK = '••••••••';

