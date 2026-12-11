import crypto from 'node:crypto';
import { verifyBridgeHeaders } from './pmsBridge.js';
import { normalizeBookingModeSettings, resolveEffectiveBookingMode } from './bookingPolicy.js';

export { resolveEffectiveBookingMode };

export const ALL_COM_PERMISSIONS = [
  'manage_future_mode',
  'manage_maintenance',
  'manage_permissions',
  'force_sync',
  'manage_queues',
  'view_telemetry',
  'view_bookings',
  'view_archive',
  'manage_archive',
];

export const ROLE_PRESETS = {
  super_admin: [...ALL_COM_PERMISSIONS],
  operations: ['manage_future_mode', 'force_sync', 'view_telemetry', 'view_bookings', 'view_archive'],
  technical: ['manage_maintenance', 'force_sync', 'manage_queues', 'view_telemetry', 'view_bookings', 'view_archive', 'manage_archive'],
  viewer: ['view_telemetry', 'view_bookings', 'view_archive'],
};

export const COM_OWNER_PROFILE = {
  uid: 'master',
  username: 'leonard',
  displayName: 'Leonard',
  role: 'super_admin',
  owner: true,
};

export const DEFAULT_SITE_SETTINGS = {
  futureMode: {
    enabled: false,
    branches: { dodoma: false, mbeya: false, dar: false },
    notice: 'Advance reservations open — same-day bookings are paused; reservations are available starting tomorrow.',
  },
  bookingMode: {
    mode: 'free_for_all',
    branches: { dodoma: null, mbeya: null, dar: null },
    membershipThresholdDays: 7,
    paymentGatewayEnabled: false,
  },
  bookingControls: {
    maintenanceMode: false,
    maintenanceMessage:
      'ILONGOSTAN LODGE is undergoing brief scheduled upgrades. For urgent reservations call Dodoma 0744 306 626, Mbeya 0767 306 626, or Dar 0759 306 656.',
    onlineBookingEnabled: true,
    branchBookingEnabled: { dodoma: true, mbeya: true, dar: true },
    guestPortalEnabled: true,
    expressPreCheckinEnabled: true,
    emailDispatchEnabled: true,
  },
  securityPolicy: {
    bookingRateLimitPerMin: 15,
    lookupRateLimitPerMin: 25,
    adminLoginRateLimitPerMin: 12,
  },
  adminMeta: {
    tokenVersion: 1,
  },
};

const DB_SETTINGS_CACHE = new WeakMap();
const SETTINGS_TTL_MS = 4000;

