import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  buildGuestBookingEmailText,
  buildGuestBookingEmailHtml,
  buildGuestCheckoutThankYouText,
  buildGuestCheckoutThankYouHtml,
  sendGuestBookingPdfEmail,
  sendGuestCheckoutThankYouEmail,
  sendGuestStatusEmail,
  sendStaffBookingEmail,
  handleInboundEmailMessage,
  resetEmailTokenCache,
} from '../src/lib/emailService.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function makeD1Shim(sqlite) {
  function bindStmt(sql, params = []) {
    return {
      bind(...args) {
        return bindStmt(sql, args);
      },
      async first(col) {
        const row = sqlite.prepare(sql).get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...params) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  }
  return {
    prepare(sql) {
      return bindStmt(sql, []);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

function makeEmailTestDb(t) {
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
  ]) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', m), 'utf8'));
  }
  return { sqlite, db: makeD1Shim(sqlite) };
}

test('Zero leonardtrade1@gmail.com exposure in runtime email service, wrangler.toml vars, and Apps Script relay', () => {
  const emailSvcSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'emailService.js'), 'utf8');
  const wranglerSrc = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
  const appsScriptSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'google-apps-script-mailer.gs'), 'utf8');

  assert.doesNotMatch(emailSvcSrc, /leonardtrade1@gmail\.com/i, 'emailService.js must never hardcode leonardtrade1@gmail.com');
  assert.doesNotMatch(wranglerSrc, /leonardtrade1@gmail\.com/i, 'wrangler.toml must never expose leonardtrade1@gmail.com');
  assert.doesNotMatch(appsScriptSrc, /leonardtrade1@gmail\.com/i, 'google-apps-script-mailer.gs must target ilongostanhotels@gmail.com');

  assert.match(wranglerSrc, /GMAIL_SENDER_EMAIL\s*=\s*"ilongostanhotels@gmail\.com"/);
  assert.match(wranglerSrc, /NO_REPLY_EMAIL\s*=\s*"noreply@ilongostan\.com"/);
  assert.match(appsScriptSrc, /NO_REPLY_EMAIL\s*=\s*'noreply@ilongostan\.com'/);
});

test('All customer emails enforce ilongostanhotels@gmail.com sender, Reply-To noreply@ilongostan.com, no-reply headers, and no-reply copy', async t => {
  resetEmailTokenCache();
  const { sqlite, db } = makeEmailTestDb(t);
  const hotel = sqlite.prepare("SELECT * FROM hotels WHERE id = 'lodge3'").get();
  const sampleBooking = {
    bookingRef: 'ILO-DOD-20261210-SEC001',
    hotelId: 'lodge3',
    hotelSlug: 'dodoma',
    hotelName: hotel.name,
    hotelPhone: hotel.phone,
    hotelWhatsapp: hotel.whatsapp,
    roomName: 'DO-55',
    roomTypeName: 'Deluxe Suite',
    guestName: 'Neema Mwamba',
    guestPhone: '0744999888',
    guestEmail: 'neema@gmail.com',
    checkInDate: '2026-12-12',
    checkOutDate: '2026-12-14',
    nights: 2,
    pricePerNightTzs: 60000,
    totalTzs: 120000,
    status: 'confirmed_unpaid',
  };

  // Copy checks (Booking Confirmation + Checkout Thank-You)
  for (const body of [
    buildGuestBookingEmailText(sampleBooking, hotel),
    buildGuestBookingEmailHtml(sampleBooking, hotel),
    buildGuestCheckoutThankYouText(sampleBooking, null, hotel),
    buildGuestCheckoutThankYouHtml(sampleBooking, null, hotel),
  ]) {
    assert.doesNotMatch(body, /(?<!do not )reply\s+(directly\s+)?to\s+this\s+email/i, 'Customer emails must not invite replying to the email');
    assert.match(body, /please do not reply to this email/i, 'Customer emails must state do-not-reply notice');
    assert.doesNotMatch(body, /leonardtrade1@gmail\.com/i);
  }

  const capturedMimes = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'tok-ok', expires_in: 3600 });
    }
    if (u.includes('gmail.googleapis.com')) {
      const parsed = JSON.parse(String(init.body || '{}'));
      capturedMimes.push(Buffer.from(parsed.raw, 'base64url').toString('utf8'));
      return Response.json({ id: `gm_${capturedMimes.length}` });
    }
    return Response.json({ ok: true });
  };

  const env = {
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_SENDER_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_OAUTH_ACCOUNT: 'ilongostanhotels@gmail.com',
    NO_REPLY_EMAIL: 'noreply@ilongostan.com',
    BOOKING_FROM_NAME: 'ILONGOSTAN',
    GMAIL_CLIENT_ID: 'cid',
    GMAIL_CLIENT_SECRET: 'csec',
    GMAIL_REFRESH_TOKEN: 'rtok',
  };

  // 1. Booking confirmation email
  const confirmRes = await sendGuestBookingPdfEmail(env, db, sampleBooking, hotel, { rawFetch: mockFetch });
  assert.equal(confirmRes.ok, true);

  // 2. Checkout thank-you + Master Stay Invoice email
  const checkoutRes = await sendGuestCheckoutThankYouEmail(env, db, { ...sampleBooking, status: 'checked_out' }, hotel, { rawFetch: mockFetch });
  assert.equal(checkoutRes.ok, true);

  // 3. Guest status / cancellation notice email
  const statusRes = await sendGuestStatusEmail(env, db, { ...sampleBooking, status: 'cancelled' }, hotel, {
    cancelSource: 'hotel_cancel',
    rawFetch: mockFetch,
  });
  assert.equal(statusRes.ok, true);

  assert.equal(capturedMimes.length, 3);
  for (const mime of capturedMimes) {
    assert.match(mime, /^From: ILONGOSTAN <ilongostanhotels@gmail\.com>/m);
    assert.match(mime, /^Reply-To: <noreply@ilongostan\.com>/m);
    assert.match(mime, /^Auto-Submitted: auto-generated/m);
    assert.match(mime, /^X-Auto-Response-Suppress: All/m);
    assert.doesNotMatch(mime, /leonardtrade1@gmail\.com/i);
  }
});

