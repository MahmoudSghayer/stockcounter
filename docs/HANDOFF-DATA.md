# Data expansion handoff: barcode coverage

Branch `claude/data-expansion-9012cb`, on top of `main` at `38d20e1`. Builds on `docs/HANDOFF-E.md` (the reference module) and
changes parts of it; where the two differ, this file is the newer one. Owner rules kept: free sources only, personal
non-commercial use, no scraping, every site's terms and robots respected, a retail price is only a hint, everything works
offline once synced.

## 1. Result

Measured on 2026-12-09 on this laptop with a scratch copy of the live data (never the live folder). "Before" is the live
database as it was; "after" is a fresh sync into scratch.

| Source | Before (rows = distinct GTINs) | After | Notes |
|---|---|---|---|
| Israeli price files | 22,669 | **95,197** | 21 chain groups, up to 6 branches each, 734,282 items read, 38.4 MB downloaded |
| BarcodeOfIsrael export | 343 | 343 | unchanged |
| Open Food Facts | 11,202 (Israel only) | **2,908,695 when the laptop slept at 77%**; the whole dump is about 3.7 million (estimate) | worldwide now; the Israel filter is a setting |
| Open Products Facts | 0 | **32,555** | new source |
| Open Beauty Facts | 0 | **52,926** | new source |
| Open Pet Food Facts | 0 | **12,816** | new source |
| Team products (`LOCAL`) | 0 | 2 today | grows with every product the team creates |
| **All sources, distinct GTINs** | **29,880** | **about 3.08 million** (3,079,888, with the food dump at 77%) | |

Hit rate on what the team really scanned (10 distinct barcodes, 15 scans, taken from the live audit log):

| | Before | After (food dump at 77%) |
|---|---|---|
| Found in the local tables | 4 of 10 | **7 of 10** |
| Still missing | `0000040084077`, `6223007852609`, `6253361270832`, `0009800800056`, `7290119349616`, `5000299295021` | `6223007852609`, `6253361270832` (prefixes 622 and 625, Egyptian-region), `7290119349616` (Israeli prefix, unknown to every source) |

Found now: `0000040084077` (Kinder Riegel / פררו-קינדר אצבעות), `0009800800056` (Nutella & GO / נוטלה טו גו), `5000299295021` (The
Glenlivet 15, also learned from the product the team entered by hand). The last 23% of the food dump and the UPCitemdb live
fallback may find more of the three that remain; that was not measured.

Size and speed (3,105,358 rows, the food dump at 77%): the reference database is **730 MB** (table 429 MB, the
`(gtin, source)` index 128 MB, the `source` index 81 MB, the two search indexes together 91.5 MB: world 88.3 MB, everyday
3.2 MB). A full dump would be about 0.9 GB (estimate). The app database (and so every backup) gets smaller, from 15.2 MB to
2.1 MB on the live copy: see section 5.

| Measured on 3.1 million rows | p50 | p95 | worst |
|---|---|---|---|
| Barcode lookup, barcode in the table (2,000) | 0.30 ms | 0.57 ms | 3.6 ms |
| Barcode lookup, barcode not in the table (500) | 0.06 ms | 0.11 ms | 2.9 ms |
| Name search, `searchByName`, 22 mixed Hebrew and English queries | 3.7 ms | 35.7 ms | 41.5 ms |

The name-search p95 is driven by the two queries that find nothing (`xqzvwk`, `מכסרות`): they run every pass including the
last-resort substring scan over the everyday sources (34 to 41 ms). Normal queries take 0.5 to 7 ms. Whole-table counts
(`countAllRows`, 225 ms) are used only by the CLI `status`, not by any request. The start-up index check takes 1.1 s once the
file is cold, 0.1 s afterwards.

Sync times on this line (scratch, the real network): price files 415.6 s, BarcodeOfIsrael 2.0 s, Open Products Facts 5.0 s,
Open Beauty Facts 6.4 s, Open Pet Food Facts 2.3 s. The food dump (1.56 GB) was not finished: it reached 77% before the laptop
slept, so its total time is an estimate of about 15 to 20 minutes. Write speed on the 3-million-row file: 8,700 new rows per
second, 17,000 per second for rows that did not change (28.7 ms per 250-row batch).

## 2. What changed

