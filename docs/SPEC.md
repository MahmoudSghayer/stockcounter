# Original Requirements — Local Stock & Product Counting Management System

This is the owner's original requirements document, kept in compact form. Read `docs/ARCHITECTURE.md` alongside it. **Where the two differ, ARCHITECTURE.md wins:** it records decisions the owner made after writing this, including the multi-pack support, the history suggestions and the HTTPS approach.

**Owner addition:** support products sold in multi-packs (e.g. beer 6-packs). (Later owner decision: the product-type choice was removed; every new product is a plain product with a unit of measure "1/N". Earlier pack links still resolve on scan.) Details are in ARCHITECTURE.md → Packs.

---

## 1. Overview
- A web-based inventory counting app, hosted locally on a **MacBook Pro M4 (48 GB RAM)**.
- The Mac is the central server, the database host and the AI machine.
- Clients are phones, tablets and computers that open it in a browser on the same LAN.
- Many users count at once in the same inventory session.
- All core operations and the AI run locally, with no cloud services.

**Objectives:**
1. Scan barcodes with device cameras.
2. Identify products by barcode.
3. Recognize unknown products with local AI.
4. Fall back to manual identification when the AI fails.
5. Count by scanning or by manual quantity entry.
6. Record prices in ₪ (ILS).
7. Track every action by every user.
8. Give admins detailed per-user analytics.
9. Import and export Excel.
10. Keep historical sessions.
11. Let users work at the same time without data conflicts.

## 2. Stack
- **Frontend:** React, TypeScript, Vite, Tailwind, React Router, TanStack Query.
- **Backend:** Node, Express, TypeScript, a REST API, Socket.IO.
- **Database:** SQLite with Prisma and a proper relational design. Every inventory change runs in a transaction.
- **Barcodes:** ZXing or an equivalent, using the browser camera API. Support EAN-13, EAN-8, UPC-A, UPC-E, Code 128 and other common retail formats.
- **AI:** Ollama with a local vision-language model. No external AI APIs and no cloud uploads.
- **Excel:** ExcelJS (.xlsx).
- **Auth:** username + password, bcrypt, secure sessions, HTTP-only cookies, auth middleware.

## 3. Architecture
- The Mac hosts the React frontend, the Express backend, SQLite, Ollama and automatic backups.
- Clients include Android, iPhone, tablets, Windows and Mac.
- The app must:
  - support many simultaneous connections
  - broadcast changes over Socket.IO
  - prevent conflicting simultaneous quantity updates
  - persist every operation in SQLite
  - keep core counting working without internet
- **HTTPS on the LAN is required for camera access.** Don't assume plain HTTP on a LAN address will get camera permission.

## 4. Auth & user management
- **Each user has:** a unique username, a hashed password, a display name, an account status, a creation date, a last-login time and a role.
- At first, every user is an administrator.
- **Admin UI can:**
  - create users
  - edit usernames and display names
  - reset passwords
  - activate and deactivate accounts
  - view a user's activity and login history
- Every operation is tied to the authenticated user ID.
- **Never trust a username sent by the frontend.** The identity always comes from the server session.

## 5. Inventory sessions
- **Each session has:** a name, an ID, a creation date, who created it, start and end dates, a status (Active / Completed / Archived), and totals (products, units, value).
- Users can create sessions, view past ones, reopen completed ones and export historical data.
- **Only one active session at a time** to begin with.
- A new session never overwrites earlier data.
- Products are stored inside their session. **There is no permanent product catalog.** The same barcode can appear in different sessions.

## 6. Barcode scanning (critical)
A dedicated scanner screen, optimized for phones.

**Flow:**
1. Open the scanner.
2. Ask for camera permission.
3. Scan.
4. Extract the barcode.
5. Look it up in the active session.

**If the barcode exists:**
- Show the name, barcode, current quantity, unit price and total value.
- Ask the user what to do:
  - Add 1
  - Add a custom quantity
  - Set a new counted quantity
  - Correct the existing quantity
- **Never increase the quantity automatically** without showing these options.

**If it doesn't exist:** start the unknown-product workflow (section 7).

**Requirements:**
- camera selection, preferring the rear camera on mobile
- continuous scanning
- visual and audio feedback on a successful read
- duplicate-scan protection
- clear error messages
- torch where supported
- manual barcode entry
- camera switching
- no repeated submissions from a single detection

## 7. Unknown product — local AI
- The barcode is already captured, so **don't ask the user to type the barcode or name first**. Instead, prompt them to photograph the product.

**Flow:**
1. Capture an image.
2. Send it to the local Ollama vision model.
3. Ask the model for the product name, the brand (if visible), the product type and the package size (if visible).
4. Get a suggested name back.
5. Evaluate the confidence.
6. Decide whether the user needs to confirm.

**Confidence handling:**
- **High:** accept the name automatically, but keep it editable.
- **Low:** show the suggestion and ask the user to confirm or correct it.
- **Failure:** show a manual name field.
- Don't treat the model's confidence as guaranteed accuracy. **Calibrate the thresholds by testing.**

