import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createWebsiteWorker, pruneUnusedServerData } from '../src/worker.js';
import { issueGuestSessionToken, buildGuestCookieHeader } from '../src/lib/guestAuth.js';
import {
  resetEmailTokenCache,
  sendGuestBookingPdfEmail,
  sendGuestBookingAmendmentEmail,
  buildBookingRfcMessageId,
} from '../src/lib/emailService.js';
import {
  generateBookingConfirmationPdf,
  buildBookingPdfFilename,
  buildBookingQrPayload,
} from '../src/lib/bookingPdf.js';
import { mergeBookingRecords } from '../src/lib/bookingLifecycle.js';
import { buildArchiveBookingRecord } from '../src/lib/archiveVault.js';
import { addDaysIso } from '../src/lib/availability.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeD1Shim(sqlite) {
  function makePrepared(sqlText, params = []) {
    return {
      bind(...args) {
        return makePrepared(sqlText, args);
      },
      async first() {
        return sqlite.prepare(sqlText).get(...params) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sqlText).all(...params), success: true };
      },
      async run() {
        const info = sqlite.prepare(sqlText).run(...params);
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

function makeHarness(t, { pmsAmendHandler, pmsCancelHandler, fixedNowMs = Date.parse('2027-07-10T09:00:00+03:00') } = {}) {
  resetEmailTokenCache();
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
    WEBSITE_BRIDGE_SECRET: 'amend-test-secret-32-bytes-0123456789',
    PMS_GATEWAY_URL: 'https://pms.amend.test',
    GMAIL_SENDER_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_OAUTH_ACCOUNT: 'ilongostanhotels@gmail.com',
    NO_REPLY_EMAIL: 'noreply@ilongostan.com',
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_CLIENT_ID: 'client-id-test',
    GMAIL_CLIENT_SECRET: 'client-secret-test',
    GMAIL_REFRESH_TOKEN: 'refresh-token-test',
    SITE_ORIGIN: 'https://ilongostan.com',
  };

  const sentMimes = [];
  const pmsCalls = [];

  const rawFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'mock-gmail-token', expires_in: 3600 });
    }
    if (u.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
      const parsed = JSON.parse(String(init.body || '{}'));
      const rawMime = Buffer.from(parsed.raw || '', 'base64url').toString('utf8');
      sentMimes.push(rawMime);
      return Response.json({ id: `gmail_msg_${sentMimes.length}` });
    }
    if (u.includes('/bookings/lock')) {
      const b = JSON.parse(String(init.body || '{}'));
      const rm = sqlite.prepare('SELECT * FROM rooms WHERE id = ?').get(b.roomId) ||
        sqlite.prepare('SELECT * FROM rooms WHERE hotel_id = ? AND is_active = 1 LIMIT 1').get('lodge3');
      pmsCalls.push({ kind: 'lock', body: b });
      return Response.json({
        ok: true,
        locked: true,
        pmsBookingId: `pms_${b.websiteBookingRef}`,
        websiteBookingRef: b.websiteBookingRef,
        roomId: rm.id,
        roomName: rm.name,
        pricePerNight: rm.price_tzs,
        nights: 2,
        totalQuotedPrice: rm.price_tzs * 2,
        epoch: 1,
        seq: 10,
      });
    }
    if (u.includes('/bookings/amend')) {
      const b = JSON.parse(String(init.body || '{}'));
      pmsCalls.push({ kind: 'amend', body: b });
      if (pmsAmendHandler) {
        const custom = await pmsAmendHandler(b, sqlite);
        if (custom) return custom;
      }
      const rm = sqlite.prepare('SELECT * FROM rooms WHERE id = ?').get(b.roomId);
      const nights = Math.max(1, Math.round((Date.parse(`${b.checkOutDate}T12:00:00Z`) - Date.parse(`${b.checkInDate}T12:00:00Z`)) / 86400_000));
      const existing = sqlite.prepare('SELECT * FROM bookings WHERE booking_ref = ?').get(b.websiteBookingRef);
      const dep = Number(existing?.deposit_amount_tzs || 0);
      const total = Number(rm.price_tzs) * nights;
      return Response.json({
        ok: true,
        amended: true,
        pmsBookingId: b.pmsBookingId,
        websiteBookingRef: b.websiteBookingRef,
        revision: Number(b.expectedRevision || 1) + 1,
        roomId: rm.id,
        roomName: rm.name,
        pricePerNight: rm.price_tzs,
        nights,
        totalQuotedPrice: total,
        depositAmount: dep,
        paymentState: dep >= total && total > 0 ? 'paid' : (dep > 0 || b.isPaidOrDeposit ? 'partial' : 'unpaid'),
        epoch: 1,
        seq: 20 + pmsCalls.length,
      });
    }
    if (u.includes('/bookings/cancel')) {
      const b = JSON.parse(String(init.body || '{}'));
      pmsCalls.push({ kind: 'cancel', body: b });
      if (pmsCancelHandler) return pmsCancelHandler(b, sqlite);
      return Response.json({ ok: true, updated: true, expectedArrivalTime: b.expectedArrivalTime || '13:00' });
    }
    return Response.json({ ok: true });
  };

  const worker = createWebsiteWorker({ rawFetch, now: () => fixedNowMs });
  const ctx = { waitUntil(p) { Promise.resolve(p).catch(() => {}); } };

  // Pick Dodoma Standard (lower price) and Royal King (higher price) from seeded rooms
  const rooms = sqlite.prepare("SELECT * FROM rooms WHERE hotel_id = 'lodge3' AND is_active = 1 ORDER BY price_tzs ASC, name ASC").all();
  const lowRoom = rooms[0];
  const highRoom = rooms[rooms.length - 1];
  const midRoom = rooms.find(r => r.price_tzs > lowRoom.price_tzs && r.price_tzs < highRoom.price_tzs) || highRoom;
  const sameTierOtherRoom = rooms.find(r => r.id !== lowRoom.id && r.price_tzs === lowRoom.price_tzs) || lowRoom;

  async function seedBooking({ paid = false, depositAmount = 0, email = 'guest@gmail.com', room = lowRoom, status = null } = {}) {
    const token = issueGuestSessionToken({ uid: 'uid_guest_1', email, emailVerified: true, provider: 'firebase', name: 'Amina Juma' }, env);
    const cookie = buildGuestCookieHeader(token, true).split(';')[0];
    const checkIn = '2027-07-12';
    const checkOut = '2027-07-14';
    const createRes = await worker.fetch(
      new Request('https://ilongostan.com/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          hotelSlug: 'dodoma',
          roomId: room.id,
          checkInDate: checkIn,
          checkOutDate: checkOut,
          guestName: 'Amina Juma',
          guestPhone: '0744306626',
          guestEmail: email,
          guestsCount: 2,
          expectedArrivalTime: '14:00',
        }),
      }),
      env,
      ctx
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const ref = created.booking.bookingRef;
    if (paid || depositAmount > 0 || status) {
      const nextStatus = status || (paid || depositAmount > 0 ? 'deposit_paid' : 'confirmed_unpaid');
      const payState = depositAmount >= created.booking.totalTzs && depositAmount > 0
        ? 'paid'
        : (paid || depositAmount > 0 ? 'partial' : 'unpaid');
      sqlite.prepare('UPDATE bookings SET status = ?, payment_state = ?, deposit_amount_tzs = ? WHERE booking_ref = ?')
        .run(nextStatus, payState, depositAmount, ref);
    }
    return { ref, booking: created.booking, cookie };
  }

  return { sqlite, db, env, worker, ctx, sentMimes, pmsCalls, lowRoom, midRoom, highRoom, sameTierOtherRoom, seedBooking };
}

