import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker } from '../src/worker.js';
import { signBridgeHeaders } from '../src/lib/pmsBridge.js';
import { todayUtcIso, addDaysIso } from '../src/lib/availability.js';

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

  const db = makeD1Shim(sqlite);
  const bridgeSecret = 'test-bridge-secret-32-bytes-long-abc123';
  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: bridgeSecret,
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongo1@yahoo.com',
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

  // 1. Register guest & verify 30-day rolling session cookie + /api/guest/me
  const regRes = await worker.fetch(new Request('https://web.test/api/guest/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.8.7.6' },
    body: JSON.stringify({
      email: 'traveler@example.com',
      phone: '0755123456',
      displayName: 'Grace Mwamba',
      password: 'Password123!',
    }),
  }), env, ctx);
  assert.equal(regRes.status, 201);
  const rawSetCookie = regRes.headers.get('set-cookie') || '';
  assert.match(rawSetCookie, /Max-Age=2592000/);
  const cookieHeader = rawSetCookie.split(';')[0] || '';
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

  const regRes = await worker.fetch(new Request('https://web.test/api/guest/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.2' },
    body: JSON.stringify({ email: 'neema.hub@gmail.com', phone: '0711000222', displayName: 'Neema Hub', password: 'Password123!' }),
  }), env, ctx);
  const cookie = regRes.headers.get('set-cookie').split(';')[0];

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
  const regRes = await worker.fetch(new Request('https://web.test/api/guest/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.2' },
    body: JSON.stringify({
      email: 'legacy@gmail.com',
      phone: '0744555666',
      displayName: 'Legacy User',
      password: 'Password123!',
    }),
  }), fbEnv, ctx);
  assert.equal(regRes.status, 201);
  const legacyUid = (await regRes.json()).guest.uid;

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

  // 5. Password login against Google-only stored row returns 409 GOOGLE_ACCOUNT_ONLY
  sqlite.prepare(
    "INSERT INTO guest_accounts(uid, auth_provider, email, display_name, created_at, last_login_at) VALUES('fb:old', 'firebase', 'googleonly@gmail.com', 'Google Guest', '2026-01-01', '2026-01-01')"
  ).run();
  const gOnlyLogin = await worker.fetch(new Request('https://web.test/api/guest/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.6' },
    body: JSON.stringify({ email: 'googleonly@gmail.com', password: 'SomePassword' }),
  }), fbEnv, ctx);
  assert.equal(gOnlyLogin.status, 409);
  assert.equal((await gOnlyLogin.json()).code, 'GOOGLE_ACCOUNT_ONLY');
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

  // 1. Register guest & book room l3r6 (First Floor)
  const regRes = await worker.fetch(new Request('https://web.test/api/guest/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.3.0.1' },
    body: JSON.stringify({
      email: 'vip@example.com',
      phone: '0744777888',
      displayName: 'Baraka Juma',
      password: 'Password123!',
    }),
  }), env, ctx);
  assert.equal(regRes.status, 201);
  const cookie = regRes.headers.get('set-cookie').split(';')[0];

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
  assert.equal(mergedV2.version, 2);
  assert.equal(mergedV2.profile.bedPreference, 'King Bed');
  assert.equal(mergedV2.companions.length, 1);
  assert.deepEqual(Array.from(mergedV2.savedBranches), ['dodoma']);
  assert.equal(mergedV2.checkins[ref].signatureText, 'Baraka Juma');
});
