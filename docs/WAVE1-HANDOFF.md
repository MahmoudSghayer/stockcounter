# Wave 1 handoff (for the Wave 2 sessions A, B, C, D, E)

Wave 1 built the foundation. This file tells you what exists, which functions to call, how to
test, and where Wave 1 deviated from `docs/ARCHITECTURE.md`. `ARCHITECTURE.md` is still the
contract; where this file and it differ, this file describes what the code actually does.

Updated after the Wave 1 review round: **section 11** lists what changed since the first version (several rules
got stricter, read it), and **section 12** is the frozen reference-data contract for session E. The owner's
amendments (Windows laptop as host, barcode reference data) are at the top of `docs/ARCHITECTURE.md`.

**Wave 2 session A (scanner, camera, AI, trusted HTTPS) has landed: read `docs/HANDOFF-A.md`.** It supersedes the
dev-HTTPS paragraph in section 1, the "HTTP listener" and "real HTTPS" items in section 10, and the "no Playwright e2e yet" item.

**Integration (waves merged, conflicts, follow-ups, current test totals): `docs/HANDOFF-INTEGRATION.md`.**

## 1. Run it

```powershell
npm install                      # also generates the Prisma client (postinstall)
Copy-Item .env.example .env      # git-ignored; DATA_DIR=./data keeps the dev DB inside the repo
npm run db:seed -- --dev         # dev admin + "Sample inventory" session (credentials: apps/server/scripts/seed-dev.ts); refuses without --dev, with NODE_ENV=production, or when TLS is configured
npm run dev                      # API on :3030, web on :5173 (Vite proxies /api and /socket.io)
npm run certs                    # (session A) local root CA + server certificate for the phone; see docs/PHONE-SETUP.md
npm run dev:https                # same, but Vite serves HTTPS with that certificate (self-signed fallback without it); the API then runs on HTTPS :8443
npm run verify                   # typecheck + lint + all tests
npm run create-admin -- --username <name> --display-name "<Name>"   # prompts for the password
npm run db:migrate               # apply migrations (the server also does this on start)
npm run build; npm start         # production: Express serves apps/web/dist on the same origin
```

Ports: API `3030` (3001 is often taken by other local tools), web `5173`. `PORT`, `DATA_DIR`,
session timeouts, bcrypt cost, TLS files, the login limits (`LOGIN_MAX_FAILURES`, `LOGIN_MAX_FAILURES_PER_IP`,
`BCRYPT_CONCURRENCY`), `SOCKET_REVALIDATE_SECONDS`, `WIZSTORE_API_KEY` and `OLLAMA_URL` are in `.env.example`.

**Opening the dev app on a phone (same Wi-Fi):** Vite listens on all interfaces, so `http://<PC LAN address>:5173`
works for everything except the camera: phone browsers only grant it on HTTPS. Run `npm run dev:https` and open
`https://<PC LAN address>:5173` instead; the certificate is self-signed, so the phone shows a one-time warning
(Advanced, then Proceed). That is a development stand-in only. Production HTTPS (mkcert certificates, the `/rootCA`
listener) belongs to session D, see `docs/ARCHITECTURE.md` "HTTPS on the LAN". `CORS_ORIGINS` needs no LAN address:
the Vite proxy for `/socket.io` deliberately does not rewrite the `Host` header, and the server's socket Origin check
compares it with the Origin (see section 5).

## 2. Who owns which folder (Wave 2 conflict rules)

| Session | Owns (edit freely) | Pre-created stub |
|---|---|---|
| A Scanner + AI | `apps/server/src/modules/{scan,ai}/`, `apps/web/src/features/scanner/`, `packages/shared/src/{scan,ai}.ts`, `i18n/{he,en}/scanner.json` | routers return `GET /ping` |
| B Inventory UI | `apps/web/src/features/{products,sessions,dashboard,activity}/`, their `i18n/{he,en}/<feature>.json` | placeholder pages |
| C Analytics + Users | `apps/server/src/modules/analytics/`, `apps/web/src/features/{analytics,users}/`, `packages/shared/src/analytics.ts`, their i18n files | stubs |
| D Excel + Backups + Ops | `apps/server/src/modules/{excel,backup,settings}/`, `apps/web/src/features/{excel,settings}/`, `packages/shared/src/{excel,backup}.ts`, `apps/server/scripts/*`, the extra HTTP listener in `apps/server/src/server.ts` | stubs |
| E Reference data | `apps/server/src/modules/reference/`, `apps/web/src/features/reference-data/`, `packages/shared/src/reference.ts`, `i18n/{he,en}/reference-data.json`, and its own Prisma migrations (new folders only) | router with the contract, a `ReferenceLookup` stub that finds nothing, `POST /sync` answering 501, a placeholder admin page (section 12) |

