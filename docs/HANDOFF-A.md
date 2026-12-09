# Session A handoff: scanner, camera, AI, phone access (for B, C, D, E and Wave 3)

Branch `wave2a-scanner` (on top of `wave1-foundation`). Read this after `docs/WAVE1-HANDOFF.md`; where they differ, this file
describes what the code does now. Companion docs: `docs/PHONE-SETUP.md` (phone steps, firewall, troubleshooting, optional HTTPS)
and `docs/AI-MODELS.md` (prompt, scoring, warm-up, thresholds, `npm run ai:benchmark`, measured numbers on this PC).

**Phone access in one line:** open `http://<PC Wi-Fi address>` (port 80, else 8000; the server prints `PHONES open: ...`), log in,
**Scanner → Open camera**. No certificate, no installation. HTTPS on 8443 and the 8080 certificate page still exist, **optional**.

## 1. Run it

```powershell
npm run dev:https      # API + phone port (plain HTTP :80, else :8000) [+ HTTPS :8443 when certificates exist] + Vite :5173
npm run build; npm start   # production: http://<ip> (or :8000) serves apps/web/dist, API and live updates
npm run certs          # OPTIONAL: local root CA (kept) + server certificate; fills TLS_* in .env
npm run test:e2e       # builds the web app, then Chrome with a FAKE camera; own server on :3131, own DB, plain HTTP
npm run ai:benchmark -- --dir <photos> --labels labels.csv --models qwen2.5vl:3b,qwen2.5vl:7b   # docs/AI-MODELS.md
npm run verify         # typecheck + lint + unit/integration tests (e2e is separate)
```

- **Tests:** `npm run verify` is green with **398** tests (shared 34, server 264 in 19 files, web 100 in 8 files; the first Wave 2A commit had 353), plus **9** browser tests in `npm run test:e2e` (about 25 s): live camera
  (linked pack, unknown barcode, error states) and, over plain HTTP, the photo scan with a 12 MP EXIF-rotated JPEG, the unknown-barcode
  photo flow, Socket.IO with WebSocket blocked (long-polling), and the Android flag card.
  Server tests added in this phase: `http-plain` (login + cookie not `Secure` over HTTP, `Secure` over HTTPS, no HSTS and no
  `upgrade-insecure-requests`, scan over HTTP, Socket.IO over polling-only / websocket-only / default, refused origins, port selection),
  `ai` (placeholders, Cyrillic, reference boost, warm-up, `WARMING_UP`, scoring units). Web: `photo-decode` (generated EAN-13 rasters,
  large and rotated, off-centre, upside down, blank), `scanner` (photo flows, Android card, error panel).
- `npm run lint` skips `**/.claude/**` through `--ignore-pattern` in the root `lint` script (the other sessions' git worktrees live there
  and are whole copies of the repo). `eslint.config.js` is unchanged (a hook protects it). Vitest, `tsc`, the server watcher
  (`--watch-path=./src` + shared `src`), Vite and Playwright all have workspace-relative roots, so none of them looks into `.claude/`.
- With certificates present the server listens on **both** HTTPS (`HTTPS_PORT` 8443) and plain HTTP (`PORT` 3030 and the phone port).
  Vite's proxy always goes to `http://localhost:PORT` (`apps/web/vite.tls.ts` `resolveApiTarget`): an HTTPS hop would make the
  cookie `Secure` and break login on `http://<ip>:5173`. `API_TARGET` still overrides.
- Cookie `Secure` is decided **per request** (`req.secure`), so login works over http and https. `COOKIE_SECURE=true` forces it
  (only for a TLS-terminating proxy). The old "TLS configured ⇒ Secure" rule is gone.
- The seed (`db:seed -- --dev`) still refuses to run when TLS is configured (Wave 1 rule); run it with `TLS_CERT_FILE=` set empty.

## 2. What exists now