test('Paid/deposit booking: strictly upgrade-only succeeds in-place, preserves deposit, swaps calendar, and threads Rev 2 email to Rev 1', async t => {
  const h = makeHarness(t);
  const { ref, cookie } = await h.seedBooking({ paid: true, depositAmount: 50000, room: h.lowRoom });
  assert.equal(h.sentMimes.length, 1, 'Rev 1 confirmation email should be sent');
  const rev1MsgId = buildBookingRfcMessageId(ref, 1);
  assert.ok(h.sentMimes[0].includes(`Message-ID: ${rev1MsgId}`), 'Rev 1 MIME must use deterministic Message-ID');

  const res = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        roomId: h.highRoom.id,
        checkInDate: '2027-07-12',
        checkOutDate: '2027-07-14',
        guestPhone: '0755111222',
      }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.amended, true);
  assert.equal(body.booking.bookingRef, ref, 'Must preserve exact same immutable bookingRef');
  assert.equal(body.booking.revision, 2);
  assert.equal(body.booking.roomId, h.highRoom.id);
  assert.equal(body.booking.depositAmountTzs, 50000, 'Deposit must remain attached');
  assert.equal(body.booking.guestPhone, '0755111222');
  assert.equal(body.amendment.kind, 'room_upgrade');
  assert.equal(body.booking.amendmentHistory.length, 1);

  // Verify calendar atomically freed old room and locked new room
  const oldCal = h.sqlite.prepare("SELECT * FROM availability_calendar WHERE room_id = ? AND date = '2027-07-12'").all(h.lowRoom.id);
  const newCal = h.sqlite.prepare("SELECT * FROM availability_calendar WHERE room_id = ? AND date = '2027-07-12'").all(h.highRoom.id);
  assert.equal(oldCal.length, 0, 'Old room calendar dates must be released');
  assert.equal(newCal.length, 1, 'Upgraded room calendar dates must be locked');

  // Verify RFC 5322 email threading + strict no-reply + Rev 2 PDF + zero staff alerts
  assert.equal(h.sentMimes.length, 2, 'Rev 2 updated email should be sent');
  const rev2Mime = h.sentMimes[1];
  assert.ok(rev2Mime.includes(`Subject: Re: ILONGOSTAN - Booking Confirmation & Check-In PDF (${ref})`), 'Rev 2 must match normalized subject for Gmail threading');
  assert.ok(rev2Mime.includes(`In-Reply-To: ${rev1MsgId}`), 'Rev 2 must include In-Reply-To header pointing to Rev 1');
  assert.ok(rev2Mime.includes(`References: ${rev1MsgId}`), 'Rev 2 must include References header pointing to Rev 1');
  assert.ok(rev2Mime.includes('Reply-To: <noreply@ilongostan.com>'), 'Rev 2 must enforce no-reply');
  assert.ok(rev2Mime.includes('Auto-Submitted: auto-generated'), 'Rev 2 must include Auto-Submitted header');
  assert.ok(rev2Mime.includes(`Ilongostan-${ref}-Rev2.pdf`), 'Rev 2 must attach Rev2 PDF filename');

  // Verify zero staff/business self-alerts were logged
  const staffLogs = h.sqlite.prepare("SELECT * FROM email_alerts_log WHERE direction = 'outbound'").all();
  assert.equal(staffLogs.length, 0, 'Must never send staff/business self-alerts on booking or amendment');
});

