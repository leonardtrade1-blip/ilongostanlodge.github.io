import QRCode from 'qrcode/lib/core/qrcode.js';
import { getBookingLateNightInfo } from './availability.js';

const PAGE_W = 595.28; // A4 width in pt
const PAGE_H = 841.89; // A4 height in pt
const MARGIN_X = 34;
const CONTENT_W = PAGE_W - MARGIN_X * 2; // 527.28 pt

const BRANCH_META = {
  dodoma: {
    slug: 'dodoma',
    lodgeId: 'lodge3',
    name: 'Ilongostan Lodge Dodoma',
    city: 'Dodoma',
    address: 'Dodoma, Tanzania',
    swahiliAddress: 'Ilongostan Lodge, Dodoma Mjini, Tanzania',
    phone: '0744306626',
    whatsapp: '255744306626',
    lat: -6.1604759,
    lng: 35.7479078,
  },
  mbeya: {
    slug: 'mbeya',
    lodgeId: 'lodge2',
    name: 'Ilongostan Lodge Mbeya',
    city: 'Mbeya',
    address: '4C4P+69, Mbeya, Tanzania',
    swahiliAddress: 'Ilongostan Lodge, 4C4P+69, Mbeya, Tanzania',
    phone: '0767306626',
    whatsapp: '255767306626',
    lat: -8.89448,
    lng: 33.43341,
  },
  dar: {
    slug: 'dar',
    lodgeId: 'lodge1',
    name: 'Ilongostan Lodge Dar es Salaam',
    city: 'Dar es Salaam',
    address: 'Airport Rd, Dar es Salaam, Tanzania',
    swahiliAddress: 'Ilongostan Lodge, Barabara ya Uwanja wa Ndege (Airport Rd), Dar es Salaam',
    phone: '0759306656',
    whatsapp: '255759306656',
    lat: -6.8724553,
    lng: 39.2244762,
  },
};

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

export function resolvePdfBranchMeta(booking = {}, hotel = null) {
  const slugRaw = String(booking.hotelSlug || booking.hotel_slug || hotel?.slug || '').toLowerCase();
  const idRaw = String(booking.hotelId || booking.hotel_id || hotel?.id || '').toLowerCase();
  const nameRaw = String(booking.hotelName || booking.hotel_name || hotel?.name || '').toLowerCase();
  if (slugRaw.includes('mbeya') || idRaw === 'lodge2' || nameRaw.includes('mbeya')) return BRANCH_META.mbeya;
  if (slugRaw.includes('dar') || idRaw === 'lodge1' || nameRaw.includes('dar')) return BRANCH_META.dar;
  return BRANCH_META.dodoma;
}

export function normalizePdfBooking(booking = {}, hotel = null, extras = {}) {
  const meta = resolvePdfBranchMeta(booking, hotel);
  const nights = Math.max(1, Number(booking.nights || 1) || 1);
  const pricePerNightTzs = Number(booking.pricePerNightTzs ?? booking.price_per_night_tzs ?? 0) || 0;
  const totalTzs = Number(booking.totalTzs ?? booking.total_tzs ?? nights * pricePerNightTzs) || 0;
  const checkInDate = String(booking.checkInDate || booking.check_in_date || '').trim();
  const checkOutDate = String(booking.checkOutDate || booking.check_out_date || '').trim();
  const explicitCreatedAt = String(booking.createdAt || booking.created_at || '').trim();
  const lateNightNotice = booking.lateNightNotice !== undefined
    ? booking.lateNightNotice
    : (explicitCreatedAt ? getBookingLateNightInfo({ createdAt: explicitCreatedAt, checkInDate, checkOutDate }) : null);

  const status = String(booking.status || 'confirmed_unpaid').trim().toLowerCase();
  const rawPay = String(booking.paymentState || booking.payment_state || '').trim().toLowerCase();
  const paymentState = (rawPay === 'paid' || rawPay === 'partial' || rawPay === 'unpaid')
    ? rawPay
    : (status === 'deposit_paid' || status === 'guaranteed_deposit' ? 'partial' : 'unpaid');
  const depositAmountTzs = Math.max(0, Math.round(Number(booking.depositAmountTzs ?? booking.deposit_amount_tzs ?? 0) || 0));
  const revision = Math.max(1, Math.round(Number(booking.revision || 1) || 1));
  const lastAmendedAt = String(booking.lastAmendedAt || booking.last_amended_at || '').trim();
  let amendmentHistory = [];
  if (Array.isArray(booking.amendmentHistory)) {
    amendmentHistory = booking.amendmentHistory;
  } else if (typeof booking.amendment_history_json === 'string' && booking.amendment_history_json.trim()) {
    try {
      const parsed = JSON.parse(booking.amendment_history_json);
      if (Array.isArray(parsed)) amendmentHistory = parsed;
    } catch {}
  }
  const latestAmendment = extras?.latestAmendment || (amendmentHistory.length ? amendmentHistory[amendmentHistory.length - 1] : null);

  return {
    bookingRef: String(booking.bookingRef || booking.booking_ref || 'ILONGOSTAN').trim().toUpperCase(),
    pmsBookingId: String(booking.pmsBookingId || booking.pms_booking_id || 'LOCKED').trim(),
    hotelId: String(booking.hotelId || booking.hotel_id || hotel?.id || meta.lodgeId),
    hotelSlug: String(booking.hotelSlug || booking.hotel_slug || hotel?.slug || meta.slug),
    hotelName: String(booking.hotelName || booking.hotel_name || hotel?.name || meta.name),
    hotelCity: String(booking.hotelCity || booking.hotel_city || hotel?.city || meta.city),
    hotelAddress: String(booking.hotelAddress || booking.hotel_address || hotel?.address || meta.address),
    hotelPhone: String(booking.hotelPhone || booking.hotel_phone || hotel?.phone || meta.phone),
    hotelWhatsapp: String(booking.hotelWhatsapp || booking.hotel_whatsapp || hotel?.whatsapp || meta.whatsapp),
    swahiliAddress: meta.swahiliAddress,
    lat: meta.lat,
    lng: meta.lng,
    roomName: String(booking.roomName || booking.room_name || 'Assigned').trim(),
    roomFloor: String(booking.roomFloor || booking.room_floor || '').trim(),
    roomTypeName: String(booking.roomTypeName || booking.room_type_name || '').trim(),
    guestName: String(booking.guestName || booking.guest_name || 'Valued Guest').trim(),
    guestPhone: String(booking.guestPhone || booking.guest_phone || '').trim(),
    guestEmail: String(booking.guestEmail || booking.guest_email || '').trim(),
    guestsCount: Math.max(1, Number(booking.guestsCount ?? booking.guests_count ?? 1) || 1),
    checkInDate,
    checkOutDate,
    nights,
    pricePerNightTzs: pricePerNightTzs || Math.round(totalTzs / nights),
    totalTzs,
    expectedArrivalTime: String(booking.expectedArrivalTime || booking.expected_arrival_time || '').trim(),
    specialRequests: String(booking.specialRequests || booking.special_requests || '').trim(),
    status,
    paymentState,
    depositAmountTzs,
    revision,
    lastAmendedAt,
    amendmentHistory,
    latestAmendment,
    createdAt: explicitCreatedAt || new Date().toISOString(),
    lateNightNotice,
    companyName: String(extras?.companyName || '').trim().slice(0, 100),
    companyTin: String(extras?.companyTin || '').trim().slice(0, 40),
    vehiclePlate: String(extras?.vehiclePlate || '').trim().toUpperCase().slice(0, 24),
    preCheckedIn: Boolean(extras?.preCheckedIn),
    signatureText: String(extras?.signatureText || '').trim().slice(0, 80),
    companions: Array.isArray(extras?.companions)
      ? extras.companions.map(c => String(c?.name || c || '').trim()).filter(Boolean).slice(0, 6)
      : [],
  };
}

