# Session C handoff: Analytics + Users

Everything here is built and tested on branch `claude/wave2c-analytics-832278`. Session D (Excel) and the orchestrator
should read **section 2 (the exact metric definitions)** and **section 7 (things the orchestrator must do)**.

## 1. What exists

| Where | What |
|---|---|
| `packages/shared/src/analytics.ts` | the shared filter (`analyticsFilterSchema`), `AnalyticsMetrics`, every response type, `describeAuditEvent(event, lang)` (readable Hebrew/English text of an audit event), `EXCEL_CURRENCY_FORMAT`, `categoryOfAction` |
| `apps/server/src/modules/analytics/` | `time.ts` (Asia/Jerusalem maths), `filter.ts` (filter → SQL / Prisma where), `queries.ts` (all raw SQL), `service.ts` (KPIs, comparison, detail, charts, timeline), `exports.ts` (five ExcelJS reports), `router.ts` |
| `apps/web/src/features/analytics/` | dashboard (`/analytics`), user page (`/analytics/users/:userId`), URL-backed filter bar, KPI cards, ECharts charts, comparison table, timeline, export buttons |
| `apps/web/src/features/users/` | user list, create, edit, reset password, activate/deactivate with confirmation, login history, devices with revoke (`/users`, `/users/:id`) |
| `apps/web/src/i18n/{he,en}/{analytics,users}.json` | all UI strings (Hebrew is the type source) |
| tests | `apps/server/test/analytics.test.ts`, `analytics-exports.test.ts`, `helpers/{audit-fixtures,analytics-scenario}.ts`; `apps/web/test/analytics.test.tsx`, `users.test.tsx`, `helpers.tsx` |

Dependencies added: `exceljs@4.4.0` (server), `echarts@6.1.0` (web, tree-shaken: bar, line, pie, heatmap, grid, tooltip, legend,
visualMap, canvas renderer; it lives in a lazy chunk that only loads when an admin opens Analytics).

## 2. Metric definitions (exact)

Every number is an SQL aggregate over `AuditEvent` rows that match the filter. Nothing is stored or hard-coded.
One user operation can write several audit rows sharing an `operationId` (a name + price edit writes
`PRODUCT_NAME_CHANGE` and `PRICE_CHANGE`; an Excel import writes `EXCEL_IMPORT` plus one `IMPORT_PRODUCT_*` per row; a
clone writes `SESSION_CREATE`). The SQL first collapses the filtered rows to **one row per (userId, operationId, action)**
(`g` in `queries.ts`); every *count* below counts those rows, so a repeated action inside one operation counts once.

| Metric | Definition |
|---|---|
| **scans** | number of `(operation, BARCODE_SCAN)` rows. A scan never changes a quantity. `cameraScans` = those whose `method = 'CAMERA'`, `manualScans` = `method = 'MANUAL'` |
| **quantityOperations** | number of `(operation, action)` rows with action in `QTY_ADD, QTY_REMOVE, QTY_SET, QTY_CORRECTION` |
| **unitsAdded** | `SUM(qtyDelta)` over `QTY_*` events where `qtyDelta > 0` (SET and CORRECTION count by the sign of their delta) |
| **unitsRemoved** | `SUM(-qtyDelta)` over `QTY_*` events where `qtyDelta < 0`: reported as a **positive magnitude** |
| **netUnits** | `unitsAdded - unitsRemoved` |
| **productsCreated** | number of `(operation, PRODUCT_CREATE)` rows. `IMPORT_PRODUCT_CREATE`, `IMPORT_PRODUCT_UPDATE`, `EXCEL_IMPORT` and session clones (`SESSION_CREATE`) are **not** creations |
| **productsHandled** | `COUNT(DISTINCT productId)` over every filtered event that carries a product (scans, quantity, price, imports...). Globally a product two users touched is ONE product |
| **corrections** | `(operation, QTY_CORRECTION)` rows |
| **priceChanges** | `(operation, PRICE_CHANGE)` rows |
| **totalActions** | `COUNT(DISTINCT operationId)`: one user operation is one action however many rows it wrote |
| **totalEvents** | raw audit rows (`COUNT(*)`) |
| **activeHours** | `COUNT(DISTINCT strftime('%Y-%m-%dT%H', createdAt))`: the UTC clock hours in which the user has at least one filtered event |
| **avgScansPerHour** | `scans / activeHours`, rounded to 2 decimals, `null` when `activeHours = 0` |
| **sessionsParticipated** | `COUNT(DISTINCT countSessionId)` over filtered events that carry a session |
| **firstActivityAt / lastActivityAt** | `MIN` / `MAX(createdAt)` of the filtered events |

