# StockCounter

A local, multi-user **inventory counting** web app. Phones scan barcodes (live camera on a secure address, or a Bluetooth
barcode scanner in keyboard mode), several people count at the same time in one inventory session, and every action is
recorded in an unalterable audit log. There is no AI and no photo taking. It runs on **one Windows 11 laptop** (the server); phones and other
computers on the same Wi-Fi use it in the browser. Nothing goes to the cloud.

- **Counting:** barcode scanner (EAN-13/8, UPC-A/E, Code 128…), manual entry, multi-packs (a 6-pack barcode adds 6
  units to one product), exact prices in ₪ (stored as integer agorot), no lost updates when many people count at once.
- **Offline scanning:** if a phone loses Wi-Fi mid-count, scanning goes on (counts are kept on the phone and sent by themselves, once, when the connection is back; unknown barcodes wait in a "to identify" list). The scanner page must already be open. See [docs/OFFLINE.md](docs/OFFLINE.md).
- **Unknown products:** history from earlier sessions → local reference data → live sources (BarcodeOfIsrael, WizStore) → typing the name.
- **Printable count notebook:** the count written into the owner's own Excel template (Excel page → "Count book" tab, or the "Printable count book" button of a session): the only export.
- **Audit:** every change, who made it and when; admin analytics per user.
- **Excel:** import a product list (Hebrew or English headers, preview, you decide what happens to products that already
  exist). The old four-sheet workbook and the import template are no longer offered in the UI (the server routes remain).
- **Backups:** automatic, consistent backups every 2 hours with retention, one-click restore, integrity checks.
- **Hebrew (right-to-left) by default**, English with one click, light and dark themes.

Documentation: [`docs/DEPLOY-windows.md`](docs/DEPLOY-windows.md) (run it on this PC, power, network, troubleshooting) ·
[`docs/BACKUP-RESTORE.md`](docs/BACKUP-RESTORE.md) · [`docs/PHONE-SETUP.md`](docs/PHONE-SETUP.md) (certificate on the phones) ·
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/SPEC.md`](docs/SPEC.md).

All commands are for **Windows 11 and PowerShell**, run in this folder.

## 1. Install the dependencies

1. Install **Node.js 22.13 or newer** (LTS): `winget install OpenJS.NodeJS.LTS`, then open a new PowerShell and check
   `node --version`.
2. Install the project's packages (this also generates the database client):

   ```powershell
   npm install
   ```

## 2. Configure

```powershell
Copy-Item .env.example .env
```

`.env` is private to this PC (it is not committed). The settings that matter:

| Setting | Meaning | Default |
|---|---|---|
| `DATA_DIR` | Where the database, backups, logs and certificates live. **Use a folder outside the project**, e.g. `C:\Users\<you>\StockCounter-data`. | `%USERPROFILE%\StockCounter-data` (`./data` is for development) |
| `PORT` | Plain-HTTP port (development, or when no certificate is set up). | `3030` |
| `HTTPS_PORT` | HTTPS port used once a certificate exists (phones need HTTPS for the camera). | `8443` |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | The certificate; filled in by `npm run certs`. | empty |
| `WIZSTORE_API_KEY` | Optional personal WizStore key (can also be entered in Settings; it is never shown again). | empty |

Everything else (login limits, session timeouts…) has a sensible default and is explained in `.env.example`.

## 3. Initialise the database

The server creates the database and applies its migrations by itself the first time it starts. To do it explicitly:

```powershell
npm run db:migrate
```

(For development only: `npm run db:seed -- --dev` adds a dev administrator and a sample session; it refuses to run in
production.)

## 4. Create the first administrator

```powershell
npm run create-admin -- --username <name> --display-name "<Your name>"
```

It asks for the password (at least 8 characters) without showing it.

**Two kinds of accounts.** An **Admin** can do everything: settings, backups, Excel import and export, analytics, the Users
page. A **Worker** only scans, counts and adds or edits products (the scanner and Products pages, on the phone). The
workflow: the administrator signs in, opens the **Users** page, creates one **Worker** account per person (a name and a
password of their own), and hands out the address from section 8. Each worker signs in on their own phone with their own
account, so every scan and every change in the audit log carries the right name.

## 5. Start the server

Production (what you run on the counting day):

```powershell
npm run build
npm start
```

Open `https://localhost:8443` (or `http://localhost:3030` if no certificate is configured yet) and sign in.