| Area | Files |
|---|---|
| Listeners | `apps/server/src/server.ts` (PORT, phone port, optional HTTPS, opt-in helper, warm-up, shutdown), `apps/server/src/http/listen.ts` (`listenOn`, `listenOnFirstFree`), `config/env.ts` (`httpPorts`, `parseHttpPorts`, `certHelperPort`, `cookieSecure`) |
| Plain-HTTP fixes | `app.ts` (`hsts: false`, no `upgrade-insecure-requests`), `realtime/socket.ts` (`isSameOriginPolling`, `attach()` for every server), `apps/web/src/realtime/socket.ts` (default transports: polling first, then WebSocket) |
| Certificates (optional) | `apps/server/src/certs/{lan,pki,store,helper-server}.ts`, `apps/server/scripts/certs.ts`; files in `<DATA_DIR>/certs`: `rootCA.pem`, `rootCA.crt` (DER), `rootCA-key.pem` (private), `server.pem`, `server-key.pem`, `info.json` |
| HTTP helper (opt-in) | `startCertHelper` runs only when TLS is on **and** `HTTP_HELPER_PORT` is set (e.g. 8080; empty/`0` = off, the default). Serves `/`, `/rootCA.crt`, `/rootCA.pem`; everything else 307-redirects to HTTPS |
| Scan | `apps/server/src/modules/scan/{router,service,history}.ts`, `packages/shared/src/scan.ts` |
| AI | `apps/server/src/modules/ai/{router,service,ollama,scoring,benchmark}.ts`, `packages/shared/src/ai.ts`, `apps/server/scripts/ai-benchmark.ts` |
| Scanner page | `apps/web/src/features/scanner/*`: `ScannerPage`, live (`useCamera`, `useScanLoop`, `detector`, `scanGate`, `cameraErrors`, `CameraErrorPanel`), **photo** (`scanFromPhoto`, `photoDecode`, `photo`), `platform`, `AndroidFlagCard`, `ManualEntry`, `UnknownProductSheet`, `feedback`, `api`; `i18n/{he,en}/scanner.json` |
| Dev server | `apps/web/vite.config.ts` (`createViteConfig(mode, env)`), `apps/web/vite.tls.ts` |
| e2e | `e2e/` (own `tsconfig.json`, `playwright.config.ts` with a per-run data folder, `global-setup.ts`, `scanner.spec.ts`, `support/{barcode,photo}.ts`) |

## 3. API

- **`POST /api/scan`** `{ clientOpId, barcode, method: 'CAMERA'|'MANUAL', format? }`. Needs an ACTIVE session (else 409
  `SESSION_NOT_ACTIVE`, nothing stored, not even the idempotency key). One transaction writes the idempotency marker and a
  `BARCODE_SCAN` event (`productId`, `unitsPerScan` when found; `meta: { result: FOUND|UNKNOWN, format?, matchedBarcode? }`).
  A barcode read from a **photo** is a `CAMERA` scan like a live one (the server cannot and need not tell them apart).
  The product is looked up by the barcode **and its other GS1 forms** (UPC-A 12 / EAN-13 / EAN-8 zero-padded), raw form first.
  - `FOUND` → `{ status, barcode, product, unitsPerScan, matchedBarcode, eventId }`. **A pack barcode (`unitsPerScan > 1`) must be
    sent as `packs`, never `amount`** (pack contract); `QuantityActionSheet` already does it.
  - `UNKNOWN` → `{ status, barcode, gtin|null, eventId, suggestions: { history, reference, referenceStatus } }`.
    `history` = latest product with that barcode in an **earlier** session (name, price, kind, packSize, `unitsPerScan`/`packLabel`
    if the barcode was a pack link, other pack links, and `currentSessionProduct` when the unit product already exists today).
    `reference` = `ctx.reference.lookupBarcode(normalizedGtin)` hits, each re-validated with `referenceHitSchema`;
    `referenceStatus`: `OK | SKIPPED` (not a valid GTIN) `| TIMEOUT | ERROR`. A slow or failing source never fails the scan.
    The reference lookup runs **after** the transaction commits, with a ceiling of `scanTuning.referenceTimeoutMs` (8 s).
  - A retried request (same `clientOpId`) is logged once and answers `replayed: true` with fresh reads.
- **`POST /api/ai/recognize`**: multipart `image` (+ optional `barcode`), 5 MB, JPEG/PNG/WebP by declared type **and** magic bytes
  (400 otherwise, 413 when too big). Always 200 with `{ level: HIGH|LOW|FAIL, score, failReason, suggestion, proposedName,
  enrichment, model, latencyMs, eventId }`; Ollama trouble is `FAIL` + `failReason` (`UNAVAILABLE | MODEL_MISSING | TIMEOUT |
  INVALID_RESPONSE | LOW_QUALITY | DISABLED | WARMING_UP`), never a 5xx. `WARMING_UP` = the model is not in GPU memory yet; the photo is not
  sent. One photo reaches the GPU at a time (queue of 4, then 429).
