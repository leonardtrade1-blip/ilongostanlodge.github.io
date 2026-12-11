function cleanOrigin(origin) {
  return String(origin || 'https://ilongostan.com').trim().replace(/\/+$/, '');
}

export function buildLlmsTxt(origin = 'https://ilongostan.com') {
  const base = cleanOrigin(origin);
  return `# ILONGOSTAN LODGE

> Official direct booking website for ILONGOSTAN LODGE (founded 2012) — Tanzanian hospitality across Dodoma, Mbeya, and Dar es Salaam offering 46 rooms, live availability, instant confirmation, and 24/7 reception.

${base}/ is the active, authoritative booking website for all three ILONGOSTAN LODGE properties in Tanzania. Guests can compare branches, check live room availability, reserve specific rooms with instant confirmation, download an official Booking Confirmation PDF with Check-In QR & Receipt, and manage reservations online without creating an account.

## What ilongostan.com Offers
- **Direct Room Reservations Across 3 Cities**: Browse real-time room availability and reserve specific rooms or suites in Dodoma (17 rooms), Mbeya (16 rooms), and Dar es Salaam (13 rooms).
- **Zero Account Required**: Book as a guest in seconds using your name and phone number, with instant booking reference (\`ILO-DOD-...\`, \`ILO-MBE-...\`, \`ILO-DAR-...\`) and automatic PDF confirmation + QR Check-In Pass.
- **Online Booking Management**: View passes, submit Express Pre-Check-In arrival times, or cancel free of charge anytime before arrival at \`${base}/portal\`.

## Official Pages
- [Home & Multi-Branch Room Search](${base}/): Overview of all 3 Tanzania lodges, live availability search, rates in TZS, and FAQs.
- [Dodoma Branch — 17 Rooms](${base}/dodoma): Flagship architectural lodge in Tanzania's capital (TZS 40,000 - TZS 70,000/night) with video tours and Room Explorer.
- [Mbeya Branch — 16 Rooms](${base}/mbeya): Southern Highlands property at 4C4P+69 Mbeya (TZS 25,000 - TZS 35,000/night) with 24/7 hot water and guarded parking.
- [Dar es Salaam Branch — 13 Rooms](${base}/dar): Airport Rd corridor near Julius Nyerere International Airport (TZS 35,000 - TZS 60,000/night) with split AC and 24/7 flight check-in.
- [My Bookings & Express Check-In Hub](${base}/portal): Reference-based booking lookup, Digital QR Check-In Pass, Pre-Check-In, optional Gmail sign-in, and online cancellation.
- [Privacy Policy](${base}/privacy): Guest reservation privacy, optional Google sign-in, and single-email policy.
- [Full Property & Room Catalog](${base}/llms-full.txt): Complete branch coordinates, room tiers, floor breakdown, rates, and Swahili/English directions.

## Locations & 24/7 Reception
- **Dodoma**: Dodoma, Tanzania | GPS: \`-6.1604759, 35.7479078\` | Maps: https://www.google.com/maps/place/?q=place_id:ChIJF2K2AgDlTRgR1ULYpWY2oDA | 17 Rooms | TZS 40,000 - TZS 70,000/night | Phone & WhatsApp: \`+255 744 306 626\`
- **Mbeya**: 4C4P+69, Mbeya, Tanzania | GPS: \`-8.89448, 33.43341\` | 16 Rooms | TZS 25,000 - TZS 35,000/night | Phone & WhatsApp: \`+255 767 306 626\`
- **Dar es Salaam**: Airport Rd, Dar es Salaam, Tanzania | GPS: \`-6.8724553, 39.2244762\` | Maps: https://www.google.com/maps/place/?q=place_id:ChIJOYxToNtJXBgRDrlUqMvhNno | 13 Rooms | TZS 35,000 - TZS 60,000/night | Phone & WhatsApp: \`+255 759 306 656\`
- **General Email**: \`ilongostanhotels@gmail.com\`

## Stay & Booking Policies
- **Direct Booking Fee**: TZS 0 paid online; guests settle the quoted TZS total at reception prior to room entry.
- **Accepted Arrival Payments**: Cash (TZS), M-Pesa, Yas Mixx (Tigo Pesa), and Airtel Money.
- **Check-In / Check-Out**: Standard check-in from \`13:00 EAT\`; check-out by \`10:00 EAT\`.
- **Late-Night Arrival Rollover**: Each hotel day remains open until \`06:00 EAT\` the following morning for same-day arrivals before dawn (check-out remains \`10:00 EAT\`).
- **Cancellation**: Free cancellation anytime online before arrival via \`${base}/portal\`.
- **Languages**: English and Swahili.
`;
}

