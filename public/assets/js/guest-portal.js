/* ========================================
   ILONGOSTAN LODGE — Industry-Standard Guest Account Dashboard,
   Express Pre-Check-In, Digital Registration Card & Quick Book Hub
   ======================================== */

(function () {
  'use strict';

  const passApi = window.IlongostanPass;
  const vaultApi = window.IlongostanGoogleVault;
  const bookingApi = window.IlongostanBooking;
  const lifecycleApi = window.IlongostanLifecycle;
  if (!passApi || !bookingApi) return;

  const { esc, formatTzs, BRANCH_META } = passApi;
  const MEDIA_VER = 'hd2';
  const withMediaVer = src => (src && src.startsWith('/media/') && !src.includes('?') ? `${src}?v=${MEDIA_VER}` : src);
  const VALID_TABS = new Set(['overview', 'stays', 'passes', 'preferences', 'book']);
  const PORTAL_GOOGLE_REDIRECT_KEY = 'ilo_portal_google_redirect_pending';

  function todayIso() {
    return bookingApi.todayIso();
  }

  function addDaysIso(d, n) {
    return bookingApi.addDaysIso(d, n);
  }

  function daysBetween(startIso, endIso) {
    const a = Date.parse(`${startIso}T12:00:00Z`);
    const b = Date.parse(`${endIso}T12:00:00Z`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return Math.round((b - a) / 86_400_000);
  }

  const EAT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function formatEatStamp(iso) {
    const raw = String(iso || '').trim();
    if (!raw) return '';
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return raw;
    const eat = new Date(ms + 3 * 3600_000);
    const day = eat.getUTCDate();
    const mon = EAT_MONTHS[eat.getUTCMonth()] || '';
    const yr = eat.getUTCFullYear();
    const hh = String(eat.getUTCHours()).padStart(2, '0');
    const mm = String(eat.getUTCMinutes()).padStart(2, '0');
    return `${day} ${mon} ${yr}, ${hh}:${mm} EAT`;
  }

  function getLifecycle(b, nowMs = Date.now()) {
    if (b?.lifecycle && nowMs === undefined) return b.lifecycle;
    if (lifecycleApi?.computeBookingLifecycle) {
      return lifecycleApi.computeBookingLifecycle(b, nowMs);
    }
    const status = String(b?.status || 'confirmed_unpaid').toLowerCase();
    if (status === 'cancelled') {
      return { phase: 'cancelled', group: 'history', isTerminal: true, tone: 'cancelled', label: 'Cancelled', detail: '' };
    }
    if (status === 'checked_in') {
      return { phase: 'in_house', group: 'in_house', isTerminal: false, tone: 'active', label: 'Checked in', detail: '' };
    }
    if (status === 'checked_out' || String(b?.checkOutDate || '') < todayIso()) {
      return { phase: 'completed', group: 'history', isTerminal: true, tone: 'completed', label: 'Completed stay', detail: '' };
    }
    return { phase: 'upcoming', group: 'upcoming', isTerminal: false, tone: 'confirmed', label: 'Confirmed', detail: '' };
  }

  function classifyBooking(b) {
    const phase = getLifecycle(b).phase;
    if (phase === 'in_house') return 'active';
    if (phase === 'upcoming') return 'upcoming';
    if (phase === 'completed') return 'completed';
    if (phase === 'expired') return 'expired';
    if (phase === 'cancelled' || phase === 'removed') return 'cancelled';
    return 'upcoming';
  }

  function floorMatchesPref(floorStr, prefStr) {
    const f = String(floorStr || '').toLowerCase();
    const p = String(prefStr || '').toLowerCase();
    if (!f || !p) return false;
    if (p.includes('ground') && f.includes('ground')) return true;
    if (p.includes('upper') && (f.includes('first') || f.includes('1st') || f.includes('second') || f.includes('2nd'))) return true;
    return false;
  }

  function groupRoomsByFloor(rooms = []) {
    const map = new Map();
    for (const r of rooms) {
      const label = String(r?.floor || 'Main Floor').trim() || 'Main Floor';
      if (!map.has(label)) map.set(label, []);
      map.get(label).push(r);
    }
    return Array.from(map.entries());
  }

  function buildReceptionWhatsAppUrl(booking, topicText) {
    const meta = passApi.resolveBranchMeta(booking);
    const digits = String(booking?.hotelWhatsapp || meta.whatsapp || '').replace(/[^\d]/g, '');
    if (!digits) return '';
    const msg = `Hello ${booking?.hotelName || meta.name}, regarding booking ${booking?.bookingRef || ''} (Room ${booking?.roomName || ''}, ${booking?.checkInDate || ''}): ${topicText}`;
    return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
  }

  function sortUpcoming(list) {
    return [...list].sort((a, b) => String(a.checkInDate || '').localeCompare(String(b.checkInDate || '')));
  }

  function getTabFromHash() {
    const raw = String(window.location.hash || '').replace(/^#/, '').toLowerCase();
    if (VALID_TABS.has(raw)) return raw;
    return 'overview';
  }

  function setUrlTabHash(tab) {
    if (!VALID_TABS.has(tab)) return;
    try {
      if (window.location.hash !== `#${tab}`) {
        history.replaceState(null, '', `#${tab}`);
      }
    } catch {}
  }

  async function initGuestPortal() {
    const portalRoot = document.getElementById('guestPortalApp');
    if (!portalRoot) return;

    const heroSection = document.getElementById('portalHeroSection');
    const guestLayout = document.getElementById('portalSignedOutView');
    const deviceSection = document.getElementById('portalDevicePassesSection');
    const lookupForm = document.getElementById('portalLookupForm');
    const lookupResult = document.getElementById('portalLookupResult');
    const authBox = document.getElementById('portalAuthBox');
    const dashboardRoot = document.getElementById('portalDashboardView');
    const params = new URLSearchParams(window.location.search);
    const fbCfg = window.ILONGOSTAN_FIREBASE_GUEST_CONFIG;

    const state = {
      session: null,
      hotels: [],
      activeTab: getTabFromHash(),
      staysFilter: 'upcoming',
      historySubFilter: 'all',
      historySearch: '',
      quickBookData: null,
      quickBookBranch: '',
      quickBookCi: todayIso(),
      quickBookCo: addDaysIso(todayIso(), 1),
      quickBookGuests: 2,
      quickBookSelectedRoom: {},
      preferredRebookTier: '',
      lastLookupQuery: null,
      headerAlert: null,
      skipAutoDeviceSync: false,
      handledInitialRef: false,
    };

    if (params.get('ref')) {
      const refInput = document.getElementById('lookupRef');
      if (refInput) refInput.value = params.get('ref');
    }

    async function getFirebaseClient() {
      const { initializeApp, getApps } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js');
      const authMod = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js');
      const app = getApps().length ? getApps()[0] : initializeApp(fbCfg);
      const auth = authMod.getAuth(app);
      await authMod.setPersistence(auth, authMod.browserLocalPersistence);
      return { auth, authMod };
    }

    function buildGoogleProvider(authMod, loginHint = '', includeDriveScope = true) {
      const provider = new authMod.GoogleAuthProvider();
      if (includeDriveScope) {
        provider.addScope('https://www.googleapis.com/auth/drive.appdata');
      }
      const custom = { prompt: 'select_account' };
      if (loginHint) custom.login_hint = loginHint;
      provider.setCustomParameters(custom);
      return provider;
    }

    async function syncVaultAndAckRelay(accessToken, guest, serverBookings = [], relayHistory = []) {
      if (!accessToken || !vaultApi) return null;
      const syncRes = await vaultApi.syncWithGoogleAccount({
        accessToken,
        guest,
        serverBookings,
        relayHistory,
      });
      if (syncRes?.ok && syncRes.acknowledgedRelayRefs?.length) {
        const ackRes = await vaultApi.acknowledgeRelayHistory?.(syncRes.acknowledgedRelayRefs);
        if (ackRes?.ok && state.session?.history) {
          const acked = new Set(syncRes.acknowledgedRelayRefs);
          state.session.history = state.session.history.filter(
            h => !acked.has(String(h?.bookingRef || '').toUpperCase())
          );
        }
      }
      return syncRes;
    }

    async function completeFirebaseCredential(cred, authMod) {
      const idToken = await cred.user.getIdToken();
      const oauthCred = authMod.GoogleAuthProvider.credentialFromResult(cred);
      const accessToken = oauthCred?.accessToken || '';
      if (accessToken && vaultApi) {
        vaultApi.saveAccessToken(accessToken, cred.user.email || '');
      }
      const res = await fetch('/api/guest/auth/firebase', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Firebase sign-in failed');
      bookingApi.invalidateGuestSession?.();
      const guestEmail = String(data?.guest?.email || '').trim().toLowerCase();
      if (accessToken && vaultApi && guestEmail && guestEmail !== String(cred.user.email || '').trim().toLowerCase()) {
        vaultApi.saveAccessToken(accessToken, guestEmail);
      }
      if (data?.guest && passApi.saveGuestPrefill) {
        passApi.saveGuestPrefill({
          name: data.guest.displayName || undefined,
          email: data.guest.email || undefined,
        });
      }
      if (guestEmail && passApi.saveAccountHistoryItem) {
        for (const item of [...(data.bookings || []), ...(data.history || [])]) {
          if (item?.bookingRef) passApi.saveAccountHistoryItem(guestEmail, item);
        }
      }
      passApi.appendVaultActivity({
        kind: 'auth',
        title: 'Signed in with Google Account',
        detail: data?.guest?.email || 'Session active',
      });
      if (accessToken && vaultApi) {
        await syncVaultAndAckRelay(accessToken, data.guest, data.bookings || [], data.history || []);
      }
      return data;
    }

    async function loadHotelsSummary() {
      try {
        const res = await fetch('/api/hotels');
        const data = await res.json();
        if (res.ok && Array.isArray(data?.hotels)) {
          state.hotels = data.hotels;
        }
      } catch {}
    }

    function syncServerBookingsToDevice(serverBookings = [], relayHistory = [], guestEmail = '') {
      if (state.skipAutoDeviceSync) return;
      const cleanEmail = String(guestEmail || '').trim().toLowerCase();
      const deletedSet = new Set(passApi.getDeletedHistoryRefs ? passApi.getDeletedHistoryRefs(cleanEmail) : []);
      for (const b of Array.isArray(serverBookings) ? serverBookings : []) {
        if (!b?.bookingRef) continue;
        const ref = String(b.bookingRef).toUpperCase();
        if (deletedSet.has(ref) && getLifecycle(b).isTerminal) continue;
        const tagged = cleanEmail ? { ...b, ownerEmail: cleanEmail } : b;
        passApi.saveDevicePass(tagged);
        if (cleanEmail) passApi.saveAccountHistoryItem?.(cleanEmail, tagged);
      }
      if (cleanEmail) {
        for (const h of Array.isArray(relayHistory) ? relayHistory : []) {
          if (!h?.bookingRef) continue;
          const ref = String(h.bookingRef).toUpperCase();
          if (deletedSet.has(ref) && getLifecycle(h).isTerminal) continue;
          passApi.saveAccountHistoryItem?.(cleanEmail, { ...h, ownerEmail: cleanEmail });
        }
      }
    }

    function getMergedBookings(serverBookings = [], relayHistory = [], guestEmail = '') {
      const byRef = new Map();
      const cleanEmail = String(guestEmail || '').trim().toLowerCase();
      const deletedSet = new Set(passApi.getDeletedHistoryRefs ? passApi.getDeletedHistoryRefs(cleanEmail) : []);
      const accountHist = cleanEmail && passApi.getAccountHistory ? passApi.getAccountHistory(cleanEmail) : [];
      const matchingDevice = cleanEmail
        ? (passApi.getDevicePasses() || []).filter(p => {
            const owner = String(p?.ownerEmail || p?.guestEmail || '').trim().toLowerCase();
            return owner && owner === cleanEmail;
          })
        : [];
      const sources = [
        ...(Array.isArray(serverBookings) ? serverBookings : []),
        ...(Array.isArray(relayHistory) ? relayHistory : []),
        ...accountHist,
        ...matchingDevice,
      ];
      for (const item of sources) {
        if (!item?.bookingRef) continue;
        const ref = String(item.bookingRef).toUpperCase();
        const prev = byRef.get(ref);
        const merged = prev
          ? (lifecycleApi?.mergeBookingRecords ? lifecycleApi.mergeBookingRecords(prev, item) : { ...prev, ...item })
          : { ...item };
        byRef.set(ref, merged);
      }
      const nowMs = Date.now();
      return Array.from(byRef.values())
        .map(b => ({ ...b, lifecycle: getLifecycle(b, nowMs) }))
        .filter(b => {
          const ref = String(b.bookingRef || '').toUpperCase();
          return !(deletedSet.has(ref) && b.lifecycle?.isTerminal);
        })
        .sort((a, b) => String(b.createdAt || b.savedAt || '').localeCompare(String(a.createdAt || a.savedAt || '')));
    }

    async function deletePastBookingRecords(refs, contactHint = '') {
      const cleanRefs = [...new Set((Array.isArray(refs) ? refs : [refs])
        .map(r => String(r || '').trim().toUpperCase())
        .filter(Boolean))];
      if (!cleanRefs.length) return { ok: true, deletedRefs: [] };

      const guestEmail = String(state.session?.guest?.email || '').trim().toLowerCase();
      const prefill = passApi.getGuestPrefill?.() || null;
      const contact = String(contactHint || state.session?.guest?.phone || guestEmail || prefill?.phone || prefill?.email || '').trim();

      try {
        const payload = cleanRefs.length === 1
          ? { bookingRef: cleanRefs[0], bookingRefs: cleanRefs, contact }
          : { bookingRefs: cleanRefs, contact };
        const res = await fetch('/api/guest/history/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 || data?.code === 'BOOKING_STILL_ACTIVE') {
          return {
            ok: false,
            aborted: true,
            status: res.status,
            code: data?.code || 'BOOKING_STILL_ACTIVE',
            error: data?.error || 'Active or upcoming stays cannot be deleted. Cancel first or wait until after check-out.',
          };
        }
      } catch {}

      const refSet = new Set(cleanRefs);
      passApi.removeAccountHistoryItems?.(guestEmail, cleanRefs);
      for (const r of cleanRefs) {
        passApi.removeDevicePass?.(r);
        passApi.removePreCheckin?.(r);
      }
      const deletedList = passApi.addDeletedHistoryRefs
        ? passApi.addDeletedHistoryRefs(guestEmail, cleanRefs)
        : cleanRefs;

      if (state.session) {
        if (Array.isArray(state.session.bookings)) {
          state.session.bookings = state.session.bookings.filter(b => !refSet.has(String(b?.bookingRef || '').toUpperCase()));
        }
        if (Array.isArray(state.session.history)) {
          state.session.history = state.session.history.filter(b => !refSet.has(String(b?.bookingRef || '').toUpperCase()));
        }
      }
      bookingApi.invalidateGuestSession?.();
      vaultApi?.syncLatestLocalChangesInBackground?.(state.session?.guest || null, {
        deletedRefsOverride: deletedList,
      });

      if (state.session?.authenticated) {
        renderDashboard();
      } else {
        renderSignedOutDevicePasses();
      }
      bookingApi.initNavbarGuestPill?.();
      return { ok: true, deletedRefs: cleanRefs };
    }

    function renderCompactBookingCard(b, contactHint = '', opts = {}) {
      const lc = getLifecycle(b);
      const toneColors = {
        active: '#93c5fd',
        confirmed: '#6ee7b7',
        completed: '#6ee7b7',
        expired: '#fbbf24',
        cancelled: '#fda4af',
      };
      const badgeColor = toneColors[lc.tone] || '#6ee7b7';
      const canModify = lc.phase === 'upcoming' && !lc.isTerminal;
      const isCompleted = lc.phase === 'completed' || String(b.status || '').toLowerCase() === 'checked_out';
      const pre = passApi.getPreCheckin(b.bookingRef);
      const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || passApi.safeSignatureUrl?.(pre?.signatureDataUrl))));
      const isServerLive = opts.isServerLive !== false;
      const contactVal = contactHint || b.guestPhone || b.guestEmail || '';
      const cardStamps = [
        b.checkedInAt ? `Checked in: <strong>${esc(formatEatStamp(b.checkedInAt))}</strong>` : '',
        b.checkedOutAt ? `Checked out: <strong>${esc(formatEatStamp(b.checkedOutAt))}</strong>` : '',
      ].filter(Boolean).join(' &bull; ');

      return `
        <div class="booking-history-card" data-ref="${esc(b.bookingRef)}">
          <div style="flex:1;min-width:250px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
              <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${esc(b.bookingRef)}</strong>
              <span class="ilo-status-pill ${esc(lc.tone)}" style="color:${badgeColor};border-color:${badgeColor};">
                ${esc(lc.label)}
              </span>
              ${isPreChecked && lc.phase === 'upcoming' ? `<span class="ilo-status-pill ready">✓ Pre-Checked In</span>` : ''}
              ${opts.deviceSaved ? `<span class="ilo-status-pill muted">Saved on Device</span>` : ''}
            </div>
            <div style="font-size:1.05rem;font-weight:600;">${esc(b.hotelName)} — Room ${esc(b.roomName)}${b.roomFloor ? ` <small style="color:var(--white-muted);font-weight:400;">(${esc(b.roomFloor)})</small>` : ''}</div>
            <div style="font-size:0.86rem;color:var(--white-muted);margin-top:4px;">
              ${esc(b.checkInDate)} &rarr; ${esc(b.checkOutDate)} (${b.nights} night${b.nights > 1 ? 's' : ''}) &bull; <strong>${formatTzs(b.totalTzs)}</strong>
            </div>
            <div style="font-size:0.8rem;color:var(--white-muted);margin-top:3px;">
              Guest: ${esc(b.guestName || 'Guest')}${b.guestPhone ? ` (${esc(b.guestPhone)})` : ''} ${b.expectedArrivalTime ? `&bull; ETA: <strong>${esc(b.expectedArrivalTime)}</strong>` : ''}
            </div>
            ${cardStamps ? `<div style="font-size:0.78rem;color:var(--gold-light);margin-top:4px;">${cardStamps}</div>` : ''}
            ${lc.detail ? `<div style="font-size:0.78rem;color:var(--white-muted);margin-top:5px;">${esc(lc.detail)}${b.cancelNote ? ` — <em>"${esc(b.cancelNote)}"</em>` : ''}</div>` : ''}
            ${canModify ? `
              <div class="portal-eta-row">
                <span style="font-size:0.74rem;color:var(--white-muted);">Update Arrival Time:</span>
                <input type="time" aria-label="Expected arrival time" data-eta-input="${esc(b.bookingRef)}" value="${esc(b.expectedArrivalTime || '13:00')}" />
                <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.74rem;" data-eta-save="${esc(b.bookingRef)}" data-contact="${esc(contactVal)}">Save ETA</button>
              </div>
            ` : ''}
            <div data-card-feedback="${esc(b.bookingRef)}"></div>
          </div>
          <div class="portal-card-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-open-pass="${esc(b.bookingRef)}">QR Pass</button>
            ${isServerLive
              ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.55);color:var(--gold-light);" data-pdf-ref="${esc(b.bookingRef)}">Download Booking</button>`
              : `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.55);color:var(--gold-light);" data-print-folio-ref="${esc(b.bookingRef)}">Print / Save Receipt</button>`}
            ${isCompleted ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.55);color:var(--gold-light);" data-invoice-pdf-ref="${esc(b.bookingRef)}">Master Invoice PDF</button>` : ''}
            <button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-share-ref="${esc(b.bookingRef)}">Share</button>
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.55);color:var(--gold-light);" data-precheckin-ref="${esc(b.bookingRef)}">${isPreChecked ? 'Edit Pre-Check-In' : 'Express Check-In'}</button>` : ''}
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-cancel-ref="${esc(b.bookingRef)}" data-contact="${esc(contactVal)}">Cancel</button>` : ''}
            ${opts.deviceSaved ? `<button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.74rem;opacity:0.75;" data-forget-ref="${esc(b.bookingRef)}" title="Remove from this browser only">Forget</button>` : ''}
            ${lc.isTerminal ? `<button type="button" class="btn btn-outline btn-history-delete" style="padding:9px 12px;font-size:0.74rem;" data-delete-history-ref="${esc(b.bookingRef)}" data-contact="${esc(contactVal)}">Delete Record</button>` : ''}
          </div>
        </div>
      `;
    }

    function wireCardActions(container, bookingsList, onDone) {
      if (!container) return;
      const byRef = new Map((bookingsList || []).map(b => [String(b.bookingRef).toUpperCase(), b]));

      function showCardFeedback(ref, msg, isError = true) {
        const card = container.querySelector(`[data-ref="${CSS.escape(ref)}"]`);
        const slot = card?.querySelector(`[data-card-feedback="${CSS.escape(ref)}"]`);
        if (slot) {
          slot.innerHTML = `<div class="ilo-alert ${isError ? 'error' : 'success'}" style="margin-top:10px;">${esc(msg)}</div>`;
        }
      }

      container.querySelectorAll('[data-open-pass]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.openPass || '').toUpperCase());
          if (!b) return;
          const isAuth = Boolean(state.session?.authenticated);
          const isServerLive = isAuth
            ? Boolean(state.session?.bookings?.some(sb => String(sb.bookingRef || '').toUpperCase() === String(b.bookingRef || '').toUpperCase()))
            : true;
          bookingApi.openSavedPassModal(b, { hideHubCta: isAuth, isServerLive });
        });
      });

      container.querySelectorAll('[data-share-ref]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const b = byRef.get(String(btn.dataset.shareRef || '').toUpperCase());
          if (!b || !passApi.shareBookingSummary) return;
          const res = await passApi.shareBookingSummary(b);
          if (res === 'copied') {
            btn.textContent = '✓ Copied';
            setTimeout(() => { btn.textContent = 'Share'; }, 1600);
          } else if (res === 'shared') {
            btn.textContent = '✓ Shared';
            setTimeout(() => { btn.textContent = 'Share'; }, 1600);
          }
        });
      });

      container.querySelectorAll('[data-precheckin-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.precheckinRef || '').toUpperCase());
          if (b) openExpressCheckinModal(b, updated => onDone(updated));
        });
      });

      container.querySelectorAll('[data-rebook-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.rebookRef || '').toUpperCase());
          if (b) launchRebookForStay(b);
        });
      });

      container.querySelectorAll('[data-modify-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.modifyRef || '').toUpperCase());
          if (b) launchSafeModifyForStay(b);
        });
      });

      container.querySelectorAll('[data-print-folio-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const ref = String(btn.dataset.printFolioRef || '').toUpperCase();
          const b = byRef.get(ref);
          if (!b || !passApi.printFolioAndRegistrationCard) return;
          const pre = passApi.getPreCheckin(ref);
          const prof = passApi.getGuestPrefill();
          passApi.printFolioAndRegistrationCard(b, pre, prof);
        });
      });

      container.querySelectorAll('[data-pdf-ref]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const ref = String(btn.dataset.pdfRef || '').toUpperCase();
          const b = byRef.get(ref);
          if (!b || !passApi.downloadBookingPdf) return;
          const orig = btn.textContent;
          btn.disabled = true;
          btn.textContent = 'Downloading...';
          const res = await passApi.downloadBookingPdf(b);
          btn.disabled = false;
          if (res.ok) {
            btn.textContent = '✓ Downloaded';
            showCardFeedback(ref, `Saved ${res.filename} to your device.`, false);
            setTimeout(() => { if (btn.isConnected) btn.textContent = orig; }, 2200);
          } else {
            btn.textContent = orig;
          }
        });
      });

      container.querySelectorAll('[data-invoice-pdf-ref]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const ref = String(btn.dataset.invoicePdfRef || '').toUpperCase();
          const b = byRef.get(ref);
          if (!b || !passApi.downloadMasterInvoicePdf) return;
          const orig = btn.textContent;
          btn.disabled = true;
          btn.textContent = 'Generating Invoice...';
          const res = await passApi.downloadMasterInvoicePdf(b);
          btn.disabled = false;
          if (res?.ok) {
            btn.textContent = '✓ Downloaded';
            showCardFeedback(
              ref,
              res.printedFallback
                ? 'Opened printable folio & registration card.'
                : `Saved ${res.filename} to your device.`,
              false
            );
            setTimeout(() => { if (btn.isConnected) btn.textContent = orig; }, 2200);
          } else {
            btn.textContent = orig;
            if (res?.error) showCardFeedback(ref, res.error, true);
          }
        });
      });

      container.querySelectorAll('[data-copy-ref]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const ref = btn.dataset.copyRef || '';
          try {
            await navigator.clipboard.writeText(ref);
            btn.textContent = '✓ Copied';
            setTimeout(() => { btn.textContent = 'Copy Ref'; }, 1600);
          } catch {
            btn.textContent = ref;
          }
        });
      });

      container.querySelectorAll('[data-eta-save]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const ref = btn.dataset.etaSave;
          const b = byRef.get(String(ref || '').toUpperCase());
          const contact = btn.dataset.contact || b?.guestPhone || b?.guestEmail || '';
          const input = container.querySelector(`[data-eta-input="${CSS.escape(ref)}"]`);
          const expectedArrivalTime = input?.value || '13:00';
          btn.disabled = true;
          btn.textContent = 'Saving...';
          try {
            const res = await fetch(`/api/bookings/${encodeURIComponent(ref)}/arrival`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contact, expectedArrivalTime }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Could not update ETA');
            passApi.updateDevicePass(ref, { expectedArrivalTime });
            const existingPre = passApi.getPreCheckin(ref);
            if (existingPre) passApi.savePreCheckin(ref, { eta: expectedArrivalTime });
            passApi.appendVaultActivity({
              kind: 'eta',
              bookingRef: ref,
              title: `Updated arrival ETA to ${expectedArrivalTime}`,
              detail: `${b?.hotelName || 'Lodge'} · Room ${b?.roomName || ''}`,
            });
            vaultApi?.syncLatestLocalChangesInBackground?.(state.session?.guest || null);
            btn.textContent = '✓ ETA Saved';
            setTimeout(() => onDone({ ...b, expectedArrivalTime }), 400);
          } catch (err) {
            showCardFeedback(ref, err.message, true);
            btn.disabled = false;
            btn.textContent = 'Save ETA';
          }
        });
      });

      container.querySelectorAll('[data-cancel-ref]').forEach(btn => {
        let resetTimer = null;
        btn.addEventListener('click', async () => {
          const ref = btn.dataset.cancelRef;
          if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.classList.add('btn-danger-confirm');
            btn.textContent = 'Confirm Cancel?';
            clearTimeout(resetTimer);
            resetTimer = setTimeout(() => {
              if (btn.isConnected && btn.dataset.armed === '1') {
                btn.dataset.armed = '';
                btn.classList.remove('btn-danger-confirm');
                btn.textContent = 'Cancel';
              }
            }, 5000);
            return;
          }

          clearTimeout(resetTimer);
          const b = byRef.get(String(ref || '').toUpperCase());
          const contact = btn.dataset.contact || b?.guestPhone || b?.guestEmail || '';
          btn.disabled = true;
          btn.textContent = 'Cancelling...';
          try {
            const res = await fetch(`/api/bookings/${encodeURIComponent(ref)}/cancel`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contact, reason: 'Guest requested cancellation in Account Dashboard' }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Cancellation failed');
            const cancelPatch = {
              status: 'cancelled',
              cancelSource: 'guest_online',
              cancelledAt: data?.cancelledAt || new Date().toISOString(),
            };
            passApi.updateDevicePass(ref, cancelPatch);
            const ownerEmail = String(state.session?.guest?.email || b?.guestEmail || '').trim().toLowerCase();
            if (ownerEmail) {
              passApi.saveAccountHistoryItem?.(ownerEmail, { ...b, ...cancelPatch });
            }
            passApi.appendVaultActivity({
              kind: 'cancel',
              bookingRef: ref,
              title: `Cancelled reservation ${ref}`,
              detail: `${b?.hotelName || 'Lodge'} · Room ${b?.roomName || ''}`,
            });
            vaultApi?.syncLatestLocalChangesInBackground?.(state.session?.guest || null);
            await onDone({ ...b, ...cancelPatch });
          } catch (err) {
            showCardFeedback(ref, err.message, true);
            btn.disabled = false;
            btn.dataset.armed = '';
            btn.classList.remove('btn-danger-confirm');
            btn.textContent = 'Cancel';
          }
        });
      });

      container.querySelectorAll('[data-forget-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          passApi.removeDevicePass(btn.dataset.forgetRef);
          renderSignedOutDevicePasses();
          bookingApi.initNavbarGuestPill?.();
        });
      });

      container.querySelectorAll('[data-delete-history-ref]').forEach(btn => {
        let resetTimer = null;
        btn.addEventListener('click', async () => {
          const ref = String(btn.dataset.deleteHistoryRef || '').trim().toUpperCase();
          if (!ref) return;
          if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.classList.add('btn-danger-confirm');
            btn.textContent = 'Confirm Delete?';
            clearTimeout(resetTimer);
            resetTimer = setTimeout(() => {
              if (btn.isConnected && btn.dataset.armed === '1') {
                btn.dataset.armed = '';
                btn.classList.remove('btn-danger-confirm');
                btn.textContent = 'Delete Record';
              }
            }, 5000);
            return;
          }

          clearTimeout(resetTimer);
          const b = byRef.get(ref);
          const contact = btn.dataset.contact || b?.guestPhone || b?.guestEmail || '';
          btn.disabled = true;
          btn.textContent = 'Deleting...';
          const res = await deletePastBookingRecords([ref], contact);
          if (!res?.ok) {
            showCardFeedback(ref, res?.error || 'Could not delete booking record.', true);
            btn.disabled = false;
            btn.dataset.armed = '';
            btn.classList.remove('btn-danger-confirm');
            btn.textContent = 'Delete Record';
            return;
          }
          if (container === lookupResult) {
            if (state.lastLookupQuery && String(state.lastLookupQuery.ref || '').trim().toUpperCase() === ref) {
              state.lastLookupQuery = null;
            }
            lookupResult.innerHTML = `<div class="ilo-alert success" style="margin-top:14px;">Booking record ${esc(ref)} deleted.</div>`;
          }
        });
      });
    }

    /* ========================================
       3-STEP EXPRESS PRE-CHECK-IN & REGISTRATION CARD MODAL
       ======================================== */
    function openExpressCheckinModal(booking, onSaved) {
      const backdrop = bookingApi.ensureBookingModal();
      const bodyEl = document.getElementById('iloModalBody');
      const titleEl = document.getElementById('iloModalTitle');
      const badgeEl = document.getElementById('iloModalBadge');

      const prof = passApi.getGuestPrefill() || {};
      const existingPre = passApi.getPreCheckin(booking.bookingRef) || {};
      const savedCompanions = passApi.getCompanions();

      let currentStep = 1;
      let sigAbort = null;
      const draft = {
        eta: existingPre.eta || booking.expectedArrivalTime || prof.defaultEta || '13:00',
        arrivalMode: existingPre.arrivalMode || (booking.hotelSlug === 'dar' ? 'Flight / JNIA Airport Transfer' : 'Private Vehicle'),
        flightOrTransit: existingPre.flightOrTransit || '',
        parkingNeeded: existingPre.parkingNeeded ?? Boolean(prof.vehiclePlate),
        vehiclePlate: existingPre.vehiclePlate || prof.vehiclePlate || '',
        nationality: existingPre.nationality || prof.nationality || 'Tanzanian',
        idType: existingPre.idType || prof.idType || 'National ID (NIDA)',
        idNumber: existingPre.idNumber || prof.idNumber || '',
        companions: Array.isArray(existingPre.companions) ? [...existingPre.companions] : [],
        roomPrefs: existingPre.roomPrefs || passApi.composePreferenceNotes(prof),
        housekeepingPref: existingPre.housekeepingPref || prof.housekeepingPref || '',
        checkinTimingPref: existingPre.checkinTimingPref || prof.checkinTimingPref || '',
        specialRequests: existingPre.specialRequests || booking.specialRequests || '',
        houseRulesAccepted: Boolean(existingPre.houseRulesAccepted),
        signatureText: existingPre.signatureText || '',
        signatureDataUrl: existingPre.signatureDataUrl || '',
        guestsCount: Math.min(4, Math.max(1, Number(booking.guestsCount || 1))),
      };

      badgeEl.textContent = `${booking.hotelName} • EXPRESS PRE-CHECK-IN`;
      titleEl.textContent = `Check-In Prep — Room ${booking.roomName} (${booking.bookingRef})`;

      function mergeCompanionList(names) {
        const known = new Map();
        [...savedCompanions, ...draft.companions].forEach(c => {
          const key = String(c?.name || '').trim().toLowerCase();
          if (key) known.set(key, c);
        });
        return names.map(name => {
          const prev = known.get(name.toLowerCase());
          return prev ? { ...prev, name } : { name };
        });
      }

      function renderWizard() {
        if (sigAbort) {
          sigAbort.abort();
          sigAbort = null;
        }
        const compNamesSet = new Set(draft.companions.map(c => String(c.name || '').toLowerCase()));
        bodyEl.innerHTML = `
          <div class="precheckin-stepper">
            <button type="button" class="precheckin-step-pill ${currentStep === 1 ? 'active' : (currentStep > 1 ? 'done' : '')}" data-goto-step="1">1. Arrival &amp; Parking</button>
            <button type="button" class="precheckin-step-pill ${currentStep === 2 ? 'active' : (currentStep > 2 ? 'done' : '')}" data-goto-step="2">2. ID &amp; Co-Travelers</button>
            <button type="button" class="precheckin-step-pill ${currentStep === 3 ? 'active' : ''}" data-goto-step="3">3. Room &amp; Registration Sign-Off</button>
          </div>

          <div class="ilo-summary-box" style="margin-bottom:14px;">
            <div><span class="ilo-meta-k">STAY DATES</span><strong>${esc(booking.checkInDate)} &rarr; ${esc(booking.checkOutDate)}</strong></div>
            <div><span class="ilo-meta-k">ROOM &amp; FLOOR</span><strong>Room ${esc(booking.roomName)}</strong>${booking.roomFloor ? ` (${esc(booking.roomFloor)})` : ''}</div>
          </div>

          <div id="precheckinStepBody">
            ${currentStep === 1 ? `
              <div class="ilo-form-grid">
                <div class="ilo-form-group">
                  <label for="pcEta">Expected Arrival Time *</label>
                  <input id="pcEta" type="time" value="${esc(draft.eta)}" />
                  <div class="ilo-chip-presets" style="margin-top:6px;">
                    ${['13:00', '16:00', '20:00', '23:00'].map(t => `<button type="button" class="ilo-mini-chip ${draft.eta === t ? 'active' : ''}" data-eta-preset="${t}">${t}</button>`).join('')}
                  </div>
                </div>
                <div class="ilo-form-group">
                  <label for="pcArrivalMode">Arrival Method</label>
                  <select id="pcArrivalMode">
                    ${['Private Vehicle', 'Flight / JNIA Airport Transfer', 'SGR Train / Dodoma', 'Bus / Regional Coach', 'Taxi / Ride-Hailing'].map(m =>
                      `<option value="${esc(m)}" ${draft.arrivalMode === m ? 'selected' : ''}>${esc(m)}</option>`
                    ).join('')}
                  </select>
                </div>
                <div class="ilo-form-group full">
                  <label for="pcTransit">Flight Number / Arrival Note (Optional)</label>
                  <input id="pcTransit" type="text" maxlength="120" value="${esc(draft.flightOrTransit)}" placeholder="e.g. PW420 landing 21:30 or arriving from Arusha" />
                </div>
                <div class="ilo-form-group">
                  <label for="pcTimingPref">Check-In Timing Request</label>
                  <select id="pcTimingPref">
                    ${['', 'Standard Check-In (13:00 EAT)', 'Early Check-In Requested (Subject to Room Ready)', 'Late Evening Arrival (20:00+ EAT)', 'Late Check-Out Requested (If Available)'].map(v =>
                      `<option value="${esc(v)}" ${draft.checkinTimingPref === v ? 'selected' : ''}>${esc(v || 'Standard Arrival Window')}</option>`
                    ).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="pcHousekeepingPref">Housekeeping Cadence</label>
                  <select id="pcHousekeepingPref">
                    ${['', 'Daily Refresh (Morning)', 'Daily Refresh (Afternoon)', 'Privacy / DND Unless Requested'].map(v =>
                      `<option value="${esc(v)}" ${draft.housekeepingPref === v ? 'selected' : ''}>${esc(v || 'Standard Daily Housekeeping')}</option>`
                    ).join('')}
                  </select>
                </div>
                <div class="ilo-form-group full">
                  <label class="ilo-check-row">
                    <input id="pcParkingNeeded" type="checkbox" ${draft.parkingNeeded ? 'checked' : ''} />
                    <span>Reserve Guarded Lodge Parking Space (Complimentary)</span>
                  </label>
                </div>
                <div class="ilo-form-group full" id="pcVehicleGroup" style="${draft.parkingNeeded ? '' : 'display:none;'}">
                  <label for="pcVehiclePlate">Vehicle Plate / Model (Speeds Gate Entry)</label>
                  <input id="pcVehiclePlate" type="text" maxlength="24" value="${esc(draft.vehiclePlate)}" placeholder="e.g. T 412 DKL · White Prado" />
                </div>
              </div>
              <div class="precheckin-nav">
                <span></span>
                <button type="button" class="btn btn-primary" id="pcNext1">Continue to ID &amp; Co-Travelers &rarr;</button>
              </div>
            ` : ''}

            ${currentStep === 2 ? `
              <div class="ilo-vault-autofill-note">
                🔒 Privacy First: ID / Passport details stay privately in your Google account &amp; this device — never stored on our servers.
              </div>
              <div class="ilo-form-grid">
                <div class="ilo-form-group">
                  <label for="pcNationality">Nationality / Citizenship</label>
                  <input id="pcNationality" type="text" maxlength="80" value="${esc(draft.nationality)}" placeholder="e.g. Tanzanian" />
                </div>
                <div class="ilo-form-group">
                  <label for="pcGuestsCount">Total Guests Checking In</label>
                  <select id="pcGuestsCount">
                    ${[1, 2, 3, 4].map(n => `<option value="${n}" ${draft.guestsCount === n ? 'selected' : ''}>${n} Guest${n > 1 ? 's' : ''}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="pcIdType">ID Document Type</label>
                  <select id="pcIdType">
                    ${['National ID (NIDA)', 'Passport', "Driver's License", 'East African ID', 'Resident Permit'].map(t =>
                      `<option value="${esc(t)}" ${draft.idType === t ? 'selected' : ''}>${esc(t)}</option>`
                    ).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="pcIdNumber">ID / Passport Number (Fast-Fill Card)</label>
                  <input id="pcIdNumber" type="text" maxlength="60" value="${esc(draft.idNumber)}" placeholder="Pre-fills Digital Registration Card" />
                </div>
                <div class="ilo-form-group full">
                  <label for="pcCompanionsInput">Co-Travelers / Accompanying Guests (Up to 8 Names)</label>
                  ${savedCompanions.length ? `
                    <div class="ilo-chip-presets" style="margin-bottom:8px;">
                      ${savedCompanions.map(c => {
                        const active = compNamesSet.has(c.name.toLowerCase());
                        return `<button type="button" class="ilo-mini-chip ${active ? 'active' : ''}" data-toggle-companion="${esc(c.name)}">${active ? '✓ ' : '+ '}${esc(c.name)}</button>`;
                      }).join('')}
                    </div>
                  ` : ''}
                  <input id="pcCompanionsInput" type="text" maxlength="200" value="${esc(draft.companions.map(c => c.name).join(', '))}" placeholder="Comma-separated names (e.g. Juma Hassan, Sarah Musa)" />
                  <small id="pcCompanionsWarn" style="display:none;color:#fbbf24;font-size:0.74rem;margin-top:4px;">Maximum 8 companions saved per check-in record; extras were omitted.</small>
                </div>
              </div>
              <div class="precheckin-nav">
                <button type="button" class="btn btn-outline" id="pcBack2">&larr; Back</button>
                <button type="button" class="btn btn-primary" id="pcNext2">Continue to Registration Sign-Off &rarr;</button>
              </div>
            ` : ''}

            ${currentStep === 3 ? `
              <div class="ilo-form-grid">
                <div class="ilo-form-group full">
                  <label for="pcSpecialReq">Room Preferences &amp; Reception Notes (Kept Locally / Shared on Request)</label>
                  <textarea id="pcSpecialReq" rows="2" maxlength="380" placeholder="Extra pillows, pre-cool AC, quiet floor...">${esc(draft.specialRequests || draft.roomPrefs)}</textarea>
                </div>
              </div>

              <div class="drc-card">
                <div class="drc-title">DIGITAL REGISTRATION CARD &amp; HOUSE POLICY</div>
                <ul>
                  <li><strong>Check-In / Check-Out:</strong> Standard check-in begins from 13:00 EAT; check-out is by 10:00 EAT. Late-night / early-morning check-in before 06:00 EAT stays part of that hotel business day (check-out still 10:00 EAT).</li>
                  <li><strong>Settlement:</strong> TZS 0 paid online. Total <strong>${formatTzs(booking.totalTzs)}</strong> due at reception prior to room entry (Cash, M-Pesa, Yas Mixx, or Airtel Money).</li>
                  <li><strong>House Standard:</strong> Smoke-free interior suites; ID matching primary guest name verified quickly on key handoff.</li>
                </ul>
                <label class="ilo-check-row" style="margin-top:8px;">
                  <input id="pcRulesAccept" type="checkbox" ${draft.houseRulesAccepted ? 'checked' : ''} />
                  <span>I confirm my arrival details and accept Ilongostan Lodge House Policies. *</span>
                </label>
              </div>

              <div class="ilo-form-grid" style="margin-top:12px;">
                <div class="ilo-form-group full">
                  <label for="pcSigText">Typed Legal Signature *</label>
                  <input id="pcSigText" type="text" maxlength="120" value="${esc(draft.signatureText)}" placeholder="Type your full name (${esc(booking.guestName || prof.name || 'Full Name')}) to sign" />
                </div>
                <div class="ilo-form-group full">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <label for="pcSigCanvas" style="margin:0;">Optional Touch / Mouse Signature Pad</label>
                    <button type="button" id="pcClearSig" class="ilo-copy-btn">Clear Pad</button>
                  </div>
                  <canvas id="pcSigCanvas" width="520" height="100" class="drc-sig-canvas" role="img" aria-label="Touch or mouse signature pad"></canvas>
                </div>
              </div>

              <div id="precheckinFeedback"></div>
              <div class="precheckin-nav">
                <button type="button" class="btn btn-outline" id="pcBack3">&larr; Back</button>
                <button type="button" class="btn btn-primary" id="pcSubmitBtn">Complete Express Pre-Check-In ✓</button>
              </div>
            ` : ''}
          </div>
        `;

        function collectStepInputs() {
          if (currentStep === 1) {
            draft.eta = document.getElementById('pcEta')?.value || draft.eta;
            draft.arrivalMode = document.getElementById('pcArrivalMode')?.value || draft.arrivalMode;
            draft.flightOrTransit = document.getElementById('pcTransit')?.value.trim() || '';
            draft.checkinTimingPref = document.getElementById('pcTimingPref')?.value || '';
            draft.housekeepingPref = document.getElementById('pcHousekeepingPref')?.value || '';
            draft.parkingNeeded = Boolean(document.getElementById('pcParkingNeeded')?.checked);
            draft.vehiclePlate = document.getElementById('pcVehiclePlate')?.value.trim().toUpperCase() || '';
          } else if (currentStep === 2) {
            draft.nationality = document.getElementById('pcNationality')?.value.trim() || '';
            draft.guestsCount = Math.min(4, Math.max(1, Number(document.getElementById('pcGuestsCount')?.value || draft.guestsCount) || 1));
            draft.idType = document.getElementById('pcIdType')?.value || draft.idType;
            draft.idNumber = document.getElementById('pcIdNumber')?.value.trim() || '';
            const rawComp = document.getElementById('pcCompanionsInput')?.value || '';
            const parsedNames = rawComp.split(',').map(s => s.trim()).filter(Boolean);
            const warnEl = document.getElementById('pcCompanionsWarn');
            if (warnEl) warnEl.style.display = parsedNames.length > 8 ? 'block' : 'none';
            draft.companions = mergeCompanionList(parsedNames.slice(0, 8));
          } else if (currentStep === 3) {
            draft.specialRequests = document.getElementById('pcSpecialReq')?.value.trim() || '';
            draft.houseRulesAccepted = Boolean(document.getElementById('pcRulesAccept')?.checked);
            draft.signatureText = document.getElementById('pcSigText')?.value.trim() || '';
          }
        }

        bodyEl.querySelectorAll('[data-goto-step]').forEach(btn => {
          btn.addEventListener('click', () => {
            collectStepInputs();
            currentStep = Number(btn.dataset.gotoStep || 1);
            renderWizard();
          });
        });

        bodyEl.querySelectorAll('[data-eta-preset]').forEach(btn => {
          btn.addEventListener('click', () => {
            const val = btn.dataset.etaPreset;
            const inp = document.getElementById('pcEta');
            if (inp && val) inp.value = val;
            draft.eta = val || draft.eta;
            bodyEl.querySelectorAll('[data-eta-preset]').forEach(b => b.classList.toggle('active', b === btn));
          });
        });

        document.getElementById('pcParkingNeeded')?.addEventListener('change', e => {
          const grp = document.getElementById('pcVehicleGroup');
          if (grp) grp.style.display = e.target.checked ? '' : 'none';
        });

        bodyEl.querySelectorAll('[data-toggle-companion]').forEach(btn => {
          btn.addEventListener('click', () => {
            const name = btn.dataset.toggleCompanion || '';
            const inp = document.getElementById('pcCompanionsInput');
            const list = (inp?.value || '').split(',').map(s => s.trim()).filter(Boolean);
            const idx = list.findIndex(x => x.toLowerCase() === name.toLowerCase());
            if (idx >= 0) list.splice(idx, 1);
            else if (list.length < 8) list.push(name);
            const warnEl = document.getElementById('pcCompanionsWarn');
            if (warnEl) warnEl.style.display = idx < 0 && list.length >= 8 ? 'block' : 'none';
            if (inp) inp.value = list.join(', ');
            draft.companions = mergeCompanionList(list.slice(0, 8));
            const nowSelected = idx < 0 && draft.companions.some(c => c.name.toLowerCase() === name.toLowerCase());
            btn.classList.toggle('active', nowSelected);
            btn.textContent = `${nowSelected ? '✓ ' : '+ '}${name}`;
          });
        });

        document.getElementById('pcNext1')?.addEventListener('click', () => { collectStepInputs(); currentStep = 2; renderWizard(); });
        document.getElementById('pcBack2')?.addEventListener('click', () => { collectStepInputs(); currentStep = 1; renderWizard(); });
        document.getElementById('pcNext2')?.addEventListener('click', () => { collectStepInputs(); currentStep = 3; renderWizard(); });
        document.getElementById('pcBack3')?.addEventListener('click', () => { collectStepInputs(); currentStep = 2; renderWizard(); });

        if (currentStep === 3) {
          const canvas = document.getElementById('pcSigCanvas');
          let drawn = false;
          if (canvas && canvas.getContext) {
            sigAbort = new AbortController();
            const ctx = canvas.getContext('2d');
            ctx.strokeStyle = '#d4a853';
            ctx.lineWidth = 2.4;
            ctx.lineCap = 'round';
            if (draft.signatureDataUrl) {
              const img = new Image();
              img.onload = () => ctx.drawImage(img, 0, 0);
              img.src = draft.signatureDataUrl;
            }
            let drawing = false;
            const pos = evt => {
              const rect = canvas.getBoundingClientRect();
              const clientX = evt.touches ? evt.touches[0].clientX : evt.clientX;
              const clientY = evt.touches ? evt.touches[0].clientY : evt.clientY;
              return {
                x: ((clientX - rect.left) / rect.width) * canvas.width,
                y: ((clientY - rect.top) / rect.height) * canvas.height,
              };
            };
            const start = e => { drawing = true; drawn = true; const p = pos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); };
            const move = e => { if (!drawing) return; e.preventDefault(); const p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); };
            const end = () => { if (!drawing) return; drawing = false; try { draft.signatureDataUrl = canvas.toDataURL('image/png'); } catch {} };
            const sigOpts = { signal: sigAbort.signal };
            canvas.addEventListener('mousedown', start, sigOpts);
            canvas.addEventListener('mousemove', move, sigOpts);
            window.addEventListener('mouseup', end, sigOpts);
            canvas.addEventListener('touchstart', start, { passive: true, signal: sigAbort.signal });
            canvas.addEventListener('touchmove', move, { passive: false, signal: sigAbort.signal });
            canvas.addEventListener('touchend', end, sigOpts);

            document.getElementById('pcClearSig')?.addEventListener('click', () => {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              draft.signatureDataUrl = '';
              drawn = false;
            }, sigOpts);
          }

          document.getElementById('pcSubmitBtn')?.addEventListener('click', async () => {
            collectStepInputs();
            const fb = document.getElementById('precheckinFeedback');
            const submitBtn = document.getElementById('pcSubmitBtn');
            if (!draft.houseRulesAccepted || (!draft.signatureText && !drawn && !draft.signatureDataUrl)) {
              fb.innerHTML = `<div class="ilo-alert error">Please check the House Policy acknowledgment and type or draw your signature.</div>`;
              return;
            }

            submitBtn.disabled = true;
            submitBtn.textContent = 'Saving Arrival Details...';
            fb.innerHTML = '';

            const summaryParts = [
              draft.arrivalMode ? `Arrival: ${draft.arrivalMode}` : '',
              draft.flightOrTransit ? `Transit: ${draft.flightOrTransit}` : '',
              draft.checkinTimingPref ? `Timing: ${draft.checkinTimingPref}` : '',
              draft.housekeepingPref ? `Housekeeping: ${draft.housekeepingPref}` : '',
              draft.parkingNeeded ? `Parking${draft.vehiclePlate ? ` (${draft.vehiclePlate})` : ''}` : '',
              draft.companions.length ? `Guests: ${draft.companions.map(c => c.name).join(', ')}` : '',
              draft.specialRequests || '',
            ].filter(Boolean);
            const safeSpecialReq = summaryParts.join(' | ').slice(0, 390);

            try {
              const contact = booking.guestPhone || booking.guestEmail || prof.phone || prof.email || '';
              const res = await fetch(`/api/bookings/${encodeURIComponent(booking.bookingRef)}/arrival`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contact,
                  expectedArrivalTime: draft.eta,
                  specialRequests: safeSpecialReq,
                  guestsCount: draft.guestsCount,
                }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data?.error || 'Could not update arrival time with reception');

              if (sigAbort) {
                sigAbort.abort();
                sigAbort = null;
              }

              const completedAt = new Date().toISOString();
              const preRecord = passApi.savePreCheckin(booking.bookingRef, {
                ...draft,
                specialRequests: safeSpecialReq,
                completedAt,
                updatedAt: completedAt,
              });

              passApi.updateDevicePass(booking.bookingRef, {
                expectedArrivalTime: draft.eta,
                specialRequests: safeSpecialReq,
                guestsCount: draft.guestsCount,
              });

              passApi.saveGuestPrefill({
                nationality: draft.nationality || undefined,
                idType: draft.idType || undefined,
                idNumber: draft.idNumber || undefined,
                vehiclePlate: draft.vehiclePlate || undefined,
                housekeepingPref: draft.housekeepingPref || undefined,
                checkinTimingPref: draft.checkinTimingPref || undefined,
                defaultEta: draft.eta || undefined,
              });

              passApi.appendVaultActivity({
                kind: 'precheckin',
                bookingRef: booking.bookingRef,
                title: `Completed Express Pre-Check-In (${draft.eta})`,
                detail: `${booking.hotelName} · Room ${booking.roomName}`,
              });

              vaultApi?.syncLatestLocalChangesInBackground?.(state.session?.guest || null);

              const updatedBooking = {
                ...booking,
                expectedArrivalTime: draft.eta,
                specialRequests: safeSpecialReq,
                guestsCount: draft.guestsCount,
              };

              bodyEl.innerHTML = `
                <div class="ilo-alert success" style="margin-top:0;margin-bottom:14px;">
                  <strong>✓ Express Pre-Check-In Saved!</strong> Your arrival ETA (<strong>${esc(draft.eta)} EAT</strong>) is ready for reception. Present your QR pass on arrival.
                </div>
                ${passApi.buildPassHtml(updatedBooking, { hideHubCta: true, preCheckin: preRecord })}
              `;
              passApi.wirePassActions(bodyEl, updatedBooking);
              bookingApi.invalidateGuestSession?.();
              if (typeof onSaved === 'function') onSaved(updatedBooking);
            } catch (err) {
              fb.innerHTML = `<div class="ilo-alert error">${esc(err.message || 'Pre-check-in failed')}</div>`;
              submitBtn.disabled = false;
              submitBtn.textContent = 'Complete Express Pre-Check-In ✓';
            }
          });
        }
      }

      renderWizard();
      window.addEventListener('ilongostan:modal-closed', () => {
        if (sigAbort) {
          sigAbort.abort();
          sigAbort = null;
        }
      }, { once: true });
      if (bookingApi.showModalBackdrop) bookingApi.showModalBackdrop(backdrop);
      else {
        backdrop.classList.add('open');
        document.body.style.overflow = 'hidden';
      }
    }

    function launchRebookForStay(b) {
      const slug = b.hotelSlug || passApi.resolveBranchMeta(b).slug;
      state.quickBookBranch = slug;
      state.quickBookGuests = Math.min(4, Math.max(1, Number(b.guestsCount || state.quickBookGuests || 2)));
      state.preferredRebookTier = b.roomTypeSlug || '';
      state.activeTab = 'book';
      setUrlTabHash('book');
      renderDashboard();
      loadQuickBookAvailability(slug);
    }

    function launchSafeModifyForStay(b) {
      const slug = b.hotelSlug || passApi.resolveBranchMeta(b).slug;
      const backdrop = bookingApi.ensureBookingModal();
      const bodyEl = document.getElementById('iloModalBody');
      const titleEl = document.getElementById('iloModalTitle');
      const badgeEl = document.getElementById('iloModalBadge');
      badgeEl.textContent = `SAFE STAY MODIFICATION • ${b.bookingRef}`;
      titleEl.textContent = `Change Dates or Room — ${b.hotelName}`;

      const minCi = todayIso();
      const ciVal = b.checkInDate >= minCi ? b.checkInDate : minCi;
      const coVal = b.checkOutDate > ciVal ? b.checkOutDate : addDaysIso(ciVal, 1);

      bodyEl.innerHTML = `
        <div class="ilo-modal-trust-bar">
          ✓ ZERO-RISK MODIFICATION: WE LOCK YOUR NEW ROOM WITH RECEPTION FIRST, THEN AUTOMATICALLY RELEASE ${esc(b.bookingRef)}
        </div>
        <div class="ilo-form-grid" style="margin-bottom:14px;">
          <div class="ilo-form-group full">
            <label for="modBranch">Branch</label>
            <select id="modBranch">
              <option value="dodoma" ${slug === 'dodoma' ? 'selected' : ''}>Dodoma</option>
              <option value="mbeya" ${slug === 'mbeya' ? 'selected' : ''}>Mbeya</option>
              <option value="dar" ${slug === 'dar' ? 'selected' : ''}>Dar es Salaam</option>
            </select>
          </div>
          <div class="ilo-form-group">
            <label for="modCi">New Check-In</label>
            <input id="modCi" type="date" min="${esc(minCi)}" value="${esc(ciVal)}" />
          </div>
          <div class="ilo-form-group">
            <label for="modCo">New Check-Out</label>
            <input id="modCo" type="date" min="${esc(addDaysIso(ciVal, 1))}" value="${esc(coVal)}" />
          </div>
        </div>
        <button type="button" id="modFindRoomsBtn" class="btn btn-primary" style="width:100%;justify-content:center;margin-bottom:14px;">Check Available Rooms for New Dates</button>
        <div id="modRoomsResults"></div>
      `;

      const ciInput = document.getElementById('modCi');
      const coInput = document.getElementById('modCo');
      let modDatePicker = { sync() {} };
      const syncModDates = () => {
        if (!ciInput || !coInput) return;
        const minNow = todayIso();
        ciInput.min = minNow;
        if (!ciInput.value || ciInput.value < minNow) ciInput.value = minNow;
        coInput.min = addDaysIso(ciInput.value, 1);
        if (!coInput.value || coInput.value <= ciInput.value) coInput.value = addDaysIso(ciInput.value, 1);
        modDatePicker.sync();
      };
      ciInput?.addEventListener('input', syncModDates);
      ciInput?.addEventListener('change', syncModDates);
      if (ciInput && coInput) {
        modDatePicker = bookingApi.attachDateRangePicker?.({
          checkInEl: ciInput,
          checkOutEl: coInput,
          variant: 'field',
          onRangeApplied: () => searchReplacement(),
        }) || { sync() {} };
      }

      async function searchReplacement() {
        syncModDates();
        const branch = document.getElementById('modBranch').value;
        const ci = ciInput.value;
        const co = coInput.value;
        const out = document.getElementById('modRoomsResults');
        out.innerHTML = `<p style="color:var(--white-muted);font-size:0.86rem;">Checking available rooms for ${esc(ci)} &rarr; ${esc(co)}...</p>`;
        try {
          const res = await fetch(`/api/hotels/${encodeURIComponent(branch)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`);
          const data = await res.json();
          if (!res.ok || !data?.ok) throw new Error(data?.error || 'Could not load rooms');
          const openTiers = (data.tiers || []).filter(t => t.availableCount > 0);
          if (!openTiers.length) {
            out.innerHTML = `<div class="ilo-alert error">No rooms are available for those dates. Try another date range — your current reservation (${esc(b.bookingRef)}) remains untouched.</div>`;
            return;
          }
          const prefill = passApi.getGuestPrefill() || {};
          const selectedByTier = {};
          openTiers.forEach(tier => {
            selectedByTier[tier.slug] = tier.availableRooms[0]?.id || '';
          });

          function renderModifyTiers() {
            out.innerHTML = openTiers.map(tier => {
              const selId = selectedByTier[tier.slug] || tier.availableRooms[0]?.id;
              const chosen = tier.availableRooms.find(r => r.id === selId) || tier.availableRooms[0];
              const groups = groupRoomsByFloor(tier.availableRooms);
              return `
                <div class="portal-card" style="padding:14px;margin-bottom:10px;">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
                    <div>
                      <strong style="color:var(--gold-light);">${esc(tier.name)}</strong>
                      <div style="font-size:0.8rem;color:var(--white-muted);">Room ${esc(chosen.name)}${chosen.floor ? ` (${esc(chosen.floor)})` : ''} · ${formatTzs(chosen.priceTzs)}/night · ${formatTzs(chosen.totalNightsTzs)} total</div>
                    </div>
                    <button type="button" class="btn btn-primary" style="padding:8px 14px;font-size:0.75rem;" data-pick-replace="${esc(tier.slug)}">Select Room ${esc(chosen.name)} &rarr;</button>
                  </div>
                  ${groups.map(([fl, rms]) => `
                    <div class="floor-room-group">
                      <span class="floor-group-label">${esc(fl)}</span>
                      <div class="avail-room-chips">
                        ${rms.map(r => {
                          const match = floorMatchesPref(r.floor, prefill?.floorPreference);
                          return `<button type="button" class="room-chip ${chosen.id === r.id ? 'selected' : ''} ${match ? 'pref-match' : ''}" data-mod-tier="${esc(tier.slug)}" data-mod-room="${esc(r.id)}">${match ? '★ ' : ''}${esc(r.name)}</button>`;
                        }).join('')}
                      </div>
                    </div>
                  `).join('')}
                </div>
              `;
            }).join('');

            out.querySelectorAll('[data-mod-room]').forEach(chip => {
              chip.addEventListener('click', () => {
                selectedByTier[chip.dataset.modTier] = chip.dataset.modRoom;
                renderModifyTiers();
              });
            });

            out.querySelectorAll('[data-pick-replace]').forEach(btn => {
              btn.addEventListener('click', () => {
                const tier = openTiers.find(t => t.slug === btn.dataset.pickReplace);
                const selId = selectedByTier[tier?.slug] || tier?.availableRooms?.[0]?.id;
                const room = tier?.availableRooms?.find(r => r.id === selId) || tier?.availableRooms?.[0];
                if (!tier || !room) return;
                bookingApi.openBookingModal({
                  hotelSlug: data.hotel.slug,
                  hotelName: data.hotel.name,
                  hotelAddress: data.hotel.address,
                  hotelPhone: data.hotel.phone,
                  hotelWhatsapp: data.hotel.whatsapp,
                  roomTypeSlug: tier.slug,
                  roomTypeName: tier.name,
                  roomId: room.id,
                  roomName: room.name,
                  checkInDate: data.checkInDate,
                  checkOutDate: data.checkOutDate,
                  nights: data.nights,
                  guestsCount: Math.min(4, Math.max(1, Number(b.guestsCount || 2))),
                  pricePerNightTzs: room.priceTzs,
                  replaceBookingRef: b.bookingRef,
                  replaceBookingContact: b.guestPhone || b.guestEmail || '',
                });
              });
            });
          }

          renderModifyTiers();
        } catch (err) {
          out.innerHTML = `<div class="ilo-alert error">${esc(err.message)}</div>`;
        }
      }

      document.getElementById('modFindRoomsBtn')?.addEventListener('click', searchReplacement);
      if (bookingApi.showModalBackdrop) bookingApi.showModalBackdrop(backdrop);
      else {
        backdrop.classList.add('open');
        document.body.style.overflow = 'hidden';
      }
    }

    /* ========================================
       SIGNED-OUT VIEW (LOOKUP + DEVICE PASSES + SIGN IN)
       ======================================== */
    function renderSignedOutDevicePasses() {
      if (!deviceSection) return;
      const passes = passApi.getDevicePasses();
      if (!passes.length) {
        deviceSection.innerHTML = '';
        deviceSection.style.display = 'none';
        return;
      }
      deviceSection.style.display = 'block';
      deviceSection.innerHTML = `
        <div class="portal-card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
            <div>
              <div style="font-size:0.75rem;color:var(--gold);text-transform:uppercase;letter-spacing:1.8px;">Saved on This Device • No Account Required</div>
              <h2 style="font-family:var(--font-heading);font-size:1.45rem;margin-top:4px;">Your Digital Check-In Passes (${passes.length})</h2>
            </div>
            <div class="portal-card-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" id="refreshDevicePassesBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;">Refresh Live Status</button>
              <button type="button" id="clearDevicePassesBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;opacity:0.78;">Forget All on Device</button>
            </div>
          </div>
          <div id="portalDevicePassesList">
            ${passes.map(b => renderCompactBookingCard(b, b.guestPhone || b.guestEmail || '', { deviceSaved: true })).join('')}
          </div>
        </div>
      `;

      wireCardActions(document.getElementById('portalDevicePassesList'), passes, () => renderSignedOutDevicePasses());

      const clearAllBtn = document.getElementById('clearDevicePassesBtn');
      if (clearAllBtn) {
        let armTimer = null;
        clearAllBtn.addEventListener('click', () => {
          if (clearAllBtn.dataset.armed !== '1') {
            clearAllBtn.dataset.armed = '1';
            clearAllBtn.classList.add('btn-danger-confirm');
            clearAllBtn.textContent = 'Confirm Forget All?';
            clearTimeout(armTimer);
            armTimer = setTimeout(() => {
              if (clearAllBtn.isConnected && clearAllBtn.dataset.armed === '1') {
                clearAllBtn.dataset.armed = '';
                clearAllBtn.classList.remove('btn-danger-confirm');
                clearAllBtn.textContent = 'Forget All on Device';
              }
            }, 5000);
            return;
          }
          clearTimeout(armTimer);
          passApi.clearAllDevicePasses();
          renderSignedOutDevicePasses();
          bookingApi.initNavbarGuestPill?.();
        });
      }

      document.getElementById('refreshDevicePassesBtn')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Refreshing...';
        for (const p of passes) {
          const contact = p.guestPhone || p.guestEmail || '';
          if (!contact) continue;
          try {
            const res = await fetch(`/api/bookings/lookup?ref=${encodeURIComponent(p.bookingRef)}&contact=${encodeURIComponent(contact)}`);
            const data = await res.json();
            if (res.ok && data?.booking) passApi.saveDevicePass(data.booking);
          } catch {}
        }
        renderSignedOutDevicePasses();
      });
    }

    function renderAuthForms() {
      if (!authBox) return;
      authBox.innerHTML = `
        <div class="hub-device-badge">✓ Optional • Private Gmail Guest Profile</div>
        <div class="hub-perks-strip">
          <span>✓ Express Pre-Check-In &amp; Registration Card</span>
          <span>✓ Auto-Fill Preferences &amp; ID</span>
          <span>✓ 1-Click Rebook &amp; Quick Book</span>
          <span>✓ Booking Summaries</span>
        </div>
        ${fbCfg ? `
          <button type="button" id="firebaseGoogleSignInBtn" class="btn-google-signin">
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-8.97z"/>
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z"/>
              <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z"/>
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z"/>
            </svg>
            <span id="googleBtnLabel">Continue with Gmail / Google</span>
          </button>
          <p style="font-size:0.78rem;color:var(--white-muted);margin:12px 0 4px;line-height:1.55;text-align:center;">
            Sign in with Gmail in 1 click &mdash; no separate username or password needed. Your stay history and preferences stay privately in your Google account, and you automatically receive one confirmation email per booking.
          </p>
        ` : `
          <div class="ilo-alert" style="margin-top:8px;">
            Gmail sign-in is currently unavailable here. Use Quick Booking Lookup on the left to view or manage your reservation anytime.
          </div>
        `}
        <div id="portalAuthError"></div>
      `;

      const googleBtn = document.getElementById('firebaseGoogleSignInBtn');
      const googleBtnLabel = document.getElementById('googleBtnLabel');
      if (googleBtn && fbCfg) {
        googleBtn.addEventListener('click', async () => {
          const errEl = document.getElementById('portalAuthError');
          errEl.innerHTML = '';
          googleBtn.disabled = true;
          if (googleBtnLabel) googleBtnLabel.textContent = 'Connecting to Google...';
          try {
            const { auth, authMod } = await getFirebaseClient();
            let cred;
            try {
              cred = await authMod.signInWithPopup(auth, buildGoogleProvider(authMod, '', true));
            } catch (scopeErr) {
              const scMsg = String(scopeErr?.code || scopeErr?.message || '');
              if (scMsg.includes('popup-closed-by-user') || scMsg.includes('popup-blocked')) throw scopeErr;
              cred = await authMod.signInWithPopup(auth, buildGoogleProvider(authMod, '', false));
            }
            await completeFirebaseCredential(cred, authMod);
            await refreshSession();
          } catch (err) {
            const msg = String(err?.code || err?.message || '');
            if (msg.includes('popup-blocked')) {
              try {
                const { auth, authMod } = await getFirebaseClient();
                if (googleBtnLabel) googleBtnLabel.textContent = 'Redirecting to Google...';
                try { window.sessionStorage?.setItem(PORTAL_GOOGLE_REDIRECT_KEY, '1'); } catch {}
                await authMod.signInWithRedirect(auth, buildGoogleProvider(authMod, '', true));
                return;
              } catch {}
            }
            const isProviderPending = msg.includes('operation-not-allowed') || msg.includes('configuration-not-found') || msg.includes('admin-restricted-operation');
            const friendly = msg.includes('popup-closed-by-user')
              ? 'Google sign-in popup was closed before completing.'
              : isProviderPending
                ? 'One-click Google popup is awaiting provider activation in Firebase Console. Sign in with email below.'
                : (err?.message || 'Google sign-in unavailable.');
            errEl.innerHTML = `<div class="ilo-alert ${isProviderPending ? 'success' : 'error'}" style="color:${isProviderPending ? 'var(--gold-light)' : '#fecdd3'};">${esc(friendly)}</div>`;
            googleBtn.disabled = false;
            if (googleBtnLabel) googleBtnLabel.textContent = 'Continue with Gmail / Google';
          }
        });
      }
    }

    /* ========================================
       SIGNED-IN 5-TAB GUEST ACCOUNT DASHBOARD
       ======================================== */
    function renderOverviewTab(ctx) {
      const {
        bookings,
        prefill,
        upcoming,
        activeStay,
        completed,
        expired,
        cancelled,
        historyAll,
        serverRefs,
        totalNights,
        unlinked,
        nextStay,
      } = ctx;
      const focusStay = activeStay || nextStay;
      const preferredMeta = prefill?.preferredBranch ? BRANCH_META[prefill.preferredBranch] : null;
      const ciDefault = state.quickBookCi || todayIso();
      const coDefault = state.quickBookCo > ciDefault ? state.quickBookCo : addDaysIso(ciDefault, 1);

      const quickRequestHtml = focusStay ? `
        <div class="quick-req-strip">
          <span class="ilo-meta-k" style="margin:0;width:100%;">1-TAP RECEPTION REQUESTS (WHATSAPP)</span>
          ${[
            ['❄️ Pre-Cool AC', 'Please pre-cool my room AC before arrival'],
            ['🛏️ Extra Pillows', 'Please add extra pillows to my room setup'],
            ['🧴 Extra Towels', 'Please provide extra bath towels in my room'],
            ['✈️ Airport Info', 'Please share airport / transit arrival guidance'],
            ['🌙 Late Arrival', 'Confirming late arrival — please keep my room key ready at 24/7 reception'],
            ['🕰️ Late Check-Out', 'May I request late check-out availability?'],
          ].map(([label, msg]) => {
            const href = buildReceptionWhatsAppUrl(focusStay, msg);
            return href ? `<a href="${esc(href)}" target="_blank" rel="noopener" class="quick-req-chip">${label}</a>` : '';
          }).join('')}
        </div>
      ` : '';

      let heroHtml = '';
      if (activeStay) {
        const meta = passApi.resolveBranchMeta(activeStay);
        const activeOutTime = activeStay.checkOutTime || activeStay.lifecycle?.checkOutTime || '10:00';
        const isActiveLive = serverRefs.has(String(activeStay.bookingRef || '').toUpperCase());
        const activeStamps = [
          activeStay.checkedInAt ? `Checked in: <strong>${esc(formatEatStamp(activeStay.checkedInAt))}</strong>` : '',
          activeStay.checkedOutAt ? `Checked out: <strong>${esc(formatEatStamp(activeStay.checkedOutAt))}</strong>` : '',
        ].filter(Boolean).join(' &bull; ');
        heroHtml = `
          <div class="dash-lifecycle-hero active-stay">
            <div class="dash-hero-media">
              <img src="${esc(meta.heroImage)}" alt="${esc(activeStay.hotelName)}" />
              <span class="dash-hero-pill active">✓ CURRENTLY CHECKED IN</span>
            </div>
            <div class="dash-hero-content">
              <div class="dash-hero-kicker">${esc(activeStay.hotelName)} · Room ${esc(activeStay.roomName)}${activeStay.roomFloor ? ` (${esc(activeStay.roomFloor)})` : ''}</div>
              <h3>Welcome Home, ${esc(ctx.firstName)}</h3>
              <p>Check-out scheduled by <strong>${esc(activeStay.checkOutDate)} at ${esc(activeOutTime)} EAT</strong>. Need housekeeping, late check-out, or reception help? Reach our 24/7 desk directly below.</p>
              ${activeStamps ? `<div style="font-size:0.8rem;color:#93c5fd;margin-bottom:12px;">${activeStamps}</div>` : ''}
              <div class="dash-hero-actions">
                <button type="button" class="btn btn-primary" data-hero-pass="${esc(activeStay.bookingRef)}">View Room Pass</button>
                ${isActiveLive
                  ? `<button type="button" class="btn btn-outline" data-pdf-ref="${esc(activeStay.bookingRef)}">Download Booking</button>`
                  : `<button type="button" class="btn btn-outline" data-print-folio-ref="${esc(activeStay.bookingRef)}">Print / Save Receipt</button>`}
                <button type="button" class="btn btn-outline" data-share-ref="${esc(activeStay.bookingRef)}">Share</button>
              </div>
              ${quickRequestHtml}
            </div>
          </div>
        `;
      } else if (nextStay) {
        const meta = passApi.resolveBranchMeta(nextStay);
        const nextLc = getLifecycle(nextStay);
        const daysAway = daysBetween(todayIso(), nextStay.checkInDate);
        const pre = passApi.getPreCheckin(nextStay.bookingRef);
        const readiness = passApi.computeCheckinReadiness(nextStay, prefill, pre);
        const dayInfo = bookingApi.getHotelBusinessDayInfo?.();
        const isLateNightArrival = Boolean(dayInfo?.isLateNightWindow && daysAway <= 0);
        const countdownLabel = daysAway <= 0
          ? (isLateNightArrival ? 'CHECK-IN AVAILABLE NOW · BEFORE 06:00 EAT' : 'ARRIVAL TODAY · CHECK-IN FROM 13:00 EAT')
          : daysAway === 1
            ? 'ARRIVING TOMORROW · EXPRESS CHECK-IN OPEN'
            : `UPCOMING STAY IN ${daysAway} DAYS`;
        const paymentNote = nextLc.paymentState === 'paid'
          ? 'paid in full'
          : (nextLc.paymentState === 'partial' ? 'deposit paid · balance at reception' : 'due at reception');

        heroHtml = `
          <div class="dash-lifecycle-hero">
            <div class="dash-hero-media">
              <img src="${esc(withMediaVer(meta.heroImage))}" alt="${esc(nextStay.hotelName)}" />
              <span class="dash-hero-pill ${daysAway <= 2 ? 'urgent' : ''}">${esc(countdownLabel)}</span>
            </div>
            <div class="dash-hero-content">
              <div class="dash-hero-kicker">${esc(nextStay.bookingRef)} · ${esc(nextStay.hotelName)}</div>
              <h3>Room ${esc(nextStay.roomName)}${nextStay.roomTypeName ? ` — ${esc(nextStay.roomTypeName)}` : ''}</h3>
              <p>${esc(nextStay.checkInDate)} &rarr; ${esc(nextStay.checkOutDate)} (${nextStay.nights} night${nextStay.nights > 1 ? 's' : ''}) · <strong>${formatTzs(nextStay.totalTzs)}</strong> ${esc(paymentNote)} · ETA: <strong>${esc(pre?.eta || nextStay.expectedArrivalTime || '13:00')}</strong></p>
              ${nextLc.detail ? `<div class="stay-provenance-note ${esc(nextLc.tone || 'confirmed')}" style="margin-bottom:12px;">${esc(nextLc.detail)}</div>` : ''}
              <div class="dash-readiness-checklist">
                ${readiness.items.map(it => {
                  const target = (it.key === 'phone' || it.key === 'id') ? 'preferences' : 'checkin';
                  return `<button type="button" class="readiness-pill ${it.done ? 'done' : ''}" data-readiness-action="${target}" data-readiness-ref="${esc(nextStay.bookingRef)}" title="${it.done ? 'Completed — click to review' : 'Click to complete'}">${it.done ? '✓' : '○'} ${esc(it.label)}</button>`;
                }).join('')}
              </div>
              <div class="dash-hero-actions">
                <button type="button" class="btn btn-primary" data-hero-checkin="${esc(nextStay.bookingRef)}">
                  ${readiness.ready ? 'Edit Express Pre-Check-In ✓' : 'Complete Express Pre-Check-In &rarr;'}
                </button>
                <button type="button" class="btn btn-outline" data-hero-pass="${esc(nextStay.bookingRef)}">QR Check-In Pass</button>
                <a href="${esc(passApi.getDirectionsUrl(nextStay))}" target="_blank" rel="noopener" class="btn btn-outline">Directions</a>
              </div>
              ${quickRequestHtml}
            </div>
          </div>
        `;
      } else {
        const lastBooking = completed[0] || historyAll[0] || bookings.find(b => b.status !== 'cancelled') || bookings[0] || null;
        heroHtml = `
          <div class="dash-lifecycle-hero empty">
            <div class="dash-hero-media">
              <img src="${esc(withMediaVer((preferredMeta || BRANCH_META.dodoma).heroImage))}" alt="Ilongostan Lodge" />
              <span class="dash-hero-pill">DIRECT RESERVATIONS</span>
            </div>
            <div class="dash-hero-content">
              <div class="dash-hero-kicker">DODOMA · MBEYA · DAR ES SALAAM</div>
              <h3>Ready for Your Next Stay, ${esc(ctx.firstName)}?</h3>
              <p>Your profile, room preferences, and Express Check-In fast-fill details are ready across all 3 Ilongostan Lodges. Reserve any room in seconds with TZS 0 online deposit.</p>
              <div class="dash-hero-actions">
                <button type="button" class="btn btn-primary" data-jump-tab="book">Book a Room Now &rarr;</button>
                ${lastBooking ? `<button type="button" class="btn btn-outline" data-rebook-ref="${esc(lastBooking.bookingRef)}">Rebook ${esc(lastBooking.hotelCity || passApi.resolveBranchMeta(lastBooking).shortName)}</button>` : ''}
                <button type="button" class="btn btn-outline" data-jump-tab="preferences">Update Room Preferences</button>
              </div>
            </div>
          </div>
        `;
      }

      const recentActivity = passApi.getVaultActivity().slice(0, 6);
      const savedPrefTags = [
        prefill?.bedPreference ? `🛏️ ${prefill.bedPreference}` : '',
        prefill?.floorPreference ? `🏢 ${prefill.floorPreference}` : '',
        prefill?.pillowPreference ? `☁️ ${prefill.pillowPreference}` : '',
        prefill?.climatePreference ? `❄️ ${prefill.climatePreference}` : '',
        prefill?.housekeepingPref ? `🧹 ${prefill.housekeepingPref}` : '',
        prefill?.checkinTimingPref ? `🕒 ${prefill.checkinTimingPref}` : '',
        prefill?.vehiclePlate ? `🚗 ${prefill.vehiclePlate}` : '',
      ].filter(Boolean);
      const activeDur = daysBetween(ciDefault, coDefault);

      return `
        ${unlinked.length ? `
          <div class="ilo-alert success dash-banner-alert">
            <span>Found <strong>${unlinked.length}</strong> reservation pass(es) saved on this device not yet linked to your Guest Account.</span>
            <button type="button" id="linkDevicePassesBtn" class="btn btn-primary" style="padding:7px 14px;font-size:0.75rem;">Link All to My Account</button>
          </div>
        ` : ''}

        ${heroHtml}

        <div class="dash-kpi-grid">
          <div class="dash-kpi-card">
            <span class="kpi-label">Upcoming &amp; In-House</span>
            <strong class="kpi-value">${upcoming.length + (activeStay ? 1 : 0)}</strong>
          </div>
          <button type="button" class="dash-kpi-card" data-jump-history="completed" style="text-align:left;cursor:pointer;">
            <span class="kpi-label">Completed Stays &rarr;</span>
            <strong class="kpi-value">${completed.length}</strong>
          </button>
          <button type="button" class="dash-kpi-card" data-jump-history="all" style="text-align:left;cursor:pointer;">
            <span class="kpi-label">Expired / Cancelled &rarr;</span>
            <strong class="kpi-value">${expired.length + cancelled.length}</strong>
          </button>
          <div class="dash-kpi-card">
            <span class="kpi-label">Nights Hosted</span>
            <strong class="kpi-value">${totalNights}</strong>
          </div>
        </div>

        <div class="dash-two-col">
          <div class="portal-card" style="margin-bottom:0;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;">
              <div>
                <div class="ilo-meta-k">ONE-TAP RESERVATION</div>
                <h3 style="font-family:var(--font-heading);font-size:1.25rem;">Quick Book Direct</h3>
              </div>
              <button type="button" class="ilo-copy-btn" data-jump-tab="book">Full Room Finder &rarr;</button>
            </div>
            <form id="dashQuickSearchForm" class="ilo-form-grid">
              <div class="ilo-form-group full">
                <label for="ovBranch">Destination Lodge</label>
                <select id="ovBranch">
                  <option value="dodoma" ${(prefill?.preferredBranch || 'dodoma') === 'dodoma' ? 'selected' : ''}>Dodoma — Capital City (From TZS 40,000)</option>
                  <option value="mbeya" ${prefill?.preferredBranch === 'mbeya' ? 'selected' : ''}>Mbeya — Southern Highlands (From TZS 25,000)</option>
                  <option value="dar" ${prefill?.preferredBranch === 'dar' ? 'selected' : ''}>Dar es Salaam — Airport Rd (From TZS 35,000)</option>
                </select>
              </div>
              <div class="ilo-form-group">
                <label for="ovCi">Check-In</label>
                <input id="ovCi" type="date" min="${esc(todayIso())}" value="${esc(ciDefault)}" />
              </div>
              <div class="ilo-form-group">
                <label for="ovCo">Check-Out</label>
                <input id="ovCo" type="date" min="${esc(addDaysIso(ciDefault, 1))}" value="${esc(coDefault)}" />
              </div>
              <div class="ilo-form-group full">
                <div class="duration-chips" role="group" aria-label="Quick stay duration">
                  <span style="font-size:0.72rem;color:var(--white-muted);">Duration:</span>
                  ${[1, 2, 3, 5].map(n => `<button type="button" class="ilo-mini-chip ${activeDur === n ? 'active' : ''}" data-ov-nights="${n}">${n} Night${n > 1 ? 's' : ''}</button>`).join('')}
                </div>
              </div>
              <div class="ilo-form-group full">
                <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;">Search Available Rooms &rarr;</button>
              </div>
            </form>
          </div>

          <div class="portal-card" style="margin-bottom:0;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;">
              <div>
                <div class="ilo-meta-k">AUTO-APPLIED TO BOOKINGS</div>
                <h3 style="font-family:var(--font-heading);font-size:1.25rem;">Saved Stay Preferences</h3>
              </div>
              <button type="button" class="ilo-copy-btn" data-jump-tab="preferences">Edit &rarr;</button>
            </div>
            ${savedPrefTags.length ? `
              <div class="avail-tier-features" style="margin-bottom:12px;">
                ${savedPrefTags.map(t => `<span class="tier-feat-pill">${esc(t)}</span>`).join('')}
              </div>
            ` : `
              <p style="font-size:0.84rem;color:var(--white-muted);margin-bottom:12px;">Set your preferred floor, bed/pillow setup, arrival ETA, and ID fast-fill once so every booking &amp; check-in takes seconds.</p>
            `}
            <div style="border-top:1px solid rgba(255,255,255,0.08);padding-top:12px;margin-top:8px;">
              <div class="ilo-meta-k" style="margin-bottom:8px;">RECENT BOOKING &amp; CHECK-IN ACTIVITY</div>
              ${recentActivity.length ? recentActivity.slice(0, 4).map(a => `
                <div class="activity-row">
                  <span class="activity-dot"></span>
                  <div>
                    <strong>${esc(a.title)}</strong>
                    <div style="font-size:0.75rem;color:var(--white-muted);">${esc(a.detail)}${a.timestamp ? ` · ${esc(String(a.timestamp).slice(0, 10))}` : ''}</div>
                  </div>
                </div>
              `).join('') : `<p style="font-size:0.8rem;color:var(--white-muted);">Activity updates automatically when you book, set arrival ETA, or complete Express Pre-Check-In.</p>`}
            </div>
          </div>
        </div>
      `;
    }

    function renderStaysTab(ctx) {
      const { bookings, upcoming, activeStay, completed, expired, cancelled, historyAll, serverRefs } = ctx;
      const upcomingAndActive = sortUpcoming([...(activeStay ? [activeStay] : []), ...upcoming]);
      const filter = ['upcoming', 'history', 'lookup'].includes(state.staysFilter)
        ? state.staysFilter
        : (state.staysFilter === 'past' || state.staysFilter === 'cancelled' ? 'history' : 'upcoming');
      const subFilter = ['all', 'completed', 'expired', 'cancelled'].includes(state.historySubFilter)
        ? state.historySubFilter
        : 'all';
      const q = String(state.historySearch || '').trim().toLowerCase();

      let listForTab = [];
      if (filter === 'upcoming') {
        listForTab = upcomingAndActive;
      } else if (filter === 'history') {
        const subBase = subFilter === 'completed'
          ? completed
          : subFilter === 'expired'
            ? expired
            : subFilter === 'cancelled'
              ? cancelled
              : historyAll;
        listForTab = q
          ? subBase.filter(b => {
              const lc = getLifecycle(b);
              const hay = [
                b.bookingRef,
                b.hotelName,
                b.hotelCity,
                b.roomName,
                b.roomTypeName,
                b.checkInDate,
                b.checkOutDate,
                lc.label,
                b.cancelNote,
              ].filter(Boolean).join(' ').toLowerCase();
              return hay.includes(q);
            })
          : subBase;
      }

      const cardsHtml = listForTab.map(b => {
        const meta = passApi.resolveBranchMeta(b);
        const pre = passApi.getPreCheckin(b.bookingRef);
        const lc = getLifecycle(b);
        const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl)));
        const isCancelled = lc.phase === 'cancelled' || lc.phase === 'removed';
        const isExpired = lc.phase === 'expired';
        const isCompleted = lc.phase === 'completed' || String(b.status || '').toLowerCase() === 'checked_out';
        const isCheckedIn = lc.phase === 'in_house';
        const canModify = lc.phase === 'upcoming' && !lc.isTerminal;
        const isServerLive = serverRefs.has(String(b.bookingRef || '').toUpperCase());
        const contactVal = b.guestPhone || b.guestEmail || ctx.emailVal || ctx.phoneVal || '';
        const stayStamps = [
          b.checkedInAt ? `Checked in: <strong>${esc(formatEatStamp(b.checkedInAt))}</strong>` : '',
          b.checkedOutAt ? `Checked out: <strong>${esc(formatEatStamp(b.checkedOutAt))}</strong>` : '',
        ].filter(Boolean).join(' &bull; ');

        const stage1 = !isCancelled && !isExpired;
        const stage2 = stage1 && (isPreChecked || Boolean(b.expectedArrivalTime));
        const stage3 = stage1 && (isPreChecked || isCheckedIn || daysBetween(todayIso(), b.checkInDate) <= 1);
        const stage4 = isCheckedIn || isCompleted;

        return `
          <div class="stay-detail-card ${esc(lc.tone)}" data-ref="${esc(b.bookingRef)}">
            <div class="stay-card-thumb">
              <img src="${esc(withMediaVer(meta.heroImage))}" alt="${esc(b.hotelName)}" loading="lazy" />
            </div>
            <div class="stay-card-main">
              <div class="stay-card-top">
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px;">
                    <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${esc(b.bookingRef)}</strong>
                    <button type="button" class="ilo-copy-btn" data-copy-ref="${esc(b.bookingRef)}">Copy Ref</button>
                    <span class="ilo-status-pill ${esc(lc.tone)}">${esc(lc.label)}</span>
                    ${lc.paymentState === 'paid' && lc.phase === 'upcoming' ? `<span class="ilo-status-pill paid">✓ Paid in Full</span>` : ''}
                    ${isPreChecked && lc.phase === 'upcoming' ? `<span class="ilo-status-pill ready">✓ Pre-Checked In</span>` : ''}
                  </div>
                  <h3 style="font-family:var(--font-heading);font-size:1.22rem;">${esc(b.hotelName)} — Room ${esc(b.roomName)}${b.roomFloor ? ` <small style="color:var(--white-muted);font-weight:400;">(${esc(b.roomFloor)})</small>` : ''}</h3>
                  <div style="font-size:0.86rem;color:var(--white-muted);margin-top:4px;">
                    <strong>${esc(b.checkInDate)}</strong> (from 13:00 EAT) &rarr; <strong>${esc(b.checkOutDate)}</strong> (by ${esc(lc.checkOutTime || '10:00')} EAT) · ${b.nights} night${b.nights > 1 ? 's' : ''} · <strong style="color:var(--gold-light);">${formatTzs(b.totalTzs)}</strong>
                  </div>
                  <div style="font-size:0.8rem;color:var(--white-muted);margin-top:3px;">
                    Guest: ${esc(b.guestName)}${b.guestPhone ? ` (${esc(b.guestPhone)})` : ''} · ${b.guestsCount || 1} guest${(b.guestsCount || 1) > 1 ? 's' : ''} ${b.expectedArrivalTime ? `· ETA <strong>${esc(b.expectedArrivalTime)}</strong>` : ''}
                  </div>
                  ${stayStamps ? `<div style="font-size:0.78rem;color:var(--gold-light);margin-top:4px;">${stayStamps}</div>` : ''}
                </div>
              </div>

              ${lc.detail ? `
                <div class="stay-provenance-note ${esc(lc.tone)}">
                  ${esc(lc.detail)}
                  ${b.cancelNote ? `<div style="margin-top:4px;"><strong>Hotel Note:</strong> ${esc(b.cancelNote)}</div>` : ''}
                </div>
              ` : ''}

              ${!isCancelled && !isExpired ? `
                <div class="stay-timeline">
                  <span class="${stage1 ? 'done' : ''}">1. Booking Confirmed</span>
                  <span class="${stage2 ? 'done' : ''}">2. Pre-Check-In &amp; ETA</span>
                  <span class="${stage3 ? 'done' : ''}">3. QR Pass Ready</span>
                  <span class="${stage4 ? 'done' : ''}">4. ${isCompleted ? 'Completed' : 'Checked In'}</span>
                </div>
              ` : ''}

              ${b.specialRequests ? `<div class="ilo-pass-notes" style="margin:10px 0 6px;"><strong>Stay Notes:</strong> ${esc(b.specialRequests)}</div>` : ''}

              ${canModify ? `
                <div class="portal-eta-row">
                  <span style="font-size:0.74rem;color:var(--white-muted);">Quick ETA Update:</span>
                  <input type="time" aria-label="Expected arrival time" data-eta-input="${esc(b.bookingRef)}" value="${esc(pre?.eta || b.expectedArrivalTime || '13:00')}" />
                  <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.74rem;" data-eta-save="${esc(b.bookingRef)}">Save ETA</button>
                </div>
              ` : ''}

              <div class="stay-card-actions">
                <button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-open-pass="${esc(b.bookingRef)}">QR Pass</button>
                ${isServerLive
                  ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.6);color:var(--gold-light);" data-pdf-ref="${esc(b.bookingRef)}">Download Booking</button>`
                  : `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.6);color:var(--gold-light);" data-print-folio-ref="${esc(b.bookingRef)}">Print / Save Receipt</button>`}
                ${isCompleted ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.6);color:var(--gold-light);" data-invoice-pdf-ref="${esc(b.bookingRef)}">Master Invoice PDF</button>` : ''}
                <button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.76rem;" data-share-ref="${esc(b.bookingRef)}">Share</button>
                ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.6);color:var(--gold-light);" data-precheckin-ref="${esc(b.bookingRef)}">${isPreChecked ? 'Edit Express Check-In ✓' : 'Express Pre-Check-In &rarr;'}</button>` : ''}
                ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-modify-ref="${esc(b.bookingRef)}">Change Dates / Room</button>` : ''}
                ${lc.isTerminal ? `<button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-rebook-ref="${esc(b.bookingRef)}">Rebook in 1 Click &rarr;</button>` : ''}
                ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.76rem;" data-cancel-ref="${esc(b.bookingRef)}">Cancel</button>` : ''}
                ${lc.isTerminal ? `<button type="button" class="btn btn-outline btn-history-delete" style="padding:9px 12px;font-size:0.76rem;" data-delete-history-ref="${esc(b.bookingRef)}" data-contact="${esc(contactVal)}">Delete Record</button>` : ''}
              </div>
              <div data-card-feedback="${esc(b.bookingRef)}"></div>
            </div>
          </div>
        `;
      }).join('');

      return `
        <div class="portal-card" style="margin-bottom:20px;">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
            <div>
              <div class="ilo-meta-k">RESERVATIONS, EXPIRY &amp; STAY HISTORY</div>
              <h2 style="font-family:var(--font-heading);font-size:1.5rem;">My Stays &amp; Booking History</h2>
            </div>
            <button type="button" class="btn btn-primary" style="padding:9px 16px;font-size:0.78rem;" data-jump-tab="book">+ Book New Stay</button>
          </div>

          <div class="stays-filter-tabs">
            <button type="button" class="stays-filter-btn ${filter === 'upcoming' ? 'active' : ''}" data-stays-filter="upcoming">Upcoming &amp; In-House (${upcomingAndActive.length})</button>
            <button type="button" class="stays-filter-btn ${filter === 'history' ? 'active' : ''}" data-stays-filter="history">History (${historyAll.length})</button>
            <button type="button" class="stays-filter-btn ${filter === 'lookup' ? 'active' : ''}" data-stays-filter="lookup">Find &amp; Link Booking</button>
          </div>

          ${filter === 'history' ? `
            <div class="history-toolbar">
              <div class="history-subfilters">
                <button type="button" class="ilo-mini-chip ${subFilter === 'all' ? 'active' : ''}" data-history-sub="all">All History (${historyAll.length})</button>
                <button type="button" class="ilo-mini-chip ${subFilter === 'completed' ? 'active' : ''}" data-history-sub="completed">Completed (${completed.length})</button>
                <button type="button" class="ilo-mini-chip ${subFilter === 'expired' ? 'active' : ''}" data-history-sub="expired">Expired (${expired.length})</button>
                <button type="button" class="ilo-mini-chip ${subFilter === 'cancelled' ? 'active' : ''}" data-history-sub="cancelled">Cancelled (${cancelled.length})</button>
              </div>
              <div class="history-toolbar-actions">
                <input id="dashHistorySearchInput" type="search" class="history-search-input" value="${esc(state.historySearch)}" placeholder="Search ref, lodge, room, or date..." />
                <button type="button" id="staysExportHistoryBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.75rem;">Export History (.json)</button>
                ${historyAll.length > 0 ? `<button type="button" id="staysClearAllHistoryBtn" class="btn btn-outline btn-history-delete" style="padding:8px 14px;font-size:0.75rem;">Clear All History</button>` : ''}
              </div>
            </div>
          ` : ''}
        </div>

        ${filter === 'lookup' ? `
          <div class="portal-card">
            <h3 style="font-family:var(--font-heading);font-size:1.3rem;margin-bottom:8px;">Find &amp; Link a Reservation</h3>
            <p style="font-size:0.85rem;color:var(--white-muted);margin-bottom:16px;">Booked anonymously or with a different phone/email? Enter your confirmation code and contact to pull it straight into your Guest Account.</p>
            <form id="dashLinkBookingForm" class="ilo-form-grid">
              <div class="ilo-form-group">
                <label for="dashLinkRef">Booking Reference *</label>
                <input id="dashLinkRef" type="text" required placeholder="e.g. ILO-DOD-20261202-A1B2C3" />
              </div>
              <div class="ilo-form-group">
                <label for="dashLinkContact">Phone or Email on Booking *</label>
                <input id="dashLinkContact" type="text" required placeholder="e.g. 0744306626" />
              </div>
              <div class="ilo-form-group full">
                <button type="submit" class="btn btn-primary" id="dashLinkBtn">Find &amp; Link to My Account &rarr;</button>
              </div>
            </form>
            <div id="dashLinkFeedback"></div>
          </div>
        ` : (listForTab.length ? `<div id="dashStaysList">${cardsHtml}</div>` : `
          <div class="portal-card" style="text-align:center;padding:38px 24px;">
            <h3 style="font-family:var(--font-heading);margin-bottom:8px;">${filter === 'history' ? (q ? 'No matching history records' : 'No historical bookings stored yet') : 'No upcoming or active stays yet'}</h3>
            <p style="font-size:0.86rem;color:var(--white-muted);margin-bottom:18px;">
              ${filter === 'history'
                ? 'Completed stays, expired holds, and cancellations appear here automatically and remain synced privately with your Google account.'
                : (bookings.length ? 'Check your History tab above to view completed, expired, or cancelled bookings.' : 'Any stay you book across Dodoma, Mbeya, or Dar es Salaam appears here automatically.')}
            </p>
            <button type="button" class="btn btn-primary" data-jump-tab="book">Check Room Availability &rarr;</button>
          </div>
        `)}
      `;
    }

    function renderPassesTab(ctx) {
      const { bookings, historyAll = [], prefill, serverRefs } = ctx;
      const activeOrUpcoming = sortUpcoming((bookings || []).filter(b => {
        const g = getLifecycle(b).group;
        return g === 'upcoming' || g === 'in_house';
      }));

      if (!activeOrUpcoming.length) {
        return `
          <div class="portal-card" style="text-align:center;padding:40px 24px;">
            <div class="ilo-meta-k">ACTIVE DIGITAL PASSES</div>
            <h3 style="font-family:var(--font-heading);font-size:1.4rem;margin:8px 0;">No Active Check-In Passes</h3>
            <p style="font-size:0.88rem;color:var(--white-muted);margin-bottom:18px;">
              ${historyAll.length > 0
                ? 'Only upcoming and checked-in stays appear here. Review your past stays, cancellations, or Master Invoices in History.'
                : 'Book a room or link an existing active booking reference to unlock your Express QR Pass and booking summary.'}
            </p>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
              <button type="button" class="btn btn-primary" data-jump-tab="book">Book a Room Now &rarr;</button>
              ${historyAll.length > 0 ? `<button type="button" class="btn btn-outline" data-jump-history="all">View Stay History &rarr;</button>` : ''}
            </div>
          </div>
        `;
      }

      const renderPassWrap = b => {
        const pre = passApi.getPreCheckin(b.bookingRef);
        const lc = getLifecycle(b);
        const canCheck = lc.phase === 'upcoming' && !lc.isTerminal;
        const isServerLive = serverRefs.has(String(b.bookingRef || '').toUpperCase());
        return `
          <div class="portal-card" data-pass-wrap="${esc(b.bookingRef)}">
            ${passApi.buildPassHtml(b, { hideHubCta: true, hideActions: true, isServerLive, authenticated: true, preCheckin: pre })}
            ${passApi.buildFolioHtml(b, pre, prefill)}
            <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;">
              ${isServerLive
                ? `<button type="button" class="btn btn-primary" style="padding:9px 15px;font-size:0.78rem;" data-pdf-ref="${esc(b.bookingRef)}">Download Booking</button>`
                : `<button type="button" class="btn btn-primary" style="padding:9px 15px;font-size:0.78rem;" data-print-folio-ref="${esc(b.bookingRef)}">Print / Save Receipt</button>`}
              <button type="button" class="btn btn-outline" style="padding:9px 15px;font-size:0.78rem;" data-share-ref="${esc(b.bookingRef)}">Share</button>
              ${canCheck ? `<button type="button" class="btn btn-outline" style="padding:9px 15px;font-size:0.78rem;" data-precheckin-ref="${esc(b.bookingRef)}">${pre?.completedAt ? 'Update Registration Card' : 'Complete Express Pre-Check-In &rarr;'}</button>` : ''}
            </div>
            <div data-card-feedback="${esc(b.bookingRef)}"></div>
          </div>
        `;
      };

      return `
        <div class="portal-card" style="margin-bottom:20px;">
          <div class="ilo-meta-k">EXPRESS ARRIVAL &amp; ACTIVE FOLIOS</div>
          <h2 style="font-family:var(--font-heading);font-size:1.5rem;margin-bottom:6px;">Active Digital Check-In Passes</h2>
          <p style="font-size:0.86rem;color:var(--white-muted);">Show your active QR Pass at reception on arrival. Completed stays, cancellations, and Master Invoices are always available in your Stay History.</p>
        </div>
        <div id="dashPassesContainer">
          ${activeOrUpcoming.map(renderPassWrap).join('')}
        </div>
      `;
    }

    function renderPreferencesTab(ctx) {
      const { prefill, guest, isGoogleUser } = ctx;
      const companions = passApi.getCompanions();
      const displayName = prefill?.name || guest.displayName || '';
      const phoneVal = prefill?.phone || guest.phone || '';
      const emailVal = guest.email || prefill?.email || '';

      return `
        <div class="portal-card">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;margin-bottom:14px;">
            <div>
              <div class="ilo-meta-k">PERSONAL IDENTITY, FAST-FILL &amp; STAY PREFERENCES</div>
              <h2 style="font-family:var(--font-heading);font-size:1.5rem;">Profile &amp; Room Preferences</h2>
              <p style="font-size:0.84rem;color:var(--white-muted);margin-top:4px;">
                ${isGoogleUser
                  ? 'Stored privately in your own Google account. Auto-fills every booking and Express Pre-Check-In.'
                  : 'Stored privately on this device. Auto-fills every booking and Express Pre-Check-In across Dodoma, Mbeya, and Dar es Salaam.'}
              </p>
            </div>
          </div>

          <form id="dashProfilePrefsForm">
            <div class="pref-section-box">
              <h4>1. Personal &amp; Contact Information</h4>
              <div class="ilo-form-grid">
                <div class="ilo-form-group">
                  <label for="prefName">Full Legal Name</label>
                  <input id="prefName" type="text" maxlength="120" value="${esc(displayName)}" placeholder="Your full name" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefPhone">Phone / WhatsApp</label>
                  <input id="prefPhone" type="tel" maxlength="40" value="${esc(phoneVal)}" placeholder="e.g. 0744 306 626" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefEmail">Email Address</label>
                  <input id="prefEmail" type="email" maxlength="160" value="${esc(emailVal)}" ${guest.email ? 'readonly' : ''} placeholder="yourname@gmail.com" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefHomeCity">Home City / Region</label>
                  <input id="prefHomeCity" type="text" maxlength="100" value="${esc(prefill?.homeCity || '')}" placeholder="e.g. Arusha, Tanzania" />
                </div>
                <div class="ilo-form-group full">
                  <label for="prefEmergency">Emergency Contact (Optional)</label>
                  <input id="prefEmergency" type="text" maxlength="120" value="${esc(prefill?.emergencyContact || '')}" placeholder="Name & phone for emergency use only" />
                </div>
              </div>
            </div>

            <div class="pref-section-box">
              <h4>2. Express Check-In ID Fast-Fill &amp; Corporate Folio (Private to Your Google Drive / Device)</h4>
              <div class="ilo-form-grid">
                <div class="ilo-form-group">
                  <label for="prefNationality">Nationality / Citizenship</label>
                  <input id="prefNationality" type="text" maxlength="80" value="${esc(prefill?.nationality || '')}" placeholder="e.g. Tanzanian" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefIdType">ID Document Type</label>
                  <select id="prefIdType">
                    ${['', 'National ID (NIDA)', 'Passport', "Driver's License", 'East African ID', 'Resident Permit'].map(t =>
                      `<option value="${esc(t)}" ${(prefill?.idType || '') === t ? 'selected' : ''}>${t || 'Select Document Type'}</option>`
                    ).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefIdNumber">ID / Passport Number</label>
                  <input id="prefIdNumber" type="text" maxlength="60" value="${esc(prefill?.idNumber || '')}" placeholder="Pre-fills Digital Registration Cards" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefVehiclePlate">Vehicle Plate (Guarded Parking Fast-Entry)</label>
                  <input id="prefVehiclePlate" type="text" maxlength="24" value="${esc(prefill?.vehiclePlate || '')}" placeholder="e.g. T 412 DKL" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefCompanyName">Company / Organization Name (For Receipt/Folio)</label>
                  <input id="prefCompanyName" type="text" maxlength="120" value="${esc(prefill?.companyName || '')}" placeholder="Optional — printed on itemized TZS Folio" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefCompanyTin">Company TIN / Tax ID (Optional)</label>
                  <input id="prefCompanyTin" type="text" maxlength="40" value="${esc(prefill?.companyTin || '')}" placeholder="e.g. 123-456-789" />
                </div>
              </div>
            </div>

            <div class="pref-section-box">
              <h4>3. Room, Sleep &amp; Stay Preferences (Auto-Applied When Booking)</h4>
              <div class="ilo-form-grid">
                <div class="ilo-form-group">
                  <label for="prefBranch">Preferred Lodge Branch</label>
                  <select id="prefBranch">
                    <option value="" ${!prefill?.preferredBranch ? 'selected' : ''}>Any Branch</option>
                    <option value="dodoma" ${prefill?.preferredBranch === 'dodoma' ? 'selected' : ''}>Dodoma</option>
                    <option value="mbeya" ${prefill?.preferredBranch === 'mbeya' ? 'selected' : ''}>Mbeya</option>
                    <option value="dar" ${prefill?.preferredBranch === 'dar' ? 'selected' : ''}>Dar es Salaam</option>
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefTier">Preferred Room Style</label>
                  <select id="prefTier">
                    ${[
                      ['', 'Any Tier'],
                      ['standard', 'Standard Room'],
                      ['comfort', 'Comfort Room (Mbeya)'],
                      ['executive', 'Executive Suite'],
                      ['deluxe', 'Deluxe Suite (Dar)'],
                      ['queen', 'Royal Queen Suite (Dodoma)'],
                      ['prince', 'Royal Prince Suite (Dodoma)'],
                      ['king', 'Royal King Suite (Dodoma)'],
                    ].map(([val, lbl]) => `<option value="${val}" ${(prefill?.preferredTier || '') === val ? 'selected' : ''}>${lbl}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefGuests">Default Guests</label>
                  <select id="prefGuests">
                    ${[1, 2, 3, 4].map(n => `<option value="${n}" ${(Number(prefill?.defaultGuests) || 2) === n ? 'selected' : ''}>${n} Guest${n > 1 ? 's' : ''}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefEta">Usual Arrival Time</label>
                  <input id="prefEta" type="time" value="${esc(prefill?.defaultEta || '13:00')}" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefBed">Bed Setup</label>
                  <select id="prefBed">
                    ${['', 'King Bed', 'Queen Bed', 'Twin Beds'].map(v => `<option value="${esc(v)}" ${(prefill?.bedPreference || '') === v ? 'selected' : ''}>${v || 'No Preference'}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefFloor">Floor &amp; Quietness</label>
                  <select id="prefFloor">
                    ${['', 'Ground Floor (Easy Access)', 'Upper Floor (Quiet / Skyline)', 'Away from Corridor'].map(v => `<option value="${esc(v)}" ${(prefill?.floorPreference || '') === v ? 'selected' : ''}>${v || 'No Preference'}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefPillow">Pillow Preference</label>
                  <select id="prefPillow">
                    ${['', 'Extra Firm', 'Extra Soft', 'Extra Pillows (4+)', 'Hypoallergenic'].map(v => `<option value="${esc(v)}" ${(prefill?.pillowPreference || '') === v ? 'selected' : ''}>${v || 'Standard Pillows'}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefClimate">Room Climate Setup</label>
                  <select id="prefClimate">
                    ${['', 'Pre-Cool AC Before Arrival', 'Warm / Mild Setting', 'Natural Window Airflow'].map(v => `<option value="${esc(v)}" ${(prefill?.climatePreference || '') === v ? 'selected' : ''}>${v || 'Standard Climate'}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefHousekeeping">Housekeeping Cadence</label>
                  <select id="prefHousekeeping">
                    ${['', 'Daily Refresh (Morning)', 'Daily Refresh (Afternoon)', 'Privacy / DND Unless Requested'].map(v => `<option value="${esc(v)}" ${(prefill?.housekeepingPref || '') === v ? 'selected' : ''}>${v || 'Standard Daily Housekeeping'}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefCheckinTiming">Arrival &amp; Departure Timing</label>
                  <select id="prefCheckinTiming">
                    ${['', 'Standard Check-In (13:00 EAT)', 'Early Check-In Requested (Subject to Room Ready)', 'Late Evening Arrival (20:00+ EAT)', 'Late Check-Out Requested (If Available)'].map(v => `<option value="${esc(v)}" ${(prefill?.checkinTimingPref || '') === v ? 'selected' : ''}>${v || 'Standard Timing'}</option>`).join('')}
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefDietary">Dietary / Dining Note</label>
                  <input id="prefDietary" type="text" maxlength="160" value="${esc(prefill?.dietaryNote || '')}" placeholder="e.g. Halal, Vegetarian, Nut allergy" />
                </div>
                <div class="ilo-form-group">
                  <label for="prefAccess">Accessibility / Mobility Note</label>
                  <input id="prefAccess" type="text" maxlength="160" value="${esc(prefill?.accessibilityNote || '')}" placeholder="e.g. Step-free ground floor access" />
                </div>
                <div class="ilo-form-group full">
                  <label for="prefRequests">Standing Special Request Note</label>
                  <input id="prefRequests" type="text" maxlength="300" value="${esc(prefill?.specialRequests || '')}" placeholder="e.g. Early check-in if available, bottled water" />
                </div>
              </div>
              <div class="pref-comm-row">
                <label class="ilo-check-row"><input id="prefCommWa" type="checkbox" ${prefill?.commPrefs?.whatsapp !== false ? 'checked' : ''} /><span>WhatsApp Check-In Updates</span></label>
                <label class="ilo-check-row"><input id="prefCommEmail" type="checkbox" ${prefill?.commPrefs?.email !== false ? 'checked' : ''} /><span>Email Folios &amp; Receipts</span></label>
                <label class="ilo-check-row"><input id="prefCommSms" type="checkbox" ${prefill?.commPrefs?.sms ? 'checked' : ''} /><span>SMS Arrival Alerts</span></label>
              </div>
            </div>

            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:14px;">
              <button type="submit" id="saveAllPrefsBtn" class="btn btn-primary">
                ${isGoogleUser ? 'Save Profile & Preferences to Google Account' : 'Save Profile & Preferences on Device'}
              </button>
              <span id="prefSaveFeedback" style="font-size:0.82rem;color:var(--white-muted);"></span>
            </div>
          </form>
        </div>

        <div class="portal-card">
          <div class="ilo-meta-k">CO-TRAVELERS FOR FASTER GROUP CHECK-IN</div>
          <h3 style="font-family:var(--font-heading);font-size:1.35rem;margin-bottom:12px;">Saved Travel Companions (${companions.length})</h3>
          <div id="companionsList" class="companions-grid">
            ${companions.length ? companions.map(c => `
              <div class="companion-chip-card">
                <div>
                  <strong>${esc(c.name)}</strong>
                  <div style="font-size:0.76rem;color:var(--white-muted);">${esc(c.relationship || 'Companion')}${c.phone ? ` · ${esc(c.phone)}` : ''}${c.idHint ? ` · ${esc(c.idHint)}` : ''}</div>
                </div>
                <button type="button" class="ilo-copy-btn" data-remove-companion="${esc(c.id)}">Remove</button>
              </div>
            `).join('') : `<p style="font-size:0.84rem;color:var(--white-muted);">Save frequent co-travelers (family or colleagues) to pre-fill Express Pre-Check-In in one tap.</p>`}
          </div>
          <form id="addCompanionForm" class="ilo-form-grid" style="margin-top:14px;">
            <div class="ilo-form-group">
              <label for="compName">Companion Name *</label>
              <input id="compName" type="text" required maxlength="100" placeholder="e.g. Juma Hassan" />
            </div>
            <div class="ilo-form-group">
              <label for="compPhone">Phone (Optional)</label>
              <input id="compPhone" type="tel" maxlength="40" placeholder="07..." />
            </div>
            <div class="ilo-form-group">
              <label for="compRel">Relationship</label>
              <select id="compRel">
                <option value="Spouse / Partner">Spouse / Partner</option>
                <option value="Family">Family</option>
                <option value="Colleague">Colleague</option>
                <option value="Friend">Friend</option>
              </select>
            </div>
            <div class="ilo-form-group">
              <label for="compIdHint">ID / Passport Ref (Optional)</label>
              <input id="compIdHint" type="text" maxlength="48" placeholder="e.g. NIDA ****4821" />
            </div>
            <div class="ilo-form-group full" style="display:flex;justify-content:flex-end;">
              <button type="submit" class="btn btn-outline" style="padding:11px 16px;">+ Save Companion</button>
            </div>
          </form>
        </div>

        <div class="portal-card">
          <div class="ilo-meta-k">PRIVACY &amp; PORTABILITY</div>
          <h3 style="font-family:var(--font-heading);font-size:1.3rem;margin-bottom:8px;">Privacy &amp; Data Controls</h3>
          <p style="font-size:0.84rem;color:var(--white-muted);margin-bottom:14px;">Download a portable copy of your saved profile, preferences, and stays, or clear saved data from this browser anytime.</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button type="button" id="prefExportVaultBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.8rem;">Export My Data (.json)</button>
            <button type="button" id="prefClearCacheBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.8rem;opacity:0.82;">Clear Saved Browser Data</button>
          </div>
        </div>
      `;
    }

    function renderBookTab(ctx) {
      const { prefill } = ctx;
      const savedSet = new Set(passApi.getSavedBranches());
      const activeSlug = state.quickBookBranch || prefill?.preferredBranch || 'dodoma';
      const hotelCards = ['dodoma', 'mbeya', 'dar'].map(slug => {
        const meta = BRANCH_META[slug];
        const live = state.hotels.find(h => h.slug === slug);
        const isFav = savedSet.has(slug);
        const isSel = activeSlug === slug;
        return `
          <div class="saved-lodge-card ${isSel ? 'active' : ''}">
            <div class="saved-lodge-head">
              <div>
                <div class="ilo-meta-k">${esc(live?.city || meta.shortName)}</div>
                <h4>${esc(live?.name || meta.name)}</h4>
              </div>
              <button type="button" class="fav-star-btn ${isFav ? 'starred' : ''}" data-fav-branch="${slug}" title="${isFav ? 'Remove from Saved Lodges' : 'Save Lodge'}">
                ${isFav ? '★ Saved' : '☆ Save'}
              </button>
            </div>
            <div class="saved-lodge-meta">
              <span>${esc(meta.checkinNote)}</span>
              ${live ? `<span>From <strong>${formatTzs(live.minPriceTzs)}</strong>/night</span>` : ''}
            </div>
            <div class="saved-lodge-actions">
              <button type="button" class="btn ${isSel ? 'btn-primary' : 'btn-outline'}" style="padding:8px 14px;font-size:0.76rem;flex:1;justify-content:center;" data-pick-qb-branch="${slug}">
                ${isSel ? 'Selected Below ✓' : 'Check Availability'}
              </button>
              <a href="/${slug}" class="btn btn-outline" style="padding:8px 12px;font-size:0.76rem;">Tour &amp; Video</a>
            </div>
          </div>
        `;
      }).join('');

      const avail = state.quickBookData;
      const qbDur = daysBetween(state.quickBookCi, state.quickBookCo);
      const preferredTierSlug = state.preferredRebookTier || prefill?.preferredTier || '';
      const sortedTiers = avail ? [...(avail.tiers || [])].sort((a, b) => {
        const aPref = a.slug === preferredTierSlug ? 1 : 0;
        const bPref = b.slug === preferredTierSlug ? 1 : 0;
        return bPref - aPref;
      }) : [];

      const availGridHtml = avail
        ? sortedTiers.map(tier => {
          const open = tier.availableCount > 0;
          const selectedRoomId = state.quickBookSelectedRoom[tier.slug] || tier.availableRooms?.[0]?.id || '';
          const chosenRoom = tier.availableRooms?.find(r => r.id === selectedRoomId) || tier.availableRooms?.[0] || null;
          const nightly = chosenRoom?.priceTzs || tier.priceTzs;
          const isPrefTier = Boolean(preferredTierSlug && tier.slug === preferredTierSlug);
          const groups = groupRoomsByFloor(tier.rooms || []);
          return `
            <div class="avail-tier-card ${isPrefTier ? 'pref-tier' : ''}">
              <div class="avail-tier-photo">
                <img src="${esc(withMediaVer(tier.photos?.[0] || avail.hotel.heroImage))}" alt="${esc(tier.name)}" loading="lazy" />
                <span class="avail-tier-badge">${isPrefTier ? '★ YOUR PREFERRED · ' : ''}${esc(tier.categoryLabel)}</span>
                <span class="avail-tier-count ${!open ? 'soldout' : ''}">
                  ${open ? 'Available' : 'Sold Out'}
                </span>
              </div>
              <div class="avail-tier-body">
                <h4>${esc(tier.name)}</h4>
                <div class="avail-tier-price">
                  <span class="nightly">${formatTzs(nightly)} <small style="font-size:0.7rem;color:var(--white-muted);">/ night</small></span>
                  <span class="total">${formatTzs(nightly * avail.nights)} (${avail.nights}n)</span>
                </div>
                <p class="avail-tier-desc">${esc(tier.description)}</p>
                ${groups.map(([fl, rms]) => `
                  <div class="floor-room-group">
                    <span class="floor-group-label">${esc(fl)}</span>
                    <div class="avail-room-chips">
                      ${rms.map(r => {
                        const match = floorMatchesPref(r.floor, prefill?.floorPreference);
                        return `
                          <button type="button" class="room-chip ${chosenRoom?.id === r.id ? 'selected' : ''} ${match ? 'pref-match' : ''}" data-qb-tier="${esc(tier.slug)}" data-qb-room="${esc(r.id)}" ${!r.available ? 'disabled' : ''}>
                            <span>${match ? '★ ' : ''}${esc(r.name)}</span>
                          </button>
                        `;
                      }).join('')}
                    </div>
                  </div>
                `).join('')}
                <button type="button" class="btn btn-primary" style="width:100%;justify-content:center;margin-top:6px;" data-qb-book="${esc(tier.slug)}" ${!open ? 'disabled' : ''}>
                  ${open ? `Book ${chosenRoom ? `Room ${esc(chosenRoom.name)}` : esc(tier.name)} &rarr;` : 'Sold Out'}
                </button>
              </div>
            </div>
          `;
        }).join('')
        : `<p style="color:var(--white-muted);padding:16px 0;">Checking available rooms...</p>`;

      return `
        <div class="portal-card" style="margin-bottom:22px;">
          <div class="ilo-meta-k">SAVED DESTINATIONS &amp; ROOM RESERVATIONS</div>
          <h2 style="font-family:var(--font-heading);font-size:1.5rem;margin-bottom:14px;">Our 3 Tanzania Lodges</h2>
          <div class="saved-lodges-grid">${hotelCards}</div>
        </div>

        <div class="portal-card">
          <div class="avail-widget-header" style="margin-bottom:18px;">
            <div>
              <span class="branch-live-pill"><span class="live-dot"></span> ${avail ? ((avail.totalAvailableCount || 0) > 0 ? `Rooms Available in ${esc(avail.hotel.city)}` : 'Sold Out for Selected Dates') : 'Instant Room Availability'}</span>
              <h3 style="font-family:var(--font-heading);font-size:1.4rem;">Instant Booking</h3>
              <p style="font-size:0.84rem;color:var(--white-muted);">Pre-filled automatically from your Guest Profile &amp; Room Preferences.</p>
            </div>
            <div class="avail-controls">
              <div class="live-search-field">
                <label for="qbBranch">Lodge</label>
                <select id="qbBranch">
                  <option value="dodoma" ${activeSlug === 'dodoma' ? 'selected' : ''}>Dodoma</option>
                  <option value="mbeya" ${activeSlug === 'mbeya' ? 'selected' : ''}>Mbeya</option>
                  <option value="dar" ${activeSlug === 'dar' ? 'selected' : ''}>Dar es Salaam</option>
                </select>
              </div>
              <div class="live-search-field">
                <label for="qbCi">Check-In</label>
                <input id="qbCi" type="date" min="${esc(todayIso())}" value="${esc(state.quickBookCi)}" />
              </div>
              <div class="live-search-field">
                <label for="qbCo">Check-Out</label>
                <input id="qbCo" type="date" min="${esc(addDaysIso(state.quickBookCi, 1))}" value="${esc(state.quickBookCo)}" />
              </div>
              <div class="live-search-field">
                <label for="qbGuests">Guests</label>
                <select id="qbGuests">
                  ${[1, 2, 3, 4].map(g => `<option value="${g}" ${Number(state.quickBookGuests) === g ? 'selected' : ''}>${g} Guest${g > 1 ? 's' : ''}</option>`).join('')}
                </select>
              </div>
              <button type="button" id="qbSearchBtn" class="live-search-submit">Refresh Rooms</button>
            </div>
            <div class="duration-chips" role="group" aria-label="Quick stay duration" style="width:100%;margin-top:8px;">
              <span style="font-size:0.72rem;color:var(--white-muted);">Quick Stay:</span>
              ${[1, 2, 3, 5].map(n => `<button type="button" class="ilo-mini-chip ${qbDur === n ? 'active' : ''}" data-qb-nights="${n}">${n} Night${n > 1 ? 's' : ''}</button>`).join('')}
              <span class="floor-legend"><span><i class="legend-dot open"></i> Available</span><span><i class="legend-dot selected"></i> Selected</span><span><i class="legend-dot busy"></i> Booked / OOO</span>${prefill?.floorPreference ? `<span>★ Matches Floor Pref</span>` : ''}</span>
            </div>
          </div>
          <div class="avail-tier-grid" id="qbTierGrid">${availGridHtml}</div>
        </div>
      `;
    }

    function enforcePortalRolloverDates() {
      const minIso = todayIso();
      let changed = false;
      if (!state.quickBookCi || state.quickBookCi < minIso) {
        const prevCi = state.quickBookCi;
        const prevCo = state.quickBookCo;
        const rawN = prevCi && prevCo ? Math.round((Date.parse(`${prevCo}T12:00:00Z`) - Date.parse(`${prevCi}T12:00:00Z`)) / 86_400_000) : 1;
        const keepN = Number.isFinite(rawN) && rawN >= 1 && rawN <= 60 ? rawN : 1;
        state.quickBookCi = minIso;
        state.quickBookCo = addDaysIso(minIso, keepN);
        state.quickBookData = null;
        changed = true;
      } else if (!state.quickBookCo || state.quickBookCo <= state.quickBookCi) {
        state.quickBookCo = addDaysIso(state.quickBookCi, 1);
        state.quickBookData = null;
        changed = true;
      }
      return changed;
    }

    async function loadQuickBookAvailability(slugOverride = null) {
      const slug = slugOverride || state.quickBookBranch || passApi.getGuestPrefill()?.preferredBranch || 'dodoma';
      state.quickBookBranch = slug;
      enforcePortalRolloverDates();
      const ci = state.quickBookCi || todayIso();
      const co = state.quickBookCo > ci ? state.quickBookCo : addDaysIso(ci, 1);
      state.quickBookCo = co;
      try {
        const res = await fetch(`/api/hotels/${encodeURIComponent(slug)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`);
        const data = await res.json();
        if (res.ok && data?.ok) {
          if (data.businessDayInfo) {
            bookingApi.syncServerClockFromApi?.(data.businessDayInfo);
          }
          if (data.checkInDate && data.checkInDate > state.quickBookCi) {
            state.quickBookCi = data.checkInDate;
            state.quickBookCo = data.checkOutDate || addDaysIso(data.checkInDate, 1);
          }
          state.quickBookData = data;
          if (state.activeTab === 'book') renderDashboard();
        }
      } catch {}
    }

    function renderDashboard() {
      const data = state.session;
      if (!data?.authenticated || !data?.guest || !dashboardRoot) return;

      const guest = data.guest;
      const serverBookings = Array.isArray(data.bookings) ? data.bookings : [];
      const relayHistory = Array.isArray(data.history) ? data.history : [];
      const bookings = getMergedBookings(serverBookings, relayHistory, guest.email || '');
      const devicePasses = passApi.getDevicePasses();
      const accountRefs = new Set(bookings.map(b => String(b.bookingRef || '').toUpperCase()));
      const serverRefs = new Set(serverBookings.map(b => String(b.bookingRef || '').toUpperCase()));
      const deletedSet = new Set(passApi.getDeletedHistoryRefs ? passApi.getDeletedHistoryRefs(guest.email || '') : []);
      const unlinked = devicePasses.filter(p => {
        const ref = String(p.bookingRef || '').toUpperCase();
        return ref && !accountRefs.has(ref) && !deletedSet.has(ref) && (p.guestPhone || p.guestEmail);
      });

      const prefill = passApi.getGuestPrefill() || {};
      const displayName = prefill?.name || guest.displayName || 'Guest';
      const firstName = String(displayName).trim().split(/\s+/)[0] || 'Guest';
      const initial = firstName.charAt(0).toUpperCase() || 'G';
      const emailVal = guest.email || prefill?.email || '';
      const phoneVal = prefill?.phone || guest.phone || '';
      const isGoogleUser = guest.provider === 'firebase';
      const hasDriveTok = Boolean(vaultApi?.getAccessToken?.(emailVal));
      const syncMeta = vaultApi?.getSyncMeta?.() || {};
      const isSynced = hasDriveTok && syncMeta.status === 'synced';

      const activeStay = bookings.find(b => classifyBooking(b) === 'active') || null;
      const upcoming = sortUpcoming(bookings.filter(b => classifyBooking(b) === 'upcoming'));
      const completed = bookings.filter(b => classifyBooking(b) === 'completed');
      const expired = bookings.filter(b => classifyBooking(b) === 'expired');
      const cancelled = bookings.filter(b => classifyBooking(b) === 'cancelled');
      const historyAll = bookings.filter(b => getLifecycle(b).group === 'history');
      const nextStay = upcoming[0] || null;
      const totalNights = bookings
        .filter(b => {
          const p = getLifecycle(b).phase;
          return p === 'upcoming' || p === 'in_house' || p === 'completed';
        })
        .reduce((s, b) => s + Number(b.nights || 1), 0);
      const activePassCount = upcoming.length + (activeStay ? 1 : 0);
      state.lastPhaseSignature = bookings.map(b => `${b.bookingRef}:${getLifecycle(b).phase}`).join('|');

      const ctx = {
        guest,
        bookings,
        serverBookings,
        relayHistory,
        serverRefs,
        prefill,
        displayName,
        firstName,
        emailVal,
        phoneVal,
        isGoogleUser,
        hasDriveTok,
        isSynced,
        activeStay,
        upcoming,
        completed,
        expired,
        cancelled,
        historyAll,
        past: completed,
        nextStay,
        totalNights,
        unlinked,
      };

      let mainHtml = '';
      if (state.activeTab === 'overview') mainHtml = renderOverviewTab(ctx);
      else if (state.activeTab === 'stays') mainHtml = renderStaysTab(ctx);
      else if (state.activeTab === 'passes') mainHtml = renderPassesTab(ctx);
      else if (state.activeTab === 'preferences') mainHtml = renderPreferencesTab(ctx);
      else mainHtml = renderBookTab(ctx);

      dashboardRoot.innerHTML = `
        <div class="dash-identity-header">
          <div class="dash-user-meta">
            <div class="dash-avatar">${esc(initial)}</div>
            <div>
              <h1 class="dash-user-title">${esc(displayName)}</h1>
              <div style="font-size:0.84rem;color:var(--white-muted);">${esc([emailVal, phoneVal].filter(Boolean).join(' · ') || 'Personal Guest Profile')}</div>
            </div>
          </div>

          <div class="dash-header-right">
            <div class="dash-header-actions">
              <button type="button" id="dashLogoutBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;">Sign Out</button>
            </div>
          </div>
        </div>

        ${state.headerAlert ? `
          <div class="ilo-alert ${state.headerAlert.kind === 'error' ? 'error' : 'success'} dash-inline-alert" role="status" style="margin-bottom:16px;">
            <span>${esc(state.headerAlert.message)}</span>
            <button type="button" class="ilo-copy-btn" id="dashDismissAlertBtn">Dismiss</button>
          </div>
        ` : ''}

        <div class="dash-shell">
          <aside class="dash-sidebar" aria-label="Guest Account Navigation">
            <nav class="dash-nav-list">
              <button type="button" class="dash-nav-btn ${state.activeTab === 'overview' ? 'active' : ''}" data-dash-tab="overview">
                <span>🏠 Overview</span>
                ${nextStay && daysBetween(todayIso(), nextStay.checkInDate) <= 2 ? `<span class="dash-nav-badge urgent">Soon</span>` : ''}
              </button>
              <button type="button" class="dash-nav-btn ${state.activeTab === 'stays' ? 'active' : ''}" data-dash-tab="stays">
                <span>📅 My Stays &amp; Check-In</span>
                ${upcoming.length + (activeStay ? 1 : 0) > 0 ? `<span class="dash-nav-badge">${upcoming.length + (activeStay ? 1 : 0)}</span>` : ''}
              </button>
              <button type="button" class="dash-nav-btn ${state.activeTab === 'passes' ? 'active' : ''}" data-dash-tab="passes">
                <span>🎫 QR Passes &amp; Folios</span>
                ${activePassCount > 0 ? `<span class="dash-nav-badge">${activePassCount}</span>` : ''}
              </button>
              <button type="button" class="dash-nav-btn ${state.activeTab === 'preferences' ? 'active' : ''}" data-dash-tab="preferences">
                <span>⚙️ Profile &amp; Preferences</span>
              </button>
              <button type="button" class="dash-nav-btn ${state.activeTab === 'book' ? 'active' : ''}" data-dash-tab="book">
                <span>⚡ Quick Book &amp; Lodges</span>
              </button>
            </nav>

            <div class="dash-sidebar-concierge">
              <div class="ilo-meta-k" style="margin-bottom:8px;">24/7 RECEPTION DESKS</div>
              <a href="tel:0744306626">📍 Dodoma: 0744 306 626</a>
              <a href="tel:0767306626">📍 Mbeya: 0767 306 626</a>
              <a href="tel:0759306656">📍 Dar Airport: 0759 306 656</a>
            </div>
          </aside>

          <div class="dash-workspace" id="dashWorkspace">
            ${mainHtml}
          </div>
        </div>
      `;

      wireDashboardEvents(ctx);
      schedulePortalLifecycleTimer?.(bookings);
    }

    function wireDashboardEvents(ctx) {
      const workspace = document.getElementById('dashWorkspace');
      if (!workspace) return;

      dashboardRoot.querySelectorAll('[data-dash-tab], [data-jump-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
          const nextTab = btn.dataset.dashTab || btn.dataset.jumpTab;
          if (!VALID_TABS.has(nextTab)) return;
          state.activeTab = nextTab;
          setUrlTabHash(nextTab);
          if (nextTab === 'book' && !state.quickBookData) loadQuickBookAvailability();
          renderDashboard();
        });
      });

      document.getElementById('dashLogoutBtn')?.addEventListener('click', async () => {
        vaultApi?.clearAccessToken?.();
        if (fbCfg) {
          try {
            const { auth, authMod } = await getFirebaseClient();
            await authMod.signOut(auth);
          } catch {}
        }
        await fetch('/api/guest/auth/logout', { method: 'POST' });
        bookingApi.invalidateGuestSession?.();
        await refreshSession();
        await bookingApi.initNavbarGuestPill?.(true);
      });

      document.getElementById('dashDismissAlertBtn')?.addEventListener('click', () => {
        state.headerAlert = null;
        renderDashboard();
      });

      workspace.querySelectorAll('[data-jump-history]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.activeTab = 'stays';
          state.staysFilter = 'history';
          state.historySubFilter = btn.dataset.jumpHistory || 'all';
          setUrlTabHash('stays');
          renderDashboard();
        });
      });
      document.getElementById('staysExportHistoryBtn')?.addEventListener('click', () => {
        const snap = vaultApi?.exportVaultSnapshot?.(ctx.guest) || { passes: ctx.bookings };
        const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ilongostan-booking-history-${todayIso()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      });

      const clearAllHistBtn = document.getElementById('staysClearAllHistoryBtn');
      if (clearAllHistBtn) {
        let armTimer = null;
        clearAllHistBtn.addEventListener('click', async () => {
          if (clearAllHistBtn.dataset.armed !== '1') {
            clearAllHistBtn.dataset.armed = '1';
            clearAllHistBtn.classList.add('btn-danger-confirm');
            clearAllHistBtn.textContent = 'Confirm Clear All?';
            clearTimeout(armTimer);
            armTimer = setTimeout(() => {
              if (clearAllHistBtn.isConnected && clearAllHistBtn.dataset.armed === '1') {
                clearAllHistBtn.dataset.armed = '';
                clearAllHistBtn.classList.remove('btn-danger-confirm');
                clearAllHistBtn.textContent = 'Clear All History';
              }
            }, 5000);
            return;
          }
          clearTimeout(armTimer);
          const refsToDelete = (ctx.historyAll || []).map(b => b.bookingRef).filter(Boolean);
          if (!refsToDelete.length) return;
          clearAllHistBtn.disabled = true;
          clearAllHistBtn.textContent = 'Clearing...';
          const res = await deletePastBookingRecords(refsToDelete, ctx.emailVal || ctx.phoneVal || '');
          if (!res?.ok) {
            state.headerAlert = { kind: 'error', message: res?.error || 'Could not clear history.' };
            renderDashboard();
            return;
          }
          state.headerAlert = {
            kind: 'success',
            message: `Removed ${refsToDelete.length} past booking record${refsToDelete.length === 1 ? '' : 's'} from your history.`,
          };
          renderDashboard();
        });
      }

      workspace.querySelectorAll('[data-history-sub]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.historySubFilter = btn.dataset.historySub || 'all';
          renderDashboard();
        });
      });

      const histSearchEl = document.getElementById('dashHistorySearchInput');
      if (histSearchEl) {
        histSearchEl.addEventListener('input', e => {
          state.historySearch = e.target.value || '';
          const caret = e.target.selectionStart;
          renderDashboard();
          const nextEl = document.getElementById('dashHistorySearchInput');
          if (nextEl) {
            nextEl.focus();
            if (typeof caret === 'number') {
              try { nextEl.setSelectionRange(caret, caret); } catch {}
            }
          }
        });
      }

      document.getElementById('linkDevicePassesBtn')?.addEventListener('click', async e => {
        e.currentTarget.disabled = true;
        e.currentTarget.textContent = 'Linking...';
        for (const p of ctx.unlinked) {
          await fetch('/api/guest/link-pass', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bookingRef: p.bookingRef, contact: p.guestPhone || p.guestEmail }),
          }).catch(() => {});
        }
        bookingApi.invalidateGuestSession?.();
        refreshSession();
      });

      workspace.querySelectorAll('[data-hero-pass]').forEach(btn => {
        btn.addEventListener('click', () => {
          const ref = String(btn.dataset.heroPass || '').toUpperCase();
          const b = ctx.bookings.find(x => String(x.bookingRef).toUpperCase() === ref);
          if (b) {
            bookingApi.openSavedPassModal(b, {
              hideHubCta: true,
              isServerLive: ctx.serverRefs.has(ref),
            });
          }
        });
      });

      workspace.querySelectorAll('[data-hero-checkin]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = ctx.bookings.find(x => String(x.bookingRef).toUpperCase() === String(btn.dataset.heroCheckin || '').toUpperCase());
          if (b) openExpressCheckinModal(b, () => refreshSession());
        });
      });

      workspace.querySelectorAll('[data-readiness-action]').forEach(btn => {
        btn.addEventListener('click', () => {
          const action = btn.dataset.readinessAction;
          const ref = String(btn.dataset.readinessRef || '').toUpperCase();
          if (action === 'preferences') {
            state.activeTab = 'preferences';
            setUrlTabHash('preferences');
            renderDashboard();
            return;
          }
          const b = ctx.bookings.find(x => String(x.bookingRef).toUpperCase() === ref);
          if (b) openExpressCheckinModal(b, () => refreshSession());
        });
      });

      const ovCi = document.getElementById('ovCi');
      const ovCo = document.getElementById('ovCo');
      if (ovCi && ovCo) {
        let ovDatePicker = { sync() {} };
        const syncOvDates = () => {
          const minIso = todayIso();
          ovCi.min = minIso;
          if (!ovCi.value || ovCi.value < minIso) ovCi.value = minIso;
          ovCo.min = addDaysIso(ovCi.value, 1);
          if (ovCo.value <= ovCi.value) ovCo.value = addDaysIso(ovCi.value, 1);
          state.quickBookCi = ovCi.value;
          state.quickBookCo = ovCo.value;
          ovDatePicker.sync();
        };
        ovCi.addEventListener('input', syncOvDates);
        ovCi.addEventListener('change', syncOvDates);
        ovCo.addEventListener('change', () => {
          const minIso = todayIso();
          if (ovCi.value < minIso) ovCi.value = minIso;
          if (ovCo.value <= ovCi.value) ovCo.value = addDaysIso(ovCi.value, 1);
          state.quickBookCi = ovCi.value;
          state.quickBookCo = ovCo.value;
          ovDatePicker.sync();
        });
        ovDatePicker = bookingApi.attachDateRangePicker?.({
          checkInEl: ovCi,
          checkOutEl: ovCo,
          variant: 'field',
          onRangeApplied: (ci, co) => {
            state.quickBookCi = ci;
            state.quickBookCo = co;
          },
        }) || { sync() {} };
        workspace.querySelectorAll('[data-ov-nights]').forEach(chip => {
          chip.addEventListener('click', () => {
            const minIso = todayIso();
            const n = Math.max(1, Number(chip.dataset.ovNights || 1));
            const ci = ovCi.value >= minIso ? ovCi.value : minIso;
            ovCi.min = minIso;
            ovCi.value = ci;
            ovCo.min = addDaysIso(ci, 1);
            ovCo.value = addDaysIso(ci, n);
            state.quickBookCi = ci;
            state.quickBookCo = ovCo.value;
            ovDatePicker.sync();
            workspace.querySelectorAll('[data-ov-nights]').forEach(b => b.classList.toggle('active', b === chip));
          });
        });
      }
      document.getElementById('dashQuickSearchForm')?.addEventListener('submit', e => {
        e.preventDefault();
        const minIso = todayIso();
        const rawOvCi = document.getElementById('ovCi')?.value || minIso;
        state.quickBookBranch = document.getElementById('ovBranch')?.value || 'dodoma';
        state.quickBookCi = rawOvCi >= minIso ? rawOvCi : minIso;
        const rawOvCo = document.getElementById('ovCo')?.value || '';
        state.quickBookCo = rawOvCo > state.quickBookCi ? rawOvCo : addDaysIso(state.quickBookCi, 1);
        state.quickBookData = null;
        state.activeTab = 'book';
        setUrlTabHash('book');
        renderDashboard();
        loadQuickBookAvailability(state.quickBookBranch);
      });

      workspace.querySelectorAll('[data-stays-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.staysFilter = btn.dataset.staysFilter;
          renderDashboard();
        });
      });

      document.getElementById('dashLinkBookingForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        const fb = document.getElementById('dashLinkFeedback');
        const btn = document.getElementById('dashLinkBtn');
        const bookingRef = document.getElementById('dashLinkRef')?.value.trim().toUpperCase() || '';
        const contact = document.getElementById('dashLinkContact')?.value.trim() || '';
        btn.disabled = true;
        btn.textContent = 'Linking...';
        fb.innerHTML = '';
        try {
          const res = await fetch('/api/guest/link-pass', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bookingRef, contact }),
          });
          const d = await res.json();
          if (!res.ok) throw new Error(d?.error || 'Could not link booking');
          passApi.appendVaultActivity({ kind: 'link', bookingRef, title: `Linked booking ${bookingRef}`, detail: 'Synced to Guest Account' });
          state.staysFilter = 'upcoming';
          bookingApi.invalidateGuestSession?.();
          await refreshSession();
        } catch (err) {
          fb.innerHTML = `<div class="ilo-alert error">${esc(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = 'Find & Link to My Account →';
        }
      });

      wireCardActions(workspace, ctx.bookings, () => refreshSession());

      if (state.activeTab === 'passes') {
        workspace.querySelectorAll('[data-pass-wrap]').forEach(wrap => {
          const ref = String(wrap.dataset.passWrap || '').toUpperCase();
          const b = ctx.bookings.find(x => String(x.bookingRef).toUpperCase() === ref);
          if (b) passApi.wirePassActions(wrap, b);
        });
      }

      document.getElementById('dashProfilePrefsForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        const saveBtn = document.getElementById('saveAllPrefsBtn');
        const statusEl = document.getElementById('prefSaveFeedback');
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';

        const profileOverride = {
          name: document.getElementById('prefName')?.value.trim() || ctx.displayName,
          phone: document.getElementById('prefPhone')?.value.trim() || '',
          email: document.getElementById('prefEmail')?.value.trim() || ctx.emailVal,
          homeCity: document.getElementById('prefHomeCity')?.value.trim() || '',
          emergencyContact: document.getElementById('prefEmergency')?.value.trim() || '',
          nationality: document.getElementById('prefNationality')?.value.trim() || '',
          idType: document.getElementById('prefIdType')?.value || '',
          idNumber: document.getElementById('prefIdNumber')?.value.trim() || '',
          vehiclePlate: document.getElementById('prefVehiclePlate')?.value.trim().toUpperCase() || '',
          companyName: document.getElementById('prefCompanyName')?.value.trim() || '',
          companyTin: document.getElementById('prefCompanyTin')?.value.trim().toUpperCase() || '',
          preferredBranch: document.getElementById('prefBranch')?.value || '',
          preferredTier: document.getElementById('prefTier')?.value || '',
          defaultGuests: Math.min(4, Math.max(1, Number(document.getElementById('prefGuests')?.value || 2) || 2)),
          defaultEta: document.getElementById('prefEta')?.value || '13:00',
          bedPreference: document.getElementById('prefBed')?.value || '',
          floorPreference: document.getElementById('prefFloor')?.value || '',
          pillowPreference: document.getElementById('prefPillow')?.value || '',
          climatePreference: document.getElementById('prefClimate')?.value || '',
          housekeepingPref: document.getElementById('prefHousekeeping')?.value || '',
          checkinTimingPref: document.getElementById('prefCheckinTiming')?.value || '',
          dietaryNote: document.getElementById('prefDietary')?.value.trim() || '',
          accessibilityNote: document.getElementById('prefAccess')?.value.trim() || '',
          specialRequests: document.getElementById('prefRequests')?.value.trim() || '',
          commPrefs: {
            whatsapp: Boolean(document.getElementById('prefCommWa')?.checked),
            email: Boolean(document.getElementById('prefCommEmail')?.checked),
            sms: Boolean(document.getElementById('prefCommSms')?.checked),
          },
        };

        let syncedRemote = false;
        const tok = vaultApi?.getAccessToken?.(ctx.emailVal || ctx.guest?.email || '') || '';
        if (ctx.isGoogleUser && tok && vaultApi) {
          const res = await vaultApi.syncWithGoogleAccount({
            accessToken: tok,
            guest: ctx.guest,
            profileOverride,
            forcePush: true,
          });
          syncedRemote = Boolean(res?.ok);
        }

        const truthfulSource = syncedRemote
          ? 'google_vault'
          : (ctx.isGoogleUser ? 'device_signed_in' : 'device');
        passApi.saveGuestPrefill({ ...profileOverride, source: truthfulSource });
        passApi.appendVaultActivity({
          kind: 'profile',
          title: 'Updated Profile & Room Preferences',
          detail: profileOverride.preferredBranch ? `Preferred lodge: ${profileOverride.preferredBranch.toUpperCase()}` : 'Saved for quick booking',
        });

        if (statusEl) {
          statusEl.innerHTML = syncedRemote
            ? '<span style="color:#6ee7b7;">✓ Saved to your Google profile</span>'
            : '<span style="color:#6ee7b7;">✓ Saved! Preferences will auto-fill every booking &amp; Express Check-In.</span>';
        }
        saveBtn.disabled = false;
        saveBtn.textContent = ctx.isGoogleUser ? 'Save Profile & Preferences to Google Account' : 'Save Profile & Preferences on Device';
        bookingApi.initNavbarGuestPill?.();
      });

      document.getElementById('addCompanionForm')?.addEventListener('submit', e => {
        e.preventDefault();
        const name = document.getElementById('compName')?.value.trim() || '';
        if (!name) return;
        const next = [
          ...passApi.getCompanions(),
          {
            id: `comp_${Date.now()}`,
            name,
            phone: document.getElementById('compPhone')?.value.trim() || '',
            relationship: document.getElementById('compRel')?.value || 'Companion',
            idHint: document.getElementById('compIdHint')?.value.trim() || '',
          },
        ];
        passApi.saveCompanions(next);
        vaultApi?.syncLatestLocalChangesInBackground?.(ctx.guest);
        renderDashboard();
      });

      workspace.querySelectorAll('[data-remove-companion]').forEach(btn => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.removeCompanion;
          const next = passApi.getCompanions().filter(c => c.id !== id);
          passApi.saveCompanions(next);
          vaultApi?.syncLatestLocalChangesInBackground?.(ctx.guest);
          renderDashboard();
        });
      });

      document.getElementById('prefExportVaultBtn')?.addEventListener('click', () => {
        const snap = vaultApi?.exportVaultSnapshot?.(ctx.guest) || {
          profile: passApi.getGuestPrefill(),
          passes: passApi.getDevicePasses(),
          companions: passApi.getCompanions(),
          savedBranches: passApi.getSavedBranches(),
          checkins: passApi.getPreCheckinMap(),
        };
        const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ilongostan-guest-profile-${todayIso()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      });

      const clearCacheBtn = document.getElementById('prefClearCacheBtn');
      if (clearCacheBtn) {
        let armTimer = null;
        clearCacheBtn.addEventListener('click', () => {
          if (clearCacheBtn.dataset.armed !== '1') {
            clearCacheBtn.dataset.armed = '1';
            clearCacheBtn.classList.add('btn-danger-confirm');
            clearCacheBtn.textContent = 'Confirm Clear Saved Data?';
            clearTimeout(armTimer);
            armTimer = setTimeout(() => {
              if (clearCacheBtn.isConnected && clearCacheBtn.dataset.armed === '1') {
                clearCacheBtn.dataset.armed = '';
                clearCacheBtn.classList.remove('btn-danger-confirm');
                clearCacheBtn.textContent = 'Clear Saved Browser Data';
              }
            }, 5000);
            return;
          }
          clearTimeout(armTimer);
          state.skipAutoDeviceSync = true;
          passApi.clearAllDevicePasses();
          if (ctx.emailVal) passApi.clearAccountHistory?.(ctx.emailVal);
          passApi.clearGuestPrefill();
          passApi.clearVaultClientExtras();
          state.headerAlert = { kind: 'success', message: 'Saved browser cache cleared (your Google Account history & active bookings remain safe).' };
          renderDashboard();
          bookingApi.initNavbarGuestPill?.();
        });
      }

      workspace.querySelectorAll('[data-fav-branch]').forEach(btn => {
        btn.addEventListener('click', () => {
          passApi.toggleSavedBranch(btn.dataset.favBranch);
          vaultApi?.syncLatestLocalChangesInBackground?.(ctx.guest);
          renderDashboard();
        });
      });

      workspace.querySelectorAll('[data-pick-qb-branch]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.quickBookBranch = btn.dataset.pickQbBranch;
          state.quickBookData = null;
          renderDashboard();
          loadQuickBookAvailability(state.quickBookBranch);
        });
      });

      const qbCi = document.getElementById('qbCi');
      const qbCo = document.getElementById('qbCo');
      if (qbCi && qbCo) {
        let qbDatePicker = { sync() {} };
        const syncQbDates = () => {
          const minIso = todayIso();
          qbCi.min = minIso;
          state.quickBookCi = qbCi.value >= minIso ? qbCi.value : minIso;
          qbCi.value = state.quickBookCi;
          qbCo.min = addDaysIso(state.quickBookCi, 1);
          if (qbCo.value <= state.quickBookCi) qbCo.value = addDaysIso(state.quickBookCi, 1);
          state.quickBookCo = qbCo.value;
          qbDatePicker.sync();
        };
        qbCi.addEventListener('input', syncQbDates);
        qbCi.addEventListener('change', syncQbDates);
        qbCo.addEventListener('change', () => {
          const minIso = todayIso();
          if (state.quickBookCi < minIso) state.quickBookCi = minIso;
          if (qbCo.value <= state.quickBookCi) qbCo.value = addDaysIso(state.quickBookCi, 1);
          state.quickBookCo = qbCo.value;
          qbDatePicker.sync();
        });
        qbDatePicker = bookingApi.attachDateRangePicker?.({
          checkInEl: qbCi,
          checkOutEl: qbCo,
          variant: 'field',
          onRangeApplied: (ci, co) => {
            state.quickBookCi = ci;
            state.quickBookCo = co;
            loadQuickBookAvailability();
          },
        }) || { sync() {} };
        workspace.querySelectorAll('[data-qb-nights]').forEach(chip => {
          chip.addEventListener('click', () => {
            const minIso = todayIso();
            const n = Math.max(1, Number(chip.dataset.qbNights || 1));
            const ci = qbCi.value >= minIso ? qbCi.value : minIso;
            qbCi.min = minIso;
            qbCi.value = ci;
            qbCo.min = addDaysIso(ci, 1);
            qbCo.value = addDaysIso(ci, n);
            state.quickBookCi = ci;
            state.quickBookCo = qbCo.value;
            qbDatePicker.sync();
            loadQuickBookAvailability();
          });
        });
      }
      document.getElementById('qbBranch')?.addEventListener('change', e => {
        state.quickBookBranch = e.target.value;
        state.quickBookData = null;
        loadQuickBookAvailability(state.quickBookBranch);
      });
      document.getElementById('qbGuests')?.addEventListener('change', e => {
        state.quickBookGuests = Math.min(4, Math.max(1, Number(e.target.value || 2) || 2));
      });
      document.getElementById('qbSearchBtn')?.addEventListener('click', () => loadQuickBookAvailability());

      workspace.querySelectorAll('[data-qb-room]').forEach(chip => {
        chip.addEventListener('click', () => {
          state.quickBookSelectedRoom[chip.dataset.qbTier] = chip.dataset.qbRoom;
          renderDashboard();
        });
      });

      workspace.querySelectorAll('[data-qb-book]').forEach(btn => {
        btn.addEventListener('click', () => {
          const avail = state.quickBookData;
          if (!avail) return;
          const tier = (avail.tiers || []).find(t => t.slug === btn.dataset.qbBook);
          if (!tier || !tier.availableRooms?.length) return;
          const pickedId = state.quickBookSelectedRoom[tier.slug] || tier.availableRooms[0].id;
          const room = tier.availableRooms.find(r => r.id === pickedId) || tier.availableRooms[0];
          bookingApi.openBookingModal({
            hotelSlug: avail.hotel.slug,
            hotelName: avail.hotel.name,
            hotelAddress: avail.hotel.address,
            hotelPhone: avail.hotel.phone,
            hotelWhatsapp: avail.hotel.whatsapp,
            roomTypeSlug: tier.slug,
            roomTypeName: tier.name,
            roomId: room.id,
            roomName: room.name,
            checkInDate: avail.checkInDate,
            checkOutDate: avail.checkOutDate,
            nights: avail.nights,
            guestsCount: state.quickBookGuests,
            pricePerNightTzs: room.priceTzs,
          });
        });
      });
    }

    async function refreshSession() {
      const targetRef = String(params.get('ref') || '').trim().toUpperCase();
      try {
        const data = await bookingApi.getGuestSession(true);
        state.session = data;
        if (data?.authenticated && data?.guest) {
          const enteringDash = dashboardRoot && dashboardRoot.style.display === 'none';
          const serverBookings = Array.isArray(data.bookings) ? data.bookings : [];
          const relayHistory = Array.isArray(data.history) ? data.history : [];
          const guestEmail = String(data.guest.email || '').trim().toLowerCase();
          syncServerBookingsToDevice(serverBookings, relayHistory, guestEmail);
          const mergedAll = getMergedBookings(serverBookings, relayHistory, guestEmail);
          const deepLinkedBooking = (!state.handledInitialRef && targetRef)
            ? mergedAll.find(b => String(b.bookingRef || '').toUpperCase() === targetRef)
            : null;
          if (!state.handledInitialRef && targetRef) {
            state.handledInitialRef = true;
            if (deepLinkedBooking) {
              const dlLc = getLifecycle(deepLinkedBooking);
              if (dlLc.isTerminal || dlLc.group === 'history') {
                state.activeTab = 'stays';
                state.staysFilter = 'history';
              } else {
                state.activeTab = 'passes';
              }
            }
          }
          if (heroSection) heroSection.style.display = 'none';
          if (guestLayout) guestLayout.style.display = 'none';
          if (dashboardRoot) dashboardRoot.style.display = 'block';
          if (state.activeTab === 'book' && !state.quickBookData) loadQuickBookAvailability();
          renderDashboard();
          if (deepLinkedBooking) {
            try {
              bookingApi.openSavedPassModal(deepLinkedBooking, {
                hideHubCta: true,
                isServerLive: serverBookings.some(sb => String(sb.bookingRef || '').toUpperCase() === targetRef),
              });
            } catch {}
          }
          if (enteringDash && typeof window.scrollTo === 'function') {
            window.scrollTo({ top: 0, behavior: 'auto' });
          }
          bookingApi.initNavbarGuestPill?.();
          const activeTok = vaultApi?.getAccessToken?.(guestEmail) || '';
          if (activeTok && !state.skipAutoDeviceSync) {
            syncVaultAndAckRelay(activeTok, data.guest, serverBookings, relayHistory)
              .then(syncRes => {
                if (syncRes?.ok && dashboardRoot && dashboardRoot.style.display !== 'none') {
                  renderDashboard();
                }
              })
              .catch(() => {});
          }
          return;
        }
      } catch {}

      if (heroSection) heroSection.style.display = '';
      if (guestLayout) guestLayout.style.display = '';
      if (dashboardRoot) {
        dashboardRoot.style.display = 'none';
        dashboardRoot.innerHTML = '';
      }
      renderSignedOutDevicePasses();
      renderAuthForms();
      if (!state.handledInitialRef && targetRef) {
        state.handledInitialRef = true;
        const deviceMatch = passApi.getDevicePasses().find(b => String(b.bookingRef || '').toUpperCase() === targetRef);
        if (deviceMatch) {
          bookingApi.openSavedPassModal(deviceMatch, { hideHubCta: false });
        } else {
          document.getElementById('lookupContact')?.focus?.();
        }
      }
      bookingApi.initNavbarGuestPill?.();
    }

    async function runSignedOutLookup(ref, contact) {
      if (!lookupResult) return;
      lookupResult.innerHTML = '<p style="color:var(--white-muted);margin-top:12px;">Searching your reservations...</p>';
      try {
        const res = await fetch(`/api/bookings/lookup?ref=${encodeURIComponent(ref)}&contact=${encodeURIComponent(contact)}`);
        const data = await res.json();
        if (!res.ok || !data?.booking) {
          lookupResult.innerHTML = `<div class="ilo-alert error">${esc(data?.error || 'Booking not found')}</div>`;
          return;
        }
        state.lastLookupQuery = { ref, contact };
        passApi.saveDevicePass(data.booking);
        renderSignedOutDevicePasses();
        lookupResult.innerHTML = `<div style="margin-top:14px;">${renderCompactBookingCard(data.booking, contact)}</div>`;
        wireCardActions(lookupResult, [data.booking], updated => {
          renderSignedOutDevicePasses();
          if (state.lastLookupQuery) {
            runSignedOutLookup(state.lastLookupQuery.ref, state.lastLookupQuery.contact);
          } else if (updated) {
            lookupResult.innerHTML = `<div style="margin-top:14px;">${renderCompactBookingCard(updated, contact)}</div>`;
          }
        });
      } catch {
        lookupResult.innerHTML = '<div class="ilo-alert error">Lookup failed. Please check your connection.</div>';
      }
    }

    if (lookupForm) {
      lookupForm.addEventListener('submit', async e => {
        e.preventDefault();
        const ref = document.getElementById('lookupRef').value.trim();
        const contact = document.getElementById('lookupContact').value.trim();
        await runSignedOutLookup(ref, contact);
      });
    }

    window.addEventListener('hashchange', () => {
      const next = getTabFromHash();
      if (state.session?.authenticated && next !== state.activeTab) {
        state.activeTab = next;
        if (next === 'book' && !state.quickBookData) loadQuickBookAvailability();
        renderDashboard();
      }
    });

    window.addEventListener('ilongostan:booking-updated', () => {
      if (state.session?.authenticated) {
        refreshSession();
        if (state.activeTab === 'book') loadQuickBookAvailability();
      }
    });
    window.addEventListener('ilongostan:vault-synced', () => {
      if (state.session?.authenticated && dashboardRoot && dashboardRoot.style.display !== 'none') {
        renderDashboard();
      }
    });

    const checkPortalRolloverNow = () => {
      const rolloverChanged = enforcePortalRolloverDates();
      let phaseChanged = false;
      if (state.session?.authenticated) {
        const guest = state.session.guest;
        const merged = getMergedBookings(state.session.bookings || [], state.session.history || [], guest?.email || '');
        const nextSig = merged.map(b => `${b.bookingRef}:${getLifecycle(b).phase}`).join('|');
        phaseChanged = nextSig !== (state.lastPhaseSignature || '');
      }
      if ((rolloverChanged || phaseChanged) && state.session?.authenticated) {
        if (state.activeTab === 'book') loadQuickBookAvailability();
        else renderDashboard();
      }
    };
    let portalLifecycleTimer = null;
    function schedulePortalLifecycleTimer(bookingsList = []) {
      if (portalLifecycleTimer) clearTimeout(portalLifecycleTimer);
      const nextMs = lifecycleApi?.nextTransitionMs?.(bookingsList, Date.now());
      if (!Number.isFinite(nextMs)) return;
      const waitMs = Math.max(1000, Math.min(nextMs - Date.now() + 1000, 6 * 3600_000));
      portalLifecycleTimer = setTimeout(() => {
        checkPortalRolloverNow();
      }, waitMs);
      if (typeof portalLifecycleTimer?.unref === 'function') portalLifecycleTimer.unref();
    }
    let portalCutoffTimer = null;
    const schedulePortalCutoffTimer = () => {
      if (portalCutoffTimer) clearTimeout(portalCutoffTimer);
      const waitMs = bookingApi.msUntilNextCutoffEat?.() || 60_000;
      portalCutoffTimer = setTimeout(() => {
        checkPortalRolloverNow();
        schedulePortalCutoffTimer();
      }, waitMs);
      if (typeof portalCutoffTimer?.unref === 'function') portalCutoffTimer.unref();
    };
    bookingApi.registerCutoffRescheduler?.(schedulePortalCutoffTimer);
    schedulePortalCutoffTimer();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkPortalRolloverNow();
    });
    window.addEventListener('focus', checkPortalRolloverNow);
    window.addEventListener('pageshow', checkPortalRolloverNow);
    const portalGuardInterval = setInterval(checkPortalRolloverNow, 30_000);
    if (typeof portalGuardInterval?.unref === 'function') portalGuardInterval.unref();

    loadHotelsSummary().then(() => {
      if (state.session?.authenticated && state.activeTab === 'book') renderDashboard();
    });
    renderSignedOutDevicePasses();
    refreshSession();

    const pendingPortalRedirect = (() => {
      try {
        const flag = window.sessionStorage?.getItem(PORTAL_GOOGLE_REDIRECT_KEY) === '1';
        if (flag) window.sessionStorage?.removeItem(PORTAL_GOOGLE_REDIRECT_KEY);
        return flag;
      } catch {
        return false;
      }
    })();

    if (fbCfg && pendingPortalRedirect) {
      Promise.resolve().then(async () => {
        try {
          const { auth, authMod } = await getFirebaseClient();
          const redirCred = await authMod.getRedirectResult(auth);
          if (redirCred?.user) {
            await completeFirebaseCredential(redirCred, authMod);
            await refreshSession();
          }
        } catch {}
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    initGuestPortal();
  });
})();