| Piece | Where |
|---|---|
| The catalogue moves to its own SQLite file `stockcounter-reference.db` (next to `stockcounter.db`), same migrations | `data-db.ts`, `config/env.ts` (`referenceDatabaseUrl`), `server.ts` |
| Migration `20261208120000_reference_scale`: `seq` row id, `UNIQUE(gtin, source)`, two search indexes (`BarcodeReferenceFts` for the everyday sources, `BarcodeReferenceFtsWorld` for the four Open Facts catalogues) and their triggers. Only reference tables | `prisma/migrations/` |
| Price files: 21 chain groups over 5 portal families, several branches per chain, stop rules, a 60-day memory, resumable downloads | `import/price-files-source.ts`, `import/portals/*`, `import/download-cache.ts` |
| Open Food Facts worldwide plus Open Products, Beauty and Pet Food Facts, one importer each | `import/off.ts` |
| `LOCAL`: products the team creates teach the table | `import/local.ts`, `products/service.ts`, `module.ts` |
| UPCitemdb live fallback | `live/upcitemdb.ts`, `live/usage-counter.ts` |
| Scheduler: 03:30 and 08:30 slots plus a catch-up after a start | `sync/scheduler.ts`, `sync/manager.ts` |
| Settings and Reference data page: new sources, branches per chain, Israel filter, UPCitemdb budget | `packages/shared`, `apps/web/src/features/{settings,reference-data}` |

## 3. Israeli price files

Public pages only, no login. Generic User-Agent `StockCounter/1.0 (personal, non-commercial)`, one request at a time with a
pause between requests, robots.txt read where a site has one. A branch is skipped when it adds under 2% new barcodes
(`reference.priceFile.minStoreGainPercent`, default 2) and no chain reads more than `reference.priceFile.maxStoresPerChain`
branches (default 6). A barcode that left the sampled shelves is kept for 60 days before it is forgotten, so a different
sample of branches on another day does not make the table shrink and grow. Downloads are cached in `DATA_DIR\tmp` and a
half-written file is never reused, so a run that dies is resumed instead of repeated.

Growth per chain, in the order they ran (new = barcodes the earlier chains did not have; the total is 95,164 new barcodes
from 734,282 items):

| Chain | Portal | Branches | New GTINs |
|---|---|---|---|
| Shufersal (online store 413 plus 2 branches) | prices.shufersal.co.il | 3 | 14,714 |
| Carrefour (Mega publishes here too) | prices.carrefour.co.il | 6 | 9,907 |
| Be pharmacies (Shufersal) | prices.shufersal.co.il | 6 | 2,771 |
| Super-Pharm | its own page | 6 | 8,020 |
| Victory | laibcatalog.co.il | 6 | 3,703 |
| Mahsanei HaShuk | laibcatalog.co.il | 5 | 5,291 |
| H. Cohen | laibcatalog.co.il | 4 | 2,776 |
| Hazi Hinam | its own page | 3 | 5,040 |
| Netiv HaHesed | its own page | 6 | 2,954 |
| Wolt Market | its own page | 4 | 2,404 |
| City Market (the shops page) | its own page | 4 | 27,898 |
| Good Pharm, King Store, Maayan 2000, Super Sapir, Super Berekat, Shefa Birkat HaShem, Shuk HaIr, Zol uBegadol, K.T. Marketing, City Market | binaprojects.com shops | 4 to 6 each | 2,507, 2,546, 522, 969, 450, 696, 314, 568, 667, 447 |

The later chains add under 1% each, which is where "marginal gain under about 2%" says to stop adding chains.

Not used, and why:
- **Cerberus chains** (Rami Levy, Osher Ad, Yochananof, Tiv Taam, Keshet, Freshmarket, Dor Alon, Stop Market, Politzer, SuperCofix)
  and the chains behind a password (SalachD, yuda_ho, Paz_bo). They need a login. In an earlier step one login attempt on
  url.publishedprices.co.il was **blocked by the environment's permission classifier**; I did not retry it, look for another route
  or ship unverified login code. To add them, the owner (or the session that holds that authority) has to allow the test.
- The government's chain list page answers 403 (Cloudflare); it was not worked around. Quik does not resolve. Meshnat Yosef was
  skipped (no stable listing). Two City Market shops (Givatayim, Kiryat Ono) publish stale files and are ignored.
- Victory, Mahsanei HaShuk, H. Cohen and Netiv HaHesed list **no PriceFull files between midnight and the early morning**, so the
  price files run in the 08:30 slot, and a sync at night finds nothing for them. That is not an error.

## 4. Open Facts, learning, live fallback

- **Open Food Facts worldwide.** The CSV export (1.56 GB, the smallest official one) is streamed: download, gunzip, filter, write.
  A valid GTIN and a non-empty name are required. The CSV has **no per-language name columns**, so Hebrew is preferred by script
  detection (a name with Hebrew letters becomes `nameHe`, anything else `nameEn`), not by a language tag. ODbL attribution is shown
  in the app. A download that is cut off is an error and removes nothing, never "the whole catalogue". `reference.openFoodFacts.israelOnly`
  (default off) brings back the old Israel-only filter. Weekly.