**Privacy:**
- No external AI services and no cloud uploads.
- **Never store product photos.** Process them locally and discard them after recognition.
- Store only the product info and the barcode.

**Model selection:**
- Benchmark local vision models on the M4 (48 GB) for accuracy, Hebrew and English recognition, latency, memory and reliability.
- The model must be configurable.

## 8. Product info & pricing
- **Each product (per session) has:** an ID, barcode, name, unit price (₪), counted quantity, total value, created at/by and last modified at/by.
- Prices are per unit, and **Total Value = Unit Price × Quantity**. For example, 35.90 × 15 = ₪538.50.
- Users can edit the name, unit price and quantity. **Every change is audited.**
- Use correct decimal precision for currency.

## 9. Quantity management
- **Barcode counting:** scan, then Add 1 / Add custom / Set new quantity.
- **Manual counting:** search for a product, open its details, increase, decrease, or enter an exact quantity.
- **Every quantity operation records:**
  - user ID, product ID, session ID
  - previous quantity, amount added or removed, new quantity
  - operation type and timestamp
  - an optional correction reason
- **Prevent negative quantities**, unless an admin-defined rule allows them.

## 10. Immutable audit log
Every action that affects inventory creates a record.

**Recorded events:**
- product creation and barcode scans
- quantity increases, decreases and corrections
- name changes, price changes and product edits
- Excel imports and exports
- session creation, completion and reopening
- user creation and password resets
- logins and logouts

**Each event has:**
- a unique ID, the user ID, and a username/display-name snapshot
- the session ID, plus the product ID and barcode when relevant
- the action type, the previous and new values, and the quantity change
- unit price before and after
- a timestamp and a device/session identifier
- an optional reason or notes

**Audit records can't be edited or deleted through the app.** Protect them with database-level controls and restricted APIs.

## 11. Admin analytics (critical)
A dedicated dashboard showing exactly how much each user did and what they did, built from real database records. **No hardcoded or fake numbers.**

**A. Global dashboard**
- Totals: registered users, active users, barcode scans, products counted, units counted, quantity corrections, price changes, product creations, inventory value and activity events.
- Date filters: Today, Yesterday, Last 7 days, Last 30 days, and a custom range.
- Other filters: user, inventory session, action type and product barcode.

**B. User comparison table**
- Columns: User (username + display name), Total scans, Products handled (distinct), Units added, Units removed, Quantity corrections, Price changes, Products created, Total actions, Last activity.
- Every column is sortable, the table is searchable and filterable, and clicking a user opens their detail page.

**C. Individual user page**
- Totals for scans, products handled, units added, units removed, corrections, price changes, products created, sessions participated in, and total actions.
- First and last activity, average scans per hour, daily activity, and the distribution by operation type.
- Charts: scans per day, scans per hour, units counted per day, actions by category, and activity over time.

**D. Exact activity history**
- A searchable table with Time, User, Action, Product, Previous and New. For example: "10:15 Mahmoud Quantity+ Olive Oil 10 → 15", or "User 2 Price change Milk ₪6.50 → ₪7.00".
- Clicking a row shows the full detail: what changed, who changed it, when, the previous and new values, the quantity and price affected, the barcode and the session.

**E. Per-user chronological timeline.** For example:
- 10:00 Logged in
- 10:05 Scanned 7290000000000
- 10:06 Created product Olive Oil 1L
- 10:07 Entered price ₪35.90
- 10:15 Increased quantity by 5
- 10:30 Changed price to ₪37.50
- 10:45 Exported inventory

**F. Charts** (using a professional chart library)
- bar: total scans per user
- line: daily scanning activity
- stacked bar: quantities added vs removed
- donut: distribution of action types
- heatmap: activity by weekday × hour
- **Every chart follows the selected date range and filters.**

**G. Exports to Excel:** the user comparison, an individual user's activity, the full audit log, daily scan statistics, and an inventory activity summary.

**H. Accuracy rules**
- **Never mix up** barcode scans, products created, quantity operations and physical units. They're separate metrics, calculated separately.
- Scanning one barcode and then adding 20 counts as **1 scan, 1 quantity operation and 20 units**.
- Never count one action more than once. If one operation writes several records, they share an operation ID.

## 12. Excel import (.xlsx)
- **Columns (all required):** Barcode, Product Name, Unit Price, Quantity.
- **Process:**
  1. Select the file.
  2. Read it.
  3. Preview the rows.
  4. Validate required fields, barcode format, and numeric price and quantity.
  5. Find duplicates within the file and products that already exist.
  6. Show invalid rows.
  7. Ask how to handle duplicates.
  8. Confirm.
  9. Save in one transaction.
  10. Write audit records.
- If a barcode already exists in the active session, ask whether to update or skip it. **Never overwrite silently.**

