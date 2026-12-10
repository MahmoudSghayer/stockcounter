import type { AppConfig } from './config/env.js';
import type { PrismaClient } from './db/types.js';
import type { NetworkNameService } from './network/name-service.js';
import type { ReferenceLookup } from './modules/reference/lookup.js';
import type { Realtime } from './realtime/realtime.js';

/** Mutable runtime flags shared by middleware and Wave 2 modules. */
export interface AppState {
  /** While true (restore in progress) every API write returns 503 MAINTENANCE. Owned by the backup module. */
  maintenance: boolean;
}

/**
 * Everything a router/service needs. Built once in `server.ts` (and per test by
 * `createTestApp`) and handed to `createApp(ctx)` and every `create<Module>Router(ctx)`.
 * There are no module-level singletons, which is what makes per-test databases possible.
 */
export interface AppContext {
  config: AppConfig;
  prisma: PrismaClient;
  realtime: Realtime;
  /** Barcode reference data (local table + live sources). A stub that finds nothing until session E implements it. */
  reference: ReferenceLookup;
  /** Clock. Production: `() => new Date()`. Tests inject a controllable clock (session expiry). */
  now: () => Date;
  state: AppState;
  /**
   * Shut this process down gracefully (exit 0) so that its supervisor starts it again. Set by `server.ts`; absent
   * where there is no process to restart (tests inject a spy).
   */
  requestRestart?: () => void;
  /** The fixed phone name (`extramarket.local`) and its mDNS responder. Set by `server.ts`; absent in tests that do not need it. */
  network?: NetworkNameService;
}
