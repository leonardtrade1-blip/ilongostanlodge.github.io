import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createWebsiteWorker } from '../src/worker.js';
import { signBridgeHeaders } from '../src/lib/pmsBridge.js';
import { todayEatIso, addDaysIso, reconcileSnapshotToD1 } from '../src/lib/availability.js';
import { sealDailyArchiveLogs, listArchiveLogs } from '../src/lib/archiveVault.js';
import { issueComToken, writeSiteSetting, readSiteSettings } from '../src/lib/comAdmin.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeD1Shim(sqlite) {
  function bindStmt(sql, args) {
    const cleanArgs = args.map(a => (a === undefined ? null : a));
    return {
      async first(col) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...cleanArgs);
        if (!row) return null;
        return col ? row[col] : { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        return { success: true, results: stmt.all(...cleanArgs), meta: { changes: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...cleanArgs);
        return { success: true, meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) } };
      },
    };
  }
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return bindStmt(sql, args);
        },
        ...bindStmt(sql, []),
      };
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

function makeMockKv() {
  const store = new Map();
  return {
    _store: store,
    async put(key, value, opts = {}) {
      let bytes;
      if (typeof value === 'string') bytes = new TextEncoder().encode(value);
      else if (value instanceof Uint8Array) bytes = new Uint8Array(value);
      else bytes = new Uint8Array(value);
      const metadata = opts?.metadata ? JSON.parse(JSON.stringify(opts.metadata)) : null;
      store.set(String(key), { bytes, metadata });
    },
    async get(key, type = 'text') {
      const entry = store.get(String(key));
      if (!entry) return null;
      if (type === 'arrayBuffer') {
        return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
      }
      if (type === 'json') {
        return JSON.parse(new TextDecoder('utf-8').decode(entry.bytes));
      }
      return new TextDecoder('utf-8').decode(entry.bytes);
    },
    async delete(key) {
      store.delete(String(key));
    },
    async list({ prefix = '', limit = 1000 } = {}) {
      const keys = [];
      for (const [k, v] of store.entries()) {
        if (!prefix || k.startsWith(prefix)) {
          keys.push({ name: k, metadata: v.metadata || undefined });
          if (keys.length >= limit) break;
        }
      }
      return { keys, list_complete: true, cursor: '' };
    },
  };
}