function safeJson(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function sha256Equal(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ha = crypto.createHash('sha256').update(sa, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(sb, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function canonBranchSlug(slugOrId) {
  const s = String(slugOrId || '').trim().toLowerCase();
  if (s === 'lodge3' || s === 'dodoma') return 'dodoma';
  if (s === 'lodge2' || s === 'mbeya') return 'mbeya';
  if (s === 'lodge1' || s === 'dar' || s === 'dar-es-salaam') return 'dar';
  return s;
}

export function normalizeSiteSettings(rawMap = {}) {
  const fm = rawMap.future_mode || {};
  const bm = rawMap.booking_mode || {};
  const bc = rawMap.booking_controls || {};
  const sp = rawMap.security_policy || {};
  const am = rawMap.admin_meta || {};

  return {
    futureMode: {
      enabled: Boolean(fm.enabled),
      branches: {
        dodoma: Boolean(fm.branches?.dodoma),
        mbeya: Boolean(fm.branches?.mbeya),
        dar: Boolean(fm.branches?.dar),
      },
      notice:
        String(fm.notice || '').trim().slice(0, 260) ||
        DEFAULT_SITE_SETTINGS.futureMode.notice,
    },
    bookingMode: normalizeBookingModeSettings(bm),
    bookingControls: {
      maintenanceMode: Boolean(bc.maintenanceMode),
      maintenanceMessage:
        String(bc.maintenanceMessage || '').trim().slice(0, 420) ||
        DEFAULT_SITE_SETTINGS.bookingControls.maintenanceMessage,
      onlineBookingEnabled: bc.onlineBookingEnabled !== false,
      branchBookingEnabled: {
        dodoma: bc.branchBookingEnabled?.dodoma !== false,
        mbeya: bc.branchBookingEnabled?.mbeya !== false,
        dar: bc.branchBookingEnabled?.dar !== false,
      },
      guestPortalEnabled: bc.guestPortalEnabled !== false,
      expressPreCheckinEnabled: bc.expressPreCheckinEnabled !== false,
      emailDispatchEnabled: bc.emailDispatchEnabled !== false,
    },
    securityPolicy: {
      bookingRateLimitPerMin: Math.max(3, Math.min(200, Math.round(Number(sp.bookingRateLimitPerMin) || 15))),
      lookupRateLimitPerMin: Math.max(5, Math.min(300, Math.round(Number(sp.lookupRateLimitPerMin) || 25))),
      adminLoginRateLimitPerMin: Math.max(3, Math.min(100, Math.round(Number(sp.adminLoginRateLimitPerMin) || 12))),
    },
    adminMeta: {
      tokenVersion: Math.max(1, Math.round(Number(am.tokenVersion) || 1)),
    },
  };
}

export function invalidateSiteSettingsCache(db) {
  if (db && typeof db === 'object') {
    DB_SETTINGS_CACHE.delete(db);
  }
}

export async function readSiteSettings(db, { fresh = false } = {}) {
  if (!db) return structuredClone(DEFAULT_SITE_SETTINGS);
  const now = Date.now();
  if (!fresh) {
    const cached = DB_SETTINGS_CACHE.get(db);
    if (cached && now - cached.ts < SETTINGS_TTL_MS) {
      return cached.value;
    }
  }
  try {
    const res = await db.prepare('SELECT key, value_json FROM site_settings').all();
    const rawMap = {};
    for (const row of res?.results || []) {
      rawMap[String(row.key)] = safeJson(row.value_json, {});
    }
    const normalized = normalizeSiteSettings(rawMap);
    DB_SETTINGS_CACHE.set(db, { ts: now, value: normalized });
    return normalized;
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (/no such table/i.test(msg)) {
      return structuredClone(DEFAULT_SITE_SETTINGS);
    }
    throw err;
  }
}

export async function writeSiteSetting(db, key, valueObj, actor = 'admin') {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO site_settings(key, value_json, updated_by, updated_at)
       VALUES(?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
    .bind(String(key), JSON.stringify(valueObj), String(actor || 'admin').slice(0, 80), nowIso)
    .run();
  invalidateSiteSettingsCache(db);
  return readSiteSettings(db, { fresh: true });
}

export function isFutureModeActiveForBranch(settings, slugOrId) {
  const fm = settings?.futureMode;
  if (!fm) return false;
  if (fm.enabled) return true;
  const slug = canonBranchSlug(slugOrId);
  return Boolean(fm.branches?.[slug]);
}

export function isOnlineBookingEnabledForBranch(settings, slugOrId) {
  const bc = settings?.bookingControls;
  if (!bc) return true;
  if (bc.maintenanceMode || !bc.onlineBookingEnabled) return false;
  const slug = canonBranchSlug(slugOrId);
  return bc.branchBookingEnabled?.[slug] !== false;
}

export function hashAdminPasscode(passcode, saltHex = crypto.randomBytes(16).toString('hex')) {
  const raw = String(passcode || '');
  if (raw.length < 4) {
    throw Object.assign(new Error('Passcode must be at least 4 characters.'), { status: 400, code: 'WEAK_PASSCODE' });
  }
  const derived = crypto.pbkdf2Sync(raw, Buffer.from(saltHex, 'hex'), 10_000, 32, 'sha256').toString('hex');
  return `pbkdf2_sha256$${saltHex}$${derived}`;
}

export function verifyAdminPasscode(passcode, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'pbkdf2_sha256') return false;
  const [, saltHex, expectedHex] = parts;
  if (!/^[a-f0-9]+$/i.test(saltHex) || !/^[a-f0-9]+$/i.test(expectedHex)) return false;
  try {
    const actual = crypto.pbkdf2Sync(String(passcode || ''), Buffer.from(saltHex, 'hex'), 10_000, 32, 'sha256');
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function getComSigningSecret(env) {
  const dedicated = String(env?.COM_ADMIN_KEY || '').trim();
  const base = dedicated || String(env?.WEBSITE_BRIDGE_SECRET || '').trim();
  if (!base) return '';
  return crypto.createHmac('sha256', base).update('ilongostan-com-admin-signing-v1', 'utf8').digest('hex');
}

export function verifyMasterAdminKey(env, candidateKey) {
  const configured = String(env?.COM_ADMIN_KEY || '').trim();
  const fallback = String(env?.WEBSITE_BRIDGE_SECRET || '').trim();
  const expected = configured || fallback;
  if (!expected) return false;
  return sha256Equal(candidateKey, expected);
}

export function issueComToken(payload, env, nowSec = Math.floor(Date.now() / 1000)) {
  const secret = getComSigningSecret(env);
  if (!secret) {
    throw Object.assign(new Error('COM signing secret is not configured.'), { status: 503, code: 'COM_KEY_UNCONFIGURED' });
  }
  const perms = Array.isArray(payload.permissions)
    ? payload.permissions.filter(p => ALL_COM_PERMISSIONS.includes(p))
    : [...ALL_COM_PERMISSIONS];
  const tokenPayload = {
    v: 1,
    typ: 'com_admin',
    uid: String(payload.uid || 'master'),
    sub: String(payload.sub || 'leonard'),
    displayName: String(payload.displayName || 'Leonard').slice(0, 80),
    role: String(payload.role || 'super_admin'),
    permissions: perms,
    ver: Math.max(1, Number(payload.ver || 1)),
    iat: nowSec,
    exp: nowSec + 7 * 86400,
  };
  const bodyB64 = Buffer.from(JSON.stringify(tokenPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(bodyB64, 'utf8').digest('base64url');
  return `${bodyB64}.${sig}`;
}

export function verifyComToken(token, env, nowSec = Math.floor(Date.now() / 1000)) {
  const secret = getComSigningSecret(env);
  if (!secret || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [bodyB64, sigB64] = parts;
  if (!bodyB64 || !sigB64) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(bodyB64, 'utf8').digest('base64url');
  if (!sha256Equal(sigB64, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    if (!parsed || parsed.typ !== 'com_admin' || !parsed.sub) return null;
    if (!Number.isFinite(parsed.exp) || parsed.exp <= nowSec) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function requireComAdmin(request, env, db, requiredPermission = null, rawBytes = null, nowMs = Date.now()) {
  const authHeader = String(request.headers.get('Authorization') || '').trim();
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';

  if (bearer) {
    const claims = verifyComToken(bearer, env, Math.floor(nowMs / 1000));
    if (!claims) {
      return { ok: false, status: 401, code: 'COM_UNAUTHORIZED', error: 'Invalid or expired COM session token.' };
    }
    const settings = await readSiteSettings(db);
    if (Number(claims.ver || 1) !== settings.adminMeta.tokenVersion) {
      return { ok: false, status: 401, code: 'COM_SESSION_REVOKED', error: 'COM session was revoked. Sign in again.' };
    }
    let effectivePerms = Array.isArray(claims.permissions) ? claims.permissions : [];
    let effectiveRole = claims.role;
    let displayName = claims.displayName;
    const isOwnerClaim = claims.uid === 'master' || claims.uid === 'leonard';
    let actorName = isOwnerClaim && claims.sub === 'master' ? 'leonard' : String(claims.sub || 'leonard');
    if (isOwnerClaim) {
      effectiveRole = 'super_admin';
      effectivePerms = [...ALL_COM_PERMISSIONS];
      displayName = claims.displayName && claims.displayName !== 'Master Administrator' ? claims.displayName : 'Leonard';
    } else {
      try {
        const userRow = await db
          .prepare('SELECT id, username, display_name, role, permissions_json, is_active FROM admin_roles WHERE id = ? LIMIT 1')
          .bind(claims.uid)
          .first();
        if (!userRow || !userRow.is_active) {
          return { ok: false, status: 401, code: 'COM_USER_DISABLED', error: 'Operator account is disabled or removed.' };
        }
        effectiveRole = userRow.role;
        displayName = userRow.display_name;
        const parsedPerms = safeJson(userRow.permissions_json, null);
        if (Array.isArray(parsedPerms)) effectivePerms = parsedPerms;
      } catch (err) {
        if (!/no such table/i.test(String(err?.message || ''))) throw err;
      }
    }
    if (requiredPermission && effectiveRole !== 'super_admin' && !effectivePerms.includes(requiredPermission)) {
      return {
        ok: false,
        status: 403,
        code: 'COM_FORBIDDEN',
        error: `Permission '${requiredPermission}' is required for this action.`,
      };
    }
    return {
      ok: true,
      authMode: 'bearer',
      actor: actorName,
      uid: claims.uid,
      displayName,
      role: effectiveRole,
      owner: isOwnerClaim,
      permissions: effectiveRole === 'super_admin' ? [...ALL_COM_PERMISSIONS] : effectivePerms,
    };
  }

  // Fallback: HMAC bridge credentials (legacy sync scripts & external archive readers)
  if (request.headers.get('X-Website-Bridge-Signature') || request.headers.get('X-Bridge-Signature')) {
    let bodyBytes = rawBytes;
    if (!bodyBytes) {
      const m = String(request.method || 'GET').toUpperCase();
      if (m !== 'GET' && m !== 'HEAD') {
        try {
          const ab = await request.clone().arrayBuffer();
          if (ab.byteLength > 262_144) {
            return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body too large.' };
          }
          bodyBytes = new Uint8Array(ab);
        } catch {
          bodyBytes = new Uint8Array(0);
        }
      } else {
        bodyBytes = new Uint8Array(0);
      }
    }
    const bridgeAuth = verifyBridgeHeaders(request, bodyBytes, env, nowMs);
    if (!bridgeAuth.ok) return bridgeAuth;
    return {
      ok: true,
      authMode: 'bridge_hmac',
      actor: 'pms-bridge',
      uid: 'bridge',
      displayName: 'PMS Bridge',
      role: 'super_admin',
      permissions: [...ALL_COM_PERMISSIONS],
    };
  }

  return { ok: false, status: 401, code: 'COM_UNAUTHORIZED', error: 'COM authentication required.' };
}

export async function recordAdminAudit(db, { actor, role, action, target = '', detail = null, ip = '' }) {
  if (!db) return;
  try {
    await db
      .prepare(
        `INSERT INTO admin_audit_logs(actor, role, action, target, detail_json, ip_address, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        String(actor || 'system').slice(0, 80),
        String(role || 'system').slice(0, 40),
        String(action || 'unknown').slice(0, 80),
        String(target || '').slice(0, 120),
        detail ? JSON.stringify(detail).slice(0, 2000) : null,
        String(ip || '').slice(0, 80),
        new Date().toISOString()
      )
      .run();
  } catch (err) {
    if (!/no such table/i.test(String(err?.message || ''))) {
      console.error('recordAdminAudit error:', err?.message || err);
    }
  }
}

export function buildMaintenanceHtml(message = DEFAULT_SITE_SETTINGS.bookingControls.maintenanceMessage) {
  const safeMsg = String(message || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ILONGOSTAN LODGE — Scheduled Upgrade</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: radial-gradient(circle at top, rgba(212,168,83,0.14), transparent 52%), #07070d;
      color: #f4f1ea;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    }
    .card {
      max-width: 560px;
      width: 100%;
      padding: 36px 32px;
      border-radius: 22px;
      border: 1px solid rgba(212, 168, 83, 0.34);
      background: linear-gradient(155deg, rgba(19,19,34,0.96), rgba(10,10,18,0.98));
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
      text-align: center;
    }
    .kicker {
      color: #e8c77b;
      font-size: 0.72rem;
      font-weight: 700;
      letter-spacing: 2.2px;
      text-transform: uppercase;
      margin-bottom: 12px;
    }
    h1 {
      font-family: Georgia, serif;
      font-size: clamp(1.7rem, 4vw, 2.2rem);
      font-weight: 600;
      margin-bottom: 14px;
      color: #fff;
    }
    p {
      color: #c5bfb4;
      line-height: 1.65;
      font-size: 0.96rem;
      margin-bottom: 24px;
    }
    .desks {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      text-align: left;
    }
    .desk {
      padding: 12px;
      border-radius: 12px;
      border: 1px solid rgba(255,255,255,0.1);
      background: rgba(255,255,255,0.03);
      text-decoration: none;
      color: inherit;
    }
    .desk span {
      display: block;
      font-size: 0.7rem;
      color: #d4a853;
      text-transform: uppercase;
      letter-spacing: 1px;
      margin-bottom: 4px;
    }
    .desk strong { font-size: 0.86rem; color: #f7f4ed; }
    @media (max-width: 600px) { .desks { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <main class="card">
    <div class="kicker">ILONGOSTAN LODGE · 24/7 CONCIERGE</div>
    <h1>Brief Platform Upgrade in Progress</h1>
    <p>${safeMsg}</p>
    <div class="desks">
      <a class="desk" href="tel:0744306626"><span>Dodoma</span><strong>0744 306 626</strong></a>
      <a class="desk" href="tel:0767306626"><span>Mbeya</span><strong>0767 306 626</strong></a>
      <a class="desk" href="tel:0759306656"><span>Dar Airport</span><strong>0759 306 656</strong></a>
    </div>
  </main>
</body>
</html>`;
}
