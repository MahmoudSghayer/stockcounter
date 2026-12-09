import { mkdirSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { applyMigrationFiles } from '../src/db/migrate.js';
import { TEMPLATE_DB, TEST_TMP_DIR } from './helpers/paths.js';

/**
 * Runs once before all test files: build a migrated TEMPLATE database (all migrations,
 * including the audit triggers and the partial unique index). Each test file then copies
 * it, so every test file gets its own isolated, fully migrated SQLite database.
 */
export default function setup(): () => void {
  rmSync(TEST_TMP_DIR, { recursive: true, force: true });
  mkdirSync(TEST_TMP_DIR, { recursive: true });
  const db = new Database(TEMPLATE_DB);
  applyMigrationFiles(db);
  db.close();
  return () => {
    rmSync(TEST_TMP_DIR, { recursive: true, force: true });
  };
}