test('GMAIL_OAUTH_ACCOUNT and GMAIL_APPS_SCRIPT_ACCOUNT mismatch guards block accidental leonardtrade1 leak', async t => {
  resetEmailTokenCache();
  const { sqlite, db } = makeEmailTestDb(t);
  const hotel = sqlite.prepare("SELECT * FROM hotels WHERE id = 'lodge3'").get();
  let fetchCalled = 0;
  const mockFetch = async () => {
    fetchCalled++;
    return Response.json({ ok: true });
  };

  const mismatchedEnv = {
    GMAIL_SENDER_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_OAUTH_ACCOUNT: 'leonardtrade1@gmail.com',
    GMAIL_APPS_SCRIPT_ACCOUNT: 'leonardtrade1@gmail.com',
    GMAIL_CLIENT_ID: 'cid',
    GMAIL_CLIENT_SECRET: 'csec',
    GMAIL_REFRESH_TOKEN: 'rtok',
    GMAIL_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/test/exec',
    GMAIL_APPS_SCRIPT_SECRET: 'sec',
  };

  const res = await sendGuestStatusEmail(mismatchedEnv, db, {
    bookingRef: 'ILO-DOD-20261210-GUARD1',
    hotelId: 'lodge3',
    roomName: 'DO-10',
    guestName: 'Guard Test',
    guestEmail: 'guest@gmail.com',
    checkInDate: '2026-12-15',
    checkOutDate: '2026-12-16',
    nights: 1,
  }, hotel, { cancelSource: 'hotel_cancel', rawFetch: mockFetch });

  assert.equal(res.ok, false);
  assert.equal(res.status, 'sender_account_mismatch');
  assert.equal(fetchCalled, 0, 'Mismatched OAuth/Apps Script account must never hit external mail endpoints');
});

