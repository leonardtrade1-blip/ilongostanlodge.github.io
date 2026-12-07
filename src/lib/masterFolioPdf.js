import { resolvePdfBranchMeta, normalizePdfBooking } from './bookingPdf.js';
import { addDaysIso, HOTEL_TIMEZONE_OFFSET_HOURS } from './availability.js';

const PAGE_W = 595.28; // A4 width in pt
const PAGE_H = 841.89; // A4 height in pt
const MARGIN_X = 34;
const CONTENT_W = PAGE_W - MARGIN_X * 2; // 527.28 pt
const PAGE_BOTTOM_Y = 782; // Keep clear breathing room above 796pt footer rule

// Standard PDF Type1 AFM glyph width tables (1/1000 em) for ASCII 32..126
const AFM_HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const AFM_HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

const AFM_TIMES_BOLD = [
  250, 333, 555, 500, 500, 1000, 833, 333, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
  611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
  333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
  556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
];

const AFM_TIMES_ROMAN = [
  250, 333, 408, 500, 500, 833, 778, 333, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
];

const CLEAN_ASCII_RE = /^[\x20-\x7E]*$/;

// Bright Daylight 5-Star Hospitality Palette (matches bookingPdf.js)
const WHITE = [255, 255, 255];
const PEARL_BG = [248, 250, 252];     // #F8FAFC
const MIST_BG = [241, 245, 249];      // #F1F5F9
const SHADOW_TINT = [238, 242, 247];  // Soft elevation shadow
const CHAMPAGNE = [255, 251, 240];    // #FFFBF0
const GOLD_SOFT_BG = [255, 248, 230]; // #FFF8E6
const GOLD = [217, 155, 38];          // #D99B26
const GOLD_LIGHT = [243, 224, 174];   // #F3E0AE
const GOLD_BORDER = [230, 198, 122];  // #E6C67A
const GOLD_INK = [146, 98, 12];       // #92620C
const NAVY = [20, 40, 75];            // #14284B
const INK = [17, 24, 39];             // #111827
const SLATE_700 = [55, 65, 81];       // #374151
const SLATE_500 = [100, 116, 139];    // #64748B
const BORDER = [226, 232, 240];       // #E2E8F0
const EMERALD_BG = [236, 253, 245];   // #ECFDF5
const EMERALD_BDR = [16, 185, 129];   // #10B981
const EMERALD_INK = [4, 120, 87];     // #047857
const ROSE_BG = [255, 241, 242];      // #FFF1F2
const ROSE_BDR = [244, 63, 94];       // #F43F5E
const ROSE_INK = [190, 18, 60];       // #BE123C
const LINK_BLUE = [29, 78, 216];      // #1D4ED8
const TABLE_DEPT_HDR = [55, 65, 95];
const TABLE_CHARGES_HDR = [40, 50, 80];
const TABLE_PAYMENTS_HDR = [0, 110, 82];

const RGB_FILL_CACHE = new WeakMap();
const RGB_STROKE_CACHE = new WeakMap();

