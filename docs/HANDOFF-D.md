# Handoff: Wave 2 session D (Excel + Backups + Settings + Windows ops)

Branch `claude/wave2d-excel-ops-799cc3` (cut from `wave1-foundation`). Nothing was merged or pushed.
`npm run verify` is green: 322 tests: shared 25, server 235 in 18 files (Wave 1 had 176), web 62 (Wave 1 had 46); 75 of them are new.

Read this before merging. Section 3 is the list of things **you** (the orchestrator) must do at merge time.

## 1. What exists now

### Server

| Route | Who | What |
|---|---|---|
| `GET /api/excel/import/template?lang=he\|en` | admin | the import template (.xlsx): headers only on the data sheet, instructions + valid example barcodes on a second sheet |
| `POST /api/excel/import/preview` | admin | multipart `file` (.xlsx, 5 MB, 5,000 rows): parse, validate, store an `ImportBatch` (status PREVIEW, TTL 30 min) → `{ batch }` |
| `GET /api/excel/import/:id`, `/:id/rows?status&q&page&pageSize` | admin (the uploader) | the batch (counts, expiry, result) and its rows |
| `POST /api/excel/import/:id/commit` | admin (the uploader) | `{ clientOpId, defaultExistingAction, overrides }` → ONE transaction → `{ result }` |
| `DELETE /api/excel/import/:id` | admin (the uploader) | cancel a preview |
| `GET /api/excel/export?countSessionId&lang` | admin | the four-sheet workbook of any session (default: the ACTIVE one) |
| `GET /api/backup`, `/status`, `/:file/inspect` | admin | backups on disk + status; what a file holds and whether it can be restored |
| `POST /api/backup`, `/integrity-check`, `/restore` | admin | manual backup; live integrity check; restore `{ file, confirm: true }` |
| `GET /api/settings`, `PATCH /api/settings` | admin | all editable settings; `{ changes, wizstoreApiKey? }` |

Code: `apps/server/src/modules/{excel,backup,settings}/`. CLI: `apps/server/scripts/{backup,restore,db-check}.ts`
(`npm run backup`, `npm run restore -- <file>`, `npm run db:check`, also wired at the repo root).
Shared contracts: `packages/shared/src/{excel,backup}.ts`.

### Web

`apps/web/src/features/excel/` (import wizard with preview/filters/per-row choices/confirmation/result, export tab) and
`features/settings/` (backup status, schedule, list, restore dialog, general, AI with *Test connection*, reference
sources, write-only WizStore key). Strings: `i18n/{he,en}/{excel,settings}.json`.

### Windows ops

`scripts/`: `install-service.ps1`, `uninstall-service.ps1`, `setup-firewall.ps1` (all support `-WhatIf`, tested with
`-WhatIf` only), `run-server.ps1` (supervised launcher with logs), `check-host.ps1` (read only).
Docs: `docs/DEPLOY-windows.md`, `docs/BACKUP-RESTORE.md`, root `README.md` (the nine items of SPEC section 20).

## 2. Rules the code follows (and tests prove)

**Import** (`modules/excel/`)
- Header names are matched in English or Hebrew (case/space/quote tolerant, a title row above the table is skipped, other
  columns are ignored). Required: Barcode, Product Name, Unit Price, Quantity. Optional pair: Pack Barcode + Units per Pack.
- A zip-bomb guard reads the ZIP directory before ExcelJS inflates anything.
- Barcodes go through `normalizeGtin`: a wrong check digit, a wrong length or letters make the row **INVALID with a reason
  code** (the UI translates by code). **The stored `primaryBarcode` is the canonical GTIN (13 or 14 digits)**; session A's
  `barcodeVariants` finds it by its 8/12-digit forms. Shop-internal codes (not GTINs) are therefore refused. A numeric cell
  that lost a leading zero (7 or 11 digits) is repaired **with a visible warning**.
- Price: ₪ with at most 2 decimals → agorot (formula noise like 35.900000000000006 tolerated). Quantity: whole number,
  0..`MAX_QUANTITY`. Names ≤ 200 chars (never truncated silently).
- Rows are judged in file order; the first row owns a barcode. Same barcode again = `DUPLICATE_IN_FILE`; a barcode that is
  another row's pack barcode (or the reverse) = `BARCODE_CONFLICT_IN_FILE`.
- Against the ACTIVE session: a product with that barcode (matched through `normalizeGtin`, so `12345670` and
  `0000012345670` are the same) = `EXISTS`; a barcode that is a **pack link** of another product = `INVALID`
  (`BARCODE_IS_PACK_LINK`); a pack barcode that belongs to another product = `PACK_BARCODE_TAKEN`.
- Commit: `runIdempotent` (scope `excel.import.commit`, target = batch id) → one transaction. New products via `createMany`
  (source `IMPORT`, kind UNIT, version 0) + their `ProductBarcode` rows (own barcode ×1, pack barcode ×`unitsPerPack`).
  Events: ONE `EXCEL_IMPORT` summary + one `IMPORT_PRODUCT_CREATE` / `IMPORT_PRODUCT_UPDATE` per row, **all under one
  `operationId`, never `PRODUCT_CREATE`, never `QTY_*`** (so imports never inflate "units added" or "products created").
  The pack link is recorded inside the row event (`newValue.packLink`); there are no `PACK_LINK_ADD` rows.
- Existing rows: `SKIP` (default) / `UPDATE_NAME_PRICE` / `REPLACE_QUANTITY` / `ADD_QUANTITY`, in bulk (`defaultExistingAction`) and
  per row (`overrides` by spreadsheet row number). **Nothing is overwritten silently**: a product that changed after the
  preview (version differs) is NOT replaced or renamed; it is returned in `result.conflicts`
  (`CHANGED_SINCE_PREVIEW`). `ADD_QUANTITY` is an atomic add and always applies (up to `MAX_QUANTITY`). A row that became
  `EXISTS` meanwhile is not created twice (`EXISTS_NOW`).
