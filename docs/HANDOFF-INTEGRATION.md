# Integration handoff (branch `claude/integration-e56308`)

The integration session merges the wave branches onto `wave2a-scanner` (session A) in this order and records here what it
had to decide. Read it after `docs/WAVE1-HANDOFF.md`, `docs/HANDOFF-A.md` and the `HANDOFF-<letter>.md` of the area you touch.

## Phase 1: B (inventory UI) and C (analytics, users, roles)

| Merge | Result |
|---|---|
| `claude/wave2b-inventory-573496` (B) | Clean: web only (products, sessions, dashboard, activity), no overlap with A. |
| `claude/wave2c-analytics-832278` (C) | Two conflicts, both dependency files (below). `app.ts`, `nav.ts`, `router.tsx`, the shared package and the i18n resources merged without a hunk to resolve. |

**Conflicts and how they were resolved**

- `apps/web/package.json`: A added `barcode-detector`, C added `echarts`. Both kept (alphabetical order).
- `package-lock.json`: A's side taken, then `npm install` regenerated it, so it now holds `barcode-detector`/`zxing-wasm` (A),
  `exceljs` (server, C) and `echarts` (web, C) together.
- `apps/server/src/app.ts` merged automatically and reads correctly: `/api/audit/mine` (any logged-in user) is mounted **before**
  the admin-only `/api/audit`, and `/api/excel` is behind `requireAdmin` (C's permission matrix). A's `/api/scan` and `/api/ai`
  mounts are untouched.
- `app/nav.ts` / `app/router.tsx`: `activity` and `excel` are now `adminOnly` and inside `RequireAdmin`, next to analytics,
  reference data, users and settings.

**Follow-ups applied**

1. **One socket, not two (B).** `apps/web/src/realtime/socket.ts` exports `subscribeActivity(onEvent, onReconnect?)`, fed by the
   existing `activity:new` handler (and by the `connect` handler after a drop). `features/activity/stream.ts` uses it
   and no longer calls `io()`: the app has exactly one Socket.IO connection (the one `RealtimeProvider` opens while logged in).
   A listener that throws does not stop the others or the cache invalidation. Tests: `test/realtime-activity.test.ts`; the
   activity, dashboard and worker tests now mount `RealtimeProvider` through `renderLive` (`test/helpers/harness.tsx`) and the
   activity test asserts that only one socket exists.
2. **`Sheet` keeps focus (B, C).** `components/ui/Sheet.tsx` reads `onClose` through a ref and its effect depends on `open`
   only, so a parent that re-renders with a new callback no longer pulls focus out of the input being typed in. It moves focus
   into the panel once when it opens and gives it back when it closes. Regression test `test/sheet.test.tsx` (it fails on the old Sheet).
   The `useStableCallback` workarounds in B's and C's sheets stay (harmless).
3. **`GET /api/audit/mine` works end to end (C).** B's dashboard call (`?limit=20`) is served by C's route.
   `apps/server/test/audit-mine-dashboard.test.ts` drives it with a real scan and count through the API and checks the row field for
   field against the `activity:new` broadcast and against the `ActivityEventDto` key list; B's `MyActionsResponse` is now the shared
   `MyActivityResponse` type, so a drift fails the typecheck.

4. **A stale test of C's (found by the first full run).** `roles-routes.test.tsx` expected the scanner route to show the heading
   "Barcode Scanner", which was true of Wave 1's placeholder. Session A's real page shows that title screen-reader-only and only once an
   inventory session is ACTIVE; with none (what the test's API stub answers) its h1 is "No active count". The test now expects that
   heading for `/scanner`. No product code changed for this.

**Not done on purpose**: `app.ts` still serves `index.html` with `res.sendFile(absolutePath)`, which fails when the path holds a
dot-folder (`.claude\worktrees\...`); a normal install path is fine. For checks inside a worktree set `WEB_DIST_DIR`.

## Phase 2: A's phone-access commit, D (Excel, backups, settings, Windows ops) and E (reference data)

| Merge | Result |
|---|---|
| `wave2a-scanner` (`478af52`: plain-HTTP phone port, photo barcode scan, AI scoring + warm-up) | Clean. The one file both sides touched, `apps/web/src/realtime/socket.ts` (A: default transports; Phase 1: `subscribeActivity`), merged without a hunk. |
| `claude/wave2d-excel-ops-799cc3` (`5011810`) | `apps/server/package.json` (`exceljs` pinned as before, `node-forge` from A kept) and `package-lock.json` (A's side, regenerated with `npm install`). |
| `claude/wave2e-reference-ca6262` (`079dfef`) | `package.json` and `apps/server/package.json` (A's `certs` / `ai:benchmark` / `test:e2e` scripts and E's three `reference:*` scripts both kept) and `apps/server/src/server.ts` (below). |

**`server.ts`** keeps A's block (PORT 3030, the plain-HTTP phone port 80 then 8000, optional HTTPS 8443, opt-in 8080 helper, AI warm-up,
shutdown) and takes E's changes: the stub is replaced by `createReferenceModule`, `reference.start()` runs after the listeners are up and
`reference.stop()` is first in the shutdown. The WizStore key is passed as `getWizstoreKey: () => getWizstoreApiKey(prisma, config)`: the key saved
on the Settings page (session D) wins, else `WIZSTORE_API_KEY`; it is read on every call and never stored by the reference module.

**Integration items**

1. **Sheet 4 of the Excel export = the Analytics page.** `modules/excel/user-metrics.ts` now calls session C's `getUserComparisonRows` for the
   one inventory session (no second implementation of any metric). One definition changed on the sheet: "Total actions" is C's count of distinct
   operations (an Excel import of 500 rows is one action), not D's count of audit rows. Users without an event in the session have no row (the
   Analytics table lists them with zeros). `test/excel-analytics-parity.test.ts` builds multi-row operations, a repeated action inside one operation,
   an import and events of another session, then compares the downloaded sheet with `GET /api/analytics/users?countSessionId=` and with hand-computed values.
2. **Excel is admin-only.** `app.ts` mounts `/api/excel` behind `requireAdmin` (C), D's router also guards itself, the nav and router hide it from
   Workers. D's test of the `/ping` probe now expects 403 for a Worker. Live check: a Worker gets 403 on every Excel route.
3. **WizStore key and Ollama URL from the Settings page.** The key: above. The AI service (`modules/ai/service.ts`) builds its Ollama client from the
   `ai.ollamaUrl` the owner saved (else `OLLAMA_URL`) on every call; tests can still inject a client. `test/integration-wiring.test.ts` proves both,
   and that the Settings page and `getSettings` ignore `AppSetting` rows that are not settings (E's `reference.wizstore.usage` counter, junk, a broken value).
4. **BarcodeOfIsrael export is ON by default** (`reference.barcodeOfIsrael.enabled`; free ODbL export, E read the terms). `reference.test.ts`,
   `reference-sync.test.ts` and the shared default test follow; the sync tests that used it as their "switched-off source" switch it off explicitly.
5. **Two sessions declared the same constants.** `XLSX_MIME` and `EXCEL_CURRENCY_FORMAT` were exported by both `analytics.ts` (C) and `excel.ts` (D), which
   made `export *` in `packages/shared/src/index.ts` ambiguous (TS2308). They are defined once in `analytics.ts`; `excel.ts` re-exports them.
6. **A's "no photo is stored" test vs E's search index.** `ai-no-image.test.ts` scans every table for a `BLOB` column. E's FTS5 index keeps its pages
   in SQLite-internal shadow tables (`BarcodeReferenceFts_data.block BLOB`). Those tables (name prefix `BarcodeReferenceFts`) are now excluded; every other
   table is still checked. They hold search-index data of product names.
7. **Plain HTTP audit.** B, C, D and E's web code was searched for secure-context-only browser APIs (`crypto.randomUUID`, `navigator.clipboard`,
   `crypto.subtle`, `navigator.share`, service workers, Notifications): none outside A's guarded code.

## The live preview (what is running, and how to run it again)

| | |
|---|---|
| Address for phones | **`http://192.168.1.210`** (port 80; web, API and Socket.IO). Optional HTTPS `https://192.168.1.210:8443` with the SAME local CA as before (fingerprint `A1:BA:0A:2F:...:FD:B9`; copied read-only from `data\certs` of the main folder, the leaf is new and covers 192.168.1.210). Port 8080 (CA page) is OFF. |
| Data | `C:\Users\Ma7mud\StockCounter-data` (`stockcounter.db`, `certs\`, `logs\`, `backups\`, `env-backups\`). `web\` is a leftover copy of the first deployment's web build (unused since the `sendFile` fix; safe to delete). |
| Config | the `.env` of the **main folder** (git-ignored): `DATA_DIR`, `TLS_*`, `HTTPS_PORT`, `OLLAMA_*`. `NODE_ENV` is NOT in it (the dev seed refuses production); the launcher sets it. The previous dev `.env` of the main folder is saved in `StockCounter-data\env-backups\`. |
| Run | **from the main folder** (`C:\Users\Ma7mud\Desktop\claude\StockCounter`, branch `main`): `scripts\run-server.ps1` (supervised: restarts the server when it exits, logs to `DATA_DIR\logs\server-YYYYMMDD.log`). Started by hand for now (PID in `DATA_DIR\live-server-supervisor.pid`); the auto-start task is registered by the owner's one Administrator command (`scripts\finish-setup-admin.ps1`, see `docs/DEPLOY-windows.md` section 0, which also has restart / update / roll back). Nothing depends on the integration worktree any more. |
| Dev login | username `admin`, password in `apps/server/scripts/seed-dev.ts` (the `DEV_ADMIN` constant, line 18). Dev only: change or remove it before real use (Users page). |
| Data seeded | the dev seed: "Sample inventory" (ACTIVE, 5 products), then `npm run reference:sync` (price files, BarcodeOfIsrael export, Open Food Facts) |

**Reference data in the live database** (`npm run reference:sync`; all three sources status OK; the nightly job keeps them fresh):

| Source | Rows | Notes |
|---|---|---|
| Price files (Shufersal online catalogue, Carrefour) | 22,669 | 12 s |
| BarcodeOfIsrael community export | 343 | 1 s |
| Open Food Facts (Israeli products, streamed 1.56 GB) | 11,202 | about 6.5 min here |
| **All sources** | **34,214 rows / 29,880 distinct barcodes** (4,080 in two or more sources) | WizStore: not configured (needs the owner's key); GS1: adapter slot |

Scan `7290000066318` gives three hits (price file "במבה קלאסי 80 גרם", Open Food Facts, BarcodeOfIsrael); `7290002881247` gives the price file ("אננס פרוס 820 גרם")
and Open Food Facts ("Ananas Slices").

**Gotcha seen during the first deployment.** Starting the server while `npm run reference:sync` is still running on the same database makes the server's
start-up recovery mark that sync `ERROR: Interrupted: the server stopped during the sync` (E's handoff section 5, "crash recovery"). The CLI process
keeps importing and, when it finishes, writes the real result (`OK`, the true count), so the status is wrong only until it ends. Next time: finish the
first sync before starting the server, or start the big import from the Reference data page (a server-side sync).

**Who used the live app while it was being deployed.** The audit log shows the owner's phone (192.168.1.236) logging in as `admin`, scanning, creating a
product from a scan ("אננס פרוס 820 גרם", 7290002881247, 8 units), then completing and archiving the "Sample inventory" session and creating a user. That is
why the live database now has an ARCHIVED sample session and a fresh ACTIVE session named "ספירת מלאי" (created by this session, empty). An ARCHIVED session cannot be
reopened; "new session based on this one" copies its products with quantities reset to 0. No check of this session ran a session lifecycle operation on the live
database (the end-to-end suite uses its own data folder under `apps/server/test/.tmp/e2e`, its own port and TLS off).

The seed refuses to run while TLS is configured, so the order on a fresh folder is: `db:migrate`, `db:seed -- --dev` (with `TLS_CERT_FILE` pointing at a
missing file for that one command), then `npm run certs`.

## Scanner quantity panel (owner request, after the cutover)

The moment a scan resolves to a product (live camera, photo or typed), `ScannerPage` opens `QuantityActionSheet` in its new opt-in **`quick`** mode
(`apps/web/src/components/QuantityActionSheet.tsx`; the product pages keep the classic menu):

- the product name, barcode, current quantity, unit price; a **huge "+1"** (one tap = `ADD amount 1`); for a linked pack barcode **"+1 מארז (N יח׳)"** which sends
  `packs: 1` + `barcodeUsed` (the pack contract: never `amount` with a pack barcode);
- a **custom number** (`inputmode="numeric"`, big −/+ steppers) and a big **Add** (disabled until there is a number >= 1). On a pack barcode it counts packs and
  previews "N packs = M units, total after adding: T"; otherwise it previews the new total;
- **Set counted quantity** and **Correct (with reason)** under "More options" (their 409 / reason handling is unchanged; Back returns to the panel).
- Nothing is ever added without a tap. Same `clientOpId`, same endpoint, same audit events (`QTY_ADD`, `unitsPerScan` on pack adds).
- **Unknown barcode -> create (from a reference/AI suggestion or by hand) goes straight into the same panel**; the create form never had a quantity field, so the
  quantity is asked once.
- After an add the success message is a big check banner "+N · name · total M" that clears itself after 3.5 s; live mode resumes the camera (the 2.5 s cooldown is
  unchanged), photo mode shows the big "Next" button.

Tests: `scanner.test.tsx` (panel opens by itself and sends nothing until a tap; +1 -> `ADD amount 1` with a `clientOpId`; pack -> `packs 1`; custom number and its
preview; pack custom number; More options; new product -> panel), the e2e specs follow the new labels. Verified on a scratch copy of the live data (never on the live
database): photo of `7290000066318` -> suggestions -> create -> the panel opened by itself -> +1 (total 1) -> custom 5 (total 6) -> a 6-pack link: "+1 מארז (6 יח׳)"
(total 12) -> custom 2 packs (total 24); the audit rows are normal `QTY_ADD` events (delta 1, 5, 6, 12).

## Session trash and "Restart server" (owner request)

**Delete = move to the trash** (migration `20261208090000_session_soft_delete`: `CountSession.deletedAt` / `deletedById`, ADD COLUMN only).
Nothing is removed; audit rows are never touched.

- `POST /api/count-sessions/:id/delete` and `/restore` (admin, `clientOpId`, `session:status`, `SESSION_DELETE` / `SESSION_RESTORE`).
  An ACTIVE session is 409. `GET /api/count-sessions?deleted=1` (admin) lists the trash.
- A deleted session is hidden from lists, detail (404), the active lookup, cloning, the transitions, its products, scan history
  suggestions, the Excel export, `GET /api/audit/mine`, and analytics unless `includeDeleted=true` (events with no session stay).
  `GET /api/audit` still shows everything; `hideDeletedSessions=true` is what the dashboard's "Your activity today" sends.
- **A new query over `CountSession`, `Product` or `AuditEvent` must filter the trash** (`deletedAt: null`, or `OUTSIDE_THE_TRASH`
  in `modules/audit/service.ts`).
- A delete sends no `activity:new` (live dashboards would show a line of a session they no longer have). There is no
  "include deleted" switch in the Analytics screens; the API parameter exists.

**Restart server.** `GET` / `POST /api/settings/restart` (admin; body `{ confirm: true }`): audit `SERVER_RESTART`, answer 202,
then the graceful shutdown (`http/shutdown.ts`, the same one SIGINT / SIGTERM use) and exit 0. Refused with 409 unless
`STOCKCOUNTER_SUPERVISED=1`, which `scripts/run-server.ps1` now sets. How to switch it on and deploy with it:
`docs/DEPLOY-windows.md` section 0.

## Open issues and follow-ups

1. **FIXED in the final round: `app.ts` could not serve the built app from a path with a dot-folder** (now `sendFile('index.html', { root })`, test `web-dist-dotfolder.test.ts`; `npm run test:e2e` passes 9/9 from the main folder). Originally reported by
   B, C, D and E. The live preview avoids it with a copy in `DATA_DIR\web`, but it also means `npm run test:e2e` (A's 9 Playwright tests, own server on :3131) cannot
   pass from a worktree under `.claude\worktrees`: the page 404s. One line fixes both: `res.sendFile('index.html', { root: webDist })` (with a test that serves a
   build from a dot-folder). Not changed here because it needs a rebuild and a restart of the live server. Run `npm run test:e2e` once from the main folder after the merge.
2. **Not tested on a real phone** (this session had no phone): the camera app opening from "Open camera" on iPhone Safari and Android Chrome, real photos (HEIC/EXIF,
   focus, glare), the Android flag steps and relaunch, the live camera, torch, vibration, the router/firewall path from a phone. The owner's phone did log in, scan, create
   a product from a reference suggestion, count, complete/archive a session and create a user over `http://192.168.1.210` (audit log), so the main path works on a phone.
   Verified here instead: the same page in a browser (a generated 12 MP EAN-13 JPEG through the photo path to the "הצעות מהמאגר" sheet; the Android card, with the origin it
   shows being `location.origin`, so `http://192.168.1.210` on the phone).
3. **Dev login**: the dev admin's password is in `apps/server/scripts/seed-dev.ts`. Change it (Users page) before anyone else uses the app.
4. **Windows firewall / network profile**: D's check found the Wi-Fi marked *Public* and lid-close = sleep. This PC accepts the phone today (Node already has an inbound rule), but
   `scripts\setup-firewall.ps1` and the power settings in `docs/DEPLOY-windows.md` are still the owner's to run.
5. **No WizStore key** (paste it on the Settings page, it wins over the environment), **no Cerberus chains** (Rami Levy etc.: not built, see HANDOFF-E section 3), GS1 is a slot.
6. **AI** is `qwen2.5vl:3b` and weak on Hebrew (docs/AI-MODELS.md); the reference table improves its names (match >= 0.72).
7. **Not auto-started at boot yet: waiting on the owner's one Administrator command** (`scripts\finish-setup-admin.ps1`: Wi-Fi to Private, firewall 80/8443, Node rules to Private, boot task, AC power lid/sleep). The permission check denied this session registering the task and changing the power settings, so neither is done. The live server runs under `scripts\run-server.ps1` started by hand; after a reboot, run it again or install the scheduled task
   (`scripts\install-service.ps1`, see docs/DEPLOY-windows.md).

## Tests

`npm run verify` (typecheck, lint, all unit and integration tests), after each phase:

| Phase | shared | server | web | Total |
|---|---|---|---|---|
| A alone (`wave2a-scanner`) | 34 | 239 | 80 | 353 |
| 1: + B + C + the follow-ups above | 34 | 286 | 229 | 549 |
| 2: + A's phone-access commit + D + E + the integration items | 34 | 481 | 276 | 791 |
| 3: + the `sendFile` dot-folder fix | 34 | 483 | 276 | 793 (plus 9 Playwright e2e tests, all passing from the main folder) |
| 4: + the scanner quantity panel | 34 | 483 | 282 | 799 (plus 9 Playwright e2e tests, all passing) |
| 5: + session trash and Restart server | 34 | 498 | 292 | **824** (Playwright e2e not re-run) |

Phase 1 added 10 tests of its own: 5 for `subscribeActivity`, 3 for `Sheet`, 2 in `audit-mine-dashboard.test.ts` (the rest of the growth is B's and C's own suites).