## 13. Excel export
- **Sheet 1, Inventory:** Barcode, Product name, Unit price, Quantity, Total value, Last modified by, Last modified date.
- **Sheet 2, Activity Log:** Timestamp, Username, Action, Barcode, Product name, Previous qty, New qty, Previous price, New price.
- **Sheet 3, Summary:** Total products, Total units, Total inventory value, Total scans, Total users, and the session info.
- **Sheet 4, User Analytics:** User, Total scans, Products handled, Units added, Units removed, Corrections, Price changes, Total actions.
- Formatting: ₪ currency, column widths, styled headers, autofilters and frozen header rows.

## 14. UI / design
- Clean and minimal, mobile-first, fast, usable with one hand, with large scan and count buttons.
- Clear typography, consistent spacing and professional tables.
- Dark and light modes, **Hebrew and English with RTL.**
- **Navigation:** Dashboard, Barcode Scanner, Products, Inventory Sessions, Activity Log, Excel Import/Export, Admin Analytics, User Management, Settings.
- **Mobile scanner:** a large camera preview, a clear scanning indicator, large quantity controls, easy access to product info, immediate feedback and minimal navigation.
- **Admin dashboard:** user performance, activity charts, searchable logs, inventory summaries and quick access to each user's details.

## 15. Real-time multi-user
- Broadcast over Socket.IO: product creation, quantity changes, price changes, name changes, new activity events and session status changes. Every connected device updates automatically.
- Use transactions to prevent race conditions. **If user A adds 5 and user B adds 3 at the same moment on a starting quantity of 10, the result must be 18.** Neither update may overwrite the other.
- The server is the source of truth for every inventory value.

## 16. Backups & security
- Automatic database backups, with a configurable frequency and retention.
- Manual backup and restore.
- Database integrity checks.
- Password hashing, protected admin endpoints, input validation and login rate limiting.
- Secure cookies, restricted CORS and protection against unauthorized API access.
- Backups must be consistent while people are working. **Never copy a live SQLite file with a plain file copy**; use the SQLite backup API or another consistent method.
- Keep the database and backups outside any public frontend directory.

## 17. Required automated tests
- **Auth:** successful login, invalid credentials, password hashing, session expiry, unauthorized API access.
- **Scanning:** valid barcode, unknown barcode, duplicate barcode, manual entry.
- **Inventory:** product creation, quantity increase and decrease, manual correction, price update, total value calculation.
- **AI:** successful recognition, low confidence, failure, manual fallback, proof that no image is stored.
- **Multi-user:** simultaneous quantity updates, concurrent product creation, real-time sync, correct user attribution.
- **Audit:** every inventory operation creates an event, previous and new values are correct, events can't be edited through normal APIs, analytics match the underlying events.
- **Excel:** successful import, invalid rows, duplicate barcodes, export correctness, analytics export correctness.
- **Analytics:** scan counts, unit totals, user comparisons, date filtering, no double counting.

## 18. Phases
1. Foundation: initialize, TypeScript, SQLite/Prisma, auth, schema
2. Inventory: sessions, products, quantity, pricing
3. Barcode: camera, recognition, unknown-product flow
4. Local AI: Ollama, benchmark, recognition, confidence, fallback
5. Audit: event architecture, immutability, price history, user history
6. Admin analytics: dashboard, user performance, individual pages, charts, timelines, Excel exports
7. Excel: import, validation, duplicates, export
8. Real-time: Socket.IO, concurrent updates, sync
9. UI polish: responsive, mobile scanner, RTL, themes
10. Testing & deployment: tests, security, backup testing, Mac deployment, LAN camera access, multi-device testing

## 19. Rules
1. Build working functionality, not mockups.
2. No hardcoded dashboard or analytics data.
3. No cloud AI.
4. Never store product photos.
5. No permanent product catalog.
6. Never lose historical sessions.
7. Never overwrite quantities during simultaneous updates.
8. Audit history can't be modified.
9. Every inventory change is attributed to an authenticated user.
10. Every price change is recorded.
11. Every quantity operation is recorded.
12. Keep the code modular and maintainable.
13. Use clear names.
14. Handle errors properly.
15. Validate everything on the backend.
16. Never trust inventory values calculated on the frontend.
17. Test the important business logic.
18. Document installation and deployment.
19. Include an example environment config.
20. The app must work offline once the software and models are installed.

## 20. Deliverables
**Code and features:**
- frontend and backend source
- schema and migrations
- local AI integration and the barcode scanner
- auth, inventory and audit
- admin analytics, Excel import/export and real-time multi-user support
- automated tests and backup/restore
- macOS installation guide, LAN access guide and documentation

**The README covers:**
1. Installing dependencies
2. Configuring the app
3. Installing and configuring Ollama
4. Downloading the AI model
5. Initializing the database
6. Creating the first admin
7. Starting the server
8. Accessing it from phones and other computers
9. Backing up and restoring

**Top priorities, in order:**
1. Accurate scanning
2. Local AI identification
3. Reliable multi-user counting
4. A complete per-user audit history
5. Detailed admin analytics
6. Accurate quantities and prices
7. Excel import and export
8. Preserved historical data

Prefer data accuracy and auditability over unnecessary complexity.
