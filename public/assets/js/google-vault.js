/* ========================================
   ILONGOSTAN LODGE — Google Drive appDataFolder Zero-DB-Strain Guest Vault (v2)
   Stores guest profile, ID fast-fill, room preferences, travel companions,
   saved branches, pre-check-in registration cards & roaming passes privately in
   the guest's own Google Drive appDataFolder — zero server profile DB writes.
   ======================================== */

(function (globalScope) {
  'use strict';

  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const VAULT_FILENAME = 'ilongostan-guest-vault.json';
  const MAX_HISTORY_PASSES = 200;
  const MAX_DELETED_REFS = 500;
  const MAX_ACTIVITY_ITEMS = 80;
  const TOKEN_STORAGE_KEY = 'ilongostan_gdrive_tok_v1';
  const VAULT_META_KEY = 'ilongostan_gdrive_meta_v1';
  const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
  const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';

  let memoryToken = null;
  let memoryMeta = null;

  function readPersistentJson(key, fallback) {
    for (const store of [globalScope.localStorage, globalScope.sessionStorage]) {
      try {
        const raw = store?.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (parsed != null) return parsed;
      } catch {}
    }
    return fallback;
  }

  function writePersistentJson(key, val) {
    let wrote = false;
    if (val == null) {
      for (const store of [globalScope.localStorage, globalScope.sessionStorage]) {
        try {
          store?.removeItem(key);
          wrote = true;
        } catch {}
      }
      return wrote;
    }
    let raw = '';
    try {
      raw = JSON.stringify(val);
    } catch {
      return false;
    }
    for (const store of [globalScope.localStorage, globalScope.sessionStorage]) {
      try {
        store?.setItem(key, raw);
        wrote = true;
      } catch {}
    }
    return wrote;
  }

  function saveAccessToken(accessToken, email = '', expiresInSec = 3000) {
    const tok = String(accessToken || '').trim();
    if (!tok) return false;
    const ttlMs = Math.max(60, Math.min(3600, Number(expiresInSec) || 3000)) * 1000;
    const record = {
      token: tok,
      email: String(email || '').trim().toLowerCase(),
      expiresAt: Date.now() + ttlMs,
    };
    memoryToken = record;
    writePersistentJson(TOKEN_STORAGE_KEY, record);
    return true;
  }

  function getAccessToken(expectedEmail = '') {
    const rec = readPersistentJson(TOKEN_STORAGE_KEY, memoryToken);
    if (!rec || !rec.token) return '';
    if (!Number.isFinite(Number(rec.expiresAt)) || Number(rec.expiresAt) <= Date.now() + 5000) {
      clearAccessToken();
      return '';
    }
    const want = String(expectedEmail || '').trim().toLowerCase();
    const recEmail = String(rec.email || '').trim().toLowerCase();
    if (want && recEmail !== want) {
      return '';
    }
    return String(rec.token);
  }

  function clearAccessToken() {
    memoryToken = null;
    memoryMeta = null;
    writePersistentJson(TOKEN_STORAGE_KEY, null);
    writePersistentJson(VAULT_META_KEY, null);
  }

  function getSyncMeta() {
    return readPersistentJson(VAULT_META_KEY, memoryMeta) || {
      fileId: null,
      lastSyncedAt: null,
      status: 'local',
      email: '',
    };
  }

  function setSyncMeta(patch) {
    const next = { ...getSyncMeta(), ...(patch || {}) };
    memoryMeta = next;
    writePersistentJson(VAULT_META_KEY, next);
    return next;
  }

  function clampBranch(val) {
    const v = String(val || '').trim().toLowerCase();
    return ['dodoma', 'mbeya', 'dar'].includes(v) ? v : '';
  }

  function clampEta(val) {
    const v = String(val || '').trim();
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '13:00';
  }

  function clampGuests(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return 2;
    return Math.max(1, Math.min(6, Math.round(n)));
  }

  function normalizeProfile(raw = {}) {
    const comm = raw?.commPrefs && typeof raw.commPrefs === 'object' ? raw.commPrefs : {};
    return {
      name: String(raw?.name || '').trim().slice(0, 120),
      phone: String(raw?.phone || '').trim().slice(0, 40),
      email: String(raw?.email || '').trim().toLowerCase().slice(0, 160),
      preferredBranch: clampBranch(raw?.preferredBranch),
      preferredTier: String(raw?.preferredTier || '').trim().toLowerCase().slice(0, 40),
      defaultGuests: clampGuests(raw?.defaultGuests),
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
    };
  }

  function statusRank(status) {
    if (globalScope.IlongostanLifecycle?.statusRank) {
      return globalScope.IlongostanLifecycle.statusRank(status);
    }
    const s = String(status || '').toLowerCase();
    if (s === 'cancelled') return 5;
    if (s === 'checked_out') return 4;
    if (s === 'checked_in') return 3;
    if (s === 'deposit_paid' || s === 'guaranteed_deposit') return 2;
    return 1;
  }

  function mergeBookingPair(a, b) {
    if (globalScope.IlongostanLifecycle?.mergeBookingRecords) {
      return globalScope.IlongostanLifecycle.mergeBookingRecords(a, b);
    }
    const ra = statusRank(a?.status);
    const rb = statusRank(b?.status);
    const ta = Date.parse(a?.updatedAt || a?.savedAt || a?.createdAt || '') || 0;
    const tb = Date.parse(b?.updatedAt || b?.savedAt || b?.createdAt || '') || 0;
    const winner = ra !== rb ? (rb > ra ? b : a) : (tb >= ta ? b : a);
    const loser = winner === a ? b : a;
    const merged = { ...loser, ...winner };
    for (const k of Object.keys(loser || {})) {
      if ((merged[k] === undefined || merged[k] === null || merged[k] === '') && loser[k] !== undefined && loser[k] !== null && loser[k] !== '') {
        merged[k] = loser[k];
      }
    }
    return merged;
  }

  function normalizePassRecord(p, defaultOwnerEmail = '') {
    if (!p || typeof p.bookingRef !== 'string' || !p.bookingRef.trim()) return null;
    const rawStatus = String(p.status || 'confirmed_unpaid').trim().toLowerCase();
    const status = rawStatus === 'guaranteed_deposit' ? 'deposit_paid' : rawStatus;
    const rawPay = String(p.paymentState || '').trim().toLowerCase();
    const paymentState = (rawPay === 'paid' || rawPay === 'partial' || rawPay === 'unpaid')
      ? rawPay
      : (status === 'deposit_paid' ? 'partial' : 'unpaid');
    const rawCancelSrc = String(p.cancelSource || '').trim().toLowerCase();
    const cancelSource = ['guest_online', 'guest_via_reception', 'hotel_cancel', 'hotel_delete'].includes(rawCancelSrc)
      ? rawCancelSrc
      : '';
    const ownerEmail = String(p.ownerEmail || defaultOwnerEmail || p.guestEmail || '').trim().toLowerCase().slice(0, 160);
    return {
      bookingRef: String(p.bookingRef).trim().toUpperCase(),
      pmsBookingId: p.pmsBookingId ? String(p.pmsBookingId) : '',
      hotelId: String(p.hotelId || ''),
      hotelSlug: String(p.hotelSlug || ''),
      hotelName: String(p.hotelName || ''),
      hotelAddress: String(p.hotelAddress || ''),
      hotelPhone: String(p.hotelPhone || ''),
      hotelWhatsapp: String(p.hotelWhatsapp || ''),
      roomId: String(p.roomId || ''),
      roomName: String(p.roomName || ''),
      roomFloor: String(p.roomFloor || ''),
      roomTypeName: String(p.roomTypeName || ''),
      guestName: String(p.guestName || ''),
      guestPhone: String(p.guestPhone || ''),
      guestEmail: p.guestEmail ? String(p.guestEmail).trim().toLowerCase() : '',
      ownerEmail,
      guestsCount: clampGuests(p.guestsCount || 2),
      checkInDate: String(p.checkInDate || ''),
      checkOutDate: String(p.checkOutDate || ''),
      nights: Math.max(1, Number(p.nights || 1) || 1),
      pricePerNightTzs: Number(p.pricePerNightTzs || 0),
      totalTzs: Number(p.totalTzs || 0),
      expectedArrivalTime: String(p.expectedArrivalTime || ''),
      specialRequests: String(p.specialRequests || ''),
      status,
      paymentState,
      depositAmountTzs: Math.max(0, Math.round(Number(p.depositAmountTzs ?? p.deposit_amount_tzs ?? 0) || 0)),
      revision: Math.max(1, Math.round(Number(p.revision || 1) || 1)),
      lastAmendedAt: p.lastAmendedAt ? String(p.lastAmendedAt) : '',
      amendmentHistory: Array.isArray(p.amendmentHistory) ? p.amendmentHistory.slice(-10) : [],
      cancelSource,
      cancelNote: String(p.cancelNote || '').trim().slice(0, 300),
      cancelledAt: p.cancelledAt ? String(p.cancelledAt) : '',
      checkedInAt: p.checkedInAt ? String(p.checkedInAt) : '',
      checkedOutAt: p.checkedOutAt ? String(p.checkedOutAt) : '',
      unpaidHoldUntil: String(p.unpaidHoldUntil || '21:00'),
      checkOutTime: String(p.checkOutTime || '10:00'),
      createdAt: String(p.createdAt || ''),
      updatedAt: String(p.updatedAt || p.createdAt || ''),
      savedAt: String(p.savedAt || p.updatedAt || p.createdAt || new Date().toISOString()),
    };
  }

  function normalizeCompanions(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const c of list) {
      if (!c || typeof c !== 'object') continue;
      const name = String(c.name || '').trim().slice(0, 100);
      if (!name) continue;
      const key = `${name.toLowerCase()}|${String(c.phone || '').trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: String(c.id || `comp_${out.length + 1}`).slice(0, 60),
        name,
        phone: String(c.phone || '').trim().slice(0, 40),
        relationship: String(c.relationship || 'Companion').trim().slice(0, 40),
        idHint: String(c.idHint || '').trim().slice(0, 60),
      });
      if (out.length >= 12) break;
    }
    return out;
  }

  function normalizeSavedBranches(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(clampBranch).filter(Boolean))];
  }

  function normalizeDeletedRefs(list) {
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

  function normalizePreCheckinRecord(refKey, raw = {}) {
    const ref = String(raw?.bookingRef || refKey || '').trim().toUpperCase();
    if (!ref || !raw || typeof raw !== 'object') return null;
    const sigUrl = String(raw?.signatureDataUrl || '');
    const safeSigUrl = sigUrl.startsWith('data:image/png;base64,') && sigUrl.length <= 45000 ? sigUrl : '';
    return {
      bookingRef: ref,
      eta: clampEta(raw?.eta || '13:00'),
      arrivalMode: String(raw?.arrivalMode || '').trim().slice(0, 60),
      flightOrTransit: String(raw?.flightOrTransit || '').trim().slice(0, 120),
      parkingNeeded: Boolean(raw?.parkingNeeded),
      vehiclePlate: String(raw?.vehiclePlate || '').trim().toUpperCase().slice(0, 24),
      nationality: String(raw?.nationality || '').trim().slice(0, 80),
      idType: String(raw?.idType || '').trim().slice(0, 40),
      idNumber: String(raw?.idNumber || '').trim().slice(0, 60),
      companions: Array.isArray(raw?.companions)
        ? raw.companions.slice(0, 8).map(c => ({
          name: String(c?.name || c || '').trim().slice(0, 100),
          phone: String(c?.phone || '').trim().slice(0, 40),
        })).filter(c => c.name)
        : [],
      roomPrefs: String(raw?.roomPrefs || '').trim().slice(0, 240),
      specialRequests: String(raw?.specialRequests || '').trim().slice(0, 400),
      houseRulesAccepted: Boolean(raw?.houseRulesAccepted),
      signatureText: String(raw?.signatureText || '').trim().slice(0, 120),
      signatureDataUrl: safeSigUrl,
      completedAt: String(raw?.completedAt || ''),
      updatedAt: String(raw?.updatedAt || raw?.completedAt || new Date().toISOString()),
    };
  }

  function mergePreCheckins(remoteMap = {}, localMap = {}) {
    const out = {};
    const keys = new Set([
      ...Object.keys(remoteMap && typeof remoteMap === 'object' ? remoteMap : {}),
      ...Object.keys(localMap && typeof localMap === 'object' ? localMap : {}),
    ]);
    for (const k of keys) {
      const rNorm = remoteMap?.[k] ? normalizePreCheckinRecord(k, remoteMap[k]) : null;
      const lNorm = localMap?.[k] ? normalizePreCheckinRecord(k, localMap[k]) : null;
      if (!rNorm && !lNorm) continue;
      if (!rNorm) { out[lNorm.bookingRef] = lNorm; continue; }
      if (!lNorm) { out[rNorm.bookingRef] = rNorm; continue; }
      const rTs = Date.parse(rNorm.updatedAt || '') || 0;
      const lTs = Date.parse(lNorm.updatedAt || '') || 0;
      out[rNorm.bookingRef] = lTs > rTs ? lNorm : rNorm;
    }
    return out;
  }

  function normalizeActivityList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.title) continue;
      const id = String(item.id || `${item.timestamp || ''}|${item.title}`).slice(0, 80);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        kind: String(item.kind || 'info').slice(0, 32),
        title: String(item.title || '').slice(0, 120),
        detail: String(item.detail || '').slice(0, 240),
        bookingRef: item.bookingRef ? String(item.bookingRef).toUpperCase().slice(0, 60) : '',
        timestamp: String(item.timestamp || new Date().toISOString()),
      });
    }
    return out.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || ''))).slice(0, MAX_ACTIVITY_ITEMS);
  }

  function mergeVaultData(remoteVault, localProfile = null, localPasses = [], options = {}) {
    const guest = options.guest || null;
    const guestEmail = String(guest?.email || '').trim().toLowerCase();
    const override = options.profileOverride || null;
    const remoteProf = remoteVault?.profile ? normalizeProfile(remoteVault.profile) : null;
    const localProf = localProfile ? normalizeProfile(localProfile) : null;

    const remoteTime = Date.parse(remoteVault?.updatedAt || '') || 0;
    const localTime = Date.parse(localProfile?.updatedAt || '') || 0;
    const preferRemote = remoteProf && (!localProf || remoteTime >= localTime);

    const primary = preferRemote ? remoteProf : (localProf || normalizeProfile({}));
    const secondary = preferRemote ? (localProf || normalizeProfile({})) : (remoteProf || normalizeProfile({}));

    let mergedProfile = normalizeProfile({
      name: primary.name || secondary.name || guest?.displayName || '',
      phone: primary.phone || secondary.phone || guest?.phone || '',
      email: guest?.email || primary.email || secondary.email || '',
      preferredBranch: primary.preferredBranch || secondary.preferredBranch || '',
      preferredTier: primary.preferredTier || secondary.preferredTier || '',
      defaultGuests: primary.defaultGuests || secondary.defaultGuests || 2,
      defaultEta: primary.defaultEta || secondary.defaultEta || '13:00',
      specialRequests: primary.specialRequests || secondary.specialRequests || '',
      nationality: primary.nationality || secondary.nationality || '',
      idType: primary.idType || secondary.idType || '',
      idNumber: primary.idNumber || secondary.idNumber || '',
      homeCity: primary.homeCity || secondary.homeCity || '',
      emergencyContact: primary.emergencyContact || secondary.emergencyContact || '',
      vehiclePlate: primary.vehiclePlate || secondary.vehiclePlate || '',
      bedPreference: primary.bedPreference || secondary.bedPreference || '',
      floorPreference: primary.floorPreference || secondary.floorPreference || '',
      pillowPreference: primary.pillowPreference || secondary.pillowPreference || '',
      climatePreference: primary.climatePreference || secondary.climatePreference || '',
      housekeepingPref: primary.housekeepingPref || secondary.housekeepingPref || '',
      checkinTimingPref: primary.checkinTimingPref || secondary.checkinTimingPref || '',
      companyName: primary.companyName || secondary.companyName || '',
      companyTin: primary.companyTin || secondary.companyTin || '',
      accessibilityNote: primary.accessibilityNote || secondary.accessibilityNote || '',
      dietaryNote: primary.dietaryNote || secondary.dietaryNote || '',
      commPrefs: {
        whatsapp: primary.commPrefs?.whatsapp ?? secondary.commPrefs?.whatsapp ?? true,
        email: primary.commPrefs?.email ?? secondary.commPrefs?.email ?? true,
        sms: primary.commPrefs?.sms ?? secondary.commPrefs?.sms ?? false,
      },
    });

    if (override) {
      mergedProfile = normalizeProfile({
        ...mergedProfile,
        ...override,
        email: override.email || mergedProfile.email || guest?.email || '',
      });
    }

    const deletedRefs = normalizeDeletedRefs([
      ...(Array.isArray(remoteVault?.deletedRefs) ? remoteVault.deletedRefs : []),
      ...(Array.isArray(options.localDeletedRefs) ? options.localDeletedRefs : []),
      ...(Array.isArray(options.deletedRefsOverride) ? options.deletedRefsOverride : []),
    ]);
    const deletedSet = new Set(deletedRefs);

    const byRef = new Map();
    const allPasses = [
      ...(Array.isArray(remoteVault?.passes) ? remoteVault.passes : []),
      ...(Array.isArray(localPasses) ? localPasses : []),
      ...(Array.isArray(options.serverBookings) ? options.serverBookings : []),
      ...(Array.isArray(options.relayHistory) ? options.relayHistory : []),
    ];

    for (const raw of allPasses) {
      const rec = normalizePassRecord(raw, guestEmail);
      if (!rec || deletedSet.has(rec.bookingRef)) continue;
      const existing = byRef.get(rec.bookingRef);
      if (!existing) {
        byRef.set(rec.bookingRef, rec);
        continue;
      }
      byRef.set(rec.bookingRef, normalizePassRecord(mergeBookingPair(existing, rec), guestEmail));
    }

    const mergedPasses = Array.from(byRef.values())
      .sort((a, b) => String(b.createdAt || b.savedAt || '').localeCompare(String(a.createdAt || a.savedAt || '')))
      .slice(0, MAX_HISTORY_PASSES);

    const localCompanions = options.localCompanions ?? [];
    const localSavedBranches = options.localSavedBranches ?? [];
    const localCheckins = options.localCheckins ?? {};
    const localActivity = options.localActivity ?? [];

    const mergedCompanions = options.companionsOverride !== undefined
      ? normalizeCompanions(options.companionsOverride)
      : normalizeCompanions([...(remoteVault?.companions || []), ...localCompanions]);

    const mergedBranches = options.savedBranchesOverride !== undefined
      ? normalizeSavedBranches(options.savedBranchesOverride)
      : normalizeSavedBranches([...(remoteVault?.savedBranches || []), ...localSavedBranches]);

    const mergedCheckins = mergePreCheckins(remoteVault?.checkins || {}, localCheckins);
    const mergedActivity = normalizeActivityList([...(remoteVault?.activity || []), ...localActivity]);

    const nowIso = new Date().toISOString();
    const mutated = Boolean(override || options.companionsOverride !== undefined || options.savedBranchesOverride !== undefined || options.deletedRefsOverride !== undefined || options.touchUpdatedAt);
    return {
      version: 3,
      updatedAt: mutated ? nowIso : (remoteVault?.updatedAt || localProfile?.updatedAt || nowIso),
      profile: mergedProfile,
      passes: mergedPasses,
      deletedRefs,
      companions: mergedCompanions,
      savedBranches: mergedBranches,
      checkins: mergedCheckins,
      activity: mergedActivity,
    };
  }

  async function findVaultFileId(accessToken, fetchImpl = fetch) {
    const q = encodeURIComponent(`name = '${VAULT_FILENAME}' and trashed = false`);
    const url = `${DRIVE_FILES_API}?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=5`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) return { ok: false, reason: 'token_expired' };
    if (res.status === 403) return { ok: false, reason: 'scope_denied' };
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const data = await res.json().catch(() => ({}));
    const file = Array.isArray(data?.files) ? data.files[0] : null;
    return { ok: true, fileId: file?.id || null, modifiedTime: file?.modifiedTime || null };
  }

  async function loadVault(accessToken, fetchImpl = fetch) {
    if (!accessToken) return { ok: false, reason: 'token_expired' };
    try {
      const lookup = await findVaultFileId(accessToken, fetchImpl);
      if (!lookup.ok) {
        if (lookup.reason === 'token_expired') clearAccessToken();
        return lookup;
      }
      if (!lookup.fileId) {
        return { ok: true, exists: false, fileId: null, vault: null };
      }

      const dlRes = await fetchImpl(`${DRIVE_FILES_API}/${encodeURIComponent(lookup.fileId)}?alt=media`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (dlRes.status === 401) {
        clearAccessToken();
        return { ok: false, reason: 'token_expired' };
      }
      if (dlRes.status === 403) return { ok: false, reason: 'scope_denied' };
      if (!dlRes.ok) return { ok: false, reason: `http_${dlRes.status}` };

      const vaultJson = await dlRes.json().catch(() => null);
      return { ok: true, exists: Boolean(vaultJson), fileId: lookup.fileId, vault: vaultJson };
    } catch {
      return { ok: false, reason: 'network_error' };
    }
  }

  async function saveVault(accessToken, vaultData, existingFileId = null, fetchImpl = fetch) {
    if (!accessToken) return { ok: false, reason: 'token_expired' };
    try {
      let fileId = existingFileId || null;
      if (!fileId) {
        const lookup = await findVaultFileId(accessToken, fetchImpl);
        if (!lookup.ok) {
          if (lookup.reason === 'token_expired') clearAccessToken();
          return lookup;
        }
        fileId = lookup.fileId;
      }

      const payloadText = JSON.stringify({
        version: 3,
        updatedAt: vaultData?.updatedAt || new Date().toISOString(),
        profile: normalizeProfile(vaultData?.profile || {}),
        passes: Array.isArray(vaultData?.passes)
          ? vaultData.passes.map(p => normalizePassRecord(p)).filter(Boolean).slice(0, MAX_HISTORY_PASSES)
          : [],
        deletedRefs: normalizeDeletedRefs(vaultData?.deletedRefs || []),
        companions: normalizeCompanions(vaultData?.companions || []),
        savedBranches: normalizeSavedBranches(vaultData?.savedBranches || []),
        checkins: vaultData?.checkins && typeof vaultData.checkins === 'object' ? vaultData.checkins : {},
        activity: normalizeActivityList(vaultData?.activity || []),
      });

      let res;
      if (fileId) {
        res = await fetchImpl(`${DRIVE_UPLOAD_API}/${encodeURIComponent(fileId)}?uploadType=media&fields=id,modifiedTime`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: payloadText,
        });
      } else {
        const boundary = `ilo_vault_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const metadata = JSON.stringify({
          name: VAULT_FILENAME,
          parents: ['appDataFolder'],
          mimeType: 'application/json',
        });
        const multipartBody = [
          `--${boundary}`,
          'Content-Type: application/json; charset=UTF-8',
          '',
          metadata,
          `--${boundary}`,
          'Content-Type: application/json; charset=UTF-8',
          '',
          payloadText,
          `--${boundary}--`,
          '',
        ].join('\r\n');

        res = await fetchImpl(`${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id,modifiedTime`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body: multipartBody,
        });
      }

      if (res.status === 401) {
        clearAccessToken();
        return { ok: false, reason: 'token_expired' };
      }
      if (res.status === 403) return { ok: false, reason: 'scope_denied' };
      if (!res.ok) return { ok: false, reason: `http_${res.status}` };

      const saved = await res.json().catch(() => ({}));
      return { ok: true, fileId: saved?.id || fileId, modifiedTime: saved?.modifiedTime || new Date().toISOString() };
    } catch {
      return { ok: false, reason: 'network_error' };
    }
  }

  function vaultContentSignature(v) {
    if (!v || typeof v !== 'object') return '';
    return JSON.stringify({
      profile: normalizeProfile(v.profile || {}),
      passes: Array.isArray(v.passes) ? v.passes.map(p => normalizePassRecord(p)).filter(Boolean) : [],
      deletedRefs: normalizeDeletedRefs(v.deletedRefs || []),
      companions: normalizeCompanions(v.companions || []),
      savedBranches: normalizeSavedBranches(v.savedBranches || []),
      checkins: mergePreCheckins(v.checkins || {}, {}),
      activity: normalizeActivityList(v.activity || []),
    });
  }

  async function acknowledgeRelayHistory(bookingRefs = [], fetchImpl = fetch) {
    const refs = [...new Set((Array.isArray(bookingRefs) ? bookingRefs : [])
      .map(r => String(r || '').trim().toUpperCase())
      .filter(Boolean))];
    if (!refs.length) return { ok: true, acknowledged: 0 };
    try {
      const res = await fetchImpl('/api/guest/history/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingRefs: refs }),
      });
      if (!res.ok) return { ok: false, status: res.status };
      const data = await res.json().catch(() => ({}));
      return { ok: true, acknowledged: Number(data?.acknowledged || 0) };
    } catch {
      return { ok: false, reason: 'network_error' };
    }
  }

  async function syncWithGoogleAccount({
    accessToken = '',
    guest = null,
    profileOverride = null,
    companionsOverride = undefined,
    savedBranchesOverride = undefined,
    deletedRefsOverride = undefined,
    serverBookings = [],
    relayHistory = [],
    forcePush = false,
    fetchImpl = fetch,
  } = {}) {
    const guestEmail = String(guest?.email || '').trim().toLowerCase();
    const token = String(accessToken || getAccessToken(guestEmail)).trim();
    if (!token) {
      setSyncMeta({ status: 'token_expired' });
      return { ok: false, status: 'token_expired', reason: 'token_expired' };
    }

    const loadRes = await loadVault(token, fetchImpl);
    if (!loadRes.ok) {
      setSyncMeta({ status: loadRes.reason });
      return { ok: false, status: loadRes.reason, reason: loadRes.reason };
    }

    const passApi = globalScope.IlongostanPass;
    const localProfile = passApi?.getGuestPrefill?.() || null;
    const accountPasses = guestEmail && passApi?.getAccountHistory ? passApi.getAccountHistory(guestEmail) : [];
    const devicePassesRaw = passApi?.getDevicePasses?.() || [];
    const scopedDevicePasses = guestEmail
      ? devicePassesRaw.filter(p => {
          const owner = String(p?.ownerEmail || p?.guestEmail || '').trim().toLowerCase();
          return Boolean(owner && owner === guestEmail);
        })
      : devicePassesRaw;
    const localPasses = [...accountPasses, ...scopedDevicePasses];
    const localDeletedRefs = passApi?.getDeletedHistoryRefs?.(guestEmail) || [];
    const localCompanions = passApi?.getCompanions?.() || [];
    const localSavedBranches = passApi?.getSavedBranches?.() || [];
    const localCheckins = passApi?.getPreCheckinMap?.() || {};
    const localActivity = passApi?.getVaultActivity?.() || [];

    const merged = mergeVaultData(loadRes.vault, localProfile, localPasses, {
      guest,
      profileOverride,
      companionsOverride,
      savedBranchesOverride,
      deletedRefsOverride,
      localDeletedRefs,
      serverBookings,
      relayHistory,
      localCompanions,
      localSavedBranches,
      localCheckins,
      localActivity,
    });

    const deletedSet = new Set(merged.deletedRefs);
    if (merged.deletedRefs.length && passApi?.addDeletedHistoryRefs) {
      passApi.addDeletedHistoryRefs(guestEmail, merged.deletedRefs);
    }

    if (passApi?.saveGuestPrefill) {
      passApi.saveGuestPrefill({
        ...merged.profile,
        source: 'google_vault',
        updatedAt: merged.updatedAt,
      });
    }
    if (guestEmail && passApi?.replaceAccountHistory) {
      passApi.replaceAccountHistory(guestEmail, merged.passes);
    }
    if (passApi?.replaceDevicePasses && (merged.passes.length || scopedDevicePasses.length || deletedSet.size)) {
      // Keep device passes capped & up-to-date while preserving any passes from other local bookings
      const mergedByRef = new Map(merged.passes.map(p => [p.bookingRef, p]));
      const keptForeign = devicePassesRaw.filter(p => {
        const ref = String(p?.bookingRef || '').toUpperCase();
        if (!ref || deletedSet.has(ref) || mergedByRef.has(ref)) return false;
        const owner = String(p?.ownerEmail || p?.guestEmail || '').trim().toLowerCase();
        return !guestEmail || !owner || owner !== guestEmail;
      });
      passApi.replaceDevicePasses([...merged.passes, ...keptForeign]);
    }
    if (passApi?.saveCompanions) {
      passApi.saveCompanions(merged.companions);
    }
    if (passApi?.setSavedBranches) {
      passApi.setSavedBranches(merged.savedBranches);
    }
    if (passApi?.replacePreCheckinMap) {
      passApi.replacePreCheckinMap(merged.checkins);
    }
    if (passApi?.replaceVaultActivity && merged.activity.length) {
      passApi.replaceVaultActivity(merged.activity);
    }

    const needsPush = Boolean(
      forcePush ||
      profileOverride ||
      companionsOverride !== undefined ||
      savedBranchesOverride !== undefined ||
      deletedRefsOverride !== undefined ||
      !loadRes.exists ||
      vaultContentSignature(loadRes.vault) !== vaultContentSignature(merged)
    );

    let fileId = loadRes.fileId;
    let lastSyncedAt = new Date().toISOString();
    if (needsPush) {
      const saveRes = await saveVault(token, merged, loadRes.fileId, fetchImpl);
      if (!saveRes.ok) {
        setSyncMeta({ fileId, status: saveRes.reason });
        return { ok: false, status: saveRes.reason, reason: saveRes.reason, vault: merged, acknowledgedRelayRefs: [] };
      }
      fileId = saveRes.fileId || fileId;
      lastSyncedAt = saveRes.modifiedTime || lastSyncedAt;
    }

    const mergedRefs = new Set(merged.passes.map(p => p.bookingRef));
    const acknowledgedRelayRefs = (Array.isArray(relayHistory) ? relayHistory : [])
      .map(r => String(r?.bookingRef || '').trim().toUpperCase())
      .filter(ref => ref && (mergedRefs.has(ref) || deletedSet.has(ref)));

    setSyncMeta({
      fileId,
      lastSyncedAt,
      status: 'synced',
      email: guest?.email || merged.profile.email || '',
    });

    if (typeof globalScope.dispatchEvent === 'function' && typeof globalScope.CustomEvent === 'function') {
      globalScope.dispatchEvent(new globalScope.CustomEvent('ilongostan:vault-synced', {
        detail: { status: 'synced', lastSyncedAt, vault: merged, acknowledgedRelayRefs },
      }));
    }

    return { ok: true, status: 'synced', fileId, lastSyncedAt, vault: merged, acknowledgedRelayRefs };
  }

  async function syncLatestLocalChangesInBackground(guest = null, extras = {}) {
    const token = getAccessToken(guest?.email || '');
    if (!token) return { ok: false, skipped: true };
    try {
      return await syncWithGoogleAccount({
        accessToken: token,
        guest,
        deletedRefsOverride: extras?.deletedRefsOverride,
        serverBookings: extras?.serverBookings || [],
        relayHistory: extras?.relayHistory || [],
        forcePush: true,
      });
    } catch {
      return { ok: false, reason: 'network_error' };
    }
  }

  function exportVaultSnapshot(guest = null) {
    const passApi = globalScope.IlongostanPass;
    const guestEmail = String(guest?.email || '').trim().toLowerCase();
    const acctPasses = guestEmail && passApi?.getAccountHistory ? passApi.getAccountHistory(guestEmail) : [];
    const devPasses = (passApi?.getDevicePasses?.() || []).filter(p => {
      if (!guestEmail) return true;
      const owner = String(p?.ownerEmail || p?.guestEmail || '').trim().toLowerCase();
      return Boolean(owner && owner === guestEmail);
    });
    const localDeletedRefs = passApi?.getDeletedHistoryRefs?.(guestEmail) || [];
    return mergeVaultData(
      null,
      passApi?.getGuestPrefill?.() || null,
      [...acctPasses, ...devPasses],
      {
        guest,
        localDeletedRefs,
        localCompanions: passApi?.getCompanions?.() || [],
        localSavedBranches: passApi?.getSavedBranches?.() || [],
        localCheckins: passApi?.getPreCheckinMap?.() || {},
        localActivity: passApi?.getVaultActivity?.() || [],
      }
    );
  }

  globalScope.IlongostanGoogleVault = {
    SCOPE,
    VAULT_FILENAME,
    MAX_HISTORY_PASSES,
    MAX_DELETED_REFS,
    saveAccessToken,
    getAccessToken,
    clearAccessToken,
    getSyncMeta,
    normalizeProfile,
    normalizePassRecord,
    normalizeCompanions,
    normalizeSavedBranches,
    normalizeDeletedRefs,
    normalizePreCheckinRecord,
    mergeVaultData,
    loadVault,
    saveVault,
    acknowledgeRelayHistory,
    syncWithGoogleAccount,
    syncLatestLocalChangesInBackground,
    exportVaultSnapshot,
  };
})(typeof window !== 'undefined' ? window : globalThis);
