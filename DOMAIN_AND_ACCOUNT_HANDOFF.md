# Ilongostan Lodge — Cloudflare `.com` Domain & Dual-Account Handoff Guide

Your Cloudflare-First 3-Hotel Showcase & Two-Way Booking Platform is **live on its own dedicated `leonardtrade1@gmail.com` accounts** (completely isolated from `leonardmalaysian@gmail.com`'s HOTEL PMS limits) and connected two-ways via signed HMAC-SHA256 API to HOTEL PMS!

---

## 1. Strict Account & Limit Isolation Map
| System | Email Owner | Cloudflare Account | Firebase Project | Purpose |
|---|---|---|---|---|
| **Public Website** | `leonardtrade1@gmail.com` | `162bb8e9ee91cf94c58f149168e03ec4` | `ilongostan-lodge-guests-tz` (`47779819448`) | Website Worker, Static Assets, D1 SQLite, 5-min Cron, Guest Auth (50k MAU) |
| **HOTEL PMS** | `leonardmalaysian@gmail.com` | `a654024ea5840add5e167dbbd7e2ff4f` | `hotel-de5f8` (`198106525929`) | `ilongostan-hotel-gateway` Durable Objects, Staff PWA, Realtime Sync, FCM |

---

## 2. Current Live Endpoints
- **Live Production Website (`leonardtrade1@gmail.com`)**: `https://ilongostan.com` (`www.ilongostan.com` and `ilongostan-lodge-web.ilongostanlodge.workers.dev` -> `301` canonical redirect to `https://ilongostan.com`)
  - `/` — Unified 3-Hotel Showcase + Live Availability Search Bar
  - `/dodoma` — Dodoma Flagship (17 Rooms, Tour Videos, 5-Tier Room Explorer, Live PMS Booking)
  - `/mbeya` — Mbeya Southern Highlands (16 Rooms, Live PMS Booking)
  - `/dar` (`/dar-es-salaam` -> `301`) — Dar es Salaam Airport Rd (13 Rooms, Live PMS Booking)
  - `/portal` (`/my-bookings` -> `301`) — Returning Guest Portal (Reference Lookup + Guest Account + Cancel)
  - `/privacy` — Guest Data, Firebase Auth & Transactional Email Privacy Policy
  - `/sitemap.xml`, `/robots.txt`, `/llms.txt` & `/llms-full.txt` — Canonical `https://ilongostan.com` image-annotated sitemap, crawler rules & LLM knowledge files
- **Website D1 SQL Database**: `ilongostan-lodge-db` (`81d32e5b-ad17-4af1-976f-689e55bf1e5a`, migrations `0001`–`0007`)
- **Guest Hub Auth**: Gmail-only Firebase Auth (`ilongostan-lodge-guests-tz`) + Zero-DB Google Drive `appDataFolder` Guest Vault (custom password registration/login permanently returns `410 GMAIL_SIGNIN_ONLY`)
- **HOTEL PMS Gateway Worker (`leonardmalaysian@gmail.com`)**: `https://ilongostan-hotel-gateway.leonardmalaysian.workers.dev` (`WEBSITE_SYNC_WEBHOOK_URL = "https://ilongostan.com/webhooks/pms-sync"`)
- **Staff PWA / Updater Hosting (`leonardmalaysian@gmail.com`)**: `https://hotel-de5f8.web.app`

---

## 3. Custom Domain Configuration (`ilongostan.com` — LIVE)
`ilongostan.com` and `www.ilongostan.com` are attached as Cloudflare Workers Custom Domains on `ilongostan-lodge-web` (`wrangler.toml`: `CANONICAL_DOMAIN = "ilongostan.com"`, `SITE_ORIGIN = "https://ilongostan.com"`, `BOOKING_FROM_EMAIL = "bookings@ilongostan.com"`), with `HOTEL\server\free-worker\wrangler.toml` `WEBSITE_SYNC_WEBHOOK_URL` pointing to `https://ilongostan.com/webhooks/pms-sync`.

If you ever need to attach another `.com` domain, run from `C:\Users\MKT\Desktop\WEBSITE`:
```powershell
npm run domain:attach -- yourdomain.com --update-pms
```
*(Pass `--dry-run` first to preview `wrangler.toml` changes, then redeploy `C:\Users\MKT\Desktop\HOTEL\server\free-worker` under `leonardmalaysian@gmail.com`.)*

---

## 4. Optional Free-Tier Upgrades (`leonardtrade1@gmail.com`)
- **Cloudflare R2 Bucket** (optional when uploading >25 MB of new photos or enabling nightly R2 SQL backups):
  Enable R2 in `https://dash.cloudflare.com/162bb8e9ee91cf94c58f149168e03ec4/r2/overview`, run `npx wrangler r2 bucket create ilongostan-media` and `npm run media:sync-r2`, uncomment `[[r2_buckets]]` in `wrangler.toml`, and `npx wrangler deploy`.
- **Cloudflare Queues**: Currently D1 `sync_retry_queue` + `*/5 * * * *` Cron handles retries Free. To add Queue consumer delivery later, run `npx wrangler queues create ilongostan-sync-retry` and uncomment `[[queues.*]]` in `wrangler.toml`.
- **Zero-Cost Signed-In Guest PDF Email (`ILONGOSTAN` via `ilongostanhotels@gmail.com`)**:
  - Primary: **Gmail REST API v1** (500 emails/day free, Production OAuth client, non-expiring refresh token) sending All-in-One PDFs (`Booking Details + Express Check-In QR + Official TZS Receipt`), post-checkout Master Stay Invoice PDFs, and hotel cancellation status notices as `ILONGOSTAN <ilongostanhotels@gmail.com>` with strict no-reply enforcement (`Reply-To: noreply@ilongostan.com`, `Auto-Submitted: auto-generated`, `X-Auto-Response-Suppress: All`). Replies sent to `noreply@ilongostan.com` are rejected at SMTP level by Cloudflare Email Routing (`handleInboundEmailMessage`).
  - Business Alerts: Both `NEW_BOOKING` and `CANCELLED_BOOKING` self-alerts to `ilongostanhotels@gmail.com` are disabled (the PMS/system tracks bookings & cancellations automatically, while customers receive booking confirmations, checkout invoices, and cancellation confirmations directly from `ilongostanhotels@gmail.com`). Explicit `SYSTEM_ALERT` notifications dispatch to `ilongostanhotels@gmail.com` when instructed.
  - OAuth Cutover Command: Run `npm run mail:rotate-sender` and sign in with `ilongostanhotels@gmail.com` to mint & push `GMAIL_REFRESH_TOKEN` and `GMAIL_OAUTH_ACCOUNT` directly to Cloudflare Workers (`leonardtrade1@gmail.com` is never exposed in outbound email).
  - Automatic Fallback: **Google Apps Script Web App (`scripts/google-apps-script-mailer.gs`)** deployed under `ilongostanhotels@gmail.com` (100 emails/day free, zero token expiry).
  - Custom Domain Upgrade: Once `CANONICAL_DOMAIN` is attached, optionally set `BREVO_API_KEY` (300/day free) or `RESEND_API_KEY` (100/day free) via `npx wrangler secret put` if custom-domain sending is desired.

---

## 5. Secrets & Credential Locations (Never Commit to Git)
- Website Cloudflare API Token (`162bb8e9ee91cf94c58f149168e03ec4`): `C:\Users\MKT\.hotel-release-secrets\cloudflare-website-api-token.txt`
- Zero-Cost Gmail Mailer Relay Backup: `C:\Users\MKT\.hotel-release-secrets\gmail-mailer-secrets.json`
- PMS Cloudflare Wrangler Backup (`a654024ea5840add5e167dbbd7e2ff4f`): `C:\Users\MKT\.hotel-release-secrets\wrangler-pms-leonardmalaysian.toml`
- Shared Cross-Account HMAC Bridge Secret (`WEBSITE_BRIDGE_SECRET`): `C:\Users\MKT\.hotel-release-secrets\website-bridge-secret.txt`
- Website repo GitHub push (when ready to sync `leonardtrade1-blip/ilongostanlodge.github.io`):
  ```powershell
  cd C:\Users\MKT\Desktop\WEBSITE
  git push origin main
  ```
  *(Recommended: set repo visibility to Private in GitHub Settings → Danger Zone, add `CLOUDFLARE_API_TOKEN` & `WEBSITE_BRIDGE_SECRET` to GitHub Actions Secrets, then link GitHub under Cloudflare Workers & Pages → Builds for automatic PR previews + `main` auto-deploy.)*

---

## 6. Disaster Recovery & Rollback Runbook
- **Backup Remote D1 Database:**
  ```powershell
  $env:CLOUDFLARE_API_TOKEN = (Get-Content C:\Users\MKT\.hotel-release-secrets\cloudflare-website-api-token.txt -Raw).Trim()
  $env:CLOUDFLARE_ACCOUNT_ID = "162bb8e9ee91cf94c58f149168e03ec4"
  npx wrangler d1 export ilongostan-lodge-db --remote --output .\d1-backup.sql
  ```
- **Instant Worker Rollback:**
  ```powershell
  npx wrangler deployments list
  npx wrangler rollback
  ```
- **Force Full 3-Lodge PMS Resync:** Trigger signed `POST https://<site-origin>/api/admin/sync-now` with `WEBSITE_BRIDGE_SECRET` HMAC headers, or wait at most 5 minutes for the `*/5 * * * *` Cron trigger.
- **Front-Desk Manual Fallback:** If Cloudflare or internet connectivity degrades, reception terminals continue working offline-first inside the HOTEL PWA (`https://hotel-de5f8.web.app`), and guests are automatically shown 24/7 branch phone/WhatsApp contacts (`0744 306 626` Dodoma, `0767 306 626` Mbeya, `0759 306 656` Dar es Salaam).