Global KPIs: the additive metrics (`scans`, `cameraScans`, `manualScans`, `quantityOperations`, `unitsAdded`, `unitsRemoved`,
`productsCreated`, `corrections`, `priceChanges`, `totalActions`, `totalEvents`, `activeHours`) are the **sum of the per-user
values**, so the comparison table always adds up to the global card. `productsHandled`, `sessionsParticipated`, `firstActivityAt`
and `lastActivityAt` are computed over all users together. Global `avgScansPerHour` = total scans / total (person) active hours.
Inventory value (`inventory`) is **not** an event total: it is the current stock of one session, `Σ quantity × unitPriceAgorot`
computed in SQL as integers, for the filtered session, else the ACTIVE one, else the newest; the date filter does not apply to it.

Filtering by `action` restricts *every* metric to those events (filter `action=QTY_ADD` and `scans` is 0).

### Time handling
- Presets are **calendar days in the business timezone** (`app.timezone` setting, default `Asia/Jerusalem`), today included:
  `today` = [00:00 today, 00:00 tomorrow), `yesterday` = [00:00 yesterday, 00:00 today), `last7` = today and the 6 days before,
  `last30` = today and the 29 days before. Boundaries are real local midnights, so the 23-hour (spring) and 25-hour (autumn) days
  are exact. `from`/`to` as `YYYY-MM-DD` cover whole local days; as ISO datetimes they are exact instants (`from` inclusive,
  `to` exclusive). No date = all time.
- SQL buckets by UTC hour (`strftime('%Y-%m-%dT%H:00:00Z', MIN(createdAt))` of the operation's first row, so all rows of an
  operation land in one bucket). `service.ts` converts each bucket to a local day / weekday / hour with `Intl` (DST-safe: Israeli
  offsets are whole hours, so a UTC hour is exactly one local hour). Weekday 0 = Sunday.
- Date comparison in SQL uses `unixepoch("createdAt")` (second resolution); the audit list/timeline `where` uses Prisma `Date` bounds.
- All raw `COUNT/SUM` results go through `num()` (BigInt → number).

## 3. API (`/api/analytics`, admin only, all GET)

Shared filter on every endpoint (query string): `preset` (`today|yesterday|last7|last30`) **or** `from`/`to`; `userId`;
`countSessionId`; `action` (one or comma-separated list); `barcode`. `preset` together with `from`/`to` is 400; `from > to` is 400.

| Route | Answer |
|---|---|
| `/kpis` | `{ range, users:{registered, activeAccounts, withActivity}, metrics, inventory }` |
| `/users?sort=&order=` | `{ range, rows:[{ user, metrics }] }`: every registered user (zeros included), server-side sort by `USER_COMPARISON_SORT_KEYS` (default `totalActions desc`) |
| `/users/:userId` | `{ range, user, metrics, charts }`: the user page (SPEC §11C) |
| `/users/:userId/timeline?order=&page=&pageSize=` | paged `TimelineEntry[]` (readable: use `describeAuditEvent(entry, lang)`) |
| `/charts` | `{ range, charts }`: `scansPerUser`, `daily` (zero-filled per local day), `hourOfDay` (24), `actions` (distinct operations per action), `categories`, `heatmap` (weekday × hour) |
| `/exports/:report` | `.xlsx` for `user-comparison`, `user-activity` (needs `userId`), `audit-log`, `daily-scans`, `inventory-summary`; extra `lang=he|en` (else `Accept-Language`, else `he`) |
| `/ping` | kept because Wave 1's `auth.test.ts` requests `/api/analytics/ping` |

## 4. Excel exports (SPEC §11G)

`buildReport(ctx, report, filter, lang)` in `exports.ts` returns `{ buffer, rows, filename }`. Every sheet is a table: bold header
row, **frozen** (`ySplit: 1`), **autofilter** over the whole table, explicit column widths, `rightToLeft` sheet view when `lang = 'he'`
(all sheets, including "Report info"). ₪ cells are numbers in **shekels** (`agorot / 100`) with `EXCEL_CURRENCY_FORMAT` (`"₪"#,##0.00`);
counts `#,##0`; averages `#,##0.00`; timestamps are the Israel wall clock stored as a floating date with `yyyy-mm-dd hh:mm:ss`.
Each export writes a `REPORT_EXPORT` audit event (`meta: { report, rows, lang, filter }`) **before** the file is sent, in its own transaction,
so there is no unaudited export. An audit-log / user-activity export above `MAX_AUDIT_EXPORT_ROWS` (100 000) is refused with 422.

