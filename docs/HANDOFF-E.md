# Session E handoff: barcode reference data

Branch `claude/wave2e-reference-ca6262` (cut from `wave1-foundation`). Nothing merged, nothing pushed.
`npm run verify` is green. Read `docs/WAVE1-HANDOFF.md` section 12 (the frozen contract) first: nothing frozen was changed.

> **Newer:** `docs/HANDOFF-DATA.md` (2026-12-09) extends this module: more chains, the four Open Facts catalogues worldwide,
> a separate database file, team learning, UPCitemdb and a catch-up after a start. Where the two differ, that file wins
> (sections 3 to 5 and 8 below describe the first version).

## 1. What exists now

| Piece | Where |
|---|---|
| The real `ReferenceLookup` (`ctx.reference`): local table first, then live BarcodeOfIsrael, then live WizStore | `apps/server/src/modules/reference/lookup-service.ts`, wired by `module.ts` |
| Hebrew/English name search (FTS5) | `text.ts` (normalization), `store.ts` (queries), migration `20261207150000_reference_search` |
| Importers: Israeli price files, Open Food Facts, BarcodeOfIsrael export, GS1 slot | `import/` |
| Live clients: BarcodeOfIsrael API, WizStore API | `live/` |
| Sync manager (queue, status), nightly job, `POST /sync` | `sync/`, `router.ts`, `service.ts` |
| Admin page `/reference-data` (Hebrew RTL + English, mobile) | `apps/web/src/features/reference-data/`, `i18n/{he,en}/reference-data.json` |
| CLI for first fill, lookups and verification | `modules/reference/cli.ts` |
| Tests | `apps/server/test/reference-{text,import,lookup,sync}.test.ts`, `reference.test.ts` (updated), `apps/web/test/reference-data-page.test.tsx` |

Verification: shared 25, server 283, web 57 tests = 365 (Wave 1 was 247).

## 2. How a lookup works (what sessions A and B get)

```ts
const hits = await ctx.reference.lookupBarcode(gtin); // gtin already normalized (normalizeGtin)
const found = await ctx.reference.searchByName('במבה אסם', 10);
```
Signatures are exactly the frozen ones. Behaviour:

1. **Local table** (rows of the sources the owner switched on). One hit per source, best first. A hit with a Hebrew name ranks above an English one, then completeness (brand, size, price), then the source (GS1, price files, WizStore, Open Food Facts, BarcodeOfIsrael). A BarcodeOfIsrael hit whose name repeats another hit is dropped (its community layer is a mirror of Open Food Facts). Every hit has `source`, `attribution`, `live: false`.
2. **Only if the table has nothing for that GTIN:** BarcodeOfIsrael live (if its switch is on), then WizStore live (switch on **and** a key). **The first live hit wins**, so a WizStore call is not spent when BarcodeOfIsrael knew the barcode. Live hits have `live: true`.
3. "Not found", offline, over budget, rate limited, switched off: all `[]`. It never throws and never 5xxs because of a live source.
4. `searchByName` is local only: every word must match (the last as a prefix), then any word, then a substring scan if nothing matched. One hit per GTIN. Normalization (the same function indexes and searches): niqqud and cantillation stripped, quotes/geresh/gershayim removed (`בע"מ` → `בעמ`), final letters folded (ך ם ן ף ץ), units normalized (`500 גרם` = `500ג׳` = `500 gr` = `500g`), Latin accents folded, lower case.
5. `retailPriceAgorot` is a **hint** (median shelf price across the files read; `chainName` is the chain with the lowest price). Never prefill an inventory price with it. Show `attribution` next to every hit.

## 3. Sources: what was checked and what was built

All checks were done on 2026-12-07 with the generic User-Agent `StockCounter/1.0 (personal, non-commercial)`.

