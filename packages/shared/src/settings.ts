import { z } from 'zod';
import { DEFAULT_TIMEZONE } from './common.js';

/**
 * AppSetting keys, value schemas and defaults. Values are stored as JSON text in
 * the `AppSetting` table. Wave 1 reads `inventory.allowNegative`; the Settings
 * module (Wave D) and the AI module (Wave A) own the rest and may refine the
 * defaults, but must not rename keys without the orchestrator.
 */
/** A DNS label: letters, digits and hyphens, 1 to 63 characters, no hyphen at either end. */
export const NETWORK_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const SETTING_DEFINITIONS = {
  'inventory.allowNegative': { schema: z.boolean(), default: false },
  'app.timezone': { schema: z.string().min(1).max(64), default: DEFAULT_TIMEZONE },
  // Phones that open the plain-HTTP address are sent to the HTTPS address (live in-page camera scanner needs a secure page).
  // The owner's switch if the redirect ever causes trouble. Only has an effect when HTTPS is configured.
  'network.redirectToHttps': { schema: z.boolean(), default: true },
  // The fixed name phones open instead of an IP address that changes: `http://<name>.local` (answered by the server itself over
  // mDNS, see apps/server/src/network). A single DNS label; the certificate names `<name>.local` too.
  'network.name': {
    schema: z
      .string()
      .trim()
      .toLowerCase()
      .regex(NETWORK_NAME_PATTERN, 'use letters, digits and hyphens only (1 to 63 characters, no hyphen at either end)')
      .refine((v) => v !== 'localhost', 'localhost is reserved'),
    default: 'extramarket',
  },
  // On: the server answers `<name>.local` on the local network. Off: phones use the IP address only.
  'network.mdnsEnabled': { schema: z.boolean(), default: true },

  'backup.enabled': { schema: z.boolean(), default: true },
  'backup.intervalHours': { schema: z.number().min(0.25).max(168), default: 2 },
  'backup.keepLast': { schema: z.number().int().min(1).max(1000), default: 48 },
  'backup.keepDaily': { schema: z.number().int().min(0).max(3650), default: 30 },

  // Barcode reference data (session E). The owner's on/off switch per source; see shared/src/reference.ts.
  // Stored sources (synced into the local BarcodeReference table):
  // Products the team creates in the app, learned as suggestions for every future inventory session.
  'reference.local.enabled': { schema: z.boolean(), default: true },
  'reference.priceFile.enabled': { schema: z.boolean(), default: true },
  // Price files are read store by store: at most this many branches per chain, and a chain stops early once a branch
  // adds fewer than this percentage of new barcodes (after at least two branches).
  'reference.priceFile.maxStoresPerChain': { schema: z.number().int().min(1).max(50), default: 6 },
  'reference.priceFile.minStoreGainPercent': { schema: z.number().min(0).max(100), default: 2 },
  'reference.openFoodFacts.enabled': { schema: z.boolean(), default: true },
  // false = the whole world (default); true = only products sold in Israel.
  'reference.openFoodFacts.israelOnly': { schema: z.boolean(), default: false },
  'reference.openProductsFacts.enabled': { schema: z.boolean(), default: true },
  'reference.openBeautyFacts.enabled': { schema: z.boolean(), default: true },
  'reference.openPetFoodFacts.enabled': { schema: z.boolean(), default: true },
  // The BarcodeOfIsrael community EXPORT (ODbL, free, no key): on by default now that session E has read the site's
  // "sources and rights" page (docs/HANDOFF-E.md section 3). The owner can switch it off on the Reference data page.
  'reference.barcodeOfIsrael.enabled': { schema: z.boolean(), default: true },
  // GS1 Israel adapter slot: off until the owner gets access.
  'reference.gs1.enabled': { schema: z.boolean(), default: false },
  // Live lookups (online only, after the local table misses and before Ollama):
  'reference.barcodeOfIsraelLive.enabled': { schema: z.boolean(), default: true },
  // WizStore needs the personal key in WIZSTORE_API_KEY too. Terms: non-commercial, cache <= 24 h, never stored in the table.
  'reference.wizstore.enabled': { schema: z.boolean(), default: false },
  // Own daily budget below WizStore's 1,000/day (and 60/min) limits, enforced by the app.
  'reference.wizstore.dailyBudget': { schema: z.number().int().min(0).max(1000), default: 800 },
  // UPCitemdb free trial (electronics and general goods): 100 requests a day, never stored.
  'reference.upcitemdb.enabled': { schema: z.boolean(), default: true },
  'reference.upcitemdb.dailyBudget': { schema: z.number().int().min(0).max(100), default: 90 },

  /** OFF by default: the owner decided the app needs no AI (Ollama is not installed). The module stays, switched off. */
  'ai.enabled': { schema: z.boolean(), default: false },
  'ai.model': { schema: z.string().min(1).max(100), default: 'qwen2.5vl:3b' },
  'ai.highThreshold': { schema: z.number().min(0).max(1), default: 0.8 },
  'ai.lowThreshold': { schema: z.number().min(0).max(1), default: 0.4 },
  'ai.timeoutMs': { schema: z.number().int().min(1000).max(300_000), default: 60_000 },
} as const;

export type SettingKey = keyof typeof SETTING_DEFINITIONS;
export const SETTING_KEYS = Object.keys(SETTING_DEFINITIONS) as SettingKey[];

export type SettingValue<K extends SettingKey> = z.infer<(typeof SETTING_DEFINITIONS)[K]['schema']>;

export type SettingsMap = { [K in SettingKey]: SettingValue<K> };

export function isSettingKey(key: string): key is SettingKey {
  return Object.prototype.hasOwnProperty.call(SETTING_DEFINITIONS, key);
}

/** All defaults as a plain object. */
export function defaultSettings(): SettingsMap {
  const out: Record<string, unknown> = {};
  for (const key of SETTING_KEYS) out[key] = SETTING_DEFINITIONS[key].default;
  return out as SettingsMap;
}
