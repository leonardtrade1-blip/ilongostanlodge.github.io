import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker, pruneUnusedServerData } from '../src/worker.js';
import { signBridgeHeaders } from '../src/lib/pmsBridge.js';
import {
  todayUtcIso,
  hotelBusinessDayEatIso,
  getHotelBusinessDayInfo,
  getBookingLateNightInfo,
  STANDARD_CHECK_IN_TIME,
  STANDARD_CHECK_OUT_TIME,
  addDaysIso,
  reconcileSnapshotToD1,
} from '../src/lib/availability.js';
import { issueGuestSessionToken, buildGuestCookieHeader } from '../src/lib/guestAuth.js';
import { checkRateLimit } from '../src/lib/rateLimit.js';
import { generateBookingConfirmationPdf, buildBookingQrPayload } from '../src/lib/bookingPdf.js';
import {
  resetEmailTokenCache,
  sendGuestBookingPdfEmail,
  buildGuestBookingEmailText,
  buildGuestBookingEmailHtml,
  sendStaffBookingEmail,
  handleInboundEmailMessage,
} from '../src/lib/emailService.js';
import { computeBookingLifecycle, nextTransitionMs, mergeBookingRecords } from '../src/lib/bookingLifecycle.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeD1Shim(sqlite) {
  function makePrepared(sqlText, params = []) {
    return {
      bind(...args) {
        return makePrepared(sqlText, args);
      },
      async first() {
        const stmt = sqlite.prepare(sqlText);
        const row = stmt.get(...params);
        return row ?? null;
      },
      async all() {
        const stmt = sqlite.prepare(sqlText);
        const results = stmt.all(...params);
        return { results, success: true };
      },
      async run() {
        const stmt = sqlite.prepare(sqlText);
        const info = stmt.run(...params);
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
      },
      _sql: sqlText,
      _params: params,
    };
  }

  return {
    prepare(sqlText) {
      return makePrepared(sqlText, []);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const s of stmts) {
          out.push(await s.run());
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function makeTestEnv(t, { pmsHandler } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0001_initial_schema.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0002_seed_hotels.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0003_hardening.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0004_single_booking_email.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0005_guest_history_lifecycle.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0006_checkout_invoice_tracking.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0007_query_plan_indexes.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0008_com_admin_hub.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0009_archive_daily_staging.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0010_booking_amendments.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/0011_booking_modes_and_membership.sql'), 'utf8'));

  const db = makeD1Shim(sqlite);
  const bridgeSecret = 'test-bridge-secret-32-bytes-long-abc123';
  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: bridgeSecret,
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com',
  };

  const pmsCalls = [];
  const rawFetch = async (url, init = {}) => {
    const u = String(url);
    pmsCalls.push({ url: u, method: init.method || 'GET', body: init.body });
    if (pmsHandler) return pmsHandler(u, init);
    return Response.json({ ok: true });
  };

  const worker = createWebsiteWorker({ rawFetch });
  const ctx = { waitUntil(p) { Promise.resolve(p).catch(() => {}); } };
  return { sqlite, db, env, worker, ctx, pmsCalls, bridgeSecret };
}

test('Guardrail #1: D1 availability range queries strictly use composite SQL indexes (zero full table scan)', async t => {
  const { sqlite } = makeTestEnv(t);
  const plan1 = sqlite.prepare(
    "EXPLAIN QUERY PLAN SELECT DISTINCT room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available'"
  ).all('lodge3', '2027-06-10', '2027-06-15');
  const detail1 = plan1.map(r => r.detail).join(' | ');
  assert.ok(detail1.includes('idx_avail_hotel_date') || detail1.includes('idx_avail_hotel_type_date'), `Expected composite index in plan, got: ${detail1}`);
  assert.equal(detail1.includes('SCAN availability_calendar'), false, `Unexpected full table scan: ${detail1}`);

  const plan2 = sqlite.prepare(
    "EXPLAIN QUERY PLAN SELECT room_id FROM availability_calendar WHERE hotel_id = ? AND room_type_id = ? AND date >= ? AND date < ? AND status != 'available'"
  ).all('lodge3', 'lodge3-standard', '2027-06-10', '2027-06-15');
  const detail2 = plan2.map(r => r.detail).join(' | ');
  assert.ok(detail2.includes('idx_avail_hotel_type_date'), `Expected idx_avail_hotel_type_date in plan, got: ${detail2}`);
});

test('Guardrail #2: Checkout locks PMS live BEFORE D1 commit, handles 409 conflicts, and fails closed when PMS is down', async t => {
  let pmsShouldFail503 = false;
  let lockedRooms = new Set();

  const { worker, env, ctx, sqlite } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (pmsShouldFail503) {
        return Response.json({ code: 'DOWN', error: 'PMS offline' }, { status: 503 });
      }
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        const key = `${body.roomId || 'l3r1'}:${body.checkInDate}`;
        if (lockedRooms.has(key)) {
          return Response.json({
            ok: false,
            locked: false,
            code: 'ROOM_UNAVAILABLE',
            error: 'Room already reserved in PMS',
            availableRoomIds: ['l3r3'],
          }, { status: 409 });
        }
        lockedRooms.add(key);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: body.roomId || 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 2,
          totalQuotedPrice: 80000,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        lockedRooms.clear();
        return Response.json({ ok: true, cancelled: true });
      }
      return Response.json({ ok: true });
    },
  });

  // 1. Fail closed when PMS is unreachable (D1 stays clean)
  pmsShouldFail503 = true;
  const failRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
    body: JSON.stringify({
      idempotencyKey: 'idem-fail-1',
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: '2027-08-01',
      checkOutDate: '2027-08-03',
      guestName: 'Fail Guest',
      guestPhone: '0744111222',
    }),
  }), env, ctx);
  assert.equal(failRes.status, 503);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM bookings').get().c, 0);

  // 2. Successful booking locks PMS first then writes D1 + availability_calendar
  pmsShouldFail503 = false;
  const okReqPayload = {
    idempotencyKey: 'idem-ok-1',
    hotelSlug: 'dodoma',
    roomId: 'l3r1',
    checkInDate: '2027-08-01',
    checkOutDate: '2027-08-03',
    guestName: 'Amina Juma',
    guestPhone: '0744111222',
    guestEmail: 'amina@example.com',
  };
  const okRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
    body: JSON.stringify(okReqPayload),
  }), env, ctx);
  assert.equal(okRes.status, 201);
  const okData = await okRes.json();
  assert.equal(okData.booking.roomName, 'DO-640');
  assert.equal(okData.booking.totalTzs, 80000);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE room_id = 'l3r1'").get().c, 2);

  // 3. Idempotent retry returns 200 without duplicating
  const idempRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
    body: JSON.stringify(okReqPayload),
  }), env, ctx);
  assert.equal(idempRes.status, 200);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM bookings').get().c, 1);

  // 4. Conflicting second booking returns 409 ROOM_UNAVAILABLE
  const conflictRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.5' },
    body: JSON.stringify({ ...okReqPayload, idempotencyKey: 'idem-conflict-2' }),
  }), env, ctx);
  assert.equal(conflictRes.status, 409);
  const conflictData = await conflictRes.json();
  assert.equal(conflictData.code, 'ROOM_UNAVAILABLE');
  assert.deepEqual(conflictData.availableRoomIds, ['l3r3']);

  // 5. Lookup & Cancellation frees availability_calendar
  const lookupRes = await worker.fetch(new Request(
    `https://web.test/api/bookings/lookup?ref=${encodeURIComponent(okData.booking.bookingRef)}&contact=0744111222`
  ), env, ctx);
  assert.equal(lookupRes.status, 200);

  const cancelRes = await worker.fetch(new Request(
    `https://web.test/api/bookings/${encodeURIComponent(okData.booking.bookingRef)}/cancel`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact: '0744111222' }),
    }
  ), env, ctx);
  assert.equal(cancelRes.status, 200);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE room_id = 'l3r1'").get().c, 0);
});

test('Guest Portal Auth & PMS Sync Webhook HMAC security work end-to-end', async t => {
  const { worker, env, ctx, sqlite, bridgeSecret } = makeTestEnv(t);

  // 1. Custom password registration/login are disabled (Gmail-only); verify stateless Gmail cookie session + /api/guest/me
  const regDisabled = await worker.fetch(new Request('https://web.test/api/guest/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.8.7.6' },
    body: JSON.stringify({
      email: 'traveler@example.com',
      phone: '0755123456',
      displayName: 'Grace Mwamba',
      password: 'Password123!',
    }),
  }), env, ctx);
  assert.equal(regDisabled.status, 410);
  assert.equal((await regDisabled.json()).code, 'GMAIL_SIGNIN_ONLY');

  const gmailToken = issueGuestSessionToken({
    uid: 'fb:grace-mwamba',
    email: 'traveler@example.com',
    phone: '0755123456',
    displayName: 'Grace Mwamba',
    authProvider: 'firebase',
    emailVerified: true,
  }, env);
  const cookieHeader = buildGuestCookieHeader(gmailToken, 2592000).split(';')[0] || '';
  assert.ok(cookieHeader.startsWith('ilongostan_guest_session='));

  const meRes = await worker.fetch(new Request('https://web.test/api/guest/me', {
    headers: { Cookie: cookieHeader },
  }), env, ctx);
  assert.equal(meRes.status, 200);
  const meRefreshCookie = meRes.headers.get('set-cookie') || '';
  assert.match(meRefreshCookie, /Max-Age=2592000/);
  const meJson = await meRes.json();
  assert.equal(meJson.authenticated, true);
  assert.equal(meJson.guest.email, 'traveler@example.com');

  // 2. Reject forged webhook
  const badHook = await worker.fetch(new Request('https://web.test/webhooks/pms-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshot: { lodgeId: 'lodge2' } }),
  }), env, ctx);
  assert.equal(badHook.status, 401);

  // 3. Accept signed PMS->Website webhook & update Mbeya (lodge2) availability_calendar
  const snapBody = JSON.stringify({
    event: 'PMS_AVAILABILITY_DELTA',
    snapshot: {
      lodgeId: 'lodge2',
      currentBusinessDay: '2027-09-01',
      epoch: 5,
      seq: 42,
      rooms: [{ id: 'l2r6', name: 'RX z92', price: 25000, floor: 'Main Floor', isOoo: false }],
      occupiedRanges: [{ roomId: 'l2r6', checkInDate: '2027-09-01', checkOutDate: '2027-09-04', kind: 'in_house_folio' }],
    },
  });
  const sigHeaders = signBridgeHeaders({ method: 'POST', pathname: '/webhooks/pms-sync', rawBody: snapBody, secret: bridgeSecret });
  const goodHook = await worker.fetch(new Request('https://web.test/webhooks/pms-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...sigHeaders },
    body: snapBody,
  }), env, ctx);
  assert.equal(goodHook.status, 200);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE hotel_id = 'lodge2' AND room_id = 'l2r6'").get().c, 3);
});

test('Cloudflare .com readiness: www canonical 301 redirect and dynamic host-aware robots.txt + sitemap.xml', async t => {
  const { worker, env, ctx } = makeTestEnv(t);
  const domainEnv = { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com' };

  const wwwRes = await worker.fetch(new Request('https://www.ilongostanlodge.com/dodoma.html?tab=rooms'), domainEnv, ctx);
  assert.equal(wwwRes.status, 301);
  assert.equal(wwwRes.headers.get('location'), 'https://ilongostanlodge.com/dodoma.html?tab=rooms');

  const robotsRes = await worker.fetch(new Request('https://ilongostanlodge.com/robots.txt'), domainEnv, ctx);
  assert.equal(robotsRes.status, 200);
  const robotsText = await robotsRes.text();
  assert.match(robotsText, /Sitemap:\s*https:\/\/ilongostanlodge\.com\/sitemap\.xml/);

  const sitemapRes = await worker.fetch(new Request('https://ilongostanlodge.com/sitemap.xml'), domainEnv, ctx);
  assert.equal(sitemapRes.status, 200);
  const sitemapText = await sitemapRes.text();
  assert.match(sitemapText, /<loc>https:\/\/ilongostanlodge\.com\/dodoma<\/loc>/);
  assert.match(sitemapText, /<loc>https:\/\/ilongostanlodge\.com\/mbeya<\/loc>/);
  assert.match(sitemapText, /<loc>https:\/\/ilongostanlodge\.com\/dar<\/loc>/);
  assert.match(sitemapText, /<loc>https:\/\/ilongostanlodge\.com\/portal<\/loc>/);
});

test('Guest receipts include address, WhatsApp, tier name, ETA updates, pass linking, and Mbeya/Dar explorer metadata', async t => {
  const arrivalCalls = [];
  const { worker, env, ctx } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: 'l3r2',
          roomName: 'DO-J9',
          pricePerNight: 50000,
          nights: 2,
          totalQuotedPrice: 100000,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        arrivalCalls.push(JSON.parse(init.body));
        return Response.json({ ok: true, updated: true });
      }
      return Response.json({ ok: true });
    },
  });

  // 1. Anonymous booking returns complete digital receipt fields
  const bookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.1' },
    body: JSON.stringify({
      idempotencyKey: 'idem-receipt-1',
      hotelSlug: 'dodoma',
      roomId: 'l3r2',
      checkInDate: '2027-10-01',
      checkOutDate: '2027-10-03',
      guestName: 'Neema Kelvin',
      guestPhone: '0744998877',
      expectedArrivalTime: '14:00',
    }),
  }), env, ctx);
  assert.equal(bookRes.status, 201);
  const bookJson = await bookRes.json();
  assert.equal(bookJson.booking.hotelAddress, 'Dodoma, Tanzania');
  assert.equal(bookJson.booking.hotelWhatsapp, '255744306626');
  assert.equal(bookJson.booking.roomTypeName, 'Executive Suite');
  assert.equal(bookJson.booking.guestName, 'Neema Kelvin');

  const ref = bookJson.booking.bookingRef;

  // 2. Anonymous ETA update syncs to PMS & updates D1 lookup
  const etaRes = await worker.fetch(new Request(`https://web.test/api/bookings/${encodeURIComponent(ref)}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact: '0744998877', expectedArrivalTime: '17:45' }),
  }), env, ctx);
  assert.equal(etaRes.status, 200);
  assert.equal(arrivalCalls.length, 1);
  assert.equal(arrivalCalls[0].mode, 'update_arrival');
  assert.equal(arrivalCalls[0].expectedArrivalTime, '17:45');

  const lookupRes = await worker.fetch(new Request(`https://web.test/api/bookings/lookup?ref=${encodeURIComponent(ref)}&contact=0744998877`), env, ctx);
  assert.equal(lookupRes.status, 200);
  const lookupJson = await lookupRes.json();
  assert.equal(lookupJson.booking.expectedArrivalTime, '17:45');
  assert.equal(lookupJson.booking.hotelWhatsapp, '255744306626');

  // 3. Link-pass rejects unauthenticated & mismatched contact, then links after sign-in with valid contact
  const unauthLink = await worker.fetch(new Request('https://web.test/api/guest/link-pass', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingRef: ref, contact: '0744998877' }),
  }), env, ctx);
  assert.equal(unauthLink.status, 401);

  const neemaToken = issueGuestSessionToken({
    uid: 'fb:neema-hub',
    email: 'neema.hub@gmail.com',
    phone: '0711000222',
    displayName: 'Neema Hub',
    authProvider: 'firebase',
    emailVerified: true,
  }, env);
  const cookie = buildGuestCookieHeader(neemaToken, 3600).split(';')[0];

  const badContactLink = await worker.fetch(new Request('https://web.test/api/guest/link-pass', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ bookingRef: ref, contact: '0700000000' }),
  }), env, ctx);
  assert.equal(badContactLink.status, 403);

  const goodLink = await worker.fetch(new Request('https://web.test/api/guest/link-pass', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ bookingRef: ref, contact: '0744998877' }),
  }), env, ctx);
  assert.equal(goodLink.status, 200);

  const meRes = await worker.fetch(new Request('https://web.test/api/guest/me', { headers: { Cookie: cookie } }), env, ctx);
  const meJson = await meRes.json();
  assert.equal(meJson.bookings.some(b => b.bookingRef === ref), true);

  // 4. Mbeya & Dar availability return full explorer & comparison metadata
  const mbeyaRes = await worker.fetch(new Request('https://web.test/api/hotels/mbeya/availability?checkIn=2027-10-05&checkOut=2027-10-07'), env, ctx);
  assert.equal(mbeyaRes.status, 200);
  const mbeyaJson = await mbeyaRes.json();
  assert.equal(mbeyaJson.tiers.length, 3);
  assert.ok(mbeyaJson.tiers[0].features.length >= 3);
  assert.ok(mbeyaJson.tiers[0].photos.length >= 3);
  assert.ok(mbeyaJson.tiers[0].rooms[0].floor);

  const darRes = await worker.fetch(new Request('https://web.test/api/hotels/dar/availability?checkIn=2027-10-05&checkOut=2027-10-07'), env, ctx);
  assert.equal(darRes.status, 200);
  const darJson = await darRes.json();
  assert.equal(darJson.tiers.length, 3);
  assert.ok(darJson.tiers[2].youtubeId);
});

function signRs256Jwt(payload, privateKey, kid = 'test-kid-1') {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey).toString('base64url');
  return `${header}.${body}.${sig}`;
}

test('Stateless Zero-DB-Strain Firebase Google Sign-In works with zero guest_accounts writes and safe verified-email continuity', async t => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const kid = `test-kid-${crypto.randomUUID()}`;
  const projectId = 'ilongostan-lodge-guests-tz';

  const { worker, env, ctx, sqlite } = makeTestEnv(t, {
    pmsHandler: async (url) => {
      if (String(url).includes('jwk/securetoken@system.gserviceaccount.com')) {
        return Response.json({ keys: [{ ...jwk, kty: 'RSA', alg: 'RS256', use: 'sig', kid }] });
      }
      return Response.json({ ok: true });
    },
  });
  const fbEnv = { ...env, FIREBASE_GUEST_PROJECT_ID: projectId };
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Google Sign-In inserts ZERO rows into D1 guest_accounts
  const token1 = signRs256Jwt({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'google-sub-1001',
    email: 'guest.zero@gmail.com',
    email_verified: true,
    name: 'Amani Safari',
    iat: nowSec - 10,
    auth_time: nowSec - 10,
    exp: nowSec + 3600,
  }, privateKey, kid);

  const authRes = await worker.fetch(new Request('https://web.test/api/guest/auth/firebase', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.1' },
    body: JSON.stringify({ idToken: token1 }),
  }), fbEnv, ctx);
  assert.equal(authRes.status, 200);
  const authJson = await authRes.json();
  assert.equal(authJson.ok, true);
  assert.equal(authJson.storageMode, 'google_appdata_stateless');
  assert.equal(authJson.guest.uid, 'fb:google-sub-1001');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM guest_accounts').get().c, 0);

  const cookieHdr = (authRes.headers.get('set-cookie') || '').split(';')[0];
  assert.match(authRes.headers.get('set-cookie') || '', /Max-Age=2592000/);

  const meRes = await worker.fetch(new Request('https://web.test/api/guest/me', { headers: { Cookie: cookieHdr } }), fbEnv, ctx);
  assert.equal(meRes.status, 200);
  const meJson = await meRes.json();
  assert.equal(meJson.authenticated, true);
  assert.equal(meJson.storageMode, 'google_appdata_stateless');
  assert.equal(meJson.guest.provider, 'firebase');

  // 2. Existing legacy edge_password account stays linked on verified Google login without UNIQUE collision
  const legacyUid = 'guest_legacy_1';
  sqlite.prepare(
    "INSERT INTO guest_accounts(uid, auth_provider, email, phone, display_name, password_hash, password_salt, created_at, last_login_at) VALUES(?, 'edge_password', 'legacy@gmail.com', '0744555666', 'Legacy User', 'h', 's', '2026-01-01', '2026-01-01')"
  ).run(legacyUid);

  const verifiedMergeToken = signRs256Jwt({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'google-sub-legacy',
    email: 'legacy@gmail.com',
    email_verified: true,
    name: 'Legacy Google',
    iat: nowSec - 5,
    auth_time: nowSec - 5,
    exp: nowSec + 3600,
  }, privateKey, kid);
  const mergeRes = await worker.fetch(new Request('https://web.test/api/guest/auth/firebase', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.3' },
    body: JSON.stringify({ idToken: verifiedMergeToken }),
  }), fbEnv, ctx);
  assert.equal(mergeRes.status, 200);
  const mergeJson = await mergeRes.json();
  assert.equal(mergeJson.guest.uid, legacyUid);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM guest_accounts').get().c, 1);

  // 3. Unverified Google JWT must NOT hijack existing legacy edge_password uid
  const unverifiedToken = signRs256Jwt({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'attacker-sub',
    email: 'legacy@gmail.com',
    email_verified: false,
    name: 'Attacker',
    iat: nowSec - 5,
    exp: nowSec + 3600,
  }, privateKey, kid);
  const unverifiedRes = await worker.fetch(new Request('https://web.test/api/guest/auth/firebase', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.4' },
    body: JSON.stringify({ idToken: unverifiedToken }),
  }), fbEnv, ctx);
  assert.equal(unverifiedRes.status, 200);
  const unverifiedJson = await unverifiedRes.json();
  assert.equal(unverifiedJson.guest.uid, 'fb:attacker-sub');

  // 4. Expired or forged JWT rejected 401
  const expiredToken = signRs256Jwt({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'google-sub-expired',
    iat: nowSec - 7200,
    exp: nowSec - 60,
  }, privateKey, kid);
  const expRes = await worker.fetch(new Request('https://web.test/api/guest/auth/firebase', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.5' },
    body: JSON.stringify({ idToken: expiredToken }),
  }), fbEnv, ctx);
  assert.equal(expRes.status, 401);

  // 5. Custom password login is permanently disabled (410 GMAIL_SIGNIN_ONLY)
  const gOnlyLogin = await worker.fetch(new Request('https://web.test/api/guest/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.6' },
    body: JSON.stringify({ email: 'googleonly@gmail.com', password: 'SomePassword' }),
  }), fbEnv, ctx);
  assert.equal(gOnlyLogin.status, 410);
  assert.equal((await gOnlyLogin.json()).code, 'GMAIL_SIGNIN_ONLY');
});