| Source | Terms read | Behaviour |
|---|---|---|
| **Israeli price files** | Portals have no robots restrictions that matter (Shufersal: no robots.txt; Carrefour: `Allow: /`). | Shufersal (`prices.shufersal.co.il`, store 413 "שופרסל ONLINE", the full online catalogue) and Carrefour (`prices.carrefour.co.il`, the 2 largest branches). Newest PriceFull only. Public pages, **no login**. gz / zip / raw XML decided by the first bytes; UTF-8, UTF-8 BOM, UTF-16 LE/BE (with and without BOM) and a declared windows-1255 are read; streamed, never parsed as one document; malformed items skipped. `ItemCode` → `normalizeGtin` (check digit) **plus** a prefix filter (EAN 2xx, UPC systems 2/4/5, 98x/99x are never retail barcodes): about 1 in 10 internal shop codes passes the check digit alone. Weighed items are skipped. One row per GTIN: longest name (Carrefour cuts names at 20-30 characters), median price, chain of the lowest price. Temp downloads are deleted. A chain that fails does not stop the others (the run is then "incomplete": old rows are kept). |
| **Open Food Facts** | ODbL; attribution shown in the app. | Sizes today: JSONL 14.0 GB, Parquet (Hugging Face) 7.8 GB, **CSV 1.56 GB**. The CSV is the smallest official export, so it is the default; JSONL works too (`format: 'jsonl'`). Streamed (download → gunzip → line filter in memory), keeping only products whose `countries_tags` has `en:israel` or whose barcode starts with 729. **No dump file and no temp file is ever written.** Refreshes weekly, not nightly. |
| **BarcodeOfIsrael export** | The site's "sources and rights" modal says the community layer is open data under ODbL 1.0 (images CC BY-SA 3.0), is offered for download ("הורדת הנתונים הפתוחים"), and keeps supplier data and commercial media out of it. | `GET /api/export?layer=community` (a 100 KB CSV). Rows whose `license` is not ODbL are skipped. **Off by default** (`reference.barcodeOfIsrael.enabled`): the owner turns it on in the page. |
| **BarcodeOfIsrael live** | Same page; the API is free, no key. | `GET /api/v1/barcode/{gtin}`: 1 request/s (a scan that would wait more than 3 s skips the source), 5 s timeout. 200 hit; 400, 404 and 403 (commercial-only) are "not found" and remembered 10-60 min; 429/503/network error pause the source for 60 s. The API accepts our zero-padded 13-digit key (checked). Only name and brand are used. |
| **WizStore live** | `/api-terms` (updated 2026-10-26): free Developer tier for non-commercial use; **cache at most 24 h or until the data refreshes, whichever is earlier**; no systematic collection or building a database; attribution "מקור: WizStore" with a link; a real User-Agent; documented endpoints only. `robots.txt` disallows `/api/` for crawlers but explicitly sends automated access to `/api/v1` with a personal key. | `GET https://wizstore.co.il/api/v1/products/{gtin}`, key in `x-api-key`, **server side only** (never in a URL, log, response or the database; the status API says only `keyConfigured`). Daily budget (setting `reference.wizstore.dailyBudget`, default 800, counted per Israeli day in `AppSetting` key `reference.wizstore.usage` = `{day,count}` and nothing else), 50 calls per minute (WizStore allows 60), 401/429/5xx pause the source. **In-memory cache only**, expiring at the earlier of 24 h and the next 15:00 Israel time (WizStore refreshes daily around 14:00-14:45). **Nothing from WizStore is written to any table** (a test scans the SQLite files for the product text and the key). Never requests `/p/`, `/search` or any other path. |
| **GS1 Israel** | n/a | An adapter slot (`import/gs1.ts`): `configured: false`, refuses to run, shown as "Not configured". |

### Not done, and why
- **Cerberus ("publishedprices", e.g. Rami Levy).** I tried one login with the public credentials to verify the portal and **the environment's permission classifier blocked it as unauthorized access**. I did not retry or work around it, and I shipped no unverified login code. Shufersal and Carrefour (both public, no login) cover the "2-3 chains" goal. To add a chain with public pages, implement `PricePortal` (`import/portals/portal.ts`: `listFiles`) and add it to `defaultPortals()`; a Cerberus adapter needs the owner's or the orchestrator's go-ahead to test the login.
- **A real WizStore call.** There is no key yet, so the client was verified against the public OpenAPI spec (`/api/v1/openapi.json`, fetched without a key) and a fake network (budget, per-minute window, cache expiry, 401/404/429, nothing persisted). The first real call happens when the owner puts a key in `WIZSTORE_API_KEY`.

