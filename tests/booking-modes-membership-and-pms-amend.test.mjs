import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker, pruneUnusedServerData } from '../src/worker.js';
import { issueGuestSessionToken } from '../src/lib/guestAuth.js';
import { recordCompletedStay, getGuestMembershipStatus } from '../src/lib/membership.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const HOTEL_WORKER_DIR = path.resolve(ROOT, '..', 'HOTEL', 'server', 'free-worker');
const HAS_HOTEL_REPO = fs.existsSync(path.join(HOTEL_WORKER_DIR, 'lodgeRealtime.cjs'));

function createD1Adapter(sqlite) {
  function bindArgs(args) {
    return args.map(v => (v === undefined ? null : v));
  }
  function makeStmt(sql, bound = []) {
    return {
      bind(...args) {
        return makeStmt(sql, bindArgs(args));
      },
      async first(colName) {
        const row = sqlite.prepare(sql).get(...bound);
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...bound) };
      },
      async run() {
        const res = sqlite.prepare(sql).run(...bound);
        return {
          success: true,
          meta: {
            changes: Number(res?.changes || 0),
            last_row_id: Number(res?.lastInsertRowid || 0),
          },
        };
      },
      _sql: sql,
      _bound: bound,
    };
  }
  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN IMMEDIATE');
      const out = [];
      try {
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

function createMemoryKv() {
  const store = new Map();
  return {
    async get(key, type = 'text') {
      if (!store.has(key)) return null;
      const val = store.get(key);
      return type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [];
      for (const k of store.keys()) {
        if (!prefix || k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true };
    },
  };
}

function buildTestDb(t) {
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
  return { sqlite, db: createD1Adapter(sqlite) };
}

function createEnv(db, overrides = {}) {
  return {
    DB: db,
    ARCHIVE_KV: createMemoryKv(),
    PMS_GATEWAY_URL: 'https://pms.test',
    WEBSITE_BRIDGE_SECRET: 'super-secret-bridge-key-0123456789abcdef',
    GUEST_SESSION_SECRET: 'guest-session-secret-0123456789abcdef',
    COM_ADMIN_KEY: 'com-master-key-leonard-2026',
    CANONICAL_DOMAIN: 'ilongostan.com',
    ...overrides,
  };
}

async function loginComMaster(worker, env) {
  const res = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'leonard', password: env.COM_ADMIN_KEY }),
    }),
    env
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.token;
}

function makeMockPmsFetch() {
  const pmsBookings = new Map();
  return async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.pathname.endsWith('/bookings/lock')) {
      const roomPrice = body.roomId === 'l3r1' ? 40000 : body.roomId === 'l3r8' ? 70000 : 50000;
      const nights = Math.max(1, Math.round((Date.parse(`${body.checkOutDate}T12:00:00Z`) - Date.parse(`${body.checkInDate}T12:00:00Z`)) / 86400_000));
      const pmsBookingId = `web_${body.websiteBookingRef}`;
      const depAmt = Number(body.deposit?.amount || 0);
      pmsBookings.set(body.websiteBookingRef, {
        pmsBookingId,
        roomId: body.roomId || 'l3r1',
        roomName: body.roomId === 'l3r8' ? 'DO-740' : 'DO-640',
        depositAmount: depAmt,
        nights,
        totalQuotedPrice: roomPrice * nights,
      });
      return Response.json({
        ok: true,
        locked: true,
        pmsBookingId,
        websiteBookingRef: body.websiteBookingRef,
        roomId: body.roomId || 'l3r1',
        roomName: body.roomId === 'l3r8' ? 'DO-740' : 'DO-640',
        pricePerNight: roomPrice,
        nights,
        totalQuotedPrice: roomPrice * nights,
        ...(depAmt > 0 ? { depositAmount: depAmt, paymentState: depAmt >= roomPrice * nights ? 'paid' : 'partial', status: 'deposit_paid' } : {}),
        epoch: 10,
        seq: 100,
      });
    }
    if (u.pathname.endsWith('/bookings/cancel')) {
      const rec = pmsBookings.get(body.websiteBookingRef);
      if (rec && rec.depositAmount > 0 && body.acknowledgeNoRefund !== true) {
        return Response.json({ code: 'BOOKING_HAS_DEPOSIT', error: 'Deposit exists', depositAmount: rec.depositAmount }, { status: 409 });
      }
      return Response.json({
        ok: true,
        cancelled: true,
        pmsBookingId: body.pmsBookingId,
        noRefundApplied: Boolean(rec && rec.depositAmount > 0),
        refundAmountTzs: 0,
        epoch: 10,
        seq: 101,
      });
    }
    return Response.json({ ok: false, error: 'Unhandled mock route' }, { status: 404 });
  };
}

