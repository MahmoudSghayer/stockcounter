// `npm run db:migrate`: create the data directory and apply pending Prisma migrations
// to the configured database (the same thing the server does at startup).
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import { ensureDatabaseMigrated } from '../src/db/migrate.js';

loadDotEnv();
const config = loadConfig();
const { applied } = ensureDatabaseMigrated(config.databaseUrl);
console.log(
  applied.length > 0
    ? `Applied ${applied.length} migration(s) to ${config.databaseUrl}`
    : `Database is up to date: ${config.databaseUrl}`,
);
