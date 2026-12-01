/* ========================================
   ILONGOSTAN LODGE — Live Cloudflare Booking Engine, Digital QR Pass & Guest Hub
   ======================================== */

(function () {
  'use strict';

  const TZS_FMT = new Intl.NumberFormat('en-US');
  const formatTzs = amount => `TZS ${TZS_FMT.format(Number(amount || 0))}`;

  function todayIso() {
    return new Date().toISOString().slice(0, 10);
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

    badgeEl.textContent = `${tier.categoryLabel || 'SUITE'} • ${formatTzs(tier.priceTzs)} / NIGHT`;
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
            Book ${escapeHtml(tier.name)} (${formatTzs(tier.priceTzs)} / night) &rarr;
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
      wrap.innerHTML = `<iframe style="width:100%;height:100%;border:0;" src="https://www.youtube.com/embed/${encodeURIComponent(tier.youtubeId)}?autoplay=1&rel=0" allow="autoplay; fullscreen" allowfullscreen></iframe>`;
    });

    document.getElementById('iloGalBookBtn')?.addEventListener('click', () => {
      const firstOpen = tier.availableRooms?.[0];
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

    bodyEl.innerHTML = `
      <div class="ilo-modal-trust-bar">
        ✓ NO ACCOUNT REQUIRED • TZS 0 ONLINE DEPOSIT • PAY AT RECEPTION (CASH / M-PESA / YAS MIXX / AIRTEL)
      </div>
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
            <option value="1">1 Guest</option>
            <option value="2" selected>2 Guests</option>
            <option value="3">3 Guests</option>
          </select>
        </div>
        <div class="ilo-form-group">
          <label for="iloEta">Expected Arrival Time</label>
          <input id="iloEta" type="time" value="14:00" />
        </div>
        <div class="ilo-form-group">
          <label for="iloRoomChoice">Room Assignment</label>
          <input id="iloRoomChoice" type="text" readonly value="${escapeHtml(activeCheckoutCtx.roomName ? `Room ${activeCheckoutCtx.roomName}` : 'Best Available in Tier')}" />
        </div>
        <div class="ilo-form-group full">
          <label for="iloSpecialRequests">Special Requests (Optional)</label>
          <textarea id="iloSpecialRequests" rows="2" placeholder="Late flight arrival, extra pillows, quiet floor..."></textarea>
        </div>
        <div class="ilo-form-group full">
          <label class="ilo-check-row">
            <input id="iloRememberDevice" type="checkbox" checked />
            <span>Remember my name, phone &amp; Digital Check-In Pass on this device (no account needed)</span>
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

    // Signed-in guest takes priority over anonymous local prefill
    fetch('/api/guest/me').then(r => r.json()).then(data => {
      if (data?.authenticated && data?.guest) {
        const n = document.getElementById('iloGuestName');
        const e = document.getElementById('iloGuestEmail');
        const p = document.getElementById('iloGuestPhone');
        if (n && data.guest.displayName) n.value = data.guest.displayName;
        if (e && data.guest.email) e.value = data.guest.email;
        if (p && data.guest.phone) p.value = data.guest.phone;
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
          }

          if (window.IlongostanPass) {
            bodyEl.innerHTML = window.IlongostanPass.buildPassHtml(b);
            window.IlongostanPass.wirePassActions(bodyEl, b);
          } else {
            bodyEl.innerHTML = `<div class="ilo-receipt-ref">${escapeHtml(b.bookingRef)}</div>`;
          }
          window.dispatchEvent(new CustomEvent('ilongostan:booking-updated', { detail: b }));
          return;
        }

        if (res.status === 409) {
          activeCheckoutCtx.idempotencyKey = genIdempotencyKey();
          activeCheckoutCtx.roomId = '';
          const altCount = (data?.availableRoomIds || []).length;
          feedback.innerHTML = `
            <div class="ilo-alert error">
              <strong>Room Just Taken!</strong> ${escapeHtml(data?.error || 'That specific room was just reserved.')}
              ${altCount > 0 ? `<br>We found <strong>${altCount}</strong> alternative room(s) open — click Confirm again to auto-assign an available room, or close to pick another.` : ''}
            </div>
          `;
          if (altCount > 0) {
            document.getElementById('iloRoomChoice').value = 'Auto-Assign Available Room';
            btn.disabled = false;
            btn.textContent = `Assign Next Available Room (${formatTzs(totalTzs)})`;
          } else {
            btn.disabled = false;
            btn.textContent = 'Unavailable for Selected Dates';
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
  async function initNavbarGuestPill() {
    const link = document.querySelector('#navLinks a[href="/portal.html"]');
    if (!link) return;

    const passes = window.IlongostanPass?.getDevicePasses?.() || [];
    const activePassCount = passes.filter(p => p.status !== 'cancelled').length;

    function applyAnonymousPill() {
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
      const res = await fetch('/api/guest/me');
      const data = await res.json();
      if (data?.authenticated && data?.guest) {
        const firstName = String(data.guest.displayName || 'Guest').trim().split(/\s+/)[0].slice(0, 14);
        const initial = firstName.charAt(0).toUpperCase() || 'G';
        const activeCount = (data.bookings || []).filter(b => b.status !== 'cancelled').length;
        link.classList.add('nav-guest-pill');
        link.innerHTML = `<span class="nav-guest-avatar">${escapeHtml(initial)}</span><span>${escapeHtml(firstName)}</span>${activeCount > 0 ? `<span class="nav-pass-count">${activeCount}</span>` : ''}`;
      }
    } catch {}
  }

  /* ========================================
     HOMEPAGE LIVE CARDS & SEARCH BAR
     ======================================== */
  async function initHomeAvailability() {
    const searchForm = document.getElementById('homeAvailabilityForm');
    const checkInEl = document.getElementById('homeCheckIn');
    const checkOutEl = document.getElementById('homeCheckOut');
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
        window.location.href = `/${branch}.html?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}#live-availability`;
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

  function updateStickyBookingBar(data) {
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
        pricePerNightTzs: room.priceTzs,
      });
    }

    async function load() {
      const ci = ciEl.value || todayIso();
      if (coEl.value <= ci) coEl.value = addDaysIso(ci, 1);
      coEl.min = addDaysIso(ci, 1);
      const co = coEl.value;
      const grid = document.getElementById('availTierGrid');
      const pill = document.getElementById('branchSyncPill');
      const subtitle = document.getElementById('branchAvailabilitySubtitle');
      const heatmapEl = document.getElementById('availHeatmap');

      try {
        const res = await fetch(`/api/hotels/${encodeURIComponent(slug)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`);
        const data = await res.json();
        if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to load availability');

        window.__LATEST_BRANCH_AVAIL = data;
        window.dispatchEvent(new CustomEvent('ilongostan:branch-availability-loaded', { detail: data }));

        pill.innerHTML = `<span class="live-dot"></span> ${data.totalAvailableCount} of ${data.hotel.roomCount} Rooms Available (${data.nights} night${data.nights > 1 ? 's' : ''})`;
        subtitle.textContent = `Showing live room inventory for ${ci} → ${co}. No account needed — pay TZS 0 online and verify instantly with ${data.hotel.city} reception.`;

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
            load();
          });
        });

        grid.querySelectorAll('[data-inspect-tier]').forEach(btn => {
          btn.addEventListener('click', () => {
            const tier = data.tiers.find(t => t.slug === btn.dataset.inspectTier);
            if (tier) openTierGalleryModal(tier, data.hotel, data);
          });
        });

        grid.querySelectorAll('[data-book-tier]').forEach(btn => {
          btn.addEventListener('click', () => openCheckoutForTier(data, btn.dataset.bookTier));
        });

        renderComparisonMatrix(data, tierSlug => openCheckoutForTier(data, tierSlug));
        updateStickyBookingBar(data);

        // 21-day calendar occupancy heatmap
        const mapByDate = new Map((data.heatmap || []).map(h => [h.date, h]));
        const cells = [];
        for (let i = 0; i < 21; i++) {
          const d = addDaysIso(todayIso(), i);
          const info = mapByDate.get(d);
          const open = info ? info.availableCount : data.hotel.roomCount;
          const cls = open === 0 ? 'full' : (open <= Math.ceil(data.hotel.roomCount * 0.35) ? 'busy' : '');
          cells.push(`
            <div class="heatmap-cell ${cls}" title="${d}: ${open} rooms open">
              <div style="color:var(--white-muted);font-size:0.65rem;">${d.slice(5)}</div>
              <div style="font-weight:700;color:${open === 0 ? '#fda4af' : '#6ee7b7'};margin-top:2px;">${open} free</div>
            </div>
          `);
        }
        heatmapEl.innerHTML = `
          <div class="heatmap-strip-title">Next 21 Days Availability Snapshot</div>
          <div class="heatmap-cells">${cells.join('')}</div>
        `;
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
     GUEST PORTAL (DEVICE PASSES + LOOKUP + OPTIONAL 30-DAY GMAIL HUB)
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

    if (params.get('ref')) {
      const refInput = document.getElementById('lookupRef');
      if (refInput) refInput.value = params.get('ref');
    }

    function renderBookingCard(b, contactHint = '', opts = {}) {
      const badgeColor = b.status === 'cancelled' ? '#fda4af' : (b.status === 'checked_in' ? '#93c5fd' : '#6ee7b7');
      const canModify = b.status !== 'cancelled' && b.status !== 'checked_in';
      const whatsappHref = b.hotelWhatsapp
        ? `https://wa.me/${b.hotelWhatsapp}?text=${encodeURIComponent(`Hello ${b.hotelName}, ref ${b.bookingRef} for Room ${b.roomName}.`)}`
        : '';

      return `
        <div class="booking-history-card" data-ref="${escapeHtml(b.bookingRef)}">
          <div style="flex:1;min-width:250px;">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px;">
              <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${escapeHtml(b.bookingRef)}</strong>
              <span style="padding:3px 10px;border-radius:999px;font-size:0.7rem;font-weight:700;text-transform:uppercase;background:rgba(255,255,255,0.06);color:${badgeColor};border:1px solid ${badgeColor};">
                ${escapeHtml(String(b.status || 'confirmed').replace(/_/g, ' '))}
              </span>
              ${opts.deviceSaved ? `<span style="padding:2px 8px;border-radius:999px;font-size:0.66rem;background:rgba(212,168,83,0.14);color:var(--gold-light);border:1px solid rgba(212,168,83,0.3);">Saved on Device</span>` : ''}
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
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" style="padding:9px 14px;font-size:0.76rem;" data-open-pass="${escapeHtml(b.bookingRef)}">QR Check-In Pass</button>
            <button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-ics-ref="${escapeHtml(b.bookingRef)}">Calendar (.ics)</button>
            ${whatsappHref ? `<a href="${whatsappHref}" target="_blank" rel="noopener" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;">WhatsApp</a>` : ''}
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-cancel-ref="${escapeHtml(b.bookingRef)}" data-contact="${escapeHtml(contactHint)}">Cancel</button>` : ''}
            ${opts.deviceSaved ? `<button type="button" class="btn btn-outline" style="padding:9px 12px;font-size:0.74rem;opacity:0.75;" data-forget-ref="${escapeHtml(b.bookingRef)}" title="Remove from this browser only">Forget</button>` : ''}
          </div>
        </div>
      `;
    }

    function wireCardActions(container, bookingsList, onDone) {
      const byRef = new Map(bookingsList.map(b => [String(b.bookingRef).toUpperCase(), b]));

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
            setTimeout(() => onDone(), 600);
          } catch (err) {
            alert(err.message);
            btn.disabled = false;
            btn.textContent = 'Save ETA';
          }
        });
      });

      container.querySelectorAll('[data-cancel-ref]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const ref = btn.dataset.cancelRef;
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
            alert(err.message);
            btn.disabled = false;
            btn.textContent = 'Cancel';
          }
        });
      });

      container.querySelectorAll('[data-forget-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          window.IlongostanPass?.removeDevicePass?.(btn.dataset.forgetRef);
          renderDevicePasses();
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
              <div style="font-size:0.75rem;color:var(--gold);text-transform:uppercase;letter-spacing:1.8px;">Saved Automatically On This Device • No Account Needed</div>
              <h2 style="font-family:var(--font-heading);font-size:1.45rem;margin-top:4px;">Your Device Digital Check-In Passes (${passes.length})</h2>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" id="refreshDevicePassesBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;">Refresh Live Status</button>
              <button type="button" id="clearDevicePassesBtn" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;opacity:0.78;">Forget All on This Device</button>
            </div>
          </div>
          <div id="portalDevicePassesList">
            ${passes.map(b => renderBookingCard(b, b.guestPhone || b.guestEmail || '', { deviceSaved: true })).join('')}
          </div>
        </div>
      `;

      wireCardActions(document.getElementById('portalDevicePassesList'), passes, renderDevicePasses);

      document.getElementById('clearDevicePassesBtn')?.addEventListener('click', () => {
        window.IlongostanPass?.clearAllDevicePasses?.();
        renderDevicePasses();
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
          window.IlongostanPass?.saveDevicePass?.(data.booking);
          renderDevicePasses();
          lookupResult.innerHTML = `<div style="margin-top:14px;">${renderBookingCard(data.booking, contact)}</div>`;
          wireCardActions(lookupResult, [data.booking], () => lookupForm.dispatchEvent(new Event('submit')));
        } catch {
          lookupResult.innerHTML = '<div class="ilo-alert error">Lookup failed. Please check your connection.</div>';
        }
      });
    }

    async function refreshSession() {
      if (!authBox || !bookingsListEl) return;
      try {
        const res = await fetch('/api/guest/me');
        const data = await res.json();
        if (data?.authenticated && data?.guest) {
          const devicePasses = window.IlongostanPass?.getDevicePasses?.() || [];
          const existingRefs = new Set((data.bookings || []).map(b => b.bookingRef));
          const unlinked = devicePasses.filter(p => !existingRefs.has(p.bookingRef) && (p.guestPhone || p.guestEmail));

          authBox.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
              <div>
                <div class="hub-device-badge">✓ Device Remembered for 30 Days</div>
                <h3 style="margin-top:2px;">${escapeHtml(data.guest.displayName)}</h3>
                <p style="font-size:0.84rem;color:var(--white-muted);">${escapeHtml(data.guest.email || data.guest.phone || '')}</p>
              </div>
              <button type="button" id="portalLogoutBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.78rem;">Sign Out of Device</button>
            </div>
            ${unlinked.length ? `
              <div class="ilo-alert success" style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                <span>Found <strong>${unlinked.length}</strong> reservation pass(es) saved on this device not yet linked to your Guest Hub.</span>
                <button type="button" id="linkDevicePassesBtn" class="btn btn-primary" style="padding:7px 14px;font-size:0.75rem;">Link to My Account</button>
              </div>
            ` : ''}
          `;
          document.getElementById('portalLogoutBtn').addEventListener('click', async () => {
            await fetch('/api/guest/auth/logout', { method: 'POST' });
            refreshSession();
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
            refreshSession();
          });

          if (!data.bookings?.length) {
            bookingsListEl.innerHTML = `<p style="color:var(--white-muted);">No reservations linked to this account yet. Any booking you make across Dodoma, Mbeya, or Dar es Salaam while signed in — or with matching Gmail/phone — appears here automatically.</p>`;
          } else {
            bookingsListEl.innerHTML = data.bookings.map(b => renderBookingCard(b)).join('');
            wireCardActions(bookingsListEl, data.bookings, refreshSession);
          }
          initNavbarGuestPill();
        } else {
          renderAuthForms();
          bookingsListEl.innerHTML = `<p style="color:var(--white-muted);">Sign in above with your Gmail or Email to keep your cross-branch stay history on this device for 30 days — or use Quick Booking Lookup / Device Passes above without any account.</p>`;
        }
      } catch {
        renderAuthForms();
      }
    }

    function renderAuthForms() {
      const fbCfg = window.ILONGOSTAN_FIREBASE_GUEST_CONFIG;
      authBox.innerHTML = `
        <div class="hub-device-badge">✓ Optional • Device Stays Signed In 30 Days</div>
        ${fbCfg ? `
          <button type="button" id="firebaseGoogleSignInBtn" class="btn-google-signin">
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#EA4335" d="M12 10.2v3.9h5.5c-.2 1.3-1.5 3.9-5.5 3.9-3.3 0-6-2.7-6-6s2.7-6 6-6c1.9 0 3.1.8 3.9 1.5l2.7-2.6C16.9 3.3 14.7 2.4 12 2.4 6.7 2.4 2.4 6.7 2.4 12s4.3 9.6 9.6 9.6c5.5 0 9.2-3.9 9.2-9.4 0-.6-.1-1.1-.2-1.6H12z"/>
              <path fill="#34A853" d="M3.5 7.5l3.2 2.3C7.5 7.7 9.6 6 12 6c1.9 0 3.1.8 3.9 1.5l2.7-2.6C16.9 3.3 14.7 2.4 12 2.4 8.2 2.4 4.9 4.5 3.5 7.5z" opacity="0.01"/>
            </svg>
            Continue with Gmail / Google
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
          refreshSession();
        } catch (err) {
          errEl.innerHTML = `<div class="ilo-alert error">${escapeHtml(err.message)}</div>`;
        }
      });

      const googleBtn = document.getElementById('firebaseGoogleSignInBtn');
      if (googleBtn && fbCfg) {
        googleBtn.addEventListener('click', async () => {
          const errEl = document.getElementById('portalAuthError');
          errEl.innerHTML = '';
          try {
            const { initializeApp, getApps } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js');
            const { getAuth, GoogleAuthProvider, signInWithPopup, setPersistence, browserLocalPersistence } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js');
            const app = getApps().length ? getApps()[0] : initializeApp(fbCfg);
            const auth = getAuth(app);
            await setPersistence(auth, browserLocalPersistence);
            const cred = await signInWithPopup(auth, new GoogleAuthProvider());
            const idToken = await cred.user.getIdToken();
            const res = await fetch('/api/guest/auth/firebase', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Firebase sign-in failed');
            refreshSession();
          } catch (err) {
            const msg = String(err?.code || err?.message || '');
            const isProviderPending = msg.includes('operation-not-allowed') || msg.includes('configuration-not-found') || msg.includes('admin-restricted-operation');
            const friendly = isProviderPending
              ? 'One-click Google popup is awaiting provider activation in Firebase Console. Sign in or create a free Hub account with your Gmail address below — this device will remember you for 30 days!'
              : (err?.message || 'Google sign-in unavailable.');
            errEl.innerHTML = `<div class="ilo-alert ${isProviderPending ? 'success' : 'error'}" style="color:${isProviderPending ? 'var(--gold-light)' : '#fecdd3'};">${escapeHtml(friendly)}</div>`;
          }
        });
      }
    }

    renderDevicePasses();
    refreshSession();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initNavbarGuestPill();
    initHomeAvailability();
    initBranchAvailabilityWidget();
    initGuestPortal();
  });
})();
