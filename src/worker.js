import crypto from 'node:crypto';
import {
  verifyBridgeHeaders,
  fetchPmsSnapshot,
  fetchPmsBookingFolio,
  lockPmsBooking,
  cancelOrUpdatePmsBooking,
  amendPmsBooking,
} from './lib/pmsBridge.js';
import {
  todayUtcIso,
  todayEatIso,
  hotelBusinessDayEatIso,
  getHotelBusinessDayInfo,
  getBookingLateNightInfo,
  STANDARD_CHECK_IN_TIME,
  addDaysIso,
  expandStayDates,
  queryHotelAvailability,
  reconcileSnapshotToD1,
  safeJsonParse,
} from './lib/availability.js';
import {
  normalizeContactEmail,
  normalizeContactPhone,
  phonesMatch,
  issueGuestSessionToken,
  buildGuestCookieHeader,
  readGuestSessionFromRequest,
  verifyFirebaseGuestIdToken,
  SESSION_TTL_SEC,
} from './lib/guestAuth.js';
import {
  sendStaffBookingEmail,
  sendGuestBookingPdfEmail,
  sendGuestBookingAmendmentEmail,
  sendGuestStatusEmail,
  sendGuestCheckoutThankYouEmail,
  getConfiguredEmailProviders,
  handleInboundEmailMessage,
} from './lib/emailService.js';
import { generateBookingConfirmationPdf, buildBookingPdfFilename } from './lib/bookingPdf.js';
import { generateMasterStayInvoicePdf } from './lib/masterFolioPdf.js';
import {
  computeSyncFreshness,
  handleNooiBeaconProxy,
  handleNooiBridgeStatus,
} from './lib/nooiBridge.js';
import { checkRateLimit } from './lib/rateLimit.js';
import { computeBookingLifecycle } from './lib/bookingLifecycle.js';
import { buildLlmsTxt, buildLlmsFullTxt } from './lib/llmsContent.js';
import {
  ALL_COM_PERMISSIONS,
  COM_OWNER_PROFILE,
  ROLE_PRESETS,
  DEFAULT_SITE_SETTINGS,
  invalidateSiteSettingsCache,
  readSiteSettings,
  writeSiteSetting,
  canonBranchSlug,
  isFutureModeActiveForBranch,
  isOnlineBookingEnabledForBranch,
  resolveEffectiveBookingMode,
  hashAdminPasscode,
  verifyAdminPasscode,
  verifyMasterAdminKey,
  issueComToken,
  requireComAdmin,
  recordAdminAudit,
  buildMaintenanceHtml,
} from './lib/comAdmin.js';
import {
  BOOKING_MODES,
  ZERO_REFUND_CORE_POLICY,
  normalizeBookingModeSettings,
  validateBookingPaymentSubmission,
  evaluateModificationPolicy,
  buildPublicBookingPolicy,
} from './lib/bookingPolicy.js';
import {
  buildRecordCompletedStayStatement,
  recordCompletedStay,
  getGuestMembershipStatus,
  buildEmptyMembershipStatus,
  getAdminMembersSummary,
} from './lib/membership.js';

import {
  buildStageStatement,
  getArchiveStagingSummary,
  sealDailyArchiveLogs,
  listArchiveLogs,
  getArchiveDayLog,
  searchArchiveLogs,
  deleteArchiveDayLog,
  deleteArchiveRecord,
  exportArchiveBundle,
  wipeArchiveVault,
  purgeEntireArchiveVault,
} from './lib/archiveVault.js';

const HISTORY_RELAY_TTL_MS = 60 * 86400_000;
const CHECKOUT_PRUNE_GRACE_MS = 0;
const CANCELLED_PRUNE_GRACE_MS = 0;
const MAX_BOOKING_AMENDMENTS = 5;

function parseAmendmentHistory(raw) {
  if (Array.isArray(raw)) return raw.filter(x => x && typeof x === 'object');
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = safeJsonParse(raw, []);
    return Array.isArray(parsed) ? parsed.filter(x => x && typeof x === 'object') : [];
  }
  return [];
}

function hashGuestEmail(email) {
  const norm = normalizeContactEmail(email || '');
  if (!norm || !norm.includes('@')) return '';
  return crypto.createHash('sha256').update(`ilongostan-guest:${norm}`, 'utf8').digest('hex');
}

const LODGE_IDS = ['lodge1', 'lodge2', 'lodge3'];
const SLUG_TO_LODGE = {
  dar: 'lodge1',
  'dar-es-salaam': 'lodge1',
  lodge1: 'lodge1',
  mbeya: 'lodge2',
  lodge2: 'lodge2',
  dodoma: 'lodge3',
  lodge3: 'lodge3',
};

const clip = (val, max = 200) => String(val ?? '').trim().slice(0, max);
const TRANSIENT_D1_RE = /D1_ERROR|SQLITE_BUSY|SQLITE_LOCKED|database is locked|cannot start a transaction|Network connection lost|internal error|reset|timeout|temporarily/i;
const SAFE_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/i;
const localBridgeNonceCache = new Map();

async function withD1Retry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || '');
      const isTransient = err?.status === undefined && TRANSIENT_D1_RE.test(msg);
      if (!isTransient || i === attempts - 1) throw err;
      await new Promise(r => setTimeout(r, 65 * (i + 1)));
    }
  }
  throw lastErr;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HTML_CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://www.gstatic.com https://apis.google.com https://accounts.google.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://*.googleusercontent.com https://www.gstatic.com",
  "connect-src 'self' https://apis.google.com https://www.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://ilongostan-lodge-guests-tz.firebaseapp.com https://accounts.google.com https://cloudflareinsights.com",
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://maps.google.com https://www.google.com https://ilongostan-lodge-guests-tz.firebaseapp.com https://accounts.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

function xmlEsc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getSafePublicOrigin(url, env) {
  const canonicalDomain = String(env?.CANONICAL_DOMAIN || '').trim().toLowerCase().replace(/^www\./, '');
  if (canonicalDomain && SAFE_HOST_RE.test(canonicalDomain)) {
    return `https://${canonicalDomain}`;
  }
  const host = String(url?.host || '').trim().toLowerCase();
  const isLocalOrTest = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1' || url?.hostname === 'web.test';
  if (!isLocalOrTest && env?.SITE_ORIGIN) {
    try {
      const parsed = new URL(String(env.SITE_ORIGIN).trim());
      if (parsed.protocol === 'https:' && SAFE_HOST_RE.test(parsed.host)) {
        return parsed.origin;
      }
    } catch {}
  }
  const safeHost = SAFE_HOST_RE.test(host) ? host : 'ilongostan.com';
  return `https://${safeHost}`;
}

function withSecurityHeaders(response, { isHtml = false, isHttps = true, isPrivateHtml = false, preloadLinks = [] } = {}) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHttps) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (isHtml) {
    const ct = headers.get('Content-Type') || '';
    if (!ct || (ct.toLowerCase().startsWith('text/html') && !ct.toLowerCase().includes('charset'))) {
      headers.set('Content-Type', 'text/html; charset=utf-8');
    }
    headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    headers.set('Content-Security-Policy', HTML_CSP_POLICY);
    headers.set('Speculation-Rules', '"/assets/speculation-rules.json"');
    if (preloadLinks && preloadLinks.length) {
      for (const linkVal of preloadLinks) {
        headers.append('Link', linkVal);
      }
    }
    if (isPrivateHtml) {
      headers.set('Cache-Control', 'private, no-cache, must-revalidate');
      headers.set('Vary', 'Cookie');
    } else {
      headers.set('Cache-Control', 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400');
    }
  }
  const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(nullBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      ...extraHeaders,
    },
  });
}

function adminJsonRes(data, status = 200, extraHeaders = {}) {
  return jsonRes(data, status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-COM-Client',
    ...extraHeaders,
  });
}

function checkBrowserMutationSafety(request, url, env, { requireJson = true } = {}) {
  const secFetchSite = String(request.headers.get('Sec-Fetch-Site') || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return jsonRes({ code: 'CSRF_FORBIDDEN', error: 'Cross-site request blocked.' }, 403);
  }
  const originHeader = String(request.headers.get('Origin') || '').trim();
  if (originHeader) {
    let originHost = '';
    try {
      originHost = new URL(originHeader).host.toLowerCase();
    } catch {
      return jsonRes({ code: 'CSRF_FORBIDDEN', error: 'Invalid request origin.' }, 403);
    }
    const reqHost = url.host.toLowerCase();
    const canonicalDomain = String(env?.CANONICAL_DOMAIN || '').trim().toLowerCase().replace(/^www\./, '');
    let siteOriginHost = '';
    if (env?.SITE_ORIGIN) {
      try {
        siteOriginHost = new URL(String(env.SITE_ORIGIN).trim()).host.toLowerCase();
      } catch {}
    }
    const originAllowed =
      originHost === reqHost ||
      (canonicalDomain && (originHost === canonicalDomain || originHost === `www.${canonicalDomain}`)) ||
      (siteOriginHost && originHost === siteOriginHost);
    if (!originAllowed) {
      return jsonRes({ code: 'CSRF_FORBIDDEN', error: 'Origin mismatch.' }, 403);
    }
  }
  if (requireJson) {
    const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return jsonRes({ code: 'UNSUPPORTED_MEDIA_TYPE', error: 'Content-Type must be application/json.' }, 415);
    }
  }
  return null;
}

async function readRawBytesBounded(request, maxBytes = 65536) {
  const lenHdr = request.headers.get('Content-Length');
  if (lenHdr && /^\d+$/.test(lenHdr) && Number(lenHdr) > maxBytes) {
    throw Object.assign(new Error('Request body too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw Object.assign(new Error('Request body too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
  }
  return bytes;
}

async function readJsonBody(request, maxBytes = 65536) {
  const bytes = await readRawBytesBounded(request, maxBytes);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw Object.assign(new Error('Invalid UTF-8 payload'), { status: 400, code: 'INVALID_JSON' });
  }
  try {
    return { bytes, json: text ? JSON.parse(text) : {} };
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { status: 400, code: 'INVALID_JSON' });
  }
}

async function claimBridgeNonce(db, nonce, nowMs = Date.now()) {
  const expiresAt = nowMs + 600_000;
  try {
    await db.prepare('INSERT INTO bridge_nonces(nonce, expires_at) VALUES(?, ?)').bind(nonce, expiresAt).run();
    return true;
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (/UNIQUE|PRIMARY KEY/i.test(msg)) return false;
    if (/no such table/i.test(msg)) {
      for (const [k, exp] of localBridgeNonceCache.entries()) {
        if (exp <= nowMs) localBridgeNonceCache.delete(k);
      }
      if (localBridgeNonceCache.has(nonce)) return false;
      localBridgeNonceCache.set(nonce, expiresAt);
      return true;
    }
    throw err;
  }
}

function isVerifiedEmailSession(session) {
  return Boolean(session && session.provider === 'firebase' && session.emailVerified === true && session.email);
}

function generateBookingRef(hotelSlug, nowMs = Date.now()) {
  const code = String(hotelSlug || 'ilo').slice(0, 3).toUpperCase();
  const datePart = hotelBusinessDayEatIso(nowMs).replace(/-/g, '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `ILO-${code}-${datePart}-${rand}`;
}

function clientIp(request) {
  return clip(request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown', 80);
}

function contactMatches(booking, contactRaw) {
  const contactStr = String(contactRaw || '').trim();
  if (!contactStr) return false;
  const emailNorm = normalizeContactEmail(contactStr);
  const bEmail = normalizeContactEmail(booking?.guest_email || booking?.guestEmail || '');
  if (emailNorm.includes('@') && bEmail && emailNorm === bEmail) return true;
  if (phonesMatch(booking?.guest_phone || booking?.guestPhone || '', contactStr)) return true;
  return false;
}

function bookingObjToRowFallback(b = {}, hotelIdFallback = '', refFallback = '') {
  const folioJson = b.folioSnapshot ? JSON.stringify(b.folioSnapshot) : (b.folio_json || null);
  return {
    id: b.id || '',
    booking_ref: b.bookingRef || b.booking_ref || refFallback,
    pms_booking_id: b.pmsBookingId || b.pms_booking_id || '',
    hotel_id: b.hotelId || b.hotel_id || hotelIdFallback,
    hotel_slug: b.hotelSlug || b.hotel_slug || '',
    hotel_name: b.hotelName || b.hotel_name || '',
    hotel_city: b.hotelCity || b.hotel_city || '',
    hotel_address: b.hotelAddress || b.hotel_address || '',
    hotel_phone: b.hotelPhone || b.hotel_phone || '',
    hotel_whatsapp: b.hotelWhatsapp || b.hotel_whatsapp || '',
    hotel_map_embed_url: b.hotelMapEmbedUrl || b.hotel_map_embed_url || '',
    room_id: b.roomId || b.room_id || '',
    room_name: b.roomName || b.room_name || '',
    room_floor: b.roomFloor || b.room_floor || '',
    room_type_name: b.roomTypeName || b.room_type_name || '',
    guest_name: b.guestName || b.guest_name || '',
    guest_phone: b.guestPhone || b.guest_phone || '',
    guest_email: b.guestEmail || b.guest_email || '',
    guests_count: b.guestsCount ?? b.guests_count ?? 1,
    check_in_date: b.checkInDate || b.check_in_date || '',
    check_out_date: b.checkOutDate || b.check_out_date || '',
    nights: b.nights || 1,
    price_per_night_tzs: b.pricePerNightTzs ?? b.price_per_night_tzs ?? 0,
    total_tzs: b.totalTzs ?? b.total_tzs ?? 0,
    expected_arrival_time: b.expectedArrivalTime || b.expected_arrival_time || '',
    special_requests: b.specialRequests || b.special_requests || '',
    status: b.status || 'checked_out',
    payment_state: b.paymentState || b.payment_state || 'paid',
    cancel_source: b.cancelSource || b.cancel_source || '',
    cancel_note: b.cancelNote || b.cancel_note || '',
    checked_in_at: b.checkedInAt || b.checked_in_at || null,
    checked_out_at: b.checkedOutAt || b.checked_out_at || null,
    hotel_unpaid_hold_until: b.unpaidHoldUntil || b.hotel_unpaid_hold_until || '21:00',
    hotel_check_out_time: b.checkOutTime || b.hotel_check_out_time || '10:00',
    pms_sync_status: b.pmsSyncStatus || b.pms_sync_status || 'SYNCED',
    created_at: b.createdAt || b.created_at || new Date().toISOString(),
    updated_at: b.updatedAt || b.updated_at || new Date().toISOString(),
    cancelled_at: b.cancelledAt || b.cancelled_at || null,
    folio_json: folioJson,
  };
}

async function processCheckoutThankYou(env, row, hotel, publicOrigin = 'https://ilongostan.com', rawFetch = fetch) {
  let folio = row?.folio_json ? safeJsonParse(row.folio_json, null) : null;
  if (folio && (typeof folio !== 'object' || Array.isArray(folio))) folio = null;
  let lodgeSettings = null;
  if (!folio && row?.hotel_id && row?.booking_ref) {
    try {
      const res = await fetchPmsBookingFolio(env, row.hotel_id, row.booking_ref, rawFetch);
      if (res?.ok && res.data?.folio && typeof res.data.folio === 'object') {
        folio = res.data.folio;
        lodgeSettings = res.data.lodgeSettings || null;
        if (row.id && env?.DB) {
          await env.DB.prepare('UPDATE bookings SET folio_json = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(folio), new Date().toISOString(), row.id)
            .run()
            .catch(() => {});
        }
      } else if (!res?.ok && (Number(res?.status || 0) >= 500 || Number(res?.status || 0) === 0)) {
        return { ok: false, transient: true, status: 'pms_folio_unavailable' };
      } else if (res?.ok && res.data?.lodgeSettings) {
        lodgeSettings = res.data.lodgeSettings;
      }
    } catch {
      return { ok: false, transient: true, status: 'pms_folio_unavailable' };
    }
  }
  const bookingObj = formatBookingRecord({
    ...row,
    ...(folio ? { folio_json: JSON.stringify(folio) } : {}),
  });
  const emailRes = await sendGuestCheckoutThankYouEmail(env, env.DB, bookingObj, hotel, {
    folio,
    lodgeSettings,
    publicOrigin,
    rawFetch,
  });
  return {
    ...emailRes,
    transient: isTransientEmailStatus(emailRes?.status),
  };
}

async function runCheckoutEmailRetryJob(env, hotelId, payload = {}, rawFetch = fetch) {
  const ref = String(payload?.bookingRef || payload?.booking?.bookingRef || payload?.booking?.booking_ref || '').trim().toUpperCase();
  const [row, hotel] = await Promise.all([
    ref ? withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref)).catch(() => null) : Promise.resolve(null),
    withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(hotelId).first()).catch(() => null),
  ]);
  const effectiveRow = row || (payload?.booking || ref
    ? bookingObjToRowFallback(payload?.booking || {}, hotelId, ref)
    : null);
  if (!effectiveRow || !effectiveRow.booking_ref) {
    return { ok: true, status: 'skipped_missing_booking' };
  }
  return processCheckoutThankYou(
    env,
    effectiveRow,
    hotel,
    payload?.publicOrigin || env?.SITE_ORIGIN || 'https://ilongostan.com',
    rawFetch
  );
}

async function notifyGuestTransitions(env, transitions = [], publicOrigin = 'https://ilongostan.com', rawFetch = fetch, nowMs = Date.now()) {
  if (!env?.DB || !Array.isArray(transitions) || !transitions.length) return;
  for (const t of transitions) {
    if (!t || !t.bookingRef) continue;
    if (t.kind === 'cancelled') {
      try {
        const row = await fetchJoinedBookingByRef(env.DB, t.bookingRef);
        if (!row) continue;
        const bookingObj = formatBookingRecord(row, nowMs);
        const resolvedCancelSource = t.cancelSource || bookingObj.cancelSource || 'hotel_cancel';
        const resolvedCancelNote = t.cancelNote || bookingObj.cancelNote || '';
        if (row.guest_email && resolvedCancelSource !== 'guest_online') {
          const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first().catch(() => null);
          const res = await sendGuestStatusEmail(env, env.DB, bookingObj, hotel, {
            cancelSource: resolvedCancelSource,
            cancelNote: resolvedCancelNote,
            publicOrigin,
            rawFetch,
          });
          if (isTransientEmailStatus(res?.status)) {
            await enqueueRetryJob(env, 'GUEST_STATUS_EMAIL_RETRY', row.hotel_id, {
              booking: bookingObj,
              cancelSource: resolvedCancelSource,
              cancelNote: resolvedCancelNote,
              publicOrigin,
            });
          }
        }
        await archiveAndWipeBookingRow(env.DB, row, nowMs).catch(() => {});
      } catch {}
    } else if (t.kind === 'checked_out') {
      try {
        const row = await fetchJoinedBookingByRef(env.DB, t.bookingRef);
        if (!row) continue;
        await recordCompletedStay(env.DB, row, nowMs, 'pms_checkout').catch(() => {});
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first().catch(() => null);
        const res = await processCheckoutThankYou(env, row, hotel, publicOrigin, rawFetch);
        if (res?.transient) {
          await enqueueRetryJob(env, 'GUEST_CHECKOUT_EMAIL_RETRY', row.hotel_id, {
            bookingRef: t.bookingRef,
            booking: formatBookingRecord(row, nowMs),
            publicOrigin,
          });
        } else {
          const freshRow = await fetchJoinedBookingByRef(env.DB, t.bookingRef).catch(() => null);
          await archiveAndWipeBookingRow(env.DB, freshRow || row, nowMs).catch(() => {});
        }
      } catch {}
    }
  }
}

async function syncAllHotelsFromPms(env, rawFetch = fetch, { force = false, publicOrigin = '', nowMs = Date.now() } = {}) {
  const origin = publicOrigin || env?.SITE_ORIGIN || 'https://ilongostan.com';
  const results = [];
  for (const lodgeId of LODGE_IDS) {
    try {
      const res = await fetchPmsSnapshot(env, lodgeId, rawFetch);
      if (res.ok && res.data?.rooms) {
        const reconciled = await reconcileSnapshotToD1(env.DB, res.data, 'synced', { force, nowMs });
        if (reconciled?.transitions?.length) {
          await notifyGuestTransitions(env, reconciled.transitions, origin, rawFetch, nowMs);
        }
        results.push({ lodgeId, ok: true, ...reconciled });
      } else {
        const errMsg = res.data?.error || `HTTP ${res.status}`;
        await env.DB.prepare(
          `INSERT INTO sync_state(hotel_id, last_synced_at, last_status, last_error)
           VALUES(?, ?, 'degraded', ?)
           ON CONFLICT(hotel_id) DO UPDATE SET last_synced_at = excluded.last_synced_at, last_status = 'degraded', last_error = excluded.last_error`
        ).bind(lodgeId, new Date().toISOString(), String(errMsg).slice(0, 300)).run().catch(() => {});
        results.push({ lodgeId, ok: false, status: res.status, error: errMsg });
      }
    } catch (err) {
      results.push({ lodgeId, ok: false, error: err?.message || 'SYNC_ERROR' });
    }
  }
  return results;
}

async function enqueueRetryJob(env, jobType, hotelId, payload) {
  const nowMs = Date.now();
  const id = `job_${crypto.randomUUID()}`;
  const iso = new Date(nowMs).toISOString();
  await env.DB.prepare(
    `INSERT INTO sync_retry_queue(id, job_type, hotel_id, payload_json, attempts, max_attempts, next_retry_at, status, created_at, updated_at)
     VALUES(?, ?, ?, ?, 0, 8, ?, 'pending', ?, ?)`
  ).bind(id, jobType, hotelId, JSON.stringify(payload || {}), nowMs + 60_000, iso, iso).run().catch(() => {});

  if (env.SYNC_QUEUE && typeof env.SYNC_QUEUE.send === 'function') {
    await env.SYNC_QUEUE.send({ jobId: id, jobType, hotelId, payload }).catch(() => {});
  }
  return id;
}

async function drainRetryQueue(env, rawFetch = fetch) {
  const nowMs = Date.now();
  const staleProcessingIso = new Date(nowMs - 15 * 60_000).toISOString();
  await env.DB.prepare(
    "UPDATE sync_retry_queue SET status = 'pending', updated_at = ? WHERE status = 'processing' AND updated_at < ?"
  ).bind(new Date(nowMs).toISOString(), staleProcessingIso).run().catch(() => {});
  const due = await env.DB.prepare(
    "SELECT * FROM sync_retry_queue WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20"
  ).bind(nowMs).all();

  let processed = 0;
  for (const job of due.results || []) {
    const claimIso = new Date().toISOString();
    const claim = await env.DB.prepare(
      "UPDATE sync_retry_queue SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'"
    ).bind(claimIso, job.id).run().catch(() => ({ meta: { changes: 0 } }));
    if (!claim?.meta?.changes) continue;

    processed++;
    let ok = false;
    let errText = '';
    try {
      const payload = JSON.parse(job.payload_json || '{}');
      if (job.job_type === 'PMS_RESYNC') {
        const snap = await fetchPmsSnapshot(env, job.hotel_id, rawFetch);
        if (snap.ok && snap.data?.rooms) {
          const rec = await reconcileSnapshotToD1(env.DB, snap.data, 'synced_retry');
          if (rec?.transitions?.length) {
            await notifyGuestTransitions(env, rec.transitions, env?.SITE_ORIGIN || 'https://ilongostan.com', rawFetch);
          }
          ok = true;
        } else {
          errText = snap.data?.error || `HTTP ${snap.status}`;
        }
      } else if (job.job_type === 'PMS_CANCEL_RETRY') {
        const cancelRes = await cancelOrUpdatePmsBooking(env, job.hotel_id, {
          websiteBookingRef: payload.websiteBookingRef || '',
          pmsBookingId: payload.pmsBookingId || '',
          mode: 'cancel',
          reason: payload.reason || 'Auto-rollback retry',
        }, rawFetch);
        ok = Boolean(cancelRes?.ok || cancelRes?.status === 404);
        if (!ok) errText = cancelRes?.data?.error || `HTTP ${cancelRes?.status || 503}`;
      } else if (job.job_type === 'STAFF_EMAIL_RETRY') {
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotel_id).first();
        const emailRes = await sendStaffBookingEmail(env, env.DB, payload.booking || {}, hotel, payload.eventKind || '', rawFetch);
        ok =
          emailRes?.status === 'skipped_sender_owned' ||
          emailRes?.status === 'skipped_non_urgent' ||
          (emailRes?.status !== 'failed' && !String(emailRes?.status || '').startsWith('http_'));
        if (!ok) errText = emailRes?.status || 'EMAIL_RETRY_FAILED';
      } else if (job.job_type === 'GUEST_PDF_EMAIL_RETRY') {
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotel_id).first();
        const emailRes = await sendGuestBookingPdfEmail(
          env,
          env.DB,
          payload.booking || {},
          hotel,
          {
            recipientEmail: payload.recipient || '',
            extras: payload.extras || {},
            publicOrigin: payload.publicOrigin || 'https://ilongostan.com',
            rawFetch,
          }
        );
        ok = Boolean(emailRes?.ok || emailRes?.alreadySent);
        if (!ok) errText = emailRes?.detail || emailRes?.status || 'GUEST_EMAIL_RETRY_FAILED';
      } else if (job.job_type === 'GUEST_AMENDMENT_EMAIL_RETRY') {
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotel_id).first();
        const emailRes = await sendGuestBookingAmendmentEmail(
          env,
          env.DB,
          payload.booking || {},
          hotel,
          {
            amendmentEntry: payload.amendmentEntry || null,
            recipientEmail: payload.recipient || '',
            extras: payload.extras || {},
            publicOrigin: payload.publicOrigin || 'https://ilongostan.com',
            rawFetch,
          }
        );
        ok = Boolean(emailRes?.ok || emailRes?.alreadySent);
        if (!ok) errText = emailRes?.detail || emailRes?.status || 'GUEST_AMENDMENT_EMAIL_RETRY_FAILED';
      } else if (job.job_type === 'GUEST_STATUS_EMAIL_RETRY') {
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotel_id).first();
        const emailRes = await sendGuestStatusEmail(
          env,
          env.DB,
          payload.booking || {},
          hotel,
          {
            cancelSource: payload.cancelSource || '',
            cancelNote: payload.cancelNote || '',
            publicOrigin: payload.publicOrigin || 'https://ilongostan.com',
            rawFetch,
          }
        );
        ok = Boolean(emailRes?.ok || emailRes?.alreadySent || emailRes?.status === 'skipped_no_email');
        if (!ok) errText = emailRes?.detail || emailRes?.status || 'GUEST_STATUS_EMAIL_RETRY_FAILED';
      } else if (job.job_type === 'GUEST_CHECKOUT_EMAIL_RETRY') {
        const res = await runCheckoutEmailRetryJob(env, job.hotel_id, payload, rawFetch);
        ok = Boolean(res?.ok || res?.alreadySent || res?.status === 'skipped_no_email');
        if (!ok) errText = res?.detail || res?.status || 'GUEST_CHECKOUT_EMAIL_RETRY_FAILED';
      }
    } catch (err) {
      errText = err?.message || 'RETRY_FAILED';
    }

    const iso = new Date().toISOString();
    if (ok) {
      await env.DB.prepare("UPDATE sync_retry_queue SET status = 'completed', updated_at = ? WHERE id = ?")
        .bind(iso, job.id).run();
    } else {
      const nextAttempts = Number(job.attempts || 0) + 1;
      const terminal = nextAttempts >= Number(job.max_attempts || 8);
      const backoffMs = Math.min(3600_000, 60_000 * Math.pow(2, nextAttempts));
      await env.DB.prepare(
        'UPDATE sync_retry_queue SET attempts = ?, status = ?, next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?'
      ).bind(nextAttempts, terminal ? 'dead_letter' : 'pending', nowMs + backoffMs, String(errText).slice(0, 400), iso, job.id).run();
    }
  }
  return processed;
}

function extractPdfExtras(raw = {}) {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw.extras && typeof raw.extras === 'object' ? raw.extras : raw;
  return {
    companyName: clip(src.companyName || '', 100),
    companyTin: clip(src.companyTin || '', 40),
    vehiclePlate: clip(src.vehiclePlate || '', 24).toUpperCase(),
    preCheckedIn: Boolean(src.preCheckedIn),
    signatureText: clip(src.signatureText || '', 80),
    companions: Array.isArray(src.companions)
      ? src.companions.map(c => clip(c?.name || c || '', 60)).filter(Boolean).slice(0, 6)
      : [],
  };
}

function isTransientEmailStatus(status) {
  return Boolean(status === 'failed' || /^http_(408|425|429|5\d\d)$/.test(String(status || '')));
}

function sessionOwnsBooking(session, row) {
  return Boolean(
    session &&
    row &&
    (
      (row.guest_uid && row.guest_uid === session.uid) ||
      (isVerifiedEmailSession(session) && row.guest_email && normalizeContactEmail(row.guest_email) === session.email)
    )
  );
}

