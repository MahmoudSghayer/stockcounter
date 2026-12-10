<!-- Source of truth for all build sessions. The full original requirements are in docs/SPEC.md. Do not change contracts here without the orchestrator. -->
# Stock Counter — Architecture & Build Contracts

## Amendments
These owner decisions came after the original plan below. **Where an amendment conflicts with text further down (the Mac as host, `setup-certs.sh`, `DEPLOY-macOS.md`, launchd, the Mac benchmark steps, session counts), the amendment wins.** The reference-data contract (schema, shared types, lookup interface) was frozen in Wave 1; see `docs/WAVE1-HANDOFF.md`.

### Amendment (2026-12-06): Windows laptop is the host
The owner switched the production host. **This Windows 11 PC is both the dev machine and the server** (i7, 16 GB RAM, RTX 3060 Laptop 6 GB). **The Mac is dropped**: deployment scripts and docs target Windows only, though the code stays cross-platform. These amendments override the Mac-specific items below.
- **Wave D (ops)**:
  - Run as a Windows background service (a Windows service wrapper or Task Scheduler at boot, with auto-restart).
  - `scripts/setup-certs.ps1`: mkcert via winget, a cert for the PC's LAN IP + hostname + localhost.
  - `scripts/setup-firewall.ps1`: inbound rules for 8443/8080, Private profile only.
  - Power guidance: never sleep when plugged in, lid closed = do nothing, network profile = Private.
  - `docs/DEPLOY-windows.md` replaces `DEPLOY-macOS.md`. Drop the launchd plist and `setup-certs.sh`.
- **Wave A (AI)**:
  - The model must fit 6 GB VRAM. Default `qwen2.5vl:3b`.
  - Benchmark candidates: qwen2.5vl:3b, gemma3:4b, small qwen3-vl variants if available, plus qwen2.5vl:7b to measure the partial-offload slowdown.
  - Use `keep_alive` to keep the model warm, and a timeout of about 60 s.
  - `OLLAMA_URL` stays configurable, so a stronger AI machine can be added later.
- **Wave 4**: install Ollama and run the benchmark on this PC (it is now production).
- `DATA_DIR` defaults to `%USERPROFILE%\StockCounter-data` (via `os.homedir()`).

### Amendment (2026-12-07): barcode reference data
- **A local `BarcodeReference` table is approved by the owner.** It is separate from inventory: counted products still live only in their CountSession.
  - Fields: barcode (normalized GTIN), nameHe, nameEn?, brand/manufacturer, size/unit, retailPriceAgorot?, source, sourceUpdatedAt.
  - A `ReferenceSource` table tracks each source's sync status.
  - Both tables, with the shared types and the lookup interface, are in place from Wave 1 (the schema is frozen; session E implements the importers).
- **Sources:**
  1. Israeli price-transparency files from chains with 3+ stores (PriceFull XML, gzip/zip, UTF-8/UTF-16). ItemCode must be normalized to a GTIN, with checksum validation.
  2. The Open Food Facts dump, filtered to Israeli and relevant products. ODbL: attribution must be shown in the app.
  3. A GS1 Israel adapter slot, disabled until the owner gets access.
  4. **BarcodeOfIsrael** (free, no key):
     - The community-layer export `/api/export?layer=community` (ODbL) is downloaded into the reference table.
     - The live per-barcode API `GET https://barcodeofisrael.co.il/api/v1/barcode/{gtin}` returns name, brand, category and source (no price or size). Status codes: 200, 400, 404, 403 = commercial-only, 503.
     - Its data is mostly an Open Food Facts mirror, so dedupe by barcode.
     - Self-imposed limit of 1 req/s and a 5 s timeout.
     - Session E reads the site's "sources and rights" page before turning on the export.
  5. **WizStore** (free Developer tier; the owner registers for a personal key; no payment):
     - `GET https://wizstore.co.il/api/v1/products/{gtin}`, with the key in the `x-api-key` header, **server-side only** (from `.env` / Settings, never sent to the browser).
     - Limits are 60/min and 1,000/day. The app enforces a daily budget counter.
     - Terms: non-commercial use; **results may be cached for at most 24 h** and must not be stored in the permanent reference table or compiled into a dataset; show the attribution "מקור: WizStore" with a link.
     - **Use only the documented API. Never scrape `/p/` or `/search`** (the terms forbid it).
     - Once a user confirms a name and price for an inventory product, that is the owner's own data and is stored normally.
  - Live lookups (BarcodeOfIsrael API → WizStore API) run only when online, after the local table misses and before Ollama.
- **Sync** runs on demand ("Update reference data") and nightly when online. Offline lookups use the local table.
- **Unknown-barcode lookup order:** current session → past sessions → local reference table → live BarcodeOfIsrael API → live WizStore API (only if a key is set) → Ollama photo recognition → manual.
  - Ollama is the fallback when the barcode isn't in the data: the user photographs the product.
  - The AI's suggested name is also fuzzy-matched against the reference table to enrich brand and size.
