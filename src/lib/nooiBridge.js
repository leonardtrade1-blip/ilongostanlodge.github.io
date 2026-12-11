/**
 * Nooi Executive Command Console — Server-Side Bridge for Ilongostan Lodge Website
 *
 * 1. POST /api/nooi/beacon        : Zero-secret browser proxy. Validates bounded defect batches,
 *                                   forces projectId='hotel-website', signs payload server-side with
 *                                   HMAC-SHA256 (`${timestamp}.${rawBody}`), and forwards to Nooi Worker.
 *                                   Runs cleanly in standby (HTTP 202) until NOOI_CONSOLE_WORKER_URL
 *                                   and NOOI_BEACON_HMAC_SECRET are bound.
 * 2. GET  /api/nooi/bridge-status : Fail-closed read-only operational aggregate endpoint for Nooi's
 *                                   `query_project_bridge` tool (NO guest PII ever returned).
 * 3. computeSyncFreshness()       : Computes `lastSyncAt` and `syncAgeSeconds` for `/api/health`.
 */

import { getConfiguredEmailProviders } from './emailService.js';

const MAX_BEACON_BYTES = 32_768;
const MAX_EVENTS_PER_BATCH = 25;
const TEXT_ENCODER = new TextEncoder();

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function constantTimeEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (!strA || !strB) return false;
  const bytesA = TEXT_ENCODER.encode(strA);
  const bytesB = TEXT_ENCODER.encode(strB);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export async function signNooiPayload(secret, timestampSec, rawBody) {
  const key = await crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    TEXT_ENCODER.encode(`${timestampSec}.${rawBody}`)
  );
  const bytes = new Uint8Array(sigBuf);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function computeSyncFreshness(syncRows = [], nowMs = Date.now()) {
  if (!Array.isArray(syncRows) || syncRows.length === 0) {
    return { lastSyncAt: null, syncAgeSeconds: null };
  }
  let latestMs = -1;
  let latestIso = null;
  for (const row of syncRows) {
    const raw = row?.last_synced_at || row?.lastSyncedAt;
    if (!raw) continue;
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > latestMs) {
      latestMs = parsed;
      latestIso = new Date(parsed).toISOString();
    }
  }
  if (latestMs < 0 || !latestIso) {
    return { lastSyncAt: null, syncAgeSeconds: null };
  }
  return {
    lastSyncAt: latestIso,
    syncAgeSeconds: Math.max(0, Math.round((nowMs - latestMs) / 1000)),
  };
}

function sanitizeEvent(evt, nowIso) {
  if (!evt || typeof evt !== 'object') return null;
  const message = String(evt.message || 'Unknown error').slice(0, 1500);
  const errorType = String(evt.errorType || 'Error').slice(0, 160);
  const allowedSources = new Set([
    'beacon-browser',
    'beacon-worker',
    'beacon-electron',
    'beacon-android',
    'synthetic-probe',
    'pms-sync',
    'manual-test',
  ]);
  const source = allowedSources.has(String(evt.source || ''))
    ? String(evt.source)
    : 'beacon-browser';
  const occurredAt =
    typeof evt.occurredAt === 'string' && !Number.isNaN(Date.parse(evt.occurredAt))
      ? new Date(evt.occurredAt).toISOString()
      : nowIso;
  const out = {
    projectId: 'hotel-website',
    source,
    errorType,
    message,
    occurredAt,
  };
  if (typeof evt.eventId === 'string' && evt.eventId.length >= 4) {
    out.eventId = evt.eventId.slice(0, 128);
  }
  if (typeof evt.stack === 'string') out.stack = evt.stack.slice(0, 4000);
  if (typeof evt.topStackFrame === 'string') out.topStackFrame = evt.topStackFrame.slice(0, 400);
  if (typeof evt.url === 'string') out.url = evt.url.slice(0, 500);
  if (typeof evt.route === 'string') out.route = evt.route.slice(0, 200);
  if (Number.isInteger(evt.httpStatus) && evt.httpStatus >= 0 && evt.httpStatus <= 599) {
    out.httpStatus = evt.httpStatus;
  }
  if (typeof evt.releaseVersion === 'string') out.releaseVersion = evt.releaseVersion.slice(0, 64);
  if (typeof evt.branch === 'string') out.branch = evt.branch.slice(0, 64);
  if (typeof evt.bookingRef === 'string') out.bookingRef = evt.bookingRef.slice(0, 64);
  if (['P0', 'P1', 'P2', 'P3'].includes(String(evt.severityHint || ''))) {
    out.severityHint = String(evt.severityHint);
  }
  return out;
}