function createHarness(t, { initialNowMs = Date.parse('2027-06-15T11:00:00+03:00'), pmsHandler = null, emailCaptures = [] } = {}) {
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

  let clockMs = initialNowMs;
  const kv = makeMockKv();
  const db = makeD1Shim(sqlite);
  const env = {
    DB: db,
    ARCHIVE_KV: kv,
    WEBSITE_BRIDGE_SECRET: 'hardening-bridge-secret-256-bits-key-1234',
    COM_ADMIN_KEY: 'hardening-master-com-key-999999',
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostan.com',
    RESEND_API_KEY: 're_test_mock_key',
    SITE_ORIGIN: 'https://ilongostan.com',
    CANONICAL_DOMAIN: 'ilongostan.com',
  };

  const pmsState = {
    epoch: 6,
    seq: 100,
    cancelledRefs: new Set(),
    deletedRefs: new Set(),
    blankSourceRefs: new Set(),
    lockedBookings: new Map(),
    overrideRooms: null,
  };

  const rawFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.resend.com/')) {
      try {
        emailCaptures.push(JSON.parse(String(init.body || '{}')));
      } catch {}
      return Response.json({ id: `em_${crypto.randomUUID().slice(0, 8)}` }, { status: 200 });
    }
    if (pmsHandler) {
      const custom = await pmsHandler(u, init, pmsState);
      if (custom) return custom;
    }
    if (u.startsWith(env.PMS_GATEWAY_URL)) {
      const urlObj = new URL(u);
      const parts = urlObj.pathname.split('/');
      const lodgeId = parts[4] || 'lodge3';
      const todayIso = todayEatIso(clockMs);
      const rooms = pmsState.overrideRooms || (
        lodgeId === 'lodge3'
          ? [
              { id: 'l3r1', name: 'DO-R1', floor: 'Ground', isActive: true, ooo: false },
              { id: 'l3r2', name: 'DO-R2', floor: 'Ground', isActive: true, ooo: false },
              { id: 'l3r3', name: 'DO-R3', floor: '1st Floor', isActive: true, ooo: false },
            ]
          : []
      );
      if (urlObj.pathname.endsWith('/bookings/lock')) {
        const body = JSON.parse(String(init.body || '{}'));
        const ref = String(body.websiteBookingRef || body.bookingRef || '').toUpperCase();
        const pickedRoomId = String(body.roomId || (Array.isArray(body.candidateRoomIds) && body.candidateRoomIds[0]) || 'l3r1');
        const pickedRoom = rooms.find(r => r.id === pickedRoomId) || { id: pickedRoomId, name: 'DO-R1' };
        const bid = `pms_${ref}`;
        pmsState.lockedBookings.set(ref, {
          ref,
          pmsBookingId: bid,
          status: 'confirmed_unpaid',
          roomId: pickedRoom.id,
          roomName: pickedRoom.name,
        });
        const seq = ++pmsState.seq;
        return Response.json({
          ok: true,
          locked: true,
          pmsBookingId: bid,
          websiteBookingRef: ref,
          roomId: pickedRoom.id,
          roomName: pickedRoom.name,
          pricePerNight: 40000,
          totalQuotedPrice: 40000,
          epoch: pmsState.epoch,
          seq,
          bookingStatus: 'confirmed_unpaid',
          snapshot: {
            lodgeId,
            epoch: pmsState.epoch,
            seq,
            serverTimestamp: clockMs,
            businessDay: todayIso,
            rooms,
            occupiedRanges: [],
            websiteBookingStatuses: Array.from(pmsState.lockedBookings.values()),
          },
        });
      }
      if (urlObj.pathname.endsWith('/bookings/cancel')) {
        const body = JSON.parse(String(init.body || '{}'));
        const ref = String(body.websiteBookingRef || body.bookingRef || '').toUpperCase();
        if (pmsState.cancelledRefs.has(ref)) {
          const seq = ++pmsState.seq;
          return Response.json({
            ok: true,
            idempotent: true,
            cancelled: true,
            pmsBookingId: `pms_${ref}`,
            cancelSource: 'hotel_cancel',
            cancelNote: 'Room taken offline by reception',
            epoch: pmsState.epoch,
            seq,
            snapshot: {
              lodgeId,
              epoch: pmsState.epoch,
              seq,
              serverTimestamp: clockMs,
              businessDay: todayIso,
              rooms,
              occupiedRanges: [],
              websiteBookingStatuses: [
                {
                  ref,
                  pmsBookingId: `pms_${ref}`,
                  status: 'cancelled',
                  cancelSource: 'hotel_cancel',
                  cancelNote: 'Room taken offline by reception',
                  cancelledAt: new Date(clockMs).toISOString(),
                },
              ],
            },
          });
        }
        pmsState.cancelledRefs.add(ref);
        const seq = ++pmsState.seq;
        return Response.json({
          ok: true,
          cancelled: true,
          pmsBookingId: `pms_${ref}`,
          snapshot: {
            lodgeId,
            epoch: pmsState.epoch,
            seq,
            serverTimestamp: clockMs,
            businessDay: todayIso,
            rooms,
            occupiedRanges: [],
            websiteBookingStatuses: [
              { ref, pmsBookingId: `pms_${ref}`, status: 'cancelled', cancelSource: 'guest_online', cancelledAt: new Date(clockMs).toISOString() },
            ],
          },
        });
      }
      if (urlObj.pathname.endsWith('/snapshot')) {
        const statuses = [];
        for (const [ref, rec] of pmsState.lockedBookings.entries()) {
          if (pmsState.deletedRefs.has(ref)) continue;
          if (pmsState.cancelledRefs.has(ref)) {
            statuses.push({
              ref,
              pmsBookingId: rec.pmsBookingId,
              status: 'cancelled',
              ...(pmsState.blankSourceRefs.has(ref) ? {} : { cancelSource: 'hotel_cancel' }),
              cancelNote: 'Front desk cancellation',
              cancelledAt: new Date(clockMs).toISOString(),
            });
          } else {
            statuses.push(rec);
          }
        }
        return Response.json({
          lodgeId,
          epoch: pmsState.epoch,
          seq: ++pmsState.seq,
          serverTimestamp: clockMs,
          businessDay: todayIso,
          rooms,
          occupiedRanges: [],
          websiteBookingStatuses: statuses,
        });
      }
    }
    return new Response('Not Found', { status: 404 });
  };

  const pendingPromises = [];
  const ctx = {
    waitUntil(p) {
      pendingPromises.push(Promise.resolve(p).catch(() => {}));
    },
  };
  const worker = createWebsiteWorker({ nowFn: () => clockMs, rawFetch });

  return {
    sqlite,
    db,
    kv,
    env,
    worker,
    ctx,
    pmsState,
    async flush() {
      await Promise.all(pendingPromises.splice(0, pendingPromises.length));
    },
    setClockMs(ms) {
      clockMs = ms;
    },
    getClockMs() {
      return clockMs;
    },
    async ownerToken() {
      const res = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.1.1' },
        body: JSON.stringify({ username: 'leonard', password: env.COM_ADMIN_KEY }),
      }), env, ctx);
      const j = await res.json();
      assert.equal(res.status, 200);
      return j.token;
    },
    async sendSignedWebhook(snapshot) {
      const rawBody = JSON.stringify({ event: 'PMS_AVAILABILITY_DELTA', lodgeId: snapshot.lodgeId, snapshot });
      const headers = signBridgeHeaders({
        method: 'POST',
        pathname: '/webhooks/pms-sync',
        rawBody,
        secret: env.WEBSITE_BRIDGE_SECRET,
        timestamp: clockMs,
      });
      return worker.fetch(new Request('https://ilongostan.com/webhooks/pms-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: rawBody,
      }), env, ctx);
    },
  };
}

async function createSampleBooking(h, { phone = '0744100200', email = 'guest@example.com', roomId = 'l3r1', daysAhead = 2 } = {}) {
  const today = todayEatIso(h.getClockMs());
  const ci = addDaysIso(today, daysAhead);
  const co = addDaysIso(today, daysAhead + 1);
  const res = await h.worker.fetch(new Request('https://ilongostan.com/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.2.2' },
    body: JSON.stringify({
      hotelSlug: 'dodoma',
      roomId,
      checkInDate: ci,
      checkOutDate: co,
      guestName: 'Test Guest',
      guestPhone: phone,
      guestEmail: email,
    }),
  }), h.env, h.ctx);
  const j = await res.json();
  assert.equal(res.status, 201, `Booking failed: ${JSON.stringify(j)}`);
  await h.flush();
  return j.booking;
}