test('Google Drive appDataFolder client (google-vault.js) handles multipart create, media PATCH, deterministic merge, and 401 expiry', async () => {
  const code = fs.readFileSync(path.join(ROOT, 'public/assets/js/google-vault.js'), 'utf8');
  const sessionMap = new Map();
  let storedPrefill = null;
  let storedPasses = [];

  const sandbox = {
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    dispatchEvent: () => {},
    sessionStorage: {
      getItem: k => sessionMap.get(k) ?? null,
      setItem: (k, v) => sessionMap.set(k, String(v)),
      removeItem: k => sessionMap.delete(k),
    },
    IlongostanPass: {
      getGuestPrefill: () => storedPrefill,
      saveGuestPrefill: v => { storedPrefill = v; },
      getDevicePasses: () => storedPasses,
      replaceDevicePasses: list => { storedPasses = list; },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  const vaultApi = sandbox.IlongostanGoogleVault;
  assert.ok(vaultApi);

  const calls = [];
  const emptyListFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    if (String(url).includes('/drive/v3/files?spaces=appDataFolder')) {
      return Response.json({ files: [] });
    }
    if (String(url).includes('/upload/drive/v3/files?uploadType=multipart')) {
      return Response.json({ id: 'drive_file_1', modifiedTime: '2026-12-02T01:00:00Z' });
    }
    if (String(url).includes('/upload/drive/v3/files/drive_file_1?uploadType=media')) {
      return Response.json({ id: 'drive_file_1', modifiedTime: '2026-12-02T01:05:00Z' });
    }
    return Response.json({});
  };

  const emptyLoad = await vaultApi.loadVault('tok_abc', emptyListFetch);
  assert.deepEqual(JSON.parse(JSON.stringify(emptyLoad)), { ok: true, exists: false, fileId: null, vault: null });

  const createSave = await vaultApi.saveVault('tok_abc', {
    profile: { name: 'Amina', phone: '0744306626', email: 'amina@gmail.com', preferredBranch: 'dodoma', defaultGuests: 2 },
    passes: [{ bookingRef: 'ILO-DOD-1' }],
  }, null, emptyListFetch);
  assert.equal(createSave.ok, true);
  assert.equal(createSave.fileId, 'drive_file_1');
  const postCall = calls.find(c => c.url.includes('uploadType=multipart'));
  assert.equal(postCall.method, 'POST');
  assert.match(postCall.body, /"parents":\["appDataFolder"\]/);
  assert.match(postCall.body, /"name":"ilongostan-guest-vault\.json"/);

  const patchSave = await vaultApi.saveVault('tok_abc', { profile: { name: 'Amina K' }, passes: [] }, 'drive_file_1', emptyListFetch);
  assert.equal(patchSave.ok, true);
  const patchCall = calls.find(c => c.url.includes('/upload/drive/v3/files/drive_file_1'));
  assert.equal(patchCall.method, 'PATCH');

  const merged = vaultApi.mergeVaultData(
    {
      updatedAt: '2026-12-02T01:00:00Z',
      profile: { name: 'Remote Guest', phone: '0767000111', preferredBranch: 'mbeya', defaultGuests: 3 },
      passes: [{ bookingRef: 'ILO-MBY-1', status: 'cancelled', savedAt: '2026-12-02T01:00:00Z' }],
    },
    null,
    [{ bookingRef: 'ILO-MBY-1', status: 'confirmed_unpaid', savedAt: '2026-12-02T02:00:00Z' }]
  );
  assert.equal(merged.profile.name, 'Remote Guest');
  assert.equal(merged.profile.preferredBranch, 'mbeya');
  assert.equal(merged.passes.length, 1);
  assert.equal(merged.passes[0].status, 'cancelled');

  vaultApi.saveAccessToken('tok_expired', 'a@gmail.com', 3000);
  assert.equal(vaultApi.getAccessToken(), 'tok_expired');
  const expiredRes = await vaultApi.loadVault('tok_expired', async () => new Response('Unauthorized', { status: 401 }));
  assert.deepEqual(JSON.parse(JSON.stringify(expiredRes)), { ok: false, reason: 'token_expired' });
  assert.equal(vaultApi.getAccessToken(), '');
});

test('Booking input validation, tier-filtered 409 conflicts, and PMS timeout resilience work cleanly', async t => {
  let actionMode = 'ok';
  const { worker, env, ctx } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        if (body.guestName === 'Conflict Test') {
          return Response.json({
            ok: false,
            code: 'ROOM_UNAVAILABLE',
            error: 'Busy',
            availableRoomIds: ['l3r3', 'l3r2'], // l3r3 is standard, l3r2 is executive
          }, { status: 409 });
        }
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: body.roomId || 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 1,
          totalQuotedPrice: 40000,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        if (actionMode === 'throw') throw new Error('ECONNRESET');
        return Response.json({ ok: true, cancelled: true });
      }
      return Response.json({ ok: true });
    },
  });

  const ciFuture = addDaysIso(todayUtcIso(), 20);
  const coFuture = addDaysIso(ciFuture, 2);

  // 1. Past check-in rejected
  const pastRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.1' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      checkInDate: '2020-01-01',
      checkOutDate: '2020-01-03',
      guestName: 'Past Guest',
      guestPhone: '0744111222',
    }),
  }), env, ctx);
  assert.equal(pastRes.status, 400);
  assert.equal((await pastRes.json()).code, 'INVALID_DATES');

  // 2. Invalid optional email rejected
  const badEmailRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.2' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Email Test',
      guestPhone: '0744111222',
      guestEmail: 'not-an-email',
    }),
  }), env, ctx);
  assert.equal(badEmailRes.status, 400);
  assert.equal((await badEmailRes.json()).code, 'INVALID_EMAIL');

  // 3. Unknown roomTypeSlug rejected 400
  const badTierRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.3' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomTypeSlug: 'presidential-penthouse',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Tier Test',
      guestPhone: '0744111222',
    }),
  }), env, ctx);
  assert.equal(badTierRes.status, 400);
  assert.equal((await badTierRes.json()).code, 'INVALID_ROOM_TYPE');

  // 4. Tier-filtered 409 isolates standard vs executive rooms
  const conflictRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.4' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomTypeSlug: 'standard',
      roomId: 'l3r1',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Conflict Test',
      guestPhone: '0744111222',
    }),
  }), env, ctx);
  assert.equal(conflictRes.status, 409);
  const conflictJson = await conflictRes.json();
  assert.deepEqual(conflictJson.availableRoomIds, ['l3r3']);
  assert.equal(conflictJson.otherTierAvailableCount, 1);

  // 5. PMS timeout on cancel returns 503, then succeeds idempotently on second cancel, and blocks arrival after cancel
  const okBook = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.5' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: ciFuture,
      checkOutDate: addDaysIso(ciFuture, 1),
      guestName: 'Timeout Guest',
      guestPhone: '0744111333',
    }),
  }), env, ctx);
  const ref = (await okBook.json()).booking.bookingRef;

  actionMode = 'throw';
  const timeoutCancel = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.6' },
    body: JSON.stringify({ contact: '0744111333' }),
  }), env, ctx);
  assert.equal(timeoutCancel.status, 503);
  assert.equal((await timeoutCancel.json()).code, 'PMS_TEMPORARILY_UNAVAILABLE');

  actionMode = 'ok';
  const c1 = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.7' },
    body: JSON.stringify({ contact: '0744111333' }),
  }), env, ctx);
  assert.equal(c1.status, 200);

  const c2 = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.8' },
    body: JSON.stringify({ contact: '0744111333' }),
  }), env, ctx);
  assert.equal(c2.status, 200);
  assert.equal((await c2.json()).alreadyCancelled, true);

  const postCancelEta = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.9' },
    body: JSON.stringify({ contact: '0744111333', expectedArrivalTime: '18:00' }),
  }), env, ctx);
  assert.equal(postCancelEta.status, 409);
});

test('Heatmap & /api/hotels do not double-count OOO rooms against availability_calendar', async t => {
  const { worker, env, ctx, sqlite } = makeTestEnv(t);
  const today = todayUtcIso();
  const tomorrow = addDaysIso(today, 1);

  sqlite.prepare("UPDATE rooms SET is_ooo = 1 WHERE id = 'l3r1'").run();
  sqlite.prepare(
    "INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at) VALUES('lodge3', 'lodge3-standard', 'l3r1', ?, 'ooo', 'out_of_order', ?)"
  ).run(today, '2026-12-02T00:00:00Z');

  const availRes = await worker.fetch(
    new Request(`https://web.test/api/hotels/dodoma/availability?checkIn=${today}&checkOut=${tomorrow}`),
    env,
    ctx
  );
  assert.equal(availRes.status, 200);
  const availJson = await availRes.json();
  assert.equal(availJson.totalBookableRooms, 16);
  const todayCell = availJson.heatmap.find(h => h.date === today);
  assert.equal(todayCell ? todayCell.availableCount : availJson.totalBookableRooms, 16);

  const hotelsRes = await worker.fetch(new Request('https://web.test/api/hotels'), env, ctx);
  const hotelsJson = await hotelsRes.json();
  const dodoma = hotelsJson.hotels.find(h => h.slug === 'dodoma');
  assert.equal(dodoma.availableTonight, 16);
});

test('HTML assets include COOP popup headers + security headers and legacy aliases return 301', async t => {
  const { worker, env, ctx } = makeTestEnv(t);
  const assetEnv = {
    ...env,
    ASSETS: {
      async fetch() {
        return new Response('<!DOCTYPE html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };

  const htmlRes = await worker.fetch(new Request('https://web.test/portal'), assetEnv, ctx);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');

  const r1 = await worker.fetch(new Request('https://web.test/my-bookings?ref=ILO-1'), assetEnv, ctx);
  assert.equal(r1.status, 301);
  assert.equal(r1.headers.get('location'), 'https://web.test/portal?ref=ILO-1');

  const r2 = await worker.fetch(new Request('https://web.test/dar-es-salaam?checkIn=2027-01-01'), assetEnv, ctx);
  assert.equal(r2.status, 301);
  assert.equal(r2.headers.get('location'), 'https://web.test/dar?checkIn=2027-01-01');
});

test('Pre-Check-In arrival notes, roomFloor, and Vault v2 / Digital Pass Engine work end-to-end', async t => {
  const pmsPayloads = [];
  const { worker, env, ctx } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: 'l3r6',
          roomName: 'DO-75',
          pricePerNight: 60000,
          nights: 2,
          totalQuotedPrice: 120000,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        pmsPayloads.push(JSON.parse(init.body));
        return Response.json({ ok: true, updated: true });
      }
      return Response.json({ ok: true });
    },
  });

  // 1. Authenticate guest via Gmail session & book room l3r6 (First Floor)
  const vipToken = issueGuestSessionToken({
    uid: 'fb:baraka-juma',
    email: 'vip@example.com',
    phone: '0744777888',
    displayName: 'Baraka Juma',
    authProvider: 'firebase',
    emailVerified: true,
  }, env);
  const cookie = buildGuestCookieHeader(vipToken, 3600).split(';')[0];

  const ciFuture = addDaysIso(todayUtcIso(), 15);
  const coFuture = addDaysIso(ciFuture, 2);
  const bookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'CF-Connecting-IP': '10.3.0.2' },
    body: JSON.stringify({
      idempotencyKey: 'idem-floor-precheckin-1',
      hotelSlug: 'dodoma',
      roomId: 'l3r6',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Baraka Juma',
      guestPhone: '0744777888',
      guestEmail: 'vip@example.com',
      guestsCount: 2,
    }),
  }), env, ctx);
  assert.equal(bookRes.status, 201);
  const bookJson = await bookRes.json();
  assert.equal(bookJson.booking.roomFloor, 'First Floor');

  const ref = bookJson.booking.bookingRef;

  // 2. Express Pre-Check-In updates ETA, specialRequests, and guestsCount in D1 + PMS
  const prepRes = await worker.fetch(new Request(`https://web.test/api/bookings/${encodeURIComponent(ref)}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      expectedArrivalTime: '19:30',
      specialRequests: 'Arrival: Flight | Parking (T 412 DKL) | Quiet Floor',
      guestsCount: 3,
    }),
  }), env, ctx);
  assert.equal(prepRes.status, 200);
  const prepJson = await prepRes.json();
  assert.equal(prepJson.expectedArrivalTime, '19:30');
  assert.equal(prepJson.guestsCount, 3);
  assert.match(prepJson.specialRequests, /Parking \(T 412 DKL\)/);
  assert.equal(pmsPayloads.length, 1);
  assert.equal(pmsPayloads[0].mode, 'update_arrival');
  assert.equal(pmsPayloads[0].expectedArrivalTime, '19:30');

  // 3. Invalid ETA rejected 400
  const badEtaRes = await worker.fetch(new Request(`https://web.test/api/bookings/${encodeURIComponent(ref)}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ expectedArrivalTime: '99:99' }),
  }), env, ctx);
  assert.equal(badEtaRes.status, 400);

  // 4. /api/guest/me returns roomFloor, updated ETA, and specialRequests
  const meRes = await worker.fetch(new Request('https://web.test/api/guest/me', { headers: { Cookie: cookie } }), env, ctx);
  const meJson = await meRes.json();
  const stay = meJson.bookings.find(b => b.bookingRef === ref);
  assert.equal(stay.roomFloor, 'First Floor');
  assert.equal(stay.expectedArrivalTime, '19:30');
  assert.equal(stay.guestsCount, 3);

  // 5. Google Vault v2 + QR Pass Engine sandbox check
  const localMap = new Map();
  const sessionMap = new Map();
  const passCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/qr-pass.js'), 'utf8');
  const vaultCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/google-vault.js'), 'utf8');
  const sandbox = {
    Date, Math, JSON, Number, String, Boolean, Array, Map, Set, Object,
    Intl,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    dispatchEvent: () => {},
    document: { createElement: () => ({}), body: { appendChild: () => {}, removeChild: () => {} } },
    localStorage: {
      getItem: k => localMap.get(k) ?? null,
      setItem: (k, v) => localMap.set(k, String(v)),
      removeItem: k => localMap.delete(k),
    },
    sessionStorage: {
      getItem: k => sessionMap.get(k) ?? null,
      setItem: (k, v) => sessionMap.set(k, String(v)),
      removeItem: k => sessionMap.delete(k),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(passCode, sandbox);
  vm.runInContext(vaultCode, sandbox);

  const pApi = sandbox.IlongostanPass;
  const vApi = sandbox.IlongostanGoogleVault;
  pApi.saveGuestPrefill({
    name: 'Baraka Juma',
    phone: '0744777888',
    nationality: 'Tanzanian',
    idType: 'National ID (NIDA)',
    idNumber: '19900101-12345',
    bedPreference: 'King Bed',
    floorPreference: 'Upper Floor (Quiet / Skyline)',
    climatePreference: 'Pre-Cool AC Before Arrival',
    vehiclePlate: 'T 412 DKL',
  });
  const preRec = pApi.savePreCheckin(ref, {
    eta: '19:30',
    houseRulesAccepted: true,
    signatureText: 'Baraka Juma',
    completedAt: '2026-12-02T10:00:00Z',
  });
  const readiness = pApi.computeCheckinReadiness(stay, pApi.getGuestPrefill(), preRec);
  assert.equal(readiness.pct, 100);
  assert.equal(readiness.ready, true);

  const notes = pApi.composePreferenceNotes(pApi.getGuestPrefill());
  assert.match(notes, /Bed: King Bed/);
  assert.match(notes, /Parking Vehicle: T 412 DKL/);

  pApi.toggleSavedBranch('dodoma');
  pApi.saveCompanions([{ name: 'Amina Juma', relationship: 'Spouse / Partner' }]);

  const folioHtml = pApi.buildFolioHtml(stay, preRec, pApi.getGuestPrefill());
  assert.match(folioHtml, /Express Pre-Check-In Complete/);
  assert.match(folioHtml, /TZS 120,000/);

  const mergedV2 = vApi.mergeVaultData(
    {
      version: 1,
      updatedAt: '2026-12-01T00:00:00Z',
      profile: { name: 'Remote Old', preferredBranch: 'mbeya' },
      passes: [],
    },
    pApi.getGuestPrefill(),
    [stay],
    {
      localCompanions: pApi.getCompanions(),
      localSavedBranches: pApi.getSavedBranches(),
      localCheckins: pApi.getPreCheckinMap(),
      localActivity: [{ title: 'Test Event', timestamp: '2026-12-02T01:00:00Z' }],
    }
  );
  assert.equal(mergedV2.version, 3);
  assert.equal(mergedV2.profile.bedPreference, 'King Bed');
  assert.equal(mergedV2.companions.length, 1);
  assert.deepEqual(Array.from(mergedV2.savedBranches), ['dodoma']);
  assert.equal(mergedV2.checkins[ref].signatureText, 'Baraka Juma');
});

