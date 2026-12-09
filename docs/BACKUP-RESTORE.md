# Backups and restore

StockCounter keeps all its data in one SQLite database (`DATA_DIR\stockcounter.db`). Backups are copies of that
database, taken **while people keep counting**, stored on this PC in `DATA_DIR\backups` and **never inside the web
folder**.

The barcode catalogue (the "Reference data" page) lives in a second file, `DATA_DIR\stockcounter-reference.db`, that is
**not part of the backups**: it holds millions of rows that can be downloaded again, so it would only make every backup
huge. If it is lost, start the server and press "Update all" on the Reference data page (the small sources also fill by
themselves a few minutes after a start, the large food dump at 03:30). Restoring a backup never touches it. See
`docs/HANDOFF-DATA.md`.

## How a backup is made (and why it can be trusted)

- The copy is made with SQLite's **online backup API**, never by copying the live file (a plain copy of a file that
  is being written can be torn and useless). Every transaction is either completely in the backup or completely out of
  it; there are tests that write continuously while backups run and then check every copy.
- The copy is written as `*.partial`, then checked with `PRAGMA integrity_check`, and only then renamed to
  `stock-YYYYMMDD-HHmmss.db` (server local time; `-2`, `-3`… if two are taken in the same second). A half-written file
  never looks like a backup.
- **A backup is one self-contained file.** You can copy it, e-mail it to yourself (see the privacy note below) or put it
  on a USB stick while the server runs. Next to the backups there is a small `backup-index.json`: it remembers which
  file was automatic, manual or taken before a restore (that knowledge lives outside the database so a restore cannot
  lose it). Losing that file is harmless: unknown backups are then treated as manual, which are never deleted automatically.
- A copy that **fails** the integrity check is kept and shown in red ("FAILED") so you can look at it, but it is never
  counted as a good backup. Settings shows a red notice and the server log says so.

## What runs by itself

| What | Default | Where to change it |
|---|---|---|
| Automatic backup | every **2 hours** | Settings → Backups → Automatic backups |
| Retention | the newest **48** automatic backups, plus the newest backup of each of the last **30 days** | same place |
| Live database integrity check | a minute or two after the server starts, then every 6 hours | (shown in Settings → Backups) |

The retention rule, exactly:

- **Automatic** backups are kept when they are among the newest *N*, or when they are the newest of one of the last *D*
  days (days in the time zone of Settings → General). Everything else automatic is deleted after each backup.
- **Manual** backups (yours, from the page or `npm run backup`) are **never deleted automatically**.
- The automatic backups taken **just before a restore** are kept: the newest 10.
- Backups that failed their integrity check are kept for inspection: the newest 5.

The first automatic backup is taken shortly after the server starts when there is none yet.

## Taking a backup by hand

- In the app: **Settings → Backups → Back up now** (add a note if you like, e.g. "before the count").
- From PowerShell, any time (the server may be running):

  ```powershell
  npm run backup
  npm run backup -- --note "before the count"
  ```

Check the health of the database any time (read only, safe while the server runs): `npm run db:check`. It reports the
integrity check, foreign keys, the database migrations, the number of users / sessions / products / audit events, the
file sizes and the newest backup.

## Copy the backups somewhere else

A backup on the same disk does not help when the disk dies or the laptop is lost. Regularly copy `DATA_DIR\backups`
(or just the newest `.db` files) to a USB stick or another computer. Copying while the server runs is fine.

**Privacy:** a backup is the whole database. It contains the password hashes of the users and, if you stored it on the
Settings page, the WizStore API key. Keep backups on your own disks; do not upload them to a shared place.

## Restoring from the app

1. **Settings → Backups → the list → Restore…** next to the backup you want.
2. The window checks the file and shows what it holds (users, sessions, products, audit events, the date of its newest
   event). A file that is damaged, is not a StockCounter database, or was written by a **newer version** of the app is
   refused, with the reason.
3. Read the warning, tick *I understand that the current data will be replaced*, press **Restore now**.

What happens, in order:

1. The system goes into **maintenance mode**: reading works, every change (counting, editing, importing) answers
   "maintenance" until it ends. Other devices see the notice and wait.
2. The chosen file is checked again.
3. Any change that was still being saved is allowed to finish, then **an automatic backup of the current state** is
   taken (kind "Before a restore"). **You can always undo a restore by restoring that file.**