export function buildBookingQrPayload(booking = {}, hotel = null) {
  const b = normalizePdfBooking(booking, hotel);
  const ref = b.bookingRef || 'ILONGOSTAN';
  const room = b.roomName.replace(/\|/g, ' ');
  const guest = b.guestName.replace(/\|/g, ' ').slice(0, 32);
  const revSuffix = b.revision > 1 ? `|REV:${b.revision}` : '';
  return `ILONGOSTAN|REF:${ref}|BRANCH:${b.hotelSlug}|ROOM:${room}|IN:${b.checkInDate}|OUT:${b.checkOutDate}|GUEST:${guest}${revSuffix}`;
}

export function buildBookingPdfFilename(booking = {}) {
  const ref = String(booking.bookingRef || booking.booking_ref || 'pass')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  const rev = Math.max(1, Math.round(Number(booking.revision || 1) || 1));
  return rev > 1 ? `Ilongostan-${ref || 'pass'}-Rev${rev}.pdf` : `Ilongostan-${ref || 'pass'}.pdf`;
}

function formatTzs(amount) {
  const n = Math.round(Number(amount || 0) || 0);
  return `TZS ${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

function formatHumanDate(isoDate) {
  const clean = String(isoDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean || '-';
  const ms = Date.parse(`${clean}T12:00:00Z`);
  if (!Number.isFinite(ms)) return clean;
  const d = new Date(ms);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[d.getUTCDay()]}, ${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const CLEAN_ASCII_RE = /^[\x20-\x7E]*$/;
const RGB_FILL_CACHE = new WeakMap();
const RGB_STROKE_CACHE = new WeakMap();

/**
 * Normalizes arbitrary Unicode text into safe single-byte ASCII/WinAnsi for PDF Type1 standard fonts.
 */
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
    if (code >= 32 && code <= 126) {
      out += s[i];
    } else if (code >= 160 && code <= 255) {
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

function measureTextWidth(text, fontKey, fontSize) {
  const clean = sanitizePdfText(text);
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

function clipTextToWidth(text, maxWidthPt, fontKey, fontSize) {
  const clean = sanitizePdfText(text);
  if (!clean) return '';
  if (measureTextWidth(clean, fontKey, fontSize) <= maxWidthPt) return clean;
  let end = clean.length;
  while (end > 1 && measureTextWidth(`${clean.slice(0, end).trimEnd()}...`, fontKey, fontSize) > maxWidthPt) {
    end--;
  }
  return end <= 1 ? clean.slice(0, 1) : `${clean.slice(0, end).trimEnd()}...`;
}

function wrapTextToWidth(text, maxWidthPt, fontKey, fontSize, maxLines = 3) {
  const clean = sanitizePdfText(text);
  if (!clean) return [];
  const words = clean.split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    const candidate = cur ? `${cur} ${w}` : w;
    if (measureTextWidth(candidate, fontKey, fontSize) <= maxWidthPt) {
      cur = candidate;
    } else {
      if (cur) {
        lines.push(cur);
        if (lines.length >= maxLines) {
          lines[maxLines - 1] = clipTextToWidth(`${lines[maxLines - 1]} ${w}`, maxWidthPt, fontKey, fontSize);
          return lines;
        }
      }
      cur = measureTextWidth(w, fontKey, fontSize) > maxWidthPt
        ? clipTextToWidth(w, maxWidthPt, fontKey, fontSize)
        : w;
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

function topY(topPt) {
  return PAGE_H - topPt;
}

function encodeLatin1Bytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * Generates a bright, print-ready, industry-standard luxury hospitality A4 PDF containing:
 *  1) Stay Confirmation & Details
 *  2) Crisp Vector Check-In QR Code
 *  3) Conditional Stay Preferences & Special Requests (only rendered when supplied)
 *  4) Itemized TZS Reservation Receipt & Folio
 *  5) Reception Policies & Bilingual Swahili/English Taxi Directions
 */
export function generateBookingConfirmationPdf(bookingInput, hotel = null, extras = {}) {
  const b = normalizePdfBooking(bookingInput, hotel, extras);
  const qrPayload = buildBookingQrPayload(b, hotel);
  const filename = buildBookingPdfFilename(b);
  const publicOrigin = String(extras?.publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const publicHost = publicOrigin.replace(/^https?:\/\//, '');

  const ops = [];
  const links = [];

  const registerLink = (x, top, w, h, uri, pad = 2) => {
    if (!uri) return;
    links.push({
      x1: Math.max(0, x - pad),
      y1: Math.max(0, topY(top + h + pad)),
      x2: Math.min(PAGE_W, x + w + pad),
      y2: Math.min(PAGE_H, topY(top - pad)),
      uri,
    });
  };

  const rectFill = (x, top, w, h, rgb) => {
    ops.push(`${rgbFill(rgb)} ${x.toFixed(2)} ${topY(top + h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  };

  const hLine = (x1, x2, top, rgb, lineW = 0.75) => {
    const y = topY(top).toFixed(2);
    ops.push(`${lineW.toFixed(2)} w ${rgbStroke(rgb)} ${x1.toFixed(2)} ${y} m ${x2.toFixed(2)} ${y} l S`);
  };

  const vLine = (x, top1, top2, rgb, lineW = 0.75) => {
    ops.push(`${lineW.toFixed(2)} w ${rgbStroke(rgb)} ${x.toFixed(2)} ${topY(top1).toFixed(2)} m ${x.toFixed(2)} ${topY(top2).toFixed(2)} l S`);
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

  // Top corners rounded only (for card header bands inside rounded cards)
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

  // Bottom corners rounded only (for grand total / footer strip inside rounded card)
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

  const drawCancelMark = (cx, cTop, size, rgb) => {
    const r = size * 0.36;
    const yTop = topY(cTop - r);
    const yBot = topY(cTop + r);
    ops.push(
      `1.35 w 1 J ${rgbStroke(rgb)} ` +
      `${(cx - r).toFixed(2)} ${yTop.toFixed(2)} m ${(cx + r).toFixed(2)} ${yBot.toFixed(2)} l ` +
      `${(cx + r).toFixed(2)} ${yTop.toFixed(2)} m ${(cx - r).toFixed(2)} ${yBot.toFixed(2)} l S 0 J`
    );
  };

  const drawArrowRight = (xLeft, cTop, len, rgb) => {
    const y = topY(cTop);
    const xRight = xLeft + len;
    const head = Math.min(3.5, len * 0.42);
    ops.push(
      `1.20 w 1 J 1 j ${rgbStroke(rgb)} ` +
      `${xLeft.toFixed(2)} ${y.toFixed(2)} m ${xRight.toFixed(2)} ${y.toFixed(2)} l ` +
      `${(xRight - head).toFixed(2)} ${(y + head * 0.72).toFixed(2)} m ${xRight.toFixed(2)} ${y.toFixed(2)} l ${(xRight - head).toFixed(2)} ${(y - head * 0.72).toFixed(2)} l S 0 J 0 j`
    );
  };

  const drawBedEmblem = (crestX, crestTop, crestSize, rgb) => {
    const bw = 24.0;
    const bh = 14.6;
    const bx = crestX + (crestSize - bw) / 2;
    const by = crestTop + (crestSize - bh) / 2;
    // Left headboard extending smoothly into left foot
    roundRectFill(bx, by, 3.6, bh, 1.3, rgb);
    // Horizontal bed rail and right foot
    roundRectFill(bx + 2.5, by + 8.5, bw - 2.5, 3.3, 1.0, rgb);
    roundRectFill(bx + bw - 4.4, by + 9.4, 4.4, 5.2, 1.2, rgb);
    // Guest head & rounded duvet matching the official bed logo silhouette
    circleFill(bx + 6.9, by + 5.1, 2.25, rgb);
    roundRectFill(bx + 9.9, by + 3.6, bw - 9.9, 4.1, 1.8, rgb);
  };

  const drawText = (text, x, baselineTop, fontKey, size, rgb) => {
    const safe = pdfEscape(text);
    if (!safe) return;
    ops.push(`BT /${fontKey} ${size.toFixed(2)} Tf ${rgbFill(rgb)} 1 0 0 1 ${x.toFixed(2)} ${topY(baselineTop).toFixed(2)} Tm (${safe}) Tj ET`);
  };

  const drawTextRight = (text, rightX, baselineTop, fontKey, size, rgb) => {
    const w = measureTextWidth(text, fontKey, size);
    drawText(text, rightX - w, baselineTop, fontKey, size, rgb);
  };

  const drawTextCenter = (text, centerX, baselineTop, fontKey, size, rgb) => {
    const w = measureTextWidth(text, fontKey, size);
    drawText(text, centerX - w / 2, baselineTop, fontKey, size, rgb);
  };

  // Bright Daylight 5-Star Hospitality Palette
  const WHITE = [255, 255, 255];
  const PEARL_BG = [248, 250, 252];     // #F8FAFC
  const MIST_BG = [241, 245, 249];      // #F1F5F9
  const SHADOW_TINT = [238, 242, 247];  // Soft elevation shadow
  const CHAMPAGNE = [255, 251, 240];    // #FFFBF0
  const GOLD_SOFT_BG = [255, 248, 230]; // #FFF8E6
  const GOLD = [217, 155, 38];          // #D99B26
  const GOLD_LIGHT = [243, 224, 174];   // #F3E0AE
  const GOLD_BORDER = [230, 198, 122];  // #E6C67A
  const GOLD_INK = [146, 98, 12];       // #92620C (high-contrast legible gold)
  const NAVY = [20, 40, 75];            // #14284B (crisp brand navy for titles & primary pill CTA)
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
  const SKY_BG = [239, 246, 255];       // #EFF6FF
  const SKY_BDR = [59, 130, 246];       // #3B82F6
  const SKY_INK = [29, 78, 216];        // #1D4ED8
  const LINK_BLUE = [29, 78, 216];      // #1D4ED8

  // 1. PURE WHITE PAGE BASE + LUMINOUS TOP GOLD RIBBON
  rectFill(0, 0, PAGE_W, PAGE_H, WHITE);
  rectFill(0, 0, PAGE_W, 5.0, GOLD);
  rectFill(0, 5.0, PAGE_W, 1.5, GOLD_LIGHT);

  // 2. BRIGHT LUXURY LETTERHEAD HEADER
  const crestX = MARGIN_X;
  const crestTop = 20;
  const crestSize = 44;
  roundRectFill(crestX + 1.5, crestTop + 1.5, crestSize, crestSize, 9, SHADOW_TINT);
  roundRectFillStroke(crestX, crestTop, crestSize, crestSize, 9, CHAMPAGNE, GOLD, 1.3);
  roundRectFillStroke(crestX + 3.5, crestTop + 3.5, crestSize - 7, crestSize - 7, 6, GOLD_SOFT_BG, GOLD_BORDER, 0.65);
  drawBedEmblem(crestX, crestTop, crestSize, NAVY);

  const brandX = crestX + crestSize + 13;
  drawText('ILONGOSTAN LODGE', brandX, 36, 'F4', 19.5, NAVY);
  drawText('DODOMA  |  MBEYA  |  DAR ES SALAAM  -  TANZANIA', brandX, 49.5, 'F2', 7.6, GOLD_INK);
  drawText('OFFICIAL BOOKING CONFIRMATION, CHECK-IN QR & RECEIPT', brandX, 62.5, 'F1', 7.6, SLATE_500);

  // Status Pill on Top Right (bright, crisp, no internal system jargon)
  const isCancelled = b.status === 'cancelled';
  const isCheckedIn = b.status === 'checked_in';
  const isAmended = !isCancelled && !isCheckedIn && b.revision > 1;
  const statusLabel = isCancelled
    ? 'CANCELLED'
    : (isCheckedIn ? 'CHECKED IN' : (isAmended ? `UPDATED - REV ${b.revision}` : 'CONFIRMED'));
  const pillFill = isCancelled ? ROSE_BG : (isCheckedIn ? SKY_BG : EMERALD_BG);
  const pillBorder = isCancelled ? ROSE_BDR : (isCheckedIn ? SKY_BDR : EMERALD_BDR);
  const pillInk = isCancelled ? ROSE_INK : (isCheckedIn ? SKY_INK : EMERALD_INK);
  const pillTextW = measureTextWidth(statusLabel, 'F2', 8.2);
  const pillW = Math.max(96, pillTextW + 32);
  const pillH = 22;
  const pillX = PAGE_W - MARGIN_X - pillW;
  const pillTop = 21;

  roundRectFillStroke(pillX, pillTop, pillW, pillH, 11, pillFill, pillBorder, 1.0);
  circleFill(pillX + 13, pillTop + pillH / 2, 5.2, pillBorder);
  if (isCancelled) {
    drawCancelMark(pillX + 13, pillTop + pillH / 2, 5.2, WHITE);
  } else {
    drawCheckmark(pillX + 13, pillTop + pillH / 2, 5.2, WHITE);
  }
  drawText(statusLabel, pillX + 23, pillTop + 14.0, 'F2', 8.2, pillInk);

  const issuedDate = /^\d{4}-\d{2}-\d{2}/.test(b.lastAmendedAt || b.createdAt) ? (b.lastAmendedAt || b.createdAt).slice(0, 10) : '';
  const metaRightLine = [
    isAmended ? `Supersedes Rev ${b.revision - 1}` : (issuedDate ? `Issued ${issuedDate}` : ''),
    `Receipt #${b.bookingRef}`,
  ].filter(Boolean).join('  |  ');
  drawTextRight(metaRightLine, PAGE_W - MARGIN_X, 58, 'F1', 7.4, SLATE_500);

  // Header double hairline divider
  hLine(MARGIN_X, MARGIN_X + 140, 77, GOLD, 1.6);
  hLine(MARGIN_X + 140, PAGE_W - MARGIN_X, 77, BORDER, 0.8);

  // 3. HERO ROW: STAY SUMMARY CARD (LEFT) + CHECK-IN QR CARD (RIGHT)
  const heroTop = 90;
  const hasCompany = Boolean(b.companyName);
  const hasCompanions = b.companions.length > 0;
  const hasExtras = hasCompany || b.preCheckedIn || hasCompanions;
  const hasSpecialReq = Boolean(b.specialRequests);
  const lateInfo = b.lateNightNotice && b.lateNightNotice.isLateNightBooking ? b.lateNightNotice : null;
  const hasLateNotice = Boolean(lateInfo);
  const amendChanges = Array.isArray(b.latestAmendment?.changes) ? b.latestAmendment.changes : [];
  const amendSummaryText = isAmended
    ? (amendChanges.length
        ? amendChanges.map(c => `${c.label || c.field}: ${c.from || '-'} -> ${c.to || '-'}`).join(' | ')
        : `Updated reservation (Rev ${b.revision}) — supersedes all previous versions.`)
    : '';
  const hasAmendNotice = Boolean(isAmended && amendSummaryText);
  const compactMode = hasSpecialReq || hasExtras || hasLateNotice || hasAmendNotice;
  const ultraCompactMode = (hasLateNotice || hasAmendNotice) && (hasSpecialReq || hasExtras || (hasLateNotice && hasAmendNotice));

  const leftCardW = 342;
  const cardGap = 12;
  const qrCardX = MARGIN_X + leftCardW + cardGap;
  const qrCardW = CONTENT_W - leftCardW - cardGap; // 173.28 pt
  const heroH = hasExtras ? (hasLateNotice ? 256 : 272) : ((hasSpecialReq || hasLateNotice) ? 220 : 242);

  // Left Stay Details Card with subtle shadow
  roundRectFill(MARGIN_X + 1.5, heroTop + 2, leftCardW, heroH, 8, SHADOW_TINT);
  roundRectFillStroke(MARGIN_X, heroTop, leftCardW, heroH, 8, WHITE, BORDER, 0.9);
  roundTopBandFill(MARGIN_X, heroTop, leftCardW, 46, 8, CHAMPAGNE);
  roundTopBandFill(MARGIN_X, heroTop, leftCardW, 3.5, 8, GOLD);
  hLine(MARGIN_X, MARGIN_X + leftCardW, heroTop + 46, GOLD_LIGHT, 0.75);

  const leftPadX = MARGIN_X + 14;
  const rightEdgeLeftCard = MARGIN_X + leftCardW - 14;
  drawText('BOOKING REFERENCE', leftPadX, heroTop + 16, 'F2', 6.8, GOLD_INK);
  drawText(b.bookingRef, leftPadX, heroTop + 34, 'F3', 14.2, NAVY);

  // Stay summary pill inside top-right of reference band
  const stayBadgeTxt = `${b.nights} NIGHT${b.nights > 1 ? 'S' : ''}  |  ${b.guestsCount} GUEST${b.guestsCount > 1 ? 'S' : ''}`;
  const stayBadgeW = measureTextWidth(stayBadgeTxt, 'F2', 7.1) + 16;
  roundRectFillStroke(rightEdgeLeftCard - stayBadgeW, heroTop + 14, stayBadgeW, 19, 9.5, WHITE, GOLD_BORDER, 0.8);
  drawTextCenter(stayBadgeTxt, rightEdgeLeftCard - stayBadgeW / 2, heroTop + 26.2, 'F2', 7.1, GOLD_INK);

  const col1X = leftPadX;
  const col2X = MARGIN_X + 178;
  const colW = 152;
  const drawField = (x, top, label, primary, secondary = '', maxW = colW) => {
    drawText(label, x, top, 'F2', 6.7, SLATE_500);
    drawText(clipTextToWidth(primary, maxW, 'F2', 9.2), x, top + 12.5, 'F2', 9.2, INK);
    if (secondary) {
      drawText(clipTextToWidth(secondary, maxW, 'F1', 7.6), x, top + 23.5, 'F1', 7.6, SLATE_700);
    }
  };

  // Row 1: Property & Assigned Room
  const r1Top = heroTop + 62;
  drawField(col1X, r1Top, 'LODGE PROPERTY', b.hotelName, b.hotelAddress, col2X - col1X - 10);
  const roomMeta = [b.roomTypeName, b.roomFloor].filter(Boolean).join(' - ') || 'Reserved Suite';
  drawField(col2X, r1Top, 'ASSIGNED ROOM', `Room ${b.roomName}`, roomMeta, rightEdgeLeftCard - col2X);

  // Row 2: Bright Check-In -> Check-Out Timeline Box
  const tlTop = heroTop + 99;
  const tlH = 48;
  const tlW = leftCardW - 28;
  roundRectFillStroke(leftPadX, tlTop, tlW, tlH, 6, PEARL_BG, BORDER, 0.75);

  const ciHuman = formatHumanDate(b.checkInDate);
  const coHuman = formatHumanDate(b.checkOutDate);
  drawText('CHECK-IN', leftPadX + 11, tlTop + 13, 'F2', 6.6, SLATE_500);
  drawText(ciHuman, leftPadX + 11, tlTop + 26.5, 'F2', 9.4, NAVY);
  drawText(
    lateInfo?.isSameDayImmediate ? 'Immediate (< 06:00 EAT)' : 'From 13:00 EAT',
    leftPadX + 11,
    tlTop + 38.5,
    'F1',
    7.4,
    lateInfo?.isSameDayImmediate ? GOLD_INK : SLATE_700
  );

  const nPillTxt = `${b.nights}N`;
  const nPillW = Math.max(34, measureTextWidth(nPillTxt, 'F2', 7.6) + 18);
  const tlCenterX = leftPadX + tlW / 2;
  roundRectFillStroke(tlCenterX - nPillW / 2, tlTop + 14, nPillW, 18, 9, CHAMPAGNE, GOLD_BORDER, 0.8);
  drawTextCenter(nPillTxt, tlCenterX, tlTop + 25.8, 'F2', 7.6, GOLD_INK);
  drawArrowRight(tlCenterX - 7, tlTop + 39.5, 14, GOLD_INK);

  const coX = tlCenterX + nPillW / 2 + 20;
  drawText('CHECK-OUT', coX, tlTop + 13, 'F2', 6.6, SLATE_500);
  drawText(coHuman, coX, tlTop + 26.5, 'F2', 9.4, NAVY);
  drawText('By 10:00 EAT', coX, tlTop + 38.5, 'F1', 7.4, SLATE_700);

  // Row 3: Primary Guest & Arrival ETA
  const r3Top = heroTop + 165;
  const guestContact = [b.guestPhone, b.guestEmail].filter(Boolean).join(' | ');
  drawField(col1X, r3Top, 'PRIMARY GUEST', b.guestName, guestContact || 'Direct Reservation', col2X - col1X - 10);
  drawField(
    col2X,
    r3Top,
    'EXPECTED ARRIVAL (ETA)',
    b.expectedArrivalTime ? `${b.expectedArrivalTime} EAT` : 'From 13:00 EAT',
    b.vehiclePlate ? `Parking: ${b.vehiclePlate}` : '24/7 Front Desk Welcome',
    rightEdgeLeftCard - col2X
  );

  // Conditional Extras Row (only rendered when corporate / pre-check-in / companion data is present)
  if (hasExtras) {
    const extDivTop = heroTop + (hasLateNotice ? 202 : 206);
    hLine(leftPadX, rightEdgeLeftCard, extDivTop, BORDER, 0.65);
    const r4Top = extDivTop + 13;
    if (hasCompany) {
      drawField(
        col1X,
        r4Top,
        'CORPORATE BILLING',
        b.companyName,
        b.companyTin ? `TIN: ${b.companyTin}` : 'Pay at Reception',
        col2X - col1X - 10
      );
    } else if (hasCompanions) {
      drawField(col1X, r4Top, 'CO-TRAVELERS', b.companions.join(', '), `${b.guestsCount} Total Guests`, col2X - col1X - 10);
    } else {
      drawField(col1X, r4Top, 'GUEST REGISTRATION', 'Pre-Check-In Completed', b.signatureText ? `Signed by ${b.signatureText}` : 'Express Pass Ready', col2X - col1X - 10);
    }

    const col2Label = (hasCompany && b.preCheckedIn)
      ? 'PRE-CHECK-IN'
      : (hasCompany && hasCompanions)
        ? 'CO-TRAVELERS'
        : (b.preCheckedIn && hasCompanions)
          ? 'PRE-CHECK-IN'
          : 'SETTLEMENT';
    const col2Primary = (hasCompany && b.preCheckedIn)
      ? 'Completed Pre-Arrival'
      : (hasCompany && hasCompanions)
        ? b.companions.join(', ')
        : (b.preCheckedIn && hasCompanions)
          ? 'Completed Pre-Arrival'
          : 'Pay at Reception';
    const preCheckSec = [
      b.signatureText ? `Signed by ${b.signatureText}` : 'Digital Card Ready',
      hasCompanions ? `Co-Guests: ${b.companions.join(', ')}` : '',
    ].filter(Boolean).join(' | ');
    const col2Sec = (hasCompany && b.preCheckedIn)
      ? preCheckSec
      : (hasCompany && hasCompanions)
        ? `${b.guestsCount} Total Guests`
        : (b.preCheckedIn && hasCompanions)
          ? preCheckSec
          : 'Cash / Mobile Money';
    drawField(col2X, r4Top, col2Label, col2Primary, col2Sec, rightEdgeLeftCard - col2X);
  }

  // Right Check-In QR Card (exact same height as Left Card)
  roundRectFill(qrCardX + 1.5, heroTop + 2, qrCardW, heroH, 8, SHADOW_TINT);
  roundRectFillStroke(qrCardX, heroTop, qrCardW, heroH, 8, WHITE, GOLD, 1.15);
  roundTopBandFill(qrCardX, heroTop, qrCardW, 25, 8, CHAMPAGNE);
  hLine(qrCardX, qrCardX + qrCardW, heroTop + 25, GOLD_LIGHT, 0.75);
  drawTextCenter('CHECK-IN QR', qrCardX + qrCardW / 2, heroTop + 16.2, 'F2', 8.0, GOLD_INK);

  // Vector QR Code with crisp 4-module pure-white quiet zone, vertically balanced inside card
  const qrMatrix = QRCode.create(qrPayload, { errorCorrectionLevel: 'M' });
  const modCount = qrMatrix.modules.size;
  const qrData = qrMatrix.modules.data;
  const quiet = 4;
  const qrRenderBox = hasExtras ? (hasLateNotice ? 128 : 138) : ((hasSpecialReq || hasLateNotice) ? 122 : 128);
  const qrBodyTop = heroTop + 25;
  const qrBodyH = heroH - 25;
  const modSize = qrRenderBox / (modCount + quiet * 2);
  const qrOriginX = qrCardX + (qrCardW - qrRenderBox) / 2;
  const qrOriginTop = qrBodyTop + Math.max(10, (qrBodyH - 38 - qrRenderBox) / 2);

  rectFill(qrOriginX, qrOriginTop, qrRenderBox, qrRenderBox, WHITE);
  // Subtle corner viewfinder ticks outside QR quiet zone
  const tickLen = 7;
  const qPad = 1.5;
  ops.push(`1.10 w ${rgbStroke(GOLD_BORDER)} ` +
    `${(qrOriginX - qPad).toFixed(2)} ${(topY(qrOriginTop + tickLen)).toFixed(2)} m ${(qrOriginX - qPad).toFixed(2)} ${(topY(qrOriginTop - qPad)).toFixed(2)} l ${(qrOriginX + tickLen).toFixed(2)} ${(topY(qrOriginTop - qPad)).toFixed(2)} l ` +
    `${(qrOriginX + qrRenderBox - tickLen).toFixed(2)} ${(topY(qrOriginTop - qPad)).toFixed(2)} m ${(qrOriginX + qrRenderBox + qPad).toFixed(2)} ${(topY(qrOriginTop - qPad)).toFixed(2)} l ${(qrOriginX + qrRenderBox + qPad).toFixed(2)} ${(topY(qrOriginTop + tickLen)).toFixed(2)} l ` +
    `${(qrOriginX - qPad).toFixed(2)} ${(topY(qrOriginTop + qrRenderBox - tickLen)).toFixed(2)} m ${(qrOriginX - qPad).toFixed(2)} ${(topY(qrOriginTop + qrRenderBox + qPad)).toFixed(2)} l ${(qrOriginX + tickLen).toFixed(2)} ${(topY(qrOriginTop + qrRenderBox + qPad)).toFixed(2)} l ` +
    `${(qrOriginX + qrRenderBox - tickLen).toFixed(2)} ${(topY(qrOriginTop + qrRenderBox + qPad)).toFixed(2)} m ${(qrOriginX + qrRenderBox + qPad).toFixed(2)} ${(topY(qrOriginTop + qrRenderBox + qPad)).toFixed(2)} l ${(qrOriginX + qrRenderBox + qPad).toFixed(2)} ${(topY(qrOriginTop + qrRenderBox - tickLen)).toFixed(2)} l S`
  );

  ops.push(rgbFill([15, 23, 42]));
  const qrRects = [];
  for (let row = 0; row < modCount; row++) {
    let runStart = -1;
    for (let col = 0; col <= modCount; col++) {
      const dark = col < modCount && Boolean(qrData[row * modCount + col]);
      if (dark && runStart < 0) {
        runStart = col;
      } else if (!dark && runStart >= 0) {
        const rx = qrOriginX + (quiet + runStart) * modSize;
        const rTop = qrOriginTop + (quiet + row) * modSize;
        const rw = (col - runStart) * modSize;
        const rh = modSize;
        qrRects.push(`${rx.toFixed(3)} ${topY(rTop + rh).toFixed(3)} ${rw.toFixed(3)} ${rh.toFixed(3)} re`);
        runStart = -1;
      }
    }
  }
  if (qrRects.length) {
    ops.push(`${qrRects.join(' ')} f`);
  }

  const qrCaptionTop = qrOriginTop + qrRenderBox + 16;
  drawTextCenter('SCAN AT RECEPTION', qrCardX + qrCardW / 2, qrCaptionTop, 'F2', 8.2, NAVY);
  drawTextCenter(b.bookingRef, qrCardX + qrCardW / 2, qrCaptionTop + 13, 'F3', 7.8, SLATE_700);

  let cursorY = heroTop + heroH;

  // 4. CONDITIONAL SECTION: STAY PREFERENCES & SPECIAL REQUESTS (STRICTLY ONLY IF PROVIDED)
  if (hasSpecialReq) {
    const reqLines = wrapTextToWidth(b.specialRequests, CONTENT_W - 28, 'F1', 8.2, ultraCompactMode ? 2 : 3);
    if (reqLines.length > 0) {
      cursorY += ultraCompactMode ? 8 : 12;
      const reqH = 20 + reqLines.length * 11.4 + 6;
      roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, reqH, 7, CHAMPAGNE, GOLD_BORDER, 0.85);
      rectFill(MARGIN_X, cursorY + 4, 3.5, reqH - 8, GOLD);
      drawText('STAY PREFERENCES & SPECIAL REQUESTS', MARGIN_X + 12, cursorY + 14.0, 'F2', 7.2, GOLD_INK);
      reqLines.forEach((line, idx) => {
        drawText(line, MARGIN_X + 12, cursorY + 25.5 + idx * 11.4, 'F1', 8.2, SLATE_700);
      });
      cursorY += reqH;
    }
  }

  // 4B. CONDITIONAL SECTION: LATE-NIGHT BOOKING NOTICE (STRICTLY ONLY WHEN BOOKED PAST MIDNIGHT 00:00-05:59 EAT)
  if (lateInfo) {
    const lateNoteLines = wrapTextToWidth(lateInfo.shortPdfNote, CONTENT_W - 28, 'F1', 8.1, 2);
    if (lateNoteLines.length > 0) {
      cursorY += ultraCompactMode ? 7 : 10;
      const lateH = 20 + lateNoteLines.length * 11.4 + 6;
      roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, lateH, 7, GOLD_SOFT_BG, GOLD_BORDER, 0.85);
      rectFill(MARGIN_X, cursorY + 4, 3.5, lateH - 8, GOLD);
      drawText(sanitizePdfText(lateInfo.title).toUpperCase(), MARGIN_X + 12, cursorY + 14.0, 'F2', 7.2, GOLD_INK);
      lateNoteLines.forEach((line, idx) => {
        drawText(line, MARGIN_X + 12, cursorY + 25.5 + idx * 11.4, 'F1', 8.1, INK);
      });
      cursorY += lateH;
    }
  }

  // 4C. CONDITIONAL SECTION: BOOKING AMENDMENT SUMMARY (STRICTLY WHEN REVISION > 1)
  if (hasAmendNotice) {
    const amendLines = wrapTextToWidth(amendSummaryText, CONTENT_W - 28, 'F1', 8.0, 2);
    if (amendLines.length > 0) {
      cursorY += ultraCompactMode ? 6 : 9;
      const amendH = 19 + amendLines.length * 11.0 + 5;
      roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, amendH, 7, EMERALD_BG, EMERALD_BDR, 0.85);
      rectFill(MARGIN_X, cursorY + 4, 3.5, amendH - 8, EMERALD_BDR);
      drawText(
        `UPDATED CONFIRMATION (REV ${b.revision}) - SUPERSEDES PREVIOUS VERSION`,
        MARGIN_X + 12,
        cursorY + 13.5,
        'F2',
        7.1,
        EMERALD_INK
      );
      amendLines.forEach((line, idx) => {
        drawText(line, MARGIN_X + 12, cursorY + 24.5 + idx * 11.0, 'F1', 8.0, INK);
      });
      cursorY += amendH;
    }
  }

  // 5. OFFICIAL ITEMIZED RECEIPT & RESERVATION FOLIO
  const secGap = ultraCompactMode ? 10 : (compactMode ? 13 : 22);
  cursorY += secGap;

  // Section Title Strip
  roundRectFill(MARGIN_X, cursorY + 1, 3.5, 13, 1.5, GOLD);
  drawText('ITEMIZED RECEIPT & RESERVATION FOLIO', MARGIN_X + 10, cursorY + 11.5, 'F2', 9.5, NAVY);
  const rcptNumTxt = `Receipt #RCP-${b.bookingRef}`;
  const rcptBadgeW = measureTextWidth(rcptNumTxt, 'F2', 7.3) + 16;
  roundRectFillStroke(PAGE_W - MARGIN_X - rcptBadgeW, cursorY - 2, rcptBadgeW, 18, 9, CHAMPAGNE, GOLD_BORDER, 0.75);
  drawTextCenter(rcptNumTxt, PAGE_W - MARGIN_X - rcptBadgeW / 2, cursorY + 10.2, 'F2', 7.3, GOLD_INK);
  cursorY += ultraCompactMode ? 19 : 22;

  const subH = ultraCompactMode ? 21 : 24;
  const thH = ultraCompactMode ? 20 : 22;
  const rowH = ultraCompactMode ? 21 : (compactMode ? 24 : 28);
  const totalBarH = ultraCompactMode ? 30 : 34;
  const payFootH = ultraCompactMode ? 21 : 24;
  const receiptBoxH = subH + thH + rowH * 3 + totalBarH + payFootH;

  // Outer card shadow + crisp rounded border
  roundRectFill(MARGIN_X + 1.5, cursorY + 2, CONTENT_W, receiptBoxH, 8, SHADOW_TINT);
  roundRectFillStroke(MARGIN_X, cursorY, CONTENT_W, receiptBoxH, 8, WHITE, BORDER, 0.9);

  // Top Account & Settlement Policy Sub-bar
  roundTopBandFill(MARGIN_X, cursorY, CONTENT_W, subH, 8, PEARL_BG);
  const billedText = b.companyName
    ? `Billed To: ${b.companyName}${b.companyTin ? ` (TIN: ${b.companyTin})` : ''}`
    : `Guest: ${b.guestName}${b.guestEmail ? ` (${b.guestEmail})` : ''}`;
  drawText(clipTextToWidth(billedText, 300, 'F1', 8.0), MARGIN_X + 12, cursorY + 15.2, 'F1', 8.0, SLATE_700);
  const isPaidFull = !isCancelled && b.paymentState === 'paid' && (b.depositAmountTzs === 0 || b.depositAmountTzs >= b.totalTzs);
  const isDepositPartial = !isCancelled && !isPaidFull && (b.depositAmountTzs > 0 || b.paymentState === 'partial' || b.status === 'deposit_paid');
  const balanceDueTzs = isCancelled
    ? 0
    : isPaidFull
      ? 0
      : (b.depositAmountTzs > 0 ? Math.max(0, b.totalTzs - b.depositAmountTzs) : b.totalTzs);

  const policyBadge = isCancelled
    ? 'Cancelled - No Online Charge'
    : isPaidFull
      ? 'Paid in Full - Room Guaranteed'
      : isDepositPartial
        ? (b.depositAmountTzs > 0 ? `Deposit Credited: ${formatTzs(b.depositAmountTzs)}` : 'Deposit Recorded | Balance on Arrival')
        : 'TZS 0 Paid Online | Pay on Arrival';
  const polW = measureTextWidth(policyBadge, 'F2', 7.2) + 14;
  roundRectFillStroke(
    PAGE_W - MARGIN_X - 10 - polW,
    cursorY + 4,
    polW,
    16,
    8,
    isCancelled ? ROSE_BG : EMERALD_BG,
    isCancelled ? ROSE_BDR : EMERALD_BDR,
    0.7
  );
  drawTextCenter(policyBadge, PAGE_W - MARGIN_X - 10 - polW / 2, cursorY + 14.5, 'F2', 7.2, isCancelled ? ROSE_INK : EMERALD_INK);
  hLine(MARGIN_X, PAGE_W - MARGIN_X, cursorY + subH, BORDER, 0.75);

  // Table Column Header
  const thTop = cursorY + subH;
  rectFill(MARGIN_X + 0.5, thTop, CONTENT_W - 1, thH, MIST_BG);
  const colQtyX = MARGIN_X + 248;
  const colUnitRightX = MARGIN_X + 422;
  const colAmtRightX = PAGE_W - MARGIN_X - 12;
  drawText('ITEM / SERVICE DESCRIPTION', MARGIN_X + 12, thTop + 14.0, 'F2', 7.2, SLATE_500);
  drawText('STAY / QTY', colQtyX, thTop + 14.0, 'F2', 7.2, SLATE_500);
  drawTextRight('UNIT RATE', colUnitRightX, thTop + 14.0, 'F2', 7.2, SLATE_500);
  drawTextRight('AMOUNT (TZS)', colAmtRightX, thTop + 14.0, 'F2', 7.2, SLATE_500);
  hLine(MARGIN_X, PAGE_W - MARGIN_X, thTop + thH, BORDER, 0.75);

  // Clean Folio Line Items
  const roomLineDesc = `Room ${b.roomName}${b.roomTypeName ? ` - ${b.roomTypeName}` : ''}${b.roomFloor ? ` (${b.roomFloor})` : ''}`;
  const depositRow = isPaidFull
    ? ['Amount Already Paid / Credited', 'Paid in Full', '-', `-${formatTzs(b.depositAmountTzs || b.totalTzs)}`, true]
    : isDepositPartial
      ? [
          'Deposit Already Paid / Credited',
          b.depositAmountTzs > 0 ? 'Credited to Stay' : 'Recorded at Desk',
          '-',
          b.depositAmountTzs > 0 ? `-${formatTzs(b.depositAmountTzs)}` : 'Credited',
          true,
        ]
      : ['Online Deposit Charged Today', 'Zero Prepayment', 'TZS 0', 'TZS 0', true];
  const folioRows = [
    [
      roomLineDesc,
      `${b.nights} night${b.nights > 1 ? 's' : ''} (${b.checkInDate})`,
      formatTzs(b.pricePerNightTzs),
      formatTzs(b.totalTzs),
      false,
    ],
    [
      'Hospitality Taxes, VAT & Statutory Levies',
      'Included in Rate',
      'Included',
      'Included',
      false,
    ],
    depositRow,
  ];

  let rTop = thTop + thH;
  folioRows.forEach(([desc, qty, unit, amt, highlightGreen], idx) => {
    const baseline = rTop + rowH / 2 + 3;
    drawText(clipTextToWidth(desc, colQtyX - (MARGIN_X + 18), 'F1', 8.4), MARGIN_X + 12, baseline, idx === 0 ? 'F2' : 'F1', 8.4, INK);
    drawText(clipTextToWidth(qty, 120, 'F1', 8.0), colQtyX, baseline, 'F1', 8.0, SLATE_700);
    drawTextRight(unit, colUnitRightX, baseline, 'F1', 8.2, SLATE_700);
    drawTextRight(amt, colAmtRightX, baseline, 'F2', 8.5, highlightGreen ? EMERALD_INK : INK);
    rTop += rowH;
    if (idx < folioRows.length - 1) {
      hLine(MARGIN_X + 10, PAGE_W - MARGIN_X - 10, rTop, BORDER, 0.55);
    }
  });

  // Bright Warm Champagne-Gold Grand Total Bar
  rectFill(MARGIN_X + 0.5, rTop, CONTENT_W - 1, totalBarH, GOLD_SOFT_BG);
  rectFill(MARGIN_X + 0.5, rTop, 4.5, totalBarH, GOLD);
  hLine(MARGIN_X, PAGE_W - MARGIN_X, rTop, GOLD_BORDER, 0.85);
  hLine(MARGIN_X, PAGE_W - MARGIN_X, rTop + totalBarH, GOLD_BORDER, 0.85);
  drawText(
    isCancelled
      ? 'RESERVATION CANCELLED - NO BALANCE DUE'
      : (isPaidFull || isDepositPartial)
        ? 'REMAINING BALANCE DUE AT RECEPTION'
        : 'TOTAL DUE AT RECEPTION ON ARRIVAL',
    MARGIN_X + 14,
    rTop + 20.5,
    'F2',
    9.4,
    NAVY
  );
  drawTextRight(
    isCancelled ? 'TZS 0' : formatTzs(balanceDueTzs),
    colAmtRightX,
    rTop + 21.5,
    'F4',
    14.0,
    isCancelled ? ROSE_INK : (isPaidFull ? EMERALD_INK : GOLD_INK)
  );
  rTop += totalBarH;

  // Accepted Payment Methods Strip
  roundBottomBandFill(MARGIN_X, rTop, CONTENT_W, payFootH, 8, CHAMPAGNE);
  drawText(
    'Payment Accepted at Reception:  Cash (TZS)  |  M-Pesa  |  Yas Mixx (Tigo Pesa)  |  Airtel Money',
    MARGIN_X + 12,
    rTop + 15.2,
    'F2',
    7.8,
    GOLD_INK
  );
  // Re-stroke outer border crisply over internal band fills
  ops.push(`0.90 w ${rgbStroke(BORDER)} ${roundRectPath(MARGIN_X, cursorY, CONTENT_W, receiptBoxH, 8)} S`);
  cursorY += receiptBoxH;

  // 6. RECEPTION & STAY POLICIES + BILINGUAL TAXI DIRECTIONS
  cursorY += ultraCompactMode ? 10 : secGap;
  const infoCardGap = 14;
  const infoCardW = (CONTENT_W - infoCardGap) / 2;
  const infoCardH = ultraCompactMode ? 116 : 124;

  // Left Card: Reception & Stay Policies (NO Support Email)
  roundRectFill(MARGIN_X + 1.5, cursorY + 2, infoCardW, infoCardH, 8, SHADOW_TINT);
  roundRectFillStroke(MARGIN_X, cursorY, infoCardW, infoCardH, 8, WHITE, BORDER, 0.9);
  roundTopBandFill(MARGIN_X, cursorY, infoCardW, 24, 8, PEARL_BG);
  hLine(MARGIN_X, MARGIN_X + infoCardW, cursorY + 24, BORDER, 0.75);
  roundRectFill(MARGIN_X + 10, cursorY + 6.5, 3, 11, 1.5, GOLD);
  drawText('RECEPTION & STAY POLICIES', MARGIN_X + 18, cursorY + 15.5, 'F2', 8.0, NAVY);

  const isPaidPolicyDoc = Boolean(
    b.depositAmountTzs > 0 ||
    b.paymentState === 'paid' ||
    b.paymentState === 'partial'
  );
  const policyRows = [
    ['Check-In / Out:', lateInfo?.isSameDayImmediate ? 'Immediate (<06:00 EAT) | Out 10:00 EAT' : 'From 13:00 EAT  |  By 10:00 EAT', null, null],
    ['Front Desk:', '24/7 Reception & Guarded Parking', null, null],
    [
      isPaidPolicyDoc ? 'Policy:' : 'Cancellation:',
      isPaidPolicyDoc ? 'Zero refunds; upgrades only (emergencies: front desk)' : 'Free anytime before arrival',
      null,
      null,
    ],
    ['Phone:', b.hotelPhone, `tel:${b.hotelPhone}`, LINK_BLUE],
    ['WhatsApp:', `+${b.hotelWhatsapp}`, `https://wa.me/${b.hotelWhatsapp}`, EMERALD_INK],
  ];
  const polValX = MARGIN_X + 82;
  const polRowStep = ultraCompactMode ? 16.0 : 17.4;
  policyRows.forEach(([label, val, uri, valRgb], idx) => {
    const rowBaseline = cursorY + (ultraCompactMode ? 39 : 41) + idx * polRowStep;
    drawText(label, MARGIN_X + 11, rowBaseline, 'F2', 7.6, SLATE_500);
    const displayVal = clipTextToWidth(val, infoCardW - (polValX - MARGIN_X) - 10, uri ? 'F2' : 'F1', 7.8);
    drawText(displayVal, polValX, rowBaseline, uri ? 'F2' : 'F1', 7.8, valRgb || INK);
    if (uri) {
      const vw = measureTextWidth(displayVal, 'F2', 7.8);
      hLine(polValX, polValX + vw, rowBaseline + 1.8, valRgb || LINK_BLUE, 0.55);
      registerLink(polValX, rowBaseline - 9, vw, 13, uri, 2);
    }
  });

  // Right Card: Bilingual Swahili / English Taxi Directions (driver-ready print text)
  const rightCardX = MARGIN_X + infoCardW + infoCardGap;
  roundRectFill(rightCardX + 1.5, cursorY + 2, infoCardW, infoCardH, 8, SHADOW_TINT);
  roundRectFillStroke(rightCardX, cursorY, infoCardW, infoCardH, 8, WHITE, [167, 243, 208], 0.95);
  roundTopBandFill(rightCardX, cursorY, infoCardW, 24, 8, EMERALD_BG);
  hLine(rightCardX, rightCardX + infoCardW, cursorY + 24, [167, 243, 208], 0.75);
  roundRectFill(rightCardX + 10, cursorY + 6.5, 3, 11, 1.5, EMERALD_BDR);
  drawText('TAXI DIRECTIONS (ONYESHA DEREVA)', rightCardX + 18, cursorY + 15.5, 'F2', 7.6, EMERALD_INK);

  const dirInnerW = infoCardW - 22;
  const dirStep = ultraCompactMode ? 9.0 : 9.5;
  const swStartTop = cursorY + (ultraCompactMode ? 33.5 : 35);
  drawText('KISWAHILI:', rightCardX + 11, swStartTop, 'F2', 7.0, EMERALD_INK);
  const swLines = wrapTextToWidth(b.swahiliAddress, dirInnerW, 'F1', 7.6, 2);
  swLines.forEach((line, idx) => {
    drawText(line, rightCardX + 11, swStartTop + 9.5 + idx * dirStep, 'F1', 7.6, INK);
  });

  const enLabelTop = swStartTop + 9.5 + Math.max(1, swLines.length) * dirStep + (ultraCompactMode ? 6.5 : 8.5);
  drawText('ENGLISH:', rightCardX + 11, enLabelTop, 'F2', 7.0, EMERALD_INK);
  const enLines = wrapTextToWidth(`${b.hotelName} - ${b.hotelAddress}`, dirInnerW, 'F1', 7.6, 2);
  enLines.forEach((line, idx) => {
    drawText(line, rightCardX + 11, enLabelTop + 9.5 + idx * dirStep, 'F1', 7.6, INK);
  });

  const dirRuleTop = cursorY + infoCardH - 22;
  const dirFootBaseline = cursorY + infoCardH - 9.5;
  hLine(rightCardX + 11, rightCardX + infoCardW - 11, dirRuleTop, BORDER, 0.6);
  drawText('24/7 RECEPTION:', rightCardX + 11, dirFootBaseline, 'F2', 7.0, SLATE_500);
  drawText(
    clipTextToWidth(`${b.hotelPhone}  |  GPS: ${b.lat.toFixed(4)}, ${b.lng.toFixed(4)}`, dirInnerW - 72, 'F2', 7.4),
    rightCardX + 80,
    dirFootBaseline,
    'F2',
    7.4,
    INK
  );

  // 7. CLEAN EDITORIAL FOOTER (guaranteed below all content)
  const footerRuleTop = 798;
  hLine(MARGIN_X, PAGE_W - MARGIN_X, footerRuleTop, BORDER, 0.75);
  drawText(
    'Ilongostan Lodge Tanzania  |  Official Booking Confirmation, Check-In QR & Receipt',
    MARGIN_X,
    814,
    'F1',
    7.4,
    SLATE_500
  );
  const pageSuffix = '|  Page 1 of 1';
  const pageGap = 6;
  const pageSuffixW = measureTextWidth(pageSuffix, 'F1', 7.4);
  const hostW = measureTextWidth(publicHost, 'F2', 7.4);
  const rightFooterX = PAGE_W - MARGIN_X - pageSuffixW - pageGap - hostW;
  drawText(publicHost, rightFooterX, 814, 'F2', 7.4, LINK_BLUE);
  hLine(rightFooterX, rightFooterX + hostW, 815.6, LINK_BLUE, 0.45);
  registerLink(rightFooterX, 804, hostW, 13, publicOrigin, 2);
  drawText(pageSuffix, rightFooterX + hostW + pageGap, 814, 'F1', 7.4, SLATE_500);

  const contentStream = ops.join('\n');
  const contentBytesLen = contentStream.length;

  // Assemble ISO 32000-1 PDF 1.4 Objects with deterministic byte offsets
  const firstAnnotObjId = 9;
  const annotIds = links.map((_, idx) => firstAnnotObjId + idx);
  const annotsArrayStr = annotIds.map(id => `${id} 0 R`).join(' ');
  const infoObjId = firstAnnotObjId + links.length;

  const objects = [
    // 1: Catalog
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    // 2: Pages
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    // 3: Page
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R /F4 7 0 R /F5 8 0 R >> >> /Contents ${infoObjId + 1} 0 R /Annots [${annotsArrayStr}] >>\nendobj\n`,
    // 4: Helvetica
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    // 5: Helvetica-Bold
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    // 6: Courier-Bold
    '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    // 7: Times-Bold
    '7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    // 8: Times-Roman
    '8 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>\nendobj\n',
  ];

  // 9 .. (9 + links.length - 1): ISO 32000-1 Clickable Link Annotations
  links.forEach((lnk, idx) => {
    const objId = firstAnnotObjId + idx;
    const rect = `${lnk.x1.toFixed(2)} ${lnk.y1.toFixed(2)} ${lnk.x2.toFixed(2)} ${lnk.y2.toFixed(2)}`;
    objects.push(
      `${objId} 0 obj\n<< /Type /Annot /Subtype /Link /Rect [${rect}] /Border [0 0 0] /BS << /W 0 >> /F 4 /H /I /P 3 0 R /A << /Type /Action /S /URI /URI (${pdfEscape(lnk.uri)}) >> >>\nendobj\n`
    );
  });

  // Document Metadata Dictionary (/Info)
  objects.push(
    `${infoObjId} 0 obj\n<< /Title (${pdfEscape(`Ilongostan Lodge Booking Confirmation - ${b.bookingRef}`)}) /Author (Ilongostan Lodge) /Subject (${pdfEscape(`${b.hotelName} Room ${b.roomName} Confirmation & Receipt`)}) /Creator (Ilongostan Lodge Reservation System) >>\nendobj\n`
  );

  // Page Content Stream (placed as last object for clean reading)
  const streamObjId = infoObjId + 1;
  objects.push(
    `${streamObjId} 0 obj\n<< /Length ${contentBytesLen} >>\nstream\n${contentStream}\nendstream\nendobj\n`
  );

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
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoObjId} 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;

  const fullStr = pdfStr + xref + trailer;
  const bytes = encodeLatin1Bytes(fullStr);
  return {
    bytes,
    base64: bytesToBase64(bytes),
    filename,
    qrPayload,
  };
}