test('Hardening #1: Unverified edge_password accounts cannot access, link, or mutate another guest booking by email/phone', async t => {
  const { worker, env, ctx } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 1,
          totalQuotedPrice: 40000,
        });
      }
      return Response.json({ ok: true, cancelled: true, updated: true });
    },
  });

  const ciFuture = addDaysIso(todayUtcIso(), 18);
  const coFuture = addDaysIso(ciFuture, 1);

  // Victim books anonymously with victim@gmail.com + 0744000111
  const victimBook = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.0.1' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Victim Guest',
      guestPhone: '0744000111',
      guestEmail: 'victim@gmail.com',
    }),
  }), env, ctx);
  assert.equal(victimBook.status, 201);
  const victimRef = (await victimBook.json()).booking.bookingRef;

  // Attacker presents an unverified edge_password session token using a throwaway email and victim phone
  const attackerToken = issueGuestSessionToken({
    uid: 'attacker_uid',
    email: 'attacker@example.com',
    phone: '0744000111',
    provider: 'edge_password',
    displayName: 'Attacker',
  }, env);
  const attackerCookie = buildGuestCookieHeader(attackerToken, 3600).split(';')[0];

  // Attacker sees zero bookings belonging to victim phone
  const attackerMe = await worker.fetch(new Request('https://web.test/api/guest/me', {
    headers: { Cookie: attackerCookie },
  }), env, ctx);
  const attackerMeJson = await attackerMe.json();
  assert.equal(attackerMeJson.bookings.length, 0);

  // Attacker cannot update ETA or cancel using only unverified session
  const evilEta = await worker.fetch(new Request(`https://web.test/api/bookings/${victimRef}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: attackerCookie },
    body: JSON.stringify({ expectedArrivalTime: '22:00' }),
  }), env, ctx);
  assert.equal(evilEta.status, 401);

  const evilCancel = await worker.fetch(new Request(`https://web.test/api/bookings/${victimRef}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: attackerCookie },
    body: JSON.stringify({ reason: 'Unauthorized hijack' }),
  }), env, ctx);
  assert.equal(evilCancel.status, 401);

  // Attacker claiming victim@gmail.com via unverified edge_password cannot link without confirming contact
  const edgeToken = issueGuestSessionToken({
    uid: 'edge_fake_uid',
    email: 'victim@gmail.com',
    emailVerified: true, // MUST be stripped by issueGuestSessionToken for non-firebase providers
    phone: '0744000111',
    provider: 'edge_password',
    displayName: 'Spoof',
  }, env);
  const spoofCookie = buildGuestCookieHeader(edgeToken, 3600).split(';')[0];
  const spoofMe = await worker.fetch(new Request('https://web.test/api/guest/me', { headers: { Cookie: spoofCookie } }), env, ctx);
  assert.equal((await spoofMe.json()).bookings.length, 0);

  // Verified Firebase Google user with matching verified email CAN see & update victimRef
  const fbToken = issueGuestSessionToken({
    uid: 'fb_victim_uid',
    email: 'victim@gmail.com',
    emailVerified: true,
    provider: 'firebase',
    displayName: 'Victim Google',
  }, env);
  const fbCookie = buildGuestCookieHeader(fbToken, 3600).split(';')[0];
  const fbMe = await worker.fetch(new Request('https://web.test/api/guest/me', { headers: { Cookie: fbCookie } }), env, ctx);
  const fbMeJson = await fbMe.json();
  assert.equal(fbMeJson.bookings.length, 1);
  assert.equal(fbMeJson.bookings[0].bookingRef, victimRef);

  const fbEta = await worker.fetch(new Request(`https://web.test/api/bookings/${victimRef}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: fbCookie },
    body: JSON.stringify({ expectedArrivalTime: '21:15' }),
  }), env, ctx);
  assert.equal(fbEta.status, 200);
});

test('Hardening #2: CSRF Sec-Fetch-Site, foreign Origin, and non-JSON Content-Type are rejected', async t => {
  const { worker, env, ctx } = makeTestEnv(t);

  const crossSite = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({}),
  }), env, ctx);
  assert.equal(crossSite.status, 403);
  assert.equal((await crossSite.json()).code, 'CSRF_FORBIDDEN');

  const foreignOrigin = await worker.fetch(new Request('https://web.test/api/guest/auth/logout', {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
  }), env, ctx);
  assert.equal(foreignOrigin.status, 403);
  assert.equal((await foreignOrigin.json()).code, 'CSRF_FORBIDDEN');

  const wrongMime = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  }), env, ctx);
  assert.equal(wrongMime.status, 415);
  assert.equal((await wrongMime.json()).code, 'UNSUPPORTED_MEDIA_TYPE');
});

test('Hardening #3: Idempotency conflict 409, room-in-tier 400, and compensating PMS rollback on D1 failure', async t => {
  const canceledPayloads = [];
  const { worker, env, ctx } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: body.roomId || 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 1,
          totalQuotedPrice: 40000,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        canceledPayloads.push(JSON.parse(init.body));
        return Response.json({ ok: true, cancelled: true });
      }
      return Response.json({ ok: true });
    },
  });

  const ciFuture = addDaysIso(todayUtcIso(), 22);
  const coFuture = addDaysIso(ciFuture, 1);

  // 1. Mismatched roomId for tier (l3r2 is executive, not standard) -> 400 INVALID_ROOM_FOR_TIER
  const badRoomTier = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.1.1' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomTypeSlug: 'standard',
      roomId: 'l3r2',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Wrong Tier Room',
      guestPhone: '0744333444',
    }),
  }), env, ctx);
  assert.equal(badRoomTier.status, 400);
  assert.equal((await badRoomTier.json()).code, 'INVALID_ROOM_FOR_TIER');

  // 2. First booking with idempotencyKey succeeds; different dates/branch with same key returns 409 IDEMPOTENCY_CONFLICT
  const idemKey = 'idem-conflict-check-1';
  const ok1 = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.1.2' },
    body: JSON.stringify({
      idempotencyKey: idemKey,
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Idem Guest',
      guestPhone: '0744333555',
    }),
  }), env, ctx);
  assert.equal(ok1.status, 201);

  const conflictRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.1.3' },
    body: JSON.stringify({
      idempotencyKey: idemKey,
      hotelSlug: 'mbeya',
      roomId: 'l2r1',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Idem Guest',
      guestPhone: '0744333555',
    }),
  }), env, ctx);
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).code, 'IDEMPOTENCY_CONFLICT');

  // 3. Simulated D1 batch failure after PMS lock triggers compensating PMS rollback
  const brokenEnv = {
    ...env,
    DB: {
      prepare: (...args) => env.DB.prepare(...args),
      batch: async () => { throw new Error('D1_ERROR_DISK_FULL_SIMULATED'); },
    },
  };
  const rollbackRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.1.4' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: addDaysIso(ciFuture, 5),
      checkOutDate: addDaysIso(ciFuture, 6),
      guestName: 'Rollback Guest',
      guestPhone: '0744333666',
    }),
  }), brokenEnv, ctx);
  assert.equal(rollbackRes.status, 503);
  assert.equal((await rollbackRes.json()).code, 'BOOKING_STORAGE_UNAVAILABLE');
  assert.equal(canceledPayloads.length, 1);
  assert.equal(canceledPayloads[0].mode, 'cancel');
});

test('Hardening #4: Bridge nonce replay protection and monotonic (pms_epoch, pms_seq) stale-snapshot guard', async t => {
  const { worker, env, ctx, db, bridgeSecret } = makeTestEnv(t);

  const payload = JSON.stringify({
    snapshot: {
      lodgeId: 'lodge3',
      epoch: 10,
      seq: 50,
      businessDay: '2026-12-02',
      rooms: [],
      occupiedRanges: [],
    },
  });
  const hdrs = signBridgeHeaders({
    method: 'POST',
    pathname: '/webhooks/pms-sync',
    rawBody: payload,
    secret: bridgeSecret,
  });

  const first = await worker.fetch(new Request('https://web.test/webhooks/pms-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...hdrs },
    body: payload,
  }), env, ctx);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).ok, true);

  // Replay exact same nonce -> rejected 401 BRIDGE_NONCE_REPLAYED
  const replay = await worker.fetch(new Request('https://web.test/webhooks/pms-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...hdrs },
    body: payload,
  }), env, ctx);
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).code, 'BRIDGE_NONCE_REPLAYED');

  // Admin /api/admin/sync-now also enforces replay protection
  const adminHdrs = signBridgeHeaders({
    method: 'POST',
    pathname: '/api/admin/sync-now',
    rawBody: '',
    secret: bridgeSecret,
  });
  const adminOk = await worker.fetch(new Request('https://web.test/api/admin/sync-now', {
    method: 'POST',
    headers: adminHdrs,
  }), env, ctx);
  assert.equal(adminOk.status, 200);
  const adminReplay = await worker.fetch(new Request('https://web.test/api/admin/sync-now', {
    method: 'POST',
    headers: adminHdrs,
  }), env, ctx);
  assert.equal(adminReplay.status, 401);
  assert.equal((await adminReplay.json()).code, 'BRIDGE_NONCE_REPLAYED');

  // Monotonic guard: older (epoch=10, seq=49) or lower epoch (epoch=9, seq=999) ignored without overwrite
  const staleSeq = await reconcileSnapshotToD1(db, {
    lodgeId: 'lodge3',
    epoch: 10,
    seq: 49,
    currentBusinessDay: '2026-12-02',
    rooms: [],
    occupiedRanges: [],
  });
  assert.equal(staleSeq.skipped, true);
  assert.equal(staleSeq.reason, 'stale_snapshot');

  const staleEpoch = await reconcileSnapshotToD1(db, {
    lodgeId: 'lodge3',
    epoch: 9,
    seq: 999,
    currentBusinessDay: '2026-12-02',
    rooms: [],
    occupiedRanges: [],
  });
  assert.equal(staleEpoch.skipped, true);
  assert.equal(staleEpoch.reason, 'stale_snapshot');

  const newerSeq = await reconcileSnapshotToD1(db, {
    lodgeId: 'lodge3',
    epoch: 10,
    seq: 51,
    currentBusinessDay: '2026-12-02',
    rooms: [],
    occupiedRanges: [],
  });
  assert.equal(Boolean(newerSeq.skipped), false);
});

test('Hardening #5: Atomic rate limiter returns Retry-After 429; CSP, canonical redirect, XML escaping, and 404 fallback work', async t => {
  const { worker, env, ctx, db } = makeTestEnv(t);

  // 1. Atomic rate limit direct check
  const fixedNow = 1_800_000_010;
  for (let i = 0; i < 3; i++) {
    const r = await checkRateLimit(db, 'test:bucket', 3, 60, fixedNow);
    assert.equal(r.allowed, true);
  }
  const blocked = await checkRateLimit(db, 'test:bucket', 3, 60, fixedNow);
  assert.equal(blocked.allowed, false);
  assert.ok(Number.isInteger(blocked.retryAfterSec) && blocked.retryAfterSec >= 1);

  // 2. Endpoint 429 includes numeric Retry-After header (lookup rate limit: 25/min)
  for (let i = 0; i < 25; i++) {
    await worker.fetch(new Request('https://web.test/api/bookings/lookup?ref=ILO-NONE&contact=0700000000', {
      headers: { 'CF-Connecting-IP': '10.9.5.5' },
    }), env, ctx);
  }
  const rate429 = await worker.fetch(new Request('https://web.test/api/bookings/lookup?ref=ILO-NONE&contact=0700000000', {
    headers: { 'CF-Connecting-IP': '10.9.5.5' },
  }), env, ctx);
  assert.equal(rate429.status, 429);
  assert.ok(Number(rate429.headers.get('retry-after')) >= 1);

  // 3. Canonical .workers.dev -> .com 301 redirect
  const canonEnv = { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com' };
  const redir = await worker.fetch(new Request('https://ilongostan-lodge-web.ilongostanlodge.workers.dev/dodoma?checkIn=2027-01-01'), canonEnv, ctx);
  assert.equal(redir.status, 301);
  assert.equal(redir.headers.get('location'), 'https://ilongostanlodge.com/dodoma?checkIn=2027-01-01');

  // 4. XML escaping on sitemap + strict CSP + 404 fallback
  const unsafeEnv = { ...env, SITE_ORIGIN: 'https://evil"<script>.com' };
  const sm = await worker.fetch(new Request('https://web.test/sitemap.xml'), unsafeEnv, ctx);
  const smText = await sm.text();
  assert.equal(smText.includes('<script>'), false);
  assert.match(smText, /https:\/\/web\.test\//);

  const assetEnv = {
    ...env,
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === '/404.html') {
          return new Response('<!DOCTYPE html><html><body>404 Page</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      },
    },
  };
  const nf = await worker.fetch(new Request('https://web.test/missing-page'), assetEnv, ctx);
  assert.equal(nf.status, 404);
  assert.match(await nf.text(), /404 Page/);
  assert.ok(nf.headers.get('content-security-policy').includes("script-src 'self'"));
  assert.equal(nf.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
});

test('Hardening #6: Self-healing PMS 409 sync updates D1, atomic retry queue claim prevents duplicates, and new UI helpers work safely', async t => {
  let pmsReplyMode = 'checked_in';
  const { worker, env, ctx, sqlite } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 1,
          totalQuotedPrice: 40000,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        if (pmsReplyMode === 'checked_in') {
          return Response.json({ code: 'BOOKING_ALREADY_CHECKED_IN', error: 'Checked in already' }, { status: 409 });
        }
        if (pmsReplyMode === 'cancelled') {
          return Response.json({ code: 'BOOKING_CANCELLED', error: 'Already cancelled at PMS' }, { status: 409 });
        }
      }
      return Response.json({ ok: true });
    },
  });

  const ciFuture = addDaysIso(todayUtcIso(), 25);
  const coFuture = addDaysIso(ciFuture, 1);

  const bRes1 = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.6.1' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Heal CheckedIn',
      guestPhone: '0744888111',
    }),
  }), env, ctx);
  const ref1 = (await bRes1.json()).booking.bookingRef;

  const cancel1 = await worker.fetch(new Request(`https://web.test/api/bookings/${ref1}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.6.2' },
    body: JSON.stringify({ contact: '0744888111' }),
  }), env, ctx);
  assert.equal(cancel1.status, 409);
  assert.equal(sqlite.prepare('SELECT status FROM bookings WHERE booking_ref = ?').get(ref1).status, 'checked_in');

  // Test BOOKING_CANCELLED self-heal
  pmsReplyMode = 'cancelled';
  const bRes2 = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.6.3' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r3',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Heal Cancelled',
      guestPhone: '0744888222',
    }),
  }), env, ctx);
  const ref2 = (await bRes2.json()).booking.bookingRef;

  const cancel2 = await worker.fetch(new Request(`https://web.test/api/bookings/${ref2}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.6.4' },
    body: JSON.stringify({ contact: '0744888222' }),
  }), env, ctx);
  assert.equal(cancel2.status, 409);
  assert.equal(sqlite.prepare('SELECT status FROM bookings WHERE booking_ref = ?').get(ref2).status, 'cancelled');

  // Test atomic queue claim prevents double-delivery across concurrent queue consumers
  sqlite.prepare(
    "INSERT INTO sync_retry_queue(id, job_type, hotel_id, payload_json, attempts, max_attempts, next_retry_at, status, created_at, updated_at) VALUES('job_1', 'PMS_RESYNC', 'lodge3', '{}', 0, 5, 0, 'pending', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')"
  ).run();
  let ackedCount = 0;
  let syncedCount = 0;
  const qWorker = createWebsiteWorker({
    rawFetch: async () => {
      syncedCount++;
      return Response.json({ lodgeId: 'lodge3', epoch: 1, seq: 1, businessDay: todayUtcIso(), rooms: [], occupiedRanges: [] });
    },
  });
  const msg = { body: { jobId: 'job_1', jobType: 'PMS_RESYNC', hotelId: 'lodge3' }, ack() { ackedCount++; }, retry() {} };
  await qWorker.queue({ messages: [msg, msg] }, env);
  assert.equal(syncedCount, 1);
  assert.equal(ackedCount, 2);

  // Test new qr-pass & google-vault security/UI features
  const localMap = new Map();
  const sessionMap = new Map();
  const passCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/qr-pass.js'), 'utf8');
  const vaultCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/google-vault.js'), 'utf8');
  const sandbox = {
    Date, Math, JSON, Number, String, Boolean, Array, Map, Set, Object,
    Intl,
    navigator: {},
    document: { createElement: () => ({}), body: { appendChild: () => {}, removeChild: () => {} } },
    localStorage: { getItem: k => localMap.get(k) ?? null, setItem: (k, v) => localMap.set(k, String(v)), removeItem: k => localMap.delete(k) },
    sessionStorage: { getItem: k => sessionMap.get(k) ?? null, setItem: (k, v) => sessionMap.set(k, String(v)), removeItem: k => sessionMap.delete(k) },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(passCode, sandbox);
  vm.runInContext(vaultCode, sandbox);

  const pApi = sandbox.IlongostanPass;
  const vApi = sandbox.IlongostanGoogleVault;
  assert.equal(pApi.safeSignatureUrl('javascript:alert(1)'), '');
  assert.equal(pApi.safeSignatureUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.ok(pApi.safeSignatureUrl('data:image/png;base64,iVBORw0KGgo=').startsWith('data:image/png;base64,'));

  const taxiHtml = pApi.buildTaxiCardHtml({ hotelSlug: 'dar', hotelName: 'Ilongostan Lodge Dar', bookingRef: 'ILO-DAR-1' });
  assert.match(taxiHtml, /Airport Rd/);

  const folio = pApi.buildFolioHtml(
    { bookingRef: 'ILO-DOD-CORP', hotelName: 'Ilongostan Lodge Dodoma', roomName: 'DO-1', checkInDate: '2026-12-10', checkOutDate: '2026-12-12', nights: 2, totalTzs: 80000, guestName: 'Samira Ali' },
    null,
    { companyName: 'Serengeti Tech Ltd', companyTin: '123-456-789' }
  );
  assert.match(folio, /Serengeti Tech Ltd/);
  assert.match(folio, /123-456-789/);

  const note = pApi.composePreferenceNotes({ housekeepingPref: 'Daily Refresh (Morning)', checkinTimingPref: 'Early Check-In Requested' });
  assert.match(note, /Housekeeping: Daily Refresh/);
  assert.match(note, /Timing: Early Check-In/);

  const mergedCorp = vApi.mergeVaultData(null, { companyName: 'Serengeti Tech Ltd', housekeepingPref: 'Daily Refresh (Morning)' }, []);
  assert.equal(mergedCorp.profile.companyName, 'Serengeti Tech Ltd');
  assert.equal(mergedCorp.profile.housekeepingPref, 'Daily Refresh (Morning)');
});

test('All-in-One Vector PDF generator produces bright luxury layout, valid dynamic xref PDF 1.4, conditional requests, and spec-compliant links', async () => {
  const sampleBooking = {
    bookingRef: 'ILO-DOD-20261202-ABCD12',
    pmsBookingId: 'pms_9988',
    hotelId: 'lodge3',
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    hotelCity: 'Dodoma',
    hotelAddress: 'Dodoma, Tanzania',
    hotelPhone: '0744306626',
    hotelWhatsapp: '255744306626',
    roomName: 'DO-75',
    roomFloor: 'First Floor',
    roomTypeName: 'Executive Suite',
    guestName: 'Amina (VIP) Juma',
    guestPhone: '0744111222',
    guestEmail: 'amina@gmail.com',
    guestsCount: 2,
    checkInDate: '2027-06-10',
    checkOutDate: '2027-06-13',
    nights: 3,
    pricePerNightTzs: 50000,
    totalTzs: 150000,
    expectedArrivalTime: '18:30',
    specialRequests: 'Quiet room — extra pillows • check-in (late) ✓ \\ test',
    status: 'confirmed_unpaid',
    createdAt: '2026-12-02T10:00:00Z',
  };

  const pdf = generateBookingConfirmationPdf(sampleBooking, null, {
    companyName: 'Kilimanjaro Ventures (T) Ltd',
    companyTin: '123-456-789',
    vehiclePlate: 'T 412 DKL',
    preCheckedIn: true,
    signatureText: 'Amina Juma',
    publicOrigin: 'https://ilongostan-lodge-web.ilongostanlodge.workers.dev',
  });

  assert.equal(pdf.filename, 'Ilongostan-ILO-DOD-20261202-ABCD12.pdf');
  const rawPdf = Buffer.from(pdf.bytes).toString('latin1');
  assert.ok(rawPdf.startsWith('%PDF-1.4\n'));
  assert.ok(rawPdf.endsWith('%%EOF\n'));
  assert.match(rawPdf, /ILO-DOD-20261202-ABCD12/);
  assert.match(rawPdf, /Ilongostan Lodge Dodoma/);
  assert.match(rawPdf, /TZS 150,000/);
  assert.match(rawPdf, /Kilimanjaro Ventures \\\(T\\\) Ltd/);
  assert.match(rawPdf, /Amina \\\(VIP\\\) Juma/);
  assert.match(rawPdf, /re f/); // vector QR dark rectangles

  // Exact wording, conditional section & clean bright design requirements
  assert.match(rawPdf, /\(CHECK-IN QR\) Tj/);
  assert.equal(rawPdf.includes('EXPRESS CHECK-IN QR PASS'), false);
  assert.match(rawPdf, /\(SCAN AT RECEPTION\) Tj/);
  assert.equal(rawPdf.includes('SCAN AT 24/7 RECEPTION'), false);
  assert.equal(rawPdf.includes('Support Email'), false);
  assert.equal(rawPdf.includes('ilongo1@yahoo.com'), false);
  assert.equal(rawPdf.includes('ilongostanhotels@gmail.com'), false);
  assert.equal(rawPdf.includes('Open Pass in Guest Hub'), false);
  assert.equal(rawPdf.includes('Open Google Maps Navigation'), false);
  assert.equal(rawPdf.includes('/portal?ref='), false);
  assert.equal(rawPdf.includes('google.com/maps/dir'), false);
  assert.equal(rawPdf.includes('Guest Account:'), false);
  assert.equal(rawPdf.includes('in Guest Hub'), false);
  assert.match(rawPdf, /STAY PREFERENCES & SPECIAL REQUESTS/);
  assert.match(rawPdf, /Free anytime before arrival/);
  assert.match(rawPdf, /24\/7 RECEPTION:/);
  assert.equal(rawPdf.includes('0.0431 0.0510 0.0941 rg'), false); // No heavy dark obsidian banner slab
  assert.equal(rawPdf.includes('(IL) Tj'), false); // Bed emblem crest replaced 'IL' monogram

  // Conditional omission when specialRequests is empty / whitespace
  const noReqPdf = generateBookingConfirmationPdf({ ...sampleBooking, specialRequests: '   ' }, null, {
    publicOrigin: 'https://ilongostan-lodge-web.ilongostanlodge.workers.dev',
  });
  const rawNoReq = Buffer.from(noReqPdf.bytes).toString('latin1');
  assert.equal(rawNoReq.includes('STAY PREFERENCES'), false);
  assert.equal(rawNoReq.includes('SPECIAL REQUESTS'), false);
  assert.equal(rawNoReq.includes('Standard quiet suite preparation'), false);
  assert.equal(rawNoReq.includes('Support Email'), false);
  assert.equal(rawNoReq.includes('Open Pass in Guest Hub'), false);
  assert.equal(rawNoReq.includes('Open Google Maps Navigation'), false);

  // Spec-compliant clickable URI link annotations (Phone, WhatsApp, Footer Origin — no broken Guest Hub or Google Maps buttons)
  assert.match(rawPdf, /\/Subtype \/Link \/Rect \[[^\]]+\] \/Border \[0 0 0\] \/BS << \/W 0 >> \/F 4 \/H \/I \/P 3 0 R \/A << \/Type \/Action \/S \/URI \/URI \(https:\/\/wa\.me\/255744306626\)/);
  assert.match(rawPdf, /\/URI \(tel:0744306626\)/);
  assert.match(rawPdf, /\/URI \(https:\/\/ilongostan-lodge-web\.ilongostanlodge\.workers\.dev\)/);

  // Verify dynamic xref table offsets point accurately to EVERY object 1..N and /Info exists
  const sizeMatch = rawPdf.match(/\/Size (\d+) \/Root 1 0 R \/Info (\d+) 0 R/);
  assert.ok(sizeMatch, 'Missing /Size or /Info in trailer');
  const objCount = Number(sizeMatch[1]) - 1;
  assert.ok(objCount >= 12, `Expected >= 12 PDF objects (fonts + links + info + stream), got ${objCount}`);
  const xrefMatch = rawPdf.match(/startxref\n(\d+)\n%%EOF/);
  assert.ok(xrefMatch, 'Missing startxref');
  const xrefOffset = Number(xrefMatch[1]);
  assert.equal(rawPdf.slice(xrefOffset, xrefOffset + 4), 'xref');
  const xrefBlock = rawPdf.slice(xrefOffset);
  const offsetRows = xrefBlock.match(/\n(\d{10}) 00000 n /g);
  assert.ok(offsetRows && offsetRows.length === objCount, `Expected ${objCount} object offsets in xref, got ${offsetRows?.length}`);
  for (let objId = 1; objId <= objCount; objId++) {
    const objOffset = Number(offsetRows[objId - 1].trim().split(' ')[0]);
    assert.ok(rawPdf.slice(objOffset).startsWith(`${objId} 0 obj\n`), `Object ${objId} offset mismatch`);
  }

  // Verify exact QR payload parity with public/assets/js/qr-pass.js and qrcode.min.js
  const qrcodeMin = fs.readFileSync(path.join(ROOT, 'public/assets/js/qrcode.min.js'), 'utf8');
  const qrPass = fs.readFileSync(path.join(ROOT, 'public/assets/js/qr-pass.js'), 'utf8');
  const sandbox = {
    Date, Math, JSON, Number, String, Boolean, Array, Map, Set, Object, Intl,
    TextEncoder, Uint8Array,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { createElement: () => ({}), body: { appendChild: () => {}, removeChild: () => {} } },
    dispatchEvent: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(qrcodeMin, sandbox);
  vm.runInContext(qrPass, sandbox);

  const clientPayload = sandbox.IlongostanPass.buildQrPayload(sampleBooking);
  assert.equal(pdf.qrPayload, clientPayload);
  const svg = sandbox.IloQRCode.toSvg(clientPayload, 160);
  assert.match(svg, /^<svg /);
});

test('Booking modal simplifies choice screen, keeps Guest flow completely account-free with auto + manual PDF download, and preserves Account flow', async () => {
  const passCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/qr-pass.js'), 'utf8');
  const engineCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/booking-engine.js'), 'utf8');

  function makeMiniEl(id = '') {
    const listeners = new Map();
    const cls = new Set();
    const el = {
      id,
      value: '',
      href: '',
      download: '',
      checked: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      style: {},
      dataset: {},
      className: '',
      classList: {
        add: (...k) => k.forEach(x => cls.add(x)),
        remove: (...k) => k.forEach(x => cls.delete(x)),
        toggle: (k, f) => (f === undefined ? (cls.has(k) ? cls.delete(k) : cls.add(k)) : (f ? cls.add(k) : cls.delete(k))),
        contains: k => cls.has(k),
      },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click: () => {
        for (const fn of listeners.get('click') || []) fn({ preventDefault() {}, currentTarget: el });
      },
      submit: async () => {
        for (const fn of listeners.get('submit') || []) await fn({ preventDefault() {}, currentTarget: el });
      },
      querySelector: sel => {
        const m = String(sel || '').match(/^\[([a-z0-9-]+)\]$/i);
        if (m && modalBody._innerHTML.includes(m[1])) {
          return ensureId(`attr:${m[1]}`);
        }
        return null;
      },
      querySelectorAll: () => [],
      setAttribute: () => {},
      getAttribute: () => null,
      focus: () => {},
      appendChild: () => {},
      removeChild: () => {},
      isConnected: true,
    };
    return el;
  }

  const elements = new Map();
  const ensureId = id => {
    if (!elements.has(id)) elements.set(id, makeMiniEl(id));
    return elements.get(id);
  };
  const modalBody = makeMiniEl('iloModalBody');
  Object.defineProperty(modalBody, 'innerHTML', {
    get() { return modalBody._innerHTML; },
    set(v) {
      modalBody._innerHTML = String(v);
      for (const id of [
        'iloGateCreateAccountBtn', 'iloGateContinueGuestBtn', 'iloBookingForm',
        'iloBackToGateBtn', 'iloUpgradeGmailBtn', 'iloGuestName', 'iloGuestPhone',
        'iloGuestEmail', 'iloGuestsCount', 'iloEta', 'iloSpecialRequests',
        'iloConfirmBtn', 'iloFormFeedback', 'iloRememberDevice',
      ]) {
        if (modalBody._innerHTML.includes(`id="${id}"`)) {
          ensureId(id);
        } else {
          elements.delete(id);
        }
      }
      elements.set('iloModalBody', modalBody);
    },
  });
  elements.set('iloModalBody', modalBody);
  elements.set('iloModalTitle', makeMiniEl('iloModalTitle'));
  elements.set('iloModalBadge', makeMiniEl('iloModalBadge'));
  const backdrop = makeMiniEl('iloBookingModalBackdrop');
  backdrop.querySelector = () => null;
  elements.set('iloBookingModalBackdrop', backdrop);

  let authSessionPayload = { ok: true, authenticated: false, guest: null, bookings: [] };
  const localMap = new Map();
  localMap.set('ilongostan_guest_prefill_v1', JSON.stringify({
    name: 'Stale Stored Name',
    phone: '0799000111',
    email: 'stale.other@yahoo.com',
  }));
  const fetchCalls = [];
  const createdAnchors = [];
  const revokedUrls = [];

  const sandbox = {
    Date, Math, JSON, Number, String, Boolean, Array, Map, Set, Object, Intl, Promise,
    Blob: class MockBlob { constructor(parts, opts = {}) { this.parts = parts; this.type = opts.type || ''; } },
    URL: {
      createObjectURL: () => 'blob:https://web.test/mock-pdf-1',
      revokeObjectURL: u => revokedUrls.push(u),
    },
    HTMLElement: class HTMLElement {},
    CustomEvent: class CustomEvent { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    requestAnimationFrame: fn => fn(),
    setTimeout,
    clearTimeout,
    dispatchEvent: () => {},
    localStorage: {
      getItem: k => localMap.get(k) ?? null,
      setItem: (k, v) => localMap.set(k, String(v)),
      removeItem: k => localMap.delete(k),
    },
    fetch: async (url, init = {}) => {
      const u = String(url);
      fetchCalls.push({ url: u, method: init.method || 'GET', body: init.body });
      if (u.includes('/api/guest/me')) return Response.json(authSessionPayload);
      if (u.includes('/api/bookings') && !u.includes('/pdf')) {
        const b = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          booking: {
            bookingRef: 'ILO-DOD-20270701-GUEST1',
            hotelSlug: 'dodoma',
            hotelName: 'Ilongostan Lodge Dodoma',
            hotelPhone: '0744306626',
            roomName: 'DO-75',
            roomTypeName: 'Executive Suite',
            guestName: b.guestName,
            guestPhone: b.guestPhone,
            guestEmail: b.guestEmail || null,
            guestsCount: b.guestsCount,
            checkInDate: b.checkInDate,
            checkOutDate: b.checkOutDate,
            nights: 2,
            pricePerNightTzs: 50000,
            totalTzs: 100000,
            status: 'confirmed_unpaid',
          },
          emailReceipt: { eligible: false, status: 'sign_in_required' },
        }, { status: 201 });
      }
      if (u.includes('/pdf')) {
        return { ok: true, status: 200, blob: async () => new Uint8Array([37, 80, 68, 70]) };
      }
      return Response.json({ ok: true });
    },
    document: {
      getElementById: id => elements.get(id) || null,
      createElement: tag => {
        const node = makeMiniEl(tag);
        if (tag === 'a') {
          node.click = () => createdAnchors.push({ href: node.href, download: node.download });
        }
        return node;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { appendChild: () => {}, removeChild: () => {}, style: {}, classList: { toggle: () => {} } },
      documentElement: { style: { setProperty: () => {} } },
    },
    ILONGOSTAN_FIREBASE_GUEST_CONFIG: { projectId: 'test-proj' },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(passCode, sandbox);
  vm.runInContext(engineCode, sandbox);

  let saveDevicePassCalls = 0;
  let saveGuestPrefillCalls = 0;
  let appendActivityCalls = 0;
  const origSavePass = sandbox.IlongostanPass.saveDevicePass;
  const origSavePrefill = sandbox.IlongostanPass.saveGuestPrefill;
  const origAppendAct = sandbox.IlongostanPass.appendVaultActivity;
  sandbox.IlongostanPass.saveDevicePass = (...args) => { saveDevicePassCalls++; return origSavePass(...args); };
  sandbox.IlongostanPass.saveGuestPrefill = (...args) => { saveGuestPrefillCalls++; return origSavePrefill(...args); };
  sandbox.IlongostanPass.appendVaultActivity = (...args) => { appendActivityCalls++; return origAppendAct(...args); };

  // 1. Unauthenticated open shows simple Account-or-Guest choice (NO 1/2 stepper, NO verbose perks)
  await sandbox.IlongostanBooking.getGuestSession(true);
  sandbox.IlongostanBooking.openBookingModal({
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomTypeSlug: 'executive',
    roomTypeName: 'Executive Suite',
    roomId: 'l3r2',
    roomName: 'DO-75',
    checkInDate: '2027-07-01',
    checkOutDate: '2027-07-03',
    nights: 2,
    pricePerNightTzs: 50000,
  });

  assert.equal(Boolean(elements.get('iloGateCreateAccountBtn')), true);
  assert.equal(Boolean(elements.get('iloGateContinueGuestBtn')), true);
  assert.equal(Boolean(elements.get('iloBookingForm')), false);
  assert.equal(modalBody.innerHTML.includes('1. Account or Guest'), false);
  assert.equal(modalBody.innerHTML.includes('2. Customer Details'), false);
  assert.equal(modalBody.innerHTML.includes('RECOMMENDED'), false);

  // 2. Clicking Continue as Guest enters pure information-gathering phase with ZERO trace of account/sign-in/1-2 words
  elements.get('iloGateContinueGuestBtn').click();
  assert.equal(Boolean(elements.get('iloBookingForm')), true);
  assert.equal(/Account|Sign In|Signed in|Booking as Guest|Gmail|Google|1\. Account|2\. Customer|Remember my|Save stay details/i.test(modalBody.innerHTML), false, `Found leaked account/stepper text in Guest info UI: ${modalBody.innerHTML}`);
  assert.equal(Boolean(elements.get('iloBackToGateBtn')), false);
  assert.equal(Boolean(elements.get('iloUpgradeGmailBtn')), false);
  assert.equal(Boolean(elements.get('iloRememberDevice')), false);
  assert.equal(modalBody.innerHTML.includes('Stale Stored Name'), false, 'Guest flow must NOT prefill stale device profile');
  assert.equal(modalBody.innerHTML.includes('stale.other@yahoo.com'), false);

  // 3. Submitting Guest booking does NOT create any temporary account or localStorage pass, AND auto-downloads PDF + renders manual download button
  elements.get('iloGuestName').value = 'Juma Hassan';
  elements.get('iloGuestPhone').value = '0744306626';
  elements.get('iloGuestEmail').value = '';
  elements.get('iloGuestsCount').value = '2';
  elements.get('iloEta').value = '15:00';
  elements.get('iloSpecialRequests').value = '';
  await elements.get('iloBookingForm').submit();
  await new Promise(r => setTimeout(r, 20));

  assert.equal(saveDevicePassCalls, 0, 'Guest booking must NOT create a device pass / temporary account');
  assert.equal(saveGuestPrefillCalls, 0, 'Guest booking must NOT save profile prefill');
  assert.equal(appendActivityCalls, 0, 'Guest booking must NOT log vault activity');
  assert.equal(localMap.has('ilongostan_device_passes_v1'), false);

  const pdfFetch = fetchCalls.find(c => c.url.includes('/api/bookings/ILO-DOD-20270701-GUEST1/pdf'));
  assert.ok(pdfFetch, 'Guest booking must automatically request PDF download');
  assert.equal(createdAnchors.length >= 1, true, 'Auto-download must trigger anchor download');
  assert.equal(createdAnchors[0].download, 'Ilongostan-ILO-DOD-20270701-GUEST1.pdf');

  assert.match(modalBody.innerHTML, /BOOKING CONFIRMED/);
  assert.match(modalBody.innerHTML, /data-guest-pdf-btn/);
  assert.match(modalBody.innerHTML, /href="\/api\/bookings\/ILO-DOD-20270701-GUEST1\/pdf\?contact=0744306626"/);
  assert.match(modalBody.innerHTML, /download="Ilongostan-ILO-DOD-20270701-GUEST1\.pdf"/);
  assert.match(modalBody.innerHTML, /Download Booking/);
  assert.match(modalBody.innerHTML, /data-pass-share/);
  assert.equal(/Print Pass|Add to Calendar|Taxi Card|WhatsApp Branch|Call Reception/i.test(modalBody.innerHTML), false, 'Guest confirmation must not include removed buttons');
  assert.equal(/Guest Account|Guest Hub|Sign In|Express Pre-Check-In|Saved on this device/i.test(modalBody.innerHTML), false, 'Guest confirmation must NOT reference accounts or Guest Hub');

  // 4. Signed-in Account Owner bypasses choice screen straight to form and auto-fills signed-in Gmail (with NO manual email checkbox)
  localMap.set('ilongostan_guest_prefill_v1', JSON.stringify({
    name: '',
    phone: '',
    email: 'stale.other@yahoo.com',
  }));
  authSessionPayload = {
    ok: true,
    authenticated: true,
    guest: { uid: 'fb:1', email: 'amina@gmail.com', displayName: 'Amina Juma', phone: '0744306626' },
    bookings: [],
  };
  await sandbox.IlongostanBooking.getGuestSession(true);
  sandbox.IlongostanBooking.openBookingModal({
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomTypeSlug: 'executive',
    roomTypeName: 'Executive Suite',
    roomId: 'l3r2',
    roomName: 'DO-75',
    checkInDate: '2027-07-01',
    checkOutDate: '2027-07-03',
    nights: 2,
    pricePerNightTzs: 50000,
  });
  assert.equal(Boolean(elements.get('iloBookingForm')), true);
  assert.equal(Boolean(elements.get('iloGateContinueGuestBtn')), false);
  assert.equal(modalBody.innerHTML.includes('1. Account or Guest'), false);
  assert.equal(modalBody.innerHTML.includes('2. Customer Details'), false);
  assert.match(modalBody.innerHTML, /Booking PDF Email \(Signed-In Account\)/);
  assert.match(modalBody.innerHTML, /<input id="iloGuestEmail"[^>]*value="amina@gmail\.com"[^>]*readonly/);
  assert.match(modalBody.innerHTML, /<input id="iloGuestName"[^>]*value="Amina Juma"/);
  assert.equal(Boolean(elements.get('iloEmailReceiptGroup')), false, 'Manual email opt-in group must be removed');
  assert.equal(Boolean(elements.get('iloSendEmailReceipt')), false, 'Manual email checkbox must be removed');
  assert.equal(modalBody.innerHTML.includes('stale.other@yahoo.com'), false);

  const signedPassHtml = sandbox.IlongostanPass.buildPassHtml({
    bookingRef: 'ILO-DOD-PASS-1',
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    hotelAddress: 'Dodoma',
    hotelPhone: '0744306626',
    hotelWhatsapp: '255744306626',
    roomName: 'DO-75',
    checkInDate: '2027-07-01',
    checkOutDate: '2027-07-03',
    nights: 2,
    pricePerNightTzs: 50000,
    totalTzs: 100000,
  }, { authenticated: true, emailReceipt: { status: 'sent', recipient: 'amina@gmail.com' } });
  assert.match(signedPassHtml, /data-pass-pdf[^>]*>Download Booking</);
  assert.match(signedPassHtml, /data-pass-share[^>]*>Share</);
  assert.equal(/Email PDF to Me|Print Pass|Add to Calendar|Taxi Card|WhatsApp Branch|Call 0744/i.test(signedPassHtml), false);
});

test('Guest booking confirmation email HTML arranges Booking Details & Folio Summary horizontally without narrow vertical squishing', () => {
  const html = buildGuestBookingEmailHtml({
    bookingRef: 'ILO-DOD-20261202-ABCD12',
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    hotelAddress: 'Dodoma, Tanzania',
    hotelPhone: '0744306626',
    roomName: 'DO-75',
    roomFloor: 'First Floor',
    roomTypeName: 'Executive Suite',
    guestName: 'Amina Juma',
    checkInDate: '2026-12-10',
    checkOutDate: '2026-12-13',
    nights: 3,
    pricePerNightTzs: 50000,
    totalTzs: 150000,
    expectedArrivalTime: '16:30',
  });

  assert.equal(html.includes('<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px'), false, 'Main email card must use fluid width=100% rather than fixed width=600');
  assert.match(html, /<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%/);
  assert.equal(html.includes('width:150px'), false, 'Must not waste 150px on left column forcing vertical word stacking');
  assert.match(html, /@media only screen and \(max-width:\s*520px\)/);
  assert.match(html, /Booking Details &amp; Folio Summary/);
  assert.match(html, /<div[^>]*>Booking Reference<\/div>\s*<div[^>]*>ILO-DOD-20261202-ABCD12<\/div>/);
  assert.match(html, /width:98px;white-space:nowrap[^>]*>Property</);
  assert.match(html, /width:98px;white-space:nowrap[^>]*>Room</);
  assert.match(html, /width:98px;white-space:nowrap[^>]*>Check-In</);
  assert.match(html, /width:98px;white-space:nowrap[^>]*>Check-Out</);
  assert.match(html, /width:98px;white-space:nowrap[^>]*>Total Due</);
});

test('Booking PDF endpoints, signed-in ILONGOSTAN Gmail API delivery, Apps Script failover, Brevo/Resend, and retry queue work end-to-end', async t => {
  resetEmailTokenCache();
  let emailMode = 'gmail_ok';
  let gmailAuthAttempts = 0;
  const sentProviders = [];
  const capturedPayloads = [];

  const { worker, env, ctx, sqlite } = makeTestEnv(t, {
    pmsHandler: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/bookings/lock')) {
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          roomId: body.roomId || 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 2,
          totalQuotedPrice: 80000,
        });
      }
      if (u.startsWith('https://oauth2.googleapis.com/token')) {
        gmailAuthAttempts++;
        return Response.json({ access_token: `tok_${gmailAuthAttempts}`, expires_in: 3600 });
      }
      if (u.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
        const authHdr = init.headers?.Authorization || init.headers?.authorization || '';
        const bodyObj = JSON.parse(init.body);
        capturedPayloads.push({ provider: 'gmail_api', authHdr, bodyObj });
        if (emailMode === 'gmail_401_then_ok' && authHdr === 'Bearer tok_1') {
          return Response.json({ error: { code: 401, message: 'Expired' } }, { status: 401 });
        }
        if (emailMode === 'gmail_500_apps_ok' || emailMode === 'all_fail_500') {
          return Response.json({ error: { code: 500, message: 'Gmail backend hiccup' } }, { status: 500 });
        }
        sentProviders.push('gmail_api');
        return Response.json({ id: 'gmail_msg_101' });
      }
      if (u.startsWith('https://script.google.com/macros/s/')) {
        const bodyObj = JSON.parse(init.body);
        capturedPayloads.push({ provider: 'google_apps_script', bodyObj });
        if (emailMode === 'all_fail_500') {
          return Response.json({ ok: false, error: 'Temporary Apps Script error' }, { status: 503 });
        }
        sentProviders.push('google_apps_script');
        return Response.json({ ok: true, remainingQuota: 99 });
      }
      if (u.startsWith('https://api.brevo.com/v3/smtp/email')) {
        const bodyObj = JSON.parse(init.body);
        capturedPayloads.push({ provider: 'brevo', bodyObj });
        sentProviders.push('brevo');
        return Response.json({ messageId: '<brevo_1>' });
      }
      if (u.startsWith('https://api.resend.com/emails')) {
        const bodyObj = JSON.parse(init.body);
        capturedPayloads.push({ provider: 'resend', bodyObj });
        sentProviders.push('resend');
        return Response.json({ id: 'resend_1' });
      }
      return Response.json({ ok: true });
    },
  });

  const mailEnv = {
    ...env,
    BOOKING_FROM_NAME: 'ILONGOSTAN',
    GMAIL_SENDER_EMAIL: 'ilongostanhotels@gmail.com',
    NO_REPLY_EMAIL: 'noreply@ilongostan.com',
    GMAIL_CLIENT_ID: 'cid-123',
    GMAIL_CLIENT_SECRET: 'csec-456',
    GMAIL_REFRESH_TOKEN: 'rtok-789',
    GMAIL_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/test_deploy/exec',
    GMAIL_APPS_SCRIPT_SECRET: 'apps-secret-xyz',
  };

  const ciFuture = addDaysIso(todayUtcIso(), 12);
  const coFuture = addDaysIso(ciFuture, 2);

  // 1. Anonymous booking does NOT dispatch email (prevents spam abuse), but allows contact-verified PDF download
  const anonRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.20.0.1' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Anon Traveler',
      guestPhone: '0744100200',
      guestEmail: 'unverified.anon@example.com',
    }),
  }), mailEnv, ctx);
  assert.equal(anonRes.status, 201);
  const anonJson = await anonRes.json();
  assert.equal(anonJson.emailReceipt.eligible, false);
  assert.equal(anonJson.emailReceipt.status, 'sign_in_required');
  assert.equal(sentProviders.length, 0);

  const anonRef = anonJson.booking.bookingRef;
  assert.equal((await worker.fetch(new Request(`https://web.test/api/bookings/${anonRef}/pdf`), mailEnv, ctx)).status, 401);
  assert.equal((await worker.fetch(new Request(`https://web.test/api/bookings/${anonRef}/pdf?contact=0700000000`), mailEnv, ctx)).status, 401);

  const anonPdfRes = await worker.fetch(new Request(`https://web.test/api/bookings/${anonRef}/pdf?contact=0744100200`), mailEnv, ctx);
  assert.equal(anonPdfRes.status, 200);
  assert.equal(anonPdfRes.headers.get('content-type'), 'application/pdf');
  const anonPdfBytes = new Uint8Array(await anonPdfRes.arrayBuffer());
  assert.ok(Buffer.from(anonPdfBytes).toString('latin1').startsWith('%PDF-1.4\n'));

  // 2. Signed-in Gmail guest booking emails All-in-One PDF via Gmail REST API (even with 401 token refresh)
  const signedToken = issueGuestSessionToken({
    uid: 'fb:signed-guest-1',
    email: 'guest.signedin@gmail.com',
    phone: '0755333444',
    displayName: 'Signed Guest',
    authProvider: 'firebase',
    emailVerified: true,
  }, mailEnv);
  const guestCookie = buildGuestCookieHeader(signedToken, 3600).split(';')[0];

  // Signed-in guest cannot download someone else's anonRef without contact
  assert.equal((await worker.fetch(new Request(`https://web.test/api/bookings/${anonRef}/pdf`, {
    headers: { Cookie: guestCookie },
  }), mailEnv, ctx)).status, 401);
  assert.equal((await worker.fetch(new Request(`https://web.test/api/bookings/${anonRef}/email-pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
    body: '{}',
  }), mailEnv, ctx)).status, 403);

  emailMode = 'gmail_401_then_ok';
  const signedBookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.3' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r3',
      checkInDate: ciFuture,
      checkOutDate: coFuture,
      guestName: 'Signed Guest',
      guestPhone: '0755333444',
      guestEmail: 'ignored.other@example.com',
      sendGuestEmail: false,
      extras: { companyName: 'Safari Co Ltd', companyTin: '999-888-777' },
    }),
  }), mailEnv, ctx);
  assert.equal(signedBookRes.status, 201);
  const signedJson = await signedBookRes.json();
  assert.equal(signedJson.emailReceipt.eligible, true);
  assert.equal(signedJson.emailReceipt.status, 'sent');
  assert.equal(signedJson.emailReceipt.provider, 'gmail_api');
  assert.equal(signedJson.emailReceipt.recipient, 'guest.signedin@gmail.com');

  const gmailCall = capturedPayloads.findLast(c => c.provider === 'gmail_api');
  const decodedMime = Buffer.from(gmailCall.bodyObj.raw, 'base64url').toString('utf8');
  assert.match(decodedMime, /^From: ILONGOSTAN <ilongostanhotels@gmail\.com>/m);
  assert.match(decodedMime, /^To: <guest\.signedin@gmail\.com>/m);
  assert.match(decodedMime, /^Reply-To: <noreply@ilongostan\.com>/m);
  assert.match(decodedMime, /^Auto-Submitted: auto-generated/m);
  assert.match(decodedMime, /^X-Auto-Response-Suppress: All/m);
  assert.doesNotMatch(decodedMime, /leonardtrade1@gmail\.com/i);
  assert.match(decodedMime, /Content-Type: application\/pdf; name="Ilongostan-ILO-DOD-/);
  assert.match(decodedMime, /JVBERi0xLjQK/); // "%PDF-1.4\n" base64 prefix inside attachment!

  const auditRow = sqlite.prepare("SELECT * FROM email_alerts_log WHERE direction = 'outbound_guest' AND booking_ref = ?").get(signedJson.booking.bookingRef);
  assert.equal(auditRow.status, 'sent');
  assert.equal(auditRow.provider, 'gmail_api');
  assert.equal(auditRow.recipient, 'guest.signedin@gmail.com');

  // 3. /api/bookings/:ref/pdf POST embeds corporate extras; /email-pdf blocks duplicate sends (409 EMAIL_ALREADY_SENT)
  const ownerPdfPost = await worker.fetch(new Request(`https://web.test/api/bookings/${signedJson.booking.bookingRef}/pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.4' },
    body: JSON.stringify({ extras: { companyName: 'Zanzibar Corp', companyTin: '111-222-333' } }),
  }), mailEnv, ctx);
  assert.equal(ownerPdfPost.status, 200);
  const ownerPdfText = Buffer.from(await ownerPdfPost.arrayBuffer()).toString('latin1');
  assert.match(ownerPdfText, /Zanzibar Corp/);

  const countBeforeDup = sentProviders.length;
  const dupEmailRes = await worker.fetch(new Request(`https://web.test/api/bookings/${signedJson.booking.bookingRef}/email-pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.4' },
    body: JSON.stringify({}),
  }), mailEnv, ctx);
  assert.equal(dupEmailRes.status, 409);
  const dupEmailJson = await dupEmailRes.json();
  assert.equal(dupEmailJson.code, 'EMAIL_ALREADY_SENT');
  assert.equal(dupEmailJson.alreadySent, true);
  assert.equal(sentProviders.length, countBeforeDup, 'Already-sent booking must trigger 0 extra email sends');

  // 4. Failover on fresh signed-in booking: Gmail API HTTP 500 -> automatic failover to Google Apps Script (strictly once)
  emailMode = 'gmail_500_apps_ok';
  const failoverBookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.5' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r3',
      checkInDate: addDaysIso(ciFuture, 10),
      checkOutDate: addDaysIso(ciFuture, 12),
      guestName: 'Failover Guest',
      guestPhone: '0755333444',
    }),
  }), mailEnv, ctx);
  assert.equal(failoverBookRes.status, 201);
  const failoverJson = await failoverBookRes.json();
  assert.equal(failoverJson.emailReceipt.status, 'sent');
  assert.equal(failoverJson.emailReceipt.provider, 'google_apps_script');

  const appsCall = capturedPayloads.findLast(c => c.provider === 'google_apps_script');
  assert.equal(appsCall.bodyObj.senderName, 'ILONGOSTAN');
  assert.equal(appsCall.bodyObj.attachments[0].mimeType, 'application/pdf');
  assert.ok(Buffer.from(appsCall.bodyObj.attachments[0].contentBase64, 'base64').toString('latin1').startsWith('%PDF-1.4\n'));

  const failoverDup = await worker.fetch(new Request(`https://web.test/api/bookings/${failoverJson.booking.bookingRef}/email-pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.5' },
    body: JSON.stringify({}),
  }), mailEnv, ctx);
  assert.equal(failoverDup.status, 409);

  // 5. 5x concurrent sendGuestBookingPdfEmail calls for same booking ref must send strictly 1 email
  let concurSends = 0;
  const concurResults = await Promise.all(
    Array.from({ length: 5 }, () => sendGuestBookingPdfEmail(
      { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com', BOOKING_FROM_NAME: 'ILONGOSTAN', BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com', BREVO_API_KEY: 'xkeysib-concur' },
      env.DB,
      { ...signedJson.booking, bookingRef: 'ILO-DOD-CONCUR-1' },
      null,
      {
        recipientEmail: 'concur@example.com',
        rawFetch: async () => {
          concurSends++;
          await new Promise(r => setTimeout(r, 15));
          return Response.json({ messageId: 'concur_1' });
        },
      }
    ))
  );
  assert.equal(concurSends, 1, '5 concurrent email attempts must call provider strictly once');
  assert.equal(concurResults.filter(r => r.ok).length, 1);
  assert.equal(concurResults.filter(r => r.alreadySent).length, 4);

  // 6. All providers fail transiently -> booking still succeeds 201 (queued), then scheduled cron drains retry strictly once
  emailMode = 'all_fail_500';
  const qBookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.6' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId: 'l3r5',
      checkInDate: addDaysIso(ciFuture, 4),
      checkOutDate: addDaysIso(ciFuture, 6),
      guestName: 'Retry Guest',
      guestPhone: '0755333444',
    }),
  }), mailEnv, ctx);
  assert.equal(qBookRes.status, 201);
  const qJson = await qBookRes.json();
  assert.equal(qJson.emailReceipt.status, 'queued');

  sqlite.prepare("UPDATE sync_retry_queue SET next_retry_at = 0 WHERE job_type = 'GUEST_PDF_EMAIL_RETRY'").run();
  emailMode = 'gmail_ok';
  await worker.scheduled({}, mailEnv, { waitUntil(p) { return p; } });
  await new Promise(r => setTimeout(r, 40));
  const retryRow = sqlite.prepare("SELECT status FROM sync_retry_queue WHERE job_type = 'GUEST_PDF_EMAIL_RETRY' ORDER BY created_at DESC LIMIT 1").get();
  assert.equal(retryRow.status, 'completed');

  const afterRetryEmail = await worker.fetch(new Request(`https://web.test/api/bookings/${qJson.booking.bookingRef}/email-pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: guestCookie, 'CF-Connecting-IP': '10.20.0.6' },
    body: JSON.stringify({}),
  }), mailEnv, ctx);
  assert.equal(afterRetryEmail.status, 409);

  // 7. Custom domain + Brevo & Resend attachment payloads + health endpoint check
  const healthRes = await worker.fetch(new Request('https://web.test/api/health'), mailEnv, ctx);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.guestEmailConfigured, true);
  assert.deepEqual(healthJson.guestEmailProviders, ['gmail_api', 'google_apps_script']);

  const brevoRes = await sendGuestBookingPdfEmail(
    { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com', BOOKING_FROM_NAME: 'ILONGOSTAN', BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com', BREVO_API_KEY: 'xkeysib-test' },
    env.DB,
    { ...signedJson.booking, bookingRef: 'ILO-DOD-BREVO-1' },
    null,
    { recipientEmail: 'guest@example.com', rawFetch: async (u, i) => { capturedPayloads.push({ provider: 'brevo_direct', bodyObj: JSON.parse(i.body) }); return Response.json({ messageId: 'b1' }); } }
  );
  assert.equal(brevoRes.ok, true);
  assert.equal(brevoRes.provider, 'brevo');
  assert.equal(capturedPayloads.at(-1).bodyObj.sender.name, 'ILONGOSTAN');
  assert.ok(capturedPayloads.at(-1).bodyObj.attachment[0].content.startsWith('JVBERi0xLjQK'));

  const brevoDup = await sendGuestBookingPdfEmail(
    { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com', BOOKING_FROM_NAME: 'ILONGOSTAN', BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com', BREVO_API_KEY: 'xkeysib-test' },
    env.DB,
    { ...signedJson.booking, bookingRef: 'ILO-DOD-BREVO-1' },
    null,
    { recipientEmail: 'guest@example.com', rawFetch: async () => { throw new Error('Must not re-dispatch already-sent booking'); } }
  );
  assert.equal(brevoDup.alreadySent, true);

  const resendOut = await sendGuestBookingPdfEmail(
    { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com', BOOKING_FROM_NAME: 'ILONGOSTAN', BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com', RESEND_API_KEY: 're_test' },
    env.DB,
    { ...signedJson.booking, bookingRef: 'ILO-DOD-RESEND-1' },
    null,
    { recipientEmail: 'guest@example.com', rawFetch: async (u, i) => { capturedPayloads.push({ provider: 'resend_direct', bodyObj: JSON.parse(i.body) }); return Response.json({ id: 'r1' }); } }
  );
  assert.equal(resendOut.ok, true);
  assert.equal(resendOut.provider, 'resend');
  assert.match(capturedPayloads.at(-1).bodyObj.from, /^ILONGOSTAN <bookings@ilongostanlodge\.com>$/);
  assert.ok(capturedPayloads.at(-1).bodyObj.attachments[0].content.startsWith('JVBERi0xLjQK'));
});

test('Homepage hero Book Now collapse, privacy (no open-room counts), dynamic years, bottom-only WhatsApp, clean copy, and HD media manifest hold', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(indexHtml, /id="heroBookNowBtn"/);
  assert.equal(indexHtml.includes('Compare Properties, View Live Rooms'), false);
  assert.match(indexHtml, /<section[^>]*id="quick-book"[^>]*hidden/);
  assert.match(indexHtml, /class="home-book-console-section is-collapsed"/);
  assert.match(indexHtml, /<div class="home-direct-ribbon-main">BOOK<\/div>/);
  assert.equal(indexHtml.includes('BOOK DIRECT EXCLUSIVE'), false);
  assert.match(indexHtml, /<div class="home-direct-ribbon-sub">Direct Rates &bull; Instant Booking &bull; Pay on Arrival<\/div>/);
  assert.match(indexHtml, /id="homeBookCloseBtn"/);
  assert.equal(indexHtml.includes('direct-benefits-bar'), false);
  assert.equal(indexHtml.includes('branch-live-pill'), false);
  assert.equal(indexHtml.includes('data-live-branch-badge'), false);
  assert.equal(indexHtml.includes('data-pill-avail'), false);
  assert.equal(indexHtml.includes('about-image'), false);
  assert.equal(indexHtml.includes('Years of Luxury</div>'), false);
  assert.equal(indexHtml.includes('Explore Dodoma Branch'), false);
  assert.equal(indexHtml.includes('Manage Existing Booking'), false);
  assert.match(indexHtml, /id="aboutExploreBtn"[^>]*>[\s\S]*Explore/);
  assert.match(indexHtml, /id="aboutExploreMenu"[^>]*hidden/);
  assert.match(indexHtml, /id="aboutExploreMenu"[\s\S]*href="\/dodoma"[\s\S]*href="\/mbeya"[\s\S]*href="\/dar"/);
  assert.match(indexHtml, /<a href="#quick-book" class="btn btn-outline">Book Now<\/a>/);
  assert.match(indexHtml, /data-since-year="2012"/);
  assert.match(indexHtml, /24\/7<\/div>\s*<div class="stat-label">Service<\/div>/);
  assert.equal(indexHtml.includes('Instant Sync'), false);
  assert.match(indexHtml, /Reserve online with instant booking confirmation/);

  // Homepage copy & 4-card Why Choose Us cleanup assertions
  const removedHomepagePhrases = [
    'blending handcrafted dark-wood luxury',
    'stone-finished bathrooms',
    'effortless direct booking',
    'about-features',
    'Climate Control',
    'Stone-Finished Baths',
    '3 Strategic Cities',
    '24/7 Reception &amp; Security',
    'Swahili &amp; Continental Dining',
    'signature night illumination',
    'stone-finished interiors',
    'Handcrafted Comfort',
    'King-size comfort',
    'designer drapery',
    'CONFORT',
    'Prime Locations',
    'Capital access in Dodoma',
    'Transparent TZS Rates',
    'Direct rates starting from TZS',
    'Express Arrival',
    'Effortless Booking',
    'Designed around your comfort',
    'checkin-steps-grid',
    'Explore Every Room',
    'Get Your Booking Pass',
    'Check In &amp; Pay at Arrival',
  ];
  for (const phrase of removedHomepagePhrases) {
    assert.equal(indexHtml.includes(phrase), false, `Removed homepage copy leaked: ${phrase}`);
  }
  assert.match(indexHtml, /Since 2012, ILONGOSTAN LODGE has been Tanzania's premier hospitality destination across Dodoma, Mbeya, and Dar es Salaam\./);
  assert.equal((indexHtml.match(/class="why-card /g) || []).length, 4);
  assert.equal(indexHtml.includes('<h3>Architectural Marvel</h3><p>Impressive design.</p>'), true);
  assert.equal(indexHtml.includes('<h3>Comfort</h3></div>'), true);
  assert.equal(indexHtml.includes('<h3>Instant Reservation</h3>'), true);
  assert.equal(indexHtml.includes('<h3>24/7 Reception</h3>'), true);
  assert.equal(indexHtml.includes('<h2 class="section-title">Guest <span class="highlight">Questions</span></h2>'), true);
  assert.equal(indexHtml.includes('class="faq-list"'), true);

  const htmlPages = ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html', 'portal.html', 'privacy.html', '404.html'];
  for (const page of htmlPages) {
    const content = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.equal(/\bPMS\b|Property Management System|Zero-DB|Cloudflare Edge|appDataFolder/i.test(content), false, `Removed jargon leaked in ${page}`);
    assert.equal(content.includes('?v=9.0'), false, `Stale asset version ?v=9.0 leaked in ${page}`);
  }

  const jsFiles = ['site.js', 'booking-engine.js', 'qr-pass.js', 'guest-portal.js'];
  for (const jf of jsFiles) {
    const code = fs.readFileSync(path.join(ROOT, 'public/assets/js', jf), 'utf8');
    assert.equal(/data-email-pdf-ref|data-pass-email-pdf|iloEmailReceiptGroup|iloSendEmailReceipt|WhatsApp Branch|Print Pass &amp; Folio|Add to Calendar \(\.ics\)|Taxi Card \(SW\/EN\)/i.test(code), false, `Removed manual email or clutter button leaked in ${jf}`);
    assert.equal(/Open Tonight|Only .* Left|\d+\s*(?:\/\s*\d+\s*)?Rooms?\s*Open|Open Rooms/i.test(code), false, `Room open counter leaked in ${jf}`);
    assert.equal(/\bPMS\b|Zero-DB|D1 reservation ledger|AppData Vault/i.test(code), false, `Technical jargon leaked in ${jf}`);
  }

  const siteJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/site.js'), 'utf8');
  assert.equal(siteJs.includes('WhatsApp 24/7'), false);
  assert.match(siteJs, /classList\.toggle\('is-visible'/);
  assert.match(siteJs, /initAboutExploreChooser/);

  const bookingCss = fs.readFileSync(path.join(ROOT, 'public/assets/css/booking.css'), 'utf8');
  assert.match(bookingCss, /\.wa-concierge-fab\.is-visible/);
  assert.match(bookingCss, /\.home-branch-mini-actions\s+\.btn/);
  assert.equal(bookingCss.includes('.wa-fab-long'), false);

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/media/manifest.json'), 'utf8'));
  for (const item of manifest.groups.tour || []) {
    const longEdge = Math.max(item.width, item.height);
    assert.equal(longEdge >= 1200, true, `Tour photo ${item.webp} long edge too small: ${longEdge}`);
    assert.equal(fs.existsSync(path.join(ROOT, 'public', item.thumb)), true);
  }
  for (const [grp, items] of Object.entries(manifest.groups)) {
    if (grp === 'tour') continue;
    for (const item of items) {
      const longEdge = Math.max(item.width, item.height);
      assert.equal(longEdge >= 2000, true, `Room photo ${item.webp} should be 2K+ HD, got ${longEdge}`);
    }
  }
});

test('Gmail-only sign-in and automatic post-check-in / post-checkout D1 cleanup keep double-booking protection intact', async t => {
  const { worker, env, ctx, sqlite } = makeTestEnv(t);

  // 1. Custom registration & login endpoints are permanently disabled (Gmail-only)
  for (const endpoint of ['/api/guest/auth/register', '/api/guest/auth/login']) {
    const res = await worker.fetch(new Request(`https://web.test${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.30.0.1' },
      body: JSON.stringify({ email: 'user@gmail.com', displayName: 'User', password: 'Password123!' }),
    }), env, ctx);
    assert.equal(res.status, 410);
    assert.equal((await res.json()).code, 'GMAIL_SIGNIN_ONLY');
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM guest_accounts').get().c, 0);

  // 2. Portal UI & static copy contain zero email/password login forms
  const portalHtml = fs.readFileSync(path.join(ROOT, 'public/portal.html'), 'utf8');
  const guestPortalJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/guest-portal.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const privacyHtml = fs.readFileSync(path.join(ROOT, 'public/privacy.html'), 'utf8');
  assert.match(portalHtml, /Sign In with Gmail/);
  assert.equal(/Create an Account or Sign In/i.test(portalHtml), false);
  assert.equal(/portalAuthForm|authPassword|or sign in with email|\/api\/guest\/auth\/(register|login)/i.test(guestPortalJs), false);
  assert.equal(/Google or email/i.test(indexHtml), false);
  assert.equal(/Google or email/i.test(privacyHtml), false);

  // 3. Checked-in & past bookings/logs are wiped by scheduled pruning while upcoming stays & double-booking calendar locks stay
  const todayEat = hotelBusinessDayEatIso();
  const pastIn = addDaysIso(todayEat, -4);
  const pastOut = addDaysIso(todayEat, -2);
  const checkinStart = todayEat;
  const checkinEnd = addDaysIso(todayEat, 2);
  const futureStart = addDaysIso(todayEat, 10);
  const futureEnd = addDaysIso(todayEat, 12);
  const oldIso = new Date(Date.now() - 10 * 86400_000).toISOString();

  // Seed checked-in active booking (starts today on l3r1), past checked-out booking (l3r3), old cancelled booking (l3r6), and upcoming booking (l3r12)
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, created_at, updated_at)
     VALUES('b_in', 'ILO-DOD-CHECKEDIN', 'k_in', 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', 'Checked In Guest', '0744000001', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?)`
  ).run(checkinStart, checkinEnd, oldIso, oldIso);
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, created_at, updated_at)
     VALUES('b_past', 'ILO-DOD-PAST', 'k_past', 'lodge3', 'lodge3-standard', 'l3r3', 'DO-642', 'Past Guest', '0744000002', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?)`
  ).run(pastIn, pastOut, oldIso, oldIso);
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, created_at, updated_at)
     VALUES('b_cancel', 'ILO-DOD-CANCELOLD', 'k_cancel', 'lodge3', 'lodge3-standard', 'l3r6', 'DO-645', 'Cancelled Guest', '0744000003', ?, ?, 2, 40000, 80000, 'cancelled', ?, ?)`
  ).run(futureStart, futureEnd, oldIso, oldIso);
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, created_at, updated_at)
     VALUES('b_future', 'ILO-DOD-FUTURE', 'k_future', 'lodge3', 'lodge3-queen', 'l3r12', 'DO-800', 'Future Guest', '0744000004', ?, ?, 2, 50000, 100000, 'confirmed_unpaid', ?, ?)`
  ).run(futureStart, futureEnd, oldIso, oldIso);

  sqlite.prepare(
    `INSERT INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at)
     VALUES('lodge3', 'lodge3-standard', 'l3r3', ?, 'booked', 'website_booking', ?)`
  ).run(pastIn, oldIso);
  sqlite.prepare(
    `INSERT INTO booking_guest_emails(booking_ref, recipient, status, claimed_at, sent_at)
     VALUES('ILO-DOD-PAST', 'past@gmail.com', 'sent', ?, ?), ('ILO-DOD-FUTURE', 'future@gmail.com', 'sent', ?, ?)`
  ).run(oldIso, oldIso, oldIso, oldIso);
  sqlite.prepare(
    `INSERT INTO email_alerts_log(id, direction, recipient, sender, subject, booking_ref, provider, status, detail, created_at)
     VALUES('em_old', 'outbound_guest', 'past@gmail.com', 'ILONGOSTAN', 'Receipt', 'ILO-DOD-PAST', 'gmail', 'sent', '{}', ?)`
  ).run(oldIso);
  sqlite.prepare(
    `INSERT INTO sync_retry_queue(id, job_type, hotel_id, payload_json, attempts, max_attempts, next_retry_at, status, created_at, updated_at)
     VALUES('job_old_done', 'GUEST_PDF_EMAIL_RETRY', 'lodge3', '{"booking":{"bookingRef":"ILO-DOD-PAST"}}', 1, 8, 0, 'completed', ?, ?)`
  ).run(oldIso, oldIso);

  // Simulate PMS folio sync showing l3r1 is now in_house_folio (checked in!) + l3r12 still future occupied
  await reconcileSnapshotToD1(env.DB, {
    lodgeId: 'lodge3',
    currentBusinessDay: todayEat,
    epoch: 2,
    seq: 5,
    occupiedRanges: [
      { roomId: 'l3r1', checkInDate: checkinStart, checkOutDate: checkinEnd, kind: 'in_house_folio' },
      { roomId: 'l3r12', checkInDate: futureStart, checkOutDate: futureEnd, kind: 'website_booking' },
    ],
  }, 'synced_cron');

  assert.equal(sqlite.prepare("SELECT status FROM bookings WHERE booking_ref = 'ILO-DOD-CHECKEDIN'").get().status, 'checked_in');

  // Checked-in booking stays in D1 until checkout; past-checkout and >1h cancelled rows prune immediately
  const pruneStats1 = await pruneUnusedServerData(env.DB, Date.now());
  assert.ok(pruneStats1.prunedBookings >= 2);

  const remainingWhileCheckedIn = sqlite.prepare('SELECT booking_ref FROM bookings ORDER BY booking_ref').all().map(r => r.booking_ref);
  assert.deepEqual(remainingWhileCheckedIn, ['ILO-DOD-CHECKEDIN', 'ILO-DOD-FUTURE']);

  // Double-booking prevention remains intact in availability_calendar for today/future while past dates are pruned
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM availability_calendar WHERE date < ?').get(todayEat).c, 0);
  assert.ok(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE room_id = 'l3r1' AND date = ?").get(todayEat).c >= 1);
  assert.ok(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE room_id = 'l3r12' AND date = ?").get(futureStart).c >= 1);

  // Once checked out and past checkout grace, checked-in booking prunes too while upcoming stays stay
  const postCheckoutNowMs = Date.parse(`${checkinEnd}T10:00:00+03:00`) + 3 * 3600_000;
  const pruneStats2 = await pruneUnusedServerData(env.DB, postCheckoutNowMs);
  assert.ok(pruneStats2.prunedBookings >= 1);

  const remainingRefs = sqlite.prepare('SELECT booking_ref FROM bookings ORDER BY booking_ref').all().map(r => r.booking_ref);
  assert.deepEqual(remainingRefs, ['ILO-DOD-FUTURE']);
  assert.ok(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE room_id = 'l3r12' AND date = ?").get(futureStart).c >= 1);

  // Email locks: orphaned >24h lock wiped, active booking lock kept
  const lockRefs = sqlite.prepare('SELECT booking_ref FROM booking_guest_emails ORDER BY booking_ref').all().map(r => r.booking_ref);
  assert.deepEqual(lockRefs, ['ILO-DOD-FUTURE']);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM email_alerts_log').get().c, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM sync_retry_queue').get().c, 0);
});

test('Bridge Audit: websiteBookingStatuses sync, stale-webhook race immunity, BOOKING_HAS_DEPOSIT 409 heal, and guestsCount arrival sync', async t => {
  const { signBridgeHeaders } = await import('../src/lib/pmsBridge.js');
  const todayEat = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const d1 = addDaysIso(todayEat, 3);
  const d2 = addDaysIso(todayEat, 5);
  const d3 = addDaysIso(todayEat, 8);
  const d4 = addDaysIso(todayEat, 10);

  let arrivalPayloadSeen = null;
  let cancelMode = 'deposit';
  const { worker, env, ctx, sqlite, bridgeSecret } = makeTestEnv(t, {
    pmsHandler: async (u, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      if (u.endsWith('/bookings/lock')) {
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          websiteBookingRef: body.websiteBookingRef,
          lodgeId: 'lodge3',
          roomId: 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 2,
          totalQuotedPrice: 80000,
          epoch: 5,
          seq: 10,
          snapshot: {
            lodgeId: 'lodge3',
            currentBusinessDay: todayEat,
            epoch: 5,
            seq: 10,
            serverTimestamp: new Date().toISOString(),
            rooms: [],
            occupiedRanges: [],
          },
        });
      }
      if (u.endsWith('/bookings/cancel')) {
        if (body.mode === 'update_arrival') {
          arrivalPayloadSeen = body;
          return Response.json({
            ok: true,
            updated: true,
            pmsBookingId: body.pmsBookingId,
            expectedArrivalTime: body.expectedArrivalTime,
            guestsCount: body.guestsCount,
            snapshot: {
              lodgeId: 'lodge3',
              currentBusinessDay: todayEat,
              epoch: 5,
              seq: 12,
              serverTimestamp: new Date().toISOString(),
              rooms: [
                { id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor', isOoo: false },
              ],
              occupiedRanges: [
                { roomId: 'l3r1', checkInDate: d1, checkOutDate: d2, kind: 'website_booking' },
              ],
              websiteBookingStatuses: [
                { ref: body.websiteBookingRef, pmsBookingId: body.pmsBookingId, status: 'confirmed_unpaid', roomId: 'l3r2', roomName: 'DO-641' },
              ],
            },
          });
        }
        if (cancelMode === 'deposit') {
          return Response.json(
            {
              code: 'BOOKING_HAS_DEPOSIT',
              error: 'A deposit has already been recorded for this reservation. Contact reception.',
            },
            { status: 409 }
          );
        }
      }
      return Response.json({ ok: true });
    },
  });

  // 1. Reconcile rooms + websiteBookingStatuses (checked_in, deposit_paid, cancelled with cancelled_at, room reassignment)
  // Also confirm legacy in_house_folio heuristic is skipped when websiteBookingStatuses array is provided.
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, created_at, updated_at)
     VALUES
       ('b_ws1', 'ILO-DOD-STAT1', 'k_ws1', 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', 'Guest One', '0744001101', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?),
       ('b_ws2', 'ILO-DOD-STAT2', 'k_ws2', 'lodge3', 'lodge3-standard', 'l3r2', 'DO-641', 'Guest Two', '0744001102', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?),
       ('b_ws3', 'ILO-DOD-STAT3', 'k_ws3', 'lodge3', 'lodge3-standard', 'l3r3', 'DO-642', 'Guest Three', '0744001103', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?),
       ('b_ws4', 'ILO-DOD-FOLIO', 'k_ws4', 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', 'Folio NonMatch', '0744001104', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?)`
  ).run(
    d3, d4, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
    d3, d4, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
    d3, d4, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
    d3, d4, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
  );

  await reconcileSnapshotToD1(env.DB, {
    lodgeId: 'lodge3',
    currentBusinessDay: todayEat,
    epoch: 5,
    seq: 4,
    serverTimestamp: '2026-06-01T00:00:00.000Z',
    rooms: [
      { id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor', isOoo: false },
      { id: 'l3r2', name: 'DO-641', price: 40000, floor: 'Ground Floor', isOoo: false },
      { id: 'l3r3', name: 'DO-642', price: 40000, floor: 'Ground Floor', isOoo: false },
    ],
    occupiedRanges: [
      { roomId: 'l3r1', checkInDate: d3, checkOutDate: d4, kind: 'in_house_folio' },
    ],
    websiteBookingStatuses: [
      { ref: 'ILO-DOD-STAT1', pmsBookingId: 'p1', status: 'checked_in', roomId: 'l3r1', roomName: 'DO-640' },
      { ref: 'ILO-DOD-STAT2', pmsBookingId: 'p2', status: 'deposit_paid', roomId: 'l3r2', roomName: 'DO-641' },
      { ref: 'ILO-DOD-STAT3', pmsBookingId: 'p3', status: 'cancelled', roomId: 'l3r3', roomName: 'DO-642' },
    ],
  }, 'synced');

  assert.equal(sqlite.prepare("SELECT status FROM bookings WHERE booking_ref = 'ILO-DOD-STAT1'").get().status, 'checked_in');
  assert.equal(sqlite.prepare("SELECT status FROM bookings WHERE booking_ref = 'ILO-DOD-STAT2'").get().status, 'deposit_paid');
  const canceledRow = sqlite.prepare("SELECT status, cancelled_at FROM bookings WHERE booking_ref = 'ILO-DOD-STAT3'").get();
  assert.equal(canceledRow.status, 'cancelled');
  assert.ok(canceledRow.cancelled_at);
  // Heuristic skipped because websiteBookingStatuses was present
  assert.equal(sqlite.prepare("SELECT status FROM bookings WHERE booking_ref = 'ILO-DOD-FOLIO'").get().status, 'confirmed_unpaid');

  // 2. Stale-webhook race immunity: POST /api/bookings bumps sync_state to (5, 10) AND preserves created_at > stale snapshot timestamp
  const olderSnapshotTs = new Date(Date.now() - 30_000).toISOString();
  const bookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.10.0.1' },
    body: JSON.stringify({
      idempotencyKey: 'idem-race-safe-1',
      hotelId: 'lodge3',
      roomTypeId: 'lodge3-standard',
      roomId: 'l3r1',
      checkInDate: d1,
      checkOutDate: d2,
      guestName: 'Race Proof Guest',
      guestPhone: '0744777888',
      guestsCount: 2,
      expectedArrivalTime: '14:00',
    }),
  }), env, ctx);
  assert.equal(bookRes.status, 201);
  const bookJson = await bookRes.json();
  const createdRef = bookJson.booking.bookingRef;
  assert.equal(sqlite.prepare("SELECT pms_seq FROM sync_state WHERE hotel_id = 'lodge3'").get().pms_seq, 10);

  // Older webhook (epoch 5, seq 8) must be rejected as stale_snapshot
  const staleHookPayload = JSON.stringify({
    event: 'PMS_AVAILABILITY_DELTA',
    lodgeId: 'lodge3',
    snapshot: {
      lodgeId: 'lodge3',
      currentBusinessDay: todayEat,
      epoch: 5,
      seq: 8,
      serverTimestamp: olderSnapshotTs,
      rooms: [{ id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor', isOoo: false }],
      occupiedRanges: [],
    },
  });
  const staleRes = await worker.fetch(new Request('https://web.test/webhooks/pms-sync', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...signBridgeHeaders({ method: 'POST', pathname: '/webhooks/pms-sync', rawBody: staleHookPayload, secret: bridgeSecret }),
    },
    body: staleHookPayload,
  }), env, ctx);
  assert.equal(staleRes.status, 200);
  const staleJson = await staleRes.json();
  assert.equal(staleJson.skipped, true);
  assert.equal(staleJson.reason, 'stale_snapshot');

  // Even a forced snapshot from olderSnapshotTs that omits the brand-new lock keeps website_booking cells alive
  const forcedOlderRes = await reconcileSnapshotToD1(env.DB, {
    lodgeId: 'lodge3',
    currentBusinessDay: todayEat,
    epoch: 5,
    seq: 9,
    serverTimestamp: olderSnapshotTs,
    rooms: [{ id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor', isOoo: false }],
    occupiedRanges: [],
  }, 'synced_forced', { force: true });
  assert.equal(forcedOlderRes.ok, true);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE hotel_id = 'lodge3' AND room_id = 'l3r1' AND date = ? AND source_kind = 'website_booking'").get(d1).c,
    1
  );

  // 3. POST /api/bookings/:ref/arrival forwards guestsCount and reconciles returned snapshot
  const etaRes = await worker.fetch(new Request(`https://web.test/api/bookings/${createdRef}/arrival`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.10.0.2' },
    body: JSON.stringify({
      contact: '0744777888',
      expectedArrivalTime: '17:45',
      guestsCount: 4,
      specialRequests: 'Quiet wing',
    }),
  }), env, ctx);
  assert.equal(etaRes.status, 200);
  assert.equal(arrivalPayloadSeen?.guestsCount, 4);
  const updatedRow = sqlite.prepare('SELECT guests_count, room_id, room_name FROM bookings WHERE booking_ref = ?').get(createdRef);
  assert.equal(updatedRow.guests_count, 4);
  assert.equal(updatedRow.room_id, 'l3r2');
  assert.equal(updatedRow.room_name, 'DO-641');

  // 4. POST /api/bookings/:ref/cancel handles 409 BOOKING_HAS_DEPOSIT by healing D1 status and returning reception contact
  const depCancelRes = await worker.fetch(new Request(`https://web.test/api/bookings/${createdRef}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.10.0.3' },
    body: JSON.stringify({ contact: '0744777888', reason: 'Want to cancel' }),
  }), env, ctx);
  assert.equal(depCancelRes.status, 409);
  const depCancelJson = await depCancelRes.json();
  assert.equal(depCancelJson.code, 'BOOKING_HAS_DEPOSIT');
  assert.ok(depCancelJson.hotelPhone);
  assert.equal(sqlite.prepare('SELECT status FROM bookings WHERE booking_ref = ?').get(createdRef).status, 'deposit_paid');
});

test('Urgent-only staff alerts & inbound anti-noise filtering protect ilongostanhotels@gmail.com', async t => {
  const { sqlite, db, env } = makeTestEnv(t);
  const sentStaffPayloads = [];
  const staffEnv = {
    ...env,
    EMAIL_SENDER: {
      async send(payload) {
        sentStaffPayloads.push(payload);
      },
    },
  };
  const sampleBooking = {
    booking_ref: 'ILO-DOD-20261204-FILT01',
    hotel_id: 'lodge3',
    room_name: 'DO-640',
    check_in_date: '2026-12-10',
    check_out_date: '2026-12-12',
    nights: 2,
    total_tzs: 80000,
    guest_name: 'Amina Juma',
    guest_phone: '0744123456',
    guest_email: 'amina@gmail.com',
  };
  const hotel = sqlite.prepare("SELECT * FROM hotels WHERE id = 'lodge3'").get();

  // 1. Non-urgent staff events are skipped without dispatching
  for (const skippedKind of ['ARRIVAL_UPDATED', 'SYSTEM_LOG', '']) {
    const res = await sendStaffBookingEmail(staffEnv, db, sampleBooking, hotel, skippedKind);
    assert.equal(res.provider, 'filtered');
    assert.equal(res.status, 'skipped_non_urgent');
  }
  assert.equal(sentStaffPayloads.length, 0);

  // 2. Both NEW_BOOKING and CANCELLED_BOOKING are skipped for business inbox (PMS tracks them automatically; confirmations go to guests), while SYSTEM_ALERT dispatches normally
  const newRes = await sendStaffBookingEmail(staffEnv, db, sampleBooking, hotel, 'NEW_BOOKING');
  const cancelRes = await sendStaffBookingEmail(staffEnv, db, sampleBooking, hotel, 'CANCELLED_BOOKING');
  const sysRes = await sendStaffBookingEmail(staffEnv, db, { subject: '[SYSTEM ALERT] Daily Audit Notice', message: 'Audit check ok' }, hotel, 'SYSTEM_ALERT');
  assert.equal(newRes.provider, 'filtered');
  assert.equal(newRes.status, 'skipped_sender_owned');
  assert.equal(cancelRes.provider, 'filtered');
  assert.equal(cancelRes.status, 'skipped_sender_owned');
  assert.equal(sysRes.status, 'sent');
  assert.equal(sentStaffPayloads.length, 1);
  assert.match(sentStaffPayloads[0].subject, /^\[SYSTEM ALERT\]/);

  // 2b. Inbound replies to noreply@ilongostan.com are rejected and NEVER forwarded
  const rejectedReasons = [];
  const noreplyForwarded = [];
  const noreplyRes = await handleInboundEmailMessage({
    from: 'Guest <amina@gmail.com>',
    to: 'noreply@ilongostan.com',
    headers: new Headers({ subject: 'Re: ILONGOSTAN - Booking Confirmation' }),
    setReject(reason) {
      rejectedReasons.push(reason);
    },
    async forward(addr) {
      noreplyForwarded.push(addr);
    },
  }, env);
  assert.deepEqual(noreplyRes, { forwarded: false, rejected: true, status: 'rejected_noreply' });
  assert.equal(noreplyForwarded.length, 0);
  assert.equal(rejectedReasons.length, 1);
  assert.match(rejectedReasons[0], /does not accept replies/i);

  // 3. Human guest email forwards to ilongostanhotels@gmail.com
  const forwardedTo = [];
  const humanMsg = {
    from: 'Amina <amina@gmail.com>',
    to: 'bookings@ilongostan.com',
    headers: new Headers({ subject: 'Airport pickup question' }),
    async forward(addr) {
      forwardedTo.push(addr);
    },
  };
  const humanRes = await handleInboundEmailMessage(humanMsg, env);
  assert.deepEqual(humanRes, { forwarded: true, status: 'forwarded' });
  assert.deepEqual(forwardedTo, ['ilongostanhotels@gmail.com']);

  // 4. Automated, bulk, bounce & no-reply noise is suppressed without forwarding
  const noiseCases = [
    { from: 'Cloudflare <noreply@notify.cloudflare.com>', headers: { subject: 'Routing notice' } },
    { from: 'mailer-daemon@googlemail.com', headers: { subject: 'Delivery Status Notification' } },
    { from: 'guest@example.com', headers: { subject: 'Out of office', 'Auto-Submitted': 'auto-replied' } },
    { from: 'promo@vendor.test', headers: { subject: 'Newsletter', Precedence: 'bulk' } },
  ];
  for (const nc of noiseCases) {
    const noiseForwarded = [];
    const res = await handleInboundEmailMessage(
      {
        from: nc.from,
        to: 'bookings@ilongostan.com',
        headers: new Headers(nc.headers),
        async forward(addr) {
          noiseForwarded.push(addr);
        },
      },
      env
    );
    assert.deepEqual(res, { forwarded: false, status: 'filtered_automated' });
    assert.equal(noiseForwarded.length, 0);
  }

  const filteredCount = sqlite
    .prepare("SELECT COUNT(*) AS c FROM email_alerts_log WHERE direction = 'inbound' AND status = 'filtered_automated'")
    .get().c;
  assert.equal(filteredCount, noiseCases.length);
});

test('Hotel 06:00 EAT business-day rollover, 13:00 check-in / 10:00 check-out schedule, pruning safety, PDF, email & UI parity', async t => {
  // 1. Boundary timestamps across EAT (UTC+3) 06:00 AM cutoff
  const boundaries = [
    ['2026-04-13T10:00:00Z', '2026-04-13', false, '13:00'], // 13:00 EAT Apr 13
    ['2026-04-13T20:59:59Z', '2026-04-13', false, '23:59'], // 23:59:59 EAT Apr 13
    ['2026-04-13T21:00:00Z', '2026-04-13', true, '00:00'],  // 00:00 EAT Apr 14
    ['2026-04-14T00:00:00Z', '2026-04-13', true, '03:00'],  // 03:00 EAT Apr 14
    ['2026-04-14T02:50:00Z', '2026-04-13', true, '05:50'],  // 05:50 EAT Apr 14
    ['2026-04-14T02:58:00Z', '2026-04-13', true, '05:58'],  // 05:58 EAT Apr 14
    ['2026-04-14T02:59:59Z', '2026-04-13', true, '05:59'],  // 05:59:59 EAT Apr 14
    ['2026-04-14T03:00:00Z', '2026-04-14', false, '06:00'], // 06:00:00 EAT Apr 14
    ['2026-04-14T03:01:00Z', '2026-04-14', false, '06:01'], // 06:01:00 EAT Apr 14
    ['2026-05-01T02:59:00Z', '2026-04-30', true, '05:59'],  // Month rollover before 06:00
    ['2026-05-01T03:00:00Z', '2026-05-01', false, '06:00'], // Month rollover at 06:00
    ['2027-01-01T02:59:00Z', '2026-12-31', true, '05:59'],  // Year rollover before 06:00
    ['2028-03-01T02:59:00Z', '2028-02-29', true, '05:59'],  // Leap-year Feb 29 before 06:00
  ];
  for (const [isoUtc, expectedDay, expectedLate, expectedEatTime] of boundaries) {
    const ms = Date.parse(isoUtc);
    assert.equal(hotelBusinessDayEatIso(ms), expectedDay, `hotelBusinessDayEatIso failed at ${isoUtc}`);
    const info = getHotelBusinessDayInfo(ms);
    assert.equal(info.businessDay, expectedDay);
    assert.equal(info.isLateNightWindow, expectedLate, `isLateNightWindow failed at ${isoUtc}`);
    assert.equal(info.eatTime, expectedEatTime, `eatTime failed at ${isoUtc}`);
    assert.equal(info.checkInTimeEat, STANDARD_CHECK_IN_TIME);
    assert.equal(info.checkOutTimeEat, STANDARD_CHECK_OUT_TIME);
    assert.equal(info.cutoffTimeEat, '06:00');
  }

  // 2. Worker API + D1 pruning behavior at 05:50 EAT vs 06:01 EAT on Apr 14
  let simulatedNowMs = Date.parse('2026-04-14T02:50:00Z'); // 05:50 EAT on Apr 14
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const m of ['0001_initial_schema.sql', '0002_seed_hotels.sql', '0003_hardening.sql', '0004_single_booking_email.sql', '0005_guest_history_lifecycle.sql', '0006_checkout_invoice_tracking.sql', '0007_query_plan_indexes.sql', '0008_com_admin_hub.sql', '0009_archive_daily_staging.sql', '0010_booking_amendments.sql', '0011_booking_modes_and_membership.sql']) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', m), 'utf8'));
  }
  const db = makeD1Shim(sqlite);
  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: 'test-rollover-bridge-secret-32-chars',
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
  };
  let roomSeq = 0;
  const worker = createWebsiteWorker({
    nowFn: () => simulatedNowMs,
    rawFetch: async (url, init = {}) => {
      if (String(url).endsWith('/bookings/lock')) {
        const b = JSON.parse(init.body);
        roomSeq++;
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${b.websiteBookingRef}`,
          roomId: b.roomId || `l3r${roomSeq}`,
          roomName: b.roomId === 'l3r1' ? 'DO-640' : `DO-R${roomSeq}`,
          pricePerNight: 40000,
          nights: 1,
          totalQuotedPrice: 40000,
        });
      }
      return Response.json({ ok: true });
    },
  });
  const ctx = { waitUntil(p) { Promise.resolve(p).catch(() => {}); } };

  // At 05:50 EAT on Apr 14: active business day is Apr 13
  const healthRes = await worker.fetch(new Request('https://web.test/api/health'), env, ctx);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.businessDayInfo.businessDay, '2026-04-13');
  assert.equal(healthJson.businessDayInfo.checkInTimeEat, '13:00');
  assert.equal(healthJson.businessDayInfo.checkOutTimeEat, '10:00');

  const hotelsBefore6 = await (await worker.fetch(new Request('https://web.test/api/hotels'), env, ctx)).json();
  assert.equal(hotelsBefore6.today, '2026-04-13');
  assert.equal(hotelsBefore6.tomorrow, '2026-04-14');
  assert.equal(hotelsBefore6.businessDayInfo.isLateNightWindow, true);

  const availBefore6 = await (await worker.fetch(new Request('https://web.test/api/hotels/dodoma/availability'), env, ctx)).json();
  assert.equal(availBefore6.checkInDate, '2026-04-13');
  assert.equal(availBefore6.checkOutDate, '2026-04-14');
  assert.equal(availBefore6.businessDayInfo.businessDay, '2026-04-13');

  // Booking for 13th at 05:50/05:58 EAT succeeds with ILO-DOD-20260413-* reference and situational lateNightNotice
  const book13Res = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.90.0.1' },
    body: JSON.stringify({
      idempotencyKey: 'rollover-13th-0550',
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: '2026-04-13',
      checkOutDate: '2026-04-14',
      expectedArrivalTime: '05:58',
      guestName: 'Night Arrival Guest',
      guestPhone: '0744123456',
    }),
  }), env, ctx);
  assert.equal(book13Res.status, 201);
  const book13Json = await book13Res.json();
  assert.match(book13Json.booking.bookingRef, /^ILO-DOD-20260413-/);
  assert.equal(book13Json.booking.lateNightNotice?.isLateNightBooking, true);
  assert.equal(book13Json.booking.lateNightNotice?.isSameDayImmediate, true);
  assert.equal(book13Json.booking.lateNightNotice?.bookedTimeEat, '05:50');

  // Booking for 14th (ahead) is also allowed at 05:50 EAT (booked past midnight -> includes situational lateNightNotice)
  const book14Res = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.90.0.2' },
    body: JSON.stringify({
      idempotencyKey: 'rollover-14th-ahead',
      hotelSlug: 'dodoma',
      roomId: 'l3r3',
      checkInDate: '2026-04-14',
      checkOutDate: '2026-04-15',
      guestName: 'Standard Arrival Guest',
      guestPhone: '0744654321',
    }),
  }), env, ctx);
  assert.equal(book14Res.status, 201);
  const book14LateJson = await book14Res.json();
  assert.equal(book14LateJson.booking.lateNightNotice?.isLateNightBooking, true);
  assert.equal(book14LateJson.booking.lateNightNotice?.isSameDayImmediate, false);

  // Booking for 12th is rejected at 05:50 EAT on Apr 14
  const book12Res = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.90.0.3' },
    body: JSON.stringify({
      idempotencyKey: 'rollover-12th-past',
      hotelSlug: 'dodoma',
      roomId: 'l3r6',
      checkInDate: '2026-04-12',
      checkOutDate: '2026-04-13',
      guestName: 'Too Old Guest',
      guestPhone: '0744000111',
    }),
  }), env, ctx);
  assert.equal(book12Res.status, 400);
  assert.equal((await book12Res.json()).code, 'INVALID_DATES');

  // Pruning at 05:50 EAT must NOT wipe active Apr 13 availability lock
  await pruneUnusedServerData(db, simulatedNowMs);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE date = '2026-04-13' AND room_id = 'l3r1'").get().c,
    1
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM bookings WHERE booking_ref = ?").get(book13Json.booking.bookingRef).c,
    1
  );

  // Advance clock to 06:01 EAT on Apr 14 -> business day rolls over to 2026-04-14
  simulatedNowMs = Date.parse('2026-04-14T03:01:00Z');

  const hotelsAfter6 = await (await worker.fetch(new Request('https://web.test/api/hotels'), env, ctx)).json();
  assert.equal(hotelsAfter6.today, '2026-04-14');
  assert.equal(hotelsAfter6.tomorrow, '2026-04-15');
  assert.equal(hotelsAfter6.businessDayInfo.isLateNightWindow, false);

  const availAfter6 = await (await worker.fetch(new Request('https://web.test/api/hotels/dodoma/availability'), env, ctx)).json();
  assert.equal(availAfter6.checkInDate, '2026-04-14');
  assert.equal(availAfter6.checkOutDate, '2026-04-15');

  // At 06:01 EAT on Apr 14, stale requests for Apr 13 availability are strictly clamped to Apr 14 (13th completely unseen)
  const clampedAvailAfter6 = await (
    await worker.fetch(new Request('https://web.test/api/hotels/dodoma/availability?checkIn=2026-04-13&checkOut=2026-04-15'), env, ctx)
  ).json();
  assert.equal(clampedAvailAfter6.clampedFromPastDate, true);
  assert.equal(clampedAvailAfter6.checkInDate, '2026-04-14');
  assert.equal(clampedAvailAfter6.checkOutDate, '2026-04-16'); // preserves 2-night duration

  // At 06:01 EAT on Apr 14, booking the 13th is rejected while booking the 14th succeeds (and has lateNightNotice === null)
  const rejected13After6 = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.90.0.4' },
    body: JSON.stringify({
      idempotencyKey: 'rollover-13th-after-0601',
      hotelSlug: 'dodoma',
      roomId: 'l3r6',
      checkInDate: '2026-04-13',
      checkOutDate: '2026-04-14',
      guestName: 'After 6AM Attempt',
      guestPhone: '0744222333',
    }),
  }), env, ctx);
  assert.equal(rejected13After6.status, 400);
  assert.equal((await rejected13After6.json()).code, 'INVALID_DATES');

  const ok14After6 = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.90.0.5' },
    body: JSON.stringify({
      idempotencyKey: 'rollover-14th-after-0601',
      hotelSlug: 'dodoma',
      roomId: 'l3r6',
      checkInDate: '2026-04-14',
      checkOutDate: '2026-04-15',
      guestName: 'Daytime Guest',
      guestPhone: '0744333444',
    }),
  }), env, ctx);
  assert.equal(ok14After6.status, 201);
  const ok14Json = await ok14After6.json();
  assert.equal(ok14Json.booking.lateNightNotice, null);

  // Pruning after 06:00 EAT cleans Apr 13 while preserving Apr 14 locks
  await pruneUnusedServerData(db, simulatedNowMs);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE date < '2026-04-14'").get().c, 0);
  assert.ok(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE date = '2026-04-14'").get().c >= 2);

  // 3. Frontend VM verification (no pre-booking banner, 05:50 vs 06:01 EAT clamping, situational confirmation copy)
  const RealDate = Date;
  let vmNowMs = RealDate.parse('2026-04-14T02:50:00Z'); // 05:50 EAT Apr 14
  class MockDate extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [vmNowMs]));
    }
    static now() {
      return vmNowMs;
    }
  }
  const passCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/qr-pass.js'), 'utf8');
  const engineCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/booking-engine.js'), 'utf8');
  const portalCode = fs.readFileSync(path.join(ROOT, 'public/assets/js/guest-portal.js'), 'utf8');
  assert.equal(engineCode.includes('ilo-late-night-banner'), false, 'booking-engine.js must not contain pre-booking ilo-late-night-banner');
  assert.equal(engineCode.includes('ilo-late-night-modal-note'), false, 'booking-engine.js must not contain pre-booking ilo-late-night-modal-note');
  assert.equal(portalCode.includes('ilo-late-night-banner'), false, 'guest-portal.js must not contain pre-booking ilo-late-night-banner');

  const vmElements = new Map();
  const makeVmEl = (id = '') => ({
    id,
    value: '',
    min: '',
    max: '',
    href: '',
    download: '',
    textContent: '',
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {},
    insertAdjacentElement() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute() {},
    focus() {},
    click() {},
    appendChild() {},
    removeChild() {},
  });
  const modalBody = makeVmEl('iloModalBody');
  modalBody._html = '';
  Object.defineProperty(modalBody, 'innerHTML', {
    get() { return modalBody._html; },
    set(v) {
      modalBody._html = String(v);
      for (const id of ['iloBookingForm', 'iloGuestName', 'iloGuestPhone', 'iloGuestEmail', 'iloGuestsCount', 'iloConfirmBtn', 'iloFormFeedback']) {
        if (modalBody._html.includes(`id="${id}"`)) {
          vmElements.set(id, makeVmEl(id));
        } else {
          vmElements.delete(id);
        }
      }
      const etaMatch = modalBody._html.match(/id="iloEta"[^>]*value="([^"]*)"/);
      if (etaMatch) {
        const etaEl = makeVmEl('iloEta');
        etaEl.value = etaMatch[1];
        vmElements.set('iloEta', etaEl);
      }
    },
  });
  vmElements.set('iloModalBody', modalBody);
  vmElements.set('iloModalTitle', makeVmEl('iloModalTitle'));
  vmElements.set('iloModalBadge', makeVmEl('iloModalBadge'));
  vmElements.set('iloBookingModalBackdrop', makeVmEl('iloBookingModalBackdrop'));

  let createdBlobParts = null;
  const domListeners = {};
  const winListeners = {};
  const vmSandbox = {
    Date: MockDate,
    Math, JSON, Number, String, Boolean, Array, Map, Set, Object, Intl, Promise,
    Blob: class MockBlob { constructor(parts) { createdBlobParts = parts; } },
    URL: { createObjectURL: () => 'blob:https://web.test/ics-1', revokeObjectURL: () => {} },
    HTMLElement: class HTMLElement {},
    CustomEvent: class CustomEvent { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    requestAnimationFrame: fn => fn(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    dispatchEvent: () => {},
    addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { hash: '', search: '', pathname: '/' },
    fetch: async () => Response.json({ ok: true, authenticated: false, guest: null, bookings: [] }),
    document: {
      visibilityState: 'visible',
      getElementById: id => vmElements.get(id) || null,
      createElement: tag => makeVmEl(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (domListeners[ev] ||= []).push(fn); },
      body: { appendChild: () => {}, removeChild: () => {}, style: {}, classList: { toggle: () => {} } },
      documentElement: { style: { setProperty: () => {} } },
    },
    ILONGOSTAN_FIREBASE_GUEST_CONFIG: { projectId: 'test-proj' },
  };
  vmSandbox.window = vmSandbox;
  vmSandbox.globalThis = vmSandbox;
  vm.createContext(vmSandbox);
  vm.runInContext(passCode, vmSandbox);
  vm.runInContext(engineCode, vmSandbox);

  assert.equal(vmSandbox.IlongostanBooking.todayIso(), '2026-04-13');
  assert.equal(vmSandbox.IlongostanBooking.getHotelBusinessDayInfo().isLateNightWindow, true);
  assert.equal(vmSandbox.IlongostanBooking.getHotelBusinessDayInfo().eatTime, '05:50');

  // Pre-booking checkout modal does NOT show any late-night banner or note
  vmSandbox.IlongostanBooking.openBookingModal({
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomTypeSlug: 'standard',
    roomTypeName: 'Standard Room',
    roomId: 'l3r1',
    roomName: 'DO-640',
    checkInDate: '2026-04-13',
    checkOutDate: '2026-04-14',
    nights: 1,
    pricePerNightTzs: 40000,
    skipAccountGate: true,
    choseGuest: true,
  });
  assert.match(modalBody.innerHTML, /CHECK-IN \(FROM 13:00 EAT\)/);
  assert.match(modalBody.innerHTML, /CHECK-OUT \(BY 10:00 EAT\)/);
  assert.equal(/Late-Night Same-Day|Same-day early-morning entry/i.test(modalBody.innerHTML), false);
  assert.equal(vmElements.get('iloEta')?.value, '05:50');
  assert.equal(
    /Account|Sign In|Signed in|Booking as Guest|Gmail|Google|1\. Account|2\. Customer|Remember my|Save stay details/i.test(modalBody.innerHTML),
    false
  );

  // Also test Homepage DOM rollover at 05:50 -> 06:01 EAT
  const homeCiEl = makeVmEl('homeCheckIn');
  const homeCoEl = makeVmEl('homeCheckOut');
  const homeRoomsEl = makeVmEl('homeLiveRooms');
  const homeNightsEl = makeVmEl('homeNightsLabel');
  vmElements.set('homeCheckIn', homeCiEl);
  vmElements.set('homeCheckOut', homeCoEl);
  vmElements.set('homeLiveRooms', homeRoomsEl);
  vmElements.set('homeNightsLabel', homeNightsEl);
  for (const fn of domListeners.DOMContentLoaded || []) fn();
  assert.equal(homeCiEl.min, '2026-04-13');
  assert.equal(homeCiEl.value, '2026-04-13');
  assert.equal(homeCoEl.value, '2026-04-14');

  // Advance clock to 06:01 EAT on Apr 14 -> rollover immediately hides Apr 13
  vmNowMs = RealDate.parse('2026-04-14T03:01:00Z');
  assert.equal(vmSandbox.IlongostanBooking.todayIso(), '2026-04-14');
  assert.equal(vmSandbox.IlongostanBooking.getHotelBusinessDayInfo().isLateNightWindow, false);
  for (const fn of winListeners.focus || []) fn();
  assert.equal(homeCiEl.min, '2026-04-14');
  assert.equal(homeCiEl.value, '2026-04-14');
  assert.equal(homeCoEl.value, '2026-04-15');

  // openBookingModal after 06:01 clamps stale Apr 13 check-in to Apr 14 automatically
  vmSandbox.IlongostanBooking.openBookingModal({
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomTypeSlug: 'standard',
    roomTypeName: 'Standard Room',
    roomId: 'l3r6',
    roomName: 'DO-650',
    checkInDate: '2026-04-13',
    checkOutDate: '2026-04-14',
    nights: 1,
    pricePerNightTzs: 40000,
    skipAccountGate: true,
    choseGuest: true,
  });
  assert.match(modalBody.innerHTML, /2026-04-14/);
  assert.equal(modalBody.innerHTML.includes('2026-04-13'), false);

  // 4. Situational confirmation HTML, Pass HTML, .ics, PDF, and Email verification
  const pastMidnightSameDayBooking = {
    bookingRef: 'ILO-DOD-20260413-NIGHT1',
    hotelSlug: 'dodoma',
    roomName: 'DO-640',
    guestName: 'Juma Hassan',
    guestPhone: '0744111222',
    checkInDate: '2026-04-13',
    checkOutDate: '2026-04-14',
    nights: 1,
    pricePerNightTzs: 40000,
    totalTzs: 40000,
    expectedArrivalTime: '02:12',
    createdAt: '2026-04-13T23:12:00Z', // 02:12 EAT Apr 14 (past midnight)
    specialRequests: 'Quiet high floor please with early morning coffee and late flight luggage storage ready.',
  };
  const pastMidnightFutureBooking = {
    bookingRef: 'ILO-DOD-20260414-NIGHT2',
    hotelSlug: 'dodoma',
    roomName: 'DO-650',
    guestName: 'Amina Bakari',
    guestPhone: '0744999888',
    checkInDate: '2026-04-14',
    checkOutDate: '2026-04-15',
    nights: 1,
    pricePerNightTzs: 40000,
    totalTzs: 40000,
    createdAt: '2026-04-13T23:12:00Z', // 02:12 EAT Apr 14 (past midnight)
  };
  const daytimeBooking = {
    bookingRef: 'ILO-DOD-20260414-DAY001',
    hotelSlug: 'dodoma',
    roomName: 'DO-650',
    guestName: 'Neema Juma',
    guestPhone: '0744777888',
    checkInDate: '2026-04-14',
    checkOutDate: '2026-04-15',
    nights: 1,
    pricePerNightTzs: 40000,
    totalTzs: 40000,
    expectedArrivalTime: '15:30',
    createdAt: '2026-04-14T03:01:00Z', // 06:01 EAT Apr 14 (NOT past midnight)
    specialRequests: 'Quiet floor',
  };

  assert.equal(getBookingLateNightInfo(daytimeBooking), null);
  assert.equal(getBookingLateNightInfo(pastMidnightSameDayBooking)?.isSameDayImmediate, true);
  assert.equal(getBookingLateNightInfo(pastMidnightFutureBooking)?.isSameDayImmediate, false);

  // Guest confirmation HTML & Pass HTML: situational note present ONLY for past-midnight bookings
  const nightGuestHtml = vmSandbox.IlongostanPass.buildGuestConfirmationHtml(pastMidnightSameDayBooking);
  const nightFutureHtml = vmSandbox.IlongostanPass.buildGuestConfirmationHtml(pastMidnightFutureBooking);
  const dayGuestHtml = vmSandbox.IlongostanPass.buildGuestConfirmationHtml(daytimeBooking);
  assert.match(nightGuestHtml, /ilo-late-night-confirm-note/);
  assert.match(nightGuestHtml, /02:12 EAT/);
  assert.match(nightGuestHtml, /06:00 EAT/);
  assert.match(nightFutureHtml, /ilo-late-night-confirm-note/);
  assert.match(nightFutureHtml, /02:12 EAT/);
  assert.equal(/ilo-late-night-confirm-note|06:00 EAT|Late-Night/i.test(dayGuestHtml), false);

  const nightPassHtml = vmSandbox.IlongostanPass.buildPassHtml(pastMidnightSameDayBooking);
  const dayPassHtml = vmSandbox.IlongostanPass.buildPassHtml(daytimeBooking);
  assert.match(nightPassHtml, /ilo-late-night-confirm-note/);
  assert.equal(/ilo-late-night-confirm-note|06:00 EAT|Late-Night/i.test(dayPassHtml), false);

  // .ics Calendar Invite: situational 06:00 EAT only for past-midnight bookings
  vmSandbox.IlongostanPass.downloadCalendarInvite(pastMidnightSameDayBooking);
  const nightIcsText = String(createdBlobParts?.[0] || '');
  assert.match(nightIcsText, /DTSTART:20260413T100000Z/);
  assert.match(nightIcsText, /DTEND:20260414T070000Z/);
  assert.match(nightIcsText, /06:00 EAT/);

  vmSandbox.IlongostanPass.downloadCalendarInvite(daytimeBooking);
  const dayIcsText = String(createdBlobParts?.[0] || '');
  assert.match(dayIcsText, /13:00 EAT/);
  assert.match(dayIcsText, /10:00 EAT/);
  assert.equal(/06:00 EAT|Late-Night/i.test(dayIcsText), false);

  // PDF & Email: situational late-night info ONLY for past-midnight bookings (+ stress layout check with extras+notes)
  const nightPdfRes = generateBookingConfirmationPdf(pastMidnightSameDayBooking, null, {
    companyName: 'Safari Tech Ltd',
    companyTin: '123-456-789',
    preCheckedIn: true,
    signatureText: 'Juma Hassan',
    companions: ['Asha Hassan'],
  });
  const nightPdfRaw = Buffer.from(nightPdfRes.bytes).toString('latin1');
  assert.ok(nightPdfRes.bytes.length > 2000);
  assert.match(nightPdfRaw, /LATE-NIGHT SAME-DAY BOOKING/);
  assert.match(nightPdfRaw, /06:00 EAT/);

  const dayPdfRaw = Buffer.from(generateBookingConfirmationPdf(daytimeBooking).bytes).toString('latin1');
  assert.match(dayPdfRaw, /From 13:00 EAT/);
  assert.match(dayPdfRaw, /By 10:00 EAT/);
  assert.equal(/06:00 EAT|Late-Night/i.test(dayPdfRaw), false);
  assert.equal(dayPdfRaw.includes('14:00 EAT') || dayPdfRaw.includes('11:00 EAT'), false);

  const nightEmailTxt = buildGuestBookingEmailText(pastMidnightSameDayBooking);
  assert.match(nightEmailTxt, /06:00 EAT/);
  assert.match(nightEmailTxt, /Late-Night Notice/);
  const dayEmailTxt = buildGuestBookingEmailText(daytimeBooking);
  assert.match(dayEmailTxt, /from 13:00 EAT/);
  assert.match(dayEmailTxt, /by 10:00 EAT/);
  assert.equal(/06:00 EAT|Late-Night/i.test(dayEmailTxt), false);

  const nightEmailHtml = buildGuestBookingEmailHtml(pastMidnightSameDayBooking);
  assert.match(nightEmailHtml, /06:00 EAT/);
  const dayEmailHtml = buildGuestBookingEmailHtml(daytimeBooking);
  assert.match(dayEmailHtml, /from 13:00 EAT/);
  assert.match(dayEmailHtml, /by 10:00 EAT/);
  assert.equal(/06:00 EAT|Late-Night/i.test(dayEmailHtml), false);

  for (const page of ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html', 'portal.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.match(html, /booking-lifecycle\.js\?v=15\.2/, `${page} missing booking-lifecycle.js?v=15.2`);
    assert.match(html, /booking-engine\.js\?v=16\.0/, `${page} missing booking-engine.js?v=16.0`);
    assert.match(html, /qr-pass\.js\?v=15\.2/, `${page} missing qr-pass.js?v=15.2`);
    assert.match(html, /booking\.css\?v=16\.0/, `${page} missing booking.css?v=16.0`);
    assert.equal(/\b(?:14:00|11:00)\b/.test(html), false, `${page} still contains stale 14:00 or 11:00`);
    if (page !== 'portal.html') {
      assert.match(html, /"checkinTime":\s*"13:00"/, `${page} JSON-LD checkinTime must be 13:00`);
      assert.match(html, /"checkoutTime":\s*"10:00"/, `${page} JSON-LD checkoutTime must be 10:00`);
    } else {
      assert.match(html, /guest-portal\.js\?v=16\.0/, 'portal.html missing guest-portal.js?v=16.0');
    }
  }

  // 5. Modern Hotel Dual-Month Date-Range Picker grid helpers & past-day omission
  assert.equal(vmSandbox.IlongostanBooking.formatShortStayDate('2026-12-03'), 'Thu, Dec 3');
  assert.equal(vmSandbox.IlongostanBooking.formatFullStayDate('2026-12-04'), 'Fri, 4 Dec 2026');

  const gridBeforeCutoff = vmSandbox.IlongostanBooking.buildCalendarMonthGrid(2026, 3, '2026-04-13', '2027-06-01');
  const flatBefore = gridBeforeCutoff.weeks.flat();
  assert.equal(flatBefore.some(c => c.iso === '2026-04-12'), false);
  assert.equal(flatBefore.some(c => c.type === 'day' && c.iso === '2026-04-13'), true);

  const gridAfterCutoff = vmSandbox.IlongostanBooking.buildCalendarMonthGrid(2026, 3, '2026-04-14', '2027-06-01');
  const flatAfter = gridAfterCutoff.weeks.flat();
  assert.equal(flatAfter.some(c => c.iso === '2026-04-13'), false);
  assert.equal(flatAfter.find(c => c.type === 'day')?.iso, '2026-04-14');

  const lateMonthGrid = vmSandbox.IlongostanBooking.buildCalendarMonthGrid(2026, 3, '2026-04-28', '2027-06-01');
  assert.equal(lateMonthGrid.weeks.length, 1);
  assert.equal(lateMonthGrid.weeks[0][0].type, 'blank');
  assert.equal(lateMonthGrid.weeks[0][1].type, 'blank');
  assert.equal(lateMonthGrid.weeks[0][2].iso, '2026-04-28');
  assert.equal(lateMonthGrid.weeks[0][2].type, 'day');

  // attachDateRangePicker degrades safely in non-DOM test sandboxes
  const safeNoop = vmSandbox.IlongostanBooking.attachDateRangePicker({ checkInEl: homeCiEl, checkOutEl: homeCoEl });
  assert.equal(typeof safeNoop.sync, 'function');
  assert.equal(typeof safeNoop.close, 'function');
});