- **Do not change** `apps/server/prisma/schema.prisma`, migrations, `AUDIT_ACTIONS`, or `app.ts`. The one exception is
  session E, which owns the `BarcodeReference` / `ReferenceSource` models and may add migrations for its tables (section 12).
  A new migration must only CREATE or ALTER: never redefine (DROP + CREATE) a table guarded by the integrity migration;
  `database.test.ts` fails if the audit triggers or the single-ACTIVE-session index disappear.
  Every module router is already mounted in `app.ts` under `/api/<module>` (admin-only: `users`,
  `audit`, `analytics`, `backup`, `settings`; any logged-in user: the rest). Replace the body of your
  `router.ts`; keep `export function create<Module>Router(ctx: AppContext): Router`.
- Wave 1 modules (`auth`, `users`, `audit`, `count-sessions`, `products`) are shared dependencies:
  call them, do not edit them. Need a new endpoint on them? Put it in a NEW file inside your own
  module and ask the orchestrator to merge it; shared `index.ts` already re-exports every shared file.
- Web pages own everything under their path (`/products/*`): add sub-routes inside your feature
  folder with a nested `<Routes>`. `app/router.tsx` and `app/nav.ts` stay as they are (they already contain the
  admin-only `reference-data` entry: 10 nav items in total).
- **Lookup order for an unknown barcode** (owner amendment 2026-12-07): current session → past sessions (A, the history
  suggestion) → local reference table (`ctx.reference`, E) → live BarcodeOfIsrael → live WizStore (only when a key is set)
  → Ollama photo (A) → manual entry. Every reference hit is a suggestion the user confirms, never an inventory fact (section 12).

## 3. Server API surface

All JSON, cookie auth (`sc_session`, httpOnly, sameSite=strict, `secure` over HTTPS). Errors are
`{ error: { code, message, details? } }` (`ErrorCode` in `packages/shared/src/common.ts`).
Every inventory mutation takes a `clientOpId` (idempotency key) and answers `{ ..., replayed }`.

| Route | Notes |
|---|---|
| `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `PATCH /api/auth/preferences` | login is rate-limited (5 failures / 15 min per username+IP, plus 30 / 15 min per IP across usernames; at most 4 bcrypt operations run at once, the rest queue, and a full queue answers 429); failures for unknown usernames go to the server log; logout is always safe |
| `/api/users` (admin) | `GET /`, `POST /`, `GET\|PATCH /:id`, `POST /:id/reset-password`, `/:id/deactivate`, `/:id/activate`, `GET /:id/login-history`, `GET /:id/sessions`, `POST /:id/sessions/:sessionId/revoke` |
| `/api/count-sessions` | `GET /`, `GET /active`, `GET /:id` (with totals), `POST /` (`copyFromSessionId` clones), `POST /:id/complete\|reopen\|archive` |
| `/api/products` | `GET /` (search `q`, `kind`, `sort`, paging), `GET /by-barcode/:barcode`, `GET /:id`, `POST /`, `PATCH /:id` (name/price; `expectedVersion` is required, a stale one is 409 `VERSION_CONFLICT`), `POST /:id/quantity`, `POST /:id/barcodes`, `DELETE /:id/barcodes/:barcodeId` |
| `/api/audit` (admin, read-only) | `GET /` filters: `from,to,userId,countSessionId,action(,list),barcode,productId,operationId,q,order,page,pageSize`; `GET /:id` (+ rows of the same operation) |
| `/api/reference` | `GET /lookup/:gtin`, `GET /search?q=&limit=` (any logged-in user); `GET /sources`, `GET /status`, `POST /sync` (admin; sync answers 501 `NOT_IMPLEMENTED` until session E builds it). Section 12 |
| `/api/health` | public |

Quantity operations (`POST /api/products/:id/quantity`), body discriminated by `op`:
`ADD|REMOVE` need `amount` **or** `packs`/`singles` + `barcodeUsed`; `SET|CORRECT` need
`quantity` (or packs/singles) + `expectedVersion`; `CORRECT` needs `reason`. Results: `200
{ product, event, qtyDelta, replayed }`, `409 VERSION_CONFLICT` (`details.current`, `details.lastChange`),
`422 NEGATIVE_QUANTITY`, `409 SESSION_NOT_ACTIVE`. Writes are only allowed into the ACTIVE session.

- **Pack contract.** When `barcodeUsed` is a pack barcode (`unitsPerScan > 1`) send `packs` (and `singles`), **never
  `amount`**: `amount` (or `quantity`) with a pack barcode is `400 VALIDATION_ERROR`, because the server cannot know
  whether the client meant packs or units. Scanning the unit barcode keeps `amount`. `QuantityActionSheet` already follows this.
- **Ceilings.** A quantity never exceeds `MAX_QUANTITY` = 1 000 000 and `unitsPerScan` is 2..1000 (`MAX_UNITS_PER_SCAN`). The
  atomic UPDATE enforces the ceiling in its WHERE clause (so concurrent adds cannot overshoot): a result above it is
  `422 UNPROCESSABLE` with `details.max`, and nothing is written. Session totals are summed in SQL and clamped to a safe integer.

## 4. Server functions to call (exact signatures)

```ts
// auth - apps/server/src/auth/middleware.ts
requireAuth(ctx: AppContext): RequestHandler       // sets req.actor from the SERVER session
requireAdmin: RequestHandler                       // use after requireAuth; 403 unless role === 'ADMIN'
getRequestMeta(req): { ip; userAgent; deviceId }   // deviceId is informational only
// apps/server/src/auth/actor.ts
interface Actor { userId; username; displayName; role: 'ADMIN'|'COUNTER'; authSessionId; deviceId; ip; userAgent }

