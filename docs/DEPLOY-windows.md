# Running StockCounter on this Windows PC

This Windows 11 laptop is both the development machine and the **server**: the database, the app
and the backups all live here, and the phones and other computers on the same Wi-Fi open the app in their browser.
(The Mac plan was dropped; see the amendments at the top of `docs/ARCHITECTURE.md`.)

Everything below is for **Windows 11 and PowerShell**. Commands in a code block are meant to be pasted into PowerShell
in the project folder. Where a command needs **administrator** rights it says so: right-click PowerShell, choose
*Run as administrator*.

**Start here: [0 How production runs on this PC today](#0-how-production-runs-on-this-pc-today).** Sections 2, 3 and 5.2
below were written before the owner chose **plain HTTP** for the phones (no certificate, no warning): where they say HTTPS
first, section 0 and `docs/PHONE-SETUP.md` win.

Contents: [0 Today](#0-how-production-runs-on-this-pc-today) · [1 Install](#1-install-and-build) · [2 Certificates](#2-certificates-for-the-phone-camera) ·
[3 Start by hand and accounts](#3-start-it-by-hand-and-create-the-accounts) · [4 Start by itself](#4-start-by-itself-at-boot) ·
[5 Network](#5-network-wi-fi-profile-firewall-fixed-address) · [6 Power](#6-power-never-sleep-while-counting) ·
[7 Windows Update](#7-windows-update) · [8 No AI](#8-no-ai-ollama-was-removed) · [9 Backups](#9-backups) ·
[10 Updating the app](#10-updating-the-app) · [11 Troubleshooting](#11-troubleshooting) ·
[12 Before a count day](#12-checklist-for-a-count-day)

A read-only health check that looks at most of the things below and tells you what to fix:

```powershell
.\scripts\check-host.ps1
```

## 0. How production runs on this PC today

| | |
|---|---|
| Program | the **main folder** `C:\Users\Ma7mud\Desktop\claude\StockCounter` (git branch `main`): `apps\server\dist\server.js` serves the built web app from `apps\web\dist`, the API and Socket.IO. Nothing depends on any other checkout or worktree. |
| Phones open | **`http://extramarket.local`** (the fixed name, answered by the server over mDNS; see [PHONE-SETUP.md](PHONE-SETUP.md#the-fixed-name-extramarketlocal)), or **`http://192.168.1.210`** if the name does not open on a phone (plain HTTP, port 80; the server falls back to 8000 when 80 is taken and prints `PHONES open: ...` in the log). No certificate, no warning. Optional HTTPS on `https://192.168.1.210:8443` (same local CA as before) for the live camera; the 8080 certificate page is **off**. |
| Data | `C:\Users\Ma7mud\StockCounter-data`: `stockcounter.db`, `stockcounter-reference.db` (the barcode catalogue, 0.1 to 1 GB once all sources are loaded; **not backed up, "Update all" rebuilds it**, see `docs/HANDOFF-DATA.md`), `backups\`, `logs\`, `certs\`. Outside the repository, so an update never touches it. |
| Settings | the **`.env` of the main folder** is the live configuration (git-ignored): `DATA_DIR`, `TLS_*`, `HTTPS_PORT`. The old development `.env` is saved in `StockCounter-data\env-backups\`. `NODE_ENV` is not in it: the launcher sets `production`. **Do not run `npm run dev` there** (it would open the live database): for development use another folder, e.g. `$env:DATA_DIR = 'C:\Temp\sc-dev'` first. The dev seed refuses to run against it (TLS is configured). |
| Launcher | `scripts\run-server.ps1`: starts the server, restarts it when it exits, logs to `DATA_DIR\logs\server-YYYYMMDD.log`. It no longer starts or watches Ollama (section 8). |
| Starts by itself | yes: the `StockCounter` scheduled task (Startup trigger, made by the Administrator command below) runs the launcher at boot, before anybody signs in. Checked with a reboot on 2026-12-07: the server was up within about 90 s. A change to the launcher takes effect at the next reboot or task restart. |

**Check it** (any PowerShell):

```powershell
(Invoke-RestMethod http://localhost:3030/api/health).status       # ok
Get-NetTCPConnection -State Listen -LocalPort 80,8443,3030 | Select-Object LocalPort,OwningProcess
Get-ScheduledTask -TaskName StockCounter -ErrorAction SilentlyContinue | Select-Object TaskName,State
```

**The one-time Administrator command** (network profile, firewall, start at boot, power). Right-click PowerShell, *Run as
administrator*, then (add `-WhatIf` at the end first to read what it will do; it works without administrator rights):

```powershell
& "C:\Users\Ma7mud\Desktop\claude\StockCounter\scripts\finish-setup-admin.ps1"
```

It (1) sets the Wi-Fi network to **Private**, (2) opens inbound TCP **80** and **8443** for the Private profile and your own
subnet only, (3) narrows this PC's `Node.js JavaScript Runtime` firewall rules from Private+Public to **Private only**
(open Wi-Fi can no longer reach the app), (4) registers the `StockCounter` scheduled task with the **Startup** trigger (the server
starts at boot, before anybody signs in, and is restarted if it exits), (5) on AC power: lid close = do nothing, sleep = never
(battery settings untouched). It is safe to run again; each step has a `-Skip...` switch. Undo notes are at the top of the script.

**Restart.** With the scheduled task installed:

```powershell
Stop-ScheduledTask -TaskName StockCounter; Start-ScheduledTask -TaskName StockCounter
```

Without it (the launcher was started by hand; its process id is in `StockCounter-data\live-server-supervisor.pid`):

```powershell
Stop-Process -Id ([int](Get-Content $env:USERPROFILE\StockCounter-data\live-server-supervisor.pid)) -Force    # the launcher FIRST, so it does not restart the server
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'StockCounter\\apps\\server\\dist\\server\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
$p = Start-Process powershell.exe -ArgumentList '-NoProfile','-File','scripts\run-server.ps1' -WorkingDirectory 'C:\Users\Ma7mud\Desktop\claude\StockCounter' -WindowStyle Hidden -PassThru
Set-Content $env:USERPROFILE\StockCounter-data\live-server-supervisor.pid $p.Id
```

**Update to a new version** (the main folder must be clean: `git status`):

```powershell
cd C:\Users\Ma7mud\Desktop\claude\StockCounter
npm run backup                      # a consistent backup of the live database first; note the file name it prints
git merge --ff-only <branch>        # or: git pull
npm install
npm run build
# then restart (above, or the app's button below). Database changes are applied by the server when it starts.
```

**Restart from the app (no administrator rights).** *Settings, Restart server* (administrators): the server finishes what it is
doing, exits, and the launcher starts it again; the page reloads by itself when it is back (about 10 to 30 s). After that first
restart of the launcher (below), an update is: `npm run backup`, `git merge --ff-only <branch>`, `npm run build`, and, only when
the build ended without errors, the button.

- **Once, to switch it on:** the launcher that is already running was started from the old script, so the button stays disabled
  until the launcher itself is restarted: reboot the PC (or restart it as under *Restart* above).
- Use the full restart above instead when `scripts\run-server.ps1` changed, or when `package-lock.json` changed (stop the server
  before `npm install`: Windows does not let it replace files the running server has open).
- The button is also disabled when the server was started without the launcher (`npm start`): nothing would start it again.

**Roll back.** The code: `git log --oneline -5`, then `git switch --detach <previous commit>`, `npm install`, `npm run build`, restart.
The data is not touched by switching code; only if the data looks wrong, restore the backup taken before the update
(`docs/BACKUP-RESTORE.md`; a backup from a newer version cannot be restored into an older one). Go back to the current
version later with `git switch main`.

The first deployment's backup, taken just before the move to the main folder: `StockCounter-data\backups\stock-20261207-220313.db`.

## 1. Install and build

1. Install **Node.js 22.13 or newer** (LTS): `winget install OpenJS.NodeJS.LTS`, then open a new PowerShell and check
   `node --version`.
2. In the project folder:

   ```powershell
   npm install
   Copy-Item .env.example .env
   ```

3. Open `.env` and set where the data lives. **Use a folder outside the project** so an update or a clean checkout can
   never touch it:

   ```
   DATA_DIR=C:\Users\<you>\StockCounter-data
   ```

   (If you leave it empty the app uses `%USERPROFILE%\StockCounter-data`. `./data` is only for development.)
   The database, the backups (`backups\`), the logs (`logs\`) and the certificates (`certs\`) are all inside it. Nothing
   in it is ever served to the web.
4. Build the production app and create the first administrator:

   ```powershell
   npm run build
   npm run create-admin -- --username <name> --display-name "<Your name>"
   ```

   The first start creates the database and applies the migrations by itself.

## 2. Certificates for the phone camera

Phones only give the camera to a page opened over **HTTPS**. The certificate scripts and the one-time steps on the
phones belong to the scanner part of the app:

```powershell
npm run certs
```

creates a local certificate authority (mkcert) and a certificate for this PC's address, host name and `localhost`, and
fills `TLS_CERT_FILE` / `TLS_KEY_FILE` in `.env`. Then follow **`docs/PHONE-SETUP.md`** to install the certificate on each
iPhone / Android phone once. The app then listens on `https://<this PC>:8443`, and a small plain-HTTP page on port `8080`
lets the phones download the certificate.

If the PC's address changes (see 5.3) run `npm run certs` again: the certificate names the address.

## 3. Start it by hand, and create the accounts

```powershell
npm start
```

Open `https://localhost:8443` (or `http://localhost:3030` when no certificate is configured), sign in, and check that it
works. Press `Ctrl+C` to stop. This is the simplest way to try everything; section 4 makes it automatic.

**Accounts: the admin and the workers.** There are two roles:

| | Admin | Worker |
|---|---|---|
| Scan, count, add and edit products | yes | yes |
| Excel import and export | yes | **no** (the page says "not allowed", the server answers 403) |
| Settings, backups and restore, analytics, users, reference data | yes | **no** |

The workflow: you (the admin, created with `npm run create-admin`) sign in at `https://localhost:8443`, open the **Users**
page and create one **Worker** account for each person who will count, with a password of their own. Each worker then opens
`https://<this PC's address>:8443` on their phone (after the one-time certificate step of section 2) and signs in with their
own account. Why separate accounts: the audit log and the per-person analytics then say exactly who scanned and changed
what, and a worker cannot reach backups, settings or Excel. Deactivate an account on the same page when somebody leaves.

## 4. Start by itself at boot

Windows' built-in **Task Scheduler** keeps the server running: no downloads, no extra software. Two small scripts do it:

- `scripts\run-server.ps1` starts the server (`node apps\server\dist\server.js`, which is what `npm start` runs),
  appends its output to `DATA_DIR\logs\server-YYYYMMDD.log` (14 days are kept), and starts it again whenever it exits.
  A server that keeps dying immediately is retried more and more slowly (up to 2 minutes).
- `scripts\install-service.ps1` registers the scheduled task that runs the script.

**Look before you leap:** `-WhatIf` prints exactly what would be registered and changes nothing.

```powershell
.\scripts\install-service.ps1 -WhatIf
```

Then, in an **administrator** PowerShell:

```powershell
.\scripts\install-service.ps1 -StartNow
```

- It runs **at Windows startup** (30 seconds after boot), before anybody signs in, as your user and **without storing
  your password**. If you prefer it to run only after you sign in, use `-Trigger Logon` (no administrator needed).
- To replace it later: `-Force`. To remove it: `.\scripts\uninstall-service.ps1` (your data is not touched).
- Control it: `Start-ScheduledTask -TaskName StockCounter`, `Stop-ScheduledTask -TaskName StockCounter`,
  `Get-ScheduledTask -TaskName StockCounter | Get-ScheduledTaskInfo`.
- Read the newest log (change the folder if you set `DATA_DIR`):

  ```powershell
  $log = Get-ChildItem $env:USERPROFILE\StockCounter-data\logs | Sort-Object LastWriteTime | Select-Object -Last 1
  Get-Content -Wait -Tail 50 $log.FullName
  ```

Test it once: restart the PC, wait a minute, run `.\scripts\check-host.ps1`.

## 5. Network: Wi-Fi profile, firewall, fixed address

### 5.1 Make the Wi-Fi "Private"

Windows blocks incoming connections on a **Public** network. Set your home or shop Wi-Fi to Private:
*Settings → Network & internet → Wi-Fi → (your network) → Network profile type → Private network*.
`check-host.ps1` warns while the profile is Public.

### 5.2 Open the two ports (Private profile only)

```powershell
.\scripts\setup-firewall.ps1 -WhatIf     # see the rules first
.\scripts\setup-firewall.ps1             # administrator PowerShell
```

It creates inbound TCP rules, **for the Private profile only** and only for devices on your own network
(`LocalSubnet`): the plain-HTTP port phones open (`HTTP_PORT`, default **80**), the optional HTTPS port (`HTTPS_PORT`, default
**8443**) and, only when `HTTP_HELPER_PORT` is set, the certificate page (off by default). `.\scripts\setup-firewall.ps1 -Remove`
deletes them again. `scripts\finish-setup-admin.ps1` (section 0) runs this for you together with the other administrator steps.

### 5.3 A fixed address for the PC (router DHCP reservation)

Phones remember the address you typed, and the certificate names it, so the PC must keep the **same address**. Do it in
the **router**, not on the PC: open the router's page, find *DHCP reservation* (also called *static lease* or *address
reservation*), pick this PC's Wi-Fi adapter (its MAC address is the "Physical Address" of the Wi-Fi adapter in
`ipconfig /all`) and give it a fixed address such as `192.168.1.210`. Reconnect the PC to the Wi-Fi afterwards.

`.\scripts\check-host.ps1` prints the address phones should use (`https://<address>:8443`).

## 6. Power: never sleep while counting

A server that sleeps is a server that is gone. On this laptop (ASUS, Armoury Crate):

1. **Keep the charger plugged in** during counts, and turn on the battery-care limit (Armoury Crate or MyASUS →
   Battery Health Charging → *Balanced* or *Maximum lifespan*, 60–80 %) so being plugged in all day does not wear
   the battery.
2. **Performance mode:** in Armoury Crate choose **Turbo** (or, without Armoury Crate, *Settings → System → Power &
   battery → Power mode → Best performance*). 
3. **Never sleep on AC power:** *Settings → System → Power & battery → Screen, sleep & hibernate timeouts →
   Sleep → "When plugged in, put my device to sleep after" → **Never*** (the screen may still turn off).
4. **Lid closed = do nothing:** Control Panel → *Hardware and Sound → Power Options → Choose what closing the lid
   does → "When plugged in" → **Do nothing***. (Keep the lid open, or closed with the laptop on a stand with air
   around it: a closed lid and a busy GPU make heat.)
5. Check it with `.\scripts\check-host.ps1`: it reports the sleep timeout and the lid action on AC power.

The same settings from the command line (run them only if you want to; they change the active power plan):

```powershell
powercfg /change standby-timeout-ac 0
powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
powercfg /setactive SCHEME_CURRENT
```

## 7. Windows Update

An update that restarts the PC in the middle of a count would take the server down (the data is safe: the database is
crash-safe and the server and the task come back by themselves, but people stop counting).

- Set **active hours** to cover the counting hours: *Settings → Windows Update → Advanced options → Active hours*.
- **Pause updates before a count:** *Settings → Windows Update → Pause updates → 1 week* (the day before).
- After a count, resume updates and let the PC restart. The scheduled task starts the server again by itself.

## 8. No AI (Ollama was removed)

The owner decided the app needs no AI: Ollama and its model were uninstalled from this PC, the photo recognition step is gone
from the unknown-barcode flow (it is now: this session → earlier sessions → reference data → live sources → typing the name), and
the `ai.enabled` setting is **off by default** (the Settings page has no AI section; nothing calls Ollama, not even at start).
`scriptsun-server.ps1` no longer starts or watches Ollama. **That change of the launcher takes effect only after the next
reboot or a restart of the task** (`Stop-ScheduledTask StockCounter; Start-ScheduledTask StockCounter`): until then the old
launcher keeps running and may still try to start Ollama (it logs "ollama.exe was not found" and goes on). The server module
(`apps/server/src/modules/ai`) is kept, switched off.

## 9. Backups

The app takes a consistent backup of the database **every 2 hours** by itself, keeps the newest 48 plus one per day
for 30 days, and checks the live database's integrity every few hours. Manual backups are never deleted automatically.
See **`docs/BACKUP-RESTORE.md`** for everything: where they are, how to restore, how to copy them to a USB stick.

Backups live in `DATA_DIR\backups`. Copy that folder to a USB stick or another computer regularly: a backup on the same
disk does not help when the disk dies.

## 10. Updating the app

(The exact commands for this PC, including the rollback, are in section 0. This is the general version.)

```powershell
npm run backup                       # a fresh backup first
Stop-ScheduledTask -TaskName StockCounter
git pull
npm install
npm run build
Start-ScheduledTask -TaskName StockCounter
```

Database changes are applied automatically when the server starts (`npm run db:migrate` does the same by hand). If
something is wrong after an update: stop the task, check out the previous version (`git checkout <previous commit>`),
`npm install`, `npm run build`, and, if the data looks wrong, restore the backup you took (see `docs/BACKUP-RESTORE.md`).
A backup from a **newer** version of the app cannot be restored into an older one; the restore refuses and says so.

## 11. Troubleshooting

| Problem | What to look at |
|---|---|
| A phone cannot open the page | Same Wi-Fi as the PC? The Wi-Fi is **Private** (5.1)? The firewall rules exist (5.2)? The address is the PC's current one (`check-host.ps1`)? The server is running (`Get-ScheduledTask -TaskName StockCounter`)? |
| It worked yesterday, not today | The PC's address changed (set the router reservation, 5.3, then `npm run certs`), or the PC went to sleep (section 6), or Windows restarted for an update (section 7). |
| The phone says the connection is not private / the camera does not open | The certificate is not trusted on that phone yet: `docs/PHONE-SETUP.md`. The camera needs HTTPS. |
| The server does not start | Read the newest file in `DATA_DIR\logs`. "The app is not built yet": run `npm run build`. "port is already in use": another program uses 8443 or 3030; change `HTTPS_PORT` / `PORT` in `.env` (and the firewall rules). |
| A worker sees "not allowed" on Excel or Settings | By design: those pages are for administrators. Sign in with the admin account. |
| The task shows "Ready" but nothing runs | It starts at the next boot, or start it with `Start-ScheduledTask`. If it was registered for *Startup*, it needed an administrator PowerShell. |
| Lots of "server exited" lines in the log | Something is wrong at start-up: the lines just above the exit show the error (a bad `.env` value, a damaged certificate, a database file that is locked by another copy of the app). |
| The data looks wrong or the database seems damaged | Do not delete anything. Run `npm run db:check`. Then `docs/BACKUP-RESTORE.md` (restore). |
| Counts are off by hours | The time zone in **Settings → General** (default Asia/Jerusalem) and the PC's own clock. |
| An Excel import says a barcode is invalid | The check digit is wrong, or Excel dropped a leading zero (format the column as *Text*). Shop-internal codes are not accepted: only real EAN-8, UPC-A/E, EAN-13 and GTIN-14. |

## 12. Checklist for a count day

- [ ] `.\scripts\check-host.ps1` shows no warnings (power, Private network, firewall, task, backup less than a day old).
- [ ] The charger is plugged in; Turbo mode; the lid is open (or the laptop is on a stand).
- [ ] Windows updates are paused for the day.
- [ ] A **manual backup** was taken before the first scan (Settings → Backups → *Back up now*), and the backups
      folder was copied to a USB stick.
- [ ] Every worker has their own **Worker** account (Users page) and has signed in once on their phone.
- [ ] A phone was tried end to end: open `https://<address>:8443`, sign in, scan a barcode with the camera.