- **Retail prices are only ever a hint** (e.g. "Shufersal retail ₪12.90"). The unit-price field is never prefilled.
- **No AI in Excel import or export** (the owner clarified this).
- **Data expansion (2026-12-09), see `docs/HANDOFF-DATA.md`:** the catalogue lives in its own SQLite file `stockcounter-reference.db` (not backed up, rebuilt by "Update all"), with two search indexes (everyday sources and the world catalogues). More sources: 21 price-file chain groups, the four Open Facts catalogues worldwide (food, products, beauty, pet food), `LOCAL` (products the team creates teach the table) and UPCitemdb as a live-only fallback (nothing stored). The scheduler catches up a few minutes after a start for the small sources; the 1.5 GB food dump keeps to its 03:30 slot.
- **New Wave 2 session E, "Reference data":** importers, normalization, sync job, a lookup service used by scan session A, an admin "Reference data" page in Settings (sources, last sync, item counts, update button), the ODbL attribution, and tests. Session A calls E's lookup service through an interface frozen before Wave 2 starts (`ReferenceLookup`, section "Reference data contract" in `docs/WAVE1-HANDOFF.md`).

## Context
`C:\Users\Ma7mud\Desktop\claude\StockCounter` is empty and not a git repo. Build the full local inventory-counting system from the pasted spec, plus **multi-pack support** (e.g. beer 6-packs).
Development happens on this Windows 11 PC (Node 24, git, gh; no Ollama or mkcert; 16 GB RAM; RTX 3060 6 GB). Production runs on a MacBook Pro M4 (48 GB) on the LAN.
I (Opus) orchestrate and review. **Sonnet sessions and subagents write the code.**

## Decisions from your answers
| Topic | Decision |
|---|---|
| Packs | **Product types were removed (owner decision, Dec 2026).** Every new product is a plain product (name, unit price, unit of measure "1/N"). Pack barcodes that were linked earlier still resolve on scan and add N units (the pack contract stays on the server); the UI no longer creates or manages them. |
| AI during dev | Ollama with a small vision model on this PC. A benchmark script picks the production model on the Mac. |
| History | An unknown barcode first gets a suggestion from past sessions, before AI runs. A new session can be cloned from an earlier one (quantities reset to 0). Data stays per session. |
| Build mode | `git init`. One foundation session, then 4 parallel Sonnet sessions in worktrees. I review and merge. |
| HTTPS | mkcert local CA. Each phone installs the root certificate once. |
| Language | Hebrew RTL by default, English toggle, saved per user. |

## Stack
Use the current major versions; sessions check the docs at build time.
- **Web:** React 19 + TS + Vite + Tailwind v4 + React Router + TanStack Query/Table + react-i18next + Apache ECharts
- **Server:** Express 5 + TS + Socket.IO + zod + helmet + express-rate-limit
- **Data:** SQLite (WAL) + Prisma (better-sqlite3 driver adapter) + bcrypt + ExcelJS
- **Scanning:** `barcode-detector` ponyfill (ZXing-C++ WASM, self-hosted)
- **AI:** Ollama HTTP API
- **Tests:** Vitest + supertest + socket.io-client + Playwright
- **Repo:** npm workspaces

Why some of these:
- **ECharts:** heatmap, donut and stacked bars all come in one library.
- **barcode-detector:** uses the native BarcodeDetector where it exists and the same API on iPhone. It's more accurate than the pure-JS ZXing port. Its WASM must be served locally (by default it loads from a CDN), which breaks the offline requirement otherwise.
- **better-sqlite3:** gives the online backup API.

## Repo layout
```
StockCounter/
  package.json            # workspaces; scripts: dev, build, start, verify, test, test:e2e
  .env.example
  packages/shared/src/    # zod schemas, enums (AuditAction, Role, status), money (agorot) utils, API + socket event types
  apps/server/
    prisma/schema.prisma, migrations/   # includes raw-SQL triggers + partial unique index
    src/app.ts, server.ts (HTTPS + HTTP cert/redirect listener), config/env.ts
    src/db/  src/auth/  src/realtime/socket.ts
    src/modules/{users,count-sessions,products,scan,ai,audit,analytics,excel,backup,settings}/  (router + service + schemas)
    scripts/  create-admin, backup, restore, integrity-check, ai-benchmark, setup-certs.sh
    test/
  apps/web/src/
    app/ (router, layout, nav, providers)  api/  realtime/  i18n/{he,en}/<feature>.json
    components/ (UI kit, QuantityActionSheet, ProductForm, DataTable)
    features/{auth,dashboard,scanner,products,sessions,activity,excel,analytics,users,settings}/
  docs/ ARCHITECTURE.md, DEPLOY-macOS.md, LAN-ACCESS.md, AI-MODELS.md, BACKUP-RESTORE.md
  README.md
```
Naming rule: an inventory session is `CountSession` in code ("Inventory Session" in the UI), and a login session is `AuthSession`. Why: this keeps the two kinds of "session" from colliding.

## Data model (Prisma / SQLite)
Money is stored as **integer agorot** (₪35.90 → 3590), and value = qty × price in integers. Why: no float rounding errors.
Enum-like fields are String columns, validated by the shared zod enums.

