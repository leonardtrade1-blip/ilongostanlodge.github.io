# ILONGOSTAN LODGE — Official Website & Live Reservation Platform

> **Tanzania's Premier Luxury Lodge Experience** — Real-time PMS-locked booking across Dodoma, Mbeya & Dar es Salaam on Cloudflare Workers + D1.

## Live Destinations

- **Dodoma** (`/dodoma`) — Tanzania's Capital City (17 Rooms: Standard, Executive, Royal Queen, Royal Prince & Royal King Suites)
- **Mbeya** (`/mbeya`) — Southern Highlands Flagship at 4C4P+69 Mbeya (16 Rooms: Highland Standard, Comfort & Mbeya Executive)
- **Dar es Salaam** (`/dar`) — Airport Rd Corridor near JNIA (13 Rooms: Coastal Standard, Dar Executive & Dar Deluxe)
- **My Bookings & Guest Hub** (`/portal`) — Instant QR Check-In Pass lookup, no-account device pass wallet, and Zero-DB-Strain Gmail / Google Drive `appDataFolder` profile sync

## Live Platform URL

- **Official Website**: [ilongostan.com](https://ilongostan.com) (`www.ilongostan.com` and `.workers.dev` `301` redirect to `https://ilongostan.com`)

## Architecture Highlights

- **Cloudflare Workers + D1 + Queues + R2**: Low-latency edge routing, composite-indexed availability calendar, HMAC-signed two-way PMS bridge, and async retry queue.
- **PMS-First Room Lock (Zero Double Booking)**: Online reservations lock directly with each lodge's front-desk PMS before writing to D1, failing closed if reception PMS is offline.
- **Zero-DB-Strain Google Guest Vault**: Signing in with Gmail / Google uses stateless RS256 verification for a 30-day `HttpOnly` session cookie and stores personal profile/contact details & roaming passes privately inside the guest's own Google Drive `appDataFolder` (`https://www.googleapis.com/auth/drive.appdata`) with zero server profile storage strain.

## Development & Tests

```bash
npm test
```

## Contact

- **Dodoma 24/7 Reception**: +255 744 306 626
- **Mbeya 24/7 Reception**: +255 767 306 626
- **Dar es Salaam 24/7 Reception**: +255 759 306 656
- **Email**: ilongostanhotels@gmail.com

© 2026 ILONGOSTAN LODGE. All rights reserved.