test('Lifecycle Engine Parity: website expires non-checked-in bookings at checkOutTime EAT, checked-in until checkout, and all cancel sources', () => {
  const lifecycleSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/booking-lifecycle.js'), 'utf8');
  const vmCtx = { Math, Date, String, Number, Boolean, Array, Object, Set, Map, JSON };
  vm.createContext(vmCtx);
  vm.runInContext(lifecycleSrc, vmCtx);
  const browserApi = vmCtx.IlongostanLifecycle;
  assert.ok(browserApi && typeof browserApi.computeBookingLifecycle === 'function');

  const baseUnpaid = {
    bookingRef: 'ILO-DOD-LC-1',
    status: 'confirmed_unpaid',
    paymentState: 'unpaid',
    checkInDate: '2027-07-10',
    checkOutDate: '2027-07-12',
    createdAt: '2027-07-10T09:00:00+03:00',
    unpaidHoldUntil: '21:00',
    checkOutTime: '10:00',
  };

  const cases = [
    {
      name: 'unpaid before 21:00 EAT -> upcoming',
      booking: baseUnpaid,
      nowMs: Date.parse('2027-07-10T20:59:00+03:00'),
      phase: 'upcoming',
      isTerminal: false,
      tone: 'confirmed',
    },
    {
      name: 'unpaid at 21:30 EAT on check-in day still active until checkout -> upcoming',
      booking: baseUnpaid,
      nowMs: Date.parse('2027-07-10T21:30:00+03:00'),
      phase: 'upcoming',
      isTerminal: false,
      tone: 'confirmed',
    },
    {
      name: 'unpaid just before checkOutDate 10:00 EAT -> upcoming',
      booking: baseUnpaid,
      nowMs: Date.parse('2027-07-12T09:59:00+03:00'),
      phase: 'upcoming',
      isTerminal: false,
      tone: 'confirmed',
    },
    {
      name: 'unpaid at checkOutDate 10:00 EAT if not checked in -> expired',
      booking: baseUnpaid,
      nowMs: Date.parse('2027-07-12T10:00:00+03:00'),
      phase: 'expired',
      isTerminal: true,
      tone: 'expired',
    },
    {
      name: 'partial deposit stays active past 21:00 EAT and expires at checkOutDate 10:00 EAT',
      booking: { ...baseUnpaid, bookingRef: 'ILO-DOD-LC-PART', status: 'deposit_paid', paymentState: 'partial' },
      nowMs: Date.parse('2027-07-12T10:05:00+03:00'),
      phase: 'expired',
      isTerminal: true,
      tone: 'expired',
    },
    {
      name: 'full paid holds until checkOutDate 10:00 EAT',
      booking: { ...baseUnpaid, bookingRef: 'ILO-DOD-LC-PAID', status: 'deposit_paid', paymentState: 'paid' },
      nowMs: Date.parse('2027-07-12T09:30:00+03:00'),
      phase: 'upcoming',
      isTerminal: false,
      tone: 'confirmed',
    },
    {
      name: 'full paid expires after checkOutDate 10:00 EAT if never checked in',
      booking: { ...baseUnpaid, bookingRef: 'ILO-DOD-LC-PAIDEXP', status: 'deposit_paid', paymentState: 'paid' },
      nowMs: Date.parse('2027-07-12T10:05:00+03:00'),
      phase: 'expired',
      isTerminal: true,
      tone: 'expired',
    },
    {
      name: 'checked_in stays in_house even after 21:00 EAT',
      booking: { ...baseUnpaid, bookingRef: 'ILO-DOD-LC-IN', status: 'checked_in', checkedInAt: '2027-07-10T14:00:00+03:00' },
      nowMs: Date.parse('2027-07-11T22:00:00+03:00'),
      phase: 'in_house',
      isTerminal: false,
      tone: 'active',
    },
    {
      name: 'checked_in becomes completed after checkout time or early checked_out',
      booking: { ...baseUnpaid, bookingRef: 'ILO-DOD-LC-OUT', status: 'checked_out', checkedInAt: '2027-07-10T14:00:00+03:00', checkedOutAt: '2027-07-11T09:15:00+03:00' },
      nowMs: Date.parse('2027-07-11T09:20:00+03:00'),
      phase: 'completed',
      isTerminal: true,
      tone: 'completed',
    },
  ];

  for (const c of cases) {
    const srv = computeBookingLifecycle(c.booking, c.nowMs);
    const brw = browserApi.computeBookingLifecycle(c.booking, c.nowMs);
    assert.deepEqual(JSON.parse(JSON.stringify(brw)), JSON.parse(JSON.stringify(srv)), `Server/browser lifecycle parity mismatch for ${c.name}`);
    assert.equal(srv.phase, c.phase, `${c.name} phase mismatch`);
    assert.equal(srv.isTerminal, c.isTerminal, `${c.name} isTerminal mismatch`);
    assert.equal(srv.tone, c.tone, `${c.name} tone mismatch`);
  }

  for (const src of ['guest_online', 'guest_via_reception', 'hotel_cancel', 'hotel_delete']) {
    const canBooking = { ...baseUnpaid, bookingRef: `ILO-CAN-${src}`, status: 'cancelled', cancelSource: src };
    const srv = computeBookingLifecycle(canBooking, Date.parse('2027-07-10T18:00:00+03:00'));
    const brw = browserApi.computeBookingLifecycle(canBooking, Date.parse('2027-07-10T18:00:00+03:00'));
    assert.deepEqual(JSON.parse(JSON.stringify(brw)), JSON.parse(JSON.stringify(srv)));
    assert.equal(srv.phase, src === 'hotel_delete' ? 'removed' : 'cancelled');
    assert.equal(srv.group, 'history');
    assert.equal(srv.cancelSource, src);
    assert.equal(srv.isTerminal, true);
  }

  // Deterministic transition timestamp (check-out time 10:00 EAT) & merge preference ordering
  const nextMs = nextTransitionMs([baseUnpaid], Date.parse('2027-07-10T20:00:00+03:00'));
  assert.equal(nextMs, Date.parse('2027-07-12T10:00:00+03:00'));
  const merged = mergeBookingRecords(
    { bookingRef: 'ILO-MERGE-1', status: 'confirmed_unpaid', guestEmail: 'a@gmail.com' },
    { bookingRef: 'ILO-MERGE-1', status: 'checked_in', checkedInAt: '2027-07-10T14:00:00Z' }
  );
  assert.equal(merged.status, 'checked_in');
  assert.equal(merged.guestEmail, 'a@gmail.com');
});

