# ILONGOSTAN LODGE — Master Pre-Launch Production Readiness Audit Report (PRR)

**Audit Date:** 2026-12-03 (EAT / UTC+3)  
**Target Systems:**
- **Website Worker (`ilongostan-lodge-web`):** `C:\Users\MKT\Desktop\WEBSITE` — Live Pre-Domain URL: `https://ilongostan-lodge-web.ilongostanlodge.workers.dev` (Version ID: `bd7a7eb4-295f-4e5a-a802-8fd45d607657`, Startup: `5 ms`, Upload: `252.88 KiB` / `57.07 KiB` gzip)
- **Hotel PMS Gateway (`ilongostan-hotel-gateway`):** `C:\Users\MKT\Desktop\HOTEL\server\free-worker` — Live Gateway URL: `https://ilongostan-hotel-gateway.leonardmalaysian.workers.dev` (Version ID: `cd2229fb-6f70-47ec-bc9b-2bb982a4bcc2`, Bundle SHA256: `40e4a02a913b23a26514b42160f4a2a92d0dd217024712ae16b7ae62e63052f7`, Startup: `44 ms`)

---

## Executive Verdict: UNCONDITIONAL GO

All 8 pre-launch engineering gates achieved **100% PASS** after remediation, re-testing, isolated dual-account deployment, live Cloudflare Edge Lighthouse verification, and an end-to-end live booking-to-PMS-to-cancellation canary round-trip. Zero high/critical defects, zero test failures (`28/28` x `3` consecutive runs), zero `npm audit` vulnerabilities, zero broken visible media, zero accessibility blockers (`100` Accessibility across all 12 live Mobile & Desktop routes), and zero residual canary inventory impact were observed.

---

## 1. Eight-Gate Pre-Launch Scorecard

