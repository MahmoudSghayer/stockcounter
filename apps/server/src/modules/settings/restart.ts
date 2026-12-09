import { finished } from 'node:stream';
import type { RequestHandler } from 'express';
import { restartServerSchema } from '@stockcounter/shared';
import type { RestartAvailabilityResponse, RestartServerResponse } from '@stockcounter/shared';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { withTransaction } from '../../db/transaction.js';
import { Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { auditService } from '../audit/service.js';

/**
 * "Restart server" of the Settings page, so that deploying a new build needs no Windows administrator rights: the
 * server exits and its supervisor (scripts/run-server.ps1) starts it again. Without a supervisor an exit would just
 * leave the app down, so the restart is then refused.
 */
function restartHook(ctx: AppContext): (() => void) | null {
  return ctx.config.supervised && ctx.requestRestart ? ctx.requestRestart : null;
}

export function restartAvailability(ctx: AppContext): RestartAvailabilityResponse {
  return { available: restartHook(ctx) !== null };
}

export function restartHandler(ctx: AppContext): RequestHandler {
  let pending = false;
  return route({ body: restartServerSchema }, async ({ actor, res }) => {
    const restart = restartHook(ctx);
    if (!restart) {
      throw Errors.conflict(
        'The server is not supervised, so it would not start again after exiting. Run it with scripts\\run-server.ps1 (the StockCounter scheduled task does that).',
        { reason: 'NOT_SUPERVISED' },
      );
    }
    if (pending) throw Errors.conflict('A restart is already under way', { reason: 'ALREADY_RESTARTING' });
    pending = true;
    try {
      await withTransaction(ctx.prisma, (tx) =>
        auditService.record(tx, { operationId: newOperationId(), actor, action: 'SERVER_RESTART', method: 'MANUAL' }),
      );
    } catch (error) {
      pending = false;
      throw error;
    }
    // Only once the answer has left (or the connection broke): shutting down first could cut it off.
    finished(res, () => restart());
    const body: RestartServerResponse = { restarting: true };
    res.status(202).json(body);
  });
}
