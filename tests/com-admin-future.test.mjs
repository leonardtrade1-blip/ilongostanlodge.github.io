import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createWebsiteWorker } from '../src/worker.js';
import { getHotelBusinessDayInfo, addDaysIso } from '../src/lib/availability.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeD1Shim(sqlite) {
  function makePrepared(sqlText, params = []) {
    return {
      bind(...args) {
        return makePrepared(sqlText, args);
      },
      async first(col) {
        const stmt = sqlite.prepare(sqlText);
        const row = stmt.get(...params) ?? null;
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        const stmt = sqlite.prepare(sqlText);
        return { results: stmt.all(...params), success: true };
      },
      async run() {
        const stmt = sqlite.prepare(sqlText);
        const info = stmt.run(...params);
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
      },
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
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function makeComEnv(t, { fixedNowMs = Date.UTC(2027, 9, 1, 10, 0, 0) } = {}) {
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
  const bdi = getHotelBusinessDayInfo(fixedNowMs);
  const pmsOccupiedDates = new Set(); // format `${roomId}:${date}`

  const rawFetch = async (url, init = {}) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.includes('/bookings/lock')) {
      const ci = body.checkInDate;
      const co = body.checkOutDate;
      for (let d = ci; d < co; d = addDaysIso(d, 1)) {
        if (pmsOccupiedDates.has(`${body.roomId}:${d}`)) {
          return Response.json({ ok: false, code: 'ROOM_UNAVAILABLE', error: 'Room occupied in PMS' }, { status: 409 });
        }
      }
      return Response.json({
        ok: true,
        locked: true,
        pmsBookingId: `web_${body.websiteBookingRef}`,
        websiteBookingRef: body.websiteBookingRef,
        roomId: body.roomId,
        roomName: body.roomId === 'do-future-keep' ? 'DO-KEEP' : 'DO-OPEN',
        pricePerNight: 40000,
        nights: 1,
        totalQuotedPrice: 40000,
        epoch: 12,
        seq: 9,
        snapshot: { currentBusinessDay: bdi.businessDay },
      });
    }
    if (u.includes('/public/snapshot') || u.includes('/snapshots/')) {
      return Response.json({
        ok: true,
        lodgeId: 'lodge3',
        epoch: 12,
        seq: 10,
        currentBusinessDay: bdi.businessDay,
        rooms: [
          { id: 'do-future-keep', name: 'DO-KEEP', roomTypeSlug: 'standard', price: 40000, floor: 'Ground Floor', isActive: true, isOoo: false },
          { id: 'do-future-open', name: 'DO-OPEN', roomTypeSlug: 'standard', price: 40000, floor: 'Ground Floor', isActive: true, isOoo: false },
        ],
        occupiedRanges: [
          { roomId: 'do-future-keep', checkInDate: bdi.businessDay, checkOutDate: addDaysIso(bdi.businessDay, 2) },
        ],
      });
    }
    return Response.json({ ok: true });
  };

  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: 'bridge-secret-32bytes-test-key-abcdef01',
    COM_ADMIN_KEY: 'com-master-secret-key-for-testing-9988',
    PMS_GATEWAY_URL: 'https://pms-gateway.local.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostan.com',
    SITE_ORIGIN: 'https://ilongostan.com',
    CANONICAL_DOMAIN: 'ilongostan.com',
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === '/' || p === '/index.html') {
          return new Response('<!DOCTYPE html><html><head><title>Home</title></head><body><h1>Home</h1></body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  };
  const ctx = { waitUntil: () => {} };
  const worker = createWebsiteWorker({ rawFetch, nowFn: () => fixedNowMs });
  return { worker, env, ctx, sqlite, db, bdi, pmsOccupiedDates };
}

test('COM Admin Control Panel: Auth, RBAC permissions, Future Mode same-day lock + continued stay preservation, Maintenance Mode & Audit Logs', async t => {
  const { worker, env, ctx, sqlite, bdi, pmsOccupiedDates } = makeComEnv(t);
  const today = bdi.businessDay;
  const tomorrow = bdi.nextBusinessDay;
  const dayAfter = addDaysIso(tomorrow, 1);

  // Seed deterministic Dodoma test rooms + continued-stay occupancy (today -> dayAfter)
  const stdRt = sqlite.prepare(`SELECT id FROM room_types WHERE hotel_id = 'lodge3' AND slug = 'standard' LIMIT 1`).get();
  sqlite.exec(`DELETE FROM availability_calendar WHERE hotel_id = 'lodge3'`);
  sqlite.prepare(`INSERT OR REPLACE INTO rooms(id, hotel_id, room_type_id, name, floor, price_tzs, is_active, is_ooo, updated_at) VALUES('do-future-keep', 'lodge3', ?, 'DO-KEEP', 'Ground Floor', 40000, 1, 0, '2027-10-01T00:00:00Z')`).run(stdRt.id);
  sqlite.prepare(`INSERT OR REPLACE INTO rooms(id, hotel_id, room_type_id, name, floor, price_tzs, is_active, is_ooo, updated_at) VALUES('do-future-open', 'lodge3', ?, 'DO-OPEN', 'Ground Floor', 40000, 1, 0, '2027-10-01T00:00:00Z')`).run(stdRt.id);
  sqlite.prepare(`INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, updated_at) VALUES('lodge3', ?, 'do-future-keep', ?, 'occupied', '2027-10-01T00:00:00Z')`).run(stdRt.id, today);
  sqlite.prepare(`INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, updated_at) VALUES('lodge3', ?, 'do-future-keep', ?, 'reserved', '2027-10-01T00:00:00Z')`).run(stdRt.id, tomorrow);
  pmsOccupiedDates.add(`do-future-keep:${today}`);
  pmsOccupiedDates.add(`do-future-keep:${tomorrow}`);

  // 1. Unauthenticated /api/admin/* must reject 401
  const unauthRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/overview'), env, ctx);
  assert.equal(unauthRes.status, 401);

  // CORS preflight succeeds cleanly
  const optRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/overview', { method: 'OPTIONS' }), env, ctx);
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  // 2. Wrong master key fails 401; valid masterKey logs in
  const badLogin = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-key' }),
  }), env, ctx);
  assert.equal(badLogin.status, 401);

  const loginRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: env.COM_ADMIN_KEY }),
  }), env, ctx);
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.ok(loginJson.token);
  assert.equal(loginJson.user.username, 'leonard');
  assert.equal(loginJson.user.displayName, 'Leonard');
  assert.equal(loginJson.user.role, 'super_admin');
  assert.equal(loginJson.user.owner, true);
  assert.equal(loginJson.user.permissions.length, 9);

  // Leonard case-insensitive username + password also works identically
  const leonardNamedRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Leonard', password: env.COM_ADMIN_KEY }),
  }), env, ctx);
  assert.equal(leonardNamedRes.status, 200);
  assert.equal((await leonardNamedRes.json()).user.displayName, 'Leonard');

  // Cannot overwrite/delete owner 'leonard'
  const protectLeonardRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/permissions/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loginJson.token}` },
    body: JSON.stringify({ username: 'leonard', passcode: '1234', role: 'viewer' }),
  }), env, ctx);
  assert.equal(protectLeonardRes.status, 400);

  const masterAuth = { Authorization: `Bearer ${loginJson.token}` };

  // 3. Create limited 'operations' operator and verify PBKDF2 login & permission boundary (403 on manage_permissions / manage_queues)
  const createOpRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/permissions/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...masterAuth },
    body: JSON.stringify({
      username: 'frontdesk',
      displayName: 'Front Desk Ops',
      role: 'operations',
      permissions: ['manage_future_mode', 'view_telemetry', 'view_bookings'],
      passcode: 'Desk2027!',
    }),
  }), env, ctx);
  assert.equal(createOpRes.status, 200);

  const opLoginRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'frontdesk', passcode: 'Desk2027!' }),
  }), env, ctx);
  assert.equal(opLoginRes.status, 200);
  const opToken = (await opLoginRes.json()).token;

  const opForbidden = await worker.fetch(new Request('https://ilongostan.com/api/admin/ops/prune', {
    method: 'POST',
    headers: { Authorization: `Bearer ${opToken}` },
  }), env, ctx);
  assert.equal(opForbidden.status, 403);

  // 4. Future Mode: toggle ON specifically for Dodoma branch
  const futOnRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/settings/future', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
    body: JSON.stringify({
      enabled: false,
      branches: { dodoma: true, mbeya: false, dar: false },
      notice: 'Same-day arrivals closed; online bookings open from tomorrow.',
    }),
  }), env, ctx);
  assert.equal(futOnRes.status, 200);
  const futOnJson = await futOnRes.json();
  assert.equal(futOnJson.futureMode.branches.dodoma, true);

  // Check /api/hotels reflects Dodoma futureMode = true & hides today availability, while Mbeya stays normal
  const hotelsRes = await worker.fetch(new Request('https://ilongostan.com/api/hotels'), env, ctx);
  assert.equal(hotelsRes.status, 200);
  const hotelsData = await hotelsRes.json();
  const dodomaHotel = hotelsData.hotels.find(h => h.slug === 'dodoma');
  const mbeyaHotel = hotelsData.hotels.find(h => h.slug === 'mbeya');
  assert.equal(dodomaHotel.futureMode, true);
  assert.equal(dodomaHotel.minCheckInDate, tomorrow);
  assert.equal(dodomaHotel.availableTonight, null);
  assert.equal(mbeyaHotel.futureMode, false);
  assert.equal(mbeyaHotel.minCheckInDate, today);
  assert.equal(typeof mbeyaHotel.availableTonight, 'number');

  // Check GET /api/hotels/dodoma/availability for today clamps to tomorrow, hides today in heatmap, AND keeps continued stay room locked!
  const availRes = await worker.fetch(
    new Request(`https://ilongostan.com/api/hotels/dodoma/availability?checkIn=${today}&checkOut=${tomorrow}`),
    env,
    ctx
  );
  assert.equal(availRes.status, 200);
  const availData = await availRes.json();
  assert.equal(availData.futureMode, true);
  assert.equal(availData.clampedFromFutureMode, true);
  assert.equal(availData.minCheckInDate, tomorrow);
  assert.equal(availData.checkInDate, tomorrow);
  assert.equal(availData.checkOutDate, dayAfter);
  assert.equal(availData.heatmap.some(h => h.date === today), false, 'Today occupancy must NOT appear in heatmap during Future Mode');
  const stdTier = availData.tiers.find(tier => tier.slug === 'standard');
  const keepRoom = stdTier.rooms.find(r => r.id === 'do-future-keep');
  const openRoom = stdTier.rooms.find(r => r.id === 'do-future-open');
  assert.equal(keepRoom.available, false, 'Continued-stay occupied room must stay unavailable on tomorrow');
  assert.equal(openRoom.available, true, 'Vacant room must be bookable on tomorrow');

  // Same-day POST /api/bookings must reject with SAME_DAY_BOOKING_DISABLED
  const sameDayBookRes = await worker.fetch(new Request('https://ilongostan.com/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomTypeSlug: 'standard',
      roomId: 'do-future-open',
      checkInDate: today,
      checkOutDate: tomorrow,
      guestName: 'Same Day Tester',
      guestPhone: '0755111222',
    }),
  }), env, ctx);
  assert.equal(sameDayBookRes.status, 400);
  const sameDayErr = await sameDayBookRes.json();
  assert.equal(sameDayErr.code, 'SAME_DAY_BOOKING_DISABLED');
  assert.equal(sameDayErr.minCheckInDate, tomorrow);

  // Future booking on tomorrow succeeds for open room AND rejects continued-stay locked room
  const futureLockedRes = await worker.fetch(new Request('https://ilongostan.com/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomTypeSlug: 'standard',
      roomId: 'do-future-keep',
      checkInDate: tomorrow,
      checkOutDate: dayAfter,
      guestName: 'Future Conflict Tester',
      guestPhone: '0755111333',
    }),
  }), env, ctx);
  assert.equal(futureLockedRes.status, 409);

  const futureOkRes = await worker.fetch(new Request('https://ilongostan.com/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomTypeSlug: 'standard',
      roomId: 'do-future-open',
      checkInDate: tomorrow,
      checkOutDate: dayAfter,
      guestName: 'Advance Guest',
      guestPhone: '0755111444',
    }),
  }), env, ctx);
  assert.equal(futureOkRes.status, 201);
  const futureOkJson = await futureOkRes.json();
  assert.equal(futureOkJson.booking.checkInDate, tomorrow);

  // Mbeya (Future Mode OFF) still allows same-day query without clamping to tomorrow
  const mbeyaAvailRes = await worker.fetch(
    new Request(`https://ilongostan.com/api/hotels/mbeya/availability?checkIn=${today}&checkOut=${tomorrow}`),
    env,
    ctx
  );
  assert.equal((await mbeyaAvailRes.json()).checkInDate, today);

  // Toggle Future Mode OFF for Dodoma -> same-day returns to normal
  await worker.fetch(new Request('https://ilongostan.com/api/admin/settings/future', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...masterAuth },
    body: JSON.stringify({ enabled: false, branches: { dodoma: false, mbeya: false, dar: false } }),
  }), env, ctx);
  const dodomaBackNormal = await worker.fetch(
    new Request(`https://ilongostan.com/api/hotels/dodoma/availability?checkIn=${today}&checkOut=${tomorrow}`),
    env,
    ctx
  );
  assert.equal((await dodomaBackNormal.json()).checkInDate, today);

  // 5. Maintenance Mode returns 503 on HTML while /api/admin/* stays reachable
  const maintOn = await worker.fetch(new Request('https://ilongostan.com/api/admin/settings/controls', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...masterAuth },
    body: JSON.stringify({
      maintenanceMode: true,
      maintenanceMessage: 'Planned COM maintenance window.',
      guestPortalEnabled: false,
    }),
  }), env, ctx);
  assert.equal(maintOn.status, 200);

  const htmlMaint = await worker.fetch(new Request('https://ilongostan.com/'), env, ctx);
  assert.equal(htmlMaint.status, 503);
  const maintBody = await htmlMaint.text();
  assert.match(maintBody, /Planned COM maintenance window\./);

  const adminStillUp = await worker.fetch(new Request('https://ilongostan.com/api/admin/overview', { headers: masterAuth }), env, ctx);
  assert.equal(adminStillUp.status, 200);
  const overviewData = await adminStillUp.json();
  assert.equal(overviewData.branches.length, 3);
  assert.ok(overviewData.recentAuditLogs.length >= 4);

  // Restore maintenance OFF + run technical ops + session revocation
  await worker.fetch(new Request('https://ilongostan.com/api/admin/settings/controls', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...masterAuth },
    body: JSON.stringify({ maintenanceMode: false, guestPortalEnabled: true }),
  }), env, ctx);

  const techRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/technical', { headers: masterAuth }), env, ctx);
  assert.equal(techRes.status, 200);
  const techData = await techRes.json();
  assert.ok(techData.tableCounts.hotels === 3);

  const bookingsRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/bookings?branch=dodoma', { headers: masterAuth }), env, ctx);
  assert.equal(bookingsRes.status, 200);
  assert.equal((await bookingsRes.json()).bookings.length >= 1, true);

  const pruneRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/ops/prune', { method: 'POST', headers: masterAuth }), env, ctx);
  assert.equal(pruneRes.status, 200);

  const clearRlRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/ops/clear-ratelimits', { method: 'POST', headers: masterAuth }), env, ctx);
  assert.equal(clearRlRes.status, 200);

  const revokeRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/revoke-all', { method: 'POST', headers: masterAuth }), env, ctx);
  assert.equal(revokeRes.status, 200);

  const revokedCheck = await worker.fetch(new Request('https://ilongostan.com/api/admin/overview', { headers: masterAuth }), env, ctx);
  assert.equal(revokedCheck.status, 401);
});
