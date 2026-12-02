/* ========================================
   ILONGOSTAN LODGE — Google Drive appDataFolder Zero-DB-Strain Guest Vault
   Stores guest profile, preferences, and saved passes privately in the guest's
   own Google account (Drive appDataFolder) — zero user profile rows stored in D1.
   ======================================== */

(function (globalScope) {
  'use strict';

  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const VAULT_FILENAME = 'ilongostan-guest-vault.json';
  const TOKEN_STORAGE_KEY = 'ilongostan_gdrive_tok_v1';
  const VAULT_META_KEY = 'ilongostan_gdrive_meta_v1';
  const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
  const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';

  let memoryToken = null;
  let memoryMeta = null;

  function readSessionJson(key, fallback) {
    try {
      const raw = globalScope.sessionStorage?.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writeSessionJson(key, val) {
    try {
      if (val == null) {
        globalScope.sessionStorage?.removeItem(key);
      } else {
        globalScope.sessionStorage?.setItem(key, JSON.stringify(val));
      }
      return true;
    } catch {
      return false;
    }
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
    writeSessionJson(TOKEN_STORAGE_KEY, record);
    return true;
  }

  function getAccessToken() {
    const rec = readSessionJson(TOKEN_STORAGE_KEY, memoryToken);
    if (!rec || !rec.token) return '';
    if (!Number.isFinite(Number(rec.expiresAt)) || Number(rec.expiresAt) <= Date.now() + 5000) {
      clearAccessToken();
      return '';
    }
    return String(rec.token);
  }

  function clearAccessToken() {
    memoryToken = null;
    memoryMeta = null;
    writeSessionJson(TOKEN_STORAGE_KEY, null);
    writeSessionJson(VAULT_META_KEY, null);
  }

  function getSyncMeta() {
    return readSessionJson(VAULT_META_KEY, memoryMeta) || {
      fileId: null,
      lastSyncedAt: null,
      status: 'local',
      email: '',
    };
  }

  function setSyncMeta(patch) {
    const next = { ...getSyncMeta(), ...(patch || {}) };
    memoryMeta = next;
    writeSessionJson(VAULT_META_KEY, next);
    return next;
  }

  function clampBranch(val) {
    const v = String(val || '').trim().toLowerCase();
    return ['dodoma', 'mbeya', 'dar'].includes(v) ? v : '';
  }

  function clampEta(val) {
    const v = String(val || '').trim();
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '14:00';
  }

  function clampGuests(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return 2;
    return Math.max(1, Math.min(6, Math.round(n)));
  }

  function normalizeProfile(raw = {}) {
    return {
      name: String(raw?.name || '').trim().slice(0, 120),
      phone: String(raw?.phone || '').trim().slice(0, 40),
      email: String(raw?.email || '').trim().toLowerCase().slice(0, 160),
      preferredBranch: clampBranch(raw?.preferredBranch),
      defaultGuests: clampGuests(raw?.defaultGuests),
      defaultEta: clampEta(raw?.defaultEta),
      specialRequests: String(raw?.specialRequests || '').trim().slice(0, 400),
    };
  }

  function statusRank(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'cancelled') return 3;
    if (s === 'checked_in') return 2;
    return 1;
  }

  function normalizePassRecord(p) {
    if (!p || typeof p.bookingRef !== 'string' || !p.bookingRef.trim()) return null;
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
      roomTypeName: String(p.roomTypeName || ''),
      guestName: String(p.guestName || ''),
      guestPhone: String(p.guestPhone || ''),
      guestEmail: p.guestEmail ? String(p.guestEmail) : '',
      guestsCount: clampGuests(p.guestsCount || 2),
      checkInDate: String(p.checkInDate || ''),
      checkOutDate: String(p.checkOutDate || ''),
      nights: Math.max(1, Number(p.nights || 1) || 1),
      pricePerNightTzs: Number(p.pricePerNightTzs || 0),
      totalTzs: Number(p.totalTzs || 0),
      expectedArrivalTime: String(p.expectedArrivalTime || ''),
      specialRequests: String(p.specialRequests || ''),
      status: String(p.status || 'confirmed_unpaid'),
      createdAt: String(p.createdAt || ''),
      savedAt: String(p.savedAt || p.createdAt || new Date().toISOString()),
    };
  }

  function mergeVaultData(remoteVault, localProfile = null, localPasses = [], options = {}) {
    const guest = options.guest || null;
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
      defaultGuests: primary.defaultGuests || secondary.defaultGuests || 2,
      defaultEta: primary.defaultEta || secondary.defaultEta || '14:00',
      specialRequests: primary.specialRequests || secondary.specialRequests || '',
    });

    if (override) {
      mergedProfile = normalizeProfile({
        ...mergedProfile,
        ...override,
        email: override.email || mergedProfile.email || guest?.email || '',
      });
    }

    const byRef = new Map();
    const allPasses = [
      ...(Array.isArray(remoteVault?.passes) ? remoteVault.passes : []),
      ...(Array.isArray(localPasses) ? localPasses : []),
    ];

    for (const raw of allPasses) {
      const rec = normalizePassRecord(raw);
      if (!rec) continue;
      const existing = byRef.get(rec.bookingRef);
      if (!existing) {
        byRef.set(rec.bookingRef, rec);
        continue;
      }
      const existingRank = statusRank(existing.status);
      const nextRank = statusRank(rec.status);
      const existingTs = String(existing.savedAt || existing.createdAt || '');
      const nextTs = String(rec.savedAt || rec.createdAt || '');

      let winner = nextTs >= existingTs ? rec : existing;
      if (existingRank !== nextRank) {
        winner = nextRank > existingRank ? rec : existing;
      }
      byRef.set(rec.bookingRef, {
        ...(winner === rec ? existing : rec),
        ...winner,
        status: existingRank >= nextRank ? (nextRank > existingRank ? rec.status : existing.status) : rec.status,
      });
    }

    const mergedPasses = Array.from(byRef.values())
      .sort((a, b) => String(b.savedAt || b.createdAt || '').localeCompare(String(a.savedAt || a.createdAt || '')))
      .slice(0, 25);

    const nowIso = new Date().toISOString();
    return {
      version: 1,
      updatedAt: override ? nowIso : (remoteVault?.updatedAt || localProfile?.updatedAt || nowIso),
      profile: mergedProfile,
      passes: mergedPasses,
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
        version: 1,
        updatedAt: vaultData?.updatedAt || new Date().toISOString(),
        profile: normalizeProfile(vaultData?.profile || {}),
        passes: Array.isArray(vaultData?.passes) ? vaultData.passes.slice(0, 25) : [],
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
      passes: Array.isArray(v.passes) ? v.passes.map(normalizePassRecord).filter(Boolean) : [],
    });
  }

  async function syncWithGoogleAccount({ accessToken = '', guest = null, profileOverride = null, forcePush = false, fetchImpl = fetch } = {}) {
    const token = String(accessToken || getAccessToken()).trim();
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
    const localPasses = passApi?.getDevicePasses?.() || [];
    const merged = mergeVaultData(loadRes.vault, localProfile, localPasses, { guest, profileOverride });

    if (passApi?.saveGuestPrefill) {
      passApi.saveGuestPrefill({
        ...merged.profile,
        source: 'google_vault',
        updatedAt: merged.updatedAt,
      });
    }
    if (passApi?.replaceDevicePasses && merged.passes.length) {
      passApi.replaceDevicePasses(merged.passes);
    }

    const needsPush = Boolean(
      forcePush ||
      profileOverride ||
      !loadRes.exists ||
      vaultContentSignature(loadRes.vault) !== vaultContentSignature(merged)
    );

    let fileId = loadRes.fileId;
    let lastSyncedAt = new Date().toISOString();
    if (needsPush) {
      const saveRes = await saveVault(token, merged, loadRes.fileId, fetchImpl);
      if (!saveRes.ok) {
        setSyncMeta({ fileId, status: saveRes.reason });
        return { ok: false, status: saveRes.reason, reason: saveRes.reason, vault: merged };
      }
      fileId = saveRes.fileId || fileId;
      lastSyncedAt = saveRes.modifiedTime || lastSyncedAt;
    }

    setSyncMeta({
      fileId,
      lastSyncedAt,
      status: 'synced',
      email: guest?.email || merged.profile.email || '',
    });

    if (typeof globalScope.dispatchEvent === 'function' && typeof globalScope.CustomEvent === 'function') {
      globalScope.dispatchEvent(new globalScope.CustomEvent('ilongostan:vault-synced', {
        detail: { status: 'synced', lastSyncedAt, vault: merged },
      }));
    }

    return { ok: true, status: 'synced', fileId, lastSyncedAt, vault: merged };
  }

  async function syncLatestLocalChangesInBackground(guest = null) {
    const token = getAccessToken();
    if (!token) return { ok: false, skipped: true };
    try {
      return await syncWithGoogleAccount({ accessToken: token, guest, forcePush: true });
    } catch {
      return { ok: false, reason: 'network_error' };
    }
  }

  globalScope.IlongostanGoogleVault = {
    SCOPE,
    VAULT_FILENAME,
    saveAccessToken,
    getAccessToken,
    clearAccessToken,
    getSyncMeta,
    normalizeProfile,
    mergeVaultData,
    loadVault,
    saveVault,
    syncWithGoogleAccount,
    syncLatestLocalChangesInBackground,
  };
})(typeof window !== 'undefined' ? window : globalThis);
