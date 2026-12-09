import { REFERENCE_SOURCE_ENABLED_KEYS, UPCITEMDB_MAX_DAILY_BUDGET } from '@stockcounter/shared';
import type {
  ReferenceLiveSource,
  ReferenceLiveUpdate,
  ReferenceSourceDto,
  ReferenceStatusResponse,
  SettingKey,
  SettingValue,
  StoredReferenceSource,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { getSettings, setSetting } from '../../db/app-settings.js';
import { withTransaction } from '../../db/transaction.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { getReferenceModule } from './module.js';

type SettingChange = { [K in SettingKey]: { key: K; value: SettingValue<K> } }[SettingKey];

/** Every STORED source with its sync status, switches and live progress (see `SyncManager.listSources`). */
export function listSources(ctx: AppContext): Promise<ReferenceSourceDto[]> {
  return getReferenceModule(ctx).sync.listSources();
}

/** Admin overview. The WizStore key is reported only as `keyConfigured` and never leaves the server. */
export async function getStatus(ctx: AppContext): Promise<ReferenceStatusResponse> {
  const reference = getReferenceModule(ctx);
  const [sources, settings, keyConfigured, usedToday, upcUsedToday] = await Promise.all([
    reference.sync.listSources(),
    getSettings(ctx.prisma),
    reference.wizstoreKeyConfigured(),
    reference.wizstore.usedToday(),
    reference.upcitemdb.usedToday(),
  ]);
  return {
    sources,
    totalItems: sources.reduce((sum, source) => sum + source.itemCount, 0),
    syncing: reference.sync.busy,
    live: {
      barcodeOfIsrael: { enabled: settings['reference.barcodeOfIsraelLive.enabled'] },
      wizstore: {
        enabled: settings['reference.wizstore.enabled'],
        keyConfigured,
        dailyBudget: settings['reference.wizstore.dailyBudget'],
        usedToday,
      },
      upcitemdb: {
        enabled: settings['reference.upcitemdb.enabled'],
        dailyBudget: settings['reference.upcitemdb.dailyBudget'],
        usedToday: upcUsedToday,
      },
    },
  };
}

/** Change AppSettings and record ONE SETTINGS_CHANGE audit event with the before/after values. */
async function changeSettings(ctx: AppContext, actor: Actor, changes: SettingChange[]): Promise<void> {
  await withTransaction(ctx.prisma, async (tx) => {
    const before = await getSettings(tx);
    const prev: Record<string, unknown> = {};
    const next: Record<string, unknown> = {};
    for (const change of changes) {
      prev[change.key] = before[change.key];
      next[change.key] = change.value;
      await setSetting(tx, change.key, change.value as never, actor.userId);
    }
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor,
      action: 'SETTINGS_CHANGE',
      prevValue: prev,
      newValue: next,
      meta: { module: 'reference' },
    });
  });
}

/** PATCH /sources/:id: the owner's on/off switch for a stored source. */
export async function setSourceEnabled(
  ctx: AppContext,
  actor: Actor,
  source: StoredReferenceSource,
  enabled: boolean,
): Promise<ReferenceSourceDto> {
  await changeSettings(ctx, actor, [{ key: REFERENCE_SOURCE_ENABLED_KEYS[source], value: enabled }]);
  const updated = (await listSources(ctx)).find((entry) => entry.id === source);
  if (updated === undefined) throw Errors.notFound('Reference source');
  return updated;
}

const LIVE_ENABLED_KEYS = {
  barcodeOfIsrael: 'reference.barcodeOfIsraelLive.enabled',
  wizstore: 'reference.wizstore.enabled',
  upcitemdb: 'reference.upcitemdb.enabled',
} as const;

/** PATCH /live/:id: switch a live source (and the daily budget of the ones that have one). */
export async function updateLiveSource(
  ctx: AppContext,
  actor: Actor,
  source: ReferenceLiveSource,
  update: ReferenceLiveUpdate,
): Promise<ReferenceStatusResponse> {
  const changes: SettingChange[] = [];
  if (update.enabled !== undefined) changes.push({ key: LIVE_ENABLED_KEYS[source], value: update.enabled });
  if (update.dailyBudget !== undefined) {
    if (source === 'barcodeOfIsrael') throw Errors.validation('BarcodeOfIsrael has no daily budget');
    if (source === 'upcitemdb' && update.dailyBudget > UPCITEMDB_MAX_DAILY_BUDGET) {
      throw Errors.validation(`UPCitemdb's free plan allows at most ${UPCITEMDB_MAX_DAILY_BUDGET} lookups a day`);
    }
    changes.push({ key: `reference.${source}.dailyBudget`, value: update.dailyBudget });
  }
  await changeSettings(ctx, actor, changes);
  return getStatus(ctx);
}

export const referenceService = { listSources, getStatus, setSourceEnabled, updateLiveSource };
