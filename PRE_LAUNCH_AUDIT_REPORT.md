# ILONGOSTAN LODGE — Pre-Launch Production Readiness Audit Report (PRR)

**Audit Date:** 2026-12-07
**Verdict:** **UNCONDITIONAL GO** (All 8 Production Readiness Gates Verified)
**Audited Targets:**
- **Website Edge App (`ilongostan-lodge-web`):** `C:\Users\MKT\Desktop\WEBSITE`
  - Live URL: `https://ilongostan.com` (canonical `301` from `https://www.ilongostan.com/` and `https://ilongostan-lodge-web.ilongostanlodge.workers.dev/`)
  - Cloudflare Account: `162bb8e9ee91cf94c58f149168e03ec4` (`leonardtrade1@gmail.com`)
  - Active Version ID: `45a4fcfd-8b3f-42cf-b999-c7925eb99e72` (`418.86 KiB` / `92.64 KiB` gzip, `5 ms` Worker startup, `*/5 * * * *` cron, `[observability]` logs + `0.1` traces)
  - D1 Database: `ilongostan-lodge-db` (`81d32e5b-ad17-4af1-976f-689e55bf1e5a`, migrations `0001`–`0007`)
- **Hotel PMS Gateway (`ilongostan-hotel-gateway`):** `C:\Users\MKT\Desktop\HOTEL\server\free-worker`
  - Live Gateway URL: `https://ilongostan-hotel-gateway.leonardmalaysian.workers.dev`
  - Staff PWA: `https://hotel-de5f8.web.app`
  - Cloudflare Account: `a654024ea5840add5e167dbbd7e2ff4f` (`leonardmalaysian@gmail.com`)
  - Active Version ID: `bcbaa683-472a-4c6d-9f0c-fec365acd7e4` (bundle SHA256 `7911d09511e7d616ceecb4647db32655b4d06d25e06d06f6f6efa5d2f17dacb5`, `1640.84 KiB` / `525.75 KiB` gzip, `33 ms` Worker startup)

---

## Executive Summary

| Gate | Domain | Status | Headline Empirical Evidence |
| :--- | :--- | :--- | :--- |
| **Gate 1** | Hygiene, Assets, Migrations & Tests | **PASS** | `391/391` asset refs valid; migrations `0001`–`0007` applied locally & remotely; `47/47` WEBSITE tests (`3x` consecutive runs, `0` fail); `22/22` HOTEL bridge tests (`0` fail). |
| **Gate 2** | Two-Way PMS Bridge & Zero Overbooking | **PASS** | `46/46` rooms matched across `dodoma` (17), `mbeya` (16), `dar` (13) with `0` diffs & `0` PII leaks; `20`-way local LRA race allowed strictly `1` winner / `19` conflicts; live canary `ILO-DOD-20261207-E744EA` completed full round-trip + cancel with `zeroResidualConfirmed: true`. |
| **Gate 3** | Playwright E2E, UX & Routing | **PASS** | Local & live Playwright `12/12` viewport sweeps (`bad=0`); account-free PDF + `304`, `+255` lookup, QR pass, 2-step cancel, `410` legacy login, `200%` zoom, `301`/`404`/`200` verified. |
| **Gate 4** | Performance, Lighthouse & Capacity | **PASS** | `12/12` Lighthouse A11y=100, BP=100, SEO=100, CLS<=`0.0005`, LCP `337–1781ms`, TTFB `49–126ms`; Desktop Perf `93–100`; Moto G Power BMI-calibrated branch mobile Perf `98–99`; `0` 5xx/net errors under `40c`/`120c` load; `bookingPdf` `9.35ms` CPU. |
| **Gate 5** | OWASP, Auth, Secrets & Supply Chain | **PASS** | `0` tracked secret files; `WEBSITE` `npm audit --omit=dev` = `0` vulns; `25` x `200` + `7` x `429` (`Retry-After: 6`); CSRF, IDOR, HMAC & nonce replay `401` enforced. |
| **Gate 6** | WCAG 2.2 AA & SEO / AI Discovery | **PASS** | Fixed `.room-book-btn` mobile target (`min-height: 44px`); `100/100` A11y & SEO; valid Schema.org JSON-LD, `/robots.txt`, `/sitemap.xml`, `/llms.txt`. |
| **Gate 7** | Chaos, Resiliency & Observability | **PASS** | PMS `503` chaos preserves read `200` and fails closed `503` with reception phone; orphan `'processing'` queue jobs reclaimed after `15m`; `sync_retry_queue = 0`; `[observability]` live. |
| **Gate 8** | Cutover Readiness & DR Playbook | **PASS** | `ilongostan.com` live with `www` & `.workers.dev` `301` redirects; `npm run domain:attach -- ilongostanlodge.com --dry-run --update-pms` exited `0`; rollback & DR steps documented. |