test('Zero-Permanent-DB Relay, Ack & Cross-User Security: completed stays relay phone-free, ack isolates owners, and >90d relay rows purge', async t => {
  const { worker, env, ctx, sqlite } = makeTestEnv(t);
  const guestSession = {
    uid: 'fb:owner-guest',
    email: 'owner.guest@gmail.com',
    phone: '+255744111222',
    displayName: 'Owner Guest',
    authProvider: 'firebase',
    emailVerified: true,
  };
  const ownerCookie = buildGuestCookieHeader(issueGuestSessionToken(guestSession, env), 3600).split(';')[0];
  const otherCookie = buildGuestCookieHeader(issueGuestSessionToken({
    uid: 'fb:other-guest',
    email: 'other.guest@gmail.com',
    displayName: 'Other Guest',
    authProvider: 'firebase',
    emailVerified: true,
  }, env), 3600).split(';')[0];

  const todayEat = hotelBusinessDayEatIso();
  const pastIn = addDaysIso(todayEat, -5);
  const pastOut = addDaysIso(todayEat, -3);
  const pastIso = new Date(Date.now() - 4 * 86400_000).toISOString();

  // Seed checked_out stay, past unpaid expired stay, and hotel_cancelled stay owned by Owner Guest
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, guest_uid, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, payment_state, checked_in_at, checked_out_at, created_at, updated_at)
     VALUES('b_rel_1', 'ILO-DOD-RELAY1', 'kr1', 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', 'Owner Guest', '+255744111222', 'owner.guest@gmail.com', 'fb:owner-guest', ?, ?, 2, 40000, 80000, 'checked_out', 'paid', ?, ?, ?, ?)`
  ).run(pastIn, pastOut, pastIso, pastIso, pastIso, pastIso);
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, guest_uid, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, payment_state, cancel_source, cancel_note, created_at, updated_at)
     VALUES('b_rel_2', 'ILO-DOD-RELAY2', 'kr2', 'lodge3', 'lodge3-standard', 'l3r2', 'DO-J9', 'Owner Guest', '+255744111222', 'owner.guest@gmail.com', 'fb:owner-guest', ?, ?, 2, 50000, 100000, 'cancelled', 'unpaid', 'hotel_cancel', 'Water maintenance in wing', ?, ?)`
  ).run(addDaysIso(todayEat, 4), addDaysIso(todayEat, 6), pastIso, pastIso);
  // Seed expired >90d relay row that must purge
  sqlite.prepare(
    `INSERT INTO guest_history_relay(booking_ref, guest_uid, guest_email_hash, final_phase, record_json, created_at, expires_at)
     VALUES('ILO-DOD-OLDRELAY', 'fb:owner-guest', NULL, 'completed', '{"bookingRef":"ILO-DOD-OLDRELAY"}', '2020-01-01T00:00:00Z', '2020-04-01T00:00:00Z')`
  ).run();

  const pruneStats = await pruneUnusedServerData(env.DB, Date.now());
  assert.equal(pruneStats.prunedBookings, 2);
  assert.equal(pruneStats.relayedBookings, 2);
  assert.equal(pruneStats.prunedRelay, 1);

  // Server bookings table is clean; relay stores zero guest_phone
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM bookings').get().c, 0);
  const relayRows = sqlite.prepare('SELECT booking_ref, final_phase, record_json FROM guest_history_relay ORDER BY booking_ref').all();
  assert.deepEqual(relayRows.map(r => r.booking_ref), ['ILO-DOD-RELAY1', 'ILO-DOD-RELAY2']);
  for (const rr of relayRows) {
    const parsed = JSON.parse(rr.record_json);
    assert.equal(parsed.guestPhone, undefined, 'Relay record must omit guestPhone');
  }

  // Owner sees relayed history via /api/guest/me
  const meRes = await worker.fetch(new Request('https://web.test/api/guest/me', {
    headers: { Cookie: ownerCookie },
  }), env, ctx);
  assert.equal(meRes.status, 200);
  const meJson = await meRes.json();
  assert.equal(meJson.history.length, 2);
  const h1 = meJson.history.find(h => h.bookingRef === 'ILO-DOD-RELAY1');
  const h2 = meJson.history.find(h => h.bookingRef === 'ILO-DOD-RELAY2');
  assert.equal(h1.lifecycle.phase, 'completed');
  assert.equal(h2.lifecycle.phase, 'cancelled');
  assert.equal(h2.cancelSource, 'hotel_cancel');
  assert.equal(h2.cancelNote, 'Water maintenance in wing');

  // Different signed-in guest CANNOT ack (delete) owner's relay rows
  const badAckRes = await worker.fetch(new Request('https://web.test/api/guest/history/ack', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: otherCookie, Origin: 'https://web.test' },
    body: JSON.stringify({ bookingRefs: ['ILO-DOD-RELAY1', 'ILO-DOD-RELAY2'] }),
  }), env, ctx);
  assert.equal(badAckRes.status, 200);
  assert.equal((await badAckRes.json()).acknowledged, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM guest_history_relay').get().c, 2);

  // Owner acknowledging ONLY deletes owner's acknowledged refs after client confirms Google Drive write
  const ackRes = await worker.fetch(new Request('https://web.test/api/guest/history/ack', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: 'https://web.test' },
    body: JSON.stringify({ bookingRefs: ['ILO-DOD-RELAY1'] }),
  }), env, ctx);
  assert.equal(ackRes.status, 200);
  assert.equal((await ackRes.json()).acknowledged, 1);
  assert.deepEqual(
    sqlite.prepare('SELECT booking_ref FROM guest_history_relay').all().map(r => r.booking_ref),
    ['ILO-DOD-RELAY2']
  );
});

test('PMS Cancellation/Deletion Provenance & Deduped Status Email: webhook transitions update D1 and email guest exactly once per hotel/reception cancel', async t => {
  const sentEmails = [];
  const sqliteRef = { sqlite: null };
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const m of [
    '0001_initial_schema.sql',
    '0002_seed_hotels.sql',
    '0003_hardening.sql',
    '0004_single_booking_email.sql',
    '0005_guest_history_lifecycle.sql',
    '0006_checkout_invoice_tracking.sql',
    '0007_query_plan_indexes.sql',
    '0008_com_admin_hub.sql',
    '0009_archive_daily_staging.sql',
    '0010_booking_amendments.sql',
    '0011_booking_modes_and_membership.sql',
  ]) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', m), 'utf8'));
  }
  sqliteRef.sqlite = sqlite;

  const db = makeD1Shim(sqlite);
  const bridgeSecret = 'test-bridge-secret-32-bytes-long-abc123';
  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: bridgeSecret,
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com',
    BOOKING_FROM_NAME: 'ILONGOSTAN',
    CANONICAL_DOMAIN: 'ilongostanlodge.com',
    RESEND_API_KEY: 're_test_status_emails',
  };
  const worker = createWebsiteWorker({
    rawFetch: async (url, init = {}) => {
      if (String(url).includes('api.resend.com/emails')) {
        sentEmails.push(JSON.parse(init.body));
        return Response.json({ id: `em_${sentEmails.length}` });
      }
      return Response.json({ ok: true });
    },
  });
  const pendingBg = [];
  const ctx = { waitUntil(p) { pendingBg.push(Promise.resolve(p).catch(() => {})); } };

  const futureIn = addDaysIso(hotelBusinessDayEatIso(), 6);
  const futureOut = addDaysIso(futureIn, 2);
  const nowIso = new Date().toISOString();

  for (const [id, ref, rid, rname] of [
    ['bk_hc', 'ILO-DOD-HCANC', 'l3r1', 'DO-640'],
    ['bk_hd', 'ILO-DOD-HDEL', 'l3r2', 'DO-J9'],
    ['bk_rc', 'ILO-DOD-RREQ', 'l3r3', 'DO-740'],
    ['bk_on', 'ILO-DOD-GONLINE', 'l3r4', 'DO-750'],
  ]) {
    sqlite.prepare(
      `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, created_at, updated_at)
       VALUES(?, ?, ?, 'lodge3', 'lodge3-standard', ?, ?, 'Status Guest', '0744555666', 'status.guest@gmail.com', ?, ?, 2, 40000, 80000, 'confirmed_unpaid', ?, ?)`
    ).run(id, ref, `idem_${id}`, rid, rname, futureIn, futureOut, nowIso, nowIso);
  }

  async function postWebhook(seq, statuses) {
    const rawBody = JSON.stringify({
      snapshot: {
        lodgeId: 'lodge3',
        currentBusinessDay: hotelBusinessDayEatIso(),
        epoch: 9,
        seq,
        serverTimestamp: new Date().toISOString(),
        policy: { unpaidHoldUntil: '20:30', checkOutTime: '10:30', timezone: 'Africa/Dar_es_Salaam' },
        rooms: [{ id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor' }],
        occupiedRanges: [],
        websiteBookingStatuses: statuses,
      },
    });
    const headers = signBridgeHeaders({ method: 'POST', pathname: '/webhooks/pms-sync', rawBody, secret: bridgeSecret });
    const res = await worker.fetch(new Request('https://web.test/webhooks/pms-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: rawBody,
    }), env, ctx);
    await Promise.all(pendingBg.splice(0));
    return res;
  }

  const statusesPayload = [
    { ref: 'ILO-DOD-HCANC', status: 'cancelled', paymentState: 'unpaid', cancelSource: 'hotel_cancel', cancelNote: 'Scheduled generator upgrade', cancelledAt: nowIso },
    { ref: 'ILO-DOD-HDEL', status: 'cancelled', paymentState: 'unpaid', cancelSource: 'hotel_delete', cancelNote: 'Duplicate reservation cleared', cancelledAt: nowIso },
    { ref: 'ILO-DOD-RREQ', status: 'cancelled', paymentState: 'unpaid', cancelSource: 'guest_via_reception', cancelNote: 'Cancelled per phone request', cancelledAt: nowIso },
    { ref: 'ILO-DOD-GONLINE', status: 'cancelled', paymentState: 'unpaid', cancelSource: 'guest_online', cancelledAt: nowIso },
  ];

  const r1 = await postWebhook(1, statusesPayload);
  assert.equal(r1.status, 200);
  // Policy fields synced from snapshot.policy
  const policyRow = sqlite.prepare("SELECT unpaid_hold_until, check_out_time FROM hotels WHERE id = 'lodge3'").get();
  assert.equal(policyRow.unpaid_hold_until, '20:30');
  assert.equal(policyRow.check_out_time, '10:30');
  // 3 emails sent (hotel_cancel, hotel_delete, guest_via_reception), guest_online skipped (self-initiated in portal)
  assert.equal(sentEmails.length, 3);
  assert.ok(sentEmails.some(e => e.subject.includes('ILO-DOD-HCANC') && e.text.includes('Scheduled generator upgrade')));
  assert.ok(sentEmails.some(e => e.subject.includes('ILO-DOD-HDEL') && e.text.includes('Duplicate reservation cleared')));
  assert.ok(sentEmails.some(e => e.subject.includes('ILO-DOD-RREQ') && e.text.includes('Cancelled per phone request')));
  assert.equal(sentEmails.some(e => e.subject.includes('ILO-DOD-GONLINE')), false);

  // Replay with higher seq sends 0 duplicate emails due to email_alerts_log dedup
  const r2 = await postWebhook(2, statusesPayload);
  assert.equal(r2.status, 200);
  assert.equal(sentEmails.length, 3);

  const rowHcBuf = sqlite.prepare("SELECT record_type, record_json FROM archive_day_buffer WHERE booking_ref = 'ILO-DOD-HCANC'").get();
  assert.ok(rowHcBuf, 'Cancelled booking should immediately move to archive_day_buffer');
  assert.equal(rowHcBuf.record_type, 'cancelled');
  const hcParsed = JSON.parse(rowHcBuf.record_json);
  assert.equal(hcParsed.cancelSource, 'hotel_cancel');
  assert.equal(hcParsed.cancelNote, 'Scheduled generator upgrade');
  assert.equal(sqlite.prepare("SELECT id FROM bookings WHERE booking_ref = 'ILO-DOD-HCANC'").get(), undefined);
});

test('Expired Booking Guard & Online Cancel Provenance: expired reservations reject cancel/arrival with 409 BOOKING_EXPIRED while active online cancel immediately archives with guest_online', async t => {
  const { worker, env, ctx, sqlite } = makeTestEnv(t, {
    pmsHandler: async () => Response.json({ ok: true, cancelled: true }),
  });

  const owner = {
    uid: 'fb:guard-guest',
    email: 'guard.guest@gmail.com',
    displayName: 'Guard Guest',
    authProvider: 'firebase',
    emailVerified: true,
  };
  const cookie = buildGuestCookieHeader(issueGuestSessionToken(owner, env), 3600).split(';')[0];

  // Check-out date 2 days ago -> past 10:00 EAT check-out deadline (expired)
  const threeDaysAgo = addDaysIso(hotelBusinessDayEatIso(), -3);
  const twoDaysAgo = addDaysIso(hotelBusinessDayEatIso(), -2);
  const todayEat = hotelBusinessDayEatIso();
  const futureIn = addDaysIso(todayEat, 7);
  const futureOut = addDaysIso(todayEat, 9);
  const oldCreated = `${threeDaysAgo}T10:00:00+03:00`;

  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, guest_uid, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, payment_state, created_at, updated_at)
     VALUES('b_exp_1', 'ILO-DOD-EXPIRED1', 'kexp1', 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', 'Guard Guest', '0744111333', 'guard.guest@gmail.com', 'fb:guard-guest', ?, ?, 1, 40000, 40000, 'confirmed_unpaid', 'unpaid', ?, ?)`
  ).run(threeDaysAgo, twoDaysAgo, oldCreated, oldCreated);
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, guest_uid, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, payment_state, created_at, updated_at)
     VALUES('b_act_1', 'ILO-DOD-ACTIVE1', 'kact1', 'lodge3', 'lodge3-standard', 'l3r2', 'DO-J9', 'Guard Guest', '0744111333', 'guard.guest@gmail.com', 'fb:guard-guest', ?, ?, 2, 50000, 100000, 'confirmed_unpaid', 'unpaid', ?, ?)`
  ).run(futureIn, futureOut, new Date().toISOString(), new Date().toISOString());

  for (const endpoint of ['cancel', 'arrival']) {
    const res = await worker.fetch(new Request(`https://web.test/api/bookings/ILO-DOD-EXPIRED1/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://web.test' },
      body: JSON.stringify(endpoint === 'arrival' ? { expectedArrivalTime: '20:00' } : { reason: 'Too late' }),
    }), env, ctx);
    assert.equal(res.status, 409, `${endpoint} on expired booking should return 409`);
    assert.equal((await res.json()).code, 'BOOKING_EXPIRED');
  }

  // Active online cancel stamps cancel_source = 'guest_online', wipes from live bookings, stages into archive_day_buffer & relays to guest_history_relay
  const cancelOk = await worker.fetch(new Request('https://web.test/api/bookings/ILO-DOD-ACTIVE1/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://web.test' },
    body: JSON.stringify({ reason: 'Trip rescheduled' }),
  }), env, ctx);
  assert.equal(cancelOk.status, 200);
  assert.equal(sqlite.prepare("SELECT id FROM bookings WHERE booking_ref = 'ILO-DOD-ACTIVE1'").get(), undefined);
  const cancelledBuf = sqlite.prepare("SELECT record_type, record_json FROM archive_day_buffer WHERE booking_ref = 'ILO-DOD-ACTIVE1'").get();
  assert.ok(cancelledBuf);
  assert.equal(cancelledBuf.record_type, 'cancelled');
  assert.equal(JSON.parse(cancelledBuf.record_json).cancelSource, 'guest_online');
  const cancelledRelay = sqlite.prepare("SELECT final_phase, record_json FROM guest_history_relay WHERE booking_ref = 'ILO-DOD-ACTIVE1'").get();
  assert.ok(cancelledRelay);
  assert.equal(JSON.parse(cancelledRelay.record_json).cancelSource, 'guest_online');
});