// routing helpers - apps/server/src/http/route.ts
route({ body?, query?, params? }: zod schemas, async ({ req, res, body, query, params, actor }) => result, { status? }): RequestHandler
// validates with zod (400 VALIDATION_ERROR), passes PARSED values, JSON-sends the return value, forwards errors

// errors - apps/server/src/errors.ts
throw Errors.notFound('Thing') | Errors.conflict(msg, details) | Errors.unprocessable(msg) | Errors.sessionNotActive() ...

// transactions - apps/server/src/db/transaction.ts
withTransaction<T>(prisma, async (tx: Tx, after: AfterCommit) => T, { maxWait?, timeout? }): Promise<T>
after.defer(() => ctx.realtime.emitX(...))         // runs only if the transaction COMMITS

// idempotency - apps/server/src/db/idempotency.ts   (use for every mutation with a clientOpId)
runIdempotent<T>(prisma, { clientOpId, userId, scope: 'module.operation', target: resourceId /* null for creates */, body: parsedBody },
  async (tx, after) => ({ status: 201, body })): Promise<{ status; body; replayed }>
// The key is BOUND to the request: the stored marker keeps { scope, fingerprint, status, body } where the fingerprint is
// sha256(scope + target + canonical JSON of the VALIDATED body, minus clientOpId). Same key + same fingerprint = replay
// (`replayed: true`); same key for another user, scope, target or body = 409 IDEMPOTENCY_CONFLICT and nothing is applied.
// Always pass `target` and the parsed `body` in a new mutation, or a reused key could replay an unrelated operation.

// audit - apps/server/src/modules/audit/service.ts
auditService.record(tx, input: AuditRecordInput, emit?: { after; realtime }): Promise<AuditEventDto>
// input: { operationId, actor, action, countSessionId?, productId?, productName?, barcode?, method?,
//          prevValue?, newValue?, qtyBefore?, qtyDelta?, qtyAfter?, unitsPerScan?,
//          priceBeforeAgorot?, priceAfterAgorot?, reason?, meta? }  - ALWAYS pass the transaction client
newOperationId(): string                           // apps/server/src/auth/tokens.ts: one id per user operation

