import crypto from 'node:crypto';
import {
  verifyBridgeHeaders,
  fetchPmsSnapshot,
  lockPmsBooking,
  cancelOrUpdatePmsBooking,
} from './lib/pmsBridge.js';
import {
  todayUtcIso,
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
  hashPasswordPbkdf2,
  verifyPasswordPbkdf2,
  issueGuestSessionToken,
  buildGuestCookieHeader,
  readGuestSessionFromRequest,
  verifyFirebaseGuestIdToken,
  SESSION_TTL_SEC,
} from './lib/guestAuth.js';
import { sendStaffBookingEmail, handleInboundEmailMessage } from './lib/emailService.js';
import { checkRateLimit } from './lib/rateLimit.js';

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

async function withD1Retry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || '');
      const isTransient = err?.status === undefined && /D1_ERROR|Network connection lost|internal error|reset|timeout|temporarily/i.test(msg);
      if (!isTransient || i === attempts - 1) throw err;
      await new Promise(r => setTimeout(r, 65 * (i + 1)));
    }
  }
  throw lastErr;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function withSecurityHeaders(response, { isHtml = false } = {}) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHtml) {
    headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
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
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      ...extraHeaders,
    },
  });
}

async function readJsonBody(request, maxBytes = 65536) {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw Object.assign(new Error('Request body too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  try {
    return { bytes, json: text ? JSON.parse(text) : {} };
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { status: 400, code: 'INVALID_JSON' });
  }
}

function generateBookingRef(hotelSlug) {
  const code = String(hotelSlug || 'ilo').slice(0, 3).toUpperCase();
  const datePart = todayUtcIso().replace(/-/g, '');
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
  const bEmail = normalizeContactEmail(booking.guest_email || '');
  if (emailNorm.includes('@') && bEmail && emailNorm === bEmail) return true;
  if (phonesMatch(booking.guest_phone || '', contactStr)) return true;
  return false;
}

