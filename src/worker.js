import crypto from 'node:crypto';
import {
  verifyBridgeHeaders,
  fetchPmsSnapshot,
  fetchPmsBookingFolio,
  lockPmsBooking,
  cancelOrUpdatePmsBooking,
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
  sendGuestStatusEmail,
  sendGuestCheckoutThankYouEmail,
  getConfiguredEmailProviders,
  handleInboundEmailMessage,
} from './lib/emailService.js';
import { generateBookingConfirmationPdf, buildBookingPdfFilename } from './lib/bookingPdf.js';
import { generateMasterStayInvoicePdf } from './lib/masterFolioPdf.js';
import { checkRateLimit } from './lib/rateLimit.js';
import { computeBookingLifecycle } from './lib/bookingLifecycle.js';
import { buildLlmsTxt, buildLlmsFullTxt } from './lib/llmsContent.js';

const HISTORY_RELAY_TTL_MS = 60 * 86400_000;
const CHECKOUT_PRUNE_GRACE_MS = 2 * 3600_000;
const CANCELLED_PRUNE_GRACE_MS = 3600_000;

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

function withSecurityHeaders(response, { isHtml = false, isHttps = true } = {}) {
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

async function notifyGuestTransitions(env, transitions = [], publicOrigin = 'https://ilongostan.com', rawFetch = fetch) {
  if (!env?.DB || !Array.isArray(transitions) || !transitions.length) return;
  for (const t of transitions) {
    if (!t || !t.bookingRef) continue;
    if (t.kind === 'cancelled') {
      if (t.cancelSource === 'guest_online') continue;
      try {
        const row = await fetchJoinedBookingByRef(env.DB, t.bookingRef);
        if (!row || !row.guest_email) continue;
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first().catch(() => null);
        const bookingObj = formatBookingRecord(row);
        const res = await sendGuestStatusEmail(env, env.DB, bookingObj, hotel, {
          cancelSource: t.cancelSource || bookingObj.cancelSource || '',
          cancelNote: t.cancelNote || bookingObj.cancelNote || '',
          publicOrigin,
          rawFetch,
        });
        if (isTransientEmailStatus(res?.status)) {
          await enqueueRetryJob(env, 'GUEST_STATUS_EMAIL_RETRY', row.hotel_id, {
            booking: bookingObj,
            cancelSource: t.cancelSource || bookingObj.cancelSource || '',
            cancelNote: t.cancelNote || bookingObj.cancelNote || '',
            publicOrigin,
          });
        }
      } catch {}
    } else if (t.kind === 'checked_out') {
      try {
        const row = await fetchJoinedBookingByRef(env.DB, t.bookingRef);
        if (!row) continue;
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first().catch(() => null);
        const res = await processCheckoutThankYou(env, row, hotel, publicOrigin, rawFetch);
        if (res?.transient) {
          await enqueueRetryJob(env, 'GUEST_CHECKOUT_EMAIL_RETRY', row.hotel_id, {
            bookingRef: t.bookingRef,
            booking: formatBookingRecord(row),
            publicOrigin,
          });
        }
      } catch {}
    }
  }
}

async function syncAllHotelsFromPms(env, rawFetch = fetch, { force = false, publicOrigin = '' } = {}) {
  const origin = publicOrigin || env?.SITE_ORIGIN || 'https://ilongostan.com';
  const results = [];
  for (const lodgeId of LODGE_IDS) {
    try {
      const res = await fetchPmsSnapshot(env, lodgeId, rawFetch);
      if (res.ok && res.data?.rooms) {
        const reconciled = await reconcileSnapshotToD1(env.DB, res.data, 'synced', { force });
        if (reconciled?.transitions?.length) {
          await notifyGuestTransitions(env, reconciled.transitions, origin, rawFetch);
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
        const emailRes = await sendStaffBookingEmail(env, env.DB, payload.booking || {}, hotel, payload.eventKind || 'NEW_BOOKING', rawFetch);
        ok = emailRes?.status !== 'failed' && !String(emailRes?.status || '').startsWith('http_');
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

/**
 * Compact, phone-free record forwarded to the guest's own Google Drive vault via the short-lived relay.
 */
function buildRelayRecord(row, nowMs = Date.now()) {
  const rec = formatBookingRecordBase(row);
  delete rec.guestPhone;
  delete rec.specialRequests;
  delete rec.lateNightNotice;
  delete rec.pmsSyncStatus;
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
 * Automatically prune server-side guest/booking rows once checked in or past check-out,
 * keeping double-booking availability intact while minimizing D1 storage strain.
 */
export async function pruneUnusedServerData(db, nowMs = Date.now()) {
  if (!db) {
    return {
      todayEat: '',
      businessDayEat: '',
      prunedCalendar: 0,
      prunedBookings: 0,
      prunedEmailLocks: 0,
      prunedCheckoutEmailLocks: 0,
      prunedEmailLogs: 0,
      prunedRetryJobs: 0,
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

  // Terminal bookings (stay ended after check-out time + grace, or cancelled > 1h ago) leave D1.
  // Their final record is handed to the short-lived Google-vault relay and never kept permanently.
  const nowIso = new Date(nowMs).toISOString();
  const cancelledCutoffIso = new Date(nowMs - CANCELLED_PRUNE_GRACE_MS).toISOString();
  const checkoutGraceIso = new Date(nowMs - CHECKOUT_PRUNE_GRACE_MS).toISOString();
  const todayEatDate = todayEatIso(nowMs);
  let prunedBookings = 0;
  let relayedBookings = 0;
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
       WHERE (b.status = 'cancelled' AND b.updated_at < ?)
          OR (b.status = 'checked_out' AND b.updated_at < ?)
          OR b.check_out_date <= ?
       LIMIT 300`
    ).bind(cancelledCutoffIso, checkoutGraceIso, todayEatDate).all();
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
      const checkOutMs = Date.parse(lc.checkOutAt || '');
      const isCancelledDone = row.status === 'cancelled' && String(row.updated_at || '') < cancelledCutoffIso;
      const isCheckedOutDone = row.status === 'checked_out' && String(row.updated_at || '') < checkoutGraceIso;
      const isStayOver = Number.isFinite(checkOutMs) && nowMs >= checkOutMs + CHECKOUT_PRUNE_GRACE_MS;
      if (!isCancelledDone && !isCheckedOutDone && !isStayOver) continue;

      const stmts = [];
      const emailHash = hashGuestEmail(row.guest_email || '');
      if (row.guest_uid || emailHash) {
        const relay = buildRelayRecord(row, nowMs);
        stmts.push(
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
      stmts.push(db.prepare('DELETE FROM bookings WHERE id = ?').bind(row.id));
      try {
        if (typeof db.batch === 'function') await db.batch(stmts);
        else for (const s of stmts) await s.run();
        prunedBookings += 1;
        if (stmts.length > 1) relayedBookings += 1;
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
  const prunedRateLimits = await runDelete('DELETE FROM rate_limits WHERE window_start < ?', cutoff1hSec);
  const prunedNonces = await runDelete('DELETE FROM bridge_nonces WHERE expires_at < ?', nowMs);

  return {
    todayEat: businessDayEat,
    businessDayEat,
    prunedCalendar,
    prunedBookings,
    prunedEmailLocks,
    prunedCheckoutEmailLocks,
    prunedEmailLogs,
    prunedRetryJobs,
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

export function createWebsiteWorker({ rawFetch = fetch, nowFn = () => Date.now() } = {}) {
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
        return jsonRes({
          ok: true,
          service: 'ilongostan-lodge-web',
          architecture: 'cloudflare-first',
          hotelsSeeded: Number(hotelCount?.cnt || 0),
          r2Bound: Boolean(env.MEDIA_BUCKET),
          queuesBound: Boolean(env.SYNC_QUEUE),
          emailServiceBound: Boolean(env.EMAIL_SENDER),
          guestEmailConfigured: guestEmailProviders.length > 0,
          guestEmailProviders,
          firebaseGuestAuthConfigured: Boolean(env.FIREBASE_GUEST_PROJECT_ID),
          pmsBridgeConfigured: Boolean(env.WEBSITE_BRIDGE_SECRET && env.PMS_GATEWAY_URL),
          businessDayInfo: getHotelBusinessDayInfo(nowFn()),
          syncState: syncRows.results || [],
        });
      }

      if (path === '/api/hotels' && method === 'GET') {
        const businessDayInfo = getHotelBusinessDayInfo(nowFn());
        const today = businessDayInfo.businessDay;
        const tomorrow = businessDayInfo.nextBusinessDay;
        const [hotelsRes, roomsRes, busyTodayRes, tiersRes] = await withD1Retry(() => Promise.all([
          env.DB.prepare('SELECT * FROM hotels ORDER BY id DESC').all(),
          env.DB.prepare("SELECT id, hotel_id, is_ooo FROM rooms WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') AND is_active = 1").all(),
          env.DB.prepare(
            "SELECT DISTINCT hotel_id, room_id FROM availability_calendar WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') AND date >= ? AND date < ? AND status != 'available'"
          ).bind(today, tomorrow).all(),
          env.DB.prepare("SELECT hotel_id, id, slug, name, price_tzs, photos_json FROM room_types WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') ORDER BY sort_order ASC").all(),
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
            availableTonight: Math.max(0, bookableCount - busy),
            minPriceTzs: Number(h.min_price_tzs),
            maxPriceTzs: Number(h.max_price_tzs),
            badgeLabel: h.badge_label,
            tiers: hotelTiers,
          };
        });
        return jsonRes({ ok: true, today, tomorrow, businessDayInfo, hotels });
      }

      const availMatch = path.match(/^\/api\/hotels\/([a-z0-9-]+)\/availability$/i);
      if (availMatch && method === 'GET') {
        const slug = availMatch[1].toLowerCase();
        const nowMs = nowFn();
        const businessDayInfo = getHotelBusinessDayInfo(nowMs);
        const minCheckIn = businessDayInfo.businessDay;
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
        if (rawCheckIn && rawCheckIn < minCheckIn) {
          const requestedNights = Math.max(1, expandStayDates(rawCheckIn, rawCheckOut, 60).length || 1);
          checkIn = minCheckIn;
          checkOut = addDaysIso(minCheckIn, requestedNights);
          clampedFromPastDate = true;
        } else if (!checkOut || checkOut <= checkIn) {
          checkOut = addDaysIso(checkIn, 1);
        }
        try {
          const data = await withD1Retry(() => queryHotelAvailability(env.DB, SLUG_TO_LODGE[slug] || slug, checkIn, checkOut, nowMs));
          if (!data) return jsonRes({ code: 'HOTEL_NOT_FOUND', error: 'Hotel branch not found' }, 404);
          return jsonRes({ ok: true, clampedFromPastDate, ...data });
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

        const rl = await checkRateLimit(env.DB, `booking:${clientIp(request)}`, 15, 60);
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

        const stmts = [
          env.DB.prepare(
            `INSERT INTO bookings(
               id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name,
               guest_uid, guest_name, guest_phone, guest_email, guests_count,
               check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs,
               expected_arrival_time, special_requests, status, pms_booking_id, pms_sync_status, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed_unpaid', ?, 'LOCKED', ?, ?)`
          ).bind(
            bookingId, effectiveBookingRef, idempotencyKey, hotel.id, finalTierId, lockedRoomId, lockedRoomName,
            session?.uid || null, guestName, guestPhone, guestEmail || null, guestsCount,
            checkInDate, checkOutDate, nights, pricePerNightTzs, totalTzs,
            expectedArrivalTime || null, specialRequests || null, String(lockRes.data.pmsBookingId), nowIso, nowIso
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

        const bookingSummary = {
          booking_ref: effectiveBookingRef,
          pms_booking_id: String(lockRes.data.pmsBookingId),
          hotel_id: hotel.id,
          room_name: lockedRoomName,
          check_in_date: checkInDate,
          check_out_date: checkOutDate,
          nights,
          total_tzs: totalTzs,
          guest_name: guestName,
          guest_phone: guestPhone,
          guest_email: guestEmail,
          expected_arrival_time: expectedArrivalTime,
          special_requests: specialRequests,
        };
        if (ctx?.waitUntil) {
          ctx.waitUntil(
            sendStaffBookingEmail(env, env.DB, bookingSummary, hotel, 'NEW_BOOKING', rawFetch)
              .then(r => {
                if (r?.status === 'failed' || String(r?.status || '').startsWith('http_')) {
                  return enqueueRetryJob(env, 'STAFF_EMAIL_RETRY', hotel.id, { booking: bookingSummary, eventKind: 'NEW_BOOKING' });
                }
                return null;
              })
              .catch(() => enqueueRetryJob(env, 'STAFF_EMAIL_RETRY', hotel.id, { booking: bookingSummary, eventKind: 'NEW_BOOKING' }))
          );
        }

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
          status: 'confirmed_unpaid',
          paymentState: 'unpaid',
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
        if (!session || !session.email) {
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
        const rl = await checkRateLimit(env.DB, `lookup:${clientIp(request)}`, 25, 60);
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
        const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        if (row && contactMatches(row, contact)) {
          return jsonRes({
            ok: true,
            booking: formatBookingRecord(row, nowFn()),
          });
        }
        const session = readGuestSessionFromRequest(request, env);
        if (session) {
          const uid = String(session.uid || '').trim();
          const emailHash = isVerifiedEmailSession(session) ? hashGuestEmail(session.email) : '';
          const relayRow = await withD1Retry(() => env.DB.prepare(
            `SELECT record_json FROM guest_history_relay
             WHERE booking_ref = ? AND ((guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != ''))
             LIMIT 1`
          ).bind(ref, uid, uid, emailHash, emailHash).first()).catch(() => null);
          const parsedRelay = safeJsonParse(relayRow?.record_json, null);
          if (parsedRelay?.bookingRef) {
            return jsonRes({
              ok: true,
              archived: true,
              booking: withLifecycle(parsedRelay, nowFn()),
            });
          }
        }
        return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'No matching booking found for that reference and contact.' }, 404);
      }

      const bookingActionMatch = path.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/(cancel|arrival)$/);
      if (bookingActionMatch && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

        const rl = await checkRateLimit(env.DB, `booking_action:${clientIp(request)}`, 20, 60);
        if (!rl.allowed) {
          return jsonRes({ code: 'RATE_LIMITED', error: 'Too many reservation updates. Please wait a minute.' }, 429, {
            'Retry-After': String(rl.retryAfterSec),
          });
        }
        const ref = bookingActionMatch[1].toUpperCase();
        const actionKind = bookingActionMatch[2];
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const row = await withD1Retry(() => fetchJoinedBookingByRef(env.DB, ref));
        if (!row) return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' }, 404);

        const session = readGuestSessionFromRequest(request, env);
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
              : '';
            const pmsCancelNote = clip(pmsReply.data?.cancelNote || '', 300);
            await withD1Retry(() =>
              env.DB.prepare(
                `UPDATE bookings
                 SET status = 'cancelled',
                     cancelled_at = COALESCE(cancelled_at, ?),
                     cancel_source = CASE WHEN ? != '' THEN ? ELSE cancel_source END,
                     cancel_note = CASE WHEN ? != '' THEN ? ELSE cancel_note END,
                     updated_at = ?
                 WHERE id = ?`
              ).bind(healIso, pmsCancelSource, pmsCancelSource, pmsCancelNote, pmsCancelNote, healIso, row.id).run()
            ).catch(() => {});
          } else if (pmsReply.status === 409 && pmsCode === 'BOOKING_HAS_DEPOSIT') {
            await withD1Retry(() =>
              env.DB.prepare("UPDATE bookings SET status = 'deposit_paid', updated_at = ? WHERE id = ? AND status = 'confirmed_unpaid'")
                .bind(healIso, row.id).run()
            ).catch(() => {});
            const hotelInfo = await withD1Retry(() =>
              env.DB.prepare('SELECT name, phone, whatsapp FROM hotels WHERE id = ? LIMIT 1').bind(row.hotel_id).first()
            ).catch(() => null);
            return jsonRes({
              code: 'BOOKING_HAS_DEPOSIT',
              error: pmsReply.data?.error || 'A deposit has already been recorded for this booking. Please contact hotel reception to modify or cancel it.',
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

        const nowIso = new Date().toISOString();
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

        const stayDates = expandStayDates(row.check_in_date, row.check_out_date, 60);
        const stmts = [
          env.DB.prepare(
            "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, cancel_source = 'guest_online', cancel_note = ?, updated_at = ? WHERE id = ?"
          ).bind(nowIso, reason, nowIso, row.id),
        ];
        for (const d of stayDates) {
          stmts.push(
            env.DB.prepare("DELETE FROM availability_calendar WHERE hotel_id = ? AND room_id = ? AND date = ? AND source_kind IN ('website_booking', 'booking')")
              .bind(row.hotel_id, row.room_id, d)
          );
        }
        await withD1Retry(() => env.DB.batch(stmts));
        if (pmsReply.data?.snapshot?.rooms) {
          await reconcileSnapshotToD1(env.DB, pmsReply.data.snapshot, 'booking_cancelled').catch(() => {});
        }

        const hotel = await withD1Retry(() => env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(row.hotel_id).first());
        const pubOrigin = getSafePublicOrigin(url, env);
        if (ctx?.waitUntil) {
          if (!pmsReply.data?.snapshot?.rooms) {
            ctx.waitUntil(
              fetchPmsSnapshot(env, row.hotel_id, rawFetch)
                .then(snap => (snap?.ok && snap.data?.rooms ? reconcileSnapshotToD1(env.DB, snap.data, 'synced_on_cancel') : null))
                .catch(() => {})
            );
          }
          ctx.waitUntil(
            sendStaffBookingEmail(env, env.DB, row, hotel, 'CANCELLED_BOOKING', rawFetch)
              .then(r => {
                if (r?.status === 'failed' || String(r?.status || '').startsWith('http_')) {
                  return enqueueRetryJob(env, 'STAFF_EMAIL_RETRY', row.hotel_id, { booking: row, eventKind: 'CANCELLED_BOOKING' });
                }
                return null;
              })
              .catch(() => enqueueRetryJob(env, 'STAFF_EMAIL_RETRY', row.hotel_id, { booking: row, eventKind: 'CANCELLED_BOOKING' }))
          );
          if (row.guest_email) {
            const cancelledBookingObj = formatBookingRecord({
              ...row,
              status: 'cancelled',
              cancel_source: 'guest_online',
              cancel_note: '',
              cancelled_at: nowIso,
            }, nowFn());
            ctx.waitUntil(
              sendGuestStatusEmail(env, env.DB, cancelledBookingObj, hotel, {
                cancelSource: 'guest_online',
                cancelNote: '',
                publicOrigin: pubOrigin,
                rawFetch,
              })
                .then(r => {
                  if (isTransientEmailStatus(r?.status)) {
                    return enqueueRetryJob(env, 'GUEST_STATUS_EMAIL_RETRY', row.hotel_id, {
                      booking: cancelledBookingObj,
                      cancelSource: 'guest_online',
                      cancelNote: '',
                      publicOrigin: pubOrigin,
                    });
                  }
                  return null;
                })
                .catch(() => {})
            );
          }
        }
        return jsonRes({
          ok: true,
          cancelled: true,
          bookingRef: row.booking_ref,
          cancelSource: 'guest_online',
          cancelledAt: nowIso,
        });
      }

      // Guest Portal Authentication (Zero-DB-Strain Stateless Firebase Google Auth + Legacy Edge Fallback)
      if (path === '/api/guest/auth/firebase' && method === 'POST') {
        const safetyErr = checkBrowserMutationSafety(request, url, env);
        if (safetyErr) return safetyErr;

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
          const [bookings, history] = await Promise.all([
            withD1Retry(() => listGuestBookings(env.DB, sessionGuest, curNowMs)),
            withD1Retry(() => listGuestHistory(env.DB, sessionGuest, curNowMs)),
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
        const session = readGuestSessionFromRequest(request, env);
        if (!session) return jsonRes({ ok: true, authenticated: false, guest: null, bookings: [], history: [] });
        const curNowMs = nowFn();
        const [bookings, history] = await Promise.all([
          withD1Retry(() => listGuestBookings(env.DB, session, curNowMs)),
          withD1Retry(() => listGuestHistory(env.DB, session, curNowMs)),
        ]);
        const refreshedToken = issueGuestSessionToken(session, env);
        return jsonRes(
          {
            ok: true,
            authenticated: true,
            storageMode: session.provider === 'firebase' ? 'google_appdata_stateless' : 'edge_account',
            guest: session,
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
        const reconciled = await reconcileSnapshotToD1(env.DB, snapshot, 'synced_webhook');
        if (reconciled?.transitions?.length) {
          const pubOrigin = getSafePublicOrigin(url, env);
          if (ctx?.waitUntil) ctx.waitUntil(notifyGuestTransitions(env, reconciled.transitions, pubOrigin, rawFetch));
          else await notifyGuestTransitions(env, reconciled.transitions, pubOrigin, rawFetch);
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
        const results = await syncAllHotelsFromPms(env, rawFetch, { force: true });
        const drained = await drainRetryQueue(env, rawFetch);
        const pruned = await pruneUnusedServerData(env.DB, nowFn());
        return jsonRes({ ok: true, synced: results, retryQueueDrained: drained, pruned });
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
              { isHtml: true, isHttps }
            );
          }
        }
        const contentType = (assetRes.headers.get('content-type') || '').toLowerCase();
        const isHtml = contentType.includes('text/html');
        return withSecurityHeaders(assetRes, { isHtml, isHttps });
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
        await syncAllHotelsFromPms(env, rawFetch);
        await drainRetryQueue(env, rawFetch);
        await pruneUnusedServerData(env.DB, nowFn());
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
              job.payload?.eventKind || 'NEW_BOOKING',
              rawFetch
            );
            handled = emailRes?.status !== 'failed' && !String(emailRes?.status || '').startsWith('http_');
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
