import { SETTING_DEFINITIONS, SETTING_KEYS, defaultSettings, isSettingKey } from '@stockcounter/shared';
import type { SettingKey, SettingValue, SettingsMap } from '@stockcounter/shared';
import type { Db } from './types.js';

/** All settings: defaults overlaid with whatever valid values are stored. Invalid stored values fall back to the default. */
export async function getSettings(db: Db): Promise<SettingsMap> {
  const rows = await db.appSetting.findMany();
  const out: Record<string, unknown> = { ...defaultSettings() };
  for (const row of rows) {
    if (!isSettingKey(row.key)) continue;
    try {
      const parsed = SETTING_DEFINITIONS[row.key].schema.safeParse(JSON.parse(row.value));
      if (parsed.success) out[row.key] = parsed.data;
    } catch {
      // keep the default for unparseable JSON
    }
  }
  return out as SettingsMap;
}

export async function getSetting<K extends SettingKey>(db: Db, key: K): Promise<SettingValue<K>> {
  const row = await db.appSetting.findUnique({ where: { key } });
  if (row) {
    try {
      const parsed = SETTING_DEFINITIONS[key].schema.safeParse(JSON.parse(row.value));
      if (parsed.success) return parsed.data as SettingValue<K>;
    } catch {
      // fall through to the default
    }
  }
  return SETTING_DEFINITIONS[key].default as SettingValue<K>;
}

/**
 * Validate and store one setting. Call inside `withTransaction` and record a
 * SETTINGS_CHANGE audit event (before/after) in the same transaction.
 * Throws a zod error if the value does not match the key's schema.
 */
export async function setSetting<K extends SettingKey>(
  tx: Db,
  key: K,
  value: SettingValue<K>,
  updatedById: string | null,
): Promise<void> {
  const parsed = SETTING_DEFINITIONS[key].schema.parse(value);
  await tx.appSetting.upsert({
    where: { key },
    create: { key, value: JSON.stringify(parsed), updatedById },
    update: { value: JSON.stringify(parsed), updatedAt: new Date(), updatedById },
  });
}

export { SETTING_KEYS };
