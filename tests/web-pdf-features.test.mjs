import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker, pruneUnusedServerData } from '../src/worker.js';
import { signBridgeHeaders, verifyBridgeHeaders } from '../src/lib/pmsBridge.js';
import { todayEatIso, addDaysIso } from '../src/lib/availability.js';
import {
  issueGuestSessionToken,
  buildGuestCookieHeader,
} from '../src/lib/guestAuth.js';
import {
  buildMasterInvoiceFilename,
  normalizeMasterFolioData,
  generateMasterStayInvoicePdf,
} from '../src/lib/masterFolioPdf.js';
import {
  buildGuestCheckoutThankYouText,
  buildGuestCheckoutThankYouHtml,
  sendGuestCheckoutThankYouEmail,
} from '../src/lib/emailService.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOTEL_WORKER_DIR = path.resolve(ROOT, '..', 'HOTEL', 'server', 'free-worker');
const HAS_HOTEL_BRIDGE = fs.existsSync(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs'));
const require = createRequire(import.meta.url);

const hashGuestEmail = email => {
  const norm = String(email || '').trim().toLowerCase();
  if (!norm || !norm.includes('@')) return '';
  return crypto.createHash('sha256').update(`ilongostan-guest:${norm}`, 'utf8').digest('hex');
};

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
        const rows = stmt.all(...cleanArgs).map(r => ({ ...r }));
        return { success: true, results: rows, meta: { changes: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...cleanArgs);
        return {
          success: true,
          meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
        };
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
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
  };
}

function makeTestEnv(t, { fetchImpl } = {}) {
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
    BREVO_API_KEY: 'xkeysib-test-key',
    CANONICAL_DOMAIN: 'ilongostan.com',
    SITE_ORIGIN: 'https://ilongostan.com',
  };

  const worker = createWebsiteWorker({
    rawFetch: fetchImpl || (async () => new Response('{}', { status: 200 })),
    nowFn: () => Date.now(),
  });
  const ctx = { waitUntil(p) { return p; } };
  return { sqlite, db, env, worker, ctx };
}

