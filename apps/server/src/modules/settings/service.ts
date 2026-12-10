import {
  EDITABLE_SETTING_DEFINITIONS,
  EDITABLE_SETTING_KEYS,
  SECRET_MASK,
  WIZSTORE_SECRET_KEY,
  validateSettingsChanges,
} from '@stockcounter/shared';
import type { PatchSettingsInput, PatchSettingsResponse, SecretStatus, SettingScalar, SettingsResponse } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppConfig } from '../../config/env.js';
import type { AppContext } from '../../context.js';
import { withTransaction } from '../../db/transaction.js';
import type { Db } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';

/**
 * The Settings module. AppSetting rows hold JSON text; the shared settings (backup schedule and retention,
 * allowNegative, timezone, AI, reference sources) are defined in `packages/shared/src/settings.ts`, the few extras
 * in `packages/shared/src/backup.ts`. Other modules read them with `getSettings` / `getSetting` (db/app-settings.ts).
 */

/** Environment fallbacks: a setting that was never stored takes the value of the matching environment variable. */
function environmentFallbacks(config: AppConfig): Record<string, SettingScalar> {
  return { 'ai.model': config.ollamaModel, 'ai.ollamaUrl': config.ollamaUrl };
}

function parseStored(key: string, text: string): SettingScalar | undefined {
  const definition = EDITABLE_SETTING_DEFINITIONS[key];
  if (!definition) return undefined;
  try {
    const parsed = definition.schema.safeParse(JSON.parse(text));
    return parsed.success ? (parsed.data as SettingScalar) : undefined;
  } catch {
    return undefined;
  }
}

interface Snapshot {
  values: Record<string, SettingScalar>;
  defaults: Record<string, SettingScalar>;
  stored: string[];
  secret: string | null;
}

async function loadSnapshot(db: Db, config: AppConfig): Promise<Snapshot> {
  const rows = await db.appSetting.findMany();
  const fallbacks = environmentFallbacks(config);
  const defaults: Record<string, SettingScalar> = {};
  const values: Record<string, SettingScalar> = {};
  for (const key of EDITABLE_SETTING_KEYS) {
    const fallback = EDITABLE_SETTING_DEFINITIONS[key]!.default;
    defaults[key] = fallbacks[key] ?? fallback;
    values[key] = defaults[key];
  }
  const stored: string[] = [];
  let secret: string | null = null;
  for (const row of rows) {
    if (row.key === WIZSTORE_SECRET_KEY) {
      try {
        const value: unknown = JSON.parse(row.value);
        secret = typeof value === 'string' && value !== '' ? value : null;
      } catch {
        secret = null;
      }
      continue;
    }
    const parsed = parseStored(row.key, row.value);
    if (parsed === undefined) continue;
    values[row.key] = parsed;
    stored.push(row.key);
  }
  return { values, defaults, stored: stored.sort(), secret };
}

function secretStatus(snapshot: Snapshot, config: AppConfig): SecretStatus {
  if (snapshot.secret) return { configured: true, source: 'settings' };
  if (config.wizstoreApiKey) return { configured: true, source: 'environment' };
  return { configured: false, source: null };
}

function toResponse(snapshot: Snapshot, config: AppConfig): SettingsResponse {
  // The secret itself never leaves this module: only whether one is configured, and where it comes from.
  return {
    values: snapshot.values,
    defaults: snapshot.defaults,
    stored: snapshot.stored,
    secrets: { wizstoreApiKey: secretStatus(snapshot, config) },
  };
}

export async function getSettingsResponse(ctx: AppContext): Promise<SettingsResponse> {
  return toResponse(await loadSnapshot(ctx.prisma, ctx.config), ctx.config);
}

/**
 * Change settings (and/or the WizStore key) in ONE transaction with ONE SETTINGS_CHANGE event holding the old and
 * new values of exactly the keys that changed. A request with an invalid value changes nothing. Values that equal the
 * current effective value are not written and not audited. Secrets are masked in the event.
 */
