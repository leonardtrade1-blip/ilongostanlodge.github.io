/* ========================================
   ILONGOSTAN LODGE — Live Cloudflare-First Booking Engine & Guest Portal Client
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
            <h3 id="iloModalTitle" style="font-family:var(--font-heading);font-size:1.5rem;color:var(--white);margin-top:4px;">Confirm Your Stay</h3>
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

  let activeCheckoutCtx = null;

  function openBookingModal(opts) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');

    activeCheckoutCtx = {
      hotelSlug: opts.hotelSlug,
      hotelName: opts.hotelName || `Ilongostan Lodge ${opts.hotelSlug}`,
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

    bodyEl.innerHTML = `
      <div class="ilo-summary-box">
        <div><span style="color:var(--white-muted);font-size:0.75rem;display:block;">CHECK-IN</span><strong>${escapeHtml(activeCheckoutCtx.checkInDate)}</strong></div>
        <div><span style="color:var(--white-muted);font-size:0.75rem;display:block;">CHECK-OUT</span><strong>${escapeHtml(activeCheckoutCtx.checkOutDate)}</strong> (${activeCheckoutCtx.nights} night${activeCheckoutCtx.nights > 1 ? 's' : ''})</div>
        <div><span style="color:var(--white-muted);font-size:0.75rem;display:block;">RATE</span><strong>${formatTzs(activeCheckoutCtx.pricePerNightTzs)}</strong> / night</div>
        <div><span style="color:var(--white-muted);font-size:0.75rem;display:block;">TOTAL QUOTED</span><strong style="color:var(--gold-light);font-size:1.05rem;">${formatTzs(totalTzs)}</strong></div>
      </div>
      <form id="iloBookingForm" class="ilo-form-grid">
        <div class="ilo-form-group">
          <label for="iloGuestName">Full Name *</label>
          <input id="iloGuestName" type="text" required placeholder="e.g. Amina Juma" maxlength="120" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestPhone">Phone / WhatsApp *</label>
          <input id="iloGuestPhone" type="tel" required placeholder="e.g. 0744 306 626" maxlength="40" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestEmail">Email (for Portal History)</label>
          <input id="iloGuestEmail" type="email" placeholder="guest@example.com" maxlength="160" />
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
        <div class="ilo-form-group full" style="margin-top:4px;">
          <button type="submit" id="iloConfirmBtn" class="btn btn-primary" style="width:100%;justify-content:center;">
            Confirm &amp; Lock Room Now (${formatTzs(totalTzs)})
          </button>
          <p style="font-size:0.75rem;color:var(--white-muted);text-align:center;margin-top:8px;">
            Instant live lock directly with ${escapeHtml(activeCheckoutCtx.hotelName)} reception PMS. Payment settled at arrival or via branch mobile number.
          </p>
        </div>
      </form>
      <div id="iloFormFeedback"></div>
    `;

    backdrop.classList.add('open');
    document.body.style.overflow = 'hidden';

    // Pre-fill signed-in guest details if available
    fetch('/api/guest/me').then(r => r.json()).then(data => {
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

      try {
        const res = await fetch('/api/bookings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (res.ok && data?.booking) {
          const b = data.booking;
          const waText = encodeURIComponent(
            `Hello ${b.hotelName}, my online booking reference is ${b.bookingRef} for Room ${b.roomName} (${b.checkInDate} to ${b.checkOutDate}).`
          );
          const waHref = b.hotelWhatsapp ? `https://wa.me/${b.hotelWhatsapp}?text=${waText}` : '#';
          bodyEl.innerHTML = `
            <div class="ilo-receipt-card">
              <div style="font-size:0.75rem;letter-spacing:2px;text-transform:uppercase;color:#6ee7b7;font-weight:700;">
                ✓ CONFIRMED &amp; LOCKED IN RECEPTION PMS
              </div>
              <div class="ilo-receipt-ref">${escapeHtml(b.bookingRef)}</div>
              <div class="ilo-summary-box" style="margin-bottom:14px;">
                <div><span style="color:var(--white-muted);font-size:0.72rem;display:block;">BRANCH</span><strong>${escapeHtml(b.hotelName)}</strong></div>
                <div><span style="color:var(--white-muted);font-size:0.72rem;display:block;">ROOM</span><strong>Room ${escapeHtml(b.roomName)}</strong></div>
                <div><span style="color:var(--white-muted);font-size:0.72rem;display:block;">STAY</span><strong>${escapeHtml(b.checkInDate)} → ${escapeHtml(b.checkOutDate)}</strong> (${b.nights} night${b.nights > 1 ? 's' : ''})</div>
                <div><span style="color:var(--white-muted);font-size:0.72rem;display:block;">TOTAL</span><strong style="color:var(--gold-light);">${formatTzs(b.totalTzs)}</strong></div>
              </div>
              <p style="font-size:0.84rem;color:var(--white-muted);line-height:1.6;margin-bottom:16px;">
                Reception has received an instant alert on their PMS terminal. Save reference <strong>${escapeHtml(b.bookingRef)}</strong> to view or manage your reservation anytime in the Guest Portal.
              </p>
              <div style="display:flex;flex-wrap:wrap;gap:10px;">
                <a href="/portal.html?ref=${encodeURIComponent(b.bookingRef)}" class="btn btn-primary" style="flex:1;justify-content:center;">View in Guest Portal</a>
                ${b.hotelWhatsapp ? `<a href="${waHref}" target="_blank" rel="noopener" class="btn btn-outline" style="flex:1;justify-content:center;">WhatsApp Reception</a>` : ''}
                ${b.hotelPhone ? `<a href="tel:${escapeHtml(b.hotelPhone)}" class="btn btn-outline" style="flex:1;justify-content:center;">Call ${escapeHtml(b.hotelPhone)}</a>` : ''}
              </div>
            </div>
          `;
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
      } catch (err) {
        feedback.innerHTML = `<div class="ilo-alert error">Network connection issue. Please retry or call reception at ${escapeHtml(activeCheckoutCtx.hotelPhone)}.</div>`;
        btn.disabled = false;
        btn.textContent = `Retry Confirmation (${formatTzs(totalTzs)})`;
      }
    });
  }

  window.IlongostanBooking = {
    openBookingModal,
    closeBookingModal,
    formatTzs,
    todayIso,
    addDaysIso,
    escapeHtml,
  };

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
            <p id="branchAvailabilitySubtitle">Real-time two-way availability synced directly with reception PMS.</p>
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
        pill.innerHTML = `<span class="live-dot"></span> ${data.totalAvailableCount} of ${data.hotel.roomCount} Rooms Available (${data.nights} night${data.nights > 1 ? 's' : ''})`;
        subtitle.textContent = `Showing live room inventory for ${ci} → ${co}. Selecting a room verifies and locks it in ${data.hotel.city} PMS.`;

        grid.innerHTML = data.tiers.map(tier => {
          const cover = tier.photos[0] || data.hotel.heroImage;
          const avail = tier.availableCount > 0;
          const selectedId = selectedRoomByTier[tier.slug] || (tier.availableRooms[0]?.id || '');
          const chosenRoom = tier.availableRooms.find(r => r.id === selectedId) || tier.availableRooms[0] || null;
          const chips = tier.rooms.map(r => {
            const isSel = chosenRoom && chosenRoom.id === r.id;
            return `<button type="button" class="room-chip ${isSel ? 'selected' : ''}" data-tier="${escapeHtml(tier.slug)}" data-room-id="${escapeHtml(r.id)}" ${!r.available ? 'disabled title="Reserved or occupied"' : ''}>${escapeHtml(r.name)}</button>`;
          }).join('');

          return `
            <div class="avail-tier-card">
              <div class="avail-tier-photo">
                <img src="${escapeHtml(cover)}" alt="${escapeHtml(tier.name)}" loading="lazy" />
                <span class="avail-tier-badge">${escapeHtml(tier.categoryLabel)}</span>
                <span class="avail-tier-count ${avail ? '' : 'soldout'}">${avail ? `${tier.availableCount} Open` : 'Sold Out'}</span>
              </div>
              <div class="avail-tier-body">
                <h4>${escapeHtml(tier.name)}</h4>
                <div class="avail-tier-price">
                  <span class="nightly">${formatTzs(chosenRoom ? chosenRoom.priceTzs : tier.priceTzs)} <small style="font-size:0.7rem;color:var(--white-muted)">/ night</small></span>
                  <span class="total">${formatTzs((chosenRoom ? chosenRoom.priceTzs : tier.priceTzs) * data.nights)} total</span>
                </div>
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

        grid.querySelectorAll('[data-book-tier]').forEach(btn => {
          btn.addEventListener('click', () => {
            const tierSlug = btn.dataset.bookTier;
            const tier = data.tiers.find(t => t.slug === tierSlug);
            if (!tier || !tier.availableRooms.length) return;
            const chosenId = selectedRoomByTier[tierSlug] || tier.availableRooms[0].id;
            const room = tier.availableRooms.find(r => r.id === chosenId) || tier.availableRooms[0];
            openBookingModal({
              hotelSlug: data.hotel.slug,
              hotelName: data.hotel.name,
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
          });
        });

        // 30-day calendar occupancy heatmap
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
     GUEST PORTAL (LOOKUP + AUTH + MANAGE)
     ======================================== */
  async function initGuestPortal() {
    const portalRoot = document.getElementById('guestPortalApp');
    if (!portalRoot) return;

    const lookupForm = document.getElementById('portalLookupForm');
    const lookupResult = document.getElementById('portalLookupResult');
    const authBox = document.getElementById('portalAuthBox');
    const bookingsListEl = document.getElementById('portalBookingsList');
    const params = new URLSearchParams(window.location.search);

    if (params.get('ref')) {
      const refInput = document.getElementById('lookupRef');
      if (refInput) refInput.value = params.get('ref');
    }

    function renderBookingCard(b, contactHint = '') {
      const badgeColor = b.status === 'cancelled' ? '#fda4af' : (b.status === 'checked_in' ? '#93c5fd' : '#6ee7b7');
      const canModify = b.status !== 'cancelled' && b.status !== 'checked_in';
      return `
        <div class="booking-history-card" data-ref="${escapeHtml(b.bookingRef)}">
          <div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px;">
              <strong style="font-family:var(--font-brand);color:var(--gold-light);letter-spacing:1.2px;">${escapeHtml(b.bookingRef)}</strong>
              <span style="padding:3px 10px;border-radius:999px;font-size:0.7rem;font-weight:700;text-transform:uppercase;background:rgba(255,255,255,0.06);color:${badgeColor};border:1px solid ${badgeColor};">
                ${escapeHtml(b.status.replace(/_/g, ' '))}
              </span>
            </div>
            <div style="font-size:1.05rem;font-weight:600;">${escapeHtml(b.hotelName)} — Room ${escapeHtml(b.roomName)}</div>
            <div style="font-size:0.86rem;color:var(--white-muted);margin-top:4px;">
              ${escapeHtml(b.checkInDate)} → ${escapeHtml(b.checkOutDate)} (${b.nights} night${b.nights > 1 ? 's' : ''}) • <strong>${formatTzs(b.totalTzs)}</strong>
            </div>
            <div style="font-size:0.8rem;color:var(--white-muted);margin-top:3px;">
              Guest: ${escapeHtml(b.guestName)} (${escapeHtml(b.guestPhone)}) ${b.expectedArrivalTime ? `• ETA: ${escapeHtml(b.expectedArrivalTime)}` : ''}
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${canModify ? `<button type="button" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;" data-cancel-ref="${escapeHtml(b.bookingRef)}" data-contact="${escapeHtml(contactHint)}">Cancel Booking</button>` : ''}
            ${b.hotelPhone ? `<a href="tel:${escapeHtml(b.hotelPhone)}" class="btn btn-outline" style="padding:9px 14px;font-size:0.76rem;">Call Branch</a>` : ''}
          </div>
        </div>
      `;
    }

    async function wireCancelButtons(container, onDone) {
      container.querySelectorAll('[data-cancel-ref]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const ref = btn.dataset.cancelRef;
          const contact = btn.dataset.contact || '';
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
            await onDone();
          } catch (err) {
            alert(err.message);
            btn.disabled = false;
            btn.textContent = 'Cancel Booking';
          }
        });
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
          lookupResult.innerHTML = `<div style="margin-top:14px;">${renderBookingCard(data.booking, contact)}</div>`;
          await wireCancelButtons(lookupResult, () => lookupForm.dispatchEvent(new Event('submit')));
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
          authBox.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
              <div>
                <div style="font-size:0.75rem;color:var(--gold);text-transform:uppercase;letter-spacing:1.5px;">Signed In Guest</div>
                <h3 style="margin-top:4px;">${escapeHtml(data.guest.displayName)}</h3>
                <p style="font-size:0.84rem;color:var(--white-muted);">${escapeHtml(data.guest.email || data.guest.phone || '')}</p>
              </div>
              <button type="button" id="portalLogoutBtn" class="btn btn-outline" style="padding:9px 16px;font-size:0.78rem;">Sign Out</button>
            </div>
          `;
          document.getElementById('portalLogoutBtn').addEventListener('click', async () => {
            await fetch('/api/guest/auth/logout', { method: 'POST' });
            refreshSession();
          });

          if (!data.bookings?.length) {
            bookingsListEl.innerHTML = `<p style="color:var(--white-muted);">No reservations linked to this account yet. Use your exact phone or email when booking across Dodoma, Mbeya, or Dar es Salaam to see stays automatically.</p>`;
          } else {
            bookingsListEl.innerHTML = data.bookings.map(b => renderBookingCard(b)).join('');
            await wireCancelButtons(bookingsListEl, refreshSession);
          }
        } else {
          renderAuthForms();
          bookingsListEl.innerHTML = `<p style="color:var(--white-muted);">Sign in or register above to view all upcoming and past stays across Dodoma, Mbeya, and Dar es Salaam — or use Quick Booking Lookup on the left.</p>`;
        }
      } catch {
        renderAuthForms();
      }
    }

    function renderAuthForms() {
      const fbCfg = window.ILONGOSTAN_FIREBASE_GUEST_CONFIG;
      authBox.innerHTML = `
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
            <label for="authEmail">Email Address</label>
            <input id="authEmail" type="email" required placeholder="guest@example.com" />
          </div>
          <div class="ilo-form-group full">
            <label for="authPassword">Password</label>
            <input id="authPassword" type="password" required minlength="6" placeholder="Minimum 6 characters" />
          </div>
          <div class="ilo-form-group full">
            <button type="submit" id="authSubmitBtn" class="btn btn-primary" style="width:100%;justify-content:center;">Sign In to Guest Portal</button>
          </div>
        </form>
        ${fbCfg ? `<div style="margin-top:12px;"><button type="button" id="firebaseGoogleSignInBtn" class="btn btn-outline" style="width:100%;justify-content:center;">Continue with Google</button></div>` : ''}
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
        submitBtn.textContent = 'Sign In to Guest Portal';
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
          refreshSession();
        } catch (err) {
          errEl.innerHTML = `<div class="ilo-alert error">${escapeHtml(err.message)}</div>`;
        }
      });

      const googleBtn = document.getElementById('firebaseGoogleSignInBtn');
      if (googleBtn && fbCfg) {
        googleBtn.addEventListener('click', async () => {
          const errEl = document.getElementById('portalAuthError');
          try {
            const { initializeApp } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js');
            const { getAuth, GoogleAuthProvider, signInWithPopup } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js');
            const app = initializeApp(fbCfg);
            const auth = getAuth(app);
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
            const projectHint = window.ILONGOSTAN_FIREBASE_GUEST_CONFIG?.projectId
              ? ` (${window.ILONGOSTAN_FIREBASE_GUEST_CONFIG.projectId})`
              : '';
            const friendly = msg.includes('operation-not-allowed') || msg.includes('configuration-not-found')
              ? `Google Sign-In is ready for activation in Firebase Console${projectHint}. You can sign in or create an account above right away with email & password.`
              : (err?.message || 'Google sign-in unavailable.');
            errEl.innerHTML = `<div class="ilo-alert error">${escapeHtml(friendly)}</div>`;
          }
        });
      }
    }

    refreshSession();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initHomeAvailability();
    initBranchAvailabilityWidget();
    initGuestPortal();
  });
})();
