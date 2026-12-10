# Opening StockCounter on a phone

**The camera scanner works inside the page, on every iPhone and Android phone: no photo, no AI, no certificate to install, no domain.**
The only price is ONE browser warning, once per phone.

## The 30-second version (camera scanner)

1. Phone on the **same Wi-Fi** (or this PC's hotspot) as the PC. Not mobile data, not a guest network that isolates devices.
2. Open **`http://extramarket.local`** (a fixed name: it works on any Wi-Fi the PC joins, see [The fixed name](#the-fixed-name-extramarketlocal)).
   If the name does not open on that phone, use **`http://<the PC's address>`** instead: the server prints both
   (`PHONES open: http://extramarket.local  (if the name does not open on a phone, use http://172.20.10.3)`). The phone is sent on
   by itself to the secure address `https://<same host>:8443` (the same name, or the same IP).
3. The browser shows a **warning page**. (The name and each IP address are separate addresses for the browser: the warning appears **once for each one** a phone uses.) This is expected: it only says the certificate was made by this PC and not by a public company.
   Tap through it **once** (the app has a drawn guide for it: **`http://<address>/help/https`**, also linked from the login page and the scanner page):
   - **iPhone (Safari):** "This Connection Is Not Private" → **Show Details** → **visit this website** → **Visit Website** (confirm with the phone's code or Face ID if asked).
   - **Android (Chrome):** "Your connection is not private" → **Advanced** → **Proceed to ... (unsafe)**.
4. Log in. On the **Scanner** page the camera opens by itself (tap **Allow** when the browser asks): point it at a barcode. The quantity panel opens after every
   read with the huge **+1**.
5. Next time on that phone there is no warning, and the camera simply opens.

If the redirect ever causes trouble: **Settings → General → "Send phones to the secure (https) address"** off. Then the plain `http://` address works as before
(the scanner page there shows a big **"פתח סורק מצלמה" / "Open camera scanner"** button that goes to the https address, and the Bluetooth scanner and typing work).

**How it works (for the person who looks after the PC):**
- Only PAGES are redirected (`http://<ip>/...` → `https://<ip>:8443/...`). `/api/*` (health, the API), `/socket.io`, static files, the help page `/help/https`,
  and the PC's own `localhost` stay on plain HTTP. There is **no HSTS**, so nothing is ever locked in.
- **The certificate follows the IP.** At every start and every 5 minutes the server compares the PC's current addresses with the ones the server certificate names. A new one
  (another Wi-Fi, an iPhone hotspot, a new lease) makes it re-issue the certificate from the existing local CA (the CA is never touched) and load it into the running server
  without a restart; the log says `[certs] ... re-issued ... without a restart`. A phone that already passed the warning for that CA is not asked again.
- Login works the same on both addresses (the session cookie is `Secure` on https). Live updates use Socket.IO with long-polling when the phone refuses the secure
  websocket, so they keep working on an untrusted certificate.

## The fixed name: `extramarket.local`

The PC's IP address changes with every Wi-Fi (a router that hands out a new lease, an iPhone hotspot, the shop's network). So the PC also answers a
**fixed name** on the local network, and phones open `http://extramarket.local` whatever the IP is today.

- **How:** multicast DNS (mDNS, also called Bonjour). The phone asks the Wi-Fi "who is `extramarket.local`?"; the server answers with the PC's current
  address on that network. No router setting, no account, nothing on the internet. The answer follows the PC: when the IP changes the server announces the new one
  within seconds (every 10 s it looks at the adapters).
- **Requirements:** the phone and the PC on the **same Wi-Fi** (or the PC's hotspot). A network that isolates devices ("client isolation", most guest Wi-Fi) blocks it,
  and the IP address too.
- **iPhone / iPad (and Macs):** `.local` names work natively. Nothing to set up.
- **Android:** Chrome on **many recent Android phones** resolves `.local` names; **some phones and older Android versions do not**, and Firefox and some
  vendor browsers may not either. There, type the **IP address** (`http://<the PC's address>`): it keeps working as before. The Settings page and the log show the current IP.
- **The browser warning appears once more for the name**, because the certificate warning is remembered per address. Tap through it once, exactly as for the IP
  (the help page `http://extramarket.local/help/https` shows how). The server certificate names `extramarket.local` next to the IP addresses.
- **Windows PCs and Macs on the same Wi-Fi** also resolve it (Windows 10/11 and macOS do mDNS), so the owner can open `http://extramarket.local` on the PC too.

**Settings → "Fixed name for the phones"** (admin):

| Setting | Meaning |
|---|---|
| Answer the name on the network | On by default. Off = the server stops answering (it says goodbye to the phones' caches) and phones use the IP only. |
| Network name | `extramarket` by default; the address is `<name>.local`. Letters, digits and hyphens only. Changing it issues a new certificate at once (no restart) and starts answering the new name. |
| Status | *Running*, *Checking that the name is free*, *Conflict*, *Not working: reason*, or *No Wi-Fi/Ethernet address*. It also lists the PC's current addresses and what phones open. |

**A name conflict:** before it answers, the server asks the network whether another device already uses the name. If one does (another computer or a router
announcing `extramarket.local`), the server logs `[mdns] NAME CONFLICT: <ip> also answers extramarket.local`, shows *Conflict* in Settings and **does not answer** until the other
device is gone (it looks again every minute). Pick another name in Settings, or switch the other device off.

**Windows details:** the server shares UDP port 5353 with Windows' own mDNS service (it only answers its own name and never touches the others). Windows Firewall must
let multicast DNS in for Node.js on **Private** networks: on this PC the "Node.js JavaScript Runtime" rules already allow UDP for `node.exe`, so nothing more is
needed. `scripts\setup-firewall.ps1` also creates an explicit rule **"StockCounter mDNS"** (inbound UDP 5353, Private profile, local subnet) for a PC where those Node.js rules do not exist
(run it once as Administrator, see [Windows firewall](#windows-firewall-only-if-the-phone-cannot-connect)). Check from the PC itself while the server runs:

```powershell
Resolve-DnsName extramarket.local          # Name, Type A, the PC's LAN address
ping -4 extramarket.local
```

## Which address


When the server starts it prints the line to use (the name first, the IP as the fallback):

```
[server] PHONES open: http://extramarket.local  (if the name does not open on a phone, use http://192.168.1.210)
```

| What | Address |
|---|---|
| **The app for phones** (plain HTTP) | `http://extramarket.local`, or `http://192.168.1.210` when port 80 is free (otherwise `http://extramarket.local:8000` / `http://192.168.1.210:8000`) |
| The same app, other ports | `http://192.168.1.210:3030` (always on), `https://192.168.1.210:8443` (only when you made a certificate, see the end) |
| Dev server with hot reload | `http://192.168.1.210:5173` (developers only) |

- The phone port is the first free of `HTTP_PORT` (default: try `80`, then `8000`). Set `HTTP_PORT=8123` in `.env` to force one
  port, or `HTTP_PORT=0` to switch the phone port off. Port 80 needs no administrator rights on Windows unless
  something else already uses it.
- The PC's Wi-Fi address can change; that is what the fixed name is for. (A "DHCP reservation" in the router for the PC is still a good idea
  for the IP fallback; `ipconfig` shows the current address.)
- Everything (web page, API and live updates) uses that one address. No second port is needed.

## Bluetooth scanner (works on any phone, over plain http)

A Bluetooth (or USB) barcode scanner in **keyboard (HID) mode** types the barcode into the page like a keyboard. It works on iPhone and
Android, on `http://`, with no camera permission.

1. Put the scanner in **HID / keyboard mode** (the manual of the scanner has a "HID" or "iOS/Android keyboard" barcode to scan) and set
   its **suffix to Enter** (Tab, or no suffix, also works: the page treats a fast burst followed by a short pause as one read).
2. **Pair** it: turn the scanner on, then open the phone's **Bluetooth settings** and pick it from the list (iPhone: Settings →
   Bluetooth; Android: Settings → Connected devices → Pair new device).
3. Open the app, sign in, open the **Scanner** page and **tap the screen once** (iOS needs one tap before a page may take the keyboard).
   The big barcode field says **Scanner ready** and stays focused by itself: after every count, toast, closed panel or tab switch.
4. **Scan.** The beep and buzz tell you it was read; the count panel opens with a huge **+1**. Press **Enter** (or tap +1) to add one,
   then scan the next: *scan → Enter → scan → Enter* without touching the screen. For a bigger number tap **Another amount**.
   A wrong check digit gives a low double beep and a message: scan again (the same code twice is accepted, for shop-internal codes).

With a hardware scanner connected, iPhone hides the on-screen keyboard; the page asks for no keyboard on purpose. **Type manually**
(under the field) brings the on-screen keyboard back.

The live camera needs a secure address: browsers only give a *web page* a live camera on `https://` or `localhost`. On plain `http://` only
Android Chrome can enable it (next section). The AI product photo was removed; unknown products use earlier sessions, the reference
data, the live sources and typing the name.

Tips for the photo: fill about half the width with the barcode, keep it sharp and flat, avoid glare, any orientation works
(portrait, landscape, upside down, big 12-megapixel photos from a new iPhone are all fine). If the app says it could not
read the barcode, retake it closer or with more light, or type the number.

## Android Chrome: live scanning in 1 minute (optional)

Chrome has one switch that lets a chosen `http://` address use the live camera. You do it once per phone; no certificate:

1. Open Chrome and go to the address `chrome://flags/#unsafely-treat-insecure-origin-as-secure`
   (type or paste it into the address bar: Chrome does not follow this link when it is tapped inside a page).
2. In the text box under **Insecure origins treated as secure** write this app's address **exactly**, with `http://` and the
   port if there is one: `http://192.168.1.210` (or `http://192.168.1.210:8000`). The Scanner page on an Android phone
   shows the right address in a box you can copy, with these same steps.
3. Set the drop-down next to it to **Enabled**.
4. Tap **Relaunch** at the bottom.
5. Open the app again. The "Enable live scanning" card is gone and the Scanner starts the camera by itself (allow the camera
   when Chrome asks). Typing the barcode stays available.

Only Chrome on Android shows this card. iPhone, Firefox, Samsung Internet and Edge do not support the switch: they use the
photo scan.

If the PC's address changes, change the address in the same box (or use a fixed address, see above).

## An icon on the home screen ("ספירת מלאי")

The app can sit on the phone's home screen like any other app: one tap opens the Scanner full screen, without the browser's
address bar. Do it once per phone, after the address works. (The same steps are in the app: **Help → home-screen card**.)

**iPhone (Safari)**

1. Open the app's address in **Safari** (other iPhone browsers cannot add it properly) and sign in.
2. Tap the **Share** button (the square with the arrow, at the bottom).
3. Scroll down and tap **Add to Home Screen**, then **Add**. The name is "ספירה".

**Android (Chrome)**

1. Open the app's address in **Chrome** and sign in.
2. Tap the **⋮** menu (top corner) and choose **Add to Home screen** (on some phones: **Install app**), then **Add**.

Notes:

- Chrome may **not** offer its own "Install" banner. The page is served over plain `http://` or with our own certificate that the
  browser does not trust, and browsers only show the install prompt for trusted secure pages. That is expected: use the menu
  item above, which always works.
- There is **no service worker**: the home-screen icon is only a shortcut that opens the Scanner. Offline counting works exactly
  as before (the page must already be open; see `docs/OFFLINE.md`).
- If the PC's address changes (no fixed name), the shortcut still points to the old address: delete it and add it again.
- The icons are drawn in `apps/web/public/icons/*.svg` and rendered to PNG by `node scripts/make-icons.mjs` (needs Playwright's
  Chromium; set `CHROME_PATH` to a chrome / chrome-headless-shell executable if Playwright's own is not installed). The PNGs are
  committed, so this is only needed to change the design.

## Security note (plain HTTP)

On `http://` the login cookie and the data travel unencrypted. On a private home or shop network protected with WPA2/WPA3
that is acceptable: only devices that joined the Wi-Fi can see the traffic. Do **not** use the plain-HTTP address on open or
shared Wi-Fi (cafés, guest networks), and do not forward its port on the router. The server sends no HSTS header, so
nothing forces a browser to HTTPS for this address; HTTPS stays available for anyone who wants it (last section).

## If something does not work

| What you see | What to do |
|---|---|
| `extramarket.local` does not open on a phone, the IP does | That phone cannot resolve `.local` names (some Android phones and browsers). Use `http://<the PC's address>` there. Check Settings → Fixed name: status *Running*? |
| `extramarket.local` opens on nobody | Settings → Fixed name: *Conflict* (another device answers the name: pick another name), *Not working* (port 5353, see the reason), or the switch is off. Same Wi-Fi, no client isolation? Windows firewall (below). |
| The warning page appears again after the name was introduced | Expected once: the phone remembers the warning per address, and `extramarket.local` is a new address for it. Tap through it as before. |
| The page never loads on the phone | Same Wi-Fi? Is the PC's address still `192.168.1.210` (`ipconfig`)? Windows firewall: see below. |
| "This site can't be reached" only on a new address | The PC got a new address from the router; use the new one (and reserve it). |
| The browser says "Not secure" in the address bar | Expected on `http://` (see the security note). Nothing to fix. |
| Login works but the page shows "reconnecting" | A proxy or the browser blocks WebSockets; the app falls back to long-polling by itself, no action needed. If it persists, check that the phone is on the PC's network. |
| Scanner says "No live camera on this address" | Expected on `http://` (only Android Chrome can enable it, steps above). Use a Bluetooth scanner or **Type manually**. |
| "The camera is not allowed" (live mode) | Chrome → lock icon → Permissions → Camera. Safari → aA → Website Settings → Camera. |
| The badge at the top says **Offline** / **Waiting to send** | The phone lost the connection. Keep the scanner page open and keep scanning: counts are saved on the phone and sent by themselves when the connection is back (open the badge to see them). A page that is closed or reloaded while offline cannot reopen. See [OFFLINE.md](OFFLINE.md). |
| Slow "AI is warming up" on the unknown-product photo | The local AI model is loading into the PC's graphics memory after a start; it takes up to a few minutes once, then answers in about 2 seconds. Typing the name always works. |

### Windows firewall (only if the phone cannot connect)

The phone connects *to* the PC, so Windows must allow it. On this PC Node.js already has inbound "allow" rules for the Private
and Public profiles, which covers any port it opens, including 80. If the phone still **times out**, check the firewall: a
Wi-Fi marked *Public* blocks incoming connections unless a rule allows them. As Administrator:

```powershell
# Administrator PowerShell
Set-NetConnectionProfile -InterfaceAlias "Wi-Fi" -NetworkCategory Private
New-NetFirewallRule -DisplayName "StockCounter" -Direction Inbound -Protocol TCP -LocalPort 80,8000,3030,8443,5173 -Action Allow -Profile Private
```

(`Get-NetConnectionProfile` shows the current category.)

For the fixed name (multicast DNS) the PC must also accept **inbound UDP 5353** on Private networks. The Node.js rules above already include UDP for `node.exe`; the
one-time Administrator script creates an explicit rule too and is safe to repeat:

```powershell
# Administrator PowerShell, in the StockCounter folder
.\scripts\setup-firewall.ps1        # TCP 80 / 8443 and UDP 5353 ("StockCounter mDNS"), Private profile, local subnet only
```

## Optional: HTTPS with our own certificate (live scanning on every phone)

Only needed if you want the **live** camera on iPhone or on browsers other than Chrome. StockCounter can make its own small
certificate authority (CA) on this PC; each phone installs that CA **once**, then `https://192.168.1.210:8443` is trusted
everywhere. Skip this section if the photo scan is good enough: it is.

On the PC (once, and whenever the Wi-Fi address changes):

```powershell
npm run certs          # creates the CA the first time, re-issues the server certificate every time
$env:HTTP_HELPER_PORT = '8080'; npm run dev:https      # or set HTTP_HELPER_PORT=8080 in .env; restart the server
```

- `npm run certs` writes to `<DATA_DIR>/certs` (never committed) and fills `TLS_CERT_FILE` / `TLS_KEY_FILE` in `.env`. When
  both exist the server **also** listens with HTTPS on `HTTPS_PORT` (8443); the plain-HTTP phone address keeps working.
- The certificate covers every Wi-Fi/Ethernet IPv4 of the PC (WSL/Hyper-V/VPN adapters are skipped), the PC name,
  `localhost` and `127.0.0.1`. Add another address with `npm run certs -- --ip 192.168.1.50`.
- **The Wi-Fi address changed?** Run `npm run certs` again and restart the server. The CA is kept, so phones need nothing new.
- `npm run certs -- --force-new-ca` replaces the CA itself; every phone must install the new one.
- Keep `rootCA-key.pem` private: whoever has it can mint certificates your phones trust. It stays in `<DATA_DIR>/certs`, the
  helper never serves it, and `.gitignore` keeps it out of git.
- The **install page** (plain HTTP, port 8080) is **off by default**. `HTTP_HELPER_PORT=8080` turns it on; it serves only the
  CA download and redirects everything else to HTTPS. Turn it off again afterwards (empty or `0`).

On each phone (once), with the install page on: open `http://192.168.1.210:8080`, tap **Download certificate** and compare the
fingerprint shown with the one `npm run certs` printed.

- **Android:** save `rootCA.crt`; Settings → Security (and privacy) → More security settings → Encryption & credentials
  (Samsung: *Install from device storage*) → **Install a certificate → CA certificate → Install anyway**; restart Chrome; open
  `https://192.168.1.210:8443`.
- **iPhone (Safari):** **Download certificate → Allow**; Settings → **Profile Downloaded → Install**; then Settings → General →
  About → **Certificate Trust Settings** → turn **on** full trust for *StockCounter Local CA*; open
  `https://192.168.1.210:8443`.
- Firefox on Android keeps its own list: Settings → About Firefox → tap the logo five times → Secret Settings →
  "Use third party CA certificates".
- The server certificate lasts about 2 years (`npm run certs` re-issues it); the CA lasts 10 years.

The CA exists only on this PC and nothing is sent to the internet. A trusted CA can sign *any* name, which is why its private
key must never leave this PC.
