# Session B handoff: inventory screens

Branch `claude/wave2b-inventory-573496`, cut from `wave1-foundation`. Everything here is web-only: **no server, Prisma, shared-package, router, nav or `components/*` file was touched.** The existing API and shared components are used as `docs/WAVE1-HANDOFF.md` describes.

## What exists

| Area | Route | What it does |
|---|---|---|
| Dashboard | `/` | Active session card (products, units, ₪ value), big Scan and Products actions, "your activity today", a live recent-activity feed, and an empty state with a "Start a session" button when no session is ACTIVE. |
| Products | `/products` | Active session only. Search (name or barcode), kind filter, sort + order, 30 per page, ₪ unit price and total value, a one-tap "Count" button that opens `QuantityActionSheet`. State lives in the URL (`?q=&kind=&sort=&order=&page=`) so Back from a product restores it. |
| | `/products/new` | `ProductForm` (single, standalone pack, pack of an existing product). `?barcode=` prefills the barcode (the scanner can link here). |
| | `/products/:id` | Every barcode and linked pack (add by barcode + units per pack, remove after a confirmation), edit name and price with `expectedVersion`, big ±1 buttons, the full sheet (Add N / Set / Correct with a reason, packs + singles), this product's audit history (admin). Read-only banner for a product of a completed or archived session. |
| Sessions | `/sessions` | All sessions with status and totals, status filter, "New session". `?new=1` opens the create sheet (the dashboard and products links use it). |
| | `/sessions/:id` | Totals, complete / reopen / archive (each behind a confirmation with an optional reason; server refusals are shown in the sheet), "new session based on this one", a link to `/excel?session=<id>`, and the session's product list (read-only unless ACTIVE). |
| Activity log | `/activity` | Admin only (the audit API is admin-only; others see "Not allowed"). Presets today, yesterday, last 7, last 30, custom (day boundaries in Asia/Jerusalem), user, action (one action or a whole category), exact barcode, free text, pages of 30, columns Time, User, Action, Product, Previous, New (table on desktop, cards on phones). Live prepend. |
| | `/activity?event=<id>` | The detail drawer (every field, plus the other rows of the same `operationId`). Also `?productId=`, `?barcode=`, `?session=` start the log scoped to that product, barcode or session (30 days). |

## Admin and worker roles (owner requirement, added during the build)

`useAuth().user.role` is `ADMIN` or `COUNTER` (the worker). `products/kit/useIsAdmin.ts` is the one check.