async function fetchJoinedBookingByRef(db, ref) {
  return db.prepare(
    `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
            h.slug AS hotel_slug, h.address AS hotel_address, h.email AS hotel_email, h.map_embed_url AS hotel_map_embed_url,
            h.unpaid_hold_until AS hotel_unpaid_hold_until, h.check_out_time AS hotel_check_out_time,
            rt.name AS room_type_name, r.floor AS room_floor
     FROM bookings b
     JOIN hotels h ON h.id = b.hotel_id
     LEFT JOIN room_types rt ON rt.id = b.room_type_id
     LEFT JOIN rooms r ON r.id = b.room_id
     WHERE b.booking_ref = ? LIMIT 1`
  ).bind(ref).first();
}

function formatBookingRecordBase(r) {
  const folioSnapshot = r.folio_json ? safeJsonParse(r.folio_json, null) : null;
  return {
    bookingRef: r.booking_ref,
    pmsBookingId: r.pms_booking_id,
    hotelId: r.hotel_id,
    hotelSlug: r.hotel_slug,
    hotelName: r.hotel_name,
    hotelCity: r.hotel_city,
    hotelAddress: r.hotel_address,
    hotelPhone: r.hotel_phone,
    hotelWhatsapp: r.hotel_whatsapp || '',
    hotelMapEmbedUrl: r.hotel_map_embed_url || '',
    roomId: r.room_id,
    roomName: r.room_name,
    roomFloor: r.room_floor || '',
    roomTypeName: r.room_type_name || '',
    guestName: r.guest_name,
    guestPhone: r.guest_phone,
    guestEmail: r.guest_email,
    guestsCount: r.guests_count,
    checkInDate: r.check_in_date,
    checkOutDate: r.check_out_date,
    nights: r.nights,
    pricePerNightTzs: r.price_per_night_tzs,
    totalTzs: r.total_tzs,
    expectedArrivalTime: r.expected_arrival_time,
    specialRequests: r.special_requests,
    status: r.status,
    paymentState: r.payment_state || (r.status === 'deposit_paid' ? 'partial' : 'unpaid'),
    depositAmountTzs: Math.max(0, Math.round(Number(r.deposit_amount_tzs ?? r.depositAmountTzs ?? 0) || 0)),
    bookingMode: String(r.booking_mode || r.bookingMode || 'free_for_all'),
    paymentOption: String(r.payment_option || r.paymentOption || 'unpaid'),
    noRefundAcknowledged: Boolean(r.no_refund_ack ?? r.noRefundAcknowledged),
    revision: Math.max(1, Math.round(Number(r.revision || 1) || 1)),
    lastAmendedAt: r.last_amended_at || r.lastAmendedAt || null,
    amendmentHistory: parseAmendmentHistory(r.amendment_history_json ?? r.amendmentHistory),
    cancelSource: r.cancel_source || '',
    cancelNote: r.cancel_note || '',
    checkedInAt: r.checked_in_at || null,
    checkedOutAt: r.checked_out_at || null,
    unpaidHoldUntil: r.hotel_unpaid_hold_until || r.unpaid_hold_until || '21:00',
    checkOutTime: r.hotel_check_out_time || r.check_out_time || '10:00',
    pmsSyncStatus: r.pms_sync_status,
    createdAt: r.created_at,
    updatedAt: r.updated_at || r.created_at,
    cancelledAt: r.cancelled_at || null,
    lateNightNotice: getBookingLateNightInfo({
      createdAt: r.created_at,
      checkInDate: r.check_in_date,
      checkOutDate: r.check_out_date,
    }),
    ...(folioSnapshot && typeof folioSnapshot === 'object' && !Array.isArray(folioSnapshot) ? { folioSnapshot } : {}),
  };
}

function withLifecycle(record, nowMs = Date.now()) {
  if (!record) return record;
  return { ...record, lifecycle: computeBookingLifecycle(record, nowMs) };
}

function formatBookingRecord(r, nowMs = Date.now()) {
  return withLifecycle(formatBookingRecordBase(r), nowMs);
}

function formatArchivedRecordForLookup(rec, hotelRow = null, nowMs = Date.now()) {
  if (!rec) return null;
  const statusLower = String(rec.status || '').trim().toLowerCase();
  const resolvedCancelSource = rec.cancelSource || (statusLower === 'cancelled' ? 'hotel_cancel' : '');
  const merged = {
    bookingRef: String(rec.bookingRef || '').trim().toUpperCase(),
    pmsBookingId: rec.pmsBookingId || '',
    hotelId: rec.hotelId || hotelRow?.id || '',
    hotelSlug: rec.hotelSlug || hotelRow?.slug || '',
    hotelName: rec.hotelName || hotelRow?.name || '',
    hotelCity: rec.hotelCity || hotelRow?.city || '',
    hotelAddress: rec.hotelAddress || hotelRow?.address || '',
    hotelPhone: rec.hotelPhone || hotelRow?.phone || '',
    hotelWhatsapp: rec.hotelWhatsapp || hotelRow?.whatsapp || '',
    hotelMapEmbedUrl: rec.hotelMapEmbedUrl || hotelRow?.map_embed_url || '',
    roomId: rec.roomId || '',
    roomName: rec.roomName || '',
    roomFloor: rec.roomFloor || '',
    roomTypeName: rec.roomTypeName || '',
    guestName: rec.guestName || '',
    guestPhone: rec.guestPhone || '',
    guestEmail: rec.guestEmail || '',
    guestsCount: Math.max(1, Number(rec.guestsCount ?? 1) || 1),
    checkInDate: rec.checkInDate || '',
    checkOutDate: rec.checkOutDate || '',
    nights: Math.max(1, Number(rec.nights || 1) || 1),
    pricePerNightTzs: Number(rec.pricePerNightTzs ?? 0) || 0,
    totalTzs: Number(rec.totalTzs ?? 0) || 0,
    expectedArrivalTime: rec.expectedArrivalTime || null,
    specialRequests: rec.specialRequests || null,
    status: rec.status || (rec.recordType === 'cancelled' ? 'cancelled' : 'checked_out'),
    paymentState: rec.paymentState || 'unpaid',
    depositAmountTzs: Math.max(0, Math.round(Number(rec.depositAmountTzs ?? rec.deposit_amount_tzs ?? 0) || 0)),
    revision: Math.max(1, Math.round(Number(rec.revision || 1) || 1)),
    lastAmendedAt: rec.lastAmendedAt || rec.last_amended_at || null,
    amendmentHistory: parseAmendmentHistory(rec.amendmentHistory ?? rec.amendment_history_json),
    cancelSource: resolvedCancelSource,
    cancelNote: rec.cancelNote || '',
    checkedInAt: rec.checkedInAt || null,
    checkedOutAt: rec.checkedOutAt || null,
    unpaidHoldUntil: rec.unpaidHoldUntil || hotelRow?.unpaid_hold_until || '21:00',
    checkOutTime: rec.checkOutTime || hotelRow?.check_out_time || '10:00',
    pmsSyncStatus: 'archived',
    createdAt: rec.createdAt || rec.archivedFromRealtimeAt || null,
    updatedAt: rec.finalizedAt || rec.archivedFromRealtimeAt || rec.createdAt || null,
    cancelledAt: rec.cancelledAt || null,
    ...(rec.folioSnapshot && typeof rec.folioSnapshot === 'object' ? { folioSnapshot: rec.folioSnapshot } : {}),
    ...(rec.folioSummary && typeof rec.folioSummary === 'object' ? { folioSummary: rec.folioSummary } : {}),
  };
  return withLifecycle(merged, nowMs);
}

/**
 * Compact, phone-free record forwarded to the guest's own Google Drive vault via the short-lived relay.
 */
function buildRelayRecord(row, nowMs = Date.now()) {
  const rec = formatBookingRecordBase(row);
  delete rec.guestPhone;
  delete rec.specialRequests;
  delete rec.lateNightNotice;
  delete rec.pmsSyncStatus;
  if (Array.isArray(rec.amendmentHistory) && rec.amendmentHistory.length) {
    rec.amendmentHistory = rec.amendmentHistory.map(entry => ({
      ...entry,
      changes: Array.isArray(entry.changes)
        ? entry.changes.map(c => (c && c.field === 'guestPhone'
            ? { field: 'guestPhone', label: c.label || 'Phone / WhatsApp', from: 'Updated', to: 'Updated' }
            : c))
        : [],
    }));
  }
  if (rec.folioSnapshot && typeof rec.folioSnapshot === 'object') {
    const cleanFolio = { ...rec.folioSnapshot };
    delete cleanFolio.customerPhone;
    if (Array.isArray(cleanFolio.payments)) {
      cleanFolio.payments = cleanFolio.payments.map(p => {
        if (!p || typeof p !== 'object') return p;
        const { mobilePhone: _mobilePhone, ...rest } = p;
        return rest;
      });
    }
    rec.folioSnapshot = cleanFolio;
  }
  rec.relayedAt = new Date(nowMs).toISOString();
  return withLifecycle(rec, nowMs);
}

async function listGuestHistory(db, session = {}, nowMs = Date.now()) {
  const uid = String(session?.uid || '').trim();
  const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
  if (!uid && !emailHash) return [];
  const res = await db.prepare(
    `SELECT booking_ref, record_json FROM guest_history_relay
     WHERE (guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != '')
     ORDER BY created_at DESC LIMIT 200`
  ).bind(uid, uid, emailHash, emailHash).all().catch(() => ({ results: [] }));
  const out = [];
  for (const row of res?.results || []) {
    const parsed = safeJsonParse(row.record_json, null);
    if (parsed && parsed.bookingRef) out.push(withLifecycle(parsed, nowMs));
  }
  return out;
}

async function listGuestBookings(db, session = {}, nowMs = Date.now()) {
  const uid = String(session?.uid || '').trim();
  const verifiedEmail = isVerifiedEmailSession(session) ? normalizeContactEmail(session.email) : '';
  if (!uid && !verifiedEmail) return [];

  const baseSelect = `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
            h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
            h.unpaid_hold_until AS hotel_unpaid_hold_until, h.check_out_time AS hotel_check_out_time,
            rt.name AS room_type_name, r.floor AS room_floor
     FROM bookings b
     JOIN hotels h ON h.id = b.hotel_id
     LEFT JOIN room_types rt ON rt.id = b.room_type_id
     LEFT JOIN rooms r ON r.id = b.room_id`;

  const queries = [];
  if (uid) {
    queries.push(db.prepare(`${baseSelect} WHERE b.guest_uid = ? ORDER BY b.created_at DESC LIMIT 50`).bind(uid).all());
  }
  if (verifiedEmail) {
    queries.push(db.prepare(`${baseSelect} WHERE LOWER(b.guest_email) = ? ORDER BY b.created_at DESC LIMIT 50`).bind(verifiedEmail).all());
  }

  const results = await Promise.all(queries);
  const dedup = new Map();
  for (const res of results) {
    for (const row of res?.results || []) {
      if (row && !dedup.has(row.id)) dedup.set(row.id, row);
    }
  }
  return Array.from(dedup.values())
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, 50)
    .map(r => formatBookingRecord(r, nowMs));
}

/**
 * Atomically hands a terminal booking to the guest's Google-history relay (when signed in/emailed),
 * stages it into the same-day Archive Collector buffer (`archive_day_buffer`), and wipes it from live `bookings`.
 */
async function archiveAndWipeBookingRow(db, row, nowMs = Date.now()) {
  if (!db || !row?.id || !row?.booking_ref) return { wiped: false, relayed: false, staged: false, recordType: '' };
  const record = formatBookingRecordBase(row);
  const lc = computeBookingLifecycle(record, nowMs);
  if (!lc.isTerminal) return { wiped: false, relayed: false, staged: false, recordType: '' };

  const nowIso = new Date(nowMs).toISOString();
  const emailHash = hashGuestEmail(row.guest_email || '');
  const relayStmts = [];
  if (row.guest_uid || emailHash) {
    const relay = buildRelayRecord(row, nowMs);
    relayStmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO guest_history_relay(booking_ref, guest_uid, guest_email_hash, final_phase, record_json, created_at, expires_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        row.booking_ref,
        row.guest_uid || null,
        emailHash || null,
        relay.lifecycle?.phase || 'completed',
        JSON.stringify(relay),
        nowIso,
        new Date(nowMs + HISTORY_RELAY_TTL_MS).toISOString()
      )
    );
  }
  const staged = buildStageStatement(db, row, lc, nowMs);
  const isCompletedStay = lc.phase === 'completed' || String(row.status || '').trim().toLowerCase() === 'checked_out';
  const memberStmt = isCompletedStay ? buildRecordCompletedStayStatement(db, row, nowMs, 'archive_wipe') : null;
  const delStmt = db.prepare('DELETE FROM bookings WHERE id = ?').bind(row.id);

  const runBatch = async stmts => {
    if (typeof db.batch === 'function') await db.batch(stmts);
    else for (const s of stmts) await s.run();
  };

  let didStage = false;
  try {
    await runBatch([...relayStmts, ...(memberStmt ? [memberStmt] : []), ...(staged ? [staged.stmt] : []), delStmt]);
    didStage = Boolean(staged);
  } catch (err) {
    if (/no such table/i.test(String(err?.message || err || ''))) {
      await runBatch([...relayStmts, delStmt]);
    } else {
      throw err;
    }
  }

  return {
    wiped: true,
    relayed: relayStmts.length > 0,
    staged: didStage,
    recordType: staged?.record?.recordType || '',
  };
}

/**
 * Automatically prune server-side terminal bookings (completed, cancelled, expired) into
 * the guest relay + same-day Archive Collector buffer, keeping live D1 strictly limited to
 * active & in-house reservations while preserving double-booking availability intact.
 */
export async function pruneUnusedServerData(db, nowMs = Date.now()) {
  if (!db) {
    return {
      todayEat: '',
      businessDayEat: '',
      prunedCalendar: 0,
      prunedBookings: 0,
      stagedForArchive: 0,
      prunedEmailLocks: 0,
      prunedCheckoutEmailLocks: 0,
      prunedEmailLogs: 0,
      prunedRetryJobs: 0,
      prunedAuditLogs: 0,
      prunedRateLimits: 0,
      prunedNonces: 0,
      relayedBookings: 0,
      prunedRelay: 0,
    };
  }
  const businessDayEat = hotelBusinessDayEatIso(nowMs);
  const cutoff1hSec = Math.floor(nowMs / 1000) - 3600;
  const cutoff24hIso = new Date(nowMs - 24 * 3600_000).toISOString();
  const cutoff7dIso = new Date(nowMs - 7 * 86400_000).toISOString();
  const cutoff30dIso = new Date(nowMs - 30 * 86400_000).toISOString();

  const runDelete = async (sql, ...params) => {
    try {
      const res = await db.prepare(sql).bind(...params).run();
      return Number(res?.meta?.changes || 0);
    } catch {
      return 0;
    }
  };

  const prunedCalendar = await runDelete(
    "DELETE FROM availability_calendar WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') AND date < ?",
    businessDayEat
  );

  // Terminal bookings (checked out, cancelled, or expired at check-out time) leave live `bookings` immediately.
  // Each wiped booking is handed to guest_history_relay (if signed in/emailed) and staged in archive_day_buffer.
  const nowIso = new Date(nowMs).toISOString();
  const terminalUpperIso = new Date(nowMs + 86400_000).toISOString();
  const todayEatDate = todayEatIso(nowMs);
  let prunedBookings = 0;
  let relayedBookings = 0;
  let stagedForArchive = 0;
  try {
    const candRes = await db.prepare(
      `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
              h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
              h.unpaid_hold_until AS hotel_unpaid_hold_until, h.check_out_time AS hotel_check_out_time,
              rt.name AS room_type_name, r.floor AS room_floor
       FROM bookings b
       LEFT JOIN hotels h ON h.id = b.hotel_id
       LEFT JOIN room_types rt ON rt.id = b.room_type_id
       LEFT JOIN rooms r ON r.id = b.room_id
       WHERE (b.status = 'cancelled' AND b.updated_at <= ?)
          OR (b.status = 'checked_out' AND b.updated_at <= ?)
          OR b.check_out_date <= ?
       LIMIT 300`
    ).bind(terminalUpperIso, terminalUpperIso, todayEatDate).all();
    const pendingRes = await db.prepare(
      `SELECT COALESCE(
         json_extract(payload_json, '$.bookingRef'),
         json_extract(payload_json, '$.booking.bookingRef'),
         json_extract(payload_json, '$.booking.booking_ref'),
         json_extract(payload_json, '$.websiteBookingRef')
       ) AS ref
       FROM sync_retry_queue WHERE status IN ('pending', 'processing')`
    ).all().catch(() => ({ results: [] }));
    const pendingRefs = new Set((pendingRes?.results || []).map(r => String(r.ref || '').toUpperCase()).filter(Boolean));

    for (const row of candRes?.results || []) {
      if (!row?.booking_ref || pendingRefs.has(String(row.booking_ref).toUpperCase())) continue;
      const record = formatBookingRecordBase(row);
      const lc = computeBookingLifecycle(record, nowMs);
      if (!lc.isTerminal) continue;

      try {
        const res = await archiveAndWipeBookingRow(db, row, nowMs);
        if (res.wiped) {
          prunedBookings += 1;
          if (res.relayed) relayedBookings += 1;
          if (res.staged) stagedForArchive += 1;
        }
      } catch {}
    }
  } catch {}
  const prunedRelay = await runDelete('DELETE FROM guest_history_relay WHERE expires_at < ?', nowIso);
  const prunedEmailLocks = await runDelete(
    `DELETE FROM booking_guest_emails
     WHERE status IN ('sent', 'failed_retryable', 'sending')
       AND claimed_at < ?
       AND (sent_at IS NULL OR sent_at < ?)
       AND booking_ref NOT IN (SELECT booking_ref FROM bookings)`,
    cutoff24hIso,
    cutoff24hIso
  );
  const prunedAmendmentEmailLocks = await runDelete(
    `DELETE FROM booking_amendment_emails
     WHERE status IN ('sent', 'failed_retryable', 'sending')
       AND claimed_at < ?
       AND (sent_at IS NULL OR sent_at < ?)
       AND booking_ref NOT IN (SELECT booking_ref FROM bookings)`,
    cutoff24hIso,
    cutoff24hIso
  );
  const prunedCheckoutEmailLocks = await runDelete(
    `DELETE FROM booking_checkout_emails
     WHERE status IN ('sent', 'failed_retryable', 'sending')
       AND claimed_at < ?
       AND (sent_at IS NULL OR sent_at < ?)
       AND booking_ref NOT IN (SELECT booking_ref FROM bookings)`,
    cutoff7dIso,
    cutoff7dIso
  );
  const prunedEmailLogs = await runDelete('DELETE FROM email_alerts_log WHERE created_at < ?', cutoff7dIso);
  const prunedRetryJobs = await runDelete(
    `DELETE FROM sync_retry_queue WHERE status IN ('completed', 'failed') AND updated_at < ?`,
    cutoff24hIso
  );
  const prunedAuditLogs = await runDelete('DELETE FROM admin_audit_logs WHERE created_at < ?', cutoff30dIso);
  const prunedRateLimits = await runDelete('DELETE FROM rate_limits WHERE window_start < ?', cutoff1hSec);
  const prunedNonces = await runDelete('DELETE FROM bridge_nonces WHERE expires_at < ?', nowMs);

  return {
    todayEat: businessDayEat,
    businessDayEat,
    prunedCalendar,
    prunedBookings,
    stagedForArchive,
    prunedEmailLocks,
    prunedAmendmentEmailLocks,
    prunedCheckoutEmailLocks,
    prunedEmailLogs,
    prunedRetryJobs,
    prunedAuditLogs,
    prunedRateLimits,
    prunedNonces,
    relayedBookings,
    prunedRelay,
  };
}

async function handleMediaRequest(request, env, url) {
  const key = url.pathname.replace(/^\/+/, '');
  if (!key.startsWith('media/') || key.includes('..')) {
    return jsonRes({ code: 'MEDIA_NOT_FOUND', error: 'Media asset not found' }, 404);
  }
  const isHttps = url.protocol === 'https:';
  const ext = key.split('.').pop()?.toLowerCase() || '';
  const contentTypes = {
    avif: 'image/avif',
    webp: 'image/webp',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    json: 'application/json; charset=utf-8',
  };
  const cacheControl = ext === 'json' ? 'public, max-age=300' : 'public, max-age=31536000, immutable';

  if (env.MEDIA_BUCKET && typeof env.MEDIA_BUCKET.get === 'function') {
    const obj = await env.MEDIA_BUCKET.get(key);
    if (obj && obj.body) {
      return new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': contentTypes[ext] || obj.httpMetadata?.contentType || 'application/octet-stream',
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
          ...(isHttps ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
          'X-Media-Source': 'cloudflare-r2',
        },
      });
    }
  }

  if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
    const assetRes = await env.ASSETS.fetch(request);
    if (assetRes.ok) {
      const headers = new Headers(assetRes.headers);
      if (contentTypes[ext]) headers.set('Content-Type', contentTypes[ext]);
      headers.set('Cache-Control', cacheControl);
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      if (isHttps) headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      headers.set('X-Media-Source', 'cloudflare-assets');
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }
  }
  return jsonRes({ code: 'MEDIA_NOT_FOUND', error: 'Media asset not found' }, 404);
}