- **`GET /api/ai/status[?fresh=true]`** → `{ enabled, reachable, modelPresent, loaded, warmingUp, model, checkedAt }` (cached 3 s).
  `loaded` comes from Ollama's `/api/ps`; asking while not loaded starts a load.
- `GET /api/scan/ping`, `GET /api/ai/ping` stay (Wave 1 auth tests use them).

## 4. What other sessions must know

- **B (inventory UI):** `ProductForm` has new **optional** props (`initial.packSize/unitsPerScan/label/existingProduct`, `priceHint`,
  `notice`); nothing existing changed. `createProductSchema` has an optional `aiEventId`. `Icon` has 4 more names
  (`camera`, `flashlight`, `switchCamera`, `keyboard`). `api/client.ts` sends a `FormData` body as multipart. **Do not use
  `crypto.randomUUID()`, `navigator.clipboard` or other secure-context-only APIs without a fallback**: phones use plain `http://`
  (`api/deviceId.ts` `randomId()` is the safe UUID).
- **C (analytics):** `BARCODE_SCAN` counts every scan including unknown ones; `meta.result` tells them apart. `AI_RECOGNITION`
  rows have `method: 'AI'`, `newValue: { level, score, failReason, suggestion, proposedName, enrichment }` (`enrichment.similarity` is the
  reference match) and `meta: { model, latencyMs, imageBytes }` (a size, never the image). **AI acceptance rate** = `PRODUCT_CREATE`
  events with `meta.ai` where `meta.ai.suggestedName` equals / is close to `meta.ai.acceptedName`, grouped by `meta.ai.level`.
- **D (ops):** phones now use the plain-HTTP phone port. **Firewall:** Node.js already has inbound allow rules (Private and Public)
  on this PC, which covers 80/8000/3030/8443; the explicit port rules and "network profile = Private" are still yours (commands in
  `docs/PHONE-SETUP.md`; the Wi-Fi is currently marked *Public*). A Windows service must run with the same `.env`; port 80 needs no
  admin on this PC. **Do not add HSTS** (it would lock browsers out of the plain-HTTP port). `npm run certs` replaces the mkcert plan:
  do not add mkcert; the server certificate lasts 800 days, schedule a yearly `npm run certs` + restart if HTTPS is used. The
  settings page should expose `ai.enabled`, `ai.model`, `ai.highThreshold`, `ai.lowThreshold`, `ai.timeoutMs`. Also consider
  `OLLAMA_KEEP_ALIVE`-style config: it is a constant (30 min) in `ai/ollama.ts`, and the server warms the model at start.
- **E (reference data):** the scan calls `ctx.reference.lookupBarcode(gtin)` with a **normalized** GTIN and `searchByName(text, 5)`
  for AI enrichment (local table only, 4 s ceiling). A fuzzy match >= 0.72 (`nameSimilarity`) fills brand/size and adds `0.3 × similarity`
  to the AI score; >= 0.8 makes the reference name the proposed name. So the reference table's **Hebrew names and brands directly
  improve photo recognition**. Every hit is shown with its `attribution`; `retailPriceAgorot` appears only as "Shelf price (a hint only)"
  and the price field is never prefilled.
- **Wave 3:** `e2e/` is the start of the Playwright suite (fake camera + generated barcode photos). It uses the Chrome installed on the
  PC (`E2E_CHANNEL=msedge` for Edge), no browser download. Each run uses its own data folder (`data-<timestamp>`), because Windows can
  keep an old one locked.

## 5. Decisions and deviations

1. **Plain HTTP is the main phone address (owner requirement):** no certificate, no 8080 page. The first plan (HTTPS + CA + helper) is
   kept as an option; the helper is opt-in and nothing listens on 8080 by default.
2. **Photo scan is first-class** (iPhone cannot use a live camera on `http://`): `<input type="file" accept="image/*" capture="environment">`,
   decoded in the browser with the self-hosted ZXing WASM. The photo is normalised first (EXIF rotation, 12 MP shrunk to <= 2400 px), then
   up to 12 variants are tried (1600 px, centre crop, 1000 px, rotated 90/270, top/bottom bands, centre rotated, upside down, 640 px, original
   size): ZXing's 1D reader only inspects rows near the middle, so bands and crops matter. A result must pass `isPlausibleScan`.
