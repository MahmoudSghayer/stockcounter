import { Router } from 'express';
import { backupFileParamSchema, createBackupSchema, restoreBackupSchema } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { route } from '../../http/route.js';
import { startBackupScheduler } from './scheduler.js';
import { createBackup, getStatus, inspectBackup, listBackups, restoreBackup, runLiveIntegrityCheck } from './service.js';

/**
 * `/api/backup` (ADMIN only, mounted by app.ts). Backups use SQLite's online backup API, so they are consistent
 * while people count. Restore puts the app in maintenance mode (writes answer 503) and swaps the database files.
 *
 *   GET  /                    backups on disk + status (schedule, last backup, integrity, restore phase)
 *   GET  /status              the status alone (cheap; safe to poll during a restore)
 *   POST /                    take a manual backup now            { note? }
 *   POST /integrity-check     run PRAGMA integrity_check on the live database now
 *   GET  /:file/inspect       what a backup contains and whether it can be restored
 *   POST /restore             { file, confirm: true }
 */
export function createBackupRouter(ctx: AppContext): Router {
  // The scheduler lives here because `server.ts` belongs to another module; tests start it themselves when needed.
  if (ctx.config.nodeEnv !== 'test') startBackupScheduler(ctx);

  const router = Router();

  // Mount-level probe (the Wave 1 auth tests check the admin guard of every module through `GET /<module>/ping`).
  router.get('/ping', (_req, res) => {
    res.json({ module: 'backup', status: 'ok' });
  });

  router.get('/', route({}, () => listBackups(ctx)));
  router.get('/status', route({}, () => getStatus(ctx)));

  router.post(
    '/',
    route({ body: createBackupSchema }, ({ body, actor }) => createBackup(ctx, { kind: 'MANUAL', actor, note: body.note }), { status: 201 }),
  );

  router.post('/integrity-check', route({}, () => runLiveIntegrityCheck(ctx)));

  router.get('/:file/inspect', route({ params: backupFileParamSchema }, ({ params }) => inspectBackup(ctx, params.file)));

  router.post('/restore', route({ body: restoreBackupSchema }, ({ body, actor }) => restoreBackup(ctx, actor, body.file)));

  return router;
}