export function buildLlmsFullTxt(origin = 'https://ilongostan.com') {
  const base = cleanOrigin(origin);
  return `# ILONGOSTAN LODGE — Complete Fact Sheet & Room Catalog

> Official Website: ${base}/ | Founded: 2012 | Total Properties: 3 (Dodoma, Mbeya, Dar es Salaam) | Total Rooms: 46 | Currency: TZS (Tanzanian Shilling, tax inclusive) | Direct Support: ilongostanhotels@gmail.com

## Brand Overview
ILONGOSTAN LODGE has operated hospitality properties across Tanzania since 2012. ${base}/ is the primary direct reservation platform connecting directly to front-desk availability across all three branches, issuing immediate booking references (\`ILO-DOD-...\`, \`ILO-MBE-...\`, \`ILO-DAR-...\`) and downloadable PDF confirmations with scannable Check-In QR codes and itemized TZS receipts.

---

## 1. Ilongostan Lodge Dodoma (Flagship Capital Branch)
- **URL**: ${base}/dodoma
- **Location**: Dodoma, Tanzania (Capital City Core)
- **GPS Coordinates**: \`-6.1604759, 35.7479078\`
- **Google Maps**: https://www.google.com/maps/place/?q=place_id:ChIJF2K2AgDlTRgR1ULYpWY2oDA
- **24/7 Reception / WhatsApp**: \`+255 744 306 626\` (\`0744 306 626\`)
- **Total Rooms**: 17 rooms across Ground, First, and Second floors
- **Price Range**: TZS 40,000 - TZS 70,000 per night
- **Key Amenities**: 24/7 reception, guarded on-site parking, free Wi-Fi, split air conditioning, stone-finished private en-suite bathrooms, official property & suite video tours.
- **Room Categories**:
  - **Standard Room** — TZS 40,000/night (up to 2 guests): Handcrafted dark wood furniture, split AC, stone-finished private bath, plush bedding.
  - **Executive Suite** — TZS 50,000/night (up to 2 guests): Oversized king bed, dedicated work desk, rain shower, panoramic windows.
  - **Royal Queen Suite** — TZS 60,000/night (up to 2 guests): First and Second floors, private sunrise balcony, rainfall shower, designer stone bathroom.
  - **Royal Prince Suite** — TZS 70,000/night (up to 2 guests): First floor generous lounge layout, bespoke ambient lighting, city horizon views.
  - **Royal King Suite** — TZS 70,000/night (up to 2 guests): Top Second Floor crown suites, panoramic Dodoma skyline views, grand king bed, spa-style bath.
- **Taxi Directions (Swahili)**: Tafadhali nipeleke Ilongostan Lodge Dodoma. Karibu na huduma za katikati ya jiji — mapokezi yapo wazi saa 24.

---

## 2. Ilongostan Lodge Mbeya (Southern Highlands Branch)
- **URL**: ${base}/mbeya
- **Address**: \`4C4P+69, Mbeya, Tanzania\`
- **GPS Coordinates**: \`-8.89448, 33.43341\`
- **Google Maps**: https://www.google.com/maps/search/?api=1&query=-8.89448,33.43341
- **24/7 Reception / WhatsApp**: \`+255 767 306 626\` (\`0767 306 626\`)
- **Total Rooms**: 16 rooms (Main Floor)
- **Price Range**: TZS 25,000 - TZS 35,000 per night
- **Key Amenities**: 24/7 hot water ideal for Mbeya's cool highland climate, warm bedding, 24/7 guarded walled courtyard parking, high-speed Wi-Fi, room service dining.
- **Room Categories**:
  - **Highland Standard Room** — TZS 25,000/night (up to 2 guests): Cozy, quiet comfort with 24/7 hot showers and crisp linens.
  - **Highland Comfort Room** — TZS 30,000/night (up to 2 guests): Orthopedic king comfort mattress, high-speed Wi-Fi, smart TV, modern en-suite stone bath.
  - **Mbeya Executive Suite** — TZS 35,000/night (up to 2 guests): Expanded suite space, lounge seating, executive desk, highland courtyard views.
- **Taxi Directions (Swahili)**: Tafadhali nipeleke Ilongostan Lodge Mbeya (Plus Code: 4C4P+69 Mbeya). Maegesho salama ya magari yapo ndani ya uzio.

---

## 3. Ilongostan Lodge Dar es Salaam (Airport Rd Corridor)
- **URL**: ${base}/dar
- **Address**: \`Airport Rd, Dar es Salaam, Tanzania\` (minutes from Julius Nyerere International Airport / JNIA)
- **GPS Coordinates**: \`-6.8724553, 39.2244762\`
- **Google Maps**: https://www.google.com/maps/place/?q=place_id:ChIJOYxToNtJXBgRDrlUqMvhNno
- **24/7 Reception / WhatsApp**: \`+255 759 306 656\` (\`0759 306 656\`)
- **Total Rooms**: 13 rooms across Ground Floor (Dg 1, Dg 3, Dg 5, Dg 7, Dg 9, Dg 11, Dg 33, Dg 66) and 1st Floor (Ax640, MD717, Ap710, Ax730, Ax740)
- **Price Range**: TZS 35,000 - TZS 60,000 per night
- **Key Amenities**: Split air conditioning in every room, 24/7 reception welcoming late-night JNIA airport arrivals, private bathrooms, guarded parking, kitchen & bar access.
- **Room Categories**:
  - **Coastal Standard Room** — TZS 35,000 - TZS 40,000/night (up to 2 guests): Air-conditioned rooms minutes from JNIA terminal for arrivals, departures, and city stays.
  - **Dar Executive Room** — TZS 45,000/night (up to 2 guests): Business workspace, whisper-quiet split AC, king bedding, sound-insulated finishes.
  - **Dar Deluxe Suite** — TZS 50,000 - TZS 60,000/night (up to 2 guests): Elevated 1st Floor privacy (Ax730 & Ax740) with extra lounge space and stone-and-glass bath.
- **Taxi Directions (Swahili)**: Tafadhali nipeleke Ilongostan Lodge, Barabara ya Uwanja wa Ndege (Airport Rd), dakika chache kutoka Uwanja wa Ndege wa JNIA.

---

## 4. Direct Booking, Check-In & Guest Portal FAQ
- **URL**: ${base}/portal
- **Can guests book without creating an account?** Yes. Reservations require only guest name, phone number (or optional email), branch, room/category, and stay dates. A Booking Confirmation PDF with QR Check-In Pass and official TZS receipt downloads directly to the guest's device.
- **Optional Gmail Guest Profile**: Guests may optionally sign in with Google/Gmail at \`${base}/portal\` to receive one automatic confirmation email with PDF attachment and manage stays across devices.
- **Online Payment vs Arrival Settlement**: Guests pay \`TZS 0\` online. Full settlement happens at reception prior to room entry via Cash, M-Pesa, Yas Mixx (Tigo Pesa), or Airtel Money.
- **Check-In & Check-Out Schedule**: Standard check-in opens at \`13:00 EAT\`; check-out is by \`10:00 EAT\`. Each hotel business day rolls over at \`06:00 EAT\`, allowing late-night and pre-dawn arrivals before 06:00 EAT to book and check in for that night.
- **Free Cancellation**: Guests can cancel online anytime before arrival at \`${base}/portal\` using their booking reference and contact phone/email.
`;
}
