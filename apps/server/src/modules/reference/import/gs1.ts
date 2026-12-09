import type { ImportContext, ImportResult, SourceImporter } from '../sync/types.js';
import { NotConfiguredError } from '../sync/types.js';

/**
 * GS1 Israel adapter SLOT. Disabled until the owner has access to GS1 Israel's data service (credentials,
 * contract, terms). It reports "not configured" in the admin page and refuses to sync; nothing is requested.
 * When access exists, implement `run` here (map GS1's product records to `ReferenceRecord`s, upsert them with
 * source `GS1`) and make `isConfigured` check the credentials.
 */
export function createGs1Importer(): SourceImporter {
  return {
    id: 'GS1',
    minIntervalHours: 24,
    isConfigured: () => false,
    run(_ctx: ImportContext): Promise<ImportResult> {
      return Promise.reject(new NotConfiguredError('GS1 Israel is not configured: the owner has no access yet'));
    },
  };
}