## 4. Real syncs (2026-12-07, this PC, a scratch database, the real network)

| Source | Result | Time | Notes |
|---|---|---|---|
| Price files (Shufersal + Carrefour) | **22,669 products** from 3 files (Shufersal 413: 15,664 items read, 14,243 kept; Carrefour branches 009 and 010: 24,712 read, 22,684 kept) | **13.0 s** | 40,376 items read; the overlap between the chains is merged |
| BarcodeOfIsrael export | **343 rows** | **1.8 s** | 100 KB |
| Open Food Facts (CSV, full dump) | **11,202 Israeli products** (1,145 Israeli-tagged rows skipped: bad check digit or no name) | **728 s** (12 min) | 1,558,131,454 bytes compressed, 4,952,843 lines scanned, nothing stored on disk; average about 2 MB/s on this line |
| BarcodeOfIsrael live | a hit in 540 ms, a 404 in 646 ms, a second hit in 1.4 s (includes the 1 req/s wait) | | real API |
| WizStore live | not run (no key) | | see above |

Total after the three syncs: 34,214 rows. Spot checks: `7290000066318` gives the Carrefour price-file hit (`במבה קלאסי 80 גרם`, ₪3.90 hint, chain קרפור), an Open Food Facts hit and a BarcodeOfIsrael hit; Hebrew searches (`במבה אסם`, `חלב תנובה 3%`, `שמן זית 750 מל`) return sensible products. The built app was checked in the browser (Hebrew RTL, phone width 375 px with no horizontal scroll, a real barcode lookup, a real "Update now"): status went RUNNING then OK.

### 4b. The first sync on a fresh database, with `npm run reference:sync` (2026-12-07)

One command, one empty database, the real network, 865 s in all:

| Source | Status | Rows | Distinct barcodes | Downloaded | Time |
|---|---|---|---|---|---|
| Price files (Shufersal + Carrefour) | OK | 22,669 | 22,669 | 2.5 MB | 12.6 s |
| BarcodeOfIsrael export | OK | 343 | 343 | 0.1 MB | 1.5 s |
| Open Food Facts (CSV, streamed) | OK | 11,202 | 11,202 | 1,558.1 MB | 844.9 s |
| **All sources** | | **34,214** | **29,880** (4,080 are in 2+ sources) | **1,560.7 MB** | **865 s** |

Of the 29,880 distinct barcodes: 20,564 start with 729 (Israeli prefix), 25,484 have a Hebrew name, 22,669 have a shelf-price hint. The database file is 15.1 MB; the FTS index holds one document per row.

Hit rate on the barcodes the orchestrator listed (local table first, live BarcodeOfIsrael for the rest; WizStore is off without a key):

