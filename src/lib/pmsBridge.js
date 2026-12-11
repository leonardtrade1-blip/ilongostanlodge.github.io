import crypto from 'node:crypto';

const MAX_SKEW_MS = 300_000;
const NONCE_RE = /^[A-Za-z0-9._-]{8,128}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;

export function sha256Hex(input) {
  const bytes = typeof input === 'string'
    ? Buffer.from(input, 'utf8')
    : (input instanceof Uint8Array ? input : Buffer.from(input || ''));
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function buildCanonicalPayload(method, pathname, timestamp, nonce, rawBody = '') {
  return `${String(method || 'GET').toUpperCase()}\n${pathname}\n${timestamp}\n${nonce}\n${sha256Hex(rawBody)}`;
}

export function signBridgeHeaders({ method, pathname, rawBody = '', secret, timestamp = Date.now(), nonce = crypto.randomUUID() }) {
  if (!secret || typeof secret !== 'string') {
    throw Object.assign(new Error('WEBSITE_BRIDGE_SECRET not configured'), { code: 'BRIDGE_UNCONFIGURED', status: 503 });
  }
  const tsStr = String(timestamp);
  const nonceStr = String(nonce);
  const canonical = buildCanonicalPayload(method, pathname, tsStr, nonceStr, rawBody);
  const sig = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  return {
    'X-Website-Bridge-Timestamp': tsStr,
    'X-Website-Bridge-Nonce': nonceStr,
    'X-Website-Bridge-Signature': sig,
  };
}

export function verifyBridgeHeaders(request, rawBodyBytes, env, nowMs = Date.now()) {
  const secret = String(env?.WEBSITE_BRIDGE_SECRET || '').trim();
  if (!secret) {
    return { ok: false, status: 503, code: 'BRIDGE_UNCONFIGURED', error: 'Bridge secret missing' };
  }
  const tsHeader = String(request.headers.get('X-Website-Bridge-Timestamp') || '').trim();
  const nonce = String(request.headers.get('X-Website-Bridge-Nonce') || '').trim();
  const sig = String(request.headers.get('X-Website-Bridge-Signature') || '').trim().toLowerCase();
  if (!/^\d{10,16}$/.test(tsHeader) || !NONCE_RE.test(nonce) || !HEX64_RE.test(sig)) {
    return { ok: false, status: 401, code: 'INVALID_BRIDGE_HEADERS', error: 'Invalid bridge headers' };
  }
  const tsNum = Number(tsHeader);
  if (!Number.isSafeInteger(tsNum) || Math.abs(nowMs - tsNum) > MAX_SKEW_MS) {
    return { ok: false, status: 401, code: 'BRIDGE_TIMESTAMP_EXPIRED', error: 'Timestamp expired' };
  }
  const url = new URL(request.url);
  const canonical = buildCanonicalPayload(request.method, url.pathname, tsHeader, nonce, rawBodyBytes);
  const expectedHex = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, code: 'INVALID_BRIDGE_SIGNATURE', error: 'Signature mismatch' };
  }
  return { ok: true, timestamp: tsNum, nonce };
}

async function callPmsBridge(env, method, pathname, bodyObj = null, rawFetch = fetch) {
  const baseUrl = String(env?.PMS_GATEWAY_URL || '').trim().replace(/\/+$/, '');
  const secret = String(env?.WEBSITE_BRIDGE_SECRET || '').trim();
  if (!baseUrl || !secret) {
    return { ok: false, status: 503, data: { code: 'BRIDGE_UNCONFIGURED', error: 'PMS gateway or bridge secret not configured' } };
  }
  const rawBody = bodyObj ? JSON.stringify(bodyObj) : '';
  const headers = {
    ...(bodyObj ? { 'Content-Type': 'application/json' } : {}),
    ...signBridgeHeaders({ method, pathname, rawBody, secret }),
  };
  const res = await rawFetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    ...(bodyObj ? { body: rawBody } : {}),
    signal: AbortSignal.timeout(9000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { code: 'INVALID_PMS_RESPONSE', error: `HTTP ${res.status}` };
  }
  return { ok: res.ok, status: res.status, data };
}

export async function fetchPmsSnapshot(env, lodgeId, rawFetch = fetch) {
  return callPmsBridge(env, 'GET', `/api/website-bridge/lodges/${encodeURIComponent(lodgeId)}/snapshot`, null, rawFetch);
}

export async function lockPmsBooking(env, lodgeId, payload, rawFetch = fetch) {
  return callPmsBridge(env, 'POST', `/api/website-bridge/lodges/${encodeURIComponent(lodgeId)}/bookings/lock`, payload, rawFetch);
}

export async function cancelOrUpdatePmsBooking(env, lodgeId, payload, rawFetch = fetch) {
  return callPmsBridge(env, 'POST', `/api/website-bridge/lodges/${encodeURIComponent(lodgeId)}/bookings/cancel`, payload, rawFetch);
}

export async function amendPmsBooking(env, lodgeId, payload, rawFetch = fetch) {
  return callPmsBridge(env, 'POST', `/api/website-bridge/lodges/${encodeURIComponent(lodgeId)}/bookings/amend`, payload, rawFetch);
}

export async function fetchPmsBookingFolio(env, lodgeId, bookingRef, rawFetch = fetch) {
  return callPmsBridge(
    env,
    'GET',
    `/api/website-bridge/lodges/${encodeURIComponent(lodgeId)}/bookings/${encodeURIComponent(String(bookingRef || '').trim().toUpperCase())}/folio`,
    null,
    rawFetch
  );
}

