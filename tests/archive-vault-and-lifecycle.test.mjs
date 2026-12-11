import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createWebsiteWorker } from '../src/worker.js';
import { signBridgeHeaders } from '../src/lib/pmsBridge.js';
import { decryptVaultPayload, gunzipJson } from '../src/lib/archiveVault.js';
import { todayEatIso, addDaysIso } from '../src/lib/availability.js';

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
        return { success: true, results: stmt.all(...paramsOrEmpty(cleanArgs)), meta: { changes: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...cleanArgs);
        return { success: true, meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) } };
      },
    };
  }
  function paramsOrEmpty(a) {
    return Array.isArray(a) ? a : [];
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
  const store = new Map(); // key -> { bytes: Uint8Array, metadata: object|null }
  return {
    _store: store,
    async put(key, value, opts = {}) {
      let bytes;
      if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        bytes = new Uint8Array(value);
      }
      const meta = opts?.metadata ? JSON.parse(JSON.stringify(opts.metadata)) : null;
      if (meta && Buffer.byteLength(JSON.stringify(meta), 'utf8') > 1024) {
        throw new Error(`KV metadata exceeded 1024 bytes for ${key}`);
      }
      store.set(String(key), { bytes, metadata: meta });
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

function makeArchiveTestEnv(t, { initialNowMs = Date.parse('2027-05-10T14:00:00+03:00') } = {}) {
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
    WEBSITE_BRIDGE_SECRET: 'archive-test-bridge-secret-256-bits-key',
    COM_ADMIN_KEY: 'archive-test-master-com-key-9999',
    PMS_GATEWAY_URL: 'https://pms-gateway.example.test',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_EMAIL: 'bookings@ilongostan.com',
    SITE_ORIGIN: 'https://ilongostan.com',
    CANONICAL_DOMAIN: 'ilongostan.com',
  };

  const rawFetch = async (url) => {
    const u = String(url);
    if (u.includes('/folio')) {
      return Response.json({
        ok: true,
        folio: {
          invoiceNumber: 'INV-DOD-5501',
          stayId: 'stay_dod_5501',
          status: 'checked_out',
          charges: [
            { id: 'c1', department: 'room', description: 'Night 1', amount: 70000, status: 'PAID' },
            { id: 'c2', department: 'kitchen', description: 'Nyama Choma', amount: 25000, status: 'PAID' },
          ],
          payments: [
            { id: 'p1', amount: 95000, paymentMethod: 'MPESA', receiptNumber: 'MP-5501' },
          ],
        },
      });
    }
    if (u.includes('/public/snapshot')) {
      return Response.json({ ok: true, lodgeId: 'lodge3', epoch: 1, seq: 1, rooms: [], occupiedRanges: [] });
    }
    return Response.json({ ok: true, cancelled: true });
  };

  const pendingBg = [];
  const ctx = { waitUntil(p) { pendingBg.push(Promise.resolve(p).catch(() => {})); } };
  const worker = createWebsiteWorker({ rawFetch, nowFn: () => clockMs });

  return {
    sqlite,
    db,
    kv,
    env,
    ctx,
    pendingBg,
    worker,
    getClock: () => clockMs,
    setClock: ms => { clockMs = ms; },
  };
}

test('Website Check-Out Expiry, COM Active Bookings Filtering & Dedicated 23:59 EAT KV Archive Lifecycle', async t => {
  const { sqlite, kv, env, ctx, pendingBg, worker, getClock, setClock } = makeArchiveTestEnv(t, {
    initialNowMs: Date.parse('2027-05-10T14:00:00+03:00'), // May 10, 14:00 EAT
  });

  // Login as Leonard (Owner)
  const loginRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'leonard', password: env.COM_ADMIN_KEY }),
  }), env, ctx);
  assert.equal(loginRes.status, 200);
  const { token: ownerToken } = await loginRes.json();
  const authHdr = { Authorization: `Bearer ${ownerToken}` };

  // Create limited 'viewer' operator to verify RBAC boundary on archive management
  const mkViewer = await worker.fetch(new Request('https://ilongostan.com/api/admin/permissions/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHdr },
    body: JSON.stringify({ username: 'auditor', displayName: 'Archive Auditor', role: 'viewer', passcode: 'Audit1234' }),
  }), env, ctx);
  assert.equal(mkViewer.status, 200);
  const viewerLogin = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'auditor', passcode: 'Audit1234' }),
  }), env, ctx)).json();

  // Seed 5 bookings across Dodoma & Dar:
  // 1. ILO-ACTIVE-UNPAID: checkIn May 10, checkOut May 11 (unpaid) -> MUST stay active past 21:00 May 10 until May 11 10:00 EAT!
  // 2. ILO-EXP-TODAY: checkIn May 09, checkOut May 10 (unpaid, never checked in) -> ALREADY expired at May 10 10:00 EAT!
  // 3. ILO-INHOUSE: checkIn May 10, checkOut May 12 (checked_in) -> In-house ONLY (NOT in Pending Check-In Active filter!)
  // 4. ILO-CHKOUT-ME: checkIn May 09, checkOut May 11 (checked_in -> PMS early checkout webhook) -> Completed Stay with Kitchen folio!
  // 5. ILO-CANC-ONLINE: checkIn May 15, checkOut May 17 -> Guest cancels online -> Immediately wiped & staged!
  const seed = (ref, hotelId, roomId, roomName, guestName, ci, co, status, pay, price) => {
    const nowIso = new Date(getClock()).toISOString();
    sqlite.prepare(
      `INSERT INTO bookings(id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name, guest_name, guest_phone, guest_email, guest_uid, check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs, status, payment_state, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, '0744100200', 'guest@gmail.com', 'uid_g1', ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    ).run(`id_${ref}`, ref, `idem_${ref}`, hotelId, `${hotelId}-standard`, roomId, roomName, guestName, ci, co, price, price, status, pay, nowIso, nowIso);
  };

  seed('ILO-ACTIVE-UNPAID', 'lodge3', 'l3r1', 'DO-640', 'Active Guest', '2027-05-10', '2027-05-11', 'confirmed_unpaid', 'unpaid', 40000);
  seed('ILO-EXP-TODAY', 'lodge3', 'l3r2', 'DO-J9', 'NoShow Guest', '2027-05-09', '2027-05-10', 'confirmed_unpaid', 'unpaid', 40000);
  seed('ILO-INHOUSE', 'lodge1', 'l1r1', 'DR-101', 'InHouse Guest', '2027-05-10', '2027-05-12', 'checked_in', 'paid', 60000);
  seed('ILO-CHKOUT-ME', 'lodge3', 'l3r3', 'DO-740', 'FullStay Guest', '2027-05-09', '2027-05-11', 'checked_in', 'paid', 70000);
  seed('ILO-CANC-ONLINE', 'lodge3', 'l3r4', 'DO-750', 'Cancel Guest', '2027-05-15', '2027-05-17', 'confirmed_unpaid', 'unpaid', 50000);

  // Check COM Active Bookings BEFORE pruning: even while ILO-EXP-TODAY is still in D1, COM MUST exclude expired & checked_in from 'active'
  const bkActive1 = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/bookings?status=active', { headers: authHdr }), env, ctx)).json();
  assert.deepEqual(bkActive1.bookings.map(b => b.bookingRef).sort(), ['ILO-ACTIVE-UNPAID', 'ILO-CANC-ONLINE']);
  assert.equal(bkActive1.activeCount, 2);
  assert.equal(bkActive1.inHouseCount, 2);

  const bkInHouse1 = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/bookings?status=in_house', { headers: authHdr }), env, ctx)).json();
  assert.deepEqual(bkInHouse1.bookings.map(b => b.bookingRef).sort(), ['ILO-CHKOUT-ME', 'ILO-INHOUSE']);

  // Overview KPIs strictly separate Pending Check-In vs In-House and exclude expired
  const ov1 = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/overview', { headers: authHdr }), env, ctx)).json();
  assert.equal(ov1.totals.activeBookings, 2);
  assert.equal(ov1.totals.inHouseBookings, 2);
  assert.equal(ov1.bindings.archiveKvBound, true);

  // Trigger 1: Online cancellation immediately wipes from live D1 & stages into archive_day_buffer
  const cancRes = await worker.fetch(new Request('https://ilongostan.com/api/bookings/ILO-CANC-ONLINE/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://ilongostan.com' },
    body: JSON.stringify({ contact: '0744100200', reason: 'Flight changed' }),
  }), env, ctx);
  assert.equal(cancRes.status, 200);
  await Promise.all(pendingBg.splice(0));
  assert.equal(sqlite.prepare("SELECT id FROM bookings WHERE booking_ref = 'ILO-CANC-ONLINE'").get(), undefined);

  // Trigger 2: PMS checkout webhook immediately fetches folio, wipes from live D1, stages completed stay with Kitchen folio!
  const chkPayload = JSON.stringify({
    snapshot: {
      lodgeId: 'lodge3',
      currentBusinessDay: '2027-05-10',
      epoch: 10,
      seq: 20,
      rooms: [],
      occupiedRanges: [],
      websiteBookingStatuses: [
        { ref: 'ILO-CHKOUT-ME', status: 'checked_out', paymentState: 'paid', checkedOutAt: '2027-05-10T10:15:00+03:00' },
      ],
    },
  });
  const chkHdrs = signBridgeHeaders({ method: 'POST', pathname: '/webhooks/pms-sync', rawBody: chkPayload, secret: env.WEBSITE_BRIDGE_SECRET, timestamp: getClock() });
  const chkRes = await worker.fetch(new Request('https://ilongostan.com/webhooks/pms-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...chkHdrs },
    body: chkPayload,
  }), env, ctx);
  assert.equal(chkRes.status, 200);
  await Promise.all(pendingBg.splice(0));
  assert.equal(sqlite.prepare("SELECT id FROM bookings WHERE booking_ref = 'ILO-CHKOUT-ME'").get(), undefined);

  // Trigger 3: Advance to 22:00 EAT on May 10 & run regular 5-minute cron ->
  // ILO-EXP-TODAY is wiped & staged as expired; ILO-ACTIVE-UNPAID MUST REMAIN ACTIVE (NOT expired at 21:00!);
  // and May 10 is NOT sealed to KV yet (stays in today's collector until 23:59 EAT!)
  setClock(Date.parse('2027-05-10T22:00:00+03:00'));
  await worker.scheduled({ cron: '*/5 * * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));

  const liveRefsAt2200 = sqlite.prepare('SELECT booking_ref FROM bookings ORDER BY booking_ref').all().map(r => r.booking_ref);
  assert.deepEqual(liveRefsAt2200, ['ILO-ACTIVE-UNPAID', 'ILO-INHOUSE'], 'Unpaid booking must NOT expire at 21:00 on check-in day');
  assert.equal(kv._store.has('log:2027-05-10'), false, 'Daily log must collect during the day and NOT prematurely seal before 23:59 EAT');

  const stgAt2200 = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/staging', { headers: authHdr }), env, ctx)).json();
  assert.equal(stgAt2200.todayEat, '2027-05-10');
  assert.equal(stgAt2200.pendingTodayCount, 3);
  assert.deepEqual(stgAt2200.counts, { completed: 1, cancelled: 1, expired: 1 });

  // Trigger 4: Automatic 23:59 EAT cron ('59 20 * * *') seals May 10 into gzip-compressed KV log & clears buffer!
  setClock(Date.parse('2027-05-10T23:59:00+03:00'));
  await worker.scheduled({ cron: '59 20 * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));

  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM archive_day_buffer').get().c, 0, 'Buffer must be wiped after 23:59 EAT seal');
  const kvEntry = kv._store.get('log:2027-05-10');
  assert.ok(kvEntry, 'log:2027-05-10 must be sealed into ARCHIVE_KV at 23:59 EAT');
  assert.equal(kvEntry.bytes[0], 0x1f, 'KV log must be gzip compressed');
  assert.equal(kvEntry.bytes[1], 0x8b);
  assert.equal(kvEntry.metadata.completedCount, 1);
  assert.equal(kvEntry.metadata.cancelledCount, 1);
  assert.equal(kvEntry.metadata.expiredCount, 1);
  assert.equal(kvEntry.metadata.completedRevenueTzs, 95000);

  // Trigger 5: Late straggler cancelled at 23:59:30 EAT (after 23:59:00 cron) gets caught & merged into May 10 at 00:00 EAT May 11 without duplicating!
  seed('ILO-STRAGGLER', 'lodge2', 'l2r1', 'MB-101', 'Straggler Guest', '2027-05-20', '2027-05-21', 'confirmed_unpaid', 'unpaid', 30000);
  setClock(Date.parse('2027-05-10T23:59:35+03:00'));
  const stragCancel = await worker.fetch(new Request('https://ilongostan.com/api/bookings/ILO-STRAGGLER/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://ilongostan.com' },
    body: JSON.stringify({ contact: '0744100200', reason: 'Late night cancel' }),
  }), env, ctx);
  assert.equal(stragCancel.status, 200);
  await Promise.all(pendingBg.splice(0));

  setClock(Date.parse('2027-05-11T00:00:05+03:00'));
  await worker.scheduled({ cron: '*/5 * * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));

  const day10Read = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/logs/2027-05-10', { headers: authHdr }), env, ctx)).json();
  assert.equal(day10Read.ok, true);
  assert.equal(day10Read.log.groups.completed.length, 1);
  assert.equal(day10Read.log.groups.completed[0].folioSummary.kitchenChargesTotal, 25000);
  assert.equal(day10Read.log.groups.cancelled.length, 2, '23:59:35 straggler must merge into 2027-05-10 without duplicates');
  assert.equal(day10Read.log.groups.expired.length, 1);

  // Trigger 6: Advance to May 11 10:05 EAT -> ILO-ACTIVE-UNPAID now expires at check-out time 10:00 EAT!
  setClock(Date.parse('2027-05-11T10:05:00+03:00'));
  await worker.scheduled({ cron: '*/5 * * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));
  assert.deepEqual(sqlite.prepare('SELECT booking_ref FROM bookings').all().map(r => r.booking_ref), ['ILO-INHOUSE']);
  const may11Stg = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/staging', { headers: authHdr }), env, ctx)).json();
  assert.equal(may11Stg.counts.expired, 1);
  assert.equal(may11Stg.records[0].bookingRef, 'ILO-ACTIVE-UNPAID');

  // External system access via HMAC X-Website-Bridge-Signature + Search across KV + today staging
  const bridgeHdrs = signBridgeHeaders({ method: 'GET', pathname: '/api/admin/archive/search', rawBody: '', secret: env.WEBSITE_BRIDGE_SECRET, timestamp: getClock() });
  const extSearch = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/search?q=Guest', { headers: bridgeHdrs }), env, ctx);
  assert.equal(extSearch.status, 200);
  const extSearchJson = await extSearch.json();
  assert.equal(extSearchJson.totalMatched, 5, 'Search via external HMAC bridge should see all 4 sealed May 10 records + 1 May 11 staged record');

  // RBAC check: viewer can READ archive, gets 403 on DELETE/SEAL/WIPE
  assert.equal((await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/overview', { headers: { Authorization: `Bearer ${viewerLogin.token}` } }), env, ctx)).status, 200);
  assert.equal((await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/logs/2027-05-10', { method: 'DELETE', headers: { Authorization: `Bearer ${viewerLogin.token}` } }), env, ctx)).status, 403);

  // Owner deletes a single record from sealed log 2027-05-10 -> summary & integrity update
  const delRecRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/logs/2027-05-10/record/ILO-STRAGGLER', {
    method: 'DELETE',
    headers: authHdr,
  }), env, ctx);
  assert.equal(delRecRes.status, 200);
  const delRecJson = await delRecRes.json();
  assert.equal(delRecJson.remainingRecords, 3);
  assert.equal(delRecJson.summary.cancelledCount, 1);

  // Export AES-256-GCM encrypted bundle -> decrypt locally & verify SHA-256 -> safe wipe to 0%
  const expEncRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/export?encrypt=1', { headers: authHdr }), env, ctx);
  assert.equal(expEncRes.status, 200);
  const expEncJson = await expEncRes.json();
  assert.equal(expEncJson.encrypted, true);
  assert.equal(expEncJson.bundle.format, 'ilongostan-archive-vault-encrypted-v1');
  assert.equal(JSON.stringify(expEncJson.bundle).includes('FullStay Guest'), false, 'Encrypted GitHub vault payload must hide all guest PII');
  const decryptedBundle = decryptVaultPayload(expEncJson.bundle, env.COM_ADMIN_KEY);
  assert.equal(decryptedBundle.logs.length, 1);
  assert.equal(decryptedBundle.logs[0].groups.completed[0].guestName, 'FullStay Guest');

  // Reject wipe with wrong confirmation or wrong SHA-256 digest
  const badConfirmWipe = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/wipe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHdr },
    body: JSON.stringify({ confirm: 'WRONG' }),
  }), env, ctx);
  assert.equal(badConfirmWipe.status, 400);

  const badDigestWipe = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/wipe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHdr },
    body: JSON.stringify({ confirm: 'WIPE ARCHIVE', expectedBundleSha256: 'deadbeef' }),
  }), env, ctx);
  assert.equal(badDigestWipe.status, 409);

  // Owner deletes a full day log (seal May 11 first, then delete May 11 individually, then wipe remaining May 10)
  setClock(Date.parse('2027-05-11T23:59:00+03:00'));
  await worker.scheduled({ cron: '59 20 * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));
  assert.ok(kv._store.has('log:2027-05-11'));
  const delDayRes = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/logs/2027-05-11', {
    method: 'DELETE',
    headers: authHdr,
  }), env, ctx);
  assert.equal(delDayRes.status, 200);
  assert.equal(kv._store.has('log:2027-05-11'), false);

  // Re-running 23:59 cron on May 11 with 0 new rows must NOT resurrect deleted empty day log!
  await worker.scheduled({ cron: '59 20 * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));
  assert.equal(kv._store.has('log:2027-05-11'), false);

  // Verified wipe resets cloud KV back to 0 bytes (0%)
  const okWipe = await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/wipe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHdr },
    body: JSON.stringify({ confirm: 'WIPE ARCHIVE', expectedBundleSha256: decryptedBundle.bundleSha256 }),
  }), env, ctx);
  assert.equal(okWipe.status, 200);
  assert.equal((await okWipe.json()).deletedDaysCount, 1);

  const ovAfterWipe = await (await worker.fetch(new Request('https://ilongostan.com/api/admin/archive/overview', { headers: authHdr }), env, ctx)).json();
  assert.equal(ovAfterWipe.totalSealedDays, 0);
  assert.equal(ovAfterWipe.storageBytes, 0);
  assert.equal(ovAfterWipe.usagePercent, 0);
});