| Barcode | Result |
|---|---|
| 7290000066318 | **3 hits**: price file (במבה קלאסי 80 גרם, אסם, ₪3.90 קרפור), Open Food Facts (חטיף במבה), BarcodeOfIsrael (במבה) |
| 7290110115327 | **invalid**: the check digit is wrong (typed 7, the valid number ends in 6: 7290110115326), so the scanner/API correctly refuse it |
| 7290000068428 | valid, **unknown everywhere**: not in the 3 price files, not in Open Food Facts for Israel, BarcodeOfIsrael live answers 404 |
| 7290004131074 | **3 hits**: price file (חלב בקרטון 3% שומן 1 ל, תנובה, ₪7.35 שופרסל), Open Food Facts (חלב טרי 3%), BarcodeOfIsrael (Milk 3%) |
| 7290011194246 | **3 hits**: price file (קוטג שטראוס 5%, ₪6.60 קרפור), Open Food Facts (קוטג' 5%), BarcodeOfIsrael (קוטג שטראוס) |

Hit rate: 3 of the 4 valid barcodes (75%). With only the price files and the BarcodeOfIsrael export loaded (the first 14 s) the same three were already found. More coverage needs more chains (Cerberus: Rami Levy, Yochananof, Osher Ad...) or the owner's WizStore key; a barcode that no chain printed in its price file and Open Food Facts does not know (such as 7290000068428) falls through to the Ollama photo step.

## 5. Sync, nightly job, API

- **Status** lives in `ReferenceSource`: `RUNNING` while it works, then `OK` (item count, finish time, importer metadata) or `ERROR` (a readable message; the last good sync time and the rows are kept). Live progress (`QUEUED / LISTING / DOWNLOADING / IMPORTING / FINALIZING`, counts) is in memory and comes with `GET /status`.
- **One sync at a time** (one SQLite connection, one network); the rest wait in a queue. Asking again for a source that is queued or running is `409 CONFLICT` (`details.reason: 'ALREADY_RUNNING'`); in "all" it is skipped. A switched-off source or the GS1 slot is `422` when named (`reason: 'DISABLED' | 'NOT_CONFIGURED'`), skipped in "all".
- **Big imports** write in batches of 400 rows per transaction (`withTransaction`, multi-row upsert), yielding to the event loop between batches.
- **Stale rows:** after a **complete** run the rows of that source it did not touch are deleted; after a partial run (a chain failed, a sample) nothing is. A run that finds nothing usable fails instead of emptying the table.
- **Crash recovery** at start: a `RUNNING` row left by a dead process becomes `ERROR`, stale temp downloads are deleted, and the FTS index is rebuilt if it is out of step with the table.
- **Nightly job** at 03:30 (time zone setting `app.timezone`, default Asia/Jerusalem): if the machine is online (DNS check; offline = nothing, quietly), it queues each enabled source whose last good sync is older than its interval: price files and BarcodeOfIsrael 24 h, Open Food Facts 7 days.
- **API** (admin unless noted): `GET /lookup/:gtin` and `GET /search` (any user, unchanged); `GET /sources`, `GET /status` (adds `syncing`, `wizstore.usedToday`, per-source `configured` and `progress`); `POST /sync` now answers **202** `{ started, skipped }` (the work runs in the background, poll `/status`); new `PATCH /sources/:id` `{ enabled }` and `PATCH /live/:id` `{ enabled?, dailyBudget? }` (each writes one `SETTINGS_CHANGE` audit event with before/after).
- **CLI** (uses `DATA_DIR` like the server; works with the server stopped **or running**):
  - `npm run reference:sync` runs the **first sync**: price files, then the BarcodeOfIsrael export, then Open Food Facts (the quick ones first, the 1.5 GB dump last). `npm run reference:sync -- --source PRICE_FILE` (repeatable, any case) runs only that source; `--force` starts a source whose status says RUNNING; `--off-sample-mb=N` reads only the first N MB of the Open Food Facts dump (a test).
  - It switches a source on first when it is off (running the command is the owner's request; the BarcodeOfIsrael export is off by default), prints progress every 3 s, then per source: status, rows, distinct barcodes, MB downloaded, seconds; then the table totals (rows, distinct barcodes, barcodes found in 2+ sources). Exit code 1 if a source failed.
  - `npm run reference:lookup -- <barcode>...` prints the hits per barcode and the hit rate; `npm run reference:cli -- search <text> [limit]` and `-- status` also exist.
  - **Idempotent and safe to stop**: rows are upserted by (barcode, source) in committed batches, so Ctrl+C (the source ends as ERROR "Cancelled"), a crash or a lost connection keeps what was written and removes nothing; running again rewrites the same rows (same ids, no duplicates). Transient failures (dropped connection, timeout, 429, 5xx) are retried 3 times per page/file; the Open Food Facts pass starts over (a gzip stream cannot be resumed in the middle). Price files are 13 s, so "resume" there is just running again.
  - With the server running: the CLI never touches the server's in-memory state; it refuses a source whose status says RUNNING (the server is syncing it, or a run died: `--force`), and the server sees the new rows immediately. Run `npm run reference:sync` right after merging, before or after starting the server.

## 6. For the orchestrator (integration)

1. **`apps/server/src/server.ts`** has 4 small hunks (the import, `createReferenceModule({ prisma, config, now })` instead of the stub, `await reference.start()` after `listen`, `await reference.stop()` first in `shutdown`). Session D also edits this file (the extra HTTP listener): keep both. Everything else is behind `createReferenceModule`.
2. **Schema / migration:** `schema.prisma` gained `BarcodeReference.searchText` and `@@index([source])`; migration `20261207150000_reference_search` adds the column, the index, the FTS5 table `BarcodeReferenceFts` (external content, `unicode61`) and its 3 triggers. Run `npm run db:generate` (postinstall does it). `prisma migrate dev`/`diff` would want to drop the FTS table (it is not in the schema): only `migrate deploy` is used here.
3. **Shared:** `packages/shared/src/reference.ts` only added things (`ReferenceSourceDto.configured/progress`, `ReferenceStatusResponse.syncing/usedToday`, sync phases and progress, `ReferenceSyncResponse`, the two PATCH schemas). `ReferenceHit`, `normalizeGtin`, `isValidGtin`, `ReferenceLookup` are untouched.
4. **Settings (session D):** `getSettings` ignores the extra `AppSetting` row `reference.wizstore.usage` (a counter, not a setting); the settings page must not list rows that are not in `SETTING_DEFINITIONS`. Suggested follow-up in `packages/shared/src/settings.ts` (not mine): the BarcodeOfIsrael **export** default can become `true` now that its terms were read (`reference.barcodeOfIsrael.enabled`); the owner can also switch it in the Reference data page.
5. **WizStore key from session D's secret storage:** the module reads `config.wizstoreApiKey` (`WIZSTORE_API_KEY`). To use D's secret instead, pass `getWizstoreKey` when building the module, e.g. `createReferenceModule({ prisma, config, now, getWizstoreKey: async () => (await readSecret('wizstore')) ?? config.wizstoreApiKey })`. The key is read on every call and never stored by this module.
6. `ReferenceLookup` stays what `ctx.reference` is; `createTestApp({ reference })` still works. To exercise the admin endpoints with fakes, replace `t.ctx.reference` with a `createReferenceModule({ prisma: t.prisma, ..., importers, fetchImpl, nightly: false })` (see `reference-sync.test.ts`).
7. When running the built app from a path containing a dot-folder (such as a `.claude/worktrees/...` checkout), Express `sendFile` answers 404/500 for `index.html` (the `send` library ignores dotfile paths). Set `WEB_DIST_DIR` to a copy outside it for local checks; a normal install path is not affected.

## 7. Decisions and deviations

- **Open Food Facts CSV instead of JSONL/Parquet** (1.56 GB vs 14.0 GB / 7.8 GB): same filter, same result; JSONL stays available.
- **Live BarcodeOfIsrael hits are not stored** in the table (lookups stay read-only); they are cached in memory for an hour. Storing them (ODbL allows it) is an easy follow-up if wanted.
- **`POST /sync` is asynchronous (202)**; the page polls. A real import takes minutes.
- **Lookup returns the first live hit** (not both live sources): it spares the WizStore budget. The local table is the only place where several sources are merged.
- **Retention rule for stale rows** (complete runs only) and "an empty result is an error" protect against a changed export format wiping the table.
- Source switches are the existing `AppSetting` keys; `ReferenceSource.enabled` mirrors them at sync time.
- No new dependencies were added (zip reader, CSV reader, XML item reader and robots.txt parser are small in-house code).

## 8. Known limits / follow-ups

- Price-file names from Carrefour are cut at 20-30 characters; the fullest name seen across chains wins, but a Carrefour-only product keeps its short name.
- A GS1 check digit plus the prefix filter still lets through some internal codes of 12-13 digits: they are suggestions only, and a wrong one would need a scan of exactly that number.
- The price hint is the median across 1-3 files (a few stores), not a national price.
- Cerberus chains (Rami Levy, Yochananof, Osher Ad, Tiv Taam...) are not included (see section 3).
- WizStore: the first real call is still to be made by the owner once a key exists.