export function createWebsiteWorker({ rawFetch = fetch, nowFn = () => Date.now(), verifyPaymentProof = null } = {}) {
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();
      const isHttps = url.protocol === 'https:';

      try {
      const canonicalDomain = String(env?.CANONICAL_DOMAIN || '').trim().toLowerCase().replace(/^www\./, '');
      const reqHost = url.hostname.toLowerCase();
      if (
        canonicalDomain &&
        (method === 'GET' || method === 'HEAD') &&
        !path.startsWith('/api/') &&
        !path.startsWith('/webhooks/') &&
        (reqHost === `www.${canonicalDomain}` || reqHost.endsWith('.workers.dev'))
      ) {
        return withSecurityHeaders(Response.redirect(`https://${canonicalDomain}${url.pathname}${url.search}`, 301), { isHttps });
      }

      if (path === '/robots.txt' && (method === 'GET' || method === 'HEAD')) {
        const origin = getSafePublicOrigin(url, env);
        const body = [
          'User-agent: Googlebot',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          'User-agent: Googlebot-Image',
          'Allow: /',
          '',
          'User-agent: Google Favicon',
          'Allow: /',
          '',
          'User-agent: Google-Extended',
          'Allow: /',
          '',
          'User-agent: Bingbot',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          'User-agent: OAI-SearchBot',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          'User-agent: GPTBot',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          'User-agent: ChatGPT-User',
          'Allow: /',
          '',
          'User-agent: PerplexityBot',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          'User-agent: ClaudeBot',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          'User-agent: Applebot-Extended',
          'Allow: /',
          '',
          'User-agent: *',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /webhooks/',
          '',
          `Sitemap: ${origin}/sitemap.xml`,
          `# LLM Knowledge Index: ${origin}/llms.txt`,
          '',
        ].join('\n');
        return withSecurityHeaders(new Response(method === 'HEAD' ? null : body, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        }), { isHttps });
      }

      if ((path === '/llms.txt' || path === '/llms-full.txt') && (method === 'GET' || method === 'HEAD')) {
        const origin = getSafePublicOrigin(url, env);
        const body = path === '/llms-full.txt' ? buildLlmsFullTxt(origin) : buildLlmsTxt(origin);
        return withSecurityHeaders(new Response(method === 'HEAD' ? null : body, {
          status: 200,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        }), { isHttps });
      }

      if (path === '/sitemap.xml' && (method === 'GET' || method === 'HEAD')) {
        const origin = xmlEsc(getSafePublicOrigin(url, env));
        const lastmod = todayEatIso(nowFn());
        const pages = [
          {
            path: '/',
            priority: '1.0',
            changefreq: 'daily',
            images: [
              { loc: '/media/tour/IMG-20260330-WA0016.webp?v=hd2', title: 'ILONGOSTAN LODGE', caption: 'Official Tanzania hospitality flagship across Dodoma, Mbeya, and Dar es Salaam' },
              { loc: '/media/tour/IMG-20260330-WA0018.webp?v=hd2', title: 'Ilongostan Lodge Mbeya', caption: 'Southern Highlands property at 4C4P+69 Mbeya' },
              { loc: '/media/tour/IMG-20260330-WA0015.webp?v=hd2', title: 'Ilongostan Lodge Dar es Salaam', caption: 'Airport Rd property near Julius Nyerere International Airport' },
            ],
          },
          {
            path: '/dodoma',
            priority: '0.9',
            changefreq: 'daily',
            images: [
              { loc: '/media/tour/IMG-20260330-WA0016.webp?v=hd2', title: 'Ilongostan Lodge Dodoma — 17 Luxury Rooms', caption: 'Dodoma flagship exterior in Tanzania capital city' },
              { loc: '/media/rooms/standard/20260401_093044.webp?v=hd2', title: 'Dodoma Standard Room', caption: 'Handcrafted dark wood room from TZS 40,000 per night' },
              { loc: '/media/rooms/executive/20260401_092037.webp?v=hd2', title: 'Dodoma Executive Suite', caption: 'Spacious business suite from TZS 50,000 per night' },
              { loc: '/media/rooms/queen/20260401_100005.webp?v=hd2', title: 'Dodoma Royal Queen Suite', caption: 'Balcony suite from TZS 60,000 per night' },
              { loc: '/media/rooms/prince/20260401_091329.webp?v=hd2', title: 'Dodoma Royal Prince Suite', caption: 'Generous lounge suite at TZS 70,000 per night' },
              { loc: '/media/rooms/king/20260401_093636.webp?v=hd2', title: 'Dodoma Royal King Suite', caption: 'Top-floor panoramic suite at TZS 70,000 per night' },
            ],
          },
          {
            path: '/mbeya',
            priority: '0.9',
            changefreq: 'daily',
            images: [
              { loc: '/media/tour/IMG-20260330-WA0018.webp?v=hd2', title: 'Ilongostan Lodge Mbeya — Southern Highlands', caption: 'Mbeya branch at 4C4P+69 with 16 rooms' },
              { loc: '/media/rooms/standard/20260401_093044.webp?v=hd2', title: 'Mbeya Highland Standard Room', caption: 'Cozy highland room from TZS 25,000 per night' },
              { loc: '/media/tour/IMG-20260330-WA0013.webp?v=hd2', title: 'Mbeya Highland Comfort Room', caption: 'Spacious double room from TZS 30,000 per night' },
              { loc: '/media/rooms/prince/20260401_091329.webp?v=hd2', title: 'Mbeya Executive Suite', caption: 'Premier suite from TZS 35,000 per night' },
            ],
          },
          {
            path: '/dar',
            priority: '0.9',
            changefreq: 'daily',
            images: [
              { loc: '/media/tour/IMG-20260330-WA0015.webp?v=hd2', title: 'Ilongostan Lodge Dar es Salaam — Airport Rd', caption: '13 air-conditioned rooms minutes from JNIA Airport' },
              { loc: '/media/rooms/standard/20260401_093044.webp?v=hd2', title: 'Dar Coastal Standard Room', caption: 'Air-conditioned Airport Rd room from TZS 35,000 per night' },
              { loc: '/media/rooms/executive/20260401_092116.webp?v=hd2', title: 'Dar Executive Room', caption: 'Business room with dedicated workspace at TZS 45,000 per night' },
              { loc: '/media/rooms/king/20260401_093636.webp?v=hd2', title: 'Dar 1st Floor Deluxe Suite', caption: 'Elevated suite up to TZS 60,000 per night' },
            ],
          },
          { path: '/portal', priority: '0.7', changefreq: 'weekly', images: [] },
          { path: '/privacy', priority: '0.4', changefreq: 'monthly', images: [] },
        ];
        const urlsXml = pages.map(p => {
          const imgBlock = (p.images || [])
            .map(img => `<image:image><image:loc>${origin}${xmlEsc(img.loc)}</image:loc><image:title>${xmlEsc(img.title)}</image:title>${img.caption ? `<image:caption>${xmlEsc(img.caption)}</image:caption>` : ''}</image:image>`)
            .join('');
          return `  <url><loc>${origin}${p.path}</loc><lastmod>${lastmod}</lastmod><changefreq>${p.changefreq}</changefreq><priority>${p.priority}</priority>${imgBlock}</url>`;
        }).join('\n');
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urlsXml}\n</urlset>\n`;
        return withSecurityHeaders(new Response(method === 'HEAD' ? null : xml, {
          status: 200,
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        }), { isHttps });
      }

      const CANONICAL_PATH_REDIRECTS = {
        '/index.html': '/',
        '/dodoma.html': '/dodoma',
        '/dodoma/': '/dodoma',
        '/mbeya.html': '/mbeya',
        '/mbeya/': '/mbeya',
        '/dar.html': '/dar',
        '/dar/': '/dar',
        '/dar-es-salaam': '/dar',
        '/dar-es-salaam/': '/dar',
        '/portal.html': '/portal',
        '/portal/': '/portal',
        '/my-bookings': '/portal',
        '/my-bookings/': '/portal',
        '/privacy.html': '/privacy',
        '/privacy/': '/privacy',
      };
      if ((method === 'GET' || method === 'HEAD') && Object.prototype.hasOwnProperty.call(CANONICAL_PATH_REDIRECTS, path)) {
        return withSecurityHeaders(
          Response.redirect(`${url.origin}${CANONICAL_PATH_REDIRECTS[path]}${url.search}`, 301),
          { isHttps }
        );
      }

      if (path.startsWith('/media/') && (method === 'GET' || method === 'HEAD')) {
        return handleMediaRequest(request, env, url);
      }

      if (path === '/api/health' && method === 'GET') {
        const [syncRows, hotelCount] = await withD1Retry(() => Promise.all([
          env.DB.prepare('SELECT hotel_id, pms_epoch, pms_seq, business_day, last_synced_at, last_status FROM sync_state ORDER BY hotel_id ASC').all(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM hotels').first(),
        ]));
        const guestEmailProviders = getConfiguredEmailProviders(env);
        const syncFreshness = computeSyncFreshness(syncRows.results || [], nowFn());
        return jsonRes({
          ok: true,
          service: 'ilongostan-lodge-web',
          architecture: 'cloudflare-first',
          hotelsSeeded: Number(hotelCount?.cnt || 0),
          r2Bound: Boolean(env.MEDIA_BUCKET),
          archiveKvBound: Boolean(env.ARCHIVE_KV),
          queuesBound: Boolean(env.SYNC_QUEUE),
          emailServiceBound: Boolean(env.EMAIL_SENDER),
          guestEmailConfigured: guestEmailProviders.length > 0,
          guestEmailProviders,
          firebaseGuestAuthConfigured: Boolean(env.FIREBASE_GUEST_PROJECT_ID),
          pmsBridgeConfigured: Boolean(env.WEBSITE_BRIDGE_SECRET && env.PMS_GATEWAY_URL),
          nooiBridgeConfigured: Boolean(env.NOOI_CONSOLE_WORKER_URL && env.NOOI_BEACON_HMAC_SECRET),
          lastSyncAt: syncFreshness.lastSyncAt,
          syncAgeSeconds: syncFreshness.syncAgeSeconds,
          businessDayInfo: getHotelBusinessDayInfo(nowFn()),
          syncState: syncRows.results || [],
        });
      }

      if (path === '/api/nooi/beacon' && method === 'POST') {
        return handleNooiBeaconProxy(request, env, rawFetch, nowFn());
      }

      if (path === '/api/nooi/bridge-status' && method === 'GET') {
        return handleNooiBridgeStatus(request, env, nowFn());
      }

      if (path.startsWith('/api/admin/') && method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-COM-Client',
            'Access-Control-Max-Age': '86400',
          },
        });
      }

      if (path === '/api/hotels' && method === 'GET') {
        const businessDayInfo = getHotelBusinessDayInfo(nowFn());
        const today = businessDayInfo.businessDay;
        const tomorrow = businessDayInfo.nextBusinessDay;
        const [hotelsRes, roomsRes, busyTodayRes, tiersRes, siteSettings] = await withD1Retry(() => Promise.all([
          env.DB.prepare('SELECT * FROM hotels ORDER BY id DESC').all(),
          env.DB.prepare("SELECT id, hotel_id, is_ooo FROM rooms WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') AND is_active = 1").all(),
          env.DB.prepare(
            "SELECT DISTINCT hotel_id, room_id FROM availability_calendar WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') AND date >= ? AND date < ? AND status != 'available'"
          ).bind(today, tomorrow).all(),
          env.DB.prepare("SELECT hotel_id, id, slug, name, price_tzs, photos_json FROM room_types WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') ORDER BY sort_order ASC").all(),
          readSiteSettings(env.DB),
        ]));

        const activeRoomsByHotel = new Map();
        const bookableIdsByHotel = new Map();
        for (const r of roomsRes.results || []) {
          const hid = String(r.hotel_id);
          activeRoomsByHotel.set(hid, (activeRoomsByHotel.get(hid) || 0) + 1);
          if (!r.is_ooo) {
            if (!bookableIdsByHotel.has(hid)) bookableIdsByHotel.set(hid, new Set());
            bookableIdsByHotel.get(hid).add(String(r.id));
          }
        }

        const busyCountByHotel = new Map();
        for (const b of busyTodayRes.results || []) {
          const hid = String(b.hotel_id);
          const bookableSet = bookableIdsByHotel.get(hid);
          if (!bookableSet || bookableSet.has(String(b.room_id))) {
            busyCountByHotel.set(hid, (busyCountByHotel.get(hid) || 0) + 1);
          }
        }

        const hotels = (hotelsRes.results || []).map(h => {
          const hotelTiers = (tiersRes.results || []).filter(t => t.hotel_id === h.id).map(t => ({
            id: t.id,
            slug: t.slug,
            name: t.name,
            priceTzs: Number(t.price_tzs),
            coverPhoto: (safeJsonParse(t.photos_json, []))[0] || h.hero_image,
          }));
          const activeCount = activeRoomsByHotel.get(h.id) || 0;
          const totalRooms = activeCount > 0 ? activeCount : Number(h.room_count || 0);
          const bookableCount = activeCount > 0 ? (bookableIdsByHotel.get(h.id)?.size || 0) : totalRooms;
          const busy = busyCountByHotel.get(h.id) || 0;
          const futureMode = isFutureModeActiveForBranch(siteSettings, h.slug);
          const minCheckInDate = futureMode ? tomorrow : today;
          const onlineBookingEnabled = isOnlineBookingEnabledForBranch(siteSettings, h.slug);
          const bookingMode = resolveEffectiveBookingMode(siteSettings, h.slug);
          const bookingPolicy = buildPublicBookingPolicy(siteSettings, h.slug);
          return {
            id: h.id,
            slug: h.slug,
            name: h.name,
            city: h.city,
            address: h.address,
            phone: h.phone,
            whatsapp: h.whatsapp,
            email: h.email,
            tagline: h.tagline,
            description: h.description,
            mapEmbedUrl: h.map_embed_url,
            heroImage: h.hero_image,
            roomCount: totalRooms,
            bookableRoomCount: bookableCount,
            availableTonight: futureMode ? null : Math.max(0, bookableCount - busy),
            futureMode,
            minCheckInDate,
            futureModeNotice: futureMode ? siteSettings.futureMode.notice : '',
            onlineBookingEnabled,
            bookingMode,
            bookingPolicy,
            minPriceTzs: Number(h.min_price_tzs),
            maxPriceTzs: Number(h.max_price_tzs),
            badgeLabel: h.badge_label,
            tiers: hotelTiers,
          };
        });
        return jsonRes({
          ok: true,
          today,
          tomorrow,
          businessDayInfo,
          siteControls: {
            futureMode: siteSettings.futureMode,
            bookingMode: siteSettings.bookingMode,
            maintenanceMode: siteSettings.bookingControls.maintenanceMode,
            onlineBookingEnabled: siteSettings.bookingControls.onlineBookingEnabled,
            branchBookingEnabled: siteSettings.bookingControls.branchBookingEnabled,
            guestPortalEnabled: siteSettings.bookingControls.guestPortalEnabled,
            expressPreCheckinEnabled: siteSettings.bookingControls.expressPreCheckinEnabled,
          },
          hotels,
        });
      }

      const availMatch = path.match(/^\/api\/hotels\/([a-z0-9-]+)\/availability$/i);
      if (availMatch && method === 'GET') {
        const slug = availMatch[1].toLowerCase();
        const nowMs = nowFn();
        const businessDayInfo = getHotelBusinessDayInfo(nowMs);
        const siteSettings = await readSiteSettings(env.DB);
        const futureMode = isFutureModeActiveForBranch(siteSettings, slug);
        const minCheckIn = futureMode ? businessDayInfo.nextBusinessDay : businessDayInfo.businessDay;
        const rawCheckIn = clip(url.searchParams.get('checkIn') || '', 20);
        const rawCheckOut = clip(url.searchParams.get('checkOut') || '', 20);
        const isValidCalendarIso = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && addDaysIso(d, 0) === d;
        if (rawCheckIn && !isValidCalendarIso(rawCheckIn)) {
          return jsonRes({ code: 'INVALID_DATE_RANGE', error: 'Invalid date range (must be 1 to 60 nights)' }, 400);
        }
        if (rawCheckOut && !isValidCalendarIso(rawCheckOut)) {
          return jsonRes({ code: 'INVALID_DATE_RANGE', error: 'Invalid date range (must be 1 to 60 nights)' }, 400);
        }
        let checkIn = rawCheckIn || minCheckIn;
        let checkOut = rawCheckOut;
        let clampedFromPastDate = false;
        let clampedFromFutureMode = false;
        if (rawCheckIn && rawCheckIn < minCheckIn) {
          const requestedNights = Math.max(1, expandStayDates(rawCheckIn, rawCheckOut, 60).length || 1);
          checkIn = minCheckIn;
          checkOut = addDaysIso(minCheckIn, requestedNights);
          clampedFromPastDate = rawCheckIn < businessDayInfo.businessDay;
          clampedFromFutureMode = Boolean(futureMode && rawCheckIn >= businessDayInfo.businessDay);
        } else if (!checkOut || checkOut <= checkIn) {
          checkOut = addDaysIso(checkIn, 1);
        }
        const excludeBookingRef = clip(url.searchParams.get('excludeBookingRef') || '', 60).toUpperCase();
        try {
          const data = await withD1Retry(() =>
            queryHotelAvailability(env.DB, SLUG_TO_LODGE[slug] || slug, checkIn, checkOut, nowMs, {
              minCheckInDate: minCheckIn,
              excludeBookingRef,
            })
          );
          if (!data) return jsonRes({ code: 'HOTEL_NOT_FOUND', error: 'Hotel branch not found' }, 404);
          return jsonRes({
            ok: true,
            clampedFromPastDate,
            clampedFromFutureMode,
            futureMode,
            minCheckInDate: minCheckIn,
            futureModeNotice: futureMode ? siteSettings.futureMode.notice : '',
            onlineBookingEnabled: isOnlineBookingEnabledForBranch(siteSettings, slug),
            bookingMode: resolveEffectiveBookingMode(siteSettings, slug),
            bookingPolicy: buildPublicBookingPolicy(siteSettings, slug),
            ...data,
          });
        } catch (err) {
          return jsonRes(
            { code: err?.code || 'SERVICE_UNAVAILABLE', error: err?.message || 'Temporary availability lookup error' },
            err?.status || 503
          );
        }
      }

      if (path === '/api/bookings' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const siteSettings = await readSiteSettings(env.DB);
        const rl = await checkRateLimit(
          env.DB,
          `booking:${clientIp(request)}`,
          siteSettings.securityPolicy.bookingRateLimitPerMin,
          60
        );
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many booking attempts. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }

        let parsed;
        try {
          parsed = await readJsonBody(request, 32768);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }

        const body = parsed.json;
        const hotelKey = String(body?.hotelSlug || body?.hotelId || '').trim().toLowerCase();
        const lodgeId = SLUG_TO_LODGE[hotelKey] || hotelKey;
        const hotel = await withD1Retry(() =>
          env.DB.prepare('SELECT * FROM hotels WHERE id = ? OR slug = ? LIMIT 1').bind(lodgeId, hotelKey).first()
        );
        if (!hotel) return jsonRes({ code: 'HOTEL_NOT_FOUND', error: 'Unknown hotel branch' }, 404);

        if (!isOnlineBookingEnabledForBranch(siteSettings, hotel.slug)) {
          return jsonRes({
            code: 'BOOKING_PAUSED',
            error: siteSettings.bookingControls.maintenanceMode
              ? siteSettings.bookingControls.maintenanceMessage
              : `Online reservations for ${hotel.name} are temporarily paused by reception. Please call ${hotel.phone || 'reception'} directly.`,
          }, 503);
        }

        const checkInDate = clip(body?.checkInDate, 20);
        const checkOutDate = clip(body?.checkOutDate, 20);
        const stayDates = expandStayDates(checkInDate, checkOutDate, 60);
        if (!stayDates.length) {
          return jsonRes({ code: 'INVALID_DATES', error: 'Check-out date must be 1 to 60 nights after check-in date.' }, 400);
        }
        const nowMs = nowFn();
        const businessDayInfo = getHotelBusinessDayInfo(nowMs);
        const minCheckIn = businessDayInfo.businessDay;
        const maxCheckIn = addDaysIso(minCheckIn, 540);
        if (checkInDate < minCheckIn || checkInDate > maxCheckIn) {
          return jsonRes({
            code: 'INVALID_DATES',
            businessDay: minCheckIn,
            error: `Check-in date must be on or after ${minCheckIn} (current hotel day; rolls over at 06:00 EAT) and within the next 18 months.`,
          }, 400);
        }
        const branchFutureMode = isFutureModeActiveForBranch(siteSettings, hotel.slug);
        if (branchFutureMode && checkInDate <= businessDayInfo.businessDay) {
          return jsonRes({
            code: 'SAME_DAY_BOOKING_DISABLED',
            futureMode: true,
            businessDay: businessDayInfo.businessDay,
            minCheckInDate: businessDayInfo.nextBusinessDay,
            error: `${siteSettings.futureMode.notice} Earliest online check-in is ${businessDayInfo.nextBusinessDay}.`,
          }, 400);
        }

        const session = readGuestSessionFromRequest(request, env);
        const guestName = clip(body?.guestName, 120);
        const guestPhone = clip(body?.guestPhone, 40);
        const rawGuestEmail = normalizeContactEmail(body?.guestEmail || '');
        const guestEmail = rawGuestEmail || (session?.email ? normalizeContactEmail(session.email) : '');
        const expectedArrivalTime = clip(body?.expectedArrivalTime || '', 16);
        const specialRequests = clip(body?.specialRequests || '', 400);
        const guestsCount = Math.max(1, Math.min(8, Math.round(Number(body?.guestsCount || 1) || 1)));
        const requestedRoomId = clip(body?.roomId || '', 80);
        const requestedTierSlug = clip(body?.roomTypeSlug || body?.roomTypeId || '', 80).toLowerCase();

        if (!guestName || guestPhone.replace(/[^\d]/g, '').length < 7) {
          return jsonRes({ code: 'INVALID_GUEST_DETAILS', error: 'Full name and a valid phone number are required.' }, 400);
        }
        if (guestEmail && !EMAIL_RE.test(guestEmail)) {
          return jsonRes({ code: 'INVALID_EMAIL', error: 'Please enter a valid email address or leave email blank.' }, 400);
        }
        if (expectedArrivalTime && !TIME_HHMM_RE.test(expectedArrivalTime)) {
          return jsonRes({ code: 'INVALID_ARRIVAL_TIME', error: 'Expected arrival time must use HH:MM format (e.g. 13:00).' }, 400);
        }

        let resolvedTierId = '';
        let candidateRoomIds = [];
        if (requestedTierSlug) {
          const tier = await withD1Retry(() => env.DB.prepare('SELECT id FROM room_types WHERE hotel_id = ? AND (slug = ? OR id = ?) LIMIT 1')
            .bind(hotel.id, requestedTierSlug, requestedTierSlug).first());
          if (tier) resolvedTierId = tier.id;
        }

        const idempotencyKey = clip(body?.idempotencyKey || '', 120) || crypto.randomUUID();
        const existingIdemp = await withD1Retry(() => env.DB.prepare(
          `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
                  h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
                  rt.name AS room_type_name, r.floor AS room_floor
           FROM bookings b
           JOIN hotels h ON h.id = b.hotel_id
           LEFT JOIN room_types rt ON rt.id = b.room_type_id
           LEFT JOIN rooms r ON r.id = b.room_id
           WHERE b.idempotency_key = ? LIMIT 1`
        ).bind(idempotencyKey).first());
        if (existingIdemp) {
          const sameReservation =
            existingIdemp.hotel_id === hotel.id &&
            existingIdemp.check_in_date === checkInDate &&
            existingIdemp.check_out_date === checkOutDate &&
            phonesMatch(existingIdemp.guest_phone, guestPhone) &&
            String(existingIdemp.guest_name || '').trim().toLowerCase() === guestName.toLowerCase() &&
            (!requestedRoomId || existingIdemp.room_id === requestedRoomId) &&
            (!requestedTierSlug || (resolvedTierId && existingIdemp.room_type_id === resolvedTierId));
          if (!sameReservation) {
            return jsonRes({
              code: 'IDEMPOTENCY_CONFLICT',
              error: 'Idempotency key already used for a different reservation.',
            }, 409);
          }
          return jsonRes({
            ok: true,
            idempotent: true,
            booking: formatBookingRecord({
              ...existingIdemp,
              hotel_unpaid_hold_until: hotel.unpaid_hold_until,
              hotel_check_out_time: hotel.check_out_time,
            }, nowFn()),
            emailReceipt: {
              eligible: Boolean(session?.email),
              status: 'idempotent_existing',
              ...(session?.email ? { recipient: session.email } : {}),
            },
          }, 200);
        }

        if (requestedTierSlug) {
          if (!resolvedTierId) {
            return jsonRes({ code: 'INVALID_ROOM_TYPE', error: 'Selected room category does not exist at this branch.' }, 400);
          }
          const tierRooms = await withD1Retry(() => env.DB.prepare('SELECT id FROM rooms WHERE hotel_id = ? AND room_type_id = ? AND is_active = 1 AND is_ooo = 0')
            .bind(hotel.id, resolvedTierId).all());
          candidateRoomIds = (tierRooms.results || []).map(r => String(r.id));
          if (!candidateRoomIds.length) {
            return jsonRes({
              code: 'ROOM_UNAVAILABLE',
              error: 'No bookable rooms are currently open in that category.',
              availableRoomIds: [],
              otherTierAvailableCount: 0,
            }, 409);
          }
          if (requestedRoomId && !candidateRoomIds.includes(requestedRoomId)) {
            return jsonRes({
              code: 'INVALID_ROOM_FOR_TIER',
              error: 'Selected room does not belong to the chosen category or is currently unavailable.',
            }, 400);
          }
        }

        const effectiveBookingMode = resolveEffectiveBookingMode(siteSettings, hotel.slug);
        const membershipThreshold = siteSettings.bookingMode?.membershipThresholdDays || 7;
        const membership = session
          ? await getGuestMembershipStatus(env.DB, {
              uid: session.uid,
              email: session.email,
              emailVerified: isVerifiedEmailSession(session),
              threshold: membershipThreshold,
            })
          : buildEmptyMembershipStatus(membershipThreshold);

        let estimatedNightlyTzs = Number(hotel.min_price_tzs || 0);
        if (requestedRoomId) {
          const reqRoomPriceRow = await withD1Retry(() =>
            env.DB.prepare('SELECT price_tzs FROM rooms WHERE id = ? AND hotel_id = ? LIMIT 1').bind(requestedRoomId, hotel.id).first()
          ).catch(() => null);
          if (reqRoomPriceRow?.price_tzs) estimatedNightlyTzs = Number(reqRoomPriceRow.price_tzs);
        } else if (resolvedTierId) {
          const reqTierPriceRow = await withD1Retry(() =>
            env.DB.prepare('SELECT price_tzs FROM room_types WHERE id = ? AND hotel_id = ? LIMIT 1').bind(resolvedTierId, hotel.id).first()
          ).catch(() => null);
          if (reqTierPriceRow?.price_tzs) estimatedNightlyTzs = Number(reqTierPriceRow.price_tzs);
        }
        const estimatedTotalTzs = Math.max(0, Math.round(estimatedNightlyTzs * stayDates.length));

        let verifiedPayment = null;
        if (typeof verifyPaymentProof === 'function' && body?.paymentProof) {
          try {
            verifiedPayment = await verifyPaymentProof({
              paymentProof: body.paymentProof,
              body,
              env,
              hotel,
              nights: stayDates.length,
              totalTzs: estimatedTotalTzs,
              session,
            });
          } catch {
            verifiedPayment = null;
          }
        }

        const policyCheck = validateBookingPaymentSubmission({
          mode: effectiveBookingMode,
          requestedOption: body?.paymentOption,
          requestedAmountTzs: body?.paymentAmountTzs,
          noRefundAcknowledged: body?.noRefundAcknowledged === true,
          nights: stayDates.length,
          totalTzs: estimatedTotalTzs,
          isMember: membership.isMember,
          completedStays: membership.completedStays,
          threshold: membershipThreshold,
          paymentGatewayEnabled: Boolean(siteSettings.bookingMode?.paymentGatewayEnabled),
          verifiedPayment,
        });
        if (!policyCheck.ok) {
          return jsonRes({
            ...policyCheck,
            hotelName: hotel.name,
            hotelPhone: hotel.phone,
            hotelWhatsapp: hotel.whatsapp || '',
            membership,
          }, policyCheck.status || 400);
        }

        const websiteBookingRef = generateBookingRef(hotel.slug, nowMs);

        // Guardrail #2: Authoritative live POST lock directly against HOTEL PMS BEFORE writing to D1!
        let lockRes;
        try {
          lockRes = await lockPmsBooking(env, hotel.id, {
            idempotencyKey,
            websiteBookingRef,
            roomId: requestedRoomId,
            candidateRoomIds,
            allowAutoAssignRoom: !requestedRoomId,
            checkInDate,
            checkOutDate,
            guestName,
            guestPhone,
            guestEmail,
            guestsCount,
            expectedArrivalTime,
            specialRequests,
            bookingMode: effectiveBookingMode,
            paymentOption: policyCheck.paymentOption,
            ...(policyCheck.paidAmountTzs > 0
              ? {
                  deposit: {
                    amount: policyCheck.paidAmountTzs,
                    method: policyCheck.paymentMethod || 'ONLINE',
                    reference: policyCheck.paymentRef || websiteBookingRef,
                    recordedAt: new Date(nowMs).toISOString(),
                  },
                }
              : {}),
          }, rawFetch);
        } catch (err) {
          if (ctx?.waitUntil) ctx.waitUntil(enqueueRetryJob(env, 'PMS_RESYNC', hotel.id, { reason: 'pms_lock_timeout' }));
          return jsonRes({
            code: 'PMS_TEMPORARILY_UNAVAILABLE',
            error: `Live reservation check is temporarily unreachable. Please call ${hotel.city} reception directly at ${hotel.phone}.`,
            hotelPhone: hotel.phone,
          }, 503);
        }

        if (lockRes.status === 409) {
          if (lockRes.data?.snapshot && ctx?.waitUntil) {
            ctx.waitUntil(reconcileSnapshotToD1(env.DB, lockRes.data.snapshot, 'synced_on_conflict').catch(() => {}));
          }
          const rawAvail = Array.isArray(lockRes.data?.availableRoomIds) ? lockRes.data.availableRoomIds.map(String) : [];
          let filteredAvail = rawAvail;
          let otherTierAvailableCount = 0;
          if (candidateRoomIds.length > 0) {
            const tierSet = new Set(candidateRoomIds);
            filteredAvail = rawAvail.filter(id => tierSet.has(id));
            otherTierAvailableCount = Math.max(0, rawAvail.length - filteredAvail.length);
          }
          return jsonRes({
            code: lockRes.data?.code === 'IDEMPOTENCY_CONFLICT' ? 'IDEMPOTENCY_CONFLICT' : 'ROOM_UNAVAILABLE',
            error: lockRes.data?.error || 'Selected room is no longer available for those dates.',
            availableRoomIds: filteredAvail,
            otherTierAvailableCount,
          }, 409);
        }

        if (!lockRes.ok || !lockRes.data?.locked) {
          if (ctx?.waitUntil) ctx.waitUntil(enqueueRetryJob(env, 'PMS_RESYNC', hotel.id, { reason: 'pms_lock_error_' + lockRes.status }));
          return jsonRes({
            code: 'PMS_TEMPORARILY_UNAVAILABLE',
            error: `Unable to confirm room availability with ${hotel.city} reception. Call ${hotel.phone} or retry.`,
            hotelPhone: hotel.phone,
          }, 503);
        }

        const effectiveBookingRef = clip(lockRes.data?.websiteBookingRef || websiteBookingRef, 80);
        const lockedRoomId = String(lockRes.data.roomId);
        const lockedRoomName = String(lockRes.data.roomName);
        const pricePerNightTzs = Number(lockRes.data.pricePerNight || 0);
        const nights = stayDates.length;
        const totalTzs = Number(lockRes.data.totalQuotedPrice || nights * pricePerNightTzs);
        const [roomDbRow, fallbackTierRow] = await withD1Retry(() => Promise.all([
          env.DB.prepare('SELECT room_type_id, floor FROM rooms WHERE id = ?').bind(lockedRoomId).first(),
          resolvedTierId
            ? env.DB.prepare('SELECT name FROM room_types WHERE id = ? LIMIT 1').bind(resolvedTierId).first()
            : Promise.resolve(null),
        ]));
        const finalTierId = roomDbRow?.room_type_id || resolvedTierId || `${hotel.id}-standard`;
        const finalRoomFloor = roomDbRow?.floor || '';
        const finalTierRow = (finalTierId === resolvedTierId && fallbackTierRow)
          ? fallbackTierRow
          : await withD1Retry(() => env.DB.prepare('SELECT name FROM room_types WHERE id = ? LIMIT 1').bind(finalTierId).first());
        const finalTierName = finalTierRow?.name || '';
        const nowIso = new Date(nowMs).toISOString();
        const bookingId = `wb_${crypto.randomUUID()}`;
        const finalDepositTzs = Math.max(0, Math.round(Number(policyCheck.paidAmountTzs || lockRes.data?.depositAmount || 0) || 0));
        const finalBookingStatus = finalDepositTzs > 0 ? 'deposit_paid' : 'confirmed_unpaid';
        const finalPaymentState = finalDepositTzs >= totalTzs && totalTzs > 0
          ? 'paid'
          : (finalDepositTzs > 0 ? 'partial' : 'unpaid');
        const finalNoRefundAck = policyCheck.noRefundAcknowledged ? 1 : 0;

        const stmts = [
          env.DB.prepare(
            `INSERT INTO bookings(
               id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name,
               guest_uid, guest_name, guest_phone, guest_email, guests_count,
               check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs,
               expected_arrival_time, special_requests, status, payment_state, deposit_amount_tzs,
               booking_mode, payment_option, no_refund_ack,
               pms_booking_id, pms_sync_status, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LOCKED', ?, ?)`
          ).bind(
            bookingId, effectiveBookingRef, idempotencyKey, hotel.id, finalTierId, lockedRoomId, lockedRoomName,
            session?.uid || null, guestName, guestPhone, guestEmail || null, guestsCount,
            checkInDate, checkOutDate, nights, pricePerNightTzs, totalTzs,
            expectedArrivalTime || null, specialRequests || null, finalBookingStatus, finalPaymentState, finalDepositTzs,
            effectiveBookingMode, policyCheck.paymentOption, finalNoRefundAck,
            String(lockRes.data.pmsBookingId), nowIso, nowIso
          ),
        ];

        for (const d of stayDates) {
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at)
               VALUES(?, ?, ?, ?, 'booked', 'website_booking', ?)`
            ).bind(hotel.id, finalTierId, lockedRoomId, d, nowIso)
          );
        }
        const lockEpoch = Number(lockRes.data?.epoch || 0);
        const lockSeq = Number(lockRes.data?.seq || 0);
        if (lockEpoch > 0 && lockSeq > 0) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO sync_state(hotel_id, pms_epoch, pms_seq, business_day, last_synced_at, last_status, last_error)
               VALUES(?, ?, ?, ?, ?, 'booking_locked', NULL)
               ON CONFLICT(hotel_id) DO UPDATE SET
                 pms_epoch = CASE WHEN excluded.pms_epoch > sync_state.pms_epoch THEN excluded.pms_epoch ELSE sync_state.pms_epoch END,
                 pms_seq = CASE
                   WHEN excluded.pms_epoch > sync_state.pms_epoch THEN excluded.pms_seq
                   WHEN excluded.pms_epoch = sync_state.pms_epoch AND excluded.pms_seq > sync_state.pms_seq THEN excluded.pms_seq
                   ELSE sync_state.pms_seq
                 END,
                 business_day = COALESCE(excluded.business_day, sync_state.business_day),
                 last_synced_at = excluded.last_synced_at,
                 last_status = 'booking_locked',
                 last_error = NULL`
            ).bind(hotel.id, lockEpoch, lockSeq, lockRes.data?.snapshot?.currentBusinessDay || null, nowIso)
          );
        }
        try {
          await withD1Retry(() => env.DB.batch(stmts));
        } catch (dbErr) {
          const errMsg = String(dbErr?.message || dbErr || '');
          if (/UNIQUE/i.test(errMsg) && /idempotency_key/i.test(errMsg)) {
            const raced = await env.DB.prepare(
              `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
                      h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
                      h.unpaid_hold_until AS hotel_unpaid_hold_until, h.check_out_time AS hotel_check_out_time,
                      rt.name AS room_type_name, r.floor AS room_floor
               FROM bookings b
               JOIN hotels h ON h.id = b.hotel_id
               LEFT JOIN room_types rt ON rt.id = b.room_type_id
               LEFT JOIN rooms r ON r.id = b.room_id
               WHERE b.idempotency_key = ? LIMIT 1`
            ).bind(idempotencyKey).first().catch(() => null);
            if (raced && raced.hotel_id === hotel.id && raced.check_in_date === checkInDate && raced.check_out_date === checkOutDate && phonesMatch(raced.guest_phone, guestPhone)) {
              return jsonRes({ ok: true, idempotent: true, booking: formatBookingRecord(raced, nowFn()) }, 200);
            }
            return jsonRes({ code: 'IDEMPOTENCY_CONFLICT', error: 'Idempotency key already used for another reservation.' }, 409);
          }

          console.error(JSON.stringify({ event: 'd1_commit_failed_rollback_pms', hotelId: hotel.id, websiteBookingRef: effectiveBookingRef, error: errMsg }));
          const rbRes = await cancelOrUpdatePmsBooking(env, hotel.id, {
            websiteBookingRef: effectiveBookingRef,
            pmsBookingId: String(lockRes.data.pmsBookingId),
            mode: 'cancel',
            reason: 'Auto-rollback: website D1 commit failed',
          }, rawFetch).catch(err => ({ ok: false, error: err?.message || 'ROLLBACK_FAILED' }));
          if (!rbRes?.ok && rbRes?.status !== 404) {
            const cancelJob = enqueueRetryJob(env, 'PMS_CANCEL_RETRY', hotel.id, {
              websiteBookingRef: effectiveBookingRef,
              pmsBookingId: String(lockRes.data.pmsBookingId),
              reason: 'Auto-rollback: website D1 commit failed',
            });
            if (ctx?.waitUntil) ctx.waitUntil(cancelJob);
            else await cancelJob;
          }
          if (ctx?.waitUntil) ctx.waitUntil(enqueueRetryJob(env, 'PMS_RESYNC', hotel.id, { reason: 'd1_commit_rollback' }));
          return jsonRes({
            code: 'BOOKING_STORAGE_UNAVAILABLE',
            error: `Temporary booking interruption. No reservation was charged — please retry or call ${hotel.city} reception at ${hotel.phone}.`,
            hotelPhone: hotel.phone,
          }, 503);
        }

        // NEW_BOOKING business inbox alerts are suppressed because ilongostanhotels@gmail.com
        // is the outbound sender for guest booking confirmations (recorded directly in Sent).
        // Cancellation and future system-directed alerts continue to dispatch to STAFF_ALERT_EMAIL.

        const bookingResponse = withLifecycle({
          bookingRef: effectiveBookingRef,
          pmsBookingId: lockRes.data.pmsBookingId,
          hotelId: hotel.id,
          hotelSlug: hotel.slug,
          hotelName: hotel.name,
          hotelCity: hotel.city,
          hotelAddress: hotel.address,
          hotelPhone: hotel.phone,
          hotelWhatsapp: hotel.whatsapp || '',
          hotelMapEmbedUrl: hotel.map_embed_url || '',
          roomId: lockedRoomId,
          roomName: lockedRoomName,
          roomFloor: finalRoomFloor,
          roomTypeName: finalTierName,
          guestName,
          guestPhone,
          guestEmail: guestEmail || null,
          guestsCount,
          checkInDate,
          checkOutDate,
          nights,
          pricePerNightTzs,
          totalTzs,
          expectedArrivalTime: expectedArrivalTime || null,
          specialRequests: specialRequests || null,
          status: finalBookingStatus,
          paymentState: finalPaymentState,
          depositAmountTzs: finalDepositTzs,
          bookingMode: effectiveBookingMode,
          paymentOption: policyCheck.paymentOption,
          noRefundAcknowledged: Boolean(finalNoRefundAck),
          revision: 1,
          lastAmendedAt: null,
          amendmentHistory: [],
          cancelSource: '',
          cancelNote: '',
          checkedInAt: null,
          checkedOutAt: null,
          unpaidHoldUntil: hotel.unpaid_hold_until || '21:00',
          checkOutTime: hotel.check_out_time || '10:00',
          pmsSyncStatus: 'LOCKED',
          createdAt: nowIso,
          updatedAt: nowIso,
          lateNightNotice: getBookingLateNightInfo({
            createdAt: nowIso,
            checkInDate,
            checkOutDate,
          }),
        }, nowFn());

        const publicOrigin = getSafePublicOrigin(url, env);
        const pdfExtras = extractPdfExtras(body);
        let emailReceipt;
        if (!siteSettings.bookingControls.emailDispatchEnabled) {
          emailReceipt = {
            eligible: false,
            status: 'paused_by_admin',
            reason: 'Automatic booking confirmation emails are temporarily paused by administration.',
          };
        } else if (!session || !session.email) {
          emailReceipt = {
            eligible: false,
            status: 'sign_in_required',
            reason: 'Sign in with your Guest Profile to receive an automatic booking confirmation email.',
          };
        } else {
          try {
            const emailRes = await sendGuestBookingPdfEmail(
              env,
              env.DB,
              bookingResponse,
              hotel,
              {
                recipientEmail: session.email,
                extras: pdfExtras,
                publicOrigin,
                rawFetch,
                timeoutMs: 5500,
              }
            );
            if (emailRes.ok) {
              emailReceipt = {
                eligible: true,
                status: 'sent',
                recipient: session.email,
                provider: emailRes.provider,
                filename: emailRes.filename,
              };
            } else if (emailRes.alreadySent) {
              emailReceipt = {
                eligible: true,
                status: 'sent',
                alreadySent: true,
                recipient: emailRes.recipient || session.email,
                provider: emailRes.provider,
                filename: emailRes.filename || buildBookingPdfFilename(bookingResponse),
              };
            } else if (isTransientEmailStatus(emailRes.status)) {
              if (ctx?.waitUntil) {
                ctx.waitUntil(
                  enqueueRetryJob(env, 'GUEST_PDF_EMAIL_RETRY', hotel.id, {
                    booking: bookingResponse,
                    recipient: session.email,
                    extras: pdfExtras,
                    publicOrigin,
                  })
                );
              }
              emailReceipt = {
                eligible: true,
                status: 'queued',
                recipient: session.email,
                filename: emailRes.filename || buildBookingPdfFilename(bookingResponse),
              };
            } else {
              emailReceipt = {
                eligible: true,
                status: emailRes.status || 'not_configured',
                recipient: session.email,
                provider: emailRes.provider,
                filename: emailRes.filename || buildBookingPdfFilename(bookingResponse),
              };
            }
          } catch {
            if (ctx?.waitUntil) {
              ctx.waitUntil(
                enqueueRetryJob(env, 'GUEST_PDF_EMAIL_RETRY', hotel.id, {
                  booking: bookingResponse,
                  recipient: session.email,
                  extras: pdfExtras,
                  publicOrigin,
                })
              );
            }
            emailReceipt = {
              eligible: true,
              status: 'queued',
              recipient: session.email,
              filename: buildBookingPdfFilename(bookingResponse),
            };
          }
        }

        return jsonRes({
          ok: true,
          locked: true,
          booking: bookingResponse,
          emailReceipt,
        }, 201);
      }

      const pdfMatch = path.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/pdf$/);
      if (pdfMatch && (method === 'GET' || method === 'POST')) {
        if (method === 'POST') {
          const safetyErr = checkBrowserMutationSafety(request, url, env);
          if (safetyErr) return safetyErr;
        }
        const rl = await checkRateLimit(env.DB, `pdf_dl:${clientIp(request)}`, 40, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many PDF download requests. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        const ref = pdfMatch[1].toUpperCase();
        let contact = clip(url.searchParams.get('contact') || '', 120);
        let extras = {};
        let parsed = null;
        if (method === 'POST') {
          try {
            parsed = await readJsonBody(request, 16384);
          } catch (err) {
            return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
          }
          if (!contact && parsed.json?.contact) {
            contact = clip(parsed.json.contact, 120);
          }
          extras = extractPdfExtras(parsed.json);
        }
        const docType = clip(url.searchParams.get('type') || (method === 'POST' ? parsed?.json?.type : '') || '', 20).toLowerCase();

        const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        const session = readGuestSessionFromRequest(request, env);
        let pdfSourceRecord = null;
        let pdfRowMeta = row;
        if (row) {
          if (!sessionOwnsBooking(session, row) && !contactMatches(row, contact)) {
            return jsonRes({ code: 'UNAUTHORIZED', error: 'Please sign in or confirm the booking phone/email to download this PDF.' }, 401);
          }
          pdfSourceRecord = formatBookingRecord(row, nowFn());
        } else {
          let parsedRelay = null;
          if (session) {
            const uid = String(session.uid || '').trim();
            const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
            if (uid || emailHash) {
              const relayRow = await withD1Retry(() => env.DB.prepare(
                `SELECT record_json FROM guest_history_relay
                 WHERE booking_ref = ? AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))
                 LIMIT 1`
              ).bind(ref, uid, uid, emailHash, emailHash).first()).catch(() => null);
              parsedRelay = safeJsonParse(relayRow?.record_json, null);
            }
          }
          if (!parsedRelay?.bookingRef) {
            return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' }, 404);
          }
          pdfSourceRecord = withLifecycle(parsedRelay, nowFn());
          pdfRowMeta = null;
        }

        const publicOrigin = getSafePublicOrigin(url, env);
        let pdf;
        if (docType === 'invoice') {
          let folioData = pdfSourceRecord.folioSnapshot || null;
          let lodgeSettings = null;
          if (!folioData && pdfSourceRecord.status === 'checked_out' && row) {
            try {
              const folioRes = await fetchPmsBookingFolio(env, row.hotel_id, ref, rawFetch);
              if (folioRes?.ok && folioRes.data?.folio && typeof folioRes.data.folio === 'object') {
                folioData = folioRes.data.folio;
                lodgeSettings = folioRes.data.lodgeSettings || null;
                await withD1Retry(() =>
                  env.DB.prepare('UPDATE bookings SET folio_json = ?, updated_at = ? WHERE id = ?')
                    .bind(JSON.stringify(folioData), new Date().toISOString(), row.id)
                    .run()
                ).catch(() => {});
              } else if (folioRes?.ok && folioRes.data?.lodgeSettings) {
                lodgeSettings = folioRes.data.lodgeSettings;
              }
            } catch {}
          }
          pdf = generateMasterStayInvoicePdf(
            pdfSourceRecord,
            folioData,
            pdfRowMeta,
            { ...extras, ...(lodgeSettings ? { lodgeSettings } : {}), publicOrigin }
          );
        } else {
          pdf = generateBookingConfirmationPdf(
            pdfSourceRecord,
            pdfRowMeta,
            { ...extras, publicOrigin }
          );
        }
        const etag = `"${crypto.createHash('sha256').update(pdf.bytes).digest('hex').slice(0, 24)}"`;
        if (method === 'GET' && request.headers.get('If-None-Match') === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              'Cache-Control': 'private, no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'strict-origin-when-cross-origin',
              ...(isHttps ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
            },
          });
        }
        const inline = url.searchParams.get('inline') === '1';
        return new Response(pdf.bytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${pdf.filename}"`,
            ETag: etag,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'X-Frame-Options': 'SAMEORIGIN',
            ...(isHttps ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
          },
        });
      }

      const emailPdfMatch = path.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/email-pdf$/);
      if (emailPdfMatch && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const session = readGuestSessionFromRequest(request, env);
        if (!session || !session.email) {
          return jsonRes({
            code: 'UNAUTHENTICATED',
            error: 'Please sign in to your Guest Account to receive booking PDFs by email.',
          }, 401);
        }

        const ref = emailPdfMatch[1].toUpperCase();
        const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        if (!row) return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' }, 404);

        if (!sessionOwnsBooking(session, row)) {
          return jsonRes({
            code: 'FORBIDDEN',
            error: 'You can only email booking PDFs belonging to your signed-in Guest Account.',
          }, 403);
        }

        const ipRl = await checkRateLimit(env.DB, `email_pdf_ip:${clientIp(request)}`, 10, 3600);
        if (!ipRl.allowed) {
          return jsonRes({
            code: 'RATE_LIMITED',
            error: 'Too many email requests. Please download your PDF directly or try again later.',
          }, 429, { 'Retry-After': String(ipRl.retryAfterSec) });
        }

        let parsed = { json: {} };
        const clHeader = request.headers.get('Content-Length');
        if (clHeader !== '0') {
          try {
            parsed = await readJsonBody(request, 16384);
          } catch (err) {
            return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
          }
        }
        const extras = extractPdfExtras(parsed.json);
        const publicOrigin = getSafePublicOrigin(url, env);
        const bookingObj = formatBookingRecord(row, nowFn());

        const emailRes = await sendGuestBookingPdfEmail(
          env,
          env.DB,
          bookingObj,
          row,
          {
            recipientEmail: session.email,
            extras,
            publicOrigin,
            rawFetch,
            timeoutMs: 6500,
          }
        );
        if (emailRes.ok) {
          return jsonRes({
            ok: true,
            status: 'sent',
            provider: emailRes.provider,
            recipient: session.email,
            filename: emailRes.filename,
          }, 200);
        }
        if (emailRes.alreadySent) {
          return jsonRes({
            ok: false,
            code: 'EMAIL_ALREADY_SENT',
            alreadySent: true,
            error: 'Confirmation email has already been sent once for this booking. Please download your PDF directly.',
          }, 409);
        }
        if (emailRes.status === 'not_configured' || emailRes.status === 'quota_capped') {
          return jsonRes({
            ok: false,
            code: emailRes.status === 'quota_capped' ? 'EMAIL_QUOTA_REACHED' : 'EMAIL_NOT_CONFIGURED',
            error: emailRes.detail || 'Email service temporarily unavailable. Please download your PDF directly.',
          }, 503);
        }
        const transient = isTransientEmailStatus(emailRes.status);
        if (transient && ctx?.waitUntil) {
          ctx.waitUntil(
            enqueueRetryJob(env, 'GUEST_PDF_EMAIL_RETRY', row.hotel_id, {
              booking: bookingObj,
              recipient: session.email,
              extras,
              publicOrigin,
            })
          );
        }
        return jsonRes({
          ok: false,
          code: 'EMAIL_DELIVERY_FAILED',
          queued: transient,
          error: transient
            ? 'Temporary email delivery issue — queued for automatic retry. You can also download your PDF immediately.'
            : (emailRes.detail || 'Email delivery failed. Please download your PDF directly.'),
        }, 503);
      }

      if (path === '/api/bookings/lookup' && method === 'GET') {
        const siteSettings = await readSiteSettings(env.DB);
        const rl = await checkRateLimit(
          env.DB,
          `lookup:${clientIp(request)}`,
          siteSettings.securityPolicy.lookupRateLimitPerMin,
          60
        );
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many lookup requests' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        const ref = clip(url.searchParams.get('ref') || '', 60).toUpperCase();
        const contact = clip(url.searchParams.get('contact') || '', 120);
        if (!ref || !contact) {
          return jsonRes({ code: 'MISSING_FIELDS', error: 'Booking reference and phone or email are required' }, 400);
        }
        const curNowMs = nowFn();
        let row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        if (row && contactMatches(row, contact)) {
          const curStatus = String(row.status || '').trim().toLowerCase();
          const wantFresh = url.searchParams.get('fresh') === '1';
          if (['confirmed_unpaid', 'deposit_paid', 'guaranteed_deposit'].includes(curStatus) && env.PMS_GATEWAY_URL && env.WEBSITE_BRIDGE_SECRET) {
            const syncRow = await withD1Retry(() =>
              env.DB.prepare('SELECT last_synced_at, last_status FROM sync_state WHERE hotel_id = ? LIMIT 1').bind(row.hotel_id).first()
            ).catch(() => null);
            const lastSyncMs = syncRow?.last_synced_at ? Date.parse(syncRow.last_synced_at) : 0;
            const isStaleLive = Boolean(syncRow && syncRow.last_status !== 'seeded' && (!Number.isFinite(lastSyncMs) || (curNowMs - lastSyncMs) > 20_000));
            if (wantFresh || isStaleLive) {
              let timeoutId = null;
              try {
                const snap = await Promise.race([
                  fetchPmsSnapshot(env, row.hotel_id, rawFetch).catch(() => null),
                  new Promise(resolve => {
                    timeoutId = setTimeout(() => resolve(null), 2500);
                  }),
                ]);
                if (snap?.ok && snap.data?.rooms && Array.isArray(snap.data?.websiteBookingStatuses)) {
                  const reconciled = await reconcileSnapshotToD1(env.DB, snap.data, 'synced_on_lookup', {
                    nowMs: curNowMs,
                    isWebhook: true,
                  }).catch(() => null);
                  const latestRow = (await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref)).catch(() => null)) || row;
                  row = latestRow;
                  if (reconciled?.transitions?.length) {
                    const pubOrigin = getSafePublicOrigin(url, env);
                    if (ctx?.waitUntil) {
                      ctx.waitUntil(notifyGuestTransitions(env, reconciled.transitions, pubOrigin, rawFetch, curNowMs));
                    } else {
                      await notifyGuestTransitions(env, reconciled.transitions, pubOrigin, rawFetch, curNowMs);
                    }
                  }
                }
              } finally {
                if (timeoutId) clearTimeout(timeoutId);
              }
            }
          }
          return jsonRes({
            ok: true,
            booking: formatBookingRecord(row, curNowMs),
          });
        }
        const session = readGuestSessionFromRequest(request, env);
        const uid = session ? String(session.uid || '').trim() : '';
        const verifiedEmailHash = session && isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
        if (!row) {
          if (session) {
            const relayRow = await withD1Retry(() => env.DB.prepare(
              `SELECT record_json FROM guest_history_relay
               WHERE booking_ref = ? AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))
               LIMIT 1`
            ).bind(ref, uid, uid, verifiedEmailHash, verifiedEmailHash).first()).catch(() => null);
            const parsedRelay = safeJsonParse(relayRow?.record_json, null);
            if (parsedRelay?.bookingRef) {
              return jsonRes({
                ok: true,
                archived: true,
                booking: withLifecycle(parsedRelay, curNowMs),
              });
            }
          }

          const bufRow = await withD1Retry(() => env.DB.prepare(
            'SELECT hotel_id, record_json FROM archive_day_buffer WHERE booking_ref = ? LIMIT 1'
          ).bind(ref).first()).catch(() => null);
          const parsedBuf = safeJsonParse(bufRow?.record_json, null);
          if (parsedBuf?.bookingRef) {
            const sessionEmailMatchesBuf = Boolean(verifiedEmailHash && parsedBuf.guestEmail && hashGuestEmail(parsedBuf.guestEmail) === verifiedEmailHash);
            if (sessionEmailMatchesBuf || contactMatches(parsedBuf, contact)) {
              const hotelRow = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(parsedBuf.hotelId || bufRow.hotel_id).first()).catch(() => null);
              return jsonRes({
                ok: true,
                archived: true,
                booking: formatArchivedRecordForLookup(parsedBuf, hotelRow, curNowMs),
              });
            }
          }

          if (env.ARCHIVE_KV) {
            const kvSearch = await searchArchiveLogs(env.ARCHIVE_KV, null, { q: ref, includeStaging: false, limit: 5 }).catch(() => null);
            const exactRec = (kvSearch?.results || []).find(r => String(r?.bookingRef || '').trim().toUpperCase() === ref);
            if (exactRec) {
              const sessionEmailMatchesKv = Boolean(verifiedEmailHash && exactRec.guestEmail && hashGuestEmail(exactRec.guestEmail) === verifiedEmailHash);
              if (sessionEmailMatchesKv || contactMatches(exactRec, contact)) {
                const hotelRow = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(exactRec.hotelId).first()).catch(() => null);
                return jsonRes({
                  ok: true,
                  archived: true,
                  booking: formatArchivedRecordForLookup(exactRec, hotelRow, curNowMs),
                });
              }
            }
          }
        }
        return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'No matching booking found for that reference and contact.' }, 404);
      }

      const bookingAmendMatch = path.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/amend$/);
      if (bookingAmendMatch && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const siteSettings = await readSiteSettings(env.DB);
        const rl = await checkRateLimit(env.DB, `booking_amend:${clientIp(request)}`, 15, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many reservation amendment requests. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }

        const ref = bookingAmendMatch[1].toUpperCase();
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const body = parsed.json || {};
        const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        const session = readGuestSessionFromRequest(request, env);

        if (!row) {
          const checkTerminalArchive = (rec, phaseRaw) => {
            const p = String(phaseRaw || rec?.status || '').toLowerCase();
            if (p === 'cancelled' || p === 'removed') {
              return jsonRes({ code: 'BOOKING_CANCELLED', error: 'Cannot amend a cancelled reservation.' }, 409);
            }
            if (p === 'expired') {
              return jsonRes({ code: 'BOOKING_EXPIRED', error: 'This reservation has expired and can no longer be amended.' }, 409);
            }
            if (p === 'completed' || p === 'checked_out') {
              return jsonRes({ code: 'ALREADY_CHECKED_IN', error: 'This stay has already been completed at reception.' }, 409);
            }
            return null;
          };
          if (session) {
            const uid = String(session.uid || '').trim();
            const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
            const relayRow = await withD1Retry(() => env.DB.prepare(
              `SELECT final_phase, record_json FROM guest_history_relay
               WHERE booking_ref = ? AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))
               LIMIT 1`
            ).bind(ref, uid, uid, emailHash, emailHash).first()).catch(() => null);
            const parsedRelay = safeJsonParse(relayRow?.record_json, null);
            if (parsedRelay) {
              const resp = checkTerminalArchive(parsedRelay, relayRow?.final_phase || parsedRelay.lifecycle?.phase);
              if (resp) return resp;
            }
          }
          const bufRow = await withD1Retry(() => env.DB.prepare(
            'SELECT record_type, record_json FROM archive_day_buffer WHERE booking_ref = ? LIMIT 1'
          ).bind(ref).first()).catch(() => null);
          const parsedBuf = safeJsonParse(bufRow?.record_json, null);
          if (parsedBuf && (sessionOwnsBooking(session, parsedBuf) || contactMatches(parsedBuf, body.contact || ''))) {
            const resp = checkTerminalArchive(parsedBuf, bufRow?.record_type || parsedBuf.recordType);
            if (resp) return resp;
          }
          return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' }, 404);
        }

        if (!sessionOwnsBooking(session, row) && !contactMatches(row, body.contact || '')) {
          return jsonRes({ code: 'UNAUTHORIZED', error: 'Please sign in or confirm the booking phone/email.' }, 401);
        }

        if (row.status === 'checked_in' || row.status === 'checked_out') {
          return jsonRes({ code: 'ALREADY_CHECKED_IN', error: 'Guest has already checked in at reception. Contact the front desk for room changes.' }, 409);
        }
        if (row.status === 'cancelled') {
          return jsonRes({ code: 'BOOKING_CANCELLED', error: 'Cannot amend a cancelled reservation.' }, 409);
        }
        const curNowMs = nowFn();
        const lc = computeBookingLifecycle(formatBookingRecordBase(row), curNowMs);
        if (lc.phase === 'expired') {
          return jsonRes({ code: 'BOOKING_EXPIRED', error: 'This reservation has already expired and can no longer be amended.' }, 409);
        }

        const curRev = Math.max(1, Math.round(Number(row.revision || 1) || 1));
        if (curRev > MAX_BOOKING_AMENDMENTS) {
          return jsonRes({
            code: 'AMENDMENT_LIMIT_REACHED',
            error: `Online amendment limit (${MAX_BOOKING_AMENDMENTS}) reached for this booking. Please contact ${row.hotel_city} reception at ${row.hotel_phone}.`,
            hotelPhone: row.hotel_phone,
            hotelWhatsapp: row.hotel_whatsapp || '',
          }, 409);
        }

        const curDepositTzs = Math.max(0, Math.round(Number(row.deposit_amount_tzs || 0) || 0));
        const curPayState = String(row.payment_state || (row.status === 'deposit_paid' ? 'partial' : 'unpaid')).trim().toLowerCase();
        const isPaidOrDeposit = Boolean(
          row.status === 'deposit_paid' ||
          row.status === 'guaranteed_deposit' ||
          curPayState === 'partial' ||
          curPayState === 'paid' ||
          curDepositTzs > 0
        );

        const nextRoomId = clip(body.roomId || row.room_id, 100);
        const nextCheckIn = clip(body.checkInDate || row.check_in_date, 20);
        const nextCheckOut = clip(body.checkOutDate || row.check_out_date, 20);
        const nextGuestName = body.guestName !== undefined ? clip(body.guestName, 120) : String(row.guest_name || '');
        const nextGuestPhone = body.guestPhone !== undefined ? clip(body.guestPhone, 40) : String(row.guest_phone || '');
        const rawGuests = body.guestsCount !== undefined ? Number(body.guestsCount) : Number(row.guests_count || 1);
        const nextGuestsCount = Number.isFinite(rawGuests) ? Math.max(1, Math.min(8, Math.round(rawGuests))) : Number(row.guests_count || 1);
        const nextEta = body.expectedArrivalTime !== undefined
          ? clip(body.expectedArrivalTime, 16)
          : clip(row.expected_arrival_time || '', 16);
        const nextSpecialRequests = body.specialRequests !== undefined
          ? clip(body.specialRequests, 400)
          : String(row.special_requests || '');
        const reason = clip(body.reason || 'Amended online by guest', 200);

        if (!nextGuestName || nextGuestPhone.replace(/[^\d]/g, '').length < 7) {
          return jsonRes({ code: 'INVALID_GUEST_DETAILS', error: 'Full name and a valid phone number (at least 7 digits) are required.' }, 400);
        }
        if (nextEta && !TIME_HHMM_RE.test(nextEta)) {
          return jsonRes({ code: 'INVALID_ARRIVAL_TIME', error: 'Expected arrival time must use HH:MM format (e.g. 13:00).' }, 400);
        }
        const nextStayDates = expandStayDates(nextCheckIn, nextCheckOut, 60);
        if (!nextStayDates.length) {
          return jsonRes({ code: 'INVALID_DATE_RANGE', error: 'Valid check-in and later check-out dates (1–60 nights) are required.' }, 400);
        }

        const datesChanged = nextCheckIn !== row.check_in_date || nextCheckOut !== row.check_out_date;
        const businessDayEat = hotelBusinessDayEatIso(curNowMs);
        if (datesChanged && nextCheckIn < businessDayEat && nextCheckIn !== row.check_in_date) {
          return jsonRes({
            code: 'PAST_CHECK_IN_DATE',
            error: `Check-in date cannot be in the past (current hotel day: ${businessDayEat}).`,
          }, 400);
        }
        if (
          datesChanged &&
          nextCheckIn !== row.check_in_date &&
          isFutureModeActiveForBranch(siteSettings, row.hotel_slug) &&
          nextCheckIn <= businessDayEat
        ) {
          return jsonRes({
            code: 'SAME_DAY_BOOKING_DISABLED',
            futureMode: true,
            businessDay: businessDayEat,
            minCheckInDate: addDaysIso(businessDayEat, 1),
            error: `${siteSettings.futureMode.notice} Earliest online check-in is ${addDaysIso(businessDayEat, 1)}.`,
          }, 400);
        }

        const targetRoom = await withD1Retry(() =>
          env.DB.prepare(
            `SELECT r.*, rt.name AS room_type_name, rt.max_guests AS tier_max_guests
             FROM rooms r
             LEFT JOIN room_types rt ON rt.id = r.room_type_id
             WHERE r.id = ? AND r.hotel_id = ? LIMIT 1`
          ).bind(nextRoomId, row.hotel_id).first()
        );
        if (!targetRoom || !targetRoom.is_active || targetRoom.is_ooo) {
          return jsonRes({
            code: 'ROOM_UNAVAILABLE',
            error: 'Selected room is not available at this branch.',
          }, 409);
        }

        const maxAllowedGuests = Math.max(4, Number(targetRoom.tier_max_guests || 4));
        if (nextGuestsCount > maxAllowedGuests) {
          return jsonRes({
            code: 'GUEST_CAPACITY_EXCEEDED',
            error: `Selected room supports up to ${maxAllowedGuests} guests.`,
          }, 400);
        }

        const oldPricePerNight = Number(row.price_per_night_tzs || 0);
        const oldNights = Math.max(1, Number(row.nights || 1) || 1);
        const oldTotalTzs = Number(row.total_tzs || oldPricePerNight * oldNights);
        const newPricePerNight = Number(targetRoom.price_tzs || oldPricePerNight);
        const newNights = nextStayDates.length;
        const newTotalTzs = newPricePerNight * newNights;

        const roomChanged = String(targetRoom.id) !== String(row.room_id);
        const nameChanged = nextGuestName.trim().toLowerCase() !== String(row.guest_name || '').trim().toLowerCase();
        const phoneChanged = !phonesMatch(row.guest_phone, nextGuestPhone);
        const guestsChanged = nextGuestsCount !== Number(row.guests_count || 1);
        const etaChanged = nextEta !== clip(row.expected_arrival_time || '', 16);
        const notesChanged = nextSpecialRequests.trim() !== String(row.special_requests || '').trim();

        if (!roomChanged && !datesChanged && !nameChanged && !phoneChanged && !guestsChanged && !etaChanged && !notesChanged) {
          return jsonRes({
            ok: true,
            unchanged: true,
            booking: formatBookingRecord(row, curNowMs),
          }, 200);
        }

        const modPolicy = evaluateModificationPolicy({
          mode: resolveEffectiveBookingMode(siteSettings, row.hotel_slug),
          isPaidOrDeposit,
          oldPricePerNight,
          newPricePerNight,
          oldNights,
          newNights,
          oldTotalTzs,
          newTotalTzs,
          roomChanged,
          datesChanged,
          nameChanged,
        });
        if (!modPolicy.ok) {
          return jsonRes({
            code: modPolicy.code,
            error: modPolicy.error,
            refundAmountTzs: 0,
            hotelName: row.hotel_name,
            hotelPhone: row.hotel_phone,
            hotelWhatsapp: row.hotel_whatsapp || '',
          }, modPolicy.status || 403);
        }

        const isArrivalOnly = !roomChanged && !datesChanged && !nameChanged && !phoneChanged;
        let pmsReply;
        let usedArrivalFallback = false;
        try {
          pmsReply = await amendPmsBooking(env, row.hotel_id, {
            websiteBookingRef: row.booking_ref,
            pmsBookingId: row.pms_booking_id,
            expectedRevision: curRev,
            isPaidOrDeposit,
            roomId: String(targetRoom.id),
            checkInDate: nextCheckIn,
            checkOutDate: nextCheckOut,
            guestName: nextGuestName,
            guestPhone: nextGuestPhone,
            guestsCount: nextGuestsCount,
            expectedArrivalTime: nextEta,
            specialRequests: nextSpecialRequests,
            reason,
          }, rawFetch);
        } catch {
          return jsonRes({
            code: 'PMS_TEMPORARILY_UNAVAILABLE',
            error: `Reception service is temporarily unreachable. Please retry or call ${row.hotel_city} reception at ${row.hotel_phone}.`,
            hotelPhone: row.hotel_phone,
          }, 503);
        }

        if (!pmsReply.ok && (pmsReply.status === 404 || pmsReply.status === 501)) {
          const pmsCode404 = String(pmsReply.data?.code || '').toUpperCase();
          if (pmsCode404 === 'BOOKING_NOT_FOUND') {
            return jsonRes({ code: 'BOOKING_NOT_FOUND', error: pmsReply.data?.error || 'Reservation not found at hotel reception.' }, 404);
          }
          if (isArrivalOnly) {
            try {
              pmsReply = await cancelOrUpdatePmsBooking(env, row.hotel_id, {
                websiteBookingRef: row.booking_ref,
                pmsBookingId: row.pms_booking_id,
                mode: 'update_arrival',
                expectedArrivalTime: nextEta || clip(row.expected_arrival_time || STANDARD_CHECK_IN_TIME, 16),
                specialRequests: nextSpecialRequests,
                guestsCount: nextGuestsCount,
                reason,
              }, rawFetch);
              usedArrivalFallback = true;
            } catch {
              return jsonRes({
                code: 'PMS_TEMPORARILY_UNAVAILABLE',
                error: 'Reception service is temporarily unreachable. Please retry.',
                hotelPhone: row.hotel_phone,
              }, 503);
            }
          } else {
            return jsonRes({
              code: 'PMS_AMEND_BRIDGE_PENDING',
              error: `Live in-place room and detail upgrades are awaiting front-desk PMS bridge activation. Please call or WhatsApp ${row.hotel_city} reception at ${row.hotel_phone} for immediate assistance.`,
              hotelName: row.hotel_name,
              hotelPhone: row.hotel_phone,
              hotelWhatsapp: row.hotel_whatsapp || '',
            }, 501);
          }
        }

        if (!pmsReply.ok) {
          const pmsCode = String(pmsReply.data?.code || '');
          const healIso = new Date().toISOString();
          if (pmsReply.status === 409 && pmsCode === 'ROOM_UNAVAILABLE') {
            if (pmsReply.data?.snapshot?.rooms && ctx?.waitUntil) {
              ctx.waitUntil(reconcileSnapshotToD1(env.DB, pmsReply.data.snapshot, 'synced_on_amend_conflict').catch(() => {}));
            }
            return jsonRes({
              code: 'ROOM_UNAVAILABLE',
              error: pmsReply.data?.error || 'Selected room is no longer available for those dates. Your current reservation remains untouched.',
              availableRoomIds: Array.isArray(pmsReply.data?.availableRoomIds) ? pmsReply.data.availableRoomIds.map(String) : [],
            }, 409);
          }
          if (pmsReply.status === 409 && pmsCode === 'BOOKING_ALREADY_CHECKED_IN') {
            await withD1Retry(() => env.DB.prepare("UPDATE bookings SET status = 'checked_in', updated_at = ? WHERE id = ?").bind(healIso, row.id).run()).catch(() => {});
          } else if (pmsReply.status === 409 && pmsCode === 'BOOKING_ALREADY_CHECKED_OUT') {
            await withD1Retry(() => env.DB.prepare("UPDATE bookings SET status = 'checked_out', checked_out_at = COALESCE(checked_out_at, ?), updated_at = ? WHERE id = ?").bind(healIso, healIso, row.id).run()).catch(() => {});
          } else if (pmsReply.status === 409 && pmsCode === 'BOOKING_CANCELLED') {
            const pmsCancelSource = ['guest_online', 'guest_via_reception', 'hotel_cancel', 'hotel_delete'].includes(String(pmsReply.data?.cancelSource || '').toLowerCase())
              ? String(pmsReply.data.cancelSource).toLowerCase()
              : 'hotel_cancel';
            await withD1Retry(() =>
              env.DB.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, ?), cancel_source = ?, updated_at = ? WHERE id = ?")
                .bind(healIso, pmsCancelSource, healIso, row.id).run()
            ).catch(() => {});
          } else if (pmsCode === 'BOOKING_HAS_DEPOSIT' || pmsCode === 'PAID_UPGRADE_ONLY' || pmsCode === 'PAID_NAME_LOCKED') {
            const depFromPms = Math.max(curDepositTzs, Math.round(Number(pmsReply.data?.depositAmount || 0) || 0));
            await withD1Retry(() =>
              env.DB.prepare("UPDATE bookings SET status = 'deposit_paid', payment_state = CASE WHEN payment_state = 'unpaid' THEN 'partial' ELSE payment_state END, deposit_amount_tzs = ?, updated_at = ? WHERE id = ?")
                .bind(depFromPms, healIso, row.id).run()
            ).catch(() => {});
            return jsonRes({
              code: pmsCode,
              error: pmsReply.data?.error || 'Deposit recorded on this reservation; online room changes are upgrade-only and primary name is locked.',
              hotelName: row.hotel_name,
              hotelPhone: row.hotel_phone,
              hotelWhatsapp: row.hotel_whatsapp || '',
            }, pmsReply.status === 403 ? 403 : 409);
          }
          return jsonRes({
            code: pmsCode || 'PMS_AMEND_FAILED',
            error: pmsReply.data?.error || 'Unable to amend reservation with hotel reception.',
          }, pmsReply.status >= 400 && pmsReply.status < 500 ? pmsReply.status : 503);
        }

        const amendNowMs = nowFn();
        const nowIso = new Date(amendNowMs).toISOString();
        const finalRoomId = String(pmsReply.data?.roomId || targetRoom.id);
        const finalRoomRow = finalRoomId === String(targetRoom.id)
          ? targetRoom
          : (await withD1Retry(() =>
              env.DB.prepare('SELECT r.*, rt.name AS room_type_name FROM rooms r LEFT JOIN room_types rt ON rt.id = r.room_type_id WHERE r.id = ? LIMIT 1')
                .bind(finalRoomId).first()
            ).catch(() => null)) || targetRoom;
        const finalRoomName = String(pmsReply.data?.roomName || finalRoomRow.name || row.room_name);
        const finalRoomTypeId = String(finalRoomRow.room_type_id || row.room_type_id);
        const finalRoomTypeName = String(finalRoomRow.room_type_name || row.room_type_name || '');
        const finalRoomFloor = String(finalRoomRow.floor || row.room_floor || '');
        const finalPricePerNight = Number(pmsReply.data?.pricePerNight || newPricePerNight || oldPricePerNight);
        const finalNights = Math.max(1, Number(pmsReply.data?.nights || newNights));
        const finalTotalTzs = Number(pmsReply.data?.totalQuotedPrice || finalPricePerNight * finalNights);
        const finalDepositTzs = Math.max(curDepositTzs, Math.round(Number(pmsReply.data?.depositAmount || 0) || 0));
        const finalPayState = ['unpaid', 'partial', 'paid'].includes(String(pmsReply.data?.paymentState || '').toLowerCase())
          ? String(pmsReply.data.paymentState).toLowerCase()
          : (finalDepositTzs >= finalTotalTzs && finalTotalTzs > 0
              ? 'paid'
              : (finalDepositTzs > 0 || isPaidOrDeposit ? 'partial' : 'unpaid'));
        const finalStatus = finalDepositTzs > 0 || isPaidOrDeposit ? 'deposit_paid' : row.status;
        const nextRevision = Math.max(curRev + 1, Math.round(Number(pmsReply.data?.revision || (curRev + 1)) || (curRev + 1)));

        const changes = [];
        if (roomChanged) {
          changes.push({
            field: 'room',
            label: 'Room',
            from: `Room ${row.room_name}${row.room_type_name ? ` (${row.room_type_name})` : ''}`,
            to: `Room ${finalRoomName}${finalRoomTypeName ? ` (${finalRoomTypeName})` : ''}`,
          });
        }
        if (datesChanged) {
          changes.push({
            field: 'dates',
            label: 'Stay Dates',
            from: `${row.check_in_date} -> ${row.check_out_date} (${oldNights}N)`,
            to: `${nextCheckIn} -> ${nextCheckOut} (${finalNights}N)`,
          });
        }
        if (nameChanged) {
          changes.push({ field: 'guestName', label: 'Primary Guest', from: row.guest_name, to: nextGuestName });
        }
        if (phoneChanged) {
          changes.push({ field: 'guestPhone', label: 'Phone / WhatsApp', from: row.guest_phone, to: nextGuestPhone });
        }
        if (guestsChanged) {
          changes.push({ field: 'guestsCount', label: 'Guests', from: `${row.guests_count}`, to: `${nextGuestsCount}` });
        }
        if (etaChanged) {
          changes.push({ field: 'expectedArrivalTime', label: 'Arrival ETA', from: row.expected_arrival_time || '13:00', to: nextEta || '13:00' });
        }
        if (notesChanged) {
          changes.push({ field: 'specialRequests', label: 'Stay Notes', from: row.special_requests || 'None', to: nextSpecialRequests || 'None' });
        }

        const amendmentKind = roomChanged
          ? (finalPricePerNight > oldPricePerNight ? 'room_upgrade' : (finalPricePerNight < oldPricePerNight ? 'room_downgrade' : 'room_change'))
          : (datesChanged ? 'date_change' : 'guest_details');

        const amendmentEntry = {
          rev: nextRevision,
          at: nowIso,
          kind: amendmentKind,
          actor: session ? 'guest_signed_in' : 'guest_verified_contact',
          deltaTzs: finalTotalTzs - oldTotalTzs,
          depositAmountTzs: finalDepositTzs,
          changes,
          ...(usedArrivalFallback ? { mode: 'update_arrival' } : {}),
        };
        const prevHistory = parseAmendmentHistory(row.amendment_history_json);
        const nextHistory = [...prevHistory.slice(-9), amendmentEntry];
        const nextHistoryJson = JSON.stringify(nextHistory);

        const stmts = [
          env.DB.prepare(
            `UPDATE bookings
             SET room_type_id = ?, room_id = ?, room_name = ?,
                 guest_name = ?, guest_phone = ?, guests_count = ?,
                 check_in_date = ?, check_out_date = ?, nights = ?,
                 price_per_night_tzs = ?, total_tzs = ?,
                 expected_arrival_time = ?, special_requests = ?,
                 status = ?, payment_state = ?, deposit_amount_tzs = ?,
                 revision = ?, amendment_history_json = ?, last_amended_at = ?, updated_at = ?
             WHERE id = ?`
          ).bind(
            finalRoomTypeId, finalRoomId, finalRoomName,
            nextGuestName, nextGuestPhone, nextGuestsCount,
            nextCheckIn, nextCheckOut, finalNights,
            finalPricePerNight, finalTotalTzs,
            nextEta || null, nextSpecialRequests || null,
            finalStatus, finalPayState, finalDepositTzs,
            nextRevision, nextHistoryJson, nowIso, nowIso, row.id
          ),
        ];

        if (roomChanged || datesChanged) {
          const oldStayDates = expandStayDates(row.check_in_date, row.check_out_date, 60);
          for (const d of oldStayDates) {
            stmts.push(
              env.DB.prepare("DELETE FROM availability_calendar WHERE hotel_id = ? AND room_id = ? AND date = ? AND source_kind IN ('website_booking', 'booking')")
                .bind(row.hotel_id, row.room_id, d)
            );
          }
          for (const d of nextStayDates) {
            stmts.push(
              env.DB.prepare(
                `INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at)
                 VALUES(?, ?, ?, ?, 'booked', 'website_booking', ?)`
              ).bind(row.hotel_id, finalRoomTypeId, finalRoomId, d, nowIso)
            );
          }
        }

        const amendEpoch = Number(pmsReply.data?.epoch || 0);
        const amendSeq = Number(pmsReply.data?.seq || 0);
        if (amendEpoch > 0 && amendSeq > 0) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO sync_state(hotel_id, pms_epoch, pms_seq, business_day, last_synced_at, last_status, last_error)
               VALUES(?, ?, ?, ?, ?, 'booking_amended', NULL)
               ON CONFLICT(hotel_id) DO UPDATE SET
                 pms_epoch = CASE WHEN excluded.pms_epoch > sync_state.pms_epoch THEN excluded.pms_epoch ELSE sync_state.pms_epoch END,
                 pms_seq = CASE
                   WHEN excluded.pms_epoch > sync_state.pms_epoch THEN excluded.pms_seq
                   WHEN excluded.pms_epoch = sync_state.pms_epoch AND excluded.pms_seq > sync_state.pms_seq THEN excluded.pms_seq
                   ELSE sync_state.pms_seq
                 END,
                 business_day = COALESCE(excluded.business_day, sync_state.business_day),
                 last_synced_at = excluded.last_synced_at,
                 last_status = 'booking_amended',
                 last_error = NULL`
            ).bind(row.hotel_id, amendEpoch, amendSeq, pmsReply.data?.snapshot?.currentBusinessDay || null, nowIso)
          );
        }

        await withD1Retry(() => env.DB.batch(stmts));
        if (pmsReply.data?.snapshot?.rooms) {
          await reconcileSnapshotToD1(env.DB, pmsReply.data.snapshot, 'booking_amended', { nowMs: amendNowMs, isWebhook: true }).catch(() => {});
        }

        const updatedRow = {
          ...row,
          room_type_id: finalRoomTypeId,
          room_type_name: finalRoomTypeName,
          room_id: finalRoomId,
          room_name: finalRoomName,
          room_floor: finalRoomFloor,
          guest_name: nextGuestName,
          guest_phone: nextGuestPhone,
          guests_count: nextGuestsCount,
          check_in_date: nextCheckIn,
          check_out_date: nextCheckOut,
          nights: finalNights,
          price_per_night_tzs: finalPricePerNight,
          total_tzs: finalTotalTzs,
          expected_arrival_time: nextEta || null,
          special_requests: nextSpecialRequests || null,
          status: finalStatus,
          payment_state: finalPayState,
          deposit_amount_tzs: finalDepositTzs,
          revision: nextRevision,
          amendment_history_json: nextHistoryJson,
          last_amended_at: nowIso,
          updated_at: nowIso,
        };
        const updatedBooking = formatBookingRecord(updatedRow, amendNowMs);

        const isMaterialChange = roomChanged || datesChanged || (finalTotalTzs !== oldTotalTzs) || nameChanged || phoneChanged;
        const recipientEmail = String((session?.email && sessionOwnsBooking(session, row) ? session.email : '') || row.guest_email || '').trim().toLowerCase();
        const publicOrigin = getSafePublicOrigin(url, env);
        const pdfExtras = extractPdfExtras(body);
        let emailReceipt;

        if (!isMaterialChange) {
          emailReceipt = {
            eligible: false,
            status: 'skipped_non_material',
            reason: 'Updated instantly with reception — no extra confirmation email needed for arrival/note adjustments.',
          };
        } else if (!siteSettings.bookingControls.emailDispatchEnabled) {
          emailReceipt = {
            eligible: false,
            status: 'paused_by_admin',
            reason: 'Automatic guest emails are temporarily paused by administration.',
          };
        } else if (!recipientEmail || !recipientEmail.includes('@')) {
          emailReceipt = {
            eligible: false,
            status: 'no_email_on_booking',
            reason: 'Download your updated Confirmation PDF directly below.',
          };
        } else {
          const hotel = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first()).catch(() => null);
          try {
            const emailRes = await sendGuestBookingAmendmentEmail(env, env.DB, updatedBooking, hotel, {
              amendmentEntry,
              recipientEmail,
              extras: pdfExtras,
              publicOrigin,
              rawFetch,
              timeoutMs: 5500,
            });
            if (emailRes.ok) {
              emailReceipt = {
                eligible: true,
                status: 'sent',
                recipient: recipientEmail,
                provider: emailRes.provider,
                revision: nextRevision,
                threaded: Boolean(emailRes.threaded),
                filename: emailRes.filename,
              };
            } else if (emailRes.alreadySent) {
              emailReceipt = {
                eligible: true,
                status: 'sent',
                alreadySent: true,
                recipient: emailRes.recipient || recipientEmail,
                revision: nextRevision,
                filename: emailRes.filename,
              };
            } else if (isTransientEmailStatus(emailRes.status)) {
              if (ctx?.waitUntil) {
                ctx.waitUntil(
                  enqueueRetryJob(env, 'GUEST_AMENDMENT_EMAIL_RETRY', row.hotel_id, {
                    booking: updatedBooking,
                    amendmentEntry,
                    recipient: recipientEmail,
                    extras: pdfExtras,
                    publicOrigin,
                  })
                );
              }
              emailReceipt = {
                eligible: true,
                status: 'queued',
                recipient: recipientEmail,
                revision: nextRevision,
                filename: emailRes.filename || buildBookingPdfFilename(updatedBooking),
              };
            } else {
              emailReceipt = {
                eligible: true,
                status: emailRes.status || 'not_configured',
                recipient: recipientEmail,
                revision: nextRevision,
                filename: emailRes.filename || buildBookingPdfFilename(updatedBooking),
              };
            }
          } catch {
            if (ctx?.waitUntil) {
              ctx.waitUntil(
                enqueueRetryJob(env, 'GUEST_AMENDMENT_EMAIL_RETRY', row.hotel_id, {
                  booking: updatedBooking,
                  amendmentEntry,
                  recipient: recipientEmail,
                  extras: pdfExtras,
                  publicOrigin,
                })
              );
            }
            emailReceipt = {
              eligible: true,
              status: 'queued',
              recipient: recipientEmail,
              revision: nextRevision,
              filename: buildBookingPdfFilename(updatedBooking),
            };
          }
        }

        return jsonRes({
          ok: true,
          amended: true,
          refundAmountTzs: 0,
          booking: updatedBooking,
          amendment: amendmentEntry,
          emailReceipt,
        }, 200);
      }

      const bookingActionMatch = path.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/(cancel|arrival)$/);
      if (bookingActionMatch && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const siteSettings = await readSiteSettings(env.DB);
        const rl = await checkRateLimit(env.DB, `booking_action:${clientIp(request)}`, 20, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many reservation updates. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        const ref = bookingActionMatch[1].toUpperCase();
        const actionKind = bookingActionMatch[2];
        if (actionKind === 'arrival' && !siteSettings.bookingControls.expressPreCheckinEnabled) {
          return jsonRes({
            code: 'PRECHECKIN_PAUSED',
            error: 'Express Pre-Check-In updates are temporarily paused by reception.',
          }, 503);
        }
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        const session = readGuestSessionFromRequest(request, env);
        if (!row) {
          if (session) {
            const uid = String(session.uid || '').trim();
            const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
            const relayRow = await withD1Retry(() => env.DB.prepare(
              `SELECT final_phase, record_json FROM guest_history_relay
               WHERE booking_ref = ? AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))
               LIMIT 1`
            ).bind(ref, uid, uid, emailHash, emailHash).first()).catch(() => null);
            const parsedRelay = safeJsonParse(relayRow?.record_json, null);
            if (parsedRelay) {
              const relayPhase = String(relayRow?.final_phase || parsedRelay.lifecycle?.phase || '').toLowerCase();
              if (relayPhase === 'cancelled' || relayPhase === 'removed' || parsedRelay.status === 'cancelled') {
                if (actionKind === 'cancel') {
                  return jsonRes({
                    ok: true,
                    cancelled: true,
                    alreadyCancelled: true,
                    bookingRef: ref,
                    cancelSource: parsedRelay.cancelSource || '',
                    cancelledAt: parsedRelay.cancelledAt || null,
                  }, 200);
                }
                return jsonRes({ code: 'BOOKING_CANCELLED', error: 'Cannot update arrival time for a cancelled reservation.' }, 409);
              }
              if (relayPhase === 'expired') {
                return jsonRes({
                  code: 'BOOKING_EXPIRED',
                  error: 'This reservation has already expired and can no longer be modified or cancelled.',
                }, 409);
              }
              if (relayPhase === 'completed' || parsedRelay.status === 'checked_out') {
                return jsonRes({
                  code: 'ALREADY_CHECKED_IN',
                  error: 'Guest has already checked in at reception. Contact the front desk for changes.',
                }, 409);
              }
            }
          }
          const bufRow = await withD1Retry(() => env.DB.prepare(
            'SELECT record_type, record_json FROM archive_day_buffer WHERE booking_ref = ? LIMIT 1'
          ).bind(ref).first()).catch(() => null);
          const parsedBuf = safeJsonParse(bufRow?.record_json, null);
          if (parsedBuf) {
            const bufSessionOwns = Boolean(session && (
              (parsedBuf.guestUid && parsedBuf.guestUid === session.uid) ||
              (isVerifiedEmailSession(session) && parsedBuf.guestEmail && normalizeContactEmail(parsedBuf.guestEmail) === session.email)
            ));
            if (bufSessionOwns || contactMatches(parsedBuf, parsed.json?.contact || '')) {
              const rType = String(bufRow?.record_type || parsedBuf.recordType || '').toLowerCase();
              if (rType === 'cancelled') {
                if (actionKind === 'cancel') {
                  return jsonRes({
                    ok: true,
                    cancelled: true,
                    alreadyCancelled: true,
                    bookingRef: ref,
                    cancelSource: parsedBuf.cancelSource || '',
                    cancelledAt: parsedBuf.cancelledAt || null,
                  }, 200);
                }
                return jsonRes({ code: 'BOOKING_CANCELLED', error: 'Cannot update arrival time for a cancelled reservation.' }, 409);
              }
              if (rType === 'expired') {
                return jsonRes({
                  code: 'BOOKING_EXPIRED',
                  error: 'This reservation has already expired and can no longer be modified or cancelled.',
                }, 409);
              }
              if (rType === 'completed') {
                return jsonRes({
                  code: 'ALREADY_CHECKED_IN',
                  error: 'Guest has already checked in at reception. Contact the front desk for changes.',
                }, 409);
              }
            }
          }
          return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' }, 404);
        }
        const sessionOwns = Boolean(session && (
          (row.guest_uid && row.guest_uid === session.uid) ||
          (isVerifiedEmailSession(session) && row.guest_email && normalizeContactEmail(row.guest_email) === session.email)
        ));
        if (!sessionOwns && !contactMatches(row, parsed.json?.contact || '')) {
          return jsonRes({ code: 'UNAUTHORIZED', error: 'Please sign in or confirm the booking phone/email.' }, 401);
        }

        if (row.status === 'checked_in' || row.status === 'checked_out') {
          return jsonRes({ code: 'ALREADY_CHECKED_IN', error: 'Guest has already checked in at reception. Contact the front desk for changes.' }, 409);
        }
        if (row.status === 'cancelled') {
          if (actionKind === 'cancel') {
            return jsonRes({
              ok: true,
              cancelled: true,
              alreadyCancelled: true,
              bookingRef: row.booking_ref,
              cancelSource: row.cancel_source || '',
              cancelledAt: row.cancelled_at || null,
            }, 200);
          }
          return jsonRes({ code: 'BOOKING_CANCELLED', error: 'Cannot update arrival time for a cancelled reservation.' }, 409);
        }
        const lc = computeBookingLifecycle(formatBookingRecordBase(row), nowFn());
        if (lc.phase === 'expired') {
          return jsonRes({
            code: 'BOOKING_EXPIRED',
            error: 'This reservation has already expired and can no longer be modified or cancelled.',
          }, 409);
        }

        const mode = actionKind === 'arrival' ? 'update_arrival' : 'cancel';
        const curCancelPayState = String(row.payment_state || (row.status === 'deposit_paid' ? 'partial' : 'unpaid')).trim().toLowerCase();
        const curCancelDepositTzs = Math.max(0, Math.round(Number(row.deposit_amount_tzs || 0) || 0));
        const isPaidInD1 = Boolean(
          row.status === 'deposit_paid' ||
          row.status === 'guaranteed_deposit' ||
          curCancelPayState === 'partial' ||
          curCancelPayState === 'paid' ||
          curCancelDepositTzs > 0
        );
        const acknowledgeNoRefund = parsed.json?.acknowledgeNoRefund === true;
        if (mode === 'cancel' && isPaidInD1 && !acknowledgeNoRefund) {
          return jsonRes({
            code: 'NO_REFUND_ACK_REQUIRED',
            error: ZERO_REFUND_CORE_POLICY.paidCancelNotice,
            noRefundNotice: ZERO_REFUND_CORE_POLICY.paidCancelNotice,
            refundAmountTzs: 0,
            depositAmountTzs: curCancelDepositTzs,
            canCancelWithoutRefund: true,
            hotelName: row.hotel_name,
            hotelPhone: row.hotel_phone,
            hotelWhatsapp: row.hotel_whatsapp || '',
          }, 409);
        }
        const hasEtaInput = parsed.json?.expectedArrivalTime !== undefined;
        const rawEtaInput = clip(parsed.json?.expectedArrivalTime || '', 16);
        const expectedArrivalTime = hasEtaInput ? rawEtaInput : clip(row.expected_arrival_time || STANDARD_CHECK_IN_TIME, 16);
        if (mode === 'update_arrival' && !TIME_HHMM_RE.test(expectedArrivalTime)) {
          return jsonRes({ code: 'INVALID_ARRIVAL_TIME', error: 'Expected arrival time must use HH:MM format (e.g. 13:00).' }, 400);
        }
        const hasSpecialReq = parsed.json?.specialRequests !== undefined;
        const nextSpecialRequests = hasSpecialReq
          ? clip(parsed.json?.specialRequests || '', 400)
          : (row.special_requests || '');
        const hasGuestsCount = parsed.json?.guestsCount !== undefined;
        const parsedGuests = Number(parsed.json?.guestsCount);
        const nextGuestsCount = hasGuestsCount && Number.isFinite(parsedGuests)
          ? Math.max(1, Math.min(8, Math.round(parsedGuests)))
          : Number(row.guests_count || 1);
        const reason = clip(parsed.json?.reason || 'Cancelled by guest online', 200);
        let pmsReply;
        try {
          pmsReply = await cancelOrUpdatePmsBooking(env, row.hotel_id, {
            websiteBookingRef: row.booking_ref,
            pmsBookingId: row.pms_booking_id,
            mode,
            expectedArrivalTime,
            ...(mode === 'cancel' && acknowledgeNoRefund ? { acknowledgeNoRefund: true } : {}),
            ...(mode === 'update_arrival' && hasSpecialReq ? { specialRequests: nextSpecialRequests } : {}),
            ...(mode === 'update_arrival' && hasGuestsCount ? { guestsCount: nextGuestsCount } : {}),
            reason,
          }, rawFetch);
        } catch {
          return jsonRes({
            code: 'PMS_TEMPORARILY_UNAVAILABLE',
            error: 'Reception service is temporarily unreachable. Please retry or contact reception directly.',
          }, 503);
        }

        if (!pmsReply.ok) {
          const pmsCode = String(pmsReply.data?.code || '');
          const healIso = new Date().toISOString();
          if (pmsReply.status === 409 && pmsCode === 'BOOKING_ALREADY_CHECKED_IN') {
            await withD1Retry(() =>
              env.DB.prepare("UPDATE bookings SET status = 'checked_in', updated_at = ? WHERE id = ?").bind(healIso, row.id).run()
            ).catch(() => {});
          } else if (pmsReply.status === 409 && pmsCode === 'BOOKING_ALREADY_CHECKED_OUT') {
            await withD1Retry(() =>
              env.DB.prepare("UPDATE bookings SET status = 'checked_out', checked_out_at = COALESCE(checked_out_at, ?), updated_at = ? WHERE id = ?")
                .bind(healIso, healIso, row.id).run()
            ).catch(() => {});
          } else if (pmsReply.status === 409 && pmsCode === 'BOOKING_CANCELLED') {
            const pmsCancelSource = ['guest_online', 'guest_via_reception', 'hotel_cancel', 'hotel_delete'].includes(String(pmsReply.data?.cancelSource || '').toLowerCase())
              ? String(pmsReply.data.cancelSource).toLowerCase()
              : 'hotel_cancel';
            const pmsCancelNote = clip(pmsReply.data?.cancelNote || '', 300);
            await withD1Retry(() =>
              env.DB.prepare(
                `UPDATE bookings
                 SET status = 'cancelled',
                     cancelled_at = COALESCE(cancelled_at, ?),
                     cancel_source = ?,
                     cancel_note = CASE WHEN ? != '' THEN ? ELSE cancel_note END,
                     updated_at = ?
                 WHERE id = ?`
              ).bind(healIso, pmsCancelSource, pmsCancelNote, pmsCancelNote, healIso, row.id).run()
            ).catch(() => {});
            const stayDates409 = expandStayDates(row.check_in_date, row.check_out_date, 60);
            for (const d of stayDates409) {
              await withD1Retry(() =>
                env.DB.prepare("DELETE FROM availability_calendar WHERE hotel_id = ? AND room_id = ? AND date = ? AND source_kind IN ('website_booking', 'booking')")
                  .bind(row.hotel_id, row.room_id, d).run()
              ).catch(() => {});
            }
            return jsonRes({
              code: pmsCode,
              error: pmsReply.data?.error || 'Booking is already cancelled.',
              cancelSource: pmsCancelSource,
              cancelNote: pmsCancelNote,
            }, 409);
          } else if (pmsReply.status === 409 && pmsCode === 'BOOKING_HAS_DEPOSIT') {
            const depFromPms = Math.max(curCancelDepositTzs, Math.round(Number(pmsReply.data?.depositAmount || 0) || 0));
            await withD1Retry(() =>
              env.DB.prepare("UPDATE bookings SET status = 'deposit_paid', payment_state = CASE WHEN payment_state = 'unpaid' THEN 'partial' ELSE payment_state END, deposit_amount_tzs = ?, updated_at = ? WHERE id = ? AND status = 'confirmed_unpaid'")
                .bind(depFromPms, healIso, row.id).run()
            ).catch(() => {});
            const hotelInfo = await withD1Retry(() =>
              env.DB.prepare('SELECT name, phone, whatsapp FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first()
            ).catch(() => null);
            return jsonRes({
              code: 'BOOKING_HAS_DEPOSIT',
              error: pmsReply.data?.error || ZERO_REFUND_CORE_POLICY.paidCancelNotice,
              noRefundNotice: ZERO_REFUND_CORE_POLICY.paidCancelNotice,
              canCancelWithoutRefund: true,
              depositAmountTzs: depFromPms,
              refundAmountTzs: 0,
              hotelName: hotelInfo?.name || null,
              hotelPhone: hotelInfo?.phone || null,
              hotelWhatsapp: hotelInfo?.whatsapp || null,
            }, 409);
          }
          return jsonRes({
            code: pmsCode || 'PMS_UPDATE_FAILED',
            error: pmsReply.data?.error || 'Unable to update booking with hotel reception.',
          }, pmsReply.status >= 400 && pmsReply.status < 500 ? pmsReply.status : 503);
        }

        const curCancelMs = nowFn();
        const nowIso = new Date(curCancelMs).toISOString();
        if (mode === 'update_arrival') {
          await withD1Retry(() =>
            env.DB.prepare('UPDATE bookings SET expected_arrival_time = ?, special_requests = ?, guests_count = ?, updated_at = ? WHERE id = ?')
              .bind(expectedArrivalTime, nextSpecialRequests || null, nextGuestsCount, nowIso, row.id).run()
          );
          if (pmsReply.data?.snapshot?.rooms) {
            await reconcileSnapshotToD1(env.DB, pmsReply.data.snapshot, 'arrival_updated').catch(() => {});
          }
          return jsonRes({
            ok: true,
            updated: true,
            expectedArrivalTime,
            specialRequests: nextSpecialRequests || null,
            guestsCount: nextGuestsCount,
            updatedAt: nowIso,
          });
        }

        const snapStatusesOnCancel = Array.isArray(pmsReply.data?.snapshot?.websiteBookingStatuses)
          ? pmsReply.data.snapshot.websiteBookingStatuses
          : [];
        const snapEntryOnCancel = snapStatusesOnCancel.find(
          s => String(s?.bookingRef || s?.booking_ref || '').trim().toUpperCase() === row.booking_ref
        );
        const rawPmsCancelSource = String(pmsReply.data?.cancelSource || snapEntryOnCancel?.cancelSource || '').trim().toLowerCase();
        const effectiveCancelSource = ['hotel_cancel', 'hotel_delete', 'guest_via_reception'].includes(rawPmsCancelSource)
          ? rawPmsCancelSource
          : (pmsReply.data?.idempotent ? (rawPmsCancelSource || 'hotel_cancel') : 'guest_online');
        const effectiveCancelNote = clip(
          pmsReply.data?.cancelNote || snapEntryOnCancel?.cancelNote || (effectiveCancelSource === 'guest_online' ? reason : ''),
          300
        );
        const stayDates = expandStayDates(row.check_in_date, row.check_out_date, 60);
        const stmts = [
          env.DB.prepare(
            'UPDATE bookings SET status = ?, cancelled_at = ?, cancel_source = ?, cancel_note = ?, updated_at = ? WHERE id = ?'
          ).bind('cancelled', nowIso, effectiveCancelSource, effectiveCancelNote, nowIso, row.id),
        ];
        for (const d of stayDates) {
          stmts.push(
            env.DB.prepare("DELETE FROM availability_calendar WHERE hotel_id = ? AND room_id = ? AND date = ? AND source_kind IN ('website_booking', 'booking')")
              .bind(row.hotel_id, row.room_id, d)
          );
        }
        await withD1Retry(() => env.DB.batch(stmts));
        if (pmsReply.data?.snapshot?.rooms) {
          await reconcileSnapshotToD1(env.DB, pmsReply.data.snapshot, 'booking_cancelled', { nowMs: curCancelMs, isWebhook: true }).catch(() => {});
        }

        const hotel = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(row.hotel_id).first());
        const pubOrigin = getSafePublicOrigin(url, env);
        const cancelledRowSnapshot = {
          ...row,
          status: 'cancelled',
          cancel_source: effectiveCancelSource,
          cancel_note: effectiveCancelNote,
          cancelled_at: nowIso,
          updated_at: nowIso,
        };
        const guestStatusNote = effectiveCancelSource === 'guest_online' ? '' : effectiveCancelNote;
        if (ctx?.waitUntil) {
          if (!pmsReply.data?.snapshot?.rooms) {
            ctx.waitUntil(
              fetchPmsSnapshot(env, row.hotel_id, rawFetch)
                .then(snap => (snap?.ok && snap.data?.rooms ? reconcileSnapshotToD1(env.DB, snap.data, 'synced_on_cancel') : null))
                .catch(() => {})
            );
          }
          // CANCELLED_BOOKING alerts to STAFF_ALERT_EMAIL are intentionally disabled because the
          // PMS/system tracks cancellations automatically; cancellation confirmation goes strictly to the guest.
          if (row.guest_email) {
            const cancelledBookingObj = formatBookingRecord({
              ...cancelledRowSnapshot,
              cancel_note: guestStatusNote,
            }, curCancelMs);
            ctx.waitUntil(
              sendGuestStatusEmail(env, env.DB, cancelledBookingObj, hotel, {
                cancelSource: effectiveCancelSource,
                cancelNote: guestStatusNote,
                publicOrigin: pubOrigin,
                rawFetch,
              })
                .then(r => {
                  if (isTransientEmailStatus(r?.status)) {
                    return enqueueRetryJob(env, 'GUEST_STATUS_EMAIL_RETRY', row.hotel_id, {
                      booking: cancelledBookingObj,
                      cancelSource: effectiveCancelSource,
                      cancelNote: guestStatusNote,
                      publicOrigin: pubOrigin,
                    });
                  }
                  return null;
                })
                .catch(() => {})
            );
          }
        }
        await archiveAndWipeBookingRow(env.DB, cancelledRowSnapshot, curCancelMs).catch(() => {});
        const noRefundApplied = Boolean(isPaidInD1 || pmsReply.data?.noRefundApplied);
        return jsonRes({
          ok: true,
          cancelled: true,
          bookingRef: row.booking_ref,
          cancelSource: effectiveCancelSource,
          refundAmountTzs: 0,
          noRefundApplied,
          ...(noRefundApplied ? { noRefundNotice: ZERO_REFUND_CORE_POLICY.paidCancelNotice } : {}),
          ...(effectiveCancelNote && effectiveCancelSource !== 'guest_online' ? { cancelNote: effectiveCancelNote } : {}),
          cancelledAt: nowIso,
        });
      }

      // Guest Portal Authentication (Zero-DB-Strain Stateless Firebase Google Auth + Legacy Edge Fallback)
      if (path === '/api/guest/auth/firebase' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const siteSettings = await readSiteSettings(env.DB);
        if (!siteSettings.bookingControls.guestPortalEnabled) {
          return jsonRes({
            code: 'PORTAL_PAUSED',
            error: 'Guest Portal sign-in is temporarily paused for maintenance.',
          }, 503);
        }

        const rl = await checkRateLimit(env.DB, `fb_auth:${clientIp(request)}`, 30, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many sign-in attempts. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        let parsed;
        try {
          parsed = await readJsonBody(request, 24576);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        try {
          const verified = await verifyFirebaseGuestIdToken(parsed.json?.idToken, env, rawFetch);
          // Zero DB writes for Google Sign-In: guest profile/preferences reside in the guest's own Google Drive appDataFolder.
          // Perform only a read-only check so legacy edge_password accounts stay linked only if verified.
          let canonicalUid = verified.uid;
          let canonicalPhone = verified.phone;
          let canonicalDisplayName = verified.displayName;
          if (verified.email && verified.emailVerified) {
            const existingByEmail = await withD1Retry(() =>
              env.DB.prepare('SELECT uid, phone, display_name FROM guest_accounts WHERE email = ? LIMIT 1')
                .bind(verified.email).first()
            );
            if (existingByEmail?.uid) {
              canonicalUid = existingByEmail.uid;
              if (!canonicalPhone && existingByEmail.phone) canonicalPhone = normalizeContactPhone(existingByEmail.phone);
              if ((!canonicalDisplayName || canonicalDisplayName === verified.email) && existingByEmail.display_name) {
                canonicalDisplayName = existingByEmail.display_name;
              }
            }
          }

          const sessionGuest = {
            uid: canonicalUid,
            email: verified.email,
            phone: canonicalPhone,
            displayName: canonicalDisplayName,
            authProvider: 'firebase',
            emailVerified: verified.emailVerified,
          };
          const sessionToken = issueGuestSessionToken(sessionGuest, env);
          const curNowMs = nowFn();
          const membershipThreshold = siteSettings.bookingMode?.membershipThresholdDays || 7;
          const [bookings, history, membership] = await Promise.all([
            withD1Retry(() => listGuestBookings(env.DB, sessionGuest, curNowMs)),
            withD1Retry(() => listGuestHistory(env.DB, sessionGuest, curNowMs)),
            withD1Retry(() =>
              getGuestMembershipStatus(env.DB, {
                uid: canonicalUid,
                email: verified.email,
                emailVerified: verified.emailVerified,
                threshold: membershipThreshold,
              })
            ),
          ]);
          return jsonRes(
            {
              ok: true,
              storageMode: 'google_appdata_stateless',
              guest: {
                uid: canonicalUid,
                email: verified.email,
                phone: canonicalPhone,
                displayName: canonicalDisplayName,
                provider: 'firebase',
                emailVerified: verified.emailVerified,
              },
              membership,
              bookings,
              history,
            },
            200,
            { 'Set-Cookie': buildGuestCookieHeader(sessionToken, SESSION_TTL_SEC, { secure: isHttps }) }
          );
        } catch (err) {
          return jsonRes({ code: err?.code || 'UNAUTHENTICATED', error: err?.message || 'Authentication failed' }, err?.status || 401);
        }
      }

      if ((path === '/api/guest/auth/register' || path === '/api/guest/auth/login') && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;
        return jsonRes({
          code: 'GMAIL_SIGNIN_ONLY',
          error: 'Sign in with Gmail / Google only. Custom username and password accounts are disabled.',
        }, 410);
      }

      if (path === '/api/guest/auth/logout' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env, { requireJson: false });
        if (safetyErr) return safetyErr;
        return jsonRes({ ok: true }, 200, {
          'Set-Cookie': buildGuestCookieHeader('', 0, { secure: isHttps }),
        });
      }

      if (path === '/api/guest/me' && method === 'GET') {
        const siteSettings = await readSiteSettings(env.DB);
        const membershipThreshold = siteSettings.bookingMode?.membershipThresholdDays || 7;
        const session = readGuestSessionFromRequest(request, env);
        if (!session) {
          return jsonRes({
            ok: true,
            authenticated: false,
            guest: null,
            membership: buildEmptyMembershipStatus(membershipThreshold),
            bookings: [],
            history: [],
          });
        }
        const curNowMs = nowFn();
        const [bookings, history, membership] = await Promise.all([
          withD1Retry(() => listGuestBookings(env.DB, session, curNowMs)),
          withD1Retry(() => listGuestHistory(env.DB, session, curNowMs)),
          withD1Retry(() =>
            getGuestMembershipStatus(env.DB, {
              uid: session.uid,
              email: session.email,
              emailVerified: isVerifiedEmailSession(session),
              threshold: membershipThreshold,
            })
          ),
        ]);
        const refreshedToken = issueGuestSessionToken(session, env);
        return jsonRes(
          {
            ok: true,
            authenticated: true,
            storageMode: session.provider === 'firebase' ? 'google_appdata_stateless' : 'edge_account',
            guest: session,
            membership,
            bookings,
            history,
          },
          200,
          { 'Set-Cookie': buildGuestCookieHeader(refreshedToken, SESSION_TTL_SEC, { secure: isHttps }) }
        );
      }

      if (path === '/api/guest/history/ack' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const rl = await checkRateLimit(env.DB, `history_ack:${clientIp(request)}`, 60, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many history acknowledgement requests' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        const session = readGuestSessionFromRequest(request, env);
        if (!session) {
          return jsonRes({ code: 'UNAUTHENTICATED', error: 'Sign in with Gmail to acknowledge synced history.' }, 401);
        }
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const rawRefs = Array.isArray(parsed.json?.bookingRefs) ? parsed.json.bookingRefs : [];
        const refs = [...new Set(
          rawRefs.map(r => clip(r, 60).toUpperCase()).filter(Boolean)
        )].slice(0, 100);
        if (!refs.length) {
          return jsonRes({ ok: true, acknowledged: 0 });
        }

        const uid = String(session.uid || '').trim();
        const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
        if (!uid && !emailHash) {
          return jsonRes({ ok: true, acknowledged: 0 });
        }
        const stmts = refs.map(r =>
          env.DB.prepare(
            `DELETE FROM guest_history_relay
             WHERE booking_ref = ?
               AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))`
          ).bind(r, uid, uid, emailHash, emailHash)
        );
        const batchRes = await withD1Retry(() => env.DB.batch(stmts));
        const acknowledged = (batchRes || []).reduce((sum, res) => sum + Number(res?.meta?.changes || 0), 0);
        return jsonRes({ ok: true, acknowledged });
      }

      if (path === '/api/guest/history/delete' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const rl = await checkRateLimit(env.DB, `history_del:${clientIp(request)}`, 30, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many delete requests. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }

        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }

        const rawRefs = [
          ...(parsed.json?.bookingRef ? [parsed.json.bookingRef] : []),
          ...(Array.isArray(parsed.json?.bookingRefs) ? parsed.json.bookingRefs : []),
        ];
        const refs = [...new Set(
          rawRefs.map(r => (typeof r === 'string' || typeof r === 'number' ? clip(r, 60).toUpperCase() : '')).filter(Boolean)
        )].slice(0, 100);
        if (!refs.length) {
          return jsonRes({ ok: true, deletedCount: 0, deletedRefs: [] });
        }

        const session = readGuestSessionFromRequest(request, env);
        const contact = clip(parsed.json?.contact || '', 120);
        if (!session && !contact) {
          return jsonRes({ code: 'UNAUTHENTICATED', error: 'Please sign in or confirm your booking phone or email to delete stay history.' }, 401);
        }

        const curNowMs = nowFn();
        const resolvedRows = [];
        for (const ref of refs) {
          const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
          if (row) {
            if (!sessionOwnsBooking(session, row) && !(contact && contactMatches(row, contact))) {
              return jsonRes({ code: 'FORBIDDEN', error: 'You do not have permission to delete this booking record.', bookingRef: ref }, 403);
            }
            const lc = computeBookingLifecycle(formatBookingRecordBase(row), curNowMs);
            if (!lc.isTerminal) {
              return jsonRes({
                code: 'BOOKING_STILL_ACTIVE',
                error: 'Active or upcoming stays cannot be deleted. Cancel first or wait until after check-out.',
                bookingRef: ref,
              }, 409);
            }
          }
          resolvedRows.push({ ref, row });
        }

        const deletedRefs = [];
        const uid = String(session?.uid || '').trim();
        const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
        const contactEmailHash = !session && contact.includes('@') ? hashGuestEmail(contact) : '';

        for (const { ref, row } of resolvedRows) {
          if (row) {
            const delRes = await withD1Retry(() =>
              env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(row.id).run()
            );
            if (Number(delRes?.meta?.changes || 0) > 0) {
              deletedRefs.push(ref);
            }
          }
          if (session) {
            if (uid || emailHash) {
              const relayDel = await withD1Retry(() =>
                env.DB.prepare(
                  `DELETE FROM guest_history_relay
                   WHERE booking_ref = ?
                     AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))`
                ).bind(ref, uid, uid, emailHash, emailHash).run()
              ).catch(() => ({ meta: { changes: 0 } }));
              if (Number(relayDel?.meta?.changes || 0) > 0) {
                deletedRefs.push(ref);
              }
            }
          } else if (contactEmailHash) {
            const relayRow = await withD1Retry(() =>
              env.DB.prepare(
                'SELECT record_json FROM guest_history_relay WHERE booking_ref = ? AND guest_email_hash = ? LIMIT 1'
              ).bind(ref, contactEmailHash).first()
            ).catch(() => null);
            const parsedRelay = safeJsonParse(relayRow?.record_json, null);
            if (parsedRelay && contactMatches(parsedRelay, contact)) {
              const relayDel = await withD1Retry(() =>
                env.DB.prepare('DELETE FROM guest_history_relay WHERE booking_ref = ?').bind(ref).run()
              ).catch(() => ({ meta: { changes: 0 } }));
              if (Number(relayDel?.meta?.changes || 0) > 0) {
                deletedRefs.push(ref);
              }
            }
          }
        }

        const uniqueDeletedRefs = [...new Set(deletedRefs)];
        return jsonRes({ ok: true, deletedCount: uniqueDeletedRefs.length, deletedRefs: uniqueDeletedRefs });
      }

      if (path === '/api/guest/link-pass' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const rl = await checkRateLimit(env.DB, `link_pass:${clientIp(request)}`, 20, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many link attempts' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        const session = readGuestSessionFromRequest(request, env);
        if (!session) {
          return jsonRes({ code: 'UNAUTHENTICATED', error: 'Sign in to link a saved booking pass to your Guest Hub.' }, 401);
        }
        let parsed;
        try {
          parsed = await readJsonBody(request, 8192);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const ref = clip(parsed.json?.bookingRef || '', 60).toUpperCase();
        const contact = clip(parsed.json?.contact || '', 120);
        if (!ref) return jsonRes({ code: 'MISSING_REF', error: 'Booking reference is required.' }, 400);

        const row = await withD1Retry(() =>
          env.DB.prepare('SELECT * FROM bookings WHERE booking_ref = ? LIMIT 1').bind(ref).first()
        );
        if (!row) return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found.' }, 404);

        const sessionMatches = Boolean(
          isVerifiedEmailSession(session) &&
          row.guest_email &&
          normalizeContactEmail(row.guest_email) === session.email
        );
        if (!sessionMatches && !contactMatches(row, contact)) {
          return jsonRes({ code: 'CONTACT_MISMATCH', error: 'Confirm the phone number or email used on this reservation to link it.' }, 403);
        }
        if (row.guest_uid && row.guest_uid !== session.uid) {
          return jsonRes({ code: 'ALREADY_LINKED_OTHER', error: 'This booking is already linked to a different Guest Hub profile.' }, 409);
        }

        await withD1Retry(() =>
          env.DB.prepare('UPDATE bookings SET guest_uid = ?, updated_at = ? WHERE id = ?')
            .bind(session.uid, new Date().toISOString(), row.id).run()
        );
        return jsonRes({ ok: true, linked: true, bookingRef: row.booking_ref });
      }

      if (path === '/webhooks/pms-sync' && method === 'POST') {
        let rawBytes;
        try {
          rawBytes = await readRawBytesBounded(request, 262144);
        } catch (err) {
          return jsonRes({ code: err?.code || 'PAYLOAD_TOO_LARGE', error: err?.message || 'Payload too large' }, err?.status || 413);
        }
        const curNowMs = nowFn();
        const auth = verifyBridgeHeaders(request, rawBytes, env, curNowMs);
        if (!auth.ok) return jsonRes({ code: auth.code, error: auth.error }, auth.status);
        const nonceClaimed = await claimBridgeNonce(env.DB, auth.nonce, curNowMs);
        if (!nonceClaimed) {
          return jsonRes({ code: 'BRIDGE_NONCE_REPLAYED', error: 'Bridge request nonce already consumed' }, 401);
        }
        let body;
        try {
          body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes));
        } catch {
          return jsonRes({ code: 'INVALID_JSON', error: 'Invalid webhook JSON' }, 400);
        }
        const snapshot = body?.snapshot;
        if (!snapshot?.lodgeId) return jsonRes({ code: 'INVALID_SNAPSHOT', error: 'Snapshot missing lodgeId' }, 400);
        const reconciled = await reconcileSnapshotToD1(env.DB, snapshot, 'synced_webhook', { nowMs: curNowMs, isWebhook: true });
        if (reconciled?.transitions?.length) {
          const pubOrigin = getSafePublicOrigin(url, env);
          if (ctx?.waitUntil) ctx.waitUntil(notifyGuestTransitions(env, reconciled.transitions, pubOrigin, rawFetch, curNowMs));
          else await notifyGuestTransitions(env, reconciled.transitions, pubOrigin, rawFetch, curNowMs);
        }
        return jsonRes({ ok: true, ...reconciled });
      }

      if (path === '/api/admin/sync-now' && method === 'POST') {
        let rawBytes;
        try {
          rawBytes = await readRawBytesBounded(request, 65536);
        } catch (err) {
          return jsonRes({ code: err?.code || 'PAYLOAD_TOO_LARGE', error: err?.message || 'Payload too large' }, err?.status || 413);
        }
        const curNowMs = nowFn();
        const auth = verifyBridgeHeaders(request, rawBytes, env, curNowMs);
        if (!auth.ok) return jsonRes({ code: auth.code, error: auth.error }, auth.status);
        const nonceClaimed = await claimBridgeNonce(env.DB, auth.nonce, curNowMs);
        if (!nonceClaimed) {
          return jsonRes({ code: 'BRIDGE_NONCE_REPLAYED', error: 'Bridge request nonce already consumed' }, 401);
        }
        const results = await syncAllHotelsFromPms(env, rawFetch, { force: true, nowMs: curNowMs });
        const drained = await drainRetryQueue(env, rawFetch);
        const curAfterMs = nowFn();
        const pruned = await pruneUnusedServerData(env.DB, curAfterMs);
        const bdiSync = getHotelBusinessDayInfo(curAfterMs);
        const is2359Sync = bdiSync.eatHour === 23 && bdiSync.eatMinute === 59;
        const archiveSeal = await sealDailyArchiveLogs(env, curAfterMs, {
          trigger: 'sync_now',
          includeToday: is2359Sync,
          forceEmptyToday: is2359Sync,
        }).catch(() => ({ ok: false, sealedDays: [] }));
        return jsonRes({ ok: true, synced: results, retryQueueDrained: drained, pruned, archiveSeal });
      }

      if (path === '/api/admin/auth/login' && method === 'POST') {
        const siteSettings = await readSiteSettings(env.DB);
        const rl = await checkRateLimit(
          env.DB,
          `admin_login:${clientIp(request)}`,
          siteSettings.securityPolicy.adminLoginRateLimitPerMin,
          60
        );
        if (!rl.allowed) {
          return adminJsonRes({ code: 'RATE_LIMITED', error: 'Too many COM sign-in attempts. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const masterKey = String(parsed.json?.masterKey || '').trim();
        const password = String(parsed.json?.password || '');
        const username = clip(parsed.json?.username || '', 40).toLowerCase();
        const passcode = String(parsed.json?.passcode || '');
        const ip = clientIp(request);
        const curNowSec = Math.floor(nowFn() / 1000);

        const isOwnerUsername = !username || username === 'leonard' || username === 'master';
        const ownerCandidate = masterKey || (isOwnerUsername ? (password || passcode) : '');

        if (masterKey || (isOwnerUsername && ownerCandidate)) {
          if (!verifyMasterAdminKey(env, ownerCandidate)) {
            return adminJsonRes({ code: 'COM_INVALID_CREDENTIALS', error: 'Incorrect password for Leonard.' }, 401);
          }
          const token = issueComToken({
            uid: COM_OWNER_PROFILE.uid,
            sub: COM_OWNER_PROFILE.username,
            displayName: COM_OWNER_PROFILE.displayName,
            role: COM_OWNER_PROFILE.role,
            permissions: ALL_COM_PERMISSIONS,
            ver: siteSettings.adminMeta.tokenVersion,
          }, env, curNowSec);
          await recordAdminAudit(env.DB, { actor: COM_OWNER_PROFILE.username, role: COM_OWNER_PROFILE.role, action: 'auth_login', target: COM_OWNER_PROFILE.username, ip });
          return adminJsonRes({
            ok: true,
            token,
            user: {
              uid: COM_OWNER_PROFILE.uid,
              username: COM_OWNER_PROFILE.username,
              displayName: COM_OWNER_PROFILE.displayName,
              role: COM_OWNER_PROFILE.role,
              owner: true,
              permissions: ALL_COM_PERMISSIONS,
            },
            businessDayInfo: getHotelBusinessDayInfo(nowFn()),
          });
        }

        const effectivePass = passcode || password;
        if (username && effectivePass) {
          const row = await withD1Retry(() =>
            env.DB.prepare('SELECT * FROM admin_roles WHERE username = ? LIMIT 1').bind(username).first()
          ).catch(() => null);
          if (!row || !row.is_active || !verifyAdminPasscode(effectivePass, row.pin_hash)) {
            return adminJsonRes({ code: 'COM_INVALID_CREDENTIALS', error: 'Invalid operator username or passcode.' }, 401);
          }
          const perms = safeJsonParse(row.permissions_json, ROLE_PRESETS[row.role] || ROLE_PRESETS.viewer);
          const token = issueComToken({
            uid: row.id,
            sub: row.username,
            displayName: row.display_name,
            role: row.role,
            permissions: perms,
            ver: siteSettings.adminMeta.tokenVersion,
          }, env, curNowSec);
          await env.DB.prepare('UPDATE admin_roles SET last_login_at = ?, updated_at = ? WHERE id = ?')
            .bind(new Date().toISOString(), new Date().toISOString(), row.id).run().catch(() => {});
          await recordAdminAudit(env.DB, { actor: row.username, role: row.role, action: 'auth_login', target: row.username, ip });
          return adminJsonRes({
            ok: true,
            token,
            user: { uid: row.id, username: row.username, displayName: row.display_name, role: row.role, owner: false, permissions: perms },
            businessDayInfo: getHotelBusinessDayInfo(nowFn()),
          });
        }

        return adminJsonRes({ code: 'MISSING_CREDENTIALS', error: 'Enter the COM password for Leonard.' }, 400);
      }

      if (path === '/api/admin/auth/revoke-all' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const cur = await readSiteSettings(env.DB, { fresh: true });
        const nextVer = cur.adminMeta.tokenVersion + 1;
        await writeSiteSetting(env.DB, 'admin_meta', { tokenVersion: nextVer }, auth.actor);
        await recordAdminAudit(env.DB, { actor: auth.actor, role: auth.role, action: 'auth_revoke_all', target: `v${nextVer}`, ip: clientIp(request) });
        return adminJsonRes({ ok: true, tokenVersion: nextVer });
      }

      if (path === '/api/admin/overview' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_telemetry', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);

        const nowMs = nowFn();
        const businessDayInfo = getHotelBusinessDayInfo(nowMs);
        const today = businessDayInfo.businessDay;
        const tomorrow = businessDayInfo.nextBusinessDay;
        const since24hIso = new Date(nowMs - 86400_000).toISOString();

        const [
          hotelsRes,
          roomsRes,
          busyTodayRes,
          busyTomorrowRes,
          bookingsRes,
          syncRes,
          retryRes,
          emailRes,
          rateRes,
          auditRes,
          auditTotalRes,
          stagedSignalRows,
          siteSettings,
          archiveStaging,
          archiveKvStats,
          membersSummary,
        ] = await withD1Retry(() => Promise.all([
          env.DB.prepare('SELECT * FROM hotels ORDER BY id DESC').all(),
          env.DB.prepare("SELECT hotel_id, id, is_ooo FROM rooms WHERE hotel_id IN ('lodge1','lodge2','lodge3') AND is_active = 1").all(),
          env.DB.prepare("SELECT DISTINCT hotel_id, room_id FROM availability_calendar WHERE date >= ? AND date < ? AND status != 'available'").bind(today, tomorrow).all(),
          env.DB.prepare("SELECT DISTINCT hotel_id, room_id FROM availability_calendar WHERE date >= ? AND date < ? AND status != 'available'").bind(tomorrow, addDaysIso(tomorrow, 1)).all(),
          env.DB.prepare(
            `SELECT b.*, h.unpaid_hold_until AS hotel_unpaid_hold_until, h.check_out_time AS hotel_check_out_time
             FROM bookings b
             LEFT JOIN hotels h ON h.id = b.hotel_id`
          ).all(),
          env.DB.prepare('SELECT * FROM sync_state ORDER BY hotel_id ASC').all(),
          env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM sync_retry_queue GROUP BY status').all(),
          env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM email_alerts_log WHERE created_at >= ? GROUP BY status').bind(since24hIso).all(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM rate_limits').first(),
          env.DB.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 15').all().catch(() => ({ results: [] })),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM admin_audit_logs').first().catch(() => ({ cnt: 0 })),
          env.DB.prepare('SELECT log_date, booking_ref, staged_at FROM archive_day_buffer ORDER BY staged_at DESC LIMIT 200').all().catch(() => ({ results: [] })),
          readSiteSettings(env.DB),
          getArchiveStagingSummary(env.DB, nowMs).catch(() => ({ todayEat: todayEatIso(nowMs), pendingTodayCount: 0, unsealedPastCount: 0, counts: { completed: 0, cancelled: 0, expired: 0 } })),
          env.ARCHIVE_KV ? listArchiveLogs(env.ARCHIVE_KV).catch(() => null) : Promise.resolve(null),
          getAdminMembersSummary(env.DB, 7).catch(() => ({ threshold: 7, totalCompletedStaysRows: 0, totalCompletedNights: 0, qualifiedMembersCount: 0, recentCompletedStays: [] })),
        ]));

        const syncByHotel = new Map((syncRes.results || []).map(s => [String(s.hotel_id), s]));
        const totalRoomsByHotel = new Map();
        const bookableByHotel = new Map();
        const oooByHotel = new Map();
        for (const r of roomsRes.results || []) {
          const hid = String(r.hotel_id);
          totalRoomsByHotel.set(hid, (totalRoomsByHotel.get(hid) || 0) + 1);
          if (r.is_ooo) {
            oooByHotel.set(hid, (oooByHotel.get(hid) || 0) + 1);
          } else {
            if (!bookableByHotel.has(hid)) bookableByHotel.set(hid, new Set());
            bookableByHotel.get(hid).add(String(r.id));
          }
        }
        const countBusy = rows => {
          const m = new Map();
          for (const b of rows || []) {
            const hid = String(b.hotel_id);
            const set = bookableByHotel.get(hid);
            if (!set || set.has(String(b.room_id))) m.set(hid, (m.get(hid) || 0) + 1);
          }
          return m;
        };
        const busyTodayMap = countBusy(busyTodayRes.results);
        const busyTomorrowMap = countBusy(busyTomorrowRes.results);

        const bookingsByHotel = new Map();
        const liveBookingSignals = [];
        let activeBookings = 0;
        let inHouseBookings = 0;
        let sameDayCheckIns = 0;
        let futureCheckIns = 0;
        let revenueActiveTzs = 0;
        let revenueInHouseTzs = 0;
        for (const bk of bookingsRes.results || []) {
          const lc = computeBookingLifecycle(formatBookingRecordBase(bk), nowMs);
          if (lc.isTerminal) continue;
          liveBookingSignals.push({
            ref: String(bk.booking_ref || ''),
            status: String(bk.status || ''),
            phase: String(lc.phase || ''),
            updatedAt: String(bk.updated_at || bk.created_at || ''),
          });
          const hid = String(bk.hotel_id);
          if (!bookingsByHotel.has(hid)) bookingsByHotel.set(hid, { active: 0, checkedIn: 0 });
          const entry = bookingsByHotel.get(hid);
          if (lc.phase === 'upcoming') {
            activeBookings++;
            revenueActiveTzs += Number(bk.total_tzs || 0);
            if (bk.check_in_date === today) sameDayCheckIns++;
            if (bk.check_in_date >= tomorrow) futureCheckIns++;
            entry.active++;
          } else if (lc.phase === 'in_house') {
            inHouseBookings++;
            revenueInHouseTzs += Number(bk.total_tzs || 0);
            entry.checkedIn++;
          }
        }

        const branches = (hotelsRes.results || []).map(h => {
          const hid = String(h.id);
          const slug = String(h.slug);
          const bookable = bookableByHotel.get(hid)?.size || 0;
          const busyToday = busyTodayMap.get(hid) || 0;
          const busyTomorrow = busyTomorrowMap.get(hid) || 0;
          const syncRow = syncByHotel.get(hid) || null;
          const bkCounts = bookingsByHotel.get(hid) || { active: 0, checkedIn: 0 };
          return {
            id: hid,
            slug,
            name: h.name,
            city: h.city,
            totalRooms: totalRoomsByHotel.get(hid) || Number(h.room_count || 0),
            bookableRooms: bookable,
            oooRooms: oooByHotel.get(hid) || 0,
            occupiedToday: busyToday,
            availableToday: Math.max(0, bookable - busyToday),
            occupiedTomorrow: busyTomorrow,
            availableTomorrow: Math.max(0, bookable - busyTomorrow),
            activeBookings: bkCounts.active,
            checkedInCount: bkCounts.checkedIn,
            futureModeActive: isFutureModeActiveForBranch(siteSettings, slug),
            bookingMode: resolveEffectiveBookingMode(siteSettings, slug),
            onlineBookingEnabled: isOnlineBookingEnabledForBranch(siteSettings, slug),
            sync: syncRow,
          };
        });

        const retryQueueSummary = { pending: 0, processing: 0, completed: 0, failed: 0 };
        for (const r of retryRes.results || []) {
          retryQueueSummary[String(r.status || 'pending')] = Number(r.cnt || 0);
        }
        const emailSummary24h = {};
        for (const r of emailRes.results || []) {
          emailSummary24h[String(r.status || 'unknown')] = Number(r.cnt || 0);
        }

        return adminJsonRes({
          ok: true,
          service: 'ilongostan-lodge-web',
          actor: { username: auth.actor, displayName: auth.displayName, role: auth.role, owner: Boolean(auth.owner), permissions: auth.permissions },
          businessDayInfo,
          bindings: {
            r2Bound: Boolean(env.MEDIA_BUCKET),
            archiveKvBound: Boolean(env.ARCHIVE_KV),
            queuesBound: Boolean(env.SYNC_QUEUE),
            emailServiceBound: Boolean(env.EMAIL_SENDER),
            firebaseGuestAuthConfigured: Boolean(env.FIREBASE_GUEST_PROJECT_ID),
            pmsBridgeConfigured: Boolean(env.WEBSITE_BRIDGE_SECRET && env.PMS_GATEWAY_URL),
            comKeyConfigured: Boolean(env.COM_ADMIN_KEY),
            guestEmailProviders: getConfiguredEmailProviders(env),
          },
          settings: siteSettings,
          branches,
          membersSummary: {
            threshold: siteSettings.bookingMode?.membershipThresholdDays || 7,
            qualifiedMembersCount: Number(membersSummary?.qualifiedMembersCount || 0),
            totalCompletedNights: Number(membersSummary?.totalCompletedNights || 0),
            totalCompletedStaysRows: Number(membersSummary?.totalCompletedStaysRows || 0),
          },
          totals: {
            totalBookingsStored: (bookingsRes.results || []).length,
            activeBookings,
            inHouseBookings,
            sameDayCheckIns,
            futureCheckIns,
            revenueActiveTzs,
            revenueInHouseTzs,
          },
          archiveSummary: {
            kvBound: Boolean(env.ARCHIVE_KV),
            todayEat: archiveStaging.todayEat,
            pendingTodayCount: archiveStaging.pendingTodayCount,
            pendingCounts: archiveStaging.counts,
            unsealedPastCount: archiveStaging.unsealedPastCount,
            totalSealedDays: archiveKvStats?.totalSealedDays || 0,
            totalArchivedRecords: archiveKvStats?.totalArchivedRecords || 0,
            storageBytes: archiveKvStats?.storageBytes || 0,
            capacityBytes: archiveKvStats?.capacityBytes || 1_073_741_824,
            usagePercent: archiveKvStats?.usagePercent || 0,
            warningLevel: archiveKvStats?.warningLevel || 'none',
            estimatedYearsRemaining: archiveKvStats?.estimatedYearsRemaining ?? null,
            lastSealedAt: archiveKvStats?.meta?.lastSealedAt || null,
          },
          retryQueueSummary,
          emailSummary24h,
          activeRateLimitBuckets: Number(rateRes?.cnt || 0),
          recentAuditLogs: auditRes.results || [],
          notifications: {
            liveBookingSignals,
            futureStateSig: `${siteSettings.futureMode?.enabled ? 'G1' : 'G0'}-${['dodoma', 'mbeya', 'dar'].map(b => (siteSettings.futureMode?.branches?.[b] ? '1' : '0')).join('')}-${siteSettings.bookingControls?.maintenanceMode ? 'M1' : 'M0'}-${siteSettings.bookingControls?.onlineBookingEnabled === false ? 'P1' : 'P0'}-BM:${siteSettings.bookingMode?.mode || 'free_for_all'}:${['dodoma', 'mbeya', 'dar'].map(b => siteSettings.bookingMode?.branches?.[b] || '_').join(',')}`,
            futureAlertCount: (siteSettings.bookingControls?.maintenanceMode ? 1 : 0) + (siteSettings.futureMode?.enabled ? 1 : 0) + ['dodoma', 'mbeya', 'dar'].filter(b => siteSettings.futureMode?.branches?.[b]).length,
            telemetryAlerts: branches
              .filter(b => Boolean(b.sync?.last_error) || /error|fail/i.test(String(b.sync?.last_status || '')))
              .map(b => ({ branch: b.slug, name: b.name, status: b.sync?.last_status || '', error: b.sync?.last_error || '' })),
            opsAlerts: {
              pendingRetryCount: retryQueueSummary.pending,
              failedRetryCount: retryQueueSummary.failed,
              failedEmails24h: Number(emailSummary24h.failed || 0),
              activeRateLimitBuckets: Number(rateRes?.cnt || 0),
            },
            archiveSignals: {
              pendingTodayCount: Number(archiveStaging.pendingTodayCount || 0),
              unsealedPastCount: Number(archiveStaging.unsealedPastCount || 0),
              totalSealedDays: Number(archiveKvStats?.totalSealedDays || 0),
              totalArchivedRecords: Number(archiveKvStats?.totalArchivedRecords || 0),
              lastSealedAt: archiveKvStats?.meta?.lastSealedAt || null,
              warningLevel: archiveKvStats?.warningLevel || 'none',
              stagedRefs: (stagedSignalRows.results || []).map(r => `${r.log_date}:${r.booking_ref}:${r.staged_at || ''}`),
            },
            accountSignals: {
              latestAuditId: Number((auditRes.results || [])[0]?.id || 0),
              recentAuditIds: (auditRes.results || []).map(r => Number(r.id || 0)).filter(Boolean),
              totalAuditCount: Number(auditTotalRes?.cnt || 0),
              tokenVersion: Number(siteSettings.adminMeta?.tokenVersion || 1),
            },
          },
        });
      }

      if (path === '/api/admin/settings/future' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_future_mode', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed;
        try {
          parsed = await readJsonBody(request, 8192);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const cur = await readSiteSettings(env.DB, { fresh: true });
        const b = parsed.json || {};
        const nextFuture = {
          enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.futureMode.enabled,
          branches: {
            dodoma: typeof b.branches?.dodoma === 'boolean' ? b.branches.dodoma : cur.futureMode.branches.dodoma,
            mbeya: typeof b.branches?.mbeya === 'boolean' ? b.branches.mbeya : cur.futureMode.branches.mbeya,
            dar: typeof b.branches?.dar === 'boolean' ? b.branches.dar : cur.futureMode.branches.dar,
          },
          notice: typeof b.notice === 'string' && b.notice.trim() ? clip(b.notice, 260) : cur.futureMode.notice,
        };
        const updated = await writeSiteSetting(env.DB, 'future_mode', nextFuture, auth.actor);
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'update_future_mode',
          target: updated.futureMode.enabled ? 'GLOBAL_ON' : 'PER_BRANCH',
          detail: updated.futureMode,
          ip: clientIp(request),
        });
        return adminJsonRes({ ok: true, futureMode: updated.futureMode, settings: updated });
      }

      if (path === '/api/admin/settings/booking-mode' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_future_mode', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed;
        try {
          parsed = await readJsonBody(request, 8192);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const cur = await readSiteSettings(env.DB, { fresh: true });
        const b = parsed.json || {};
        if (b.mode !== undefined && !BOOKING_MODES.includes(String(b.mode || '').trim().toLowerCase())) {
          return adminJsonRes({
            code: 'INVALID_BOOKING_MODE',
            error: 'Booking mode must be free_for_all, members, or paid.',
          }, 400);
        }
        const nextBookingMode = normalizeBookingModeSettings({
          mode: b.mode !== undefined ? b.mode : cur.bookingMode.mode,
          branches: {
            dodoma: b.branches && Object.prototype.hasOwnProperty.call(b.branches, 'dodoma') ? b.branches.dodoma : cur.bookingMode.branches.dodoma,
            mbeya: b.branches && Object.prototype.hasOwnProperty.call(b.branches, 'mbeya') ? b.branches.mbeya : cur.bookingMode.branches.mbeya,
            dar: b.branches && Object.prototype.hasOwnProperty.call(b.branches, 'dar') ? b.branches.dar : cur.bookingMode.branches.dar,
          },
          membershipThresholdDays: cur.bookingMode.membershipThresholdDays || 7,
          paymentGatewayEnabled: typeof b.paymentGatewayEnabled === 'boolean'
            ? b.paymentGatewayEnabled
            : cur.bookingMode.paymentGatewayEnabled,
        });
        const updated = await writeSiteSetting(env.DB, 'booking_mode', nextBookingMode, auth.actor);
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'update_booking_mode',
          target: updated.bookingMode.mode.toUpperCase(),
          detail: updated.bookingMode,
          ip: clientIp(request),
        });
        return adminJsonRes({ ok: true, bookingMode: updated.bookingMode, settings: updated });
      }

      if (path === '/api/admin/members' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_bookings', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const siteSettings = await readSiteSettings(env.DB);
        const summary = await getAdminMembersSummary(env.DB, siteSettings.bookingMode?.membershipThresholdDays || 7);
        return adminJsonRes({ ok: true, ...summary });
      }

      if (path === '/api/admin/settings/controls' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_maintenance', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const cur = await readSiteSettings(env.DB, { fresh: true });
        const b = parsed.json || {};
        if (b.securityPolicy && auth.role !== 'super_admin' && !auth.permissions.includes('manage_permissions')) {
          return adminJsonRes({ code: 'COM_FORBIDDEN', error: "Permission 'manage_permissions' is required to change security limits." }, 403);
        }
        const nextControls = {
          maintenanceMode: typeof b.maintenanceMode === 'boolean' ? b.maintenanceMode : cur.bookingControls.maintenanceMode,
          maintenanceMessage: typeof b.maintenanceMessage === 'string' && b.maintenanceMessage.trim()
            ? clip(b.maintenanceMessage, 420)
            : cur.bookingControls.maintenanceMessage,
          onlineBookingEnabled: typeof b.onlineBookingEnabled === 'boolean' ? b.onlineBookingEnabled : cur.bookingControls.onlineBookingEnabled,
          branchBookingEnabled: {
            dodoma: typeof b.branchBookingEnabled?.dodoma === 'boolean' ? b.branchBookingEnabled.dodoma : cur.bookingControls.branchBookingEnabled.dodoma,
            mbeya: typeof b.branchBookingEnabled?.mbeya === 'boolean' ? b.branchBookingEnabled.mbeya : cur.bookingControls.branchBookingEnabled.mbeya,
            dar: typeof b.branchBookingEnabled?.dar === 'boolean' ? b.branchBookingEnabled.dar : cur.bookingControls.branchBookingEnabled.dar,
          },
          guestPortalEnabled: typeof b.guestPortalEnabled === 'boolean' ? b.guestPortalEnabled : cur.bookingControls.guestPortalEnabled,
          expressPreCheckinEnabled: typeof b.expressPreCheckinEnabled === 'boolean' ? b.expressPreCheckinEnabled : cur.bookingControls.expressPreCheckinEnabled,
          emailDispatchEnabled: typeof b.emailDispatchEnabled === 'boolean' ? b.emailDispatchEnabled : cur.bookingControls.emailDispatchEnabled,
        };
        let updated = await writeSiteSetting(env.DB, 'booking_controls', nextControls, auth.actor);
        if (b.securityPolicy && typeof b.securityPolicy === 'object') {
          const nextSec = {
            bookingRateLimitPerMin: Math.max(3, Math.min(200, Math.round(Number(b.securityPolicy.bookingRateLimitPerMin ?? cur.securityPolicy.bookingRateLimitPerMin) || 15))),
            lookupRateLimitPerMin: Math.max(5, Math.min(300, Math.round(Number(b.securityPolicy.lookupRateLimitPerMin ?? cur.securityPolicy.lookupRateLimitPerMin) || 25))),
            adminLoginRateLimitPerMin: Math.max(3, Math.min(100, Math.round(Number(b.securityPolicy.adminLoginRateLimitPerMin ?? cur.securityPolicy.adminLoginRateLimitPerMin) || 12))),
          };
          updated = await writeSiteSetting(env.DB, 'security_policy', nextSec, auth.actor);
        }
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'update_site_controls',
          target: nextControls.maintenanceMode ? 'MAINTENANCE_ON' : 'SITE_CONTROLS',
          detail: { bookingControls: updated.bookingControls, securityPolicy: updated.securityPolicy },
          ip: clientIp(request),
        });
        return adminJsonRes({ ok: true, settings: updated });
      }

      if (path === '/api/admin/bookings' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_bookings', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);

        const branchFilter = canonBranchSlug(url.searchParams.get('branch') || '');
        const statusFilter = clip(url.searchParams.get('status') || 'active', 30).toLowerCase();
        const q = clip(url.searchParams.get('q') || '', 80).toLowerCase();
        const limit = Math.max(10, Math.min(200, Number(url.searchParams.get('limit') || 120) || 120));

        const rows = await withD1Retry(() =>
          env.DB.prepare(
            `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
                    h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
                    h.unpaid_hold_until AS hotel_unpaid_hold_until, h.check_out_time AS hotel_check_out_time,
                    rt.name AS room_type_name, r.floor AS room_floor
             FROM bookings b
             JOIN hotels h ON h.id = b.hotel_id
             LEFT JOIN room_types rt ON rt.id = b.room_type_id
             LEFT JOIN rooms r ON r.id = b.room_id
             ORDER BY b.created_at DESC LIMIT ?`
          ).bind(limit).all()
        );
        const nowMs = nowFn();
        let liveBase = (rows.results || [])
          .map(r => formatBookingRecord(r, nowMs))
          .filter(b => b.lifecycle?.phase === 'upcoming' || b.lifecycle?.phase === 'in_house');
        if (branchFilter && branchFilter !== 'all') {
          liveBase = liveBase.filter(b => b.hotelSlug === branchFilter || b.hotelId === branchFilter);
        }

        const upcomingList = liveBase.filter(b => b.lifecycle?.phase === 'upcoming');
        const inHouseList = liveBase.filter(b => b.lifecycle?.phase === 'in_house');

        let list;
        if (statusFilter === 'active' || statusFilter === 'upcoming' || statusFilter === 'confirmed') {
          list = upcomingList;
        } else if (statusFilter === 'in_house' || statusFilter === 'checked_in') {
          list = inHouseList;
        } else if (statusFilter === 'live' || statusFilter === 'all' || !statusFilter) {
          list = liveBase;
        } else {
          list = [];
        }

        if (q) {
          list = list.filter(b =>
            [b.bookingRef, b.guestName, b.guestPhone, b.guestEmail, b.roomName, b.hotelName]
              .some(v => String(v || '').toLowerCase().includes(q))
          );
        }
        return adminJsonRes({
          ok: true,
          count: list.length,
          activeCount: upcomingList.length,
          inHouseCount: inHouseList.length,
          liveTotal: liveBase.length,
          bookings: list,
        });
      }

      if (path === '/api/admin/technical' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_telemetry', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);

        const [syncRes, retryRes, emailRes, rateRes, auditRes, hotelsCnt, roomTypesCnt, roomsCnt, calCnt, bookingsCnt, relayCnt, archiveBufCnt, archiveKvStats] =
          await withD1Retry(() => Promise.all([
            env.DB.prepare('SELECT * FROM sync_state ORDER BY hotel_id ASC').all(),
            env.DB.prepare('SELECT * FROM sync_retry_queue ORDER BY created_at DESC LIMIT 50').all(),
            env.DB.prepare('SELECT id, direction, recipient, subject, booking_ref, provider, status, detail, created_at FROM email_alerts_log ORDER BY created_at DESC LIMIT 50').all(),
            env.DB.prepare('SELECT key, window_start, count FROM rate_limits ORDER BY count DESC, window_start DESC LIMIT 40').all(),
            env.DB.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 40').all().catch(() => ({ results: [] })),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM hotels').first(),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM room_types').first(),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM rooms').first(),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM availability_calendar').first(),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM bookings').first(),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM guest_history_relay').first().catch(() => ({ cnt: 0 })),
            env.DB.prepare('SELECT COUNT(*) AS cnt FROM archive_day_buffer').first().catch(() => ({ cnt: 0 })),
            env.ARCHIVE_KV ? listArchiveLogs(env.ARCHIVE_KV).catch(() => null) : Promise.resolve(null),
          ]));
        return adminJsonRes({
          ok: true,
          syncState: syncRes.results || [],
          retryQueue: retryRes.results || [],
          emailLogs: emailRes.results || [],
          rateLimits: rateRes.results || [],
          auditLogs: auditRes.results || [],
          tableCounts: {
            hotels: Number(hotelsCnt?.cnt || 0),
            roomTypes: Number(roomTypesCnt?.cnt || 0),
            rooms: Number(roomsCnt?.cnt || 0),
            availabilityCalendar: Number(calCnt?.cnt || 0),
            bookings: Number(bookingsCnt?.cnt || 0),
            guestHistoryRelay: Number(relayCnt?.cnt || 0),
            archiveDayBuffer: Number(archiveBufCnt?.cnt || 0),
          },
          archiveSummary: archiveKvStats
            ? {
                kvBound: true,
                totalSealedDays: archiveKvStats.totalSealedDays,
                totalArchivedRecords: archiveKvStats.totalArchivedRecords,
                storageBytes: archiveKvStats.storageBytes,
                capacityBytes: archiveKvStats.capacityBytes,
                usagePercent: archiveKvStats.usagePercent,
              }
            : { kvBound: Boolean(env.ARCHIVE_KV) },
          guestEmailProviders: getConfiguredEmailProviders(env),
        });
      }

      if (path === '/api/admin/ops/sync' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'force_sync', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const synced = await syncAllHotelsFromPms(env, rawFetch, { force: true, publicOrigin: getSafePublicOrigin(url, env), nowMs: nowFn() });
        await recordAdminAudit(env.DB, { actor: auth.actor, role: auth.role, action: 'ops_force_sync', target: 'all_branches', detail: synced, ip: clientIp(request) });
        return adminJsonRes({ ok: true, synced });
      }

      if (path === '/api/admin/ops/retry-drain' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_queues', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed = { json: {} };
        try { parsed = await readJsonBody(request, 8192); } catch {}
        const mode = String(parsed.json?.mode || 'drain');
        const drained = await drainRetryQueue(env, rawFetch);
        let purgedFailed = 0;
        if (mode === 'purge_failed') {
          const delRes = await env.DB.prepare("DELETE FROM sync_retry_queue WHERE status = 'failed'").run();
          purgedFailed = Number(delRes?.meta?.changes || 0);
        }
        await recordAdminAudit(env.DB, { actor: auth.actor, role: auth.role, action: 'ops_retry_queue', target: mode, detail: { drained, purgedFailed }, ip: clientIp(request) });
        return adminJsonRes({ ok: true, drained, purgedFailed });
      }

      if (path === '/api/admin/ops/prune' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_queues', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const pruned = await pruneUnusedServerData(env.DB, nowFn());
        await recordAdminAudit(env.DB, { actor: auth.actor, role: auth.role, action: 'ops_prune_db', target: 'cleanup', detail: pruned, ip: clientIp(request) });
        return adminJsonRes({ ok: true, pruned });
      }

      if (path === '/api/admin/ops/clear-ratelimits' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const delRes = await env.DB.prepare('DELETE FROM rate_limits').run();
        const cleared = Number(delRes?.meta?.changes || 0);
        await recordAdminAudit(env.DB, { actor: auth.actor, role: auth.role, action: 'ops_clear_ratelimits', target: 'rate_limits', detail: { cleared }, ip: clientIp(request) });
        return adminJsonRes({ ok: true, cleared });
      }

      if (path === '/api/admin/permissions' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_telemetry', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const rows = await env.DB.prepare(
          'SELECT id, username, display_name, role, permissions_json, is_active, last_login_at, created_at, updated_at FROM admin_roles ORDER BY created_at DESC'
        ).all().catch(() => ({ results: [] }));
        const users = (rows.results || []).map(r => ({
          id: r.id,
          username: r.username,
          displayName: r.display_name,
          role: r.role,
          permissions: safeJsonParse(r.permissions_json, []),
          isActive: Boolean(r.is_active),
          lastLoginAt: r.last_login_at || null,
          createdAt: r.created_at,
        }));
        const siteSettings = await readSiteSettings(env.DB);
        return adminJsonRes({
          ok: true,
          users,
          rolePresets: ROLE_PRESETS,
          allPermissions: ALL_COM_PERMISSIONS,
          securityPolicy: siteSettings.securityPolicy,
          tokenVersion: siteSettings.adminMeta.tokenVersion,
        });
      }

      if (path === '/api/admin/permissions/user' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const b = parsed.json || {};
        const username = clip(b.username || '', 32).toLowerCase().replace(/[^a-z0-9_.-]/g, '');
        const displayName = clip(b.displayName || username, 60);
        const role = Object.prototype.hasOwnProperty.call(ROLE_PRESETS, String(b.role || '')) ? String(b.role) : 'operations';
        const permissions = Array.isArray(b.permissions)
          ? b.permissions.filter(p => ALL_COM_PERMISSIONS.includes(p))
          : ROLE_PRESETS[role];
        const passcode = String(b.passcode || '');
        const isActive = b.isActive !== false ? 1 : 0;

        if (!username || username.length < 3 || username === 'master' || username === 'leonard') {
          return adminJsonRes({ code: 'INVALID_USERNAME', error: 'Username must be 3-32 alphanumeric characters (cannot be leonard or master).' }, 400);
        }
        const existing = await env.DB.prepare('SELECT id, pin_hash FROM admin_roles WHERE username = ? LIMIT 1').bind(username).first();
        const nowIso = new Date().toISOString();
        if (existing) {
          const pinHash = passcode ? hashAdminPasscode(passcode) : existing.pin_hash;
          await env.DB.prepare(
            'UPDATE admin_roles SET display_name = ?, role = ?, permissions_json = ?, pin_hash = ?, is_active = ?, updated_at = ? WHERE id = ?'
          ).bind(displayName, role, JSON.stringify(permissions), pinHash, isActive, nowIso, existing.id).run();
        } else {
          if (!passcode || passcode.length < 4) {
            return adminJsonRes({ code: 'WEAK_PASSCODE', error: 'Initial passcode must be at least 4 characters.' }, 400);
          }
          const id = `adm_${crypto.randomBytes(6).toString('hex')}`;
          const pinHash = hashAdminPasscode(passcode);
          await env.DB.prepare(
            `INSERT INTO admin_roles(id, username, display_name, role, permissions_json, pin_hash, is_active, created_at, updated_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(id, username, displayName, role, JSON.stringify(permissions), pinHash, isActive, nowIso, nowIso).run();
        }
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: existing ? 'permissions_update_user' : 'permissions_create_user',
          target: username,
          detail: { role, permissions, isActive: Boolean(isActive) },
          ip: clientIp(request),
        });
        return adminJsonRes({ ok: true, username, role, permissions, isActive: Boolean(isActive) });
      }

      if (path === '/api/admin/permissions/user' && method === 'DELETE') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed = { json: {} };
        try { parsed = await readJsonBody(request, 8192); } catch {}
        const username = clip(parsed.json?.username || url.searchParams.get('username') || '', 40).toLowerCase();
        if (!username || username === 'master' || username === 'leonard') {
          return adminJsonRes({ code: 'INVALID_USERNAME', error: 'Provide a valid operator username to delete.' }, 400);
        }
        const delRes = await env.DB.prepare('DELETE FROM admin_roles WHERE username = ?').bind(username).run();
        await recordAdminAudit(env.DB, { actor: auth.actor, role: auth.role, action: 'permissions_delete_user', target: username, ip: clientIp(request) });
        return adminJsonRes({ ok: true, deleted: Number(delRes?.meta?.changes || 0) > 0, username });
      }

      if (path === '/api/admin/audit-logs' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_telemetry', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const rows = await env.DB.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 100').all().catch(() => ({ results: [] }));
        return adminJsonRes({ ok: true, logs: rows.results || [] });
      }

      if ((path === '/api/admin/audit-logs/clear' && method === 'POST') || (path === '/api/admin/audit-logs' && method === 'DELETE')) {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const delRes = await withD1Retry(() => env.DB.prepare('DELETE FROM admin_audit_logs').run());
        return adminJsonRes({
          ok: true,
          cleared: Number(delRes?.meta?.changes || 0),
          remaining: 0,
        });
      }

      const collectMasterResetSnapshot = async (db, kv, curNowMs = Date.now()) => {
        const tableRows = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().catch(() => ({ results: [] }));
        const existingTables = new Set((tableRows.results || []).map(r => String(r.name)));
        const countTable = async (tableName, whereSql = '') => {
          if (!existingTables.has(tableName)) return 0;
          const res = await db
            .prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}${whereSql ? ` WHERE ${whereSql}` : ''}`)
            .first()
            .catch(() => ({ cnt: 0 }));
          return Number(res?.cnt || 0);
        };
        const [
          bookings,
          calendarLocks,
          guestAccounts,
          emailLogs,
          retryJobs,
          rateLimits,
          bridgeNonces,
          guestEmails,
          checkoutEmails,
          historyRelay,
          auditLogs,
          pendingRows,
          hotels,
          roomTypes,
          rooms,
          activeRooms,
          bookableRooms,
          oooRooms,
          syncStates,
          adminOperators,
          settingsNow,
          kvStats,
        ] = await Promise.all([
          countTable('bookings'),
          countTable('availability_calendar'),
          countTable('guest_accounts'),
          countTable('email_alerts_log'),
          countTable('sync_retry_queue'),
          countTable('rate_limits'),
          countTable('bridge_nonces'),
          countTable('booking_guest_emails'),
          countTable('booking_checkout_emails'),
          countTable('guest_history_relay'),
          countTable('admin_audit_logs'),
          countTable('archive_day_buffer'),
          countTable('hotels'),
          countTable('room_types'),
          countTable('rooms'),
          countTable('rooms', "hotel_id IN ('lodge1','lodge2','lodge3') AND is_active = 1"),
          countTable('rooms', "hotel_id IN ('lodge1','lodge2','lodge3') AND is_active = 1 AND is_ooo = 0"),
          countTable('rooms', "hotel_id IN ('lodge1','lodge2','lodge3') AND is_active = 1 AND is_ooo = 1"),
          countTable('sync_state'),
          countTable('admin_roles'),
          readSiteSettings(db, { fresh: true }).catch(() => structuredClone(DEFAULT_SITE_SETTINGS)),
          kv ? listArchiveLogs(kv, curNowMs).catch(() => null) : Promise.resolve(null),
        ]);
        const totalLiveRows =
          bookings +
          calendarLocks +
          guestAccounts +
          emailLogs +
          retryJobs +
          rateLimits +
          bridgeNonces +
          guestEmails +
          checkoutEmails +
          historyRelay +
          auditLogs;
        return {
          existingTables: Array.from(existingTables),
          live: {
            bookings,
            calendarLocks,
            guestAccounts,
            emailLogs,
            retryJobs,
            rateLimits,
            bridgeNonces,
            guestEmails,
            checkoutEmails,
            historyRelay,
            auditLogs,
            totalLiveRows,
          },
          staging: {
            pendingRows,
          },
          kv: {
            kvBound: Boolean(kv),
            totalSealedDays: Number(kvStats?.totalSealedDays || 0),
            totalArchivedRecords: Number(kvStats?.totalArchivedRecords || 0),
            storageBytes: Number(kvStats?.storageBytes || 0),
            usagePercent: Number(kvStats?.usagePercent || 0),
          },
          catalog: {
            hotels,
            roomTypes,
            rooms,
            activeRooms,
            bookableRooms,
            oooRooms,
            syncStates,
            adminOperators,
          },
          settings: {
            futureModeActive: Boolean(settingsNow?.futureMode?.enabled),
            maintenanceMode: Boolean(settingsNow?.bookingControls?.maintenanceMode),
            onlineBookingEnabled: settingsNow?.bookingControls?.onlineBookingEnabled !== false,
            tokenVersion: Number(settingsNow?.adminMeta?.tokenVersion || 1),
          },
        };
      };

      if (path === '/api/admin/ops/master-reset/preview' && method === 'GET') {
        const curNowMs = nowFn();
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, curNowMs);
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        if (!auth.owner && auth.role !== 'super_admin') {
          return adminJsonRes({ code: 'COM_OWNER_REQUIRED', error: 'Only the Master Owner (@leonard) may inspect Master Reset.' }, 403);
        }
        const snapshot = await collectMasterResetSnapshot(env.DB, env.ARCHIVE_KV, curNowMs);
        return adminJsonRes({ ok: true, actor: auth.actor, snapshot });
      }

      if (path === '/api/admin/ops/master-reset' && method === 'POST') {
        const curNowMs = nowFn();
        const auth = await requireComAdmin(request, env, env.DB, 'manage_permissions', null, curNowMs);
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        if (!auth.owner && auth.role !== 'super_admin') {
          return adminJsonRes({ code: 'COM_OWNER_REQUIRED', error: 'Only the Master Owner (@leonard) may execute Master Reset.' }, 403);
        }
        let parsed;
        try {
          parsed = await readJsonBody(request, 8192);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const mode = String(parsed.json?.mode || '').trim().toLowerCase();
        if (mode !== 'partial' && mode !== 'full') {
          return adminJsonRes({ code: 'INVALID_RESET_MODE', error: 'Reset mode must be "partial" or "full".' }, 400);
        }
        const requiredPhrase = mode === 'full' ? 'MASTER RESET ALL' : 'RESET LIVE STATE';
        const confirm = String(parsed.json?.confirm || '').trim();
        if (confirm !== requiredPhrase) {
          return adminJsonRes({
            code: 'CONFIRMATION_REQUIRED',
            error: `Type "${requiredPhrase}" exactly to execute ${mode.toUpperCase()} Master Reset.`,
            requiredPhrase,
          }, 400);
        }

        const before = await collectMasterResetSnapshot(env.DB, env.ARCHIVE_KV, curNowMs);
        const existingSet = new Set(before.existingTables || []);
        const nowIso = new Date(curNowMs).toISOString();
        const actorTag = clip(auth.actor || 'master', 80);

        // Child / dependent tables deleted first for FK hygiene, preserving catalog & auth tables.
        const liveTablesToClear = [
          'availability_calendar',
          'booking_guest_emails',
          'booking_amendment_emails',
          'booking_checkout_emails',
          'guest_history_relay',
          'bookings',
          'guest_accounts',
          'email_alerts_log',
          'sync_retry_queue',
          'rate_limits',
          'bridge_nonces',
          'admin_audit_logs',
          ...(mode === 'full' ? ['archive_day_buffer', 'guest_completed_stays'] : []),
        ];

        const stmts = [];
        for (const tbl of liveTablesToClear) {
          if (existingSet.has(tbl)) {
            stmts.push(env.DB.prepare(`DELETE FROM ${tbl}`));
          }
        }
        if (existingSet.has('rooms')) {
          stmts.push(
            env.DB.prepare("UPDATE rooms SET is_active = 1, is_ooo = 0 WHERE hotel_id IN ('lodge1','lodge2','lodge3')")
          );
        }
        if (existingSet.has('sync_state')) {
          stmts.push(
            env.DB.prepare("UPDATE sync_state SET pms_epoch = 0, pms_seq = 0, business_day = NULL, last_synced_at = ?, last_status = 'seeded', last_error = NULL")
              .bind(nowIso)
          );
        }
        if (existingSet.has('site_settings')) {
          const settingsResetPairs = [
            ['future_mode', JSON.stringify(DEFAULT_SITE_SETTINGS.futureMode)],
            ['booking_mode', JSON.stringify(DEFAULT_SITE_SETTINGS.bookingMode)],
            ['booking_controls', JSON.stringify(DEFAULT_SITE_SETTINGS.bookingControls)],
            ['security_policy', JSON.stringify(DEFAULT_SITE_SETTINGS.securityPolicy)],
          ];
          for (const [k, v] of settingsResetPairs) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO site_settings(key, value_json, updated_by, updated_at)
                 VALUES(?, ?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET
                   value_json = excluded.value_json,
                   updated_by = excluded.updated_by,
                   updated_at = excluded.updated_at`
              ).bind(k, v, actorTag, nowIso)
            );
          }
        }

        await withD1Retry(async () => {
          if (typeof env.DB.batch === 'function') {
            await env.DB.batch(stmts);
          } else {
            for (const stmt of stmts) await stmt.run();
          }
        });
        invalidateSiteSettingsCache(env.DB);
        const postSettings = await readSiteSettings(env.DB, { fresh: true });

        let kvPurge = { ok: true, skipped: true, deletedKeys: 0, remainingKeys: 0 };
        if (mode === 'full') {
          if (env.ARCHIVE_KV) {
            kvPurge = await purgeEntireArchiveVault(env.ARCHIVE_KV);
          } else {
            kvPurge = { ok: true, unbound: true, deletedKeys: 0, remainingKeys: 0 };
          }
        }

        let fkRows = [];
        try {
          const fkCheck = await env.DB.prepare('PRAGMA foreign_key_check').all();
          fkRows = fkCheck?.results || [];
        } catch {}

        const after = await collectMasterResetSnapshot(env.DB, env.ARCHIVE_KV, curNowMs);
        const foreignKeyViolations = fkRows.length;
        const catalogHealthy =
          after.catalog.hotels >= 1 &&
          after.catalog.hotels === before.catalog.hotels &&
          after.catalog.roomTypes >= 1 &&
          after.catalog.roomTypes === before.catalog.roomTypes &&
          after.catalog.rooms >= 1 &&
          after.catalog.rooms === before.catalog.rooms &&
          after.catalog.activeRooms === after.catalog.rooms &&
          after.catalog.oooRooms === 0;
        const liveClean = after.live.totalLiveRows === 0;
        const vaultVerified =
          mode === 'full'
            ? after.staging.pendingRows === 0 &&
              after.kv.totalSealedDays === 0 &&
              after.kv.totalArchivedRecords === 0 &&
              after.kv.storageBytes === 0 &&
              Number(kvPurge.remainingKeys || 0) === 0
            : after.staging.pendingRows === before.staging.pendingRows &&
              after.kv.totalSealedDays === before.kv.totalSealedDays &&
              after.kv.totalArchivedRecords === before.kv.totalArchivedRecords;
        const settingsRestored =
          !postSettings.futureMode.enabled &&
          postSettings.bookingMode?.mode === 'free_for_all' &&
          !postSettings.bookingControls.maintenanceMode &&
          postSettings.bookingControls.onlineBookingEnabled &&
          Number(postSettings.adminMeta?.tokenVersion || 1) === Number(before.settings.tokenVersion || 1);
        const integrityOk =
          foreignKeyViolations === 0 &&
          catalogHealthy &&
          liveClean &&
          vaultVerified &&
          settingsRestored;

        return adminJsonRes({
          ok: integrityOk,
          mode,
          status: integrityOk ? 'healed_clean' : 'integrity_warning',
          integrityOk,
          foreignKeyViolations,
          catalogHealthy,
          liveClean,
          vaultVerified,
          settingsRestored,
          tokenVersionPreserved: Number(postSettings.adminMeta?.tokenVersion || 1),
          before,
          after,
          kvPurge,
          completedAt: nowIso,
        }, integrityOk ? 200 : 500);
      }

      if (path === '/api/admin/archive/overview' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const curNowMs = nowFn();
        const [staging, kvStats] = await Promise.all([
          getArchiveStagingSummary(env.DB, curNowMs, { includeRecords: false }),
          listArchiveLogs(env.ARCHIVE_KV),
        ]);
        return adminJsonRes({ ok: true, staging, ...kvStats });
      }

      if (path === '/api/admin/archive/staging' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const staging = await getArchiveStagingSummary(env.DB, nowFn(), { includeRecords: true });
        return adminJsonRes({ ok: true, ...staging });
      }

      if (path === '/api/admin/archive/search' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const res = await searchArchiveLogs(env.ARCHIVE_KV, env.DB, {
          from: clip(url.searchParams.get('from') || '', 20),
          to: clip(url.searchParams.get('to') || '', 20),
          type: clip(url.searchParams.get('type') || 'all', 20).toLowerCase(),
          branch: canonBranchSlug(url.searchParams.get('branch') || 'all'),
          q: clip(url.searchParams.get('q') || '', 80),
          includeStaging: url.searchParams.get('includeStaging') !== '0',
          limit: Number(url.searchParams.get('limit') || 100),
          nowMs: nowFn(),
        });
        return adminJsonRes(res);
      }

      if (path === '/api/admin/archive/export' && method === 'GET') {
        const auth = await requireComAdmin(request, env, env.DB, 'view_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const from = clip(url.searchParams.get('from') || '', 20);
        const to = clip(url.searchParams.get('to') || '', 20);
        const encrypt = url.searchParams.get('encrypt') === '1' || url.searchParams.get('encrypt') === 'true';
        const download = url.searchParams.get('download') === '1';
        const encryptSecret = encrypt
          ? (auth.authMode === 'bridge_hmac'
              ? String(env?.WEBSITE_BRIDGE_SECRET || env?.COM_ADMIN_KEY || '')
              : String(env?.COM_ADMIN_KEY || env?.WEBSITE_BRIDGE_SECRET || ''))
          : '';
        const res = await exportArchiveBundle(env.ARCHIVE_KV, { from, to, encryptSecret });
        if (!res.ok) return adminJsonRes({ code: res.code, error: res.error }, res.status || 503);
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'archive_export',
          target: encrypt ? 'encrypted_bundle' : 'json_bundle',
          detail: { from, to, daysCount: res.bundle?.daysCount, totalRecords: res.bundle?.totalRecords },
          ip: clientIp(request),
        });
        const stamp = todayEatIso(nowFn());
        const filename = `ilongostan-archive-vault-${stamp}${encrypt ? '.ilovault.json' : '.json'}`;
        return adminJsonRes(res, 200, download ? { 'Content-Disposition': `attachment; filename="${filename}"` } : {});
      }

      if (path === '/api/admin/archive/seal' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed = { json: {} };
        try {
          const cl = request.headers.get('Content-Length');
          if (cl !== '0') parsed = await readJsonBody(request, 8192);
        } catch {}
        const curNowMs = nowFn();
        const pruned = await pruneUnusedServerData(env.DB, curNowMs);
        const sealed = await sealDailyArchiveLogs(env, curNowMs, {
          trigger: 'manual_com',
          includeToday: parsed.json?.includeToday !== false,
          forceEmptyToday: Boolean(parsed.json?.forceEmptyToday),
          targetDate: clip(parsed.json?.date || '', 20),
        });
        if (!sealed.ok && sealed.reason === 'ARCHIVE_KV_UNBOUND') {
          return adminJsonRes({ code: 'ARCHIVE_KV_UNBOUND', error: 'Archive KV namespace is not bound.' }, 503);
        }
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'archive_seal',
          target: parsed.json?.date || todayEatIso(curNowMs),
          detail: { sealedDays: sealed.sealedDays?.length || 0, prunedBookings: pruned.prunedBookings },
          ip: clientIp(request),
        });
        return adminJsonRes({ ok: true, pruned, ...sealed });
      }

      if (path === '/api/admin/archive/wipe' && method === 'POST') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return adminJsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const b = parsed.json || {};
        if (String(b.confirm || '').trim() !== 'WIPE ARCHIVE') {
          return adminJsonRes({
            code: 'CONFIRM_REQUIRED',
            error: 'Confirmation phrase "WIPE ARCHIVE" is required after verifying your local/GitHub backup.',
          }, 400);
        }
        const wipeRes = await wipeArchiveVault(env.ARCHIVE_KV, {
          upToDate: clip(b.upToDate || '', 20),
          dates: Array.isArray(b.dates) ? b.dates.map(d => clip(d, 20)).filter(Boolean) : null,
          expectedBundleSha256: clip(b.expectedBundleSha256 || '', 128),
        });
        if (!wipeRes.ok) {
          return adminJsonRes({ code: wipeRes.code, error: wipeRes.error, currentBundleSha256: wipeRes.currentBundleSha256 }, wipeRes.status || 400);
        }
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'archive_wipe',
          target: b.upToDate || 'ALL',
          detail: { deletedDaysCount: wipeRes.deletedDaysCount },
          ip: clientIp(request),
        });
        return adminJsonRes(wipeRes);
      }

      const archRecordMatch = path.match(/^\/api\/admin\/archive\/logs\/([^/]+)\/record\/([^/]+)$/);
      if (archRecordMatch && method === 'DELETE') {
        const auth = await requireComAdmin(request, env, env.DB, 'manage_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const logDate = decodeURIComponent(archRecordMatch[1]);
        const bookingRef = decodeURIComponent(archRecordMatch[2]).toUpperCase();
        const res = await deleteArchiveRecord(env.ARCHIVE_KV, logDate, bookingRef);
        if (!res.ok) return adminJsonRes({ code: res.code, error: res.error }, res.status || 400);
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'archive_delete_record',
          target: `${logDate}/${bookingRef}`,
          detail: { remainingRecords: res.remainingRecords },
          ip: clientIp(request),
        });
        return adminJsonRes(res);
      }

      const archDayMatch = !archRecordMatch ? path.match(/^\/api\/admin\/archive\/logs\/([^/]+)$/) : null;
      if (archDayMatch && (method === 'GET' || method === 'DELETE')) {
        const logDate = decodeURIComponent(archDayMatch[1]);
        if (method === 'GET') {
          const auth = await requireComAdmin(request, env, env.DB, 'view_archive', null, nowFn());
          if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
          const res = await getArchiveDayLog(env.ARCHIVE_KV, logDate, {
            type: clip(url.searchParams.get('type') || 'all', 20).toLowerCase(),
            branch: canonBranchSlug(url.searchParams.get('branch') || 'all'),
            q: clip(url.searchParams.get('q') || '', 80),
          });
          if (!res.ok) return adminJsonRes({ code: res.code, error: res.error }, res.status || 400);
          return adminJsonRes(res);
        }
        const auth = await requireComAdmin(request, env, env.DB, 'manage_archive', null, nowFn());
        if (!auth.ok) return adminJsonRes({ code: auth.code, error: auth.error }, auth.status);
        const includeStaging = url.searchParams.get('includeStaging') === '1';
        const res = await deleteArchiveDayLog(env.ARCHIVE_KV, env.DB, logDate, { includeStaging });
        if (!res.ok) return adminJsonRes({ code: res.code, error: res.error }, res.status || 400);
        await recordAdminAudit(env.DB, {
          actor: auth.actor,
          role: auth.role,
          action: 'archive_delete_day',
          target: logDate,
          detail: { clearedStaging: res.clearedStaging },
          ip: clientIp(request),
        });
        return adminJsonRes(res);
      }

      if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        const assetRes = await env.ASSETS.fetch(request);
        if (
          assetRes.status === 404 &&
          (method === 'GET' || method === 'HEAD') &&
          !path.startsWith('/api/') &&
          !path.startsWith('/assets/') &&
          !path.startsWith('/media/') &&
          !path.startsWith('/webhooks/')
        ) {
          const notFoundUrl = new URL('/404.html', url.origin);
          const nfRes = await env.ASSETS.fetch(new Request(notFoundUrl.toString(), { method })).catch(() => null);
          if (nfRes && nfRes.ok) {
            const nfHeaders = new Headers(nfRes.headers);
            nfHeaders.set('X-Robots-Tag', 'noindex, follow');
            return withSecurityHeaders(
              new Response(method === 'HEAD' ? null : nfRes.body, { status: 404, headers: nfHeaders }),
              { isHtml: true, isHttps, isPrivateHtml: true }
            );
          }
        }
        if (path === '/assets/speculation-rules.json' && assetRes.ok) {
          const srHeaders = new Headers(assetRes.headers);
          srHeaders.set('Content-Type', 'application/speculationrules+json; charset=utf-8');
          srHeaders.set('Cache-Control', 'public, max-age=86400');
          return withSecurityHeaders(
            new Response(method === 'HEAD' ? null : assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers: srHeaders }),
            { isHtml: false, isHttps }
          );
        }
        const contentType = (assetRes.headers.get('content-type') || '').toLowerCase();
        const isHtml = contentType.includes('text/html');
        if (isHtml) {
          const siteSettings = await readSiteSettings(env.DB);
          if (siteSettings.bookingControls.maintenanceMode) {
            return withSecurityHeaders(
              new Response(method === 'HEAD' ? null : buildMaintenanceHtml(siteSettings.bookingControls.maintenanceMessage), {
                status: 503,
                headers: {
                  'Content-Type': 'text/html; charset=utf-8',
                  'Retry-After': '300',
                  'X-Robots-Tag': 'noindex, nofollow',
                },
              }),
              { isHtml: true, isHttps, isPrivateHtml: true }
            );
          }
          const preloadLinks = [
            '</assets/fonts/cinzel-latin.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin',
            '</assets/fonts/inter-latin.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin',
          ];
          const isPortalPage = path === '/portal' || path === '/portal.html';
          if (isPortalPage && (method === 'GET' || method === 'HEAD')) {
            const guestSess = readGuestSessionFromRequest(request, env);
            const hasVerifiedSession = isVerifiedEmailSession(guestSess);
            if (method === 'GET' && hasVerifiedSession && assetRes.ok) {
              const htmlText = await assetRes.text();
              const authedHtml = htmlText.replace(/<html\b([^>]*)>/i, (m, attrs) =>
                /class=/i.test(attrs)
                  ? m.replace(/class=(["'])/i, 'class=$1portal-is-authed ')
                  : `<html${attrs} class="portal-is-authed">`
              );
              const portalHeaders = new Headers(assetRes.headers);
              portalHeaders.delete('content-length');
              portalHeaders.delete('etag');
              return withSecurityHeaders(
                new Response(authedHtml, { status: assetRes.status, statusText: assetRes.statusText, headers: portalHeaders }),
                { isHtml: true, isHttps, isPrivateHtml: true, preloadLinks }
              );
            }
            return withSecurityHeaders(assetRes, { isHtml: true, isHttps, isPrivateHtml: true, preloadLinks });
          }
          return withSecurityHeaders(assetRes, { isHtml: true, isHttps, isPrivateHtml: false, preloadLinks });
        }
        return withSecurityHeaders(assetRes, { isHtml: false, isHttps });
      }
      return jsonRes({ code: 'NOT_FOUND', error: 'Route not found' }, 404);
      } catch (err) {
        const rayId = request.headers.get('cf-ray') || crypto.randomUUID();
        console.error(JSON.stringify({
          event: 'worker_unhandled_error',
          rayId,
          method,
          path,
          message: String(err?.message || err),
        }));
        if (path.startsWith('/api/') || path.startsWith('/webhooks/')) {
          return jsonRes({ code: 'INTERNAL_ERROR', error: 'Unexpected server error. Please try again.', rayId }, 500, {
            'X-Request-Id': rayId,
          });
        }
        return new Response('Unexpected server error', {
          status: 500,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Request-Id': rayId },
        });
      }
    },

    async scheduled(event, env, ctx) {
      const work = (async () => {
        const curNowMs = nowFn();
        await syncAllHotelsFromPms(env, rawFetch, {
          publicOrigin: env?.SITE_ORIGIN || 'https://ilongostan.com',
          nowMs: curNowMs,
        });
        await drainRetryQueue(env, rawFetch);
        const pruneNowMs = nowFn();
        await pruneUnusedServerData(env.DB, pruneNowMs);
        const bdi = getHotelBusinessDayInfo(pruneNowMs);
        const is2359Trigger = event?.cron === '59 20 * * *' || (bdi.eatHour === 23 && bdi.eatMinute === 59);
        await sealDailyArchiveLogs(env, pruneNowMs, {
          trigger: is2359Trigger ? 'scheduled_2359_eat' : 'catchup_5m',
          includeToday: is2359Trigger,
          forceEmptyToday: is2359Trigger,
        }).catch(err => console.error('archive_seal_error:', err?.message || err));
      })();
      if (ctx?.waitUntil) ctx.waitUntil(work);
      else await work;
    },

    async queue(batch, env) {
      for (const message of batch.messages || []) {
        let job = null;
        try {
          job = message.body || {};
          if (job.jobId && env.DB) {
            const claim = await env.DB.prepare(
              "UPDATE sync_retry_queue SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'"
            ).bind(new Date().toISOString(), String(job.jobId)).run().catch(() => ({ meta: { changes: 0 } }));
            if (!claim?.meta?.changes) {
              message.ack();
              continue;
            }
          }
          let handled = false;
          if (job.jobType === 'PMS_RESYNC' && job.hotelId) {
            const snap = await fetchPmsSnapshot(env, job.hotelId, rawFetch);
            if (snap.ok && snap.data?.rooms) {
              const rec = await reconcileSnapshotToD1(env.DB, snap.data, 'synced_queue');
              if (rec?.transitions?.length) {
                await notifyGuestTransitions(env, rec.transitions, env?.SITE_ORIGIN || 'https://ilongostan.com', rawFetch);
              }
              handled = true;
            }
          } else if (job.jobType === 'PMS_CANCEL_RETRY' && job.hotelId) {
            const cancelRes = await cancelOrUpdatePmsBooking(env, job.hotelId, {
              websiteBookingRef: job.payload?.websiteBookingRef || '',
              pmsBookingId: job.payload?.pmsBookingId || '',
              mode: 'cancel',
              reason: job.payload?.reason || 'Auto-rollback retry',
            }, rawFetch);
            handled = Boolean(cancelRes?.ok || cancelRes?.status === 404);
          } else if (job.jobType === 'STAFF_EMAIL_RETRY' && job.hotelId) {
            const hotel = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotelId).first());
            const emailRes = await sendStaffBookingEmail(
              env,
              env.DB,
              job.payload?.booking || {},
              hotel,
              job.payload?.eventKind || '',
              rawFetch
            );
            handled =
              emailRes?.status === 'skipped_sender_owned' ||
              emailRes?.status === 'skipped_non_urgent' ||
              (emailRes?.status !== 'failed' && !String(emailRes?.status || '').startsWith('http_'));
          } else if (job.jobType === 'GUEST_PDF_EMAIL_RETRY' && job.hotelId) {
            const hotel = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotelId).first());
            const emailRes = await sendGuestBookingPdfEmail(
              env,
              env.DB,
              job.payload?.booking || {},
              hotel,
              {
                recipientEmail: job.payload?.recipient || '',
                extras: job.payload?.extras || {},
                publicOrigin: job.payload?.publicOrigin || 'https://ilongostan.com',
                rawFetch,
              }
            );
            handled = Boolean(emailRes?.ok || emailRes?.alreadySent);
          } else if (job.jobType === 'GUEST_STATUS_EMAIL_RETRY' && job.hotelId) {
            const hotel = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotelId).first());
            const emailRes = await sendGuestStatusEmail(
              env,
              env.DB,
              job.payload?.booking || {},
              hotel,
              {
                cancelSource: job.payload?.cancelSource || '',
                cancelNote: job.payload?.cancelNote || '',
                publicOrigin: job.payload?.publicOrigin || 'https://ilongostan.com',
                rawFetch,
              }
            );
            handled = Boolean(emailRes?.ok || emailRes?.alreadySent || emailRes?.status === 'skipped_no_email');
          } else if (job.jobType === 'GUEST_CHECKOUT_EMAIL_RETRY' && job.hotelId) {
            const res = await runCheckoutEmailRetryJob(env, job.hotelId, job.payload || {}, rawFetch);
            handled = Boolean(res?.ok || res?.alreadySent || res?.status === 'skipped_no_email');
          }
          if (handled) {
            if (job.jobId && env.DB) {
              await env.DB.prepare("UPDATE sync_retry_queue SET status = 'completed', updated_at = ? WHERE id = ?")
                .bind(new Date().toISOString(), String(job.jobId)).run().catch(() => {});
            }
            message.ack();
            continue;
          }
          if (job.jobId && env.DB) {
            await env.DB.prepare("UPDATE sync_retry_queue SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'processing'")
              .bind(new Date().toISOString(), String(job.jobId)).run().catch(() => {});
          }
          message.retry();
        } catch {
          if (job?.jobId && env.DB) {
            await env.DB.prepare("UPDATE sync_retry_queue SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'processing'")
              .bind(new Date().toISOString(), String(job.jobId)).run().catch(() => {});
          }
          message.retry();
        }
      }
    },

    async email(message, env, ctx) {
      const work = handleInboundEmailMessage(message, env);
      if (ctx?.waitUntil) ctx.waitUntil(work);
      else await work;
    },
  };
}

export default createWebsiteWorker();