**For session D** (the "User Analytics" sheet of the inventory export, SPEC §13): do not re-implement the metrics. Import
`getUserComparisonRows(ctx, filter)` from `../analytics/service.js` (and `resolveFilter(ctx, query)` from `../analytics/filter.js`);
each row is `{ user, metrics }` with exactly the columns of SPEC §11B. `labelsFor(lang)` and the column builders in `exports.ts` hold the
Hebrew/English headers. Use `EXCEL_CURRENCY_FORMAT` from `@stockcounter/shared` so every workbook formats ₪ the same way.

## 5. Web

- The filter lives in the URL (`useAnalyticsFilter`): a reload, a shared link and dashboard → user page → back keep it. Default is `last7`;
  `preset=all` means no date limit. KPI cards, all charts and the comparison table are queried with the same filter object.
- Charts: `chartOptions.ts` (pure option builders, unit-tested) + `EChart.tsx` (one instance, resize observer, dispose). Dark/light colours,
  RTL (value axes of horizontal bars grow from the right, y axes on the right, tooltips right-aligned; time still runs left to right).
  ECharts' own `aria` description is turned off: it is English-only and replaced the translated `aria-label`.
- `DataTable` (existing component) provides sorting and search for the comparison table; clicking a row opens `/analytics/users/:id` with the filter kept.
- Users: all calls are the existing `/api/users` endpoints. Deactivate and revoke ask for confirmation; you cannot deactivate yourself (the server refuses too).
- Pages were checked in the built app (`npm run build`, server on port 3232) in the browser pane, **through DOM queries only**: the pane was hidden, so screenshots timed out and nothing was judged visually. Verified that way: Hebrew RTL, 375 px width (no horizontal overflow on the dashboard, a user's analytics page and a user's account page), real aggregates from demo events, 6 chart canvases with the expected series, the readable Hebrew timeline, live Excel downloads (valid `.xlsx` zips). A visual pass on the charts (colours, spacing, dark mode) is still worth doing by eye.

## 6. Tests (all green with `npm run verify`)

- Server (+29): hand-built event fixtures with known totals (`analytics-scenario.ts`): a scan + add 20 = 1 scan, 1 quantity op, 20 units; imports and
  clones are not creations; duplicate rows in one operation count once; an operation straddling an hour boundary stays in one bucket;
  comparison rows equal user details and sum to the global KPIs; every filter; Israel-midnight edges (`23:59:59` / `00:00:00`); today / yesterday /
  last7 around the spring (23 h) and autumn (25 h) clock changes; the 25-hour day as chart series; admin-only; exports read back with ExcelJS
  (values, number formats, frozen header, autofilter, RTL, `REPORT_EXPORT` event).
- Web (+28): URL filter round trip, chart option builders (RTL and dark/light), the dashboard follows every filter change in all three queries, the table sorts and
  searches and opens a user page that keeps the filter, export download; users: list/search, create (validation, taken username, request body), edit, reset password,
  deactivate/activate with confirmation, no self-deactivation, devices + revoke, login history, Hebrew RTL. The jsdom tests mock only `fetch` (and the canvas wrapper).
- Roles (section 8): server `roles.test.ts` (+16: the Worker permission matrix over 29 routes, what a Worker can do, `audit/mine`, role changes, last admin); web `roles-routes.test.tsx` (+13) and 6 more cases in `users.test.tsx`.
- Totals: shared 25, server 221, web 93 = **339** (Wave 1 started at 247).

## 7. Things the orchestrator must do / know