- **User**: id, username (unique, lowercase), displayName, passwordHash, role (ADMIN), isActive, locale (he|en), theme, createdAt, lastLoginAt.
- **AuthSession**: id = sha256(token), userId, ip, userAgent, deviceId, createdAt, lastSeenAt, expiresAt, revokedAt.
  - The cookie holds the raw token (httpOnly, secure, sameSite=strict).
- **CountSession**: id, name, status (ACTIVE|COMPLETED|ARCHIVED), createdById, createdAt, startedAt, endedAt, copiedFromId?.
  - A partial unique index allows only one ACTIVE session.
  - Totals are computed with aggregate queries, not stored.
- **Product**: id, countSessionId, primaryBarcode, name, unitPriceAgorot, quantity, kind (UNIT|PACK), packSize?, version, source (SCAN|MANUAL|IMPORT|COPY), createdAt/ById, updatedAt/ById.
- **ProductBarcode**: id, countSessionId, productId, barcode, unitsPerScan (1 = the product's own barcode, N = linked pack), label? ("6-pack").
  - `@@unique(countSessionId, barcode)` means one index guarantees each barcode resolves to exactly one product and multiplier.
- **AuditEvent** (append-only): id, operationId (shared by every row of one operation), createdAt, userId, username/displayName snapshots, countSessionId?, productId?, barcode?, action, method? (CAMERA|MANUAL|IMPORT…), prevValue?/newValue? (JSON), qtyBefore/qtyDelta/qtyAfter?, unitsPerScan?, priceBefore/priceAfterAgorot?, reason?, authSessionId?, deviceId?, ip?, meta?.
  - Indexes on (userId,createdAt), (countSessionId,createdAt), (action,createdAt), barcode, productId and operationId.
  - SQLite `BEFORE UPDATE/DELETE` triggers abort any change, and there are no update or delete endpoints.
- **ProcessedOperation**: clientOpId (PK), userId, responseJson. This is for idempotency: a double tap or retry returns the first result.
- **ImportBatch**: preview and commit state for Excel imports.
- **BackupRecord**: file, size, kind (AUTO|MANUAL|PRE_RESTORE), integrityOk.
- **AppSetting**: key/value for backup schedule and retention, AI model and thresholds, allowNegative and timezone.

Audit actions are frozen in the shared package:
- **Auth and users:** LOGIN, LOGIN_FAILED, LOGOUT, USER_CREATE, USER_UPDATE, USER_ACTIVATE, USER_DEACTIVATE, PASSWORD_RESET
- **Sessions:** SESSION_CREATE, SESSION_COMPLETE, SESSION_REOPEN, SESSION_ARCHIVE, SESSION_DELETE, SESSION_RESTORE (trash = soft delete; added with SERVER_RESTART at the owner's request, 2026-12-08)
- **Products and scans:** BARCODE_SCAN, PRODUCT_CREATE, PRODUCT_NAME_CHANGE, PRICE_CHANGE, PRODUCT_EDIT, PACK_LINK_ADD, PACK_LINK_REMOVE
- **Quantity:** QTY_ADD, QTY_REMOVE, QTY_SET, QTY_CORRECTION
- **AI:** AI_RECOGNITION
- **Excel:** EXCEL_IMPORT, IMPORT_PRODUCT_CREATE, IMPORT_PRODUCT_UPDATE, EXCEL_EXPORT, REPORT_EXPORT
- **Admin:** BACKUP_CREATE, BACKUP_RESTORE, SETTINGS_CHANGE, SERVER_RESTART, DOUBLE_COUNT_REVIEWED (an admin's "reviewed ✓" mark on a product two workers counted; `newValue.reviewed` true/false, never a quantity; added 2026-12-10)

## Core mechanisms

**Concurrency (10 + 5 + 3 = 18)**
- ADD and REMOVE are a single atomic statement, run in the same transaction as the audit insert: `UPDATE Product SET quantity = quantity + ?, version = version + 1 WHERE id = ? AND quantity + ? >= 0`.
  - There's no read-modify-write, so an update can't be lost.
  - If 0 rows change, the server returns 422 ("would go negative"), unless allowNegative is on.
- SET and CORRECT send `expectedVersion`. If it doesn't match, the server returns 409 with the current value and who changed it, and the UI asks "still set it to Z?".
- SQLite settings: WAL, busy_timeout 5000, foreign_keys ON.
- Socket events are emitted only after the transaction commits.

**Packs**
- A scan resolves the barcode to (product, unitsPerScan).
- **Linked pack:** "Add 1" adds 6 units to the single product. The event records unitsPerScan=6 and qtyDelta=6.
  - Manual counting on these products offers "packs + singles", and the server computes the units.
- **Existing standalone PACK products** (kind=PACK) keep working as plain products, counted and priced per pack. New products are always kind=UNIT: `POST /api/products` rejects `kind` and `packSize` (400); the list no longer filters by kind.
- The unknown-barcode and manual-create forms ask only for barcode, name, unit price and the unit of measure. Product detail has no pack-link management any more (the `POST/DELETE /api/products/:id/barcodes` endpoints stay for the pack contract and for Excel import).
- **Unit of measure (יח מדידה):** a label only, stored as exactly `1/N` (`^1/[1-9][0-9]{0,2}<!-- Source of truth for all build sessions. The full original requirements are in docs/SPEC.md. Do not change contracts here without the orchestrator. -->
# Stock Counter — Architecture & Build Contracts

## Amendments
These owner decisions came after the original plan below. **Where an amendment conflicts with text further down (the Mac as host, `setup-certs.sh`, `DEPLOY-macOS.md`, launchd, the Mac benchmark steps, session counts), the amendment wins.** The reference-data contract (schema, shared types, lookup interface) was frozen in Wave 1; see `docs/WAVE1-HANDOFF.md`.

### Amendment (2026-12-06): Windows laptop is the host
The owner switched the production host. **This Windows 11 PC is both the dev machine and the server** (i7, 16 GB RAM, RTX 3060 Laptop 6 GB). **The Mac is dropped**: deployment scripts and docs target Windows only, though the code stays cross-platform. These amendments override the Mac-specific items below.
- **Wave D (ops)**:
  - Run as a Windows background service (a Windows service wrapper or Task Scheduler at boot, with auto-restart).
  - `scripts/setup-certs.ps1`: mkcert via winget, a cert for the PC's LAN IP + hostname + localhost.
  - `scripts/setup-firewall.ps1`: inbound rules for 8443/8080, Private profile only.
  - Power guidance: never sleep when plugged in, lid closed = do nothing, network profile = Private.
  - `docs/DEPLOY-windows.md` replaces `DEPLOY-macOS.md`. Drop the launchd plist and `setup-certs.sh`.
- **Wave A (AI)**:
  - The model must fit 6 GB VRAM. Default `qwen2.5vl:3b`.
  - Benchmark candidates: qwen2.5vl:3b, gemma3:4b, small qwen3-vl variants if available, plus qwen2.5vl:7b to measure the partial-offload slowdown.
  - Use `keep_alive` to keep the model warm, and a timeout of about 60 s.
  - `OLLAMA_URL` stays configurable, so a stronger AI machine can be added later.
- **Wave 4**: install Ollama and run the benchmark on this PC (it is now production).
- `DATA_DIR` defaults to `%USERPROFILE%\StockCounter-data` (via `os.homedir()`).

### Amendment (2026-12-07): barcode reference data
- **A local `BarcodeReference` table is approved by the owner.** It is separate from inventory: counted products still live only in their CountSession.
  - Fields: barcode (normalized GTIN), nameHe, nameEn?, brand/manufacturer, size/unit, retailPriceAgorot?, source, sourceUpdatedAt.
  - A `ReferenceSource` table tracks each source's sync status.
  - Both tables, with the shared types and the lookup interface, are in place from Wave 1 (the schema is frozen; session E implements the importers).
- **Sources:**
  1. Israeli price-transparency files from chains with 3+ stores (PriceFull XML, gzip/zip, UTF-8/UTF-16). ItemCode must be normalized to a GTIN, with checksum validation.
  2. The Open Food Facts dump, filtered to Israeli and relevant products. ODbL: attribution must be shown in the app.
  3. A GS1 Israel adapter slot, disabled until the owner gets access.
  4. **BarcodeOfIsrael** (free, no key):
     - The community-layer export `/api/export?layer=community` (ODbL) is downloaded into the reference table.
     - The live per-barcode API `GET https://barcodeofisrael.co.il/api/v1/barcode/{gtin}` returns name, brand, category and source (no price or size). Status codes: 200, 400, 404, 403 = commercial-only, 503.
     - Its data is mostly an Open Food Facts mirror, so dedupe by barcode.
     - Self-imposed limit of 1 req/s and a 5 s timeout.
     - Session E reads the site's "sources and rights" page before turning on the export.
  5. **WizStore** (free Developer tier; the owner registers for a personal key; no payment):
     - `GET https://wizstore.co.il/api/v1/products/{gtin}`, with the key in the `x-api-key` header, **server-side only** (from `.env` / Settings, never sent to the browser).
     - Limits are 60/min and 1,000/day. The app enforces a daily budget counter.
     - Terms: non-commercial use; **results may be cached for at most 24 h** and must not be stored in the permanent reference table or compiled into a dataset; show the attribution "מקור: WizStore" with a link.
     - **Use only the documented API. Never scrape `/p/` or `/search`** (the terms forbid it).
     - Once a user confirms a name and price for an inventory product, that is the owner's own data and is stored normally.
  - Live lookups (BarcodeOfIsrael API → WizStore API) run only when online, after the local table misses and before Ollama.
- **Sync** runs on demand ("Update reference data") and nightly when online. Offline lookups use the local table.
- **Unknown-barcode lookup order:** current session → past sessions → local reference table → live BarcodeOfIsrael API → live WizStore API (only if a key is set) → Ollama photo recognition → manual.
  - Ollama is the fallback when the barcode isn't in the data: the user photographs the product.
  - The AI's suggested name is also fuzzy-matched against the reference table to enrich brand and size.
- **Retail prices are only ever a hint** (e.g. "Shufersal retail ₪12.90"). The unit-price field is never prefilled.
- **No AI in Excel import or export** (the owner clarified this).
- **Data expansion (2026-12-09), see `docs/HANDOFF-DATA.md`:** the catalogue lives in its own SQLite file `stockcounter-reference.db` (not backed up, rebuilt by "Update all"), with two search indexes (everyday sources and the world catalogues). More sources: 21 price-file chain groups, the four Open Facts catalogues worldwide (food, products, beauty, pet food), `LOCAL` (products the team creates teach the table) and UPCitemdb as a live-only fallback (nothing stored). The scheduler catches up a few minutes after a start for the small sources; the 1.5 GB food dump keeps to its 03:30 slot.
- **New Wave 2 session E, "Reference data":** importers, normalization, sync job, a lookup service used by scan session A, an admin "Reference data" page in Settings (sources, last sync, item counts, update button), the ODbL attribution, and tests. Session A calls E's lookup service through an interface frozen before Wave 2 starts (`ReferenceLookup`, section "Reference data contract" in `docs/WAVE1-HANDOFF.md`).

## Context
`C:\Users\Ma7mud\Desktop\claude\StockCounter` is empty and not a git repo. Build the full local inventory-counting system from the pasted spec, plus **multi-pack support** (e.g. beer 6-packs).
Development happens on this Windows 11 PC (Node 24, git, gh; no Ollama or mkcert; 16 GB RAM; RTX 3060 6 GB). Production runs on a MacBook Pro M4 (48 GB) on the LAN.
I (Opus) orchestrate and review. **Sonnet sessions and subagents write the code.**

## Decisions from your answers
| Topic | Decision |
|---|---|
| Packs | **Product types were removed (owner decision, Dec 2026).** Every new product is a plain product (name, unit price, unit of measure "1/N"). Pack barcodes that were linked earlier still resolve on scan and add N units (the pack contract stays on the server); the UI no longer creates or manages them. |
| AI during dev | Ollama with a small vision model on this PC. A benchmark script picks the production model on the Mac. |
| History | An unknown barcode first gets a suggestion from past sessions, before AI runs. A new session can be cloned from an earlier one (quantities reset to 0). Data stays per session. |
| Build mode | `git init`. One foundation session, then 4 parallel Sonnet sessions in worktrees. I review and merge. |
| HTTPS | mkcert local CA. Each phone installs the root certificate once. |
| Language | Hebrew RTL by default, English toggle, saved per user. |

## Stack
Use the current major versions; sessions check the docs at build time.
- **Web:** React 19 + TS + Vite + Tailwind v4 + React Router + TanStack Query/Table + react-i18next + Apache ECharts
- **Server:** Express 5 + TS + Socket.IO + zod + helmet + express-rate-limit
- **Data:** SQLite (WAL) + Prisma (better-sqlite3 driver adapter) + bcrypt + ExcelJS
- **Scanning:** `barcode-detector` ponyfill (ZXing-C++ WASM, self-hosted)
- **AI:** Ollama HTTP API
- **Tests:** Vitest + supertest + socket.io-client + Playwright
- **Repo:** npm workspaces

Why some of these:
- **ECharts:** heatmap, donut and stacked bars all come in one library.
- **barcode-detector:** uses the native BarcodeDetector where it exists and the same API on iPhone. It's more accurate than the pure-JS ZXing port. Its WASM must be served locally (by default it loads from a CDN), which breaks the offline requirement otherwise.
- **better-sqlite3:** gives the online backup API.

## Repo layout
```
StockCounter/
  package.json            # workspaces; scripts: dev, build, start, verify, test, test:e2e
  .env.example
  packages/shared/src/    # zod schemas, enums (AuditAction, Role, status), money (agorot) utils, API + socket event types
  apps/server/
    prisma/schema.prisma, migrations/   # includes raw-SQL triggers + partial unique index
    src/app.ts, server.ts (HTTPS + HTTP cert/redirect listener), config/env.ts
    src/db/  src/auth/  src/realtime/socket.ts
    src/modules/{users,count-sessions,products,scan,ai,audit,analytics,excel,backup,settings}/  (router + service + schemas)
    scripts/  create-admin, backup, restore, integrity-check, ai-benchmark, setup-certs.sh
    test/
  apps/web/src/
    app/ (router, layout, nav, providers)  api/  realtime/  i18n/{he,en}/<feature>.json
    components/ (UI kit, QuantityActionSheet, ProductForm, DataTable)
    features/{auth,dashboard,scanner,products,sessions,activity,excel,analytics,users,settings}/
  docs/ ARCHITECTURE.md, DEPLOY-macOS.md, LAN-ACCESS.md, AI-MODELS.md, BACKUP-RESTORE.md
  README.md
```
Naming rule: an inventory session is `CountSession` in code ("Inventory Session" in the UI), and a login session is `AuthSession`. Why: this keeps the two kinds of "session" from colliding.

## Data model (Prisma / SQLite)
Money is stored as **integer agorot** (₪35.90 → 3590), and value = qty × price in integers. Why: no float rounding errors.
Enum-like fields are String columns, validated by the shared zod enums.

- **User**: id, username (unique, lowercase), displayName, passwordHash, role (ADMIN), isActive, locale (he|en), theme, createdAt, lastLoginAt.
- **AuthSession**: id = sha256(token), userId, ip, userAgent, deviceId, createdAt, lastSeenAt, expiresAt, revokedAt.
  - The cookie holds the raw token (httpOnly, secure, sameSite=strict).
- **CountSession**: id, name, status (ACTIVE|COMPLETED|ARCHIVED), createdById, createdAt, startedAt, endedAt, copiedFromId?.
  - A partial unique index allows only one ACTIVE session.
  - Totals are computed with aggregate queries, not stored.
- **Product**: id, countSessionId, primaryBarcode, name, unitPriceAgorot, quantity, kind (UNIT|PACK), packSize?, version, source (SCAN|MANUAL|IMPORT|COPY), createdAt/ById, updatedAt/ById.
- **ProductBarcode**: id, countSessionId, productId, barcode, unitsPerScan (1 = the product's own barcode, N = linked pack), label? ("6-pack").
  - `@@unique(countSessionId, barcode)` means one index guarantees each barcode resolves to exactly one product and multiplier.
- **AuditEvent** (append-only): id, operationId (shared by every row of one operation), createdAt, userId, username/displayName snapshots, countSessionId?, productId?, barcode?, action, method? (CAMERA|MANUAL|IMPORT…), prevValue?/newValue? (JSON), qtyBefore/qtyDelta/qtyAfter?, unitsPerScan?, priceBefore/priceAfterAgorot?, reason?, authSessionId?, deviceId?, ip?, meta?.
  - Indexes on (userId,createdAt), (countSessionId,createdAt), (action,createdAt), barcode, productId and operationId.
  - SQLite `BEFORE UPDATE/DELETE` triggers abort any change, and there are no update or delete endpoints.
- **ProcessedOperation**: clientOpId (PK), userId, responseJson. This is for idempotency: a double tap or retry returns the first result.
- **ImportBatch**: preview and commit state for Excel imports.
- **BackupRecord**: file, size, kind (AUTO|MANUAL|PRE_RESTORE), integrityOk.
- **AppSetting**: key/value for backup schedule and retention, AI model and thresholds, allowNegative and timezone.

Audit actions are frozen in the shared package:
- **Auth and users:** LOGIN, LOGIN_FAILED, LOGOUT, USER_CREATE, USER_UPDATE, USER_ACTIVATE, USER_DEACTIVATE, PASSWORD_RESET
- **Sessions:** SESSION_CREATE, SESSION_COMPLETE, SESSION_REOPEN, SESSION_ARCHIVE, SESSION_DELETE, SESSION_RESTORE (trash = soft delete; added with SERVER_RESTART at the owner's request, 2026-12-08)
- **Products and scans:** BARCODE_SCAN, PRODUCT_CREATE, PRODUCT_NAME_CHANGE, PRICE_CHANGE, PRODUCT_EDIT, PACK_LINK_ADD, PACK_LINK_REMOVE
- **Quantity:** QTY_ADD, QTY_REMOVE, QTY_SET, QTY_CORRECTION
- **AI:** AI_RECOGNITION
- **Excel:** EXCEL_IMPORT, IMPORT_PRODUCT_CREATE, IMPORT_PRODUCT_UPDATE, EXCEL_EXPORT, REPORT_EXPORT
- **Admin:** BACKUP_CREATE, BACKUP_RESTORE, SETTINGS_CHANGE, SERVER_RESTART, DOUBLE_COUNT_REVIEWED (an admin's "reviewed ✓" mark on a product two workers counted; `newValue.reviewed` true/false, never a quantity; added 2026-12-10)

## Core mechanisms

**Concurrency (10 + 5 + 3 = 18)**
- ADD and REMOVE are a single atomic statement, run in the same transaction as the audit insert: `UPDATE Product SET quantity = quantity + ?, version = version + 1 WHERE id = ? AND quantity + ? >= 0`.
  - There's no read-modify-write, so an update can't be lost.
  - If 0 rows change, the server returns 422 ("would go negative"), unless allowNegative is on.
- SET and CORRECT send `expectedVersion`. If it doesn't match, the server returns 409 with the current value and who changed it, and the UI asks "still set it to Z?".
- SQLite settings: WAL, busy_timeout 5000, foreign_keys ON.
- Socket events are emitted only after the transaction commits.

**Packs**
- A scan resolves the barcode to (product, unitsPerScan).
- **Linked pack:** "Add 1" adds 6 units to the single product. The event records unitsPerScan=6 and qtyDelta=6.
  - Manual counting on these products offers "packs + singles", and the server computes the units.
). Quick buttons 1/1 (the highlighted default), 1/6, 1/24 and a custom `1/__` (digits only, 1 to 999). It never changes the quantity math. Older stored values (יחידה / מארז / קרטון / free text) stay readable and are exported as stored; editing such a product requires picking a new 1/N.

**Scan flow**
- POST /scan logs BARCODE_SCAN (camera or manual entry) and returns either:
  - FOUND, with the product and its multiplier, or
  - UNKNOWN, with a suggestion from history if one exists.
- A FOUND scan never changes the quantity by itself. The action sheet asks: Add 1 / Add N / Set counted / Correct (with a reason).
- In the browser:
  - A 2.5 s cooldown per barcode, and the scanner pauses while the sheet is open.
  - EAN/UPC checksum validation.
  - Beep, vibration and a green flash on a successful read.
  - A clientOpId on every change, so a request can't be applied twice.
  - Rear camera preferred, a camera switcher, torch where supported, and a manual entry field.

**Unknown product**
1. **History:** use the latest product with this barcode from earlier sessions to prefill name, price, kind and pack link.
2. **Otherwise, AI:**
   - The browser shrinks the photo to about 1024 px JPEG and sends it to POST /ai/recognize.
   - The server keeps it in memory only (multer memory storage, 5 MB cap). It is never written to disk or the database, and the buffer is dropped after the call.
   - Ollama `/api/chat` returns structured JSON: {name, brand, type, size, visibleText, selfConfidence}.
3. **Scoring:** the server combines the model's self-rating with simple checks (valid JSON, brand and size present, name length).
   - HIGH: the name is prefilled and editable.
   - LOW: the user confirms or corrects it.
   - FAIL or timeout: the user types the name manually.
   - Thresholds live in AppSetting and are calibrated by the benchmark.
4. An AI_RECOGNITION event stores the suggestion, score, model, latency and the name finally accepted. Why: the real acceptance rate can then be measured.

**AI models**
- **Dev PC:** `qwen2.5vl:3b`, which fits in 6 GB of VRAM.
- **Mac:** `scripts/ai-benchmark` runs each candidate model over a folder of your product photos plus a `labels.csv` (Hebrew and English). It reports:
  - accuracy (fuzzy match)
  - p50 and p95 latency
  - peak memory (`ollama ps`)
  - how often the JSON output fails
- **Candidates:** qwen2.5vl 7b/32b, gemma3 12b/27b, llama3.2-vision 11b, minicpm-v, plus any newer vision models in the Ollama library at build time.
- The model is configurable through `OLLAMA_MODEL` and the Settings page.

**Auth and security**
- Passwords use bcrypt (cost 12).
- Login tokens are random 32-byte values, stored hashed in the database.
- Sessions time out after 12 h idle and 7 days total (both configurable).
- Login is rate-limited to 5 failures per 15 min per username + IP, with generic error messages.
- The user's identity always comes from the server session, never from the request.
- Deactivating a user revokes their sessions and disconnects their sockets.
- Express serves the built web app from the same origin, so CORS is off except for a configured dev origin.
- The Socket.IO handshake is authenticated with the same cookie.
- helmet sets a CSP that allows WASM and the camera.
- All input is validated with the shared zod schemas.
- The database, backups and certificates live in `DATA_DIR` (default `~/StockCounter-data`), outside the web root.

**HTTPS on the LAN**
- **Superseded (Wave 2A):** phones now use plain `http://<ip>` (port 80, else 8000) with photo scanning, and HTTPS on 8443 plus the
  8080 certificate helper are optional and opt-in. See `docs/PHONE-SETUP.md` and `docs/HANDOFF-A.md`; the notes below are the original plan.
- `setup-certs.sh` on the Mac runs mkcert and creates a certificate for `<mac>.local`, the Mac's LAN IP and localhost.
- The app is served over HTTPS on port 8443.
- An HTTP listener on 8080 serves only `/rootCA` (so phones can download it) and redirects everything else to HTTPS.
- LAN-ACCESS.md covers the iPhone and Android trust steps and a router DHCP reservation for the Mac.

**Real-time**
- Each CountSession has its own Socket.IO room.
- Events: `product:created`, `product:updated` (full snapshot including version), `activity:new`, `session:status`.
- The client patches its TanStack Query cache from these events and refetches after a reconnect. The server stays the source of truth.

**Backups**
- Backups use the better-sqlite3 online backup API, which is consistent while users are working. Each run is followed by `PRAGMA integrity_check` on the copy.
- Schedule and retention are set in Settings (default: every 2 h, keep the last 48 plus 30 dailies).
- There's a manual backup button.
- Restore (from the UI or CLI):
  1. Enter maintenance mode (writes return 503).
  2. Take an automatic PRE_RESTORE backup.
  3. Check the integrity of the chosen file.
  4. Swap the files, reconnect, and verify.
- The live database also gets a periodic integrity check.

**Analytics correctness**
Every number comes from AuditEvent through SQL aggregates. Nothing is stored as a counter or hardcoded.
- **Scans** = count of BARCODE_SCAN.
- **Quantity operations** = count of QTY_* events.
- **Units added / removed** = sum of positive / negative qtyDelta on QTY_* events.
- **Products created** = count of PRODUCT_CREATE. Imports and session copies use their own action types, so they never inflate this.
- **Products handled** = count of distinct productId.
- A scan followed by "add 20" counts as 1 scan, 1 quantity operation and 20 units.
- Time buckets are grouped by UTC hour in SQL and converted to Asia/Jerusalem in code. Why: this stays correct across daylight-saving changes.
- Every chart and table takes the same filter (date presets or custom range, user, session, action, barcode).
- Tests check each metric against hand-built event fixtures.

**Excel import**
1. Upload the file; the server parses it with ExcelJS.
   - Headers can be in Hebrew or English.
   - Optional columns: Pack Barcode and Units per Pack.
2. Preview each row's status: valid, invalid (with the reason), duplicate in the file, or already in the session.
3. For existing items, choose per row or in bulk: skip, update name and price, replace quantity, or add quantity.
4. Commit in one transaction, which writes an EXCEL_IMPORT event plus per-row IMPORT_* events. Nothing is ever overwritten silently.

**Excel export**
- Four sheets: Inventory, Activity Log, Summary and User Analytics.
- Formatting: `₪#,##0.00`, column widths, autofilter, frozen header row, and an RTL sheet view when the language is Hebrew.
- Analytics reports are exported the same way.

## Orchestration
- All sessions run Sonnet.
- After each wave I review the diff, run `npm run verify`, and send reviewer subagents (TypeScript, security). Then I ask you to approve the merge.
- Approving this plan covers `git init` and commits on session branches. Each merge into `main` still needs your OK.

**Wave 0 — me.** `git init` and a `.gitignore`. Commit `docs/ARCHITECTURE.md` containing this plan's contracts, so every session builds to the same spec.

**Wave 1 — Foundation** (1 session; everything else depends on it):
- Workspaces scaffold and the shared package: zod schemas, the full AuditAction enum, money utils and socket event types.
- The **complete** Prisma schema, with migrations, triggers and the partial index.
- Auth, users API, login history and the `create-admin` CLI.
- CountSession, Product, ProductBarcode, quantity and audit services, following the concurrency and idempotency rules.
- Socket.IO with auth and rooms.
- Web shell:
  - router with a placeholder page for every nav item
  - layout, he/en RTL, dark/light, login page
  - API and socket clients
  - shared QuantityActionSheet, ProductForm and DataTable components
- **Every server module router mounted in advance.**
- Vitest harness with a test database per worker.
- Tests: auth and expiry, quantity ops, the 10+5+3=18 race, and audit immutability.

**Wave 2 — 4 parallel sessions**, each in its own worktree and owning its own folders:
- **A. Scanner + AI:** features/scanner, modules/scan, modules/ai, the ai-benchmark script, the history suggestion, and the unknown-product and pack-link flows.
  - Tests: valid, unknown, duplicate and manual scans; AI high/low/fail/timeout against a mocked Ollama; proof that no image is stored.
- **B. Inventory UI:**
  - features/products: search, detail, manual +/−, packs + singles, pack links, name and price edits
  - features/sessions: create, clone, complete, reopen, archive, history
  - features/dashboard
  - features/activity: searchable log with a detail drawer
  - real-time cache updates
- **C. Analytics + Users:**
  - modules/analytics and features/analytics: global KPIs, user comparison, user detail, timeline, 5 chart types including the heatmap, and Excel report exports
  - features/users: create, edit, reset password, activate/deactivate, login history, active devices
  - Metric-correctness tests.
- **D. Excel + Backups + Ops:** modules/excel and features/excel, modules/backup, modules/settings and features/settings, the cert scripts and the HTTP listener, and a launchd plist.
  - Tests: import/export round-trip, backup, restore and integrity.

Wave 2 conflict rules:
- No schema or shared-enum changes. A session that needs one reports to me, and I make the change centrally.
- Each feature keeps its UI strings in its own i18n file.
- The router and server mounts are already in place from Wave 1.

**Wave 3 — Integration** (me + 1 session):
- Merge A–D, asking you first.
- Playwright e2e at phone size, including a fake-camera barcode feed.
- A two-client real-time test and a 500-operation concurrency stress test.
- RTL, dark-mode and mobile polish; a security review; the README and docs.

**Wave 4 — Local AI check:**
- With your OK, install Ollama here (`winget install Ollama.Ollama`) and pull `qwen2.5vl:3b` (about 3 GB). Then test real recognition end to end.
- The Mac steps (install, benchmark, certs, launchd) are documented for you to run. I can't reach the Mac from this PC.

## Verification
- **`npm run verify`:** typecheck, lint, and every unit and integration test (auth, scan, inventory, AI with a mock, multi-user, audit, Excel round-trip, analytics, backup/restore).
- **`npm run test:e2e`:** login → fake-camera scan → unknown product → AI or manual entry → link a pack → export. Two browsers see each other's changes live.
- **Stress test:** 2 clients × 500 concurrent +1 operations. The final quantity must be exact and the event count must be 1000.
- **On this PC:** open the app in the in-app browser at phone size and check RTL and dark mode. Test real Ollama recognition after Wave 4.
- **On the Mac (you):** README steps 1–9, the phone camera over HTTPS, the model benchmark, and a backup + restore drill.

## Cost
- About 6–7 long Sonnet sessions plus a few reviewer subagents.
- Wave 2 runs 4 sessions at once, which is where token use peaks.
- This session stays on orchestration and review.
- Cheaper fallback at any point: run Wave 2 one session at a time.

## I'll still ask before
- Each merge into `main`.
- Downloading or installing Ollama and the model.
- Touching anything outside `StockCounter`.