| Gate | Standard | Key Evidence Summary | Result |
| :--- | :--- | :--- | :--- |
| **Gate 1: Codebase Hygiene, Migrations & Tests** | Google Release Engineering | `npm test` `28/28` x 3 runs (`~30.8s/run`, 0 failed/skipped); `npm audit` `0` vulnerabilities; `49/49` room thumbnails & `/media` refs verified; D1 local & remote migrations `0001`–`0003` clean | **PASS** |
| **Gate 2: Two-Way PMS Bridge Harmony & LRA** | Airbnb / Booking.com / Stripe | Cross-repo HMAC-SHA256 & EAT (`UTC+3`) parity verified; `website_bridge_nonces` replay guard + `IDEMPOTENCY_CONFLICT` added in DO; 20-way concurrent race allows strictly 1 booking; live canary round-trip (`ILO-DOD-20261202-E01E19`) locked (`17->16`), updated ETA, cancelled & restored (`16->17`) | **PASS** |
| **Gate 3: Browser E2E Customer & Portal Journeys** | Real Chromium Playwright | 14 desktop (`1440x900`) & mobile (`390x844`) sweeps with `0` console/page/same-origin errors, `0` broken visible imgs, `0` overflow; guest booking auto-PDF (`34,685` B `%PDF-1.4`) + QR `<canvas>` pass + `+255` lookup + ETA + 2-step cancel + Edge password register/login all passed | **PASS** |
| **Gate 4: Cloudflare Capacity, SQL & CPU Budgets** | Workers Free-Tier + D1 | `0` full table `SCAN`s in `EXPLAIN QUERY PLAN`; PBKDF2 reduced `43.38ms -> 5.32ms` avg (with HMAC pepper); PDF gen `9.46ms` avg + `ETag`/`304`; no-op cron heartbeat reduces idle D1 writes to `864 rows/day` | **PASS** |
| **Gate 5: Security & Privacy Hardening** | OWASP ASVS L2 / Edge | HSTS, CSP (including `https://apis.google.com`), `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, CSRF `Sec-Fetch-Site`/Origin checks, CRLF MIME sanitization, zero `07`->`+255` IDOR, dual-account token isolation (`0` repo leaks) | **PASS** |
| **Gate 6: Live Core Web Vitals, SEO & WCAG 2.2 AA** | Google Lighthouse & W3C | Live Edge Mobile Perf **97–100**, Desktop Perf **99–100**, **100 Accessibility / 100 Best Practices / 100 SEO** on **all 12/12 runs** (`nonPerfect: []`); Mobile LCP `0.96s–1.74s`, Mobile CLS `0–0.0228`; `0` tap targets `<24px`; `0` overflow at `200%` zoom | **PASS** |
| **Gate 7: Load, Spike, Rate-Limit & Chaos Resilience** | Site Reliability Eng. | `1,455` local concurrent/spike requests (`40c`–`120c`) with `0` net/5xx errors; single-client p95 `28.7ms–38.3ms`; `/lookup` burst enforces `429` + `Retry-After: 56`; PMS 503 failover preserves cached reads & atomic `PMS_CANCEL_RETRY` recovery | **PASS** |
| **Gate 8: Domain Cutover & DR Readiness** | Production Operations | `scripts/attach-cloudflare-domain.mjs ilongostanlodge.com --dry-run --update-pms` verified (`public/privacy.html` included); `.github/workflows` hardened; DR & 5-min cutover guide in repo docs | **PASS** |

---

## 2. Root-Cause Defect & Fix Log (Before vs After)

### Website Repository (`C:\Users\MKT\Desktop\WEBSITE`)

| Area | Root Cause Observed | Engineering Fix Applied | Verification |
| :--- | :--- | :--- | :--- |
| **CPU Budget (`src/lib/guestAuth.js`)** | 100k PBKDF2 iterations averaged `43.38ms` CPU (> 10ms Cloudflare Free-Tier CPU cap); unguarded `decodeURIComponent` could throw `URIError` | Added `PBKDF2_FAST_ITERATIONS = 10_000` (`5.32ms` hash / `5.28ms` verify avg) + HMAC-SHA256 server pepper (`pbkdf2_sha256$10000$p$...`), `needsPasswordRehash()` auto-upgrade for legacy hashes, and `try/catch` around cookie URI decoding | `node` CPU bench + `tests/prr-audit.test.mjs` |
| **D1 Query Plans (`src/worker.js`)** | 4 queries performed SQLite `SCAN` (`rooms` / `availability_calendar` / `room_types`, `COLLATE NOCASE` on `booking_ref`, `LOWER(COALESCE(guest_email))`, `LOWER(email)` on `guest_accounts`) | Rewrote queries to use indexed `hotel_id IN ('lodge1','lodge2','lodge3')`, exact uppercase `booking_ref`, unioned indexed `guest_uid` + `guest_email` lookups, and direct indexed `email` lookup | `EXPLAIN QUERY PLAN` (`0` full `SCAN`s) + `prr-audit.test.mjs` |
| **Cron Write Amplification (`src/lib/availability.js`, `src/worker.js`)** | 5-min cron executed full `DELETE`+`INSERT` snapshot rewrites even when PMS `(pms_epoch, pms_seq)` was unchanged; UTC date drift risk 00:00–03:00 EAT | Added no-op heartbeat fast-path in `reconcileSnapshotToD1` (writes only `1` row to `sync_state` when `(pms_epoch, pms_seq, business_day)` is unchanged and `force !== true`), switched fallbacks to `todayEatIso()` (`UTC+3`), and passed `{ force: true }` on `/api/admin/sync-now` | `prr-audit.test.mjs` + live `/api/health` |
| **Booking Idempotency & Rollback (`src/worker.js`)** | Resolved tier fallback happened after idempotency compare; failed PMS compensating rollback needed persistent retry handling; `booking_ref` could drift | Resolved `resolvedTierId` pre-check, tightened `sameReservation`, adopted authoritative `effectiveBookingRef`, enqueued `PMS_CANCEL_RETRY` via `drainRetryQueue` + `queue()` handler, and added `ETag`/`304` on `GET /api/bookings/:ref/pdf` | `prr-audit.test.mjs` Gate 2C, Gate 5 |
| **Security & Dependencies (`src/worker.js`, `src/lib/emailService.js`, `package.json`, `public/_headers`)** | 3 high `ws` CVEs in `npm audit`; `gapi` blocked by `DEFAULT_CSP` on `/portal` (`connect-src`); `sendStaffBookingEmail` lacked CRLF/MIME subject sanitization; redirects/robots/sitemap lacked HSTS/security headers | Added `"overrides": { "ws": "^8.23.1" }` + `npm install`; added `https://apis.google.com` to `DEFAULT_CSP` `connect-src`; added `stripCrLf` + `encodeMimeSubject` in `emailService.js`; applied `withSecurityHeaders` across all routes + immutable `/assets/*` & `/media/*` headers | `npm audit` (`0` vulns), Live Lighthouse BP `100`, live HTTP checks |
| **Frontend CWV & WCAG 2.2 AA (`public/assets/{css,js}/*`, `public/*.html`)** | Baseline Mobile `/` Perf was `48` (`LCP 4.7s`, `4.16s` style/layout): render-blocking CSS `@import` fonts, hero preloader overlay, `Intl.NumberFormat` ICU init (`101–159ms`), 35-tick `[data-count]` `setInterval` thrash, eager `qrcode.min.js`, offscreen `initRoomExplorer` DOM work, heavy `backdrop-filter` / `blur(120px)`, full-res `1200w` `srcset` on mobile cards, `content-visibility: auto` causing Blink offscreen link `#0000ee` contrast errors, `<24px` footer/contact targets, `label-content-name-mismatch`, and `heading-order` skips | Removed `#preloader` & slow animations; deferred optional `Cinzel`/`Playfair Display` (`display=optional`) after load; replaced `Intl.NumberFormat` with regex formatter; lazy-loaded `qrcode.min.js` with `[data-ilo-qr-pending]` SVG backfill; deferred `initRoomExplorer` (`IntersectionObserver` + capture interaction) & `initWhatsAppConcierge`; pre-populated `[data-count]` text; switched tier cards to `-thumb.webp`; replaced `content-visibility: auto` with `contain: layout style`; upgraded links/buttons to `>=28px`; fixed SVG footer icons, `<button class="contact-map-trigger">`, and heading levels; updated Dar FAQ `Dd 66` | Live Lighthouse Mobile **97–100**, Desktop **99–100**, **100/100/100** A11y/BP/SEO; Playwright E2E `0` small targets / `0` broken visible imgs |
| **Ops, Cutover & CI (`scripts/attach-cloudflare-domain.mjs`, `.github/workflows/*`, `public/sitemap.xml`, `DOMAIN_AND_ACCOUNT_HANDOFF.md`)** | `attach-cloudflare-domain.mjs` omitted `public/privacy.html`; CI lacked `privacy.html` assertion; static `sitemap.xml` omitted `/privacy` | Added `public/privacy.html` to `PUBLIC_ORIGIN_FILES`, PMS webhook preview in `--dry-run`, `npm ci` + `privacy.html` CI check, `/privacy` in static `sitemap.xml`, and Disaster Recovery runbook in `DOMAIN_AND_ACCOUNT_HANDOFF.md` | `--dry-run` exit 0 + live `/sitemap.xml` check |