// inventory - apps/server/src/modules/products/service.ts
productsService.findByBarcode(db, barcode, countSessionId?): { product, unitsPerScan, matchedBarcode } | null
productsService.createProduct(ctx, actor, input) | updateProduct | addPackLink | removePackLink | applyQuantityOperation
productsService.listProducts(db, query) | getProduct(db, id)
// apps/server/src/modules/count-sessions/service.ts
countSessionsService.findActiveSession(db) | requireActiveSession(db, id?) | computeTotals(db, ids) | getSessionDto(db, id)
// settings - apps/server/src/db/app-settings.ts
getSettings(db) | getSetting(db, key) | setSetting(tx, key, value, updatedById)   // keys/defaults: packages/shared/src/settings.ts
// reference data (section 12) - ctx.reference: ReferenceLookup, apps/server/src/modules/reference/lookup.ts
ctx.reference.lookupBarcode(gtin /* already normalized */): Promise<ReferenceHit[]>     // [] = not found, never an error
ctx.reference.searchByName(text, limit): Promise<ReferenceHit[]>                         // local table only
normalizeGtin(raw): string | null | isValidGtin(raw): boolean                             // packages/shared/src/reference.ts
// time - apps/server/src/db/time.ts
toDbDateTime(date): string                         // the format to use for DateTime in raw SQL (section 6)
```

### Rules that keep the data correct (please follow them)

1. **Every write goes through `withTransaction` / `runIdempotent`.** The Prisma SQLite adapter has ONE
   connection per client: a query issued outside `$transaction` while a transaction is open runs *inside*
   it (it can read uncommitted rows and be rolled back with it). **This applies to reads too:** a `GET` that runs
   while another request's transaction is open can see that transaction's uncommitted rows, including rows that are
   then rolled back. That is acceptable for lists and dashboards (they converge on the next refetch or socket event),
   but any read a decision depends on (a version check, a quantity check, an existence check before a write) must
   run INSIDE the transaction. This is a known limitation of the single-connection adapter, documented and not fixed in Wave 1.
2. **First statement of a mutation = a write.** `runIdempotent` inserts its marker first, so the
   transaction takes the write lock immediately (no `SQLITE_BUSY_SNAPSHOT`). If you use plain
   `withTransaction`, start with a write or accept a read-then-write.
3. **Change a quantity only with the atomic statement** (see `applyQuantityOperation`), never read-modify-write.
4. **One audit event per logical event, same `operationId` for rows of one operation.** Do not write
   per-product `PRODUCT_CREATE` rows for bulk operations (clones and imports use their own actions).
5. **Realtime only after commit** (`after.defer`, or the `emit` argument of `auditService.record`).
6. Raw SQL `COUNT/SUM/PRAGMA` results come back as `BigInt`: `Number(x)` before JSON.
7. Identity is `actor` from `requireAuth`; never read user ids from the request.
8. Audit rows are immutable (SQLite triggers). There is no way, and no reason, to update or delete them.

### A minimal Wave 2 route

```ts
export function createScanRouter(ctx: AppContext): Router {
  const router = Router();
  router.post('/', route({ body: scanRequestSchema }, ({ body, actor }) =>
    withTransaction(ctx.prisma, async (tx, after) => {
      const session = await requireActiveSession(tx);
      const found = await productsService.findByBarcode(tx, body.barcode, session.id);
      await auditService.record(tx, {
        operationId: newOperationId(), actor, action: 'BARCODE_SCAN',
        countSessionId: session.id, barcode: body.barcode, method: body.method,
      }, { after, realtime: ctx.realtime });
      return found ? { status: 'FOUND', ...found } : { status: 'UNKNOWN' };
    })));
  return router;
}
```

## 5. Realtime

- Rooms: every socket joins `app` (gets `session:status`) and the room of the ACTIVE CountSession
  (`session:<id>`: `product:created`, `product:updated`, `activity:new`). A session that becomes ACTIVE
  pulls every connected socket into its room. Clients may `session:join` / `session:leave`.
- Emit from services through `ctx.realtime` (`Realtime` in `apps/server/src/realtime/realtime.ts`):
  `emitProductCreated`, `emitProductUpdated` (full `ProductDto` snapshot with `version`),
  `emitActivityNew`, `emitSessionStatus`, plus `disconnectUser(userId)` and `disconnectAuthSession(id)`.
  Always inside `after.defer(...)` so it fires after the commit.
- Socket auth uses the same cookie. The handshake also needs an `Origin` whose host equals the request's `Host` header
  (or that is listed in `CORS_ORIGINS`); a missing or foreign Origin is refused. Open sockets are disconnected on logout,
  session revoke and user deactivation, and every `SOCKET_REVALIDATE_SECONDS` (default 60) each socket's login session is
  re-checked (revoked, idle or absolute expiry, deactivated user); `session:join` re-checks too. The web client uses the
  `websocket` transport only.
- `activity:new` carries an `ActivityEventDto` (`packages/shared/src/audit.ts`): who did what with which quantities, and
  **never** `ip`, `deviceId`, `authSessionId` or `meta`. Admins read the full row through `/api/audit`.
  `auditService.toActivityDto(row)` builds it and `auditService.record(...)` uses it for the broadcast.
- Web: `apps/web/src/realtime/socket.ts` patches TanStack Query by key (`apps/web/src/api/queryKeys.ts`):
  `['products','list',params]` holds `Page<ProductDto>`, `['products','detail',id]` holds `{ product }`,
  `['count-sessions','active']` holds `{ session }`. **Keep those shapes** in your hooks. After a reconnect
  everything is refetched.

## 6. DateTime storage format (for Wave C's raw SQL)

Prisma 7 with the better-sqlite3 adapter stores `DateTime` as **ISO-8601 TEXT in UTC with a numeric
offset**: `2026-12-06T21:51:11.135+00:00` (note `+00:00`, not `Z`). Column type is `DATETIME`
(text affinity). Verified by `apps/server/test/database.test.ts`.

- Time buckets: `strftime('%Y-%m-%d %H:00', "createdAt")` gives the UTC hour; convert to
  `Asia/Jerusalem` in code (this stays correct across DST). `unixepoch("createdAt")` gives epoch seconds.
- Range filters robust to formats: `unixepoch("createdAt") >= unixepoch(?)` (pass `toDbDateTime(date)`).
  Plain `"createdAt" >= ?` also works for rows Prisma wrote, because the format sorts lexicographically.
- **Never mix formats.** `CURRENT_TIMESTAMP` (the SQL default, used only when a raw insert omits the column)
  writes `2026-12-06 21:51:11` (space, no ms, no offset) which sorts and parses differently. Raw inserts and
  updates must pass `toDbDateTime(...)` explicitly (the quantity statement does).
- `$queryRaw` returns integers as `BigInt`; a selected DATETIME column comes back as a `Date`,
  `MAX("createdAt")` as a string.
- Money is integer agorot everywhere; `Σ quantity × unitPriceAgorot` must be computed in SQL as integers.
- JSON columns (`prevValue`, `newValue`, `meta`, ...) are **TEXT** holding JSON (`json_extract` works).

## 7. Testing

Vitest + supertest. Server tests live in `apps/server/test/`; `global-setup.ts` builds a migrated
template DB once, and **each test file gets its own copy** (isolated, with triggers and the partial
unique index). Run: `npm test -w @stockcounter/server` (or one file: `cd apps/server; npx vitest run test/x.test.ts`).
`npm run verify` (typecheck + lint + tests) is green: **247 tests** (shared 25, server 176 in 13 files, web 46 in 5 files).

```ts
import { createTestApp } from './helpers/create-test-app.js';
import { createUserAndLogin, setupInventory, postQuantity, createUser, loginAs, createCountSession, createProduct, opId } from './helpers/fixtures.js';

