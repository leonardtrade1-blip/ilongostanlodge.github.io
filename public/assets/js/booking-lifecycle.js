/* ========================================
   ILONGOSTAN LODGE — Booking Lifecycle Engine (shared by browser + Cloudflare Worker)
   Single source of truth for: upcoming / in-house / completed / expired / cancelled / removed.

   Policy (East Africa Time, UTC+3), mirroring the HOTEL PMS "Time Bomb" rules:
   - Unpaid or partially paid  -> hold expires at `unpaidHoldUntil` (default 21:00 EAT) on the check-in date.
                                  Bookings created after that deadline keep the hold until the 06:00 EAT rollover.
   - Fully paid                -> held until check-out time (default 10:00 EAT) on the check-out date, then expires.
   - Checked in                -> in-house until check-out time, then completed.
   - Cancelled                 -> terminal with provenance (guest_online | guest_via_reception | hotel_cancel | hotel_delete).
   ======================================== */
(function (globalScope) {
  'use strict';

  const EAT_OFFSET = '+03:00';
  const DEFAULT_UNPAID_HOLD_UNTIL = '21:00';
  const DEFAULT_CHECK_OUT_TIME = '10:00';
  const BUSINESS_DAY_ROLLOVER = '06:00';
  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

  const CANCEL_SOURCES = ['guest_online', 'guest_via_reception', 'hotel_cancel', 'hotel_delete'];

  const STATUS_RANK = {
    confirmed_unpaid: 1,
    deposit_paid: 2,
    guaranteed_deposit: 2,
    checked_in: 3,
    checked_out: 4,
    cancelled: 5,
  };

  function pick(b, camel, snake) {
    if (!b) return undefined;
    const v = b[camel];
    if (v !== undefined && v !== null && v !== '') return v;
    return snake ? b[snake] : undefined;
  }

  function clampHhmm(val, fallback) {
    const s = String(val || '').trim();
    return HHMM_RE.test(s) ? s : fallback;
  }

  function addDaysIso(dateStr, days) {
    if (!ISO_DATE_RE.test(String(dateStr || ''))) return '';
    const dt = new Date(`${dateStr}T12:00:00Z`);
    if (!Number.isFinite(dt.getTime())) return '';
    dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
    return dt.toISOString().slice(0, 10);
  }

  function eatMs(dateStr, hhmm) {
    if (!ISO_DATE_RE.test(String(dateStr || ''))) return NaN;
    return Date.parse(`${dateStr}T${clampHhmm(hhmm, '00:00')}:00${EAT_OFFSET}`);
  }

  function toMs(val) {
    if (val === undefined || val === null || val === '') return NaN;
    if (typeof val === 'number') return val;
    return Date.parse(String(val));
  }

  function isoOrNull(ms) {
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }

  function prettyDate(dateStr) {
    if (!ISO_DATE_RE.test(String(dateStr || ''))) return String(dateStr || '');
    const dt = new Date(`${dateStr}T12:00:00Z`);
    return dt.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  function eatDateOf(ms) {
    if (!Number.isFinite(ms)) return '';
    return new Date(ms + 3 * 3600_000).toISOString().slice(0, 10);
  }

  function normalizeStatus(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'guaranteed_deposit') return 'deposit_paid';
    if (STATUS_RANK[s]) return s;
    return 'confirmed_unpaid';
  }

  function normalizePaymentState(raw, status) {
    const p = String(raw || '').trim().toLowerCase();
    if (p === 'paid' || p === 'partial' || p === 'unpaid') return p;
    if (status === 'deposit_paid') return 'partial';
    return 'unpaid';
  }

  function normalizeCancelSource(raw) {
    const s = String(raw || '').trim().toLowerCase();
    return CANCEL_SOURCES.includes(s) ? s : '';
  }

  function statusRank(status) {
    return STATUS_RANK[normalizeStatus(status)] || 1;
  }

  /**
   * Computes the guest-facing lifecycle for a booking record (camelCase pass or snake_case D1 row).
   */
  function computeBookingLifecycle(booking, nowMs = Date.now()) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const status = normalizeStatus(pick(booking, 'status', 'status'));
    const paymentState = normalizePaymentState(pick(booking, 'paymentState', 'payment_state'), status);
    const checkInDate = String(pick(booking, 'checkInDate', 'check_in_date') || '');
    const checkOutDate = String(pick(booking, 'checkOutDate', 'check_out_date') || addDaysIso(checkInDate, 1) || '');
    const holdTime = clampHhmm(pick(booking, 'unpaidHoldUntil', 'unpaid_hold_until'), DEFAULT_UNPAID_HOLD_UNTIL);
    const checkOutTime = clampHhmm(pick(booking, 'checkOutTime', 'check_out_time'), DEFAULT_CHECK_OUT_TIME);
    const createdMs = toMs(pick(booking, 'createdAt', 'created_at'));
    const cancelSource = normalizeCancelSource(pick(booking, 'cancelSource', 'cancel_source'));
    const cancelledMs = toMs(pick(booking, 'cancelledAt', 'cancelled_at'));
    const checkedInMs = toMs(pick(booking, 'checkedInAt', 'checked_in_at'));
    const checkedOutMs = toMs(pick(booking, 'checkedOutAt', 'checked_out_at'));

    const checkOutMs = eatMs(checkOutDate, checkOutTime);
    let unpaidDeadlineMs = eatMs(checkInDate, holdTime);
    if (Number.isFinite(createdMs) && Number.isFinite(unpaidDeadlineMs) && createdMs >= unpaidDeadlineMs) {
      // Late booking (made after the hold deadline for its own check-in day): hold until the 06:00 EAT rollover.
      unpaidDeadlineMs = eatMs(addDaysIso(checkInDate, 1), BUSINESS_DAY_ROLLOVER);
      if (Number.isFinite(createdMs) && createdMs >= unpaidDeadlineMs) unpaidDeadlineMs = checkOutMs;
    }
    if (Number.isFinite(checkOutMs) && Number.isFinite(unpaidDeadlineMs) && unpaidDeadlineMs > checkOutMs) {
      unpaidDeadlineMs = checkOutMs;
    }

    const out = {
      phase: 'upcoming',
      group: 'upcoming',
      isTerminal: false,
      status,
      paymentState,
      cancelSource,
      label: '',
      detail: '',
      tone: 'confirmed',
      holdUntilAt: null,
      checkOutAt: isoOrNull(checkOutMs),
      unpaidDeadlineAt: isoOrNull(unpaidDeadlineMs),
      finalizedAt: null,
      nextTransitionAt: null,
      arrivingToday: false,
      unpaidHoldUntil: holdTime,
      checkOutTime,
    };

    if (status === 'cancelled') {
      out.phase = cancelSource === 'hotel_delete' ? 'removed' : 'cancelled';
      out.group = 'history';
      out.isTerminal = true;
      out.tone = 'cancelled';
      out.finalizedAt = isoOrNull(cancelledMs);
      const onDate = Number.isFinite(cancelledMs) ? ` on ${prettyDate(eatDateOf(cancelledMs))}` : '';
      if (cancelSource === 'guest_online') {
        out.label = 'Cancelled by you';
        out.detail = `You cancelled this reservation online${onDate}.`;
      } else if (cancelSource === 'guest_via_reception') {
        out.label = 'Cancelled via front desk';
        out.detail = `Hotel front desk cancelled this reservation at your request${onDate}.`;
      } else if (cancelSource === 'hotel_cancel') {
        out.label = 'Cancelled by front desk / management';
        out.detail = `Cancelled by hotel front desk / management${onDate}. Contact reception if you need assistance.`;
      } else if (cancelSource === 'hotel_delete') {
        out.label = 'Cancelled by front desk / management';
        out.detail = `Cancelled and removed by hotel front desk / management${onDate}. Contact reception if you need assistance.`;
      } else {
        out.label = 'Cancelled';
        out.detail = `This reservation was cancelled${onDate}.`;
      }
      return out;
    }

    if (status === 'checked_out' || (status === 'checked_in' && Number.isFinite(checkOutMs) && now >= checkOutMs)) {
      out.phase = 'completed';
      out.group = 'history';
      out.isTerminal = true;
      out.tone = 'completed';
      const endMs = Number.isFinite(checkedOutMs) ? checkedOutMs : checkOutMs;
      out.finalizedAt = isoOrNull(endMs);
      out.label = 'Completed stay';
      out.detail = `Checked in${Number.isFinite(checkedInMs) ? ` ${prettyDate(eatDateOf(checkedInMs))}` : ''} and checked out ${prettyDate(eatDateOf(endMs) || checkOutDate)}. Thank you for staying with us.`;
      return out;
    }

    if (status === 'checked_in') {
      out.phase = 'in_house';
      out.group = 'in_house';
      out.tone = 'active';
      out.nextTransitionAt = isoOrNull(checkOutMs);
      out.label = 'In-house — checked in';
      out.detail = `Check-out by ${checkOutTime} EAT on ${prettyDate(checkOutDate)}.`;
      return out;
    }

    const isFullyPaid = paymentState === 'paid';
    const holdMs = checkOutMs;
    out.holdUntilAt = isoOrNull(holdMs);
    out.arrivingToday = eatDateOf(now) === checkInDate;

    if (Number.isFinite(holdMs) && now >= holdMs) {
      out.phase = 'expired';
      out.group = 'history';
      out.isTerminal = true;
      out.tone = 'expired';
      out.finalizedAt = isoOrNull(holdMs);
      out.label = 'Expired — not checked in';
      out.detail = `This reservation expired at check-out (${checkOutTime} EAT, ${prettyDate(checkOutDate)}) because no check-in was recorded.`;
      return out;
    }

    out.nextTransitionAt = isoOrNull(holdMs);
    if (isFullyPaid) {
      out.label = 'Fully paid — room guaranteed';
      out.detail = `Your room is held until check-out (${checkOutTime} EAT, ${prettyDate(checkOutDate)}).`;
    } else {
      out.label = paymentState === 'partial' ? 'Deposit received — balance at reception' : 'Confirmed — pay at reception';
      out.detail = `Active until check-out (${checkOutTime} EAT, ${prettyDate(checkOutDate)}); reservations expire automatically at check-out if not checked in.`;
    }
    return out;
  }

  /** Earliest future lifecycle transition (ms) among bookings, for live re-rendering timers. */
  function nextTransitionMs(bookings, nowMs = Date.now()) {
    let best = Infinity;
    for (const b of Array.isArray(bookings) ? bookings : []) {
      const lc = computeBookingLifecycle(b, nowMs);
      const t = toMs(lc.nextTransitionAt);
      if (Number.isFinite(t) && t > nowMs && t < best) best = t;
    }
    return Number.isFinite(best) ? best : null;
  }

  /**
   * Merges two records of the same booking; the most advanced (by status precedence, then revision,
   * then updatedAt) wins, while provenance, deposit amount, and amendment history are merged cleanly.
   */
  function mergeAmendmentHistories(aList, bList) {
    const byRev = new Map();
    for (const list of [aList, bList]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rev = Math.max(1, Math.round(Number(item.rev || 1) || 1));
        byRev.set(rev, item);
      }
    }
    return Array.from(byRev.entries())
      .sort((x, y) => x[0] - y[0])
      .map(([, v]) => v)
      .slice(-10);
  }

  function mergeBookingRecords(a, b) {
    if (!a) return b ? { ...b } : null;
    if (!b) return { ...a };
    const ra = statusRank(a.status);
    const rb = statusRank(b.status);
    const revA = Math.max(1, Math.round(Number(a.revision || 1) || 1));
    const revB = Math.max(1, Math.round(Number(b.revision || 1) || 1));
    let winner;
    let loser;
    if (ra !== rb) {
      winner = rb > ra ? b : a;
      loser = winner === a ? b : a;
    } else if (revA !== revB) {
      winner = revB > revA ? b : a;
      loser = winner === a ? b : a;
    } else {
      const ta = toMs(a.updatedAt || a.savedAt || a.createdAt) || 0;
      const tb = toMs(b.updatedAt || b.savedAt || b.createdAt) || 0;
      winner = tb >= ta ? b : a;
      loser = winner === a ? b : a;
    }
    const merged = { ...loser, ...winner };
    for (const k of Object.keys(loser)) {
      if ((merged[k] === undefined || merged[k] === null || merged[k] === '') && loser[k] !== undefined && loser[k] !== null && loser[k] !== '') {
        merged[k] = loser[k];
      }
    }
    merged.revision = Math.max(revA, revB);
    const depA = Math.max(0, Math.round(Number(a.depositAmountTzs ?? a.deposit_amount_tzs ?? 0) || 0));
    const depB = Math.max(0, Math.round(Number(b.depositAmountTzs ?? b.deposit_amount_tzs ?? 0) || 0));
    if (depA > 0 || depB > 0) merged.depositAmountTzs = Math.max(depA, depB);
    const histMerged = mergeAmendmentHistories(a.amendmentHistory, b.amendmentHistory);
    if (histMerged.length) merged.amendmentHistory = histMerged;
    const payRank = { unpaid: 0, partial: 1, paid: 2 };
    const pa = payRank[String(a.paymentState || '')] ?? -1;
    const pb = payRank[String(b.paymentState || '')] ?? -1;
    if (pa >= 0 || pb >= 0) merged.paymentState = pa >= pb ? a.paymentState : b.paymentState;
    return merged;
  }

  const api = {
    DEFAULT_UNPAID_HOLD_UNTIL,
    DEFAULT_CHECK_OUT_TIME,
    CANCEL_SOURCES,
    computeBookingLifecycle,
    nextTransitionMs,
    mergeBookingRecords,
    statusRank,
    normalizeStatus,
    normalizePaymentState,
    normalizeCancelSource,
    eatMs,
    addDaysIso,
  };

  globalScope.IlongostanLifecycle = api;
})(typeof window !== 'undefined' ? window : globalThis);