test('Suite A: COM Booking Acceptance Modes API, branch overrides, RBAC, and Master Reset hygiene', async t => {
  const { db } = buildTestDb(t);
  const env = createEnv(db);
  const worker = createWebsiteWorker({
    rawFetch: makeMockPmsFetch(),
    nowFn: () => Date.parse('2027-07-10T10:00:00Z'),
  });

  const token = await loginComMaster(worker, env);

  // Create viewer operator & verify 403 on booking-mode change
  const createViewerRes = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/permissions/user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ username: 'auditor1', displayName: 'Auditor', role: 'viewer', passcode: '1234' }),
    }),
    env
  );
  assert.equal(createViewerRes.status, 200);
  const viewerLogin = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'auditor1', passcode: '1234' }),
    }),
    env
  );
  const viewerToken = (await viewerLogin.json()).token;

  const forbiddenRes = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/settings/booking-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ mode: 'paid' }),
    }),
    env
  );
  assert.equal(forbiddenRes.status, 403);

  // Switch global mode to Members, with Dar overridden to Paid
  const updateRes = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/settings/booking-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: 'members', branches: { dodoma: null, mbeya: null, dar: 'paid' } }),
    }),
    env
  );
  assert.equal(updateRes.status, 200);
  const updateJson = await updateRes.json();
  assert.equal(updateJson.bookingMode.mode, 'members');
  assert.equal(updateJson.bookingMode.branches.dar, 'paid');

  // Public /api/hotels and /api/hotels/:slug/availability reflect effective modes
  const hotelsRes = await worker.fetch(new Request('https://ilongostan.com/api/hotels'), env);
  const hotelsJson = await hotelsRes.json();
  assert.equal(hotelsJson.siteControls.bookingMode.mode, 'members');
  const dodomaHotel = hotelsJson.hotels.find(h => h.slug === 'dodoma');
  const darHotel = hotelsJson.hotels.find(h => h.slug === 'dar');
  assert.equal(dodomaHotel.bookingMode, 'members');
  assert.equal(darHotel.bookingMode, 'paid');

  const availDar = await (await worker.fetch(new Request('https://ilongostan.com/api/hotels/dar/availability'), env)).json();
  assert.equal(availDar.bookingMode, 'paid');
  assert.equal(availDar.bookingPolicy.policy.strictZeroOnlineRefunds, true);

  // Record a completed stay, then run Partial Master Reset -> resets booking_mode to free_for_all but PRESERVES guest_completed_stays!
  await recordCompletedStay(db, {
    booking_ref: 'ILO-DOD-20270701-MEM1',
    guest_uid: 'uid_loyal_1',
    guest_email: 'loyal@gmail.com',
    hotel_id: 'lodge3',
    nights: 7,
    check_in_date: '2027-07-01',
    check_out_date: '2027-07-08',
  });

  const partialReset = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/ops/master-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: 'partial', confirm: 'RESET LIVE STATE' }),
    }),
    env
  );
  assert.equal(partialReset.status, 200);
  const partialJson = await partialReset.json();
  assert.equal(partialJson.integrityOk, true);

  const afterPartialHotels = await (await worker.fetch(new Request('https://ilongostan.com/api/hotels'), env)).json();
  assert.equal(afterPartialHotels.siteControls.bookingMode.mode, 'free_for_all');
  const memberAfterPartial = await getGuestMembershipStatus(db, { uid: 'uid_loyal_1', email: 'loyal@gmail.com', emailVerified: true });
  assert.equal(memberAfterPartial.isMember, true);
  assert.equal(memberAfterPartial.completedStays, 7);

  // Full Master Reset wipes guest_completed_stays too
  const fullReset = await worker.fetch(
    new Request('https://ilongostan.com/api/admin/ops/master-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: 'full', confirm: 'MASTER RESET ALL' }),
    }),
    env
  );
  assert.equal(fullReset.status, 200);
  const memberAfterFull = await getGuestMembershipStatus(db, { uid: 'uid_loyal_1', email: 'loyal@gmail.com', emailVerified: true });
  assert.equal(memberAfterFull.isMember, false);
  assert.equal(memberAfterFull.completedStays, 0);
});