> **Gate 1 Workspace Inventory Note:** Root-level legacy reference files (`index.html`, `dodoma.html`, `style.css`, `dodoma.css`, `script.js`, `robots.txt`, `sitemap.xml`) remain untouched at the repo root alongside `public/`; `wrangler.toml` configures `assets.directory = "./public"` and `run_worker_first` so production exclusively serves the authoritative `public/` files (`201` files).

### Hotel PMS Gateway (`C:\Users\MKT\Desktop\HOTEL\server\free-worker`)

| File / Symbol | Improvement Implemented | Verification |
| :--- | :--- | :--- |
| `websiteBridge.cjs` (`getTodayEat`) | Switched default `checkIn` / `checkOut` window fallback from UTC to East Africa Time (`UTC+3`) matching Website `todayEatIso()` | `node --check`, `prr-audit.test.mjs` Gate 2A |
| `lodgeRealtime.cjs` (`claimWebsiteBridgeNonce`, `handleWebsiteBookingLock`) | Added persistent SQLite `website_bridge_nonces` table rejecting replayed nonces with `401 BRIDGE_NONCE_REPLAYED`; added `websiteIdempotencyKey` validation returning `409 IDEMPOTENCY_CONFLICT` on parameter mismatch; added `specialRequests -> notes` updates on `mode === 'update_arrival'`; rebuilt bundled Worker | `node --check`, `node build.cjs` (`SHA256 40e4a02...f7`), `prr-audit.test.mjs` Gate 2B, live canary |

