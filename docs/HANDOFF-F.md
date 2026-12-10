# Handoff F: Undo, search by name in the scanner, home-screen icon

Three worker-facing features of the Scanner page. No database migration. No new server endpoint.

## 1. Undo the last count

**What a worker sees.** After every +1 / custom number / pack (ADD or REMOVE) from the quantity panel, the green banner shows a big
**↩ ביטול / Undo** button for **10 seconds** (`UNDO_WINDOW_MS` in `ScannerPage.tsx`), or until the next scan or the next action
(search, "+"), whichever comes first. Undo shows "בוטל / Undone · name · total N" and no button again (no "undo the undo").
SET and CORRECT have no Undo (they have their own flow).

**An undo is a new, opposite event; analytics net out.** The original `QTY_ADD`/`QTY_REMOVE` event is NOT deleted or edited. Undo
sends the exact opposite relative op (same product, same amount, new `clientOpId`) which is audited as a normal `QTY_REMOVE`/
`QTY_ADD` with `meta.undoOf = <id of the original event>`, attributed to the same worker. Totals, per-worker counts and any
analytics that sum the events therefore net to zero; anything that counts events (not quantities) sees two.

**Server (`apps/server/src/modules/products/service.ts`, `verifyUndo`).** `addRemoveQuantitySchema` (ADD/REMOVE only) takes an
optional `undoOf` = the `clientOpId` of the original op. The server finds the original in `ProcessedOperation` and refuses (nothing
is written) unless: it exists (422 `UNDO_NOT_FOUND`), it is the SAME user's (403), same product + opposite action + same amount
(422 `UNDO_MISMATCH`), and it was not undone before (409 `UNDO_ALREADY`; a retry of the SAME undo is idempotent as usual). The
negative guard still applies: if someone else lowered the quantity so the reversal would go below zero the answer is 422
`NEGATIVE_QUANTITY` and the app says "Cannot undo ... Nothing was changed".

**Offline (`apps/web/src/offline/engine.ts`, `undoQuantity`).**
- The original is still in the queue and was never sent (`state` pending, `attempts` 0, not `maybeSent`) or is a kept error:
  Undo removes it from the queue. Nothing is sent. The banner says "Undone" with the restored total.
- Otherwise the opposite op is queued (or sent at once when online) with `undoOf`. The queue is ordered, so the original reaches the
  server first.
- `maybeSent` (new optional flag on a queued op) marks an op queued after a network failure: the request may have reached the
  server although the response was lost, so such an op is NOT dropped by Undo (that could leave the server count one too high).

## 2. Search by name in the scanner

A search button next to "+" opens `NameSearchSheet`. Any part of a name in Hebrew, Arabic or Latin letters (rambo = ראמבו = رامبو):
the same phonetic keys as the catalog autocomplete (`phoneticKeys` in `@stockcounter/shared`).

- **Order:** products in the ACTIVE count (phone's own copy, `Catalog.search` in `offline/catalog.ts`: exact > prefix > words >
  contains > barcode > sound), then the shop's CATALOG, then earlier counts (`GET /api/catalog/suggest`, sources CATALOG and
  COUNT; REFERENCE data is not shown). A suggestion whose barcode is already in the count is shown once, in the first group.
- **Tap a product of the count:** the quantity panel opens as after a scan. **Tap a catalog / earlier-count product:** the shared
  new-product form opens prefilled (name, unit, price, barcode) with a note; confirming adds it to the count, then the panel opens.
- **Offline:** only the active count; a note says so; the server is not asked.
- **Gun mode:** while the sheet is open the barcode field lets go of the focus (the sheet counts as an open sheet), the search box
  takes it, and when the sheet closes the barcode field gets it back. A digits-only text of 6+ digits plus Enter in the search box is
  taken as a barcode scan.

## 3. Home-screen icon

`apps/web/public/manifest.webmanifest` (name "ספירת מלאי", short "ספירה", `start_url` `/scanner`, standalone, rtl, he), icons in
`apps/web/public/icons/` (192/512 "any" and "maskable", `apple-touch-icon` 180), the iOS meta tags in `apps/web/index.html`. Helmet's
CSP got `manifest-src 'self'` (`apps/server/src/app.ts`); icons are same-origin so `img-src 'self'` already covers them. **No service
worker.** The install prompt may not appear on the untrusted certificate / plain http: workers use "Add to Home Screen" (steps in
`docs/PHONE-SETUP.md` and the in-app Help page). Icons are drawn as SVG and rendered by `node scripts/make-icons.mjs`
(`CHROME_PATH` selects a Chromium / chrome-headless-shell when Playwright's own is not installed).

## Tests

- `apps/server/test/undo.test.ts` (opposite op, audit meta and user, packs, other worker refused, negative, once only, mismatches, SET),
  `apps/server/test/manifest-served.test.ts` (content-type `application/manifest+json`, icons and sizes, CSP).
- `apps/web/test/undo-engine.test.ts` (queue removal, opposite op, sent offline, lost response, `searchActive`),
  `apps/web/test/undo-search-ui.test.tsx` (banner, 10 s window, next-action clears it, SET, negative message, offline unsent / sent,
  search languages, order, both tap flows, offline, gun mode, Hebrew), `apps/web/test/manifest.test.ts`.