test('Suite B: 7-stay membership math (1 day = 1 stay), persistence after prune/relay wipe, and indexed query plans', async t => {
  const { sqlite, db } = buildTestDb(t);
  const env = createEnv(db);
  const nowMs = Date.parse('2027-07-20T12:00:00Z');
  const worker = createWebsiteWorker({ rawFetch: makeMockPmsFetch(), nowFn: () => nowMs });

  // 1. Insert 3-night + 4-night completed stays (total = 7), PLUS cancelled (5 nights) and expired (5 nights) in live bookings
  const insertBooking = (ref, uid, email, nights, status, ci, co) => {
    sqlite.prepare(
      `INSERT INTO bookings(
        id, booking_ref, idempotency_key, hotel_id, room_type_id, room_id, room_name,
        guest_uid, guest_name, guest_phone, guest_email, guests_count,
        check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs,
        status, pms_booking_id, pms_sync_status, created_at, updated_at, checked_out_at
      ) VALUES(?, ?, ?, 'lodge3', 'lodge3-standard', 'l3r1', 'DO-640', ?, 'Amina', '0744111222', ?, 1, ?, ?, ?, 40000, ?, ?, ?, 'SYNCED', '2027-07-01T10:00:00Z', '2027-07-10T10:00:00Z', ?)`
    ).run(
      `wb_${ref}`, ref, `idem_${ref}`, uid, email, ci, co, nights, nights * 40000, status, `web_${ref}`,
      status === 'checked_out' ? '2027-07-10T07:00:00Z' : null
    );
  };

  // Guest A: 3 + 4 = 7 completed stays (plus cancelled & expired that MUST NOT count)
  insertBooking('ILO-DOD-20270701-C1', 'uid_guest_a', 'amina@gmail.com', 3, 'checked_out', '2027-07-01', '2027-07-04');
  insertBooking('ILO-DOD-20270705-C2', 'uid_guest_a', 'amina@gmail.com', 4, 'checked_out', '2027-07-05', '2027-07-09');
  insertBooking('ILO-DOD-20270710-X1', 'uid_guest_a', 'amina@gmail.com', 5, 'cancelled', '2027-07-10', '2027-07-15');
  insertBooking('ILO-DOD-20270711-E1', 'uid_guest_a', 'amina@gmail.com', 5, 'confirmed_unpaid', '2027-07-11', '2027-07-16');

  // Guest B: 6 completed nights + 5 cancelled nights = still NOT a member (6/7)
  insertBooking('ILO-DOD-20270701-B1', 'uid_guest_b', 'b@gmail.com', 6, 'checked_out', '2027-07-01', '2027-07-07');
  insertBooking('ILO-DOD-20270708-B2', 'uid_guest_b', 'b@gmail.com', 5, 'cancelled', '2027-07-08', '2027-07-13');

  // Prune wipes ALL terminal bookings from live `bookings` and relays them
  const pruneRes = await pruneUnusedServerData(db, nowMs);
  assert.ok(pruneRes.prunedBookings >= 6);
  const liveRemain = sqlite.prepare('SELECT COUNT(*) AS cnt FROM bookings').get().cnt;
  assert.equal(liveRemain, 0);

  // Guest A acknowledges & wipes their guest_history_relay
  const tokenA = issueGuestSessionToken({ uid: 'uid_guest_a', email: 'amina@gmail.com', displayName: 'Amina', authProvider: 'firebase', emailVerified: true }, env);
  const ackRes = await worker.fetch(
    new Request('https://ilongostan.com/api/guest/history/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `ilongostan_guest_session=${tokenA}` },
      body: JSON.stringify({ bookingRefs: ['ILO-DOD-20270701-C1', 'ILO-DOD-20270705-C2'] }),
    }),
    env
  );
  assert.equal(ackRes.status, 200);

  // Membership STILL persists via guest_completed_stays and equals exactly 7 (cancelled/expired excluded)!
  const meA = await (await worker.fetch(
    new Request('https://ilongostan.com/api/guest/me', { headers: { Cookie: `ilongostan_guest_session=${tokenA}` } }),
    env
  )).json();
  assert.equal(meA.membership.isMember, true);
  assert.equal(meA.membership.completedStays, 7);
  assert.equal(meA.membership.staysRemaining, 0);

  const tokenB = issueGuestSessionToken({ uid: 'uid_guest_b', email: 'b@gmail.com', displayName: 'B', authProvider: 'firebase', emailVerified: true }, env);
  const meB = await (await worker.fetch(
    new Request('https://ilongostan.com/api/guest/me', { headers: { Cookie: `ilongostan_guest_session=${tokenB}` } }),
    env
  )).json();
  assert.equal(meB.membership.isMember, false);
  assert.equal(meB.membership.completedStays, 6);
  assert.equal(meB.membership.staysRemaining, 1);

  // PRR Gate 4 Query Plan Check: zero full table scan on guest_completed_stays
  const planUid = sqlite.prepare("EXPLAIN QUERY PLAN SELECT booking_ref, nights FROM guest_completed_stays WHERE guest_uid = 'uid_guest_a'").all();
  const planEmail = sqlite.prepare("EXPLAIN QUERY PLAN SELECT booking_ref, nights FROM guest_completed_stays WHERE guest_email_hash = 'abc'").all();
  assert.ok(planUid.some(r => /SEARCH guest_completed_stays USING INDEX idx_gcs_uid/i.test(r.detail)));
  assert.ok(planEmail.some(r => /SEARCH guest_completed_stays USING INDEX idx_gcs_email_hash/i.test(r.detail)));
});

