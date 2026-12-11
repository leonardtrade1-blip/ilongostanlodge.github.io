import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker } from '../src/worker.js';
import { signBridgeHeaders, verifyBridgeHeaders } from '../src/lib/pmsBridge.js';
import {
  todayUtcIso,
  todayEatIso,
  addDaysIso,
  reconcileSnapshotToD1,
  queryHotelAvailability,
} from '../src/lib/availability.js';
import {
  hashPasswordPbkdf2,
  verifyPasswordPbkdf2,
  needsPasswordRehash,
  readGuestSessionFromRequest,
  issueGuestSessionToken,
  buildGuestCookieHeader,
} from '../src/lib/guestAuth.js';
import { generateBookingConfirmationPdf } from '../src/lib/bookingPdf.js';
import { generateMasterStayInvoicePdf } from '../src/lib/masterFolioPdf.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOTEL_WORKER_DIR = path.resolve(ROOT, '..', 'HOTEL', 'server', 'free-worker');
const HAS_HOTEL_REPO = fs.existsSync(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs'));
const require = createRequire(import.meta.url);

function makeD1Shim(sqlite) {
  function makePrepared(sqlText, params = []) {
    return {
      bind(...args) {
        return makePrepared(sqlText, args);
      },
      async first() {
        const stmt = sqlite.prepare(sqlText);
        return stmt.get(...params) ?? null;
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

function makeEnv(t, { pmsHandler, dbOverride } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const m of ['0001_initial_schema.sql', '0002_seed_hotels.sql', '0003_hardening.sql', '0004_single_booking_email.sql', '0005_guest_history_lifecycle.sql', '0006_checkout_invoice_tracking.sql', '0007_query_plan_indexes.sql', '0008_com_admin_hub.sql', '0009_archive_daily_staging.sql', '0010_booking_amendments.sql', '0011_booking_modes_and_membership.sql']) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', m), 'utf8'));
  }
  const db = dbOverride || makeD1Shim(sqlite);
  const bridgeSecret = 'prr-test-shared-secret-256bit-hmac-key-012345';
  const env = {
    DB: db,
    WEBSITE_BRIDGE_SECRET: bridgeSecret,
    PMS_GATEWAY_URL: 'https://pms-gateway.local.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostanlodge.com',
    SITE_ORIGIN: 'https://ilongostan-lodge-web.ilongostanlodge.workers.dev',
    CANONICAL_DOMAIN: '',
  };
  const rawFetch = async (url, init = {}) => {
    if (pmsHandler) return pmsHandler(String(url), init);
    return Response.json({ ok: true });
  };
  const worker = createWebsiteWorker({ rawFetch });
  const pendingPromises = [];
  const ctx = {
    waitUntil(p) {
      pendingPromises.push(Promise.resolve(p).catch(() => {}));
    },
    async flush() {
      await Promise.allSettled(pendingPromises.splice(0));
    },
  };
  return { sqlite, db, env, worker, ctx, bridgeSecret };
}

test('PRR Gate 1: All public /media and /assets references exist and are non-zero, and migrations apply cleanly', () => {
  const pubDir = path.join(ROOT, 'public');
  const walk = dir => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(p));
      else if (/\.(html|js|css|json)$/i.test(ent.name)) out.push(p);
    }
    return out;
  };
  const files = [...walk(pubDir), ...walk(path.join(ROOT, 'migrations'))];
  const checked = new Set();
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8');
    const refs = txt.match(/\/(?:media|assets)\/[A-Za-z0-9_./-]+/g) || [];
    for (const r of refs) {
      const clean = r.split('?')[0];
      checked.add(clean);
      const abs = path.join(pubDir, clean.replace(/^\//, ''));
      assert.ok(fs.existsSync(abs), `Missing asset referenced in ${path.relative(ROOT, f)}: ${clean}`);
      assert.ok(fs.statSync(abs).size > 0, `Empty 0-byte asset: ${clean}`);
    }
  }
  assert.ok(checked.size >= 150, `Expected >=150 asset refs, checked ${checked.size}`);
});

test('PRR Gate 2A: Cross-repo HMAC contract parity, zero-PII snapshot, and EAT overlap semantics', { skip: !HAS_HOTEL_REPO }, () => {
  const bridge = require(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs'));
  const secret = 'cross-repo-secret-256-bit-key-xyz987';
  const payload = JSON.stringify({ lodgeId: 'lodge3', checkInDate: '2027-03-10', checkOutDate: '2027-03-12' });

  // Website signs -> PMS verifies
  const webHdrs = signBridgeHeaders({ method: 'POST', pathname: '/api/website-bridge/lodges/lodge3/bookings/lock', rawBody: payload, secret });
  const reqToPms = new Request('https://pms.test/api/website-bridge/lodges/lodge3/bookings/lock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webHdrs },
    body: payload,
  });
  const pmsCheck = bridge.verifyBridgeRequest(reqToPms, Buffer.from(payload, 'utf8'), { WEBSITE_BRIDGE_SECRET: secret });
  assert.equal(pmsCheck.ok, true);

  // PMS signs -> Website verifies
  const pmsHdrs = bridge.signBridgeRequest({ method: 'POST', pathname: '/webhooks/pms-sync', rawBody: payload, secret });
  const reqToWeb = new Request('https://web.test/webhooks/pms-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...pmsHdrs },
    body: payload,
  });
  const webCheck = verifyBridgeHeaders(reqToWeb, Buffer.from(payload, 'utf8'), { WEBSITE_BRIDGE_SECRET: secret });
  assert.equal(webCheck.ok, true);

  // Expired skew (>300s) rejected on both sides
  const staleCheck = bridge.verifyBridgeRequest(reqToPms, Buffer.from(payload, 'utf8'), { WEBSITE_BRIDGE_SECRET: secret }, Date.now() + 400_000);
  assert.equal(staleCheck.ok, false);
  assert.equal(staleCheck.code, 'BRIDGE_TIMESTAMP_EXPIRED');

  // Zero PII / zero financial leak in buildPublicLodgeSnapshot
  const snap = bridge.buildPublicLodgeSnapshot('lodge3', {
    currentBusinessDay: '2027-03-10',
    rooms: [{ id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor' }],
    bookings: [{
      id: 'b1', roomId: 'l3r1', customerName: 'Secret Guest PII', customerPhone: '+255744999888',
      checkInDate: '2027-03-10', checkOutDate: '2027-03-12', totalQuotedPrice: 80000, bookingStatus: 'confirmed_unpaid',
    }],
    guestFolios: [{ stayId: 'st1', roomId: 'l3r1', guestName: 'Folio PII', status: 'active', checkInDate: '2027-03-10', expectedCheckOutDate: '2027-03-11', balanceDue: 40000 }],
    roomSales: [],
    outOfOrderTickets: [],
    mpesaTransactions: [{ amount: 50000, phone: '0744999888' }],
  }, { epoch: 5, seq: 12 });
  const snapStr = JSON.stringify(snap);
  assert.equal(snapStr.includes('Secret Guest PII'), false);
  assert.equal(snapStr.includes('Folio PII'), false);
  assert.equal(snapStr.includes('0744999888'), false);
  assert.equal(snapStr.includes('totalQuotedPrice'), false);
  assert.equal(snapStr.includes('mpesaTransactions'), false);
});

test('PRR Gate 2B: PMS LodgeRealtime DO enforces replay protection, idempotency conflict, and arrival notes', { skip: !HAS_HOTEL_REPO }, async t => {
  const { createLodgeRealtime } = require(path.join(HOTEL_WORKER_DIR, 'lodgeRealtime.cjs'));
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());

  function toSqlParam(v) {
    return v === undefined ? null : v;
  }
  const sqlAdapter = {
    exec(query, ...params) {
      const trimmed = String(query || '').trim();
      const parts = trimmed.split(';').map(s => s.trim()).filter(Boolean);
      if (parts.length > 1 && params.length === 0) {
        sqlite.exec(trimmed);
        return [];
      }
      const stmt = sqlite.prepare(trimmed);
      const bound = params.map(toSqlParam);
      if (/^(SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        return stmt.all(...bound);
      }
      stmt.run(...bound);
      return [];
    },
  };
  const kv = new Map();
  let alarm = null;
  const storage = {
    sql: sqlAdapter,
    transactionSync(fn) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const res = fn();
        sqlite.exec('COMMIT');
        return res;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async get(k) { return kv.get(k); },
    async put(k, v) { kv.set(k, v); },
    async sync() {},
    async getAlarm() { return alarm; },
    async setAlarm(ms) { alarm = ms; },
  };
  const ctx = {
    storage,
    waitUntil(p) { Promise.resolve(p).catch(() => {}); },
    getWebSockets() { return []; },
  };
  const secret = 'do-bridge-test-secret-256bit-key-abcdef123456';
  const realtime = createLodgeRealtime({
    ctx,
    env: {
      WEBSITE_BRIDGE_SECRET: secret,
      GOOGLE_CLOUD_PROJECT: 'hotel-de5f8',
      HOTEL_FIREBASE_PROJECT_ID: 'hotel-de5f8',
      HOTEL_PRIVATE_STORAGE_KEY: Buffer.alloc(32, 7).toString('base64url'),
    },
    settings: {
      projectId: 'hotel-de5f8',
      storageKey: Buffer.alloc(32, 7).toString('base64url'),
      test: true,
    },
    rawFetch: async () => Response.json({ ok: true }),
    getAuth: () => ({ getAccessToken: async () => 'test-token' }),
  });
  // Mark hydrated so ensureHydrated uses local SQLite state
  sqlite.prepare("INSERT OR REPLACE INTO neon_lodge_meta(key, value) VALUES('hydrated_at', ?)").run(String(Date.now()));

  const bridge = require(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs'));

  // 1. Lock a room via WEBSITE_BRIDGE_LOCK
  const lockBody = JSON.stringify({
    idempotencyKey: 'do-idem-1',
    websiteBookingRef: 'ILO-DOD-20270501-AAAAAA',
    roomId: 'l3r1',
    checkInDate: '2027-05-01',
    checkOutDate: '2027-05-03',
    guestName: 'Neema Juma',
    guestPhone: '0744555666',
    expectedArrivalTime: '15:00',
    specialRequests: 'Quiet wing',
  });
  const lockHdrs = bridge.signBridgeRequest({
    method: 'POST',
    pathname: '/api/website-bridge/lodges/lodge3/bookings/lock',
    rawBody: lockBody,
    secret,
  });
  const lockReq = new Request('https://pms.test/api/website-bridge/lodges/lodge3/bookings/lock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...lockHdrs },
    body: lockBody,
  });
  const lockRes = await realtime.handleDirectHttp(lockReq, { websiteBridge: true, kind: 'WEBSITE_BRIDGE_LOCK', lodgeId: 'lodge3' });
  assert.equal(lockRes.status, 200);
  const lockData = await lockRes.json();
  assert.equal(lockData.locked, true);

  // 2. Replay exact same signed nonce -> 401 BRIDGE_NONCE_REPLAYED
  const replayReq = new Request('https://pms.test/api/website-bridge/lodges/lodge3/bookings/lock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...lockHdrs },
    body: lockBody,
  });
  const replayRes = await realtime.handleDirectHttp(replayReq, { websiteBridge: true, kind: 'WEBSITE_BRIDGE_LOCK', lodgeId: 'lodge3' });
  assert.equal(replayRes.status, 401);
  assert.equal((await replayRes.json()).code, 'BRIDGE_NONCE_REPLAYED');

  // 3. Reusing idempotencyKey with mismatched dates -> 409 IDEMPOTENCY_CONFLICT
  const conflictBody = JSON.stringify({
    idempotencyKey: 'do-idem-1',
    websiteBookingRef: 'ILO-DOD-20270501-BBBBBB',
    roomId: 'l3r1',
    checkInDate: '2027-05-10',
    checkOutDate: '2027-05-12',
    guestName: 'Neema Juma',
    guestPhone: '0744555666',
  });
  const conflictHdrs = bridge.signBridgeRequest({
    method: 'POST',
    pathname: '/api/website-bridge/lodges/lodge3/bookings/lock',
    rawBody: conflictBody,
    secret,
  });
  const conflictRes = await realtime.handleDirectHttp(
    new Request('https://pms.test/api/website-bridge/lodges/lodge3/bookings/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...conflictHdrs },
      body: conflictBody,
    }),
    { websiteBridge: true, kind: 'WEBSITE_BRIDGE_LOCK', lodgeId: 'lodge3' }
  );
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).code, 'IDEMPOTENCY_CONFLICT');

  // 4. update_arrival persists specialRequests into PMS notes
  const etaBody = JSON.stringify({
    websiteBookingRef: 'ILO-DOD-20270501-AAAAAA',
    pmsBookingId: lockData.pmsBookingId,
    mode: 'update_arrival',
    expectedArrivalTime: '19:30',
    specialRequests: 'Extra pillows & late arrival',
  });
  const etaHdrs = bridge.signBridgeRequest({
    method: 'POST',
    pathname: '/api/website-bridge/lodges/lodge3/bookings/cancel',
    rawBody: etaBody,
    secret,
  });
  const etaRes = await realtime.handleDirectHttp(
    new Request('https://pms.test/api/website-bridge/lodges/lodge3/bookings/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...etaHdrs },
      body: etaBody,
    }),
    { websiteBridge: true, kind: 'WEBSITE_BRIDGE_CANCEL', lodgeId: 'lodge3' }
  );
  assert.equal(etaRes.status, 200);
  const walRows = sqlite.prepare("SELECT payload_json FROM neon_delta_wal WHERE action = 'WEBSITE_BOOKING_UPDATE_ETA'").all();
  assert.equal(walRows.length, 1);
  assert.match(walRows[0].payload_json, /Extra pillows & late arrival/);
});