test('Portal History UI, Vault v3 (200 cap + ack), and per-account history helpers render cleanly without banned jargon', () => {
  const vaultJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/google-vault.js'), 'utf8');
  const qrPassJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/qr-pass.js'), 'utf8');
  const portalJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/guest-portal.js'), 'utf8');
  const portalHtml = fs.readFileSync(path.join(ROOT, 'public/portal.html'), 'utf8');

  assert.match(vaultJs, /MAX_HISTORY_PASSES\s*=\s*200/);
  assert.match(vaultJs, /acknowledgeRelayHistory/);
  assert.match(qrPassJs, /ilongostan_acct_hist_v1:/);
  assert.match(qrPassJs, /saveAccountHistoryItem/);
  assert.match(qrPassJs, /replaceAccountHistory/);
  assert.doesNotMatch(portalJs, /Load Full History from Google|Load \/ Sync Google History|Connect Google Profile|Express Check-In Readiness|Google Guest Profile|Profile Ready/);
  assert.match(portalJs, /Delete Record/);
  assert.match(portalJs, /Clear All History/);
  assert.match(portalJs, /Master Invoice PDF/);
  assert.match(portalJs, /Export History \(\.json\)/);
  assert.match(portalHtml, /booking-lifecycle\.js\?v=15\.2/);

  const vmCtx = {
    Math,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    URLSearchParams,
    console,
    encodeURIComponent,
    decodeURIComponent,
    localStorage: (() => {
      const m = new Map();
      return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
    })(),
    sessionStorage: (() => {
      const m = new Map();
      return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
    })(),
    window: {},
    document: { createElement: () => ({ textContent: '', innerHTML: '' }), getElementById: () => null },
  };
  vmCtx.window = vmCtx;
  vm.createContext(vmCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/assets/js/booking-lifecycle.js'), 'utf8'), vmCtx);
  vm.runInContext(qrPassJs, vmCtx);

  const histRec = { bookingRef: 'ILO-DOD-HIST1', status: 'checked_out', guestEmail: 'guest@gmail.com', checkInDate: '2026-01-01', checkOutDate: '2026-01-03' };
  vmCtx.IlongostanPass.saveAccountHistoryItem('guest@gmail.com', histRec);
  assert.equal(vmCtx.IlongostanPass.getAccountHistory('guest@gmail.com').length, 1);
  assert.equal(vmCtx.IlongostanPass.getAccountHistory('other@gmail.com').length, 0);
  const expiredHtml = vmCtx.IlongostanPass.buildPassHtml({
    ...histRec,
    status: 'confirmed_unpaid',
    paymentState: 'unpaid',
    createdAt: '2026-01-01T09:00:00+03:00',
  }, 'Dodoma Lodge');
  assert.match(expiredHtml, /EXPIRED/);
});

test('Audit #1-5: Guest Portal renders end-to-end in VM without crashes, Vault isolates anonymous/foreign passes, 404 PDF falls back to print, and navbar counts active stays only', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const createdElements = [];
  let printCallCount = 0;

  function makeEl(id = '', tag = 'div') {
    let html = '';
    const listeners = new Map();
    const classSet = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      dataset: {},
      attributes: {},
      isConnected: true,
      children: [],
      parentNode: { insertBefore: () => {} },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      appendChild(c) { this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); },
      closest() { return null; },
      classList: {
        add: (...c) => c.forEach(x => classSet.add(x)),
        remove: (...c) => c.forEach(x => classSet.delete(x)),
        contains: c => classSet.has(c),
        toggle: (c, f) => (f === undefined ? (classSet.has(c) ? classSet.delete(c) : classSet.add(c)) : (f ? classSet.add(c) : classSet.delete(c))),
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, evtObj = {}) {
        for (const fn of listeners.get(ev) || []) {
          fn({ currentTarget: this, target: this, preventDefault: () => {}, ...evtObj });
        }
      },
      click() { this.dispatch('click'); },
      get innerHTML() { return html; },
      set innerHTML(val) { html = String(val ?? ''); },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        // Lightweight attribute & ID selector matcher for VM UI testing
        const results = [];
        const parts = String(sel || '').split(',').map(s => s.trim()).filter(Boolean);
        for (const p of parts) {
          const attrMatch = p.match(/^\[([a-z0-9-]+)(?:=["']?([^"'\]]+)["']?)?\]$/i);
          if (attrMatch) {
            const attrName = attrMatch[1];
            const attrVal = attrMatch[2];
            const re = new RegExp(`<[a-z0-9]+\\b[^>]*\\b${attrName}(?:=["']([^"']*)["'])?[^>]*>`, 'gi');
            let m;
            while ((m = re.exec(html)) !== null) {
              const foundVal = m[1] || '';
              if (attrVal !== undefined && foundVal !== attrVal) continue;
              const btn = makeEl('', 'button');
              const camel = attrName.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
              btn.dataset[camel] = foundVal;
              btn.setAttribute(attrName, foundVal);
              results.push(btn);
            }
          }
        }
        return results;
      },
    };
    return el;
  }

  const navLinkEl = makeEl('', 'a');
  const navWrap = makeEl('', 'div');
  navLinkEl.parentNode = { insertBefore: () => {} };
  navLinkEl.closest = () => navWrap;

  const domMap = new Map([
    ['guestPortalApp', makeEl('guestPortalApp')],
    ['portalHeroSection', makeEl('portalHeroSection')],
    ['portalSignedOutView', makeEl('portalSignedOutView')],
    ['portalDevicePassesSection', makeEl('portalDevicePassesSection')],
    ['portalLookupResult', makeEl('portalLookupResult')],
    ['portalAuthBox', makeEl('portalAuthBox')],
    ['portalDashboardView', makeEl('portalDashboardView')],
  ]);

  const localStore = new Map();
  const sessionStore = new Map();
  const todayEat = hotelBusinessDayEatIso();
  const futureIn = addDaysIso(todayEat, 3);
  const futureOut = addDaysIso(todayEat, 5);
  const pastIn = addDaysIso(todayEat, -6);
  const pastOut = addDaysIso(todayEat, -4);

  const mockSessionPayload = {
    ok: true,
    authenticated: true,
    guest: {
      uid: 'fb:alice',
      email: 'alice@gmail.com',
      displayName: 'Alice Guest',
      provider: 'firebase',
      emailVerified: true,
    },
    bookings: [
      {
        bookingRef: 'ILO-DOD-ACT1',
        hotelSlug: 'dodoma',
        hotelName: 'Ilongostan Lodge Dodoma',
        roomName: 'DO-640',
        guestName: 'Alice Guest',
        guestEmail: 'alice@gmail.com',
        checkInDate: todayEat,
        checkOutDate: addDaysIso(todayEat, 1),
        nights: 1,
        pricePerNightTzs: 40000,
        totalTzs: 40000,
        status: 'checked_in',
        paymentState: 'paid',
        checkOutTime: '11:00',
        checkedInAt: `${todayEat}T14:00:00+03:00`,
        createdAt: `${todayEat}T08:00:00+03:00`,
      },
      {
        bookingRef: 'ILO-DOD-EXP1',
        hotelSlug: 'dodoma',
        hotelName: 'Ilongostan Lodge Dodoma',
        roomName: 'DO-J9',
        guestName: 'Alice Guest',
        guestEmail: 'alice@gmail.com',
        checkInDate: pastIn,
        checkOutDate: pastOut,
        nights: 2,
        pricePerNightTzs: 50000,
        totalTzs: 100000,
        status: 'confirmed_unpaid',
        paymentState: 'unpaid',
        createdAt: `${pastIn}T09:00:00+03:00`,
      },
    ],
    history: [
      {
        bookingRef: 'ILO-DOD-COMP1',
        hotelSlug: 'dodoma',
        hotelName: 'Ilongostan Lodge Dodoma',
        roomName: 'DO-740',
        guestName: 'Alice Guest',
        guestEmail: 'alice@gmail.com',
        checkInDate: pastIn,
        checkOutDate: pastOut,
        nights: 2,
        pricePerNightTzs: 70000,
        totalTzs: 140000,
        status: 'checked_out',
        paymentState: 'paid',
        checkedInAt: `${pastIn}T14:00:00+03:00`,
        checkedOutAt: `${pastOut}T09:30:00+03:00`,
        createdAt: `${pastIn}T08:00:00+03:00`,
      },
      {
        bookingRef: 'ILO-DOD-CANC1',
        hotelSlug: 'dodoma',
        hotelName: 'Ilongostan Lodge Dodoma',
        roomName: 'DO-640',
        guestName: 'Alice Guest',
        guestEmail: 'alice@gmail.com',
        checkInDate: futureIn,
        checkOutDate: futureOut,
        nights: 2,
        pricePerNightTzs: 40000,
        totalTzs: 80000,
        status: 'cancelled',
        paymentState: 'unpaid',
        cancelSource: 'hotel_cancel',
        cancelNote: 'Suite upgrade maintenance',
        cancelledAt: `${todayEat}T07:00:00+03:00`,
        createdAt: `${todayEat}T06:30:00+03:00`,
      },
    ],
  };

  const vmCtx = {
    Math, Date, String, Number, Boolean, Array, Object, Set, Map, JSON, RegExp, Error, Promise, URLSearchParams,
    Blob: class MockBlob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    CSS: { escape: s => String(s).replace(/[^\w-]/g, '\\$&') },
    CustomEvent: class MockCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    Intl, console, encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout, setInterval, clearInterval,
    navigator: {},
    ILONGOSTAN_FIREBASE_GUEST_CONFIG: { apiKey: 'test', authDomain: 'test.firebaseapp.com', projectId: 'test' },
    localStorage: { getItem: k => localStore.get(k) ?? null, setItem: (k, v) => localStore.set(k, String(v)), removeItem: k => localStore.delete(k) },
    sessionStorage: { getItem: k => sessionStore.get(k) ?? null, setItem: (k, v) => sessionStore.set(k, String(v)), removeItem: k => sessionStore.delete(k) },
    location: { search: '', hash: '', pathname: '/portal' },
    history: { replaceState: (_a, _b, u) => { vmCtx.location.hash = String(u || ''); } },
    scrollTo: () => {},
    print: () => { printCallCount++; },
    fetch: async url => {
      const u = String(url);
      if (u.startsWith('/api/guest/me')) return new Response(JSON.stringify(mockSessionPayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (u.startsWith('/api/hotels')) return new Response(JSON.stringify({ ok: true, hotels: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (u.includes('/pdf')) return new Response(JSON.stringify({ code: 'BOOKING_NOT_FOUND' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of winListeners.get(evt?.type) || []) fn(evt);
      return true;
    },
    document: {
      visibilityState: 'visible',
      createElement: tag => {
        const el = makeEl('', tag);
        createdElements.push(el);
        return el;
      },
      body: { appendChild: () => {}, removeChild: () => {} },
      head: { appendChild: () => {} },
      getElementById(id) {
        if (domMap.has(id)) return domMap.get(id);
        for (const container of [domMap.get('portalDashboardView'), ...domMap.values()]) {
          const idRe = new RegExp(`id=["']${id}["']`);
          if (idRe.test(container.innerHTML)) {
            if (id === 'dashWorkspace') {
              const ws = makeEl('dashWorkspace');
              ws.innerHTML = container.innerHTML;
              return ws;
            }
            return makeEl(id);
          }
        }
        return null;
      },
      querySelector(sel) {
        if (sel.includes('#navLinks')) return navLinkEl;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
    },
  };
  vmCtx.window = vmCtx;
  vmCtx.globalThis = vmCtx;
  vm.createContext(vmCtx);

  for (const scriptRel of [
    'public/assets/js/booking-lifecycle.js',
    'public/assets/js/qr-pass.js',
    'public/assets/js/google-vault.js',
    'public/assets/js/booking-engine.js',
    'public/assets/js/guest-portal.js',
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, scriptRel), 'utf8'), vmCtx);
  }

  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  await new Promise(r => setTimeout(r, 40));

  const dashHtml = domMap.get('portalDashboardView').innerHTML;
  // Bug #1 fix: Overview renders cleanly without ReferenceError, shows custom 11:00 EAT check-out, KPI counts, and clean header without manual sync boxes
  assert.match(dashHtml, /Welcome Home, Alice/);
  assert.match(dashHtml, /at 11:00 EAT/);
  assert.doesNotMatch(dashHtml, /Load \/ Sync Google History|Connect Google Profile|Express Check-In Readiness|Google Guest Profile|Profile Ready/);
  assert.match(dashHtml, /Completed Stays &rarr;<\/span>\s*<strong class="kpi-value">1<\/strong>/);
  assert.match(dashHtml, /Expired \/ Cancelled &rarr;<\/span>\s*<strong class="kpi-value">2<\/strong>/);

  // Bug #5 fix: Navbar pill counts ONLY active/upcoming stay (1), ignoring expired stay & cancelled relay
  assert.match(navLinkEl.innerHTML, />1<\/span>/);

  // Switch to Stays -> History and Passes tabs dynamically
  vmCtx.location.hash = '#stays';
  for (const fn of winListeners.get('hashchange') || []) fn();
  const staysHtml = domMap.get('portalDashboardView').innerHTML;
  assert.match(staysHtml, /Upcoming &amp; In-House \(1\)/);
  assert.match(staysHtml, /History \(3\)/);
  vmCtx.location.hash = '#passes';
  for (const fn of winListeners.get('hashchange') || []) fn();
  const passesHtml = domMap.get('portalDashboardView').innerHTML;
  assert.match(passesHtml, /ILO-DOD-ACT1/);
  assert.doesNotMatch(passesHtml, /ILO-DOD-COMP1|ILO-DOD-EXP1|ILO-DOD-CANC1/);
  // web.pdf #5: #passes renders ONLY active (upcoming/in_house) stay -> 1 server-live card (ACT1) with Download Booking, 0 archived receipts
  assert.equal((passesHtml.match(/Download Booking/g) || []).length, 1);
  assert.equal((passesHtml.match(/Print \/ Save Receipt/g) || []).length, 0);

  // Bug #3 fix: 404 PDF fetch falls back to window.print() folio instead of downloading broken 404 URL
  const pdfFallbackRes = await vmCtx.IlongostanPass.downloadBookingPdf(mockSessionPayload.bookings[0], { auto: false });
  assert.equal(pdfFallbackRes.ok, true);
  assert.equal(pdfFallbackRes.printedFallback, true);
  assert.equal(printCallCount, 1);

  // Bug #2 fix: Vault isolates anonymous device passes & another user's passes from signed-in user's Google Drive Vault
  vmCtx.IlongostanPass.saveDevicePass({
    bookingRef: 'ILO-ANON-SHARED1',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomName: 'DO-1',
    checkInDate: futureIn,
    checkOutDate: futureOut,
    guestName: 'Anonymous Stranger',
    guestPhone: '0700000999',
  });
  let pushedVault = null;
  const mockDriveFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('spaces=appDataFolder')) return new Response(JSON.stringify({ files: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.includes('upload/drive/v3/files')) {
      const m = String(init.body || '').match(/(\{"version":[\s\S]*\})\r\n--ilo_vault_/);
      if (m) pushedVault = JSON.parse(m[1]);
      return new Response(JSON.stringify({ id: 'drive_f1', modifiedTime: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  };
  await vmCtx.IlongostanGoogleVault.syncWithGoogleAccount({
    accessToken: 'mock-tok',
    guest: mockSessionPayload.guest,
    serverBookings: mockSessionPayload.bookings,
    relayHistory: mockSessionPayload.history,
    fetchImpl: mockDriveFetch,
  });
  assert.ok(pushedVault, 'Drive vault should be pushed');
  assert.equal(pushedVault.passes.some(p => p.bookingRef === 'ILO-ANON-SHARED1'), false, 'Anonymous shared-device booking must NEVER leak into signed-in Google Vault');
  assert.equal(vmCtx.IlongostanPass.getDevicePasses().some(p => p.bookingRef === 'ILO-ANON-SHARED1'), true, 'Anonymous shared-device booking must remain preserved locally');
  const exported = vmCtx.IlongostanGoogleVault.exportVaultSnapshot(mockSessionPayload.guest);
  assert.equal(exported.passes.some(p => p.bookingRef === 'ILO-ANON-SHARED1'), false, 'Exported Google snapshot must exclude unowned device passes');
});

test('Audit #6: Worker online cancel emails guest, /pdf serves owner relay records after prune, and listGuestBookings matches case-insensitively', async t => {
  const sentEmails = [];
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const m of [
    '0001_initial_schema.sql',
    '0002_seed_hotels.sql',
    '0003_hardening.sql',
    '0004_single_booking_email.sql',
    '0005_guest_history_lifecycle.sql',
    '0006_checkout_invoice_tracking.sql',
    '0007_query_plan_indexes.sql',
    '0008_com_admin_hub.sql',
    '0009_archive_daily_staging.sql',
    '0010_booking_amendments.sql',
    '0011_booking_modes_and_membership.sql',
  ]) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', m), 'utf8'));
  }
  const db = makeD1Shim(sqlite);
  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: 'test-bridge-secret-32-bytes-long-abc123',
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com',
    BOOKING_FROM_NAME: 'ILONGOSTAN',
    RESEND_API_KEY: 're_test_online_cancel',
  };
  const worker = createWebsiteWorker({
    rawFetch: async (url, init = {}) => {
      if (String(url).includes('api.resend.com/emails')) {
        sentEmails.push(JSON.parse(init.body));
        return Response.json({ id: `em_${sentEmails.length}` });
      }
      return Response.json({ ok: true, cancelled: true });
    },
  });
  const pendingBg = [];
  const ctx = { waitUntil(p) { pendingBg.push(Promise.resolve(p).catch(() => {})); } };

  const todayEat = hotelBusinessDayEatIso();
  const futureIn = addDaysIso(todayEat, 4);
  const futureOut = addDaysIso(todayEat, 6);
  const nowIso = new Date().toISOString();

  // Mixed-case email stored in D1 + completed booking moved to guest_history_relay
  sqlite.prepare(
    `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, guest_uid, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, payment_state, created_at, updated_at)
     VALUES('b_case_1', 'ILO-DOD-CASE1', 'kc1', 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', 'Case Guest', '0744111222', 'Case.Guest@Gmail.com', NULL, ?, ?, 2, 40000, 80000, 'confirmed_unpaid', 'unpaid', ?, ?)`
  ).run(futureIn, futureOut, nowIso, nowIso);

  const pastOut = addDaysIso(todayEat, -2);
  const relayRecord = {
    bookingRef: 'ILO-DOD-RELPDF',
    pmsBookingId: 'pms_rel_1',
    hotelId: 'lodge3',
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomId: 'l3r2',
    roomName: 'DO-J9',
    guestName: 'Case Guest',
    guestEmail: 'case.guest@gmail.com',
    checkInDate: addDaysIso(todayEat, -4),
    checkOutDate: pastOut,
    nights: 2,
    pricePerNightTzs: 50000,
    totalTzs: 100000,
    status: 'checked_out',
    paymentState: 'paid',
    createdAt: new Date(Date.now() - 5 * 86400_000).toISOString(),
  };
  const emailHash = crypto.createHash('sha256').update('ilongostan-guest:case.guest@gmail.com', 'utf8').digest('hex');
  sqlite.prepare(
    `INSERT INTO guest_history_relay(booking_ref, guest_uid, guest_email_hash, final_phase, record_json, created_at, expires_at)
     VALUES('ILO-DOD-RELPDF', 'fb:case-guest', ?, 'completed', ?, ?, ?)`
  ).run(emailHash, JSON.stringify(relayRecord), nowIso, new Date(Date.now() + 30 * 86400_000).toISOString());

  const cookie = buildGuestCookieHeader(issueGuestSessionToken({
    uid: 'fb:case-guest',
    email: 'case.guest@gmail.com',
    emailVerified: true,
    provider: 'firebase',
    displayName: 'Case Guest',
  }, env), 3600).split(';')[0];

  // 1. /api/guest/me finds mixed-case booking & relay record
  const meJson = await (await worker.fetch(new Request('https://web.test/api/guest/me', { headers: { Cookie: cookie } }), env, ctx)).json();
  assert.equal(meJson.bookings.some(b => b.bookingRef === 'ILO-DOD-CASE1'), true);
  assert.equal(meJson.history.some(h => h.bookingRef === 'ILO-DOD-RELPDF'), true);

  // 2. /api/bookings/:ref/pdf works on relayed history even after D1 row removal
  const pdfRes = await worker.fetch(new Request('https://web.test/api/bookings/ILO-DOD-RELPDF/pdf', {
    method: 'GET',
    headers: { Cookie: cookie },
  }), env, ctx);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
  assert.match(Buffer.from(pdfBytes).toString('latin1'), /^%PDF-1\.4/);

  // 3. Online self-cancel dispatches guest status email for Gmail permanence
  const cancelRes = await worker.fetch(new Request('https://web.test/api/bookings/ILO-DOD-CASE1/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://web.test' },
    body: JSON.stringify({ reason: 'Guest cancelled online' }),
  }), env, ctx);
  assert.equal(cancelRes.status, 200);
  await Promise.all(pendingBg.splice(0));
  const guestStatusMail = sentEmails.find(e => Array.isArray(e.to) && e.to[0] === 'case.guest@gmail.com');
  assert.ok(guestStatusMail, 'Guest should receive permanent Gmail cancellation record on online cancel');
  assert.match(guestStatusMail.subject, /Reservation Cancelled — Ilongostan Lodge Dodoma \(ILO-DOD-CASE1\)/);
});
