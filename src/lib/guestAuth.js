import crypto from 'node:crypto';

const COOKIE_NAME = 'ilongostan_guest_session';
export const SESSION_TTL_SEC = 30 * 86400;
const jwksCache = new Map();

function b64urlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

function getSessionSecret(env) {
  const dedicated = String(env?.GUEST_SESSION_SECRET || '').trim();
  if (dedicated) return dedicated;
  const bridge = String(env?.WEBSITE_BRIDGE_SECRET || '').trim();
  if (!bridge) return '';
  return crypto.createHmac('sha256', bridge).update('ilongostan-guest-session-v1', 'utf8').digest('hex');
}

export function normalizeContactEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function normalizeContactPhone(phone) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+255')) return '0' + digits.slice(4);
  if (digits.startsWith('255') && digits.length >= 12) return '0' + digits.slice(3);
  return digits.replace(/^\+/, '');
}

export function phonesMatch(phoneA, phoneB) {
  const a = normalizeContactPhone(phoneA);
  const b = normalizeContactPhone(phoneB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 9 && b.length >= 9) {
    return a.slice(-9) === b.slice(-9);
  }
  return false;
}

const PBKDF2_FAST_ITERATIONS = 10_000;
const PBKDF2_LEGACY_ITERATIONS = 100_000;

function getPasswordPepper(env) {
  const secret = getSessionSecret(env);
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update('ilongostan-pw-pepper-v1', 'utf8').digest();
}

function buildPbkdf2Input(password, pepper) {
  const raw = String(password || '');
  if (!pepper) return raw;
  return crypto.createHmac('sha256', pepper).update(raw, 'utf8').digest('hex');
}

export function needsPasswordRehash(storedHash) {
  return typeof storedHash !== 'string' || !storedHash.startsWith('pbkdf2_sha256$');
}

export function hashPasswordPbkdf2(password, saltHex = crypto.randomBytes(16).toString('hex'), env = null) {
  const pepper = getPasswordPepper(env);
  const input = buildPbkdf2Input(password, pepper);
  const derived = crypto.pbkdf2Sync(input, Buffer.from(saltHex, 'hex'), PBKDF2_FAST_ITERATIONS, 32, 'sha256').toString('hex');
  const pepperFlag = pepper ? 'p' : 'n';
  return { saltHex, hashHex: `pbkdf2_sha256$${PBKDF2_FAST_ITERATIONS}$${pepperFlag}$${derived}` };
}