function sanitizePdfText(val) {
  const raw = String(val ?? '');
  if (!raw) return '';
  if (CLEAN_ASCII_RE.test(raw) && !raw.includes('  ')) {
    return raw.trim();
  }
  let s = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2022|\u00B7/g, ' | ')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u2713|\u2714/g, 'OK')
    .replace(/\u2715|\u2716/g, 'X')
    .replace(/\u00D7/g, 'x');
  try {
    s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  } catch {}
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
      out += s[i];
    }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function pdfEscape(val) {
  const clean = sanitizePdfText(val);
  if (!clean.includes('\\') && !clean.includes('(') && !clean.includes(')')) {
    return clean;
  }
  return clean
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function measureSanitizedWidth(clean, fontKey, fontSize) {
  if (!clean) return 0;
  if (fontKey === 'F3') return clean.length * fontSize * 0.6;
  const table = fontKey === 'F2'
    ? AFM_HELVETICA_BOLD
    : fontKey === 'F4'
      ? AFM_TIMES_BOLD
      : fontKey === 'F5'
        ? AFM_TIMES_ROMAN
        : AFM_HELVETICA;
  let units = 0;
  for (let i = 0; i < clean.length; i++) {
    const idx = clean.charCodeAt(i) - 32;
    units += (idx >= 0 && idx < table.length) ? table[idx] : 556;
  }
  return (units / 1000) * fontSize;
}

function measureTextWidth(text, fontKey, fontSize) {
  return measureSanitizedWidth(sanitizePdfText(text), fontKey, fontSize);
}

function clipTextToWidth(text, maxWidthPt, fontKey, fontSize) {
  const clean = sanitizePdfText(text);
  if (!clean) return '';
  if (measureSanitizedWidth(clean, fontKey, fontSize) <= maxWidthPt) return clean;
  let end = clean.length;
  while (end > 1 && measureSanitizedWidth(`${clean.slice(0, end).trimEnd()}...`, fontKey, fontSize) > maxWidthPt) {
    end--;
  }
  return end <= 1 ? clean.slice(0, 1) : `${clean.slice(0, end).trimEnd()}...`;
}

function wrapTextToWidth(text, maxWidthPt, fontKey, fontSize, maxLines = 2) {
  const clean = sanitizePdfText(text);
  if (!clean) return [];
  if (measureSanitizedWidth(clean, fontKey, fontSize) <= maxWidthPt) return [clean];
  const words = clean.split(' ');
  const spaceW = measureSanitizedWidth(' ', fontKey, fontSize);
  const lines = [];
  let cur = '';
  let curW = 0;
  for (const w of words) {
    const wW = measureSanitizedWidth(w, fontKey, fontSize);
    if (!cur) {
      if (wW <= maxWidthPt) {
        cur = w;
        curW = wW;
      } else {
        cur = clipTextToWidth(w, maxWidthPt, fontKey, fontSize);
        curW = measureSanitizedWidth(cur, fontKey, fontSize);
      }
    } else if (curW + spaceW + wW <= maxWidthPt) {
      cur += ` ${w}`;
      curW += spaceW + wW;
    } else {
      lines.push(cur);
      if (lines.length >= maxLines) {
        lines[maxLines - 1] = clipTextToWidth(`${lines[maxLines - 1]} ${w}`, maxWidthPt, fontKey, fontSize);
        return lines;
      }
      if (wW <= maxWidthPt) {
        cur = w;
        curW = wW;
      } else {
        cur = clipTextToWidth(w, maxWidthPt, fontKey, fontSize);
        curW = measureSanitizedWidth(cur, fontKey, fontSize);
      }
    }
  }
  if (cur && lines.length < maxLines) {
    lines.push(cur);
  }
  return lines;
}

function rgbFill(rgb) {
  let cached = RGB_FILL_CACHE.get(rgb);
  if (!cached) {
    cached = `${(rgb[0] / 255).toFixed(4)} ${(rgb[1] / 255).toFixed(4)} ${(rgb[2] / 255).toFixed(4)} rg`;
    RGB_FILL_CACHE.set(rgb, cached);
  }
  return cached;
}

function rgbStroke(rgb) {
  let cached = RGB_STROKE_CACHE.get(rgb);
  if (!cached) {
    cached = `${(rgb[0] / 255).toFixed(4)} ${(rgb[1] / 255).toFixed(4)} ${(rgb[2] / 255).toFixed(4)} RG`;
    RGB_STROKE_CACHE.set(rgb, cached);
  }
  return cached;
}

function fmtPt(n) {
  return Math.round(n * 100) / 100;
}

function topY(topPt) {
  return PAGE_H - topPt;
}

function encodeLatin1Bytes(str) {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(str, 'latin1');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function formatTzs(amount) {
  const n = Math.round(Number(amount || 0) || 0);
  const abs = Math.abs(n);
  const numStr = abs < 1000 ? String(abs) : String(abs).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return n < 0 ? `TZS -${numStr}` : `TZS ${numStr}`;
}

function parseRawFolioObject(folioInput, booking = {}) {
  const rawCandidate = folioInput ?? booking?.folio ?? booking?.folioJson ?? booking?.folio_json ?? null;
  let parsed = rawCandidate;
  if (typeof rawCandidate === 'string') {
    const trimmed = rawCandidate.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.folio && typeof parsed.folio === 'object') return parsed.folio;
  return parsed;
}

function normalizeIsoDate(val) {
  const s = String(val || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return '';
}

function formatEatDateAndTime(ts, fallbackDate, fallbackTimeLabel) {
  const raw = String(ts || '').trim();
  const ms = raw ? Date.parse(raw) : NaN;
  if (Number.isFinite(ms)) {
    const eatDate = new Date(ms + HOTEL_TIMEZONE_OFFSET_HOURS * 3600_000);
    const iso = eatDate.toISOString();
    const dateStr = iso.slice(0, 10);
    const timeStr = `${iso.slice(11, 16)} EAT`;
    return {
      dateStr,
      timeStr,
      full: `${dateStr} (${timeStr})`,
      exact: true,
    };
  }
  const cleanDate = fallbackDate || '-';
  return {
    dateStr: cleanDate,
    timeStr: fallbackTimeLabel,
    full: fallbackDate ? `${fallbackDate} (${fallbackTimeLabel})` : fallbackTimeLabel,
    exact: false,
  };
}

function resolveChargeDepartment(charge) {
  if (!charge || typeof charge !== 'object') return 'room';
  const rawDept = String(charge.department || charge.dept || '').trim().toLowerCase();
  if (rawDept === 'kitchen' || rawDept === 'bar' || rawDept === 'food' || rawDept === 'restaurant') return 'kitchen';
  if (rawDept === 'room' || rawDept === 'rooms' || rawDept === 'accommodation') return 'room';
  if (charge.kitchenSaleId) return 'kitchen';
  const desc = String(charge.description || '').toLowerCase();
  if (desc.includes('room') || desc.includes('tariff') || desc.includes('stayover') || desc.includes('night')) {
    return 'room';
  }
  return 'room';
}

function resolveChargeStatus(charge) {
  if (!charge || typeof charge !== 'object') return 'PENDING';
  const rawStatus = String(charge.status || '').trim().toUpperCase();
  if (rawStatus === 'PAID' || rawStatus === 'SETTLED') return 'PAID';
  if (rawStatus === 'PENDING' || rawStatus === 'UNPAID') return 'PENDING';
  if (charge.isSettled === true) return 'PAID';
  if (charge.isSettled === false) return 'PENDING';
  if (charge.paymentMethod && String(charge.paymentMethod).toUpperCase() !== 'PENDING') return 'PAID';
  const amt = Number(charge.amount) || 0;
  if (typeof charge.paidAmount === 'number' && amt > 0 && charge.paidAmount >= amt) return 'PAID';
  return 'PENDING';
}

function formatPaymentMethodLabel(p) {
  const rawMethod = String(p?.paymentMethod || p?.method || 'CASH').trim();
  const upper = rawMethod.toUpperCase();
  const carrier = String(
    p?.mobilePushDetails?.carrier ||
    p?.mobilePushDetails?.provider ||
    p?.mobilePushDetails?.network ||
    ''
  ).trim();
  if (upper === 'MOBILE' || upper === 'MOBILE MONEY' || carrier) {
    return `Mobile (${carrier || 'Network'})`;
  }
  if (upper === 'CASH') return 'Cash (TZS)';
  return rawMethod;
}

export function buildMasterInvoiceFilename(booking = {}, folio = null) {
  const f = parseRawFolioObject(folio, booking);
  const ref = String(
    booking?.bookingRef ||
    booking?.booking_ref ||
    f?.bookingRef ||
    f?.booking_ref ||
    f?.stayId ||
    'FOLIO'
  )
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  return `Ilongostan-Master-Invoice-${ref || 'FOLIO'}.pdf`;
}

export function normalizeMasterFolioData(bookingInput = {}, folioInput = null, hotel = null, extras = {}) {
  const rawFolio = parseRawFolioObject(folioInput, bookingInput);
  const bIn = bookingInput && typeof bookingInput === 'object' ? bookingInput : {};

  const mergedBooking = {
    ...bIn,
    bookingRef: bIn.bookingRef || bIn.booking_ref || rawFolio?.bookingRef || rawFolio?.booking_ref || rawFolio?.stayId || 'ILONGOSTAN',
    pmsBookingId: bIn.pmsBookingId || bIn.pms_booking_id || rawFolio?.stayId || 'LOCKED',
    roomName: bIn.roomName || bIn.room_name || rawFolio?.roomName || 'Assigned',
    roomFloor: bIn.roomFloor || bIn.room_floor || rawFolio?.roomFloor || '',
    roomTypeName: bIn.roomTypeName || bIn.room_type_name || rawFolio?.roomTypeName || '',
    guestName: bIn.guestName || bIn.guest_name || rawFolio?.customerName || rawFolio?.guestName || 'Valued Guest',
    guestPhone: bIn.guestPhone || bIn.guest_phone || rawFolio?.customerPhone || rawFolio?.guestPhone || '',
    guestEmail: bIn.guestEmail || bIn.guest_email || rawFolio?.customerEmail || rawFolio?.guestEmail || '',
    checkInDate: normalizeIsoDate(bIn.checkInDate || bIn.check_in_date || rawFolio?.checkInDate || rawFolio?.checkInBusinessDay) || '',
    checkOutDate: normalizeIsoDate(bIn.checkOutDate || bIn.check_out_date || rawFolio?.expectedCheckOutDate || rawFolio?.checkOutDate) || '',
    nights: Math.max(1, Number(bIn.nights || rawFolio?.totalNights || 1) || 1),
    pricePerNightTzs: Number(bIn.pricePerNightTzs ?? bIn.price_per_night_tzs ?? rawFolio?.nightlyRate ?? rawFolio?.pricePerNightTzs ?? 0) || 0,
    totalTzs: Number(bIn.totalTzs ?? bIn.total_tzs ?? 0) || 0,
    status: String(bIn.status || rawFolio?.status || 'checked_out').trim().toLowerCase(),
  };

  const b = normalizePdfBooking(mergedBooking, hotel, extras);
  const meta = resolvePdfBranchMeta(mergedBooking, hotel);
  const nights = Math.max(1, Number(rawFolio?.totalNights || b.nights || 1) || 1);
  const checkInDate = b.checkInDate || normalizeIsoDate(rawFolio?.checkInDate || rawFolio?.createdAt) || '-';
  const checkOutDate = b.checkOutDate || (checkInDate !== '-' ? addDaysIso(checkInDate, nights) : '') || '-';
  const stayId = String(rawFolio?.stayId || b.pmsBookingId || b.bookingRef || 'STAY').trim();

  const refClean = String(b.bookingRef || stayId || 'STAY').replace(/[^A-Za-z0-9_-]/g, '').toUpperCase();
  const rawInv = String(rawFolio?.invoiceNumber || extras?.invoiceNumber || '').trim();
  const invoiceNumber = rawInv
    ? (rawInv.toUpperCase().startsWith('FOLIO-') ? rawInv.toUpperCase() : `FOLIO-${rawInv.toUpperCase()}`)
    : `FOLIO-${refClean || 'STAY'}`;

  const checkedInTs =
    bIn.checkedInAt ||
    bIn.checked_in_at ||
    rawFolio?.checkedInAt ||
    rawFolio?.checkInTimestamp ||
    rawFolio?.checkinTimestamp ||
    rawFolio?.createdAt ||
    '';
  const checkedOutTs =
    bIn.checkedOutAt ||
    bIn.checked_out_at ||
    rawFolio?.checkoutTimestamp ||
    rawFolio?.checkOutTimestamp ||
    rawFolio?.checkedOutAt ||
    '';

  const checkInFallbackLabel = b.expectedArrivalTime
    ? `${b.expectedArrivalTime} EAT`
    : (b.lateNightNotice?.isSameDayImmediate ? 'Immediate (<06:00 EAT)' : '13:00 EAT');
  const checkOutPolicyTime = String(bIn.checkOutTime || bIn.hotel_check_out_time || hotel?.check_out_time || '10:00').trim();

  const checkInFmt = formatEatDateAndTime(checkedInTs, checkInDate, checkInFallbackLabel);
  const checkOutFmt = formatEatDateAndTime(checkedOutTs, checkOutDate, `Est. ${checkOutPolicyTime} EAT`);

  const isCheckedOut = Boolean(
    rawFolio?.status === 'checked_out' ||
    b.status === 'checked_out' ||
    checkedOutTs
  );
  const isCancelled = b.status === 'cancelled';
  const roomClearedLabel = isCheckedOut
    ? 'YES (Room Cleared / Vacated)'
    : (isCancelled ? 'CANCELLED (Released)' : 'NO (Active Stay / In-House)');

  const paymentState = String(bIn.paymentState || bIn.payment_state || '').trim().toLowerCase();
  const rawCharges = Array.isArray(rawFolio?.charges) ? rawFolio.charges : [];
  let charges = [];

  if (rawCharges.length > 0) {
    let roomIdx = 0;
    charges = rawCharges.map((c, idx) => {
      const dept = resolveChargeDepartment(c);
      const status = resolveChargeStatus(c);
      let bDay = normalizeIsoDate(c?.businessDay || c?.date);
      if (!bDay) {
        bDay = (dept === 'room' && /^\d{4}-\d{2}-\d{2}$/.test(checkInDate))
          ? (addDaysIso(checkInDate, roomIdx) || checkInDate)
          : checkInDate;
      }
      if (dept === 'room') roomIdx++;
      const desc = String(
        c?.description ||
        c?.itemName ||
        (dept === 'kitchen' ? 'Kitchen & Bar Item' : `Room ${b.roomName} - Night ${Math.max(1, roomIdx)}`)
      ).trim();
      return {
        id: String(c?.id || `chg-${idx + 1}`),
        businessDay: bDay || checkInDate,
        department: dept,
        description: desc,
        amount: Math.max(0, Math.round(Number(c?.amount ?? c?.price ?? 0) || 0)),
        status,
        settledPaymentMethod: c?.settledPaymentMethod || '',
        settledReceiptNumber: c?.settledReceiptNumber || '',
      };
    });
  } else {
    const totalExpected = Math.max(0, Math.round(b.totalTzs || nights * b.pricePerNightTzs));
    const perNight = b.pricePerNightTzs > 0 ? Math.round(b.pricePerNightTzs) : Math.round(totalExpected / nights);
    const defaultStatus = paymentState === 'paid' ? 'PAID' : 'PENDING';
    for (let i = 0; i < nights; i++) {
      const nightAmt = i === nights - 1
        ? Math.max(0, totalExpected - perNight * (nights - 1))
        : perNight;
      const nightDate = /^\d{4}-\d{2}-\d{2}$/.test(checkInDate)
        ? (addDaysIso(checkInDate, i) || checkInDate)
        : checkInDate;
      charges.push({
        id: `chg-room-${i + 1}`,
        businessDay: nightDate,
        department: 'room',
        description: `Room ${b.roomName}${b.roomTypeName ? ` (${b.roomTypeName})` : ''} - Night ${i + 1} of ${nights}`,
        amount: nightAmt,
        status: defaultStatus,
        settledPaymentMethod: defaultStatus === 'PAID' ? 'CASH' : '',
        settledReceiptNumber: '',
      });
    }
  }

  const rawPayments = Array.isArray(rawFolio?.payments) ? rawFolio.payments : [];
  const payments = rawPayments.map((p, idx) => ({
    id: String(p?.id || `pay-${idx + 1}`),
    businessDay: normalizeIsoDate(p?.businessDay || p?.date || p?.timestamp) || checkInDate,
    amount: Math.max(0, Math.round(Number(p?.amount || 0) || 0)),
    paymentMethod: String(p?.paymentMethod || p?.method || 'CASH').trim(),
    receiptNumber: String(p?.receiptNumber || p?.receipt || 'OK').trim(),
    mobilePhone: String(p?.mobilePhone || p?.mobilePushDetails?.phone || '').trim(),
    mobilePushDetails: p?.mobilePushDetails && typeof p.mobilePushDetails === 'object'
      ? p.mobilePushDetails
      : (p?.mobileCarrier || p?.mobilePhone
          ? { carrier: String(p.mobileCarrier || '').trim(), phone: String(p.mobilePhone || '').trim() }
          : null),
    notes: String(p?.notes || '').trim(),
    timestamp: String(p?.timestamp || '').trim(),
  }));

  const depositCredited = Math.max(0, Math.round(Number(rawFolio?.depositCredited ?? bIn.depositCredited ?? 0) || 0));

  let roomChargesTotal = 0;
  let roomPaid = 0;
  let roomPending = 0;
  let kitchenChargesTotal = 0;
  let kitchenPaid = 0;
  let kitchenPending = 0;

  for (const c of charges) {
    if (c.department === 'kitchen') {
      kitchenChargesTotal += c.amount;
      if (c.status === 'PAID') kitchenPaid += c.amount;
      else kitchenPending += c.amount;
    } else {
      roomChargesTotal += c.amount;
      if (c.status === 'PAID') roomPaid += c.amount;
      else roomPending += c.amount;
    }
  }

  const totalCharges = roomChargesTotal + kitchenChargesTotal;
  const directPayments = payments.reduce((sum, p) => sum + p.amount, 0);
  const paidFromCharges = roomPaid + kitchenPaid;
  const totalPaid = Math.max(directPayments + depositCredited, paidFromCharges);
  const balanceDue = Math.max(0, totalCharges - totalPaid);

  const unallocatedCredit = Math.max(0, totalPaid - paidFromCharges);
  const creditAppliedToRoom = Math.min(roomPending, unallocatedCredit);
  roomPending = Math.max(0, roomPending - creditAppliedToRoom);
  roomPaid += creditAppliedToRoom;
  const remainingCreditForKitchen = Math.max(0, unallocatedCredit - creditAppliedToRoom);
  const creditAppliedToKitchen = Math.min(kitchenPending, remainingCreditForKitchen);
  kitchenPending = Math.max(0, kitchenPending - creditAppliedToKitchen);
  kitchenPaid += creditAppliedToKitchen;

  // Build normalized payments table rows (including deposit & any charge-settled gap if explicit payments array omitted)
  const paymentRows = [];
  if (depositCredited > 0) {
    paymentRows.push({
      date: checkInDate || 'Check-In',
      description: 'Pre-Paid Advance Deposit',
      method: 'FOLIO CREDIT',
      amount: depositCredited,
      status: 'Applied',
    });
  }
  for (const p of payments) {
    const mobilePhone = String(p.mobilePushDetails?.phone || p.mobilePushDetails?.phoneNumber || p.mobilePhone || '').trim();
    const mobileCarrier = String(
      p.mobilePushDetails?.carrier ||
      p.mobilePushDetails?.provider ||
      p.mobilePushDetails?.network ||
      ''
    ).trim();
    const payerSuffix = mobilePhone
      ? ` (Payer: ${b.guestName} - ${mobilePhone}${mobileCarrier ? ` ${mobileCarrier}` : ''})`
      : '';
    paymentRows.push({
      date: p.businessDay || checkInDate,
      description: `Settlement (Receipt ${p.receiptNumber || 'OK'})${payerSuffix}`,
      method: formatPaymentMethodLabel(p),
      amount: p.amount,
      status: 'Settled',
    });
  }
  if (paidFromCharges > directPayments + depositCredited) {
    const gapAmt = paidFromCharges - (directPayments + depositCredited);
    if (gapAmt > 0) {
      paymentRows.push({
        date: checkOutFmt.dateStr || checkInDate,
        description: `Front-Desk Stay Settlement (${b.bookingRef})`,
        method: 'Reception Settlement',
        amount: gapAmt,
        status: 'Settled',
      });
    }
  }

  // Payer line matching HOTEL MASTER GUEST STAY FOLIO INVOICE
  const firstMobile = payments.find(
    p => p.mobilePushDetails || /mobile|m-pesa|airtel|yas|mixx|tigo/i.test(p.paymentMethod)
  );
  const mobilePhone = String(firstMobile?.mobilePushDetails?.phone || firstMobile?.mobilePushDetails?.phoneNumber || firstMobile?.mobilePhone || '').trim();
  const mobileCarrier = String(
    firstMobile?.mobilePushDetails?.carrier ||
    firstMobile?.mobilePushDetails?.provider ||
    firstMobile?.mobilePushDetails?.network ||
    ''
  ).trim();
  const payerText = mobilePhone
    ? `${b.guestName} - ${mobilePhone} (${mobileCarrier || 'Mobile'})`
    : (b.guestPhone ? `${b.guestName} (${b.guestPhone})` : b.guestName);

  const filename = buildMasterInvoiceFilename(b, rawFolio);

  return {
    booking: {
      ...b,
      checkInDate,
      checkOutDate,
      nights,
      hotelId: b.hotelId || meta.lodgeId,
      hotelSlug: b.hotelSlug || meta.slug,
      hotelName: b.hotelName || meta.name,
      hotelAddress: b.hotelAddress || meta.address,
      hotelPhone: b.hotelPhone || meta.phone,
      hotelWhatsapp: b.hotelWhatsapp || meta.whatsapp,
    },
    stayId,
    invoiceNumber,
    filename,
    isCheckedOut,
    isCancelled,
    roomClearedLabel,
    checkInDisplay: checkInFmt.full,
    checkOutDisplay: checkOutFmt.full,
    checkInTimeEat: checkInFmt.timeStr,
    checkOutTimeEat: checkOutFmt.timeStr,
    payerText,
    depositCredited,
    charges,
    payments,
    paymentRows,
    totals: {
      totalCharges,
      totalPaid,
      balanceDue,
      roomChargesTotal,
      roomPaid,
      roomPending,
      kitchenChargesTotal,
      kitchenPaid,
      kitchenPending,
    },
  };
}

/**
 * Generates a pure zero-dependency, multi-page ISO 32000-1 PDF 1.4 Master Guest Stay Folio Invoice
 * matching Ilongostan Lodge luxury daylight hospitality standards and HOTEL PMS folio totals.
 */
export function generateMasterStayInvoicePdf(bookingInput = {}, folioInput = null, hotel = null, extras = {}) {
  const data = normalizeMasterFolioData(bookingInput, folioInput, hotel, extras);
  const { booking: b, totals, charges, paymentRows } = data;
  const publicOrigin = String(extras?.publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const publicHost = publicOrigin.replace(/^https?:\/\//, '');

  const pages = [];
  let ops = null;
  let links = null;

  const registerLink = (x, top, w, h, uri, pad = 2) => {
    if (!uri || !links) return;
    links.push({
      x1: Math.max(0, x - pad),
      y1: Math.max(0, topY(top + h + pad)),
      x2: Math.min(PAGE_W, x + w + pad),
      y2: Math.min(PAGE_H, topY(top - pad)),
      uri,
    });
  };

  const rectFill = (x, top, w, h, rgb) => {
    ops.push(`${rgbFill(rgb)} ${fmtPt(x)} ${fmtPt(topY(top + h))} ${fmtPt(w)} ${fmtPt(h)} re f`);
  };

  const hLine = (x1, x2, top, rgb, lineW = 0.75) => {
    const y = fmtPt(topY(top));
    ops.push(`${fmtPt(lineW)} w ${rgbStroke(rgb)} ${fmtPt(x1)} ${y} m ${fmtPt(x2)} ${y} l S`);
  };

  const vLine = (x, top1, top2, rgb, lineW = 0.75) => {
    const xf = fmtPt(x);
    ops.push(`${fmtPt(lineW)} w ${rgbStroke(rgb)} ${xf} ${fmtPt(topY(top1))} m ${xf} ${fmtPt(topY(top2))} l S`);
  };

  const roundRectPath = (x, top, w, h, r) => {
    const rad = Math.min(r, w / 2, h / 2);
    const xL = x;
    const xR = x + w;
    const yB = topY(top + h);
    const yT = topY(top);
    const k = 0.55228475 * rad;
    return [
      `${(xL + rad).toFixed(2)} ${yT.toFixed(2)} m`,
      `${(xR - rad).toFixed(2)} ${yT.toFixed(2)} l`,
      `${(xR - rad + k).toFixed(2)} ${yT.toFixed(2)} ${xR.toFixed(2)} ${(yT - rad + k).toFixed(2)} ${xR.toFixed(2)} ${(yT - rad).toFixed(2)} c`,
      `${xR.toFixed(2)} ${(yB + rad).toFixed(2)} l`,
      `${xR.toFixed(2)} ${(yB + rad - k).toFixed(2)} ${(xR - rad + k).toFixed(2)} ${yB.toFixed(2)} ${(xR - rad).toFixed(2)} ${yB.toFixed(2)} c`,
      `${(xL + rad).toFixed(2)} ${yB.toFixed(2)} l`,
      `${(xL + rad - k).toFixed(2)} ${yB.toFixed(2)} ${xL.toFixed(2)} ${(yB + rad - k).toFixed(2)} ${xL.toFixed(2)} ${(yB + rad).toFixed(2)} c`,
      `${xL.toFixed(2)} ${(yT - rad).toFixed(2)} l`,
      `${xL.toFixed(2)} ${(yT - rad + k).toFixed(2)} ${(xL + rad - k).toFixed(2)} ${yT.toFixed(2)} ${(xL + rad).toFixed(2)} ${yT.toFixed(2)} c`,
      'h',
    ].join(' ');
  };

  const roundTopBandPath = (x, top, w, h, r) => {
    const rad = Math.min(r, w / 2, h);
    const xL = x;
    const xR = x + w;
    const yB = topY(top + h);
    const yT = topY(top);
    const k = 0.55228475 * rad;
    return [
      `${(xL + rad).toFixed(2)} ${yT.toFixed(2)} m`,
      `${(xR - rad).toFixed(2)} ${yT.toFixed(2)} l`,
      `${(xR - rad + k).toFixed(2)} ${yT.toFixed(2)} ${xR.toFixed(2)} ${(yT - rad + k).toFixed(2)} ${xR.toFixed(2)} ${(yT - rad).toFixed(2)} c`,
      `${xR.toFixed(2)} ${yB.toFixed(2)} l`,
      `${xL.toFixed(2)} ${yB.toFixed(2)} l`,
      `${xL.toFixed(2)} ${(yT - rad).toFixed(2)} l`,
      `${xL.toFixed(2)} ${(yT - rad + k).toFixed(2)} ${(xL + rad - k).toFixed(2)} ${yT.toFixed(2)} ${(xL + rad).toFixed(2)} ${yT.toFixed(2)} c`,
      'h',
    ].join(' ');
  };

  const roundBottomBandPath = (x, top, w, h, r) => {
    const rad = Math.min(r, w / 2, h);
    const xL = x;
    const xR = x + w;
    const yB = topY(top + h);
    const yT = topY(top);
    const k = 0.55228475 * rad;
    return [
      `${xL.toFixed(2)} ${yT.toFixed(2)} m`,
      `${xR.toFixed(2)} ${yT.toFixed(2)} l`,
      `${xR.toFixed(2)} ${(yB + rad).toFixed(2)} l`,
      `${xR.toFixed(2)} ${(yB + rad - k).toFixed(2)} ${(xR - rad + k).toFixed(2)} ${yB.toFixed(2)} ${(xR - rad).toFixed(2)} ${yB.toFixed(2)} c`,
      `${(xL + rad).toFixed(2)} ${yB.toFixed(2)} l`,
      `${(xL + rad - k).toFixed(2)} ${yB.toFixed(2)} ${xL.toFixed(2)} ${(yB + rad - k).toFixed(2)} ${xL.toFixed(2)} ${(yB + rad).toFixed(2)} c`,
      'h',
    ].join(' ');
  };

  const roundRectFill = (x, top, w, h, r, rgb) => {
    ops.push(`${rgbFill(rgb)} ${roundRectPath(x, top, w, h, r)} f`);
  };

  const roundRectFillStroke = (x, top, w, h, r, fillRgb, strokeRgb, lineW = 0.85) => {
    ops.push(`${lineW.toFixed(2)} w ${rgbFill(fillRgb)} ${rgbStroke(strokeRgb)} ${roundRectPath(x, top, w, h, r)} B`);
  };

  const roundTopBandFill = (x, top, w, h, r, rgb) => {
    ops.push(`${rgbFill(rgb)} ${roundTopBandPath(x, top, w, h, r)} f`);
  };

  const roundBottomBandFill = (x, top, w, h, r, rgb) => {
    ops.push(`${rgbFill(rgb)} ${roundBottomBandPath(x, top, w, h, r)} f`);
  };

  const circleFill = (cx, cTop, radius, rgb) => {
    const cy = topY(cTop);
    const k = 0.55228475 * radius;
    ops.push(
      `${rgbFill(rgb)} ` +
      `${cx.toFixed(2)} ${(cy + radius).toFixed(2)} m ` +
      `${(cx + k).toFixed(2)} ${(cy + radius).toFixed(2)} ${(cx + radius).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx + radius).toFixed(2)} ${cy.toFixed(2)} c ` +
      `${(cx + radius).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx + k).toFixed(2)} ${(cy - radius).toFixed(2)} ${cx.toFixed(2)} ${(cy - radius).toFixed(2)} c ` +
      `${(cx - k).toFixed(2)} ${(cy - radius).toFixed(2)} ${(cx - radius).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx - radius).toFixed(2)} ${cy.toFixed(2)} c ` +
      `${(cx - radius).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx - k).toFixed(2)} ${(cy + radius).toFixed(2)} ${cx.toFixed(2)} ${(cy + radius).toFixed(2)} c f`
    );
  };

  const drawCheckmark = (cx, cTop, size, rgb) => {
    const x1 = cx - size * 0.45;
    const y1 = topY(cTop + size * 0.02);
    const x2 = cx - size * 0.10;
    const y2 = topY(cTop + size * 0.36);
    const x3 = cx + size * 0.48;
    const y3 = topY(cTop - size * 0.34);
    ops.push(`1.45 w 1 J 1 j ${rgbStroke(rgb)} ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l ${x3.toFixed(2)} ${y3.toFixed(2)} l S 0 J 0 j`);
  };

  const drawAlertMark = (cx, cTop, size, rgb) => {
    const yTop = topY(cTop - size * 0.44);
    const yMid = topY(cTop + size * 0.14);
    ops.push(`1.55 w 1 J ${rgbStroke(rgb)} ${cx.toFixed(2)} ${yTop.toFixed(2)} m ${cx.toFixed(2)} ${yMid.toFixed(2)} l S 0 J`);
    circleFill(cx, cTop + size * 0.40, 0.9, rgb);
  };

  const drawBedEmblem = (crestX, crestTop, crestSize, rgb) => {
    const bw = 24.0;
    const bh = 14.6;
    const bx = crestX + (crestSize - bw) / 2;
    const by = crestTop + (crestSize - bh) / 2;
    roundRectFill(bx, by, 3.6, bh, 1.3, rgb);
    roundRectFill(bx + 2.5, by + 8.5, bw - 2.5, 3.3, 1.0, rgb);
    roundRectFill(bx + bw - 4.4, by + 9.4, 4.4, 5.2, 1.2, rgb);
    circleFill(bx + 6.9, by + 5.1, 2.25, rgb);
    roundRectFill(bx + 9.9, by + 3.6, bw - 9.9, 4.1, 1.8, rgb);
  };

  const drawRawText = (clean, x, baselineTop, fontKey, size, rgb) => {
    if (!clean) return;
    const safe = (clean.includes('\\') || clean.includes('(') || clean.includes(')'))
      ? clean.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
      : clean;
    ops.push(`BT /${fontKey} ${fmtPt(size)} Tf ${rgbFill(rgb)} 1 0 0 1 ${fmtPt(x)} ${fmtPt(topY(baselineTop))} Tm (${safe}) Tj ET`);
  };

  const drawText = (text, x, baselineTop, fontKey, size, rgb) => {
    drawRawText(sanitizePdfText(text), x, baselineTop, fontKey, size, rgb);
  };

  const drawTextRight = (text, rightX, baselineTop, fontKey, size, rgb) => {
    const clean = sanitizePdfText(text);
    const w = measureSanitizedWidth(clean, fontKey, size);
    drawRawText(clean, rightX - w, baselineTop, fontKey, size, rgb);
  };

  const drawTextCenter = (text, centerX, baselineTop, fontKey, size, rgb) => {
    const clean = sanitizePdfText(text);
    const w = measureSanitizedWidth(clean, fontKey, size);
    drawRawText(clean, centerX - w / 2, baselineTop, fontKey, size, rgb);
  };

  const hasPendingBalance = totals.balanceDue > 0;
  const statusLabel = hasPendingBalance
    ? 'BALANCE DUE'
    : (data.isCheckedOut ? 'SETTLED - CHECKED OUT' : 'SETTLED');
  const pillFill = hasPendingBalance ? ROSE_BG : EMERALD_BG;
  const pillBorder = hasPendingBalance ? ROSE_BDR : EMERALD_BDR;
  const pillInk = hasPendingBalance ? ROSE_INK : EMERALD_INK;

  const startNewPage = (isContinuation = false) => {
    const page = { ops: [], links: [] };
    pages.push(page);
    ops = page.ops;
    links = page.links;

    // Pure White Base + Luminous Top Gold Ribbon on EVERY page
    rectFill(0, 0, PAGE_W, PAGE_H, WHITE);
    rectFill(0, 0, PAGE_W, 5.0, GOLD);
    rectFill(0, 5.0, PAGE_W, 1.5, GOLD_LIGHT);

    if (!isContinuation) {
      // Full Luxury Letterhead (Page 1)
      const crestX = MARGIN_X;
      const crestTop = 20;
      const crestSize = 44;
      roundRectFill(crestX + 1.5, crestTop + 1.5, crestSize, crestSize, 9, SHADOW_TINT);
      roundRectFillStroke(crestX, crestTop, crestSize, crestSize, 9, CHAMPAGNE, GOLD, 1.3);
      roundRectFillStroke(crestX + 3.5, crestTop + 3.5, crestSize - 7, crestSize - 7, 6, GOLD_SOFT_BG, GOLD_BORDER, 0.65);
      drawBedEmblem(crestX, crestTop, crestSize, NAVY);

      const brandX = crestX + crestSize + 13;
      drawText('ILONGOSTAN LODGE', brandX, 35.5, 'F4', 19.2, NAVY);
      const branchLine = `${b.hotelName}  |  ${b.hotelAddress}  |  Tel: ${b.hotelPhone}`;
      drawText(clipTextToWidth(branchLine, 290, 'F2', 7.3), brandX, 49.0, 'F2', 7.3, GOLD_INK);
      drawText('MASTER GUEST STAY FOLIO INVOICE', brandX, 62.5, 'F2', 8.2, NAVY);

      const pillTextW = measureTextWidth(statusLabel, 'F2', 7.8);
      const pillW = Math.max(106, pillTextW + 32);
      const pillH = 22;
      const pillX = PAGE_W - MARGIN_X - pillW;
      const pillTop = 20;
      roundRectFillStroke(pillX, pillTop, pillW, pillH, 11, pillFill, pillBorder, 1.0);
      circleFill(pillX + 13, pillTop + pillH / 2, 5.2, pillBorder);
      if (hasPendingBalance) {
        drawAlertMark(pillX + 13, pillTop + pillH / 2, 5.2, WHITE);
      } else {
        drawCheckmark(pillX + 13, pillTop + pillH / 2, 5.2, WHITE);
      }
      drawText(statusLabel, pillX + 23, pillTop + 13.8, 'F2', 7.8, pillInk);

      drawTextRight(`Invoice #${data.invoiceNumber}`, PAGE_W - MARGIN_X, 55.5, 'F2', 7.6, NAVY);
      drawTextRight(`Booking Ref ${b.bookingRef}`, PAGE_W - MARGIN_X, 65.5, 'F1', 7.2, SLATE_500);

      hLine(MARGIN_X, MARGIN_X + 150, 76, GOLD, 1.6);
      hLine(MARGIN_X + 150, PAGE_W - MARGIN_X, 76, BORDER, 0.8);
      return 88;
    }

    // Compact Continuation Letterhead (Page 2+)
    roundRectFill(MARGIN_X, 18, 3.5, 22, 1.5, GOLD);
    drawText('ILONGOSTAN LODGE  |  MASTER GUEST STAY FOLIO INVOICE', MARGIN_X + 10, 27.5, 'F4', 10.5, NAVY);
    drawText(
      clipTextToWidth(`${b.hotelName}  |  Guest: ${b.guestName}  |  Room ${b.roomName}`, 320, 'F1', 7.5),
      MARGIN_X + 10,
      38.5,
      'F1',
      7.5,
      SLATE_700
    );
    drawTextRight(`Invoice #${data.invoiceNumber}`, PAGE_W - MARGIN_X, 27.5, 'F2', 8.0, GOLD_INK);
    drawTextRight(statusLabel, PAGE_W - MARGIN_X, 38.5, 'F2', 7.4, pillInk);
    hLine(MARGIN_X, PAGE_W - MARGIN_X, 49, BORDER, 0.8);
    return 60;
  };

  const drawSectionHeader = (cursorY, title, badgeText = '') => {
    roundRectFill(MARGIN_X, cursorY + 1, 3.5, 13, 1.5, GOLD);
    drawText(title, MARGIN_X + 10, cursorY + 11.2, 'F2', 9.0, NAVY);
    if (badgeText) {
      const bw = measureTextWidth(badgeText, 'F2', 7.0) + 14;
      roundRectFillStroke(PAGE_W - MARGIN_X - bw, cursorY - 1, bw, 16, 8, CHAMPAGNE, GOLD_BORDER, 0.75);
      drawTextCenter(badgeText, PAGE_W - MARGIN_X - bw / 2, cursorY + 9.8, 'F2', 7.0, GOLD_INK);
    }
    return cursorY + 20;
  };

  // Generic Auto-Paginating Table Renderer
  const renderPaginatedTable = ({
    startY,
    sectionTitle,
    badgeText,
    columns,
    rows,
    headerFill = NAVY,
    headerInk = WHITE,
    striped = true,
  }) => {
    let cursorY = startY;
    const thH = 21;
    const baseRowH = 20;
    const twoLineRowH = 29;
    const minNeeded = 20 + thH + baseRowH + 8;

    if (cursorY + minNeeded > PAGE_BOTTOM_Y) {
      cursorY = startNewPage(true);
    }

    cursorY = drawSectionHeader(cursorY, sectionTitle, badgeText);

    let rowIndex = 0;
    let chunkNumber = 0;

    while (rowIndex < rows.length) {
      if (chunkNumber > 0) {
        cursorY = startNewPage(true);
        cursorY = drawSectionHeader(cursorY, `${sectionTitle} (CONTINUED)`, badgeText);
      }

      const tableTop = cursorY;
      // Draw Table Header Band (top rounded)
      roundTopBandFill(MARGIN_X, tableTop, CONTENT_W, thH, 7, headerFill);
      for (const col of columns) {
        if (col.align === 'right') {
          drawTextRight(col.label, col.x, tableTop + 13.8, 'F2', 7.2, headerInk);
        } else {
          drawText(col.label, col.x, tableTop + 13.8, 'F2', 7.2, headerInk);
        }
      }

      let curRowTop = tableTop + thH;
      const chunkStartIdx = rowIndex;
      const colCount = columns.length;

      while (rowIndex < rows.length) {
        const row = rows[rowIndex];
        const preparedCells = new Array(colCount);
        let hasWrapped = false;

        for (let ci = 0; ci < colCount; ci++) {
          const col = columns[ci];
          const cell = row[ci] || {};
          const text = String(cell.text ?? '');
          const fontKey = cell.font || 'F1';
          const fontSize = cell.size || 7.9;
          const rgb = cell.rgb || INK;
          if (col.wrap && col.maxW) {
            const lines = wrapTextToWidth(text, col.maxW, fontKey, fontSize, 2);
            if (lines.length > 1) hasWrapped = true;
            preparedCells[ci] = { lines: lines.length ? lines : ['-'], fontKey, fontSize, rgb };
          } else {
            const single = col.maxW ? clipTextToWidth(text, col.maxW, fontKey, fontSize) : sanitizePdfText(text);
            preparedCells[ci] = { lines: [single], fontKey, fontSize, rgb };
          }
        }

        const rowH = hasWrapped ? twoLineRowH : baseRowH;

        if (curRowTop + rowH > PAGE_BOTTOM_Y && rowIndex > chunkStartIdx) {
          break;
        }

        if (striped && (rowIndex % 2 === 1)) {
          rectFill(MARGIN_X + 0.5, curRowTop, CONTENT_W - 1, rowH, PEARL_BG);
        }

        for (let ci = 0; ci < colCount; ci++) {
          const col = columns[ci];
          const cell = preparedCells[ci];
          if (cell.lines.length > 1) {
            const b1 = curRowTop + 11.0;
            const b2 = curRowTop + 21.0;
            const l0 = cell.lines[0];
            const l1 = cell.lines[1];
            if (col.align === 'right') {
              drawRawText(l0, col.x - measureSanitizedWidth(l0, cell.fontKey, cell.fontSize), b1, cell.fontKey, cell.fontSize, cell.rgb);
              drawRawText(l1, col.x - measureSanitizedWidth(l1, cell.fontKey, cell.fontSize), b2, cell.fontKey, cell.fontSize, cell.rgb);
            } else {
              drawRawText(l0, col.x, b1, cell.fontKey, cell.fontSize, cell.rgb);
              drawRawText(l1, col.x, b2, cell.fontKey, cell.fontSize, cell.rgb);
            }
          } else {
            const baseline = curRowTop + rowH / 2 + 2.8;
            const l0 = cell.lines[0];
            if (col.align === 'right') {
              drawRawText(l0, col.x - measureSanitizedWidth(l0, cell.fontKey, cell.fontSize), baseline, cell.fontKey, cell.fontSize, cell.rgb);
            } else {
              drawRawText(l0, col.x, baseline, cell.fontKey, cell.fontSize, cell.rgb);
            }
          }
        }

        curRowTop += rowH;
        rowIndex++;
        if (rowIndex < rows.length && curRowTop + baseRowH <= PAGE_BOTTOM_Y) {
          hLine(MARGIN_X + 6, PAGE_W - MARGIN_X - 6, curRowTop, BORDER, 0.45);
        }
      }

      const tableH = curRowTop - tableTop;
      ops.push(`0.85 w ${rgbStroke(BORDER)} ${roundRectPath(MARGIN_X, tableTop, CONTENT_W, tableH, 7)} S`);
      cursorY = curRowTop;
      chunkNumber++;
    }

    return cursorY;
  };

  // =========================================================================
  // PAGE 1 LAYOUT
  // =========================================================================
  let cursorY = startNewPage(false);

  // b) STAY & CLEARANCE METADATA CARD
  const metaCardH = 136;
  roundRectFill(MARGIN_X + 1.5, cursorY + 2, CONTENT_W, metaCardH, 8, SHADOW_TINT);
  roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, metaCardH, 8, WHITE, BORDER, 0.9);
  roundTopBandFill(MARGIN_X, cursorY, CONTENT_W, 33, 8, CHAMPAGNE);
  roundTopBandFill(MARGIN_X, cursorY, CONTENT_W, 3.2, 8, GOLD);
  hLine(MARGIN_X, PAGE_W - MARGIN_X, cursorY + 33, GOLD_LIGHT, 0.75);

  drawText('STAY FOLIO & BOOKING REFERENCE:', MARGIN_X + 12, cursorY + 14.5, 'F2', 6.8, GOLD_INK);
  const refBanner = (data.stayId && data.stayId !== b.bookingRef && data.stayId !== 'LOCKED')
    ? `${b.bookingRef}   |   Stay ID: ${data.stayId}`
    : b.bookingRef;
  drawText(clipTextToWidth(refBanner, 360, 'F3', 9.2), MARGIN_X + 12, cursorY + 26.5, 'F3', 9.2, NAVY);

  const stayPillTxt = `${b.nights} NIGHT${b.nights > 1 ? 'S' : ''}  |  ${b.guestsCount} GUEST${b.guestsCount > 1 ? 'S' : ''}`;
  const stayPillW = measureTextWidth(stayPillTxt, 'F2', 7.1) + 16;
  roundRectFillStroke(PAGE_W - MARGIN_X - 12 - stayPillW, cursorY + 8, stayPillW, 18, 9, WHITE, GOLD_BORDER, 0.8);
  drawTextCenter(stayPillTxt, PAGE_W - MARGIN_X - 12 - stayPillW / 2, cursorY + 19.8, 'F2', 7.1, GOLD_INK);

  const col1X = MARGIN_X + 12;
  const col2X = MARGIN_X + 276;
  const col1MaxW = col2X - col1X - 14;
  const col2MaxW = PAGE_W - MARGIN_X - 12 - col2X;
  const drawMetaPair = (x, top, label, primary, secondary = '', primaryRgb = INK, maxW = col1MaxW) => {
    drawText(label, x, top, 'F2', 6.6, SLATE_500);
    drawText(clipTextToWidth(primary, maxW, 'F2', 8.8), x, top + 11.8, 'F2', 8.8, primaryRgb);
    if (secondary) {
      drawText(clipTextToWidth(secondary, maxW, 'F1', 7.3), x, top + 21.8, 'F1', 7.3, SLATE_700);
    }
  };

  const guestContact = [b.guestPhone, b.guestEmail].filter(Boolean).join('  |  ') || 'Direct Stay';
  const roomCat = [b.roomTypeName, b.roomFloor].filter(Boolean).join(' - ') || 'Assigned Room';

  drawMetaPair(col1X, cursorY + 46, 'GUEST NAME & CONTACT', b.guestName, guestContact, INK, col1MaxW);
  drawMetaPair(col2X, cursorY + 46, 'ROOM & FLOOR / CATEGORY', `Room ${b.roomName}`, roomCat, INK, col2MaxW);

  drawMetaPair(col1X, cursorY + 79, 'CHECK-IN DATE & TIME (EAT)', data.checkInDisplay, '', NAVY, col1MaxW);
  drawMetaPair(col2X, cursorY + 79, 'CHECK-OUT DATE & TIME (EAT)', data.checkOutDisplay, '', NAVY, col2MaxW);

  drawMetaPair(col1X, cursorY + 109, 'PAYER NAME', data.payerText, '', INK, col1MaxW);
  drawMetaPair(
    col2X,
    cursorY + 109,
    'ROOM CLEARED',
    data.roomClearedLabel,
    '',
    data.isCheckedOut ? EMERALD_INK : (data.isCancelled ? ROSE_INK : GOLD_INK),
    col2MaxW
  );

  cursorY += metaCardH + 10;

  // c) 3-COLUMN FINANCIAL SUMMARY CARD + SECTION PENDING BREAKDOWN
  const sumCardH = 82;
  const topBandH = 56;
  const thirdW = CONTENT_W / 3;
  roundRectFill(MARGIN_X + 1.5, cursorY + 2, CONTENT_W, sumCardH, 8, SHADOW_TINT);
  roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, sumCardH, 8, WHITE, BORDER, 0.9);
  roundTopBandFill(MARGIN_X, cursorY, CONTENT_W, topBandH, 8, PEARL_BG);
  vLine(MARGIN_X + thirdW, cursorY + 8, cursorY + topBandH - 8, BORDER, 0.65);
  vLine(MARGIN_X + thirdW * 2, cursorY + 8, cursorY + topBandH - 8, BORDER, 0.65);

  drawText('TOTAL STAY CHARGES', MARGIN_X + 14, cursorY + 18, 'F2', 7.0, SLATE_500);
  drawText(formatTzs(totals.totalCharges), MARGIN_X + 14, cursorY + 38, 'F4', 14.0, NAVY);

  drawText('TOTAL PAID / CREDITED', MARGIN_X + thirdW + 14, cursorY + 18, 'F2', 7.0, SLATE_500);
  drawText(formatTzs(totals.totalPaid), MARGIN_X + thirdW + 14, cursorY + 38, 'F4', 14.0, EMERALD_INK);

  drawText('NET BALANCE DUE', MARGIN_X + thirdW * 2 + 14, cursorY + 18, 'F2', 7.0, SLATE_500);
  drawText(
    formatTzs(totals.balanceDue),
    MARGIN_X + thirdW * 2 + 14,
    cursorY + 38,
    'F4',
    14.0,
    totals.balanceDue > 0 ? ROSE_INK : EMERALD_INK
  );

  const breakTop = cursorY + topBandH;
  const breakH = sumCardH - topBandH;
  roundBottomBandFill(MARGIN_X, breakTop, CONTENT_W, breakH, 8, totals.balanceDue > 0 ? GOLD_SOFT_BG : CHAMPAGNE);
  hLine(MARGIN_X, PAGE_W - MARGIN_X, breakTop, GOLD_LIGHT, 0.75);
  const kitchenPendingLabel = totals.kitchenPending > 0
    ? formatTzs(totals.kitchenPending)
    : 'TZS 0 (No Kitchen Pending)';
  const breakdownLine = `SECTION PENDING BREAKDOWN:   ROOM PENDING: ${formatTzs(totals.roomPending)}   |   KITCHEN PENDING: ${kitchenPendingLabel}`;
  drawText(clipTextToWidth(breakdownLine, CONTENT_W - 24, 'F2', 7.6), MARGIN_X + 12, breakTop + 16.5, 'F2', 7.6, GOLD_INK);
  ops.push(`0.90 w ${rgbStroke(BORDER)} ${roundRectPath(MARGIN_X, cursorY, CONTENT_W, sumCardH, 8)} S`);

  cursorY += sumCardH + 12;

  // d) DEPARTMENT SECTION SUMMARY (ROOM vs. KITCHEN)
  cursorY = renderPaginatedTable({
    startY: cursorY,
    sectionTitle: 'DEPARTMENT SECTION SUMMARY (ROOM vs. KITCHEN)',
    badgeText: '2 DEPARTMENTS',
    headerFill: TABLE_DEPT_HDR,
    headerInk: WHITE,
    striped: false,
    columns: [
      { label: 'DEPARTMENT SECTION', x: MARGIN_X + 10, maxW: 185 },
      { label: 'TOTAL CHARGES', x: MARGIN_X + 286, align: 'right', maxW: 85 },
      { label: 'PAID / SETTLED', x: MARGIN_X + 388, align: 'right', maxW: 88 },
      { label: 'PENDING BALANCE', x: PAGE_W - MARGIN_X - 10, align: 'right', maxW: 118 },
    ],
    rows: [
      [
        { text: 'ROOM ACCOMMODATION', font: 'F2', size: 8.0, rgb: NAVY },
        { text: formatTzs(totals.roomChargesTotal), font: 'F1', size: 8.0, rgb: INK },
        { text: formatTzs(totals.roomPaid), font: 'F1', size: 8.0, rgb: EMERALD_INK },
        {
          text: totals.roomPending > 0 ? `${formatTzs(totals.roomPending)} (ROOM PENDING)` : 'TZS 0 (Settled)',
          font: 'F2',
          size: 7.7,
          rgb: totals.roomPending > 0 ? ROSE_INK : EMERALD_INK,
        },
      ],
      [
        { text: 'KITCHEN & BAR', font: 'F2', size: 8.0, rgb: NAVY },
        { text: formatTzs(totals.kitchenChargesTotal), font: 'F1', size: 8.0, rgb: INK },
        { text: formatTzs(totals.kitchenPaid), font: 'F1', size: 8.0, rgb: EMERALD_INK },
        {
          text: totals.kitchenPending > 0 ? `${formatTzs(totals.kitchenPending)} (KITCHEN PENDING)` : 'TZS 0 (No Kitchen Pending)',
          font: 'F2',
          size: 7.7,
          rgb: totals.kitchenPending > 0 ? ROSE_INK : SLATE_700,
        },
      ],
    ],
  });

  cursorY += 12;

  // e) ITEMIZED STAY CHARGES & INCIDENTALS (auto-paginating)
  cursorY = renderPaginatedTable({
    startY: cursorY,
    sectionTitle: 'ITEMIZED STAY CHARGES & INCIDENTALS',
    badgeText: `${charges.length} LINE ITEM${charges.length === 1 ? '' : 'S'}`,
    headerFill: TABLE_CHARGES_HDR,
    headerInk: WHITE,
    striped: true,
    columns: [
      { label: 'DATE', x: MARGIN_X + 10, maxW: 66 },
      { label: 'DESCRIPTION', x: MARGIN_X + 82, maxW: 206, wrap: true },
      { label: 'DEPT', x: MARGIN_X + 298, maxW: 54 },
      { label: 'AMOUNT (TZS)', x: MARGIN_X + 432, align: 'right', maxW: 76 },
      { label: 'STATUS', x: PAGE_W - MARGIN_X - 10, align: 'right', maxW: 84 },
    ],
    rows: charges.map(c => {
      const deptUpper = c.department.toUpperCase();
      const isPaid = c.status === 'PAID';
      return [
        { text: c.businessDay || b.checkInDate, font: 'F1', size: 7.7, rgb: SLATE_700 },
        { text: c.description, font: 'F1', size: 7.9, rgb: INK },
        { text: deptUpper, font: 'F2', size: 7.4, rgb: deptUpper === 'KITCHEN' ? GOLD_INK : NAVY },
        { text: formatTzs(c.amount), font: 'F2', size: 7.9, rgb: INK },
        {
          text: isPaid ? 'PAID' : `PENDING (${deptUpper})`,
          font: 'F2',
          size: 7.3,
          rgb: isPaid ? EMERALD_INK : ROSE_INK,
        },
      ];
    }),
  });

  cursorY += 12;

  // f) PAYMENTS & CREDITS RECORDED (auto-paginating)
  const displayPaymentRows = paymentRows.length > 0
    ? paymentRows
    : [{
        date: b.checkInDate || '-',
        description: 'No direct payments or advance credits recorded on folio',
        method: 'Pay at Reception',
        amount: 0,
        status: totals.balanceDue > 0 ? 'Pending' : 'Settled',
      }];

  cursorY = renderPaginatedTable({
    startY: cursorY,
    sectionTitle: 'PAYMENTS & CREDITS RECORDED',
    badgeText: `${paymentRows.length} PAYMENT${paymentRows.length === 1 ? '' : 'S'}`,
    headerFill: TABLE_PAYMENTS_HDR,
    headerInk: WHITE,
    striped: true,
    columns: [
      { label: 'DATE', x: MARGIN_X + 10, maxW: 66 },
      { label: 'DESCRIPTION', x: MARGIN_X + 82, maxW: 196, wrap: true },
      { label: 'METHOD', x: MARGIN_X + 288, maxW: 86 },
      { label: 'AMOUNT (TZS)', x: MARGIN_X + 462, align: 'right', maxW: 82 },
      { label: 'STATUS', x: PAGE_W - MARGIN_X - 10, align: 'right', maxW: 54 },
    ],
    rows: displayPaymentRows.map(p => [
      { text: p.date, font: 'F1', size: 7.7, rgb: SLATE_700 },
      { text: p.description, font: 'F1', size: 7.8, rgb: INK },
      { text: p.method, font: 'F2', size: 7.4, rgb: NAVY },
      { text: formatTzs(p.amount), font: 'F2', size: 7.9, rgb: p.amount > 0 ? EMERALD_INK : SLATE_700 },
      { text: p.status, font: 'F2', size: 7.4, rgb: p.status === 'Pending' ? ROSE_INK : EMERALD_INK },
    ]),
  });

  // g) HOSPITALITY APPRECIATION STRIP FOOTER
  const stripH = 44;
  if (cursorY + 12 + stripH > PAGE_BOTTOM_Y) {
    cursorY = startNewPage(true);
  } else {
    cursorY += 12;
  }

  roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, stripH, 7, CHAMPAGNE, GOLD_BORDER, 0.85);
  rectFill(MARGIN_X, cursorY + 4, 3.5, stripH - 8, GOLD);
  drawText(
    clipTextToWidth(`ASANTE SANA - THANK YOU FOR STAYING AT ${b.hotelName.toUpperCase()}`, CONTENT_W - 24, 'F2', 8.0),
    MARGIN_X + 12,
    cursorY + 16,
    'F2',
    8.0,
    NAVY
  );
  const contactStr = `We look forward to welcoming you again across Dodoma, Mbeya & Dar es Salaam  |  24/7 Desk: ${b.hotelPhone}  |  WhatsApp: +${b.hotelWhatsapp}`;
  drawText(
    clipTextToWidth(contactStr, CONTENT_W - 24, 'F1', 7.5),
    MARGIN_X + 12,
    cursorY + 30.5,
    'F1',
    7.5,
    SLATE_700
  );

  // Stamp clean editorial footer + accurate Page X of Y on EVERY page
  const totalPages = pages.length;
  pages.forEach((p, idx) => {
    ops = p.ops;
    links = p.links;
    const pageNum = idx + 1;

    hLine(MARGIN_X, PAGE_W - MARGIN_X, 796, BORDER, 0.75);
    drawText(
      `Ilongostan Lodge Tanzania  |  Master Guest Stay Folio Invoice  |  ${b.bookingRef}`,
      MARGIN_X,
      812,
      'F1',
      7.3,
      SLATE_500
    );

    const pageSuffix = `|  Page ${pageNum} of ${totalPages}`;
    const pageGap = 6;
    const pageSuffixW = measureTextWidth(pageSuffix, 'F1', 7.3);
    const hostW = measureTextWidth(publicHost, 'F2', 7.3);
    const rightFooterX = PAGE_W - MARGIN_X - pageSuffixW - pageGap - hostW;
    drawText(publicHost, rightFooterX, 812, 'F2', 7.3, LINK_BLUE);
    hLine(rightFooterX, rightFooterX + hostW, 813.6, LINK_BLUE, 0.45);
    registerLink(rightFooterX, 802, hostW, 13, publicOrigin, 2);
    drawText(pageSuffix, rightFooterX + hostW + pageGap, 812, 'F1', 7.3, SLATE_500);
  });

  // Assemble multi-page ISO 32000-1 PDF 1.4 objects with deterministic dynamic byte offsets
  const objects = [];
  const INFO_OBJ_ID = 8;
  let nextObjId = 9;

  const pageMetaList = pages.map(p => {
    const pageObjId = nextObjId++;
    const streamObjId = nextObjId++;
    const annotIds = p.links.map(() => nextObjId++);
    return { pageObjId, streamObjId, annotIds, page: p };
  });

  const kidsRefStr = pageMetaList.map(m => `${m.pageObjId} 0 R`).join(' ');

  // 1: Catalog
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  // 2: Pages
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kidsRefStr}] /Count ${pages.length} >>\nendobj\n`);
  // 3..7: Standard Type1 Fonts
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');
  objects.push('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');
  objects.push('6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');
  objects.push('7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>\nendobj\n');
  // 8: Document Metadata (/Info)
  objects.push(
    `${INFO_OBJ_ID} 0 obj\n<< /Title (${pdfEscape(`Ilongostan Lodge Master Stay Invoice - ${data.invoiceNumber}`)}) /Author (Ilongostan Lodge) /Subject (${pdfEscape(`${b.hotelName} Room ${b.roomName} Master Guest Stay Folio Invoice`)}) /Creator (Ilongostan Lodge Master Folio System) >>\nendobj\n`
  );

  // Page, Stream, and Link Annotation objects per page
  for (const pm of pageMetaList) {
    const annotsArr = pm.annotIds.map(id => `${id} 0 R`).join(' ');
    const contentStream = pm.page.ops.join('\n');
    objects.push(
      `${pm.pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R /F5 7 0 R >> >> /Contents ${pm.streamObjId} 0 R /Annots [${annotsArr}] >>\nendobj\n`
    );
    objects.push(
      `${pm.streamObjId} 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`
    );
    pm.page.links.forEach((lnk, li) => {
      const annotId = pm.annotIds[li];
      const rect = `${lnk.x1.toFixed(2)} ${lnk.y1.toFixed(2)} ${lnk.x2.toFixed(2)} ${lnk.y2.toFixed(2)}`;
      objects.push(
        `${annotId} 0 obj\n<< /Type /Annot /Subtype /Link /Rect [${rect}] /Border [0 0 0] /BS << /W 0 >> /F 4 /H /I /P ${pm.pageObjId} 0 R /A << /Type /Action /S /URI /URI (${pdfEscape(lnk.uri)}) >> >>\nendobj\n`
      );
    });
  }

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  let pdfStr = header;
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdfStr.length);
    pdfStr += obj;
  }

  const xrefOffset = pdfStr.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${INFO_OBJ_ID} 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;

  const fullStr = pdfStr + xref + trailer;
  const bytes = encodeLatin1Bytes(fullStr);

  return {
    bytes,
    base64: bytesToBase64(bytes),
    filename: data.filename,
    invoiceNumber: data.invoiceNumber,
    totals,
    pageCount: pages.length,
  };
}
