// `npm run db:seed`: DEVELOPMENT ONLY. Creates a dev admin and a sample inventory session
// (products, a linked 6-pack, a standalone pack, some counts) through the real services,
// so the audit log and totals look like real use. Safe to re-run: it skips what exists.
// The dev admin password comes from the DEV_ADMIN_PASSWORD environment variable (public backup copy); never use dev credentials in production.
import { randomUUID } from 'node:crypto';
import type { Actor } from '../src/auth/actor.js';
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import { seedGuardProblem } from '../src/config/seed-guard.js';
import type { AppContext } from '../src/context.js';
import { createPrismaClient } from '../src/db/client.js';
import { ensureDatabaseMigrated } from '../src/db/migrate.js';
import { countSessionsService } from '../src/modules/count-sessions/service.js';
import { productsService } from '../src/modules/products/service.js';
import { usersService } from '../src/modules/users/service.js';
import { createStubReferenceLookup } from '../src/modules/reference/lookup.js';
import { createNoopRealtime } from '../src/realtime/realtime.js';

const DEV_ADMIN = { username: 'admin', displayName: 'מנהל פיתוח (Dev Admin)', get password(): string { return process.env.DEV_ADMIN_PASSWORD ?? ''; } };
const SAMPLE_SESSION_NAME = 'Sample inventory';

async function main(): Promise<void> {
  // The explicit flag is checked FIRST, before anything reads the environment or touches the database.
  if (!process.argv.includes('--dev')) {
    console.error(seedGuardProblem(process.argv, { nodeEnv: 'development', tls: null }));
    process.exit(1);
  }
  loadDotEnv();
  const config = loadConfig();
  const problem = seedGuardProblem(process.argv, config);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  if (!process.env.DEV_ADMIN_PASSWORD) {
    console.error('Set DEV_ADMIN_PASSWORD (environment variable or .env) to the dev admin password you want, then run this again.');
    process.exit(1);
  }
  ensureDatabaseMigrated(config.databaseUrl);
  const prisma = createPrismaClient(config.databaseUrl);
  const ctx: AppContext = {
    config,
    prisma,
    realtime: createNoopRealtime(),
    reference: createStubReferenceLookup(),
    now: () => new Date(),
    state: { maintenance: false },
  };

  try {
    let admin = await prisma.user.findUnique({ where: { username: DEV_ADMIN.username } });
    if (!admin) {
      await usersService.createUserFromScript(
        ctx,
        { ...DEV_ADMIN, role: 'ADMIN' },
        'seed-dev',
      );
      admin = await prisma.user.findUniqueOrThrow({ where: { username: DEV_ADMIN.username } });
      console.log(`Created dev admin "${DEV_ADMIN.username}" (password from DEV_ADMIN_PASSWORD).`);
    } else {
      console.log(`Dev admin "${DEV_ADMIN.username}" already exists.`);
    }
    const actor: Actor = {
      userId: admin.id,
      username: admin.username,
      displayName: admin.displayName,
      role: 'ADMIN',
      authSessionId: 'seed-dev',
      deviceId: null,
      ip: null,
      userAgent: null,
    };

    const existing = await prisma.countSession.findFirst({ where: { name: SAMPLE_SESSION_NAME } });
    if (existing) {
      console.log(`Sample session already exists (${existing.status}).`);
      return;
    }
    if (await countSessionsService.findActiveSession(prisma)) {
      console.log('Another session is already ACTIVE; not creating the sample session.');
      return;
    }

    const op = () => ({ clientOpId: `seed-${randomUUID()}` });
    await countSessionsService.createSession(ctx, actor, { ...op(), name: SAMPLE_SESSION_NAME });

    const products = [
      { barcode: '7290000000011', name: 'Olive Oil 1L שמן זית', price: 3590, qty: 15 },
      { barcode: '7290000000028', name: 'Milk 3% 1L חלב', price: 650, qty: 24 },
      { barcode: '7290000000066', name: 'Tahini 500g טחינה', price: 1290, qty: 9 },
    ];
    for (const p of products) {
      const created = await productsService.createProduct(ctx, actor, {
        ...op(), barcode: p.barcode, name: p.name, unitPriceAgorot: p.price, unitLabel: '1/1', source: 'MANUAL', method: 'MANUAL',
      });
      await productsService.applyQuantityOperation(ctx, actor, created.body.product.id, {
        ...op(), op: 'ADD', amount: p.qty, method: 'MANUAL',
      });
    }

    // A single beer with a linked 6-pack barcode: scanning the pack adds 6 units.
    const beer = await productsService.createProduct(ctx, actor, {
      ...op(), barcode: '7290000000035', name: 'Beer 330ml בירה', unitPriceAgorot: 490, unitLabel: '1/1', source: 'MANUAL', method: 'MANUAL',
    });
    await productsService.addPackLink(ctx, actor, beer.body.product.id, {
      ...op(), barcode: '7290000000042', unitsPerScan: 6, label: '6-pack',
    });
    await productsService.applyQuantityOperation(ctx, actor, beer.body.product.id, {
      ...op(), op: 'ADD', packs: 3, singles: 2, barcodeUsed: '7290000000042', method: 'CAMERA',
    });

    // A 6-pack sold and counted as one product: a plain product whose unit of measure label is 1/6.
    const pack = await productsService.createProduct(ctx, actor, {
      ...op(), barcode: '7290000000059', name: 'Cola 6-pack קולה', unitPriceAgorot: 2700, unitLabel: '1/6', source: 'MANUAL', method: 'MANUAL',
    });
    await productsService.applyQuantityOperation(ctx, actor, pack.body.product.id, {
      ...op(), op: 'ADD', amount: 4, method: 'MANUAL',
    });

    console.log(`Created "${SAMPLE_SESSION_NAME}" with ${products.length + 2} products.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