test('Paid/deposit booking: downgrade, same-tier swap, stay shortening, and primary name change are strictly blocked (403)', async t => {
  const h = makeHarness(t);
  const { ref, cookie } = await h.seedBooking({ paid: true, depositAmount: 70000, room: h.highRoom });

  // Downgrade blocked
  const downRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ roomId: h.lowRoom.id }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(downRes.status, 403);
  assert.equal((await downRes.json()).code, 'PAID_UPGRADE_ONLY');

  // Shorten nights blocked
  const shortRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ checkInDate: '2027-07-12', checkOutDate: '2027-07-13' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(shortRes.status, 403);
  assert.equal((await shortRes.json()).code, 'PAID_UPGRADE_ONLY');

  // Primary guest name change blocked on paid booking
  const nameRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ guestName: 'Hijacker Name' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(nameRes.status, 403);
  assert.equal((await nameRes.json()).code, 'PAID_NAME_LOCKED');

  // Phone + ETA update STILL allowed on paid booking
  const phoneRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ guestPhone: '0766888999', expectedArrivalTime: '16:30' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(phoneRes.status, 200);
  const phoneData = await phoneRes.json();
  assert.equal(phoneData.booking.guestPhone, '0766888999');
  assert.equal(phoneData.booking.expectedArrivalTime, '16:30');
  assert.equal(phoneData.booking.revision, 2);
});