export async function handleNooiBeaconProxy(request, env, rawFetch = fetch, nowMs = Date.now()) {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_BEACON_BYTES) {
    return jsonResponse({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Beacon payload exceeds 32 KB limit' }, 413);
  }

  let rawText = '';
  try {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > MAX_BEACON_BYTES) {
      return jsonResponse({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Beacon payload exceeds 32 KB limit' }, 413);
    }
    rawText = new TextDecoder().decode(buf);
  } catch {
    return jsonResponse({ ok: false, code: 'INVALID_BODY', error: 'Failed to read request body' }, 400);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return jsonResponse({ ok: false, code: 'INVALID_JSON', error: 'Beacon payload must be valid JSON' }, 400);
  }

  const nowIso = new Date(nowMs).toISOString();
  const rawEvents = Array.isArray(parsed?.events)
    ? parsed.events
    : parsed && typeof parsed === 'object'
      ? [parsed]
      : [];
  const events = rawEvents
    .slice(0, MAX_EVENTS_PER_BATCH)
    .map((e) => sanitizeEvent(e, nowIso))
    .filter(Boolean);

  if (events.length === 0) {
    return jsonResponse({ ok: false, code: 'EMPTY_BATCH', error: 'At least one valid defect event is required' }, 400);
  }

  const normalizedBatch = {
    projectId: 'hotel-website',
    sentAt: nowIso,
    sdkVersion: typeof parsed?.sdkVersion === 'string' ? parsed.sdkVersion.slice(0, 32) : '1.0.0',
    events,
  };

  const consoleBase = String(env?.NOOI_CONSOLE_WORKER_URL || '').trim().replace(/\/+$/, '');
  const hmacSecret = String(env?.NOOI_BEACON_HMAC_SECRET || '').trim();
  if (!consoleBase || !hmacSecret) {
    return jsonResponse(
      {
        ok: true,
        accepted: events.length,
        forwarded: false,
        mode: 'standby',
      },
      202
    );
  }

  const forwardBody = JSON.stringify(normalizedBatch);
  const timestampSec = Math.floor(nowMs / 1000);
  const signature = await signNooiPayload(hmacSecret, timestampSec, forwardBody);

  try {
    const res = await rawFetch(`${consoleBase}/bridge/defect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Nooi-Project': 'hotel-website',
        'X-Nooi-Timestamp': String(timestampSec),
        'X-Nooi-Signature': signature,
      },
      body: forwardBody,
    });
    return jsonResponse(
      {
        ok: true,
        accepted: events.length,
        forwarded: res.ok,
        upstreamStatus: res.status,
        mode: 'live',
      },
      202
    );
  } catch {
    return jsonResponse(
      {
        ok: true,
        accepted: events.length,
        forwarded: false,
        upstreamStatus: 0,
        mode: 'upstream_unreachable',
      },
      202
    );
  }
}

export async function handleNooiBridgeStatus(request, env, nowMs = Date.now()) {
  const expectedToken = String(env?.NOOI_BRIDGE_READ_TOKEN || '').trim();
  if (!expectedToken) {
    return jsonResponse(
      { ok: false, code: 'NOOI_BRIDGE_UNCONFIGURED', error: 'NOOI_BRIDGE_READ_TOKEN is not configured' },
      503
    );
  }

  const headerToken = String(request.headers.get('X-Nooi-Bridge-Token') || '').trim();
  const authHeader = String(request.headers.get('Authorization') || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const providedToken = headerToken || bearerToken;

  if (!providedToken || !constantTimeEqual(providedToken, expectedToken)) {
    return jsonResponse({ ok: false, code: 'UNAUTHORIZED', error: 'Invalid bridge read token' }, 401);
  }

  let hotelsSeeded = 0;
  let syncRows = [];
  let bookingSummary = [];
  let retryQueueDepth = 0;

  if (env?.DB && typeof env.DB.prepare === 'function') {
    try {
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM hotels').first();
      hotelsSeeded = Number(cnt?.cnt || 0);
    } catch {
      hotelsSeeded = 0;
    }
    try {
      const sRes = await env.DB.prepare(
        'SELECT hotel_id, pms_epoch, pms_seq, business_day, last_synced_at, last_status FROM sync_state ORDER BY hotel_id ASC'
      ).all();
      syncRows = Array.isArray(sRes?.results) ? sRes.results : [];
    } catch {
      syncRows = [];
    }
    try {
      const bRes = await env.DB.prepare(
        'SELECT hotel_id, status, COUNT(*) AS count FROM bookings GROUP BY hotel_id, status ORDER BY hotel_id ASC'
      ).all();
      bookingSummary = Array.isArray(bRes?.results)
        ? bRes.results.map((r) => ({
            hotelId: String(r.hotel_id || ''),
            status: String(r.status || ''),
            count: Number(r.count || 0),
          }))
        : [];
    } catch {
      bookingSummary = [];
    }
    try {
      const qRes = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM sync_retry_queue WHERE status = 'pending'").first();
      retryQueueDepth = Number(qRes?.cnt || 0);
    } catch {
      retryQueueDepth = 0;
    }
  }

  const freshness = computeSyncFreshness(syncRows, nowMs);
  const emailProviders = getConfiguredEmailProviders(env || {});

  return jsonResponse(
    {
      ok: true,
      projectId: 'hotel-website',
      service: 'ilongostan-lodge-web',
      hotelsSeeded,
      lastSyncAt: freshness.lastSyncAt,
      syncAgeSeconds: freshness.syncAgeSeconds,
      syncState: syncRows.map((row) => ({
        hotelId: String(row.hotel_id || ''),
        businessDay: row.business_day ?? null,
        lastSyncedAt: row.last_synced_at ?? null,
        lastStatus: row.last_status ?? null,
      })),
      bookingSummary,
      retryQueueDepth,
      emailProviders,
      pmsBridgeConfigured: Boolean(env?.WEBSITE_BRIDGE_SECRET && env?.PMS_GATEWAY_URL),
      nooiBridgeConfigured: Boolean(env?.NOOI_CONSOLE_WORKER_URL && env?.NOOI_BEACON_HMAC_SECRET),
      checkedAt: new Date(nowMs).toISOString(),
    },
    200
  );
}