3. **Android Chrome on an insecure origin** gets the "Enable live scanning (1-minute setup)" card with the exact origin to copy and the steps for
   `chrome://flags/#unsafely-treat-insecure-origin-as-secure` (text only: Chrome blocks links to `chrome://`). It is not shown on iPhone or other browsers.
4. **Touched Wave 1 files:** `packages/shared/src/products.ts` (`aiEventId`), `products/service.ts` (`createProduct` validates the caller's own
   AI event and writes `meta.ai`), `config/env.ts` (`certsDir`, `certHelperPort`, `httpPorts`, `cookieSecure` rule), `app.ts` (`hsts: false`),
   `realtime/socket.ts` (same-origin polling, `attach`), `server.ts` (multi-listener rewrite), web `realtime/socket.ts` (transports),
   `api/client.ts` (FormData), `components/ProductForm.tsx`, `components/ui/Icon.tsx`, `vite.config.ts`/`vite.tls.ts`, `.gitignore`
   (`/certs/`, `*.crt`), `.env.example`, root `package.json` (scripts, lint ignore), `docs/ARCHITECTURE.md` (one "superseded" note).
   No schema change, no `AUDIT_ACTIONS` change.
5. **API port 3030 is now always listening** (plain HTTP), also when HTTPS is on. Before, HTTPS replaced it.
6. **Socket.IO uses polling first, then upgrades to WebSocket** (the Socket.IO default). A same-origin polling request has no `Origin` header, so
   `isSameOriginPolling` accepts it (no `Origin`, `sec-fetch-site` absent/same-origin/none, `transport=polling`); foreign origins are still refused.
   `transports: ['websocket', 'polling']` would **not** fall back by itself, hence the default.
7. **Decoder:** the `barcode-detector` **ponyfill** (ZXing-C++ WASM) is always used, not the native `BarcodeDetector`, so there is one tested
   path on Android and iPhone. The WASM is bundled by Vite (`?url` import, a hashed asset on our origin; no CDN; CSP `connect-src 'self'`,
   `'wasm-unsafe-eval'`).
8. **AI scoring and warm-up** follow the orchestrator's measurements of `qwen2.5vl:3b` (details in `docs/AI-MODELS.md`).
9. **Lint scope** is set in the `lint` script, not in `eslint.config.js` (protected by a hook).
10. **No Ollama install or model download** by this session; the model was pulled by the owner.

## 6. Known gaps

- **Not tested on a real phone.** Verified here: the whole flow in Chrome (fake camera for live, generated 12 MP rotated JPEGs for the photo
  scan, Android user agent for the card), Socket.IO with WebSocket blocked, login over plain HTTP, the certificate chain for the optional HTTPS.
  **Needs a real phone:** the camera app opening from **Open camera** on iPhone Safari and on Android Chrome, real iPhone photos (HEIC-to-JPEG
  conversion and the EXIF tag, focus, glare), the Android flag steps and the relaunch, the live camera over `chrome://flags`, torch and camera
  switching, vibration, the router/firewall path from a phone to this PC.
- AI accuracy on real shop photos is unknown: the 3B model is **weak on Hebrew** (measured, `docs/AI-MODELS.md`). Run `npm run ai:benchmark` with
  20-50 real photos against `qwen2.5vl:3b` and `qwen2.5vl:7b` and set the thresholds; 7B does not fit 6 GB (partial CPU offload, slower).
- The first model load can take minutes (over 180 s measured); the server warms it at start, the UI says "warming up".
- Decoding runs on the main thread (a live scan about 9 frames per second; a photo scan 0.3 to 2 s); a worker would free the UI on slow phones.
- Benchmark photos must already be about 1024 px (there is no image library to resize in Node).
- Plain HTTP means the login cookie is unencrypted on the Wi-Fi: acceptable on a private WPA2/WPA3 network (documented in `PHONE-SETUP.md`), not on open Wi-Fi.
- The optional certificate has no revocation info (CRL/OCSP): Windows `curl` needs `--ssl-no-revoke`; browsers and phones do not mind.
- `ai.*` settings have no UI yet (Wave D); `GET /api/ai/status` is cached for 3 s per server process.