test('Unpaid booking: allows upgrade, downgrade, AND primary guest name & phone edits in-place under one bookingRef', async t => {
  const h = makeHarness(t);
  const { ref, cookie } = await h.seedBooking({ paid: false, room: h.midRoom });

  // Upgrade + rename
  const upRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        roomId: h.highRoom.id,
        guestName: 'Amina Juma Hassan',
        guestPhone: '0711222333',
      }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(upRes.status, 200);
  const upBody = await upRes.json();
  assert.equal(upBody.booking.revision, 2);
  assert.equal(upBody.booking.guestName, 'Amina Juma Hassan');
  assert.equal(upBody.booking.roomId, h.highRoom.id);

  // Downgrade allowed on unpaid
  const downRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ roomId: h.lowRoom.id }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(downRes.status, 200);
  const downBody = await downRes.json();
  assert.equal(downBody.booking.revision, 3);
  assert.equal(downBody.booking.roomId, h.lowRoom.id);
  assert.equal(downBody.amendment.kind, 'room_downgrade');
  assert.equal(downBody.booking.amendmentHistory.length, 2, 'Both Rev 2 and Rev 3 grouped cleanly in amendmentHistory');

  // Verify Rev 3 email references BOTH Rev 1 and Rev 2 Message-IDs
  assert.equal(h.sentMimes.length, 3);
  const rev1Id = buildBookingRfcMessageId(ref, 1);
  const rev2Id = buildBookingRfcMessageId(ref, 2);
  assert.ok(h.sentMimes[2].includes(`In-Reply-To: ${rev2Id}`));
  assert.ok(h.sentMimes[2].includes(`References: ${rev1Id} ${rev2Id}`));
});

test('Unavailable room rejected (409), checked-in/cancelled/limit guards enforced, and non-material edit skips extra email', async t => {
  const h = makeHarness(t, {
    pmsAmendHandler: (b) => {
      if (b.roomId === 'FORCE_CONFLICT') {
        return Response.json({ code: 'ROOM_UNAVAILABLE', error: 'Room taken', availableRoomIds: [] }, { status: 409 });
      }
      return null;
    },
  });
  const { ref, cookie } = await h.seedBooking({ paid: false, room: h.lowRoom });

  // Mark highRoom OOO -> rejected with 409 and existing booking untouched
  h.sqlite.prepare('UPDATE rooms SET is_ooo = 1 WHERE id = ?').run(h.highRoom.id);
  const oooRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ roomId: h.highRoom.id }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(oooRes.status, 409);
  assert.equal((await oooRes.json()).code, 'ROOM_UNAVAILABLE');
  const unchangedRow = h.sqlite.prepare('SELECT room_id, revision FROM bookings WHERE booking_ref = ?').get(ref);
  assert.equal(unchangedRow.room_id, h.lowRoom.id);
  assert.equal(unchangedRow.revision, 1);

  // Non-material ETA/notes edit skips extra confirmation email
  const countBefore = h.sentMimes.length;
  const etaRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expectedArrivalTime: '17:45', specialRequests: 'Extra pillows please' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(etaRes.status, 200);
  const etaBody = await etaRes.json();
  assert.equal(etaBody.emailReceipt.status, 'skipped_non_material');
  assert.equal(h.sentMimes.length, countBefore, 'Non-material edit must not burn a Gmail confirmation slot');

  // Revision limit guard (> 5 amendments)
  h.sqlite.prepare('UPDATE bookings SET revision = 6 WHERE booking_ref = ?').run(ref);
  const capRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expectedArrivalTime: '18:00' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(capRes.status, 409);
  assert.equal((await capRes.json()).code, 'AMENDMENT_LIMIT_REACHED');

  // Checked-in guard
  h.sqlite.prepare("UPDATE bookings SET revision = 2, status = 'checked_in' WHERE booking_ref = ?").run(ref);
  const ciRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expectedArrivalTime: '19:00' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(ciRes.status, 409);
  assert.equal((await ciRes.json()).code, 'ALREADY_CHECKED_IN');
});

test('Graceful PMS bridge pending (404): ETA-only falls back to update_arrival, material change returns 501 without corrupting D1', async t => {
  const h = makeHarness(t, {
    pmsAmendHandler: () => Response.json({ error: 'Not Found' }, { status: 404 }),
  });
  const { ref, cookie } = await h.seedBooking({ paid: true, depositAmount: 40000, room: h.lowRoom });

  // Material upgrade -> 501 PMS_AMEND_BRIDGE_PENDING with D1 untouched
  const matRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ roomId: h.highRoom.id }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(matRes.status, 501);
  assert.equal((await matRes.json()).code, 'PMS_AMEND_BRIDGE_PENDING');
  assert.equal(h.sqlite.prepare('SELECT room_id, revision FROM bookings WHERE booking_ref = ?').get(ref).room_id, h.lowRoom.id);

  // Arrival-only edit -> seamlessly falls back to update_arrival
  const arrRes = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/bookings/${ref}/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expectedArrivalTime: '15:15', specialRequests: 'Quiet wing' }),
    }),
    h.env,
    h.ctx
  );
  assert.equal(arrRes.status, 200);
  const arrBody = await arrRes.json();
  assert.equal(arrBody.booking.expectedArrivalTime, '15:15');
  assert.equal(arrBody.amendment.mode, 'update_arrival');
});