test('web.pdf #3: Master Stay Invoice PDF builds multi-page vector PDF from HOTEL folio schema with Room+Kitchen totals, EAT timestamps & escaping', () => {
  const kitchenCharges = Array.from({ length: 28 }, (_, i) => ({
    id: `chg-k-${i + 1}`,
    businessDay: '2026-12-04',
    department: 'kitchen',
    description: `Signature Platter #${i + 1} (Spiced \\ Grill)`,
    amount: 15000 + i * 500,
    status: 'PAID',
    settledPaymentMethod: i % 2 === 0 ? 'CASH' : 'MPESA',
  }));
  const expectedKitchen = kitchenCharges.reduce((s, c) => s + c.amount, 0);

  const folio = {
    bookingRef: 'ILO-DOD-MULTI1',
    stayId: 'stay_dod_multi1',
    invoiceNumber: 'INV-DOD-2026-0099',
    status: 'checked_out',
    totalNights: 2,
    checkInDate: '2026-12-03',
    expectedCheckOutDate: '2026-12-05',
    createdAt: '2026-12-03T11:15:00Z', // 14:15 EAT
    checkoutTimestamp: '2026-12-05T07:20:00Z', // 10:20 EAT
    depositCredited: 0,
    charges: [
      {
        id: 'chg-r1',
        businessDay: '2026-12-03',
        department: 'room',
        description: 'Room DO-740 (Deluxe) - Night 1',
        amount: 65000,
        status: 'PAID',
        settledPaymentMethod: 'MPESA',
      },
      {
        id: 'chg-r2',
        businessDay: '2026-12-04',
        department: 'room',
        description: 'Room DO-740 (Deluxe) - Night 2',
        amount: 65000,
        status: 'PAID',
        settledPaymentMethod: 'MPESA',
      },
      ...kitchenCharges,
    ],
    payments: [
      {
        id: 'pay_1',
        businessDay: '2026-12-03',
        amount: 130000,
        paymentMethod: 'M-Pesa',
        receiptNumber: 'MP-1001',
        mobileCarrier: 'Vodacom M-Pesa',
        mobilePhone: '0744306626',
      },
      {
        id: 'pay_2',
        businessDay: '2026-12-05',
        amount: expectedKitchen,
        paymentMethod: 'Cash',
        receiptNumber: 'CS-2002',
      },
    ],
  };

  const booking = {
    bookingRef: 'ILO-DOD-MULTI1',
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomName: 'DO-740',
    guestName: 'Amina (VIP) \\ Test',
    guestPhone: '0744306626',
    guestEmail: 'amina@gmail.com',
    checkInDate: '2026-12-03',
    checkOutDate: '2026-12-05',
    nights: 2,
    pricePerNightTzs: 65000,
    totalTzs: 130000,
    status: 'checked_out',
  };

  const fname = buildMasterInvoiceFilename(booking, folio);
  assert.equal(fname, 'Ilongostan-Master-Invoice-ILO-DOD-MULTI1.pdf');

  const norm = normalizeMasterFolioData(booking, folio);
  assert.equal(norm.invoiceNumber, 'FOLIO-INV-DOD-2026-0099');
  assert.equal(norm.totals.roomChargesTotal, 130000);
  assert.equal(norm.totals.kitchenChargesTotal, expectedKitchen);
  assert.equal(norm.totals.totalCharges, 130000 + expectedKitchen);
  assert.equal(norm.totals.totalPaid, 130000 + expectedKitchen);
  assert.equal(norm.totals.balanceDue, 0);
  assert.match(norm.checkInDisplay, /14:15 EAT/);
  assert.match(norm.checkOutDisplay, /10:20 EAT/);
  assert.match(norm.payerText, /Vodacom M-Pesa/);

  const pdf = generateMasterStayInvoicePdf(booking, folio);
  assert.ok(pdf.pageCount >= 2, `Expected >=2 pages for 30 folio charges, got ${pdf.pageCount}`);
  const raw = Buffer.from(pdf.bytes).toString('latin1');
  assert.ok(raw.startsWith('%PDF-1.4'));
  assert.ok(raw.includes('%%EOF'));
  assert.match(raw, /ILONGOSTAN LODGE DODOMA/);
  assert.match(raw, /MASTER STAY INVOICE/);
  assert.match(raw, /SUMMARY BY DEPARTMENT/);
  assert.match(raw, /STAY CHARGES/);
  assert.match(raw, /PAYMENTS/);
  assert.match(raw, /Yes \\\(Checked Out\\\)/);
  assert.match(raw, /PENDING:\s+Room:/);
  assert.doesNotMatch(raw, /SECTION PENDING BREAKDOWN|No Kitchen Pending|Room Cleared \/ Vacated|Pre-Paid Advance Deposit|MASTER GUEST STAY FOLIO INVOICE/);
  assert.match(raw, /Amina \\\(VIP\\\) \\\\ Test/);

  if (HAS_HOTEL_BRIDGE) {
    const bridge = require(path.join(HOTEL_WORKER_DIR, 'websiteBridge.cjs'));
    const hotelPayload = bridge.buildWebsiteBookingFolioPayload('lodge3', 'ILO-DOD-PARITY1', {
      bookings: [{
        id: 'web_ILO-DOD-PARITY1',
        websiteBookingRef: 'ILO-DOD-PARITY1',
        source: 'WEBSITE',
        roomId: 'r_do_740',
        roomName: 'DO-740',
        customerName: 'Parity Guest',
        customerPhone: '0744306626',
        checkInDate: '2026-12-03',
        checkOutDate: '2026-12-05',
        stayId: 'stay_parity_1',
        bookingStatus: 'checked_out',
        checkedInAt: '2026-12-03T11:30:00Z',
        checkedOutAt: '2026-12-05T07:00:00Z',
      }],
      guestFolios: [{
        id: 'folio_parity_1',
        stayId: 'stay_parity_1',
        bookingId: 'web_ILO-DOD-PARITY1',
        roomId: 'r_do_740',
        roomName: 'DO-740',
        customerName: 'Parity Guest',
        customerPhone: '0744306626',
        checkInDate: '2026-12-03',
        expectedCheckOutDate: '2026-12-05',
        createdAt: '2026-12-03T11:30:00Z',
        checkoutTimestamp: '2026-12-05T07:00:00Z',
        status: 'checked_out',
        totalNights: 2,
        depositCredited: 0,
        charges: [
          { id: 'c1', businessDay: '2026-12-03', department: 'room', description: 'Room Night 1', amount: 65000, status: 'PAID' },
          { id: 'c2', businessDay: '2026-12-04', department: 'room', description: 'Room Night 2', amount: 65000, status: 'PAID' },
          { id: 'c3', businessDay: '2026-12-04', department: 'kitchen', kitchenSaleId: 'ks_1', description: 'Ugali & Nyama Choma', amount: 22000, status: 'PAID' },
        ],
        payments: [
          { id: 'p1', businessDay: '2026-12-05', amount: 152000, paymentMethod: 'MOBILE', receiptNumber: 'MP-99', mobilePushDetails: { carrier: 'M-Pesa', phone: '0744306626' } },
        ],
      }],
      roomSales: [],
      outOfOrderTickets: [],
      settings: { merchantName: 'ILONGOSTAN LODGE DODOMA' },
    });
    assert.ok(hotelPayload?.folio);
    const parityNorm = normalizeMasterFolioData({ bookingRef: 'ILO-DOD-PARITY1', hotelSlug: 'dodoma', status: 'checked_out' }, hotelPayload.folio);
    assert.equal(parityNorm.totals.roomChargesTotal, 130000);
    assert.equal(parityNorm.totals.kitchenChargesTotal, 22000);
    assert.equal(parityNorm.totals.totalPaid, 152000);
    assert.equal(parityNorm.totals.balanceDue, 0);
  }
});

