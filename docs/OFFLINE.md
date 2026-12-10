# Offline scanning

When a phone loses Wi-Fi in the middle of a count, the worker keeps scanning. Nothing is lost, nothing is counted twice, and everything is
sent by itself when the connection is back. There is no time limit: counts wait on the phone for as long as it takes.

## For the worker (what you see)

1. **Open the Scanner page while you still have a connection** (this is the one rule, see "Limits"). The phone quietly takes a copy of the
   products in the active count.
2. **The connection drops.** The badge at the top turns red: **לא מחובר / Offline**, and a yellow note says counts are saved on the phone.
3. **Keep scanning as usual.** Camera, Bluetooth scanner and typing all work. Tap **+1**, type another amount, or use **−** to remove.
   The total on the panel includes what is waiting, marked *"Waiting to send: +N"*, and the green confirmation says *"(waiting to send)"*.
4. **A barcode that is not in the copy** (a product nobody created yet): you can still count it. It is saved with its count in the
   **"לזיהוי / To identify"** list. **Set** and **Correct** are disabled offline (they need the live quantity).
5. **The connection returns.** Everything is sent by itself, in the order you tapped. The badge goes back to green. Open the badge to see the
   **sending status** panel. For each barcode in "To identify", tap **Identify**: the normal new-product steps (suggestions, name, price,
   unit) run, and the counted quantity is added.

If something is refused by the server (see below) the badge turns red with **"Needs attention: N"**. The item is **kept** on the phone with
the reason; tap **Try again**, or show it to an admin.

## What works offline, what does not

| Offline | Needs a connection |
|---|---|
| +1, +1 pack, any amount, remove (−) of a product that is in the phone's copy | **Set** and **Correct** (they need the current version) |
| Unknown barcode: saved with a count to identify later | Creating a product, naming a unit, the price lookup, photo recognition |
| Seeing the optimistic total and the waiting list | Logging in, other pages, reports, exports |

## How it works

- **Local copy.** `GET /api/products/snapshot` returns the active session's products and barcodes. The page stores it in IndexedDB
  (`apps/web/src/offline/store.ts`) on load, on every real-time product event and on every reconnect. Offline scans are looked up there
  (GS1 variants and pack barcodes included). It holds **server truth only**; the shown total is that plus the waiting counts.
- **Queue.** Each tap creates one item *at tap time*: its own `clientOpId`, the `countedAt` time and the exact request body. The item is
  written to IndexedDB **before** the UI confirms, so a reload, a crash or a dead battery does not lose it.
  Items from different phones, users and tabs never mix: the queue is per user.
- **Sending.** On the browser's `online` event, when the socket reconnects, when the page becomes visible again (phone woke up), after any
  successful API answer, and on a timer with back-off. Items go **in order**, one at a time. A new count is queued behind older waiting ones, so
  order is kept even when the connection flaps.
- **No double counts.** The server already treats `clientOpId` as idempotent (bound to the request fingerprint). A resend after a lost answer
  has the **same id and the same body**, so the server answers with the first result and counts once. ADD/REMOVE are *relative* updates, so two
  phones counting the same product offline add up correctly when both are sent.
- **Locking.** One tab sends at a time (Web Locks, with an IndexedDB lease as the fallback for older browsers). A second tab, or the
  phone waking up mid-send, cannot send the same item in parallel.
- **Errors.** Transient problems (network, 408/429/5xx, maintenance, login expired → 401) keep the item waiting and retry with back-off. A
  definite refusal (403 permissions changed, 409 count no longer active, 404 product removed, 422 would go below zero, 400) turns the item into a
  **kept error**: it shows in the panel with a short explanation, is never dropped on its own, and can be retried. **Only an admin can delete it**
  (with a confirmation).
- **Audit.** The server stores `countedAt` in the event's `meta` (`countedAtRejected` instead if the phone's clock is more than 10 minutes in the
  future or older than 400 days). `createdAt` and every metric keep their meaning: they still describe when the server recorded the event.

## Limits (read this before relying on it)

- **The page must already be open.** There is no service worker: the phones use a certificate the browser does not trust, so a service
  worker cannot be relied on. A *full reload or a fresh open while offline cannot load the app.* Keep the Scanner page open. (Counts
  that are already waiting stay stored and are sent the next time the page opens with a connection.)
- A product created after the phone last had a connection is not in its copy: it is treated as an unknown barcode and goes to
  "To identify". When the copy refreshes and the product exists, the waiting count is applied to it automatically.
- Offline scans of a known product are not written as separate `BARCODE_SCAN` audit rows (only the count, with its `countedAt`).
  Online they still are, and a scan made offline is logged together with its count when it is sent.
- If a private/"incognito" browser does not allow IndexedDB, the panel warns that data is kept in memory only: do not close the page until
  everything is sent.
- A different person signing in on the same phone does **not** send the first person's queue: it stays with its owner.
- A removal (−) can be refused later (`NEGATIVE_QUANTITY`) if someone else lowered the quantity in the meantime. It becomes a kept error.

## Undo and search by name, offline

- **Undo** (the button on the success banner, 10 seconds): if the count is still waiting on the phone and was never sent, Undo
  simply removes it from the queue (nothing reaches the server). If it was already sent (or might have been: the connection dropped
  while it was sent), the opposite count is queued behind it with `undoOf`; the server checks it when it arrives. See
  `docs/HANDOFF-F.md`.
- **Search by name** searches the phone's own copy of the active count when offline (the shop catalog and earlier counts need the
  server); a note says so.

## Try it on a real phone

1. Open the app, sign in, open **Scanner**, wait for the green **Online** badge (the panel under the badge says how many products were copied).
2. Switch **Wi-Fi off** (or Airplane mode). The badge turns red.
3. Scan or type a known product a few times, and an unknown barcode once. The totals grow; *Waiting to send* appears.
4. Switch **Wi-Fi on**. Within a few seconds the badge turns green and the counts appear on the Products page (and in the audit log, once each).
5. Open the badge → **To identify** → **Identify** the unknown barcode.

## Tests

- `apps/web/test/offline-engine.test.ts` (queue, ordering, idempotent retry, locks, errors, identify-later, two phones, reload persistence),
  `apps/web/test/offline-ui.test.tsx` (scanner offline flow, disabled Set/Correct, badge, panel, admin-only delete, Hebrew),
  `apps/server/test/offline-sync.test.ts` (snapshot, `countedAt`, replay counted once, two phones sum),
  `e2e/offline.spec.ts` (real Chrome, `setOffline`, reload persistence): `npm run test:e2e`.
