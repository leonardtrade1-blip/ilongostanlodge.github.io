/* ========================================
   ILONGOSTAN LODGE — Live Cloudflare Booking Engine, Digital QR Pass & Guest Hub
   ======================================== */

(function () {
  'use strict';

  const TZS_FMT = new Intl.NumberFormat('en-US');
  const formatTzs = amount => `TZS ${TZS_FMT.format(Number(amount || 0))}`;

  function todayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  let guestSessionPromise = null;
  function getGuestSession(force = false) {
    if (force || !guestSessionPromise) {
      guestSessionPromise = fetch('/api/guest/me')
        .then(r => r.json())
        .catch(() => ({ ok: false, authenticated: false, guest: null, bookings: [] }));
    }
    return guestSessionPromise;
  }

  function invalidateGuestSession() {
    guestSessionPromise = null;
  }

  function addDaysIso(dateStr, days) {
    const dt = new Date(`${dateStr}T12:00:00Z`);
    if (!Number.isFinite(dt.getTime())) return todayIso();
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function genIdempotencyKey() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function shortFloorLabel(floor) {
    const s = String(floor || '').trim();
    if (!s) return '';
    return s.replace(/ Floor/i, '').trim();
  }

  function ensureBookingModal() {
    let backdrop = document.getElementById('iloBookingModalBackdrop');
    if (backdrop) return backdrop;
    backdrop = document.createElement('div');
    backdrop.id = 'iloBookingModalBackdrop';
    backdrop.className = 'ilo-modal-backdrop';
    backdrop.innerHTML = `
      <div class="ilo-modal" role="dialog" aria-modal="true" aria-labelledby="iloModalTitle">
        <div class="ilo-modal-header">
          <div>
            <div class="room-category-badge" id="iloModalBadge">DIRECT RESERVATION</div>
            <h3 id="iloModalTitle" style="font-family:var(--font-heading);font-size:1.45rem;color:var(--white);margin-top:4px;">Confirm Your Stay</h3>
          </div>
          <button type="button" class="ilo-modal-close" id="iloModalClose" aria-label="Close modal">&times;</button>
        </div>
        <div id="iloModalBody"></div>
      </div>
    `;
    document.body.appendChild(backdrop);

    backdrop.addEventListener('click', e => {
      if (e.target === backdrop || e.target.id === 'iloModalClose') {
        closeBookingModal();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && backdrop.classList.contains('open')) closeBookingModal();
    });
    return backdrop;
  }

  function closeBookingModal() {
    const backdrop = document.getElementById('iloBookingModalBackdrop');
    if (backdrop) {
      backdrop.classList.remove('open');
      document.body.style.overflow = '';
    }
  }

  function openSavedPassModal(booking, options = {}) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');
    badgeEl.textContent = 'OFFICIAL DIGITAL CHECK-IN PASS & RECEIPT';
    titleEl.textContent = `${booking.hotelName || 'Ilongostan Lodge'} — Room ${booking.roomName}`;
    bodyEl.innerHTML = window.IlongostanPass
      ? window.IlongostanPass.buildPassHtml(booking, options)
      : `<div class="ilo-alert error">Digital Pass helper unavailable. Ref: ${escapeHtml(booking.bookingRef)}</div>`;
    if (window.IlongostanPass) {
      window.IlongostanPass.wirePassActions(bodyEl, booking);
    }
    backdrop.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function openTierGalleryModal(tier, hotelMeta, datesCtx) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');

    const photos = (Array.isArray(tier.photos) && tier.photos.length) ? tier.photos : [hotelMeta.heroImage];
    let idx = 0;

    const firstOpen = tier.availableRooms?.[0];
    const displayPrice = firstOpen?.priceTzs || tier.priceTzs;
    badgeEl.textContent = `${tier.categoryLabel || 'SUITE'} • ${formatTzs(displayPrice)} / NIGHT`;
    titleEl.textContent = tier.name;

    const featuresHtml = (tier.features || []).map(f =>
      `<span class="tier-feat-pill">${escapeHtml(f.icon || '✨')} ${escapeHtml(f.label || '')}${f.detail ? ` · ${escapeHtml(f.detail)}` : ''}</span>`
    ).join('');

    bodyEl.innerHTML = `
      <div class="ilo-gallery-stage">
        <img id="iloGalImg" src="${escapeHtml(photos[0])}" alt="${escapeHtml(tier.name)}" />
        ${photos.length > 1 ? `
          <button type="button" class="ilo-gallery-arrow prev" id="iloGalPrev" aria-label="Previous photo">&lsaquo;</button>
          <button type="button" class="ilo-gallery-arrow next" id="iloGalNext" aria-label="Next photo">&rsaquo;</button>
        ` : ''}
      </div>
      ${photos.length > 1 ? `
        <div class="ilo-gallery-thumbs" id="iloGalThumbs">
          ${photos.map((p, i) => `
            <button type="button" class="ilo-gallery-thumb ${i === 0 ? 'active' : ''}" data-gal-idx="${i}">
              <img src="${escapeHtml(p)}" alt="Thumb ${i + 1}" />
            </button>
          `).join('')}
        </div>
      ` : ''}
      <p style="font-size:0.88rem;color:var(--white-muted);line-height:1.6;margin-bottom:12px;">${escapeHtml(tier.description || '')}</p>
      <div class="avail-tier-features" style="margin-bottom:14px;">${featuresHtml}</div>
      ${tier.youtubeId ? `
        <div style="margin-bottom:16px;">
          <button type="button" class="btn btn-outline" id="iloGalPlayYt" style="width:100%;justify-content:center;padding:10px;">
            ▶ Watch Video Walkthrough
          </button>
          <div id="iloGalYtWrap" style="display:none;margin-top:10px;border-radius:12px;overflow:hidden;aspect-ratio:16/9;"></div>
        </div>
      ` : ''}
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        ${tier.availableCount > 0 ? `
          <button type="button" id="iloGalBookBtn" class="btn btn-primary" style="flex:1;justify-content:center;">
            Book ${escapeHtml(tier.name)} (${formatTzs(displayPrice)} / night) &rarr;
          </button>
        ` : `<button type="button" disabled class="btn btn-outline" style="flex:1;justify-content:center;opacity:0.5;">Sold Out for Selected Dates</button>`}
      </div>
    `;

    function setPhoto(nextIdx) {
      idx = ((nextIdx % photos.length) + photos.length) % photos.length;
      const img = document.getElementById('iloGalImg');
      if (img) img.src = photos[idx];
      bodyEl.querySelectorAll('.ilo-gallery-thumb').forEach((t, i) => t.classList.toggle('active', i === idx));
    }

    document.getElementById('iloGalPrev')?.addEventListener('click', () => setPhoto(idx - 1));
    document.getElementById('iloGalNext')?.addEventListener('click', () => setPhoto(idx + 1));
    bodyEl.querySelectorAll('.ilo-gallery-thumb').forEach(btn => {
      btn.addEventListener('click', () => setPhoto(Number(btn.dataset.galIdx || 0)));
    });

    document.getElementById('iloGalPlayYt')?.addEventListener('click', e => {
      const wrap = document.getElementById('iloGalYtWrap');
      if (!wrap) return;
      e.currentTarget.style.display = 'none';
      wrap.style.display = 'block';
      wrap.innerHTML = `<iframe title="Room Walkthrough Video" referrerpolicy="strict-origin-when-cross-origin" style="width:100%;height:100%;border:0;" src="https://www.youtube.com/embed/${encodeURIComponent(tier.youtubeId)}?autoplay=1&rel=0" allow="autoplay; fullscreen" allowfullscreen></iframe>`;
    });

    document.getElementById('iloGalBookBtn')?.addEventListener('click', () => {
      openBookingModal({
        hotelSlug: hotelMeta.slug,
        hotelName: hotelMeta.name,
        hotelAddress: hotelMeta.address,
        hotelPhone: hotelMeta.phone,
        hotelWhatsapp: hotelMeta.whatsapp,
        roomTypeSlug: tier.slug,
        roomTypeName: tier.name,
        roomId: firstOpen?.id || '',
        roomName: firstOpen?.name || '',
        checkInDate: datesCtx.checkInDate,
        checkOutDate: datesCtx.checkOutDate,
        nights: datesCtx.nights,
        guestsCount: datesCtx.guestsCount,
        pricePerNightTzs: firstOpen?.priceTzs || tier.priceTzs,
      });
    });

    backdrop.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  let activeCheckoutCtx = null;

  function openBookingModal(opts) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');

    activeCheckoutCtx = {
      hotelSlug: opts.hotelSlug,
      hotelName: opts.hotelName || `Ilongostan Lodge ${opts.hotelSlug}`,
      hotelAddress: opts.hotelAddress || '',
      hotelPhone: opts.hotelPhone || '',
      hotelWhatsapp: opts.hotelWhatsapp || '',
      roomTypeSlug: opts.roomTypeSlug || '',
      roomTypeName: opts.roomTypeName || 'Selected Room',
      roomId: opts.roomId || '',
      roomName: opts.roomName || '',
      checkInDate: opts.checkInDate || todayIso(),
      checkOutDate: opts.checkOutDate || addDaysIso(todayIso(), 1),
      nights: Number(opts.nights || 1),
      pricePerNightTzs: Number(opts.pricePerNightTzs || 0),
      replaceBookingRef: opts.replaceBookingRef || '',
      replaceBookingContact: opts.replaceBookingContact || '',
      idempotencyKey: genIdempotencyKey(),
    };

    const totalTzs = activeCheckoutCtx.nights * activeCheckoutCtx.pricePerNightTzs;
    badgeEl.textContent = `${activeCheckoutCtx.hotelName.toUpperCase()} • ${activeCheckoutCtx.replaceBookingRef ? 'SAFE STAY CHANGE' : 'LIVE PMS LOCK'}`;
    titleEl.textContent = activeCheckoutCtx.roomName
      ? `${activeCheckoutCtx.roomTypeName} — Room ${activeCheckoutCtx.roomName}`
      : activeCheckoutCtx.roomTypeName;

    const prefill = window.IlongostanPass?.getGuestPrefill?.() || null;
    const companions = window.IlongostanPass?.getCompanions?.() || [];
    const initialGuests = Math.max(1, Math.min(3, Number(opts.guestsCount || prefill?.defaultGuests || 2) || 2));
    const initialEta = prefill?.defaultEta || '14:00';
    const composedPrefNotes = window.IlongostanPass?.composePreferenceNotes?.(prefill) || '';
    const initialRequests = opts.specialRequests || composedPrefNotes || prefill?.specialRequests || '';
    const googleVaultActive = prefill?.source === 'google_vault';
    const prefTags = [
      prefill?.bedPreference ? `🛏️ ${prefill.bedPreference}` : '',
      prefill?.floorPreference ? `🏢 ${prefill.floorPreference}` : '',
      prefill?.pillowPreference ? `☁️ ${prefill.pillowPreference}` : '',
      prefill?.climatePreference ? `❄️ ${prefill.climatePreference}` : '',
      prefill?.vehiclePlate ? `🚗 ${prefill.vehiclePlate}` : '',
    ].filter(Boolean);

    bodyEl.innerHTML = `
      <div class="ilo-modal-trust-bar">
        ${activeCheckoutCtx.replaceBookingRef
          ? `✓ SAFE CHANGE: WE LOCK THIS NEW ROOM FIRST, THEN AUTOMATICALLY CANCEL ${escapeHtml(activeCheckoutCtx.replaceBookingRef)}`
          : '✓ NO ACCOUNT REQUIRED • TZS 0 ONLINE DEPOSIT • PAY AT RECEPTION (CASH / M-PESA / YAS MIXX / AIRTEL)'}
      </div>
      ${googleVaultActive ? `<div class="ilo-vault-autofill-note">✓ Pre-filled from your Google Account Guest Vault (Zero Server Profile Storage)</div>` : ''}
      ${prefTags.length ? `<div class="ilo-pref-apply-strip"><span>Saved Room Preferences Applied:</span> ${prefTags.map(t => `<span class="tier-feat-pill">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
      <div class="ilo-summary-box">
        <div><span class="ilo-meta-k">CHECK-IN (FROM 14:00)</span><strong>${escapeHtml(activeCheckoutCtx.checkInDate)}</strong></div>
        <div><span class="ilo-meta-k">CHECK-OUT (BY 11:00)</span><strong>${escapeHtml(activeCheckoutCtx.checkOutDate)}</strong> (${activeCheckoutCtx.nights} night${activeCheckoutCtx.nights > 1 ? 's' : ''})</div>
        <div><span class="ilo-meta-k">RATE</span><strong>${formatTzs(activeCheckoutCtx.pricePerNightTzs)}</strong> / night</div>
        <div><span class="ilo-meta-k">TOTAL DUE AT CHECK-IN</span><strong style="color:var(--gold-light);font-size:1.05rem;">${formatTzs(totalTzs)}</strong></div>
      </div>
      <form id="iloBookingForm" class="ilo-form-grid">
        <div class="ilo-form-group">
          <label for="iloGuestName">Full Name *</label>
          <input id="iloGuestName" type="text" required placeholder="e.g. Amina Juma" maxlength="120" value="${escapeHtml(prefill?.name || '')}" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestPhone">Phone / WhatsApp *</label>
          <input id="iloGuestPhone" type="tel" required placeholder="e.g. 0744 306 626" maxlength="40" value="${escapeHtml(prefill?.phone || '')}" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestEmail">Email (Optional Receipt / Hub Sync)</label>
          <input id="iloGuestEmail" type="email" placeholder="guest@gmail.com (optional)" maxlength="160" value="${escapeHtml(prefill?.email || '')}" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestsCount">Guests</label>
          <select id="iloGuestsCount">
            <option value="1" ${initialGuests === 1 ? 'selected' : ''}>1 Guest</option>
            <option value="2" ${initialGuests === 2 ? 'selected' : ''}>2 Guests</option>
            <option value="3" ${initialGuests === 3 ? 'selected' : ''}>3 Guests</option>
          </select>
        </div>
        <div class="ilo-form-group">
          <label for="iloEta">Expected Arrival Time</label>
          <input id="iloEta" type="time" value="${escapeHtml(initialEta)}" />
        </div>
        <div class="ilo-form-group">
          <label for="iloRoomChoice">Room Assignment</label>
          <input id="iloRoomChoice" type="text" readonly value="${escapeHtml(activeCheckoutCtx.roomName ? `Room ${activeCheckoutCtx.roomName}` : 'Best Available in Tier')}" />
        </div>
        ${companions.length ? `
          <div class="ilo-form-group full">
            <label>Quick-Add Co-Traveler to Notes (Optional)</label>
            <div class="ilo-chip-presets">
              ${companions.map(c => `<button type="button" class="ilo-mini-chip" data-book-comp="${escapeHtml(c.name)}">+ ${escapeHtml(c.name)}</button>`).join('')}
            </div>
          </div>
        ` : ''}
        <div class="ilo-form-group full">
          <label for="iloSpecialRequests">Special Requests (Optional)</label>
          <textarea id="iloSpecialRequests" rows="2" placeholder="Late flight arrival, extra pillows, quiet floor...">${escapeHtml(initialRequests)}</textarea>
        </div>
        <div class="ilo-form-group full">
          <label class="ilo-check-row">
            <input id="iloRememberDevice" type="checkbox" checked />
            <span>Remember my details &amp; Digital Pass on this device (and sync to Google Account if connected)</span>
          </label>
        </div>
        <div class="ilo-form-group full" style="margin-top:4px;">
          <button type="submit" id="iloConfirmBtn" class="btn btn-primary" style="width:100%;justify-content:center;">
            ${activeCheckoutCtx.replaceBookingRef ? `Confirm Change &amp; Lock Room (${formatTzs(totalTzs)})` : `Confirm &amp; Lock Room Now (${formatTzs(totalTzs)})`}
          </button>
          <p style="font-size:0.75rem;color:var(--white-muted);text-align:center;margin-top:8px;">
            You will receive an instant Digital QR Check-In Pass right on this screen. Free cancellation anytime before arrival.
          </p>
        </div>
      </form>
      <div id="iloFormFeedback"></div>
    `;

    bodyEl.querySelectorAll('[data-book-comp]').forEach(chip => {
      chip.addEventListener('click', () => {
        const name = chip.dataset.bookComp || '';
        const area = document.getElementById('iloSpecialRequests');
        if (!area || !name) return;
        const tag = `Co-guest: ${name}`;
        if (!area.value.includes(tag)) {
          area.value = area.value ? `${area.value} | ${tag}` : tag;
          chip.classList.add('active');
        }
      });
    });

    backdrop.classList.add('open');
    document.body.style.overflow = 'hidden';

    // Fill only empty inputs from signed-in session (preserves Google Vault edited phone/name)
    getGuestSession().then(data => {
      if (data?.authenticated && data?.guest) {
        const n = document.getElementById('iloGuestName');
        const e = document.getElementById('iloGuestEmail');
        const p = document.getElementById('iloGuestPhone');
        if (n && !n.value && data.guest.displayName) n.value = data.guest.displayName;
        if (e && !e.value && data.guest.email) e.value = data.guest.email;
        if (p && !p.value && data.guest.phone) p.value = data.guest.phone;
      }
    }).catch(() => {});

    const form = document.getElementById('iloBookingForm');
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = document.getElementById('iloConfirmBtn');
      const feedback = document.getElementById('iloFormFeedback');
      const rememberChecked = Boolean(document.getElementById('iloRememberDevice')?.checked);
      btn.disabled = true;
      btn.textContent = 'Locking Room with Reception PMS...';
      feedback.innerHTML = '';

      const payload = {
        idempotencyKey: activeCheckoutCtx.idempotencyKey,
        hotelSlug: activeCheckoutCtx.hotelSlug,
        roomTypeSlug: activeCheckoutCtx.roomTypeSlug,
        roomId: activeCheckoutCtx.roomId,
        checkInDate: activeCheckoutCtx.checkInDate,
        checkOutDate: activeCheckoutCtx.checkOutDate,
        guestName: document.getElementById('iloGuestName').value.trim(),
        guestPhone: document.getElementById('iloGuestPhone').value.trim(),
        guestEmail: document.getElementById('iloGuestEmail').value.trim(),
        guestsCount: Number(document.getElementById('iloGuestsCount').value || 1),
        expectedArrivalTime: document.getElementById('iloEta').value.trim(),
        specialRequests: document.getElementById('iloSpecialRequests').value.trim(),
      };

      if (window.IlongostanPass) {
        if (rememberChecked) {
          window.IlongostanPass.saveGuestPrefill({
            name: payload.guestName,
            phone: payload.guestPhone,
            email: payload.guestEmail,
            defaultGuests: payload.guestsCount,
            defaultEta: payload.expectedArrivalTime || '14:00',
            specialRequests: payload.specialRequests,
          });
        } else {
          window.IlongostanPass.clearGuestPrefill();
        }
      }

      try {
        const res = await fetch('/api/bookings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (res.ok && data?.booking) {
          const b = {
            ...data.booking,
            hotelSlug: data.booking.hotelSlug || activeCheckoutCtx.hotelSlug,
            hotelAddress: data.booking.hotelAddress || activeCheckoutCtx.hotelAddress,
            hotelPhone: data.booking.hotelPhone || activeCheckoutCtx.hotelPhone,
            hotelWhatsapp: data.booking.hotelWhatsapp || activeCheckoutCtx.hotelWhatsapp,
            roomTypeName: data.booking.roomTypeName || activeCheckoutCtx.roomTypeName,
            guestName: data.booking.guestName || payload.guestName,
            guestPhone: data.booking.guestPhone || payload.guestPhone,
            guestEmail: data.booking.guestEmail || payload.guestEmail,
          };

          if (rememberChecked && window.IlongostanPass) {
            window.IlongostanPass.saveDevicePass(b);
            window.IlongostanPass.appendVaultActivity?.({
              kind: 'book',
              bookingRef: b.bookingRef,
              title: `Reserved Room ${b.roomName} (${b.checkInDate})`,
              detail: `${b.hotelName} · ${formatTzs(b.totalTzs)}`,
            });
          }

          let replacedNote = '';
          if (activeCheckoutCtx.replaceBookingRef) {
            try {
              const cancelRes = await fetch(`/api/bookings/${encodeURIComponent(activeCheckoutCtx.replaceBookingRef)}/cancel`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contact: activeCheckoutCtx.replaceBookingContact || payload.guestPhone || payload.guestEmail,
                  reason: `Replaced by ${b.bookingRef}`,
                }),
              });
              if (cancelRes.ok) {
                window.IlongostanPass?.updateDevicePass?.(activeCheckoutCtx.replaceBookingRef, { status: 'cancelled' });
                replacedNote = `<div class="ilo-alert success" style="margin-top:0;margin-bottom:12px;">✓ Previous reservation <strong>${escapeHtml(activeCheckoutCtx.replaceBookingRef)}</strong> was automatically released.</div>`;
              }
            } catch {}
          }

          if (rememberChecked) {
            window.IlongostanGoogleVault?.syncLatestLocalChangesInBackground?.();
          }

          if (window.IlongostanPass) {
            bodyEl.innerHTML = `${replacedNote}${window.IlongostanPass.buildPassHtml(b)}`;
            window.IlongostanPass.wirePassActions(bodyEl, b);
          } else {
            bodyEl.innerHTML = `<div class="ilo-receipt-ref">${escapeHtml(b.bookingRef)}</div>`;
          }
          invalidateGuestSession();
          window.dispatchEvent(new CustomEvent('ilongostan:booking-updated', { detail: b }));
          return;
        }

        if (res.status === 409) {
          activeCheckoutCtx.idempotencyKey = genIdempotencyKey();
          activeCheckoutCtx.roomId = '';
          const sameTierAlt = (data?.availableRoomIds || []).length;
          const otherTierAlt = Number(data?.otherTierAvailableCount || 0);
          feedback.innerHTML = `
            <div class="ilo-alert error">
              <strong>Room Just Taken!</strong> ${escapeHtml(data?.error || 'That specific room was just reserved.')}
              ${sameTierAlt > 0
                ? `<br>We found <strong>${sameTierAlt}</strong> other room(s) open in <strong>${escapeHtml(activeCheckoutCtx.roomTypeName)}</strong> — click below to auto-assign.`
                : otherTierAlt > 0
                  ? `<br>This room tier is now full for those dates, but <strong>${otherTierAlt}</strong> room(s) are open in other categories. Close this window to pick another tier.`
                  : `<br>All rooms are now reserved for those exact dates. Close this modal to adjust your dates.`}
            </div>
          `;
          if (sameTierAlt > 0) {
            document.getElementById('iloRoomChoice').value = 'Auto-Assign Available Room';
            btn.disabled = false;
            btn.textContent = `Assign Next Available Room (${formatTzs(totalTzs)})`;
          } else {
            btn.disabled = true;
            btn.textContent = 'Sold Out for Selected Tier';
          }
          window.dispatchEvent(new CustomEvent('ilongostan:booking-updated'));
          return;
        }

        feedback.innerHTML = `<div class="ilo-alert error">${escapeHtml(data?.error || 'Could not complete reservation.')}</div>`;
        btn.disabled = false;
        btn.textContent = `Retry Confirmation (${formatTzs(totalTzs)})`;
      } catch {
        feedback.innerHTML = `<div class="ilo-alert error">Network connection issue. Please retry or call reception at ${escapeHtml(activeCheckoutCtx.hotelPhone)}.</div>`;
        btn.disabled = false;
        btn.textContent = `Retry Confirmation (${formatTzs(totalTzs)})`;
      }
    });
  }

  window.IlongostanBooking = {
    ensureBookingModal,
    openBookingModal,
    closeBookingModal,
    openSavedPassModal,
    openTierGalleryModal,
    getGuestSession,
    invalidateGuestSession,
    initNavbarGuestPill,
    formatTzs,
    todayIso,
    addDaysIso,
    escapeHtml,
  };

  /* ========================================
     PERSISTENT NAVBAR GUEST HUB PILL & ACCOUNT POPOVER
     ======================================== */
  async function initNavbarGuestPill(forceSessionRefresh = false) {
    const link = document.querySelector('#navLinks a[href="/portal"], #navLinks a[href="/portal.html"]');
    if (!link) return;

    let wrap = link.closest('.nav-guest-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'nav-guest-wrap';
      link.parentNode.insertBefore(wrap, link);
      wrap.appendChild(link);
    }

    let menuEl = wrap.querySelector('.nav-account-popover');
    if (!menuEl) {
      menuEl = document.createElement('div');
      menuEl.className = 'nav-account-popover';
      wrap.appendChild(menuEl);
    }

    function closePopover() {
      menuEl.classList.remove('open');
      link.setAttribute('aria-expanded', 'false');
    }

    if (!window.__iloNavPopoverWired) {
      window.__iloNavPopoverWired = true;
      document.addEventListener('click', e => {
        if (!e.target.closest('.nav-guest-wrap')) {
          document.querySelectorAll('.nav-account-popover.open').forEach(p => p.classList.remove('open'));
        }
      });
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
          document.querySelectorAll('.nav-account-popover.open').forEach(p => p.classList.remove('open'));
        }
      });
    }

    function applyAnonymousPill() {
      link.dataset.authenticated = '0';
      closePopover();
      menuEl.innerHTML = '';
      const passes = window.IlongostanPass?.getDevicePasses?.() || [];
      const activePassCount = passes.filter(p => p.status !== 'cancelled').length;
      if (activePassCount > 0) {
        link.classList.add('nav-guest-pill');
        link.innerHTML = `My Pass <span class="nav-pass-count">${activePassCount}</span>`;
      } else {
        link.classList.remove('nav-guest-pill');
        link.textContent = 'My Bookings';
      }
    }

    applyAnonymousPill();

    if (!link.dataset.popoverClickBound) {
      link.dataset.popoverClickBound = '1';
      link.addEventListener('click', e => {
        if (link.dataset.authenticated === '1') {
          e.preventDefault();
          const opening = !menuEl.classList.contains('open');
          menuEl.classList.toggle('open', opening);
          link.setAttribute('aria-expanded', opening ? 'true' : 'false');
        }
      });
    }

    try {
      const data = await getGuestSession(forceSessionRefresh);
      if (data?.authenticated && data?.guest) {
        link.dataset.authenticated = '1';
        link.setAttribute('aria-haspopup', 'menu');
        link.setAttribute('aria-expanded', 'false');

        const prefill = window.IlongostanPass?.getGuestPrefill?.();
        const bestName = prefill?.name || data.guest.displayName || 'Guest';
        const firstName = String(bestName).trim().split(/\s+/)[0].slice(0, 14);
        const initial = firstName.charAt(0).toUpperCase() || 'G';
        const devicePasses = window.IlongostanPass?.getDevicePasses?.() || [];
        const serverActive = (data.bookings || []).filter(b => b.status !== 'cancelled');
        const activeCount = Math.max(serverActive.length, devicePasses.filter(p => p.status !== 'cancelled').length);

        link.classList.add('nav-guest-pill');
        link.innerHTML = `<span class="nav-guest-avatar">${escapeHtml(initial)}</span><span>${escapeHtml(firstName)}</span>${activeCount > 0 ? `<span class="nav-pass-count">${activeCount}</span>` : ''} <span style="font-size:0.62rem;opacity:0.8;">▾</span>`;

        const today = todayIso();
        const upcoming = serverActive
          .filter(b => b.status === 'checked_in' || String(b.checkOutDate || '') > today)
          .sort((a, b) => String(a.checkInDate || '').localeCompare(String(b.checkInDate || '')));
        const nextStay = upcoming[0] || null;

        menuEl.innerHTML = `
          <div class="nav-pop-head">
            <div style="font-weight:700;color:var(--white);">${escapeHtml(bestName)}</div>
            <div style="font-size:0.75rem;color:var(--white-muted);">${escapeHtml(data.guest.email || data.guest.phone || '')}</div>
          </div>
          ${nextStay ? `
            <div class="nav-pop-next">
              <div class="ilo-meta-k">NEXT STAY</div>
              <div style="font-size:0.82rem;font-weight:600;">${escapeHtml(nextStay.hotelName)} · Room ${escapeHtml(nextStay.roomName)}</div>
              <div style="font-size:0.74rem;color:var(--white-muted);">${escapeHtml(nextStay.checkInDate)} &rarr; ${escapeHtml(nextStay.checkOutDate)}</div>
              <button type="button" class="btn btn-primary" id="navPopQuickPass" style="padding:6px 10px;font-size:0.7rem;width:100%;justify-content:center;margin-top:6px;">Open QR Pass</button>
            </div>
          ` : ''}
          <div class="nav-pop-links">
            <a href="/portal#overview">🏠 Account Overview</a>
            <a href="/portal#stays">📅 My Stays &amp; Express Check-In</a>
            <a href="/portal#passes">🎫 QR Passes &amp; Folios</a>
            <a href="/portal#preferences">⚙️ Profile &amp; Preferences</a>
            <a href="/portal#book">⚡ Quick Book &amp; Saved Lodges</a>
          </div>
          <div class="nav-pop-foot">
            <button type="button" id="navPopLogoutBtn">Sign Out</button>
          </div>
        `;

        menuEl.querySelector('#navPopQuickPass')?.addEventListener('click', () => {
          closePopover();
          if (nextStay) openSavedPassModal(nextStay, { hideHubCta: true });
        });
        menuEl.querySelectorAll('.nav-pop-links a').forEach(a => {
          a.addEventListener('click', () => closePopover());
        });
        menuEl.querySelector('#navPopLogoutBtn')?.addEventListener('click', async () => {
          window.IlongostanGoogleVault?.clearAccessToken?.();
          await fetch('/api/guest/auth/logout', { method: 'POST' });
          invalidateGuestSession();
          closePopover();
          if (window.location.pathname.startsWith('/portal')) {
            window.location.reload();
          } else {
            await initNavbarGuestPill(true);
          }
        });
      } else {
        applyAnonymousPill();
      }
    } catch {
      applyAnonymousPill();
    }
  }

  /* ========================================
     HOMEPAGE LIVE CARDS & SEARCH BAR
     ======================================== */
  async function initHomeAvailability() {
    const searchForm = document.getElementById('homeAvailabilityForm');
    const checkInEl = document.getElementById('homeCheckIn');
    const checkOutEl = document.getElementById('homeCheckOut');
    const branchSel = document.getElementById('homeBranchSelect');
    const guestsSel = document.getElementById('homeGuests');
    const prefill = window.IlongostanPass?.getGuestPrefill?.();

    if (branchSel && prefill?.preferredBranch && branchSel.querySelector(`option[value="${prefill.preferredBranch}"]`)) {
      branchSel.value = prefill.preferredBranch;
    }
    if (guestsSel && prefill?.defaultGuests) {
      const gVal = String(Math.max(1, Math.min(3, Number(prefill.defaultGuests) || 2)));
      if (guestsSel.querySelector(`option[value="${gVal}"]`)) guestsSel.value = gVal;
    }

    if (checkInEl && checkOutEl) {
      const t = todayIso();
      checkInEl.min = t;
      if (!checkInEl.value) checkInEl.value = t;
      checkOutEl.min = addDaysIso(checkInEl.value, 1);
      if (!checkOutEl.value || checkOutEl.value <= checkInEl.value) {
        checkOutEl.value = addDaysIso(checkInEl.value, 1);
      }
      checkInEl.addEventListener('change', () => {
        checkOutEl.min = addDaysIso(checkInEl.value, 1);
        if (checkOutEl.value <= checkInEl.value) {
          checkOutEl.value = addDaysIso(checkInEl.value, 1);
        }
      });
    }

    if (searchForm) {
      searchForm.addEventListener('submit', e => {
        e.preventDefault();
        const branch = document.getElementById('homeBranchSelect')?.value || 'dodoma';
        const ci = checkInEl?.value || todayIso();
        const co = checkOutEl?.value || addDaysIso(ci, 1);
        const guests = guestsSel?.value || '2';
        window.location.href = `/${branch}?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}&guests=${encodeURIComponent(guests)}#live-availability`;
      });
    }

    const branchBadges = document.querySelectorAll('[data-live-branch-badge]');
    if (!branchBadges.length) return;
    try {
      const res = await fetch('/api/hotels');
      const data = await res.json();
      if (!data?.ok || !Array.isArray(data.hotels)) return;
      for (const h of data.hotels) {
        const badge = document.querySelector(`[data-live-branch-badge="${h.slug}"]`);
        if (badge) {
          badge.innerHTML = `<span class="live-dot"></span> ${h.availableTonight} / ${h.roomCount} Rooms Open Tonight`;
        }
        const priceEl = document.querySelector(`[data-live-branch-price="${h.slug}"]`);
        if (priceEl) {
          priceEl.textContent = `From ${formatTzs(h.minPriceTzs)} / night`;
        }
      }
    } catch {}
  }

  /* ========================================
     STICKY BOOKING SUMMARY BAR (BRANCH PAGES)
     ======================================== */
  function ensureStickyBookingBar() {
    let bar = document.getElementById('iloStickyBookBar');
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'iloStickyBookBar';
    bar.className = 'sticky-book-bar';
    document.body.appendChild(bar);
    return bar;
  }

  function syncStickyFabOffset(bar, show) {
    if (!show || !bar) {
      document.documentElement.style.setProperty('--sticky-fab-bottom', '22px');
      return;
    }
    const h = Math.ceil(bar.getBoundingClientRect().height || bar.offsetHeight || 72);
    document.documentElement.style.setProperty('--sticky-fab-bottom', `${h + 14}px`);
  }

  function updateStickyBookingBar(data, guestsCount = 2) {
    const bar = ensureStickyBookingBar();
    const minAvailTier = (data.tiers || [])
      .filter(t => t.availableCount > 0)
      .sort((a, b) => a.priceTzs - b.priceTzs)[0];
    const minRoom = minAvailTier?.availableRooms?.[0];
    const minDisplayPrice = minRoom?.priceTzs || minAvailTier?.priceTzs || 0;

    bar.innerHTML = `
      <div class="sticky-book-inner">
        <div class="sticky-book-meta">
          <span class="sticky-book-branch">${escapeHtml(data.hotel.name)}</span>
          <span>${escapeHtml(data.checkInDate)} &rarr; ${escapeHtml(data.checkOutDate)} (${data.nights} night${data.nights > 1 ? 's' : ''})</span>
          <span style="color:#6ee7b7;font-weight:700;">${data.totalAvailableCount} Open Rooms</span>
          ${minAvailTier ? `<span style="color:var(--gold-light);font-weight:700;">From ${formatTzs(minDisplayPrice)}/night</span>` : ''}
        </div>
        <div class="sticky-book-actions">
          <a href="#live-availability" class="btn btn-outline" style="padding:9px 14px;font-size:0.78rem;">Edit Dates</a>
          <button type="button" id="stickyQuickBookBtn" class="btn btn-primary" style="padding:10px 18px;font-size:0.8rem;" ${!minAvailTier ? 'disabled' : ''}>
            ${minAvailTier ? `Book Direct (${formatTzs(minDisplayPrice)}) &rarr;` : 'Sold Out'}
          </button>
        </div>
      </div>
    `;

    if (bar.classList.contains('visible')) {
      requestAnimationFrame(() => syncStickyFabOffset(bar, true));
    }

    document.getElementById('stickyQuickBookBtn')?.addEventListener('click', () => {
      if (!minAvailTier?.availableRooms?.length) return;
      const room = minAvailTier.availableRooms[0];
      openBookingModal({
        hotelSlug: data.hotel.slug,
        hotelName: data.hotel.name,
        hotelAddress: data.hotel.address,
        hotelPhone: data.hotel.phone,
        hotelWhatsapp: data.hotel.whatsapp,
        roomTypeSlug: minAvailTier.slug,
        roomTypeName: minAvailTier.name,
        roomId: room.id,
        roomName: room.name,
        checkInDate: data.checkInDate,
        checkOutDate: data.checkOutDate,
        nights: data.nights,
        guestsCount,
        pricePerNightTzs: room.priceTzs,
      });
    });

    const availSection = document.getElementById('live-availability');
    if (availSection && !bar.dataset.observed && 'IntersectionObserver' in window) {
      bar.dataset.observed = '1';
      const obs = new IntersectionObserver(entries => {
        const entry = entries[0];
        const show = !entry.isIntersecting && entry.boundingClientRect.top < 0;
        bar.classList.toggle('visible', show);
        document.body.classList.toggle('sticky-bar-active', show);
        requestAnimationFrame(() => syncStickyFabOffset(bar, show));
      }, { threshold: 0.05 });
      obs.observe(availSection);
      window.addEventListener('resize', () => {
        if (bar.classList.contains('visible')) syncStickyFabOffset(bar, true);
      });
    }
  }

  /* ========================================
     SIDE-BY-SIDE ROOM COMPARISON MATRIX
     ======================================== */
  function renderComparisonMatrix(data, onSelectTier) {
    const root = document.getElementById('branchRoomComparison');
    if (!root || !Array.isArray(data?.tiers) || !data.tiers.length) return;

    const rowsHtml = data.tiers.map(tier => {
      const floors = [...new Set((tier.rooms || []).map(r => shortFloorLabel(r.floor)).filter(Boolean))].join(', ') || 'Main';
      const keyFeats = (tier.features || []).slice(0, 3).map(f => `${f.icon || ''} ${f.label}`).join(' · ');
      const avail = tier.availableCount > 0;
      const lowStock = avail && tier.availableCount <= 2;
      const prices = (tier.rooms || []).map(r => Number(r.priceTzs || 0)).filter(p => p > 0);
      const minP = prices.length ? Math.min(...prices) : tier.priceTzs;
      const maxP = prices.length ? Math.max(...prices) : tier.priceTzs;
      const rateDisplay = minP === maxP ? formatTzs(minP) : `${formatTzs(minP)} – ${formatTzs(maxP)}`;
      const totalDisplay = minP === maxP
        ? formatTzs(minP * data.nights)
        : `${formatTzs(minP * data.nights)} – ${formatTzs(maxP * data.nights)}`;
      return `
        <tr>
          <td>
            <strong style="color:var(--white);font-family:var(--font-heading);font-size:0.98rem;">${escapeHtml(tier.name)}</strong><br>
            <span style="font-size:0.72rem;color:var(--gold);letter-spacing:1px;">${escapeHtml(tier.categoryLabel)}</span>
          </td>
          <td style="color:var(--white-muted);font-size:0.8rem;">${escapeHtml(keyFeats)}</td>
          <td style="font-size:0.8rem;">${escapeHtml(floors)}</td>
          <td style="white-space:nowrap;">Up to ${tier.maxGuests || 2} Guests</td>
          <td style="font-family:var(--font-brand);color:var(--gold-light);font-weight:700;white-space:nowrap;">${escapeHtml(rateDisplay)}</td>
          <td style="white-space:nowrap;">${escapeHtml(totalDisplay)} <small style="color:var(--white-muted);">(${data.nights}n)</small></td>
          <td style="white-space:nowrap;">
            <span style="padding:3px 9px;border-radius:999px;font-size:0.72rem;font-weight:700;background:${avail ? (lowStock ? 'rgba(245,158,11,0.2)' : 'rgba(16,185,129,0.16)') : 'rgba(244,63,94,0.18)'};color:${avail ? (lowStock ? '#fcd34d' : '#6ee7b7') : '#fda4af'};">
              ${avail ? (lowStock ? `Only ${tier.availableCount} Left` : `${tier.availableCount} Open`) : 'Sold Out'}
            </span>
          </td>
          <td>
            <button type="button" class="btn ${avail ? 'btn-primary' : 'btn-outline'}" data-compare-book="${escapeHtml(tier.slug)}" ${!avail ? 'disabled style="opacity:0.45;"' : ''} style="padding:7px 14px;font-size:0.74rem;white-space:nowrap;">
              ${avail ? 'Select &rarr;' : 'Full'}
            </button>
          </td>
        </tr>
      `;
    }).join('');

    root.innerHTML = `
      <div class="compare-section">
        <div class="compare-header">
          <div>
            <div style="font-size:0.72rem;color:var(--gold);letter-spacing:1.8px;text-transform:uppercase;">Side-by-Side Overview</div>
            <h3>Compare All ${escapeHtml(data.hotel.city)} Room Categories</h3>
          </div>
          <div style="font-size:0.8rem;color:var(--white-muted);">All taxes included • Pay TZS 0 online</div>
        </div>
        <div class="compare-table-wrap">
          <table class="compare-table">
            <thead>
              <tr>
                <th>Room Tier</th>
                <th>Key Highlights</th>
                <th>Floor(s)</th>
                <th>Max Guests</th>
                <th>Rate / Night</th>
                <th>Stay Total</th>
                <th>Live Status</th>
                <th>Book Direct</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    root.querySelectorAll('[data-compare-book]').forEach(btn => {
      btn.addEventListener('click', () => onSelectTier(btn.dataset.compareBook));
    });
  }

  /* ========================================
     BRANCH PAGE LIVE AVAILABILITY WIDGET
     ======================================== */
  async function initBranchAvailabilityWidget() {
    const root = document.getElementById('liveBranchAvailability');
    if (!root) return;
    const slug = root.dataset.hotelSlug || 'dodoma';
    const params = new URLSearchParams(window.location.search);
    const prefill = window.IlongostanPass?.getGuestPrefill?.() || null;
    const guestsCount = Math.max(1, Math.min(3, Number(params.get('guests') || prefill?.defaultGuests || 2) || 2));
    const defaultCi = params.get('checkIn') || todayIso();
    const defaultCo = params.get('checkOut') && params.get('checkOut') > defaultCi
      ? params.get('checkOut')
      : addDaysIso(defaultCi, 1);

    root.innerHTML = `
      <div class="avail-widget">
        <div class="avail-widget-header">
          <div class="avail-widget-title">
            <span class="branch-live-pill" id="branchSyncPill"><span class="live-dot"></span> Loading Live PMS Availability...</span>
            <h3>Check Dates &amp; Book Instantly</h3>
            <p id="branchAvailabilitySubtitle">Real-time two-way availability synced directly with reception PMS. No account needed.</p>
          </div>
          <div class="avail-controls">
            <div class="live-search-field">
              <label for="availCheckIn">Check-in</label>
              <input type="date" id="availCheckIn" value="${escapeHtml(defaultCi)}" min="${escapeHtml(todayIso())}" />
            </div>
            <div class="live-search-field">
              <label for="availCheckOut">Check-out</label>
              <input type="date" id="availCheckOut" value="${escapeHtml(defaultCo)}" min="${escapeHtml(addDaysIso(defaultCi, 1))}" />
            </div>
            <button type="button" class="live-search-submit" id="availRefreshBtn">Check Dates</button>
          </div>
        </div>
        <div id="availTierGrid" class="avail-tier-grid"></div>
        <div id="availHeatmap" class="heatmap-strip"></div>
      </div>
    `;

    const ciEl = document.getElementById('availCheckIn');
    const coEl = document.getElementById('availCheckOut');
    const refreshBtn = document.getElementById('availRefreshBtn');
    const selectedRoomByTier = {};
    let lastAvailabilityData = null;

    function openCheckoutForTier(data, tierSlug) {
      const tier = data.tiers.find(t => t.slug === tierSlug);
      if (!tier || !tier.availableRooms.length) return;
      const chosenId = selectedRoomByTier[tierSlug] || tier.availableRooms[0].id;
      const room = tier.availableRooms.find(r => r.id === chosenId) || tier.availableRooms[0];
      openBookingModal({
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
        guestsCount,
        pricePerNightTzs: room.priceTzs,
      });
    }

    function renderAvailability(data) {
      if (!data) return;
      const grid = document.getElementById('availTierGrid');
      const pill = document.getElementById('branchSyncPill');
      const subtitle = document.getElementById('branchAvailabilitySubtitle');
      const heatmapEl = document.getElementById('availHeatmap');

      pill.innerHTML = `<span class="live-dot"></span> ${data.totalAvailableCount} of ${data.hotel.roomCount} Rooms Available (${data.nights} night${data.nights > 1 ? 's' : ''})`;
      subtitle.textContent = `Showing live room inventory for ${data.checkInDate} → ${data.checkOutDate}. No account needed — pay TZS 0 online and verify instantly with ${data.hotel.city} reception.`;

      grid.innerHTML = data.tiers.map(tier => {
        const cover = tier.photos[0] || data.hotel.heroImage;
        const avail = tier.availableCount > 0;
        const lowStock = avail && tier.availableCount <= 2;
        const selectedId = selectedRoomByTier[tier.slug] || (tier.availableRooms[0]?.id || '');
        const chosenRoom = tier.availableRooms.find(r => r.id === selectedId) || tier.availableRooms[0] || null;

        const featuresHtml = (tier.features || []).slice(0, 4).map(f =>
          `<span class="tier-feat-pill">${escapeHtml(f.icon || '✨')} ${escapeHtml(f.label)}</span>`
        ).join('');

        const chips = tier.rooms.map(r => {
          const isSel = chosenRoom && chosenRoom.id === r.id;
          const floorTxt = shortFloorLabel(r.floor);
          return `
            <button type="button" class="room-chip ${isSel ? 'selected' : ''}" data-tier="${escapeHtml(tier.slug)}" data-room-id="${escapeHtml(r.id)}" ${!r.available ? 'disabled title="Reserved or occupied"' : `title="${escapeHtml(r.floor || '')}"`}>
              <span>${escapeHtml(r.name)}</span>
              ${floorTxt ? `<span class="room-chip-floor">&middot; ${escapeHtml(floorTxt)}</span>` : ''}
            </button>
          `;
        }).join('');

        const countBadgeClass = !avail ? 'soldout' : (lowStock ? 'scarcity' : '');
        const countBadgeText = !avail ? 'Sold Out' : (lowStock ? `Only ${tier.availableCount} Left` : `${tier.availableCount} Open`);

        const roomPrices = (tier.rooms || []).map(r => Number(r.priceTzs || 0)).filter(p => p > 0);
        const minTierP = roomPrices.length ? Math.min(...roomPrices) : tier.priceTzs;
        const maxTierP = roomPrices.length ? Math.max(...roomPrices) : tier.priceTzs;
        const activeRoomPrice = chosenRoom ? chosenRoom.priceTzs : minTierP;

        return `
          <div class="avail-tier-card">
            <div class="avail-tier-photo">
              <img src="${escapeHtml(cover)}" alt="${escapeHtml(tier.name)}" loading="lazy" />
              <span class="avail-tier-badge">${escapeHtml(tier.categoryLabel)}</span>
              <span class="avail-tier-count ${countBadgeClass}">${countBadgeText}</span>
              <button type="button" class="avail-tier-photo-btn" data-inspect-tier="${escapeHtml(tier.slug)}">
                📷 ${tier.photos.length} Photos${tier.youtubeId ? ' & Video' : ''}
              </button>
            </div>
            <div class="avail-tier-body">
              <h4>${escapeHtml(tier.name)}</h4>
              <div class="avail-tier-price">
                <span class="nightly">${formatTzs(activeRoomPrice)} <small style="font-size:0.7rem;color:var(--white-muted)">/ night</small></span>
                <span class="total">${formatTzs(activeRoomPrice * data.nights)} total${minTierP !== maxTierP ? ` · tier ${formatTzs(minTierP)}–${formatTzs(maxTierP)}` : ''}</span>
              </div>
              <div class="avail-tier-features">${featuresHtml}</div>
              <p class="avail-tier-desc">${escapeHtml(tier.description)}</p>
              <div class="avail-room-chips">${chips}</div>
              <button type="button" class="btn btn-primary" data-book-tier="${escapeHtml(tier.slug)}" ${!avail ? 'disabled style="opacity:0.45;cursor:not-allowed;"' : ''} style="width:100%;justify-content:center;margin-top:6px;">
                ${avail ? `Book ${chosenRoom ? `Room ${escapeHtml(chosenRoom.name)}` : escapeHtml(tier.name)}` : 'Fully Booked for Dates'}
              </button>
            </div>
          </div>
        `;
      }).join('');

      grid.querySelectorAll('.room-chip:not(:disabled)').forEach(chip => {
        chip.addEventListener('click', () => {
          selectedRoomByTier[chip.dataset.tier] = chip.dataset.roomId;
          renderAvailability(lastAvailabilityData);
        });
      });

      grid.querySelectorAll('[data-inspect-tier]').forEach(btn => {
        btn.addEventListener('click', () => {
          const tier = data.tiers.find(t => t.slug === btn.dataset.inspectTier);
          if (tier) openTierGalleryModal(tier, data.hotel, { ...data, guestsCount });
        });
      });

      grid.querySelectorAll('[data-book-tier]').forEach(btn => {
        btn.addEventListener('click', () => openCheckoutForTier(data, btn.dataset.bookTier));
      });

      renderComparisonMatrix(data, tierSlug => openCheckoutForTier(data, tierSlug));
      updateStickyBookingBar(data, guestsCount);

      // 21-day interactive calendar occupancy heatmap
      const baseBookable = Number(data.totalBookableRooms ?? data.hotel.roomCount);
      const mapByDate = new Map((data.heatmap || []).map(h => [h.date, h]));
      const cells = [];
      for (let i = 0; i < 21; i++) {
        const d = addDaysIso(todayIso(), i);
        const info = mapByDate.get(d);
        const open = info ? info.availableCount : baseBookable;
        const cls = open === 0 ? 'full' : (open <= Math.ceil(baseBookable * 0.35) ? 'busy' : '');
        const isActive = d === data.checkInDate ? 'active' : '';
        cells.push(`
          <button type="button" class="heatmap-cell ${cls} ${isActive}" data-heatmap-date="${d}" title="${d}: ${open} rooms open — click to check this date">
            <div style="color:var(--white-muted);font-size:0.65rem;">${d.slice(5)}</div>
            <div style="font-weight:700;color:${open === 0 ? '#fda4af' : '#6ee7b7'};margin-top:2px;">${open} free</div>
          </button>
        `);
      }
      heatmapEl.innerHTML = `
        <div class="heatmap-strip-title">Next 21 Days Availability Snapshot (Click any date to select)</div>
        <div class="heatmap-cells">${cells.join('')}</div>
      `;
      heatmapEl.querySelectorAll('[data-heatmap-date]').forEach(cell => {
        cell.addEventListener('click', () => {
          const picked = cell.dataset.heatmapDate;
          if (!picked) return;
          ciEl.value = picked;
          coEl.value = addDaysIso(picked, 1);
          coEl.min = addDaysIso(picked, 1);
          load();
        });
      });
    }

    async function load() {
      const ci = ciEl.value || todayIso();
      if (coEl.value <= ci) coEl.value = addDaysIso(ci, 1);
      coEl.min = addDaysIso(ci, 1);
      const co = coEl.value;
      const grid = document.getElementById('availTierGrid');

      try {
        const res = await fetch(`/api/hotels/${encodeURIComponent(slug)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`);
        const data = await res.json();
        if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to load availability');

        lastAvailabilityData = data;
        window.__LATEST_BRANCH_AVAIL = data;
        window.dispatchEvent(new CustomEvent('ilongostan:branch-availability-loaded', { detail: data }));
        renderAvailability(data);
      } catch (err) {
        grid.innerHTML = `<div class="ilo-alert error">${escapeHtml(err.message)}</div>`;
      }
    }

    refreshBtn.addEventListener('click', load);
    ciEl.addEventListener('change', load);
    coEl.addEventListener('change', load);
    window.addEventListener('ilongostan:booking-updated', load);
    load();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initNavbarGuestPill();
    window.addEventListener('ilongostan:passes-changed', () => initNavbarGuestPill(false));
    window.addEventListener('ilongostan:vault-synced', () => initNavbarGuestPill(false));
    window.addEventListener('ilongostan:profile-changed', () => initNavbarGuestPill(false));
    initHomeAvailability();
    initBranchAvailabilityWidget();
  });
})();