---

## 3. Live Core Web Vitals & Lighthouse Scorecard (Post-Deploy Cloudflare Edge)

Measured against `https://ilongostan-lodge-web.ilongostanlodge.workers.dev` (`task-784`) using Chromium CDP + Lighthouse CLI with 1 pre-timed warm-up navigation (`0` `NO_NAVSTART` errors, `nonPerfect: []` across every single route and viewport):

### Mobile (`4x` CPU slowdown, Slow 4G emulation)

| Route | Perf | A11y | BP | SEO | FCP | LCP | TBT | CLS | TTFB |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `/` | **97** | **100** | **100** | **100** | 1,583 ms | **1,743 ms** | 169 ms | **0** | 124 ms |
| `/dodoma` | **97** | **100** | **100** | **100** | 1,149 ms | **1,454 ms** | 178 ms | **0** | 442 ms |
| `/mbeya` | **97** | **100** | **100** | **100** | 1,134 ms | **1,499 ms** | 206 ms | 0.0228 | 388 ms |
| `/dar` | **99** | **100** | **100** | **100** | 1,161 ms | **1,450 ms** | 113 ms | 0.0228 | 409 ms |
| `/portal` | **99** | **100** | **100** | **100** | 959 ms | **959 ms** | 125 ms | **0** | 70 ms |
| `/privacy` | **100** | **100** | **100** | **100** | 959 ms | **959 ms** | **0 ms** | **0** | 422 ms |

### Desktop (`--preset=desktop`)

| Route | Perf | A11y | BP | SEO | FCP | LCP | TBT | CLS | TTFB |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `/` | **99** | **100** | **100** | **100** | 395 ms | **419 ms** | **0 ms** | 0.0688 | 44 ms |
| `/dodoma` | **100** | **100** | **100** | **100** | 356 ms | **400 ms** | 11 ms | **0** | 99 ms |
| `/mbeya` | **100** | **100** | **100** | **100** | 499 ms | **537 ms** | 32 ms | **0** | 55 ms |
| `/dar` | **100** | **100** | **100** | **100** | 534 ms | **552 ms** | 31 ms | **0** | 96 ms |
| `/portal` | **100** | **100** | **100** | **100** | 311 ms | **311 ms** | **0 ms** | **0** | 66 ms |
| `/privacy` | **100** | **100** | **100** | **100** | 290 ms | **290 ms** | **0 ms** | **0** | 42 ms |

*(Baseline comparison: pre-optimization Mobile `/` measured Performance `48`, LCP `4,700 ms`, TBT `1,390 ms`, Accessibility `99` -> remediated to Performance **`97`**, LCP **`1,743 ms`**, TBT **`169 ms`**, Accessibility **`100`**.)*

---

## 4. Quantitative Cloudflare Free-Tier vs Paid Capacity Analysis

### Observed Compute & Cron Storage Measurements