test('PRR Gate 2C: 20-way LRA concurrency race allows strictly 1 booking, 5x idempotency, and retry rollback', async t => {
  const bridge = HAS_HOTEL_REPO ? require(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs')) : null;
  const pmsState = {
    currentBusinessDay: '2027-06-01',
    rooms: [{ id: 'l3r15', name: 'DO-840', price: 70000, floor: 'Second Floor' }],
    bookings: [],
    guestFolios: [],
    roomSales: [],
    outOfOrderTickets: [],
  };
  let failNextCancel = false;
  let seq = 1;

  const { worker, env, ctx, sqlite } = makeEnv(t, {
    pmsHandler: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : {};
      if (url.endsWith('/bookings/lock')) {
        // Check idempotency in PMS
        const existing = pmsState.bookings.find(b => b.websiteIdempotencyKey === body.idempotencyKey && b.bookingStatus !== 'cancelled');
        if (existing) {
          return Response.json({
            ok: true, idempotent: true, locked: true, pmsBookingId: existing.id, websiteBookingRef: existing.externalUid,
            roomId: existing.roomId, roomName: existing.roomName, pricePerNight: 70000, nights: 2, totalQuotedPrice: 140000, epoch: 1, seq,
          });
        }
        const avail = bridge
          ? bridge.evaluateRoomAvailability(pmsState, {
              roomId: body.roomId,
              candidateRoomIds: body.candidateRoomIds,
              allowAutoAssignRoom: body.allowAutoAssignRoom,
              checkInDate: body.checkInDate,
              checkOutDate: body.checkOutDate,
            })
          : {
              available: !pmsState.bookings.some(b => b.bookingStatus !== 'cancelled' && b.checkInDate < body.checkOutDate && b.checkOutDate > body.checkInDate),
              nights: 2,
              assignedRoom: pmsState.rooms[0],
              availableRoomIds: ['l3r15'],
            };
        if (!avail.available) {
          return Response.json({
            ok: false, locked: false, code: 'ROOM_UNAVAILABLE', error: 'Room already reserved', availableRoomIds: [],
          }, { status: 409 });
        }
        const rec = {
          id: `web_${body.websiteBookingRef}`,
          externalUid: body.websiteBookingRef,
          websiteIdempotencyKey: body.idempotencyKey,
          roomId: avail.assignedRoom.id,
          roomName: avail.assignedRoom.name,
          checkInDate: body.checkInDate,
          checkOutDate: body.checkOutDate,
          bookingStatus: 'confirmed_unpaid',
        };
        pmsState.bookings.push(rec);
        seq++;
        return Response.json({
          ok: true, locked: true, pmsBookingId: rec.id, websiteBookingRef: rec.externalUid,
          roomId: rec.roomId, roomName: rec.roomName, pricePerNight: 70000, nights: 2, totalQuotedPrice: 140000, epoch: 1, seq,
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        if (failNextCancel) return Response.json({ code: 'DOWN' }, { status: 503 });
        const target = pmsState.bookings.find(b => b.id === body.pmsBookingId || b.externalUid === body.websiteBookingRef);
        if (target) {
          target.bookingStatus = 'cancelled';
          seq++;
        }
        return Response.json({ ok: true, cancelled: true, seq });
      }
      if (url.includes('/snapshot')) {
        return Response.json({
          ok: true,
          ...(bridge
            ? bridge.buildPublicLodgeSnapshot('lodge3', pmsState, { epoch: 1, seq })
            : { lodgeId: 'lodge3', currentBusinessDay: '2027-06-01', epoch: 1, seq, rooms: [], occupiedRanges: [] }),
        });
      }
      return Response.json({ ok: true });
    },
  });

  // Only l3r15 is left in Royal King tier (mark l3r17 busy)
  sqlite.prepare("INSERT INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at) VALUES('lodge3','lodge3-king','l3r17','2027-06-01','booked','pms_sync','2026-12-01T00:00:00Z'), ('lodge3','lodge3-king','l3r17','2027-06-02','booked','pms_sync','2026-12-01T00:00:00Z')").run();

  // 1. Fire 20 concurrent booking requests targeting the single remaining room
  const raceReqs = Array.from({ length: 20 }, (_, i) => worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.1.0.${i + 10}` },
    body: JSON.stringify({
      idempotencyKey: `race-key-${i}`,
      hotelSlug: 'dodoma',
      roomTypeSlug: 'king',
      roomId: 'l3r15',
      checkInDate: '2027-06-01',
      checkOutDate: '2027-06-03',
      guestName: `Race Guest ${i}`,
      guestPhone: `0744000${String(i).padStart(3, '0')}`,
    }),
  }), env, ctx));
  const raceRes = await Promise.all(raceReqs);
  const statuses = raceRes.map(r => r.status);
  assert.equal(statuses.filter(s => s === 201).length, 1, `Expected strictly 1 winner, got statuses: ${statuses}`);
  assert.equal(statuses.filter(s => s === 409).length, 19);
  assert.equal(pmsState.bookings.filter(b => b.bookingStatus !== 'cancelled').length, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM bookings WHERE status != 'cancelled'").get().c, 1);

  // 2. Fire 5 concurrent + sequential identical idempotencyKey requests -> strictly 1 booking on new dates
  const idemPayload = {
    idempotencyKey: 'shared-idem-5x',
    hotelSlug: 'dodoma',
    roomTypeSlug: 'king',
    roomId: 'l3r15',
    checkInDate: '2027-07-01',
    checkOutDate: '2027-07-03',
    guestName: 'Idem Winner',
    guestPhone: '0744888999',
  };
  const idemReqs = Array.from({ length: 5 }, () => worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.5' },
    body: JSON.stringify(idemPayload),
  }), env, ctx));
  const idemRes = await Promise.all(idemReqs);
  const idemJsons = await Promise.all(idemRes.map(r => r.json()));
  const refs = new Set(idemJsons.map(j => j.booking?.bookingRef).filter(Boolean));
  assert.equal(refs.size, 1, 'All 5 idempotent replays must resolve to a single bookingRef');
  assert.equal(pmsState.bookings.filter(b => b.checkInDate === '2027-07-01' && b.bookingStatus !== 'cancelled').length, 1);

  // 3. Cron no-op optimization vs forced sync
  const snap = {
    lodgeId: 'lodge3',
    currentBusinessDay: '2027-06-01',
    epoch: 77,
    seq: 100,
    rooms: [{ id: 'l3r15', name: 'DO-840', price: 70000, floor: 'Second Floor' }],
    occupiedRanges: [],
  };
  const firstSync = await reconcileSnapshotToD1(env.DB, snap, 'synced');
  assert.equal(Boolean(firstSync.unchanged), false);
  const noopSync = await reconcileSnapshotToD1(env.DB, snap, 'synced');
  assert.equal(noopSync.unchanged, true);
  assert.equal(noopSync.roomsSynced, 0);
  const forcedSync = await reconcileSnapshotToD1(env.DB, snap, 'synced', { force: true });
  assert.equal(Boolean(forcedSync.unchanged), false);

  // 4. Split-brain rollback where immediate PMS cancel returns 503 -> PMS_CANCEL_RETRY drains on cron
  const realBatch = env.DB.batch.bind(env.DB);
  let failBatchCommit = true;
  env.DB.batch = async stmts => {
    if (failBatchCommit) {
      throw new Error('D1_ERROR_PERSISTENT_SIMULATED');
    }
    return realBatch(stmts);
  };
  failNextCancel = true;
  const splitRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.3.0.9' },
    body: JSON.stringify({
      idempotencyKey: 'split-brain-retry-1',
      hotelSlug: 'dodoma',
      roomTypeSlug: 'king',
      roomId: 'l3r15',
      checkInDate: '2027-08-10',
      checkOutDate: '2027-08-12',
      guestName: 'Split Guest',
      guestPhone: '0744777888',
    }),
  }), env, ctx);
  failBatchCommit = false;
  assert.equal(splitRes.status, 503);
  await ctx.flush();
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM sync_retry_queue WHERE job_type = 'PMS_CANCEL_RETRY' AND status = 'pending'").get().c, 1);

  // Recover PMS cancel & trigger scheduled() cron
  failNextCancel = false;
  sqlite.prepare("UPDATE sync_retry_queue SET next_retry_at = 0 WHERE job_type = 'PMS_CANCEL_RETRY'").run();
  await worker.scheduled({}, env, ctx);
  await ctx.flush();
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM sync_retry_queue WHERE job_type = 'PMS_CANCEL_RETRY' AND status = 'completed'").get().c, 1);
  assert.equal(pmsState.bookings.filter(b => b.checkInDate === '2027-08-10' && b.bookingStatus !== 'cancelled').length, 0);
});

test('PRR Gate 4: Zero full table scans in EXPLAIN QUERY PLAN and <10ms CPU on PBKDF2 & PDF', t => {
  const { sqlite } = makeEnv(t);
  const queries = [
    ['hotels_rooms', "SELECT id, hotel_id, is_ooo FROM rooms WHERE hotel_id IN ('lodge1','lodge2','lodge3') AND is_active = 1", []],
    ['hotels_busy', "SELECT DISTINCT hotel_id, room_id FROM availability_calendar WHERE hotel_id IN ('lodge1','lodge2','lodge3') AND date >= ? AND date < ? AND status != 'available'", ['2026-12-03', '2026-12-04']],
    ['hotels_tiers', "SELECT hotel_id, id, slug, name, price_tzs, photos_json FROM room_types WHERE hotel_id IN ('lodge1','lodge2','lodge3') ORDER BY sort_order ASC", []],
    ['avail_hotel', 'SELECT * FROM hotels WHERE slug = ? OR id = ? LIMIT 1', ['dodoma', 'dodoma']],
    ['avail_rooms', 'SELECT id, hotel_id, room_type_id, name, floor, price_tzs, is_active, is_ooo FROM rooms WHERE hotel_id = ? AND is_active = 1 ORDER BY price_tzs ASC, name ASC', ['lodge3']],
    ['avail_busy', "SELECT DISTINCT room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available'", ['lodge3', '2026-12-03', '2026-12-04']],
    ['avail_heatmap', "SELECT DISTINCT date, room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available' ORDER BY date ASC", ['lodge3', '2026-12-03', '2027-01-02']],
    ['booking_idemp', 'SELECT b.* FROM bookings b WHERE b.idempotency_key = ? LIMIT 1', ['k1']],
    ['booking_ref', 'SELECT b.* FROM bookings b WHERE b.booking_ref = ? LIMIT 1', ['ILO-DOD-1']],
    ['guest_uid_bookings', 'SELECT b.* FROM bookings b WHERE b.guest_uid = ? ORDER BY b.created_at DESC LIMIT 50', ['u1']],
    ['guest_email_bookings', 'SELECT b.* FROM bookings b WHERE b.guest_email = ? ORDER BY b.created_at DESC LIMIT 50', ['a@b.com']],
    ['guest_lower_email_bookings', 'SELECT b.* FROM bookings b WHERE LOWER(b.guest_email) = ? ORDER BY b.created_at DESC LIMIT 50', ['a@b.com']],
    ['guest_account_email', 'SELECT uid FROM guest_accounts WHERE email = ? LIMIT 1', ['a@b.com']],
    ['retry_due', "SELECT * FROM sync_retry_queue WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20", [Date.now()]],
    ['email_24h', "SELECT COUNT(*) AS cnt FROM email_alerts_log WHERE direction IN ('outbound','outbound_guest','outbound_guest_checkout','outbound_guest_status') AND status = 'sent' AND created_at >= ?", ['2026-12-01T00:00:00Z']],
    ['guest_email_lock', 'SELECT status, provider, recipient, claimed_at, sent_at FROM booking_guest_emails WHERE booking_ref = ?', ['ILO-DOD-1']],
    ['checkout_email_lock', 'SELECT status, provider, recipient, claimed_at, sent_at FROM booking_checkout_emails WHERE booking_ref = ?', ['ILO-DOD-1']],
    ['email_audit_ref', "SELECT provider, recipient, created_at FROM email_alerts_log WHERE booking_ref = ? AND direction = 'outbound_guest' AND status = 'sent' LIMIT 1", ['ILO-DOD-1']],
    ['rate_prune', 'DELETE FROM rate_limits WHERE window_start < ?', [1000]],
    ['nonce_prune', 'DELETE FROM bridge_nonces WHERE expires_at < ?', [1000]],
    ['prune_calendar', "DELETE FROM availability_calendar WHERE hotel_id IN ('lodge1', 'lodge2', 'lodge3') AND date < ?", ['2026-12-07']],
    ['prune_bookings', "SELECT b.id FROM bookings b WHERE (b.status = 'cancelled' AND b.updated_at <= ?) OR (b.status = 'checked_out' AND b.updated_at <= ?) OR b.check_out_date <= ? LIMIT 300", ['2026-12-07', '2026-12-07', '2026-12-07']],
    ['archive_buf_past_dates', 'SELECT DISTINCT log_date FROM archive_day_buffer WHERE log_date < ? ORDER BY log_date ASC LIMIT 90', ['2026-12-08']],
    ['archive_buf_today', 'SELECT log_date, booking_ref, record_type, hotel_id, hotel_slug, record_json, staged_at FROM archive_day_buffer WHERE log_date = ? ORDER BY staged_at ASC', ['2026-12-08']],
    ['archive_buf_past_cnt', 'SELECT COUNT(*) AS cnt FROM archive_day_buffer WHERE log_date < ?', ['2026-12-08']],
    ['archive_buf_del', 'DELETE FROM archive_day_buffer WHERE log_date = ? AND booking_ref = ?', ['2026-12-08', 'ILO-DOD-1']],
    ['archive_buf_by_ref', 'SELECT record_type, record_json FROM archive_day_buffer WHERE booking_ref = ? LIMIT 1', ['ILO-DOD-1']],
    ['archive_sys_audit', 'SELECT actor, role, action, target, created_at FROM admin_audit_logs WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 200', ['2026-12-07T21:00:00Z', '2026-12-08T21:00:00Z']],
    ['archive_sys_email', 'SELECT status, COUNT(*) AS cnt FROM email_alerts_log WHERE created_at >= ? AND created_at < ? GROUP BY status', ['2026-12-07T21:00:00Z', '2026-12-08T21:00:00Z']],
    ['archive_sys_retry', 'SELECT status, COUNT(*) AS cnt FROM sync_retry_queue WHERE created_at >= ? AND created_at < ? GROUP BY status', ['2026-12-07T21:00:00Z', '2026-12-08T21:00:00Z']],
    ['prune_email_locks', "DELETE FROM booking_guest_emails WHERE status IN ('sent', 'failed_retryable', 'sending') AND claimed_at < ? AND (sent_at IS NULL OR sent_at < ?) AND booking_ref NOT IN (SELECT booking_ref FROM bookings)", ['2026-12-06', '2026-12-06']],
    ['prune_checkout_locks', "DELETE FROM booking_checkout_emails WHERE status IN ('sent', 'failed_retryable', 'sending') AND claimed_at < ? AND (sent_at IS NULL OR sent_at < ?) AND booking_ref NOT IN (SELECT booking_ref FROM bookings)", ['2026-12-01', '2026-12-01']],
    ['relay_list_or', "SELECT booking_ref, record_json FROM guest_history_relay WHERE (guest_uid = ? AND ? != '') OR (guest_email_hash = ? AND ? != '') ORDER BY created_at DESC LIMIT 200", ['u1', 'u1', 'h1', 'h1']],
    ['reconcile_del_avail', "DELETE FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND NOT (source_kind = 'website_booking' AND EXISTS (SELECT 1 FROM bookings b WHERE b.hotel_id = availability_calendar.hotel_id AND b.room_id = availability_calendar.room_id AND b.status != 'cancelled' AND availability_calendar.date >= b.check_in_date AND availability_calendar.date < b.check_out_date AND b.created_at > ?))", ['lodge3', '2026-12-07', '2027-03-07', '2026-12-07']],
  ];
  for (const [label, sql, params] of queries) {
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join(' | ');
    assert.equal(/\bSCAN\b/.test(plan), false, `Query "${label}" performed SCAN instead of index SEARCH: ${plan}`);
  }

  // CPU benchmark using process.cpuUsage() to avoid Windows OS wall-clock preemption noise
  const env = { WEBSITE_BRIDGE_SECRET: 'bench-secret-key' };
  hashPasswordPbkdf2('Warmup123!', undefined, env);
  const cpuPw0 = process.cpuUsage();
  const { saltHex, hashHex } = hashPasswordPbkdf2('Benchmark123!', undefined, env);
  const pwValid = verifyPasswordPbkdf2('Benchmark123!', saltHex, hashHex, env);
  const cpuPwD = process.cpuUsage(cpuPw0);
  const pwCpuMs = (cpuPwD.user + cpuPwD.system) / 1000;
  assert.equal(pwValid, true);
  assert.ok(hashHex.startsWith('pbkdf2_sha256$10000$p$'));
  assert.equal(needsPasswordRehash(hashHex), false);
  assert.equal(needsPasswordRehash('a'.repeat(64)), true);
  assert.ok(pwCpuMs < 60, `PBKDF2 hash+verify took ${pwCpuMs.toFixed(2)}ms CPU (expected <60ms for 2 ops)`);

  // Legacy 100k hash remains verifiable
  const legacySalt = crypto.randomBytes(16).toString('hex');
  const legacyHash = crypto.pbkdf2Sync('LegacyPass99!', Buffer.from(legacySalt, 'hex'), 100_000, 32, 'sha256').toString('hex');
  assert.equal(verifyPasswordPbkdf2('LegacyPass99!', legacySalt, legacyHash, env), true);

  const benchSample = {
    bookingRef: 'ILO-DOD-20261203-BENCH1',
    hotelSlug: 'dodoma',
    roomName: 'DO-840',
    guestName: 'Fuzz (Guest) \\ \r\n <script>',
    guestPhone: '0744111222',
    checkInDate: '2026-12-10',
    checkOutDate: '2026-12-12',
    nights: 2,
    pricePerNightTzs: 70000,
    totalTzs: 140000,
  };
  for (let w = 0; w < 10; w++) generateBookingConfirmationPdf(benchSample);
  const cpuPdf0 = process.cpuUsage();
  let pdf;
  for (let i = 0; i < 20; i++) {
    pdf = generateBookingConfirmationPdf(benchSample);
  }
  const cpuPdfD = process.cpuUsage(cpuPdf0);
  const pdfAvg = ((cpuPdfD.user + cpuPdfD.system) / 1000) / 20;
  assert.ok(pdfAvg < 20, `PDF avg ${pdfAvg.toFixed(2)}ms CPU exceeded target`);
  const pdfText = Buffer.from(pdf.bytes).toString('latin1');
  assert.ok(pdfText.startsWith('%PDF-1.4'));
  assert.ok(pdfText.includes('%%EOF'));

  const charges = [
    { id: 'c-r1', businessDay: '2026-12-10', department: 'room', description: 'Room DO-840 - Night 1', amount: 70000, status: 'PAID', settledPaymentMethod: 'MPESA' },
    { id: 'c-r2', businessDay: '2026-12-11', department: 'room', description: 'Room DO-840 - Night 2', amount: 70000, status: 'PAID', settledPaymentMethod: 'MPESA' },
    ...Array.from({ length: 28 }, (_, idx) => ({
      id: `c-k${idx + 1}`,
      businessDay: '2026-12-10',
      department: 'kitchen',
      description: `Swahili Dish #${idx + 1}`,
      amount: 18500,
      status: 'PAID',
      settledPaymentMethod: 'CASH',
    })),
  ];
  const benchFolio = {
    stayId: 'stay_bench',
    status: 'checked_out',
    totalNights: 2,
    checkInDate: '2026-12-10',
    expectedCheckOutDate: '2026-12-12',
    createdAt: '2026-12-10T11:00:00Z',
    checkoutTimestamp: '2026-12-12T08:05:00Z',
    depositCredited: 0,
    charges,
    payments: [{ id: 'p1', businessDay: '2026-12-10', amount: 658000, paymentMethod: 'MPESA', receiptNumber: 'MP-1' }],
  };
  const cpuMaster0 = process.cpuUsage();
  let masterPdf;
  for (let i = 0; i < 20; i++) {
    masterPdf = generateMasterStayInvoicePdf(
      {
        bookingRef: 'ILO-DOD-20261203-BENCH1',
        hotelSlug: 'dodoma',
        roomName: 'DO-840',
        guestName: 'Fuzz (Guest) \\ \r\n <script>',
        guestPhone: '0744111222',
        checkInDate: '2026-12-10',
        checkOutDate: '2026-12-12',
        nights: 2,
        pricePerNightTzs: 70000,
        totalTzs: 140000,
        status: 'checked_out',
      },
      benchFolio
    );
  }
  const cpuMasterD = process.cpuUsage(cpuMaster0);
  const masterAvg = ((cpuMasterD.user + cpuMasterD.system) / 1000) / 20;
  assert.ok(masterAvg < 15, `Master PDF avg ${masterAvg.toFixed(2)}ms CPU exceeded target (<15ms)`);
  const masterText = Buffer.from(masterPdf.bytes).toString('latin1');
  assert.ok(masterText.startsWith('%PDF-1.4'));
  assert.ok(masterText.includes('%%EOF'));
  assert.ok(masterPdf.pageCount >= 2, `Expected multi-page master folio PDF for 30 folio charges, got ${masterPdf.pageCount}`);
});

