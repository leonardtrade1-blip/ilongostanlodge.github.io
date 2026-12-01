import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker } from '../src/worker.js';
import { signBridgeHeaders } from '../src/lib/pmsBridge.js';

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

  // 1. Register guest & verify session cookie + /api/guest/me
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
  const cookieHeader = regRes.headers.get('set-cookie')?.split(';')[0] || '';
  assert.ok(cookieHeader.startsWith('ilongostan_guest_session='));

  const meRes = await worker.fetch(new Request('https://web.test/api/guest/me', {
    headers: { Cookie: cookieHeader },
  }), env, ctx);
  assert.equal(meRes.status, 200);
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
  assert.match(sitemapText, /<loc>https:\/\/ilongostanlodge\.com\/dodoma\.html<\/loc>/);
  assert.match(sitemapText, /<loc>https:\/\/ilongostanlodge\.com\/portal\.html<\/loc>/);
});
