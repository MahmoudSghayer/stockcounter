# Opening StockCounter on a phone

**The camera scanner works inside the page, on every iPhone and Android phone: no photo, no AI, no certificate to install, no domain.**
The only price is ONE browser warning, once per phone.

## The 30-second version (camera scanner)

1. Phone on the **same Wi-Fi** (or this PC's hotspot) as the PC. Not mobile data, not a guest network that isolates devices.
2. Open **`http://<the PC's address>`** (the server prints it: `PHONES open: http://...`, for example `http://172.20.10.3`). The phone is sent on
   by itself to the secure address `https://<same address>:8443`.
3. The browser shows a **warning page**. This is expected: it only says the certificate was made by this PC and not by a public company.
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

## Which address


When the server starts it prints the line to use:

```
[server] PHONES open: http://192.168.1.210
```

| What | Address |
|---|---|
| **The app for phones** (plain HTTP) | `http://192.168.1.210` when port 80 is free, otherwise `http://192.168.1.210:8000` |
| The same app, other ports | `http://192.168.1.210:3030` (always on), `https://192.168.1.210:8443` (only when you made a certificate, see the end) |
| Dev server with hot reload | `http://192.168.1.210:5173` (developers only) |

- The phone port is the first free of `HTTP_PORT` (default: try `80`, then `8000`). Set `HTTP_PORT=8123` in `.env` to force one
  port, or `HTTP_PORT=0` to switch the phone port off. Port 80 needs no administrator rights on Windows unless
  something else already uses it.
- The PC's Wi-Fi address can change. Give the PC a fixed address in the router (a "DHCP reservation") so the bookmark on
  the phones keeps working; `ipconfig` shows the current one.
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

## Security note (plain HTTP)

On `http://` the login cookie and the data travel unencrypted. On a private home or shop network protected with WPA2/WPA3
that is acceptable: only devices that joined the Wi-Fi can see the traffic. Do **not** use the plain-HTTP address on open or
shared Wi-Fi (cafés, guest networks), and do not forward its port on the router. The server sends no HSTS header, so
nothing forces a browser to HTTPS for this address; HTTPS stays available for anyone who wants it (last section).

## If something does not work

| What you see | What to do |
|---|---|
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