test('Inbound no-reply variants are rejected at SMTP level and never forwarded to ilongostanhotels@gmail.com', async t => {
  const { db } = makeEmailTestDb(t);
  const env = { DB: db, STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com' };

  for (const addr of ['noreply@ilongostan.com', 'no-reply@ilongostan.com', 'do-not-reply@ilongostan.com', 'ILONGOSTAN <noreply@ilongostan.com>']) {
    const rejects = [];
    const forwards = [];
    const res = await handleInboundEmailMessage({
      from: 'Customer <cust@gmail.com>',
      to: addr,
      headers: new Headers({ subject: 'Re: Booking Confirmation' }),
      setReject(r) { rejects.push(r); },
      async forward(target) { forwards.push(target); },
    }, env);
    assert.deepEqual(res, { forwarded: false, rejected: true, status: 'rejected_noreply' });
    assert.equal(forwards.length, 0);
    assert.equal(rejects.length, 1);
  }
});

test('Staff alert policy suppresses NEW_BOOKING & CANCELLED_BOOKING to business inbox while preserving SYSTEM_ALERT and customer cancel confirmation', async t => {
  resetEmailTokenCache();
  const { sqlite, db } = makeEmailTestDb(t);
  const hotel = sqlite.prepare("SELECT * FROM hotels WHERE id = 'lodge3'").get();
  const captured = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'tok-staff', expires_in: 3600 });
    }
    if (u.includes('gmail.googleapis.com')) {
      const parsed = JSON.parse(String(init.body || '{}'));
      captured.push(Buffer.from(parsed.raw, 'base64url').toString('utf8'));
      return Response.json({ id: `st_${captured.length}` });
    }
    return Response.json({ ok: true });
  };

  const env = {
    STAFF_ALERT_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_SENDER_EMAIL: 'ilongostanhotels@gmail.com',
    GMAIL_OAUTH_ACCOUNT: 'ilongostanhotels@gmail.com',
    BOOKING_FROM_NAME: 'ILONGOSTAN',
    GMAIL_CLIENT_ID: 'cid',
    GMAIL_CLIENT_SECRET: 'csec',
    GMAIL_REFRESH_TOKEN: 'rtok',
  };

  const bookingRow = {
    booking_ref: 'ILO-DOD-20261210-CANC99',
    hotel_id: 'lodge3',
    room_name: 'DO-20',
    check_in_date: '2026-12-12',
    check_out_date: '2026-12-13',
    nights: 1,
    total_tzs: 50000,
    guest_name: 'Hassan Ali',
    guest_phone: '0744000111',
  };

  const newRes = await sendStaffBookingEmail(env, db, bookingRow, hotel, 'NEW_BOOKING', mockFetch);
  assert.equal(newRes.status, 'skipped_sender_owned');

  const cancelRes = await sendStaffBookingEmail(env, db, bookingRow, hotel, 'CANCELLED_BOOKING', mockFetch);
  assert.equal(cancelRes.status, 'skipped_sender_owned');
  assert.equal(captured.length, 0);

  const sysRes = await sendStaffBookingEmail(env, db, {
    subject: '[SYSTEM ALERT] Custom Notice',
    message: 'Triggered when owner instructs system to alert business email.',
  }, hotel, 'SYSTEM_ALERT', mockFetch);
  assert.equal(sysRes.status, 'sent');
  assert.equal(captured.length, 1);
  assert.match(captured[0], /^From: ILONGOSTAN System Alerts <ilongostanhotels@gmail\.com>/m);
  assert.match(captured[0], /^To: <ilongostanhotels@gmail\.com>/m);
  assert.doesNotMatch(captured[0], /leonardtrade1@gmail\.com/i);

  // Worker neither dispatches NEW_BOOKING nor CANCELLED_BOOKING alerts to business inbox, while guest still receives cancellation confirmation
  const workerSrc = fs.readFileSync(path.join(ROOT, 'src', 'worker.js'), 'utf8');
  assert.doesNotMatch(workerSrc, /sendStaffBookingEmail\([^)]*'NEW_BOOKING'/);
  assert.doesNotMatch(workerSrc, /sendStaffBookingEmail\([^)]*'CANCELLED_BOOKING'/);
  assert.match(workerSrc, /sendGuestStatusEmail\(/);
});