- **Open Products, Beauty and Pet Food Facts**: the same ODbL dump pattern, each its own source with its own switch, rows and attribution.
- **`LOCAL`**: every product the team creates, renames or gives a pack barcode teaches one suggestion (name, pack size, never a price)
  that ranks first, learned at once in the background and rebuilt daily from the products. Products of a session in the trash teach
  nothing (it follows `main`'s soft delete) and are learned again when the session is restored.
- **UPCitemdb** (electronics, chargers, cables, imported goods): the free trial endpoint only, no key, no account. Its terms
  (read 2026-12-07) allow 100 requests a day and 6 a minute per IP and a licence for the user's own operations; this app asks at most
  90 a day, 5 a minute, **stores nothing** (an in-memory cache, a day for a hit, an hour for a miss), reads only title and brand, and
  shows the attribution. **It is on by default, and turning it on means accepting UPCitemdb's terms for this PC; the owner can switch
  it off on the Reference data page** (Settings, "UPCitemdb"). It is asked last, only when every local table and the other live sources
  found nothing.
- Not done: **GS1 Israel** (still a "Not configured" slot). **WizStore**: the live server already has the WizStore switch on with
  a daily budget of 999 (the setting says so); a key was not in my hands.

## 5. Safety and where things live

- `DATA_DIR\stockcounter-reference.db` holds the catalogue. **It is not part of the backups**: millions of rows that can be downloaded
  again must not swell every backup, and "Update all" on the Reference data page rebuilds it. `DATA_DIR\stockcounter.db` still holds
  everything real (inventory, users, settings, audit).
- On the first start of this version the 34,214 rows the app database already held are copied into the new file (1 s on a copy of the
  live data). Only once the new file holds every one of them, the app database's old copy is **emptied and compacted**
  (`retireLegacyReferenceRows`), because every backup would otherwise keep carrying it. On the copy of the live data the app
  database went **from 15.2 MB to 2.1 MB** with users, products and the audit log unchanged (integrity check ok), so each backup is
  now about 2 MB. With fewer rows in the new file the old copy is left alone. The log says `[reference] removed the old copy of ...`.
- The one migration only touches reference tables. Back up first anyway (`npm run backup`): the copy of live data used for the test
  above came from the same online-backup call.
- Imports run in batches of 250 rows per transaction on their own connection and yield to the event loop between batches, so a
  running sync stalls the app by at most one batch (about 30 ms).
- **Catch-up after a start.** The PC sleeps at night and misses both daily slots, and a new version brings sources that never ran,
  so 3 minutes after the server starts the scheduled job runs once for the sources that are due. It leaves out a source whose last
  run failed (so a broken download is not repeated at every start) and **the 1.5 GB Open Food Facts dump, which keeps to its
  03:30 slot** (or "Update all"). The small sources add up to about 70 MB. A server that starts at boot is up before the Wi-Fi
  is, and the Wi-Fi here dropped and re-authenticated five times within a minute of a test (the first attempt of a one-shot
  catch-up found no network and silently did nothing), so **while offline it tries again every 5 minutes for up to an hour**,
  quietly, and stops as soon as it has run.

## 6. Deploying this version

1. `npm run backup` in the main folder, then fast-forward the main folder to this branch, `npm install` (nothing new is added), `npm run build`.
2. Restart the server once, from Settings, "Restart server" (admin). The first start applies the migration, creates the new file and
   moves the rows over; check the log for `[reference] moved 34214 reference rows into their own database file`.
3. Three minutes later (or once the network is up) the small sources fill by themselves; the food dump runs at 03:30, or press
   "Update all" on the Reference data page. Download sizes: price files 38 MB, Open Food Facts 1,560 MB, Open Products 6.7 MB,
   Beauty 20.7 MB, Pet Food 3 MB.
4. **Use an unmetered connection for the first food-dump download.** On 2026-12-09 the laptop was on the owner's iPhone hotspot and
   Windows still reported the connection as "Unrestricted", so the app cannot tell. If the laptop is moved to a hotspot, set that
   connection as metered in Windows and switch Open Food Facts off in Settings until it is back on the home network.

## 7. Known limits and follow-ups

- The Reference data page still says the BarcodeOfIsrael export is "Off by default"; its default is on (stale text from `HANDOFF-E.md`).
- The live app database has an active user named `admin`, the name the dev seed uses (`docs/HANDOFF-INTEGRATION.md` says to change
  that password before real use). I did not try it. The owner should confirm the password was changed.
- Name search over the world catalogues returns unranked candidates re-ranked by word match; a very common single word can surface a
  poor first hit. It is a suggestion list, always confirmed by a person.
- A wrong 12/13-digit internal shop code that passes the check digit can still become a suggestion (see `HANDOFF-E.md` section 8).

## 8. Tests

`npm run verify` is green: shared 35, server 522, web 295 (852). The web suite times out a few unrelated tests (analytics, users,
photo decode) when the laptop is busy, for example right after a boot; run on its own it passes. New: `apps/server/test/reference-expansion.test.ts` (team learning, the
separate file, price branches and the 60-day rule, resumable downloads, the Open Facts catalogues and a cut-off download, UPCitemdb
budget and back-off, the portal parsers), `reference-sync.test.ts` (catch-up), `packages/shared/test/reference.test.ts` (new
sources and defaults), and the web tests for the new settings and the UPCitemdb card.