- Clients get ONE `activity:new` (the summary) and ONE `session:status` (the web client refetches products and totals on it),
  not thousands of per-row messages. 3,000 rows commit in well under a second of database time.
- Tests: `test/excel-import.test.ts` (23), `test/excel-access.test.ts` (5: a worker gets 403 on every endpoint).

**Export** (`modules/excel/export-service.ts`, `user-metrics.ts`)
- Data is read through a **separate read-only SQLite connection in one read transaction** (a WAL snapshot): consistent,
  never blocks people who are counting, never sees another request's uncommitted rows.
- Written with ExcelJS's **streaming** writer (a 4,500-event activity log is tested; 500,000 is the cap, reported in the
  Summary sheet if hit). Sheets: Inventory, Activity Log (chronological), Summary, User Analytics. Hebrew names/headers and
  `rightToLeft` views when `lang=he` (default = the user's saved language). Dates are shown in the business time zone.
- Number format of money: `"₪"#,##0.00` (the ₪ as a quoted literal, valid in every spreadsheet program). Barcode cells are
  text. Header row bold, filled, frozen; autofilter over the data; column widths.
- Sheet 4 metrics are in `modules/excel/user-metrics.ts` and follow ARCHITECTURE "Analytics correctness" exactly (scans =
  BARCODE_SCAN; units added/removed = ± `qtyDelta` of QTY_*; corrections = QTY_CORRECTION; price changes = PRICE_CHANGE;
  products handled = distinct productId; total actions = all events of that user in the session). Hand-built fixtures check it.
- `EXCEL_EXPORT` is written before the file is sent. Export is admin-only; the service still leaves sheet 4 out for a non-admin actor (tested at service level).
- The export's Inventory sheet can be imported into the next session unchanged (tested in both languages).
- Tests: `test/excel-export.test.ts` (6).

**Backups** (`modules/backup/`)
- better-sqlite3's online backup API on a **read-only connection, in one step** (a many-step backup restarts whenever another
  connection writes, so a busy database could never finish). Written as `.partial`, converted to rollback-journal mode (one
  self-contained file, no `-wal`/`-shm` sidecars), `PRAGMA integrity_check`, then renamed to
  `DATA_DIR/backups/stock-YYYYMMDD-HHmmss.db`. `BackupRecord` + `BACKUP_CREATE` (when a user asked).
- The test writes continuously (4 writers) while 5 backups run and checks every copy: integrity ok, product quantity =
  10 + Σ `qtyDelta`, #events = #idempotency markers (no half-applied transaction).
- Scheduler (`scheduler.ts`, started by `createBackupRouter` outside tests): looks every minute; due when `now ≥ newest
  backup + backup.intervalHours`; retention (`retention.ts`, pure and unit-tested) after every backup; stale `.partial`
  files removed; live `integrity_check` every 6 h on a separate connection.