test('Master Reset (Partial & Full Healer): wipes state cleanly, protects Owner & catalog, and yields 0 FK violations', async t => {
  const h = createHarness(t);
  const token = await h.ownerToken();

  // Seed live state across multiple tables
  const bk = await createSampleBooking(h);
  h.sqlite.prepare("UPDATE rooms SET is_ooo = 1 WHERE id = 'l3r2'").run();
  await writeSiteSetting(h.db, 'future_mode', { enabled: true, branches: { dodoma: true, mbeya: false, dar: false } }, 'leonard');
  await writeSiteSetting(h.db, 'admin_meta', { tokenVersion: 2 }, 'leonard');
  const nowSec = Math.floor(h.getClockMs() / 1000);
  const tokenV2 = issueComToken({
    uid: 'master',
    sub: 'leonard',
    displayName: 'Leonard',
    role: 'super_admin',
    permissions: ['manage_permissions', 'view_telemetry', 'manage_queues', 'view_archive', 'manage_archive', 'manage_future_mode', 'manage_maintenance', 'force_sync', 'view_bookings'],
    ver: 2,
  }, h.env, nowSec);

  h.sqlite.prepare("INSERT INTO guest_accounts(uid, auth_provider, email, phone, display_name, created_at, last_login_at) VALUES('ga_1', 'edge_password', 'g@x.tz', '0744000111', 'G1', '2027-06-15T00:00:00Z', '2027-06-15T00:00:00Z')").run();
  h.sqlite.prepare("INSERT INTO rate_limits(key, count, window_start) VALUES('k1', 5, ?)").run(h.getClockMs());
  h.sqlite.prepare("INSERT INTO bridge_nonces(nonce, expires_at) VALUES('n1', ?)").run(h.getClockMs() + 60000);
  h.sqlite.prepare("INSERT INTO admin_audit_logs(actor, role, action, target, detail_json, ip_address, created_at) VALUES('leonard', 'super_admin', 'test_ev', 'x', '{}', '1.1.1.1', '2027-06-15T00:00:00Z')").run();
  h.sqlite.prepare("INSERT INTO sync_retry_queue(id, job_type, hotel_id, payload_json, attempts, max_attempts, next_retry_at, status, created_at, updated_at) VALUES('rj_1', 'PMS_RESYNC', 'lodge3', '{}', 0, 5, 0, 'pending', '2027-06-15T00:00:00Z', '2027-06-15T00:00:00Z')").run();

  // Seed both today's staging buffer AND a sealed past day inside ARCHIVE_KV
  const pastDay = addDaysIso(todayEatIso(h.getClockMs()), -1);
  h.sqlite.prepare(
    "INSERT INTO archive_day_buffer(log_date, booking_ref, record_type, hotel_id, hotel_slug, record_json, staged_at) VALUES(?, 'ILO-OLD-SEALED', 'completed', 'lodge3', 'dodoma', ?, '2027-06-14T12:00:00Z')"
  ).run(pastDay, JSON.stringify({
    recordType: 'completed',
    bookingRef: 'ILO-OLD-SEALED',
    hotelId: 'lodge3',
    hotelSlug: 'dodoma',
    hotelName: 'ILONGOSTAN LODGE - Dodoma',
    guestName: 'Old Guest',
    guestPhone: '0744999888',
    checkInDate: pastDay,
    checkOutDate: todayEatIso(h.getClockMs()),
    status: 'checked_out',
    totalTzs: 80000,
  }));
  await sealDailyArchiveLogs(h.env, h.getClockMs(), { trigger: 'test_seal' });
  const preKv = await listArchiveLogs(h.kv);
  assert.equal(preKv.totalSealedDays, 1);

  h.sqlite.prepare(
    "INSERT INTO archive_day_buffer(log_date, booking_ref, record_type, hotel_id, hotel_slug, record_json, staged_at) VALUES(?, 'ILO-TODAY-STG', 'cancelled', 'lodge3', 'dodoma', ?, '2027-06-15T08:00:00Z')"
  ).run(todayEatIso(h.getClockMs()), JSON.stringify({
    recordType: 'cancelled',
    bookingRef: 'ILO-TODAY-STG',
    hotelId: 'lodge3',
    hotelSlug: 'dodoma',
    guestName: 'Staged Guest',
    guestPhone: '0744777666',
    status: 'cancelled',
    cancelSource: 'hotel_cancel',
  }));

  // 1) Wrong confirmation phrase must be rejected safely
  const badPhraseRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/ops/master-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenV2}` },
    body: JSON.stringify({ mode: 'partial', confirm: 'WRONG PHRASE' }),
  }), h.env, h.ctx);
  assert.equal(badPhraseRes.status, 400);

  // 2) Delegated non-owner operator even with manage_permissions must receive 403 COM_OWNER_REQUIRED
  h.sqlite.prepare(
    "INSERT INTO admin_roles(id, username, display_name, role, permissions_json, pin_hash, is_active, created_at, updated_at) VALUES('adm_staff', 'staff_mgr', 'Staff', 'manager', '[\"manage_permissions\",\"view_telemetry\"]', 'pbkdf2_sha256$00$00', 1, '2027-06-15T00:00:00Z', '2027-06-15T00:00:00Z')"
  ).run();
  const opToken = issueComToken({
    uid: 'adm_staff',
    sub: 'staff_mgr',
    displayName: 'Staff',
    role: 'manager',
    permissions: ['manage_permissions', 'view_telemetry'],
    ver: 2,
  }, h.env, nowSec);
  const nonOwnerRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/ops/master-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
    body: JSON.stringify({ mode: 'partial', confirm: 'RESET LIVE STATE' }),
  }), h.env, h.ctx);
  assert.equal(nonOwnerRes.status, 403);
  assert.equal((await nonOwnerRes.json()).code, 'COM_OWNER_REQUIRED');

  // 3) Preview endpoint returns accurate counts
  const prevRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/ops/master-reset/preview', {
    headers: { Authorization: `Bearer ${tokenV2}` },
  }), h.env, h.ctx);
  assert.equal(prevRes.status, 200);
  const prevJson = await prevRes.json();
  assert.equal(prevJson.snapshot.live.bookings, 1);
  assert.equal(prevJson.snapshot.kv.totalSealedDays, 1);
  assert.equal(prevJson.snapshot.staging.pendingRows, 1);

  // 4) Execute PARTIAL Master Reset -> wipes live tables, heals rooms/settings, KEEPS Archive Vault + tokenVersion
  const partialRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/ops/master-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenV2}` },
    body: JSON.stringify({ mode: 'partial', confirm: 'RESET LIVE STATE' }),
  }), h.env, h.ctx);
  assert.equal(partialRes.status, 200);
  const partialJson = await partialRes.json();
  assert.equal(partialJson.integrityOk, true);
  assert.equal(partialJson.foreignKeyViolations, 0);
  assert.equal(partialJson.catalogHealthy, true);
  assert.equal(partialJson.liveClean, true);
  assert.equal(partialJson.vaultVerified, true);
  assert.equal(partialJson.tokenVersionPreserved, 2);
  assert.equal(partialJson.after.live.totalLiveRows, 0);
  assert.equal(partialJson.after.staging.pendingRows, 1);
  assert.equal(partialJson.after.kv.totalSealedDays, 1);
  assert.equal(h.sqlite.prepare("SELECT is_ooo FROM rooms WHERE id = 'l3r2'").get().is_ooo, 0);
  const healedSettings = await readSiteSettings(h.db, { fresh: true });
  assert.equal(healedSettings.futureMode.enabled, false);
  assert.equal(healedSettings.adminMeta.tokenVersion, 2);

  // New booking succeeds cleanly right after Partial Reset
  const afterPartialBk = await createSampleBooking(h, { phone: '0744333444', roomId: 'l3r2', daysAhead: 3 });
  assert.ok(afterPartialBk.bookingRef);

  // 5) Execute FULL Master Reset -> wipes live state + staging + entire ARCHIVE_KV (0 bytes / 0 keys)
  const fullRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/ops/master-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenV2}` },
    body: JSON.stringify({ mode: 'full', confirm: 'MASTER RESET ALL' }),
  }), h.env, h.ctx);
  assert.equal(fullRes.status, 200);
  const fullJson = await fullRes.json();
  assert.equal(fullJson.integrityOk, true);
  assert.equal(fullJson.foreignKeyViolations, 0);
  assert.equal(fullJson.liveClean, true);
  assert.equal(fullJson.vaultVerified, true);
  assert.equal(fullJson.after.staging.pendingRows, 0);
  assert.equal(fullJson.after.kv.totalSealedDays, 0);
  assert.equal(fullJson.after.kv.totalArchivedRecords, 0);
  assert.equal(fullJson.after.kv.storageBytes, 0);
  assert.equal(h.kv._store.size, 0, 'Every key including meta:archive_state must be purged from ARCHIVE_KV');

  // Verify tokenV2 still works and a brand new booking succeeds on fresh site
  const postOverviewRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/overview', {
    headers: { Authorization: `Bearer ${tokenV2}` },
  }), h.env, h.ctx);
  assert.equal(postOverviewRes.status, 200);
  const postOv = await postOverviewRes.json();
  assert.equal(postOv.totals.totalBookingsStored, 0);
  assert.equal(postOv.notifications.liveBookingSignals.length, 0);
  assert.equal(postOv.notifications.accountSignals.totalAuditCount, 0);

  const freshBk = await createSampleBooking(h, { phone: '0744555666', roomId: 'l3r1', daysAhead: 4 });
  assert.ok(freshBk.bookingRef);
  assert.ok(token);
});

test('Audit Trail clear endpoint wipes logs to 0 without logging itself & overview reports live signals', async t => {
  const h = createHarness(t);
  const token = await h.ownerToken();
  await createSampleBooking(h);
  h.sqlite.prepare("INSERT INTO admin_audit_logs(actor, role, action, target, detail_json, ip_address, created_at) VALUES('leonard', 'super_admin', 'toggle_future', 'dodoma', '{}', '1.1.1.1', '2027-06-15T01:00:00Z')").run();
  h.sqlite.prepare("INSERT INTO admin_audit_logs(actor, role, action, target, detail_json, ip_address, created_at) VALUES('leonard', 'super_admin', 'ops_sync', 'all', '{}', '1.1.1.1', '2027-06-15T02:00:00Z')").run();

  const ovRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/overview', {
    headers: { Authorization: `Bearer ${token}` },
  }), h.env, h.ctx);
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.notifications.liveBookingSignals.length, 1);
  assert.ok(ov.notifications.accountSignals.totalAuditCount >= 2);

  const clrRes = await h.worker.fetch(new Request('https://ilongostan.com/api/admin/audit-logs/clear', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  }), h.env, h.ctx);
  assert.equal(clrRes.status, 200);
  const clrJson = await clrRes.json();
  assert.ok(clrJson.cleared >= 2);
  assert.equal(clrJson.remaining, 0);
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS cnt FROM admin_audit_logs').get().cnt, 0);
});

test('COM UI VM/DOM: unseen badges render 0 -> 1 -> 2 -> clear, audit trail closes & clears, Master Reset modal works', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'com/ui/index.html'), 'utf8');
  const jsCode = fs.readFileSync(path.join(ROOT, 'com/ui/com.js'), 'utf8');
  assert.doesNotMatch(html, /class="com-kbd"/, 'com/ui/index.html must not contain static com-kbd badges');

  const localMap = new Map();
  let mockOverview = {
    ok: true,
    actor: { username: 'leonard', displayName: 'Leonard', role: 'super_admin', owner: true, permissions: [] },
    businessDayInfo: { eatHour: 11, businessDay: '2027-06-15' },
    settings: { futureMode: { enabled: false, branches: {} }, bookingControls: { onlineBookingEnabled: true, branchBookingEnabled: {} } },
    branches: [],
    totals: { activeBookings: 0, inHouseBookings: 0, revenueActiveTzs: 0, totalBookingsStored: 0 },
    retryQueueSummary: { pending: 0, failed: 0 },
    emailSummary24h: {},
    recentAuditLogs: [],
    notifications: {
      liveBookingSignals: [],
      futureStateSig: 'G0-000-M0-P0',
      futureAlertCount: 0,
      telemetryAlerts: [],
      opsAlerts: { pendingRetryCount: 0, failedRetryCount: 0, failedEmails24h: 0, activeRateLimitBuckets: 0 },
      archiveSignals: { pendingTodayCount: 0, unsealedPastCount: 0, warningLevel: 'none', stagedRefs: [] },
      accountSignals: { latestAuditId: 0, recentAuditIds: [], totalAuditCount: 0, tokenVersion: 1 },
    },
  };
  let clearAuditCalls = 0;
  let masterResetCalls = [];

  const createEl = (tag = 'div', attrs = {}) => {
    const classes = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
    const listeners = {};
    const el = {
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      value: attrs.value || '',
      textContent: '',
      _innerHTML: '',
      dataset: {},
      style: {},
      disabled: false,
      children: [],
      isConnected: true,
      classList: {
        add(...cs) { cs.forEach(c => classes.add(c)); },
        remove(...cs) { cs.forEach(c => classes.delete(c)); },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
        },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { el[`_attr_${k}`] = v; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      async click() {
        for (const fn of listeners.click || []) await fn({ currentTarget: el, target: el, preventDefault() {} });
      },
      async trigger(type, val) {
        if (val !== undefined) el.value = val;
        for (const fn of listeners[type] || []) await fn({ currentTarget: el, target: el, preventDefault() {} });
      },
      querySelectorAll(sel) {
        return el._subEls ? matchSelector(el._subEls, sel) : [];
      },
    };
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = v;
      }
    }
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._innerHTML; },
      set(val) {
        el._innerHTML = String(val || '');
        el._subEls = parseSubElements(el._innerHTML);
      },
    });
    return el;
  };

  function parseSubElements(markup) {
    const list = [];
    const tagRe = /<(button|input|select|textarea|form)\b([^>]*)>/gi;
    let m;
    while ((m = tagRe.exec(markup)) !== null) {
      const attrs = {};
      const attrRe = /([a-zA-Z0-9-]+)="([^"]*)"/g;
      let am;
      while ((am = attrRe.exec(m[2])) !== null) {
        attrs[am[1]] = am[2];
      }
      list.push(createEl(m[1], attrs));
    }
    return list;
  }

  function matchSelector(pool, sel) {
    const attrM = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (attrM) {
      const camel = attrM[1].startsWith('data-')
        ? attrM[1].slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        : null;
      return pool.filter(el => camel && (attrM[2] === undefined ? camel in el.dataset : el.dataset[camel] === attrM[2]));
    }
    return [];
  }

  const staticIds = new Map();
  const register = (id, tag = 'div', attrs = {}) => {
    const el = createEl(tag, { id, ...attrs });
    staticIds.set(id, el);
    return el;
  };
  ['comAuthScreen', 'comMainShell', 'comOperatorBadge', 'comWorkspace', 'comModalRoot', 'comToast', 'comTopTarget', 'comConnPill', 'comEatClock', 'comFutureTopPill', 'comRefreshBtn', 'comLogoutBtn', 'comServerUrl', 'comPassword', 'comEndpointSummary', 'comLoginForm', 'comLoginBtn', 'comAuthError'].forEach(id => register(id));

  const navButtons = ['overview', 'future', 'telemetry', 'ops', 'bookings', 'archive', 'permissions'].map(tab =>
    createEl('button', { class: `com-nav-btn${tab === 'overview' ? ' active' : ''}`, 'data-tab': tab })
  );
  const badgeEls = ['overview', 'future', 'telemetry', 'ops', 'bookings', 'archive', 'permissions'].map(tab =>
    createEl('span', { class: 'com-nav-badge hidden', 'data-nav-badge': tab })
  );

  const docListeners = {};
  const documentMock = {
    documentElement: { style: { setProperty() {} } },
    body: { classList: { add() {}, toggle() {}, contains: () => false } },
    hidden: false,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    getElementById(id) {
      if (staticIds.has(id)) return staticIds.get(id);
      for (const containerId of ['comWorkspace', 'comModalRoot']) {
        const sub = staticIds.get(containerId)?._subEls?.find(e => e.id === id);
        if (sub) return sub;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.startsWith('.com-nav-btn')) return navButtons;
      if (sel === '[data-nav-badge]') return badgeEls;
      return [];
    },
  };

  localMap.set('ilo_com_session_v2', JSON.stringify({
    serverUrl: 'https://ilongostan.com',
    token: 'tok_vm_test',
    user: { username: 'leonard', displayName: 'Leonard', role: 'super_admin', owner: true },
  }));

  const sandbox = {
    window: { innerWidth: 1280, location: { origin: 'https://ilongostan.com' } },
    document: documentMock,
    localStorage: {
      getItem: k => localMap.get(k) ?? null,
      setItem: (k, v) => localMap.set(k, String(v)),
      removeItem: k => localMap.delete(k),
    },
    fetch: async (u, init = {}) => {
      const pathOnly = new URL(String(u)).pathname;
      if (pathOnly === '/api/admin/overview') return Response.json(mockOverview);
      if (pathOnly === '/api/admin/bookings') return Response.json({ ok: true, bookings: [], activeCount: 0, inHouseCount: 0, liveTotal: 0 });
      if (pathOnly === '/api/admin/technical') return Response.json({ ok: true, retryQueue: [], emailLogs: [] });
      if (pathOnly === '/api/admin/permissions') return Response.json({ ok: true, users: [], rolePresets: {}, securityPolicy: { bookingRateLimitPerMin: 15, lookupRateLimitPerMin: 25, adminLoginRateLimitPerMin: 12 } });
      if (pathOnly === '/api/admin/audit-logs') return Response.json({ ok: true, logs: mockOverview.recentAuditLogs });
      if (pathOnly === '/api/admin/audit-logs/clear') {
        clearAuditCalls++;
        mockOverview.recentAuditLogs = [];
        mockOverview.notifications.accountSignals.latestAuditId = 0;
        mockOverview.notifications.accountSignals.recentAuditIds = [];
        mockOverview.notifications.accountSignals.totalAuditCount = 0;
        return Response.json({ ok: true, cleared: 2, remaining: 0 });
      }
      if (pathOnly === '/api/admin/ops/master-reset/preview') {
        return Response.json({
          ok: true,
          snapshot: {
            live: { bookings: 1, calendarLocks: 1, guestAccounts: 0, auditLogs: 0, retryJobs: 0, emailLogs: 0, totalLiveRows: 2 },
            staging: { pendingRows: 0 },
            kv: { kvBound: true, totalSealedDays: 1, totalArchivedRecords: 3, storageBytes: 2048 },
            catalog: { hotels: 3, roomTypes: 4, rooms: 20 },
            settings: { tokenVersion: 1 },
          },
        });
      }
      if (pathOnly === '/api/admin/ops/master-reset') {
        const body = JSON.parse(String(init.body || '{}'));
        masterResetCalls.push(body);
        return Response.json({
          ok: true,
          mode: body.mode,
          integrityOk: true,
          foreignKeyViolations: 0,
          tokenVersionPreserved: 1,
          before: { live: { totalLiveRows: 2 }, kv: { totalSealedDays: 1 }, staging: { pendingRows: 0 } },
          after: { live: { totalLiveRows: 0 }, kv: { totalSealedDays: body.mode === 'full' ? 0 : 1, storageBytes: 0 }, staging: { pendingRows: 0 }, catalog: { hotels: 3, rooms: 20, oooRooms: 0 } },
        });
      }
      return Response.json({ ok: true });
    },
    URL,
    Date, Math, JSON, Number, String, Boolean, Array, Map, Set, Object, Promise, Error,
    setTimeout, clearTimeout,
    setInterval: () => ({ cleared: true }),
    clearInterval: () => {},
    performance: { now: () => 0 },
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(jsCode, sandbox);
  for (const fn of docListeners.DOMContentLoaded || []) fn();
  await new Promise(r => setTimeout(r, 25));

  // 1) Clean state: ALL 7 badges hidden and empty
  for (const b of badgeEls) {
    assert.equal(b.classList.contains('hidden'), true, `Expected badge ${b.dataset.navBadge} hidden when clean`);
    assert.equal(b.textContent, '');
  }
  const ws = staticIds.get('comWorkspace');
  // Audit trail collapsed by default (table absent until Show clicked)
  assert.match(ws.innerHTML, /class="com-audit-bar"/);
  assert.doesNotMatch(ws.innerHTML, /<table class="com-table">[\s\S]*Recent Admin Audit Activity/);

  // 2) Unseen booking #1 -> '1', booking #2 + audit row -> '2' & '1', click tab -> clears
  mockOverview.notifications.liveBookingSignals = [{ ref: 'ILO-1', status: 'confirmed_unpaid', updatedAt: 't1' }];
  await staticIds.get('comRefreshBtn').click();
  await new Promise(r => setTimeout(r, 20));
  const bkBadge = badgeEls.find(b => b.dataset.navBadge === 'bookings');
  assert.equal(bkBadge.classList.contains('hidden'), false);
  assert.equal(bkBadge.textContent, '1');

  mockOverview.notifications.liveBookingSignals.push({ ref: 'ILO-2', status: 'confirmed_unpaid', updatedAt: 't2' });
  mockOverview.recentAuditLogs = [{ id: 10, actor: 'leonard', role: 'super_admin', action: 'test', target: 'x', created_at: '2027-06-15T10:00:00Z' }];
  mockOverview.notifications.accountSignals = { latestAuditId: 10, recentAuditIds: [10], totalAuditCount: 1, tokenVersion: 1 };
  await staticIds.get('comRefreshBtn').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(bkBadge.textContent, '2');
  const acctBadge = badgeEls.find(b => b.dataset.navBadge === 'permissions');
  assert.equal(acctBadge.textContent, '1');

  // Viewing Bookings clears Bookings badge immediately
  await navButtons.find(b => b.dataset.tab === 'bookings').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(bkBadge.classList.contains('hidden'), true);
  assert.equal(bkBadge.textContent, '');

  // Return to Overview, toggle Audit Trail open, close it, then Clear it
  await navButtons.find(b => b.dataset.tab === 'overview').click();
  await new Promise(r => setTimeout(r, 20));
  await ws.querySelectorAll('[data-audit-toggle="overview"]')[0].click();
  assert.match(ws.innerHTML, /Recent Admin Audit Activity/);
  await ws.querySelectorAll('[data-audit-toggle="overview"]')[0].click();
  assert.match(ws.innerHTML, /class="com-audit-bar"/);
  await ws.querySelectorAll('[data-audit-clear="overview"]')[0].click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(clearAuditCalls, 1);

  // Switch to Tech Ops, open Master Reset modal, switch Partial -> Full, execute
  await navButtons.find(b => b.dataset.tab === 'ops').click();
  await new Promise(r => setTimeout(r, 20));
  await documentMock.getElementById('comOpenMasterResetBtn').click();
  await new Promise(r => setTimeout(r, 20));
  const modalRoot = staticIds.get('comModalRoot');
  assert.equal(modalRoot.classList.contains('hidden'), false);
  await modalRoot.querySelectorAll('[data-mr-mode="full"]')[0].click();
  await documentMock.getElementById('mrConfirmInput').trigger('input', 'MASTER RESET ALL');
  await documentMock.getElementById('mrExecuteBtn').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(masterResetCalls.length, 1);
  assert.equal(masterResetCalls[0].mode, 'full');
  assert.match(modalRoot.innerHTML, /VERIFIED CLEAN/);
});

test('Front-desk cancellation hardening: covers webhook, blank cancelSource, hard-delete, dropped-webhook ?fresh=1 lookup, cancel race, and post-KV-seal lookup', async t => {
  const emailCaptures = [];
  const h = createHarness(t, { emailCaptures });

  // S1: Explicit hotel_cancel webhook -> labelled Cancelled by front desk / management + email + archived lookup
  const b1 = await createSampleBooking(h, { phone: '0744111001', email: 's1@example.com', roomId: 'l3r1', daysAhead: 2 });
  h.pmsState.cancelledRefs.add(b1.bookingRef);
  const w1 = await h.sendSignedWebhook({
    lodgeId: 'lodge3',
    epoch: h.pmsState.epoch,
    seq: ++h.pmsState.seq,
    serverTimestamp: h.getClockMs(),
    businessDay: todayEatIso(h.getClockMs()),
    rooms: [
      { id: 'l3r1', name: 'DO-R1', floor: 'Ground', isActive: true, ooo: false },
      { id: 'l3r2', name: 'DO-R2', floor: 'Ground', isActive: true, ooo: false },
      { id: 'l3r3', name: 'DO-R3', floor: '1st Floor', isActive: true, ooo: false },
    ],
    occupiedRanges: [],
    websiteBookingStatuses: [
      { ref: b1.bookingRef, status: 'cancelled', cancelSource: 'hotel_cancel', cancelNote: 'Maintenance on wing' },
    ],
  });
  assert.equal(w1.status, 200, `w1 failed: ${await w1.clone().text()}`);
  await h.flush();
  assert.ok(emailCaptures.some(e => String(e.subject || '').includes('Cancelled by Front Desk')));
  const l1Res = await h.worker.fetch(new Request(`https://ilongostan.com/api/bookings/lookup?ref=${b1.bookingRef}&contact=0744111001`), h.env, h.ctx);
  assert.equal(l1Res.status, 200);
  const l1Json = await l1Res.json();
  assert.equal(l1Json.archived, true);
  assert.equal(l1Json.booking.cancelSource, 'hotel_cancel');
  assert.equal(l1Json.booking.lifecycle.label, 'Cancelled by front desk / management');

  // S2: Blank cancelSource from PMS defaults safely to hotel_cancel
  const b2 = await createSampleBooking(h, { phone: '0744111002', email: 's2@example.com', roomId: 'l3r2', daysAhead: 3 });
  const rec2 = await reconcileSnapshotToD1(h.db, {
    lodgeId: 'lodge3',
    epoch: h.pmsState.epoch,
    seq: ++h.pmsState.seq,
    serverTimestamp: h.getClockMs(),
    businessDay: todayEatIso(h.getClockMs()),
    rooms: [
      { id: 'l3r1', name: 'DO-R1', floor: 'Ground', isActive: true, ooo: false },
      { id: 'l3r2', name: 'DO-R2', floor: 'Ground', isActive: true, ooo: false },
      { id: 'l3r3', name: 'DO-R3', floor: '1st Floor', isActive: true, ooo: false },
    ],
    occupiedRanges: [],
    websiteBookingStatuses: [
      { ref: b2.bookingRef, status: 'cancelled' },
    ],
  }, 'synced_webhook', { nowMs: h.getClockMs(), isWebhook: true });
  assert.equal(rec2.transitions[0].cancelSource, 'hotel_cancel');

  // S3: Hard-deleted vanishing booking from PMS >30s after creation -> auto-cancels as hotel_delete
  const b3 = await createSampleBooking(h, { phone: '0744111003', email: 's3@example.com', roomId: 'l3r3', daysAhead: 4 });
  h.pmsState.deletedRefs.add(b3.bookingRef);
  h.setClockMs(h.getClockMs() + 90_000);
  const w3 = await h.sendSignedWebhook({
    lodgeId: 'lodge3',
    epoch: h.pmsState.epoch,
    seq: ++h.pmsState.seq,
    serverTimestamp: h.getClockMs(),
    businessDay: todayEatIso(h.getClockMs()),
    rooms: [
      { id: 'l3r1', name: 'DO-R1', floor: 'Ground', isActive: true, ooo: false },
      { id: 'l3r2', name: 'DO-R2', floor: 'Ground', isActive: true, ooo: false },
      { id: 'l3r3', name: 'DO-R3', floor: '1st Floor', isActive: true, ooo: false },
    ],
    occupiedRanges: [],
    websiteBookingStatuses: [],
  });
  assert.equal(w3.status, 200);
  await h.flush();
  const l3Res = await h.worker.fetch(new Request(`https://ilongostan.com/api/bookings/lookup?ref=${b3.bookingRef}&contact=0744111003`), h.env, h.ctx);
  assert.equal(l3Res.status, 200);
  const l3Json = await l3Res.json();
  assert.equal(l3Json.booking.cancelSource, 'hotel_delete');
  assert.equal(l3Json.booking.lifecycle.label, 'Cancelled by front desk / management');

  // S4: Dropped webhook -> ?fresh=1 guest lookup pulls PMS snapshot live and reveals front-desk cancellation immediately
  const b4 = await createSampleBooking(h, { phone: '0744111004', email: 's4@example.com', roomId: 'l3r1', daysAhead: 5 });
  h.pmsState.cancelledRefs.add(b4.bookingRef);
  const l4Res = await h.worker.fetch(new Request(`https://ilongostan.com/api/bookings/lookup?ref=${b4.bookingRef}&contact=0744111004&fresh=1`), h.env, h.ctx);
  assert.equal(l4Res.status, 200);
  await h.flush();
  const l4Json = await l4Res.json();
  assert.equal(l4Json.booking.status, 'cancelled');
  assert.equal(l4Json.booking.cancelSource, 'hotel_cancel');
  assert.equal(l4Json.booking.lifecycle.label, 'Cancelled by front desk / management');

  // S5: Online cancel vs front-desk cancel race (PMS returns idempotent: true, cancelSource: 'hotel_cancel') -> never overwrites with guest_online
  const b5 = await createSampleBooking(h, { phone: '0744111005', email: 's5@example.com', roomId: 'l3r2', daysAhead: 6 });
  h.pmsState.cancelledRefs.add(b5.bookingRef);
  const cancelRaceRes = await h.worker.fetch(new Request(`https://ilongostan.com/api/bookings/${b5.bookingRef}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.3.3.3' },
    body: JSON.stringify({ contact: '0744111005', reason: 'Guest trying online cancel' }),
  }), h.env, h.ctx);
  assert.equal(cancelRaceRes.status, 200);
  const raceJson = await cancelRaceRes.json();
  assert.equal(raceJson.cancelSource, 'hotel_cancel');
  await h.flush();

  // S6: After daily seal into ARCHIVE_KV (archive_day_buffer cleared), lookup STILL finds record in KV
  h.setClockMs(h.getClockMs() + 25 * 3600_000);
  await sealDailyArchiveLogs(h.env, h.getClockMs(), { trigger: 'scheduled_test' });
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS cnt FROM archive_day_buffer WHERE booking_ref = ?').get(b1.bookingRef).cnt, 0);
  const postSealLookup = await h.worker.fetch(new Request(`https://ilongostan.com/api/bookings/lookup?ref=${b1.bookingRef}&contact=0744111001`), h.env, h.ctx);
  assert.equal(postSealLookup.status, 200);
  const postSealJson = await postSealLookup.json();
  assert.equal(postSealJson.archived, true);
  assert.equal(postSealJson.booking.lifecycle.label, 'Cancelled by front desk / management');
});