1. **`package.json` and `package-lock.json`** changed (`exceljs` in `apps/server`, `echarts` in `apps/web`). Session D will also add `exceljs`: expect a trivial conflict; re-run `npm install` after merging.
2. **Shared `Sheet` component bug (not mine to edit)**: `components/ui/Sheet.tsx` re-runs its focus effect whenever `onClose` changes identity, which moves the focus out of an input after every keystroke if the parent passes a fresh callback. My sheets pass stable callbacks. Other sessions that put forms in a `Sheet` (A, B, D, E) must do the same, or `Sheet` should hold `onClose` in a ref.
3. **Wave 1 limitation seen while testing**: `app.ts` serves `index.html` with `res.sendFile(join(webDist, 'index.html'))`; Express `send` returns 404 for an absolute path that contains a dot-directory, so the built app 500s on `/` when the repo sits under `.claude/worktrees/...`. It works under `C:\Users\Ma7mud\Desktop\claude\StockCounter`. A fix would be `sendFile('index.html', { root: webDist })`. I worked around it with `WEB_DIST_DIR`.
4. **Indexes**: none needed. The existing `AuditEvent` indexes are enough for a local database; the aggregates scan the filtered range once per query (about 10 queries per dashboard). If a database ever holds millions of events, add `@@index([userId, action, createdAt])`; that is a report, not a migration.
5. **Interpretation to confirm**: the brief says "Total actions = all events by that user" and also "never double-count rows that share an operationId". I count `totalActions` as **distinct operations** (an import with 500 per-row events is 1 action) and expose the raw row count as `totalEvents`. Both are in the API, the cards and the Excel reports; tell me if "events" should be the headline instead.
6. `AUDIT_ACTIONS`, the schema, migrations and `components/*` are untouched. After the owner's Worker-role requirement (section 8) I also made small edits in Wave 1's `users`, `count-sessions` and `audit` modules, `app.ts`, `router.tsx` and `nav.ts`, exactly as listed there.
7. Session B's activity log can reuse `describeAuditEvent(event, lang)` from `@stockcounter/shared` for readable lines (it accepts the `TimelineEntry` fields; an `AuditEventDto` needs `targetUserName`, `reportName`, `previousName`, `newName`, `countSessionName` mapped like `toTimelineEntries` in `service.ts`).
8. Data folder `data/` and `.env` in the worktree are git-ignored; nothing from the demo-data script is committed.

## 8. Roles: Admin and Worker (owner requirement, added after the first handoff)

Roles are `ADMIN` (UI: **Admin / מנהל**) and `COUNTER` (UI: **Worker / עובד**). New accounts are Workers: the users API takes a `role`
on create and edit, and `createUserSchema` defaults it to `COUNTER` (`create-admin` and the dev seed pass `ADMIN` explicitly). The role
is read from the user row on every request, so a promotion or demotion applies to the very next request of an open session.

### Permission matrix

| Capability | Admin | Worker | Enforced by |
|---|:-:|:-:|---|
| Log in, see own account (`/api/auth/*`) | yes | yes | `requireAuth` |
| Scan (`/api/scan`), AI recognition (`/api/ai`), reference **lookup** and **search** (`/api/reference/lookup`, `/search`) | yes | yes | `requireAuth` |
| Count: ADD / REMOVE / SET / CORRECT, including packs (`POST /api/products/:id/quantity`) | yes | yes | `requireAuth` |
| Create products with a price, add / remove pack links | yes | yes | `requireAuth` |
| Edit product names and prices (`PATCH /api/products/:id`) | yes | yes | `requireAuth` |
| View products, the dashboard, the inventory sessions list and one session (`GET /api/products*`, `GET /api/count-sessions*`) | yes | yes (read-only) | `requireAuth` |
| See **own** recent actions (`GET /api/audit/mine?limit=50`) | yes | yes | `requireAuth` only (own rows, sanitized DTO) |
| Create, complete, reopen, archive inventory sessions (`POST /api/count-sessions…`) | yes | **no** | `requireAdmin` on those four routes |
| Users: list, create, edit (incl. role), reset password, activate / deactivate, login history, devices (`/api/users*`) | yes | **no** | `requireAdmin` at the mount |
| Analytics and its Excel reports (`/api/analytics*`) | yes | **no** | `requireAdmin` at the mount |
| Full activity log (`GET /api/audit`, `/api/audit/:id`) | yes | **no** | `requireAdmin` at the mount |
| Settings (`/api/settings*`), backups (`/api/backup*`) | yes | **no** | `requireAdmin` at the mount |
| Excel import and export (`/api/excel*`) | yes | **no** | `requireAdmin` at the mount (changed from `requireAuth`) |
| Reference data: sources, status, sync (`/api/reference/sources`, `/status`, `/sync`) | yes | **no** | `requireAdmin` inside the router |

Web: `app/nav.ts` marks Activity Log, Excel, Analytics, Reference data, Users and Settings `adminOnly`; `app/router.tsx` puts all six routes
inside the existing `RequireAdmin` group. A Worker opening one of those URLs gets the friendly "Not allowed / admins only" page, and the links
are not in the sidebar, tab bar or "More" sheet. A Worker keeps Dashboard, Scanner, Products and Inventory sessions.
Session B: hide the create / complete / reopen / archive buttons for Workers with `useAuth().user?.role === 'ADMIN'` (the server answers 403 anyway) and call
`GET /api/audit/mine` for the dashboard's "my recent actions".