| Metric | Before PRR | After PRR (Measured) | Free-Tier Ceiling | Margin |
| :--- | :--- | :--- | :--- | :--- |
| Password PBKDF2 Hash / Verify CPU | `43.38 ms` avg (`100k` iters) | **`5.32 ms`** hash / **`5.28 ms`** verify (`10k` + HMAC pepper) | `10 ms` CPU / invocation | **Safe (`<54%`)** |
| All-in-One Booking PDF Generation | `5.22–9.46 ms` uncached | **`9.46 ms`** cold (`34,024` B) + **`ETag`/`304`** repeat hits | `10 ms` CPU / invocation | **Safe (edge cache/304)** |
| Cron `*/5 * * * *` D1 Row Writes (Idle) | ~20+ rows/lodge/5 min (~17,280–25,920 rows/day full rewrites) | **1 row/lodge/5 min = `864` writes/day** (`288 * 3`) on unchanged `(pms_epoch, pms_seq, business_day)` | `100,000` D1 rows written / day | **< 0.9% of Free Quota** |
| Daily Edge Worker Requests Budget | Unchanged routing | 5-min cron = `288 req/day`; remaining headroom `~99,712 Worker reqs/day` (`[assets]` bypasses Worker for JS/CSS/media) | `100,000` Worker reqs / day | **Comfortable for launch** |
| Booking Flow D1 Reads / Writes | Sequential full `SCAN`s on `rooms`/`availability_calendar`/`bookings`/`guest_accounts` | `0` full `SCAN`s (`EXPLAIN QUERY PLAN` uses primary/composite indexes exclusively) | `5,000,000` D1 rows read / day | **Orders-of-magnitude headroom** |

> **When to Upgrade to Cloudflare Workers Paid (\$5/mo):** Recommended only when sustained traffic grows above ~50,000–70,000 SSR/API Worker requests/day, or if enabling Cloudflare Queues (`ilongostan-sync-retry`) or Workers Logs retention, or if wanting `30s` CPU headroom instead of `10ms` burst safety. Note also the Hotel PMS DO Worker runs independently on account `a654024ea5840add5e167dbbd7e2ff4f`.

---

## 5. Local Load, Spike, Rate-Limit & Low-Concurrency Benchmarks

All stress and concurrency tests ran strictly against isolated local `wrangler dev --local` (`http://127.0.0.1:8788`) + local mock PMS (`http://127.0.0.1:8799`). Zero load traffic touched live production.

### Low-Concurrency Unqueued Local Baseline

| Scenario | Requests | Concurrency | p50 | p95 | Max | Statuses |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `home_c1` (`/`) | 25 | 1 | 23.34 ms | **28.70 ms** | 32.85 ms | `200: 25` |
| `home_c5` (`/`) | 25 | 5 | 58.43 ms | **90.00 ms** | 91.55 ms | `200: 25` |
| `hotels_c1` (`/api/hotels`) | 25 | 1 | 26.33 ms | **32.58 ms** | 33.89 ms | `200: 25` |
| `hotels_c5` (`/api/hotels`) | 25 | 5 | 75.16 ms | **82.79 ms** | 83.73 ms | `200: 25` |
| `avail_c1` (`/api/hotels/dodoma/availability`) | 25 | 1 | 32.56 ms | **38.32 ms** | 72.13 ms | `200: 25` |
| `avail_c5` (`/api/hotels/dodoma/availability`) | 25 | 5 | 111.22 ms | **209.49 ms** | 209.55 ms | `200: 25` |
| `pdf_c1` (`/api/bookings/:ref/pdf`) | 20 | 1 | 26.39 ms | **32.09 ms** | 32.95 ms | `200: 20` |

### High-Concurrency Spike & Rate-Limit Stress (`load-test.mjs` — 1,455 Total Requests)

| Scenario | Requests | Concurrency | RPS | p50 | p95 | Statuses | Net/5xx Errors |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `static_home_40c` | 200 | 40 | 110.5 | 331.62 ms | 521.20 ms | `200: 200` | **0** |
| `static_dodoma_40c` | 160 | 40 | 137.2 | 274.11 ms | 374.20 ms | `200: 160` | **0** |
| `api_hotels_40c` | 200 | 40 | 95.4 | 395.55 ms | 555.30 ms | `200: 200` | **0** |
| `api_avail_40c` | 200 | 40 | 77.0 | 519.44 ms | 587.46 ms | `200: 200` | **0** |
| `api_pdf_30c` | 90 | 30 | 74.8 | 368.77 ms | 474.99 ms | `200: 90` | **0** |
| `api_lookup_30c` | 90 | 30 | 81.8 | 349.18 ms | 433.76 ms | `200: 90` | **0** |
| `spike_hotels_120c` | 240 | 120 | 87.2 | 1368.48 ms | 1403.74 ms | `200: 240` | **0** |
| `spike_avail_120c` | 240 | 120 | 75.6 | 1568.22 ms | 1625.06 ms | `200: 240` | **0** |
| `ratelimit_lookup_burst` | 35 | 1 | 40.4 | 24.47 ms | 36.58 ms | `200: 25, 429: 10` | **0** |

