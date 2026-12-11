/* ========================================
   ILONGOSTAN LODGE — Digital QR Check-In Pass, Itemized Folio,
   Digital Registration Card, .ics Calendar & Device Wallet
   ======================================== */

(function () {
  'use strict';

  const PASS_STORAGE_KEY = 'ilongostan_device_passes_v1';
  const ACCOUNT_HISTORY_PREFIX = 'ilongostan_acct_hist_v1:';
  const DELETED_HISTORY_PREFIX = 'ilongostan_deleted_hist_v1:';
  const DELETED_DEVICE_KEY = 'ilongostan_deleted_dev_v1';
  const MAX_PASSES = 200;
  const MAX_DELETED_REFS = 500;
  const MAX_ACTIVITY = 80;
  const PREFILL_STORAGE_KEY = 'ilongostan_guest_prefill_v1';
  const PRECHECKIN_STORAGE_KEY = 'ilongostan_precheckins_v1';
  const SAVED_BRANCHES_KEY = 'ilongostan_saved_branches_v1';
  const COMPANIONS_STORAGE_KEY = 'ilongostan_companions_v1';
  const ACTIVITY_STORAGE_KEY = 'ilongostan_vault_activity_v1';

  const BRANCH_META = {
    dodoma: {
      slug: 'dodoma',
      lodgeId: 'lodge3',
      name: 'Ilongostan Lodge Dodoma',
      shortName: 'Dodoma',
      address: 'Dodoma, Tanzania',
      swahiliAddress: 'Ilongostan Lodge, Dodoma Mjini, Tanzania',
      swahiliDriverNote: 'Tafadhali nipeleke Ilongostan Lodge Dodoma. Karibu na huduma za katikati ya jiji — mapokezi yapo wazi saa 24.',
      landmark: 'Capital City Core · Guarded On-Site Parking',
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
      swahiliAddress: 'Ilongostan Lodge, 4C4P+69, Mbeya, Tanzania',
      swahiliDriverNote: 'Tafadhali nipeleke Ilongostan Lodge Mbeya (Plus Code: 4C4P+69 Mbeya). Maegesho salama ya magari yapo ndani ya uzio.',
      landmark: 'Southern Highlands · 4C4P+69 Mbeya · Guarded Courtyard',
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
      swahiliAddress: 'Ilongostan Lodge, Barabara ya Uwanja wa Ndege (Airport Rd), Dar es Salaam',
      swahiliDriverNote: 'Tafadhali nipeleke Ilongostan Lodge, Barabara ya Uwanja wa Ndege (Airport Rd), dakika chache kutoka Uwanja wa Ndege wa JNIA.',
      landmark: 'Airport Rd Corridor · Minutes from JNIA Terminal',
      phone: '0759306656',
      whatsapp: '255759306656',
      lat: -6.8724553,
      lng: 39.2244762,
      heroImage: '/media/tour/IMG-20260330-WA0015.webp',
      checkinNote: '24/7 Reception · Minutes from JNIA Airport · Late Flights Welcome',
    },
  };

  function safeSignatureUrl(val) {
    const s = String(val || '');
    return s.startsWith('data:image/png;base64,') && s.length <= 45000 ? s : '';
  }

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTzs(amount) {
    const n = Math.round(Number(amount || 0));
    const safe = Number.isFinite(n) ? n : 0;
    return `TZS ${String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
  }

  function resolveLateNightInfo(booking) {
    if (!booking || typeof booking !== 'object') return null;
    if (booking.lateNightNotice !== undefined) {
      return booking.lateNightNotice || null;
    }
    if (typeof window !== 'undefined' && typeof window.IlongostanBooking?.getBookingLateNightInfo === 'function') {
      return window.IlongostanBooking.getBookingLateNightInfo(booking);
    }
    const rawCreated = booking.createdAt ?? booking.created_at ?? '';
    const createdMs = typeof rawCreated === 'number' ? rawCreated : Date.parse(String(rawCreated || '').trim());
    if (!Number.isFinite(createdMs)) return null;
    const eatDate = new Date(createdMs + 3 * 3600_000);
    const eatHour = eatDate.getUTCHours();
    if (eatHour >= 6) return null;
    const eatMinute = eatDate.getUTCMinutes();
    const eatTime = `${String(eatHour).padStart(2, '0')}:${String(eatMinute).padStart(2, '0')}`;
    const bDay = new Date(createdMs + (3 - 6) * 3600_000).toISOString().slice(0, 10);
    const checkInDate = String(booking.checkInDate ?? booking.check_in_date ?? '').trim() || bDay;
    const nextDt = new Date(`${checkInDate}T12:00:00Z`);
    nextDt.setUTCDate(nextDt.getUTCDate() + 1);
    const checkOutDate = String(booking.checkOutDate ?? booking.check_out_date ?? '').trim() || nextDt.toISOString().slice(0, 10);
    const isSameDayImmediate = Boolean(checkInDate && checkInDate === bDay);
    return {
      isLateNightBooking: true,
      isSameDayImmediate,
      bookedTimeEat: eatTime,
      businessDay: bDay,
      checkInDate,
      checkOutDate,
      title: isSameDayImmediate
        ? 'Late-Night Same-Day Booking (until 06:00 EAT)'
        : 'Late-Night Booking Info (Booked Past Midnight)',
      message: isSameDayImmediate
        ? `Bookings made before 06:00 EAT (${eatTime} EAT) count for the ${checkInDate} hotel day with immediate room entry. Check-out stays ${checkOutDate} at 10:00 EAT.`
        : `Booked past midnight at ${eatTime} EAT. Standard check-in for ${checkInDate} opens at 13:00 EAT and check-out stays ${checkOutDate} at 10:00 EAT (immediate room entry before 06:00 EAT applies to the ${bDay} hotel day).`,
    };
  }

  function buildLateNightConfirmationHtml(booking) {
    const lateInfo = resolveLateNightInfo(booking);
    if (!lateInfo || !lateInfo.isLateNightBooking) return '';
    return `
      <div class="ilo-late-night-confirm-note" role="note">
        <strong>${esc(lateInfo.title)}</strong>
        <span>${esc(lateInfo.message)}</span>
      </div>
    `;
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
    const rev = Math.max(1, Math.round(Number(b?.revision || 1) || 1));
    return `ILONGOSTAN|REF:${ref}|BRANCH:${meta.slug}|ROOM:${room}|IN:${ci}|OUT:${co}|GUEST:${guest}${rev > 1 ? `|REV:${rev}` : ''}`;
  }

  let qrLibPromise = null;
  function ensureQrLib() {
    if (window.IloQRCode && typeof window.IloQRCode.toSvg === 'function') {
      return Promise.resolve(window.IloQRCode);
    }
    if (qrLibPromise) return qrLibPromise;
    qrLibPromise = new Promise(resolve => {
      try {
        const s = document.createElement('script');
        s.src = '/assets/js/qrcode.min.js?v=10.0';
        s.async = true;
        s.onload = () => resolve(window.IloQRCode || null);
        s.onerror = () => resolve(null);
        document.head.appendChild(s);
      } catch {
        resolve(null);
      }
    });
    return qrLibPromise;
  }

  function hydratePendingQrSlots() {
    if (!(window.IloQRCode && typeof window.IloQRCode.toSvg === 'function')) return;
    document.querySelectorAll('[data-ilo-qr-pending]').forEach(el => {
      try {
        const payload = el.getAttribute('data-ilo-qr-pending') || '';
        const size = Number(el.getAttribute('data-ilo-qr-size') || 152) || 152;
        if (payload) el.outerHTML = window.IloQRCode.toSvg(payload, size);
      } catch {}
    });
  }

  function renderQrSvg(b, sizePx = 152) {
    const payload = buildQrPayload(b);
    try {
      if (window.IloQRCode && typeof window.IloQRCode.toSvg === 'function') {
        return window.IloQRCode.toSvg(payload, sizePx);
      }
    } catch {}
    ensureQrLib().then(lib => {
      if (lib) hydratePendingQrSlots();
    });
    return `<div data-ilo-qr-pending="${esc(payload)}" data-ilo-qr-size="${Number(sizePx || 152)}" style="padding:14px;background:#fff;color:#07070d;border-radius:10px;font-family:monospace;font-weight:700;">${esc(b?.bookingRef || '')}</div>`;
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

  /* ---- On-Device Pass Wallet & Per-Account Google Vault Mirror ---- */
  function mergeRecords(a, b) {
    if (window.IlongostanLifecycle?.mergeBookingRecords) {
      return window.IlongostanLifecycle.mergeBookingRecords(a, b);
    }
    if (!a) return b;
    if (!b) return a;
    return { ...a, ...b };
  }

  function normalizePassForStorage(booking) {
    const meta = resolveBranchMeta(booking);
    const copy = { ...booking };
    delete copy.lifecycle;
    const rawStatus = String(copy.status || 'confirmed_unpaid').trim().toLowerCase();
    const status = rawStatus === 'guaranteed_deposit' ? 'deposit_paid' : rawStatus;
    const rawPay = String(copy.paymentState || '').trim().toLowerCase();
    const paymentState = (rawPay === 'paid' || rawPay === 'partial' || rawPay === 'unpaid')
      ? rawPay
      : (status === 'deposit_paid' ? 'partial' : 'unpaid');
    return {
      ...copy,
      bookingRef: String(copy.bookingRef || '').trim().toUpperCase(),
      hotelSlug: copy.hotelSlug || meta.slug,
      hotelName: copy.hotelName || meta.name,
      hotelAddress: copy.hotelAddress || meta.address,
      hotelPhone: copy.hotelPhone || meta.phone,
      hotelWhatsapp: copy.hotelWhatsapp || meta.whatsapp,
      roomFloor: copy.roomFloor || '',
      status,
      paymentState,
      depositAmountTzs: Math.max(0, Math.round(Number(copy.depositAmountTzs ?? copy.deposit_amount_tzs ?? 0) || 0)),
      revision: Math.max(1, Math.round(Number(copy.revision || 1) || 1)),
      lastAmendedAt: copy.lastAmendedAt ? String(copy.lastAmendedAt) : '',
      amendmentHistory: Array.isArray(copy.amendmentHistory) ? copy.amendmentHistory.slice(-10) : [],
      cancelSource: String(copy.cancelSource || '').trim().toLowerCase(),
      cancelNote: String(copy.cancelNote || '').trim().slice(0, 300),
      cancelledAt: copy.cancelledAt ? String(copy.cancelledAt) : '',
      checkedInAt: copy.checkedInAt ? String(copy.checkedInAt) : '',
      checkedOutAt: copy.checkedOutAt ? String(copy.checkedOutAt) : '',
      unpaidHoldUntil: String(copy.unpaidHoldUntil || '21:00'),
      checkOutTime: String(copy.checkOutTime || '10:00'),
      ownerEmail: String(copy.ownerEmail || copy.guestEmail || '').trim().toLowerCase(),
      savedAt: copy.savedAt || new Date().toISOString(),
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
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const existingList = getDevicePasses();
    const existing = existingList.find(x => String(x.bookingRef).toUpperCase() === ref) || null;
    const merged = mergeRecords(existing, { ...booking, savedAt: new Date().toISOString() });
    const normalized = normalizePassForStorage(merged);
    const next = [normalized, ...existingList.filter(x => String(x.bookingRef).toUpperCase() !== ref)].slice(0, MAX_PASSES);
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
        return normalizePassForStorage(mergeRecords(item, { ...patch, savedAt: new Date().toISOString() }));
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
      .slice(0, MAX_PASSES);
    writeJsonStorage(PASS_STORAGE_KEY, normalized);
    emitChange('ilongostan:passes-changed', { count: normalized.length });
  }

  function accountHistoryKey(email) {
    const clean = String(email || '').trim().toLowerCase();
    return clean ? `${ACCOUNT_HISTORY_PREFIX}${clean}` : '';
  }

  function deletedHistoryKey(email = '') {
    const clean = String(email || '').trim().toLowerCase();
    return clean ? `${DELETED_HISTORY_PREFIX}${clean}` : DELETED_DEVICE_KEY;
  }

  function normalizeDeletedRefList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
      const ref = String(raw || '').trim().toUpperCase().slice(0, 60);
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      out.push(ref);
    }
    return out.length > MAX_DELETED_REFS ? out.slice(out.length - MAX_DELETED_REFS) : out;
  }

  function getDeletedHistoryRefs(email = '') {
    const key = deletedHistoryKey(email);
    const list = readJsonStorage(key, []);
    return normalizeDeletedRefList(list);
  }

  function addDeletedHistoryRefs(email = '', refs = []) {
    const key = deletedHistoryKey(email);
    const incoming = normalizeDeletedRefList(Array.isArray(refs) ? refs : [refs]);
    if (!incoming.length) return getDeletedHistoryRefs(email);
    const merged = normalizeDeletedRefList([...getDeletedHistoryRefs(email), ...incoming]);
    writeJsonStorage(key, merged);
    emitChange('ilongostan:history-deleted', { email: String(email || '').trim().toLowerCase(), refs: incoming });
    return merged;
  }

  function isTerminalPassRecord(booking) {
    if (!booking || typeof booking !== 'object') return false;
    if (window.IlongostanLifecycle?.computeBookingLifecycle) {
      return Boolean(window.IlongostanLifecycle.computeBookingLifecycle(booking).isTerminal);
    }
    const status = String(booking.status || '').trim().toLowerCase();
    return status === 'cancelled' || status === 'checked_out';
  }

  function getAccountHistory(email) {
    const key = accountHistoryKey(email);
    if (!key) return [];
    const list = readJsonStorage(key, []);
    if (!Array.isArray(list)) return [];
    return list
      .filter(item => item && typeof item.bookingRef === 'string' && item.bookingRef.trim())
      .sort((a, b) => String(b.createdAt || b.savedAt || '').localeCompare(String(a.createdAt || a.savedAt || '')))
      .slice(0, MAX_PASSES);
  }

  function saveAccountHistoryItem(email, booking) {
    const key = accountHistoryKey(email);
    if (!key || !booking?.bookingRef) return [];
    const cleanEmail = String(email).trim().toLowerCase();
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const list = getAccountHistory(cleanEmail);
    const existing = list.find(x => String(x.bookingRef).toUpperCase() === ref) || null;
    const merged = mergeRecords(existing, { ...booking, ownerEmail: cleanEmail, savedAt: new Date().toISOString() });
    const norm = normalizePassForStorage(merged);
    const deletedSet = new Set(getDeletedHistoryRefs(cleanEmail));
    if (deletedSet.has(ref) && isTerminalPassRecord(norm)) {
      return list;
    }
    const next = [norm, ...list.filter(x => String(x.bookingRef).toUpperCase() !== ref)]
      .sort((a, b) => String(b.createdAt || b.savedAt || '').localeCompare(String(a.createdAt || a.savedAt || '')))
      .slice(0, MAX_PASSES);
    writeJsonStorage(key, next);
    return next;
  }

  function replaceAccountHistory(email, list) {
    const key = accountHistoryKey(email);
    if (!key || !Array.isArray(list)) return [];
    const cleanEmail = String(email).trim().toLowerCase();
    const deletedSet = new Set(getDeletedHistoryRefs(cleanEmail));
    const byRef = new Map();
    for (const raw of list) {
      if (!raw || typeof raw.bookingRef !== 'string' || !raw.bookingRef.trim()) continue;
      const norm = normalizePassForStorage({ ...raw, ownerEmail: cleanEmail });
      if (deletedSet.has(norm.bookingRef) && isTerminalPassRecord(norm)) continue;
      const prev = byRef.get(norm.bookingRef);
      byRef.set(norm.bookingRef, prev ? normalizePassForStorage(mergeRecords(prev, norm)) : norm);
    }
    const sorted = Array.from(byRef.values())
      .sort((a, b) => String(b.createdAt || b.savedAt || '').localeCompare(String(a.createdAt || a.savedAt || '')))
      .slice(0, MAX_PASSES);
    writeJsonStorage(key, sorted);
    return sorted;
  }

  function clearAccountHistory(email) {
    const key = accountHistoryKey(email);
    if (key) writeJsonStorage(key, null);
  }

  function removePreCheckin(bookingRef) {
    const ref = String(bookingRef || '').trim().toUpperCase();
    if (!ref) return false;
    const map = getPreCheckinMap();
    if (!Object.prototype.hasOwnProperty.call(map, ref)) return false;
    delete map[ref];
    writeJsonStorage(PRECHECKIN_STORAGE_KEY, map);
    emitChange('ilongostan:precheckin-changed', { bookingRef: ref, removed: true });
    return true;
  }

  function removeAccountHistoryItems(email = '', bookingRefs = []) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const refs = normalizeDeletedRefList(Array.isArray(bookingRefs) ? bookingRefs : [bookingRefs]);
    if (!refs.length) {
      return { removedRefs: [], deletedRefs: getDeletedHistoryRefs(cleanEmail) };
    }
    const refSet = new Set(refs);

    if (cleanEmail) {
      const acctKey = accountHistoryKey(cleanEmail);
      const nextAcct = getAccountHistory(cleanEmail)
        .filter(item => !refSet.has(String(item?.bookingRef || '').trim().toUpperCase()));
      writeJsonStorage(acctKey, nextAcct.length ? nextAcct : null);
    }

    const devList = getDevicePasses();
    const nextDev = devList.filter(item => !refSet.has(String(item?.bookingRef || '').trim().toUpperCase()));
    if (nextDev.length !== devList.length) {
      writeJsonStorage(PASS_STORAGE_KEY, nextDev.length ? nextDev : null);
      emitChange('ilongostan:passes-changed', { count: nextDev.length });
    }

    const preMap = getPreCheckinMap();
    let preChanged = false;
    for (const r of refs) {
      if (Object.prototype.hasOwnProperty.call(preMap, r)) {
        delete preMap[r];
        preChanged = true;
      }
    }
    if (preChanged) {
      writeJsonStorage(PRECHECKIN_STORAGE_KEY, preMap);
      emitChange('ilongostan:precheckin-changed', { count: Object.keys(preMap).length });
    }

    const deletedRefs = addDeletedHistoryRefs(cleanEmail, refs);
    return { removedRefs: refs, deletedRefs };
  }

  function removeAccountHistoryItem(email = '', bookingRef = '') {
    return removeAccountHistoryItems(email, bookingRef ? [bookingRef] : []);
  }

  /* ---- Guest Profile, Preferences & Fast-Fill ---- */
  function clampBranch(val) {
    const v = String(val || '').trim().toLowerCase();
    return ['dodoma', 'mbeya', 'dar'].includes(v) ? v : '';
  }

  function clampEta(val) {
    const v = String(val || '').trim();
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '13:00';
  }

  function normalizeProfile(raw = {}) {
    const comm = raw?.commPrefs && typeof raw.commPrefs === 'object' ? raw.commPrefs : {};
    return {
      name: String(raw?.name || '').trim().slice(0, 120),
      phone: String(raw?.phone || '').trim().slice(0, 40),
      email: String(raw?.email || '').trim().toLowerCase().slice(0, 160),
      preferredBranch: clampBranch(raw?.preferredBranch),
      preferredTier: String(raw?.preferredTier || '').trim().toLowerCase().slice(0, 40),
      defaultGuests: Math.max(1, Math.min(6, Math.round(Number(raw?.defaultGuests || 2) || 2))),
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
      housekeepingPref: String(raw?.housekeepingPref || '').trim().slice(0, 40),
      checkinTimingPref: String(raw?.checkinTimingPref || '').trim().slice(0, 40),
      companyName: String(raw?.companyName || '').trim().slice(0, 100),
      companyTin: String(raw?.companyTin || '').trim().slice(0, 40),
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
      merged.pillowPreference || merged.climatePreference || merged.housekeepingPref ||
      merged.checkinTimingPref || merged.companyName || merged.specialRequests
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
      profile.housekeepingPref ? `Housekeeping: ${profile.housekeepingPref}` : '',
      profile.checkinTimingPref ? `Timing: ${profile.checkinTimingPref}` : '',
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
    const nextMerged = {
      ...prev,
      ...data,
      bookingRef: ref,
      updatedAt: data?.updatedAt || new Date().toISOString(),
    };
    if (nextMerged.signatureDataUrl !== undefined) {
      nextMerged.signatureDataUrl = safeSignatureUrl(nextMerged.signatureDataUrl);
    }
    map[ref] = nextMerged;
    writeJsonStorage(PRECHECKIN_STORAGE_KEY, map);
    emitChange('ilongostan:precheckin-changed', { bookingRef: ref, record: nextMerged });
    return nextMerged;
  }

  function replacePreCheckinMap(nextMap) {
    if (!nextMap || typeof nextMap !== 'object' || Array.isArray(nextMap)) return;
    const sanitized = {};
    for (const [k, rec] of Object.entries(nextMap)) {
      if (!rec || typeof rec !== 'object') continue;
      const ref = String(rec.bookingRef || k).trim().toUpperCase();
      if (!ref) continue;
      sanitized[ref] = {
        ...rec,
        bookingRef: ref,
        signatureDataUrl: safeSignatureUrl(rec.signatureDataUrl),
      };
    }
    writeJsonStorage(PRECHECKIN_STORAGE_KEY, sanitized);
    emitChange('ilongostan:precheckin-changed', { count: Object.keys(sanitized).length });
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
    return Array.isArray(arr) ? arr.slice(0, MAX_ACTIVITY) : [];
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
      .slice(0, MAX_ACTIVITY);
    writeJsonStorage(ACTIVITY_STORAGE_KEY, next);
    return next;
  }

  function replaceVaultActivity(list) {
    const clean = (Array.isArray(list) ? list : []).slice(0, MAX_ACTIVITY);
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
    const lateInfo = resolveLateNightInfo(booking);
    const desc = [
      `Booking Reference: ${booking.bookingRef}`,
      `Room: Room ${booking.roomName}${booking.roomFloor ? ` (${booking.roomFloor})` : ''}${booking.roomTypeName ? ` — ${booking.roomTypeName}` : ''}`,
      `Guest: ${booking.guestName || 'Guest'} (${booking.guestPhone || ''})`,
      `Rate Total: ${formatTzs(booking.totalTzs)} (Pay at reception on arrival via Cash / M-Pesa / Yas Mixx / Airtel Money)`,
      lateInfo?.isSameDayImmediate
        ? `Check-In: Immediate entry before 06:00 EAT (booked at ${lateInfo.bookedTimeEat} EAT) | Check-Out By: 10:00 EAT`
        : `Check-In From: 13:00 EAT | Check-Out By: 10:00 EAT`,
      lateInfo ? `Late-Night Notice: ${lateInfo.message}` : '',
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
      `UID:${booking.bookingRef}@ilongostan.com`,
      `DTSTAMP:${nowUtc}`,
      `DTSTART:${ciCompact}T100000Z`,
      `DTEND:${coCompact}T070000Z`,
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
    const lc = window.IlongostanLifecycle?.computeBookingLifecycle?.(booking) || null;
    const payState = String(lc?.paymentState || booking.paymentState || (booking.status === 'deposit_paid' ? 'partial' : 'unpaid')).toLowerCase();
    const depositAmt = Math.max(0, Math.round(Number(booking.depositAmountTzs ?? booking.deposit_amount_tzs ?? 0) || 0));
    const rev = Math.max(1, Math.round(Number(booking.revision || 1) || 1));
    const isPaidFull = payState === 'paid' && (depositAmt === 0 || depositAmt >= total);
    const balanceDue = isPaidFull ? 0 : Math.max(0, total - depositAmt);
    const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || safeSignatureUrl(pre?.signatureDataUrl))));
    const companyLine = prof?.companyName
      ? `${prof.companyName}${prof.companyTin ? ` · TIN: ${prof.companyTin}` : ''}`
      : '';
    const settleTitle = lc?.phase === 'completed'
      ? 'Stay Settled / Completed'
      : lc?.phase === 'expired'
        ? 'Reservation Hold Expired'
        : (lc?.phase === 'cancelled' || lc?.phase === 'removed')
          ? lc.label
          : isPaidFull
            ? 'Paid in Full — Room Guaranteed'
            : (depositAmt > 0 || payState === 'partial')
              ? 'Remaining Balance Due at Reception'
              : 'Total Due at Reception on Arrival';
    const guaranteeLabel = isPaidFull
      ? 'Fully Paid Guarantee'
      : (depositAmt > 0 || payState === 'partial')
        ? (depositAmt > 0 ? `Deposit Credited (${formatTzs(depositAmt)})` : 'Partial Deposit Recorded')
        : 'TZS 0 Online (Pay at Arrival)';

    return `
      <div class="ilo-folio-card">
        <div class="ilo-folio-head">
          <div>
            <div class="ilo-meta-k">OFFICIAL TZS RESERVATION FOLIO${rev > 1 ? ` &bull; REV ${rev}` : ''}</div>
            <strong>${esc(booking.hotelName || meta.name)}</strong>
            <div style="font-size:0.78rem;color:var(--white-muted);">${esc(booking.hotelAddress || meta.address)} · Ref ${esc(booking.bookingRef)}${rev > 1 ? ` (Rev ${rev})` : ''}</div>
            ${companyLine ? `<div style="font-size:0.76rem;color:var(--gold-light);margin-top:3px;">Billed To: <strong>${esc(companyLine)}</strong></div>` : ''}
          </div>
          <span class="ilo-folio-badge ${isPreChecked ? 'ready' : ''}">
            ${lc?.label ? esc(lc.label) : (isPreChecked ? '✓ Express Pre-Check-In Complete' : 'Pre-Check-In Optional')}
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
              <td>Hold &amp; Payment Status</td>
              <td>${esc(guaranteeLabel)}</td>
              <td style="text-align:right;color:${(isPaidFull || depositAmt > 0) ? '#6ee7b7' : 'var(--white-muted)'};">${isPaidFull ? 'Paid' : depositAmt > 0 ? `-${formatTzs(depositAmt)}` : (payState === 'partial' ? 'Deposit Paid' : 'TZS 0 Online')}</td>
            </tr>
            <tr>
              <td>Taxes &amp; Hospitality Levies</td>
              <td>Included in quoted room rate</td>
              <td style="text-align:right;">Included</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <th colspan="2">${esc(settleTitle)}</th>
              <th style="text-align:right;color:var(--gold-light);font-size:1.05rem;">${formatTzs(depositAmt > 0 || isPaidFull ? balanceDue : total)}</th>
            </tr>
          </tfoot>
        </table>
        <div class="ilo-folio-foot">
          <span>${lc?.detail ? esc(lc.detail) : 'Settlement accepted at 24/7 Front Desk: Cash (TZS), M-Pesa, Yas Mixx, Airtel Money.'}</span>
          ${booking.cancelNote ? `<span>Hotel Note: <strong>${esc(booking.cancelNote)}</strong></span>` : ''}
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
    const regSigned = Boolean(pre?.houseRulesAccepted && (pre?.signatureText || safeSignatureUrl(pre?.signatureDataUrl)));
    const safeSigImg = safeSignatureUrl(pre?.signatureDataUrl);
    const lateInfo = resolveLateNightInfo(booking);
    const lc = window.IlongostanLifecycle?.computeBookingLifecycle?.(booking) || null;
    const outTime = lc?.checkOutTime || booking.checkOutTime || '10:00';
    const payState = String(lc?.paymentState || booking.paymentState || (booking.status === 'deposit_paid' ? 'partial' : 'unpaid')).toLowerCase();
    const companyLine = prof?.companyName
      ? `${prof.companyName}${prof.companyTin ? ` (TIN: ${prof.companyTin})` : ''}`
      : '';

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
          <div class="ilo-print-status">${esc(String(lc?.label || booking.status || 'confirmed').replace(/_/g, ' ').toUpperCase())}</div>
        </div>
        <div class="ilo-print-main">
          <div class="ilo-print-details">
            <div class="ilo-print-ref-label">BOOKING REFERENCE</div>
            <div class="ilo-print-ref">${esc(booking.bookingRef)}</div>
            <table class="ilo-print-table">
              <tr><th>Branch &amp; Address</th><td><strong>${esc(hotelName)}</strong><br>${esc(address)}</td></tr>
              <tr><th>Room Assigned</th><td><strong>Room ${esc(booking.roomName)}</strong>${booking.roomFloor ? ` (${esc(booking.roomFloor)})` : ''}${booking.roomTypeName ? ` — ${esc(booking.roomTypeName)}` : ''}</td></tr>
              <tr><th>Check-In</th><td>${esc(booking.checkInDate)} (${lateInfo?.isSameDayImmediate ? 'immediate entry before 06:00 EAT' : 'from 13:00 EAT'})</td></tr>
              <tr><th>Check-Out</th><td>${esc(booking.checkOutDate)} (by ${esc(outTime)} EAT) • ${nights} night${nights > 1 ? 's' : ''}</td></tr>
              ${lateInfo ? `<tr><th>Late-Night Note</th><td>${esc(lateInfo.message)}</td></tr>` : ''}
              <tr><th>Primary Guest</th><td>${esc(booking.guestName || 'Registered Guest')} • ${esc(booking.guestPhone || '')}${booking.guestEmail ? ` • ${esc(booking.guestEmail)}` : ''}</td></tr>
              ${companyLine ? `<tr><th>Corporate / Business</th><td>${esc(companyLine)}</td></tr>` : ''}
              ${nationality || idNumber ? `<tr><th>Identity (Guest Profile)</th><td>${esc([nationality, idType ? `${idType}: ${idNumber}` : idNumber].filter(Boolean).join(' · '))}</td></tr>` : ''}
              ${companions ? `<tr><th>Co-Travelers</th><td>${esc(companions)}</td></tr>` : ''}
              ${(pre?.eta || booking.expectedArrivalTime) ? `<tr><th>Expected Arrival</th><td>${esc(pre?.eta || booking.expectedArrivalTime)}${pre?.arrivalMode ? ` · ${esc(pre.arrivalMode)}` : ''}${pre?.flightOrTransit ? ` (${esc(pre.flightOrTransit)})` : ''}</td></tr>` : ''}
              ${vehiclePlate ? `<tr><th>Parking / Vehicle</th><td>${esc(vehiclePlate)}</td></tr>` : ''}
              ${(pre?.specialRequests || booking.specialRequests) ? `<tr><th>Preferences &amp; Notes</th><td>${esc(pre?.specialRequests || booking.specialRequests)}</td></tr>` : ''}
              <tr><th>Itemized Folio</th><td>${nights} night${nights > 1 ? 's' : ''} &times; ${formatTzs(nightly)} = <strong>${formatTzs(booking.totalTzs)}</strong> (Taxes Included)</td></tr>
              <tr><th>Payment Policy</th><td>${payState === 'paid' ? `<strong>Fully Paid Guarantee.</strong> Held until check-out (${esc(outTime)} EAT).` : `<strong>TZS 0 Online Deposit.</strong> Settle ${formatTzs(booking.totalTzs)} at reception upon arrival via Cash, M-Pesa, Yas Mixx, or Airtel Money.`}</td></tr>
              <tr><th>Registration Sign-Off</th><td>${regSigned ? `<strong>Digitally Signed Pre-Arrival</strong>${pre?.signatureText ? ` (${esc(pre.signatureText)})` : ''}${pre?.completedAt ? ` on ${esc(String(pre.completedAt).slice(0, 16).replace('T', ' '))} UTC` : ''}` : 'Present ID at front desk on arrival.'}</td></tr>
              <tr><th>24/7 Reception</th><td>${esc(phone)} • Maps: ${esc(dirUrl)}</td></tr>
            </table>
            ${safeSigImg ? `<div style="margin-top:10px;"><div style="font-size:10px;color:#4b5563;">GUEST SIGNATURE:</div><img src="${esc(safeSigImg)}" alt="Guest Signature" style="max-height:48px;border-bottom:1px solid #9ca3af;" /></div>` : ''}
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

  /* ---- Bilingual Swahili / English Taxi Driver Card & Itinerary Share ---- */
  function buildTaxiCardHtml(booking) {
    const meta = resolveBranchMeta(booking);
    const dirUrl = getDirectionsUrl(booking);
    const phone = booking?.hotelPhone || meta.phone;
    const ref = booking?.bookingRef || '';
    return `
      <div class="taxi-driver-card">
        <div class="taxi-card-lang">KISWAHILI · SHOW TO DRIVER (ONYESHA DEREVA)</div>
        <div class="taxi-sw-headline">${esc(meta.swahiliAddress)}</div>
        <p class="taxi-sw-note">${esc(meta.swahiliDriverNote)}</p>
        <div class="taxi-card-divider"></div>
        <div class="taxi-card-lang">ENGLISH · PROPERTY LOCATION</div>
        <div class="taxi-en-sub">${esc(meta.name)} — ${esc(meta.address)}</div>
        <div class="taxi-address-box">
          <span>📍 ${esc(meta.landmark)}</span>
          ${ref ? `<span>🎫 Guest Ref: <strong>${esc(ref)}</strong></span>` : ''}
        </div>
        <div class="taxi-card-actions">
          <a href="${esc(dirUrl)}" target="_blank" rel="noopener" class="btn btn-primary" style="flex:1;justify-content:center;">Open Google Maps Navigation &rarr;</a>
          <a href="tel:${esc(phone)}" class="btn btn-outline" style="justify-content:center;">Call Reception: ${esc(phone)}</a>
        </div>
      </div>
    `;
  }

  async function shareBookingSummary(booking) {
    const meta = resolveBranchMeta(booking);
    const outTime = booking.checkOutTime || booking.lifecycle?.checkOutTime || '10:00';
    const text = [
      `${booking.hotelName || meta.name} — Stay Confirmation`,
      `Ref: ${booking.bookingRef}`,
      `Room: ${booking.roomName}${booking.roomFloor ? ` (${booking.roomFloor})` : ''}`,
      `Check-In: ${booking.checkInDate} (from 13:00 EAT) | Check-Out: ${booking.checkOutDate} (by ${outTime} EAT)`,
      `Total Due at Reception: ${formatTzs(booking.totalTzs)}`,
      `24/7 Reception: ${booking.hotelPhone || meta.phone}`,
      `Directions: ${getDirectionsUrl(booking)}`,
    ].join('\n');
    try {
      if (navigator.share) {
        await navigator.share({ title: `${meta.name} (${booking.bookingRef})`, text });
        return 'shared';
      }
    } catch {}
    try {
      await navigator.clipboard.writeText(text);
      return 'copied';
    } catch {
      return 'failed';
    }
  }

  function buildPdfExtrasPayload(booking, preCheckin = null, profile = null) {
    const pre = preCheckin || getPreCheckin(booking?.bookingRef);
    const prof = profile || getGuestPrefill();
    return {
      companyName: prof?.companyName || '',
      companyTin: prof?.companyTin || '',
      vehiclePlate: pre?.vehiclePlate || prof?.vehiclePlate || '',
      preCheckedIn: Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || safeSignatureUrl(pre?.signatureDataUrl)))),
      signatureText: pre?.signatureText || '',
      companions: Array.isArray(pre?.companions)
        ? pre.companions.map(c => c?.name || c).filter(Boolean).slice(0, 6)
        : [],
    };
  }

  function getBookingPdfDownloadUrl(booking, contactOverride = '') {
    if (!booking?.bookingRef) return '';
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const contact = String(contactOverride || booking.guestPhone || booking.guestEmail || '').trim();
    return `/api/bookings/${encodeURIComponent(ref)}/pdf${contact ? `?contact=${encodeURIComponent(contact)}` : ''}`;
  }

  function getMasterInvoicePdfDownloadUrl(booking, contactOverride = '') {
    if (!booking?.bookingRef) return '';
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const contact = String(contactOverride || booking.guestPhone || booking.guestEmail || '').trim();
    const qs = new URLSearchParams({ type: 'invoice' });
    if (contact) qs.set('contact', contact);
    return `/api/bookings/${encodeURIComponent(ref)}/pdf?${qs.toString()}`;
  }

  function triggerNativeDownload(href, filename) {
    if (!document?.createElement || !document?.body) return false;
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    if (a.style) a.style.display = 'none';
    document.body.appendChild(a);
    if (typeof a.click === 'function') a.click();
    document.body.removeChild(a);
    return true;
  }

  async function downloadBookingPdf(booking, opts = {}) {
    if (!booking?.bookingRef) return { ok: false, error: 'Missing booking reference.' };
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const isGuest = Boolean(opts.isGuest);
    const prof = isGuest ? null : (opts.profile || getGuestPrefill());
    const contact = String(booking.guestPhone || booking.guestEmail || prof?.phone || prof?.email || '').trim();
    const extras = isGuest ? {} : buildPdfExtrasPayload(booking, opts.preCheckin || null, prof);
    const safeFileRef = ref.replace(/[^A-Za-z0-9_-]/g, '') || 'pass';
    const filename = `Ilongostan-${safeFileRef}.pdf`;
    const directUrl = getBookingPdfDownloadUrl(booking, contact);

    if (opts.archived === true || opts.isServerLive === false) {
      if (!opts.auto) {
        printFolioAndRegistrationCard(booking, opts.preCheckin || null, prof);
      }
      return { ok: true, printedFallback: true, filename };
    }

    let lastStatus = 0;
    try {
      let res = await fetch(`/api/bookings/${encodeURIComponent(ref)}/pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contact, extras }),
      });
      lastStatus = Number(res.status || 0);
      if (!res.ok && lastStatus !== 404 && contact) {
        res = await fetch(directUrl);
        lastStatus = Number(res.status || 0);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rawBlob = await res.blob();
      const pdfBlob = typeof Blob === 'function' ? new Blob([rawBlob], { type: 'application/pdf' }) : rawBlob;
      const url = URL.createObjectURL(pdfBlob);
      triggerNativeDownload(url, filename);
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return { ok: true, filename, directUrl };
    } catch (err) {
      if (lastStatus !== 404 && lastStatus !== 401 && lastStatus !== 403 && directUrl && triggerNativeDownload(directUrl, filename)) {
        return { ok: true, filename, directUrl, fallbackLink: true };
      }
      if (!opts.auto) {
        printFolioAndRegistrationCard(booking, opts.preCheckin || null, prof);
        if (lastStatus === 404) {
          return { ok: true, printedFallback: true, filename };
        }
      }
      return { ok: false, error: String(err?.message || err), directUrl };
    }
  }

  async function downloadMasterInvoicePdf(booking, opts = {}) {
    if (!booking?.bookingRef) return { ok: false, error: 'Missing booking reference.' };
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const isGuest = Boolean(opts.isGuest);
    const prof = isGuest ? null : (opts.profile || getGuestPrefill());
    const contact = String(opts.contact || booking.guestPhone || booking.guestEmail || prof?.phone || prof?.email || '').trim();
    const extras = isGuest ? {} : buildPdfExtrasPayload(booking, opts.preCheckin || null, prof);
    const safeFileRef = ref.replace(/[^A-Za-z0-9_-]/g, '') || 'invoice';
    const filename = `Ilongostan-Master-Invoice-${safeFileRef}.pdf`;
    const postUrl = `/api/bookings/${encodeURIComponent(ref)}/pdf?type=invoice`;
    const directUrl = getMasterInvoicePdfDownloadUrl(booking, contact);

    let lastStatus = 0;
    try {
      let res = await fetch(postUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contact, type: 'invoice', extras }),
      });
      lastStatus = Number(res.status || 0);
      if (!res.ok && lastStatus !== 404 && lastStatus !== 401 && lastStatus !== 403) {
        res = await fetch(directUrl);
        lastStatus = Number(res.status || 0);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rawBlob = await res.blob();
      const pdfBlob = typeof Blob === 'function' ? new Blob([rawBlob], { type: 'application/pdf' }) : rawBlob;
      const url = URL.createObjectURL(pdfBlob);
      triggerNativeDownload(url, filename);
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return { ok: true, filename, directUrl };
    } catch (err) {
      if (lastStatus !== 404 && lastStatus !== 401 && lastStatus !== 403 && directUrl && triggerNativeDownload(directUrl, filename)) {
        return { ok: true, filename, directUrl, fallbackLink: true };
      }
      if (!opts.auto) {
        printFolioAndRegistrationCard(booking, opts.preCheckin || null, prof);
        if (lastStatus === 404) {
          return { ok: true, printedFallback: true, filename };
        }
      }
      return { ok: false, error: String(err?.message || err), directUrl };
    }
  }

  async function emailBookingPdf(booking, opts = {}) {
    if (!booking?.bookingRef) return { ok: false, error: 'Missing booking reference.' };
    const ref = String(booking.bookingRef).trim().toUpperCase();
    const extras = buildPdfExtrasPayload(booking, opts.preCheckin || null, opts.profile || null);
    try {
      const res = await fetch(`/api/bookings/${encodeURIComponent(ref)}/email-pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extras }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          code: data?.code || `HTTP_${res.status}`,
          error: data?.error || 'Could not email booking PDF.',
        };
      }
      appendVaultActivity({
        kind: 'email',
        bookingRef: ref,
        title: `Emailed All-in-One PDF (${ref})`,
        detail: data?.recipient ? `Sent to ${data.recipient}` : 'Delivered by ILONGOSTAN',
      });
      return { ok: true, ...data };
    } catch {
      return { ok: false, error: 'Network issue sending PDF email. Download PDF directly below.' };
    }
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
    const lc = window.IlongostanLifecycle?.computeBookingLifecycle?.(booking) || null;
    const phase = lc?.phase || (String(booking.status || '').toLowerCase() === 'cancelled' ? 'cancelled' : (String(booking.status || '').toLowerCase() === 'checked_in' ? 'in_house' : 'upcoming'));
    const isCancelled = phase === 'cancelled' || phase === 'removed';
    const isExpired = phase === 'expired';
    const isCompleted = phase === 'completed';
    const isVoided = isCancelled || isExpired;
    const isCheckedIn = phase === 'in_house';
    const pre = opts.preCheckin || getPreCheckin(booking.bookingRef);
    const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl)));
    const payState = String(lc?.paymentState || booking.paymentState || (booking.status === 'deposit_paid' ? 'partial' : 'unpaid')).toLowerCase();
    const holdTime = lc?.unpaidHoldUntil || booking.unpaidHoldUntil || '21:00';
    const outTime = lc?.checkOutTime || booking.checkOutTime || '10:00';

    let statusClass = '';
    let statusLabel = '';
    if (isCancelled) {
      statusClass = 'cancelled';
      statusLabel = `✕ ${(lc?.label || 'RESERVATION CANCELLED').toUpperCase()}`;
    } else if (isExpired) {
      statusClass = 'expired';
      statusLabel = `⏱ ${(lc?.label || 'RESERVATION EXPIRED').toUpperCase()}`;
    } else if (isCompleted) {
      statusClass = 'completed';
      statusLabel = '✓ COMPLETED STAY — ARCHIVED RECORD';
    } else if (isCheckedIn) {
      statusClass = 'active';
      statusLabel = '✓ CHECKED IN AT RECEPTION';
    } else if (isPreChecked) {
      statusLabel = '✓ BOOKING CONFIRMED & EXPRESS PRE-CHECK-IN COMPLETE';
    } else if (payState === 'paid') {
      statusLabel = '✓ BOOKING CONFIRMED — FULLY PAID GUARANTEE';
    } else {
      statusLabel = '✓ BOOKING CONFIRMED';
    }

    const emailRec = opts.emailReceipt || null;
    let emailBannerHtml = '';
    if (emailRec?.status === 'sent') {
      emailBannerHtml = `<div class="ilo-email-receipt-banner sent">✓ A single booking confirmation email with your PDF has been automatically sent to <strong>${esc(emailRec.recipient || '')}</strong>.</div>`;
    } else if (emailRec?.status === 'queued') {
      emailBannerHtml = `<div class="ilo-email-receipt-banner queued">✓ Your single confirmation email to <strong>${esc(emailRec.recipient || '')}</strong> will be delivered automatically — your device copy is also ready below.</div>`;
    } else if (opts.autoPdfSaved) {
      emailBannerHtml = `<div class="ilo-email-receipt-banner info">✓ Booking PDF downloaded to your device.</div>`;
    }

    const qrSvg = renderQrSvg(booking, 148);
    const etaDisplay = pre?.eta || booking.expectedArrivalTime || '';
    const notesDisplay = pre?.specialRequests || booking.specialRequests || '';
    const lateInfo = resolveLateNightInfo(booking);
    const passCheckInLabel = lateInfo?.isSameDayImmediate ? 'CHECK-IN (IMMEDIATE · BEFORE 06:00 EAT)' : 'CHECK-IN (FROM 13:00 EAT)';
    const settlementBlock = payState === 'paid'
      ? `<strong style="color:#6ee7b7;">Fully Paid</strong><br><small style="color:var(--white-muted);">Valid until Check-Out (${esc(outTime)} EAT)</small>`
      : payState === 'partial'
        ? `<strong style="color:#fde68a;">Deposit Recorded</strong><br><small style="color:var(--white-muted);">Balance due · Valid until Check-Out (${esc(outTime)} EAT)</small>`
        : `<strong style="color:#6ee7b7;">TZS 0 Deposit Online</strong><br><small style="color:var(--white-muted);">Pay at reception · Valid until Check-Out (${esc(outTime)} EAT)</small>`;

    return `
      <div class="ilo-pass-card ${statusClass}">
        <div class="ilo-pass-head-bar">
          <span class="ilo-pass-emblem">ILONGOSTAN LODGE &middot; DIGITAL PASS</span>
          <span class="ilo-pass-status ${statusClass}">${esc(statusLabel)}</span>
        </div>
        ${emailBannerHtml}
        ${(isVoided || isCompleted) && lc?.detail ? `<div class="stay-provenance-note ${statusClass}" style="margin-bottom:12px;">${esc(lc.detail)}${booking.cancelNote ? `<br><strong>Hotel Note:</strong> ${esc(booking.cancelNote)}` : ''}</div>` : ''}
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
              ${esc(address)} · <a href="${esc(dirUrl)}" target="_blank" rel="noopener">Directions &rarr;</a>
            </div>
          </div>
          <div class="ilo-pass-qr-box ${isVoided ? 'voided' : ''}">
            <div class="ilo-pass-qr-frame">${qrSvg}</div>
            <span>${isVoided ? `VOID — ${esc(phase.toUpperCase())}` : 'Express Check-In QR'}</span>
          </div>
        </div>

        <div class="ilo-summary-box" style="margin-bottom:14px;">
          <div><span class="ilo-meta-k">${passCheckInLabel}</span><strong>${esc(booking.checkInDate)}</strong></div>
          <div><span class="ilo-meta-k">CHECK-OUT (BY ${esc(outTime)} EAT)</span><strong>${esc(booking.checkOutDate)}</strong> (${nights} night${nights > 1 ? 's' : ''})</div>
          <div><span class="ilo-meta-k">GUEST DETAILS</span><strong>${esc(booking.guestName || 'Guest')}</strong>${booking.guestPhone ? `<br><small style="color:var(--white-muted);">${esc(booking.guestPhone)}</small>` : ''}</div>
          <div><span class="ilo-meta-k">ITEMIZED TOTAL</span><strong style="color:var(--gold-light);font-size:1.06rem;">${formatTzs(booking.totalTzs)}</strong><br><small style="color:var(--white-muted);">${nights} &times; ${formatTzs(nightly)} / night</small></div>
          ${etaDisplay ? `<div><span class="ilo-meta-k">EXPECTED ARRIVAL</span><strong>${esc(etaDisplay)}</strong>${pre?.arrivalMode ? ` <small style="color:var(--white-muted);">(${esc(pre.arrivalMode)})</small>` : ''}</div>` : ''}
          <div><span class="ilo-meta-k">HOLD &amp; SETTLEMENT</span>${settlementBlock}</div>
        </div>

        ${buildLateNightConfirmationHtml(booking)}
        ${notesDisplay ? `<div class="ilo-pass-notes"><strong>Preferences &amp; Notes:</strong> ${esc(notesDisplay)}</div>` : ''}

        ${opts.hideActions ? '' : `
          <div class="ilo-pass-actions">
            ${opts.isServerLive === false
              ? '<button type="button" class="btn btn-primary" data-pass-print>Print / Save Receipt</button>'
              : '<button type="button" class="btn btn-primary" data-pass-pdf>Download Booking</button>'}
            <button type="button" class="btn btn-outline" data-pass-share>Share</button>
          </div>
        `}

        ${opts.hideHubCta ? '' : `
          <div class="ilo-pass-optional-cta">
            <span>✓ Saved on this device — manage your stay anytime in your Guest Profile.</span>
            <a href="/portal?ref=${encodeURIComponent(booking.bookingRef)}#guest-hub">Open Guest Profile &rarr;</a>
          </div>
        `}
      </div>
    `;
  }

  function wirePassActions(container, booking, opts = {}) {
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
    const pdfBtn = container.querySelector('[data-pass-pdf]');
    if (pdfBtn) {
      pdfBtn.addEventListener('click', async () => {
        const orig = pdfBtn.textContent;
        pdfBtn.disabled = true;
        pdfBtn.textContent = 'Generating PDF...';
        const res = await downloadBookingPdf(booking, opts);
        pdfBtn.disabled = false;
        pdfBtn.textContent = res.ok ? '✓ Downloaded' : orig;
        if (res.ok) setTimeout(() => { if (pdfBtn.isConnected) pdfBtn.textContent = orig; }, 2200);
      });
    }
    const printBtn = container.querySelector('[data-pass-print]');
    if (printBtn) {
      printBtn.addEventListener('click', () => {
        printFolioAndRegistrationCard(booking, opts.preCheckin || null, opts.profile || null);
      });
    }
    const shareBtn = container.querySelector('[data-pass-share]');
    if (shareBtn) {
      shareBtn.addEventListener('click', async () => {
        const res = await shareBookingSummary(booking);
        if (res === 'copied') {
          shareBtn.textContent = '✓ Copied';
          setTimeout(() => { shareBtn.textContent = 'Share'; }, 1800);
        } else if (res === 'shared') {
          shareBtn.textContent = '✓ Shared';
          setTimeout(() => { shareBtn.textContent = 'Share'; }, 1800);
        }
      });
    }
  }

  /* ---- Pure Guest Confirmation HTML (Zero Account, Auto-Download + Download Booking + Share) ---- */
  function buildGuestConfirmationHtml(booking) {
    const meta = resolveBranchMeta(booking);
    const hotelName = booking.hotelName || meta.name;
    const nights = Math.max(1, Number(booking.nights || 1) || 1);
    const nightly = Number(booking.pricePerNightTzs || 0);
    const ref = String(booking.bookingRef || 'pass').trim().toUpperCase();
    const safeFileRef = ref.replace(/[^A-Za-z0-9_-]/g, '') || 'pass';
    const filename = `Ilongostan-${safeFileRef}.pdf`;
    const directUrl = getBookingPdfDownloadUrl(booking);
    const lateInfo = resolveLateNightInfo(booking);
    const outTime = booking.checkOutTime || booking.lifecycle?.checkOutTime || '10:00';
    const guestCheckInLabel = lateInfo?.isSameDayImmediate ? 'CHECK-IN (IMMEDIATE · BEFORE 06:00 EAT)' : 'CHECK-IN (FROM 13:00 EAT)';

    return `
      <div class="ilo-guest-confirm-card">
        <div class="ilo-pass-status">&#10003; BOOKING CONFIRMED</div>

        <div class="ilo-guest-pdf-box">
          <div class="ilo-guest-pdf-status" data-guest-pdf-status>
            Sending <strong>${esc(filename)}</strong> to your device downloads...
          </div>
          <div class="ilo-guest-pdf-actions">
            <a
              class="btn btn-primary ilo-guest-pdf-btn"
              data-guest-pdf-btn
              href="${esc(directUrl)}"
              download="${esc(filename)}"
            >&#11015; Download Booking</a>
            <button type="button" class="btn btn-outline" data-pass-share>Share</button>
          </div>
          <div class="ilo-guest-pdf-note">
            Didn&apos;t see the automatic download? Tap Download Booking anytime.
          </div>
        </div>

        <div class="ilo-pass-ref-row" style="margin:12px 0 10px;">
          <div>
            <div class="ilo-pass-label">BOOKING REFERENCE</div>
            <div class="ilo-receipt-ref">${esc(ref)}</div>
          </div>
          <button type="button" class="ilo-copy-btn" data-pass-copy="${esc(ref)}">Copy Ref</button>
        </div>

        <div class="ilo-summary-box" style="margin-bottom:14px;">
          <div><span class="ilo-meta-k">PROPERTY &amp; ROOM</span><strong>${esc(hotelName)}</strong><br><small style="color:var(--white-muted);">Room ${esc(booking.roomName)}${booking.roomTypeName ? ` · ${esc(booking.roomTypeName)}` : ''}</small></div>
          <div><span class="ilo-meta-k">GUEST</span><strong>${esc(booking.guestName || '')}</strong><br><small style="color:var(--white-muted);">${esc(booking.guestPhone || '')}</small></div>
          <div><span class="ilo-meta-k">${guestCheckInLabel}</span><strong>${esc(booking.checkInDate)}</strong></div>
          <div><span class="ilo-meta-k">CHECK-OUT (BY ${esc(outTime)} EAT)</span><strong>${esc(booking.checkOutDate)}</strong> (${nights} night${nights > 1 ? 's' : ''})</div>
          ${booking.expectedArrivalTime ? `<div><span class="ilo-meta-k">EXPECTED ARRIVAL</span><strong>${esc(booking.expectedArrivalTime)} EAT</strong></div>` : ''}
          <div><span class="ilo-meta-k">TOTAL DUE AT RECEPTION</span><strong style="color:var(--gold-light);font-size:1.05rem;">${formatTzs(booking.totalTzs)}</strong><br><small style="color:var(--white-muted);">${nights} &times; ${formatTzs(nightly)} · TZS 0 online</small></div>
        </div>

        ${buildLateNightConfirmationHtml(booking)}

        <div class="ilo-guest-confirm-foot">
          <button type="button" class="btn btn-outline" data-guest-done style="width:100%;justify-content:center;">Done</button>
        </div>
      </div>
    `;
  }

  function wireGuestConfirmationActions(container, booking, opts = {}) {
    if (!container || !booking) return;
    const copyBtn = container.querySelector('[data-pass-copy]');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const ref = copyBtn.getAttribute('data-pass-copy') || booking.bookingRef;
        try {
          await navigator.clipboard.writeText(ref);
          copyBtn.textContent = '✓ Copied';
          setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Copy Ref'; }, 1800);
        } catch {
          copyBtn.textContent = ref;
        }
      });
    }
    const pdfBtn = container.querySelector('[data-guest-pdf-btn]');
    if (pdfBtn) {
      pdfBtn.addEventListener('click', async e => {
        e.preventDefault();
        if (pdfBtn.dataset.downloading === '1') return;
        pdfBtn.dataset.downloading = '1';
        const orig = '\u2B07 Download Booking';
        pdfBtn.textContent = 'Downloading...';
        const res = await downloadBookingPdf(booking, { isGuest: true });
        pdfBtn.dataset.downloading = '';
        pdfBtn.textContent = res.ok ? '✓ Downloaded' : orig;
        const statusEl = container.querySelector('[data-guest-pdf-status]');
        if (res.ok && statusEl) {
          const fname = res.filename || `Ilongostan-${String(booking.bookingRef || 'pass').toUpperCase()}.pdf`;
          statusEl.innerHTML = `&#10003; Downloaded <strong>${esc(fname)}</strong> to your device.`;
        }
        if (res.ok) {
          setTimeout(() => { if (pdfBtn.isConnected) pdfBtn.textContent = orig; }, 2200);
        }
      });
    }
    const printBtn = container.querySelector('[data-pass-print]');
    if (printBtn) {
      printBtn.addEventListener('click', () => {
        printFolioAndRegistrationCard(booking, opts.preCheckin || null, opts.profile || null);
      });
    }
    const shareBtn = container.querySelector('[data-pass-share]');
    if (shareBtn) {
      shareBtn.addEventListener('click', async () => {
        const res = await shareBookingSummary(booking);
        if (res === 'copied') {
          shareBtn.textContent = '✓ Copied';
          setTimeout(() => { if (shareBtn.isConnected) shareBtn.textContent = 'Share'; }, 1800);
        } else if (res === 'shared') {
          shareBtn.textContent = '✓ Shared';
          setTimeout(() => { if (shareBtn.isConnected) shareBtn.textContent = 'Share'; }, 1800);
        }
      });
    }
    const doneBtn = container.querySelector('[data-guest-done]');
    if (doneBtn) {
      doneBtn.addEventListener('click', () => {
        window.IlongostanBooking?.closeBookingModal?.();
      });
    }
  }

  window.IlongostanPass = {
    BRANCH_META,
    esc,
    formatTzs,
    resolveLateNightInfo,
    buildLateNightConfirmationHtml,
    safeSignatureUrl,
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
    getAccountHistory,
    saveAccountHistoryItem,
    replaceAccountHistory,
    clearAccountHistory,
    getDeletedHistoryRefs,
    addDeletedHistoryRefs,
    removePreCheckin,
    removeAccountHistoryItem,
    removeAccountHistoryItems,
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
    buildTaxiCardHtml,
    shareBookingSummary,
    printFolioAndRegistrationCard,
    buildPdfExtrasPayload,
    getBookingPdfDownloadUrl,
    getMasterInvoicePdfDownloadUrl,
    downloadBookingPdf,
    downloadMasterInvoicePdf,
    emailBookingPdf,
    buildPassHtml,
    wirePassActions,
    buildGuestConfirmationHtml,
    wireGuestConfirmationActions,
  };
})();