test('Suite C: Mode 1 (Free for All), Mode 2 (Members), Mode 3 (Paid) booking validation & 50% partial rules', async t => {
  const { db } = buildTestDb(t);
  const env = createEnv(db);
  const nowMs = Date.parse('2027-07-10T10:00:00Z');
  const worker = createWebsiteWorker({
    rawFetch: makeMockPmsFetch(),
    nowFn: () => nowMs,
    verifyPaymentProof: async ({ paymentProof }) => {
      if (paymentProof && paymentProof.mockToken === 'VALID_PAID_RECEIPT') {
        return { verified: true, amountTzs: paymentProof.amountTzs, method: 'MPESA', reference: 'MPESA-OK-1' };
      }
      return null;
    },
  });

  const adminToken = await loginComMaster(worker, env);
  const setMode = async mode => {
    const r = await worker.fetch(
      new Request('https://ilongostan.com/api/admin/settings/booking-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ mode }),
      }),
      env
    );
    assert.equal(r.status, 200);
  };

  // Seed Member (1 single 7-night completed stay = 7 completed stays!)
  await recordCompletedStay(db, {
    booking_ref: 'ILO-DOD-20270601-7D',
    guest_uid: 'uid_member7',
    guest_email: 'member7@gmail.com',
    hotel_id: 'lodge3',
    nights: 7,
    check_in_date: '2027-06-01',
    check_out_date: '2027-06-08',
  });
  const memberCookie = `ilongostan_guest_session=${issueGuestSessionToken({ uid: 'uid_member7', email: 'member7@gmail.com', displayName: 'Member Seven', authProvider: 'firebase', emailVerified: true }, env)}`;
  const nonMemberCookie = `ilongostan_guest_session=${issueGuestSessionToken({ uid: 'uid_newbie', email: 'newbie@gmail.com', displayName: 'Newbie Guest', authProvider: 'firebase', emailVerified: true }, env)}`;

  const book = (payload, cookie = '') =>
    worker.fetch(
      new Request('https://ilongostan.com/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify({
          hotelSlug: 'dodoma',
          roomId: 'l3r1',
          checkInDate: '2027-07-15',
          checkOutDate: '2027-07-19', // 4 nights * 40,000 = 160,000
          guestName: 'Test Guest',
          guestPhone: '+255744123456',
          ...payload,
        }),
      }),
      env
    );

  // --- MODE 1: FREE FOR ALL ---
  // Unpaid succeeds immediately
  const m1Unpaid = await book({ paymentOption: 'unpaid' });
  assert.equal(m1Unpaid.status, 201);
  assert.equal((await m1Unpaid.json()).booking.bookingMode, 'free_for_all');

  // Partial without noRefundAcknowledged returns 400 NO_REFUND_ACK_REQUIRED
  const m1PartialNoAck = await book({ paymentOption: 'partial', paymentAmountTzs: 80000 });
  assert.equal(m1PartialNoAck.status, 400);
  assert.equal((await m1PartialNoAck.json()).code, 'NO_REFUND_ACK_REQUIRED');

  // Partial WITH ack but no payment proof returns 402 PAYMENT_REQUIRED with exact 50% (80,000 for 2 of 4 days)
  const m1Partial402 = await book({ paymentOption: 'partial', paymentAmountTzs: 80000, noRefundAcknowledged: true });
  assert.equal(m1Partial402.status, 402);
  const m1Partial402Json = await m1Partial402.json();
  assert.equal(m1Partial402Json.code, 'PAYMENT_REQUIRED');
  assert.equal(m1Partial402Json.requiredAmountTzs, 80000);
  assert.equal(m1Partial402Json.partialDaysEquivalent, 2);
  assert.equal(m1Partial402Json.refundAmountTzs, 0);

  // --- MODE 2: MEMBERS ---
  await setMode('members');

  // Non-member unpaid -> 403 MEMBERS_ONLY_UNPAID
  const m2NonMemUnpaid = await book({ paymentOption: 'unpaid' }, nonMemberCookie);
  assert.equal(m2NonMemUnpaid.status, 403);
  assert.equal((await m2NonMemUnpaid.json()).code, 'MEMBERS_ONLY_UNPAID');

  // Non-member partial -> 403 FULL_PAYMENT_REQUIRED_NON_MEMBER
  const m2NonMemPartial = await book({ paymentOption: 'partial', paymentAmountTzs: 80000, noRefundAcknowledged: true }, nonMemberCookie);
  assert.equal(m2NonMemPartial.status, 403);
  assert.equal((await m2NonMemPartial.json()).code, 'FULL_PAYMENT_REQUIRED_NON_MEMBER');

  // Non-member full with verified payment -> 201 deposit_paid / paid
  const m2NonMemFull = await book(
    { paymentOption: 'full', noRefundAcknowledged: true, paymentProof: { mockToken: 'VALID_PAID_RECEIPT', amountTzs: 160000 } },
    nonMemberCookie
  );
  assert.equal(m2NonMemFull.status, 201);
  const m2NonMemFullJson = await m2NonMemFull.json();
  assert.equal(m2NonMemFullJson.booking.paymentState, 'paid');
  assert.equal(m2NonMemFullJson.booking.depositAmountTzs, 160000);

  // Verified Member (7 completed stays) unpaid -> 201 confirmed_unpaid!
  const m2MemUnpaid = await book({ paymentOption: 'unpaid' }, memberCookie);
  assert.equal(m2MemUnpaid.status, 201);
  assert.equal((await m2MemUnpaid.json()).booking.paymentState, 'unpaid');

  // --- MODE 3: PAID ---
  await setMode('paid');

  // EVEN a Member is blocked from unpaid in Paid mode -> 403 PAID_MODE_NO_UNPAID
  const m3MemUnpaid = await book({ paymentOption: 'unpaid' }, memberCookie);
  assert.equal(m3MemUnpaid.status, 403);
  assert.equal((await m3MemUnpaid.json()).code, 'PAID_MODE_NO_UNPAID');

  // 1-night stay CANNOT pay partial -> 400 PARTIAL_REQUIRES_MULTI_DAY
  const m3OneNightPartial = await book({
    checkInDate: '2027-07-15',
    checkOutDate: '2027-07-16',
    paymentOption: 'partial',
    noRefundAcknowledged: true,
  });
  assert.equal(m3OneNightPartial.status, 400);
  assert.equal((await m3OneNightPartial.json()).code, 'PARTIAL_REQUIRES_MULTI_DAY');

  // 4-night stay rejects custom non-50% partial (e.g. 50,000 instead of 80,000) -> 400 INVALID_PARTIAL_AMOUNT
  const m3BadPartial = await book({
    paymentOption: 'partial',
    paymentAmountTzs: 50000,
    noRefundAcknowledged: true,
  });
  assert.equal(m3BadPartial.status, 400);
  assert.equal((await m3BadPartial.json()).code, 'INVALID_PARTIAL_AMOUNT');

  // 2-night stay allows exact 50% partial (1 night = 40,000 of 80,000)
  const m3TwoNightPartial = await book({
    checkInDate: '2027-07-20',
    checkOutDate: '2027-07-22',
    paymentOption: 'partial',
    paymentAmountTzs: 40000,
    noRefundAcknowledged: true,
    paymentProof: { mockToken: 'VALID_PAID_RECEIPT', amountTzs: 40000 },
  });
  assert.equal(m3TwoNightPartial.status, 201);
  const m3TwoJson = await m3TwoNightPartial.json();
  assert.equal(m3TwoJson.booking.paymentState, 'partial');
  assert.equal(m3TwoJson.booking.depositAmountTzs, 40000);
  assert.equal(m3TwoJson.booking.bookingMode, 'paid');
});

