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
      idempotencyKey: genIdempotencyKey(),
    };

    const totalTzs = activeCheckoutCtx.nights * activeCheckoutCtx.pricePerNightTzs;
    badgeEl.textContent = `${activeCheckoutCtx.hotelName.toUpperCase()} • LIVE PMS LOCK`;
    titleEl.textContent = activeCheckoutCtx.roomName
      ? `${activeCheckoutCtx.roomTypeName} — Room ${activeCheckoutCtx.roomName}`
      : activeCheckoutCtx.roomTypeName;

    const prefill = window.IlongostanPass?.getGuestPrefill?.() || null;
    const initialGuests = Math.max(1, Math.min(3, Number(opts.guestsCount || prefill?.defaultGuests || 2) || 2));
    const initialEta = prefill?.defaultEta || '14:00';
    const initialRequests = prefill?.specialRequests || '';
    const googleVaultActive = prefill?.source === 'google_vault';

    bodyEl.innerHTML = `
      <div class="ilo-modal-trust-bar">
        ✓ NO ACCOUNT REQUIRED • TZS 0 ONLINE DEPOSIT • PAY AT RECEPTION (CASH / M-PESA / YAS MIXX / AIRTEL)
      </div>
      ${googleVaultActive ? `<div class="ilo-vault-autofill-note">✓ Pre-filled from your Google Account Guest Vault (Zero Server Profile Storage)</div>` : ''}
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
            Confirm &amp; Lock Room Now (${formatTzs(totalTzs)})
          </button>
          <p style="font-size:0.75rem;color:var(--white-muted);text-align:center;margin-top:8px;">
            You will receive an instant Digital QR Check-In Pass right on this screen. Free cancellation anytime before arrival.
          </p>
        </div>
      </form>
      <div id="iloFormFeedback"></div>
    `;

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
            window.IlongostanGoogleVault?.syncLatestLocalChangesInBackground?.();
          }

          if (window.IlongostanPass) {
            bodyEl.innerHTML = window.IlongostanPass.buildPassHtml(b);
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
    openBookingModal,
    closeBookingModal,
    openSavedPassModal,
    openTierGalleryModal,
    formatTzs,
    todayIso,
    addDaysIso,
    escapeHtml,
  };

  /* ========================================
     PERSISTENT NAVBAR GUEST HUB PILL
     ======================================== */
  async function initNavbarGuestPill(forceSessionRefresh = false) {
    const link = document.querySelector('#navLinks a[href="/portal"], #navLinks a[href="/portal.html"]');
    if (!link) return;

    function applyAnonymousPill() {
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

    try {
      const data = await getGuestSession(forceSessionRefresh);
      if (data?.authenticated && data?.guest) {
        const prefill = window.IlongostanPass?.getGuestPrefill?.();
        const bestName = prefill?.name || data.guest.displayName || 'Guest';
        const firstName = String(bestName).trim().split(/\s+/)[0].slice(0, 14);
        const initial = firstName.charAt(0).toUpperCase() || 'G';
        const devicePasses = window.IlongostanPass?.getDevicePasses?.() || [];
        const activeCount = Math.max(
          (data.bookings || []).filter(b => b.status !== 'cancelled').length,
          devicePasses.filter(p => p.status !== 'cancelled').length
        );
        link.classList.add('nav-guest-pill');
        link.innerHTML = `<span class="nav-guest-avatar">${escapeHtml(initial)}</span><span>${escapeHtml(firstName)}</span>${activeCount > 0 ? `<span class="nav-pass-count">${activeCount}</span>` : ''}`;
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

  /* ========================================
     GUEST PORTAL (DEVICE PASSES + LOOKUP + GOOGLE DRIVE APPDATA HUB)
     ======================================== */
  async function initGuestPortal() {
    const portalRoot = document.getElementById('guestPortalApp');
    if (!portalRoot) return;

    const deviceSection = document.getElementById('portalDevicePassesSection');
    const lookupForm = document.getElementById('portalLookupForm');
    const lookupResult = document.getElementById('portalLookupResult');
    const authBox = document.getElementById('portalAuthBox');
    const bookingsListEl = document.getElementById('portalBookingsList');
    const params = new URLSearchParams(window.location.search);
    const fbCfg = window.ILONGOSTAN_FIREBASE_GUEST_CONFIG;

    let lastLookupQuery = null;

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
      if (accessToken && window.IlongostanGoogleVault) {
        window.IlongostanGoogleVault.saveAccessToken(accessToken, cred.user.email || '');
      }
      const res = await fetch('/api/guest/auth/firebase', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Firebase sign-in failed');
      invalidateGuestSession();
      if (data?.guest && window.IlongostanPass?.saveGuestPrefill) {
        window.IlongostanPass.saveGuestPrefill({
          name: data.guest.displayName || undefined,
          email: data.guest.email || undefined,
        });
      }
      if (accessToken && window.IlongostanGoogleVault) {
        await window.IlongostanGoogleVault.syncWithGoogleAccount({
          accessToken,
          guest: data.guest,
        });
      }
      return data;
    }

    function renderBookingCard(b, contactHint = '', opts = {}) {
      const badgeColor = b.status === 'cancelled' ? '#fda4af' : (b.status === 'checked_in' ? '#93c5fd' : '#6ee7b7');
      const canModify = b.status !== 'cancelled' && b.status !== 'checked_in';
      const waDigits = String(b.hotelWhatsapp || '').replace(/[^\d]/g, '');
      const whatsappHref = waDigits
        ? `https://wa.me/${waDigits}?text=${encodeURIComponent(`Hello ${b.hotelName}, ref ${b.bookingRef} for Room ${b.roomName}.`)}`
        : '';

      return `
        <div class="booking-history-card" data-ref="${escapeHtml(b.bookingRef)}">
          <div style="flex:1;min-width:250px;">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px;">
              <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${escapeHtml(b.bookingRef)}</strong>
              <span style="padding:3px 10px;border-radius:999px;font-size:0.7rem;font-weight:700;text-transform:uppercase;background:rgba(255,255,255,0.06);color:${badgeColor};border:1px solid ${badgeColor};">
                ${escapeHtml(String(b.status || 'confirmed').replace(/_/g, ' '))}
              </span>
              ${opts.deviceSaved ? `<span style="padding:2px 8px;border-radius:999px;font-size:0.66rem;background:rgba(212,168,83,0.14);color:var(--gold-light);border:1px solid rgba(212,168,83,0.3);">Saved Pass</span>` : ''}
            </div>
            <div style="font-size:1.05rem;font-weight:600;">${escapeHtml(b.hotelName)} — Room ${escapeHtml(b.roomName)}</div>
            <div style="font-size:0.86rem;color:var(--white-muted);margin-top:4px;">
              ${escapeHtml(b.checkInDate)} &rarr; ${escapeHtml(b.checkOutDate)} (${b.nights} night${b.nights > 1 ? 's' : ''}) &bull; <strong>${formatTzs(b.totalTzs)}</strong>
            </div>
            <div style="font-size:0.8rem;color:var(--white-muted);margin-top:3px;">
              Guest: ${escapeHtml(b.guestName || 'Guest')} (${escapeHtml(b.guestPhone || '')}) ${b.expectedArrivalTime ? `&bull; ETA: <strong>${escapeHtml(b.expectedArrivalTime)}</strong>` : ''}
            </div>
            ${canModify ? `
              <div class="portal-eta-row">
                <span style="font-size:0.74rem;color:var(--white-muted);">Update Arrival Time:</span>
                <input type="time" data-eta-input="${escapeHtml(b.bookingRef)}" value="${escapeHtml(b.expectedArrivalTime || '14:00')}" />
                <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.74rem;" data-eta-save="${escapeHtml(b.bookingRef)}" data-contact="${escapeHtml(contactHint)}">Save ETA</button>
              </div>
            ` : ''}
            <div data-card-feedback="${escapeHtml(b.bookingRef)}"></div>
          </div>
          <div class="portal-card-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-open-pass="${escapeHtml(b.bookingRef)}">QR Check-In Pass</button>
            <button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-ics-ref="${escapeHtml(b.bookingRef)}">Calendar (.ics)</button>
            ${whatsappHref ? `<a href="${whatsappHref}" target="_blank" rel="noopener" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;">WhatsApp</a>` : ''}
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-cancel-ref="${escapeHtml(b.bookingRef)}" data-contact="${escapeHtml(contactHint)}">Cancel</button>` : ''}
            ${opts.deviceSaved ? `<button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.74rem;opacity:0.75;" data-forget-ref="${escapeHtml(b.bookingRef)}" title="Remove from this browser only">Forget</button>` : ''}
          </div>
        </div>
      `;
    }

    async function runCrossPanelSync(source = 'any') {
      renderDevicePasses();
      window.IlongostanGoogleVault?.syncLatestLocalChangesInBackground?.();
      if (source !== 'lookup' && lastLookupQuery) {
        try {
          const res = await fetch(`/api/bookings/lookup?ref=${encodeURIComponent(lastLookupQuery.ref)}&contact=${encodeURIComponent(lastLookupQuery.contact)}`);
          const d = await res.json();
          if (res.ok && d?.booking && lookupResult) {
            lookupResult.innerHTML = `<div style="margin-top:14px;">${renderBookingCard(d.booking, lastLookupQuery.contact)}</div>`;
            wireCardActions(lookupResult, [d.booking], () => runCrossPanelSync('lookup'));
          }
        } catch {}
      }
      invalidateGuestSession();
      if (source !== 'account') {
        await refreshSession();
      } else {
        await initNavbarGuestPill(true);
      }
    }

    function wireCardActions(container, bookingsList, onDone) {
      const byRef = new Map(bookingsList.map(b => [String(b.bookingRef).toUpperCase(), b]));

      function showCardFeedback(ref, msg, isError = true) {
        const card = container.querySelector(`[data-ref="${CSS.escape(ref)}"]`);
        const slot = card?.querySelector(`[data-card-feedback="${CSS.escape(ref)}"]`);
        if (slot) {
          slot.innerHTML = `<div class="ilo-alert ${isError ? 'error' : 'success'}" style="margin-top:10px;">${escapeHtml(msg)}</div>`;
        }
      }

      container.querySelectorAll('[data-open-pass]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.openPass || '').toUpperCase());
          if (b) openSavedPassModal(b, { hideHubCta: true });
        });
      });

      container.querySelectorAll('[data-ics-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = byRef.get(String(btn.dataset.icsRef || '').toUpperCase());
          if (b && window.IlongostanPass) window.IlongostanPass.downloadCalendarInvite(b);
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
            window.IlongostanPass?.updateDevicePass?.(ref, { expectedArrivalTime });
            btn.textContent = '✓ ETA Saved';
            setTimeout(() => onDone(), 450);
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
              body: JSON.stringify({ contact, reason: 'Guest requested cancellation in Portal' }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Cancellation failed');
            window.IlongostanPass?.updateDevicePass?.(ref, { status: 'cancelled' });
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
          window.IlongostanPass?.removeDevicePass?.(btn.dataset.forgetRef);
          renderDevicePasses();
          initNavbarGuestPill();
        });
      });
    }

    function renderDevicePasses() {
      if (!deviceSection) return;
      const passes = window.IlongostanPass?.getDevicePasses?.() || [];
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
              <div style="font-size:0.75rem;color:var(--gold);text-transform:uppercase;letter-spacing:1.8px;">Saved on Device &amp; Synced to Google Account</div>
              <h2 style="font-family:var(--font-heading);font-size:1.45rem;margin-top:4px;">Your Digital Check-In Passes (${passes.length})</h2>
            </div>
            <div class="portal-card-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" id="refreshDevicePassesBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;">Refresh Live Status</button>
              <button type="button" id="clearDevicePassesBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;opacity:0.78;">Forget All on This Device</button>
            </div>
          </div>
          <div id="portalDevicePassesList">
            ${passes.map(b => renderBookingCard(b, b.guestPhone || b.guestEmail || '', { deviceSaved: true })).join('')}
          </div>
        </div>
      `;

      wireCardActions(document.getElementById('portalDevicePassesList'), passes, () => runCrossPanelSync('device'));

      document.getElementById('clearDevicePassesBtn')?.addEventListener('click', () => {
        window.IlongostanPass?.clearAllDevicePasses?.();
        renderDevicePasses();
        initNavbarGuestPill();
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
            if (res.ok && data?.booking) {
              window.IlongostanPass?.saveDevicePass?.(data.booking);
            }
          } catch {}
        }
        window.IlongostanGoogleVault?.syncLatestLocalChangesInBackground?.();
        renderDevicePasses();
      });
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
            lookupResult.innerHTML = `<div class="ilo-alert error">${escapeHtml(data?.error || 'Booking not found')}</div>`;
            return;
          }
          lastLookupQuery = { ref, contact };
          window.IlongostanPass?.saveDevicePass?.(data.booking);
          renderDevicePasses();
          window.IlongostanGoogleVault?.syncLatestLocalChangesInBackground?.();
          lookupResult.innerHTML = `<div style="margin-top:14px;">${renderBookingCard(data.booking, contact)}</div>`;
          wireCardActions(lookupResult, [data.booking], () => runCrossPanelSync('any'));
        } catch {
          lookupResult.innerHTML = '<div class="ilo-alert error">Lookup failed. Please check your connection.</div>';
        }
      });
    }

    async function refreshSession() {
      if (!authBox || !bookingsListEl) return;
      try {
        const data = await getGuestSession(true);
        if (data?.authenticated && data?.guest) {
          const devicePasses = window.IlongostanPass?.getDevicePasses?.() || [];
          const existingRefs = new Set((data.bookings || []).map(b => b.bookingRef));
          const unlinked = devicePasses.filter(p => !existingRefs.has(p.bookingRef) && (p.guestPhone || p.guestEmail));
          const prefill = window.IlongostanPass?.getGuestPrefill?.() || {};
          const hasDriveTok = Boolean(window.IlongostanGoogleVault?.getAccessToken?.());
          const syncMeta = window.IlongostanGoogleVault?.getSyncMeta?.() || {};
          const isGoogleUser = data.guest.provider === 'firebase';
          const isSynced = hasDriveTok && syncMeta.status === 'synced';
          const displayName = prefill?.name || data.guest.displayName || 'Guest';
          const phoneVal = prefill?.phone || data.guest.phone || '';
          const emailVal = data.guest.email || prefill?.email || '';

          authBox.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
              <div>
                <div class="hub-device-badge">${isGoogleUser ? '✓ Zero-DB Google Session (30 Days)' : '✓ Device Remembered for 30 Days'}</div>
                <h3 style="margin-top:2px;">${escapeHtml(displayName)}</h3>
                <p style="font-size:0.84rem;color:var(--white-muted);">${escapeHtml(emailVal || phoneVal || '')}</p>
              </div>
              <button type="button" id="portalLogoutBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.78rem;">Sign Out of Device</button>
            </div>

            <div class="google-vault-card">
              <div class="google-vault-header">
                <div>
                  <div class="vault-sync-pill ${isSynced ? 'synced' : (isGoogleUser ? 'reconnect' : 'local')}">
                    ${isSynced
                      ? '✓ Stored in Your Google Account (Drive AppData)'
                      : isGoogleUser
                        ? 'Google Signed In • Click Connect to Sync Drive Storage'
                        : '✓ Stored Privately on This Device'}
                  </div>
                  <div style="font-size:0.76rem;color:var(--white-muted);margin-top:4px;">
                    Store your name, WhatsApp phone, preferred branch &amp; passes directly in your own Google Drive AppData folder (zero profile storage strain on our servers).
                  </div>
                </div>
                ${isGoogleUser && fbCfg ? `
                  <button type="button" id="reconnectGoogleVaultBtn" class="btn ${isSynced ? 'btn-outline' : 'btn-primary'}" style="padding:7px 14px;font-size:0.74rem;white-space:nowrap;">
                    ${isSynced ? 'Sync Now' : 'Connect Google Drive Sync'}
                  </button>
                ` : ''}
              </div>

              <form id="googleVaultProfileForm" class="ilo-form-grid" style="margin-top:12px;">
                <div class="ilo-form-group">
                  <label for="vaultName">Full Name</label>
                  <input id="vaultName" type="text" maxlength="120" value="${escapeHtml(displayName)}" placeholder="Your full name" />
                </div>
                <div class="ilo-form-group">
                  <label for="vaultPhone">Phone / WhatsApp</label>
                  <input id="vaultPhone" type="tel" maxlength="40" value="${escapeHtml(phoneVal)}" placeholder="e.g. 0744 306 626" />
                </div>
                <div class="ilo-form-group">
                  <label for="vaultBranch">Preferred Lodge</label>
                  <select id="vaultBranch">
                    <option value="" ${!prefill?.preferredBranch ? 'selected' : ''}>Any Branch</option>
                    <option value="dodoma" ${prefill?.preferredBranch === 'dodoma' ? 'selected' : ''}>Dodoma</option>
                    <option value="mbeya" ${prefill?.preferredBranch === 'mbeya' ? 'selected' : ''}>Mbeya</option>
                    <option value="dar" ${prefill?.preferredBranch === 'dar' ? 'selected' : ''}>Dar es Salaam</option>
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="vaultGuests">Default Guests</label>
                  <select id="vaultGuests">
                    <option value="1" ${Number(prefill?.defaultGuests) === 1 ? 'selected' : ''}>1 Guest</option>
                    <option value="2" ${(!prefill?.defaultGuests || Number(prefill?.defaultGuests) === 2) ? 'selected' : ''}>2 Guests</option>
                    <option value="3" ${Number(prefill?.defaultGuests) === 3 ? 'selected' : ''}>3 Guests</option>
                  </select>
                </div>
                <div class="ilo-form-group">
                  <label for="vaultEta">Default Arrival</label>
                  <input id="vaultEta" type="time" value="${escapeHtml(prefill?.defaultEta || '14:00')}" />
                </div>
                <div class="ilo-form-group">
                  <label for="vaultRequests">Default Room Note</label>
                  <input id="vaultRequests" type="text" maxlength="200" value="${escapeHtml(prefill?.specialRequests || '')}" placeholder="e.g. Quiet floor" />
                </div>
                <div class="ilo-form-group full" style="display:flex;flex-direction:row;gap:10px;align-items:center;flex-wrap:wrap;">
                  <button type="submit" id="saveGoogleVaultProfileBtn" class="btn btn-primary" style="padding:9px 16px;font-size:0.78rem;">
                    ${isGoogleUser ? 'Save Details to My Google Account' : 'Save Details on This Device'}
                  </button>
                  <span id="vaultProfileStatus" style="font-size:0.76rem;color:var(--white-muted);"></span>
                </div>
              </form>
            </div>

            ${unlinked.length ? `
              <div class="ilo-alert success" style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                <span>Found <strong>${unlinked.length}</strong> reservation pass(es) saved on this device not yet linked to your Guest Hub.</span>
                <button type="button" id="linkDevicePassesBtn" class="btn btn-primary" style="padding:7px 14px;font-size:0.75rem;">Link to My Account</button>
              </div>
            ` : ''}
          `;

          document.getElementById('portalLogoutBtn').addEventListener('click', async () => {
            window.IlongostanGoogleVault?.clearAccessToken?.();
            if (fbCfg) {
              try {
                const { auth, authMod } = await getFirebaseClient();
                await authMod.signOut(auth);
              } catch {}
            }
            await fetch('/api/guest/auth/logout', { method: 'POST' });
            invalidateGuestSession();
            await refreshSession();
            await initNavbarGuestPill(true);
          });

          async function triggerGoogleDriveReconnect(profileOverride = null) {
            if (!fbCfg) return { ok: false, reason: 'no_firebase' };
            const { auth, authMod } = await getFirebaseClient();
            const provider = buildGoogleProvider(authMod, emailVal, true);
            const cred = await authMod.signInWithPopup(auth, provider);
            const oauthCred = authMod.GoogleAuthProvider.credentialFromResult(cred);
            const accessToken = oauthCred?.accessToken || '';
            if (!accessToken) return { ok: false, reason: 'scope_denied' };
            window.IlongostanGoogleVault?.saveAccessToken?.(accessToken, cred.user.email || '');
            return window.IlongostanGoogleVault.syncWithGoogleAccount({
              accessToken,
              guest: data.guest,
              profileOverride,
              forcePush: true,
            });
          }

          document.getElementById('reconnectGoogleVaultBtn')?.addEventListener('click', async e => {
            const btn = e.currentTarget;
            const statusEl = document.getElementById('vaultProfileStatus');
            btn.disabled = true;
            btn.textContent = 'Syncing...';
            try {
              const syncRes = hasDriveTok
                ? await window.IlongostanGoogleVault.syncWithGoogleAccount({ accessToken: window.IlongostanGoogleVault.getAccessToken(), guest: data.guest, forcePush: true })
                : await triggerGoogleDriveReconnect();
              if (!syncRes?.ok) {
                throw new Error(syncRes?.reason === 'scope_denied'
                  ? 'Google Drive AppData permission was not granted or awaits Google Cloud OAuth verification.'
                  : 'Google Drive sync could not complete.');
              }
              renderDevicePasses();
              await refreshSession();
            } catch (err) {
              if (statusEl) statusEl.innerHTML = `<span style="color:#fda4af;">${escapeHtml(err.message || 'Could not sync with Google.')}</span>`;
              btn.disabled = false;
              btn.textContent = hasDriveTok ? 'Sync Now' : 'Connect Google Drive Sync';
            }
          });

          document.getElementById('googleVaultProfileForm')?.addEventListener('submit', async e => {
            e.preventDefault();
            const saveBtn = document.getElementById('saveGoogleVaultProfileBtn');
            const statusEl = document.getElementById('vaultProfileStatus');
            const profileOverride = {
              name: document.getElementById('vaultName')?.value.trim() || displayName,
              phone: document.getElementById('vaultPhone')?.value.trim() || '',
              email: emailVal,
              preferredBranch: document.getElementById('vaultBranch')?.value || '',
              defaultGuests: Number(document.getElementById('vaultGuests')?.value || 2) || 2,
              defaultEta: document.getElementById('vaultEta')?.value || '14:00',
              specialRequests: document.getElementById('vaultRequests')?.value.trim() || '',
            };
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
            window.IlongostanPass?.saveGuestPrefill?.({ ...profileOverride, source: isGoogleUser ? 'google_vault' : 'device' });

            let activeTok = window.IlongostanGoogleVault?.getAccessToken?.() || '';
            if (isGoogleUser && activeTok && window.IlongostanGoogleVault) {
              const res = await window.IlongostanGoogleVault.syncWithGoogleAccount({
                accessToken: activeTok,
                guest: data.guest,
                profileOverride,
                forcePush: true,
              });
              if (res?.ok) {
                if (statusEl) statusEl.innerHTML = '<span style="color:#6ee7b7;">✓ Saved directly in your Google Account (zero DB writes)</span>';
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save Details to My Google Account';
                initNavbarGuestPill();
                return;
              }
            }
            if (isGoogleUser && fbCfg) {
              try {
                const res = await triggerGoogleDriveReconnect(profileOverride);
                if (res?.ok) {
                  if (statusEl) statusEl.innerHTML = '<span style="color:#6ee7b7;">✓ Saved directly in your Google Account</span>';
                  await refreshSession();
                  return;
                }
              } catch {}
            }
            if (statusEl) {
              statusEl.innerHTML = isGoogleUser
                ? '<span style="color:var(--gold-light);">Saved on device — click "Connect Google Drive Sync" above to push to your Google Account.</span>'
                : '<span style="color:#6ee7b7;">✓ Saved on this device for instant booking prefill</span>';
            }
            saveBtn.disabled = false;
            saveBtn.textContent = isGoogleUser ? 'Save Details to My Google Account' : 'Save Details on This Device';
            initNavbarGuestPill();
          });

          document.getElementById('linkDevicePassesBtn')?.addEventListener('click', async e => {
            e.currentTarget.disabled = true;
            e.currentTarget.textContent = 'Linking...';
            for (const p of unlinked) {
              await fetch('/api/guest/link-pass', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ bookingRef: p.bookingRef, contact: p.guestPhone || p.guestEmail }),
              }).catch(() => {});
            }
            invalidateGuestSession();
            refreshSession();
          });

          if (!data.bookings?.length) {
            bookingsListEl.innerHTML = `<p style="color:var(--white-muted);">No reservations linked to this session yet. Any booking you make across Dodoma, Mbeya, or Dar es Salaam while signed in — or with matching Gmail/phone — appears here automatically (and your saved passes roam via your Google Account).</p>`;
          } else {
            bookingsListEl.innerHTML = data.bookings.map(b => renderBookingCard(b)).join('');
            wireCardActions(bookingsListEl, data.bookings, () => runCrossPanelSync('account').then(refreshSession));
          }
          initNavbarGuestPill();
        } else {
          renderAuthForms();
          bookingsListEl.innerHTML = `<p style="color:var(--white-muted);">Sign in above with Gmail / Google to store your profile &amp; preferences directly inside your own Google account (zero database strain) and auto-fill bookings anywhere — or use Quick Booking Lookup / Device Passes above without any account.</p>`;
          initNavbarGuestPill();
        }
      } catch {
        renderAuthForms();
      }
    }

    function renderAuthForms() {
      authBox.innerHTML = `
        <div class="hub-device-badge">✓ Optional • Zero-DB Profile Storage in Your Google Account</div>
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
          <p style="font-size:0.74rem;color:var(--white-muted);text-align:center;margin:2px 0 10px;">
            Saves your contact details &amp; passes privately in your Google account so our servers store zero personal profile data.
          </p>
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
            <button type="submit" id="authSubmitBtn" class="btn btn-primary" style="width:100%;justify-content:center;">Sign In &amp; Remember Device</button>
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
        submitBtn.textContent = 'Sign In & Remember Device';
      });
      tabReg.addEventListener('click', () => {
        mode = 'register';
        tabReg.classList.add('selected');
        tabLogin.classList.remove('selected');
        nameGrp.style.display = 'flex';
        phoneGrp.style.display = 'flex';
        emailGrp.className = 'ilo-form-group';
        submitBtn.textContent = 'Create Free Guest Hub Account';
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
          invalidateGuestSession();
          refreshSession();
        } catch (err) {
          errEl.innerHTML = `<div class="ilo-alert error">${escapeHtml(err.message)}</div>`;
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
            renderDevicePasses();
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
                ? 'One-click Google popup is awaiting provider activation in Firebase Console. Sign in or create a free Hub account below.'
                : (err?.message || 'Google sign-in unavailable.');
            errEl.innerHTML = `<div class="ilo-alert ${isProviderPending ? 'success' : 'error'}" style="color:${isProviderPending ? 'var(--gold-light)' : '#fecdd3'};">${escapeHtml(friendly)}</div>`;
            googleBtn.disabled = false;
            if (googleBtnLabel) googleBtnLabel.textContent = 'Continue with Gmail / Google';
          }
        });
      }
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

    renderDevicePasses();
    refreshSession();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initNavbarGuestPill();
    window.addEventListener('ilongostan:passes-changed', () => initNavbarGuestPill(false));
    window.addEventListener('ilongostan:vault-synced', () => initNavbarGuestPill(false));
    initHomeAvailability();
    initBranchAvailabilityWidget();
    initGuestPortal();
  });
})();
