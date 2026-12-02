/* ========================================
   ILONGOSTAN LODGE — Industry-Standard Guest Account Dashboard,
   Express Pre-Check-In, Digital Registration Card & Quick Book Hub
   ======================================== */

(function () {
  'use strict';

  const passApi = window.IlongostanPass;
  const vaultApi = window.IlongostanGoogleVault;
  const bookingApi = window.IlongostanBooking;
  if (!passApi || !bookingApi) return;

  const { esc, formatTzs, BRANCH_META } = passApi;
  const VALID_TABS = new Set(['overview', 'stays', 'passes', 'preferences', 'book']);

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

  function classifyBooking(b) {
    const status = String(b?.status || 'confirmed_unpaid').toLowerCase();
    if (status === 'cancelled') return 'cancelled';
    if (status === 'checked_in') return 'active';
    const today = todayIso();
    if (String(b?.checkOutDate || '') <= today) return 'past';
    return 'upcoming';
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
      quickBookData: null,
      quickBookBranch: '',
      quickBookCi: todayIso(),
      quickBookCo: addDaysIso(todayIso(), 1),
      quickBookGuests: 2,
      quickBookSelectedRoom: {},
      lastLookupQuery: null,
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

    function buildGoogleProvider(authMod, loginHint = '', includeDriveScope = false) {
      const provider = new authMod.GoogleAuthProvider();
      if (includeDriveScope) {
        provider.addScope('https://www.googleapis.com/auth/drive.appdata');
      }
      const custom = { prompt: 'select_account' };
      if (loginHint) custom.login_hint = loginHint;
      provider.setCustomParameters(custom);
      return provider;
    }

    async function completeFirebaseCredential(cred, authMod, { expectDriveScope = false } = {}) {
      const idToken = await cred.user.getIdToken();
      const oauthCred = authMod.GoogleAuthProvider.credentialFromResult(cred);
      const accessToken = expectDriveScope ? (oauthCred?.accessToken || '') : '';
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
      if (data?.guest && passApi.saveGuestPrefill) {
        passApi.saveGuestPrefill({
          name: data.guest.displayName || undefined,
          email: data.guest.email || undefined,
        });
      }
      passApi.appendVaultActivity({
        kind: 'auth',
        title: 'Signed in with Google Account',
        detail: data?.guest?.email || 'Stateless 30-day session active',
      });
      if (accessToken && vaultApi) {
        await vaultApi.syncWithGoogleAccount({ accessToken, guest: data.guest });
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

    function getMergedBookings(serverBookings = []) {
      const byRef = new Map();
      const serverList = Array.isArray(serverBookings) ? serverBookings : [];
      for (const b of serverList) {
        if (!b?.bookingRef) continue;
        byRef.set(String(b.bookingRef).toUpperCase(), b);
        passApi.saveDevicePass(b);
      }
      return Array.from(byRef.values()).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    }

    function renderCompactBookingCard(b, contactHint = '', opts = {}) {
      const badgeColor = b.status === 'cancelled' ? '#fda4af' : (b.status === 'checked_in' ? '#93c5fd' : '#6ee7b7');
      const canModify = b.status !== 'cancelled' && b.status !== 'checked_in';
      const waDigits = String(b.hotelWhatsapp || '').replace(/[^\d]/g, '');
      const whatsappHref = waDigits
        ? `https://wa.me/${waDigits}?text=${encodeURIComponent(`Hello ${b.hotelName}, ref ${b.bookingRef} for Room ${b.roomName}.`)}`
        : '';
      const pre = passApi.getPreCheckin(b.bookingRef);
      const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl)));

      return `
        <div class="booking-history-card" data-ref="${esc(b.bookingRef)}">
          <div style="flex:1;min-width:250px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
              <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${esc(b.bookingRef)}</strong>
              <span class="ilo-status-pill" style="color:${badgeColor};border-color:${badgeColor};">
                ${esc(String(b.status || 'confirmed').replace(/_/g, ' '))}
              </span>
              ${isPreChecked ? `<span class="ilo-status-pill ready">✓ Pre-Checked In</span>` : ''}
              ${opts.deviceSaved ? `<span class="ilo-status-pill muted">Saved on Device</span>` : ''}
            </div>
            <div style="font-size:1.05rem;font-weight:600;">${esc(b.hotelName)} — Room ${esc(b.roomName)}${b.roomFloor ? ` <small style="color:var(--white-muted);font-weight:400;">(${esc(b.roomFloor)})</small>` : ''}</div>
            <div style="font-size:0.86rem;color:var(--white-muted);margin-top:4px;">
              ${esc(b.checkInDate)} &rarr; ${esc(b.checkOutDate)} (${b.nights} night${b.nights > 1 ? 's' : ''}) &bull; <strong>${formatTzs(b.totalTzs)}</strong>
            </div>
            <div style="font-size:0.8rem;color:var(--white-muted);margin-top:3px;">
              Guest: ${esc(b.guestName || 'Guest')} (${esc(b.guestPhone || '')}) ${b.expectedArrivalTime ? `&bull; ETA: <strong>${esc(b.expectedArrivalTime)}</strong>` : ''}
            </div>
            ${canModify ? `
              <div class="portal-eta-row">
                <span style="font-size:0.74rem;color:var(--white-muted);">Update Arrival Time:</span>
                <input type="time" data-eta-input="${esc(b.bookingRef)}" value="${esc(b.expectedArrivalTime || '14:00')}" />
                <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.74rem;" data-eta-save="${esc(b.bookingRef)}" data-contact="${esc(contactHint)}">Save ETA</button>
              </div>
            ` : ''}
            <div data-card-feedback="${esc(b.bookingRef)}"></div>
          </div>
          <div class="portal-card-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-open-pass="${esc(b.bookingRef)}">QR Pass &amp; Folio</button>
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.55);color:var(--gold-light);" data-precheckin-ref="${esc(b.bookingRef)}">${isPreChecked ? 'Edit Pre-Check-In' : 'Express Check-In'}</button>` : ''}
            <button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-ics-ref="${esc(b.bookingRef)}">Calendar (.ics)</button>
            ${whatsappHref ? `<a href="${whatsappHref}" target="_blank" rel="noopener" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;">WhatsApp</a>` : ''}
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-cancel-ref="${esc(b.bookingRef)}" data-contact="${esc(contactHint)}">Cancel</button>` : ''}
            ${opts.deviceSaved ? `<button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.74rem;opacity:0.75;" data-forget-ref="${esc(b.bookingRef)}" title="Remove from this browser only">Forget</button>` : ''}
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
          if (b) bookingApi.openSavedPassModal(b, { hideHubCta: Boolean(state.session?.authenticated) });
        });
      });

      container.querySelectorAll('[data-precheckin-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.precheckinRef || '').toUpperCase());
          if (b) openExpressCheckinModal(b, () => onDone());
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

      container.querySelectorAll('[data-ics-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.icsRef || '').toUpperCase());
          if (b) passApi.downloadCalendarInvite(b);
        });
      });

      container.querySelectorAll('[data-print-folio-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.printFolioRef || '').toUpperCase());
          if (b) passApi.printFolioAndRegistrationCard(b);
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
          const expectedArrivalTime = input?.value || '14:00';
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
            setTimeout(() => onDone(), 400);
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
            passApi.updateDevicePass(ref, { status: 'cancelled' });
            passApi.appendVaultActivity({
              kind: 'cancel',
              bookingRef: ref,
              title: `Cancelled reservation ${ref}`,
              detail: `${b?.hotelName || 'Lodge'} · Room ${b?.roomName || ''}`,
            });
            vaultApi?.syncLatestLocalChangesInBackground?.(state.session?.guest || null);
            await onDone();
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
      const draft = {
        eta: existingPre.eta || booking.expectedArrivalTime || prof.defaultEta || '14:00',
        arrivalMode: existingPre.arrivalMode || (booking.hotelSlug === 'dar' ? 'Flight / JNIA Airport Transfer' : 'Private Vehicle'),
        flightOrTransit: existingPre.flightOrTransit || '',
        parkingNeeded: existingPre.parkingNeeded ?? Boolean(prof.vehiclePlate),
        vehiclePlate: existingPre.vehiclePlate || prof.vehiclePlate || '',
        nationality: existingPre.nationality || prof.nationality || 'Tanzanian',
        idType: existingPre.idType || prof.idType || 'National ID (NIDA)',
        idNumber: existingPre.idNumber || prof.idNumber || '',
        companions: Array.isArray(existingPre.companions) ? [...existingPre.companions] : [],
        roomPrefs: existingPre.roomPrefs || passApi.composePreferenceNotes(prof),
        specialRequests: existingPre.specialRequests || booking.specialRequests || '',
        houseRulesAccepted: Boolean(existingPre.houseRulesAccepted),
        signatureText: existingPre.signatureText || booking.guestName || prof.name || '',
        signatureDataUrl: existingPre.signatureDataUrl || '',
        guestsCount: Number(booking.guestsCount || 1),
      };

      badgeEl.textContent = `${booking.hotelName} • EXPRESS PRE-CHECK-IN`;
      titleEl.textContent = `Check-In Prep — Room ${booking.roomName} (${booking.bookingRef})`;

      function renderWizard() {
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
                  <label for="pcEta">Expected Arrival Time (Syncs to Reception PMS) *</label>
                  <input id="pcEta" type="time" value="${esc(draft.eta)}" />
                  <div class="ilo-chip-presets" style="margin-top:6px;">
                    ${['14:00', '17:00', '20:00', '23:00'].map(t => `<button type="button" class="ilo-mini-chip ${draft.eta === t ? 'active' : ''}" data-eta-preset="${t}">${t}</button>`).join('')}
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
                🔒 Zero-DB Privacy: ID / Passport details stay encrypted inside your personal Google Drive AppData Vault &amp; this device — never stored in our server database.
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
                  <label>Co-Travelers / Accompanying Guests (Optional)</label>
                  ${savedCompanions.length ? `
                    <div class="ilo-chip-presets" style="margin-bottom:8px;">
                      ${savedCompanions.map(c => {
                        const active = compNamesSet.has(c.name.toLowerCase());
                        return `<button type="button" class="ilo-mini-chip ${active ? 'active' : ''}" data-toggle-companion="${esc(c.name)}">${active ? '✓ ' : '+ '}${esc(c.name)}</button>`;
                      }).join('')}
                    </div>
                  ` : ''}
                  <input id="pcCompanionsInput" type="text" maxlength="200" value="${esc(draft.companions.map(c => c.name).join(', '))}" placeholder="Comma-separated names (e.g. Juma Hassan, Sarah Musa)" />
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
                  <label for="pcSpecialReq">Room Preferences &amp; Reception Notes (Synced to Stay)</label>
                  <textarea id="pcSpecialReq" rows="2" maxlength="380" placeholder="Extra pillows, pre-cool AC, quiet floor...">${esc(draft.specialRequests || draft.roomPrefs)}</textarea>
                </div>
              </div>

              <div class="drc-card">
                <div class="drc-title">DIGITAL REGISTRATION CARD &amp; HOUSE POLICY</div>
                <ul>
                  <li><strong>Check-In / Check-Out:</strong> Rooms open from 14:00 EAT; check-out by 11:00 EAT. Late arrivals welcomed 24/7.</li>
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
                  <input id="pcSigText" type="text" maxlength="120" value="${esc(draft.signatureText)}" placeholder="Type your full name as signature" />
                </div>
                <div class="ilo-form-group full">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <label style="margin:0;">Optional Touch / Mouse Signature Pad</label>
                    <button type="button" id="pcClearSig" class="ilo-copy-btn">Clear Pad</button>
                  </div>
                  <canvas id="pcSigCanvas" width="520" height="100" class="drc-sig-canvas"></canvas>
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
            draft.parkingNeeded = Boolean(document.getElementById('pcParkingNeeded')?.checked);
            draft.vehiclePlate = document.getElementById('pcVehiclePlate')?.value.trim().toUpperCase() || '';
          } else if (currentStep === 2) {
            draft.nationality = document.getElementById('pcNationality')?.value.trim() || '';
            draft.guestsCount = Number(document.getElementById('pcGuestsCount')?.value || draft.guestsCount) || 1;
            draft.idType = document.getElementById('pcIdType')?.value || draft.idType;
            draft.idNumber = document.getElementById('pcIdNumber')?.value.trim() || '';
            const rawComp = document.getElementById('pcCompanionsInput')?.value || '';
            draft.companions = rawComp.split(',').map(s => s.trim()).filter(Boolean).slice(0, 8).map(name => ({ name }));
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
            else list.push(name);
            if (inp) inp.value = list.join(', ');
            draft.companions = list.map(n => ({ name: n }));
            btn.classList.toggle('active', idx < 0);
            btn.textContent = `${idx < 0 ? '✓ ' : '+ '}${name}`;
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
            canvas.addEventListener('mousedown', start);
            canvas.addEventListener('mousemove', move);
            window.addEventListener('mouseup', end, { once: false });
            canvas.addEventListener('touchstart', start, { passive: true });
            canvas.addEventListener('touchmove', move, { passive: false });
            canvas.addEventListener('touchend', end);

            document.getElementById('pcClearSig')?.addEventListener('click', () => {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              draft.signatureDataUrl = '';
              drawn = false;
            });
          }

          document.getElementById('pcSubmitBtn')?.addEventListener('click', async () => {
            collectStepInputs();
            const fb = document.getElementById('precheckinFeedback');
            const submitBtn = document.getElementById('pcSubmitBtn');
            if (!draft.houseRulesAccepted || (!draft.signatureText && !drawn && !draft.signatureDataUrl)) {
              fb.innerHTML = `<div class="ilo-alert error">Please check the House Policy acknowledgment and provide your signature.</div>`;
              return;
            }

            submitBtn.disabled = true;
            submitBtn.textContent = 'Syncing Express Check-In with PMS...';
            fb.innerHTML = '';

            const summaryParts = [
              draft.arrivalMode ? `Arrival: ${draft.arrivalMode}` : '',
              draft.flightOrTransit ? `Transit: ${draft.flightOrTransit}` : '',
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
              if (!res.ok) throw new Error(data?.error || 'Could not sync arrival time with reception');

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
                  <strong>✓ Express Pre-Check-In Complete!</strong> Reception at <strong>${esc(booking.hotelName)}</strong> has your arrival time (<strong>${esc(draft.eta)}</strong>) and room notes. Your signed Digital Registration Card is saved privately in your Guest Account.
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
      backdrop.classList.add('open');
      document.body.style.overflow = 'hidden';
    }

    function launchRebookForStay(b) {
      const slug = b.hotelSlug || passApi.resolveBranchMeta(b).slug;
      state.quickBookBranch = slug;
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
        <button type="button" id="modFindRoomsBtn" class="btn btn-primary" style="width:100%;justify-content:center;margin-bottom:14px;">Check Open Rooms for New Dates</button>
        <div id="modRoomsResults"></div>
      `;

      const ciInput = document.getElementById('modCi');
      const coInput = document.getElementById('modCo');
      ciInput?.addEventListener('change', () => {
        coInput.min = addDaysIso(ciInput.value, 1);
        if (coInput.value <= ciInput.value) coInput.value = addDaysIso(ciInput.value, 1);
      });

      async function searchReplacement() {
        const branch = document.getElementById('modBranch').value;
        const ci = ciInput.value;
        const co = coInput.value;
        const out = document.getElementById('modRoomsResults');
        out.innerHTML = `<p style="color:var(--white-muted);font-size:0.86rem;">Checking live PMS rooms for ${esc(ci)} &rarr; ${esc(co)}...</p>`;
        try {
          const res = await fetch(`/api/hotels/${encodeURIComponent(branch)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`);
          const data = await res.json();
          if (!res.ok || !data?.ok) throw new Error(data?.error || 'Could not load rooms');
          const openTiers = (data.tiers || []).filter(t => t.availableCount > 0);
          if (!openTiers.length) {
            out.innerHTML = `<div class="ilo-alert error">No rooms are open for those dates. Try another date range — your current reservation (${esc(b.bookingRef)}) remains untouched.</div>`;
            return;
          }
          out.innerHTML = openTiers.map(tier => {
            const room = tier.availableRooms[0];
            return `
              <div class="booking-history-card" style="padding:14px;margin-bottom:10px;">
                <div>
                  <strong style="color:var(--gold-light);">${esc(tier.name)}</strong>
                  <div style="font-size:0.8rem;color:var(--white-muted);">Room ${esc(room.name)}${room.floor ? ` (${esc(room.floor)})` : ''} · ${formatTzs(room.priceTzs)}/night · ${formatTzs(room.totalNightsTzs)} total</div>
                </div>
                <button type="button" class="btn btn-primary" style="padding:8px 14px;font-size:0.75rem;" data-pick-replace="${esc(tier.slug)}">Select &amp; Replace &rarr;</button>
              </div>
            `;
          }).join('');

          out.querySelectorAll('[data-pick-replace]').forEach(btn => {
            btn.addEventListener('click', () => {
              const tier = openTiers.find(t => t.slug === btn.dataset.pickReplace);
              const room = tier?.availableRooms?.[0];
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
                guestsCount: b.guestsCount || 2,
                pricePerNightTzs: room.priceTzs,
                replaceBookingRef: b.bookingRef,
                replaceBookingContact: b.guestPhone || b.guestEmail || '',
              });
            });
          });
        } catch (err) {
          out.innerHTML = `<div class="ilo-alert error">${esc(err.message)}</div>`;
        }
      }

      document.getElementById('modFindRoomsBtn')?.addEventListener('click', searchReplacement);
      backdrop.classList.add('open');
      document.body.style.overflow = 'hidden';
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

      document.getElementById('clearDevicePassesBtn')?.addEventListener('click', () => {
        passApi.clearAllDevicePasses();
        renderSignedOutDevicePasses();
        bookingApi.initNavbarGuestPill?.();
      });

      document.getElementById('refreshDevicePassesBtn')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Syncing...';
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
        <div class="hub-device-badge">✓ Optional • Zero-DB Profile Storage in Your Google Account</div>
        <div class="hub-perks-strip">
          <span>✓ Express Pre-Check-In &amp; Registration Card</span>
          <span>✓ Auto-Fill Preferences &amp; ID</span>
          <span>✓ 1-Click Rebook &amp; Live Quick Book</span>
          <span>✓ Itemized TZS Folios</span>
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
          <div class="hub-divider">or sign in with email</div>
        ` : ''}
        <div style="display:flex;gap:10px;margin-bottom:14px;">
          <button type="button" id="tabLogin" class="room-chip selected" style="padding:7px 14px;font-size:0.8rem;">Sign In</button>
          <button type="button" id="tabRegister" class="room-chip" style="padding:7px 14px;font-size:0.8rem;">Create Account</button>
        </div>
        <form id="portalAuthForm" class="ilo-form-grid">
          <div class="ilo-form-group full" id="regNameGroup" style="display:none;">
            <label for="authName">Full Name</label>
            <input id="authName" type="text" placeholder="Your full name" />
          </div>
          <div class="ilo-form-group" id="regPhoneGroup" style="display:none;">
            <label for="authPhone">Phone</label>
            <input id="authPhone" type="tel" placeholder="0744 306 626" />
          </div>
          <div class="ilo-form-group full" id="authEmailGroup">
            <label for="authEmail">Gmail or Email Address</label>
            <input id="authEmail" type="email" required placeholder="yourname@gmail.com" />
          </div>
          <div class="ilo-form-group full">
            <label for="authPassword">Password</label>
            <input id="authPassword" type="password" required minlength="6" placeholder="Minimum 6 characters" />
          </div>
          <div class="ilo-form-group full">
            <button type="submit" id="authSubmitBtn" class="btn btn-primary" style="width:100%;justify-content:center;">Sign In to Guest Account</button>
          </div>
        </form>
        <div id="portalAuthError"></div>
      `;

      let mode = 'login';
      const tabLogin = document.getElementById('tabLogin');
      const tabReg = document.getElementById('tabRegister');
      const nameGrp = document.getElementById('regNameGroup');
      const phoneGrp = document.getElementById('regPhoneGroup');
      const emailGrp = document.getElementById('authEmailGroup');
      const submitBtn = document.getElementById('authSubmitBtn');

      tabLogin.addEventListener('click', () => {
        mode = 'login';
        tabLogin.classList.add('selected');
        tabReg.classList.remove('selected');
        nameGrp.style.display = 'none';
        phoneGrp.style.display = 'none';
        emailGrp.className = 'ilo-form-group full';
        submitBtn.textContent = 'Sign In to Guest Account';
      });
      tabReg.addEventListener('click', () => {
        mode = 'register';
        tabReg.classList.add('selected');
        tabLogin.classList.remove('selected');
        nameGrp.style.display = 'flex';
        phoneGrp.style.display = 'flex';
        emailGrp.className = 'ilo-form-group';
        submitBtn.textContent = 'Create Free Guest Account';
      });

      document.getElementById('portalAuthForm').addEventListener('submit', async e => {
        e.preventDefault();
        const errEl = document.getElementById('portalAuthError');
        errEl.innerHTML = '';
        const endpoint = mode === 'register' ? '/api/guest/auth/register' : '/api/guest/auth/login';
        const body = {
          email: document.getElementById('authEmail').value.trim(),
          password: document.getElementById('authPassword').value,
          ...(mode === 'register' ? {
            displayName: document.getElementById('authName').value.trim(),
            phone: document.getElementById('authPhone').value.trim(),
          } : {}),
        };
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data?.error || 'Authentication failed');
          bookingApi.invalidateGuestSession?.();
          await refreshSession();
        } catch (err) {
          errEl.innerHTML = `<div class="ilo-alert error">${esc(err.message)}</div>`;
        }
      });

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
            const provider = buildGoogleProvider(authMod, '', false);
            const cred = await authMod.signInWithPopup(auth, provider);
            await completeFirebaseCredential(cred, authMod, { expectDriveScope: false });
            await refreshSession();
          } catch (err) {
            const msg = String(err?.code || err?.message || '');
            if (msg.includes('popup-blocked')) {
              try {
                const { auth, authMod } = await getFirebaseClient();
                if (googleBtnLabel) googleBtnLabel.textContent = 'Redirecting to Google...';
                await authMod.signInWithRedirect(auth, buildGoogleProvider(authMod, '', false));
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
      const { bookings, prefill, upcoming, activeStay, past, totalNights, unlinked, nextStay } = ctx;
      const focusStay = activeStay || nextStay;
      const preferredMeta = prefill?.preferredBranch ? BRANCH_META[prefill.preferredBranch] : null;
      const ciDefault = state.quickBookCi || todayIso();
      const coDefault = state.quickBookCo > ciDefault ? state.quickBookCo : addDaysIso(ciDefault, 1);

      let heroHtml = '';
      if (activeStay) {
        const meta = passApi.resolveBranchMeta(activeStay);
        heroHtml = `
          <div class="dash-lifecycle-hero active-stay">
            <div class="dash-hero-media">
              <img src="${esc(meta.heroImage)}" alt="${esc(activeStay.hotelName)}" />
              <span class="dash-hero-pill active">✓ CURRENTLY CHECKED IN</span>
            </div>
            <div class="dash-hero-content">
              <div class="dash-hero-kicker">${esc(activeStay.hotelName)} · Room ${esc(activeStay.roomName)}${activeStay.roomFloor ? ` (${esc(activeStay.roomFloor)})` : ''}</div>
              <h3>Welcome Home, ${esc(ctx.firstName)}</h3>
              <p>Check-out scheduled by <strong>${esc(activeStay.checkOutDate)} at 11:00 EAT</strong>. Need housekeeping, late check-out, or reception help? Reach our 24/7 desk directly below.</p>
              <div class="dash-hero-actions">
                <button type="button" class="btn btn-primary" data-hero-pass="${esc(activeStay.bookingRef)}">View Room Pass &amp; Folio</button>
                <a href="https://wa.me/${esc(meta.whatsapp)}?text=${encodeURIComponent(`Hello ${activeStay.hotelName}, I am checked into Room ${activeStay.roomName} (${activeStay.bookingRef}).`)}" target="_blank" rel="noopener" class="btn btn-outline">WhatsApp Reception</a>
                <a href="tel:${esc(meta.phone)}" class="btn btn-outline">Call ${esc(meta.phone)}</a>
              </div>
            </div>
          </div>
        `;
      } else if (nextStay) {
        const meta = passApi.resolveBranchMeta(nextStay);
        const daysAway = daysBetween(todayIso(), nextStay.checkInDate);
        const pre = passApi.getPreCheckin(nextStay.bookingRef);
        const readiness = passApi.computeCheckinReadiness(nextStay, prefill, pre);
        const countdownLabel = daysAway <= 0
          ? 'ARRIVAL TODAY · CHECK-IN FROM 14:00 EAT'
          : daysAway === 1
            ? 'ARRIVING TOMORROW · EXPRESS CHECK-IN OPEN'
            : `UPCOMING STAY IN ${daysAway} DAYS`;

        heroHtml = `
          <div class="dash-lifecycle-hero">
            <div class="dash-hero-media">
              <img src="${esc(meta.heroImage)}" alt="${esc(nextStay.hotelName)}" />
              <span class="dash-hero-pill ${daysAway <= 2 ? 'urgent' : ''}">${esc(countdownLabel)}</span>
            </div>
            <div class="dash-hero-content">
              <div class="dash-hero-kicker">${esc(nextStay.bookingRef)} · ${esc(nextStay.hotelName)}</div>
              <h3>Room ${esc(nextStay.roomName)}${nextStay.roomTypeName ? ` — ${esc(nextStay.roomTypeName)}` : ''}</h3>
              <p>${esc(nextStay.checkInDate)} &rarr; ${esc(nextStay.checkOutDate)} (${nextStay.nights} night${nextStay.nights > 1 ? 's' : ''}) · <strong>${formatTzs(nextStay.totalTzs)}</strong> due at reception · ETA: <strong>${esc(pre?.eta || nextStay.expectedArrivalTime || '14:00')}</strong></p>
              <div class="dash-readiness-checklist">
                ${readiness.items.map(it => `<span class="readiness-pill ${it.done ? 'done' : ''}">${it.done ? '✓' : '○'} ${esc(it.label)}</span>`).join('')}
              </div>
              <div class="dash-hero-actions">
                <button type="button" class="btn btn-primary" data-hero-checkin="${esc(nextStay.bookingRef)}">
                  ${readiness.ready ? 'Edit Express Pre-Check-In ✓' : 'Complete Express Pre-Check-In &rarr;'}
                </button>
                <button type="button" class="btn btn-outline" data-hero-pass="${esc(nextStay.bookingRef)}">QR Check-In Pass</button>
                <a href="${esc(passApi.getDirectionsUrl(nextStay))}" target="_blank" rel="noopener" class="btn btn-outline">Directions</a>
              </div>
            </div>
          </div>
        `;
      } else {
        const lastBooking = bookings.find(b => b.status !== 'cancelled') || bookings[0] || null;
        heroHtml = `
          <div class="dash-lifecycle-hero empty">
            <div class="dash-hero-media">
              <img src="${esc((preferredMeta || BRANCH_META.dodoma).heroImage)}" alt="Ilongostan Lodge" />
              <span class="dash-hero-pill">DIRECT PMS RESERVATIONS</span>
            </div>
            <div class="dash-hero-content">
              <div class="dash-hero-kicker">DODOMA · MBEYA · DAR ES SALAAM</div>
              <h3>Ready for Your Next Stay, ${esc(ctx.firstName)}?</h3>
              <p>Your profile, room preferences, and Express Check-In fast-fill details are ready across all 3 Ilongostan Lodges. Lock any room in seconds with TZS 0 online deposit.</p>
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
        prefill?.vehiclePlate ? `🚗 ${prefill.vehiclePlate}` : '',
      ].filter(Boolean);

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
            <span class="kpi-label">Upcoming &amp; Active</span>
            <strong class="kpi-value">${upcoming.length + (activeStay ? 1 : 0)}</strong>
          </div>
          <div class="dash-kpi-card">
            <span class="kpi-label">Completed Stays</span>
            <strong class="kpi-value">${past.length}</strong>
          </div>
          <div class="dash-kpi-card">
            <span class="kpi-label">Nights Hosted</span>
            <strong class="kpi-value">${totalNights}</strong>
          </div>
          <div class="dash-kpi-card">
            <span class="kpi-label">Preferred Lodge</span>
            <strong class="kpi-value" style="font-size:1.05rem;">${esc(preferredMeta?.shortName || 'All 3 Cities')}</strong>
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
                <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;">Search Open Rooms Inside Account &rarr;</button>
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
      const { bookings, upcoming, activeStay, past, cancelled } = ctx;
      const upcomingAndActive = sortUpcoming([...(activeStay ? [activeStay] : []), ...upcoming]);
      const filter = state.staysFilter;

      const listForTab = filter === 'upcoming'
        ? upcomingAndActive
        : filter === 'past'
          ? past
          : filter === 'cancelled'
            ? cancelled
            : [];

      const cardsHtml = listForTab.map(b => {
        const meta = passApi.resolveBranchMeta(b);
        const pre = passApi.getPreCheckin(b.bookingRef);
        const isPreChecked = Boolean(pre?.completedAt || (pre?.houseRulesAccepted && (pre?.signatureText || pre?.signatureDataUrl)));
        const isCancelled = b.status === 'cancelled';
        const isCheckedIn = b.status === 'checked_in';
        const isPast = classifyBooking(b) === 'past';
        const canModify = !isCancelled && !isCheckedIn && !isPast;
        const waDigits = String(b.hotelWhatsapp || meta.whatsapp || '').replace(/[^\d]/g, '');
        const whatsappHref = waDigits
          ? `https://wa.me/${waDigits}?text=${encodeURIComponent(`Hello ${b.hotelName}, ref ${b.bookingRef} for Room ${b.roomName}.`)}`
          : '';

        const stage1 = !isCancelled;
        const stage2 = !isCancelled && (isPreChecked || Boolean(b.expectedArrivalTime));
        const stage3 = !isCancelled && (isPreChecked || isCheckedIn || daysBetween(todayIso(), b.checkInDate) <= 1);
        const stage4 = isCheckedIn || (isPast && !isCancelled);

        return `
          <div class="stay-detail-card ${isCancelled ? 'cancelled' : ''}" data-ref="${esc(b.bookingRef)}">
            <div class="stay-card-thumb">
              <img src="${esc(meta.heroImage)}" alt="${esc(b.hotelName)}" loading="lazy" />
            </div>
            <div class="stay-card-main">
              <div class="stay-card-top">
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px;">
                    <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${esc(b.bookingRef)}</strong>
                    <button type="button" class="ilo-copy-btn" data-copy-ref="${esc(b.bookingRef)}">Copy Ref</button>
                    <span class="ilo-status-pill ${isCancelled ? 'cancelled' : (isCheckedIn ? 'active' : 'confirmed')}">
                      ${esc(String(b.status || 'confirmed').replace(/_/g, ' '))}
                    </span>
                    ${isPreChecked && !isCancelled ? `<span class="ilo-status-pill ready">✓ Pre-Checked In</span>` : ''}
                  </div>
                  <h3 style="font-family:var(--font-heading);font-size:1.22rem;">${esc(b.hotelName)} — Room ${esc(b.roomName)}${b.roomFloor ? ` <small style="color:var(--white-muted);font-weight:400;">(${esc(b.roomFloor)})</small>` : ''}</h3>
                  <div style="font-size:0.86rem;color:var(--white-muted);margin-top:4px;">
                    <strong>${esc(b.checkInDate)}</strong> (from 14:00) &rarr; <strong>${esc(b.checkOutDate)}</strong> (by 11:00) · ${b.nights} night${b.nights > 1 ? 's' : ''} · <strong style="color:var(--gold-light);">${formatTzs(b.totalTzs)}</strong>
                  </div>
                  <div style="font-size:0.8rem;color:var(--white-muted);margin-top:3px;">
                    Guest: ${esc(b.guestName)} (${esc(b.guestPhone)}) · ${b.guestsCount || 1} guest${(b.guestsCount || 1) > 1 ? 's' : ''} ${b.expectedArrivalTime ? `· ETA <strong>${esc(b.expectedArrivalTime)}</strong>` : ''}
                  </div>
                </div>
              </div>

              ${!isCancelled ? `
                <div class="stay-timeline">
                  <span class="${stage1 ? 'done' : ''}">1. PMS Locked</span>
                  <span class="${stage2 ? 'done' : ''}">2. Pre-Check-In &amp; ETA</span>
                  <span class="${stage3 ? 'done' : ''}">3. QR Pass Ready</span>
                  <span class="${stage4 ? 'done' : ''}">4. ${isPast ? 'Completed' : 'Checked In'}</span>
                </div>
              ` : ''}

              ${b.specialRequests ? `<div class="ilo-pass-notes" style="margin:10px 0 6px;"><strong>Stay Notes:</strong> ${esc(b.specialRequests)}</div>` : ''}

              ${canModify ? `
                <div class="portal-eta-row">
                  <span style="font-size:0.74rem;color:var(--white-muted);">Quick ETA Update:</span>
                  <input type="time" data-eta-input="${esc(b.bookingRef)}" value="${esc(pre?.eta || b.expectedArrivalTime || '14:00')}" />
                  <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.74rem;" data-eta-save="${esc(b.bookingRef)}">Save ETA</button>
                </div>
              ` : ''}

              <div class="stay-card-actions">
                <button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-open-pass="${esc(b.bookingRef)}">QR Pass &amp; Folio</button>
                ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;border-color:rgba(212,168,83,0.6);color:var(--gold-light);" data-precheckin-ref="${esc(b.bookingRef)}">${isPreChecked ? 'Edit Express Check-In ✓' : 'Express Pre-Check-In &rarr;'}</button>` : ''}
                ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-modify-ref="${esc(b.bookingRef)}">Change Dates / Room</button>` : ''}
                ${(isPast || isCancelled) ? `<button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-rebook-ref="${esc(b.bookingRef)}">Rebook in 1 Click &rarr;</button>` : ''}
                <button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.76rem;" data-print-folio-ref="${esc(b.bookingRef)}">Print Folio</button>
                <button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.76rem;" data-ics-ref="${esc(b.bookingRef)}">.ics</button>
                ${whatsappHref ? `<a href="${whatsappHref}" target="_blank" rel="noopener" class="btn btn-outline" style="padding:9px 12px;font-size:0.76rem;">WhatsApp</a>` : ''}
                ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.76rem;" data-cancel-ref="${esc(b.bookingRef)}">Cancel</button>` : ''}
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
              <div class="ilo-meta-k">RESERVATIONS &amp; PRE-ARRIVAL CHECK-IN</div>
              <h2 style="font-family:var(--font-heading);font-size:1.5rem;">My Stays Across Tanzania</h2>
            </div>
            <button type="button" class="btn btn-primary" style="padding:9px 16px;font-size:0.78rem;" data-jump-tab="book">+ Book New Stay</button>
          </div>

          <div class="stays-filter-tabs">
            <button type="button" class="stays-filter-btn ${filter === 'upcoming' ? 'active' : ''}" data-stays-filter="upcoming">Upcoming &amp; Active (${upcomingAndActive.length})</button>
            <button type="button" class="stays-filter-btn ${filter === 'past' ? 'active' : ''}" data-stays-filter="past">Past Stays (${past.length})</button>
            <button type="button" class="stays-filter-btn ${filter === 'cancelled' ? 'active' : ''}" data-stays-filter="cancelled">Cancelled (${cancelled.length})</button>
            <button type="button" class="stays-filter-btn ${filter === 'lookup' ? 'active' : ''}" data-stays-filter="lookup">Find &amp; Link Booking</button>
          </div>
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
            <h3 style="font-family:var(--font-heading);margin-bottom:8px;">No ${esc(filter)} reservations yet</h3>
            <p style="font-size:0.86rem;color:var(--white-muted);margin-bottom:18px;">
              ${bookings.length ? 'Check another filter tab above, link an existing reference, or reserve your next stay.' : 'Any stay you book across Dodoma, Mbeya, or Dar es Salaam appears here automatically.'}
            </p>
            <button type="button" class="btn btn-primary" data-jump-tab="book">Check Live Room Availability &rarr;</button>
          </div>
        `)}
      `;
    }

    function renderPassesTab(ctx) {
      const { bookings, prefill } = ctx;
      const activeList = sortUpcoming(bookings.filter(b => b.status !== 'cancelled'));
      const pastOrAll = activeList.length ? activeList : bookings;

      if (!pastOrAll.length) {
        return `
          <div class="portal-card" style="text-align:center;padding:40px 24px;">
            <div class="ilo-meta-k">DIGITAL PASSES &amp; FOLIOS</div>
            <h3 style="font-family:var(--font-heading);font-size:1.4rem;margin:8px 0;">No Digital Check-In Passes Yet</h3>
            <p style="font-size:0.88rem;color:var(--white-muted);margin-bottom:18px;">Book a room or link an existing booking reference to unlock your Express QR Pass, Registration Card, and Itemized TZS Folio.</p>
            <button type="button" class="btn btn-primary" data-jump-tab="book">Book a Room Now &rarr;</button>
          </div>
        `;
      }

      return `
        <div class="portal-card" style="margin-bottom:20px;">
          <div class="ilo-meta-k">EXPRESS ARRIVAL &amp; BILLING RECORDS</div>
          <h2 style="font-family:var(--font-heading);font-size:1.5rem;margin-bottom:6px;">Digital Check-In Passes &amp; Itemized Folios</h2>
          <p style="font-size:0.86rem;color:var(--white-muted);">Show any QR Pass below at 24/7 Reception for instant check-in, print your signed Registration Card &amp; TZS Folio, or add stays to your calendar.</p>
        </div>
        <div id="dashPassesContainer">
          ${pastOrAll.map(b => {
            const pre = passApi.getPreCheckin(b.bookingRef);
            const canCheck = b.status !== 'cancelled' && b.status !== 'checked_in';
            return `
              <div class="portal-card" data-pass-wrap="${esc(b.bookingRef)}">
                ${passApi.buildPassHtml(b, { hideHubCta: true, preCheckin: pre })}
                ${passApi.buildFolioHtml(b, pre, prefill)}
                <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;">
                  ${canCheck ? `<button type="button" class="btn btn-primary" style="padding:9px 15px;font-size:0.78rem;" data-precheckin-ref="${esc(b.bookingRef)}">${pre?.completedAt ? 'Update Registration Card' : 'Complete Express Pre-Check-In &rarr;'}</button>` : ''}
                  <button type="button" class="btn btn-outline" style="padding:9px 15px;font-size:0.78rem;" data-print-folio-ref="${esc(b.bookingRef)}">Print Official Registration Card &amp; Folio</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    function renderPreferencesTab(ctx) {
      const { prefill, guest, isGoogleUser, isSynced } = ctx;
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
                  ? 'Stored privately in your own Google Drive AppData folder (zero server profile database strain). Auto-fills every booking and Express Pre-Check-In.'
                  : 'Stored privately on this device. Auto-fills every booking and Express Pre-Check-In across Dodoma, Mbeya, and Dar es Salaam.'}
              </p>
            </div>
            ${isGoogleUser ? `<span class="vault-sync-pill ${isSynced ? 'synced' : 'reconnect'}">${isSynced ? '✓ Google Drive Synced' : 'Connect Google Drive to Roam'}</span>` : ''}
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
              <h4>2. Express Check-In ID Fast-Fill (Private to Your Google Drive / Device)</h4>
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
                    <option value="1" ${Number(prefill?.defaultGuests) === 1 ? 'selected' : ''}>1 Guest</option>
                    <option value="2" ${(!prefill?.defaultGuests || Number(prefill?.defaultGuests) === 2) ? 'selected' : ''}>2 Guests</option>
                    <option value="3" ${Number(prefill?.defaultGuests) === 3 ? 'selected' : ''}>3 Guests</option>
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="prefEta">Usual Arrival Time</label>
                  <input id="prefEta" type="time" value="${esc(prefill?.defaultEta || '14:00')}" />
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
            <div class="ilo-form-group" style="justify-content:flex-end;">
              <button type="submit" class="btn btn-outline" style="padding:11px 16px;">+ Save Companion</button>
            </div>
          </form>
        </div>

        <div class="portal-card">
          <div class="ilo-meta-k">PRIVACY &amp; PORTABILITY</div>
          <h3 style="font-family:var(--font-heading);font-size:1.3rem;margin-bottom:8px;">Zero-DB Guest Vault Controls</h3>
          <p style="font-size:0.84rem;color:var(--white-muted);margin-bottom:14px;">Download a portable JSON copy of your profile, saved passes, preferences, and registration records, or clear local browser data anytime.</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button type="button" id="prefExportVaultBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.8rem;">Export My Vault (.json)</button>
            <button type="button" id="prefClearCacheBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.8rem;opacity:0.82;">Clear Local Browser Cache</button>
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
              <span>${live ? `<strong style="color:#6ee7b7;">${live.availableTonight} / ${live.roomCount}</strong> Open Tonight` : esc(meta.checkinNote)}</span>
              ${live ? `<span>From <strong>${formatTzs(live.minPriceTzs)}</strong>/night</span>` : ''}
            </div>
            <div class="saved-lodge-actions">
              <button type="button" class="btn ${isSel ? 'btn-primary' : 'btn-outline'}" style="padding:8px 14px;font-size:0.76rem;flex:1;justify-content:center;" data-pick-qb-branch="${slug}">
                ${isSel ? 'Selected Below ✓' : 'Check Live Rooms'}
              </button>
              <a href="/${slug}" class="btn btn-outline" style="padding:8px 12px;font-size:0.76rem;">Tour &amp; Video</a>
            </div>
          </div>
        `;
      }).join('');

      const avail = state.quickBookData;
      const availGridHtml = avail
        ? (avail.tiers || []).map(tier => {
          const open = tier.availableCount > 0;
          const selectedRoomId = state.quickBookSelectedRoom[tier.slug] || tier.availableRooms?.[0]?.id || '';
          const chosenRoom = tier.availableRooms?.find(r => r.id === selectedRoomId) || tier.availableRooms?.[0] || null;
          const nightly = chosenRoom?.priceTzs || tier.priceTzs;
          return `
            <div class="avail-tier-card">
              <div class="avail-tier-photo">
                <img src="${esc(tier.photos?.[0] || avail.hotel.heroImage)}" alt="${esc(tier.name)}" loading="lazy" />
                <span class="avail-tier-badge">${esc(tier.categoryLabel)}</span>
                <span class="avail-tier-count ${!open ? 'soldout' : (tier.availableCount <= 2 ? 'scarcity' : '')}">
                  ${open ? `${tier.availableCount} Open` : 'Sold Out'}
                </span>
              </div>
              <div class="avail-tier-body">
                <h4>${esc(tier.name)}</h4>
                <div class="avail-tier-price">
                  <span class="nightly">${formatTzs(nightly)} <small style="font-size:0.7rem;color:var(--white-muted);">/ night</small></span>
                  <span class="total">${formatTzs(nightly * avail.nights)} (${avail.nights}n)</span>
                </div>
                <p class="avail-tier-desc">${esc(tier.description)}</p>
                <div class="avail-room-chips">
                  ${(tier.rooms || []).map(r => `
                    <button type="button" class="room-chip ${chosenRoom?.id === r.id ? 'selected' : ''}" data-qb-tier="${esc(tier.slug)}" data-qb-room="${esc(r.id)}" ${!r.available ? 'disabled' : ''}>
                      <span>${esc(r.name)}</span>
                      ${r.floor ? `<span class="room-chip-floor">&middot; ${esc(r.floor.replace(/ Floor/i, ''))}</span>` : ''}
                    </button>
                  `).join('')}
                </div>
                <button type="button" class="btn btn-primary" style="width:100%;justify-content:center;margin-top:6px;" data-qb-book="${esc(tier.slug)}" ${!open ? 'disabled' : ''}>
                  ${open ? `Book ${chosenRoom ? `Room ${esc(chosenRoom.name)}` : esc(tier.name)} &rarr;` : 'Sold Out'}
                </button>
              </div>
            </div>
          `;
        }).join('')
        : `<p style="color:var(--white-muted);padding:16px 0;">Loading live PMS room inventory...</p>`;

      return `
        <div class="portal-card" style="margin-bottom:22px;">
          <div class="ilo-meta-k">SAVED DESTINATIONS &amp; LIVE PMS INVENTORY</div>
          <h2 style="font-family:var(--font-heading);font-size:1.5rem;margin-bottom:14px;">Our 3 Tanzania Lodges</h2>
          <div class="saved-lodges-grid">${hotelCards}</div>
        </div>

        <div class="portal-card">
          <div class="avail-widget-header" style="margin-bottom:18px;">
            <div>
              <span class="branch-live-pill"><span class="live-dot"></span> ${avail ? `${avail.totalAvailableCount} Open Rooms in ${esc(avail.hotel.city)}` : 'Live PMS Availability'}</span>
              <h3 style="font-family:var(--font-heading);font-size:1.4rem;">Instant In-Account Booking</h3>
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
                  ${[1, 2, 3].map(g => `<option value="${g}" ${Number(state.quickBookGuests) === g ? 'selected' : ''}>${g} Guest${g > 1 ? 's' : ''}</option>`).join('')}
                </select>
              </div>
              <button type="button" id="qbSearchBtn" class="live-search-submit">Refresh Rooms</button>
            </div>
          </div>
          <div class="avail-tier-grid" id="qbTierGrid">${availGridHtml}</div>
        </div>
      `;
    }

    async function loadQuickBookAvailability(slugOverride = null) {
      const slug = slugOverride || state.quickBookBranch || passApi.getGuestPrefill()?.preferredBranch || 'dodoma';
      state.quickBookBranch = slug;
      const ci = state.quickBookCi || todayIso();
      const co = state.quickBookCo > ci ? state.quickBookCo : addDaysIso(ci, 1);
      state.quickBookCo = co;
      try {
        const res = await fetch(`/api/hotels/${encodeURIComponent(slug)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`);
        const data = await res.json();
        if (res.ok && data?.ok) {
          state.quickBookData = data;
          if (state.activeTab === 'book') renderDashboard();
        }
      } catch {}
    }

    function renderDashboard() {
      const data = state.session;
      if (!data?.authenticated || !data?.guest || !dashboardRoot) return;

      const guest = data.guest;
      const bookings = getMergedBookings(data.bookings || []);
      const devicePasses = passApi.getDevicePasses();
      const serverRefs = new Set(bookings.map(b => b.bookingRef));
      const unlinked = devicePasses.filter(p => !serverRefs.has(p.bookingRef) && (p.guestPhone || p.guestEmail));

      const prefill = passApi.getGuestPrefill() || {};
      const displayName = prefill?.name || guest.displayName || 'Guest';
      const firstName = String(displayName).trim().split(/\s+/)[0] || 'Guest';
      const initial = firstName.charAt(0).toUpperCase() || 'G';
      const emailVal = guest.email || prefill?.email || '';
      const phoneVal = prefill?.phone || guest.phone || '';
      const isGoogleUser = guest.provider === 'firebase';
      const hasDriveTok = Boolean(vaultApi?.getAccessToken?.());
      const syncMeta = vaultApi?.getSyncMeta?.() || {};
      const isSynced = hasDriveTok && syncMeta.status === 'synced';

      const activeStay = bookings.find(b => classifyBooking(b) === 'active') || null;
      const upcoming = sortUpcoming(bookings.filter(b => classifyBooking(b) === 'upcoming'));
      const past = bookings.filter(b => classifyBooking(b) === 'past');
      const cancelled = bookings.filter(b => classifyBooking(b) === 'cancelled');
      const nextStay = upcoming[0] || null;
      const totalNights = bookings.filter(b => b.status !== 'cancelled').reduce((s, b) => s + Number(b.nights || 1), 0);
      const activePassCount = bookings.filter(b => b.status !== 'cancelled').length;

      const focusStay = activeStay || nextStay || {};
      const readiness = passApi.computeCheckinReadiness(
        focusStay,
        prefill,
        focusStay.bookingRef ? passApi.getPreCheckin(focusStay.bookingRef) : null
      );

      const ctx = {
        guest,
        bookings,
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
        past,
        cancelled,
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
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="hub-device-badge" style="margin:0;">${isGoogleUser ? '✓ Zero-DB Google Session (30 Days)' : '✓ 30-Day Guest Session'}</span>
                <span class="vault-sync-pill ${isSynced ? 'synced' : (isGoogleUser ? 'reconnect' : 'local')}">
                  ${isSynced ? '✓ Google Drive Vault Synced' : (isGoogleUser ? 'Drive Sync Ready' : 'Saved on Device')}
                </span>
              </div>
              <h2 style="font-family:var(--font-heading);font-size:1.55rem;margin-top:6px;">${esc(displayName)}</h2>
              <div style="font-size:0.84rem;color:var(--white-muted);">${esc([emailVal, phoneVal].filter(Boolean).join(' · ') || 'Personal Guest Account')}</div>
            </div>
          </div>

          <div class="dash-header-right">
            <div class="dash-readiness-box">
              <div style="display:flex;justify-content:space-between;gap:10px;font-size:0.74rem;margin-bottom:5px;">
                <span style="color:var(--white-muted);">Express Check-In Readiness</span>
                <strong style="color:var(--gold-light);">${readiness.pct}%</strong>
              </div>
              <div class="dash-progress-track"><div class="dash-progress-fill" style="width:${readiness.pct}%;"></div></div>
            </div>
            <div class="dash-header-actions">
              ${isGoogleUser && fbCfg ? `<button type="button" id="dashSyncDriveBtn" class="btn ${isSynced ? 'btn-outline' : 'btn-primary'}" style="padding:8px 14px;font-size:0.76rem;">${isSynced ? 'Sync Drive ✓' : 'Connect Drive Sync'}</button>` : ''}
              <button type="button" id="dashLogoutBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;">Sign Out</button>
            </div>
          </div>
        </div>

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

      document.getElementById('dashSyncDriveBtn')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Syncing...';
        try {
          if (ctx.hasDriveTok) {
            const syncRes = await vaultApi.syncWithGoogleAccount({
              accessToken: vaultApi.getAccessToken(),
              guest: ctx.guest,
              forcePush: true,
            });
            if (!syncRes?.ok) throw new Error(syncRes?.reason || 'Sync failed');
          } else {
            const { auth, authMod } = await getFirebaseClient();
            const provider = buildGoogleProvider(authMod, ctx.emailVal, true);
            const cred = await authMod.signInWithPopup(auth, provider);
            const oauthCred = authMod.GoogleAuthProvider.credentialFromResult(cred);
            const tok = oauthCred?.accessToken || '';
            if (!tok) throw new Error('Google Drive AppData permission was not granted.');
            vaultApi.saveAccessToken(tok, cred.user.email || '');
            await vaultApi.syncWithGoogleAccount({ accessToken: tok, guest: ctx.guest, forcePush: true });
          }
          await refreshSession();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Retry Sync';
          alert(err?.message || 'Could not sync with Google Drive');
        }
      });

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
          const b = ctx.bookings.find(x => x.bookingRef === btn.dataset.heroPass);
          if (b) bookingApi.openSavedPassModal(b, { hideHubCta: true });
        });
      });

      workspace.querySelectorAll('[data-hero-checkin]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = ctx.bookings.find(x => x.bookingRef === btn.dataset.heroCheckin);
          if (b) openExpressCheckinModal(b, () => refreshSession());
        });
      });

      const ovCi = document.getElementById('ovCi');
      const ovCo = document.getElementById('ovCo');
      if (ovCi && ovCo) {
        ovCi.addEventListener('change', () => {
          ovCo.min = addDaysIso(ovCi.value, 1);
          if (ovCo.value <= ovCi.value) ovCo.value = addDaysIso(ovCi.value, 1);
        });
      }
      document.getElementById('dashQuickSearchForm')?.addEventListener('submit', e => {
        e.preventDefault();
        state.quickBookBranch = document.getElementById('ovBranch')?.value || 'dodoma';
        state.quickBookCi = document.getElementById('ovCi')?.value || todayIso();
        state.quickBookCo = document.getElementById('ovCo')?.value || addDaysIso(state.quickBookCi, 1);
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
          const ref = wrap.dataset.passWrap;
          const b = ctx.bookings.find(x => x.bookingRef === ref);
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
          preferredBranch: document.getElementById('prefBranch')?.value || '',
          preferredTier: document.getElementById('prefTier')?.value || '',
          defaultGuests: Number(document.getElementById('prefGuests')?.value || 2) || 2,
          defaultEta: document.getElementById('prefEta')?.value || '14:00',
          bedPreference: document.getElementById('prefBed')?.value || '',
          floorPreference: document.getElementById('prefFloor')?.value || '',
          pillowPreference: document.getElementById('prefPillow')?.value || '',
          climatePreference: document.getElementById('prefClimate')?.value || '',
          dietaryNote: document.getElementById('prefDietary')?.value.trim() || '',
          accessibilityNote: document.getElementById('prefAccess')?.value.trim() || '',
          specialRequests: document.getElementById('prefRequests')?.value.trim() || '',
          commPrefs: {
            whatsapp: Boolean(document.getElementById('prefCommWa')?.checked),
            email: Boolean(document.getElementById('prefCommEmail')?.checked),
            sms: Boolean(document.getElementById('prefCommSms')?.checked),
          },
        };

        passApi.saveGuestPrefill({ ...profileOverride, source: ctx.isGoogleUser ? 'google_vault' : 'device' });
        passApi.appendVaultActivity({
          kind: 'profile',
          title: 'Updated Profile & Room Preferences',
          detail: profileOverride.preferredBranch ? `Preferred lodge: ${profileOverride.preferredBranch.toUpperCase()}` : 'Saved for quick booking',
        });

        let syncedRemote = false;
        const tok = vaultApi?.getAccessToken?.() || '';
        if (ctx.isGoogleUser && tok && vaultApi) {
          const res = await vaultApi.syncWithGoogleAccount({
            accessToken: tok,
            guest: ctx.guest,
            profileOverride,
            forcePush: true,
          });
          syncedRemote = Boolean(res?.ok);
        }

        if (statusEl) {
          statusEl.innerHTML = syncedRemote
            ? '<span style="color:#6ee7b7;">✓ Saved &amp; synced to your Google Drive Account</span>'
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
        a.download = `ilongostan-guest-vault-${todayIso()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      });

      document.getElementById('prefClearCacheBtn')?.addEventListener('click', () => {
        passApi.clearAllDevicePasses();
        passApi.clearGuestPrefill();
        passApi.clearVaultClientExtras();
        renderDashboard();
        bookingApi.initNavbarGuestPill?.();
      });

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
        qbCi.addEventListener('change', () => {
          state.quickBookCi = qbCi.value || todayIso();
          qbCo.min = addDaysIso(state.quickBookCi, 1);
          if (qbCo.value <= state.quickBookCi) qbCo.value = addDaysIso(state.quickBookCi, 1);
          state.quickBookCo = qbCo.value;
        });
        qbCo.addEventListener('change', () => { state.quickBookCo = qbCo.value; });
      }
      document.getElementById('qbBranch')?.addEventListener('change', e => {
        state.quickBookBranch = e.target.value;
        state.quickBookData = null;
        loadQuickBookAvailability(state.quickBookBranch);
      });
      document.getElementById('qbGuests')?.addEventListener('change', e => {
        state.quickBookGuests = Number(e.target.value || 2) || 2;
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
      try {
        const data = await bookingApi.getGuestSession(true);
        state.session = data;
        if (data?.authenticated && data?.guest) {
          if (heroSection) heroSection.style.display = 'none';
          if (guestLayout) guestLayout.style.display = 'none';
          if (dashboardRoot) dashboardRoot.style.display = 'block';
          if (state.activeTab === 'book' && !state.quickBookData) loadQuickBookAvailability();
          renderDashboard();
          bookingApi.initNavbarGuestPill?.();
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
      bookingApi.initNavbarGuestPill?.();
    }

    if (lookupForm) {
      lookupForm.addEventListener('submit', async e => {
        e.preventDefault();
        const ref = document.getElementById('lookupRef').value.trim();
        const contact = document.getElementById('lookupContact').value.trim();
        lookupResult.innerHTML = '<p style="color:var(--white-muted);margin-top:12px;">Searching live D1 reservation ledger...</p>';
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
          wireCardActions(lookupResult, [data.booking], () => renderSignedOutDevicePasses());
        } catch {
          lookupResult.innerHTML = '<div class="ilo-alert error">Lookup failed. Please check your connection.</div>';
        }
      });
    }

    if (fbCfg) {
      try {
        const { auth, authMod } = await getFirebaseClient();
        const redirCred = await authMod.getRedirectResult(auth);
        if (redirCred?.user) {
          await completeFirebaseCredential(redirCred, authMod);
        }
      } catch {}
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

    loadHotelsSummary().then(() => {
      if (state.session?.authenticated && state.activeTab === 'book') renderDashboard();
    });
    renderSignedOutDevicePasses();
    refreshSession();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initGuestPortal();
  });
})();