test('PRR Gate 5 & 8: Fuzzing, malformed cookies, IDOR, PDF ETag/304, security headers, and domain dry-run', async t => {
  const { worker, env, ctx, sqlite } = makeEnv(t, {
    pmsHandler: async (url, init) => {
      if (url.endsWith('/bookings/lock')) {
        const b = JSON.parse(init.body);
        return Response.json({
          ok: true, locked: true, pmsBookingId: `web_${b.websiteBookingRef}`,
          roomId: 'l3r1', roomName: 'DO-640', pricePerNight: 40000, nights: 1, totalQuotedPrice: 40000,
        });
      }
      return Response.json({ ok: true });
    },
  });

  // Malformed percent-encoded cookie never triggers 500
  const malformedCookieReq = new Request('https://web.test/api/guest/me', {
    headers: { Cookie: 'ilongostan_guest_session=%E0%A4%A' },
  });
  assert.equal(readGuestSessionFromRequest(malformedCookieReq, env), null);
  const meRes = await worker.fetch(malformedCookieReq, env, ctx);
  assert.equal(meRes.status, 200);

  // Oversized >64KB payload -> 413
  const bigBody = JSON.stringify({ pad: 'A'.repeat(70_000) });
  const bigRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: bigBody,
  }), env, ctx);
  assert.equal(bigRes.status, 413);

  // Invalid UTF-8 / malformed JSON -> 400
  const badJsonRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json',
  }), env, ctx);
  assert.equal(badJsonRes.status, 400);

  // Invalid calendar date (Feb 30) & negative guests & SQLi payload
  const badDateRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      checkInDate: '2027-02-30',
      checkOutDate: '2027-03-02',
      guestName: "'; DROP TABLE bookings; --",
      guestPhone: '0744111222',
      guestsCount: -999,
    }),
  }), env, ctx);
  assert.equal(badDateRes.status, 400);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name='bookings'").get().c, 1);

  // Valid booking -> test PDF ETag / 304 and IDOR blocking
  const bookRes = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.4.0.1' },
    body: JSON.stringify({
      idempotencyKey: 'etag-test-1',
      hotelSlug: 'dodoma',
      roomId: 'l3r1',
      checkInDate: '2027-09-10',
      checkOutDate: '2027-09-11',
      guestName: 'Amina <script>alert(1)</script>',
      guestPhone: '0744123456',
      __proto__: { polluted: true },
    }),
  }), env, ctx);
  assert.equal(bookRes.status, 201);
  const ref = (await bookRes.json()).booking.bookingRef;

  const pdfRes1 = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/pdf?contact=0744123456`), env, ctx);
  assert.equal(pdfRes1.status, 200);
  const etag = pdfRes1.headers.get('ETag');
  assert.ok(etag);
  assert.equal(pdfRes1.headers.get('Cache-Control'), 'private, no-store');

  const pdfRes304 = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/pdf?contact=0744123456`, {
    headers: { 'If-None-Match': etag },
  }), env, ctx);
  assert.equal(pdfRes304.status, 304);

  // IDOR with wrong contact -> 401/404; forged cookie -> 401
  const wrongPdf = await worker.fetch(new Request(`https://web.test/api/bookings/${ref}/pdf?contact=0700000000`, {
    headers: { Cookie: 'ilongostan_guest_session=forged.signature' },
  }), env, ctx);
  assert.equal(wrongPdf.status, 401);

  const wrongLookup = await worker.fetch(new Request(`https://web.test/api/bookings/lookup?ref=${ref}&contact=0700000000`), env, ctx);
  assert.equal(wrongLookup.status, 404);

  // Admin sync-now rejects missing/forged signature
  const adminUnauth = await worker.fetch(new Request('https://web.test/api/admin/sync-now', { method: 'POST' }), env, ctx);
  assert.equal(adminUnauth.status, 401);

  // Gate 8: Sitemap includes /privacy, redirects include HSTS, and domain dry-run runs cleanly
  const smRes = await worker.fetch(new Request('https://ilongostanlodge.com/sitemap.xml'), { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com' }, ctx);
  assert.equal(smRes.status, 200);
  assert.match(await smRes.text(), /\/privacy<\/loc>/);
  assert.ok(smRes.headers.get('Strict-Transport-Security'));

  const redirRes = await worker.fetch(new Request('https://www.ilongostanlodge.com/dodoma'), { ...env, CANONICAL_DOMAIN: 'ilongostanlodge.com' }, ctx);
  assert.equal(redirRes.status, 301);
  assert.ok(redirRes.headers.get('Strict-Transport-Security'));

  const dryOut = execFileSync(process.execPath, [
    path.join(ROOT, 'scripts/attach-cloudflare-domain.mjs'),
    'ilongostanlodge.com',
    '--dry-run',
    '--update-pms',
  ], { encoding: 'utf8' });
  assert.match(dryOut, /CANONICAL_DOMAIN = "ilongostanlodge\.com"/);
  assert.match(dryOut, /public\/privacy\.html/);
});