To have it start by itself when the PC boots, restart after crashes and write logs, see
[`docs/DEPLOY-windows.md`](docs/DEPLOY-windows.md) section 4 (`scripts\install-service.ps1`).

Development (two terminals' worth in one): `npm run dev` runs the API on `:3030` and the web app on `:5173` with live
reload. `npm run verify` runs the type checks, the linter and all tests.

## 6. Open it from phones and other computers

1. Put the PC and the phones on the **same Wi-Fi**; make that Wi-Fi *Private* in Windows and give the PC a fixed
   address in the router (details: [`docs/DEPLOY-windows.md`](docs/DEPLOY-windows.md) section 5).
2. Create the certificate that makes the camera work, once: `npm run certs`, then install it on each phone as described
   in [`docs/PHONE-SETUP.md`](docs/PHONE-SETUP.md).
3. Let Windows Firewall through for the private network (administrator PowerShell):

   ```powershell
   .\scripts\setup-firewall.ps1 -WhatIf     # preview
   .\scripts\setup-firewall.ps1
   ```

4. On the phone open `https://<the PC's address>:8443` (the address is shown by `.\scripts\check-host.ps1`) and sign in
   with the Worker account the administrator created for that person (section 6).

`.\scripts\check-host.ps1` is a read-only health check for all of this (Node, build, task, firewall, Wi-Fi profile, sleep
and lid settings, backup age).

## 7. Back up and restore

The app backs up the database **automatically every 2 hours** (the newest 48 plus one per day for 30 days are kept) in
`DATA_DIR\backups`, and checks the database's integrity regularly. Manage everything under **Settings → Backups**:
schedule, *Back up now*, the list, and *Restore…* (it takes a safety backup of the current state first).

From PowerShell:

```powershell
npm run backup                              # a backup right now (safe while the server runs)
npm run db:check                            # health of the live database (read only)
npm run restore -- stock-20261207-120000.db # restore (STOP the server first)
```

Copy `DATA_DIR\backups` to a USB stick regularly. The full guide, including restoring on a new PC and a practice drill, is
[`docs/BACKUP-RESTORE.md`](docs/BACKUP-RESTORE.md).

## Excel import and export

**Excel** page (**administrators only**: a Worker gets a "not allowed" screen, and the server answers 403 to every Excel request):

- **Import:** download the template (Hebrew or English), fill *Barcode, Product Name, Unit Price, Quantity* (and optionally
  *Pack Barcode, Units per Pack*), upload it. You see every row: valid, invalid (with the reason, e.g. a wrong barcode
  check digit), duplicated inside the file, or already in the active session. For products that already exist you choose
  *skip* (the default), *update name and price*, *replace the quantity* or *add to the quantity*, for all or per row.
  Nothing is saved until you confirm, and the whole import is one all-or-nothing step recorded in the activity log.
- **Export:** pick any session (active or historical) and a language; you get one `.xlsx` with *Inventory*, *Activity Log*,
  *Summary* and *User Analytics* (administrators), with ₪ formatting, filters and a frozen header row.

## Where things are

```
apps/server     Express 5 + Prisma/SQLite + Socket.IO (the API, the backups, Excel)
apps/web        React 19 + Vite + Tailwind (the app in the browser)
packages/shared types, validation schemas and helpers used by both
scripts/        Windows scripts: install-service, uninstall-service, setup-firewall, run-server, check-host
docs/           architecture, spec, deployment, backups, phone set-up
```

Ports: **3030** (HTTP), **8443** (HTTPS), **8080** (certificate page for phones), **5173** (development web server).
