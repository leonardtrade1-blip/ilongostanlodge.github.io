/* ========================================
   ILONGOSTAN LODGE — Digital QR Check-In Pass, .ics Calendar & Device Wallet
   ======================================== */

(function () {
  'use strict';

  const PASS_STORAGE_KEY = 'ilongostan_device_passes_v1';
  const PREFILL_STORAGE_KEY = 'ilongostan_guest_prefill_v1';
  const TZS_FMT = new Intl.NumberFormat('en-US');

  const BRANCH_META = {
    dodoma: {
      slug: 'dodoma',
      lodgeId: 'lodge3',
      name: 'Ilongostan Lodge Dodoma',
      address: 'Dodoma, Tanzania',
      phone: '0744306626',
      whatsapp: '255744306626',
      lat: -6.1604759,
      lng: 35.7479078,
    },
    mbeya: {
      slug: 'mbeya',
      lodgeId: 'lodge2',
      name: 'Ilongostan Lodge Mbeya',
      address: '4C4P+69, Mbeya, Tanzania',
      phone: '0767306626',
      whatsapp: '255767306626',
      lat: -8.89448,
      lng: 33.43341,
    },
    dar: {
      slug: 'dar',
      lodgeId: 'lodge1',
      name: 'Ilongostan Lodge Dar es Salaam',
      address: 'Airport Rd, Dar es Salaam, Tanzania',
      phone: '0759306656',
      whatsapp: '255759306656',
      lat: -6.8724553,
      lng: 39.2244762,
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
    const slugRaw = String(b?.hotelSlug || '').toLowerCase();
    const idRaw = String(b?.hotelId || '').toLowerCase();
    const nameRaw = String(b?.hotelName || '').toLowerCase();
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

  /* ---- On-Device Anonymous Pass Wallet (localStorage) ---- */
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
      window.localStorage?.setItem(key, JSON.stringify(val));
      return true;
    } catch {
      return false;
    }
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
    const meta = resolveBranchMeta(booking);
    const normalized = {
      ...booking,
      hotelSlug: booking.hotelSlug || meta.slug,
      hotelName: booking.hotelName || meta.name,
      hotelAddress: booking.hotelAddress || meta.address,
      hotelPhone: booking.hotelPhone || meta.phone,
      hotelWhatsapp: booking.hotelWhatsapp || meta.whatsapp,
      savedAt: new Date().toISOString(),
    };
    const existing = getDevicePasses().filter(x => x.bookingRef !== normalized.bookingRef);
    const next = [normalized, ...existing].slice(0, 25);
    writeJsonStorage(PASS_STORAGE_KEY, next);
    window.dispatchEvent(new CustomEvent('ilongostan:passes-changed', { detail: { count: next.length } }));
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
      window.dispatchEvent(new CustomEvent('ilongostan:passes-changed', { detail: { count: next.length } }));
    }
  }

  function removeDevicePass(bookingRef) {
    const ref = String(bookingRef || '').toUpperCase();
    const next = getDevicePasses().filter(item => String(item.bookingRef || '').toUpperCase() !== ref);
    writeJsonStorage(PASS_STORAGE_KEY, next);
    window.dispatchEvent(new CustomEvent('ilongostan:passes-changed', { detail: { count: next.length } }));
  }

  function clearAllDevicePasses() {
    try {
      window.localStorage?.removeItem(PASS_STORAGE_KEY);
    } catch {}
    window.dispatchEvent(new CustomEvent('ilongostan:passes-changed', { detail: { count: 0 } }));
  }

  function replaceDevicePasses(list) {
    if (!Array.isArray(list)) return;
    const normalized = list
      .filter(item => item && typeof item.bookingRef === 'string' && item.bookingRef.trim())
      .map(item => {
        const meta = resolveBranchMeta(item);
        return {
          ...item,
          hotelSlug: item.hotelSlug || meta.slug,
          hotelName: item.hotelName || meta.name,
          hotelAddress: item.hotelAddress || meta.address,
          hotelPhone: item.hotelPhone || meta.phone,
          hotelWhatsapp: item.hotelWhatsapp || meta.whatsapp,
        };
      })
      .sort((a, b) => String(b.savedAt || b.createdAt || '').localeCompare(String(a.savedAt || a.createdAt || '')))
      .slice(0, 25);
    writeJsonStorage(PASS_STORAGE_KEY, normalized);
    window.dispatchEvent(new CustomEvent('ilongostan:passes-changed', { detail: { count: normalized.length } }));
  }

  /* ---- Optional On-Device & Google-Synced Guest Autofill ---- */
  function getGuestPrefill() {
    const obj = readJsonStorage(PREFILL_STORAGE_KEY, null);
    if (!obj || typeof obj !== 'object') return null;
    return {
      name: String(obj.name || ''),
      phone: String(obj.phone || ''),
      email: String(obj.email || ''),
      preferredBranch: String(obj.preferredBranch || ''),
      defaultGuests: Number(obj.defaultGuests || 2) || 2,
      defaultEta: String(obj.defaultEta || '14:00'),
      specialRequests: String(obj.specialRequests || ''),
      source: String(obj.source || 'device'),
      updatedAt: String(obj.updatedAt || ''),
    };
  }

  function saveGuestPrefill(fields = {}) {
    const existing = getGuestPrefill() || {};
    const merged = {
      name: fields.name !== undefined ? String(fields.name || '').trim() : (existing.name || ''),
      phone: fields.phone !== undefined ? String(fields.phone || '').trim() : (existing.phone || ''),
      email: fields.email !== undefined ? String(fields.email || '').trim() : (existing.email || ''),
      preferredBranch: fields.preferredBranch !== undefined ? String(fields.preferredBranch || '').trim() : (existing.preferredBranch || ''),
      defaultGuests: fields.defaultGuests !== undefined ? (Math.max(1, Math.min(6, Number(fields.defaultGuests) || 2))) : (existing.defaultGuests || 2),
      defaultEta: fields.defaultEta !== undefined ? String(fields.defaultEta || '14:00').trim() : (existing.defaultEta || '14:00'),
      specialRequests: fields.specialRequests !== undefined ? String(fields.specialRequests || '').trim() : (existing.specialRequests || ''),
      source: fields.source || existing.source || 'device',
      updatedAt: fields.updatedAt || new Date().toISOString(),
    };
    if (!merged.name && !merged.phone && !merged.email && !merged.preferredBranch) return;
    writeJsonStorage(PREFILL_STORAGE_KEY, merged);
  }

  function clearGuestPrefill() {
    try {
      window.localStorage?.removeItem(PREFILL_STORAGE_KEY);
    } catch {}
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
      `Room: Room ${booking.roomName}${booking.roomTypeName ? ` (${booking.roomTypeName})` : ''}`,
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

  /* ---- Printable Check-In Pass Sheet ---- */
  function printPass(booking) {
    const meta = resolveBranchMeta(booking);
    const hotelName = booking.hotelName || meta.name;
    const address = booking.hotelAddress || meta.address;
    const phone = booking.hotelPhone || meta.phone;
    const dirUrl = getDirectionsUrl(booking);
    const nights = Number(booking.nights || 1);
    const nightly = Number(booking.pricePerNightTzs || 0);
    const qrSvg = renderQrSvg(booking, 168);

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
            <div class="ilo-print-sub">${esc(hotelName)} • Official Digital Check-In Pass &amp; Receipt</div>
          </div>
          <div class="ilo-print-status">${esc(String(booking.status || 'confirmed').replace(/_/g, ' ').toUpperCase())}</div>
        </div>
        <div class="ilo-print-main">
          <div class="ilo-print-details">
            <div class="ilo-print-ref-label">BOOKING REFERENCE</div>
            <div class="ilo-print-ref">${esc(booking.bookingRef)}</div>
            <table class="ilo-print-table">
              <tr><th>Branch &amp; Address</th><td><strong>${esc(hotelName)}</strong><br>${esc(address)}</td></tr>
              <tr><th>Room Assigned</th><td><strong>Room ${esc(booking.roomName)}</strong>${booking.roomTypeName ? ` — ${esc(booking.roomTypeName)}` : ''}</td></tr>
              <tr><th>Check-In</th><td>${esc(booking.checkInDate)} (from 14:00 EAT)</td></tr>
              <tr><th>Check-Out</th><td>${esc(booking.checkOutDate)} (by 11:00 EAT) • ${nights} night${nights > 1 ? 's' : ''}</td></tr>
              <tr><th>Guest Details</th><td>${esc(booking.guestName || 'Registered Guest')} • ${esc(booking.guestPhone || '')}${booking.guestEmail ? ` • ${esc(booking.guestEmail)}` : ''}</td></tr>
              ${booking.expectedArrivalTime ? `<tr><th>Expected Arrival</th><td>${esc(booking.expectedArrivalTime)}</td></tr>` : ''}
              ${booking.specialRequests ? `<tr><th>Special Requests</th><td>${esc(booking.specialRequests)}</td></tr>` : ''}
              <tr><th>Itemized Rate</th><td>${nights} night${nights > 1 ? 's' : ''} &times; ${formatTzs(nightly)} = <strong>${formatTzs(booking.totalTzs)}</strong></td></tr>
              <tr><th>Payment Policy</th><td><strong>TZS 0 Online Deposit.</strong> Settle ${formatTzs(booking.totalTzs)} at reception upon arrival via Cash, M-Pesa, Yas Mixx, or Airtel Money.</td></tr>
              <tr><th>24/7 Reception</th><td>${esc(phone)} • Maps: ${esc(dirUrl)}</td></tr>
            </table>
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
    const statusLabel = isCancelled
      ? '✕ RESERVATION CANCELLED'
      : isCheckedIn
        ? '✓ CHECKED IN AT RECEPTION'
        : '✓ CONFIRMED & LOCKED IN RECEPTION PMS';
    const waText = encodeURIComponent(
      `Hello ${hotelName}, my online booking reference is ${booking.bookingRef} for Room ${booking.roomName} (${booking.checkInDate} to ${booking.checkOutDate}).`
    );
    const waHref = whatsapp ? `https://wa.me/${whatsapp}?text=${waText}` : '#';
    const qrSvg = renderQrSvg(booking, 148);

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
              <strong>${esc(hotelName)}</strong> • Room ${esc(booking.roomName)}${booking.roomTypeName ? ` (${esc(booking.roomTypeName)})` : ''}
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
          ${booking.expectedArrivalTime ? `<div><span class="ilo-meta-k">EXPECTED ARRIVAL</span><strong>${esc(booking.expectedArrivalTime)}</strong></div>` : ''}
          <div><span class="ilo-meta-k">SETTLEMENT AT ARRIVAL</span><strong style="color:#6ee7b7;">TZS 0 Deposit Online</strong><br><small style="color:var(--white-muted);">Pay Cash / M-Pesa / Yas Mixx / Airtel</small></div>
        </div>

        ${booking.specialRequests ? `<div class="ilo-pass-notes"><strong>Special Requests:</strong> ${esc(booking.specialRequests)}</div>` : ''}

        <div class="ilo-pass-actions">
          <button type="button" class="btn btn-primary" data-pass-print>Print / Save PDF</button>
          <button type="button" class="btn btn-outline" data-pass-ics>Add to Calendar (.ics)</button>
          ${whatsapp ? `<a href="${waHref}" target="_blank" rel="noopener" class="btn btn-outline">WhatsApp Branch</a>` : ''}
          ${phone ? `<a href="tel:${esc(phone)}" class="btn btn-outline">Call ${esc(phone)}</a>` : ''}
        </div>

        ${opts.hideHubCta ? '' : `
          <div class="ilo-pass-optional-cta">
            <span>✓ Saved on this device — <strong>no account needed</strong> for check-in. Returning later across devices?</span>
            <a href="/portal?ref=${encodeURIComponent(booking.bookingRef)}#guest-hub">Optional Gmail Guest Hub &rarr;</a>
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
      printBtn.addEventListener('click', () => printPass(booking));
    }
    const icsBtn = container.querySelector('[data-pass-ics]');
    if (icsBtn) {
      icsBtn.addEventListener('click', () => downloadCalendarInvite(booking));
    }
  }

  window.IlongostanPass = {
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
    getGuestPrefill,
    saveGuestPrefill,
    clearGuestPrefill,
    downloadCalendarInvite,
    printPass,
    buildPassHtml,
    wirePassActions,
  };
})();