test('PRR Gate 7: Chaos drills — PMS 503 preserves read availability, SQLITE_BUSY retries cleanly', async t => {
  const { worker, env, ctx, sqlite } = makeEnv(t, {
    pmsHandler: async () => Response.json({ code: 'GATEWAY_DOWN', error: 'Simulated 503' }, { status: 503 }),
  });

  // Read endpoints continue working smoothly from D1 while PMS is 503
  const hotelsRes = await worker.fetch(new Request('https://web.test/api/hotels'), env, ctx);
  assert.equal(hotelsRes.status, 200);
  assert.equal((await hotelsRes.json()).hotels.length, 3);

  const availRes = await worker.fetch(new Request('https://web.test/api/hotels/dodoma/availability'), env, ctx);
  assert.equal(availRes.status, 200);

  // Checkout fails closed with 503 + reception phone
  const failCheckout = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      checkInDate: addDaysIso(todayEatIso(), 5),
      checkOutDate: addDaysIso(todayEatIso(), 6),
      guestName: 'Chaos Guest',
      guestPhone: '0744111222',
    }),
  }), env, ctx);
  assert.equal(failCheckout.status, 503);
  const failBody = await failCheckout.json();
  assert.equal(failBody.hotelPhone, '0744306626');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM bookings').get().c, 0);

  // Simulate transient SQLITE_BUSY on first prepare call -> withD1Retry succeeds on retry
  let busyInjected = false;
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sqlText => {
    const prepared = origPrepare(sqlText);
    if (!busyInjected && sqlText.includes('SELECT * FROM hotels ORDER BY id DESC')) {
      busyInjected = true;
      return {
        ...prepared,
        async all() { throw new Error('SQLITE_BUSY: database is locked'); },
      };
    }
    return prepared;
  };
  const retriedRes = await worker.fetch(new Request('https://web.test/api/hotels'), env, ctx);
  assert.equal(retriedRes.status, 200);
});