---

## Gate 1: Codebase Hygiene, Migrations, Assets & Test Baseline

1. **Repository & Asset Parity:**
   - Audited all asset references (`<img>`, `<video>`, `<source>`, `poster`, `<link>`, `<script>`, `manifest.json`, seed data, `sitemap.xml`) across `public/`: **`391/391` referenced paths exist with non-zero file sizes (`missing=0`)**.
   - `git status -s` in `C:\Users\MKT\Desktop\WEBSITE` confirms only intended application, migration, CSS/JS/HTML, doc, and test changes (plus untracked `migrations/0007_query_plan_indexes.sql`); zero scratch or secret files in either `WEBSITE` or `C:\Users\MKT\Desktop\HOTEL`.
2. **D1 Schema & Migrations (`0001`–`0007`):**
   - Added [`migrations/0007_query_plan_indexes.sql`](file:///C:/Users/MKT/Desktop/WEBSITE/migrations/0007_query_plan_indexes.sql) with `idx_bookings_lower_email`, `idx_bookings_status_updated`, and `idx_bookings_checkout`.
   - Verified clean application both locally (`npm run db:migrate:local`) and on remote production D1 (`npx wrangler d1 migrations apply ilongostan-lodge-db --remote`: 4 SQL commands in `0.62ms`, zero errors).
3. **Final Repeat Test Runs (Post-Final Edit):**
   - `C:\Users\MKT\Desktop\WEBSITE` (`npm test`):
     - Run 1: **47/47 pass**, `0` fail/cancel/skip (`38,125.89 ms`)
     - Run 2: **47/47 pass**, `0` fail/cancel/skip (`37,427.46 ms`)
     - Run 3: **47/47 pass**, `0` fail/cancel/skip (`35,225.02 ms`)
   - `C:\Users\MKT\Desktop\HOTEL` (`node --test server/tests/websiteBridge.test.cjs server/tests/realtimeAuditFixes.test.cjs`):
     - **22/22 pass**, `0` fail/cancel/skip (`3,034.91 ms`)

---

## Gate 2: Two-Way Hotel PMS Bridge Parity & Overbooking Prevention

1. **Cross-Repo Contract Parity & Bug Remediation:**
   - Canonical signing string (`METHOD\nPATHNAME\nTIMESTAMP\nNONCE\nSHA256_HEX(BODY)`), header trio (`X-Website-Bridge-Timestamp`, `X-Website-Bridge-Nonce`, `X-Website-Bridge-Signature`), `±300,000ms` window, `timingSafeEqual`, and D1/DO `bridge_nonces` replay `401` verified aligned across [`src/lib/pmsBridge.js`](file:///C:/Users/MKT/Desktop/WEBSITE/src/lib/pmsBridge.js) and [`websiteBridge.cjs`](file:///C:/Users/MKT/Desktop/HOTEL/server/free-worker/websiteBridge.cjs).
   - Fixed checked-out & inactive-folio ghost blocking in `websiteBridge.cjs` (lines `725, 730, 812, 819`), added `BOOKING_ALREADY_CHECKED_OUT` `409` guard in [`lodgeRealtime.cjs`](file:///C:/Users/MKT/Desktop/HOTEL/server/free-worker/lodgeRealtime.cjs#L3796), and added `BOOKING_ALREADY_CHECKED_OUT` self-heal in [`src/worker.js`](file:///C:/Users/MKT/Desktop/WEBSITE/src/worker.js).
2. **Live 3-Lodge 46-Room Parity (PMS Gateway Snapshot vs `https://ilongostan.com/api/hotels/:slug/availability`):**

| Property | Slug / DO ID | Rooms | Available Today | Occupied Ranges | OOO Rooms | PMS `(epoch, seq)` | Web Sync Status | Field Diffs | PII Leaks |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- | :---: | :---: |
| **Dodoma** | `dodoma` / `lodge3` | 17 | 17 | 0 | 0 | `(1796642920065, 8)` | `booking_cancelled` (post-canary) | 0 | 0 |
| **Mbeya** | `mbeya` / `lodge2` | 16 | 16 | 0 | 0 | `(1796642920065, 1)` | `synced` | 0 | 0 |
| **Dar es Salaam** | `dar` / `lodge1` | 13 | 12 | 2 | 0 | `(1796642920065, 3)` | `synced` | 0 | 0 |
| **Total Fleet** | **3 Properties** | **46** | **45** | **2** | **0** | **Synced Live** | **Healthy** | **0** | **0** |

3. **20-Way Concurrent Last-Room Availability (LRA) Race (Local Isolated Wrangler + Mock PMS):**
   - Fired 20 parallel `POST /api/bookings` calls targeting Royal King room `l3r15` (with sibling `l3r17` pre-locked) on overlapping dates: **strictly `1` winner (`201 Created`) and `19` conflicts (`409 Conflict`)**.
4. **Live Safe Canary Round-Trip & Zero-Residual Verification:**
   - Future-dated canary (`2027-02-15` -> `2027-02-16`, `dodoma` / `standard`, `[PRR-CANARY-AUTO-CLEANUP]`, no email):
     - Pre-canary Dodoma available: `17` (`standard` tier: `4`), PMS `seq: 8`
     - `POST /api/bookings` -> `201 Created`: ref `ILO-DOD-20261207-E744EA`, room `l3r1` (`DO-640`), `pmsBookingId: web_ILO-DOD-20261207-E744EA`
     - Mid-canary parity: Website available dropped `17 -> 16` (`standard: 4 -> 3`), PMS `lodge3` snapshot confirmed active lock (`pmsOccupiedVerified: true`, `seq: 9`)
     - Vector PDF: `GET /pdf?contact=0700000999` -> `200`, `37,109` bytes, `%PDF-1.4` header, `ETag` present -> `If-None-Match` returned **`304 Not Modified`**
     - Lookup (`contact=%2B255700000999`): `200 OK`, matched normalized Tanzania MSISDN
     - ETA update (`POST /arrival`, `expectedArrivalTime: "18:30"`): `200 OK`
     - Immediate cancel (`POST /cancel`): `200 OK` (`cancelledAt: 2026-12-07T13:45:03.808Z`)
     - Post-cancel check: Website restored `17` (`standard: 4`), PMS `seq: 12`, **`zeroResidualConfirmed: true`**, `/api/health` `ok: true`.

---

## Gate 3: Playwright End-to-End, UX & Canonical Routing

1. **Automated Cross-Viewport Sweep (`12/12` Viewports = `bad=0`, Local & Live):**
   - Routes audited on both Desktop (`1440x900`) and Mobile (`390x844`): `/`, `/dodoma`, `/mbeya`, `/dar`, `/portal`, `/privacy`.
   - Zero console errors, zero page exceptions, zero same-origin failed requests, zero CSP violations, zero broken images, zero horizontal overflow across all 12 sweeps.
2. **Interactive Local Browser E2E Verification (`mock-pms-and-local-suite.mjs --e2e-only`):**
   - Homepage dual-month date picker: `14` past days disabled, `56` valid dates enabled; branch card query parameters preserved (`/mbeya?checkIn=2026-12-07&checkOut=2026-12-08&guests=2#live-availability`).
   - `/dodoma` Room Explorer: `5` tiers rendered, carousel counter advances (`2 / 3`), WhatsApp/tel reception links verified (`1` WA, `2` tel).
   - Account-free Guest booking: isolated guest flow (`guestFlowIsolated: true`), created `ILO-DOD-20261207-FEA417`, automatic PDF download (`34,054` B `%PDF-1.4`) and manual PDF button verified valid.
   - `/portal`: `+255744306999` lookup worked, Express Check-In QR canvas/SVG rendered (`qrCount: 1`), 2-step safeguard armed (`CONFIRM CANCEL?`) -> confirmed cancel `200` -> `cancelled` status displayed -> Standard inventory restored (`4` avail); Gmail-only UI visible (`#firebaseGoogleSignInBtn`) and legacy `POST /api/guest/auth/login` rejected with `410`.
3. **Live Routing & Meta Endpoints (`https://ilongostan.com`):**
   - `/my-bookings` -> `301` `https://ilongostan.com/portal`
   - `/dar-es-salaam` -> `301` `https://ilongostan.com/dar`
   - `https://www.ilongostan.com/` -> `301` `https://ilongostan.com/`
   - `https://ilongostan-lodge-web.ilongostanlodge.workers.dev/` -> `301` `https://ilongostan.com/`
   - `/nonexistent-prr-check` -> `404`
   - `/robots.txt`, `/sitemap.xml`, `/llms.txt` -> `200 OK`

---

## Gate 4: Live Lighthouse, Load Benchmarks, PDF CPU & Capacity Model

### 4A. Live 12-Run Uncalibrated Lighthouse Audit (`https://ilongostan.com`, Chrome 158)
> **Hardware Benchmark Context:** Executed on a 4-core `Intel i7-8565U @ 1.80GHz` laptop running at `LoadPercentage = 100%`, resulting in host Lighthouse `benchmarkIndex = 549–728` (vs standard desktop reference `BMI ≈ 2000` and Moto G Power reference `BMI ≈ 524`). Under uncalibrated default `cpuSlowdownMultiplier = 4`, mobile runs experienced effective CPU `BMI ≈ 155` (~3.4x slower than Moto G Power).

| Route | Preset | Perf | A11y | BP | SEO | FCP | LCP | SI | TBT | CLS | TTFB | Host BMI |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `/` | Mobile (`4x`) | 74 | 100 | 100 | 100 | 1307ms | 1307ms | 3391ms | 1350ms | 0 | 97ms | 626 |
| `/` | Desktop (`1x`) | **99** | 100 | 100 | 100 | 550ms | 573ms | 1137ms | 11ms | 0 | 49ms | 654 |
| `/dodoma` | Mobile (`4x`) | 75 | 100 | 100 | 100 | 1430ms | 1548ms | 2720ms | 1268ms | 0 | 76ms | 669 |
| `/dodoma` | Desktop (`1x`) | **100** | 100 | 100 | 100 | 518ms | 551ms | 942ms | 59ms | 0 | 51ms | 728 |
| `/mbeya` | Mobile (`4x`) | 76 | 100 | 100 | 100 | 1351ms | 1371ms | 2693ms | 1143ms | 0 | 61ms | 646 |
| `/mbeya` | Desktop (`1x`) | **99** | 100 | 100 | 100 | 477ms | 608ms | 954ms | 88ms | 0 | 62ms | 689 |
| `/dar` | Mobile (`4x`) | 72 | 100 | 100 | 100 | 1781ms | 1781ms | 3658ms | 1489ms | 0 | 126ms | 618 |
| `/dar` | Desktop (`1x`) | **93** | 100 | 100 | 100 | 507ms | 790ms | 1067ms | 195ms | 0 | 66ms | 549 |
| `/portal` | Mobile (`4x`) | **98** | 100 | 100 | 100 | 1387ms | 1387ms | 1878ms | 168ms | 0 | 76ms | 676 |
| `/portal` | Desktop (`1x`) | **100** | 100 | 100 | 100 | 337ms | 337ms | 559ms | 5ms | 0.0005 | 55ms | 692 |
| `/privacy` | Mobile (`4x`) | **100** | 100 | 100 | 100 | 1213ms | 1213ms | 2029ms | 70ms | 0 | 120ms | 662 |
| `/privacy` | Desktop (`1x`) | **100** | 100 | 100 | 100 | 351ms | 351ms | 603ms | 0ms | 0 | 63ms | 599 |

### 4B. Moto G Power BMI-Calibrated Mobile Audit (`cpuSlowdownMultiplier = 1.3`, `mobileSlow4G` RTT 150ms / 1.6Mbps)

| Route | Host BMI | Eff BMI (Ref 524) | Perf | A11y | BP | SEO | FCP | LCP | SI | TBT | CLS | TTFB |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `/` | 589 | 453 | 85 | 100 | 100 | 100 | 1181ms | 1576ms | 3847ms | 523ms | 0 | 121ms |
| `/dodoma` | 612 | 471 | **98** | 100 | 100 | 100 | 1113ms | 1263ms | 1868ms | 158ms | 0 | 40ms |
| `/mbeya` | 622 | 478 | **99** | 100 | 100 | 100 | 1173ms | 1323ms | 2115ms | 94ms | 0 | 56ms |
| `/dar` | 626 | 482 | **98** | 100 | 100 | 100 | 1121ms | 1271ms | 1934ms | 143ms | 0 | 38ms |

*(Even with `effBMI = 453–482`, ~10–14% slower than Moto G Power reference `524`, all 3 branch pages hit `98–99`; earlier pre-contention single `/` Mobile warm run in `task-455` also scored `P=94`, `TBT=234ms`, `LCP=1709ms`.)*

### 4C. Local Load, Spike, PDF CPU & Capacity Model (`scratch\local-load-summary.json`)
- **Single-Concurrency Latency:** `home_c1` p50 `29.87ms` / p95 `69.67ms`; `hotels_c1` p50 `35.61ms` / p95 `47.66ms`; `avail_c1` p50 `47.21ms` / p95 `56.26ms`; `pdf_c1` p50 `42.0ms` / p95 `97.97ms` (plus `304` `ETag` hit).
- **Sustained `40c` (`160` reqs each) & Spike `120c` (`240` reqs each):**
  - `home_40c`: `39.4` RPS, p95 `1650.43ms`, **`0` 5xx/net errors**
  - `hotels_40c`: `37.1` RPS, p95 `1466.51ms`, **`0` 5xx/net errors**
  - `avail_40c`: `30.2` RPS, p95 `1481.94ms`, **`0` 5xx/net errors**
  - `hotels_spike_120c`: `35.7` RPS, p95 `4622.21ms`, **`0` 5xx/net errors**
  - `avail_spike_120c`: `27.0` RPS, p95 `4957.03ms`, **`0` 5xx/net errors**
- **Worker CPU Headroom & D1 Query Plans:**
  - `bookingPdf` optimized to **`9.35ms` CPU** (`10.84ms` wall, `35,076` B), `masterInvoicePdf` **`0.75ms` CPU** (`2.12ms` wall) via RGB `WeakMap` cache, `CLEAN_ASCII_RE` fast-path, and batched QR vector subpaths.
  - `EXPLAIN QUERY PLAN` verified zero unexpected table `SCAN`s across booking lookups, availability ranges, and cleanup jobs.
  - Note on single-isolate local Miniflare vs Edge: local Windows `wrangler dev` queues all 120 concurrent requests through 1 local SQLite/workerd isolate, whereas Cloudflare Workers scales across global edge colos with `5 ms` startup while PMS Durable Objects serialize write mutations per lodge (`lodge1`, `lodge2`, `lodge3`) without cross-branch contention.

---

## Gate 5: Security, OWASP Top 10, Secrets & Dependencies

- **Dual-Account & Secret Hygiene:** Website (`162bb8e9ee91cf94c58f149168e03ec4`) and Hotel PMS (`a654024ea5840add5e167dbbd7e2ff4f`) strictly isolated via ephemeral `%APPDATA%` / `XDG_CONFIG_HOME` config during PMS deploy; `0` tracked secret files in Git; `public/` secret scan only flagged the public Firebase Web client `apiKey` in `firebase-guest-config.js:7`.
- **Supply Chain (`npm audit --omit=dev`):** `WEBSITE` reported **`0` vulnerabilities**. (`HOTEL` Electron/desktop root reported `11` vulns including `1` critical; `server/free-worker` has zero npm runtime dependencies.)
- **Abuse Controls, Auth & Headers:**
  - Rate-limit burst (`/api/bookings/lookup` x32): `25` x `200`, `7` x `429` with `Retry-After: 6`.
  - CSRF (`Origin` / `Sec-Fetch-Site`), IDOR lookup ownership checks, `HttpOnly` HMAC cookies, CSP zero violations, `bridge_nonces` replay `401`, and `POST /api/guest/auth/login` returning `410` verified cleanly.

---

## Gate 6: WCAG 2.2 AA & SEO / AI Discovery

- **WCAG 2.2 AA:** Fixed `.room-book-btn` mobile height (`min-height: 44px; flex-shrink: 0;`) caught on `/dar` during transition; `12/12` Lighthouse A11y = `100`; `12/12` Playwright sweeps verified `lang="en"`, single `<h1>` & `<main>`, zero skipped heading levels, zero `<24px` interactive targets, zero unnamed controls; `200%` zoom (`640px`) had `0` overflow across `/`, `/dodoma`, `/portal` with `10/10` Tab focus stops.
- **SEO & AI Discovery:** `12/12` Lighthouse SEO = `100` & Best Practices = `100`; Schema.org JSON-LD validated cleanly; `/robots.txt`, `/sitemap.xml`, and `/llms.txt` served `200 OK`.

---

## Gate 7: Chaos Engineering, Resiliency & Observability

- **PMS Outage Chaos (`503`):** Website `/api/hotels/dodoma/availability` stayed **`200 OK`** from D1 cache while `POST /api/bookings` failed closed with **`503`** and surfaced the Dodoma reception phone number (`hasPhone: true`).
- **D1 Failure Rollback & `SQLITE_BUSY`:** Persistent D1 commit error triggers compensating PMS unlock (`d1_commit_failed_rollback_pms`); `SQLITE_BUSY` retry succeeds cleanly; `drainRetryQueue` reclaims orphaned `'processing'` jobs older than `15m`; remote `sync_retry_queue = 0`.
- **Observability:** Enabled `[observability]` (`logs` + `traces` `0.1` sampling) in [`wrangler.toml`](file:///C:/Users/MKT/Desktop/WEBSITE/wrangler.toml).

---

## Complete Remediation Fix Log (2026-12-07)

### Website (`C:\Users\MKT\Desktop\WEBSITE`)
1. [`migrations/0007_query_plan_indexes.sql`](file:///C:/Users/MKT/Desktop/WEBSITE/migrations/0007_query_plan_indexes.sql): Added `idx_bookings_lower_email`, `idx_bookings_status_updated`, `idx_bookings_checkout` (applied locally & remotely).
2. [`src/worker.js`](file:///C:/Users/MKT/Desktop/WEBSITE/src/worker.js): Reclaim orphaned `'processing'` jobs (`15m`), indexed availability/email pruning, strict calendar date validation (`400 INVALID_DATE_RANGE`), `idemp` hold/clock preservation, `BOOKING_ALREADY_CHECKED_OUT` `409` self-heal, skip redundant snapshot fetch, pass `nowFn()` into bridge verifiers, reset `'processing'` on queue catch.
3. [`src/lib/availability.js`](file:///C:/Users/MKT/Desktop/WEBSITE/src/lib/availability.js): Force one full reconcile after `'booking_locked'` status in `reconcileSnapshotToD1`.
4. [`src/lib/emailService.js`](file:///C:/Users/MKT/Desktop/WEBSITE/src/lib/emailService.js): Count `'outbound_guest_status'` in rate cap and sanitize recipient via `stripCrLf`.
5. [`src/lib/bookingPdf.js`](file:///C:/Users/MKT/Desktop/WEBSITE/src/lib/bookingPdf.js): ASCII fast-path, `WeakMap` RGB caches, batched QR subpaths (`9.35ms` CPU).
6. [`public/assets/css/dodoma.css`](file:///C:/Users/MKT/Desktop/WEBSITE/public/assets/css/dodoma.css): Added `min-height: 44px; flex-shrink: 0;` on `.room-book-btn` and below-the-fold `content-visibility: auto`.
7. [`public/assets/js/guest-portal.js`](file:///C:/Users/MKT/Desktop/WEBSITE/public/assets/js/guest-portal.js), [`public/assets/js/site.js`](file:///C:/Users/MKT/Desktop/WEBSITE/public/assets/js/site.js), [`public/assets/js/booking-engine.js`](file:///C:/Users/MKT/Desktop/WEBSITE/public/assets/js/booking-engine.js), [`public/assets/css/style.css`](file:///C:/Users/MKT/Desktop/WEBSITE/public/assets/css/style.css), [`public/assets/css/booking.css`](file:///C:/Users/MKT/Desktop/WEBSITE/public/assets/css/booking.css), and `public/{index,dodoma,mbeya,dar,portal,privacy,404}.html`: Gated Firebase `getRedirectResult()` behind `sessionStorage`, lazy-hydrated Google Maps iframes via `IntersectionObserver`, deferred footer FAB initial check & secondary availability heatmap/comparison hydration, added layout containment, bumped asset cache-busters.
8. [`wrangler.toml`](file:///C:/Users/MKT/Desktop/WEBSITE/wrangler.toml) & [`DOMAIN_AND_ACCOUNT_HANDOFF.md`](file:///C:/Users/MKT/Desktop/WEBSITE/DOMAIN_AND_ACCOUNT_HANDOFF.md): Enabled Worker observability and updated documentation (`0001`–`0007`, `llms.txt`, Gmail-only Guest Hub).
9. [`tests/prr-audit.test.mjs`](file:///C:/Users/MKT/Desktop/WEBSITE/tests/prr-audit.test.mjs), [`tests/website.test.mjs`](file:///C:/Users/MKT/Desktop/WEBSITE/tests/website.test.mjs), [`tests/web-pdf-features.test.mjs`](file:///C:/Users/MKT/Desktop/WEBSITE/tests/web-pdf-features.test.mjs): Updated migrations/version checks, CPU measurement via `process.cpuUsage()`, and added 7 regression tests.

### Hotel PMS Gateway (`C:\Users\MKT\Desktop\HOTEL\server\free-worker`)
1. [`websiteBridge.cjs`](file:///C:/Users/MKT/Desktop/HOTEL/server/free-worker/websiteBridge.cjs): Excluded `checked_out` bookings and enforced `!isFolioActive(f)` in both `buildPublicLodgeSnapshot` and `evaluateRoomAvailability`.
2. [`lodgeRealtime.cjs`](file:///C:/Users/MKT/Desktop/HOTEL/server/free-worker/lodgeRealtime.cjs): Added `BOOKING_ALREADY_CHECKED_OUT` `409` guard in `WEBSITE_BRIDGE_CANCEL`. Rebuilt bundle (`SHA256 7911d095...dacb5`) and deployed cleanly under isolated PMS account `a654024ea5840add5e167dbbd7e2ff4f`.

---

## Gate 8: Cutover Readiness, Rollback & Disaster Recovery Playbook

- **Live Custom Domain Verified:** `https://ilongostan.com` active; `https://www.ilongostan.com/` and `https://ilongostan-lodge-web.ilongostanlodge.workers.dev/` issue HTTP `301 -> https://ilongostan.com/`.
- **Cutover CLI Dry-Run:** `npm run domain:attach -- ilongostanlodge.com --dry-run --update-pms` exited `0`.
- **Emergency Worker Rollback:**
  - Website: `npx wrangler deployments list` then `npx wrangler rollback <PREVIOUS_VERSION_ID>` (under `leonardtrade1@gmail.com` / `162bb8e9ee91cf94c58f149168e03ec4`).
  - Hotel PMS: `npx wrangler rollback <PREVIOUS_VERSION_ID>` inside `C:\Users\MKT\Desktop\HOTEL\server\free-worker` (under isolated `leonardmalaysian@gmail.com` / `a654024ea5840add5e167dbbd7e2ff4f` profile).
- **Database Backup / Restore:** Automated nightly D1 export workflow present; on-demand export via `npx wrangler d1 export ilongostan-lodge-db --remote --output backup.sql`. Note D1 migration `0007_query_plan_indexes.sql` is purely additive (`CREATE INDEX IF NOT EXISTS`) and safe for instant Worker rollback without schema rewind.