test('web.pdf #3: Branch-tailored checkout thank-you email differs per branch and sends strictly once via atomic D1 lock', async t => {
  const sentPayloads = [];
  const { sqlite, db, env } = makeTestEnv(t, {
    fetchImpl: async (url, init) => {
      if (String(url).includes('brevo.com')) {
        sentPayloads.push(JSON.parse(init.body));
        return Response.json({ messageId: '<msg-checkout-1>' }, { status: 201 });
      }
      return new Response('{}', { status: 200 });
    },
  });

  const sampleFolio = {
    totalNights: 2,
    status: 'checked_out',
    charges: [
      { id: 'r1', businessDay: '2026-12-01', department: 'room', description: 'Night 1', amount: 80000, status: 'PAID' },
      { id: 'r2', businessDay: '2026-12-02', department: 'room', description: 'Night 2', amount: 80000, status: 'PAID' },
      { id: 'k1', businessDay: '2026-12-02', department: 'kitchen', description: 'Dinner', amount: 24000, status: 'PAID' },
    ],
    payments: [{ id: 'p1', businessDay: '2026-12-02', amount: 184000, paymentMethod: 'CASH', receiptNumber: 'CS-1' }],
  };

  const branches = [
    { slug: 'dodoma', ref: 'ILO-DOD-TY1', expectedPhrase: /Dodoma|capital|Area C/i },
    { slug: 'mbeya', ref: 'ILO-MBY-TY1', expectedPhrase: /Mbeya|highland/i },
    { slug: 'dar', ref: 'ILO-DAR-TY1', expectedPhrase: /Dar es Salaam|Airport Road|coastal|gateway/i },
  ];

  const branchTexts = {};
  for (const br of branches) {
    const b = {
      bookingRef: br.ref,
      hotelSlug: br.slug,
      roomName: 'SUITE-1',
      guestName: 'Neema Guest',
      guestEmail: 'neema@gmail.com',
      checkInDate: '2026-12-01',
      checkOutDate: '2026-12-03',
      nights: 2,
      pricePerNightTzs: 80000,
      totalTzs: 160000,
      status: 'checked_out',
    };
    const txt = buildGuestCheckoutThankYouText(b, sampleFolio);
    const html = buildGuestCheckoutThankYouHtml(b, sampleFolio);
    branchTexts[br.slug] = txt;
    assert.match(txt, br.expectedPhrase);
    assert.match(html, br.expectedPhrase);
    assert.match(txt, /Master Stay Invoice/i);
    assert.match(txt, /Your Master Stay Invoice is attached as a PDF\./);
    assert.match(html, /Your <strong>Master Stay Invoice<\/strong> is attached as a PDF\./);
    assert.match(txt, /Room Charges\s*:[\s\S]*Kitchen & Bar:/);
    assert.match(html, /Room Charges[\s\S]*Kitchen &amp; Bar/);
    assert.match(html, /TZS\s*184,000/);
    const bloatedRe = /genuine privilege|flagship capital branch|handcrafted rooms|serene courtyard|Master Stay Invoice Attached|Your official itemized|We Value Your Stay Feedback|General Manager personally reviews|Our Sister Branches Across Tanzania/i;
    assert.doesNotMatch(txt, bloatedRe);
    assert.doesNotMatch(html, bloatedRe);
    const wordCount = txt.trim().split(/\s+/).length;
    assert.ok(wordCount < 180, `Expected concise checkout email (<180 words) for ${br.slug}, got ${wordCount}`);
  }
  assert.notEqual(branchTexts.dodoma, branchTexts.mbeya);
  assert.notEqual(branchTexts.dodoma, branchTexts.dar);
  assert.notEqual(branchTexts.mbeya, branchTexts.dar);

  const roomOnlyFolio = {
    totalNights: 2,
    status: 'checked_out',
    charges: [
      { id: 'r1', businessDay: '2026-12-01', department: 'room', description: 'Night 1', amount: 80000, status: 'PAID' },
      { id: 'r2', businessDay: '2026-12-02', department: 'room', description: 'Night 2', amount: 80000, status: 'PAID' },
    ],
    payments: [{ id: 'p1', businessDay: '2026-12-02', amount: 160000, paymentMethod: 'CASH', receiptNumber: 'CS-2' }],
  };
  const roomOnlyBooking = {
    bookingRef: 'ILO-DOD-ROOMONLY',
    hotelSlug: 'dodoma',
    roomName: 'SUITE-2',
    guestName: 'Neema Guest',
    guestEmail: 'neema@gmail.com',
    checkInDate: '2026-12-01',
    checkOutDate: '2026-12-03',
    nights: 2,
    pricePerNightTzs: 80000,
    totalTzs: 160000,
    status: 'checked_out',
  };
  const roomOnlyTxt = buildGuestCheckoutThankYouText(roomOnlyBooking, roomOnlyFolio);
  const roomOnlyHtml = buildGuestCheckoutThankYouHtml(roomOnlyBooking, roomOnlyFolio);
  assert.doesNotMatch(roomOnlyTxt, /Room Charges|Kitchen & Bar/);
  assert.doesNotMatch(roomOnlyHtml, /Room Charges|Kitchen &amp; Bar/);

  const captureFetch = async (url, init) => {
    if (String(url).includes('brevo.com')) {
      sentPayloads.push(JSON.parse(init.body));
      return Response.json({ messageId: '<msg-checkout-dedupe>' }, { status: 201 });
    }
    return new Response('{}', { status: 200 });
  };

  const bDod = {
    bookingRef: 'ILO-DOD-ONCE1',
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomName: 'DO-640',
    guestName: 'Neema Guest',
    guestEmail: 'neema@gmail.com',
    checkInDate: '2026-12-01',
    checkOutDate: '2026-12-03',
    nights: 2,
    pricePerNightTzs: 60000,
    totalTzs: 120000,
    status: 'checked_out',
  };

  const onceFolio = {
    bookingRef: 'ILO-DOD-ONCE1',
    status: 'checked_out',
    charges: [
      { id: 'r1', businessDay: '2026-12-01', department: 'room', description: 'Night 1', amount: 60000, status: 'PAID' },
      { id: 'r2', businessDay: '2026-12-02', department: 'room', description: 'Night 2', amount: 60000, status: 'PAID' },
      { id: 'k1', businessDay: '2026-12-02', department: 'kitchen', description: 'Chai Masala', amount: 18000, status: 'PAID' },
    ],
    payments: [{ id: 'p1', businessDay: '2026-12-02', amount: 138000, paymentMethod: 'MPESA', receiptNumber: 'MP-5' }],
  };

  const firstRes = await sendGuestCheckoutThankYouEmail(env, db, bDod, null, {
    folio: onceFolio,
    rawFetch: captureFetch,
  });
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.filename, 'Ilongostan-Master-Invoice-ILO-DOD-ONCE1.pdf');
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].attachment[0].name, 'Ilongostan-Master-Invoice-ILO-DOD-ONCE1.pdf');

  const secondRes = await sendGuestCheckoutThankYouEmail(env, db, bDod, null, {
    folio: onceFolio,
    rawFetch: captureFetch,
  });
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.alreadySent, true);
  assert.equal(secondRes.status, 'already_sent');
  assert.equal(sentPayloads.length, 1);

  const lockRow = sqlite.prepare('SELECT status, provider FROM booking_checkout_emails WHERE booking_ref = ?').get('ILO-DOD-ONCE1');
  assert.equal(lockRow.status, 'sent');
  assert.equal(lockRow.provider, 'brevo');
});