export async function patchSettings(ctx: AppContext, actor: Actor, input: PatchSettingsInput): Promise<PatchSettingsResponse> {
  const result = await patchSettingsInTransaction(ctx, actor, input);
  // The fixed phone name: a new name or the on/off switch takes effect now (certificate re-issue, answering the name), not at the next tick.
  if (ctx.network && result.changed.some((key) => key.startsWith('network.'))) await ctx.network.refresh();
  return result;
}

async function patchSettingsInTransaction(ctx: AppContext, actor: Actor, input: PatchSettingsInput): Promise<PatchSettingsResponse> {
  return withTransaction(ctx.prisma, async (tx) => {
    const now = ctx.now();
    // The first statement is a write, so the transaction owns the write lock before it reads the current values.
    await tx.appSetting.updateMany({ where: { key: '__no_such_setting__' }, data: { updatedAt: now } });
    const before = await loadSnapshot(tx, ctx.config);

    const { parsed, issues } = validateSettingsChanges(input.changes, before.values);
    if (issues.length > 0) {
      throw Errors.validation('Invalid settings', {
        where: 'request body',
        issues: issues.map((issue) => ({ path: `changes.${issue.key}`, message: issue.message })),
      });
    }

    const changed: string[] = [];
    const prevValue: Record<string, unknown> = {};
    const newValue: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (before.values[key] === value) continue;
      await tx.appSetting.upsert({
        where: { key },
        create: { key, value: JSON.stringify(value), updatedAt: now, updatedById: actor.userId },
        update: { value: JSON.stringify(value), updatedAt: now, updatedById: actor.userId },
      });
      changed.push(key);
      prevValue[key] = before.values[key];
      newValue[key] = value;
    }

    if (input.wizstoreApiKey !== undefined) {
      const next = input.wizstoreApiKey;
      if (next !== before.secret) {
        if (next === null) {
          await tx.appSetting.deleteMany({ where: { key: WIZSTORE_SECRET_KEY } });
        } else {
          await tx.appSetting.upsert({
            where: { key: WIZSTORE_SECRET_KEY },
            create: { key: WIZSTORE_SECRET_KEY, value: JSON.stringify(next), updatedAt: now, updatedById: actor.userId },
            update: { value: JSON.stringify(next), updatedAt: now, updatedById: actor.userId },
          });
        }
        changed.push('wizstoreApiKey');
        prevValue.wizstoreApiKey = before.secret ? SECRET_MASK : null;
        newValue.wizstoreApiKey = next === null ? null : SECRET_MASK;
      }
    }

    if (changed.length > 0) {
      await auditService.record(tx, {
        operationId: newOperationId(),
        actor,
        action: 'SETTINGS_CHANGE',
        method: 'MANUAL',
        prevValue,
        newValue,
        meta: { keys: changed },
      });
    }
    const after = await loadSnapshot(tx, ctx.config);
    return { ...toResponse(after, ctx.config), changed };
  });
}

// --- accessors for the modules that USE the settings (the secret is only ever read here, server-side) -----------------

/** The WizStore API key: set on the Settings page (wins) or the WIZSTORE_API_KEY environment variable. Server-side only. */
export async function getWizstoreApiKey(db: Db, config: Pick<AppConfig, 'wizstoreApiKey'>): Promise<string | null> {
  const row = await db.appSetting.findUnique({ where: { key: WIZSTORE_SECRET_KEY } });
  if (row) {
    try {
      const value: unknown = JSON.parse(row.value);
      if (typeof value === 'string' && value !== '') return value;
    } catch {
      // fall through to the environment variable
    }
  }
  return config.wizstoreApiKey;
}

/** Where Ollama listens: the `ai.ollamaUrl` setting when stored, else the OLLAMA_URL environment variable. */
export async function getOllamaUrl(db: Db, config: Pick<AppConfig, 'ollamaUrl'>): Promise<string> {
  const row = await db.appSetting.findUnique({ where: { key: 'ai.ollamaUrl' } });
  if (row) {
    const stored = parseStored('ai.ollamaUrl', row.value);
    if (typeof stored === 'string') return stored;
  }
  return config.ollamaUrl;
}

export const settingsService = { getSettingsResponse, patchSettings, getWizstoreApiKey, getOllamaUrl };
