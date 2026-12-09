import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** apps/server/test */
export const TEST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Git-ignored scratch folder for per-test-file databases. */
export const TEST_TMP_DIR = join(TEST_DIR, '.tmp');
/** Migrated template database built once by global-setup. */
export const TEMPLATE_DB = join(TEST_TMP_DIR, 'template.db');