test('web.pdf #3: Checkout webhook pulls HMAC folio, stores folio_json, emails Master Invoice once, retries transient outage, and serves invoice PDF even post-prune', async t => {
  let folioCalls = 0;
  let brevoCalls = 0;
  let failFolioOnce = true;

  const customFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/folio')) {
      folioCalls++;
      const verified = await verifyBridgeHeaders(new Request(u, { method: init.method || 'GET', headers: init.headers }), '', { WEBSITE_BRIDGE_SECRET: 'test-bridge-secret-32-bytes-long-abc123' });
      assert.equal(verified.ok, true, 'PMS bridge folio request must carry valid HMAC headers');
      if (failFolioOnce) {
        failFolioOnce = false;
        return Response.json({ ok: false, error: 'Transient PMS timeout' }, { status: 503 });
      }
      return Response.json({
        ok: true,
        folio: {
          bookingRef: 'ILO-DAR-CHK1',
          stayId: 'stay_dar_1',
          status: 'checked_out',
          totalNights: 2,
          checkInDate: '2026-12-02',
          expectedCheckOutDate: '2026-12-04',
          createdAt: '2026-12-02T11:00:00Z',
          checkoutTimestamp: '2026-12-04T07:30:00Z',
          depositCredited: 0,
          charges: [
            { id: 'c1', businessDay: '2026-12-02', department: 'room', description: 'Room DR-201 - Night 1', amount: 110000, status: 'PAID' },
            { id: 'c2', businessDay: '2026-12-03', department: 'room', description: 'Room DR-201 - Night 2', amount: 110000, status: 'PAID' },
            { id: 'k9', businessDay: '2026-12-03', department: 'kitchen', description: 'Grilled Red Snapper', amount: 35000, status: 'PAID' },
          ],
          payments: [
            { id: 'pay1', businessDay: '2026-12-04', amount: 255000, paymentMethod: 'CARD', receiptNumber: 'CD-91' },
          ],
        },
        lodgeSettings: { email: 'ilongostanhotels@gmail.com' },
      });
    }
    if (u.includes('brevo.com')) {
      brevoCalls++;
      return Response.json({ messageId: `<msg-${brevoCalls}>` }, { status: 201 });
    }
    return new Response('{}', { status: 200 });
  };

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
    BREVO_API_KEY: 'xkeysib-test-key',
    CANONICAL_DOMAIN: 'ilongostan.com',
    SITE_ORIGIN: 'https://ilongostan.com',
  };
  const pendingBg = [];
  const worker = createWebsiteWorker({ rawFetch: customFetch, nowFn: () => Date.now() });
  const ctx = { waitUntil(p) { pendingBg.push(Promise.resolve(p).catch(() => {})); } };

  const eatNow = todayEatIso();
  const chkIn = addDaysIso(eatNow, -1);
  const chkOut = addDaysIso(eatNow, 1);
  const darHotel = sqlite.prepare("SELECT id FROM hotels WHERE slug = 'dar'").get();
  const darRoom = sqlite.prepare('SELECT id, room_type_id FROM rooms WHERE hotel_id = ? LIMIT 1').get(darHotel.id);
  sqlite.prepare(`
    INSERT INTO bookings (
      id, booking_ref, idempotency_key, pms_booking_id, hotel_id, room_type_id, room_id, room_name,
      guest_name, guest_phone, guest_email, guest_uid,
      check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs,
      status, payment_state, pms_sync_status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'bk_dar_chk1', 'ILO-DAR-CHK1', 'idem_ILO-DAR-CHK1', 'web_ILO-DAR-CHK1', darHotel.id, darRoom.room_type_id, darRoom.id, 'DR-201',
    'Salim Coast', '0712000111', 'salim@gmail.com', 'uid_salim',
    chkIn, chkOut, 2, 110000, 220000,
    'confirmed_paid', 'paid', 'LOCKED', new Date(Date.now() - 86400_000).toISOString(), new Date(Date.now() - 86400_000).toISOString()
  );

  let webhookSeq = 1;
  const sendWebhook = async statuses => {
    const payload = JSON.stringify({
      lodgeId: darHotel.id,
      snapshot: {
        lodgeId: darHotel.id,
        currentBusinessDay: eatNow,
        epoch: 10,
        seq: webhookSeq++,
        serverTimestamp: new Date().toISOString(),
        rooms: [{ id: darRoom.id, name: 'DR-201', price: 110000, floor: '2nd', isOoo: false }],
        occupiedRanges: [],
        websiteBookingStatuses: statuses,
      },
    });
    const sigHeaders = await signBridgeHeaders({
      method: 'POST',
      pathname: '/webhooks/pms-sync',
      rawBody: payload,
      secret: env.WEBSITE_BRIDGE_SECRET,
    });
    const res = await worker.fetch(
      new Request('https://ilongostan.com/webhooks/pms-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sigHeaders },
        body: payload,
      }),
      env,
      ctx
    );
    await Promise.all(pendingBg.splice(0));
    assert.equal(res.status, 200);
  };

  // Step 1: Checked in
  await sendWebhook([
    {
      ref: 'ILO-DAR-CHK1',
      status: 'checked_in',
      paymentState: 'paid',
      checkedInAt: '2026-12-02T14:00:00+03:00',
    },
  ]);
  let row = sqlite.prepare('SELECT status, checked_in_at FROM bookings WHERE booking_ref = ?').get('ILO-DAR-CHK1');
  assert.equal(row.status, 'checked_in');
  assert.ok(row.checked_in_at, 'checked_in_at should be recorded');
  assert.equal(brevoCalls, 0);

  // Step 2: Checked out while PMS bridge folio transiently returns 503 -> enqueues GUEST_CHECKOUT_EMAIL_RETRY
  await sendWebhook([
    {
      ref: 'ILO-DAR-CHK1',
      status: 'checked_out',
      paymentState: 'paid',
      checkedInAt: '2026-12-02T14:00:00+03:00',
      checkedOutAt: '2026-12-04T10:30:00+03:00',
      stayId: 'stay_dar_1',
    },
  ]);
  row = sqlite.prepare('SELECT status, checked_out_at, folio_json FROM bookings WHERE booking_ref = ?').get('ILO-DAR-CHK1');
  assert.equal(row.status, 'checked_out');
  assert.ok(row.checked_out_at, 'checked_out_at should be recorded');
  assert.equal(brevoCalls, 0);
  const queued = sqlite.prepare("SELECT job_type, status FROM sync_retry_queue WHERE job_type = 'GUEST_CHECKOUT_EMAIL_RETRY'").get();
  assert.ok(queued, 'Expected GUEST_CHECKOUT_EMAIL_RETRY job queued after 503 PMS folio failure');

  // Force next_retry_at to past and trigger worker.scheduled to drain retry queue -> immediately archives & wipes booking
  sqlite.prepare("UPDATE sync_retry_queue SET next_retry_at = 0 WHERE job_type = 'GUEST_CHECKOUT_EMAIL_RETRY'").run();
  await worker.scheduled({ cron: '*/5 * * * *' }, env, ctx);
  await Promise.all(pendingBg.splice(0));
  assert.equal(folioCalls, 2);
  assert.equal(brevoCalls, 1);

  // Completed stay was immediately relayed (with folioSnapshot) & staged in archive_day_buffer, and wiped from live bookings
  assert.equal(sqlite.prepare('SELECT id FROM bookings WHERE booking_ref = ?').get('ILO-DAR-CHK1'), undefined);
  const bufRow = sqlite.prepare('SELECT record_type, record_json FROM archive_day_buffer WHERE booking_ref = ?').get('ILO-DAR-CHK1');
  assert.ok(bufRow, 'Expected ILO-DAR-CHK1 staged into archive_day_buffer immediately after checkout retry');
  assert.equal(bufRow.record_type, 'completed');
  const bufParsed = JSON.parse(bufRow.record_json);
  assert.equal(bufParsed.folioSummary?.kitchenChargesTotal, 35000);
  assert.equal(bufParsed.folioSummary?.totalPaid, 255000);

  const relayRow = sqlite.prepare('SELECT record_json FROM guest_history_relay WHERE booking_ref = ?').get('ILO-DAR-CHK1');
  assert.ok(relayRow);
  const relayParsed = JSON.parse(relayRow.record_json);
  assert.ok(relayParsed.folioSnapshot, 'Relay record must preserve folioSnapshot for post-prune Master Invoice PDF downloads');
  assert.equal(relayParsed.guestPhone, undefined, 'Relay record must remain phone-free');
  assert.equal(relayParsed.folioSnapshot.charges.find(c => c.department === 'kitchen').amount, 35000);

  // Duplicate webhook replay must NOT resend email
  await sendWebhook([
    {
      ref: 'ILO-DAR-CHK1',
      status: 'checked_out',
      paymentState: 'paid',
      checkedInAt: '2026-12-02T14:00:00+03:00',
      checkedOutAt: '2026-12-04T10:30:00+03:00',
      stayId: 'stay_dar_1',
    },
  ]);
  assert.equal(brevoCalls, 1);

  // Verify Master Invoice PDF download endpoint from relay with session cookie
  env.GUEST_SESSION_SECRET = 'session-secret-salim';
  const sessionToken = await issueGuestSessionToken({
    uid: 'uid_salim',
    email: 'salim@gmail.com',
    displayName: 'Salim Coast',
    emailVerified: true,
    provider: 'firebase',
  }, env);
  const cookieHeader = buildGuestCookieHeader(sessionToken, true);

  const relayPdfRes = await worker.fetch(
    new Request('https://ilongostan.com/api/bookings/ILO-DAR-CHK1/pdf?type=invoice', {
      headers: { Cookie: cookieHeader },
    }),
    env,
    ctx
  );
  assert.equal(relayPdfRes.status, 200);
  assert.match(relayPdfRes.headers.get('Content-Disposition') || '', /Ilongostan-Master-Invoice-ILO-DAR-CHK1\.pdf/);
  const relayPdfBytes = Buffer.from(await relayPdfRes.arrayBuffer()).toString('latin1');
  assert.match(relayPdfBytes, /Grilled Red Snapper/);
});

test('web.pdf #2: POST /api/guest/history/delete enforces auth, rejects active stays (409), and deletes terminal bookings + relay for signed-in & signed-out users', async t => {
  const { sqlite, env, worker, ctx } = makeTestEnv(t);
  env.GUEST_SESSION_SECRET = 'delete-session-secret';

  const dodHotel = sqlite.prepare("SELECT id FROM hotels WHERE slug = 'dodoma'").get();
  const dodRooms = sqlite.prepare('SELECT id, room_type_id FROM rooms WHERE hotel_id = ? LIMIT 4').all(dodHotel.id);
  const todayEat = todayEatIso();
  const pastIn = addDaysIso(todayEat, -6);
  const pastOut = addDaysIso(todayEat, -4);
  const futureIn = addDaysIso(todayEat, 4);
  const futureOut = addDaysIso(todayEat, 6);

  const insertBooking = (ref, opts) => {
    const r = dodRooms[opts.idx || 0] || dodRooms[0];
    sqlite.prepare(`
      INSERT INTO bookings (
        id, booking_ref, idempotency_key, pms_booking_id, hotel_id, room_type_id, room_id, room_name,
        guest_name, guest_phone, guest_email, guest_uid,
        check_in_date, check_out_date, nights, price_per_night_tzs, total_tzs,
        status, payment_state, pms_sync_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `id_${ref}`, ref, `idem_${ref}`, `web_${ref}`, dodHotel.id, r.room_type_id, r.id, opts.roomName || 'DO-1',
      opts.guestName || 'Alice Guest', opts.phone || '0744111222', opts.email || 'alice@gmail.com', opts.uid === undefined ? 'uid_alice' : opts.uid,
      opts.checkIn, opts.checkOut, 2, 50000, 100000,
      opts.status, opts.paymentState || 'paid', 'LOCKED', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z'
    );
  };

  insertBooking('ILO-DEL-ACTIVE', { checkIn: futureIn, checkOut: futureOut, status: 'confirmed_paid', idx: 0 });
  insertBooking('ILO-DEL-DONE1', { checkIn: pastIn, checkOut: pastOut, status: 'checked_out', idx: 1 });
  insertBooking('ILO-DEL-CANC1', { checkIn: futureIn, checkOut: futureOut, status: 'cancelled', paymentState: 'unpaid', idx: 2 });
  insertBooking('ILO-DEL-GUEST1', { checkIn: pastIn, checkOut: pastOut, status: 'checked_out', uid: null, guestName: 'Signed Out', phone: '0788999000', email: 'guestout@yahoo.com', idx: 3 });

  sqlite.prepare(`
    INSERT INTO guest_history_relay (booking_ref, guest_uid, guest_email_hash, final_phase, record_json, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    'ILO-DEL-DONE1',
    'uid_alice',
    hashGuestEmail('alice@gmail.com'),
    'completed',
    JSON.stringify({ bookingRef: 'ILO-DEL-DONE1', guestEmail: 'alice@gmail.com', status: 'checked_out' }),
    '2026-12-01T12:00:00Z',
    '2027-12-31T00:00:00Z'
  );

  const postDelete = (body, headers = {}) => worker.fetch(
    new Request('https://ilongostan.com/api/guest/history/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://ilongostan.com',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    env,
    ctx
  );

  const unauthRes = await postDelete({ bookingRef: 'ILO-DEL-DONE1' });
  assert.equal(unauthRes.status, 401);

  const bobToken = await issueGuestSessionToken({ uid: 'uid_bob', email: 'bob@gmail.com', emailVerified: true }, env);
  const forbidRes = await postDelete({ bookingRef: 'ILO-DEL-DONE1' }, { Cookie: buildGuestCookieHeader(bobToken, true) });
  assert.equal(forbidRes.status, 403);

  const aliceToken = await issueGuestSessionToken({ uid: 'uid_alice', email: 'alice@gmail.com', emailVerified: true }, env);
  const aliceCookie = buildGuestCookieHeader(aliceToken, true);
  const activeRes = await postDelete({ bookingRefs: ['ILO-DEL-DONE1', 'ILO-DEL-ACTIVE'] }, { Cookie: aliceCookie });
  assert.equal(activeRes.status, 409);
  const activeData = await activeRes.json();
  assert.equal(activeData.code, 'BOOKING_STILL_ACTIVE');
  assert.ok(sqlite.prepare('SELECT id FROM bookings WHERE booking_ref = ?').get('ILO-DEL-DONE1'));

  const okRes = await postDelete({ bookingRefs: ['ILO-DEL-DONE1', 'ILO-DEL-CANC1'] }, { Cookie: aliceCookie });
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.ok, true);
  assert.deepEqual(okData.deletedRefs.sort(), ['ILO-DEL-CANC1', 'ILO-DEL-DONE1']);
  assert.equal(sqlite.prepare('SELECT id FROM bookings WHERE booking_ref = ?').get('ILO-DEL-DONE1'), undefined);
  assert.equal(sqlite.prepare('SELECT id FROM bookings WHERE booking_ref = ?').get('ILO-DEL-CANC1'), undefined);
  assert.equal(sqlite.prepare('SELECT booking_ref FROM guest_history_relay WHERE booking_ref = ?').get('ILO-DEL-DONE1'), undefined);
  assert.ok(sqlite.prepare('SELECT id FROM bookings WHERE booking_ref = ?').get('ILO-DEL-ACTIVE'));

  const wrongContactRes = await postDelete({ bookingRef: 'ILO-DEL-GUEST1', contact: '0700000000' });
  assert.equal(wrongContactRes.status, 403);

  const guestOkRes = await postDelete({ bookingRef: 'ILO-DEL-GUEST1', contact: '+255 788 999 000' });
  assert.equal(guestOkRes.status, 200);
  const guestOkData = await guestOkRes.json();
  assert.deepEqual(guestOkData.deletedRefs, ['ILO-DEL-GUEST1']);
  assert.equal(sqlite.prepare('SELECT id FROM bookings WHERE booking_ref = ?').get('ILO-DEL-GUEST1'), undefined);
});

test('web.pdf #1, #2, #4, #5: Google Vault auto-sync across reloads, email isolation, deletedRefs tombstone no-resurrection, and active-only #passes', async () => {
  const localStore = new Map();
  const sessionStore = new Map();
  const todayEat = todayEatIso();
  const pastIn = addDaysIso(todayEat, -5);
  const pastOut = addDaysIso(todayEat, -3);

  let uploadedVaultBody = null;
  let driveSearchCount = 0;

  const remoteVault = {
    schemaVersion: 3,
    updatedAt: '2026-12-01T10:00:00Z',
    profile: { name: 'Alice Drive', phone: '0744111222', email: 'alice@gmail.com', defaultRoomType: 'Deluxe' },
    passes: [
      { bookingRef: 'ILO-TMB-STALE1', hotelSlug: 'dodoma', hotelName: 'Ilongostan Lodge Dodoma', roomName: 'DO-1', checkInDate: pastIn, checkOutDate: pastOut, nights: 2, totalTzs: 80000, status: 'checked_out', guestEmail: 'alice@gmail.com' },
      { bookingRef: 'ILO-DRV-COMP1', hotelSlug: 'mbeya', hotelName: 'Ilongostan Lodge Mbeya', roomName: 'MB-2', checkInDate: pastIn, checkOutDate: pastOut, nights: 2, totalTzs: 100000, status: 'checked_out', guestEmail: 'alice@gmail.com' },
    ],
    deletedRefs: ['ILO-DRV-REM1'],
  };

  function makeVm() {
    const docListeners = new Map();
    const winListeners = new Map();
    const makeEl = id => {
      const attrs = {};
      const children = [];
      const el = {
        id,
        value: '',
        innerHTML: '',
        textContent: '',
        style: {},
        dataset: {},
        children,
        isConnected: true,
        parentNode: { insertBefore: () => {}, appendChild: () => {}, removeChild: () => {} },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: k => attrs[k] ?? null,
        removeAttribute: k => { delete attrs[k]; },
        classList: { add: () => {}, remove: () => {}, contains: () => false, toggle: () => {} },
        addEventListener: () => {},
        appendChild: c => { children.push(c); return c; },
        removeChild: c => { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); },
        insertAdjacentHTML: () => {},
        closest: () => makeEl(`${id}-parent`),
        querySelector: () => null,
        querySelectorAll: () => [],
        scrollIntoView: () => {},
      };
      return el;
    };
    const domMap = new Map([
      ['guestPortalApp', makeEl('guestPortalApp')],
      ['portalHeroSection', makeEl('portalHeroSection')],
      ['portalSignedOutView', makeEl('portalSignedOutView')],
      ['portalDevicePassesSection', makeEl('portalDevicePassesSection')],
      ['portalDashboardView', makeEl('portalDashboardView')],
      ['portalAuthBox', makeEl('portalAuthBox')],
      ['portalLookupResult', makeEl('portalLookupResult')],
      ['portalDevicePassesList', makeEl('portalDevicePassesList')],
    ]);

    const ctx = {
      Math, Date, String, Number, Boolean, Array, Object, Set, Map, JSON, RegExp, Error, Promise, URLSearchParams,
      Blob: class MockBlob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
      URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
      CSS: { escape: s => String(s) },
      CustomEvent: class MockCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      Intl, console, encodeURIComponent, decodeURIComponent,
      setTimeout, clearTimeout, setInterval, clearInterval,
      navigator: {},
      ILONGOSTAN_FIREBASE_GUEST_CONFIG: { apiKey: 'test', authDomain: 'test.firebaseapp.com', projectId: 'test' },
      google: {
        accounts: {
          oauth2: {
            initTokenClient: cfg => ({
              requestAccessToken: () => cfg.callback({ access_token: 'mock_drive_token_alice', expires_in: 3600 }),
            }),
          },
        },
      },
      localStorage: { getItem: k => localStore.get(k) ?? null, setItem: (k, v) => localStore.set(k, String(v)), removeItem: k => localStore.delete(k) },
      sessionStorage: { getItem: k => sessionStore.get(k) ?? null, setItem: (k, v) => sessionStore.set(k, String(v)), removeItem: k => sessionStore.delete(k) },
      location: { search: '', hash: '', pathname: '/portal' },
      history: { replaceState: (_a, _b, u) => { ctx.location.hash = String(u || ''); } },
      scrollTo: () => {},
      print: () => {},
      fetch: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('/api/guest/me')) {
          return Response.json({
            authenticated: true,
            guest: { uid: 'uid_alice', email: 'alice@gmail.com', displayName: 'Alice Guest', provider: 'firebase', emailVerified: true },
            bookings: [],
            history: [
              { bookingRef: 'ILO-HIST-EXP1', hotelSlug: 'dodoma', hotelName: 'Ilongostan Lodge Dodoma', roomName: 'DO-4', checkInDate: pastIn, checkOutDate: pastOut, nights: 2, totalTzs: 80000, status: 'confirmed_unpaid', paymentState: 'unpaid', guestEmail: 'alice@gmail.com' },
            ],
          });
        }
        if (u.startsWith('/api/hotels')) return Response.json({ ok: true, hotels: [] });
        if (u.includes('www.googleapis.com/drive/v3/files') && (!init.method || init.method === 'GET')) {
          if (u.includes('alt=media')) {
            return Response.json(uploadedVaultBody || remoteVault);
          }
          driveSearchCount++;
          return Response.json({ files: [{ id: 'drive_file_1', name: 'ilongostan-guest-vault.json' }] });
        }
        if (u.includes('upload/drive/v3/files')) {
          const bodyStr = String(init.body || '');
          const jsonPart = bodyStr.split('\r\n\r\n').find(part => part.trim().startsWith('{') && part.includes('schemaVersion'));
          if (jsonPart) uploadedVaultBody = JSON.parse(jsonPart.split('\r\n--')[0]);
          return Response.json({ id: 'drive_file_1' });
        }
        return Response.json({ ok: true });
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
        createElement: makeEl,
        body: { appendChild: () => {}, removeChild: () => {} },
        head: { appendChild: () => {} },
        getElementById: id => domMap.get(id) || makeEl(id),
        querySelector: () => makeEl('nav'),
        querySelectorAll: () => [],
        addEventListener(ev, fn) {
          if (!docListeners.has(ev)) docListeners.set(ev, []);
          docListeners.get(ev).push(fn);
        },
      },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    for (const rel of [
      'public/assets/js/booking-lifecycle.js',
      'public/assets/js/qr-pass.js',
      'public/assets/js/google-vault.js',
      'public/assets/js/booking-engine.js',
      'public/assets/js/guest-portal.js',
    ]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx);
    }
    return { ctx, domMap, docListeners, winListeners };
  }

  const vm1 = makeVm();
  vm1.ctx.IlongostanPass.addDeletedHistoryRefs('alice@gmail.com', ['ILO-TMB-STALE1']);
  vm1.ctx.IlongostanGoogleVault.saveAccessToken('mock_drive_token_alice', 'alice@gmail.com', 3600);

  assert.equal(vm1.ctx.IlongostanGoogleVault.getAccessToken('alice@gmail.com'), 'mock_drive_token_alice');
  assert.equal(vm1.ctx.IlongostanGoogleVault.getAccessToken('bob@gmail.com'), '');

  for (const fn of vm1.docListeners.get('DOMContentLoaded') || []) fn();
  await new Promise(r => setTimeout(r, 60));

  assert.ok(driveSearchCount >= 1, 'Expected automatic Google Drive sync on authenticated portal load');
  const savedAfterSync = vm1.ctx.IlongostanPass.getAccountHistory('alice@gmail.com');
  assert.equal(savedAfterSync.some(p => p.bookingRef === 'ILO-TMB-STALE1'), false, 'Tombstoned record must not resurrect from remote Drive vault');
  assert.equal(savedAfterSync.some(p => p.bookingRef === 'ILO-DRV-COMP1'), true, 'Non-deleted Drive history must auto-load into local account history');
  assert.equal(vm1.ctx.IlongostanPass.getDeletedHistoryRefs('alice@gmail.com').includes('ILO-DRV-REM1'), true, 'Remote deletedRefs tombstones merge locally');

  const ovHtml = vm1.domMap.get('portalDashboardView').innerHTML;
  assert.doesNotMatch(
    ovHtml,
    /Express Check-In Readiness|Google Guest Profile|Profile Ready|Connect Google Profile|Google Account Private History|Load \/ Sync Google History|Load Full History from Google/
  );

  vm1.ctx.location.hash = '#passes';
  for (const fn of vm1.winListeners.get('hashchange') || []) fn();
  const passesHtml = vm1.domMap.get('portalDashboardView').innerHTML;
  assert.match(passesHtml, /No Active Check-In Passes/);
  assert.doesNotMatch(passesHtml, /ILO-DRV-COMP1|ILO-HIST-EXP1|ILO-TMB-STALE1/);

  const prevSearches = driveSearchCount;
  const vm2 = makeVm();
  for (const fn of vm2.docListeners.get('DOMContentLoaded') || []) fn();
  await new Promise(r => setTimeout(r, 60));
  assert.ok(driveSearchCount > prevSearches, 'Persisted token in localStorage must auto-sync Drive again after reload');

  vm2.ctx.IlongostanPass.replaceAccountHistory('alice@gmail.com', []);
  assert.deepEqual(vm2.ctx.IlongostanPass.getAccountHistory('alice@gmail.com'), []);
});