test('Public website & COM modal CSS/JS invariants prevent top-clipping, z-index collisions, and stuck states', () => {
  const bookingCss = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'css', 'booking.css'), 'utf8');
  const styleCss = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'css', 'style.css'), 'utf8');
  const bookingJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'booking-engine.js'), 'utf8');
  const portalJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'guest-portal.js'), 'utf8');
  const siteJs = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'site.js'), 'utf8');
  const comCss = fs.readFileSync(path.join(ROOT, 'com', 'ui', 'com.css'), 'utf8');
  const comJs = fs.readFileSync(path.join(ROOT, 'com', 'ui', 'com.js'), 'utf8');

  // Website modal container: flex column with pinned header, scrollable #iloModalBody, 100dvh, safe-area
  assert.match(bookingCss, /\.ilo-modal-backdrop\s*\{[\s\S]*?flex-direction:\s*column;[\s\S]*?justify-content:\s*flex-start;/);
  assert.match(bookingCss, /\.ilo-modal\s*\{[\s\S]*?margin:\s*auto 0;[\s\S]*?100dvh[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;[\s\S]*?overflow:\s*hidden;/);
  assert.match(bookingCss, /#iloModalBody\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/);

  // Z-index hierarchy: DRP (13000/13001) > Lightbox (12500) > Modal (12000)
  const modalZ = Number(bookingCss.match(/\.ilo-modal-backdrop\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1] || 0);
  const drpBackdropZ = Number(bookingCss.match(/\.ilo-drp-backdrop\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1] || 0);
  const drpPopoverZ = Number(bookingCss.match(/\.ilo-drp-popover\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1] || 0);
  const lightboxZ = Number(styleCss.match(/\.lightbox\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1] || 0);
  assert.ok(modalZ >= 12000, `Expected modal z-index >= 12000, got ${modalZ}`);
  assert.ok(lightboxZ > modalZ, `Expected lightbox z-index (${lightboxZ}) > modal (${modalZ})`);
  assert.ok(drpBackdropZ > lightboxZ, `Expected DRP backdrop z-index (${drpBackdropZ}) > lightbox (${lightboxZ})`);
  assert.ok(drpPopoverZ > drpBackdropZ, `Expected DRP popover z-index (${drpPopoverZ}) > DRP backdrop (${drpBackdropZ})`);

  // Lightbox image fit
  assert.match(styleCss, /\.lightbox-img\s*\{[\s\S]*?max-height:\s*calc\(100dvh - 110px\);[\s\S]*?object-fit:\s*contain;/);
  assert.match(styleCss, /\.lightbox-close\s*\{[\s\S]*?position:\s*fixed;/);

  // Anti-stuck website JS invariants
  assert.match(bookingJs, /AbortController[\s\S]*?6000/);
  assert.match(bookingJs, /modalLoadWatchdog\s*=\s*setTimeout/);
  assert.match(bookingJs, /closest(?:\?\.)?\('#iloModalClose'\)/);
  assert.match(bookingJs, /window\.addEventListener\('pageshow'/);
  assert.match(bookingJs, /IlongostanScrollLock/);
  assert.match(portalJs, /activeExpressSigAbort/);
  assert.match(portalJs, /12000/);
  assert.match(siteJs, /acquireSiteScrollLock/);
  assert.match(siteJs, /window\.addEventListener\('pageshow'/);

  // COM modal architecture & z-index hierarchy: toast (200) > modal backdrop (120)
  const comModalZ = Number(comCss.match(/\.com-modal-backdrop\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1] || 0);
  const comToastZ = Number(comCss.match(/\.com-toast\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1] || 0);
  assert.ok(comModalZ >= 120, `Expected COM modal z-index >= 120, got ${comModalZ}`);
  assert.ok(comToastZ > comModalZ, `Expected COM toast z-index (${comToastZ}) > modal (${comModalZ})`);
  assert.match(comCss, /\.com-modal\s*\{[\s\S]*?margin:\s*auto 0;[\s\S]*?100dvh[\s\S]*?overflow:\s*hidden;/);
  assert.match(comCss, /\.com-modal-head\s*\{[\s\S]*?flex:\s*0 0 auto;/);
  assert.match(comCss, /\.com-modal-body\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/);
  assert.match(comCss, /\.com-modal-foot\s*\{[\s\S]*?flex:\s*0 0 auto;/);

  // Zero native window.confirm() calls in COM UI; hardened in-app confirmModal + timeouts + forceCloseAllModals
  assert.doesNotMatch(comJs, /window\.confirm\s*\(/, 'COM UI must use in-app hardened confirmation modal instead of window.confirm()');
  assert.match(comJs, /function openConfirmModal\(/);
  assert.match(comJs, /function forceCloseAllModals\(/);
  assert.match(comJs, /withPromiseTimeout\(/);

  // All 7 public HTML pages point to bumped v=15.2 / v=11.2 / v=11.1 assets
  for (const htmlFile of ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html', 'portal.html', 'privacy.html', '404.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', htmlFile), 'utf8');
    assert.match(html, /\/assets\/css\/style\.css\?v=11\.2/, `${htmlFile} missing updated style.css?v=11.2`);
    assert.match(html, /\/assets\/css\/booking\.css\?v=16\.0/, `${htmlFile} missing updated booking.css?v=16.0`);
    assert.match(html, /\/assets\/js\/site\.js\?v=11\.1/, `${htmlFile} missing updated site.js?v=11.1`);
  }
});