| | Worker (`COUNTER`) | Admin |
|---|---|---|
| Scan, count (every quantity operation, packs), create products, edit names and prices, view products | yes | yes |
| Dashboard, sessions list and session detail | read-only | yes |
| Start (create or clone), complete, reopen, archive a session; the Excel link on a session | hidden, with a small "Only administrators can…" hint | yes |
| Activity log, product audit history, "your day" numbers | "Not allowed" / not shown (they need `/api/audit`) | yes |
| "My recent actions" on the dashboard | yes (`GET /api/audit/mine?limit=20`, newest first, live-updated from the user's own events) | yes |

- A worker who opens `/sessions?new=1` just sees the list. With no active session, workers get "Ask an administrator to start a session" instead of a start button (dashboard, products, new product).
- 403s are handled: a refused session create/complete/reopen/archive shows "You are not allowed to do this." in the open sheet; a 403 on the activity log shows "You are not allowed to see this" (no retry button).
- **`/api/audit/mine` is not on this branch** (Session C adds it). Until it is merged the card sees a 404 and hides itself; there is one harmless 404 per dashboard visit. The response type used is `{ items: ActivityEventDto[] }` (the orchestrator wrote `ActivityDto`; the fields are the same sanitized ones the socket broadcasts).

## Rules this code follows

- **Writes only into the ACTIVE session.** The Count button, ±1, edit, pack links and the quantity sheet are hidden for any session that is not ACTIVE; the server still enforces it (`SESSION_NOT_ACTIVE`).
- **Server is the truth.** Search, sort, paging, totals and values come from the API; the UI never computes a quantity. A mutation's answer is patched into the cache with `patchProduct` (never replaces a newer version), and socket events do the same for other devices.
- **Idempotency.** Every mutation sends a `clientOpId` from `useClientOp()` (`products/kit/useClientOp.ts`): a network retry of the same request reuses the id, an edited request or a finished one gets a new id, so a retry can never apply twice and a changed body never hits `IDEMPOTENCY_CONFLICT`.
- **Edit conflicts.** The edit sheet remembers the product the user started from. A 409 `VERSION_CONFLICT` shows who changed it and the current values; "Refresh and save my change again" re-sends with the current version but **only the fields the user actually changed**, so another person's edit to a field the user did not touch is never overwritten.
- **Money** is integer agorot end to end (`formatILS`, `parseIlsToAgorot`). Barcodes and numbers are wrapped in `.ltr-isolate`; logical utilities (`ms-*`, `text-start`, `start-3`) are used throughout.
- Targets are at least 48 px (`min-h-12`, `size-12`+); the big ±1 buttons are 64 px.

## Things other sessions or the orchestrator must know

1. **A second socket.** `realtime/socket.ts` only invalidates `['audit']` on `activity:new` and does not expose the payload, and I may not edit it. `features/activity/stream.ts` therefore opens ONE extra read-only Socket.IO connection (reference counted: it exists only while the dashboard or the activity log is mounted). It uses the same cookie, path and websocket transport, so the server's Origin check passes. **Preferred follow-up (orchestrator, `realtime/socket.ts`):** export a tiny `subscribeActivity(listener)` fed by the existing `activity:new` handler and make `stream.ts` call it instead of `io()`; the hook's signature does not change.
2. **My audit queries are deliberately NOT under `['audit', …]`** (`activity/api.ts`, keys under `['inventory-ui', …]`). `socket.ts` invalidates the whole `['audit']` prefix on every `activity:new` of every user, which would refetch each mounted audit list once per event (18 counters scanning is a request storm). These screens update from the live feed instead and re-read from the server on a throttle (activity log 3 s after a live event, "your day" 3 s after the user's own event); a reconnect refetches all of it. Query keys for products and sessions are exactly the documented ones.
3. **`/api/audit` is admin-only**, so for a `COUNTER` user the activity log shows "Not allowed", the dashboard hides "your day" and the feed shows live events only (no history). Every UI-created user is ADMIN today, so nobody sees this yet. If COUNTER users are ever created in the UI, ask for a small non-admin endpoint (own events for today, last N events of the active session).
4. **"Units added today" pages through the audit API** (`QTY_*` events of the user, 200 per page, at most 10 pages, then it shows "at least"). Session C's analytics could offer a single aggregate endpoint; `fetchTodayStats` in `dashboard/MyTodayCard.tsx` is the one place to swap.
5. **Excel link.** Session detail links to `/excel?session=<id>`. Session D decides whether the Excel page reads that parameter; if it uses another name, change the one `Link` in `sessions/SessionDetailPage.tsx`.
6. **Scanner link.** `/products/new?barcode=<code>` opens manual creation with the barcode filled in, and `/products/:id` is the page to open after a scan.
7. **Day boundaries** use `DEFAULT_TIMEZONE` (Asia/Jerusalem) from `@stockcounter/shared`, not the `timezone` AppSetting (that belongs to session D's settings page). If that setting becomes editable, replace the constant in `activity/dateRange.ts`.
8. **Sheets and live updates.** The shared `Sheet` moves focus to its panel whenever its `onClose` prop changes identity, so a parent that re-renders (a live product update) with an inline `onClose` would pull focus out of the input the user is typing in. Every sheet in these screens therefore gets a stable callback (`products/kit/useStableCallback.ts`), and `products.test.tsx` has a regression test. The same fix belongs in `components/ui/Sheet.tsx` for the scanner's sheets (keep `onClose` in a ref inside `Sheet`); I did not touch `components/*`.
9. **Running the built app from a `.claude/worktrees/...` folder gives a 500 on `/`**: `res.sendFile(index.html)` in `apps/server/src/app.ts` ignores any path with a dot-directory. It is harmless on the real host. For browser checks I served a copy of `apps/web/dist` from a normal folder via `WEB_DIST_DIR`; passing `{ root }` to `sendFile` would remove the quirk.
10. `DataTable` is not used: it sorts and filters only the rows it is given, but products and audit rows are paged by the server (a session can hold thousands of products), so the lists are server-driven cards (and a real `<table>` on desktop for the activity log).

## Folder map (all mine)

```
features/products/   ProductsPage (routes) · ProductListPage · ProductListView (shared with session detail)
                     ProductDetailPage · ProductEditSheet · PackLinksPanel · ProductHistory · ProductCreatePage
                     api.ts · listState.ts (URL-backed list state)
                     kit/  format · states (Loading/Error/Empty/Notice/Badge) · Pagination · ConfirmSheet
                           DebouncedField · useClientOp
features/sessions/   SessionsPage (routes) · SessionListPage · SessionDetailPage · CreateSessionSheet
                     TransitionSheet · StatusBadge · api.ts
features/dashboard/  DashboardPage · RecentActivityFeed · MyTodayCard
features/activity/   ActivityPage · ActivityFilters · ActivityList · EventDrawer · EventLine
                     api.ts · describe.ts · dateRange.ts · filters.ts · stream.ts · useFreshIds.ts
i18n/{he,en}/{products,sessions,dashboard,activity}.json
test/{products,sessions,activity,dashboard}.test.tsx · inventory-utils.test.ts · helpers/{harness,factories,fake-socket}
```

The tests run the real screens against an in-memory `fetch` stub (`test/helpers/harness.tsx`): they check the exact requests (query strings, bodies, `expectedVersion`, `clientOpId`) and what the user sees. The socket is replaced by `test/helpers/fake-socket.ts`.

## Tests

`npm run verify` is green: typecheck, lint and **341 tests** (shared 25, server 176, web 140). Wave 1 had 247, so this session adds **94 web tests** in 6 files:

| File | Tests | Covers |
|---|---|---|
| `products.test.tsx` | 21 | list, search by name and barcode, kind filter, server sort, empty and no-session states, quantity through the sheet, detail (barcodes, ±1, set, negative), **edit with a 409 conflict (refresh-and-retry sends only the changed field)**, read-only for a completed session, pack link add/remove/validation, create product, focus stays in an open sheet during a live update |
| `sessions.test.tsx` | 18 | list with status and totals, status filter, create empty, **clone**, blocked by an active session, server refusals (including 403), **complete / reopen / archive with confirmations**, read-only past session |
| `activity.test.tsx` | 14 | columns and what changed, date presets and custom range, user / action / category / barcode / text filters, paging, empty / error / 403, **detail drawer with every field and the same-operation rows**, deep link, **live prepend** (matching and non-matching events, other pages), socket cleanup |
| `dashboard.test.tsx` | 7 | totals and quick actions, the user's day (scans, operations, units added), live feed, non-admin feed, empty state, paging of the day's numbers |
| `worker.test.tsx` | 15 | the worker view: no lifecycle buttons or Excel link, hints, still counting / creating / editing, **"My recent actions" renders**, live own events, 404 hides the card, activity log not allowed |
| `inventory-utils.test.ts` | 19 | Asia/Jerusalem day boundaries (winter, summer, the March clock change), presets, event descriptions, filter matching, formatters |

Browser check (built app on port 3131, seeded dev data, phone width, Hebrew RTL, dark): the dashboard, products, product detail, sessions and activity log render real data; a real quantity change appeared at the top of the open activity log live. It found and fixed two layout bugs (the ₪ value tile spilling into its neighbour at 375 px, and a bidi-garbled totals line and pack badge). Light mode and the English toggle were checked through the tests only, not by eye.