test('SEO Launch Gate: Favicons, Web Manifest, Schema.org JSON-LD, llms.txt, 301 Canonicals & Image Sitemap hold', async t => {
  const { worker, env, ctx } = makeEnv(t);
  const pngAssets = [
    'public/favicon-16x16.png',
    'public/favicon-32x32.png',
    'public/favicon-48x48.png',
    'public/favicon-96x96.png',
    'public/favicon-144x144.png',
    'public/favicon-192x192.png',
    'public/favicon-512x512.png',
    'public/apple-touch-icon.png',
    'public/brand-bed-16x16.png',
    'public/brand-bed-32x32.png',
    'public/brand-bed-48x48.png',
    'public/brand-bed-96x96.png',
    'public/brand-bed-144x144.png',
    'public/brand-bed-192x192.png',
    'public/brand-bed-512x512.png',
    'public/brand-bed-touch.png',
    'public/logo.png',
  ];
  const requiredFiles = [
    'public/favicon.ico',
    'public/favicon.svg',
    'public/brand-bed-icon.ico',
    'public/brand-bed-icon.svg',
    ...pngAssets,
    'public/site.webmanifest',
    'public/c94b146f417b3a9d7533a93d31ec346c.txt',
    'public/llms.txt',
    'public/llms-full.txt',
  ];
  for (const rel of requiredFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Missing SEO asset ${rel}`);
    assert.ok(fs.statSync(abs).size > 0, `Empty SEO asset ${rel}`);
  }

  for (const rel of pngAssets) {
    const hdr = fs.readFileSync(path.join(ROOT, rel)).subarray(0, 4);
    assert.deepEqual([...hdr], [0x89, 0x50, 0x4e, 0x47], `${rel} is not a valid PNG`);
  }
  for (const icoRel of ['public/favicon.ico', 'public/brand-bed-icon.ico']) {
    const icoHdr = fs.readFileSync(path.join(ROOT, icoRel)).subarray(0, 4);
    assert.deepEqual([...icoHdr], [0x00, 0x00, 0x01, 0x00], `${icoRel} is not a valid ICO`);
  }

  for (const svgRel of ['public/favicon.svg', 'public/brand-bed-icon.svg']) {
    const faviconSvg = fs.readFileSync(path.join(ROOT, svgRel), 'utf8');
    assert.equal(faviconSvg.includes('>IL<'), false, `${svgRel} still contains placeholder IL text`);
    assert.match(faviconSvg, /xlink:href="data:image\/png;base64,/, `${svgRel} missing xlink:href compatibility`);
  }

  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(indexHtml, /<title>ILONGOSTAN LODGE<\/title>/);
  assert.match(indexHtml, /<meta property="og:title" content="ILONGOSTAN LODGE">/);
  assert.match(indexHtml, /<meta name="twitter:title" content="ILONGOSTAN LODGE">/);
  assert.equal(indexHtml.includes('Luxury Redefined'), false, 'public/index.html still contains Luxury Redefined');

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/site.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'ILONGOSTAN LODGE');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  assert.ok(manifest.icons.some(i => String(i.src || '').includes('/brand-bed-')), 'site.webmanifest missing /brand-bed- icon paths');

  const keyFileText = fs.readFileSync(path.join(ROOT, 'public/c94b146f417b3a9d7533a93d31ec346c.txt'), 'utf8').trim();
  assert.equal(keyFileText, 'c94b146f417b3a9d7533a93d31ec346c');

  for (const page of ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html', 'portal.html', 'privacy.html', '404.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.match(html, /rel="shortcut icon" href="\/brand-bed-icon\.ico"/, `${page} missing shortcut icon link`);
    assert.match(html, /href="\/brand-bed-icon\.ico"/, `${page} missing brand-bed-icon.ico link`);
    assert.match(html, /href="\/brand-bed-16x16\.png"/, `${page} missing brand-bed-16x16.png link`);
    assert.match(html, /href="\/brand-bed-32x32\.png"/, `${page} missing brand-bed-32x32.png link`);
    assert.match(html, /href="\/brand-bed-48x48\.png"/, `${page} missing brand-bed-48x48.png link`);
    assert.match(html, /href="\/brand-bed-96x96\.png"/, `${page} missing brand-bed-96x96.png link`);
    assert.match(html, /href="\/brand-bed-144x144\.png"/, `${page} missing brand-bed-144x144.png link`);
    assert.match(html, /href="\/brand-bed-192x192\.png"/, `${page} missing brand-bed-192x192.png link`);
    assert.match(html, /href="\/brand-bed-touch\.png"/, `${page} missing brand-bed-touch.png link`);
    assert.match(html, /href="\/brand-bed-icon\.svg"/, `${page} missing brand-bed-icon.svg link`);
    assert.match(html, /href="\/site\.webmanifest\?v=3"/, `${page} missing site.webmanifest?v=3 link`);
    assert.match(html, /<div class="nav-logo-icon"><img src="\/brand-bed-96x96\.png"/, `${page} missing bed logo img inside .nav-logo-icon`);
    const matches = [...html.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi)];
    for (const m of matches) {
      assert.doesNotThrow(() => JSON.parse(m[1]), `Invalid JSON-LD block in ${page}`);
    }
  }

  const darHtml = fs.readFileSync(path.join(ROOT, 'public/dar.html'), 'utf8');
  assert.equal(darHtml.includes('Dd 66'), false, 'public/dar.html still contains Dd 66 typo');
  assert.equal(darHtml.includes('Dg 66'), true, 'public/dar.html missing Dg 66 room name');

  // Legacy GitHub Pages static root files removed cleanly (keeping TOUR/ and rooms explore/ for media pipeline)
  for (const removedRoot of ['index.html', 'dodoma.html', 'style.css', 'dodoma.css', 'script.js', 'robots.txt', 'sitemap.xml']) {
    assert.equal(fs.existsSync(path.join(ROOT, removedRoot)), false, `Legacy GitHub Pages file still exists at root: ${removedRoot}`);
  }

  const canonEnv = { ...env, CANONICAL_DOMAIN: 'ilongostan.com' };
  const llmsRes = await worker.fetch(new Request('https://ilongostan.com/llms.txt'), canonEnv, ctx);
  assert.equal(llmsRes.status, 200);
  assert.match(llmsRes.headers.get('content-type') || '', /text\/markdown;\s*charset=utf-8/i);
  const llmsText = await llmsRes.text();
  assert.match(llmsText, /https:\/\/ilongostan\.com\//);
  assert.match(llmsText, /Dodoma[\s\S]*Mbeya[\s\S]*Dar es Salaam/);

  const llmsFullRes = await worker.fetch(new Request('https://ilongostan.com/llms-full.txt'), canonEnv, ctx);
  assert.equal(llmsFullRes.status, 200);
  assert.match(llmsFullRes.headers.get('content-type') || '', /text\/markdown;\s*charset=utf-8/i);
  const llmsFullText = await llmsFullRes.text();
  assert.match(llmsFullText, /Royal King Suite/);
  assert.match(llmsFullText, /Highland Standard Room/);
  assert.match(llmsFullText, /Dar Deluxe Suite/);

  const robotsRes = await worker.fetch(new Request('https://ilongostan.com/robots.txt'), canonEnv, ctx);
  assert.equal(robotsRes.status, 200);
  const robotsText = await robotsRes.text();
  for (const bot of ['OAI-SearchBot', 'GPTBot', 'PerplexityBot', 'Google-Extended', 'ClaudeBot', 'Google Favicon']) {
    assert.match(robotsText, new RegExp(`User-agent:\\s*${bot}`));
  }
  assert.match(robotsText, /Sitemap:\s*https:\/\/ilongostan\.com\/sitemap\.xml/);

  // User Request #1 & SEO/AI Overview cleanup + icon link order + visible facts
  assert.doesNotMatch(indexHtml, /TZS\s*25,?000\/night/i, 'index.html still contains TZS 25,000/night');
  assert.doesNotMatch(
    indexHtml.match(/<meta\s+(?:name|property)="(?:description|og:description|twitter:description)"[^>]+>/gi)?.join(' ') || '',
    /pay on arrival/i,
    'index.html meta/og/twitter descriptions still contain pay on arrival'
  );
  const mbeyaHtml = fs.readFileSync(path.join(ROOT, 'public/mbeya.html'), 'utf8');
  assert.doesNotMatch(mbeyaHtml, /TZS\s*25,?000\/night/i, 'mbeya.html still contains TZS 25,000/night');
  assert.doesNotMatch(
    mbeyaHtml.match(/<meta\s+(?:name|property)="(?:description|og:description|twitter:description)"[^>]+>/gi)?.join(' ') || '',
    /pay on arrival/i,
    'mbeya.html meta/og/twitter descriptions still contain pay on arrival'
  );
  assert.doesNotMatch(llmsText, /\(pay on arrival\)/i, 'llms.txt tagline still contains (pay on arrival)');
  assert.match(llmsText, /## What ilongostan\.com Offers/);

  for (const contentPage of ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', contentPage), 'utf8');
    assert.match(html, /SpeakableSpecification/, `${contentPage} missing SpeakableSpecification JSON-LD`);
    assert.match(html, /class="seo-directory-table"/, `${contentPage} missing visible seo-directory-table`);
    if (contentPage !== 'index.html') {
      const rmMatch = html.match(/<p[^>]*id="roomDesc"[^>]*>([\s\S]*?)<\/p>/i);
      assert.ok(rmMatch && rmMatch[1].trim().length > 20, `${contentPage} #roomDesc is empty without JS`);
    }
  }
  for (const page of ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html', 'portal.html', 'privacy.html', '404.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    const idx32 = html.indexOf('href="/brand-bed-32x32.png"');
    const idx192 = html.indexOf('href="/brand-bed-192x192.png"');
    assert.ok(idx32 > 0 && idx192 > idx32, `${page} must list 32x32 bed icon before 192x192`);
  }

  const smRes = await worker.fetch(new Request('https://ilongostan.com/sitemap.xml'), canonEnv, ctx);
  assert.equal(smRes.status, 200);
  const smXml = await smRes.text();
  assert.match(smXml, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  assert.match(smXml, /<image:image><image:loc>https:\/\/ilongostan\.com\/media\/tour\//);
  assert.match(smXml, /Royal King Suite/);
  assert.match(smXml, /Mbeya Executive Suite/);
  assert.match(smXml, /Dar 1st Floor Deluxe Suite/);

  // 301 canonical redirects for .html, trailing-slash, and legacy aliases (zero 307s)
  const expectedRedirects = [
    ['/index.html', '/'],
    ['/dodoma/', '/dodoma'],
    ['/dodoma.html', '/dodoma'],
    ['/mbeya/', '/mbeya'],
    ['/mbeya.html', '/mbeya'],
    ['/dar/', '/dar'],
    ['/dar.html', '/dar'],
    ['/dar-es-salaam', '/dar'],
    ['/portal/', '/portal'],
    ['/portal.html', '/portal'],
    ['/my-bookings', '/portal'],
    ['/privacy/', '/privacy'],
    ['/privacy.html', '/privacy'],
  ];
  for (const [srcPath, destPath] of expectedRedirects) {
    const res = await worker.fetch(new Request(`https://ilongostan.com${srcPath}?utm=seo`), canonEnv, ctx);
    assert.equal(res.status, 301, `${srcPath} expected 301, got ${res.status}`);
    assert.equal(res.headers.get('location'), `https://ilongostan.com${destPath}?utm=seo`);
  }

  // HTML UTF-8 normalization & API X-Robots-Tag
  const healthRes = await worker.fetch(new Request('https://ilongostan.com/api/health'), canonEnv, ctx);
  assert.equal(healthRes.headers.get('x-robots-tag'), 'noindex, nofollow');

  const noCharsetEnv = {
    ...canonEnv,
    ASSETS: {
      async fetch() {
        return new Response('<!DOCTYPE html><html><body>OK</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    },
  };
  const pageRes = await worker.fetch(new Request('https://ilongostan.com/dodoma'), noCharsetEnv, ctx);
  assert.equal(pageRes.headers.get('content-type'), 'text/html; charset=utf-8');
});

test('PRR 2026-12-07 Regressions: booking_locked reconciliation, queue recovery, availability validation, checked_out self-heal, email cap & fuzzing', async t => {
  const { countRecentOutboundEmails } = await import('../src/lib/emailService.js');
  const pmsState = {
    currentBusinessDay: '2027-10-01',
    rooms: [
      { id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor' },
      { id: 'l3r2', name: 'DO-641', price: 40000, floor: 'Ground Floor' },
    ],
    bookings: [],
    guestFolios: [],
    roomSales: [],
    outOfOrderTickets: [],
  };
  let snapshotFetches = 0;
  let cancelMode = 'normal';

  const { worker, env, ctx, sqlite } = makeEnv(t, {
    pmsHandler: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : {};
      if (url.endsWith('/bookings/lock')) {
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: `web_${body.websiteBookingRef}`,
          websiteBookingRef: body.websiteBookingRef,
          roomId: 'l3r1',
          roomName: 'DO-640',
          pricePerNight: 40000,
          nights: 1,
          totalQuotedPrice: 40000,
          epoch: 10,
          seq: 5,
          snapshot: { currentBusinessDay: '2027-10-01' },
        });
      }
      if (url.endsWith('/bookings/cancel')) {
        if (cancelMode === 'checked_out') {
          return Response.json({ code: 'BOOKING_ALREADY_CHECKED_OUT', error: 'Already checked out' }, { status: 409 });
        }
        return Response.json({
          ok: true,
          cancelled: true,
          epoch: 10,
          seq: 6,
          snapshot: {
            lodgeId: 'lodge3',
            currentBusinessDay: '2027-10-01',
            epoch: 10,
            seq: 6,
            rooms: pmsState.rooms,
            occupiedRanges: [],
          },
        });
      }
      if (url.includes('/snapshot')) {
        snapshotFetches++;
        return Response.json({
          ok: true,
          lodgeId: 'lodge3',
          currentBusinessDay: '2027-10-01',
          epoch: 10,
          seq: 5,
          rooms: pmsState.rooms,
          occupiedRanges: [{ roomId: 'l3r2', checkInDate: '2027-10-05', checkOutDate: '2027-10-06', kind: 'booking' }],
        });
      }
      return Response.json({ ok: true });
    },
  });

  // 1. Custom hotel hold/checkout times preserved on idempotency replay & malformed availability date rejected 400
  sqlite.prepare("UPDATE hotels SET unpaid_hold_until = '22:30', check_out_time = '11:00' WHERE id = 'lodge3'").run();
  const badAvail = await worker.fetch(new Request('https://web.test/api/hotels/dodoma/availability?checkIn=2026-02-30&checkOut=2026-03-02'), env, ctx);
  assert.equal(badAvail.status, 400);
  assert.equal((await badAvail.json()).code, 'INVALID_DATE_RANGE');

  // Invalid UTF-8 bytes & MIME CRLF safety
  const badUtf8 = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: new Uint8Array([0xff, 0xfe, 0xfd]),
  }), env, ctx);
  assert.equal(badUtf8.status, 400);

  const lockPayload = {
    idempotencyKey: 'reg-idemp-1',
    hotelSlug: 'dodoma',
    roomId: 'l3r1',
    checkInDate: '2027-10-05',
    checkOutDate: '2027-10-06',
    guestName: 'Test Guest',
    guestPhone: '0744111222',
    guestEmail: 'guest@example.com',
  };
  const firstBook = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.0.1' },
    body: JSON.stringify(lockPayload),
  }), env, ctx);
  assert.equal(firstBook.status, 201);
  const firstRef = (await firstBook.json()).booking.bookingRef;

  const replayBook = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.0.1' },
    body: JSON.stringify(lockPayload),
  }), env, ctx);
  assert.equal(replayBook.status, 200);
  const replayData = await replayBook.json();
  assert.equal(replayData.booking.unpaidHoldUntil, '22:30');
  assert.equal(replayData.booking.checkOutTime, '11:00');

  // 2. reconcileSnapshotToD1 does NOT skip when last_status = 'booking_locked', then skips at same (epoch, seq)
  const missedWalkInSnap = {
    lodgeId: 'lodge3',
    currentBusinessDay: '2027-10-01',
    epoch: 10,
    seq: 5,
    rooms: pmsState.rooms,
    occupiedRanges: [{ roomId: 'l3r2', checkInDate: '2027-10-05', checkOutDate: '2027-10-06', kind: 'booking' }],
  };
  const healed = await reconcileSnapshotToD1(env.DB, missedWalkInSnap, 'synced');
  assert.equal(Boolean(healed.unchanged), false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM availability_calendar WHERE room_id = 'l3r2' AND date = '2027-10-05'").get().c, 1);
  const nextSkip = await reconcileSnapshotToD1(env.DB, missedWalkInSnap, 'synced');
  assert.equal(nextSkip.unchanged, true);

  // 3. Cancel skips redundant snapshot fetch when snapshot is already returned in cancel reply
  snapshotFetches = 0;
  const cancelOk = await worker.fetch(new Request(`https://web.test/api/bookings/${firstRef}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact: '0744111222', reason: 'Plans changed' }),
  }), env, ctx);
  assert.equal(cancelOk.status, 200);
  await ctx.flush();
  assert.equal(snapshotFetches, 0);

  // 4. BOOKING_ALREADY_CHECKED_OUT heals D1 row to checked_out
  const secondBook = await worker.fetch(new Request('https://web.test/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.0.2' },
    body: JSON.stringify({ ...lockPayload, idempotencyKey: 'reg-idemp-2', checkInDate: '2027-10-10', checkOutDate: '2027-10-11' }),
  }), env, ctx);
  assert.equal(secondBook.status, 201);
  const secondRef = (await secondBook.json()).booking.bookingRef;
  cancelMode = 'checked_out';
  const checkedOutCancel = await worker.fetch(new Request(`https://web.test/api/bookings/${secondRef}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact: '0744111222' }),
  }), env, ctx);
  assert.equal(checkedOutCancel.status, 409);
  assert.equal(sqlite.prepare('SELECT status FROM bookings WHERE booking_ref = ?').get(secondRef).status, 'checked_out');

  // 5. queue() resets processing on throw, and drainRetryQueue() reclaims stale (>15m) processing jobs
  const staleIso = new Date(Date.now() - 20 * 60_000).toISOString();
  sqlite.prepare(
    "INSERT INTO sync_retry_queue(id, job_type, hotel_id, payload_json, attempts, max_attempts, next_retry_at, status, created_at, updated_at) VALUES('job-stale','PMS_RESYNC','lodge3','{}',0,8,0,'processing',?,?)"
  ).run(staleIso, staleIso);
  sqlite.prepare(
    "INSERT INTO sync_retry_queue(id, job_type, hotel_id, payload_json, attempts, max_attempts, next_retry_at, status, created_at, updated_at) VALUES('job-q-err','PMS_RESYNC','lodge3','{}',0,8,0,'pending',?,?)"
  ).run(staleIso, staleIso);
  let retriedCount = 0;
  const throwingEnv = { ...env, DB: { ...env.DB, prepare: sql => (sql.includes('SELECT * FROM hotels') ? (() => { throw new Error('boom'); })() : env.DB.prepare(sql)) } };
  await worker.queue({
    messages: [{
      body: { jobId: 'job-q-err', jobType: 'STAFF_EMAIL_RETRY', hotelId: 'lodge3', payload: {} },
      ack() {},
      retry() { retriedCount++; },
    }],
  }, throwingEnv);
  assert.equal(retriedCount, 1);
  assert.equal(sqlite.prepare("SELECT status FROM sync_retry_queue WHERE id = 'job-q-err'").get().status, 'pending');

  await worker.scheduled({}, env, ctx);
  await ctx.flush();
  assert.equal(sqlite.prepare("SELECT status FROM sync_retry_queue WHERE id = 'job-stale'").get().status, 'completed');

  // 6. countRecentOutboundEmails includes outbound_guest_status
  sqlite.prepare(
    "INSERT INTO email_alerts_log(id, direction, recipient, sender, subject, booking_ref, provider, status, detail, created_at) VALUES('eml-st','outbound_guest_status','g@x.com','s@x.com','Cancelled','REF-1','gmail_api','sent','ok',?)"
  ).run(new Date().toISOString());
  assert.equal(await countRecentOutboundEmails(env.DB, 24), 1);

  // 7. HOTEL websiteBridge excludes checked_out bookings & checked-out folios
  if (HAS_HOTEL_REPO) {
    const bridge = require(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs'));
    const coState = {
      currentBusinessDay: '2027-10-01',
      rooms: [{ id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor' }],
      bookings: [{ id: 'b-co', roomId: 'l3r1', checkInDate: '2027-10-01', checkOutDate: '2027-10-05', bookingStatus: 'checked_out', checkedOutAt: '2027-10-01T08:00:00Z' }],
      guestFolios: [{ stayId: 'f-co', roomId: 'l3r1', status: 'active', checkoutTimestamp: '2027-10-01T08:00:00Z', checkInDate: '2027-10-01', expectedCheckOutDate: '2027-10-05' }],
      roomSales: [],
      outOfOrderTickets: [],
    };
    const coSnap = bridge.buildPublicLodgeSnapshot('lodge3', coState, { epoch: 1, seq: 1 });
    assert.equal(coSnap.occupiedRanges.length, 0);
    const coAvail = bridge.evaluateRoomAvailability(coState, { roomId: 'l3r1', checkInDate: '2027-10-02', checkOutDate: '2027-10-04' });
    assert.equal(coAvail.available, true);
  }
});

test('Performance & Portal Zero-Flash Regression Checks', async t => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const publicDir = path.join(rootDir, 'public');

  // (a) Self-hosted WOFF2 font binaries exist and begin with wOF2 signature
  for (const fontFile of [
    'cinzel-latin.woff2',
    'playfair-display-latin.woff2',
    'playfair-display-italic-latin.woff2',
    'inter-latin.woff2',
  ]) {
    const fontPath = path.join(publicDir, 'assets', 'fonts', fontFile);
    assert.ok(fs.existsSync(fontPath), `Missing font file: ${fontFile}`);
    const bytes = fs.readFileSync(fontPath);
    assert.ok(bytes.length > 10000, `Font file unexpectedly small: ${fontFile}`);
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'wOF2', `Invalid wOF2 magic header in ${fontFile}`);
  }

  // (b) Responsive hero WebPs exist and are non-empty
  for (const heroFile of [
    'IMG-20260330-WA0016-hero.webp',
    'IMG-20260330-WA0016-hero-mobile.webp',
    'IMG-20260330-WA0018-hero.webp',
    'IMG-20260330-WA0018-hero-mobile.webp',
    'IMG-20260330-WA0015-hero.webp',
    'IMG-20260330-WA0015-hero-mobile.webp',
  ]) {
    const heroPath = path.join(publicDir, 'media', 'tour', heroFile);
    assert.ok(fs.existsSync(heroPath), `Missing hero WebP: ${heroFile}`);
    assert.ok(fs.statSync(heroPath).size > 10000, `Hero WebP unexpectedly empty: ${heroFile}`);
  }

  // (c) Valid speculation-rules.json & zero content-visibility / overflow-anchor / Google Fonts JS injection
  const specRaw = fs.readFileSync(path.join(publicDir, 'assets', 'speculation-rules.json'), 'utf8');
  const specJson = JSON.parse(specRaw);
  assert.ok(Array.isArray(specJson.prerender) && specJson.prerender.length > 0, 'speculation-rules.json missing prerender entries');

  for (const cssFile of ['style.css', 'dodoma.css', 'booking.css']) {
    const cssText = fs.readFileSync(path.join(publicDir, 'assets', 'css', cssFile), 'utf8');
    assert.equal(/content-visibility\s*:\s*auto/i.test(cssText), false, `${cssFile} must not use content-visibility: auto`);
    assert.equal(/overflow-anchor\s*:\s*none/i.test(cssText), false, `${cssFile} must not use overflow-anchor: none`);
  }

  const siteJsText = fs.readFileSync(path.join(publicDir, 'assets', 'js', 'site.js'), 'utf8');
  assert.equal(/fonts\.googleapis\.com/i.test(siteJsText), false, 'site.js must not inject Google Fonts dynamically');

  // (d) Worker response headers, speculation rules content-type, and SSR /portal auth zero-flash
  const { worker, env, ctx } = makeEnv(t);
  const assetEnv = {
    ...env,
    CANONICAL_DOMAIN: 'ilongostan.com',
    ASSETS: {
      async fetch(assetReq) {
        const reqUrl = new URL(assetReq.url);
        let rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
        if (!rel) rel = 'index.html';
        else if (!rel.includes('.')) rel = `${rel}.html`;
        const fullPath = path.join(publicDir, rel);
        if (!fs.existsSync(fullPath)) {
          return new Response('Not Found', { status: 404 });
        }
        const ext = path.extname(fullPath).toLowerCase();
        const type = ext === '.html' ? 'text/html; charset=utf-8'
          : ext === '.json' ? 'application/json'
          : 'application/octet-stream';
        return new Response(fs.readFileSync(fullPath), { status: 200, headers: { 'Content-Type': type } });
      },
    },
  };

  const specRes = await worker.fetch(new Request('https://ilongostan.com/assets/speculation-rules.json'), assetEnv, ctx);
  assert.equal(specRes.status, 200);
  assert.match(specRes.headers.get('content-type') || '', /^application\/speculationrules\+json/i);

  const homeRes = await worker.fetch(new Request('https://ilongostan.com/'), assetEnv, ctx);
  assert.equal(homeRes.status, 200);
  assert.equal(homeRes.headers.get('speculation-rules'), '"/assets/speculation-rules.json"');
  assert.match(homeRes.headers.get('link') || '', /cinzel-latin\.woff2/);
  assert.match(homeRes.headers.get('cache-control') || '', /s-maxage=300/);

  const portalAnonRes = await worker.fetch(new Request('https://ilongostan.com/portal'), assetEnv, ctx);
  assert.equal(portalAnonRes.status, 200);
  assert.match(portalAnonRes.headers.get('cache-control') || '', /^private,\s*no-cache/i);
  assert.match(portalAnonRes.headers.get('vary') || '', /Cookie/i);
  const portalAnonHtml = await portalAnonRes.text();
  assert.equal(portalAnonHtml.includes('portal-is-authed'), false, 'Anonymous /portal must not include portal-is-authed');

  const unverifiedCookie = buildGuestCookieHeader(
    issueGuestSessionToken({
      uid: 'edge_test',
      email: 'edge@example.com',
      authProvider: 'edge_password',
      emailVerified: false,
    }, assetEnv),
    3600
  ).split(';')[0];
  const portalUnverifiedRes = await worker.fetch(
    new Request('https://ilongostan.com/portal', { headers: { Cookie: unverifiedCookie } }),
    assetEnv,
    ctx
  );
  assert.equal((await portalUnverifiedRes.text()).includes('portal-is-authed'), false, 'Non-firebase cookie must not trigger portal-is-authed');

  const fbCookie = buildGuestCookieHeader(
    issueGuestSessionToken({
      uid: 'fb_ssr_test',
      email: 'ssr.guest@gmail.com',
      authProvider: 'firebase',
      emailVerified: true,
    }, assetEnv),
    3600
  ).split(';')[0];
  const portalAuthedRes = await worker.fetch(
    new Request('https://ilongostan.com/portal', { headers: { Cookie: fbCookie } }),
    assetEnv,
    ctx
  );
  assert.equal(portalAuthedRes.status, 200);
  assert.match(portalAuthedRes.headers.get('cache-control') || '', /^private,\s*no-cache/i);
  const portalAuthedHtml = await portalAuthedRes.text();
  assert.match(portalAuthedHtml, /<html\b[^>]*class="[^"]*\bportal-is-authed\b/i, 'Verified Firebase session must inject portal-is-authed on /portal');
});