- Restore: see `docs/BACKUP-RESTORE.md` for the full sequence. Highlights: `ctx.state.maintenance` on (the middleware in
  `app.ts` exempts `/api/backup` and `/api/auth`); chosen file inspected (integrity, StockCounter tables, migrations; a
  **newer** app's file is refused); open transactions drained; `PRE_RESTORE` backup; the chosen file is staged and migrated
  *before* the live database is touched; `ctx.prisma.$disconnect()` → old `db/-wal/-shm` **moved aside** → staged file renamed
  in → `$connect()` → verify → rollback (files moved back) on any failure; `BACKUP_RESTORE` written into the restored DB
  (under the first admin, with `meta.requestedBy`, when the requester does not exist there); `BackupRecord`s rebuilt from
  the folder (the kind of each file, automatic/manual/pre-restore, comes from `DATA_DIR/backups/backup-index.json`, which
  lives outside the database so a restore cannot lose it); every socket dropped so clients refetch.
- Verified on Windows: the Prisma client reconnects after the swap; `rename` over an open SQLite file is retried (EPERM/EBUSY).
- Tests: `test/backup.test.ts` (18). The CLI was also run by hand against a real migrated database, including a backup
  from an "older app" (newest migration un-applied): the restore applied it to the staged copy.

**Settings** (`modules/settings/`)
- Effective value = stored → environment fallback (`ai.model` ← `OLLAMA_MODEL`, `ai.ollamaUrl` ← `OLLAMA_URL`) → default.
  PATCH is all-or-nothing (one invalid key rejects the request), writes only keys whose value changed, and ONE
  `SETTINGS_CHANGE` event with the old and new value of exactly those keys (`meta.keys`).
- **The WizStore key** is stored as `AppSetting` `secret.wizstoreApiKey`, never returned (the API says `configured` +
  `source: settings | environment`), masked as `••••••••` in the event, and the test greps every audit row and the audit API
  for the key. The Settings page value wins over `WIZSTORE_API_KEY`. **A backup contains it** (documented).
- Tests: `test/settings.test.ts` (7).

## 3. What the orchestrator must do at merge

1. **Dependencies.** I added `exceljs ^4.4.0`, `multer ^2.5.0` and `@types/multer ^2.3.0` to `apps/server/package.json`.
   Session A added the same multer lines, so they should merge cleanly; `package-lock.json` will conflict: resolve by
   taking either side and running `npm install`.
2. **npm scripts.** I added `backup`, `restore`, `db:check` to the root `package.json` and to `apps/server/package.json`,
   in the middle of the `scripts` block (A appends at the end).
3. **Settings keys (`packages/shared/src/settings.ts` is yours).** Add:
   - `'ai.ollamaUrl'`: `z.string().url()` (http/https), default = the `OLLAMA_URL` environment value (`http://127.0.0.1:11434`).
     Today it is defined in `packages/shared/src/backup.ts` as `EXTRA_SETTING_DEFINITIONS`; the merged table
     `EDITABLE_SETTING_DEFINITIONS` lets `settings.ts` win, so you can move it and delete it there without breaking anything.
   - nothing else: the other keys already exist. (The secret `secret.wizstoreApiKey` is deliberately **not** a normal
     setting: `getSettings()` never returns it.)
4. **Wire the two settings into their users** (otherwise the Settings page stores them but nothing reads them):
   - session A's `modules/ai/service.ts` uses `ctx.config.ollamaUrl`: use `getOllamaUrl(ctx.prisma, ctx.config)` from
     `modules/settings/service.ts` instead (it returns the stored `ai.ollamaUrl`, else the environment value). A already
     reads `ai.model` from the settings.
   - session E's WizStore client: use `getWizstoreApiKey(db, ctx.config)` (stored key first, else `WIZSTORE_API_KEY`) instead
     of `config.wizstoreApiKey`, and keep it server-side. E's note says its module takes `createReferenceModule({
     getWizstoreKey })`: pass `() => getWizstoreApiKey(ctx.prisma, ctx.config)`. My settings code reads only the keys it
     knows, so E's `reference.wizstore.usage` AppSetting row is ignored by the API and the page (checked: unknown keys
     are skipped in `loadSnapshot`).
5. **Analytics.** `modules/excel/user-metrics.ts` exports `queryUserMetrics(db, countSessionId): UserMetricsRow[]` (rows
   from the shared `UserMetricsRow` type, defined in `packages/shared/src/excel.ts`). Point it at session C's analytics
   service when that exists; `export-service.ts` calls only this function for sheet 4.
6. **The backup scheduler starts from `createBackupRouter(ctx)`** because `server.ts` is session A's. It is a no-op in tests
   (`nodeEnv === 'test'`). If you prefer an explicit start, call `startBackupScheduler(ctx)` (from
   `modules/backup/scheduler.ts`) in `server.ts` after `listen`, and `handle.stop()` on shutdown; the router already
   guards against a second start per context.
7. **Audit of scheduled backups.** `AuditEvent.userId` must reference a user, so an **automatic** backup (no actor) is not in
   the audit log; it is in `BackupRecord` (type "Automatic"), the Settings list and the server log. Same for the CLI
   (`npm run backup/restore`). If the owner wants them audited you need a system user: tell me and I add it.
8. **Admin / Worker (owner requirement).** `app.ts` mounts `/api/excel` for any logged-in user, so the router enforces
   `requireAdmin` itself, before multer reads an upload: a worker (role `COUNTER`) gets 403 `FORBIDDEN` on every Excel
   endpoint (`test/excel-access.test.ts`: all 10 calls, nothing created or audited, a demoted admin loses access at once).
   Settings and backup were already admin-only mounts. Two follow-ups are yours (files I do not own):
   (a) `app/nav.ts` still lists `excel` with `adminOnly: false` and `router.tsx` has `excel/*` outside `RequireAdmin`: move
   both so a worker does not even see the menu entry. My page already shows a worker the same "not allowed" screen and makes
   no Excel request. (b) `test/auth.test.ts` lists `/api/excel/ping` under "any user". I kept the `GET /ping` probe ABOVE
   the guard so that test stays green; if you move it to the admin-only list, also move the `/ping` route below
   `router.use(requireAdmin)` in `modules/excel/router.ts`.
9. **`.env.example`** mentions `setup-certs`/the Mac; I did not touch it (not mine). `README.md` section 2 documents the keys.

## 4. Deviations and judgment calls

- `run-server.ps1` runs `node apps\server\dist\server.js` (what `npm start` runs) instead of `npm start`, to avoid an extra
  npm process layer and so stopping the task stops the server. It is the same program.
- The money format is `"₪"#,##0.00` (quoted literal) rather than the bare `₪#,##0.00`: identical on screen, valid everywhere.
- Import stores **canonical GTINs**, so shop-internal / Code 128 codes cannot be imported (the task asked for GTIN validation).
- Imports do not write `PACK_LINK_ADD` events; the link is in the row event's `newValue.packLink`.
- Settings-API contracts live in `packages/shared/src/backup.ts` (the only shared files I own besides `excel.ts`).
- Export sheet 4 (user analytics) is built only for an ADMIN actor even inside the service (defence in depth; the route is
  admin-only anyway).
- The restore keeps going when the *pre-restore* backup itself fails (a damaged live database may not be back-up-able; the
  restore is what repairs it). The old files are then kept in `DATA_DIR/backups/replaced-<time>`.
- Backups are converted to rollback-journal mode (one file). The server's connection switches a restored file back to WAL.

## 5. Findings on this PC (`scripts\check-host.ps1`, nothing was changed)

- The Wi-Fi network is **Public**: Windows ignores Private-only firewall rules and blocks the phones until it is Private.
- Closing the lid on AC power is set to **Sleep** (visible only with `powercfg /qh`): the server would sleep with the lid
  closed. Sleep on AC is already "Never"; the plan is "Turbo".
- No scheduled task, no firewall rules yet (by design: I only tested with `-WhatIf`).

## 5b. Found in the browser pass (built app on :3333, real server, real restore)

- A restore signs the administrator out when their login was created AFTER the backup (their session is not in the restored
  data): the first request answers 401 and the app goes to the login page. The dialog now warns about it beforehand; nothing
  is lost. Signing in again shows the restored data.
- Wave 1 code (not mine): `app.ts` serves `index.html` with `res.sendFile(absolutePath)`, which Express refuses (404/500)
  when ANY folder of the path starts with a dot. It works on the owner's real path (`C:\Users\...\StockCounter`) but not
  inside `.claude\worktrees\...`; I ran the browser check with `WEB_DIST_DIR` pointing at a copy of the build. A
  `sendFile(..., { root })` would remove the limit.
- The dev seed's sample barcodes (e.g. `7290000000035`) have wrong check digits, so an Excel row using one is refused as
  invalid (correct behaviour for the importer; a product that was typed in by hand with such a code cannot be updated through import).

## 6. Known limits

- A zip bomb that lies about its sizes in the ZIP directory is not detected (the 5 MB upload cap bounds the damage).
- The export reads through a second SQLite connection, so it needs the database to be a file (it always is).
- The restore of a very large database blocks the event loop briefly while migrations run (`prisma migrate deploy` is a child
  process, but `spawnSync`); fine for this app's size.
- The preview keeps the parsed rows as JSON in `ImportBatch.rowsJson` (≤ 5,000 rows); expired previews are deleted by the next
  upload (there is no timer).
- The Excel page and Settings page were checked in a real browser at phone and desktop width (see the report).

## 7. Count notebook export (the owner's own Excel template) and the unit of measure

**What:** `GET /api/excel/export/template?countSessionId=` (admin only, audited as `EXCEL_EXPORT` with
`newValue.kind = COUNT_NOTEBOOK_TEMPLATE`, any session that is not in the trash, default = the active one) returns the count
written INTO the owner's template `apps/server/templates/stock-count-template.xlsx` (the owner's file, byte for byte; a test
pins its SHA-256). File name: `ספירת מלאי 2026 - <session name> - <YYYY-MM-DD>.xlsx`. The Excel page has two tabs, "Count book" (פנקס להדפסה, FIRST and the default; rightmost in RTL) and Import (second, `/excel?tab=import`): one session picker and ONE big button
"הורדת פנקס ספירה להדפסה". `/excel?tab=notebook&session=<id>` opens it on a session (the session page's "Printable count book" link);
`/excel?session=<id>` alone does the same. The old four-sheet export button and the import-template buttons were removed from the
UI by the owner's request (their server routes `GET /excel/export` and `GET /excel/import/template` still exist, unused by the web app).

**How (fidelity first):** `modules/excel/template-export.ts` never loads the template into ExcelJS. It edits the xlsx at XML level:
each further page is a clone of the template's sheet XML (+ the entries in `workbook.xml`, `workbook.xml.rels`,
`[Content_Types].xml`, `docProps/app.xml`); only data cells are replaced (inline strings, so `sharedStrings.xml`, `styles.xml`,
the theme, merges, widths, RTL, margins stay the template's own bytes). Differences per cloned sheet, besides the data: no
`tabSelected` (one selected tab) and a unique `xr:uid`. `test/template-export.test.ts` has the fidelity test.

**Filling rules (the owner's):** 35 product rows per sheet ("גיליון1", "גיליון2", ... each an exact template copy; 0 rows = the
blank template "1 מתוך 1"); A2 "...מס' דף N מתוך T"; column A numbered continuously across pages (page 2 starts at 36; **every**
row is numbered, also the unused ones of the last page, like a pre-printed notebook: page 1 is exactly the template);
B name, C unit, D quantity, E price in shekels (`unitPriceAgorot / 100`), F EMPTY (the CEO fills it), G `=F{r}*D{r}`, H the worker's
display name, I empty; G39 `=SUM(G4:G38)` on every page.
One row per worker per product (worker quantity = sum of the worker's `qtyDelta` of `QTY_*` and `IMPORT_PRODUCT_*` events; an
Excel import counts under the importing admin). Zero nets are dropped; products with quantity 0 are left out; a negative worker
net or nets that do not add up to the final quantity fall back to ONE row with the final quantity and all names joined
("a, b"); order = when each row was first counted.

**`Product.unitLabel`** (migration `20261209090000_product_unit_label`, ADD COLUMN only, nullable): the "יח מדידה" column. **Superseded Dec 2026 (unit of measure session):**
the quick choices are now 1/1, 1/6, 1/24 and a custom `1/__` (digits only, 1 to 999), stored as exactly `1/N`; new writes must match
`^1/[1-9][0-9]{0,2}# Handoff: Wave 2 session D (Excel + Backups + Settings + Windows ops)

Branch `claude/wave2d-excel-ops-799cc3` (cut from `wave1-foundation`). Nothing was merged or pushed.
`npm run verify` is green: 322 tests: shared 25, server 235 in 18 files (Wave 1 had 176), web 62 (Wave 1 had 46); 75 of them are new.

Read this before merging. Section 3 is the list of things **you** (the orchestrator) must do at merge time.

## 1. What exists now

### Server

| Route | Who | What |
|---|---|---|
| `GET /api/excel/import/template?lang=he\|en` | admin | the import template (.xlsx): headers only on the data sheet, instructions + valid example barcodes on a second sheet |
| `POST /api/excel/import/preview` | admin | multipart `file` (.xlsx, 5 MB, 5,000 rows): parse, validate, store an `ImportBatch` (status PREVIEW, TTL 30 min) → `{ batch }` |
| `GET /api/excel/import/:id`, `/:id/rows?status&q&page&pageSize` | admin (the uploader) | the batch (counts, expiry, result) and its rows |
| `POST /api/excel/import/:id/commit` | admin (the uploader) | `{ clientOpId, defaultExistingAction, overrides }` → ONE transaction → `{ result }` |
| `DELETE /api/excel/import/:id` | admin (the uploader) | cancel a preview |
| `GET /api/excel/export?countSessionId&lang` | admin | the four-sheet workbook of any session (default: the ACTIVE one) |
| `GET /api/backup`, `/status`, `/:file/inspect` | admin | backups on disk + status; what a file holds and whether it can be restored |
| `POST /api/backup`, `/integrity-check`, `/restore` | admin | manual backup; live integrity check; restore `{ file, confirm: true }` |
| `GET /api/settings`, `PATCH /api/settings` | admin | all editable settings; `{ changes, wizstoreApiKey? }` |

Code: `apps/server/src/modules/{excel,backup,settings}/`. CLI: `apps/server/scripts/{backup,restore,db-check}.ts`
(`npm run backup`, `npm run restore -- <file>`, `npm run db:check`, also wired at the repo root).
Shared contracts: `packages/shared/src/{excel,backup}.ts`.

### Web

`apps/web/src/features/excel/` (import wizard with preview/filters/per-row choices/confirmation/result, export tab) and
`features/settings/` (backup status, schedule, list, restore dialog, general, AI with *Test connection*, reference
sources, write-only WizStore key). Strings: `i18n/{he,en}/{excel,settings}.json`.

### Windows ops

`scripts/`: `install-service.ps1`, `uninstall-service.ps1`, `setup-firewall.ps1` (all support `-WhatIf`, tested with
`-WhatIf` only), `run-server.ps1` (supervised launcher with logs), `check-host.ps1` (read only).
Docs: `docs/DEPLOY-windows.md`, `docs/BACKUP-RESTORE.md`, root `README.md` (the nine items of SPEC section 20).

## 2. Rules the code follows (and tests prove)

**Import** (`modules/excel/`)
- Header names are matched in English or Hebrew (case/space/quote tolerant, a title row above the table is skipped, other
  columns are ignored). Required: Barcode, Product Name, Unit Price, Quantity. Optional pair: Pack Barcode + Units per Pack.
- A zip-bomb guard reads the ZIP directory before ExcelJS inflates anything.
- Barcodes go through `normalizeGtin`: a wrong check digit, a wrong length or letters make the row **INVALID with a reason
  code** (the UI translates by code). **The stored `primaryBarcode` is the canonical GTIN (13 or 14 digits)**; session A's
  `barcodeVariants` finds it by its 8/12-digit forms. Shop-internal codes (not GTINs) are therefore refused. A numeric cell
  that lost a leading zero (7 or 11 digits) is repaired **with a visible warning**.
- Price: ₪ with at most 2 decimals → agorot (formula noise like 35.900000000000006 tolerated). Quantity: whole number,
  0..`MAX_QUANTITY`. Names ≤ 200 chars (never truncated silently).
- Rows are judged in file order; the first row owns a barcode. Same barcode again = `DUPLICATE_IN_FILE`; a barcode that is
  another row's pack barcode (or the reverse) = `BARCODE_CONFLICT_IN_FILE`.
- Against the ACTIVE session: a product with that barcode (matched through `normalizeGtin`, so `12345670` and
  `0000012345670` are the same) = `EXISTS`; a barcode that is a **pack link** of another product = `INVALID`
  (`BARCODE_IS_PACK_LINK`); a pack barcode that belongs to another product = `PACK_BARCODE_TAKEN`.
- Commit: `runIdempotent` (scope `excel.import.commit`, target = batch id) → one transaction. New products via `createMany`
  (source `IMPORT`, kind UNIT, version 0) + their `ProductBarcode` rows (own barcode ×1, pack barcode ×`unitsPerPack`).
  Events: ONE `EXCEL_IMPORT` summary + one `IMPORT_PRODUCT_CREATE` / `IMPORT_PRODUCT_UPDATE` per row, **all under one
  `operationId`, never `PRODUCT_CREATE`, never `QTY_*`** (so imports never inflate "units added" or "products created").
  The pack link is recorded inside the row event (`newValue.packLink`); there are no `PACK_LINK_ADD` rows.
- Existing rows: `SKIP` (default) / `UPDATE_NAME_PRICE` / `REPLACE_QUANTITY` / `ADD_QUANTITY`, in bulk (`defaultExistingAction`) and
  per row (`overrides` by spreadsheet row number). **Nothing is overwritten silently**: a product that changed after the
  preview (version differs) is NOT replaced or renamed; it is returned in `result.conflicts`
  (`CHANGED_SINCE_PREVIEW`). `ADD_QUANTITY` is an atomic add and always applies (up to `MAX_QUANTITY`). A row that became
  `EXISTS` meanwhile is not created twice (`EXISTS_NOW`).
- Clients get ONE `activity:new` (the summary) and ONE `session:status` (the web client refetches products and totals on it),
  not thousands of per-row messages. 3,000 rows commit in well under a second of database time.
- Tests: `test/excel-import.test.ts` (23), `test/excel-access.test.ts` (5: a worker gets 403 on every endpoint).

**Export** (`modules/excel/export-service.ts`, `user-metrics.ts`)
- Data is read through a **separate read-only SQLite connection in one read transaction** (a WAL snapshot): consistent,
  never blocks people who are counting, never sees another request's uncommitted rows.
- Written with ExcelJS's **streaming** writer (a 4,500-event activity log is tested; 500,000 is the cap, reported in the
  Summary sheet if hit). Sheets: Inventory, Activity Log (chronological), Summary, User Analytics. Hebrew names/headers and
  `rightToLeft` views when `lang=he` (default = the user's saved language). Dates are shown in the business time zone.
- Number format of money: `"₪"#,##0.00` (the ₪ as a quoted literal, valid in every spreadsheet program). Barcode cells are
  text. Header row bold, filled, frozen; autofilter over the data; column widths.
- Sheet 4 metrics are in `modules/excel/user-metrics.ts` and follow ARCHITECTURE "Analytics correctness" exactly (scans =
  BARCODE_SCAN; units added/removed = ± `qtyDelta` of QTY_*; corrections = QTY_CORRECTION; price changes = PRICE_CHANGE;
  products handled = distinct productId; total actions = all events of that user in the session). Hand-built fixtures check it.
- `EXCEL_EXPORT` is written before the file is sent. Export is admin-only; the service still leaves sheet 4 out for a non-admin actor (tested at service level).
- The export's Inventory sheet can be imported into the next session unchanged (tested in both languages).
- Tests: `test/excel-export.test.ts` (6).

**Backups** (`modules/backup/`)
- better-sqlite3's online backup API on a **read-only connection, in one step** (a many-step backup restarts whenever another
  connection writes, so a busy database could never finish). Written as `.partial`, converted to rollback-journal mode (one
  self-contained file, no `-wal`/`-shm` sidecars), `PRAGMA integrity_check`, then renamed to
  `DATA_DIR/backups/stock-YYYYMMDD-HHmmss.db`. `BackupRecord` + `BACKUP_CREATE` (when a user asked).
- The test writes continuously (4 writers) while 5 backups run and checks every copy: integrity ok, product quantity =
  10 + Σ `qtyDelta`, #events = #idempotency markers (no half-applied transaction).
- Scheduler (`scheduler.ts`, started by `createBackupRouter` outside tests): looks every minute; due when `now ≥ newest
  backup + backup.intervalHours`; retention (`retention.ts`, pure and unit-tested) after every backup; stale `.partial`
  files removed; live `integrity_check` every 6 h on a separate connection.
- Restore: see `docs/BACKUP-RESTORE.md` for the full sequence. Highlights: `ctx.state.maintenance` on (the middleware in
  `app.ts` exempts `/api/backup` and `/api/auth`); chosen file inspected (integrity, StockCounter tables, migrations; a
  **newer** app's file is refused); open transactions drained; `PRE_RESTORE` backup; the chosen file is staged and migrated
  *before* the live database is touched; `ctx.prisma.$disconnect()` → old `db/-wal/-shm` **moved aside** → staged file renamed
  in → `$connect()` → verify → rollback (files moved back) on any failure; `BACKUP_RESTORE` written into the restored DB
  (under the first admin, with `meta.requestedBy`, when the requester does not exist there); `BackupRecord`s rebuilt from
  the folder (the kind of each file, automatic/manual/pre-restore, comes from `DATA_DIR/backups/backup-index.json`, which
  lives outside the database so a restore cannot lose it); every socket dropped so clients refetch.
- Verified on Windows: the Prisma client reconnects after the swap; `rename` over an open SQLite file is retried (EPERM/EBUSY).
- Tests: `test/backup.test.ts` (18). The CLI was also run by hand against a real migrated database, including a backup
  from an "older app" (newest migration un-applied): the restore applied it to the staged copy.

**Settings** (`modules/settings/`)
- Effective value = stored → environment fallback (`ai.model` ← `OLLAMA_MODEL`, `ai.ollamaUrl` ← `OLLAMA_URL`) → default.
  PATCH is all-or-nothing (one invalid key rejects the request), writes only keys whose value changed, and ONE
  `SETTINGS_CHANGE` event with the old and new value of exactly those keys (`meta.keys`).
- **The WizStore key** is stored as `AppSetting` `secret.wizstoreApiKey`, never returned (the API says `configured` +
  `source: settings | environment`), masked as `••••••••` in the event, and the test greps every audit row and the audit API
  for the key. The Settings page value wins over `WIZSTORE_API_KEY`. **A backup contains it** (documented).
- Tests: `test/settings.test.ts` (7).

## 3. What the orchestrator must do at merge

1. **Dependencies.** I added `exceljs ^4.4.0`, `multer ^2.5.0` and `@types/multer ^2.3.0` to `apps/server/package.json`.
   Session A added the same multer lines, so they should merge cleanly; `package-lock.json` will conflict: resolve by
   taking either side and running `npm install`.
2. **npm scripts.** I added `backup`, `restore`, `db:check` to the root `package.json` and to `apps/server/package.json`,
   in the middle of the `scripts` block (A appends at the end).
3. **Settings keys (`packages/shared/src/settings.ts` is yours).** Add:
   - `'ai.ollamaUrl'`: `z.string().url()` (http/https), default = the `OLLAMA_URL` environment value (`http://127.0.0.1:11434`).
     Today it is defined in `packages/shared/src/backup.ts` as `EXTRA_SETTING_DEFINITIONS`; the merged table
     `EDITABLE_SETTING_DEFINITIONS` lets `settings.ts` win, so you can move it and delete it there without breaking anything.
   - nothing else: the other keys already exist. (The secret `secret.wizstoreApiKey` is deliberately **not** a normal
     setting: `getSettings()` never returns it.)
4. **Wire the two settings into their users** (otherwise the Settings page stores them but nothing reads them):
   - session A's `modules/ai/service.ts` uses `ctx.config.ollamaUrl`: use `getOllamaUrl(ctx.prisma, ctx.config)` from
     `modules/settings/service.ts` instead (it returns the stored `ai.ollamaUrl`, else the environment value). A already
     reads `ai.model` from the settings.
   - session E's WizStore client: use `getWizstoreApiKey(db, ctx.config)` (stored key first, else `WIZSTORE_API_KEY`) instead
     of `config.wizstoreApiKey`, and keep it server-side. E's note says its module takes `createReferenceModule({
     getWizstoreKey })`: pass `() => getWizstoreApiKey(ctx.prisma, ctx.config)`. My settings code reads only the keys it
     knows, so E's `reference.wizstore.usage` AppSetting row is ignored by the API and the page (checked: unknown keys
     are skipped in `loadSnapshot`).
5. **Analytics.** `modules/excel/user-metrics.ts` exports `queryUserMetrics(db, countSessionId): UserMetricsRow[]` (rows
   from the shared `UserMetricsRow` type, defined in `packages/shared/src/excel.ts`). Point it at session C's analytics
   service when that exists; `export-service.ts` calls only this function for sheet 4.
6. **The backup scheduler starts from `createBackupRouter(ctx)`** because `server.ts` is session A's. It is a no-op in tests
   (`nodeEnv === 'test'`). If you prefer an explicit start, call `startBackupScheduler(ctx)` (from
   `modules/backup/scheduler.ts`) in `server.ts` after `listen`, and `handle.stop()` on shutdown; the router already
   guards against a second start per context.
7. **Audit of scheduled backups.** `AuditEvent.userId` must reference a user, so an **automatic** backup (no actor) is not in
   the audit log; it is in `BackupRecord` (type "Automatic"), the Settings list and the server log. Same for the CLI
   (`npm run backup/restore`). If the owner wants them audited you need a system user: tell me and I add it.
8. **Admin / Worker (owner requirement).** `app.ts` mounts `/api/excel` for any logged-in user, so the router enforces
   `requireAdmin` itself, before multer reads an upload: a worker (role `COUNTER`) gets 403 `FORBIDDEN` on every Excel
   endpoint (`test/excel-access.test.ts`: all 10 calls, nothing created or audited, a demoted admin loses access at once).
   Settings and backup were already admin-only mounts. Two follow-ups are yours (files I do not own):
   (a) `app/nav.ts` still lists `excel` with `adminOnly: false` and `router.tsx` has `excel/*` outside `RequireAdmin`: move
   both so a worker does not even see the menu entry. My page already shows a worker the same "not allowed" screen and makes
   no Excel request. (b) `test/auth.test.ts` lists `/api/excel/ping` under "any user". I kept the `GET /ping` probe ABOVE
   the guard so that test stays green; if you move it to the admin-only list, also move the `/ping` route below
   `router.use(requireAdmin)` in `modules/excel/router.ts`.
9. **`.env.example`** mentions `setup-certs`/the Mac; I did not touch it (not mine). `README.md` section 2 documents the keys.

## 4. Deviations and judgment calls

- `run-server.ps1` runs `node apps\server\dist\server.js` (what `npm start` runs) instead of `npm start`, to avoid an extra
  npm process layer and so stopping the task stops the server. It is the same program.
- The money format is `"₪"#,##0.00` (quoted literal) rather than the bare `₪#,##0.00`: identical on screen, valid everywhere.
- Import stores **canonical GTINs**, so shop-internal / Code 128 codes cannot be imported (the task asked for GTIN validation).
- Imports do not write `PACK_LINK_ADD` events; the link is in the row event's `newValue.packLink`.
- Settings-API contracts live in `packages/shared/src/backup.ts` (the only shared files I own besides `excel.ts`).
- Export sheet 4 (user analytics) is built only for an ADMIN actor even inside the service (defence in depth; the route is
  admin-only anyway).
- The restore keeps going when the *pre-restore* backup itself fails (a damaged live database may not be back-up-able; the
  restore is what repairs it). The old files are then kept in `DATA_DIR/backups/replaced-<time>`.
- Backups are converted to rollback-journal mode (one file). The server's connection switches a restored file back to WAL.

## 5. Findings on this PC (`scripts\check-host.ps1`, nothing was changed)

- The Wi-Fi network is **Public**: Windows ignores Private-only firewall rules and blocks the phones until it is Private.
- Closing the lid on AC power is set to **Sleep** (visible only with `powercfg /qh`): the server would sleep with the lid
  closed. Sleep on AC is already "Never"; the plan is "Turbo".
- No scheduled task, no firewall rules yet (by design: I only tested with `-WhatIf`).

## 5b. Found in the browser pass (built app on :3333, real server, real restore)

- A restore signs the administrator out when their login was created AFTER the backup (their session is not in the restored
  data): the first request answers 401 and the app goes to the login page. The dialog now warns about it beforehand; nothing
  is lost. Signing in again shows the restored data.
- Wave 1 code (not mine): `app.ts` serves `index.html` with `res.sendFile(absolutePath)`, which Express refuses (404/500)
  when ANY folder of the path starts with a dot. It works on the owner's real path (`C:\Users\...\StockCounter`) but not
  inside `.claude\worktrees\...`; I ran the browser check with `WEB_DIST_DIR` pointing at a copy of the build. A
  `sendFile(..., { root })` would remove the limit.
- The dev seed's sample barcodes (e.g. `7290000000035`) have wrong check digits, so an Excel row using one is refused as
  invalid (correct behaviour for the importer; a product that was typed in by hand with such a code cannot be updated through import).

## 6. Known limits

- A zip bomb that lies about its sizes in the ZIP directory is not detected (the 5 MB upload cap bounds the damage).
- The export reads through a second SQLite connection, so it needs the database to be a file (it always is).
- The restore of a very large database blocks the event loop briefly while migrations run (`prisma migrate deploy` is a child
  process, but `spawnSync`); fine for this app's size.
- The preview keeps the parsed rows as JSON in `ImportBatch.rowsJson` (≤ 5,000 rows); expired previews are deleted by the next
  upload (there is no timer).
- The Excel page and Settings page were checked in a real browser at phone and desktop width (see the report).

## 7. Count notebook export (the owner's own Excel template) and the unit of measure

**What:** `GET /api/excel/export/template?countSessionId=` (admin only, audited as `EXCEL_EXPORT` with
`newValue.kind = COUNT_NOTEBOOK_TEMPLATE`, any session that is not in the trash, default = the active one) returns the count
written INTO the owner's template `apps/server/templates/stock-count-template.xlsx` (the owner's file, byte for byte; a test
pins its SHA-256). File name: `ספירת מלאי 2026 - <session name> - <YYYY-MM-DD>.xlsx`. The Excel page's Export tab has the button
"פנקס ספירה להדפסה (תבנית)" below the four-sheet export (which is unchanged).

**How (fidelity first):** `modules/excel/template-export.ts` never loads the template into ExcelJS. It edits the xlsx at XML level:
each further page is a clone of the template's sheet XML (+ the entries in `workbook.xml`, `workbook.xml.rels`,
`[Content_Types].xml`, `docProps/app.xml`); only data cells are replaced (inline strings, so `sharedStrings.xml`, `styles.xml`,
the theme, merges, widths, RTL, margins stay the template's own bytes). Differences per cloned sheet, besides the data: no
`tabSelected` (one selected tab) and a unique `xr:uid`. `test/template-export.test.ts` has the fidelity test.

**Filling rules (the owner's):** 35 product rows per sheet ("גיליון1", "גיליון2", ... each an exact template copy; 0 rows = the
blank template "1 מתוך 1"); A2 "...מס' דף N מתוך T"; column A numbered continuously across pages (page 2 starts at 36; **every**
row is numbered, also the unused ones of the last page, like a pre-printed notebook: page 1 is exactly the template);
B name, C unit, D quantity, E price in shekels (`unitPriceAgorot / 100`), F EMPTY (the CEO fills it), G `=F{r}*D{r}`, H the worker's
display name, I empty; G39 `=SUM(G4:G38)` on every page.
One row per worker per product (worker quantity = sum of the worker's `qtyDelta` of `QTY_*` and `IMPORT_PRODUCT_*` events; an
Excel import counts under the importing admin). Zero nets are dropped; products with quantity 0 are left out; a negative worker
net or nets that do not add up to the final quantity fall back to ONE row with the final quantity and all names joined
("a, b"); order = when each row was first counted.

**`Product.unitLabel`** (migration `20261209090000_product_unit_label`, ADD COLUMN only, nullable): the "יח מדידה" column.  (shared `unitLabelSchema`), older stored values stay as they are and the editor must pick a new 1/N for such a
product. The text below describes the first version (Hebrew presets). Set on create (`unitLabel` in the create body)
or by `PATCH /api/products/:id` (`unitLabel`, audited as `PRODUCT_EDIT` with `prevValue`/`newValue` `{ unitLabel }`; no event or
version bump when unchanged). Workers may set it. UI: `components/UnitPicker.tsx` after the product name in the product form
(manual create, unknown-product flow) and in the product editor; the default (1/1) is only outlined as a
suggestion, the worker must tap one. The scanner's quantity panel asks ONCE for the unit of an existing product that has none, before
its first count (`data-testid="unit-gate"`). Session copies keep the unit; Excel imports create products with no unit (asked at the scanner).

### 7b. Scanner: no phone camera app, no AI, scanner-gun mode (owner's decisions)

- The photo-scan path is gone (no "Open camera"/"Next", no `<input type=file capture>`, no `scanFromPhoto`/`photoDecode`/`photo.ts`).
- **The AI is gone from the app**: no photo step in the unknown-barcode flow (now: this session → earlier sessions → reference data →
  live sources → typed name), `ai.enabled` defaults to **false**, no AI section in Settings, `scripts/run-server.ps1` no longer starts or
  watches Ollama (takes effect at the next reboot or task restart). The server module `modules/ai` stays, switched off, so
  nothing calls Ollama (the start-up warm-up returns "AI is switched off" without a request).
- **Scanner-gun mode** (`features/scanner/ScanField.tsx`, replaces `ManualEntry`): a large barcode field, always focused (first tap,
  toast, closed panel, tab switch), `inputMode="none"` (no soft keyboard; "Type manually" brings it back). Keys < 30 ms apart (3+
  fast gaps) = a scanner burst; it ends with Enter, Tab or 80 ms of silence. A wrong check digit = error beep + message, not used
  unless the same code comes twice. On the quantity panel **Enter = +1** ("Add" when a custom number is typed); an Enter right after
  other keys (< 100 ms) is a scanner suffix and never counts. Scans use method `MANUAL` (the server only knows CAMERA | MANUAL).
- Plain http: no live camera, no note; the Android Chrome set-up card and the scanner field.

### 7c. Live camera scanner on phones over HTTPS (one warning tap per phone)

- **Redirect** (`http/https-redirect.ts`, mounted early in `app.ts`): a PAGE (GET/HEAD) requested over plain HTTP from a non-loopback host is answered with a 302
  to `https://<same host>:<HTTPS_PORT><path>`. Not redirected: `/api/*`, `/socket.io`, `/help/*` (the first-time help must be readable BEFORE the warning), any
  path with a file extension (assets, `rootCA.crt`), loopback hosts, a Host header that is not a plain host/IP, and everything when HTTPS is not configured.
  Setting `network.redirectToHttps` (default **on**; Settings → General) switches it off without a restart. HSTS stays off.
- **`/api/health`** now also says `https: { port }` when HTTPS is configured, so the scanner page on plain HTTP can show the big "פתח סורק מצלמה" button.
- **The certificate follows the IP** (`certs/follow-ip.ts`, started from `server.ts`): at start and every 5 minutes the PC's LAN IPv4s (`certs/lan.ts`) are compared with the
  leaf certificate's SAN; a missing one re-issues the leaf from the existing CA (`ensureCertificates`, CA untouched) and `secure.setSecureContext` loads it into the
  running server. Only the pair in `<DATA_DIR>/certs` is ever re-issued. Log lines start with `[certs]`.
- **Scanner:** on a secure page the camera opens by itself (rear camera, torch where supported, 2.5 s duplicate cooldown, quantity panel after each read); the scanner-gun
  field and typing stay as extras. **Help screen:** public route `/help/https` (`features/help/HttpsHelpPage.tsx`, he/en, drawn illustrations), linked from the login
  page and the scanner page.
- **Needs a real phone to confirm:** the warning wording/taps on the owner's iPhone and Android; that `getUserMedia` is allowed on the accepted-but-untrusted certificate
  on iOS Safari; that the phone keeps the accepted certificate between visits; wss on iOS (falls back to long-polling by design, tested with the websocket disabled).