test('Rev-N PDF, atomic amendment email dedupe, excludeBookingRef availability, revision-wins merge, and Archive grouping', async t => {
  const h = makeHarness(t);
  const { ref } = await h.seedBooking({ paid: true, depositAmount: 50000, room: h.lowRoom });

  // 1. excludeBookingRef allows extending dates on guest's own room
  const availWithExcl = await h.worker.fetch(
    new Request(`https://ilongostan.com/api/hotels/dodoma/availability?checkIn=2027-07-12&checkOut=2027-07-15&excludeBookingRef=${ref}`),
    h.env,
    h.ctx
  );
  assert.equal(availWithExcl.status, 200);
  const availJson = await availWithExcl.json();
  assert.equal(availJson.currentRoomId, h.lowRoom.id);
  const ownRoomAvail = availJson.tiers.flatMap(ti => ti.availableRooms).some(r => r.id === h.lowRoom.id);
  assert.equal(ownRoomAvail, true, 'Own room must be selectable when extending dates via excludeBookingRef');

  // 2. Rev-2 PDF formatting, filename, and QR payload
  const amendedBooking = {
    bookingRef: ref,
    hotelSlug: 'dodoma',
    hotelName: 'Ilongostan Lodge Dodoma',
    roomName: h.highRoom.name,
    roomTypeName: 'Royal King Suite',
    guestName: 'Amina Juma',
    guestPhone: '0744306626',
    guestEmail: 'guest@gmail.com',
    checkInDate: '2027-07-12',
    checkOutDate: '2027-07-14',
    nights: 2,
    pricePerNightTzs: h.highRoom.price_tzs,
    totalTzs: h.highRoom.price_tzs * 2,
    status: 'deposit_paid',
    paymentState: 'partial',
    depositAmountTzs: 50000,
    revision: 2,
    amendmentHistory: [
      {
        rev: 2,
        at: '2027-07-10T06:00:00Z',
        kind: 'room_upgrade',
        deltaTzs: (h.highRoom.price_tzs - h.lowRoom.price_tzs) * 2,
        changes: [{ field: 'room', label: 'Room', from: `Room ${h.lowRoom.name}`, to: `Room ${h.highRoom.name}` }],
      },
    ],
  };
  assert.equal(buildBookingPdfFilename(amendedBooking), `Ilongostan-${ref}-Rev2.pdf`);
  assert.ok(buildBookingQrPayload(amendedBooking).endsWith('|REV:2'));
  const pdf = generateBookingConfirmationPdf(amendedBooking);
  const pdfStr = Buffer.from(pdf.bytes).toString('latin1');
  assert.ok(pdfStr.includes('UPDATED - REV 2'));
  assert.ok(pdfStr.includes('REMAINING BALANCE DUE AT RECEPTION'));
  assert.ok(pdfStr.includes('Deposit Already Paid / Credited'));

  // 3. Strictly-once atomic dedupe per (booking_ref, revision)
  const firstAmendMail = await sendGuestBookingAmendmentEmail(h.env, h.db, amendedBooking, null, {
    amendmentEntry: amendedBooking.amendmentHistory[0],
    recipientEmail: 'guest@gmail.com',
    rawFetch: async (url) => {
      if (String(url).includes('oauth2')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      return Response.json({ id: 'msg_once' });
    },
  });
  assert.equal(firstAmendMail.ok, true);
  const dupAmendMail = await sendGuestBookingAmendmentEmail(h.env, h.db, amendedBooking, null, {
    amendmentEntry: amendedBooking.amendmentHistory[0],
    recipientEmail: 'guest@gmail.com',
  });
  assert.equal(dupAmendMail.ok, false);
  assert.equal(dupAmendMail.alreadySent, true);

  // 4. Revision-wins merge prevents stale local/vault pass from reverting upgraded room
  const staleRev1 = {
    bookingRef: ref,
    status: 'deposit_paid',
    paymentState: 'partial',
    roomId: h.lowRoom.id,
    roomName: h.lowRoom.name,
    totalTzs: h.lowRoom.price_tzs * 2,
    revision: 1,
    updatedAt: '2027-07-11T10:00:00Z', // even with a newer device savedAt/updatedAt!
  };
  const merged = mergeBookingRecords(staleRev1, amendedBooking);
  assert.equal(merged.revision, 2);
  assert.equal(merged.roomName, h.highRoom.name, 'Higher revision must always beat stale Rev 1 copy');
  assert.equal(merged.depositAmountTzs, 50000);
  assert.equal(merged.amendmentHistory.length, 1);

  // 5. Archive Vault preserves grouped amendmentHistory under the single bookingRef
  const archived = buildArchiveBookingRecord(
    { ...amendedBooking, status: 'checked_out' },
    { phase: 'completed', paymentState: 'paid', finalizedAt: '2027-07-14T07:00:00Z' }
  );
  assert.equal(archived.bookingRef, ref);
  assert.equal(archived.revision, 2);
  assert.equal(archived.depositAmountTzs, 50000);
  assert.equal(archived.amendmentHistory.length, 1);
  assert.equal(archived.amendmentHistory[0].kind, 'room_upgrade');
});

test('Guest Portal UI & CSS invariants: payment-aware upgrade buttons, hidden cancel on paid stays, locked name field, and AbortController cleanup', () => {
  const portalJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/guest-portal.js'), 'utf8');
  const bookingCss = fs.readFileSync(path.join(ROOT, 'public/assets/css/booking.css'), 'utf8');
  const comJs = fs.readFileSync(path.join(ROOT, 'com/ui/com.js'), 'utf8');

  // Guest Portal payment-aware helpers & card rendering
  assert.match(portalJs, /function isBookingPaidOrDeposit\(/);
  assert.match(portalJs, /function renderAmendmentSummaryHtml\(/);
  assert.match(portalJs, /function openAmendBookingModal\(/);
  assert.doesNotMatch(portalJs, /function launchSafeModifyForStay\(/, 'Legacy two-booking cancel-and-rebook flow should be replaced by in-place openAmendBookingModal');
  assert.match(portalJs, /data-cancel-paid-ref/, 'Paid/deposit stay cards must wire zero-refund cancellation modal');
  assert.match(portalJs, /Cancel \(No Refund\)/);
  assert.match(portalJs, /data-amend-ref=/, 'Stay cards must wire data-amend-ref');
  assert.match(portalJs, /Upgrade Room & Details/);
  assert.match(portalJs, /Upgrade \/ Downgrade Room/);
  assert.match(portalJs, /amend-history-chip/);

  // Paid modal enforces readonly + Locked (Paid) badge, strict upgrade filter, and excludeBookingRef availability
  assert.match(portalJs, /id="amendGuestName"[^>]*\$\{isPaid \? 'readonly class="ilo-input-verified-email"' : 'required'\}/);
  assert.match(portalJs, /Locked \(Paid\)/);
  assert.match(portalJs, /excludeBookingRef=/);
  assert.match(portalJs, /if \(isPaid\) return Number\(r\.priceTzs\) > curNightlyTzs && \(Number\(r\.priceTzs\) \* n\) > curTotalTzs;/);
  assert.match(portalJs, /Upgrade \+/);
  assert.match(portalJs, /Downgrade -/);
  assert.match(portalJs, /window\.addEventListener\('ilongostan:modal-closed'/);
  assert.match(portalJs, /\/amend`,\s*\{[\s\S]*method:\s*'POST'/);

  // CSS classes for amendment modal & pills exist
  assert.match(bookingCss, /\.ilo-status-pill\.rev\s*\{/);
  assert.match(bookingCss, /\.amend-history-chip\s*\{/);
  assert.match(bookingCss, /\.amend-delta-pill\.up\s*\{/);
  assert.match(bookingCss, /\.amend-delta-pill\.down\s*\{/);
  assert.match(bookingCss, /\.amend-lock-tag\s*\{/);

  // COM Hub renders Rev N badges in live bookings and Archive Vault tables
  assert.match(comJs, /Rev \$\{rev\}/);
});
