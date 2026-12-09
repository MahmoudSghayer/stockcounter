import { defineConfig } from 'prisma/config';

// Prisma 7 reads connection settings from this file instead of schema.prisma, and does NOT
// auto-load .env. `scripts/migrate.ts` / `db/migrate.ts` set DATABASE_URL (an ABSOLUTE
// `file:` URL - relative ones resolve differently for the CLI and for the runtime adapter).
// At runtime the server builds its own better-sqlite3 adapter from `config.databaseUrl`.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? 'file:./cli-scratch.db',
  },
});