4. The chosen backup is copied next to the database and, if it comes from an older version of the app, the database
   updates (migrations) are applied to the copy.
5. The database connection is closed, the old database files (`.db`, `-wal`, `-shm`) are **moved aside** (never
   deleted before the new data is verified), the copy is put in place and the connection is reopened.
6. The result is verified (integrity check). If anything fails, the old files are put back and the app carries on as
   before, with the reason shown.
7. A `BACKUP_RESTORE` event is written into the **restored** database (who restored which file), the list of backups
   is rebuilt from the folder, every connected device is disconnected so it reloads the restored data, and maintenance
   mode ends.

Good to know:

- Everything done **after** the backup was taken is not in the restored data (that is the point), including users
  created and logins made since. **You may have to sign in again.** If your own user did not exist at that time, the
  `BACKUP_RESTORE` event is written under the first active administrator and its details say who really asked.
- It takes a few seconds for a normal database.
- Keep the window open until it says it finished.

## Restoring from the command line (server stopped)

For a new PC, or when the app will not start. **Stop the server first** (`Stop-ScheduledTask -TaskName StockCounter`, or
close its window): the command refuses to run while the server answers, unless you add `--force`.

```powershell
npm run restore -- stock-20261207-120000.db          # a file from DATA_DIR\backups
npm run restore -- D:\USB\stock-20261207-120000.db   # any backup file
npm run restore -- stock-20261207-120000.db --yes    # no typed confirmation (scripts)
```

It shows what the file holds, asks you to type `RESTORE`, takes a backup of the current database, applies pending
migrations to the copy, moves the old files aside, puts the copy in place and verifies it. If the current database is so
damaged that it cannot even be backed up, its files are kept in `DATA_DIR\backups\replaced-<time>` instead. Start the
server afterwards. (A command-line restore is not written to the audit log: nobody is signed in.)

## Moving to another PC

1. On the old PC take a backup (`npm run backup`) and copy the `.db` file out.
2. On the new PC: install (`docs/DEPLOY-windows.md` sections 1–2), then `npm run restore -- <path to the .db file>`.
3. Run `npm run certs` there (the certificate names the PC's address) and reinstall the certificate on the phones if the
   address changed.
4. `.env` and the certificates are **not** in a backup; settings, users and all counts are.

## Practise it once

Before you need it, try a restore on a copy of the data, so nothing real is at risk:

```powershell
$env:DATA_DIR = "$env:TEMP\stockcounter-drill"   # a scratch folder instead of the real data
$env:PORT = "3999"; $env:HTTPS_PORT = "3998"     # so the "is the server running?" check does not see the real server
npm run db:migrate
npm run restore -- C:\Users\<you>\StockCounter-data\backups\<a backup file>.db --yes
npm run db:check
Remove-Item Env:DATA_DIR, Env:PORT, Env:HTTPS_PORT
```

(Values set in the window win over `.env`, so the real data is not touched. Delete the scratch folder in File Explorer
when you are done. If `db:check` says "All good" and shows the counts you expect, the backup file is a usable one.)

## What is and is not audited

| Event | In the audit log? |
|---|---|
| A backup you start (Settings, or by the page) | yes, `BACKUP_CREATE` (also the automatic backup before a restore) |
| A restore from the app | yes, `BACKUP_RESTORE` (written into the restored database) |
| An **automatic** scheduled backup | no: there is no user to attribute it to. It is in the backup list (type "Automatic") and in the server log |
| `npm run backup` / `npm run restore` | no (no signed-in user); `npm run backup` still appears in the list as a manual backup |

## If something looks wrong

| Situation | What to do |
|---|---|
| The page says the live database failed the integrity check | Take a manual backup now if it still works, then restore the newest good backup (Settings, or the command line if the app will not start). Do not keep counting on a database that fails its check. |
| The app will not start and the log mentions the database | Stop the task, `npm run db:check`, then `npm run restore -- <newest good backup>`. |
| A restore said "newer version" | The backup was written by a newer copy of the app. Update the app first (`docs/DEPLOY-windows.md` section 10), then restore. |
| There are no backups at all | `npm run backup` once, and check Settings → Backups → *Automatic backups* is on. |
| The backups folder is huge | The retention numbers in Settings are too generous, or there are many manual backups (those are never removed automatically): delete the ones you no longer need from `DATA_DIR\backups` in File Explorer (they are plain files). |