### What changed (all small, for the merge)
- `packages/shared/src/users.ts`: `createUserSchema.role` defaults to `COUNTER`; `updateUserSchema` accepts `role`.
- `packages/shared/src/audit.ts`: `ActivityDto` (alias of `ActivityEventDto`), `myActivityQuerySchema`, `MyActivityResponse` (additive).
- `apps/server/src/modules/users/service.ts`: `updateUser` handles `role`; the role change is part of the ONE `USER_UPDATE` event (`prevValue` / `newValue` hold the old and new role next to any name change). The 422 answers that protect the last admin carry `details.reason` (`LAST_ADMIN`, `SELF_DEACTIVATE`).
- `apps/server/src/modules/count-sessions/router.ts`: `requireAdmin` on create / complete / reopen / archive.
- `apps/server/src/modules/audit/{service,router}.ts`: `listMine`, `createAuditMineRouter`.
- `apps/server/src/app.ts`: `/api/audit/mine` is mounted before the admin-only audit router; `/api/excel` moved behind `requireAdmin`.
- Wave 1 tests adjusted for the new contract: `auth.test.ts` (Excel is admin-only; `/api/audit/mine` is open), `users.test.ts` (new accounts are Workers).
- Web: `nav.ts`, `router.tsx`; users feature: role select on create and on the user page, role badge in the list, self-demotion confirmation (followed by a sign-out so the change applies), specific messages for the last-admin rule.

### Last-admin protection
- A role change that would leave no ACTIVE administrator (`ADMIN` → `COUNTER` of the only active admin) is `422 UNPROCESSABLE` with `details.reason = 'LAST_ADMIN'`. Deactivating the last active admin is refused the same way; deactivating yourself is always refused (`SELF_DEACTIVATE`).
- A deactivated admin does not count as an administrator. With a second active admin an admin may demote or deactivate another admin, and may demote themselves (the web asks first and signs them out).

### `GET /api/audit/mine?limit=50`
Any logged-in user. `limit` 1..200 (default 50), else 400. Answer: `{ items: ActivityDto[] }`, newest first, only the caller's rows (the user comes from the server session; a
`userId` in the query is ignored). `ActivityDto` is the sanitized activity row of `activity:new`: **no** `ip`, `deviceId`, `authSessionId`, `meta`.
Executable spec: `apps/server/test/roles.test.ts` (permission matrix, Worker abilities, `audit/mine`, role changes, last admin) and `apps/web/test/roles-routes.test.tsx`.

## Live count-day dashboard (admin only)

Page `/live` ("ספירה חיה" / "Live count", nav entry after Analytics) and `GET /api/analytics/live?sessionId=` (default: the ACTIVE session; none active = `session: null` and zero KPIs; a session in the trash or an unknown id = 404). A Worker gets 403 from the API and the "admins only" page in the browser. Code: `apps/server/src/modules/analytics/live.ts`, `packages/shared/src/live.ts`, `apps/web/src/features/live/`.

Everything is an aggregate over the audit events of that one session, counted over ONE row per (userId, operationId, action) like the rest of analytics. Only the counting actions matter: scans = `BARCODE_SCAN`, units = `QTY_*`.

| Number | Definition |
|---|---|
| lines | `count(DISTINCT productId)` over the worker's scans and quantity operations (KPI: over everybody, so a product two people counted is one line) |
| units | `unitsAdded - unitsRemoved` of the `QTY_*` events (net) |
| scans | `BARCODE_SCAN` operations |
| active / idle | active = last scan at most 5 minutes ago; idle otherwise (also when the worker never scanned). The browser re-evaluates it every 5 s with the same rule (`liveWorkerStatus`) |
| scans per hour, last 30 min | scans in the last 30 minutes x 2 |
| scans per hour, session | scans / hours from the worker's first scan until now (until the last scan once idle), span at least 10 minutes. Not the "average over active clock hours" of the other analytics screens: that one hides pace on a short or interrupted shift |
| chart | scans per 10-minute bucket, the last 12 buckets (2 h). Buckets are cut in UTC (`CAST(unixepoch / 600 AS INTEGER)`, the cast matters: a bound parameter makes SQLite divide as a float) and labelled `HH:MM` in the business timezone (Asia/Jerusalem) by the server |
| last 3 products | the worker's three most recently scanned DISTINCT products |

Live updates: the web page listens to the existing `activity:new` (events of the shown session, or any event while no session is active) and refetches, at most once per 3 s (leading + trailing); `session:status` and a socket reconnect also refetch, and a 30 s poll is the safety net. Executable spec: `apps/server/test/analytics-live.test.ts`, `apps/web/test/live-page.test.tsx`.