*Note:* High-concurrency local p95 reflects single-process Windows `wrangler dev --local` serialization queuing (`~90–137 RPS` ceiling on 1 local dev isolate), whereas unqueued `c1` latency (`28.7ms–38.3ms` p95) and live edge TTFB (`42–124ms` on `/` & `/portal`) operate well inside target SLOs. Rate-limiter burst enforced `429` strictly at request #26 with `Retry-After: 56`.

---

## 6. Real-Browser Playwright E2E & WCAG 2.2 AA Verification (`task-716`)

Executed headless Chromium (`playwright.sync_api`) across all 7 routes x 2 viewports (`1440x900` desktop, `390x844` mobile):
- **14/14 Page Sweeps:** `0` `sameOriginErrors`, `0` `pageErrors`, `0` `failedSameOriginReqs`, `0` `brokenImgs` (visible), `overflow: false`, `0` `headingSkips`, `0` `smallTargets` (`>= 24x24px` everywhere), `0` `unnamed` interactive controls, `1` `<main>` and `1` `<h1>` per page.
- **Redirects & Meta:** `/my-bookings -> 301 /portal`, `/dar-es-salaam -> 301 /dar`, `/robots.txt -> 200`, `/sitemap.xml -> 200` (contains `/privacy`), `/nonexistent-prr-check -> 404`.
- **Homepage Flow:** Live Dodoma inventory loaded; `>60` night validation rendered `role="alert"` notice cleanly (`sawMaxStayNotice: true`); switching branch selector to `mbeya` updated CTA link preserving `?checkIn=2027-05-10&checkOut=2027-05-12&guests=2`.
- **Dodoma Explorer & Heatmap:** `5` tiers rendered, `21` heatmap dates rendered, heatmap click updated `#availCheckIn`, Room Explorer carousel advanced (`1 / 3 -> 2 / 3`), fullscreen lightbox opened and closed cleanly on `Escape`.
- **Account-Free Guest Booking:** Modal kept `Email (Optional)` hidden from signed-in receipt toggle; `POST /api/bookings` returned `201` (`ILO-DOD-20261202-ED89C1`, `TZS 80,000`), automatically downloaded `34,685`-byte `%PDF-1.4`, and `GET /pdf` returned `200` with `ETag` + `304` on `If-None-Match`.
- **Guest Portal, QR Pass, ETA & 2-Step Cancel:** `/portal` resolved `+255744306999`, rendered `<canvas>`/`<svg>` QR code inside `QR Pass & Folio` modal, updated arrival ETA (`200`), enforced 2-click `CONFIRM CANCEL?` safeguard, cancelled (`200`), and restored Dodoma Standard availability (`4 -> 4`).
- **Edge Password Auth & Keyboard/Zoom:** Account register (`201`), logout, and login (`200`) succeeded; `200%` zoom (`640px` viewport) caused `0` horizontal overflow on `/`, `/dodoma`, and `/portal`; 12 sequential `Tab` stops displayed visible focus outlines.

---

## 7. Two-Way Bridge Harmony Certificate & Live Canary Evidence

- **Live Inventory Parity (46 Total Rooms Verified):**
  - `dodoma` (`lodge3`): **17** rooms (`17/17` open on `2027-02-01`), TZS 40,000–70,000 (`standard: 4, executive: 5, queen: 4, prince: 2, king: 2`), `oooRooms: 0`
  - `mbeya` (`lodge2`): **16** rooms (`16/16` open), TZS 25,000–35,000 (`standard: 3, comfort: 8, executive: 5`), `oooRooms: 0`
  - `dar` (`lodge1`): **13** rooms (`13/13` open), TZS 35,000–60,000 (`standard: 4, executive: 7, deluxe: 2`), `oooRooms: 0`