test('Suite D: Real cross-repo WEBSITE <-> HOTEL PMS live modification (upgrade & downgrade) and zero-refund paid cancellation', { skip: !HAS_HOTEL_REPO }, async t => {
  const { createLodgeRealtime } = require(path.join(HOTEL_WORKER_DIR, 'lodgeRealtime.cjs'));
  const { route } = require(path.join(HOTEL_WORKER_DIR, 'routing.cjs'));

  const pmsSqlite = new DatabaseSync(':memory:');
  t.after(() => pmsSqlite.close());
  const pmsSql = {
    exec(query, ...params) {
      const trimmed = String(query || '').trim();
      const parts = trimmed.split(';').map(s => s.trim()).filter(Boolean);
      if (parts.length > 1 && params.length === 0) {
        pmsSqlite.exec(trimmed);
        return [];
      }
      const stmt = pmsSqlite.prepare(trimmed);
      const bound = params.map(v => (v === undefined ? null : v));
      if (/^(SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        return stmt.all(...bound);
      }
      stmt.run(...bound);
      return [];
    },
  };
  const pmsKv = new Map();
  const pmsStorage = {
    sql: pmsSql,
    transactionSync(fn) {
      pmsSqlite.exec('BEGIN IMMEDIATE');
      try { const r = fn(); pmsSqlite.exec('COMMIT'); return r; } catch (e) { pmsSqlite.exec('ROLLBACK'); throw e; }
    },
    async get(k) { return pmsKv.get(k); },
    async put(k, v) { pmsKv.set(k, v); },
    async setAlarm() {},
    async getAlarm() { return null; },
  };

  const bridgeSecret = 'cross-repo-live-amend-secret-9876543210';
  const nowMs = Date.now();
  const eatDay = new Date(nowMs + 3 * 3600_000).toISOString().slice(0, 10);
  const plusDays = n => new Date(Date.parse(`${eatDay}T12:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
  const ci1 = plusDays(5);
  const co1 = plusDays(7);
  const ci2 = plusDays(10);
  const co2 = plusDays(12);
  const pmsEnv = { WEBSITE_BRIDGE_SECRET: bridgeSecret };
  const realtime = createLodgeRealtime({
    ctx: { storage: pmsStorage, waitUntil: p => Promise.resolve(p).catch(() => {}), getWebSockets: () => [] },
    env: pmsEnv,
    settings: { projectId: 'test-proj' },
    now: () => Date.now(),
    rawFetch: async () => Response.json({ ok: true }),
    initialState: {
      currentBusinessDay: eatDay,
      rooms: [
        { id: 'l3r1', name: 'DO-640', price: 40000, floor: 'Ground Floor' },
        { id: 'l3r2', name: 'DO-J9', price: 50000, floor: 'Ground Floor' },
        { id: 'l3r17', name: 'DO-740', price: 70000, floor: 'Second Floor' },
      ],
      bookings: [],
      roomSales: [],
      guestFolios: [],
      outOfOrderTickets: [],
      deletionApprovalRequests: [],
      settings: { enforceDeviceWhitelist: false },
      syncMeta: { epoch: 6, revision: 1, coveredSequence: 1 },
    },
  });
  await realtime.ensureHydrated('lodge3');

  const { db } = buildTestDb(t);
  const env = createEnv(db, { WEBSITE_BRIDGE_SECRET: bridgeSecret });

  // Direct wire: WEBSITE worker calls REAL HOTEL PMS gateway routing + LodgeRealtime DO!
  const crossRepoFetch = async (url, init = {}) => {
    const req = new Request(String(url), {
      method: init.method || 'GET',
      headers: init.headers,
      body: init.body,
    });
    const selected = route(req);
    if (!selected) return new Response('Not found', { status: 404 });
    return realtime.handleDirectHttp(req, selected);
  };

  const worker = createWebsiteWorker({
    rawFetch: crossRepoFetch,
    nowFn: () => nowMs,
    verifyPaymentProof: async ({ paymentProof }) => {
      if (paymentProof?.token === 'PAID_OK') {
        return { verified: true, amountTzs: paymentProof.amountTzs, method: 'MPESA', reference: 'MP-CROSS-1' };
      }
      return null;
    },
  });

  // 1. Create UNPAID booking (DO-J9 @ 50,000 x 2 = 100,000)
  const createUnpaid = await worker.fetch(
    new Request('https://ilongostan.com/api/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hotelSlug: 'dodoma',
        roomId: 'l3r2',
        checkInDate: ci1,
        checkOutDate: co1,
        guestName: 'Juma Ally',
        guestPhone: '+255744555666',
      }),
    }),
    env
  );
  assert.equal(createUnpaid.status, 201);
  const unpaidRef = (await createUnpaid.json()).booking.bookingRef;

  // 2. Live in-place UPGRADE on unpaid booking (DO-J9 50k -> DO-740 70k) — MUST return 200 (NEVER 501 PMS_AMEND_BRIDGE_PENDING!)
  const upgradeRes = await worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${encodeURIComponent(unpaidRef)}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact: '+255744555666',
        roomId: 'l3r17',
        checkInDate: ci1,
        checkOutDate: co1,
      }),
    }),
    env
  );
  assert.equal(upgradeRes.status, 200);
  const upgradeJson = await upgradeRes.json();
  assert.equal(upgradeJson.amended, true);
  assert.equal(upgradeJson.booking.revision, 2);
  assert.equal(upgradeJson.booking.roomId, 'l3r17');
  assert.equal(upgradeJson.booking.totalTzs, 140000);

  // 3. Live in-place DOWNGRADE on unpaid booking (DO-740 70k -> DO-640 40k) — MUST succeed 200!
  const downgradeRes = await worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${encodeURIComponent(unpaidRef)}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact: '+255744555666',
        roomId: 'l3r1',
        checkInDate: ci1,
        checkOutDate: co1,
      }),
    }),
    env
  );
  assert.equal(downgradeRes.status, 200);
  const downgradeJson = await downgradeRes.json();
  assert.equal(downgradeJson.booking.revision, 3);
  assert.equal(downgradeJson.booking.roomId, 'l3r1');
  assert.equal(downgradeJson.booking.totalTzs, 80000);

  // 4. Create PAID (50% partial) booking (DO-J9 50k x 2 = 100k, paid 50k)
  const createPaid = await worker.fetch(
    new Request('https://ilongostan.com/api/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hotelSlug: 'dodoma',
        roomId: 'l3r2',
        checkInDate: ci2,
        checkOutDate: co2,
        guestName: 'Neema Musa',
        guestPhone: '+255755111222',
        paymentOption: 'partial',
        paymentAmountTzs: 50000,
        noRefundAcknowledged: true,
        paymentProof: { token: 'PAID_OK', amountTzs: 50000 },
      }),
    }),
    env
  );
  assert.equal(createPaid.status, 201);
  const paidRef = (await createPaid.json()).booking.bookingRef;

  // 5. Paid DOWNGRADE blocked (403 PAID_UPGRADE_ONLY, refundAmountTzs: 0)
  const paidDown = await worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${encodeURIComponent(paidRef)}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact: '+255755111222', roomId: 'l3r1', checkInDate: ci2, checkOutDate: co2 }),
    }),
    env
  );
  assert.equal(paidDown.status, 403);
  const paidDownJson = await paidDown.json();
  assert.equal(paidDownJson.code, 'PAID_UPGRADE_ONLY');
  assert.equal(paidDownJson.refundAmountTzs, 0);

  // 6. Paid UPGRADE succeeds live & preserves TZS 50,000 deposit!
  const paidUp = await worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${encodeURIComponent(paidRef)}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact: '+255755111222', roomId: 'l3r17', checkInDate: ci2, checkOutDate: co2 }),
    }),
    env
  );
  assert.equal(paidUp.status, 200);
  const paidUpJson = await paidUp.json();
  assert.equal(paidUpJson.booking.roomId, 'l3r17');
  assert.equal(paidUpJson.booking.depositAmountTzs, 50000);
  assert.equal(paidUpJson.refundAmountTzs, 0);

  // 7. Paid CANCELLATION without acknowledgeNoRefund -> 409 NO_REFUND_ACK_REQUIRED
  const cancelNoAck = await worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${encodeURIComponent(paidRef)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact: '+255755111222', reason: 'Emergency' }),
    }),
    env
  );
  assert.equal(cancelNoAck.status, 409);
  assert.equal((await cancelNoAck.json()).code, 'NO_REFUND_ACK_REQUIRED');

  // 8. Paid CANCELLATION WITH acknowledgeNoRefund: true -> 200 OK, zero refund, room freed in PMS!
  const cancelWithAck = await worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${encodeURIComponent(paidRef)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact: '+255755111222', reason: 'Plans changed', acknowledgeNoRefund: true }),
    }),
    env
  );
  assert.equal(cancelWithAck.status, 200);
  const cancelWithAckJson = await cancelWithAck.json();
  assert.equal(cancelWithAckJson.cancelled, true);
  assert.equal(cancelWithAckJson.noRefundApplied, true);
  assert.equal(cancelWithAckJson.refundAmountTzs, 0);
});

test('Suite E: Frontend UI & COM Control Panel markup/wiring checks', () => {
  const engineJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/booking-engine.js'), 'utf8');
  const portalJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/guest-portal.js'), 'utf8');
  const comHtml = fs.readFileSync(path.join(ROOT, 'com/ui/index.html'), 'utf8');
  const comJs = fs.readFileSync(path.join(ROOT, 'com/ui/com.js'), 'utf8');

  assert.match(engineJs, /CONCISE_PREPAYMENT_NOTICE/);
  assert.match(engineJs, /id="iloNoRefundAck"/);
  assert.match(engineJs, /data-pay-option="partial"/);
  assert.match(engineJs, /res\.status === 402 && data\?\.code === 'PAYMENT_REQUIRED'/);

  assert.match(portalJs, /ILONGOSTAN LOYALTY MEMBERSHIP/);
  assert.match(portalJs, /function openPaidCancelModal\(/);
  assert.match(portalJs, /acknowledgeNoRefund:\s*true/);
  assert.match(portalJs, /Strict Zero Online Refund Policy/);

  assert.match(comHtml, /id="comModeTopPill"/);
  assert.match(comHtml, /Modes &amp; Safety/);
  assert.match(comJs, /\/api\/admin\/settings\/booking-mode/);
  assert.match(comJs, /Mode 1: Free for All/);
  assert.match(comJs, /Mode 2: Members/);
  assert.match(comJs, /Mode 3: Paid/);
});
