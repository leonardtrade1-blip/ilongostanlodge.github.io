import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  computeSyncFreshness,
  handleNooiBeaconProxy,
  handleNooiBridgeStatus,
} from '../src/lib/nooiBridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('computeSyncFreshness calculates latest timestamp and syncAgeSeconds', () => {
  const nowMs = Date.parse('2026-12-10T10:00:00Z');
  const res = computeSyncFreshness(
    [
      { hotel_id: 'lodge1', last_synced_at: '2026-12-10T09:57:00Z' },
      { hotel_id: 'lodge2', last_synced_at: '2026-12-10T09:59:15Z' },
    ],
    nowMs
  );
  assert.equal(res.lastSyncAt, '2026-12-10T09:59:15.000Z');
  assert.equal(res.syncAgeSeconds, 45);
});

test('POST /api/nooi/beacon handles standby, bounds checks, and HMAC-SHA256 signing', async () => {
  const nowMs = 1_796_600_000_000;
  const payload = JSON.stringify({
    events: [
      {
        projectId: 'spoofed-project',
        source: 'beacon-browser',
        errorType: 'BookingSubmitError',
        message: 'Room lock timed out',
        topStackFrame: 'booking-engine.js:420',
        occurredAt: new Date(nowMs).toISOString(),
      },
    ],
  });

  // 1. Standby mode when Console URL/secret are unset
  const standbyRes = await handleNooiBeaconProxy(
    new Request('https://ilongostan.com/api/nooi/beacon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    }),
    {},
    fetch,
    nowMs
  );
  assert.equal(standbyRes.status, 202);
  const standbyJson = await standbyRes.json();
  assert.equal(standbyJson.mode, 'standby');
  assert.equal(standbyJson.accepted, 1);

  // 2. Oversized > 32 KB -> 413
  const bigRes = await handleNooiBeaconProxy(
    new Request('https://ilongostan.com/api/nooi/beacon', {
      method: 'POST',
      body: 'x'.repeat(35_000),
    }),
    {},
    fetch,
    nowMs
  );
  assert.equal(bigRes.status, 413);

  // 3. Invalid JSON -> 400
  const badRes = await handleNooiBeaconProxy(
    new Request('https://ilongostan.com/api/nooi/beacon', {
      method: 'POST',
      body: '{invalid-json',
    }),
    {},
    fetch,
    nowMs
  );
  assert.equal(badRes.status, 400);

  // 4. Live signed HMAC-SHA256 forwarding
  let capturedUrl = '';
  let capturedHeaders = {};
  let capturedBody = '';
  const secret = 'test-website-beacon-secret-fixture';
  const liveRes = await handleNooiBeaconProxy(
    new Request('https://ilongostan.com/api/nooi/beacon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    }),
    {
      NOOI_CONSOLE_WORKER_URL: 'https://nooi-console.example.workers.dev',
      NOOI_BEACON_HMAC_SECRET: secret,
    },
    async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init.headers;
      capturedBody = String(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    },
    nowMs
  );
  assert.equal(liveRes.status, 202);
  const liveJson = await liveRes.json();
  assert.equal(liveJson.forwarded, true);
  assert.equal(capturedUrl, 'https://nooi-console.example.workers.dev/bridge/defect');
  assert.equal(capturedHeaders['X-Nooi-Project'], 'hotel-website');

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${capturedHeaders['X-Nooi-Timestamp']}.${capturedBody}`)
    .digest('hex');
  assert.equal(capturedHeaders['X-Nooi-Signature'], expectedSig);

  const parsedForwarded = JSON.parse(capturedBody);
  assert.equal(parsedForwarded.projectId, 'hotel-website');
  assert.equal(parsedForwarded.events[0].projectId, 'hotel-website');
});

test('GET /api/nooi/bridge-status enforces fail-closed auth and omits guest PII', async () => {
  const nowMs = Date.parse('2026-12-10T10:00:00Z');
  const mockDb = {
    prepare(sql) {
      return {
        async first() {
          if (sql.includes('FROM hotels')) return { cnt: 3 };
          if (sql.includes('sync_retry_queue')) return { cnt: 1 };
          return { cnt: 0 };
        },
        async all() {
          if (sql.includes('sync_state')) {
            return {
              results: [{ hotel_id: 'lodge1', business_day: '2026-12-10', last_synced_at: '2026-12-10T09:59:30Z', last_status: 'ok' }],
            };
          }
          if (sql.includes('FROM bookings')) {
            return {
              results: [{ hotel_id: 'lodge1', status: 'confirmed', count: 4 }],
            };
          }
          return { results: [] };
        },
      };
    },
  };

  // Unconfigured -> 503
  const r503 = await handleNooiBridgeStatus(
    new Request('https://ilongostan.com/api/nooi/bridge-status'),
    { DB: mockDb },
    nowMs
  );
  assert.equal(r503.status, 503);

  // Wrong token -> 401
  const r401 = await handleNooiBridgeStatus(
    new Request('https://ilongostan.com/api/nooi/bridge-status', {
      headers: { 'X-Nooi-Bridge-Token': 'wrong-token' },
    }),
    { DB: mockDb, NOOI_BRIDGE_READ_TOKEN: 'expected-read-token-fixture' },
    nowMs
  );
  assert.equal(r401.status, 401);

  // Valid token -> 200 with zero guest PII
  const r200 = await handleNooiBridgeStatus(
    new Request('https://ilongostan.com/api/nooi/bridge-status', {
      headers: { 'X-Nooi-Bridge-Token': 'expected-read-token-fixture' },
    }),
    { DB: mockDb, NOOI_BRIDGE_READ_TOKEN: 'expected-read-token-fixture' },
    nowMs
  );
  assert.equal(r200.status, 200);
  const rawBody = await r200.text();
  assert.equal(rawBody.includes('guest_email'), false);
  assert.equal(rawBody.includes('guest_phone'), false);
  assert.equal(rawBody.includes('guest_name'), false);
  const data = JSON.parse(rawBody);
  assert.equal(data.hotelsSeeded, 3);
  assert.equal(data.syncAgeSeconds, 30);
  assert.equal(data.bookingSummary[0].count, 4);
});

test('WEBSITE HTML pages load non-empty nooi-beacon.min.js and nooi-bridge-init.js', () => {
  const beaconPath = path.join(ROOT, 'public/assets/js/nooi-beacon.min.js');
  const initPath = path.join(ROOT, 'public/assets/js/nooi-bridge-init.js');
  assert.ok(fs.statSync(beaconPath).size > 100);
  assert.ok(fs.statSync(initPath).size > 100);

  for (const page of ['index.html', 'dodoma.html', 'mbeya.html', 'dar.html', 'portal.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.ok(html.includes('/assets/js/nooi-beacon.min.js?v=1.0'), `${page} missing nooi-beacon.min.js`);
    assert.ok(html.includes('/assets/js/nooi-bridge-init.js?v=1.0'), `${page} missing nooi-bridge-init.js`);
  }
});