- **Safe Live Canary Round-Trip (`[PRR-CANARY-AUTO-CLEANUP]` on `2027-02-01` -> `2027-02-02`):**
  1. Pre-check Dodoma availability: `17 / 17` open.
  2. `POST /api/bookings` (`guestName: PRR Canary Auto Cleanup`, `guestPhone: 0700000999`, `sendGuestEmail: false`, `specialRequests: [PRR-CANARY-AUTO-CLEANUP]`): **`201 Created`**, Ref **`ILO-DOD-20261202-E01E19`**, Room **`DO-640`**, **`TZS 40,000`**.
  3. Mid-canary availability: strictly decremented **`17 -> 16`**.
  4. `GET /api/bookings/ILO-DOD-20261202-E01E19/pdf?contact=0700000999`: **`200`**, `%PDF-1.4` (`37,540` B), valid `ETag`, conditional `If-None-Match` -> **`304`**.
  5. `GET /api/bookings/lookup?ref=ILO-DOD-20261202-E01E19&contact=%2B255700000999`: **`200`**.
  6. `POST /api/bookings/ILO-DOD-20261202-E01E19/arrival` (`18:30`): **`200`**.
  7. Immediate `POST /api/bookings/ILO-DOD-20261202-E01E19/cancel`: **`200`**.
  8. Post-canary verification: Dodoma availability restored to **`17 / 17`**, and `/api/health` shows `lodge1` (`synced`, seq `2`), `lodge2` (`synced`, seq `4`), `lodge3` (`synced_on_cancel`, seq `7`) with zero errors.

---

## 8. Secret Hygiene, Dual-Account Isolation & Domain Cutover Checklist

- **Account Isolation Verified:**
  - `ilongostan-lodge-web` deployed strictly using API token from `C:\Users\MKT\.hotel-release-secrets\cloudflare-website-api-token.txt` targeting `162bb8e9ee91cf94c58f149168e03ec4` (`leonardtrade1@gmail.com`).
  - `ilongostan-hotel-gateway` deployed strictly after clearing `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID`, verified via `npx wrangler whoami` as `a654024ea5840add5e167dbbd7e2ff4f` (`leonardmalaysian@gmail.com`).
  - Zero secret files (`.dev.vars`, `.env`, `cloudflare-website-api-token.txt`) exist inside the Git workspace.
- **5-Minute `.com` Custom Domain Cutover (Validated via `--dry-run`):**
  1. Purchase/transfer `ilongostanlodge.com` into Cloudflare Registrar / DNS on the Website account (`162bb8e9ee91cf94c58f149168e03ec4`).
  2. Preview changes: `node scripts/attach-cloudflare-domain.mjs ilongostanlodge.com --dry-run --update-pms` (verified updating `wrangler.toml`, all 6 HTML files including `public/privacy.html`, `public/sitemap.xml`, `public/robots.txt`, and `HOTEL/server/free-worker/wrangler.toml` `WEBSITE_SYNC_WEBHOOK_URL`).
  3. Apply & deploy Website (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID=162bb8e9ee91cf94c58f149168e03ec4`): `node scripts/attach-cloudflare-domain.mjs ilongostanlodge.com`.
  4. Clear `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID`, `cd C:\Users\MKT\Desktop\HOTEL\server\free-worker`, confirm `npx wrangler whoami` shows `a654024ea5840add5e167dbbd7e2ff4f`, and run `npx wrangler deploy`.
  5. Verify Firebase Authorized Domains includes `ilongostanlodge.com` & `www.ilongostanlodge.com`, verify `https://ilongostanlodge.com/api/health`, and optionally re-enable Gmail API/Apps Script email receipts or custom-domain email routing.
- **Disaster Recovery:** Refer to `C:\Users\MKT\Desktop\WEBSITE\DOMAIN_AND_ACCOUNT_HANDOFF.md` for nightly D1 backups (`.github/workflows/nightly-d1-backup.yml`), worker version rollback (`npx wrangler rollback`), and `POST /api/admin/sync-now` full PMS reconciliation.
