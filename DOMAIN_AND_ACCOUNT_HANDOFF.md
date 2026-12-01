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
- **Website Worker + Static Assets (`leonardtrade1@gmail.com`)**: `https://ilongostan-lodge-web.ilongostanlodge.workers.dev`
  - `/` — Unified 3-Hotel Showcase + Live Availability Search Bar
  - `/dodoma.html` — Dodoma Flagship (17 Rooms, Tour Videos, 5-Tier Room Explorer, Live PMS Booking)
  - `/mbeya.html` — Mbeya Southern Highlands (16 Rooms, Live PMS Booking)
  - `/dar.html` — Dar es Salaam Airport Rd (13 Rooms, Live PMS Booking)
  - `/portal.html` (`/my-bookings`) — Returning Guest Portal (Reference Lookup + Guest Account + Cancel)
  - `/sitemap.xml` & `/robots.txt` — Dynamically mirror whichever domain (`workers.dev` or `.com`) receives the request
- **Website D1 SQL Database**: `ilongostan-lodge-db` (`81d32e5b-ad17-4af1-976f-689e55bf1e5a`)
- **HOTEL PMS Gateway Worker (`leonardmalaysian@gmail.com`)**: `https://ilongostan-hotel-gateway.leonardmalaysian.workers.dev`
- **Staff PWA / Updater Hosting (`leonardmalaysian@gmail.com`)**: `https://hotel-de5f8.web.app`

---

## 3. Turnkey `.com` Domain Cutover (Cloudflare Registrar — Zero Downtime)
Your Worker already supports `CANONICAL_DOMAIN` (`www.` -> apex `301` redirect), dynamic host-aware `/sitemap.xml` + `/robots.txt`, and a one-command cutover script.

When you are ready to buy your `.com` domain:
1. Open Cloudflare Registrar under **`leonardtrade1@gmail.com`**:
   - https://dash.cloudflare.com/162bb8e9ee91cf94c58f149168e03ec4/domains/register
   - Search and purchase your `.com` domain (e.g., `ilongostanlodge.com`, ~\$10.44/yr).
2. Run our 1-command cutover script from `C:\Users\MKT\Desktop\WEBSITE`:
   ```powershell
   npm run domain:attach -- yourdomain.com --update-pms
   ```
   *(Pass `--dry-run` first if you want to preview changes to `wrangler.toml` before deploying.)*
   That command automatically verifies your active zone on account `162bb8e9ee91cf94c58f149168e03ec4`, sets `SITE_ORIGIN`, `CANONICAL_DOMAIN`, `BOOKING_FROM_EMAIL`, and Custom Domain `routes` (`yourdomain.com` + `www.yourdomain.com`), deploys `ilongostan-lodge-web` with automatic Cloudflare Universal SSL, and updates `HOTEL\server\free-worker\wrangler.toml` `WEBSITE_SYNC_WEBHOOK_URL`.
3. If `--update-pms` updated the PMS webhook URL, redeploy `ilongostan-hotel-gateway` under **`leonardmalaysian@gmail.com`** (without `CLOUDFLARE_API_TOKEN` set):
   ```powershell
   cd C:\Users\MKT\Desktop\HOTEL\server\free-worker
   node build.cjs
   npx wrangler deploy
   ```
4. Complete the two 1-click dashboard steps for your new `.com` domain:
   - **Firebase Auth Authorized Domains** (`ilongostan-lodge-guests-tz`): Add `yourdomain.com` at https://console.firebase.google.com/project/ilongostan-lodge-guests-tz/authentication/settings (and enable **Google** / **Email/Password** sign-in at https://console.firebase.google.com/project/ilongostan-lodge-guests-tz/authentication/providers).
   - **Cloudflare Email Routing**: Enable Email Routing on `yourdomain.com` (`bookings@yourdomain.com` -> `ilongo1@yahoo.com` and/or Worker `email()` handler) at `https://dash.cloudflare.com/162bb8e9ee91cf94c58f149168e03ec4`.

---

## 4. Optional Free-Tier Upgrades (`leonardtrade1@gmail.com`)
- **Cloudflare R2 Bucket** (optional when uploading >25 MB of new photos or enabling nightly R2 SQL backups):
  Enable R2 in `https://dash.cloudflare.com/162bb8e9ee91cf94c58f149168e03ec4/r2/overview`, run `npx wrangler r2 bucket create ilongostan-media` and `npm run media:sync-r2`, uncomment `[[r2_buckets]]` in `wrangler.toml`, and `npx wrangler deploy`.
- **Cloudflare Queues**: Currently D1 `sync_retry_queue` + `*/5 * * * *` Cron handles retries Free. To add Queue consumer delivery later, run `npx wrangler queues create ilongostan-sync-retry` and uncomment `[[queues.*]]` in `wrangler.toml`.

---

## 5. Secrets & Credential Locations (Never Commit to Git)
- Website Cloudflare API Token (`162bb8e9ee91cf94c58f149168e03ec4`): `C:\Users\MKT\.hotel-release-secrets\cloudflare-website-api-token.txt`
- PMS Cloudflare Wrangler Backup (`a654024ea5840add5e167dbbd7e2ff4f`): `C:\Users\MKT\.hotel-release-secrets\wrangler-pms-leonardmalaysian.toml`
- Shared Cross-Account HMAC Bridge Secret (`WEBSITE_BRIDGE_SECRET`): `C:\Users\MKT\.hotel-release-secrets\website-bridge-secret.txt`
- Website repo GitHub push (when ready to sync `leonardtrade1-blip/ilongostanlodge.github.io`):
  ```powershell
  cd C:\Users\MKT\Desktop\WEBSITE
  git push origin main
  ```
  *(Recommended: set repo visibility to Private in GitHub Settings → Danger Zone, add `CLOUDFLARE_API_TOKEN` & `WEBSITE_BRIDGE_SECRET` to GitHub Actions Secrets, then link GitHub under Cloudflare Workers & Pages → Builds for automatic PR previews + `main` auto-deploy.)*