const t = await createTestApp();                 // { app, ctx, prisma, events, clock, baseUrl, agent(), close() }
afterAll(() => t.close());
const { user, agent, session, product } = await setupInventory(t, { quantity: 10 });   // admin logged in + ACTIVE session + product
const res = await postQuantity(agent, product.id, { op: 'ADD', amount: 5 });
```

- `createTestApp({ config: { loginMaxFailures: 3, cookieSecure: true }, socket: true })` overrides config / attaches a
  real Socket.IO server (see `realtime.test.ts` for `socket.io-client` + cookie). `createTestApp({ reference })` installs
  your own `ReferenceLookup` (see `reference.test.ts`).
- `t.clock.advance(ms)` moves the injected clock (session expiry tests). `t.events` records every realtime
  emission in order; `t.clearEvents()` resets it.
- `createUser(t, { role: 'COUNTER' })` makes a non-admin to test 403s. `loginAs(t, { username, password })` returns an
  agent with its own cookie jar. Fixtures insert straight into the DB (bypassing the API) and `createCountSession`
  completes any previously ACTIVE session first. bcrypt cost is 4 in tests.
- Web tests: `apps/web/test/*.test.tsx` (jsdom, Testing Library). `import i18n from '../src/i18n'` initialises
  Hebrew; call `await i18n.changeLanguage('en')` to assert on English text.
- Lint: supertest bodies are `any`, so the server test files start with a scoped `eslint-disable` for the
  `no-unsafe-*` rules (see "Deviations" #14). Copy that header into new HTTP test files.

## 8. Web shell (what you can use)

- `apps/web/src/api/client.ts`: `api.get/post/patch/put/delete`, `ApiError { status, code, details }`, sends
  `X-Device-Id`; 401 anywhere logs the user out. `newClientOpId()` is in `api/deviceId.ts` (works on plain-HTTP LAN).
  `useErrorMessage()` translates an error code. `api/products.ts` has typed product calls and hooks.
- `features/auth/AuthContext.tsx` (`useAuth()`), `app/preferences.ts` (`usePreferences()`: language + theme, saved per user).
- Shared components in `apps/web/src/components/`:
  - `QuantityActionSheet` (`open, product, scannedBarcode?, method?, onApplied?, onClose`): Add 1 / Add N / Set / Correct, packs + singles,
    409 conflict dialog, keeps the `clientOpId` across network retries. On a pack scan (`unitsPerScan > 1`) Add/Remove sends
    `packs`, never `amount` (the pack contract in section 3).
  - `ProductForm` (`initial?, onSubmit(value), searchProducts?, submitting?, error?`): `single | standalonePack | packOfExisting` (a linked pack's units per scan must be 2..1000).
  - `DataTable` (TanStack Table v9; `data`, `columns: DataTableColumn<T>[]` with a stable identity, sortable + searchable).
  - UI kit: `Button`, `Field`, `Sheet`, `Icon`, `Spinner`; Tailwind v4 with class-based dark mode; use logical utilities
    (`ms-*`, `ps-*`, `text-start`, `border-s`) so RTL works, and wrap barcodes/numbers in `.ltr-isolate`.
- i18n: one JSON namespace per feature in `src/i18n/{he,en}/<feature>.json` (already registered in `resources.ts`).
  Hebrew is the type source: add every key to BOTH files (a test fails if the key sets differ).
- Navigation (`app/nav.ts`) has 10 items: the 9 of SPEC §14 plus `reference-data` (admin only; `features/reference-data/`,
  namespace `reference-data`). `reference-data-route.test.tsx` renders the real routes for an ADMIN and a COUNTER.
- The CSP (set in `app.ts`) allows scripts from `'self'` only (plus `'wasm-unsafe-eval'` for the barcode WASM) and
  `connect-src 'self'`. So: no inline `<script>` in `index.html` (the pre-paint theme script is `public/theme-boot.js`),
  and the browser never calls another host. Reference lookups MUST go through `/api/reference`; live sources are called by the server.

## 9. Deviations from ARCHITECTURE.md (and why)

1. **Prisma 7.10.1 pinned.** The npm `latest` tag of the `prisma` CLI is `8.0.0-rc.40`, a release candidate; `@prisma/client` latest is 7.10.1.
   Config lives in `apps/server/prisma.config.ts`; the client is generated into `apps/server/src/generated/prisma` (git-ignored, `postinstall` runs `prisma generate`).
2. **TypeScript 6.0.3**, not 7: typescript-eslint 8.74 supports `<6.1`. **better-sqlite3 12.x**, not 13: the Prisma adapter requires `^12.6` (13 would install a second native copy).
3. **bcrypt (native)** installs fine on Windows (prebuilt N-API), so `bcryptjs` was not needed. Cost 12 by default, 4 only in tests.
4. **Roles are `ADMIN` and `COUNTER`.** Every UI-created user is ADMIN; `COUNTER` exists so `requireAdmin`/403 is real and testable.
5. **Additive schema bits:** `AuditEvent.createdAt` index; FKs from `AuditEvent` to User/CountSession/Product (`RESTRICT`); `ProcessedOperation.createdAt` (+index) with `{scope,fingerprint,status,body}` stored in `responseJson`;
   unique `(countSessionId, primaryBarcode)` on Product. JSON columns are `String` (TEXT), not Prisma `Json`.
6. **Failed logins for unknown usernames are not audited** (`AuditEvent.userId` must reference a user). `LOGIN_FAILED` is written for existing users (wrong password, disabled account, with `reason`); the in-memory rate limiter bounds guessing. Unknown-username failures ARE written to the server log, one JSON line
   per failure (`event: "login_failed_unknown_user"` with the sanitized username, ip, deviceId and userAgent), so password spraying is visible.
7. **Revoking a login session is audited as `USER_UPDATE`** with `meta.revokedAuthSessionId`, because the frozen action list has no dedicated action.
8. **Session lifecycle:** creating a session makes it ACTIVE immediately (409 `ACTIVE_SESSION_EXISTS` if one is active). `reopen` and `archive` apply to COMPLETED sessions only.
9. **Default API port 3030** (3001 was taken by another app on the dev PC). `DATA_DIR` defaults to `~/StockCounter-data`; the dev `.env` uses `./data`.
10. **TanStack Table v9** (stable since Aug 2026), not v8: it is the maintained line; its API differs from most online examples.
11. **Dev server runs `node --watch-path=./src --watch-path=../../packages/shared/src --import tsx`.** `tsx watch` never started the server under `concurrently` (open stdin pipe) and plain `node --watch` restarted on SQLite file writes mid-request.
12. **`jsdom` is pinned 29.1.1** and also listed at the repo root so the hoisted Vitest can resolve it (v30+ needs Node ≥ 24.15).
13. **Idempotent replays return the stored first response**, which can be an older product snapshot; clients should refetch or rely on the socket for the current state. A replay needs the same user, scope, target and body; anything else is 409 `IDEMPOTENCY_CONFLICT`.
14. **Lint:** a config-protection hook in the dev environment blocks edits to `eslint.config.js`, so the `no-unsafe-*` relaxation for supertest `any` bodies is a file-level `eslint-disable` (with a reason) at the top of the server HTTP test files. If you can edit the config, move it to a `**/test/**` override and delete those headers.
15. **`requireAuth` slides `lastSeenAt` through `ctx.prisma` outside a transaction** (best effort, at most once a minute). It is the one write that does not follow rule 1; losing it is harmless.

## 10. Known gaps (not built in Wave 1)

- The extra HTTP listener that serves `/rootCA` and redirects to HTTPS (Wave D). The server already starts HTTPS when `TLS_CERT_FILE` + `TLS_KEY_FILE` exist.
- Everything behind the stubs: scanner and AI, Excel, backups/restore/maintenance mode (`ctx.state.maintenance` is wired in `app.ts`), settings UI, analytics, and the real pages of products/sessions/dashboard/activity/users.
- No Playwright e2e yet (Wave 3). Web tests cover the shared components, API client and i18n; the app shell was verified manually in the browser at phone width (Hebrew and English), plus desktop.
- Socket re-validation is a poll (`SOCKET_REVALIDATE_SECONDS`, 60): a login session that idles out can keep its socket for up to a minute.
- The reference-data feature is a contract only: `ctx.reference` is a stub that finds nothing, `POST /api/reference/sync` answers 501, the admin page is a placeholder and the tables are empty (section 12).
- Real HTTPS for phones (mkcert certificates, the `/rootCA` listener) is session D's. `npm run dev:https` is a development stand-in with a self-signed certificate.
- `npm audit` reports 6 high advisories in dev-only chains (Prisma CLI → `effect`, `socket.io-client` → `ws`); none ship in the runtime path of the browser bundle.
- Login-failure rate limiting (per username+IP, per IP) and the bcrypt queue are in memory (reset on restart, single process).

## 11. Wave 1 review round: what changed (read before building on Wave 1)

1. **Idempotency is bound to the request.** `runIdempotent` stores a fingerprint of scope + target + the validated body next to
   the key. The same key with another user, product, operation or body is `409 IDEMPOTENCY_CONFLICT` and is not applied
   (section 4). Pass `target` and `body` in every new mutation.
2. **Login hardening.** A per-IP failure limiter (`LOGIN_MAX_FAILURES_PER_IP`, default 30 per window) sits next to the
   per-username+IP one. At most `BCRYPT_CONCURRENCY` (default 4) bcrypt operations run at once and the rest queue; a full
   queue is `429 RATE_LIMITED`. Failures for unknown usernames are logged as JSON lines.
3. **Quantity ceilings.** `MAX_QUANTITY` = 1 000 000 enforced inside the atomic UPDATE, `unitsPerScan` 2..1000, session totals
   clamped to a safe integer (section 3).
4. **Pack contract.** With a pack barcode send `packs`, never `amount` (400 otherwise). `QuantityActionSheet` does.
5. **Sockets.** Origin must match the `Host` header (or `CORS_ORIGINS`); sessions are re-validated every 60 s and on
   `session:join`; websocket transport only (section 5).
6. **Sanitized activity broadcast.** `activity:new` has no `ip`, `deviceId`, `authSessionId` or `meta`.
7. **`PATCH /api/products/:id` requires `expectedVersion`** (409 `VERSION_CONFLICT` when stale). The web client sends it.
8. **`seed-dev` guard.** `npm run db:seed -- --dev`; it refuses without `--dev`, with `NODE_ENV=production`, or when TLS is configured.
9. **CSP and the theme script.** `connect-src 'self'` and no inline scripts; the pre-paint theme script moved to
   `apps/web/public/theme-boot.js` (the inline version was blocked by the production CSP; `csp-compat.test.ts` guards this).
10. **Dev on a phone.** `npm run dev:https` (self-signed) for the camera, the socket proxy keeps `Host`; see section 1.
11. **Read isolation (documentation only).** Reads outside a transaction can see uncommitted rows of an open one (section 4, rule 1).
12. **Owner amendments** are copied into `docs/ARCHITECTURE.md` ("Amendments", near the top): the Windows laptop is the host, and barcode reference data.
13. **Migration order test.** `database.test.ts` no longer demands that the integrity migration is the last one; it checks the
    order (init, then integrity) and that the triggers and the single-ACTIVE index still exist after ALL migrations.

## 12. Reference data contract (Wave 2 session E)

Wave 1 froze the contract; session E builds the implementation behind it. Do not rename what is listed here: the scanner
(A) and the inventory UI (B) depend on `ReferenceHit`, `normalizeGtin`, `isValidGtin` and `ctx.reference`.

- **Tables** (migration `20261207120000_reference_data`, CREATE only). `BarcodeReference`: `id`, `gtin` (normalized, 13 or 14
  digits), `source` (`PRICE_FILE | OPEN_FOOD_FACTS | BARCODE_OF_ISRAEL | GS1`), `nameHe?`, `nameEn?`, `brand?`, `manufacturer?`,
  `sizeText?`, `retailPriceAgorot?`, `chainName?`, `sourceUpdatedAt`, `importedAt`; `@@unique([gtin, source])`, `@@index([gtin])`.
  `ReferenceSource`: `id` (the source key), `enabled`, `lastSyncAt?`, `lastSyncStatus?` (`OK | ERROR | RUNNING`), `lastError?`,
  `itemCount`, `metaJson?`. **WizStore is never stored** (its terms allow a 24 h cache at most).
- **Shared** (`packages/shared/src/reference.ts`): `normalizeGtin(raw)` (digits only, spaces and hyphens stripped; EAN-8, UPC-A and
  EAN-13 become 13 digits; GTIN-14 with indicator 0 becomes its 13-digit form, otherwise stays 14; UPC-E is expanded when the
  8 digits are not a valid EAN-8; the GS1 check digit must be valid, so internal shop codes give `null`), `isValidGtin`,
  `expandUpcE`, `ReferenceHit` + `referenceHitSchema`, `STORED_REFERENCE_SOURCES`, `REFERENCE_HIT_SOURCES`,
  `REFERENCE_ATTRIBUTIONS`, `REFERENCE_SOURCE_ENABLED_KEYS`, the request schemas and the response types.
  `ReferenceHit = { gtin, source, name, brand?, sizeText?, retailPriceAgorot?, chainName?, attribution: { label, url? }, live }`.
- **Server** (`apps/server/src/modules/reference/`): `ReferenceLookup { lookupBarcode(gtin), searchByName(text, limit) }` on
  `AppContext.reference`; replace the stub in `server.ts` (and pass `createTestApp({ reference })` in tests) without changing
  the signatures. The router normalizes the `:gtin` parameter (400 when invalid), re-validates every hit with
  `referenceHitSchema` (extra fields are stripped, so a raw API response cannot leak), and serves `GET /lookup/:gtin`,
  `GET /search` (any logged-in user) and `GET /sources`, `GET /status`, `POST /sync` (admin). `POST /sync` answers `501 NOT_IMPLEMENTED` (new
  error code, web key `errors.NOT_IMPLEMENTED`) until E implements it. `AUDIT_ACTIONS` is frozen: ask the orchestrator if a sync needs an audit action.
- **Settings** (`packages/shared/src/settings.ts`, read with `getSettings`): `reference.priceFile.enabled` (true),
  `reference.openFoodFacts.enabled` (true), `reference.barcodeOfIsrael.enabled` (false until the site's terms were read),
  `reference.gs1.enabled` (false until the owner has access), `reference.barcodeOfIsraelLive.enabled` (true),
  `reference.wizstore.enabled` (false), `reference.wizstore.dailyBudget` (800; 0..1000, the free tier's daily limit).
- **Environment**: `WIZSTORE_API_KEY` (server only: sent in the `x-api-key` header of server-to-WizStore calls, reported to the UI
  only as `keyConfigured`, never returned by any API), `OLLAMA_URL`, `OLLAMA_MODEL`.
- **Web**: `features/reference-data/ReferenceDataPage.tsx` is a placeholder behind the admin-only route and nav entry; namespace `reference-data`.
- **Rules.** Hits are SUGGESTIONS the user confirms, never inventory facts, and `retailPriceAgorot` is a hint that must never
  prefill an inventory unit price. "Not found" is `[]`; a failing, offline or disabled live source is skipped, never a 5xx. Live
  sources run only after the local table missed, each with its own timeout and rate limit; WizStore also keeps a daily budget
  counter and a 24 h in-memory cache, nothing persisted. Show the `attribution` next to every hit (Open Food Facts and
  BarcodeOfIsrael data are ODbL). The browser never calls these hosts (CSP `connect-src 'self'`). Lookup order: section 2.
