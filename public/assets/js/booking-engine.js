/* ========================================
   ILONGOSTAN LODGE — Live Cloudflare Booking Engine, Digital QR Pass & Guest Hub
   ======================================== */

(function () {
  'use strict';

  const formatTzs = amount => {
    const n = Math.round(Number(amount || 0));
    const safe = Number.isFinite(n) ? n : 0;
    return `TZS ${String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
  };

  const HOTEL_TZ_OFFSET_HOURS = 3;
  const BUSINESS_DAY_CUTOFF_HOUR_EAT = 6;
  const STANDARD_CHECK_IN_TIME = '13:00';
  const STANDARD_CHECK_OUT_TIME = '10:00';
  let serverClockOffsetMs = 0;

  function effectiveNowMs(explicitNowMs) {
    return Number.isFinite(Number(explicitNowMs))
      ? Number(explicitNowMs)
      : (Date.now() + serverClockOffsetMs);
  }

  function addDaysIso(dateStr, days) {
    const dt = new Date(`${dateStr}T12:00:00Z`);
    if (!Number.isFinite(dt.getTime())) return todayIso();
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  /**
   * Hotel business day in East Africa Time (UTC+3) with 06:00 EAT cutoff:
   * 00:00–05:59 EAT belongs to yesterday's hotel business day.
   */
  function todayIso(explicitNowMs) {
    const ms = effectiveNowMs(explicitNowMs);
    return new Date(ms + (HOTEL_TZ_OFFSET_HOURS - BUSINESS_DAY_CUTOFF_HOUR_EAT) * 3600_000)
      .toISOString()
      .slice(0, 10);
  }

  function getHotelBusinessDayInfo(explicitNowMs) {
    const ms = effectiveNowMs(explicitNowMs);
    const eatDate = new Date(ms + HOTEL_TZ_OFFSET_HOURS * 3600_000);
    const calendarDateEat = eatDate.toISOString().slice(0, 10);
    const eatHour = eatDate.getUTCHours();
    const eatMinute = eatDate.getUTCMinutes();
    const eatTime = `${String(eatHour).padStart(2, '0')}:${String(eatMinute).padStart(2, '0')}`;
    const businessDay = todayIso(ms);
    return {
      businessDay,
      nextBusinessDay: addDaysIso(businessDay, 1),
      calendarDateEat,
      eatTime,
      eatHour,
      eatMinute,
      isLateNightWindow: businessDay < calendarDateEat,
      cutoffTimeEat: '06:00',
      checkInTimeEat: STANDARD_CHECK_IN_TIME,
      checkOutTimeEat: STANDARD_CHECK_OUT_TIME,
    };
  }

  const cutoffReschedulers = new Set();

  function registerCutoffRescheduler(fn) {
    if (typeof fn === 'function') cutoffReschedulers.add(fn);
  }

  function syncServerClockFromApi(info) {
    const serverMs = Number(info?.serverNowMs);
    if (Number.isFinite(serverMs) && serverMs > 0) {
      serverClockOffsetMs = serverMs - Date.now();
      cutoffReschedulers.forEach(fn => {
        try { fn(); } catch {}
      });
    }
  }

  const branchMinCheckInMap = Object.create(null);
  const branchFutureModeMap = Object.create(null);
  const branchBookingModeMap = Object.create(null);
  const branchBookingPolicyMap = Object.create(null);

  const CONCISE_PREPAYMENT_NOTICE =
    'Please choose your room carefully. After payment, no refunds or downgrades are provided — only upgrades are allowed. You may still cancel online with zero refund. For genuine emergencies or special cases, contact the hotel front desk directly (non-qualifying cases will not be refunded).';

  function recordBranchControlMeta(slug, info = {}) {
    const k = String(slug || '').trim().toLowerCase();
    if (!k) return;
    if (info?.minCheckInDate && /^\d{4}-\d{2}-\d{2}$/.test(info.minCheckInDate)) {
      branchMinCheckInMap[k] = info.minCheckInDate;
    }
    if (typeof info?.futureMode === 'boolean') {
      branchFutureModeMap[k] = info.futureMode;
    }
    if (info?.bookingMode && ['free_for_all', 'members', 'paid'].includes(String(info.bookingMode).toLowerCase())) {
      branchBookingModeMap[k] = String(info.bookingMode).toLowerCase();
    }
    if (info?.bookingPolicy && typeof info.bookingPolicy === 'object') {
      branchBookingPolicyMap[k] = info.bookingPolicy;
      if (info.bookingPolicy.mode) {
        branchBookingModeMap[k] = String(info.bookingPolicy.mode).toLowerCase();
      }
    }
  }

  function getBookingModeForBranch(slug) {
    const k = String(slug || '').trim().toLowerCase();
    return branchBookingModeMap[k] || 'free_for_all';
  }

  function getBookingPolicyForBranch(slug) {
    const k = String(slug || '').trim().toLowerCase();
    return branchBookingPolicyMap[k] || null;
  }

  function minCheckInForBranch(slug) {
    const base = todayIso();
    const known = branchMinCheckInMap[String(slug || '').trim().toLowerCase()];
    return known && known > base ? known : base;
  }

  function msUntilNextCutoffEat(explicitNowMs) {
    const ms = effectiveNowMs(explicitNowMs);
    const eatMs = ms + HOTEL_TZ_OFFSET_HOURS * 3600_000;
    const eatDate = new Date(eatMs);
    const y = eatDate.getUTCFullYear();
    const m = eatDate.getUTCMonth();
    const d = eatDate.getUTCDate();
    const dayShift = eatDate.getUTCHours() < BUSINESS_DAY_CUTOFF_HOUR_EAT ? 0 : 1;
    const nextCutoffEatMs = Date.UTC(y, m, d + dayShift, BUSINESS_DAY_CUTOFF_HOUR_EAT, 0, 1);
    return Math.max(1000, nextCutoffEatMs - eatMs);
  }

  /* ========================================
     MODERN HOTEL DUAL-MONTH DATE-RANGE PICKER
     ======================================== */
  const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const LONG_MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  function parseIsoNoonUtc(iso) {
    const clean = String(iso || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
    const dt = new Date(`${clean}T12:00:00Z`);
    return Number.isFinite(dt.getTime()) ? dt : null;
  }

  function formatShortStayDate(iso) {
    const dt = parseIsoNoonUtc(iso);
    if (!dt) return String(iso || '');
    return `${SHORT_WEEKDAYS[dt.getUTCDay()]}, ${SHORT_MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
  }

  function formatFullStayDate(iso) {
    const dt = parseIsoNoonUtc(iso);
    if (!dt) return String(iso || '');
    return `${SHORT_WEEKDAYS[dt.getUTCDay()]}, ${dt.getUTCDate()} ${SHORT_MONTHS[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
  }

  function countStayNights(ciIso, coIso) {
    const ciDt = parseIsoNoonUtc(ciIso);
    const coDt = parseIsoNoonUtc(coIso);
    if (!ciDt || !coDt) return 1;
    const n = Math.round((coDt.getTime() - ciDt.getTime()) / 86_400_000);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  }

  function addCalendarMonths(year, monthIndex, delta) {
    const total = year * 12 + monthIndex + delta;
    const nextYear = Math.floor(total / 12);
    const nextMonth = ((total % 12) + 12) % 12;
    return { year: nextYear, monthIndex: nextMonth };
  }

  /**
   * Builds a hotel calendar grid for (year, monthIndex).
   * Dates before minIso (prior to the active 06:00 EAT hotel business day)
   * are completely omitted as blank slots so rolled-over days never appear.
   */
  function buildCalendarMonthGrid(year, monthIndex, minIso, maxIso) {
    const minStr = /^\d{4}-\d{2}-\d{2}$/.test(String(minIso || '')) ? String(minIso) : todayIso();
    const maxStr = /^\d{4}-\d{2}-\d{2}$/.test(String(maxIso || '')) ? String(maxIso) : addDaysIso(minStr, 540);
    const firstDow = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    const ymPrefix = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
    const cells = [];

    for (let i = 0; i < firstDow; i++) {
      cells.push({ type: 'blank' });
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${ymPrefix}-${String(day).padStart(2, '0')}`;
      if (iso < minStr) {
        cells.push({ type: 'blank' });
      } else if (iso > maxStr) {
        cells.push({ type: 'disabled', iso, day });
      } else {
        cells.push({ type: 'day', iso, day });
      }
    }
    while (cells.length % 7 !== 0) {
      cells.push({ type: 'blank' });
    }

    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) {
      const row = cells.slice(i, i + 7);
      const isBlankRow = row.every(c => c.type === 'blank');
      // Omit fully past leading weeks without disturbing weekday column alignment
      if (weeks.length === 0 && isBlankRow) continue;
      if (!isBlankRow) weeks.push(row);
    }

    return {
      year,
      monthIndex,
      label: `${LONG_MONTHS[monthIndex]} ${year}`,
      weeks,
      hasSelectable: weeks.some(w => w.some(c => c.type === 'day')),
    };
  }

  const CALENDAR_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>';
  const drpRegisteredSyncs = new Set();
  registerCutoffRescheduler(() => {
    drpRegisteredSyncs.forEach(item => {
      if (!item.el?.isConnected) {
        drpRegisteredSyncs.delete(item);
        return;
      }
      try { item.sync(); } catch {}
    });
  });

  let drpActiveState = null;

  function ensureDateRangePopover() {
    let pop = document.getElementById('iloDateRangePopover');
    let backdrop = document.getElementById('iloDateRangeBackdrop');
    if (pop && backdrop) return { pop, backdrop };

    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'iloDateRangeBackdrop';
      backdrop.className = 'ilo-drp-backdrop';
      backdrop.hidden = true;
      document.body.appendChild(backdrop);
    }
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'iloDateRangePopover';
      pop.className = 'ilo-drp-popover';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-modal', 'false');
      pop.setAttribute('aria-label', 'Select check-in and check-out dates');
      pop.hidden = true;
      document.body.appendChild(pop);
    }

    if (!window.__iloDrpGlobalBound) {
      window.__iloDrpGlobalBound = true;
      document.addEventListener('click', e => {
        if (!drpActiveState || e.__iloDrpInternal) return;
        const p = document.getElementById('iloDateRangePopover');
        const target = e.target;
        if (p && p.contains(target)) return;
        if (drpActiveState.triggers.some(t => t && t.contains(target))) return;
        drpActiveState.close();
      });
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && drpActiveState) {
          drpActiveState.close();
        }
      });
      window.addEventListener('resize', () => {
        if (drpActiveState) drpActiveState.reposition();
      });
    }
    return { pop, backdrop };
  }

  function attachDateRangePicker({
    checkInEl,
    checkOutEl,
    nightsBadgeEl = null,
    maxSpanDays = 60,
    maxFutureDays = 540,
    variant = 'field',
    onRangeApplied = null,
  } = {}) {
    const noop = { sync() {}, open() {}, close() {}, destroy() {} };
    if (
      typeof document === 'undefined' ||
      typeof document.createElement !== 'function' ||
      !checkInEl ||
      !checkOutEl ||
      !checkInEl.parentNode ||
      !checkOutEl.parentNode ||
      !document.body ||
      typeof document.body.appendChild !== 'function'
    ) {
      return noop;
    }

    if (checkInEl._iloDrpHandle) {
      try { checkInEl._iloDrpHandle.destroy(); } catch {}
    }

    checkInEl.classList.add('ilo-drp-native-hidden');
    checkOutEl.classList.add('ilo-drp-native-hidden');
    checkInEl.tabIndex = -1;
    checkOutEl.tabIndex = -1;
    checkInEl.setAttribute('aria-hidden', 'true');
    checkOutEl.setAttribute('aria-hidden', 'true');

    const ciBtn = document.createElement('button');
    ciBtn.type = 'button';
    ciBtn.className = variant === 'home' ? 'ilo-drp-trigger ilo-drp-trigger-ci' : 'ilo-drp-field-btn ilo-drp-field-ci';
    ciBtn.setAttribute('aria-haspopup', 'dialog');
    ciBtn.setAttribute('aria-expanded', 'false');

    const coBtn = document.createElement('button');
    coBtn.type = 'button';
    coBtn.className = variant === 'home' ? 'ilo-drp-trigger ilo-drp-trigger-co' : 'ilo-drp-field-btn ilo-drp-field-co';
    coBtn.setAttribute('aria-haspopup', 'dialog');
    coBtn.setAttribute('aria-expanded', 'false');

    checkInEl.parentNode.insertBefore(ciBtn, checkInEl.nextSibling);
    checkOutEl.parentNode.insertBefore(coBtn, checkOutEl.nextSibling);

    function syncTriggers() {
      const minNow = todayIso();
      const maxNow = addDaysIso(minNow, maxFutureDays);
      let ci = checkInEl.value || minNow;
      if (ci < minNow) ci = minNow;
      if (ci > maxNow) ci = maxNow;
      checkInEl.min = minNow;
      checkInEl.max = maxNow;
      if (checkInEl.value !== ci) checkInEl.value = ci;

      const minCo = addDaysIso(ci, 1);
      const maxCo = addDaysIso(ci, maxSpanDays);
      let co = checkOutEl.value || minCo;
      if (co <= ci) co = minCo;
      if (co > maxCo) co = maxCo;
      checkOutEl.min = minCo;
      checkOutEl.max = maxCo;
      if (checkOutEl.value !== co) checkOutEl.value = co;

      const ciKey = `${ci}|${variant}`;
      const coKey = `${co}|${variant}`;
      if (ciBtn.dataset.drpKey !== ciKey) {
        ciBtn.dataset.drpKey = ciKey;
        if (variant === 'home') {
          ciBtn.innerHTML = `<span class="ilo-drp-ico">${CALENDAR_SVG}</span><span class="ilo-drp-txt"><span class="ilo-drp-date">${escapeHtml(formatShortStayDate(ci))}</span><span class="ilo-drp-year">${escapeHtml(ci.slice(0, 4))}</span></span>`;
        } else {
          ciBtn.innerHTML = `<span class="ilo-drp-ico">${CALENDAR_SVG}</span><span class="ilo-drp-date">${escapeHtml(formatFullStayDate(ci))}</span><span class="ilo-drp-caret" aria-hidden="true">▾</span>`;
        }
      }
      if (coBtn.dataset.drpKey !== coKey) {
        coBtn.dataset.drpKey = coKey;
        if (variant === 'home') {
          coBtn.innerHTML = `<span class="ilo-drp-ico">${CALENDAR_SVG}</span><span class="ilo-drp-txt"><span class="ilo-drp-date">${escapeHtml(formatShortStayDate(co))}</span><span class="ilo-drp-year">${escapeHtml(co.slice(0, 4))}</span></span>`;
        } else {
          coBtn.innerHTML = `<span class="ilo-drp-ico">${CALENDAR_SVG}</span><span class="ilo-drp-date">${escapeHtml(formatFullStayDate(co))}</span><span class="ilo-drp-caret" aria-hidden="true">▾</span>`;
        }
      }
      ciBtn.setAttribute('aria-label', `Check-in date: ${formatFullStayDate(ci)}`);
      coBtn.setAttribute('aria-label', `Check-out date: ${formatFullStayDate(co)}`);

      if (nightsBadgeEl) {
        const n = countStayNights(ci, co);
        nightsBadgeEl.textContent = `${n} Night${n > 1 ? 's' : ''}`;
      }

      if (drpActiveState && drpActiveState.owner === handle) {
        if (drpActiveState.draftCi && drpActiveState.draftCi < minNow) {
          drpActiveState.draftCi = minNow;
          drpActiveState.draftCo = '';
          drpActiveState.stage = 'checkout';
        }
        drpActiveState.render();
      }
    }

    function commitDates(nextCi, nextCo) {
      const minNow = todayIso();
      const maxNow = addDaysIso(minNow, maxFutureDays);
      let ci = nextCi >= minNow ? nextCi : minNow;
      if (ci > maxNow) ci = maxNow;
      const minCo = addDaysIso(ci, 1);
      const spanMaxCo = addDaysIso(ci, maxSpanDays);
      const effectiveMaxCo = spanMaxCo <= maxNow ? spanMaxCo : maxNow;
      let co = nextCo > ci ? nextCo : minCo;
      if (co > effectiveMaxCo && effectiveMaxCo > ci) co = effectiveMaxCo;

      checkInEl.min = minNow;
      checkInEl.max = maxNow;
      checkInEl.value = ci;
      checkOutEl.min = minCo;
      checkOutEl.max = spanMaxCo;
      checkOutEl.value = co;
      syncTriggers();
      close();
      if (typeof onRangeApplied === 'function') {
        onRangeApplied(ci, co, countStayNights(ci, co));
      }
    }

    function close() {
      const pop = document.getElementById('iloDateRangePopover');
      const backdrop = document.getElementById('iloDateRangeBackdrop');
      if (pop) pop.hidden = true;
      if (backdrop) backdrop.hidden = true;
      ciBtn.classList.remove('is-open-active');
      coBtn.classList.remove('is-open-active');
      ciBtn.setAttribute('aria-expanded', 'false');
      coBtn.setAttribute('aria-expanded', 'false');
      drpActiveState = null;
    }

    function open(initialStage = 'checkin') {
      if (drpActiveState && drpActiveState.owner === handle && drpActiveState.stage === initialStage) {
        close();
        return;
      }
      if (drpActiveState && drpActiveState.owner !== handle) {
        drpActiveState.close();
      }
      syncTriggers();
      const { pop, backdrop } = ensureDateRangePopover();
      const minNow = todayIso();
      const curCi = checkInEl.value >= minNow ? checkInEl.value : minNow;
      const curCo = checkOutEl.value > curCi ? checkOutEl.value : addDaysIso(curCi, 1);
      const ciParts = curCi.split('-').map(Number);
      const initViewYear = ciParts[0] || Number(minNow.slice(0, 4));
      const initViewMonth = Math.max(0, (ciParts[1] || 1) - 1);

      const stateObj = {
        owner: handle,
        triggers: [ciBtn, coBtn],
        stage: initialStage === 'checkout' ? 'checkout' : 'checkin',
        draftCi: curCi,
        draftCo: curCo,
        hoverIso: '',
        viewYear: initViewYear,
        viewMonth: initViewMonth,
        close,
        reposition() {
          if (pop.hidden) return;
          const mobile = window.innerWidth <= 720;
          backdrop.hidden = !mobile;
          if (mobile) {
            pop.classList.add('is-mobile-sheet');
            pop.style.left = '';
            pop.style.top = '';
            pop.style.maxHeight = '';
            return;
          }
          pop.classList.remove('is-mobile-sheet');
          const anchor = stateObj.stage === 'checkout' ? coBtn : ciBtn;
          const fallbackAnchor = checkInEl.closest('.home-date-pair') || anchor;
          const rect = (fallbackAnchor || anchor).getBoundingClientRect();
          const popRect = pop.getBoundingClientRect();
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          const popW = Math.min(popRect.width || 620, vw - 24);
          const popH = popRect.height || 410;

          let left = rect.left;
          if (left + popW > vw - 14) left = vw - popW - 14;
          if (left < 14) left = 14;

          const spaceBelow = vh - rect.bottom - 12;
          const spaceAbove = rect.top - 12;
          const clampedH = Math.min(popH, Math.max(220, vh - 24));
          let top = rect.bottom + 8;
          if (spaceBelow < clampedH && spaceAbove > spaceBelow) {
            top = Math.max(12, rect.top - clampedH - 8);
          } else if (top + clampedH > vh - 12) {
            top = Math.max(12, vh - clampedH - 12);
          }
          left = Math.max(12, Math.min(left, Math.max(12, vw - popW - 12)));
          top = Math.max(12, Math.min(top, Math.max(12, vh - clampedH - 12)));
          pop.style.left = `${Math.round(left)}px`;
          pop.style.top = `${Math.round(top)}px`;
          pop.style.maxHeight = `${Math.max(220, vh - 24)}px`;
        },
        applyHoverPreview() {
          const endPreview = stateObj.stage === 'checkout' && !stateObj.draftCo && stateObj.hoverIso > stateObj.draftCi
            ? stateObj.hoverIso
            : stateObj.draftCo;
          const nightsPreviewEl = pop.querySelector('#iloDrpNightsPill');
          if (nightsPreviewEl) {
            if (stateObj.stage === 'checkout' && !stateObj.draftCo) {
              if (endPreview > stateObj.draftCi) {
                const n = countStayNights(stateObj.draftCi, endPreview);
                nightsPreviewEl.textContent = `${n} Night${n > 1 ? 's' : ''}`;
              } else {
                nightsPreviewEl.textContent = 'Select Check-Out';
              }
            } else if (stateObj.draftCi && stateObj.draftCo) {
              const n = countStayNights(stateObj.draftCi, stateObj.draftCo);
              nightsPreviewEl.textContent = `${n} Night${n > 1 ? 's' : ''}`;
            }
          }
          const coLabelEl = pop.querySelector('[data-drp-stage="checkout"] .ilo-drp-stage-val');
          if (coLabelEl) {
            coLabelEl.textContent = endPreview ? formatShortStayDate(endPreview) : 'Pick date';
          }
          pop.querySelectorAll('.ilo-cal-day[data-drp-date]').forEach(btn => {
            const d = btn.dataset.drpDate;
            btn.classList.toggle('is-start', Boolean(stateObj.draftCi && d === stateObj.draftCi));
            btn.classList.toggle('is-end', Boolean(stateObj.draftCo && d === stateObj.draftCo));
            btn.classList.toggle('is-hover-end', Boolean(!stateObj.draftCo && endPreview && d === endPreview));
            const inRange = Boolean(stateObj.draftCi && endPreview && d > stateObj.draftCi && d < endPreview);
            btn.classList.toggle('is-in-range', inRange);
          });
        },
        render() {
          const dayInfo = getHotelBusinessDayInfo();
          const minStr = dayInfo.businessDay;
          const maxStr = addDaysIso(minStr, maxFutureDays);
          const minYear = Number(minStr.slice(0, 4));
          const minMonth = Number(minStr.slice(5, 7)) - 1;
          const maxYear = Number(maxStr.slice(0, 4));
          const maxMonth = Number(maxStr.slice(5, 7)) - 1;

          if (stateObj.viewYear * 12 + stateObj.viewMonth < minYear * 12 + minMonth) {
            stateObj.viewYear = minYear;
            stateObj.viewMonth = minMonth;
          }
          const maxViewIdx = maxYear * 12 + maxMonth;
          if (stateObj.viewYear * 12 + stateObj.viewMonth > maxViewIdx) {
            stateObj.viewYear = maxYear;
            stateObj.viewMonth = maxMonth;
          }

          const showTwoMonths = window.innerWidth >= 720;
          const curMonthIdx = stateObj.viewYear * 12 + stateObj.viewMonth;
          const canPrev = curMonthIdx > minYear * 12 + minMonth;
          const nextLimitIdx = showTwoMonths ? maxViewIdx - 1 : maxViewIdx;
          const canNext = curMonthIdx < nextLimitIdx;

          const monthSpecs = [{ year: stateObj.viewYear, monthIndex: stateObj.viewMonth }];
          if (showTwoMonths) {
            const second = addCalendarMonths(stateObj.viewYear, stateObj.viewMonth, 1);
            if (second.year * 12 + second.monthIndex <= maxViewIdx) {
              monthSpecs.push(second);
            }
          }

          const monthsHtml = monthSpecs.map((spec, mIdx) => {
            const grid = buildCalendarMonthGrid(spec.year, spec.monthIndex, minStr, maxStr);
            const weeksHtml = grid.weeks.map(week => week.map(cell => {
              if (cell.type === 'blank') {
                return '<span class="ilo-cal-empty" aria-hidden="true"></span>';
              }
              if (cell.type === 'disabled') {
                return `<span class="ilo-cal-day is-disabled" aria-disabled="true">${cell.day}</span>`;
              }
              const d = cell.iso;
              const isStart = Boolean(stateObj.draftCi && d === stateObj.draftCi);
              const endRef = stateObj.draftCo || (stateObj.stage === 'checkout' && stateObj.hoverIso > stateObj.draftCi ? stateObj.hoverIso : '');
              const isEnd = Boolean(stateObj.draftCo && d === stateObj.draftCo);
              const isHoverEnd = Boolean(!stateObj.draftCo && endRef && d === endRef);
              const inRange = Boolean(stateObj.draftCi && endRef && d > stateObj.draftCi && d < endRef);
              const isToday = d === minStr;
              let spanLockedOut = false;
              if (stateObj.stage === 'checkout' && stateObj.draftCi && d > stateObj.draftCi) {
                spanLockedOut = countStayNights(stateObj.draftCi, d) > maxSpanDays;
              }
              const cls = [
                'ilo-cal-day',
                isStart ? 'is-start' : '',
                isEnd ? 'is-end' : '',
                isHoverEnd ? 'is-hover-end' : '',
                inRange ? 'is-in-range' : '',
                isToday ? 'is-today' : '',
                spanLockedOut ? 'is-disabled' : '',
              ].filter(Boolean).join(' ');
              return `<button type="button" class="${cls}" ${spanLockedOut ? 'disabled aria-disabled="true"' : ''} data-drp-date="${d}" aria-label="${escapeHtml(formatFullStayDate(d))}">${cell.day}</button>`;
            }).join('')).join('');

            return `
              <div class="ilo-drp-month">
                <div class="ilo-drp-month-head">
                  ${mIdx === 0
                    ? `<button type="button" class="ilo-drp-nav-btn" data-drp-nav="-1" ${canPrev ? '' : 'disabled'} aria-label="Previous month">&lsaquo;</button>`
                    : '<span class="ilo-drp-nav-spacer"></span>'}
                  <span class="ilo-drp-month-title">${escapeHtml(grid.label)}</span>
                  ${mIdx === monthSpecs.length - 1
                    ? `<button type="button" class="ilo-drp-nav-btn" data-drp-nav="1" ${canNext ? '' : 'disabled'} aria-label="Next month">&rsaquo;</button>`
                    : '<span class="ilo-drp-nav-spacer"></span>'}
                </div>
                <div class="ilo-cal-weekdays" aria-hidden="true">
                  <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
                </div>
                <div class="ilo-cal-grid">${weeksHtml}</div>
              </div>
            `;
          }).join('');

          const activeEnd = stateObj.draftCo || (stateObj.stage === 'checkout' && stateObj.hoverIso > stateObj.draftCi ? stateObj.hoverIso : '');
          const nLabel = activeEnd && activeEnd > stateObj.draftCi
            ? `${countStayNights(stateObj.draftCi, activeEnd)} Night${countStayNights(stateObj.draftCi, activeEnd) > 1 ? 's' : ''}`
            : 'Select Check-Out';
          const curCiVal = checkInEl.value || minStr;
          const curCoVal = checkOutEl.value || addDaysIso(curCiVal, 1);
          const curN = countStayNights(curCiVal, curCoVal);

          pop.innerHTML = `
            <div class="ilo-drp-head">
              <div class="ilo-drp-stages">
                <button type="button" class="ilo-drp-stage ${stateObj.stage === 'checkin' ? 'active' : ''}" data-drp-stage="checkin">
                  <span class="ilo-drp-stage-k">Check-In</span>
                  <span class="ilo-drp-stage-val">${escapeHtml(stateObj.draftCi ? formatShortStayDate(stateObj.draftCi) : 'Pick date')}</span>
                </button>
                <span class="ilo-drp-stage-arrow" aria-hidden="true">&rarr;</span>
                <button type="button" class="ilo-drp-stage ${stateObj.stage === 'checkout' ? 'active' : ''}" data-drp-stage="checkout">
                  <span class="ilo-drp-stage-k">Check-Out</span>
                  <span class="ilo-drp-stage-val">${escapeHtml(activeEnd ? formatShortStayDate(activeEnd) : 'Pick date')}</span>
                </button>
              </div>
              <div class="ilo-drp-head-right">
                <span class="ilo-drp-nights-pill" id="iloDrpNightsPill">${escapeHtml(nLabel)}</span>
                <button type="button" class="ilo-drp-close" data-drp-close aria-label="Close calendar">&times;</button>
              </div>
            </div>
            <div class="ilo-drp-months ${showTwoMonths ? 'two-up' : 'one-up'}">${monthsHtml}</div>
            <div class="ilo-drp-foot">
              <div class="ilo-drp-presets" role="group" aria-label="Quick stay duration">
                ${[1, 2, 3, 5, 7].map(n => `<button type="button" class="ilo-drp-preset ${stateObj.draftCo && curN === n ? 'active' : ''}" data-drp-nights="${n}">${n === 1 ? '1 Night' : `${n} Nights`}</button>`).join('')}
              </div>
              <span class="ilo-drp-eat-clock">Hotel Time: ${escapeHtml(dayInfo.eatTime)} EAT</span>
            </div>
          `;

          ciBtn.classList.toggle('is-open-active', stateObj.stage === 'checkin');
          coBtn.classList.toggle('is-open-active', stateObj.stage === 'checkout');
          ciBtn.setAttribute('aria-expanded', stateObj.stage === 'checkin' ? 'true' : 'false');
          coBtn.setAttribute('aria-expanded', stateObj.stage === 'checkout' ? 'true' : 'false');

          stateObj.reposition();
        },
      };

      pop.onclick = e => {
        e.__iloDrpInternal = true;
        if (drpActiveState !== stateObj) return;
        const closeBtnEl = e.target.closest('[data-drp-close]');
        if (closeBtnEl) {
          close();
          return;
        }
        const stageBtnEl = e.target.closest('[data-drp-stage]');
        if (stageBtnEl) {
          stateObj.stage = stageBtnEl.dataset.drpStage === 'checkout' ? 'checkout' : 'checkin';
          stateObj.hoverIso = '';
          if (stateObj.stage === 'checkout' && !stateObj.draftCi) {
            stateObj.draftCi = checkInEl.value || todayIso();
          }
          stateObj.render();
          return;
        }
        const navBtnEl = e.target.closest('[data-drp-nav]');
        if (navBtnEl && !navBtnEl.disabled) {
          const delta = Number(navBtnEl.dataset.drpNav || 0);
          const moved = addCalendarMonths(stateObj.viewYear, stateObj.viewMonth, delta);
          stateObj.viewYear = moved.year;
          stateObj.viewMonth = moved.monthIndex;
          stateObj.render();
          return;
        }
        const presetBtnEl = e.target.closest('[data-drp-nights]');
        if (presetBtnEl) {
          const minNow = todayIso();
          const n = Math.max(1, Math.min(maxSpanDays, Number(presetBtnEl.dataset.drpNights || 1) || 1));
          const baseCi = stateObj.draftCi && stateObj.draftCi >= minNow ? stateObj.draftCi : minNow;
          commitDates(baseCi, addDaysIso(baseCi, n));
          return;
        }
        const dayBtnEl = e.target.closest('.ilo-cal-day[data-drp-date]');
        if (dayBtnEl && !dayBtnEl.disabled) {
          const picked = dayBtnEl.dataset.drpDate;
          const minNow = todayIso();
          if (!picked || picked < minNow) {
            stateObj.render();
            return;
          }
          if (stateObj.stage === 'checkin' || !stateObj.draftCi) {
            stateObj.draftCi = picked;
            stateObj.draftCo = '';
            stateObj.hoverIso = '';
            stateObj.stage = 'checkout';
            stateObj.render();
          } else if (picked <= stateObj.draftCi) {
            stateObj.draftCi = picked;
            stateObj.draftCo = '';
            stateObj.hoverIso = '';
            stateObj.stage = 'checkout';
            stateObj.render();
          } else {
            commitDates(stateObj.draftCi, picked);
          }
        }
      };

      pop.onmouseover = e => {
        if (drpActiveState !== stateObj || stateObj.stage !== 'checkout' || stateObj.draftCo) return;
        const dayBtnEl = e.target.closest('.ilo-cal-day[data-drp-date]');
        const hoverD = dayBtnEl && !dayBtnEl.disabled ? dayBtnEl.dataset.drpDate : '';
        if (hoverD === stateObj.hoverIso) return;
        stateObj.hoverIso = hoverD;
        stateObj.applyHoverPreview();
      };

      pop.onmouseleave = () => {
        if (drpActiveState !== stateObj || !stateObj.hoverIso) return;
        stateObj.hoverIso = '';
        stateObj.applyHoverPreview();
      };

      backdrop.onclick = () => close();

      drpActiveState = stateObj;
      pop.hidden = false;
      stateObj.render();
    }

    const handleCiClick = e => {
      e.__iloDrpInternal = true;
      open('checkin');
    };
    const handleCoClick = e => {
      e.__iloDrpInternal = true;
      open('checkout');
    };
    ciBtn.addEventListener('click', handleCiClick);
    coBtn.addEventListener('click', handleCoClick);

    const syncEntry = { el: checkInEl, sync: syncTriggers };
    drpRegisteredSyncs.add(syncEntry);

    const handle = {
      sync: syncTriggers,
      open,
      close,
      destroy() {
        if (drpActiveState && drpActiveState.owner === handle) close();
        drpRegisteredSyncs.delete(syncEntry);
        ciBtn.removeEventListener('click', handleCiClick);
        coBtn.removeEventListener('click', handleCoClick);
        ciBtn.remove?.();
        coBtn.remove?.();
        checkInEl.classList.remove('ilo-drp-native-hidden');
        checkOutEl.classList.remove('ilo-drp-native-hidden');
        checkInEl.removeAttribute('aria-hidden');
        checkOutEl.removeAttribute('aria-hidden');
        if (checkInEl._iloDrpHandle === handle) delete checkInEl._iloDrpHandle;
      },
    };
    checkInEl._iloDrpHandle = handle;
    syncTriggers();
    return handle;
  }

  function getBookingLateNightInfo(booking) {
    if (!booking || typeof booking !== 'object') return null;
    if (booking.lateNightNotice !== undefined) {
      return booking.lateNightNotice || null;
    }
    const rawCreated = booking.createdAt ?? booking.created_at ?? '';
    const createdMs = typeof rawCreated === 'number' ? rawCreated : Date.parse(String(rawCreated || '').trim());
    if (!Number.isFinite(createdMs)) return null;

    const createdInfo = getHotelBusinessDayInfo(createdMs);
    if (!createdInfo.isLateNightWindow) return null;

    const checkInDate = String(booking.checkInDate ?? booking.check_in_date ?? '').trim() || createdInfo.businessDay;
    const checkOutDate = String(booking.checkOutDate ?? booking.check_out_date ?? '').trim() || addDaysIso(checkInDate, 1);
    const isSameDayImmediate = Boolean(checkInDate && checkInDate === createdInfo.businessDay);

    if (isSameDayImmediate) {
      return {
        isLateNightBooking: true,
        isSameDayImmediate: true,
        bookedTimeEat: createdInfo.eatTime,
        businessDay: createdInfo.businessDay,
        calendarDateEat: createdInfo.calendarDateEat,
        checkInDate,
        checkOutDate,
        title: 'Late-Night Same-Day Booking (until 06:00 EAT)',
        message: `Bookings made before 06:00 EAT (${createdInfo.eatTime} EAT) count for the ${checkInDate} hotel day with immediate room entry. Check-out stays ${checkOutDate} at 10:00 EAT.`,
      };
    }

    return {
      isLateNightBooking: true,
      isSameDayImmediate: false,
      bookedTimeEat: createdInfo.eatTime,
      businessDay: createdInfo.businessDay,
      calendarDateEat: createdInfo.calendarDateEat,
      checkInDate,
      checkOutDate,
      title: 'Late-Night Booking Info (Booked Past Midnight)',
      message: `Booked past midnight at ${createdInfo.eatTime} EAT. Standard check-in for ${checkInDate} opens at 13:00 EAT and check-out stays ${checkOutDate} at 10:00 EAT (immediate room entry before 06:00 EAT applies to the ${createdInfo.businessDay} hotel day).`,
    };
  }

  let guestSessionPromise = null;
  let lastSessionData = null;
  const NAV_PILL_CACHE_KEY = 'ilongostan_nav_pill_v1';
  const apiMemCache = new Map();

  function readCachedJson(cacheKey, maxAgeMs) {
    const now = Date.now();
    const mem = apiMemCache.get(cacheKey);
    if (mem && (now - mem.ts) < maxAgeMs) return mem;
    try {
      const raw = window.sessionStorage?.getItem(`ilo_cache:${cacheKey}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && Number.isFinite(parsed.ts) && (now - parsed.ts) < maxAgeMs && parsed.data) {
        apiMemCache.set(cacheKey, parsed);
        return parsed;
      }
    } catch {}
    return null;
  }

  function writeCachedJson(cacheKey, data) {
    const entry = { ts: Date.now(), data };
    apiMemCache.set(cacheKey, entry);
    try {
      window.sessionStorage?.setItem(`ilo_cache:${cacheKey}`, JSON.stringify(entry));
    } catch {}
  }

  function clearAvailabilityCache() {
    for (const k of Array.from(apiMemCache.keys())) {
      if (k === 'hotels' || k.startsWith('avail:')) apiMemCache.delete(k);
    }
    try {
      const ss = window.sessionStorage;
      if (ss && typeof ss.length === 'number') {
        const toDel = [];
        for (let i = 0; i < ss.length; i++) {
          const k = ss.key(i);
          if (k && (k === 'ilo_cache:hotels' || k.startsWith('ilo_cache:avail:'))) toDel.push(k);
        }
        toDel.forEach(k => ss.removeItem(k));
      }
    } catch {}
  }

  function readNavPillCache() {
    try {
      const raw = window.sessionStorage?.getItem(NAV_PILL_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && Number.isFinite(parsed.ts) && (Date.now() - parsed.ts) < 600_000) return parsed;
    } catch {}
    return null;
  }

  function writeNavPillCache(summary) {
    try {
      if (!summary) {
        window.sessionStorage?.removeItem(NAV_PILL_CACHE_KEY);
      } else {
        window.sessionStorage?.setItem(NAV_PILL_CACHE_KEY, JSON.stringify({ ...summary, ts: Date.now() }));
      }
    } catch {}
  }

  const inFlightAvail = new Map();
  async function fetchAvailabilityCached(slug, ci, co, { force = false } = {}) {
    const key = `avail:${slug}:${ci}:${co}`;
    if (!force) {
      const cached = readCachedJson(key, 30_000);
      if (cached?.data && Array.isArray(cached.data.tiers)) return cached.data;
    }
    if (!force && inFlightAvail.has(key)) return inFlightAvail.get(key);
    const p = fetch(`/api/hotels/${encodeURIComponent(slug)}/availability?checkIn=${encodeURIComponent(ci)}&checkOut=${encodeURIComponent(co)}`)
      .then(async res => {
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok || !Array.isArray(data.tiers)) throw new Error(data?.error || 'Failed to load availability');
        writeCachedJson(key, data);
        return data;
      })
      .finally(() => { inFlightAvail.delete(key); });
    inFlightAvail.set(key, p);
    return p;
  }

  let inFlightHotels = null;
  async function fetchHotelsCached({ force = false } = {}) {
    if (!force) {
      const cached = readCachedJson('hotels', 60_000);
      if (cached?.data && Array.isArray(cached.data.hotels)) return cached.data;
    }
    if (!force && inFlightHotels) return inFlightHotels;
    inFlightHotels = fetch('/api/hotels')
      .then(async res => {
        const data = await res.json().catch(() => null);
        if (data?.ok && Array.isArray(data.hotels)) {
          data.hotels.forEach(h => {
            if (h?.slug) recordBranchControlMeta(h.slug, h);
          });
          writeCachedJson('hotels', data);
        }
        return data;
      })
      .finally(() => { inFlightHotels = null; });
    return inFlightHotels;
  }

  function getGuestSession(force = false) {
    if (force || !guestSessionPromise) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, 6000) : null;
      const reqPromise = fetch('/api/guest/me', ctrl ? { signal: ctrl.signal } : undefined)
        .then(r => (r.ok ? r.json() : { ok: false, authenticated: false, guest: null, bookings: [] }))
        .then(data => {
          lastSessionData = data;
          return data;
        })
        .catch(() => {
          if (guestSessionPromise === reqPromise) guestSessionPromise = null;
          return { ok: false, authenticated: false, guest: null, bookings: [] };
        })
        .finally(() => {
          if (timer) clearTimeout(timer);
        });
      guestSessionPromise = reqPromise;
    }
    return guestSessionPromise;
  }

  function invalidateGuestSession() {
    guestSessionPromise = null;
    lastSessionData = null;
    writeNavPillCache(null);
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

  const MEDIA_VER = 'hd2';
  const withMediaVer = src => (src && src.startsWith('/media/') && !src.includes('?') ? `${src}?v=${MEDIA_VER}` : src);
  const toThumbHd = src => withMediaVer(String(src || '').replace(/(?<!-thumb)\.webp$/, '-thumb.webp'));

  const scrollLockOwners = new Set();
  const scrollLockApi = window.IlongostanScrollLock || {
    acquire(owner) {
      scrollLockOwners.add(String(owner || 'default'));
      document.documentElement?.classList?.add?.('ilo-modal-scroll-lock');
      document.body?.classList?.add?.('ilo-modal-scroll-lock');
      if (document.body?.style) document.body.style.overflow = 'hidden';
    },
    release(owner) {
      scrollLockOwners.delete(String(owner || 'default'));
      if (scrollLockOwners.size === 0) {
        document.documentElement?.classList?.remove?.('ilo-modal-scroll-lock');
        document.body?.classList?.remove?.('ilo-modal-scroll-lock');
        if (document.body?.style) document.body.style.overflow = '';
      }
    },
    clearAll() {
      scrollLockOwners.clear();
      document.documentElement?.classList?.remove?.('ilo-modal-scroll-lock');
      document.body?.classList?.remove?.('ilo-modal-scroll-lock');
      if (document.body?.style) document.body.style.overflow = '';
    },
  };
  window.IlongostanScrollLock = scrollLockApi;

  let lastModalTrigger = null;
  let modalRenderSeq = 0;
  let modalLoadWatchdog = null;

  function clearModalLoadWatchdog() {
    if (modalLoadWatchdog) {
      clearTimeout(modalLoadWatchdog);
      modalLoadWatchdog = null;
    }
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
      if (e.target === backdrop || Boolean(e.target?.closest?.('#iloModalClose'))) {
        closeBookingModal();
      }
    });
    document.addEventListener('keydown', e => {
      if (!backdrop.classList.contains('open')) return;
      if (e.key === 'Escape') {
        const drpOpen = document.querySelector('.ilo-drp-popover:not([hidden])');
        const lightboxOpen = document.querySelector('.lightbox.active');
        if (drpOpen || lightboxOpen) return;
        e.preventDefault();
        closeBookingModal();
        return;
      }
      if (e.key === 'Tab') {
        const modalEl = backdrop.querySelector('.ilo-modal');
        if (!modalEl) return;
        const focusables = Array.from(
          modalEl.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
        ).filter(el => el.offsetParent !== null || el === document.activeElement);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !modalEl.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });
    return backdrop;
  }

  function showModalBackdrop(backdrop) {
    if (!backdrop.classList.contains('open')) {
      lastModalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    backdrop.classList.add('open');
    scrollLockApi.acquire('modal');
    resetModalScroll();
    requestAnimationFrame(() => {
      const firstInput = backdrop.querySelector('#iloModalBody input:not([readonly]):not([disabled]), #iloModalBody button:not([disabled]), #iloModalClose');
      firstInput?.focus?.();
    });
  }

  function closeBookingModal() {
    modalRenderSeq++;
    clearModalLoadWatchdog();
    activeCheckoutCtx = null;
    if (drpActiveState && typeof drpActiveState.close === 'function') {
      try { drpActiveState.close(); } catch {}
    }
    const backdrop = document.getElementById('iloBookingModalBackdrop');
    if (backdrop) {
      backdrop.classList.remove('open');
      scrollLockApi.release('modal');
      window.dispatchEvent(new CustomEvent('ilongostan:modal-closed'));
      if (lastModalTrigger && lastModalTrigger.isConnected) {
        try { lastModalTrigger.focus(); } catch {}
      }
      lastModalTrigger = null;
    }
  }

  function openSavedPassModal(booking, options = {}) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');
    const passOpts = {
      ...options,
      authenticated: options.authenticated ?? Boolean(lastSessionData?.authenticated && lastSessionData?.guest?.email),
    };
    badgeEl.textContent = 'OFFICIAL DIGITAL CHECK-IN PASS & RECEIPT';
    titleEl.textContent = `${booking.hotelName || 'Ilongostan Lodge'} — Room ${booking.roomName}`;
    bodyEl.innerHTML = window.IlongostanPass
      ? window.IlongostanPass.buildPassHtml(booking, passOpts)
      : `<div class="ilo-alert error">Digital Pass helper unavailable. Ref: ${escapeHtml(booking.bookingRef)}</div>`;
    if (window.IlongostanPass) {
      window.IlongostanPass.wirePassActions(bodyEl, booking, passOpts);
    }
    resetModalScroll();
    showModalBackdrop(backdrop);
  }

  function openTaxiCardModal(booking) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');
    const meta = window.IlongostanPass?.resolveBranchMeta?.(booking) || { shortName: 'Ilongostan Lodge' };
    badgeEl.textContent = 'BILINGUAL TAXI DRIVER CARD (SW / EN)';
    titleEl.textContent = `Directions to ${booking?.hotelName || meta.name || meta.shortName}`;
    bodyEl.innerHTML = window.IlongostanPass?.buildTaxiCardHtml
      ? window.IlongostanPass.buildTaxiCardHtml(booking)
      : '<div class="ilo-alert error">Taxi card helper unavailable.</div>';
    resetModalScroll();
    showModalBackdrop(backdrop);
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
        <img id="iloGalImg" src="${escapeHtml(withMediaVer(photos[0]))}" alt="${escapeHtml(tier.name)}" />
        ${photos.length > 1 ? `
          <button type="button" class="ilo-gallery-arrow prev" id="iloGalPrev" aria-label="Previous photo">&lsaquo;</button>
          <button type="button" class="ilo-gallery-arrow next" id="iloGalNext" aria-label="Next photo">&rsaquo;</button>
        ` : ''}
      </div>
      ${photos.length > 1 ? `
        <div class="ilo-gallery-thumbs" id="iloGalThumbs">
          ${photos.map((p, i) => `
            <button type="button" class="ilo-gallery-thumb ${i === 0 ? 'active' : ''}" data-gal-idx="${i}">
              <img src="${escapeHtml(withMediaVer(p))}" alt="Thumb ${i + 1}" />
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
      if (img) img.src = withMediaVer(photos[idx]);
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

    showModalBackdrop(backdrop);
  }

  let activeCheckoutCtx = null;
  const PENDING_CHECKOUT_STORAGE_KEY = 'ilongostan_pending_checkout_ctx_v1';

  async function getFirebaseBookingClient() {
    const fbCfg = window.ILONGOSTAN_FIREBASE_GUEST_CONFIG;
    if (!fbCfg) throw new Error('Google sign-in config unavailable.');
    const { initializeApp, getApps } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js');
    const authMod = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js');
    const app = getApps().length ? getApps()[0] : initializeApp(fbCfg);
    const auth = authMod.getAuth(app);
    await authMod.setPersistence(auth, authMod.browserLocalPersistence);
    return { auth, authMod };
  }

  function buildGoogleBookingProvider(authMod, includeDriveScope = true) {
    const provider = new authMod.GoogleAuthProvider();
    if (includeDriveScope) {
      provider.addScope('https://www.googleapis.com/auth/drive.appdata');
    }
    provider.setCustomParameters({ prompt: 'select_account' });
    return provider;
  }

  async function completeBookingFirebaseAuth(cred, authMod) {
    const idToken = await cred.user.getIdToken();
    const oauthCred = authMod.GoogleAuthProvider.credentialFromResult(cred);
    const accessToken = oauthCred?.accessToken || '';
    if (accessToken && window.IlongostanGoogleVault?.saveAccessToken) {
      window.IlongostanGoogleVault.saveAccessToken(accessToken, cred.user.email || '');
    }
    const res = await fetch('/api/guest/auth/firebase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || 'Google sign-in failed');
    invalidateGuestSession();
    const freshSession = await getGuestSession(true);
    if (data?.guest && window.IlongostanPass?.saveGuestPrefill) {
      window.IlongostanPass.saveGuestPrefill({
        name: data.guest.displayName || undefined,
        email: data.guest.email || undefined,
      });
    }
    if (data?.guest?.email && window.IlongostanPass?.saveAccountHistoryItem) {
      for (const item of [...(data.bookings || []), ...(data.history || [])]) {
        if (item?.bookingRef) window.IlongostanPass.saveAccountHistoryItem(data.guest.email, item);
      }
    }
    if (accessToken && window.IlongostanGoogleVault?.syncWithGoogleAccount) {
      try {
        const syncRes = await window.IlongostanGoogleVault.syncWithGoogleAccount({
          accessToken,
          guest: data.guest,
          serverBookings: data.bookings || [],
          relayHistory: data.history || [],
        });
        if (syncRes?.ok && syncRes.acknowledgedRelayRefs?.length) {
          await window.IlongostanGoogleVault.acknowledgeRelayHistory(syncRes.acknowledgedRelayRefs);
        }
      } catch {}
    }
    window.IlongostanPass?.appendVaultActivity?.({
      kind: 'auth',
      title: 'Signed in with Google Account',
      detail: data?.guest?.email || 'Signed in',
    });
    initNavbarGuestPill(true);
    return freshSession;
  }

  async function signInWithGmailForCheckout(checkoutCtx) {
    if (!window.ILONGOSTAN_FIREBASE_GUEST_CONFIG) {
      return { ok: false, message: 'Google sign-in is unavailable here. Please continue as guest.' };
    }
    try {
      const { auth, authMod } = await getFirebaseBookingClient();
      let cred;
      try {
        cred = await authMod.signInWithPopup(auth, buildGoogleBookingProvider(authMod, true));
      } catch (scopeErr) {
        const scCode = String(scopeErr?.code || scopeErr?.message || '');
        if (scCode.includes('popup-closed-by-user') || scCode.includes('popup-blocked')) throw scopeErr;
        cred = await authMod.signInWithPopup(auth, buildGoogleBookingProvider(authMod, false));
      }
      const session = await completeBookingFirebaseAuth(cred, authMod);
      return { ok: true, session };
    } catch (err) {
      const code = String(err?.code || err?.message || '');
      if (code.includes('popup-blocked')) {
        try {
          if (checkoutCtx) {
            window.sessionStorage?.setItem(
              PENDING_CHECKOUT_STORAGE_KEY,
              JSON.stringify({ ...checkoutCtx, savedAt: Date.now() })
            );
          }
          const { auth, authMod } = await getFirebaseBookingClient();
          await authMod.signInWithRedirect(auth, buildGoogleBookingProvider(authMod, true));
          return { ok: false, redirecting: true, message: 'Redirecting to Google sign-in...' };
        } catch {}
      }
      if (code.includes('popup-closed-by-user')) {
        return {
          ok: false,
          cancelled: true,
          message: 'Sign-in popup was closed before completing. Try Gmail again or choose Continue as Guest.',
        };
      }
      const isProviderPending = code.includes('operation-not-allowed') || code.includes('configuration-not-found') || code.includes('admin-restricted-operation');
      return {
        ok: false,
        message: isProviderPending
          ? 'Google sign-in is unavailable right now. Please choose Continue as Guest below.'
          : (err?.message || 'Google sign-in could not be completed. You can choose Continue as Guest below.'),
      };
    }
  }

  function renderBookingAccountGateStep(opts) {
    const bodyEl = document.getElementById('iloModalBody');
    if (!bodyEl || !activeCheckoutCtx) return;

    const totalTzs = activeCheckoutCtx.nights * activeCheckoutCtx.pricePerNightTzs;
    const hasGoogle = Boolean(window.ILONGOSTAN_FIREBASE_GUEST_CONFIG);

    bodyEl.innerHTML = `
      <div class="ilo-summary-box" style="margin-bottom:14px;">
        <div><span class="ilo-meta-k">CHECK-IN (FROM 13:00 EAT)</span><strong>${escapeHtml(activeCheckoutCtx.checkInDate)}</strong></div>
        <div><span class="ilo-meta-k">CHECK-OUT (BY 10:00 EAT)</span><strong>${escapeHtml(activeCheckoutCtx.checkOutDate)}</strong> (${activeCheckoutCtx.nights} night${activeCheckoutCtx.nights > 1 ? 's' : ''})</div>
        <div><span class="ilo-meta-k">RATE</span><strong>${formatTzs(activeCheckoutCtx.pricePerNightTzs)}</strong> / night</div>
        <div><span class="ilo-meta-k">TOTAL DUE AT CHECK-IN</span><strong style="color:var(--gold-light);font-size:1.05rem;">${formatTzs(totalTzs)}</strong></div>
      </div>

      <div class="ilo-choice-box">
        <div class="ilo-choice-prompt">How would you like to book?</div>
        <div class="ilo-choice-stack">
          <div class="ilo-choice-option">
            ${hasGoogle ? `
              <button type="button" id="iloGateCreateAccountBtn" class="btn-google-signin">
                <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
                  <path fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-8.97z"/>
                  <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z"/>
                  <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z"/>
                  <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z"/>
                </svg>
                <span id="iloGateGoogleLabel">Continue with Gmail</span>
              </button>
            ` : `
              <a href="/portal#guest-hub" class="btn btn-primary" style="width:100%;justify-content:center;">Sign In with Gmail</a>
            `}
            <div class="ilo-choice-hint">Make an account to receive your PDF by email &amp; manage bookings.</div>
          </div>

          <div class="hub-divider" style="margin:4px 0;">or</div>

          <div class="ilo-choice-option">
            <button type="button" id="iloGateContinueGuestBtn" class="btn btn-outline ilo-choice-guest-btn">
              Continue as Guest
            </button>
            <div class="ilo-choice-hint">Proceed without an account and download your booking PDF.</div>
          </div>
        </div>
      </div>
      <div id="iloGateFeedback"></div>
    `;

    const createBtn = document.getElementById('iloGateCreateAccountBtn');
    const createLbl = document.getElementById('iloGateGoogleLabel');
    const guestBtn = document.getElementById('iloGateContinueGuestBtn');
    const gateFb = document.getElementById('iloGateFeedback');

    if (createBtn) {
      createBtn.addEventListener('click', async () => {
        if (gateFb) gateFb.innerHTML = '';
        createBtn.disabled = true;
        if (guestBtn) guestBtn.disabled = true;
        if (createLbl) createLbl.textContent = 'Connecting to Gmail...';
        const seqAtClick = modalRenderSeq;
        let settled = false;
        const restoreButtons = (msg = '', isCancelled = false) => {
          if (settled) return;
          settled = true;
          clearTimeout(popupWatchdog);
          if (modalRenderSeq !== seqAtClick) return;
          createBtn.disabled = false;
          if (guestBtn) guestBtn.disabled = false;
          if (createLbl) createLbl.textContent = 'Continue with Gmail';
          if (gateFb && msg) {
            gateFb.innerHTML = `<div class="ilo-alert ${isCancelled ? '' : 'error'}" style="margin-top:12px;${isCancelled ? 'background:rgba(212,168,83,0.12);border:1px solid rgba(212,168,83,0.4);color:var(--gold-light);' : ''}">${escapeHtml(msg)}</div>`;
          }
        };
        const popupWatchdog = setTimeout(() => {
          restoreButtons('Google sign-in timed out. Try Gmail again or choose Continue as Guest below.', true);
        }, 45000);
        window.addEventListener('ilongostan:modal-closed', () => {
          settled = true;
          clearTimeout(popupWatchdog);
        }, { once: true });

        const res = await signInWithGmailForCheckout({
          ...opts,
          guestsCount: opts.guestsCount || 2,
        });
        clearTimeout(popupWatchdog);
        if (settled || modalRenderSeq !== seqAtClick) return;
        if (res.ok) {
          settled = true;
          renderBookingDetailsStep({ ...opts, skipAccountGate: true, justSignedInWithGmail: true, fromGate: true }, res.session);
          return;
        }
        if (res.redirecting) {
          settled = true;
          if (createLbl) createLbl.textContent = 'Redirecting to Google...';
          return;
        }
        restoreButtons(res.message, Boolean(res.cancelled));
      });
    }

    if (guestBtn) {
      guestBtn.addEventListener('click', () => {
        renderBookingDetailsStep({ ...opts, skipAccountGate: true, choseGuest: true, fromGate: true }, null);
      });
    }
    resetModalScroll();
  }

  function resetModalScroll() {
    const bd = document.getElementById('iloBookingModalBackdrop');
    if (bd) bd.scrollTop = 0;
    const bodyEl = document.getElementById('iloModalBody');
    if (bodyEl) bodyEl.scrollTop = 0;
    const modalEl = bodyEl?.closest?.('.ilo-modal');
    if (modalEl) modalEl.scrollTop = 0;
  }

  function renderBookingDetailsStep(opts, sessionData = null) {
    const bodyEl = document.getElementById('iloModalBody');
    if (!bodyEl || !activeCheckoutCtx) return;

    const totalTzs = activeCheckoutCtx.nights * activeCheckoutCtx.pricePerNightTzs;
    const nightsCount = Math.max(1, Number(activeCheckoutCtx.nights || 1));
    const halfTotalTzs = Math.round(totalTzs / 2);
    const halfDaysLabel = nightsCount % 2 === 0 ? `${nightsCount / 2}` : `${(nightsCount / 2).toFixed(1)}`;
    const signedGuest = (!opts.choseGuest && sessionData?.authenticated && sessionData?.guest) ? sessionData.guest : null;
    const isGuestMode = !signedGuest;
    const activeBookingMode = getBookingModeForBranch(activeCheckoutCtx.hotelSlug);
    const activePolicy = getBookingPolicyForBranch(activeCheckoutCtx.hotelSlug);
    const membership = (!isGuestMode && (sessionData?.membership || lastSessionData?.membership))
      || { isMember: false, completedStays: 0, threshold: activePolicy?.membershipThresholdDays || 7, staysRemaining: activePolicy?.membershipThresholdDays || 7, progressPercent: 0 };
    const isMemberQualified = Boolean(!isGuestMode && membership.isMember);
    const unpaidAllowed = activeBookingMode === 'free_for_all' || (activeBookingMode === 'members' && isMemberQualified);
    const partialAllowed = nightsCount > 1 && (activeBookingMode === 'free_for_all' || activeBookingMode === 'paid' || (activeBookingMode === 'members' && isMemberQualified));
    let selectedPaymentOption = unpaidAllowed ? 'unpaid' : 'full';
    const modeNoticeText = activePolicy?.policy?.prePaymentNotice || CONCISE_PREPAYMENT_NOTICE;
    const modeTrustText = activeCheckoutCtx.replaceBookingRef
      ? `✓ CHANGE STAY: CONFIRMING THIS NEW ROOM FIRST, THEN RELEASING ${escapeHtml(activeCheckoutCtx.replaceBookingRef)}`
      : activeBookingMode === 'paid'
        ? `PAID MODE ACTIVE • FULL PAYMENT REQUIRED${nightsCount > 1 ? ' (OR 50% PARTIAL FOR 2+ NIGHTS)' : ' (1-NIGHT STAYS REQUIRE FULL PAYMENT)'} • ZERO ONLINE REFUNDS`
        : activeBookingMode === 'members'
          ? (isMemberQualified
              ? `★ MEMBERS MODE • VERIFIED MEMBER (${membership.completedStays} COMPLETED STAYS) — UNPAID, PARTIAL, OR FULL BOOKING UNLOCKED`
              : `MEMBERS MODE • FULL PAYMENT REQUIRED FOR NON-MEMBERS (${membership.completedStays}/${membership.threshold || 7} COMPLETED STAYS)`)
          : '✓ FREE FOR ALL MODE • BOOK UNPAID (PAY AT RECEPTION) OR CHOOSE PARTIAL / FULL PAYMENT';

    const dayInfo = getHotelBusinessDayInfo();
    const isImmediateLateNight = Boolean(dayInfo.isLateNightWindow && activeCheckoutCtx.checkInDate === dayInfo.businessDay);
    const prefill = isGuestMode ? null : (window.IlongostanPass?.getGuestPrefill?.() || null);
    const companions = isGuestMode ? [] : (window.IlongostanPass?.getCompanions?.() || []);
    const initialGuests = Math.max(1, Math.min(4, Math.round(Number(opts.guestsCount || prefill?.defaultGuests || 2) || 2)));
    const initialEta = isImmediateLateNight ? dayInfo.eatTime : (prefill?.defaultEta || STANDARD_CHECK_IN_TIME);
    const composedPrefNotes = isGuestMode ? '' : (window.IlongostanPass?.composePreferenceNotes?.(prefill) || '');
    const initialRequests = opts.specialRequests || composedPrefNotes || prefill?.specialRequests || '';
    const googleVaultActive = !isGuestMode && prefill?.source === 'google_vault';
    const deviceAccountActive = !isGuestMode && prefill?.source === 'device_signed_in';
    const initialName = opts.draftName || prefill?.name || signedGuest?.displayName || '';
    const initialPhone = opts.draftPhone || prefill?.phone || signedGuest?.phone || '';
    const initialEmail = signedGuest?.email || opts.draftEmail || prefill?.email || '';
    const hasSignedEmail = Boolean(signedGuest?.email);
    const emailOptIn = prefill?.commPrefs?.email !== false;

    const prefTags = isGuestMode ? [] : [
      prefill?.bedPreference ? `🛏️ ${prefill.bedPreference}` : '',
      prefill?.floorPreference ? `🏢 ${prefill.floorPreference}` : '',
      prefill?.pillowPreference ? `☁️ ${prefill.pillowPreference}` : '',
      prefill?.climatePreference ? `❄️ ${prefill.climatePreference}` : '',
      prefill?.housekeepingPref ? `🧹 ${prefill.housekeepingPref}` : '',
      prefill?.vehiclePlate ? `🚗 ${prefill.vehiclePlate}` : '',
    ].filter(Boolean);

    bodyEl.innerHTML = `
      <div class="ilo-modal-trust-bar">
        ${modeTrustText}
      </div>
      ${!isGuestMode && opts.justSignedInWithGmail && signedGuest?.email
        ? `<div class="ilo-email-receipt-banner sent">&#10003; Signed in as <strong>${escapeHtml(signedGuest.email)}</strong> &mdash; your single booking confirmation email will be sent automatically!</div>`
        : ''}
      ${googleVaultActive
        ? `<div class="ilo-vault-autofill-note">✓ Pre-filled from your Google profile</div>`
        : (deviceAccountActive ? `<div class="ilo-vault-autofill-note">✓ Pre-filled from your profile on this device</div>` : '')}
      ${prefTags.length ? `<div class="ilo-pref-apply-strip"><span>Saved Room Preferences Applied:</span> ${prefTags.map(t => `<span class="tier-feat-pill">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
      <div class="ilo-summary-box">
        <div><span class="ilo-meta-k">CHECK-IN (FROM 13:00 EAT)</span><strong>${escapeHtml(activeCheckoutCtx.checkInDate)}</strong></div>
        <div><span class="ilo-meta-k">CHECK-OUT (BY 10:00 EAT)</span><strong>${escapeHtml(activeCheckoutCtx.checkOutDate)}</strong> (${activeCheckoutCtx.nights} night${activeCheckoutCtx.nights > 1 ? 's' : ''})</div>
        <div><span class="ilo-meta-k">RATE</span><strong>${formatTzs(activeCheckoutCtx.pricePerNightTzs)}</strong> / night</div>
        <div><span class="ilo-meta-k">${unpaidAllowed ? 'TOTAL STAY AMOUNT' : 'TOTAL PAYMENT REQUIRED'}</span><strong style="color:var(--gold-light);font-size:1.05rem;">${formatTzs(totalTzs)}</strong></div>
      </div>
      <form id="iloBookingForm" class="ilo-form-grid">
        <div class="ilo-form-group">
          <label for="iloGuestName">Full Name *</label>
          <input id="iloGuestName" type="text" required placeholder="e.g. Amina Juma" maxlength="120" value="${escapeHtml(initialName)}" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestPhone">Phone / WhatsApp *</label>
          <input id="iloGuestPhone" type="tel" required placeholder="e.g. 0744 306 626" maxlength="40" value="${escapeHtml(initialPhone)}" />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestEmail" id="iloGuestEmailLabel">${hasSignedEmail ? 'Booking PDF Email (Signed-In Account)' : 'Email (Optional)'}</label>
          <input id="iloGuestEmail" type="email" class="${hasSignedEmail ? 'ilo-input-verified-email' : ''}" placeholder="${isGuestMode ? 'Optional' : 'guest@gmail.com (optional)'}" maxlength="160" value="${escapeHtml(initialEmail)}" ${hasSignedEmail ? 'readonly' : ''} />
        </div>
        <div class="ilo-form-group">
          <label for="iloGuestsCount">Guests</label>
          <select id="iloGuestsCount">
            <option value="1" ${initialGuests === 1 ? 'selected' : ''}>1 Guest</option>
            <option value="2" ${initialGuests === 2 ? 'selected' : ''}>2 Guests</option>
            <option value="3" ${initialGuests === 3 ? 'selected' : ''}>3 Guests</option>
            <option value="4" ${initialGuests === 4 ? 'selected' : ''}>4 Guests</option>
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
          <label>Booking Mode &amp; Payment Option</label>
          ${activeBookingMode === 'members' ? `
            <div class="ilo-mode-banner ${isMemberQualified ? 'member-ok' : 'member-locked'}">
              ${isMemberQualified
                ? `<strong>★ ILONGOSTAN MEMBER (${membership.completedStays} completed stays)</strong> — You can book unpaid (pay at check-in), 50% partial, or full payment.`
                : isGuestMode
                  ? `<strong>Members Mode:</strong> Only Members (7+ completed stays; 1 day = 1 stay) can book unpaid. Sign in with Gmail to verify your stays, or continue with <strong>Full Payment</strong>.`
                  : `<strong>Members Progress: ${membership.completedStays} / ${membership.threshold || 7} completed stays</strong> (1 completed day = 1 stay). Complete ${membership.staysRemaining} more day${membership.staysRemaining === 1 ? '' : 's'} to unlock unpaid bookings — Full Payment applies until then.`}
            </div>
          ` : activeBookingMode === 'paid' ? `
            <div class="ilo-mode-banner paid-only">
              <strong>Paid Mode:</strong> Unpaid bookings are disabled. ${nightsCount > 1
                ? `Choose <strong>Full Payment</strong> or <strong>50% Partial</strong> (${halfDaysLabel} of ${nightsCount} days — ${formatTzs(halfTotalTzs)}).`
                : `1-night stays require <strong>Full Payment</strong> (50% partial applies only to 2+ night stays).`}
            </div>
          ` : ''}
          <div class="ilo-pay-options" id="iloPayOptions">
            ${unpaidAllowed ? `
              <button type="button" class="ilo-pay-card ${selectedPaymentOption === 'unpaid' ? 'selected' : ''}" data-pay-option="unpaid">
                <span class="ilo-pay-title">Pay at Check-In (Unpaid)</span>
                <strong class="ilo-pay-amt">TZS 0 Now</strong>
                <span class="ilo-pay-sub">Upgrade or downgrade free before arrival</span>
              </button>
            ` : ''}
            ${partialAllowed ? `
              <button type="button" class="ilo-pay-card ${selectedPaymentOption === 'partial' ? 'selected' : ''}" data-pay-option="partial">
                <span class="ilo-pay-title">50% Partial (${halfDaysLabel} of ${nightsCount} days)</span>
                <strong class="ilo-pay-amt">${formatTzs(halfTotalTzs)}</strong>
                <span class="ilo-pay-sub">Half of stay total &bull; Upgrades only after paying</span>
              </button>
            ` : ''}
            <button type="button" class="ilo-pay-card ${selectedPaymentOption === 'full' ? 'selected' : ''}" data-pay-option="full">
              <span class="ilo-pay-title">Full Payment (${nightsCount} night${nightsCount > 1 ? 's' : ''})</span>
              <strong class="ilo-pay-amt">${formatTzs(totalTzs)}</strong>
              <span class="ilo-pay-sub">100% of stay &bull; Upgrades only after paying</span>
            </button>
          </div>
          <div class="ilo-policy-warn" id="iloPolicyWarnBox" ${(activeBookingMode === 'free_for_all' && selectedPaymentOption === 'unpaid') ? 'hidden' : ''}>
            <div class="ilo-policy-warn-title">Before You Pay — Please Choose Your Room Carefully</div>
            <p>${escapeHtml(modeNoticeText)}</p>
            <label class="ilo-check-row" id="iloNoRefundAckRow" style="margin-top:8px;">
              <input id="iloNoRefundAck" type="checkbox" />
              <span>I understand: no refunds or downgrades after payment (upgrades only); emergency cases go through the front desk.</span>
            </label>
          </div>
        </div>
        ${!isGuestMode ? `
          <div class="ilo-form-group full">
            <label class="ilo-check-row">
              <input id="iloRememberDevice" type="checkbox" checked />
              <span>Save stay details to my profile on this device</span>
            </label>
          </div>
        ` : ''}
        <div class="ilo-form-group full" style="margin-top:4px;">
          <button type="submit" id="iloConfirmBtn" class="btn btn-primary" style="width:100%;justify-content:center;">
            ${activeCheckoutCtx.replaceBookingRef
              ? `Confirm Change (${formatTzs(totalTzs)})`
              : (selectedPaymentOption === 'unpaid'
                  ? `Confirm Booking (${formatTzs(totalTzs)})`
                  : selectedPaymentOption === 'partial'
                    ? `Proceed with 50% Partial (${formatTzs(halfTotalTzs)})`
                    : `Proceed with Full Payment (${formatTzs(totalTzs)})`)}
          </button>
          <p id="iloConfirmFootnote" style="font-size:0.75rem;color:var(--white-muted);text-align:center;margin-top:8px;">
            ${selectedPaymentOption === 'unpaid'
              ? (isGuestMode
                  ? 'Your Booking Confirmation PDF downloads automatically to your device. Upgrade, downgrade, or cancel free before arrival.'
                  : 'Your Booking Confirmation PDF downloads to your device and is emailed once to your account. Upgrade, downgrade, or cancel free before arrival.')
              : 'Zero online refunds after payment. Upgrades only (no downgrades). Contact the front desk for emergency cases.'}
          </p>
        </div>
      </form>
      <div id="iloFormFeedback"></div>
    `;
    resetModalScroll();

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

    const syncPaymentOptionUi = () => {
      const warnBox = document.getElementById('iloPolicyWarnBox');
      const ackRow = document.getElementById('iloNoRefundAckRow');
      const btn = document.getElementById('iloConfirmBtn');
      const foot = document.getElementById('iloConfirmFootnote');
      const isPaidChoice = selectedPaymentOption !== 'unpaid';
      bodyEl.querySelectorAll('[data-pay-option]').forEach(el => {
        el.classList.toggle('selected', el.dataset.payOption === selectedPaymentOption);
      });
      if (warnBox) {
        warnBox.hidden = !(isPaidChoice || activeBookingMode === 'members' || activeBookingMode === 'paid');
      }
      if (ackRow) {
        ackRow.style.display = isPaidChoice ? '' : 'none';
      }
      if (btn && !btn.disabled) {
        btn.textContent = activeCheckoutCtx.replaceBookingRef
          ? `Confirm Change (${formatTzs(totalTzs)})`
          : selectedPaymentOption === 'unpaid'
            ? `Confirm Booking (${formatTzs(totalTzs)})`
            : selectedPaymentOption === 'partial'
              ? `Proceed with 50% Partial (${formatTzs(halfTotalTzs)})`
              : `Proceed with Full Payment (${formatTzs(totalTzs)})`;
      }
      if (foot) {
        foot.textContent = isPaidChoice
          ? 'Zero online refunds after payment. Upgrades only (no downgrades). Contact the front desk for emergency cases.'
          : (isGuestMode
              ? 'Your Booking Confirmation PDF downloads automatically to your device. Upgrade, downgrade, or cancel free before arrival.'
              : 'Your Booking Confirmation PDF downloads to your device and is emailed once to your account. Upgrade, downgrade, or cancel free before arrival.');
      }
    };

    bodyEl.querySelectorAll('[data-pay-option]').forEach(card => {
      card.addEventListener('click', () => {
        const opt = card.dataset.payOption;
        if (!opt) return;
        selectedPaymentOption = opt;
        syncPaymentOptionUi();
      });
    });
    syncPaymentOptionUi();

    const form = document.getElementById('iloBookingForm');
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = document.getElementById('iloConfirmBtn');
      const feedback = document.getElementById('iloFormFeedback');
      const rememberChecked = !isGuestMode && Boolean(document.getElementById('iloRememberDevice')?.checked);
      const noRefundAckEl = document.getElementById('iloNoRefundAck');
      const noRefundAcknowledged = Boolean(noRefundAckEl?.checked);
      const guestNameVal = document.getElementById('iloGuestName').value.trim();
      const guestPhoneVal = document.getElementById('iloGuestPhone').value.trim();
      if (!guestNameVal || guestPhoneVal.replace(/[^\d]/g, '').length < 7) {
        feedback.innerHTML = `<div class="ilo-alert error" role="alert">Please enter your full name and a valid phone number (at least 7 digits).</div>`;
        return;
      }
      if (selectedPaymentOption !== 'unpaid' && !noRefundAcknowledged) {
        feedback.innerHTML = `<div class="ilo-alert error" role="alert">Please confirm that you understand the zero-refund and upgrade-only policy before proceeding with payment.</div>`;
        noRefundAckEl?.focus?.();
        return;
      }
      btn.disabled = true;
      btn.textContent = selectedPaymentOption === 'unpaid' ? 'Confirming Booking...' : 'Checking Payment Requirement...';
      feedback.innerHTML = '';

      const paymentAmountTzs = selectedPaymentOption === 'partial'
        ? halfTotalTzs
        : (selectedPaymentOption === 'full' ? totalTzs : 0);

      const payload = {
        idempotencyKey: activeCheckoutCtx.idempotencyKey,
        hotelSlug: activeCheckoutCtx.hotelSlug,
        roomTypeSlug: activeCheckoutCtx.roomTypeSlug,
        roomId: activeCheckoutCtx.roomId,
        checkInDate: activeCheckoutCtx.checkInDate,
        checkOutDate: activeCheckoutCtx.checkOutDate,
        guestName: guestNameVal,
        guestPhone: guestPhoneVal,
        guestEmail: signedGuest?.email || document.getElementById('iloGuestEmail').value.trim(),
        guestsCount: Number(document.getElementById('iloGuestsCount').value || 1),
        expectedArrivalTime: document.getElementById('iloEta').value.trim(),
        specialRequests: document.getElementById('iloSpecialRequests').value.trim(),
        paymentOption: selectedPaymentOption,
        ...(selectedPaymentOption !== 'unpaid' ? { paymentAmountTzs, noRefundAcknowledged: true } : {}),
        extras: isGuestMode ? {} : {
          companyName: prefill?.companyName || '',
          companyTin: prefill?.companyTin || '',
          vehiclePlate: prefill?.vehiclePlate || '',
        },
      };

      if (!isGuestMode && window.IlongostanPass) {
        if (rememberChecked) {
          window.IlongostanPass.saveGuestPrefill({
            name: payload.guestName,
            phone: payload.guestPhone,
            email: payload.guestEmail,
            defaultGuests: payload.guestsCount,
            defaultEta: payload.expectedArrivalTime || STANDARD_CHECK_IN_TIME,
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

          const ownerEmail = String(signedGuest?.email || b.guestEmail || '').trim().toLowerCase();
          if (!isGuestMode && window.IlongostanPass) {
            if (ownerEmail) {
              window.IlongostanPass.saveAccountHistoryItem?.(ownerEmail, { ...b, ownerEmail });
            }
            if (rememberChecked || signedGuest) {
              window.IlongostanPass.saveDevicePass({ ...b, ownerEmail });
              window.IlongostanPass.appendVaultActivity?.({
                kind: 'book',
                bookingRef: b.bookingRef,
                title: `Reserved Room ${b.roomName} (${b.checkInDate})`,
                detail: `${b.hotelName} · ${formatTzs(b.totalTzs)}`,
              });
              if (data?.emailReceipt?.status === 'sent') {
                window.IlongostanPass.appendVaultActivity?.({
                  kind: 'email',
                  bookingRef: b.bookingRef,
                  title: `Emailed All-in-One PDF (${b.bookingRef})`,
                  detail: `Sent from ILONGOSTAN to ${data.emailReceipt.recipient || ''}`,
                });
              }
            }
          }

          let replacedNote = '';
          let replaceCancelFailed = false;
          const prevRef = activeCheckoutCtx.replaceBookingRef;
          const prevContact = activeCheckoutCtx.replaceBookingContact || payload.guestPhone || payload.guestEmail;
          if (prevRef) {
            try {
              const cancelRes = await fetch(`/api/bookings/${encodeURIComponent(prevRef)}/cancel`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contact: prevContact,
                  reason: `Replaced by ${b.bookingRef}`,
                }),
              });
              if (cancelRes.ok) {
                const cancelPatch = { status: 'cancelled', cancelSource: 'guest_online', cancelledAt: new Date().toISOString() };
                window.IlongostanPass?.updateDevicePass?.(prevRef, cancelPatch);
                if (ownerEmail) {
                  window.IlongostanPass?.saveAccountHistoryItem?.(ownerEmail, { bookingRef: prevRef, ...cancelPatch });
                }
                replacedNote = `<div class="ilo-alert success" style="margin-top:0;margin-bottom:12px;">✓ Previous reservation <strong>${escapeHtml(prevRef)}</strong> was automatically released.</div>`;
              } else {
                replaceCancelFailed = true;
              }
            } catch {
              replaceCancelFailed = true;
            }
            if (replaceCancelFailed) {
              replacedNote = `
                <div class="ilo-alert error" id="iloReplaceWarn" role="alert" style="margin-top:0;margin-bottom:12px;background:rgba(245,158,11,0.16);border-color:rgba(245,158,11,0.5);color:#fde68a;">
                  <div><strong>New room locked (${escapeHtml(b.bookingRef)})</strong>, but automatic release of previous booking <strong>${escapeHtml(prevRef)}</strong> needs confirmation.</div>
                  <button type="button" id="iloRetryReleasePrevBtn" class="btn btn-outline" style="margin-top:8px;padding:7px 14px;font-size:0.76rem;border-color:#fcd34d;color:#fde68a;">Retry Release ${escapeHtml(prevRef)}</button>
                </div>
              `;
            }
          }

          if (!isGuestMode && (rememberChecked || signedGuest)) {
            window.IlongostanGoogleVault?.syncLatestLocalChangesInBackground?.(signedGuest || null, {
              serverBookings: [b],
            });
          }

          if (isGuestMode) {
            const badgeEl = document.getElementById('iloModalBadge');
            const titleEl = document.getElementById('iloModalTitle');
            if (badgeEl) badgeEl.textContent = 'BOOKING CONFIRMED';
            if (titleEl) titleEl.textContent = `${b.hotelName || 'Ilongostan Lodge'} — Room ${b.roomName}`;
            if (window.IlongostanPass?.buildGuestConfirmationHtml) {
              bodyEl.innerHTML = `${replacedNote}${window.IlongostanPass.buildGuestConfirmationHtml(b)}`;
              window.IlongostanPass.wireGuestConfirmationActions?.(bodyEl, b);
              const dlStatusEl = bodyEl.querySelector('[data-guest-pdf-status]');
              Promise.resolve(window.IlongostanPass.downloadBookingPdf?.(b, { auto: true, isGuest: true }))
                .then(dlRes => {
                  if (!dlStatusEl) return;
                  const fname = dlRes?.filename || `Ilongostan-${b.bookingRef}.pdf`;
                  if (dlRes?.ok) {
                    dlStatusEl.innerHTML = `&#10003; Automatic PDF download sent for <strong>${escapeHtml(fname)}</strong>.`;
                  } else {
                    dlStatusEl.textContent = `Tap Download Booking below to save ${fname}.`;
                  }
                })
                .catch(() => {
                  if (dlStatusEl) dlStatusEl.textContent = 'Tap Download Booking below to save your PDF.';
                });
            } else {
              bodyEl.innerHTML = `${replacedNote}<div class="ilo-receipt-ref">${escapeHtml(b.bookingRef)}</div>`;
            }
          } else {
            const passOpts = {
              emailReceipt: data.emailReceipt || null,
              authenticated: true,
              autoPdfSaved: true,
            };
            if (window.IlongostanPass) {
              bodyEl.innerHTML = `${replacedNote}${window.IlongostanPass.buildPassHtml(b, passOpts)}`;
              window.IlongostanPass.wirePassActions(bodyEl, b, passOpts);
              window.IlongostanPass.downloadBookingPdf?.(b, { auto: true });
            } else {
              bodyEl.innerHTML = `${replacedNote}<div class="ilo-receipt-ref">${escapeHtml(b.bookingRef)}</div>`;
            }
          }

          resetModalScroll();

          const retryReleaseBtn = document.getElementById('iloRetryReleasePrevBtn');
          if (retryReleaseBtn && prevRef) {
            retryReleaseBtn.addEventListener('click', async () => {
              retryReleaseBtn.disabled = true;
              retryReleaseBtn.textContent = 'Releasing...';
              try {
                const rr = await fetch(`/api/bookings/${encodeURIComponent(prevRef)}/cancel`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ contact: prevContact, reason: `Replaced by ${b.bookingRef}` }),
                });
                if (!rr.ok) throw new Error('Release failed');
                const retryCancelPatch = { status: 'cancelled', cancelSource: 'guest_online', cancelledAt: new Date().toISOString() };
                window.IlongostanPass?.updateDevicePass?.(prevRef, retryCancelPatch);
                if (ownerEmail) {
                  window.IlongostanPass?.saveAccountHistoryItem?.(ownerEmail, { bookingRef: prevRef, ...retryCancelPatch });
                }
                const warnEl = document.getElementById('iloReplaceWarn');
                if (warnEl) {
                  warnEl.className = 'ilo-alert success';
                  warnEl.style.cssText = 'margin-top:0;margin-bottom:12px;';
                  warnEl.innerHTML = `✓ Previous reservation <strong>${escapeHtml(prevRef)}</strong> was released.`;
                }
                invalidateGuestSession();
                window.dispatchEvent(new CustomEvent('ilongostan:booking-updated', { detail: b }));
              } catch {
                retryReleaseBtn.disabled = false;
                retryReleaseBtn.textContent = `Retry Release ${prevRef} (or cancel in My Stays)`;
              }
            });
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
            <div class="ilo-alert error" role="alert">
              <strong>Room Just Taken!</strong> ${escapeHtml(data?.error || 'That specific room was just reserved.')}
              ${sameTierAlt > 0
                ? `<br>Another room is available in <strong>${escapeHtml(activeCheckoutCtx.roomTypeName)}</strong> — click below to assign it.`
                : otherTierAlt > 0
                  ? `<br>This room category is now sold out for those dates, though other categories remain available.`
                  : `<br>All rooms are sold out for those exact dates. Close this window to adjust your dates.`}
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

        if (res.status === 402 && data?.code === 'PAYMENT_REQUIRED') {
          activeCheckoutCtx.idempotencyKey = genIdempotencyKey();
          const reqAmt = formatTzs(data.requiredAmountTzs || paymentAmountTzs);
          const waNum = String(data.hotelWhatsapp || activeCheckoutCtx.hotelWhatsapp || '').replace(/[^\d]/g, '');
          const phoneStr = data.hotelPhone || activeCheckoutCtx.hotelPhone || '';
          const waText = encodeURIComponent(
            `Hello ${activeCheckoutCtx.hotelName}, I would like to pay ${reqAmt} (${data.paymentOption === 'partial' ? '50% partial' : 'full payment'}) for Room ${activeCheckoutCtx.roomName || activeCheckoutCtx.roomTypeName}, ${activeCheckoutCtx.checkInDate} to ${activeCheckoutCtx.checkOutDate}.`
          );
          feedback.innerHTML = `
            <div class="ilo-policy-warn" role="alert" style="margin-top:12px;">
              <div class="ilo-policy-warn-title">Payment Required Before Confirmation (${escapeHtml(reqAmt)})</div>
              <p>${escapeHtml(data.error || 'Online payment checkout is being activated. Please contact reception to complete payment.')}</p>
              <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
                ${phoneStr ? `<a href="tel:${escapeHtml(phoneStr)}" class="btn btn-primary" style="padding:8px 14px;font-size:0.76rem;">Call Reception (${escapeHtml(phoneStr)})</a>` : ''}
                ${waNum ? `<a href="https://wa.me/${escapeHtml(waNum)}?text=${waText}" target="_blank" rel="noopener" class="btn btn-outline" style="padding:8px 14px;font-size:0.76rem;">WhatsApp Reception</a>` : ''}
              </div>
            </div>
          `;
          btn.disabled = false;
          syncPaymentOptionUi();
          return;
        }

        if (res.status >= 400 && res.status < 500) {
          activeCheckoutCtx.idempotencyKey = genIdempotencyKey();
        }
        feedback.innerHTML = `<div class="ilo-alert error" role="alert">${escapeHtml(data?.error || 'Could not complete reservation.')}</div>`;
        btn.disabled = false;
        syncPaymentOptionUi();
      } catch {
        feedback.innerHTML = `<div class="ilo-alert error" role="alert">Network connection issue. Please retry or call reception at ${escapeHtml(activeCheckoutCtx.hotelPhone)}.</div>`;
        btn.disabled = false;
        btn.textContent = `Retry Confirmation (${formatTzs(totalTzs)})`;
      }
    });
  }

  function openBookingModal(opts) {
    const backdrop = ensureBookingModal();
    const bodyEl = document.getElementById('iloModalBody');
    const titleEl = document.getElementById('iloModalTitle');
    const badgeEl = document.getElementById('iloModalBadge');

    const minCi = todayIso();
    const requestedNights = Math.max(1, Math.min(60, Math.round(Number(opts.nights || 1) || 1)));
    const safeCheckIn = opts.checkInDate && opts.checkInDate >= minCi ? opts.checkInDate : minCi;
    const safeCheckOut = opts.checkOutDate && opts.checkOutDate > safeCheckIn
      ? opts.checkOutDate
      : addDaysIso(safeCheckIn, requestedNights);
    const stayMs = Date.parse(`${safeCheckOut}T12:00:00Z`) - Date.parse(`${safeCheckIn}T12:00:00Z`);
    const safeNights = Number.isFinite(stayMs) ? Math.max(1, Math.min(60, Math.round(stayMs / 86_400_000))) : requestedNights;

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
      checkInDate: safeCheckIn,
      checkOutDate: safeCheckOut,
      nights: safeNights,
      pricePerNightTzs: Number(opts.pricePerNightTzs || 0),
      replaceBookingRef: opts.replaceBookingRef || '',
      replaceBookingContact: opts.replaceBookingContact || '',
      idempotencyKey: genIdempotencyKey(),
    };

    badgeEl.textContent = `${activeCheckoutCtx.hotelName.toUpperCase()} • ${activeCheckoutCtx.replaceBookingRef ? 'STAY MODIFICATION' : 'INSTANT RESERVATION'}`;
    titleEl.textContent = activeCheckoutCtx.roomName
      ? `${activeCheckoutCtx.roomTypeName} — Room ${activeCheckoutCtx.roomName}`
      : activeCheckoutCtx.roomTypeName;

    const bypassGate = Boolean(opts.skipAccountGate || activeCheckoutCtx.replaceBookingRef);
    if (bypassGate) {
      renderBookingDetailsStep(opts, lastSessionData?.authenticated ? lastSessionData : null);
      showModalBackdrop(backdrop);
      return;
    }

    if (lastSessionData !== null) {
      if (lastSessionData?.authenticated && lastSessionData?.guest) {
        renderBookingDetailsStep(opts, lastSessionData);
      } else {
        renderBookingAccountGateStep(opts);
      }
      showModalBackdrop(backdrop);
      return;
    }

    // Session not yet loaded — check once cleanly before choosing Step 1 vs Step 2 (with watchdog)
    clearModalLoadWatchdog();
    const seq = ++modalRenderSeq;
    const reqCtx = activeCheckoutCtx;
    bodyEl.innerHTML = `
      <div class="home-rooms-loading" style="display:flex;flex-direction:column;align-items:center;gap:14px;padding:28px 12px;">
        <div>Preparing your reservation...</div>
        <button type="button" class="btn btn-outline" id="iloLoadingCancelBtn" style="padding:8px 18px;font-size:0.78rem;">Cancel</button>
      </div>
    `;
    document.getElementById('iloLoadingCancelBtn')?.addEventListener('click', closeBookingModal);
    showModalBackdrop(backdrop);

    modalLoadWatchdog = setTimeout(() => {
      modalLoadWatchdog = null;
      if (modalRenderSeq !== seq || activeCheckoutCtx !== reqCtx) return;
      renderBookingAccountGateStep(opts);
    }, 6500);

    getGuestSession().then(data => {
      clearModalLoadWatchdog();
      if (modalRenderSeq !== seq || activeCheckoutCtx !== reqCtx) return;
      if (data?.authenticated && data?.guest) {
        renderBookingDetailsStep(opts, data);
      } else {
        renderBookingAccountGateStep(opts);
      }
    }).catch(() => {
      clearModalLoadWatchdog();
      if (modalRenderSeq !== seq || activeCheckoutCtx !== reqCtx) return;
      renderBookingAccountGateStep(opts);
    });
  }

  window.IlongostanBooking = {
    ensureBookingModal,
    showModalBackdrop,
    resetModalScroll,
    openBookingModal,
    closeBookingModal,
    openSavedPassModal,
    openTaxiCardModal,
    openTierGalleryModal,
    getGuestSession,
    invalidateGuestSession,
    fetchAvailabilityCached,
    fetchHotelsCached,
    clearAvailabilityCache,
    initNavbarGuestPill,
    formatTzs,
    todayIso,
    getHotelBusinessDayInfo,
    getBookingLateNightInfo,
    syncServerClockFromApi,
    msUntilNextCutoffEat,
    registerCutoffRescheduler,
    formatShortStayDate,
    formatFullStayDate,
    buildCalendarMonthGrid,
    attachDateRangePicker,
    STANDARD_CHECK_IN_TIME,
    STANDARD_CHECK_OUT_TIME,
    BUSINESS_DAY_CUTOFF_HOUR_EAT,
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

    function isActiveOrUpcoming(b) {
      if (!b) return false;
      if (window.IlongostanLifecycle?.computeBookingLifecycle) {
        const g = window.IlongostanLifecycle.computeBookingLifecycle(b).group;
        return g === 'upcoming' || g === 'in_house';
      }
      return b.status !== 'cancelled';
    }

    function applyAnonymousPill() {
      link.dataset.authenticated = '0';
      closePopover();
      menuEl.innerHTML = '';
      const passes = window.IlongostanPass?.getDevicePasses?.() || [];
      const activePassCount = passes.filter(isActiveOrUpcoming).length;
      if (activePassCount > 0) {
        link.classList.add('nav-guest-pill');
        link.innerHTML = `My Pass <span class="nav-pass-count">${activePassCount}</span>`;
      } else {
        link.classList.remove('nav-guest-pill');
        link.textContent = 'My Bookings';
      }
    }

    const cachedPill = !forceSessionRefresh ? readNavPillCache() : null;
    if (cachedPill && cachedPill.firstName) {
      link.dataset.authenticated = '1';
      link.classList.add('nav-guest-pill');
      link.innerHTML = `<span class="nav-guest-avatar">${escapeHtml(cachedPill.initial || 'G')}</span><span>${escapeHtml(cachedPill.firstName)}</span>${cachedPill.activeCount > 0 ? `<span class="nav-pass-count">${cachedPill.activeCount}</span>` : ''} <span style="font-size:0.62rem;opacity:0.8;">▾</span>`;
    } else {
      applyAnonymousPill();
    }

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
        const cleanEmail = String(data.guest.email || '').trim().toLowerCase();
        const devicePasses = (window.IlongostanPass?.getDevicePasses?.() || []).filter(p => {
          if (!cleanEmail) return true;
          const owner = String(p?.ownerEmail || p?.guestEmail || '').trim().toLowerCase();
          return Boolean(owner && owner === cleanEmail);
        });
        const serverActive = (data.bookings || []).filter(isActiveOrUpcoming);
        const deviceActive = devicePasses.filter(isActiveOrUpcoming);
        const activeByRef = new Map();
        for (const item of [...serverActive, ...deviceActive]) {
          if (item?.bookingRef) activeByRef.set(String(item.bookingRef).toUpperCase(), item);
        }
        const activeCount = activeByRef.size;

        link.classList.add('nav-guest-pill');
        link.innerHTML = `<span class="nav-guest-avatar">${escapeHtml(initial)}</span><span>${escapeHtml(firstName)}</span>${activeCount > 0 ? `<span class="nav-pass-count">${activeCount}</span>` : ''} <span style="font-size:0.62rem;opacity:0.8;">▾</span>`;
        writeNavPillCache({ initial, firstName, activeCount });

        const upcoming = Array.from(activeByRef.values())
          .sort((a, b) => String(a.checkInDate || '').localeCompare(String(b.checkInDate || '')));
        const nextStay = upcoming.find(b => b.status === 'checked_in') || upcoming[0] || null;
        const svgIco = d => `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="color:var(--gold);flex-shrink:0;" aria-hidden="true">${d}</svg>`;

        menuEl.innerHTML = `
          <div class="nav-pop-head" style="display:flex;align-items:center;gap:10px;">
            <span class="nav-guest-avatar" style="width:32px;height:32px;font-size:0.86rem;flex-shrink:0;">${escapeHtml(initial)}</span>
            <div style="min-width:0;">
              <div style="font-weight:700;color:var(--white);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(bestName)}</div>
              <div style="font-size:0.74rem;color:var(--white-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(data.guest.email || data.guest.phone || '')}</div>
            </div>
          </div>
          ${nextStay ? `
            <div class="nav-pop-next">
              <div class="ilo-meta-k">NEXT STAY</div>
              <div style="font-size:0.82rem;font-weight:600;color:var(--white);">${escapeHtml(nextStay.hotelName)} &middot; Room ${escapeHtml(nextStay.roomName)}</div>
              <div style="font-size:0.74rem;color:var(--white-muted);margin-top:2px;">${escapeHtml(nextStay.checkInDate)} &rarr; ${escapeHtml(nextStay.checkOutDate)}</div>
              <button type="button" class="btn btn-primary" id="navPopQuickPass" style="padding:6px 10px;font-size:0.72rem;width:100%;justify-content:center;margin-top:8px;">Open QR Pass</button>
            </div>
          ` : ''}
          <div class="nav-pop-links">
            <a href="/portal#overview">${svgIco('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 10v10h14V10"/>')}<span>Account Overview</span></a>
            <a href="/portal#stays">${svgIco('<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>')}<span>My Stays &amp; Express Check-In</span></a>
            <a href="/portal#passes">${svgIco('<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h7v7h-7z"/>')}<span>QR Passes &amp; Folios</span></a>
            <a href="/portal#preferences">${svgIco('<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 12 0v1"/>')}<span>Profile &amp; Preferences</span></a>
            <a href="/portal#book">${svgIco('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>')}<span>Quick Book &amp; Saved Lodges</span></a>
          </div>
          <div class="nav-pop-foot">
            <button type="button" id="navPopLogoutBtn" style="display:flex;align-items:center;gap:8px;">${svgIco('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>')}<span>Sign Out</span></button>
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
        writeNavPillCache(null);
        applyAnonymousPill();
      }
    } catch {
      writeNavPillCache(null);
      applyAnonymousPill();
    }
  }

  /* ========================================
     HOMEPAGE INSTANT AVAILABILITY CONSOLE & LIVE ROOMS EXPLORER
     ======================================== */
  async function initHomeAvailability() {
    const quickBookSection = document.getElementById('quick-book');
    const heroBookNowBtn = document.getElementById('heroBookNowBtn');
    const homeBookCloseBtn = document.getElementById('homeBookCloseBtn');
    const searchForm = document.getElementById('homeAvailabilityForm');
    const checkInEl = document.getElementById('homeCheckIn');
    const checkOutEl = document.getElementById('homeCheckOut');
    const branchSel = document.getElementById('homeBranchSelect');
    const guestsSel = document.getElementById('homeGuests');
    const roomsListEl = document.getElementById('homeLiveRooms');
    const roomsTitleEl = document.getElementById('homeRoomsTitle');
    const roomsKickerEl = document.getElementById('homeRoomsKicker');
    const fullBranchLinkEl = document.getElementById('homeFullBranchLink');
    const nightsLabelEl = document.getElementById('homeNightsLabel');
    const guestsLabelEl = document.getElementById('homeGuestsLabel');
    const guestsMinusBtn = document.getElementById('homeGuestsMinus');
    const guestsPlusBtn = document.getElementById('homeGuestsPlus');
    const allBranchesGridEl = document.getElementById('homeAllBranchesGrid');
    const prefill = window.IlongostanPass?.getGuestPrefill?.();

    const selectedBranchMeta = {
      dodoma: 'Ilongostan Lodge Dodoma',
      mbeya: 'Ilongostan Lodge Mbeya',
      dar: 'Ilongostan Lodge Dar es Salaam',
    };

    if (branchSel && prefill?.preferredBranch && branchSel.querySelector(`option[value="${prefill.preferredBranch}"]`)) {
      branchSel.value = prefill.preferredBranch;
    }

    let homeRoomsLoadedOnce = false;
    const isQuickBookOpen = () => Boolean(
      quickBookSection && !quickBookSection.hidden && !quickBookSection.classList.contains('is-collapsed')
    );

    let guestsCount = Math.max(1, Math.min(4, Math.round(Number(prefill?.defaultGuests || guestsSel?.value || 2) || 2)));
    const syncGuestsUI = () => {
      if (guestsSel && guestsSel.querySelector(`option[value="${guestsCount}"]`)) {
        guestsSel.value = String(guestsCount);
      }
      if (guestsLabelEl) {
        guestsLabelEl.textContent = `1 Room, ${guestsCount} Guest${guestsCount > 1 ? 's' : ''}`;
      }
    };
    syncGuestsUI();

    if (guestsMinusBtn) {
      guestsMinusBtn.addEventListener('click', () => {
        guestsCount = Math.max(1, guestsCount - 1);
        syncGuestsUI();
      });
    }
    if (guestsPlusBtn) {
      guestsPlusBtn.addEventListener('click', () => {
        guestsCount = Math.min(4, guestsCount + 1);
        syncGuestsUI();
      });
    }
    if (guestsSel) {
      guestsSel.addEventListener('change', () => {
        guestsCount = Math.max(1, Math.min(4, Math.round(Number(guestsSel.value || 2) || 2)));
        syncGuestsUI();
      });
    }

    let homeDatePicker = { sync() {} };

    const syncNightsUI = () => {
      if (!checkInEl || !checkOutEl) return;
      const ms = Date.parse(`${checkOutEl.value}T12:00:00Z`) - Date.parse(`${checkInEl.value}T12:00:00Z`);
      const n = Number.isFinite(ms) ? Math.max(1, Math.round(ms / 86_400_000)) : 1;
      if (nightsLabelEl) nightsLabelEl.textContent = `${n} Night${n > 1 ? 's' : ''}`;
    };

    const applyHomeRolloverIfNeeded = () => {
      if (!checkInEl || !checkOutEl) return false;
      const activeSlug = branchSel?.value || 'dodoma';
      const minNow = minCheckInForBranch(activeSlug);
      const maxNow = addDaysIso(minNow, 540);
      const prevMin = checkInEl.min || '';
      const prevCi = checkInEl.value || '';
      const prevCo = checkOutEl.value || '';
      const rawSpan = prevCi && prevCo ? Math.round((Date.parse(`${prevCo}T12:00:00Z`) - Date.parse(`${prevCi}T12:00:00Z`)) / 86_400_000) : 1;
      const preservedNights = Number.isFinite(rawSpan) && rawSpan >= 1 && rawSpan <= 60 ? rawSpan : 1;

      checkInEl.min = minNow;
      checkInEl.max = maxNow;

      let changed = false;
      if (!checkInEl.value || checkInEl.value < minNow || (prevMin && prevMin !== minNow && checkInEl.value === prevMin)) {
        checkInEl.value = minNow;
        changed = true;
      } else if (checkInEl.value > maxNow) {
        checkInEl.value = maxNow;
        changed = true;
      }

      checkOutEl.min = addDaysIso(checkInEl.value, 1);
      checkOutEl.max = addDaysIso(checkInEl.value, 60);
      if (changed || !checkOutEl.value || checkOutEl.value <= checkInEl.value) {
        checkOutEl.value = addDaysIso(checkInEl.value, preservedNights);
        changed = true;
      }
      if (changed) syncNightsUI();
      homeDatePicker.sync();
      return changed;
    };

    if (checkInEl && checkOutEl) {
      applyHomeRolloverIfNeeded();
      syncNightsUI();

      const handleHomeCheckInEdit = () => {
        const minNow = minCheckInForBranch(branchSel?.value || 'dodoma');
        const maxNow = addDaysIso(minNow, 540);
        checkInEl.min = minNow;
        checkInEl.max = maxNow;
        if (!checkInEl.value || checkInEl.value < minNow) checkInEl.value = minNow;
        if (checkInEl.value > maxNow) checkInEl.value = maxNow;
        checkOutEl.min = addDaysIso(checkInEl.value, 1);
        checkOutEl.max = addDaysIso(checkInEl.value, 60);
        if (checkOutEl.value <= checkInEl.value) {
          checkOutEl.value = addDaysIso(checkInEl.value, 1);
        }
        syncNightsUI();
        homeDatePicker.sync();
      };

      checkInEl.addEventListener('input', handleHomeCheckInEdit);
      checkInEl.addEventListener('change', () => {
        handleHomeCheckInEdit();
        loadHomepageRooms();
      });
      checkOutEl.addEventListener('change', () => {
        if (checkOutEl.value <= checkInEl.value) {
          checkOutEl.value = addDaysIso(checkInEl.value, 1);
        }
        syncNightsUI();
        homeDatePicker.sync();
        loadHomepageRooms();
      });

      homeDatePicker = attachDateRangePicker({
        checkInEl,
        checkOutEl,
        nightsBadgeEl: nightsLabelEl,
        variant: 'home',
        onRangeApplied: () => {
          syncNightsUI();
          setActiveConsoleTab('availability');
          loadHomepageRooms();
        },
      });
    }

    const setSelectedBranch = (slug, shouldLoad = true) => {
      if (!slug) return;
      if (branchSel && branchSel.querySelector(`option[value="${slug}"]`)) {
        branchSel.value = slug;
      }
      document.querySelectorAll('[data-home-branch]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.homeBranch === slug);
      });
      if (shouldLoad) loadHomepageRooms();
    };

    const setActiveConsoleTab = tabName => {
      const availPanel = document.getElementById('homeTabAvailability');
      const branchesPanel = document.getElementById('homeTabBranches');
      const roomsWrap = document.getElementById('homeLiveRoomsWrap');
      document.querySelectorAll('[data-home-tab]').forEach(btn => {
        const active = btn.dataset.homeTab === tabName;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      if (availPanel) availPanel.style.display = tabName === 'availability' ? '' : 'none';
      if (branchesPanel) branchesPanel.style.display = tabName === 'branches' ? '' : 'none';
      if (roomsWrap) roomsWrap.style.display = tabName === 'availability' ? '' : 'none';
    };

    document.querySelectorAll('[data-home-tab]').forEach(btn => {
      btn.addEventListener('click', () => setActiveConsoleTab(btn.dataset.homeTab));
    });

    document.querySelectorAll('[data-home-branch]').forEach(btn => {
      btn.addEventListener('click', () => setSelectedBranch(btn.dataset.homeBranch, true));
    });

    if (branchSel) {
      setSelectedBranch(branchSel.value || 'dodoma', false);
      branchSel.addEventListener('change', () => setSelectedBranch(branchSel.value || 'dodoma', true));
    }

    document.querySelectorAll('[data-home-nights]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!checkInEl || !checkOutEl) return;
        const n = Math.max(1, Number(btn.dataset.homeNights || 1) || 1);
        const minNow = todayIso();
        if (!checkInEl.value || checkInEl.value < minNow) checkInEl.value = minNow;
        checkOutEl.min = addDaysIso(checkInEl.value, 1);
        checkOutEl.value = addDaysIso(checkInEl.value, n);
        syncNightsUI();
        homeDatePicker.sync();
        loadHomepageRooms();
      });
    });

    const homeCarouselIdx = {};
    const homeSelectedRoom = {};
    let latestHomeData = null;

    function renderHomepageRooms(data) {
      if (!roomsListEl || !data || !Array.isArray(data.tiers)) return;
      latestHomeData = data;
      const slug = data.hotel?.slug || branchSel?.value || 'dodoma';
      recordBranchControlMeta(slug, data);
      if (checkInEl && checkOutEl && data.checkInDate && data.checkOutDate) {
        const minNow = minCheckInForBranch(slug);
        checkInEl.min = minNow;
        checkInEl.max = addDaysIso(minNow, 540);
        if (!checkInEl.value || checkInEl.value < data.checkInDate || checkInEl.value < minNow) {
          checkInEl.value = data.checkInDate;
          checkOutEl.min = addDaysIso(data.checkInDate, 1);
          checkOutEl.max = addDaysIso(data.checkInDate, 60);
          checkOutEl.value = data.checkOutDate;
          syncNightsUI();
          homeDatePicker.sync();
        }
      }
      if (roomsKickerEl) {
        const suffix = data.futureMode ? ' · ADVANCE BOOKING OPEN' : '';
        roomsKickerEl.textContent = `SELECTED DATES · ${data.checkInDate} → ${data.checkOutDate} · ${data.nights} NIGHT${data.nights > 1 ? 'S' : ''}${suffix}`;
      }
      if (roomsTitleEl) {
        roomsTitleEl.textContent = `Room Selection — ${data.hotel?.name || selectedBranchMeta[slug] || 'Ilongostan Lodge'}`;
      }
      if (fullBranchLinkEl) {
        fullBranchLinkEl.href = `/${slug}?checkIn=${encodeURIComponent(data.checkInDate)}&checkOut=${encodeURIComponent(data.checkOutDate)}&guests=${encodeURIComponent(guestsCount)}#live-availability`;
      }

      if (!Array.isArray(data.tiers) || !data.tiers.length) {
        roomsListEl.innerHTML = `<div class="home-rooms-loading">No room tiers found for this branch right now.</div>`;
        return;
      }

      roomsListEl.innerHTML = data.tiers.map(tier => {
        const photos = Array.isArray(tier.photos) && tier.photos.length ? tier.photos : [data.hotel.heroImage];
        const photoIdx = ((homeCarouselIdx[`${slug}:${tier.slug}`] || 0) % photos.length + photos.length) % photos.length;
        const availRooms = Array.isArray(tier.availableRooms) ? tier.availableRooms : [];
        const avail = availRooms.length > 0;
        const chosenId = homeSelectedRoom[`${slug}:${tier.slug}`] || (availRooms[0]?.id || '');
        const chosenRoom = availRooms.find(r => r.id === chosenId) || availRooms[0] || null;
        const nightlyRate = chosenRoom?.priceTzs || tier.priceTzs;
        const totalRate = nightlyRate * data.nights;
        const floors = [...new Set((tier.rooms || []).map(r => shortFloorLabel(r.floor)).filter(Boolean))].join(' / ') || 'Main';
        const highlights = (tier.features || []).slice(0, 2).map(f => `${f.icon || '✨'} ${f.label}`).join(' · ');

        const countClass = !avail ? 'soldout' : '';
        const countLabel = avail ? 'Available' : 'Sold Out';

        const roomOptions = availRooms.map(r => {
          const fl = shortFloorLabel(r.floor);
          return `<option value="${escapeHtml(r.id)}" ${chosenRoom && chosenRoom.id === r.id ? 'selected' : ''}>Room ${escapeHtml(r.name)}${fl ? ` · ${escapeHtml(fl)}` : ''} (${formatTzs(r.priceTzs)}/night)</option>`;
        }).join('');

        return `
          <article class="home-room-row" data-home-tier-row="${escapeHtml(tier.slug)}">
            <div class="home-room-media">
              <img src="${escapeHtml(toThumbHd(photos[photoIdx]))}" width="400" height="250" alt="${escapeHtml(tier.name)}" loading="lazy" decoding="async" data-home-img="${escapeHtml(tier.slug)}" />
              <span class="avail-tier-badge">${escapeHtml(tier.categoryLabel || 'SUITE')}</span>
              <span class="avail-tier-count ${countClass}">${countLabel}</span>
              ${photos.length > 1 ? `
                <button type="button" class="home-room-arrow prev" data-home-prev="${escapeHtml(tier.slug)}" aria-label="Previous photo">&lsaquo;</button>
                <button type="button" class="home-room-arrow next" data-home-next="${escapeHtml(tier.slug)}" aria-label="Next photo">&rsaquo;</button>
                <span class="home-room-photo-count" data-home-pcount="${escapeHtml(tier.slug)}">${photoIdx + 1} / ${photos.length}</span>
              ` : ''}
              <span class="home-room-cat-pill">${escapeHtml(tier.name)}</span>
            </div>
            <div class="home-room-body">
              <div>
                <div class="home-room-top">
                  <h3>${escapeHtml(tier.name)}</h3>
                  <div class="home-room-specs">
                    <span class="tier-feat-pill">👤 Up to ${tier.maxGuests || 2} Guests</span>
                    <span class="tier-feat-pill">🏢 ${escapeHtml(floors)}</span>
                    ${highlights ? `<span class="tier-feat-pill">${escapeHtml(highlights)}</span>` : ''}
                  </div>
                </div>
                <p class="home-room-desc">
                  ${escapeHtml(tier.description || '')}
                  <button type="button" class="home-room-more-btn" data-home-inspect="${escapeHtml(tier.slug)}">More Info &#8599;</button>
                </p>
              </div>
              <div class="home-room-bottom">
                <div class="home-room-select-wrap">
                  <div class="home-room-rate-title">Direct Nightly Rate &bull; Tax Inclusive</div>
                  ${avail
                    ? `<select class="home-room-picker" aria-label="Select room for ${escapeHtml(tier.name)}" data-home-room-select="${escapeHtml(tier.slug)}">${roomOptions}</select>`
                    : `<span style="font-size:0.78rem;color:#fda4af;">Sold out for ${escapeHtml(data.checkInDate)} &rarr; ${escapeHtml(data.checkOutDate)}</span>`}
                </div>
                <div class="home-room-price-cta">
                  <div class="home-room-price-block">
                    <div class="home-room-total" data-home-total="${escapeHtml(tier.slug)}">${formatTzs(totalRate)}</div>
                    <div class="home-room-subrate" data-home-subrate="${escapeHtml(tier.slug)}">Rate for ${data.nights} Night${data.nights > 1 ? 's' : ''} (${formatTzs(nightlyRate)}/night) &bull; Pay at Reception</div>
                  </div>
                  <button type="button" class="btn btn-primary home-room-book-btn" data-home-book="${escapeHtml(tier.slug)}" ${!avail ? 'disabled style="opacity:0.45;cursor:not-allowed;"' : ''}>
                    ${avail ? 'Book' : 'Sold Out'}
                  </button>
                </div>
              </div>
            </div>
          </article>
        `;
      }).join('');

      roomsListEl.querySelectorAll('[data-home-prev], [data-home-next]').forEach(btn => {
        btn.addEventListener('click', () => {
          const isPrev = btn.hasAttribute('data-home-prev');
          const tSlug = btn.getAttribute(isPrev ? 'data-home-prev' : 'data-home-next');
          const tier = data.tiers.find(t => t.slug === tSlug);
          if (!tier) return;
          const photos = Array.isArray(tier.photos) && tier.photos.length ? tier.photos : [data.hotel.heroImage];
          const key = `${slug}:${tSlug}`;
          const nextIdx = (((homeCarouselIdx[key] || 0) + (isPrev ? -1 : 1)) % photos.length + photos.length) % photos.length;
          homeCarouselIdx[key] = nextIdx;
          const img = roomsListEl.querySelector(`[data-home-img="${CSS.escape(tSlug)}"]`);
          const cnt = roomsListEl.querySelector(`[data-home-pcount="${CSS.escape(tSlug)}"]`);
          if (img) {
            img.src = toThumbHd(photos[nextIdx]);
            img.removeAttribute('srcset');
          }
          if (cnt) cnt.textContent = `${nextIdx + 1} / ${photos.length}`;
        });
      });

      roomsListEl.querySelectorAll('[data-home-room-select]').forEach(sel => {
        sel.addEventListener('change', () => {
          const tSlug = sel.dataset.homeRoomSelect;
          const tier = data.tiers.find(t => t.slug === tSlug);
          if (!tier) return;
          homeSelectedRoom[`${slug}:${tSlug}`] = sel.value;
          const room = (tier.availableRooms || []).find(r => r.id === sel.value) || tier.availableRooms?.[0];
          const rate = room?.priceTzs || tier.priceTzs;
          const totEl = roomsListEl.querySelector(`[data-home-total="${CSS.escape(tSlug)}"]`);
          const subEl = roomsListEl.querySelector(`[data-home-subrate="${CSS.escape(tSlug)}"]`);
          if (totEl) totEl.textContent = formatTzs(rate * data.nights);
          if (subEl) subEl.textContent = `Rate for ${data.nights} Night${data.nights > 1 ? 's' : ''} (${formatTzs(rate)}/night) · Pay at Reception`;
        });
      });

      roomsListEl.querySelectorAll('[data-home-inspect]').forEach(btn => {
        btn.addEventListener('click', () => {
          const tier = data.tiers.find(t => t.slug === btn.dataset.homeInspect);
          if (tier) openTierGalleryModal(tier, data.hotel, { ...data, guestsCount });
        });
      });

      roomsListEl.querySelectorAll('[data-home-book]').forEach(btn => {
        btn.addEventListener('click', () => {
          const tSlug = btn.dataset.homeBook;
          const tier = data.tiers.find(t => t.slug === tSlug);
          if (!tier || !tier.availableRooms?.length) return;
          const pickedId = homeSelectedRoom[`${slug}:${tSlug}`] || tier.availableRooms[0].id;
          const room = tier.availableRooms.find(r => r.id === pickedId) || tier.availableRooms[0];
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
        });
      });
    }

    let loadSeq = 0;
    async function loadHomepageRooms(forceFresh = false) {
      if (!roomsListEl) return;
      const seq = ++loadSeq;
      const slug = branchSel?.value || 'dodoma';
      applyHomeRolloverIfNeeded();
      const minNow = todayIso();
      const ci = checkInEl?.value || minNow;
      if (checkOutEl && (!checkOutEl.value || checkOutEl.value <= ci)) checkOutEl.value = addDaysIso(ci, 1);
      const co = checkOutEl?.value || addDaysIso(ci, 1);
      syncNightsUI();
      const stayMs = Date.parse(`${co}T12:00:00Z`) - Date.parse(`${ci}T12:00:00Z`);
      const nights = Number.isFinite(stayMs) ? Math.round(stayMs / 86_400_000) : 0;
      if (!nights || nights < 1 || nights > 60) {
        roomsListEl.classList.remove('is-refreshing');
        roomsListEl.innerHTML = `<div class="ilo-alert error" role="alert">Online reservations support 1 to 60 nights. For stays longer than 60 nights, please select up to 60 nights or call 24/7 reception directly.</div>`;
        return;
      }
      const cacheKey = `avail:${slug}:${ci}:${co}`;
      const cached = !forceFresh ? readCachedJson(cacheKey, 30_000) : null;
      if (cached?.data && Array.isArray(cached.data.tiers)) {
        renderHomepageRooms(cached.data);
        if ((Date.now() - cached.ts) < 12_000) return;
      } else if (roomsListEl.querySelector('.home-room-row')) {
        roomsListEl.classList.add('is-refreshing');
      } else {
        roomsListEl.innerHTML = `<div class="home-rooms-loading">Checking room availability for ${escapeHtml(selectedBranchMeta[slug] || slug)}...</div>`;
      }
      try {
        const data = await fetchAvailabilityCached(slug, ci, co, { force: forceFresh || Boolean(cached) });
        if (seq !== loadSeq) return;
        roomsListEl.classList.remove('is-refreshing');
        if (data.businessDayInfo) {
          syncServerClockFromApi(data.businessDayInfo);
        }
        recordBranchControlMeta(slug, data);
        renderHomepageRooms(data);
        applyHomeRolloverIfNeeded();
      } catch (err) {
        if (seq !== loadSeq) return;
        roomsListEl.classList.remove('is-refreshing');
        if (!cached?.data) {
          roomsListEl.innerHTML = `<div class="ilo-alert error">${escapeHtml(err.message)}</div>`;
        }
      }
    }

    const loadHotelsForHome = async () => {
      if (!allBranchesGridEl && !document.querySelector('[data-live-branch-price]')) return;
      try {
        const data = await fetchHotelsCached();
        if (!data?.ok || !Array.isArray(data.hotels)) return;
        if (data.businessDayInfo) {
          syncServerClockFromApi(data.businessDayInfo);
        }
        for (const h of data.hotels) {
          recordBranchControlMeta(h.slug, h);
          const priceEl = document.querySelector(`[data-live-branch-price="${h.slug}"]`);
          if (priceEl) {
            priceEl.textContent = `From ${formatTzs(h.minPriceTzs)} / night`;
          }
        }
        applyHomeRolloverIfNeeded();
        if (allBranchesGridEl) {
          allBranchesGridEl.innerHTML = data.hotels.map(h => `
            <div class="home-branch-mini-card">
              <img src="${escapeHtml(toThumbHd(h.heroImage))}" width="400" height="250" decoding="async" alt="${escapeHtml(h.name)}" loading="lazy" />
              <div class="home-branch-mini-body">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                  <strong style="font-family:var(--font-heading);font-size:1.05rem;">${escapeHtml(h.city)}</strong>
                </div>
                <div style="font-size:0.78rem;color:var(--white-muted);">${escapeHtml(h.address)}</div>
                <div style="font-family:var(--font-brand);color:var(--gold-light);font-size:0.86rem;font-weight:700;margin-top:auto;">From ${formatTzs(h.minPriceTzs)} / night</div>
                <div class="home-branch-mini-actions">
                  <button type="button" class="btn btn-primary" data-pick-home-branch="${escapeHtml(h.slug)}">See Rooms &rarr;</button>
                  <a href="/${escapeHtml(h.slug)}" class="btn btn-outline">Tour</a>
                </div>
              </div>
            </div>
          `).join('');
          allBranchesGridEl.querySelectorAll('[data-pick-home-branch]').forEach(btn => {
            btn.addEventListener('click', () => {
              setSelectedBranch(btn.dataset.pickHomeBranch, true);
              setActiveConsoleTab('availability');
            });
          });
        }
      } catch {}
    };

    let hotelsLoadedOnce = false;
    const ensureHomeDataLoaded = () => {
      if (!homeRoomsLoadedOnce) {
        homeRoomsLoadedOnce = true;
        if (roomsListEl) loadHomepageRooms();
      }
      if (!hotelsLoadedOnce) {
        hotelsLoadedOnce = true;
        loadHotelsForHome();
      }
    };

    const openQuickBook = ({ scroll = true } = {}) => {
      if (quickBookSection) {
        quickBookSection.hidden = false;
        quickBookSection.classList.remove('is-collapsed');
        quickBookSection.classList.add('is-open');
      }
      if (heroBookNowBtn) heroBookNowBtn.setAttribute('aria-expanded', 'true');
      ensureHomeDataLoaded();
      if (scroll && quickBookSection) {
        const scrollToConsole = () => {
          const top = Math.max(0, quickBookSection.offsetTop - 76);
          const canSmooth = document.visibilityState !== 'hidden' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
          window.scrollTo({ top, behavior: canSmooth ? 'smooth' : 'instant' });
        };
        if (document.visibilityState === 'hidden') {
          scrollToConsole();
        } else {
          requestAnimationFrame(scrollToConsole);
        }
      }
    };

    const closeQuickBook = () => {
      if (!quickBookSection) return;
      quickBookSection.classList.remove('is-open');
      quickBookSection.classList.add('is-collapsed');
      quickBookSection.hidden = true;
      if (heroBookNowBtn) {
        heroBookNowBtn.setAttribute('aria-expanded', 'false');
        heroBookNowBtn.focus?.();
      }
    };

    if (heroBookNowBtn) {
      heroBookNowBtn.addEventListener('click', () => openQuickBook({ scroll: true }));
    }
    if (homeBookCloseBtn) {
      homeBookCloseBtn.addEventListener('click', closeQuickBook);
    }
    document.querySelectorAll('a[href="#quick-book"], a[href="/#quick-book"]').forEach(linkEl => {
      linkEl.addEventListener('click', e => {
        if (!quickBookSection) return;
        e.preventDefault();
        openQuickBook({ scroll: true });
      });
    });
    window.addEventListener('hashchange', () => {
      if (window.location.hash === '#quick-book') openQuickBook({ scroll: true });
    });

    if (searchForm) {
      searchForm.addEventListener('submit', e => {
        e.preventDefault();
        setActiveConsoleTab('availability');
        loadHomepageRooms();
        document.getElementById('homeLiveRoomsWrap')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }

    if (roomsListEl) {
      window.addEventListener('ilongostan:booking-updated', () => {
        if (!quickBookSection || isQuickBookOpen()) loadHomepageRooms();
      });
      let homeCutoffTimer = null;
      const scheduleHomeCutoffTimer = () => {
        if (homeCutoffTimer) clearTimeout(homeCutoffTimer);
        homeCutoffTimer = setTimeout(() => {
          if (applyHomeRolloverIfNeeded() && (!quickBookSection || isQuickBookOpen())) {
            loadHomepageRooms();
          }
          scheduleHomeCutoffTimer();
        }, msUntilNextCutoffEat());
        if (typeof homeCutoffTimer?.unref === 'function') homeCutoffTimer.unref();
      };
      registerCutoffRescheduler(scheduleHomeCutoffTimer);
      scheduleHomeCutoffTimer();
      const checkHomeRolloverNow = () => {
        if (applyHomeRolloverIfNeeded() && (!quickBookSection || isQuickBookOpen())) {
          loadHomepageRooms();
        }
      };
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkHomeRolloverNow();
      });
      window.addEventListener('focus', checkHomeRolloverNow);
      window.addEventListener('pageshow', checkHomeRolloverNow);
      const homeGuardInterval = setInterval(checkHomeRolloverNow, 30_000);
      if (typeof homeGuardInterval?.unref === 'function') homeGuardInterval.unref();
    }

    if (!quickBookSection || window.location.hash === '#quick-book' || isQuickBookOpen()) {
      openQuickBook({ scroll: window.location.hash === '#quick-book' });
    } else if (document.querySelector('[data-live-branch-price]')) {
      hotelsLoadedOnce = true;
      loadHotelsForHome();
    }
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
          <span style="color:${minAvailTier ? '#6ee7b7' : '#fda4af'};font-weight:700;">${minAvailTier ? 'Rooms Available' : 'Sold Out'}</span>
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
            <span style="padding:3px 9px;border-radius:999px;font-size:0.72rem;font-weight:700;background:${avail ? 'rgba(16,185,129,0.16)' : 'rgba(244,63,94,0.18)'};color:${avail ? '#6ee7b7' : '#fda4af'};">
              ${avail ? 'Available' : 'Sold Out'}
            </span>
          </td>
          <td>
            <button type="button" class="btn ${avail ? 'btn-primary' : 'btn-outline'}" data-compare-book="${escapeHtml(tier.slug)}" ${!avail ? 'disabled style="opacity:0.45;"' : ''} style="padding:7px 14px;font-size:0.74rem;white-space:nowrap;">
              ${avail ? 'Select &rarr;' : 'Sold Out'}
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
            <h2>Compare All ${escapeHtml(data.hotel.city)} Room Categories</h2>
          </div>
          <div style="font-size:0.8rem;color:var(--white-muted);">All taxes included • Pay at reception</div>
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
                <th>Availability</th>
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
    const guestsCount = Math.max(1, Math.min(4, Math.round(Number(params.get('guests') || prefill?.defaultGuests || 2) || 2)));
    const rawCi = params.get('checkIn') || '';
    const today = todayIso();
    const defaultCi = rawCi >= today ? rawCi : today;
    const defaultCo = params.get('checkOut') && params.get('checkOut') > defaultCi
      ? params.get('checkOut')
      : addDaysIso(defaultCi, 1);

    root.innerHTML = `
      <div class="avail-widget">
        <div class="avail-widget-header">
          <div class="avail-widget-title">
            <span class="branch-live-pill" id="branchSyncPill"><span class="live-dot"></span> Checking Dates...</span>
            <h2>Check Dates &amp; Reserve Your Room</h2>
            <p id="branchAvailabilitySubtitle">Select your dates to check availability and rates, then reserve directly and pay on arrival.</p>
          </div>
          <div class="avail-controls">
            <div class="live-search-field">
              <label for="availCheckIn">Check-in</label>
              <input type="date" id="availCheckIn" value="${escapeHtml(defaultCi)}" min="${escapeHtml(todayIso())}" max="${escapeHtml(addDaysIso(todayIso(), 540))}" />
            </div>
            <div class="live-search-field">
              <label for="availCheckOut">Check-out</label>
              <input type="date" id="availCheckOut" value="${escapeHtml(defaultCo)}" min="${escapeHtml(addDaysIso(defaultCi, 1))}" max="${escapeHtml(addDaysIso(defaultCi, 60))}" />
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
    let branchDatePicker = { sync() {} };

    function applyBranchRolloverIfNeeded() {
      if (!ciEl || !coEl) return false;
      const minNow = minCheckInForBranch(slug);
      const maxNow = addDaysIso(minNow, 540);
      const prevMin = ciEl.min || '';
      const prevCi = ciEl.value || '';
      const prevCo = coEl.value || '';
      const rawSpan = prevCi && prevCo ? Math.round((Date.parse(`${prevCo}T12:00:00Z`) - Date.parse(`${prevCi}T12:00:00Z`)) / 86_400_000) : 1;
      const preservedNights = Number.isFinite(rawSpan) && rawSpan >= 1 && rawSpan <= 60 ? rawSpan : 1;

      ciEl.min = minNow;
      ciEl.max = maxNow;

      let changed = false;
      if (!ciEl.value || ciEl.value < minNow || (prevMin && prevMin !== minNow && ciEl.value === prevMin)) {
        ciEl.value = minNow;
        changed = true;
      } else if (ciEl.value > maxNow) {
        ciEl.value = maxNow;
        changed = true;
      }
      coEl.min = addDaysIso(ciEl.value, 1);
      coEl.max = addDaysIso(ciEl.value, 60);
      if (changed || !coEl.value || coEl.value <= ciEl.value) {
        coEl.value = addDaysIso(ciEl.value, preservedNights);
        changed = true;
      }
      branchDatePicker.sync();
      return changed;
    }

    if (ciEl && coEl) {
      branchDatePicker = attachDateRangePicker({
        checkInEl: ciEl,
        checkOutEl: coEl,
        variant: 'field',
        onRangeApplied: () => load(),
      });
    }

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
      if (!data || !Array.isArray(data.tiers)) return;
      recordBranchControlMeta(slug, data);
      if (ciEl && coEl && data.checkInDate && data.checkOutDate) {
        const minNow = minCheckInForBranch(slug);
        ciEl.min = minNow;
        ciEl.max = addDaysIso(minNow, 540);
        if (!ciEl.value || ciEl.value < data.checkInDate || ciEl.value < minNow) {
          ciEl.value = data.checkInDate;
          coEl.min = addDaysIso(data.checkInDate, 1);
          coEl.max = addDaysIso(data.checkInDate, 60);
          coEl.value = data.checkOutDate;
          branchDatePicker.sync();
        }
      }
      const grid = document.getElementById('availTierGrid');
      const pill = document.getElementById('branchSyncPill');
      const subtitle = document.getElementById('branchAvailabilitySubtitle');
      const heatmapEl = document.getElementById('availHeatmap');

      const anyAvail = (data.totalAvailableCount || 0) > 0;
      const bMode = String(data.bookingMode || 'free_for_all').toLowerCase();
      const modeTail = bMode === 'paid'
        ? 'Paid Mode active — full payment required (50% partial available for 2+ nights).'
        : bMode === 'members'
          ? 'Members Mode active — verified Members (7+ completed stays) book unpaid; non-members pay in full.'
          : 'reserve instantly and pay on arrival, or choose partial / full payment.';
      pill.innerHTML = `<span class="live-dot"></span> ${anyAvail ? `Rooms Available (${data.nights} night${data.nights > 1 ? 's' : ''})` : 'Sold Out for Selected Dates'}`;
      subtitle.textContent = data.futureMode
        ? `${data.futureModeNotice || 'Advance reservations open.'} Earliest check-in: ${data.minCheckInDate || data.checkInDate} · Showing ${data.checkInDate} → ${data.checkOutDate}. ${modeTail}`
        : `Showing room availability for ${data.checkInDate} → ${data.checkOutDate} — ${modeTail}`;

      grid.innerHTML = data.tiers.map(tier => {
        const cover = tier.photos[0] || data.hotel.heroImage;
        const avail = tier.availableCount > 0;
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

        const countBadgeClass = !avail ? 'soldout' : '';
        const countBadgeText = avail ? 'Available' : 'Sold Out';

        const roomPrices = (tier.rooms || []).map(r => Number(r.priceTzs || 0)).filter(p => p > 0);
        const minTierP = roomPrices.length ? Math.min(...roomPrices) : tier.priceTzs;
        const maxTierP = roomPrices.length ? Math.max(...roomPrices) : tier.priceTzs;
        const activeRoomPrice = chosenRoom ? chosenRoom.priceTzs : minTierP;

        return `
          <div class="avail-tier-card" data-tier-card="${escapeHtml(tier.slug)}">
            <div class="avail-tier-photo">
              <img src="${escapeHtml(toThumbHd(cover))}" width="400" height="250" decoding="async" alt="${escapeHtml(tier.name)}" loading="eager" />
              <span class="avail-tier-badge">${escapeHtml(tier.categoryLabel)}</span>
              <span class="avail-tier-count ${countBadgeClass}">${countBadgeText}</span>
              <button type="button" class="avail-tier-photo-btn" data-inspect-tier="${escapeHtml(tier.slug)}">
                📷 ${tier.photos.length} Photos${tier.youtubeId ? ' & Video' : ''}
              </button>
            </div>
            <div class="avail-tier-body">
              <h3>${escapeHtml(tier.name)}</h3>
              <div class="avail-tier-price">
                <span class="nightly" data-tier-nightly="${escapeHtml(tier.slug)}">${formatTzs(activeRoomPrice)} <small style="font-size:0.7rem;color:var(--white-muted)">/ night</small></span>
                <span class="total" data-tier-total="${escapeHtml(tier.slug)}">${formatTzs(activeRoomPrice * data.nights)} total${minTierP !== maxTierP ? ` · tier ${formatTzs(minTierP)}–${formatTzs(maxTierP)}` : ''}</span>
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
          const tierSlug = chip.dataset.tier;
          const roomId = chip.dataset.roomId;
          selectedRoomByTier[tierSlug] = roomId;
          const card = chip.closest?.('[data-tier-card]');
          const tier = data?.tiers?.find(t => t.slug === tierSlug);
          const room = tier?.availableRooms?.find(r => r.id === roomId) || tier?.availableRooms?.[0] || null;
          if (card && tier && room) {
            card.querySelectorAll('.room-chip').forEach(c => c.classList.toggle('selected', c.dataset.roomId === roomId));
            const nightlyEl = card.querySelector('[data-tier-nightly]');
            const totalEl = card.querySelector('[data-tier-total]');
            const bookBtn = card.querySelector('[data-book-tier]');
            if (nightlyEl) {
              nightlyEl.innerHTML = `${formatTzs(room.priceTzs)} <small style="font-size:0.7rem;color:var(--white-muted)">/ night</small>`;
            }
            if (totalEl) {
              const roomPrices = (tier.rooms || []).map(r => Number(r.priceTzs || 0)).filter(p => p > 0);
              const minP = roomPrices.length ? Math.min(...roomPrices) : tier.priceTzs;
              const maxP = roomPrices.length ? Math.max(...roomPrices) : tier.priceTzs;
              totalEl.textContent = `${formatTzs(room.priceTzs * data.nights)} total${minP !== maxP ? ` · tier ${formatTzs(minP)}–${formatTzs(maxP)}` : ''}`;
            }
            if (bookBtn) bookBtn.textContent = `Book Room ${room.name}`;
            return;
          }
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

      const token = (renderAvailability._seq = (renderAvailability._seq || 0) + 1);
      const renderSecondaryPanels = () => {
        if (renderAvailability._seq !== token) return;
        renderComparisonMatrix(data, tierSlug => openCheckoutForTier(data, tierSlug));
        updateStickyBookingBar(data, guestsCount);

        // 21-day binary availability strip (starts from minCheckInDate when Future Mode is ON)
        const baseBookable = Number(data.totalBookableRooms ?? data.hotel.roomCount);
        const heatmapStartIso = (data.minCheckInDate && data.minCheckInDate > todayIso()) ? data.minCheckInDate : todayIso();
        const mapByDate = new Map((data.heatmap || []).map(h => [h.date, h]));
        const cells = [];
        for (let i = 0; i < 21; i++) {
          const d = addDaysIso(heatmapStartIso, i);
          const info = mapByDate.get(d);
          const open = info ? info.availableCount : baseBookable;
          const isAvail = open > 0;
          const cls = isAvail ? '' : 'full';
          const isActive = d === data.checkInDate ? 'active' : '';
          cells.push(`
            <button type="button" class="heatmap-cell ${cls} ${isActive}" data-heatmap-date="${d}" title="${d}: ${isAvail ? 'Available' : 'Sold Out'} — click to check this date">
              <div style="color:var(--white-muted);font-size:0.65rem;">${d.slice(5)}</div>
              <div style="font-weight:700;color:${isAvail ? '#6ee7b7' : '#fda4af'};margin-top:2px;">${isAvail ? 'Avail' : 'Sold Out'}</div>
            </button>
          `);
        }
        heatmapEl.innerHTML = `
          <div class="heatmap-strip-title">Next 21 Days Availability (Click any date to select)</div>
          <div class="heatmap-cells">${cells.join('')}</div>
        `;
        heatmapEl.querySelectorAll('[data-heatmap-date]').forEach(cell => {
          cell.addEventListener('click', () => {
            const picked = cell.dataset.heatmapDate;
            if (!picked) return;
            ciEl.value = picked;
            coEl.value = addDaysIso(picked, 1);
            coEl.min = addDaysIso(picked, 1);
            branchDatePicker.sync();
            load();
          });
        });
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(renderSecondaryPanels);
      } else {
        renderSecondaryPanels();
      }
    }

    async function load(forceFresh = false) {
      applyBranchRolloverIfNeeded();
      const minCi = todayIso();
      const ci = ciEl.value || minCi;
      if (!coEl.value || coEl.value <= ci) coEl.value = addDaysIso(ci, 1);
      coEl.min = addDaysIso(ci, 1);
      coEl.max = addDaysIso(ci, 60);
      const co = coEl.value;
      const grid = document.getElementById('availTierGrid');
      const stayMs = Date.parse(`${co}T12:00:00Z`) - Date.parse(`${ci}T12:00:00Z`);
      const nights = Number.isFinite(stayMs) ? Math.round(stayMs / 86_400_000) : 0;
      if (!nights || nights < 1 || nights > 60) {
        grid.classList.remove('is-refreshing');
        grid.innerHTML = `<div class="ilo-alert error" role="alert">Online reservations support 1 to 60 nights. Please choose up to 60 nights or call reception directly.</div>`;
        return;
      }

      const cacheKey = `avail:${slug}:${ci}:${co}`;
      const cached = !forceFresh ? readCachedJson(cacheKey, 30_000) : null;
      if (cached?.data && Array.isArray(cached.data.tiers)) {
        lastAvailabilityData = cached.data;
        window.__LATEST_BRANCH_AVAIL = cached.data;
        window.dispatchEvent(new CustomEvent('ilongostan:branch-availability-loaded', { detail: cached.data }));
        renderAvailability(cached.data);
        if ((Date.now() - cached.ts) < 12_000) return;
      } else if (grid.querySelector('.avail-tier-card')) {
        grid.classList.add('is-refreshing');
      }

      try {
        const data = await fetchAvailabilityCached(slug, ci, co, { force: forceFresh || Boolean(cached) });
        grid.classList.remove('is-refreshing');
        if (data.businessDayInfo) {
          syncServerClockFromApi(data.businessDayInfo);
        }
        lastAvailabilityData = data;
        window.__LATEST_BRANCH_AVAIL = data;
        window.dispatchEvent(new CustomEvent('ilongostan:branch-availability-loaded', { detail: data }));
        renderAvailability(data);
        applyBranchRolloverIfNeeded();
      } catch (err) {
        grid.classList.remove('is-refreshing');
        if (!cached?.data) {
          grid.innerHTML = `<div class="ilo-alert error">${escapeHtml(err.message)}</div>`;
        }
      }
    }

    refreshBtn.addEventListener('click', () => load(true));
    ciEl.addEventListener('input', () => { applyBranchRolloverIfNeeded(); });
    ciEl.addEventListener('change', () => load());
    coEl.addEventListener('change', () => load());
    window.addEventListener('ilongostan:booking-updated', () => {
      clearAvailabilityCache();
      load(true);
    });
    let branchCutoffTimer = null;
    const scheduleBranchCutoffTimer = () => {
      if (branchCutoffTimer) clearTimeout(branchCutoffTimer);
      branchCutoffTimer = setTimeout(() => {
        if (applyBranchRolloverIfNeeded()) load();
        scheduleBranchCutoffTimer();
      }, msUntilNextCutoffEat());
      if (typeof branchCutoffTimer?.unref === 'function') branchCutoffTimer.unref();
    };
    registerCutoffRescheduler(scheduleBranchCutoffTimer);
    scheduleBranchCutoffTimer();
    const checkBranchRolloverNow = () => {
      if (applyBranchRolloverIfNeeded()) load();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkBranchRolloverNow();
    });
    window.addEventListener('focus', checkBranchRolloverNow);
    window.addEventListener('pageshow', checkBranchRolloverNow);
    const branchGuardInterval = setInterval(checkBranchRolloverNow, 30_000);
    if (typeof branchGuardInterval?.unref === 'function') branchGuardInterval.unref();
    load();
  }

  // Prefetch branch availability early before DOMContentLoaded fires
  try {
    const branchPathMatch = String(window.location?.pathname || '').match(/^\/(dodoma|mbeya|dar)(?:\.html)?\/?$/i);
    if (branchPathMatch && typeof fetch === 'function') {
      const earlySlug = branchPathMatch[1].toLowerCase();
      const params = new URLSearchParams(window.location.search || '');
      const today = todayIso();
      const rawCi = params.get('checkIn') || '';
      const earlyCi = rawCi >= today ? rawCi : today;
      const earlyCo = params.get('checkOut') && params.get('checkOut') > earlyCi ? params.get('checkOut') : addDaysIso(earlyCi, 1);
      fetchAvailabilityCached(earlySlug, earlyCi, earlyCo).catch(() => {});
    }
  } catch {}

  document.addEventListener('DOMContentLoaded', () => {
    // Recover cleanly if browser restored page from bfcache/reload with stale modal state
    window.addEventListener('pageshow', e => {
      if (e.persisted) {
        closeBookingModal();
        scrollLockApi.clearAll();
      }
    });
    window.addEventListener('ilongostan:booking-updated', clearAvailabilityCache);
    initNavbarGuestPill();
    window.addEventListener('ilongostan:passes-changed', () => initNavbarGuestPill(false));
    window.addEventListener('ilongostan:vault-synced', () => initNavbarGuestPill(false));
    window.addEventListener('ilongostan:profile-changed', () => initNavbarGuestPill(false));
    initHomeAvailability();
    initBranchAvailabilityWidget();

    // Resume checkout cleanly if Google Sign-In fell back to redirect (never re-open stale/corrupt entries)
    const pendingRaw = (() => {
      try {
        return window.sessionStorage?.getItem(PENDING_CHECKOUT_STORAGE_KEY) || '';
      } catch {
        return '';
      }
    })();
    if (pendingRaw) {
      try { window.sessionStorage?.removeItem(PENDING_CHECKOUT_STORAGE_KEY); } catch {}
      try {
        const curUrl = new URL(window.location.href);
        if (curUrl.searchParams.has('resumeBooking')) {
          curUrl.searchParams.delete('resumeBooking');
          window.history?.replaceState?.(null, '', curUrl.pathname + (curUrl.search || '') + (curUrl.hash || ''));
        }
      } catch {}
    }
    if (pendingRaw && window.ILONGOSTAN_FIREBASE_GUEST_CONFIG) {
      Promise.resolve().then(async () => {
        try {
          const pendingOpts = JSON.parse(pendingRaw);
          if (!pendingOpts || typeof pendingOpts !== 'object') return;
          if (pendingOpts.savedAt && Date.now() - Number(pendingOpts.savedAt) > 10 * 60 * 1000) return;
          const { auth, authMod } = await getFirebaseBookingClient();
          const redirCred = await authMod.getRedirectResult(auth);
          if (redirCred?.user) {
            await completeBookingFirebaseAuth(redirCred, authMod);
            openBookingModal({ ...pendingOpts, skipAccountGate: true, justSignedInWithGmail: true });
          }
        } catch {}
      });
    }
  });
})();
