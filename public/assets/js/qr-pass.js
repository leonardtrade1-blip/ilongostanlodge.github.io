/* ========================================
   ILONGOSTAN LODGE — Digital QR Check-In Pass, Itemized Folio,
   Digital Registration Card, .ics Calendar & Device Wallet
   ======================================== */

(function () {
  'use strict';

  const PASS_STORAGE_KEY = 'ilongostan_device_passes_v1';
  const PREFILL_STORAGE_KEY = 'ilongostan_guest_prefill_v1';
  const PRECHECKIN_STORAGE_KEY = 'ilongostan_precheckins_v1';
  const SAVED_BRANCHES_KEY = 'ilongostan_saved_branches_v1';
  const COMPANIONS_STORAGE_KEY = 'ilongostan_companions_v1';
  const ACTIVITY_STORAGE_KEY = 'ilongostan_vault_activity_v1';
  const TZS_FMT = new Intl.NumberFormat('en-US');

  const BRANCH_META = {
    dodoma: {
      slug: 'dodoma',
      lodgeId: 'lodge3',
      name: 'Ilongostan Lodge Dodoma',
      shortName: 'Dodoma',
      address: 'Dodoma, Tanzania',
      phone: '0744306626',
      whatsapp: '255744306626',
      lat: -6.1604759,
      lng: 35.7479078,
      heroImage: '/media/tour/IMG-20260330-WA0016.webp',
      checkinNote: '24/7 Reception · Guarded Parking · Capital City Core',
    },
    mbeya: {
      slug: 'mbeya',
      lodgeId: 'lodge2',
      name: 'Ilongostan Lodge Mbeya',
      shortName: 'Mbeya',
      address: '4C4P+69, Mbeya, Tanzania',
      phone: '0767306626',
      whatsapp: '255767306626',
      lat: -8.89448,
      lng: 33.43341,
      heroImage: '/media/tour/IMG-20260330-WA0018.webp',
      checkinNote: '24/7 Reception · Guarded Courtyard Parking · Southern Highlands',
    },
    dar: {
      slug: 'dar',
      lodgeId: 'lodge1',
      name: 'Ilongostan Lodge Dar es Salaam',
      shortName: 'Dar es Salaam',
      address: 'Airport Rd, Dar es Salaam, Tanzania',
      phone: '0759306656',
      whatsapp: '255759306656',
      lat: -6.8724553,
      lng: 39.2244762,
      heroImage: '/media/tour/IMG-20260330-WA0015.webp',
      checkinNote: '24/7 Reception · Minutes from JNIA Airport · Late Flights Welcome',
    },
  };

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTzs(amount) {
    return `TZS ${TZS_FMT.format(Number(amount || 0))}`;
  }

  function resolveBranchMeta(b) {
    const slugRaw = String(b?.hotelSlug || b?.slug || '').toLowerCase();
    const idRaw = String(b?.hotelId || b?.id || '').toLowerCase();
    const nameRaw = String(b?.hotelName || b?.name || '').toLowerCase();
    if (slugRaw.includes('mbeya') || idRaw === 'lodge2' || nameRaw.includes('mbeya')) return BRANCH_META.mbeya;
    if (slugRaw.includes('dar') || idRaw === 'lodge1' || nameRaw.includes('dar')) return BRANCH_META.dar;
    return BRANCH_META.dodoma;
  }

  function getDirectionsUrl(b) {
    const meta = resolveBranchMeta(b);
    return `https://www.google.com/maps/dir/?api=1&destination=${meta.lat},${meta.lng}`;
  }

  function buildQrPayload(b) {
    const meta = resolveBranchMeta(b);
    const ref = String(b?.bookingRef || 'ILONGOSTAN').toUpperCase();
    const room = String(b?.roomName || '').replace(/\|/g, ' ');
    const ci = String(b?.checkInDate || '');
    const co = String(b?.checkOutDate || '');
    const guest = String(b?.guestName || '').replace(/\|/g, ' ').slice(0, 32);
    return `ILONGOSTAN|REF:${ref}|BRANCH:${meta.slug}|ROOM:${room}|IN:${ci}|OUT:${co}|GUEST:${guest}`;
  }

  function renderQrSvg(b, sizePx = 152) {
    try {
      if (window.IloQRCode && typeof window.IloQRCode.toSvg === 'function') {
        return window.IloQRCode.toSvg(buildQrPayload(b), sizePx);
      }
    } catch {}
    return `<div style="padding:14px;background:#fff;color:#07070d;border-radius:10px;font-family:monospace;font-weight:700;">${esc(b?.bookingRef || '')}</div>`;
  }

  /* ---- Local Storage Helpers ---- */
  function readJsonStorage(key, fallback) {
    try {
      const raw = window.localStorage?.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writeJsonStorage(key, val) {
    try {
      if (val == null) {
        window.localStorage?.removeItem(key);
      } else {
        window.localStorage?.setItem(key, JSON.stringify(val));
      }
      return true;
    } catch {
      return false;
    }
  }

  function emitChange(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    } catch {}
  }

  /* ---- On-Device Pass Wallet ---- */
  function normalizePassForStorage(booking) {
    const meta = resolveBranchMeta(booking);
    return {
      ...booking,
      bookingRef: String(booking.bookingRef || '').trim().toUpperCase(),
      hotelSlug: booking.hotelSlug || meta.slug,
      hotelName: booking.hotelName || meta.name,
      hotelAddress: booking.hotelAddress || meta.address,
      hotelPhone: booking.hotelPhone || meta.phone,
      hotelWhatsapp: booking.hotelWhatsapp || meta.whatsapp,
      roomFloor: booking.roomFloor || '',
      savedAt: booking.savedAt || new Date().toISOString(),
    };
  }

  function getDevicePasses() {
    const list = readJsonStorage(PASS_STORAGE_KEY, []);
    if (!Array.isArray(list)) return [];
    return list
      .filter(item => item && typeof item.bookingRef === 'string' && item.bookingRef.length > 0)
      .sort((a, b) => String(b.savedAt || b.createdAt || '').localeCompare(String(a.savedAt || a.createdAt || '')));
  }

  function saveDevicePass(booking) {
    if (!booking?.bookingRef) return;
    const normalized = normalizePassForStorage({ ...booking, savedAt: new Date().toISOString() });
    const existing = getDevicePasses().filter(x => x.bookingRef !== normalized.bookingRef);
    const next = [normalized, ...existing].slice(0, 25);
    writeJsonStorage(PASS_STORAGE_KEY, next);
    emitChange('ilongostan:passes-changed', { count: next.length });
  }

  function updateDevicePass(bookingRef, patch) {
    const ref = String(bookingRef || '').toUpperCase();
    const list = getDevicePasses();
    let changed = false;
    const next = list.map(item => {
      if (String(item.bookingRef || '').toUpperCase() === ref) {
        changed = true;
        return { ...item, ...patch, savedAt: new Date().toISOString() };
      }
      return item;
    });
    if (changed) {
      writeJsonStorage(PASS_STORAGE_KEY, next);
      emitChange('ilongostan:passes-changed', { count: next.length });
    }
  }

  function removeDevicePass(bookingRef) {
    const ref = String(bookingRef || '').toUpperCase();
    const next = getDevicePasses().filter(item => String(item.bookingRef || '').toUpperCase() !== ref);
    writeJsonStorage(PASS_STORAGE_KEY, next);
    emitChange('ilongostan:passes-changed', { count: next.length });
  }

  function clearAllDevicePasses() {
    writeJsonStorage(PASS_STORAGE_KEY, null);
    emitChange('ilongostan:passes-changed', { count: 0 });
  }

  function replaceDevicePasses(list) {
    if (!Array.isArray(list)) return;
    const normalized = list
      .filter(item => item && typeof item.bookingRef === 'string' && item.bookingRef.trim())
      .map(normalizePassForStorage)
      .sort((a, b) => String(b.savedAt || b.createdAt || '').localeCompare(String(a.savedAt || a.createdAt || '')))
      .slice(0, 25);
    writeJsonStorage(PASS_STORAGE_KEY, normalized);
    emitChange('ilongostan:passes-changed', { count: normalized.length });
  }

  /* ---- Guest Profile, Preferences & Fast-Fill ---- */
  function clampBranch(val) {
    const v = String(val || '').trim().toLowerCase();
    return ['dodoma', 'mbeya', 'dar'].includes(v) ? v : '';
  }

  function clampEta(val) {
    const v = String(val || '').trim();
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '14:00';
  }

  function normalizeProfile(raw = {}) {
    const comm = raw?.commPrefs && typeof raw.commPrefs === 'object' ? raw.commPrefs : {};
    return {
      name: String(raw?.name || '').trim().slice(0, 120),
      phone: String(raw?.phone || '').trim().slice(0, 40),
      email: String(raw?.email || '').trim().toLowerCase().slice(0, 160),
      preferredBranch: clampBranch(raw?.preferredBranch),
      preferredTier: String(raw?.preferredTier || '').trim().toLowerCase().slice(0, 40),
      defaultGuests: Math.max(1, Math.min(6, Number(raw?.defaultGuests || 2) || 2)),
      defaultEta: clampEta(raw?.defaultEta),
      specialRequests: String(raw?.specialRequests || '').trim().slice(0, 400),
      nationality: String(raw?.nationality || '').trim().slice(0, 80),
      idType: String(raw?.idType || '').trim().slice(0, 40),
      idNumber: String(raw?.idNumber || '').trim().slice(0, 60),
      homeCity: String(raw?.homeCity || '').trim().slice(0, 100),
      emergencyContact: String(raw?.emergencyContact || '').trim().slice(0, 120),
      vehiclePlate: String(raw?.vehiclePlate || '').trim().toUpperCase().slice(0, 24),
      bedPreference: String(raw?.bedPreference || '').trim().slice(0, 40),
      floorPreference: String(raw?.floorPreference || '').trim().slice(0, 40),
      pillowPreference: String(raw?.pillowPreference || '').trim().slice(0, 40),
      climatePreference: String(raw?.climatePreference || '').trim().slice(0, 40),
      accessibilityNote: String(raw?.accessibilityNote || '').trim().slice(0, 160),
      dietaryNote: String(raw?.dietaryNote || '').trim().slice(0, 160),
      commPrefs: {
        whatsapp: comm.whatsapp !== false,
        email: comm.email !== false,
        sms: Boolean(comm.sms),
      },
      source: String(raw?.source || 'device'),
      updatedAt: String(raw?.updatedAt || ''),
    };
  }

  function getGuestPrefill() {
    const obj = readJsonStorage(PREFILL_STORAGE_KEY, null);
    if (!obj || typeof obj !== 'object') return null;
    return normalizeProfile(obj);
  }

  function saveGuestPrefill(fields = {}) {
    const existing = getGuestPrefill() || {};
    const nextRaw = { ...existing };
    for (const [k, v] of Object.entries(fields || {})) {
      if (v !== undefined) nextRaw[k] = v;
    }
    nextRaw.updatedAt = fields.updatedAt || new Date().toISOString();
    const merged = normalizeProfile(nextRaw);
    const hasMeaningful = Boolean(
      merged.name || merged.phone || merged.email || merged.preferredBranch ||
      merged.nationality || merged.idNumber || merged.bedPreference || merged.floorPreference ||
      merged.pillowPreference || merged.climatePreference || merged.specialRequests
    );
    if (!hasMeaningful) return null;
    writeJsonStorage(PREFILL_STORAGE_KEY, merged);
    emitChange('ilongostan:profile-changed', merged);
    return merged;
  }

  function clearGuestPrefill() {
    writeJsonStorage(PREFILL_STORAGE_KEY, null);
    emitChange('ilongostan:profile-changed', null);
  }

  function composePreferenceNotes(profile) {
    if (!profile) return '';
    const tags = [
      profile.bedPreference ? `Bed: ${profile.bedPreference}` : '',
      profile.floorPreference ? `Floor: ${profile.floorPreference}` : '',
      profile.pillowPreference ? `Pillows: ${profile.pillowPreference}` : '',
      profile.climatePreference ? `Climate: ${profile.climatePreference}` : '',
      profile.vehiclePlate ? `Parking Vehicle: ${profile.vehiclePlate}` : '',
      profile.dietaryNote ? `Dietary: ${profile.dietaryNote}` : '',
      profile.accessibilityNote ? `Access: ${profile.accessibilityNote}` : '',
      profile.specialRequests || '',
    ].filter(Boolean);
    return tags.join(' | ').slice(0, 400);
  }

  /* ---- Express Pre-Check-In Records (Per Booking) ---- */
  function getPreCheckinMap() {
    const obj = readJsonStorage(PRECHECKIN_STORAGE_KEY, {});
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  }

  function getPreCheckin(bookingRef) {
    const ref = String(bookingRef || '').trim().toUpperCase();
    if (!ref) return null;
    return getPreCheckinMap()[ref] || null;
  }

  function savePreCheckin(bookingRef, data) {
    const ref = String(bookingRef || '').trim().toUpperCase();
    if (!ref) return null;
    const map = getPreCheckinMap();
    const prev = map[ref] || {};
    const record = {
      ...prev,
      ...data,
      bookingRef: ref,
      updatedAt: data?.updatedAt || new Date().toISOString(),
    };
    map[ref] = record;
    writeJsonStorage(PRECHECKIN_STORAGE_KEY, map);
    emitChange('ilongostan:precheckin-changed', { bookingRef: ref, record });
    return record;
  }

  function replacePreCheckinMap(nextMap) {
    if (!nextMap || typeof nextMap !== 'object' || Array.isArray(nextMap)) return;
    writeJsonStorage(PRECHECKIN_STORAGE_KEY, nextMap);
    emitChange('ilongostan:precheckin-changed', { count: Object.keys(nextMap).length });
  }

  /* ---- Saved Branches (Favorites) ---- */
  function getSavedBranches() {
    const arr = readJsonStorage(SAVED_BRANCHES_KEY, []);
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.map(clampBranch).filter(Boolean))];
  }

  function setSavedBranches(list) {
    const clean = [...new Set((Array.isArray(list) ? list : []).map(clampBranch).filter(Boolean))];
    writeJsonStorage(SAVED_BRANCHES_KEY, clean);
    emitChange('ilongostan:branches-changed', clean);
    return clean;
  }

  function toggleSavedBranch(slug) {
    const s = clampBranch(slug);
    if (!s) return getSavedBranches();
    const current = getSavedBranches();
    const next = current.includes(s) ? current.filter(x => x !== s) : [...current, s];
    return setSavedBranches(next);
  }

  /* ---- Saved Travel Companions ---- */
  function getCompanions() {
    const arr = readJsonStorage(COMPANIONS_STORAGE_KEY, []);
    return Array.isArray(arr) ? arr.filter(c => c && c.name).slice(0, 12) : [];
  }

  function saveCompanions(list) {
    const clean = (Array.isArray(list) ? list : [])
      .filter(c => c && String(c.name || '').trim())
      .slice(0, 12)
      .map((c, i) => ({
        id: String(c.id || `comp_${i + 1}_${Date.now()}`).slice(0, 60),
        name: String(c.name || '').trim().slice(0, 100),
        phone: String(c.phone || '').trim().slice(0, 40),
        relationship: String(c.relationship || 'Companion').trim().slice(0, 40),
        idHint: String(c.idHint || '').trim().slice(0, 60),
      }));
    writeJsonStorage(COMPANIONS_STORAGE_KEY, clean);
    emitChange('ilongostan:companions-changed', clean);
    return clean;
  }

  /* ---- Guest Activity Feed ---- */
  function getVaultActivity() {
    const arr = readJsonStorage(ACTIVITY_STORAGE_KEY, []);
    return Array.isArray(arr) ? arr.slice(0, 30) : [];
  }

  function appendVaultActivity(item) {
    const entry = {
      id: String(item?.id || `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
      kind: String(item?.kind || 'info'),
      title: String(item?.title || '').slice(0, 120),
      detail: String(item?.detail || '').slice(0, 240),
      bookingRef: item?.bookingRef ? String(item.bookingRef).toUpperCase() : '',
      timestamp: item?.timestamp || new Date().toISOString(),
    };
    const next = [entry, ...getVaultActivity().filter(a => a.id !== entry.id)]
      .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
      .slice(0, 30);
    writeJsonStorage(ACTIVITY_STORAGE_KEY, next);
    return next;
  }

  function replaceVaultActivity(list) {
    const clean = (Array.isArray(list) ? list : []).slice(0, 30);
    writeJsonStorage(ACTIVITY_STORAGE_KEY, clean);
    return clean;
  }

  function clearVaultClientExtras() {
    writeJsonStorage(PRECHECKIN_STORAGE_KEY, null);
    writeJsonStorage(SAVED_BRANCHES_KEY, null);
    writeJsonStorage(COMPANIONS_STORAGE_KEY, null);
    writeJsonStorage(ACTIVITY_STORAGE_KEY, null);
  }

  /* ---- Readiness Calculator ---- */
  function computeCheckinReadiness(booking, profile, preCheckin) {
    const etaSet = Boolean(preCheckin?.eta || booking?.expectedArrivalTime);
    const phoneSet = Boolean(booking?.guestPhone || profile?.phone);
    const idReady = Boolean((preCheckin?.idNumber || profile?.idNumber) && (preCheckin?.nationality || profile?.nationality));
    const regSigned = Boolean(preCheckin?.houseRulesAccepted && (preCheckin?.signatureText || preCheckin?.signatureDataUrl));
    const items = [
      { key: 'phone', label: 'Verified Phone / WhatsApp', done: phoneSet },
      { key: 'eta', label: 'Expected Arrival Time (ETA)', done: etaSet },
      { key: 'id', label: 'ID / Passport Fast-Fill', done: idReady },
      { key: 'drc', label: 'Signed Registration Card', done: regSigned },
    ];
    const score = items.filter(i => i.done).length;
    const total = items.length;
    return {
      score,
      total,
      pct: Math.round((score / total) * 100),
      items,
      ready: score === total,
    };
  }

  /* ---- RFC 5545 Calendar Invite (.ics) ---- */
  function escapeIcsText(str) {
    return String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\r?\n/g, '\\n');
  }

  function downloadCalendarInvite(booking) {
    const meta = resolveBranchMeta(booking);
    const hotelName = booking.hotelName || meta.name;
    const address = booking.hotelAddress || meta.address;
    const phone = booking.hotelPhone || meta.phone;
    const ciCompact = String(booking.checkInDate || '').replace(/-/g, '');
    const coCompact = String(booking.checkOutDate || '').replace(/-/g, '');
    if (ciCompact.length !== 8 || coCompact.length !== 8) return;

    const nowUtc = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const dirUrl = getDirectionsUrl(booking);
    const desc = [
      `Booking Reference: ${booking.bookingRef}`,
      `Room: Room ${booking.roomName}${booking.roomFloor ? ` (${booking.roomFloor})` : ''}${booking.roomTypeName ? ` — ${booking.roomTypeName}` : ''}`,
      `Guest: ${booking.guestName || 'Guest'} (${booking.guestPhone || ''})`,
      `Rate Total: ${formatTzs(booking.totalTzs)} (Pay at reception on arrival via Cash / M-Pesa / Yas Mixx / Airtel Money)`,
      `Check-In From: 14:00 | Check-Out By: 11:00`,
      booking.expectedArrivalTime ? `Reported ETA: ${booking.expectedArrivalTime}` : '',
      `Reception 24/7: ${phone}`,
      `Google Maps Directions: ${dirUrl}`,
    ].filter(Boolean).join('\n');

    const icsStatus = String(booking.status || '').toLowerCase() === 'cancelled' ? 'CANCELLED' : 'CONFIRMED';
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Ilongostan Lodge//Reservation Pass//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      `UID:${booking.bookingRef}@ilongostanlodge.com`,
      `DTSTAMP:${nowUtc}`,
      `DTSTART:${ciCompact}T110000Z`,
      `DTEND:${coCompact}T080000Z`,
      `SUMMARY:${escapeIcsText(`Stay at ${hotelName} — Room ${booking.roomName} (${booking.bookingRef})`)}`,
      `LOCATION:${escapeIcsText(`${hotelName}, ${address}`)}`,
      `DESCRIPTION:${escapeIcsText(desc)}`,
      `URL:${dirUrl}`,
      `STATUS:${icsStatus}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const safeFileRef = String(booking.bookingRef || 'pass').replace(/[^A-Za-z0-9_-]/g, '');
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Ilongostan-${safeFileRef}.ics`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  /* ---- Itemized Folio HTML Builder ---- */
  function buildFolioHtml(booking, preCheckin = null, profile = null) {
    const meta = resolveBranchMeta(booking);
    const nights = Math.max(1, Number(booking.nights || 1) || 1);
    const nightly = Number(booking.pricePerNightTzs || 0);
    const total = Number(booking.totalTzs || nights * nightly);
    const pre = preCheckin || getPreCheckin(booking.bookingRef);
    const prof = profile || getGuestPrefill();
    const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl)));

    return `
      <div class="ilo-folio-card">
        <div class="ilo-folio-head">
          <div>
            <div class="ilo-meta-k">OFFICIAL TZS RESERVATION FOLIO</div>
            <strong>${esc(booking.hotelName || meta.name)}</strong>
            <div style="font-size:0.78rem;color:var(--white-muted);">${esc(booking.hotelAddress || meta.address)} · Ref ${esc(booking.bookingRef)}</div>
          </div>
          <span class="ilo-folio-badge ${isPreChecked ? 'ready' : ''}">
            ${isPreChecked ? '✓ Express Pre-Check-In Complete' : 'Pre-Check-In Optional'}
          </span>
        </div>
        <table class="ilo-folio-table">
          <thead>
            <tr>
              <th>Line Item</th>
              <th>Dates / Qty</th>
              <th style="text-align:right;">Amount (TZS)</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Room ${esc(booking.roomName)}</strong>${booking.roomTypeName ? ` — ${esc(booking.roomTypeName)}` : ''}${booking.roomFloor ? ` <small>(${esc(booking.roomFloor)})</small>` : ''}</td>
              <td>${nights} night${nights > 1 ? 's' : ''} &times; ${formatTzs(nightly)}</td>
              <td style="text-align:right;">${formatTzs(total)}</td>
            </tr>
            <tr>
              <td>Online Reservation Lock &amp; PMS Hold</td>
              <td>Direct Booking Guarantee</td>
              <td style="text-align:right;color:#6ee7b7;">TZS 0</td>
            </tr>
            <tr>
              <td>Taxes &amp; Hospitality Levies</td>
              <td>Included in quoted room rate</td>
              <td style="text-align:right;">Included</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <th colspan="2">Total Due at Reception on Arrival</th>
              <th style="text-align:right;color:var(--gold-light);font-size:1.05rem;">${formatTzs(total)}</th>
            </tr>
          </tfoot>
        </table>
        <div class="ilo-folio-foot">
          <span>Settlement accepted at 24/7 Front Desk: <strong>Cash (TZS), M-Pesa, Yas Mixx, Airtel Money</strong>.</span>
          ${isPreChecked ? `<span>Registration signed${pre?.signatureText ? ` by <strong>${esc(pre.signatureText)}</strong>` : ''}${pre?.vehiclePlate || prof?.vehiclePlate ? ` · Vehicle: <strong>${esc(pre?.vehiclePlate || prof?.vehiclePlate)}</strong>` : ''}</span>` : ''}
        </div>
      </div>
    `;
  }

  /* ---- Printable Check-In Pass, Folio & Digital Registration Card ---- */
  function printFolioAndRegistrationCard(booking, preCheckin = null, profile = null) {
    const meta = resolveBranchMeta(booking);
    const hotelName = booking.hotelName || meta.name;
    const address = booking.hotelAddress || meta.address;
    const phone = booking.hotelPhone || meta.phone;
    const dirUrl = getDirectionsUrl(booking);
    const nights = Math.max(1, Number(booking.nights || 1) || 1);
    const nightly = Number(booking.pricePerNightTzs || 0);
    const pre = preCheckin || getPreCheckin(booking.bookingRef);
    const prof = profile || getGuestPrefill();
    const qrSvg = renderQrSvg(booking, 168);

    const idType = pre?.idType || prof?.idType || '';
    const idNumber = pre?.idNumber || prof?.idNumber || '';
    const nationality = pre?.nationality || prof?.nationality || '';
    const vehiclePlate = pre?.vehiclePlate || prof?.vehiclePlate || '';
    const companions = Array.isArray(pre?.companions) && pre.companions.length
      ? pre.companions.map(c => c.name || c).filter(Boolean).join(', ')
      : '';
    const regSigned = Boolean(pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl));

    let sheet = document.getElementById('iloPrintPassSheet');
    if (!sheet) {
      sheet = document.createElement('div');
      sheet.id = 'iloPrintPassSheet';
      sheet.className = 'ilo-print-sheet';
      document.body.appendChild(sheet);
    }

    sheet.innerHTML = `
      <div class="ilo-print-card">
        <div class="ilo-print-header">
          <div>
            <div class="ilo-print-brand">ILONGOSTAN LODGE</div>
            <div class="ilo-print-sub">${esc(hotelName)} • Digital Check-In Pass, Itemized Folio &amp; Registration Card</div>
          </div>
          <div class="ilo-print-status">${esc(String(booking.status || 'confirmed').replace(/_/g, ' ').toUpperCase())}</div>
        </div>
        <div class="ilo-print-main">
          <div class="ilo-print-details">
            <div class="ilo-print-ref-label">BOOKING REFERENCE</div>
            <div class="ilo-print-ref">${esc(booking.bookingRef)}</div>
            <table class="ilo-print-table">
              <tr><th>Branch &amp; Address</th><td><strong>${esc(hotelName)}</strong><br>${esc(address)}</td></tr>
              <tr><th>Room Assigned</th><td><strong>Room ${esc(booking.roomName)}</strong>${booking.roomFloor ? ` (${esc(booking.roomFloor)})` : ''}${booking.roomTypeName ? ` — ${esc(booking.roomTypeName)}` : ''}</td></tr>
              <tr><th>Check-In</th><td>${esc(booking.checkInDate)} (from 14:00 EAT)</td></tr>
              <tr><th>Check-Out</th><td>${esc(booking.checkOutDate)} (by 11:00 EAT) • ${nights} night${nights > 1 ? 's' : ''}</td></tr>
              <tr><th>Primary Guest</th><td>${esc(booking.guestName || 'Registered Guest')} • ${esc(booking.guestPhone || '')}${booking.guestEmail ? ` • ${esc(booking.guestEmail)}` : ''}</td></tr>
              ${nationality || idNumber ? `<tr><th>Identity (Guest Vault)</th><td>${esc([nationality, idType ? `${idType}: ${idNumber}` : idNumber].filter(Boolean).join(' · '))}</td></tr>` : ''}
              ${companions ? `<tr><th>Co-Travelers</th><td>${esc(companions)}</td></tr>` : ''}
              ${(pre?.eta || booking.expectedArrivalTime) ? `<tr><th>Expected Arrival</th><td>${esc(pre?.eta || booking.expectedArrivalTime)}${pre?.arrivalMode ? ` · ${esc(pre.arrivalMode)}` : ''}${pre?.flightOrTransit ? ` (${esc(pre.flightOrTransit)})` : ''}</td></tr>` : ''}
              ${vehiclePlate ? `<tr><th>Parking / Vehicle</th><td>${esc(vehiclePlate)}</td></tr>` : ''}
              ${(pre?.specialRequests || booking.specialRequests) ? `<tr><th>Preferences &amp; Notes</th><td>${esc(pre?.specialRequests || booking.specialRequests)}</td></tr>` : ''}
              <tr><th>Itemized Folio</th><td>${nights} night${nights > 1 ? 's' : ''} &times; ${formatTzs(nightly)} = <strong>${formatTzs(booking.totalTzs)}</strong> (Taxes Included)</td></tr>
              <tr><th>Payment Policy</th><td><strong>TZS 0 Online Deposit.</strong> Settle ${formatTzs(booking.totalTzs)} at reception upon arrival via Cash, M-Pesa, Yas Mixx, or Airtel Money.</td></tr>
              <tr><th>Registration Sign-Off</th><td>${regSigned ? `<strong>Digitally Signed Pre-Arrival</strong>${pre?.signatureText ? ` (${esc(pre.signatureText)})` : ''}${pre?.completedAt ? ` on ${esc(String(pre.completedAt).slice(0, 16).replace('T', ' '))} UTC` : ''}` : 'Present ID at front desk on arrival.'}</td></tr>
              <tr><th>24/7 Reception</th><td>${esc(phone)} • Maps: ${esc(dirUrl)}</td></tr>
            </table>
            ${pre?.signatureDataUrl ? `<div style="margin-top:10px;"><div style="font-size:10px;color:#4b5563;">GUEST SIGNATURE:</div><img src="${esc(pre.signatureDataUrl)}" alt="Guest Signature" style="max-height:48px;border-bottom:1px solid #9ca3af;" /></div>` : ''}
          </div>
          <div class="ilo-print-qr">
            ${qrSvg}
            <div class="ilo-print-qr-caption">Present this QR Pass or Reference at Front Desk for instant express check-in.</div>
          </div>
        </div>
      </div>
    `;

    window.print();
  }

  function printPass(booking, preCheckin = null, profile = null) {
    return printFolioAndRegistrationCard(booking, preCheckin, profile);
  }

  /* ---- Interactive Check-In Pass HTML Builder ---- */
  function buildPassHtml(booking, opts = {}) {
    const meta = resolveBranchMeta(booking);
    const hotelName = booking.hotelName || meta.name;
    const address = booking.hotelAddress || meta.address;
    const phone = booking.hotelPhone || meta.phone;
    const whatsapp = String(booking.hotelWhatsapp || meta.whatsapp || '').replace(/[^\d]/g, '');
    const dirUrl = getDirectionsUrl(booking);
    const nights = Number(booking.nights || 1);
    const nightly = Number(booking.pricePerNightTzs || 0);
    const status = String(booking.status || 'confirmed_unpaid');
    const isCancelled = status === 'cancelled';
    const isCheckedIn = status === 'checked_in';
    const pre = opts.preCheckin || getPreCheckin(booking.bookingRef);
    const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl)));

    const statusLabel = isCancelled
      ? '✕ RESERVATION CANCELLED'
      : isCheckedIn
        ? '✓ CHECKED IN AT RECEPTION'
        : isPreChecked
          ? '✓ PMS LOCKED & EXPRESS PRE-CHECK-IN COMPLETE'
          : '✓ CONFIRMED & LOCKED IN RECEPTION PMS';

    const waText = encodeURIComponent(
      `Hello ${hotelName}, my online booking reference is ${booking.bookingRef} for Room ${booking.roomName} (${booking.checkInDate} to ${booking.checkOutDate}).`
    );
    const waHref = whatsapp ? `https://wa.me/${whatsapp}?text=${waText}` : '#';
    const qrSvg = renderQrSvg(booking, 148);
    const etaDisplay = pre?.eta || booking.expectedArrivalTime || '';
    const notesDisplay = pre?.specialRequests || booking.specialRequests || '';

    return `
      <div class="ilo-pass-card ${isCancelled ? 'cancelled' : ''}">
        <div class="ilo-pass-status ${isCancelled ? 'cancelled' : ''}">${statusLabel}</div>
        <div class="ilo-pass-top">
          <div class="ilo-pass-top-info">
            <div class="ilo-pass-label">BOOKING REFERENCE &amp; PASS</div>
            <div class="ilo-pass-ref-row">
              <div class="ilo-receipt-ref">${esc(booking.bookingRef)}</div>
              <button type="button" class="ilo-copy-btn" data-pass-copy="${esc(booking.bookingRef)}">Copy Ref</button>
            </div>
            <div class="ilo-pass-meta-line">
              <strong>${esc(hotelName)}</strong> • Room ${esc(booking.roomName)}${booking.roomFloor ? ` (${esc(booking.roomFloor)})` : ''}${booking.roomTypeName ? ` · ${esc(booking.roomTypeName)}` : ''}
            </div>
            <div class="ilo-pass-address">
              📍 ${esc(address)} · <a href="${esc(dirUrl)}" target="_blank" rel="noopener">Directions &rarr;</a>
            </div>
          </div>
          <div class="ilo-pass-qr-box">
            <div class="ilo-pass-qr-frame">${qrSvg}</div>
            <span>Express Check-In QR</span>
          </div>
        </div>

        <div class="ilo-summary-box" style="margin-bottom:14px;">
          <div><span class="ilo-meta-k">CHECK-IN (FROM 14:00)</span><strong>${esc(booking.checkInDate)}</strong></div>
          <div><span class="ilo-meta-k">CHECK-OUT (BY 11:00)</span><strong>${esc(booking.checkOutDate)}</strong> (${nights} night${nights > 1 ? 's' : ''})</div>
          <div><span class="ilo-meta-k">GUEST DETAILS</span><strong>${esc(booking.guestName || 'Guest')}</strong><br><small style="color:var(--white-muted);">${esc(booking.guestPhone || '')}</small></div>
          <div><span class="ilo-meta-k">ITEMIZED TOTAL</span><strong style="color:var(--gold-light);font-size:1.06rem;">${formatTzs(booking.totalTzs)}</strong><br><small style="color:var(--white-muted);">${nights} &times; ${formatTzs(nightly)} / night</small></div>
          ${etaDisplay ? `<div><span class="ilo-meta-k">EXPECTED ARRIVAL</span><strong>${esc(etaDisplay)}</strong>${pre?.arrivalMode ? ` <small style="color:var(--white-muted);">(${esc(pre.arrivalMode)})</small>` : ''}</div>` : ''}
          <div><span class="ilo-meta-k">SETTLEMENT AT ARRIVAL</span><strong style="color:#6ee7b7;">TZS 0 Deposit Online</strong><br><small style="color:var(--white-muted);">Pay Cash / M-Pesa / Yas Mixx / Airtel</small></div>
        </div>

        ${notesDisplay ? `<div class="ilo-pass-notes"><strong>Preferences &amp; Notes:</strong> ${esc(notesDisplay)}</div>` : ''}

        <div class="ilo-pass-actions">
          <button type="button" class="btn btn-primary" data-pass-print>Print Pass &amp; Folio</button>
          <button type="button" class="btn btn-outline" data-pass-ics>Add to Calendar (.ics)</button>
          ${whatsapp ? `<a href="${waHref}" target="_blank" rel="noopener" class="btn btn-outline">WhatsApp Branch</a>` : ''}
          ${phone ? `<a href="tel:${esc(phone)}" class="btn btn-outline">Call ${esc(phone)}</a>` : ''}
        </div>

        ${opts.hideHubCta ? '' : `
          <div class="ilo-pass-optional-cta">
            <span>✓ Saved on this device — complete Express Pre-Check-In or sync passes in your Guest Account anytime.</span>
            <a href="/portal?ref=${encodeURIComponent(booking.bookingRef)}#guest-hub">Open Guest Account &amp; Express Check-In &rarr;</a>
          </div>
        `}
      </div>
    `;
  }

  function wirePassActions(container, booking) {
    if (!container || !booking) return;
    const copyBtn = container.querySelector('[data-pass-copy]');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const ref = copyBtn.getAttribute('data-pass-copy') || booking.bookingRef;
        try {
          await navigator.clipboard.writeText(ref);
          copyBtn.textContent = '✓ Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy Ref'; }, 1800);
        } catch {
          copyBtn.textContent = ref;
        }
      });
    }
    const printBtn = container.querySelector('[data-pass-print]');
    if (printBtn) {
      printBtn.addEventListener('click', () => printFolioAndRegistrationCard(booking));
    }
    const icsBtn = container.querySelector('[data-pass-ics]');
    if (icsBtn) {
      icsBtn.addEventListener('click', () => downloadCalendarInvite(booking));
    }
  }

  window.IlongostanPass = {
    BRANCH_META,
    esc,
    formatTzs,
    resolveBranchMeta,
    getDirectionsUrl,
    buildQrPayload,
    renderQrSvg,
    getDevicePasses,
    saveDevicePass,
    updateDevicePass,
    removeDevicePass,
    clearAllDevicePasses,
    replaceDevicePasses,
    normalizeProfile,
    getGuestPrefill,
    saveGuestPrefill,
    clearGuestPrefill,
    composePreferenceNotes,
    getPreCheckinMap,
    getPreCheckin,
    savePreCheckin,
    replacePreCheckinMap,
    getSavedBranches,
    setSavedBranches,
    toggleSavedBranch,
    getCompanions,
    saveCompanions,
    getVaultActivity,
    appendVaultActivity,
    replaceVaultActivity,
    clearVaultClientExtras,
    computeCheckinReadiness,
    downloadCalendarInvite,
    buildFolioHtml,
    printFolioAndRegistrationCard,
    printPass,
    buildPassHtml,
    wirePassActions,
  };
})();