export function verifyPasswordPbkdf2(password, saltHex, expectedHash, env = null) {
  if (typeof saltHex !== 'string' || typeof expectedHash !== 'string' || !/^[a-f0-9]+$/i.test(saltHex) || saltHex.length % 2 !== 0) {
    return false;
  }
  const saltBuf = Buffer.from(saltHex, 'hex');
  if (expectedHash.startsWith('pbkdf2_sha256$')) {
    const parts = expectedHash.split('$');
    if (parts.length !== 4) return false;
    const iters = Number(parts[1]);
    const pepperFlag = parts[2];
    const hexDigest = parts[3];
    if (!Number.isSafeInteger(iters) || iters < 1000 || iters > 200_000 || !/^[a-f0-9]+$/i.test(hexDigest) || hexDigest.length % 2 !== 0) {
      return false;
    }
    const pepper = pepperFlag === 'p' ? getPasswordPepper(env) : null;
    if (pepperFlag === 'p' && !pepper) return false;
    const input = buildPbkdf2Input(password, pepper);
    const actual = crypto.pbkdf2Sync(input, saltBuf, iters, 32, 'sha256');
    const expected = Buffer.from(hexDigest, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  if (!/^[a-f0-9]+$/i.test(expectedHash) || expectedHash.length % 2 !== 0) {
    return false;
  }
  const actual = crypto.pbkdf2Sync(String(password || ''), saltBuf, PBKDF2_LEGACY_ITERATIONS, 32, 'sha256');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function issueGuestSessionToken(guest, env, nowSec = Math.floor(Date.now() / 1000)) {
  const secret = getSessionSecret(env);
  if (!secret) throw Object.assign(new Error('Session secret unavailable'), { status: 503 });
  const provider = String(guest.authProvider || guest.auth_provider || guest.provider || 'edge_password');
  const payload = {
    uid: String(guest.uid),
    email: guest.email ? normalizeContactEmail(guest.email) : '',
    emailVerified: Boolean(guest.emailVerified && provider === 'firebase'),
    phone: guest.phone ? normalizeContactPhone(guest.phone) : '',
    displayName: String(guest.displayName || guest.display_name || 'Guest'),
    provider,
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SEC,
  };
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  return `${body}.${sig}`;
}

export function verifyGuestSessionToken(token, env, nowSec = Math.floor(Date.now() / 1000)) {
  const secret = getSessionSecret(env);
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const decoded = JSON.parse(b64urlDecode(body).toString('utf8'));
    if (!decoded?.uid || !Number.isSafeInteger(decoded.exp) || decoded.exp <= nowSec) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function buildGuestCookieHeader(token, maxAge = SESSION_TTL_SEC, { secure = true } = {}) {
  const secureAttr = secure ? ' Secure;' : '';
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly;${secureAttr} SameSite=Lax; Max-Age=${maxAge}`;
}

export function readGuestSessionFromRequest(request, env) {
  const cookieHeader = request.headers.get('Cookie') || '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (name === COOKIE_NAME) {
      try {
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        return verifyGuestSessionToken(val, env);
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function getGoogleCertKey(kid, fetcher = fetch) {
  const now = Date.now();
  const cached = jwksCache.get('firebase');
  if (!cached || cached.expiresAt <= now || (!cached.keys.has(kid) && now - cached.fetchedAt > 10_000)) {
    const res = await fetcher('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com', {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw Object.assign(new Error('Firebase JWKS unavailable'), { status: 503, code: 'AUTH_PROVIDER_UNAVAILABLE' });
    const data = await res.json();
    const keys = new Map();
    for (const jwk of data.keys || []) {
      if (jwk?.kty === 'RSA' && jwk.alg === 'RS256' && jwk.kid) {
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
        keys.set(jwk.kid, key);
      }
    }
    jwksCache.set('firebase', { keys, fetchedAt: now, expiresAt: now + 300_000 });
  }
  return jwksCache.get('firebase')?.keys.get(kid) || null;
}

export async function verifyFirebaseGuestIdToken(idToken, env, fetcher = fetch) {
  const projectId = String(env?.FIREBASE_GUEST_PROJECT_ID || '').trim();
  if (!projectId) {
    throw Object.assign(new Error('Firebase guest auth project not configured'), { status: 503, code: 'FIREBASE_GUEST_UNCONFIGURED' });
  }
  if (typeof idToken !== 'string' || !idToken || idToken.length > 16384) {
    throw Object.assign(new Error('Invalid Firebase ID token'), { status: 401, code: 'UNAUTHENTICATED' });
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw Object.assign(new Error('Malformed JWT'), { status: 401, code: 'UNAUTHENTICATED' });
  }
  let header, payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Malformed JWT JSON'), { status: 401, code: 'UNAUTHENTICATED' });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const issuer = `https://securetoken.google.com/${projectId}`;
  const iatValid = Number.isSafeInteger(payload.iat) && payload.iat <= nowSec + 300;
  const authTimeValid = payload.auth_time === undefined || (Number.isSafeInteger(payload.auth_time) && payload.auth_time <= nowSec + 300);
  if (
    header.alg !== 'RS256' ||
    !header.kid ||
    payload.aud !== projectId ||
    payload.iss !== issuer ||
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.sub.length > 128 ||
    !iatValid ||
    !authTimeValid ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= nowSec
  ) {
    throw Object.assign(new Error('Invalid Firebase token claims'), { status: 401, code: 'UNAUTHENTICATED' });
  }

  const key = await getGoogleCertKey(header.kid, fetcher);
  const verified = key && await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!verified) {
    throw Object.assign(new Error('Invalid Firebase token signature'), { status: 401, code: 'UNAUTHENTICATED' });
  }
  return {
    uid: `fb:${payload.sub}`,
    rawSub: payload.sub,
    email: normalizeContactEmail(payload.email || ''),
    emailVerified: Boolean(payload.email_verified),
    displayName: String(payload.name || payload.email || 'Ilongostan Guest').slice(0, 80),
    phone: normalizeContactPhone(payload.phone_number || ''),
    authProvider: 'firebase',
  };
}