async function syncAllHotelsFromPms(env, rawFetch = fetch) {
  const results = [];
  for (const lodgeId of LODGE_IDS) {
    try {
      const res = await fetchPmsSnapshot(env, lodgeId, rawFetch);
      if (res.ok && res.data?.rooms) {
        const reconciled = await reconcileSnapshotToD1(env.DB, res.data, 'synced');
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
  const due = await env.DB.prepare(
    "SELECT * FROM sync_retry_queue WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20"
  ).bind(nowMs).all();

  let processed = 0;
  for (const job of due.results || []) {
    processed++;
    let ok = false;
    let errText = '';
    try {
      const payload = JSON.parse(job.payload_json || '{}');
      if (job.job_type === 'PMS_RESYNC') {
        const snap = await fetchPmsSnapshot(env, job.hotel_id, rawFetch);
        if (snap.ok && snap.data?.rooms) {
          await reconcileSnapshotToD1(env.DB, snap.data, 'synced_retry');
          ok = true;
        } else {
          errText = snap.data?.error || `HTTP ${snap.status}`;
        }
      } else if (job.job_type === 'STAFF_EMAIL_RETRY') {
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotel_id).first();
        const emailRes = await sendStaffBookingEmail(env, env.DB, payload.booking || {}, hotel, payload.eventKind || 'NEW_BOOKING', rawFetch);
        ok = emailRes?.status !== 'failed' && !String(emailRes?.status || '').startsWith('http_');
        if (!ok) errText = emailRes?.status || 'EMAIL_RETRY_FAILED';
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

async function listGuestBookings(db, { uid = '', email = '', phone = '' }) {
  const emailNorm = normalizeContactEmail(email);
  const phoneNorm = normalizeContactPhone(phone);
  const rows = await db.prepare(
    `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
            h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
            rt.name AS room_type_name
     FROM bookings b
     JOIN hotels h ON h.id = b.hotel_id
     LEFT JOIN room_types rt ON rt.id = b.room_type_id
     WHERE (b.guest_uid = ? AND ? != '')
        OR (LOWER(COALESCE(b.guest_email, '')) = ? AND ? != '')
        OR (REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(b.guest_phone, ''), '+', ''), ' ', ''), '-', ''), '(', ''), ')', '') LIKE ? AND ? != '')
     ORDER BY b.created_at DESC
     LIMIT 50`
  ).bind(
    uid, uid,
    emailNorm, emailNorm,
    phoneNorm.length >= 6 ? `%${phoneNorm.slice(-9)}` : '__no_match__', phoneNorm.length >= 6 ? phoneNorm : ''
  ).all();

  return (rows.results || []).map(r => ({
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
    pmsSyncStatus: r.pms_sync_status,
    createdAt: r.created_at,
    cancelledAt: r.cancelled_at,
  }));
}

async function handleMediaRequest(request, env, url) {
  const key = url.pathname.replace(/^\/+/, '');
  if (!key.startsWith('media/') || key.includes('..')) {
    return jsonRes({ code: 'MEDIA_NOT_FOUND', error: 'Media asset not found' }, 404);
  }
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
          'Content-Type': obj.httpMetadata?.contentType || contentTypes[ext] || 'application/octet-stream',
          'Cache-Control': cacheControl,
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
      headers.set('X-Media-Source', 'cloudflare-assets');
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }
  }
  return jsonRes({ code: 'MEDIA_NOT_FOUND', error: 'Media asset not found' }, 404);
}

export function createWebsiteWorker({ rawFetch = fetch } = {}) {
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();

      try {
      const canonicalDomain = String(env?.CANONICAL_DOMAIN || '').trim().toLowerCase().replace(/^www\./, '');
      if (canonicalDomain && (method === 'GET' || method === 'HEAD') && url.hostname.toLowerCase() === `www.${canonicalDomain}`) {
        return Response.redirect(`https://${canonicalDomain}${url.pathname}${url.search}`, 301);
      }

      if (path === '/robots.txt' && (method === 'GET' || method === 'HEAD')) {
        const origin = `https://${url.host}`;
        const body = `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /webhooks/\nSitemap: ${origin}/sitemap.xml\n`;
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      if (path === '/sitemap.xml' && (method === 'GET' || method === 'HEAD')) {
        const origin = `https://${url.host}`;
        const pages = [
          { path: '/', priority: '1.0' },
          { path: '/dodoma', priority: '0.9' },
          { path: '/mbeya', priority: '0.9' },
          { path: '/dar', priority: '0.9' },
          { path: '/portal', priority: '0.7' },
        ];
        const urlsXml = pages.map(p => `  <url><loc>${origin}${p.path}</loc><priority>${p.priority}</priority></url>`).join('\n');
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>\n`;
        return new Response(xml, {
          status: 200,
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      if ((method === 'GET' || method === 'HEAD') && path === '/my-bookings') {
        return Response.redirect(`${url.origin}/portal${url.search}`, 301);
      }
      if ((method === 'GET' || method === 'HEAD') && path === '/dar-es-salaam') {
        return Response.redirect(`${url.origin}/dar${url.search}`, 301);
      }

      if (path.startsWith('/media/') && (method === 'GET' || method === 'HEAD')) {
        return handleMediaRequest(request, env, url);
      }

      if (path === '/api/health' && method === 'GET') {
        const [syncRows, hotelCount] = await Promise.all([
          env.DB.prepare('SELECT hotel_id, pms_epoch, pms_seq, business_day, last_synced_at, last_status FROM sync_state ORDER BY hotel_id ASC').all(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM hotels').first(),
        ]);
        return jsonRes({
          ok: true,
          service: 'ilongostan-lodge-web',
          architecture: 'cloudflare-first',
          hotelsSeeded: Number(hotelCount?.cnt || 0),
          r2Bound: Boolean(env.MEDIA_BUCKET),
          queuesBound: Boolean(env.SYNC_QUEUE),
          emailServiceBound: Boolean(env.EMAIL_SENDER),
          firebaseGuestAuthConfigured: Boolean(env.FIREBASE_GUEST_PROJECT_ID),
          pmsBridgeConfigured: Boolean(env.WEBSITE_BRIDGE_SECRET && env.PMS_GATEWAY_URL),
          syncState: syncRows.results || [],
        });
      }

      if (path === '/api/hotels' && method === 'GET') {
        const today = todayUtcIso();
        const tomorrow = addDaysIso(today, 1);
        const [hotelsRes, roomsRes, busyTodayRes, tiersRes] = await withD1Retry(() => Promise.all([
          env.DB.prepare('SELECT * FROM hotels ORDER BY id DESC').all(),
          env.DB.prepare('SELECT id, hotel_id, is_ooo FROM rooms WHERE is_active = 1').all(),
          env.DB.prepare(
            "SELECT DISTINCT hotel_id, room_id FROM availability_calendar WHERE date >= ? AND date < ? AND status != 'available'"
          ).bind(today, tomorrow).all(),
          env.DB.prepare('SELECT hotel_id, id, slug, name, price_tzs, photos_json FROM room_types ORDER BY sort_order ASC').all(),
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
        return jsonRes({ ok: true, today, tomorrow, hotels });
      }

      const availMatch = path.match(/^\/api\/hotels\/([a-z0-9-]+)\/availability$/i);
      if (availMatch && method === 'GET') {
        const slug = availMatch[1].toLowerCase();
        const checkIn = url.searchParams.get('checkIn') || todayUtcIso();
        const checkOut = url.searchParams.get('checkOut') || addDaysIso(checkIn, 1);
        try {
          const data = await withD1Retry(() => queryHotelAvailability(env.DB, SLUG_TO_LODGE[slug] || slug, checkIn, checkOut));
          if (!data) return jsonRes({ code: 'HOTEL_NOT_FOUND', error: 'Hotel branch not found' }, 404);
          return jsonRes({ ok: true, ...data });
        } catch (err) {
          return jsonRes(
            { code: err?.code || 'SERVICE_UNAVAILABLE', error: err?.message || 'Temporary availability lookup error' },
            err?.status || 503
          );
        }
      }

      if (path === '/api/bookings' && method === 'POST') {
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
        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ? OR slug = ? LIMIT 1').bind(lodgeId, hotelKey).first();
        if (!hotel) return jsonRes({ code: 'HOTEL_NOT_FOUND', error: 'Unknown hotel branch' }, 404);

        const checkInDate = clip(body?.checkInDate, 20);
        const checkOutDate = clip(body?.checkOutDate, 20);
        const stayDates = expandStayDates(checkInDate, checkOutDate, 60);
        if (!stayDates.length) {
          return jsonRes({ code: 'INVALID_DATES', error: 'Check-out date must be 1 to 60 nights after check-in date.' }, 400);
        }
        const minCheckIn = addDaysIso(todayUtcIso(), -1);
        const maxCheckIn = addDaysIso(todayUtcIso(), 540);
        if (checkInDate < minCheckIn || checkInDate > maxCheckIn) {
          return jsonRes({ code: 'INVALID_DATES', error: 'Check-in date must be today or within the next 18 months.' }, 400);
        }

        const guestName = clip(body?.guestName, 120);
        const guestPhone = clip(body?.guestPhone, 40);
        const guestEmail = normalizeContactEmail(body?.guestEmail || '');
        const expectedArrivalTime = clip(body?.expectedArrivalTime || '', 16);
        const specialRequests = clip(body?.specialRequests || '', 400);
        const guestsCount = Math.max(1, Math.min(8, Number(body?.guestsCount || 1) || 1));
        const requestedRoomId = clip(body?.roomId || '', 80);
        const requestedTierSlug = clip(body?.roomTypeSlug || body?.roomTypeId || '', 80).toLowerCase();

        if (!guestName || guestPhone.replace(/[^\d]/g, '').length < 7) {
          return jsonRes({ code: 'INVALID_GUEST_DETAILS', error: 'Full name and a valid phone number are required.' }, 400);
        }
        if (guestEmail && !EMAIL_RE.test(guestEmail)) {
          return jsonRes({ code: 'INVALID_EMAIL', error: 'Please enter a valid email address or leave email blank.' }, 400);
        }
        if (expectedArrivalTime && !TIME_HHMM_RE.test(expectedArrivalTime)) {
          return jsonRes({ code: 'INVALID_ARRIVAL_TIME', error: 'Expected arrival time must use HH:MM format (e.g. 14:00).' }, 400);
        }

        const idempotencyKey = clip(body?.idempotencyKey || '', 120) || crypto.randomUUID();
        const existingIdemp = await env.DB.prepare('SELECT * FROM bookings WHERE idempotency_key = ? LIMIT 1').bind(idempotencyKey).first();
        if (existingIdemp) {
          const existingTierRow = existingIdemp.room_type_id
            ? await env.DB.prepare('SELECT name FROM room_types WHERE id = ? LIMIT 1').bind(existingIdemp.room_type_id).first()
            : null;
          return jsonRes({
            ok: true,
            idempotent: true,
            booking: {
              bookingRef: existingIdemp.booking_ref,
              pmsBookingId: existingIdemp.pms_booking_id,
              hotelId: existingIdemp.hotel_id,
              hotelSlug: hotel.slug,
              hotelName: hotel.name,
              hotelCity: hotel.city,
              hotelAddress: hotel.address,
              hotelPhone: hotel.phone,
              hotelWhatsapp: hotel.whatsapp || '',
              hotelMapEmbedUrl: hotel.map_embed_url || '',
              roomId: existingIdemp.room_id,
              roomName: existingIdemp.room_name,
              roomTypeName: existingTierRow?.name || '',
              guestName: existingIdemp.guest_name,
              guestPhone: existingIdemp.guest_phone,
              guestEmail: existingIdemp.guest_email,
              guestsCount: existingIdemp.guests_count,
              checkInDate: existingIdemp.check_in_date,
              checkOutDate: existingIdemp.check_out_date,
              nights: existingIdemp.nights,
              pricePerNightTzs: existingIdemp.price_per_night_tzs,
              totalTzs: existingIdemp.total_tzs,
              expectedArrivalTime: existingIdemp.expected_arrival_time,
              specialRequests: existingIdemp.special_requests,
              status: existingIdemp.status,
              pmsSyncStatus: existingIdemp.pms_sync_status,
              createdAt: existingIdemp.created_at,
            },
          }, 200);
        }

        let candidateRoomIds = [];
        let resolvedTierId = '';
        if (requestedTierSlug) {
          const tier = await env.DB.prepare('SELECT id FROM room_types WHERE hotel_id = ? AND (slug = ? OR id = ?) LIMIT 1')
            .bind(hotel.id, requestedTierSlug, requestedTierSlug).first();
          if (!tier) {
            return jsonRes({ code: 'INVALID_ROOM_TYPE', error: 'Selected room category does not exist at this branch.' }, 400);
          }
          resolvedTierId = tier.id;
          const tierRooms = await env.DB.prepare('SELECT id FROM rooms WHERE hotel_id = ? AND room_type_id = ? AND is_active = 1 AND is_ooo = 0')
            .bind(hotel.id, tier.id).all();
          candidateRoomIds = (tierRooms.results || []).map(r => String(r.id));
          if (!candidateRoomIds.length) {
            return jsonRes({
              code: 'ROOM_UNAVAILABLE',
              error: 'No bookable rooms are currently open in that category.',
              availableRoomIds: [],
              otherTierAvailableCount: 0,
            }, 409);
          }
        }

        const session = readGuestSessionFromRequest(request, env);
        const websiteBookingRef = generateBookingRef(hotel.slug);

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
            error: `Live reception verification is temporarily unreachable. Please call ${hotel.city} reception directly at ${hotel.phone}.`,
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
            code: 'ROOM_UNAVAILABLE',
            error: lockRes.data?.error || 'Selected room is no longer available for those dates.',
            availableRoomIds: filteredAvail,
            otherTierAvailableCount,
          }, 409);
        }

        if (!lockRes.ok || !lockRes.data?.locked) {
          if (ctx?.waitUntil) ctx.waitUntil(enqueueRetryJob(env, 'PMS_RESYNC', hotel.id, { reason: 'pms_lock_error_' + lockRes.status }));
          return jsonRes({
            code: 'PMS_TEMPORARILY_UNAVAILABLE',
            error: `Unable to verify live room lock with ${hotel.city} PMS (${lockRes.data?.code || lockRes.status}). Call ${hotel.phone} or retry.`,
            hotelPhone: hotel.phone,
          }, 503);
        }

        const lockedRoomId = String(lockRes.data.roomId);
        const lockedRoomName = String(lockRes.data.roomName);
        const pricePerNightTzs = Number(lockRes.data.pricePerNight || 0);
        const nights = stayDates.length;
        const totalTzs = Number(lockRes.data.totalQuotedPrice || nights * pricePerNightTzs);
        const roomDbRow = await env.DB.prepare('SELECT room_type_id FROM rooms WHERE id = ?').bind(lockedRoomId).first();
        const finalTierId = roomDbRow?.room_type_id || resolvedTierId || `${hotel.id}-standard`;
        const finalTierRow = await env.DB.prepare('SELECT name FROM room_types WHERE id = ? LIMIT 1').bind(finalTierId).first();
        const finalTierName = finalTierRow?.name || '';
        const nowIso = new Date().toISOString();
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
            bookingId, websiteBookingRef, idempotencyKey, hotel.id, finalTierId, lockedRoomId, lockedRoomName,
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
        await withD1Retry(() => env.DB.batch(stmts));

        const bookingSummary = {
          booking_ref: websiteBookingRef,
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

        return jsonRes({
          ok: true,
          locked: true,
          booking: {
            bookingRef: websiteBookingRef,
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
            pmsSyncStatus: 'LOCKED',
            createdAt: nowIso,
          },
        }, 201);
      }

      if (path === '/api/bookings/lookup' && method === 'GET') {
        const rl = await checkRateLimit(env.DB, `lookup:${clientIp(request)}`, 25, 60);
        if (!rl.allowed) return jsonRes({ code: 'RATE_LIMITED', error: 'Too many lookup requests' }, 429);
        const ref = clip(url.searchParams.get('ref') || '', 60).toUpperCase();
        const contact = clip(url.searchParams.get('contact') || '', 120);
        if (!ref || !contact) {
          return jsonRes({ code: 'MISSING_FIELDS', error: 'Booking reference and phone or email are required' }, 400);
        }
        const row = await env.DB.prepare(
          `SELECT b.*, h.name AS hotel_name, h.city AS hotel_city, h.phone AS hotel_phone, h.whatsapp AS hotel_whatsapp,
                  h.slug AS hotel_slug, h.address AS hotel_address, h.map_embed_url AS hotel_map_embed_url,
                  rt.name AS room_type_name
           FROM bookings b
           JOIN hotels h ON h.id = b.hotel_id
           LEFT JOIN room_types rt ON rt.id = b.room_type_id
           WHERE UPPER(b.booking_ref) = ? LIMIT 1`
        ).bind(ref).first();
        if (!row || !contactMatches(row, contact)) {
          return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'No matching booking found for that reference and contact.' }, 404);
        }
        return jsonRes({
          ok: true,
          booking: {
            bookingRef: row.booking_ref,
            pmsBookingId: row.pms_booking_id,
            hotelId: row.hotel_id,
            hotelSlug: row.hotel_slug,
            hotelName: row.hotel_name,
            hotelCity: row.hotel_city,
            hotelAddress: row.hotel_address,
            hotelPhone: row.hotel_phone,
            hotelWhatsapp: row.hotel_whatsapp || '',
            hotelMapEmbedUrl: row.hotel_map_embed_url || '',
            roomId: row.room_id,
            roomName: row.room_name,
            roomTypeName: row.room_type_name || '',
            guestName: row.guest_name,
            guestPhone: row.guest_phone,
            guestEmail: row.guest_email,
            guestsCount: row.guests_count,
            checkInDate: row.check_in_date,
            checkOutDate: row.check_out_date,
            nights: row.nights,
            pricePerNightTzs: row.price_per_night_tzs,
            totalTzs: row.total_tzs,
            expectedArrivalTime: row.expected_arrival_time,
            specialRequests: row.special_requests,
            status: row.status,
            pmsSyncStatus: row.pms_sync_status,
            createdAt: row.created_at,
            cancelledAt: row.cancelled_at,
          },
        });
      }

      const bookingActionMatch = path.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/(cancel|arrival)$/);
      if (bookingActionMatch && method === 'POST') {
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
        const row = await env.DB.prepare('SELECT * FROM bookings WHERE UPPER(booking_ref) = ? LIMIT 1').bind(ref).first();
        if (!row) return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' }, 404);

        const session = readGuestSessionFromRequest(request, env);
        const sessionOwns = Boolean(session && (
          (row.guest_uid && row.guest_uid === session.uid) ||
          (session.email && row.guest_email && normalizeContactEmail(row.guest_email) === session.email) ||
          (session.phone && row.guest_phone && phonesMatch(row.guest_phone, session.phone))
        ));
        if (!sessionOwns && !contactMatches(row, parsed.json?.contact || '')) {
          return jsonRes({ code: 'UNAUTHORIZED', error: 'Please sign in or confirm the booking phone/email.' }, 401);
        }

        if (row.status === 'checked_in') {
          return jsonRes({ code: 'ALREADY_CHECKED_IN', error: 'Guest has already checked in at reception. Contact the front desk for changes.' }, 409);
        }
        if (row.status === 'cancelled') {
          if (actionKind === 'cancel') {
            return jsonRes({ ok: true, cancelled: true, alreadyCancelled: true, bookingRef: row.booking_ref }, 200);
          }
          return jsonRes({ code: 'BOOKING_CANCELLED', error: 'Cannot update arrival time for a cancelled reservation.' }, 409);
        }

        const mode = actionKind === 'arrival' ? 'update_arrival' : 'cancel';
        const expectedArrivalTime = clip(parsed.json?.expectedArrivalTime || '', 16);
        if (mode === 'update_arrival' && !TIME_HHMM_RE.test(expectedArrivalTime)) {
          return jsonRes({ code: 'INVALID_ARRIVAL_TIME', error: 'Expected arrival time must use HH:MM format (e.g. 14:00).' }, 400);
        }
        const reason = clip(parsed.json?.reason || 'Cancelled by guest online', 200);
        let pmsReply;
        try {
          pmsReply = await cancelOrUpdatePmsBooking(env, row.hotel_id, {
            websiteBookingRef: row.booking_ref,
            pmsBookingId: row.pms_booking_id,
            mode,
            expectedArrivalTime,
            reason,
          }, rawFetch);
        } catch {
          return jsonRes({
            code: 'PMS_TEMPORARILY_UNAVAILABLE',
            error: 'Live reception connection timed out. Please retry or contact reception directly.',
          }, 503);
        }

        if (!pmsReply.ok) {
          return jsonRes({
            code: pmsReply.data?.code || 'PMS_UPDATE_FAILED',
            error: pmsReply.data?.error || 'Unable to update booking with hotel reception.',
          }, pmsReply.status >= 400 && pmsReply.status < 500 ? pmsReply.status : 503);
        }

        const nowIso = new Date().toISOString();
        if (mode === 'update_arrival') {
          await withD1Retry(() =>
            env.DB.prepare('UPDATE bookings SET expected_arrival_time = ?, updated_at = ? WHERE id = ?')
              .bind(expectedArrivalTime, nowIso, row.id).run()
          );
          return jsonRes({ ok: true, updated: true, expectedArrivalTime });
        }

        const stayDates = expandStayDates(row.check_in_date, row.check_out_date, 60);
        const stmts = [
          env.DB.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?")
            .bind(nowIso, nowIso, row.id),
        ];
        for (const d of stayDates) {
          stmts.push(
            env.DB.prepare("DELETE FROM availability_calendar WHERE hotel_id = ? AND room_id = ? AND date = ? AND source_kind = 'website_booking'")
              .bind(row.hotel_id, row.room_id, d)
          );
        }
        await withD1Retry(() => env.DB.batch(stmts));

        const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(row.hotel_id).first();
        if (ctx?.waitUntil) {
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
        }
        return jsonRes({ ok: true, cancelled: true, bookingRef: row.booking_ref });
      }

      // Guest Portal Authentication (Zero-DB-Strain Stateless Firebase Google Auth + Legacy Edge Fallback)
      if (path === '/api/guest/auth/firebase' && method === 'POST') {
        const rl = await checkRateLimit(env.DB, `fb_auth:${clientIp(request)}`, 30, 60);
        if (!rl.allowed) return jsonRes({ code: 'RATE_LIMITED', error: 'Too many sign-in attempts. Please wait a minute.' }, 429);
        let parsed;
        try {
          parsed = await readJsonBody(request, 24576);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        try {
          const verified = await verifyFirebaseGuestIdToken(parsed.json?.idToken, env, rawFetch);
          // Zero DB writes for Google Sign-In: guest profile/preferences reside in the guest's own Google Drive appDataFolder.
          // Perform only a read-only check so any legacy edge_password account with the same verified email stays linked.
          let canonicalUid = verified.uid;
          let canonicalPhone = verified.phone;
          let canonicalDisplayName = verified.displayName;
          if (verified.email && verified.emailVerified) {
            const existingByEmail = await withD1Retry(() =>
              env.DB.prepare('SELECT uid, phone, display_name FROM guest_accounts WHERE LOWER(email) = ? LIMIT 1')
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
          const bookings = await withD1Retry(() => listGuestBookings(env.DB, sessionGuest));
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
            },
            200,
            { 'Set-Cookie': buildGuestCookieHeader(sessionToken, SESSION_TTL_SEC, { secure: url.protocol === 'https:' }) }
          );
        } catch (err) {
          return jsonRes({ code: err?.code || 'UNAUTHENTICATED', error: err?.message || 'Authentication failed' }, err?.status || 401);
        }
      }

      if (path === '/api/guest/auth/register' && method === 'POST') {
        const rl = await checkRateLimit(env.DB, `reg:${clientIp(request)}`, 10, 60);
        if (!rl.allowed) return jsonRes({ code: 'RATE_LIMITED', error: 'Too many registration requests' }, 429);
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const email = normalizeContactEmail(parsed.json?.email || '');
        const phone = normalizeContactPhone(parsed.json?.phone || '');
        const displayName = clip(parsed.json?.displayName || '', 80);
        const password = String(parsed.json?.password || '');
        if (!EMAIL_RE.test(email) || !displayName || password.length < 6 || password.length > 128) {
          return jsonRes({ code: 'INVALID_INPUT', error: 'Valid email, full name, and password (6-128 chars) required.' }, 400);
        }
        const existing = await env.DB.prepare('SELECT uid FROM guest_accounts WHERE LOWER(email) = ?').bind(email).first();
        if (existing) {
          return jsonRes({ code: 'ACCOUNT_EXISTS', error: 'An account with that email already exists. Please sign in.' }, 409);
        }
        const uid = `guest_${crypto.randomUUID()}`;
        const { saltHex, hashHex } = hashPasswordPbkdf2(password);
        const nowIso = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO guest_accounts(uid, auth_provider, email, phone, display_name, password_hash, password_salt, created_at, last_login_at)
           VALUES(?, 'edge_password', ?, ?, ?, ?, ?, ?, ?)`
        ).bind(uid, email, phone || null, displayName, hashHex, saltHex, nowIso, nowIso).run();

        const guest = { uid, email, phone, displayName, authProvider: 'edge_password' };
        const sessionToken = issueGuestSessionToken(guest, env);
        const bookings = await listGuestBookings(env.DB, guest);
        return jsonRes({ ok: true, guest, bookings }, 201, {
          'Set-Cookie': buildGuestCookieHeader(sessionToken, SESSION_TTL_SEC, { secure: url.protocol === 'https:' }),
        });
      }

      if (path === '/api/guest/auth/login' && method === 'POST') {
        const rl = await checkRateLimit(env.DB, `login:${clientIp(request)}`, 20, 60);
        if (!rl.allowed) return jsonRes({ code: 'RATE_LIMITED', error: 'Too many login attempts' }, 429);
        let parsed;
        try {
          parsed = await readJsonBody(request, 16384);
        } catch (err) {
          return jsonRes({ code: err?.code || 'INVALID_JSON', error: err?.message || 'Invalid JSON' }, err?.status || 400);
        }
        const email = normalizeContactEmail(parsed.json?.email || '');
        const password = String(parsed.json?.password || '');
        const account = await env.DB.prepare('SELECT * FROM guest_accounts WHERE LOWER(email) = ?').bind(email).first();
        if (account && (!account.password_hash || !account.password_salt)) {
          return jsonRes({
            code: 'GOOGLE_ACCOUNT_ONLY',
            error: 'This email uses Google Sign-In. Please click "Continue with Gmail / Google" above.',
          }, 409);
        }
        if (!account || !verifyPasswordPbkdf2(password, account.password_salt, account.password_hash)) {
          return jsonRes({
            code: 'INVALID_CREDENTIALS',
            error: 'Invalid email or password. If you usually sign in with Google, click "Continue with Gmail / Google" above.',
          }, 401);
        }
        await env.DB.prepare('UPDATE guest_accounts SET last_login_at = ? WHERE uid = ?').bind(new Date().toISOString(), account.uid).run();
        const guest = {
          uid: account.uid,
          email: account.email,
          phone: account.phone || '',
          displayName: account.display_name,
          authProvider: account.auth_provider,
        };
        const sessionToken = issueGuestSessionToken(guest, env);
        const bookings = await listGuestBookings(env.DB, guest);
        return jsonRes({ ok: true, guest, bookings }, 200, {
          'Set-Cookie': buildGuestCookieHeader(sessionToken, SESSION_TTL_SEC, { secure: url.protocol === 'https:' }),
        });
      }

      if (path === '/api/guest/auth/logout' && method === 'POST') {
        return jsonRes({ ok: true }, 200, {
          'Set-Cookie': buildGuestCookieHeader('', 0, { secure: url.protocol === 'https:' }),
        });
      }

      if (path === '/api/guest/me' && method === 'GET') {
        const session = readGuestSessionFromRequest(request, env);
        if (!session) return jsonRes({ ok: true, authenticated: false, guest: null, bookings: [] });
        const bookings = await withD1Retry(() => listGuestBookings(env.DB, session));
        const refreshedToken = issueGuestSessionToken(session, env);
        return jsonRes(
          {
            ok: true,
            authenticated: true,
            storageMode: session.provider === 'firebase' ? 'google_appdata_stateless' : 'edge_account',
            guest: session,
            bookings,
          },
          200,
          { 'Set-Cookie': buildGuestCookieHeader(refreshedToken, SESSION_TTL_SEC, { secure: url.protocol === 'https:' }) }
        );
      }

      if (path === '/api/guest/link-pass' && method === 'POST') {
        const rl = await checkRateLimit(env.DB, `link_pass:${clientIp(request)}`, 20, 60);
        if (!rl.allowed) return jsonRes({ code: 'RATE_LIMITED', error: 'Too many link attempts' }, 429);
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

        const row = await env.DB.prepare('SELECT * FROM bookings WHERE UPPER(booking_ref) = ? LIMIT 1').bind(ref).first();
        if (!row) return jsonRes({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found.' }, 404);

        const sessionMatches = Boolean(
          (session.email && row.guest_email && normalizeContactEmail(row.guest_email) === session.email) ||
          (session.phone && row.guest_phone && phonesMatch(row.guest_phone, session.phone))
        );
        if (!sessionMatches && !contactMatches(row, contact)) {
          return jsonRes({ code: 'CONTACT_MISMATCH', error: 'Confirm the phone number or email used on this reservation to link it.' }, 403);
        }
        if (row.guest_uid && row.guest_uid !== session.uid) {
          return jsonRes({ code: 'ALREADY_LINKED_OTHER', error: 'This booking is already linked to a different Guest Hub profile.' }, 409);
        }

        await env.DB.prepare('UPDATE bookings SET guest_uid = ?, updated_at = ? WHERE id = ?')
          .bind(session.uid, new Date().toISOString(), row.id).run();
        return jsonRes({ ok: true, linked: true, bookingRef: row.booking_ref });
      }

      if (path === '/webhooks/pms-sync' && method === 'POST') {
        const rawBytes = new Uint8Array(await request.arrayBuffer());
        const auth = verifyBridgeHeaders(request, rawBytes, env);
        if (!auth.ok) return jsonRes({ code: auth.code, error: auth.error }, auth.status);
        let body;
        try {
          body = JSON.parse(new TextDecoder().decode(rawBytes));
        } catch {
          return jsonRes({ code: 'INVALID_JSON', error: 'Invalid webhook JSON' }, 400);
        }
        const snapshot = body?.snapshot;
        if (!snapshot?.lodgeId) return jsonRes({ code: 'INVALID_SNAPSHOT', error: 'Snapshot missing lodgeId' }, 400);
        const reconciled = await reconcileSnapshotToD1(env.DB, snapshot, 'synced_webhook');
        return jsonRes({ ok: true, ...reconciled });
      }

      if (path === '/api/admin/sync-now' && method === 'POST') {
        const rawBytes = new Uint8Array(await request.arrayBuffer());
        const auth = verifyBridgeHeaders(request, rawBytes, env);
        if (!auth.ok) return jsonRes({ code: auth.code, error: auth.error }, auth.status);
        const results = await syncAllHotelsFromPms(env, rawFetch);
        const drained = await drainRetryQueue(env, rawFetch);
        return jsonRes({ ok: true, synced: results, retryQueueDrained: drained });
      }

      if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        const assetRes = await env.ASSETS.fetch(request);
        const contentType = (assetRes.headers.get('content-type') || '').toLowerCase();
        const isHtml = contentType.includes('text/html');
        return withSecurityHeaders(assetRes, { isHtml });
      }
      return jsonRes({ code: 'NOT_FOUND', error: 'Route not found' }, 404);
      } catch (err) {
        if (path.startsWith('/api/') || path.startsWith('/webhooks/')) {
          return jsonRes({ code: 'INTERNAL_ERROR', error: 'Unexpected server error. Please try again.' }, 500);
        }
        return new Response('Unexpected server error', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    },

    async scheduled(event, env, ctx) {
      const work = (async () => {
        await syncAllHotelsFromPms(env, rawFetch);
        await drainRetryQueue(env, rawFetch);
        const cutoffSec = Math.floor(Date.now() / 1000) - 3600;
        await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(cutoffSec).run().catch(() => {});
      })();
      if (ctx?.waitUntil) ctx.waitUntil(work);
      else await work;
    },

    async queue(batch, env) {
      for (const message of batch.messages || []) {
        try {
          const job = message.body || {};
          let handled = false;
          if (job.jobType === 'PMS_RESYNC' && job.hotelId) {
            const snap = await fetchPmsSnapshot(env, job.hotelId, rawFetch);
            if (snap.ok && snap.data?.rooms) {
              await reconcileSnapshotToD1(env.DB, snap.data, 'synced_queue');
              handled = true;
            }
          } else if (job.jobType === 'STAFF_EMAIL_RETRY' && job.hotelId) {
            const hotel = await env.DB.prepare('SELECT * FROM hotels WHERE id = ?').bind(job.hotelId).first();
            const emailRes = await sendStaffBookingEmail(
              env,
              env.DB,
              job.payload?.booking || {},
              hotel,
              job.payload?.eventKind || 'NEW_BOOKING',
              rawFetch
            );
            handled = emailRes?.status !== 'failed' && !String(emailRes?.status || '').startsWith('http_');
          }
          if (handled) {
            if (job.jobId && env.DB) {
              await env.DB.prepare("UPDATE sync_retry_queue SET status = 'completed', updated_at = ? WHERE id = ?")
                .bind(new Date().toISOString(), String(job.jobId)).run().catch(() => {});
            }
            message.ack();
            continue;
          }
          message.retry();
        } catch {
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
