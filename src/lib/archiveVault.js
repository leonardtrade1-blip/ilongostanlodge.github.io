import crypto from 'node:crypto';
import { addDaysIso, todayEatIso, safeJsonParse } from './availability.js';

export const ARCHIVE_CAPACITY_BYTES = 1_073_741_824; // 1 GiB Cloudflare Workers KV Free Tier
export const ARCHIVE_WARN_PERCENT = 75;
export const ARCHIVE_CRITICAL_PERCENT = 85;
export const ARCHIVE_LOG_PREFIX = 'log:';
export const ARCHIVE_META_KEY = 'meta:archive_state';
export const RECORD_TYPES = ['completed', 'cancelled', 'expired'];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message || err || ''));
}

function formatEatStamp(ms) {
  const safeMs = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  return `${new Date(safeMs + 3 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')} EAT`;
}

function eatDayBoundsUtc(logDate) {
  const startMs = Date.parse(`${logDate}T00:00:00+03:00`);
  const nextDay = addDaysIso(logDate, 1);
  const endMs = Date.parse(`${nextDay}T00:00:00+03:00`);
  return {
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
  };
}

function normalizeBranchSlug(hotelSlug, hotelId) {
  const s = String(hotelSlug || '').trim().toLowerCase();
  if (s === 'dodoma' || s === 'mbeya' || s === 'dar') return s;
  if (s === 'dar-es-salaam' || hotelId === 'lodge1') return 'dar';
  if (hotelId === 'lodge2') return 'mbeya';
  if (hotelId === 'lodge3') return 'dodoma';
  return s || String(hotelId || 'unknown').toLowerCase();
}

function extractFolioSummary(rawFolioJson) {
  const folio = typeof rawFolioJson === 'string'
    ? safeJsonParse(rawFolioJson, null)
    : (rawFolioJson && typeof rawFolioJson === 'object' ? rawFolioJson : null);
  if (!folio || typeof folio !== 'object' || Array.isArray(folio)) return null;

  const charges = Array.isArray(folio.charges) ? folio.charges : [];
  const payments = Array.isArray(folio.payments) ? folio.payments : [];
  let roomChargesTotal = 0;
  let kitchenChargesTotal = 0;
  let otherChargesTotal = 0;
  for (const ch of charges) {
    if (!ch || typeof ch !== 'object') continue;
    const amt = Number(ch.amount || ch.total || 0);
    if (!Number.isFinite(amt)) continue;
    const dept = String(ch.department || ch.category || '').toLowerCase();
    if (dept.includes('kitchen') || dept.includes('bar') || dept.includes('restaurant') || ch.kitchenSaleId) {
      kitchenChargesTotal += amt;
    } else if (dept.includes('room') || dept.includes('stay') || dept.includes('accommodation')) {
      roomChargesTotal += amt;
    } else {
      otherChargesTotal += amt;
    }
  }
  const totalCharges = roomChargesTotal + kitchenChargesTotal + otherChargesTotal;
  const totalPaid = payments.reduce((sum, p) => sum + (Number(p?.amount || 0) || 0), 0);
  const depositCredited = Number(folio.depositCredited || 0) || 0;
  const effectivePaid = totalPaid + depositCredited;
  const balanceDue = Math.max(0, totalCharges - effectivePaid);
  const paymentMethods = [...new Set(
    payments.map(p => String(p?.paymentMethod || p?.method || p?.mobileCarrier || '').trim()).filter(Boolean)
  )];

  return {
    invoiceNumber: String(folio.invoiceNumber || ''),
    stayId: String(folio.stayId || ''),
    roomChargesTotal: Math.round(roomChargesTotal),
    kitchenChargesTotal: Math.round(kitchenChargesTotal),
    otherChargesTotal: Math.round(otherChargesTotal),
    totalCharges: Math.round(totalCharges),
    totalPaid: Math.round(effectivePaid),
    balanceDue: Math.round(balanceDue),
    chargeCount: charges.length,
    paymentCount: payments.length,
    paymentMethods,
  };
}

export async function gzipJson(obj) {
  const jsonText = JSON.stringify(obj);
  const rawBytesArr = new TextEncoder().encode(jsonText);
  const sha256 = crypto.createHash('sha256').update(rawBytesArr).digest('hex');

  if (typeof CompressionStream === 'function') {
    const stream = new Blob([rawBytesArr]).stream().pipeThrough(new CompressionStream('gzip'));
    const ab = await new Response(stream).arrayBuffer();
    const bytes = new Uint8Array(ab);
    return {
      bytes,
      rawBytes: rawBytesArr.byteLength,
      storedBytes: bytes.byteLength,
      sha256,
      encoding: 'gzip',
    };
  }

  return {
    bytes: rawBytesArr,
    rawBytes: rawBytesArr.byteLength,
    storedBytes: rawBytesArr.byteLength,
    sha256,
    encoding: 'identity',
  };
}

export async function gunzipJson(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    try {
      return JSON.parse(input);
    } catch {
      return null;
    }
  }
  const bytes = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input));
  if (!bytes.byteLength) return null;

  const isGzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (isGzip && typeof DecompressionStream === 'function') {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    return JSON.parse(text);
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  return JSON.parse(text);
}

function deriveVaultAesKey(secret) {
  const s = String(secret || '').trim();
  if (!s) {
    throw Object.assign(new Error('Encryption secret is required.'), { status: 400, code: 'ARCHIVE_ENCRYPT_NO_SECRET' });
  }
  return crypto.createHash('sha256').update(`ilongostan-archive-vault-enc-v1:${s}`, 'utf8').digest();
}

export function encryptVaultPayload(obj, secret) {
  const key = deriveVaultAesKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: 'ilongostan-archive-vault-encrypted-v1',
    alg: 'AES-256-GCM',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    exportedAt: obj?.exportedAt || new Date().toISOString(),
    bundleSha256: obj?.bundleSha256 || '',
    daysCount: Number(obj?.daysCount || 0),
    totalRecords: Number(obj?.totalRecords || 0),
  };
}

export function decryptVaultPayload(envelope, secret) {
  if (!envelope || envelope.format !== 'ilongostan-archive-vault-encrypted-v1') {
    throw Object.assign(new Error('Unsupported archive vault encryption format.'), { status: 400, code: 'INVALID_ENCRYPTED_VAULT' });
  }
  const key = deriveVaultAesKey(secret);
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}

export function classifyArchiveRecordType(row, lifecycle) {
  const phase = String(lifecycle?.phase || '').toLowerCase();
  const status = String(row?.status || '').toLowerCase();
  if (phase === 'completed' || status === 'checked_out') return 'completed';
  if (phase === 'cancelled' || phase === 'removed' || status === 'cancelled') return 'cancelled';
  if (phase === 'expired') return 'expired';
  return '';
}

export function buildArchiveBookingRecord(row, lifecycle, nowMs = Date.now()) {
  const recordType = classifyArchiveRecordType(row, lifecycle);
  if (!recordType) return null;
  const hotelId = String(row.hotel_id || row.hotelId || '');
  const hotelSlug = normalizeBranchSlug(row.hotel_slug || row.hotelSlug || '', hotelId);
  const nowIso = new Date(nowMs).toISOString();
  const folioSummary = extractFolioSummary(row.folio_json || row.folioSnapshot || null);
  const revision = Math.max(1, Math.round(Number(row.revision || 1) || 1));
  const depositAmountTzs = Math.max(0, Math.round(Number(row.deposit_amount_tzs ?? row.depositAmountTzs ?? 0) || 0));
  const lastAmendedAt = row.last_amended_at || row.lastAmendedAt || null;
  let amendmentHistory = [];
  if (Array.isArray(row.amendmentHistory)) {
    amendmentHistory = row.amendmentHistory.filter(x => x && typeof x === 'object');
  } else if (typeof row.amendment_history_json === 'string' && row.amendment_history_json.trim()) {
    const parsedAmend = safeJsonParse(row.amendment_history_json, []);
    if (Array.isArray(parsedAmend)) amendmentHistory = parsedAmend.filter(x => x && typeof x === 'object');
  }

  return {
    recordType,
    bookingRef: String(row.booking_ref || row.bookingRef || '').trim().toUpperCase(),
    pmsBookingId: String(row.pms_booking_id || row.pmsBookingId || ''),
    hotelId,
    hotelSlug,
    hotelName: String(row.hotel_name || row.hotelName || ''),
    hotelCity: String(row.hotel_city || row.hotelCity || ''),
    roomId: String(row.room_id || row.roomId || ''),
    roomName: String(row.room_name || row.roomName || ''),
    roomFloor: String(row.room_floor || row.roomFloor || ''),
    roomTypeName: String(row.room_type_name || row.roomTypeName || ''),
    guestName: String(row.guest_name || row.guestName || ''),
    guestPhone: String(row.guest_phone || row.guestPhone || ''),
    guestEmail: row.guest_email || row.guestEmail ? String(row.guest_email || row.guestEmail).trim().toLowerCase() : '',
    guestsCount: Number(row.guests_count ?? row.guestsCount ?? 1) || 1,
    checkInDate: String(row.check_in_date || row.checkInDate || ''),
    checkOutDate: String(row.check_out_date || row.checkOutDate || ''),
    nights: Math.max(1, Number(row.nights || 1) || 1),
    pricePerNightTzs: Number(row.price_per_night_tzs ?? row.pricePerNightTzs ?? 0) || 0,
    totalTzs: Number(row.total_tzs ?? row.totalTzs ?? 0) || 0,
    paymentState: String(lifecycle?.paymentState || row.payment_state || row.paymentState || 'unpaid'),
    depositAmountTzs,
    revision,
    ...(lastAmendedAt ? { lastAmendedAt } : {}),
    ...(amendmentHistory.length ? { amendmentHistory } : {}),
    status: String(row.status || ''),
    cancelSource: String(lifecycle?.cancelSource || row.cancel_source || row.cancelSource || ''),
    cancelNote: String(row.cancel_note || row.cancelNote || ''),
    createdAt: row.created_at || row.createdAt || null,
    checkedInAt: row.checked_in_at || row.checkedInAt || null,
    checkedOutAt: row.checked_out_at || row.checkedOutAt || (recordType === 'completed' ? (lifecycle?.finalizedAt || nowIso) : null),
    cancelledAt: row.cancelled_at || row.cancelledAt || (recordType === 'cancelled' ? (lifecycle?.finalizedAt || nowIso) : null),
    expiredAt: recordType === 'expired' ? (lifecycle?.finalizedAt || nowIso) : null,
    finalizedAt: lifecycle?.finalizedAt || nowIso,
    archivedFromRealtimeAt: nowIso,
    ...(folioSummary ? { folioSummary } : {}),
  };
}

export function buildStageStatement(db, row, lifecycle, nowMs = Date.now()) {
  const rec = buildArchiveBookingRecord(row, lifecycle, nowMs);
  if (!rec || !rec.bookingRef) return null;
  const logDate = todayEatIso(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  return {
    logDate,
    record: rec,
    stmt: db.prepare(
      `INSERT OR REPLACE INTO archive_day_buffer(log_date, booking_ref, record_type, hotel_id, hotel_slug, record_json, staged_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      logDate,
      rec.bookingRef,
      rec.recordType,
      rec.hotelId,
      rec.hotelSlug,
      JSON.stringify(rec),
      nowIso
    ),
  };
}

export async function stageBookingInArchiveBuffer(db, row, lifecycle, nowMs = Date.now()) {
  if (!db) return { ok: false, skipped: true };
  const built = buildStageStatement(db, row, lifecycle, nowMs);
  if (!built) return { ok: false, skipped: true };
  try {
    await built.stmt.run();
    return { ok: true, logDate: built.logDate, recordType: built.record.recordType, bookingRef: built.record.bookingRef };
  } catch (err) {
    if (isMissingTableError(err)) return { ok: false, skipped: true, reason: 'no_staging_table' };
    throw err;
  }
}

export function computeDaySummary(groups = {}, systemEventsCount = 0) {
  const completed = Array.isArray(groups.completed) ? groups.completed : [];
  const cancelled = Array.isArray(groups.cancelled) ? groups.cancelled : [];
  const expired = Array.isArray(groups.expired) ? groups.expired : [];

  const byBranch = {
    dodoma: { completed: 0, cancelled: 0, expired: 0, revenueTzs: 0 },
    mbeya: { completed: 0, cancelled: 0, expired: 0, revenueTzs: 0 },
    dar: { completed: 0, cancelled: 0, expired: 0, revenueTzs: 0 },
  };

  let completedRevenueTzs = 0;
  let completedNights = 0;
  let cancelledPotentialTzs = 0;
  let expiredPotentialTzs = 0;

  for (const r of completed) {
    const rev = Number(r?.folioSummary?.totalPaid ?? r?.folioSummary?.totalCharges ?? r?.totalTzs ?? 0) || 0;
    completedRevenueTzs += rev;
    completedNights += Math.max(1, Number(r?.nights || 1) || 1);
    const br = normalizeBranchSlug(r?.hotelSlug, r?.hotelId);
    if (byBranch[br]) {
      byBranch[br].completed += 1;
      byBranch[br].revenueTzs += rev;
    }
  }
  for (const r of cancelled) {
    cancelledPotentialTzs += Number(r?.totalTzs || 0) || 0;
    const br = normalizeBranchSlug(r?.hotelSlug, r?.hotelId);
    if (byBranch[br]) byBranch[br].cancelled += 1;
  }
  for (const r of expired) {
    expiredPotentialTzs += Number(r?.totalTzs || 0) || 0;
    const br = normalizeBranchSlug(r?.hotelSlug, r?.hotelId);
    if (byBranch[br]) byBranch[br].expired += 1;
  }

  return {
    totalRecords: completed.length + cancelled.length + expired.length,
    completedCount: completed.length,
    cancelledCount: cancelled.length,
    expiredCount: expired.length,
    systemEventsCount: Number(systemEventsCount || 0),
    completedRevenueTzs: Math.round(completedRevenueTzs),
    completedNights,
    cancelledPotentialTzs: Math.round(cancelledPotentialTzs),
    expiredPotentialTzs: Math.round(expiredPotentialTzs),
    byBranch,
  };
}

export async function collectDaySystemEvents(db, logDate) {
  if (!db || !ISO_DATE_RE.test(String(logDate || ''))) {
    return { adminAudits: [], emailSummary: { total: 0, byStatus: {}, recent: [] }, retrySummary: { total: 0, byStatus: {}, failures: [] } };
  }
  const { startUtc, endUtc } = eatDayBoundsUtc(logDate);

  const [auditRes, emailCountRes, emailRecentRes, retryCountRes, retryFailRes] = await Promise.all([
    db.prepare(
      `SELECT actor, role, action, target, created_at
       FROM admin_audit_logs
       WHERE created_at >= ? AND created_at < ?
       ORDER BY created_at DESC LIMIT 200`
    ).bind(startUtc, endUtc).all().catch(() => ({ results: [] })),
    db.prepare(
      `SELECT status, COUNT(*) AS cnt
       FROM email_alerts_log
       WHERE created_at >= ? AND created_at < ?
       GROUP BY status`
    ).bind(startUtc, endUtc).all().catch(() => ({ results: [] })),
    db.prepare(
      `SELECT direction, booking_ref, provider, status, created_at
       FROM email_alerts_log
       WHERE created_at >= ? AND created_at < ?
       ORDER BY created_at DESC LIMIT 60`
    ).bind(startUtc, endUtc).all().catch(() => ({ results: [] })),
    db.prepare(
      `SELECT status, COUNT(*) AS cnt
       FROM sync_retry_queue
       WHERE created_at >= ? AND created_at < ?
       GROUP BY status`
    ).bind(startUtc, endUtc).all().catch(() => ({ results: [] })),
    db.prepare(
      `SELECT job_type, hotel_id, status, attempts, last_error, created_at
       FROM sync_retry_queue
       WHERE created_at >= ? AND created_at < ? AND status IN ('failed', 'dead_letter')
       ORDER BY created_at DESC LIMIT 30`
    ).bind(startUtc, endUtc).all().catch(() => ({ results: [] })),
  ]);

  const emailByStatus = {};
  let emailTotal = 0;
  for (const r of emailCountRes?.results || []) {
    const cnt = Number(r.cnt || 0);
    emailByStatus[String(r.status || 'unknown')] = cnt;
    emailTotal += cnt;
  }

  const retryByStatus = {};
  let retryTotal = 0;
  for (const r of retryCountRes?.results || []) {
    const cnt = Number(r.cnt || 0);
    retryByStatus[String(r.status || 'unknown')] = cnt;
    retryTotal += cnt;
  }

  return {
    adminAudits: (auditRes?.results || []).map(a => ({
      actor: a.actor,
      role: a.role,
      action: a.action,
      target: a.target || '',
      createdAt: a.created_at,
    })),
    emailSummary: {
      total: emailTotal,
      byStatus: emailByStatus,
      recent: (emailRecentRes?.results || []).map(e => ({
        direction: e.direction,
        bookingRef: e.booking_ref || '',
        provider: e.provider,
        status: e.status,
        createdAt: e.created_at,
      })),
    },
    retrySummary: {
      total: retryTotal,
      byStatus: retryByStatus,
      failures: (retryFailRes?.results || []).map(j => ({
        jobType: j.job_type,
        hotelId: j.hotel_id,
        status: j.status,
        attempts: Number(j.attempts || 0),
        lastError: j.last_error || '',
        createdAt: j.created_at,
      })),
    },
  };
}

function mergeDayRecordGroups(existingDoc, stagedRows = []) {
  const byRef = new Map();
  const prevGroups = existingDoc?.groups || {};
  for (const type of RECORD_TYPES) {
    for (const item of Array.isArray(prevGroups[type]) ? prevGroups[type] : []) {
      const ref = String(item?.bookingRef || '').trim().toUpperCase();
      if (!ref) continue;
      byRef.set(ref, { ...item, bookingRef: ref, recordType: item.recordType || type });
    }
  }
  for (const row of stagedRows) {
    const parsed = safeJsonParse(row.record_json, null);
    const ref = String(parsed?.bookingRef || row.booking_ref || '').trim().toUpperCase();
    if (!ref || !parsed) continue;
    const prev = byRef.get(ref);
    const prevTs = Date.parse(prev?.archivedFromRealtimeAt || prev?.finalizedAt || '') || 0;
    const nextTs = Date.parse(parsed?.archivedFromRealtimeAt || parsed?.finalizedAt || row.staged_at || '') || 0;
    if (!prev || nextTs >= prevTs) {
      byRef.set(ref, {
        ...parsed,
        bookingRef: ref,
        recordType: RECORD_TYPES.includes(parsed.recordType) ? parsed.recordType : row.record_type,
      });
    }
  }

  const groups = { completed: [], cancelled: [], expired: [] };
  for (const rec of byRef.values()) {
    const t = RECORD_TYPES.includes(rec.recordType) ? rec.recordType : 'expired';
    groups[t].push(rec);
  }
  for (const type of RECORD_TYPES) {
    groups[type].sort((a, b) => String(b.finalizedAt || b.archivedFromRealtimeAt || '').localeCompare(String(a.finalizedAt || a.archivedFromRealtimeAt || '')));
  }
  return groups;
}

async function readArchiveMeta(kv) {
  if (!kv) return {};
  try {
    const raw = await kv.get(ARCHIVE_META_KEY, 'text');
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeArchiveMeta(kv, patch = {}) {
  if (!kv) return {};
  const prev = await readArchiveMeta(kv);
  const next = { ...prev, ...patch };
  await kv.put(ARCHIVE_META_KEY, JSON.stringify(next));
  return next;
}

function buildArchiveDocCanonicalDigest(docWithoutIntegrity) {
  return crypto.createHash('sha256').update(JSON.stringify(docWithoutIntegrity), 'utf8').digest('hex');
}

export async function getArchiveStagingSummary(db, nowMs = Date.now(), { includeRecords = false } = {}) {
  const todayEat = todayEatIso(nowMs);
  if (!db) {
    return {
      todayEat,
      pendingTodayCount: 0,
      unsealedPastCount: 0,
      counts: { completed: 0, cancelled: 0, expired: 0 },
      byBranch: { dodoma: 0, mbeya: 0, dar: 0 },
      records: [],
    };
  }
  try {
    const [todayRowsRes, pastCountRes] = await Promise.all([
      db.prepare(
        `SELECT log_date, booking_ref, record_type, hotel_id, hotel_slug, record_json, staged_at
         FROM archive_day_buffer
         WHERE log_date = ?
         ORDER BY staged_at DESC
         LIMIT 500`
      ).bind(todayEat).all(),
      db.prepare(
        `SELECT COUNT(*) AS cnt FROM archive_day_buffer WHERE log_date < ?`
      ).bind(todayEat).first(),
    ]);

    const rows = todayRowsRes?.results || [];
    const counts = { completed: 0, cancelled: 0, expired: 0 };
    const byBranch = { dodoma: 0, mbeya: 0, dar: 0 };
    const records = [];
    for (const r of rows) {
      const t = String(r.record_type || '');
      if (counts[t] !== undefined) counts[t] += 1;
      const br = normalizeBranchSlug(r.hotel_slug, r.hotel_id);
      if (byBranch[br] !== undefined) byBranch[br] += 1;
      if (includeRecords) {
        const parsed = safeJsonParse(r.record_json, null);
        if (parsed) records.push(parsed);
      }
    }

    return {
      todayEat,
      pendingTodayCount: rows.length,
      unsealedPastCount: Number(pastCountRes?.cnt || 0),
      counts,
      byBranch,
      ...(includeRecords ? { records } : {}),
    };
  } catch (err) {
    if (isMissingTableError(err)) {
      return {
        todayEat,
        pendingTodayCount: 0,
        unsealedPastCount: 0,
        counts: { completed: 0, cancelled: 0, expired: 0 },
        byBranch: { dodoma: 0, mbeya: 0, dar: 0 },
        records: [],
      };
    }
    throw err;
  }
}

export async function sealDailyArchiveLogs(
  env,
  nowMs = Date.now(),
  { trigger = 'scheduled', includeToday = false, forceEmptyToday = false, targetDate = '' } = {}
) {
  const kv = env?.ARCHIVE_KV;
  const db = env?.DB;
  if (!kv || !db) {
    return { ok: false, skipped: true, reason: 'ARCHIVE_KV_UNBOUND', sealedDays: [] };
  }

  const todayEat = todayEatIso(nowMs);
  const meta = await readArchiveMeta(kv);
  const deletedDatesSet = new Set(Array.isArray(meta.deletedDates) ? meta.deletedDates : []);

  let datesRes;
  try {
    datesRes = await db.prepare(
      `SELECT DISTINCT log_date FROM archive_day_buffer WHERE log_date < ? ORDER BY log_date ASC LIMIT 90`
    ).bind(todayEat).all();
  } catch (err) {
    if (isMissingTableError(err)) {
      return { ok: true, skipped: true, reason: 'NO_STAGING_TABLE', sealedDays: [] };
    }
    throw err;
  }

  const candidateDates = new Set((datesRes?.results || []).map(r => String(r.log_date || '')).filter(Boolean));
  const cleanTarget = ISO_DATE_RE.test(String(targetDate || '')) ? String(targetDate) : '';
  if (cleanTarget) {
    candidateDates.add(cleanTarget);
  } else if (includeToday) {
    const todayCntRow = await db.prepare(
      `SELECT COUNT(*) AS cnt FROM archive_day_buffer WHERE log_date = ?`
    ).bind(todayEat).first().catch(() => ({ cnt: 0 }));
    const todayCnt = Number(todayCntRow?.cnt || 0);
    if (todayCnt > 0 || (forceEmptyToday && meta.lastAutoSealedDate !== todayEat && !deletedDatesSet.has(todayEat))) {
      candidateDates.add(todayEat);
    }
  }

  const sealedDays = [];
  const sortedDates = [...candidateDates].sort();

  for (const logDate of sortedDates) {
    const stagedRes = await db.prepare(
      `SELECT log_date, booking_ref, record_type, hotel_id, hotel_slug, record_json, staged_at
       FROM archive_day_buffer
       WHERE log_date = ?
       ORDER BY staged_at ASC`
    ).bind(logDate).all();
    const stagedRows = stagedRes?.results || [];

    const existingAb = await kv.get(`${ARCHIVE_LOG_PREFIX}${logDate}`, 'arrayBuffer');
    const existingDoc = existingAb ? await gunzipJson(existingAb).catch(() => null) : null;

    const groups = mergeDayRecordGroups(existingDoc, stagedRows);
    const systemEvents = await collectDaySystemEvents(db, logDate);
    const sysCount =
      (systemEvents.adminAudits?.length || 0) +
      (systemEvents.emailSummary?.total || 0) +
      (systemEvents.retrySummary?.total || 0);
    const summary = computeDaySummary(groups, sysCount);
    const sealedAt = new Date(nowMs).toISOString();
    const sealedAtEat = formatEatStamp(nowMs);

    const docBody = {
      schemaVersion: 1,
      logDate,
      timezone: 'Africa/Dar_es_Salaam',
      sealedAt,
      sealedAtEat,
      sealTrigger: trigger,
      summary,
      groups,
      systemEvents,
    };
    const sha256 = buildArchiveDocCanonicalDigest(docBody);
    const fullDoc = {
      ...docBody,
      integrity: { algorithm: 'sha256', sha256 },
    };

    const compressed = await gzipJson(fullDoc);
    const metadata = {
      logDate,
      sealedAt,
      sealedAtEat,
      sealTrigger: String(trigger).slice(0, 32),
      totalRecords: summary.totalRecords,
      completedCount: summary.completedCount,
      cancelledCount: summary.cancelledCount,
      expiredCount: summary.expiredCount,
      systemEventsCount: summary.systemEventsCount,
      completedRevenueTzs: summary.completedRevenueTzs,
      byBranch: {
        d: summary.byBranch.dodoma.completed + summary.byBranch.dodoma.cancelled + summary.byBranch.dodoma.expired,
        m: summary.byBranch.mbeya.completed + summary.byBranch.mbeya.cancelled + summary.byBranch.mbeya.expired,
        r: summary.byBranch.dar.completed + summary.byBranch.dar.cancelled + summary.byBranch.dar.expired,
      },
      rawBytes: compressed.rawBytes,
      storedBytes: compressed.storedBytes,
      sha256: sha256.slice(0, 24),
      encoding: compressed.encoding,
    };

    await kv.put(`${ARCHIVE_LOG_PREFIX}${logDate}`, compressed.bytes, { metadata });

    // Remove strictly the staged booking_refs we just sealed so any concurrent insert survives safely
    const refsToDelete = stagedRows.map(r => String(r.booking_ref || '')).filter(Boolean);
    for (let i = 0; i < refsToDelete.length; i += 40) {
      const chunk = refsToDelete.slice(i, i + 40);
      const stmts = chunk.map(ref =>
        db.prepare('DELETE FROM archive_day_buffer WHERE log_date = ? AND booking_ref = ?').bind(logDate, ref)
      );
      if (typeof db.batch === 'function') await db.batch(stmts);
      else for (const s of stmts) await s.run();
    }

    deletedDatesSet.delete(logDate);
    sealedDays.push({
      logDate,
      totalRecords: summary.totalRecords,
      completedCount: summary.completedCount,
      cancelledCount: summary.cancelledCount,
      expiredCount: summary.expiredCount,
      completedRevenueTzs: summary.completedRevenueTzs,
      rawBytes: compressed.rawBytes,
      storedBytes: compressed.storedBytes,
      sha256,
    });
  }

  if (sealedDays.length > 0 || (includeToday && forceEmptyToday)) {
    const sealedToday = sortedDates.includes(todayEat) || Boolean(includeToday && forceEmptyToday);
    await writeArchiveMeta(kv, {
      ...(sealedToday ? { lastAutoSealedDate: todayEat } : {}),
      lastSealedAt: new Date(nowMs).toISOString(),
      lastTrigger: trigger,
      deletedDates: [...deletedDatesSet].slice(-60),
    });
  }

  return { ok: true, sealedDays };
}

export async function listArchiveLogs(kv) {
  if (!kv) {
    return {
      kvBound: false,
      capacityBytes: ARCHIVE_CAPACITY_BYTES,
      storageBytes: 0,
      rawBytes: 0,
      usagePercent: 0,
      warningLevel: 'none',
      totalSealedDays: 0,
      totalArchivedRecords: 0,
      totalCompleted: 0,
      totalCancelled: 0,
      totalExpired: 0,
      totalRevenueTzs: 0,
      avgDailyBytes: 0,
      estimatedDaysRemaining: null,
      estimatedYearsRemaining: null,
      meta: {},
      days: [],
    };
  }

  const keys = [];
  let cursor;
  let guard = 0;
  do {
    const res = await kv.list({ prefix: ARCHIVE_LOG_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const k of res?.keys || []) keys.push(k);
    cursor = res?.list_complete ? undefined : res?.cursor;
    guard += 1;
  } while (cursor && guard < 25);

  const days = [];
  let storageBytes = 0;
  let rawBytes = 0;
  let totalArchivedRecords = 0;
  let totalCompleted = 0;
  let totalCancelled = 0;
  let totalExpired = 0;
  let totalRevenueTzs = 0;

  for (const k of keys) {
    const logDate = String(k.name || '').slice(ARCHIVE_LOG_PREFIX.length);
    if (!ISO_DATE_RE.test(logDate)) continue;
    const m = k.metadata && typeof k.metadata === 'object' ? k.metadata : {};
    const sb = Number(m.storedBytes || 0);
    const rb = Number(m.rawBytes || sb);
    const tot = Number(m.totalRecords || 0);
    const cmp = Number(m.completedCount || 0);
    const can = Number(m.cancelledCount || 0);
    const exp = Number(m.expiredCount || 0);
    const rev = Number(m.completedRevenueTzs || 0);

    storageBytes += sb;
    rawBytes += rb;
    totalArchivedRecords += tot;
    totalCompleted += cmp;
    totalCancelled += can;
    totalExpired += exp;
    totalRevenueTzs += rev;

    days.push({
      logDate,
      sealedAt: m.sealedAt || null,
      sealedAtEat: m.sealedAtEat || null,
      sealTrigger: m.sealTrigger || 'scheduled',
      totalRecords: tot,
      completedCount: cmp,
      cancelledCount: can,
      expiredCount: exp,
      systemEventsCount: Number(m.systemEventsCount || 0),
      completedRevenueTzs: rev,
      byBranch: m.byBranch || { d: 0, m: 0, r: 0 },
      rawBytes: rb,
      storedBytes: sb,
      sha256: m.sha256 || '',
      encoding: m.encoding || 'gzip',
    });
  }

  days.sort((a, b) => b.logDate.localeCompare(a.logDate));

  const usagePercent = Number(((storageBytes / ARCHIVE_CAPACITY_BYTES) * 100).toFixed(4));
  const warningLevel =
    usagePercent >= ARCHIVE_CRITICAL_PERCENT
      ? 'critical'
      : usagePercent >= ARCHIVE_WARN_PERCENT
        ? 'warning'
        : 'healthy';
  const avgDailyBytes = days.length > 0 ? Math.max(1, Math.round(storageBytes / days.length)) : 0;
  const remainingBytes = Math.max(0, ARCHIVE_CAPACITY_BYTES - storageBytes);
  const estimatedDaysRemaining = avgDailyBytes > 0 ? Math.floor(remainingBytes / avgDailyBytes) : null;
  const estimatedYearsRemaining = estimatedDaysRemaining !== null ? Math.round((estimatedDaysRemaining / 365.25) * 10) / 10 : null;
  const meta = await readArchiveMeta(kv);

  return {
    kvBound: true,
    capacityBytes: ARCHIVE_CAPACITY_BYTES,
    storageBytes,
    rawBytes,
    usagePercent,
    warningLevel,
    warnThresholdPercent: ARCHIVE_WARN_PERCENT,
    criticalThresholdPercent: ARCHIVE_CRITICAL_PERCENT,
    totalSealedDays: days.length,
    totalArchivedRecords,
    totalCompleted,
    totalCancelled,
    totalExpired,
    totalRevenueTzs,
    avgDailyBytes,
    estimatedDaysRemaining,
    estimatedYearsRemaining,
    meta,
    days,
  };
}

function recordMatchesFilters(rec, { type = 'all', branch = 'all', q = '' } = {}) {
  if (!rec) return false;
  if (type && type !== 'all' && rec.recordType !== type) return false;
  if (branch && branch !== 'all') {
    const want = normalizeBranchSlug(branch, branch);
    const got = normalizeBranchSlug(rec.hotelSlug, rec.hotelId);
    if (got !== want) return false;
  }
  if (q) {
    const needle = String(q).toLowerCase();
    const hay = [
      rec.bookingRef,
      rec.guestName,
      rec.guestPhone,
      rec.guestEmail,
      rec.roomName,
      rec.hotelName,
      rec.cancelSource,
      rec.cancelNote,
      rec.folioSummary?.invoiceNumber,
    ];
    if (!hay.some(v => String(v || '').toLowerCase().includes(needle))) return false;
  }
  return true;
}

export async function getArchiveDayLog(kv, logDate, filters = {}) {
  if (!kv) return { ok: false, status: 503, code: 'ARCHIVE_KV_UNBOUND', error: 'Archive KV storage is not bound.' };
  if (!ISO_DATE_RE.test(String(logDate || ''))) {
    return { ok: false, status: 400, code: 'INVALID_DATE', error: 'Date must use YYYY-MM-DD format.' };
  }
  const ab = await kv.get(`${ARCHIVE_LOG_PREFIX}${logDate}`, 'arrayBuffer');
  if (!ab) {
    return { ok: false, status: 404, code: 'ARCHIVE_DAY_NOT_FOUND', error: `No archived daily log found for ${logDate}.` };
  }
  const doc = await gunzipJson(ab);
  if (!doc) {
    return { ok: false, status: 500, code: 'ARCHIVE_CORRUPT', error: `Unable to decompress archived log for ${logDate}.` };
  }
  const hasFilter = (filters.type && filters.type !== 'all') || (filters.branch && filters.branch !== 'all') || Boolean(filters.q);
  if (!hasFilter) {
    return { ok: true, log: doc };
  }
  const filteredGroups = {
    completed: (doc.groups?.completed || []).filter(r => recordMatchesFilters(r, filters)),
    cancelled: (doc.groups?.cancelled || []).filter(r => recordMatchesFilters(r, filters)),
    expired: (doc.groups?.expired || []).filter(r => recordMatchesFilters(r, filters)),
  };
  return {
    ok: true,
    filtered: true,
    log: {
      ...doc,
      groups: filteredGroups,
    },
  };
}

export async function searchArchiveLogs(
  kv,
  db,
  { from = '', to = '', type = 'all', branch = 'all', q = '', includeStaging = true, limit = 100, nowMs = Date.now() } = {}
) {
  const maxResults = Math.max(1, Math.min(300, Number(limit) || 100));
  const results = [];
  let daysScanned = 0;

  if (includeStaging && db) {
    const staging = await getArchiveStagingSummary(db, nowMs, { includeRecords: true });
    if (!from || staging.todayEat >= from) {
      if (!to || staging.todayEat <= to) {
        for (const rec of staging.records || []) {
          if (recordMatchesFilters(rec, { type, branch, q })) {
            results.push({ logDate: staging.todayEat, source: 'today_staging', ...rec });
            if (results.length >= maxResults) break;
          }
        }
      }
    }
  }

  if (kv && results.length < maxResults) {
    const list = await listArchiveLogs(kv);
    const matchingDays = (list.days || []).filter(d => {
      if (from && d.logDate < from) return false;
      if (to && d.logDate > to) return false;
      return true;
    }).slice(0, 90);

    for (const day of matchingDays) {
      if (results.length >= maxResults) break;
      daysScanned += 1;
      const ab = await kv.get(`${ARCHIVE_LOG_PREFIX}${day.logDate}`, 'arrayBuffer');
      if (!ab) continue;
      const doc = await gunzipJson(ab).catch(() => null);
      if (!doc?.groups) continue;
      for (const t of RECORD_TYPES) {
        for (const rec of doc.groups[t] || []) {
          if (recordMatchesFilters(rec, { type, branch, q })) {
            results.push({ logDate: day.logDate, source: 'sealed_kv', ...rec });
            if (results.length >= maxResults) break;
          }
        }
        if (results.length >= maxResults) break;
      }
    }
  }

  return {
    ok: true,
    totalMatched: results.length,
    daysScanned,
    results,
  };
}

export async function deleteArchiveDayLog(kv, db, logDate, { includeStaging = false } = {}) {
  if (!kv) return { ok: false, status: 503, code: 'ARCHIVE_KV_UNBOUND', error: 'Archive KV storage is not bound.' };
  if (!ISO_DATE_RE.test(String(logDate || ''))) {
    return { ok: false, status: 400, code: 'INVALID_DATE', error: 'Date must use YYYY-MM-DD format.' };
  }

  const existed = Boolean(await kv.get(`${ARCHIVE_LOG_PREFIX}${logDate}`, 'arrayBuffer'));
  await kv.delete(`${ARCHIVE_LOG_PREFIX}${logDate}`);

  let clearedStaging = 0;
  if (includeStaging && db) {
    try {
      const res = await db.prepare('DELETE FROM archive_day_buffer WHERE log_date = ?').bind(logDate).run();
      clearedStaging = Number(res?.meta?.changes || 0);
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }
  }

  const meta = await readArchiveMeta(kv);
  const deletedDates = [...new Set([...(Array.isArray(meta.deletedDates) ? meta.deletedDates : []), logDate])].slice(-60);
  await writeArchiveMeta(kv, { deletedDates, lastDeletedDayAt: new Date().toISOString() });

  return { ok: true, deleted: existed || clearedStaging > 0, logDate, clearedStaging };
}

export async function deleteArchiveRecord(kv, logDate, bookingRef) {
  if (!kv) return { ok: false, status: 503, code: 'ARCHIVE_KV_UNBOUND', error: 'Archive KV storage is not bound.' };
  if (!ISO_DATE_RE.test(String(logDate || ''))) {
    return { ok: false, status: 400, code: 'INVALID_DATE', error: 'Date must use YYYY-MM-DD format.' };
  }
  const targetRef = String(bookingRef || '').trim().toUpperCase();
  if (!targetRef) {
    return { ok: false, status: 400, code: 'MISSING_REF', error: 'Booking reference is required.' };
  }

  const ab = await kv.get(`${ARCHIVE_LOG_PREFIX}${logDate}`, 'arrayBuffer');
  if (!ab) {
    return { ok: false, status: 404, code: 'ARCHIVE_DAY_NOT_FOUND', error: `No archived daily log found for ${logDate}.` };
  }
  const doc = await gunzipJson(ab);
  if (!doc?.groups) {
    return { ok: false, status: 500, code: 'ARCHIVE_CORRUPT', error: 'Corrupt archive day log.' };
  }

  let removed = false;
  const nextGroups = { completed: [], cancelled: [], expired: [] };
  for (const t of RECORD_TYPES) {
    for (const r of doc.groups[t] || []) {
      if (String(r?.bookingRef || '').toUpperCase() === targetRef) {
        removed = true;
      } else {
        nextGroups[t].push(r);
      }
    }
  }
  if (!removed) {
    return { ok: false, status: 404, code: 'RECORD_NOT_FOUND', error: `Booking ${targetRef} was not found in log ${logDate}.` };
  }

  const sysCount =
    (doc.systemEvents?.adminAudits?.length || 0) +
    (doc.systemEvents?.emailSummary?.total || 0) +
    (doc.systemEvents?.retrySummary?.total || 0);
  const summary = computeDaySummary(nextGroups, sysCount);
  const updatedAt = new Date().toISOString();
  const docBody = {
    schemaVersion: doc.schemaVersion || 1,
    logDate,
    timezone: doc.timezone || 'Africa/Dar_es_Salaam',
    sealedAt: doc.sealedAt || updatedAt,
    sealedAtEat: doc.sealedAtEat || formatEatStamp(Date.now()),
    sealTrigger: doc.sealTrigger || 'scheduled',
    lastModifiedAt: updatedAt,
    summary,
    groups: nextGroups,
    systemEvents: doc.systemEvents || {},
  };
  const sha256 = buildArchiveDocCanonicalDigest(docBody);
  const fullDoc = { ...docBody, integrity: { algorithm: 'sha256', sha256 } };
  const compressed = await gzipJson(fullDoc);
  const metadata = {
    logDate,
    sealedAt: fullDoc.sealedAt,
    sealedAtEat: fullDoc.sealedAtEat,
    sealTrigger: String(fullDoc.sealTrigger).slice(0, 32),
    totalRecords: summary.totalRecords,
    completedCount: summary.completedCount,
    cancelledCount: summary.cancelledCount,
    expiredCount: summary.expiredCount,
    systemEventsCount: summary.systemEventsCount,
    completedRevenueTzs: summary.completedRevenueTzs,
    byBranch: {
      d: summary.byBranch.dodoma.completed + summary.byBranch.dodoma.cancelled + summary.byBranch.dodoma.expired,
      m: summary.byBranch.mbeya.completed + summary.byBranch.mbeya.cancelled + summary.byBranch.mbeya.expired,
      r: summary.byBranch.dar.completed + summary.byBranch.dar.cancelled + summary.byBranch.dar.expired,
    },
    rawBytes: compressed.rawBytes,
    storedBytes: compressed.storedBytes,
    sha256: sha256.slice(0, 24),
    encoding: compressed.encoding,
  };

  await kv.put(`${ARCHIVE_LOG_PREFIX}${logDate}`, compressed.bytes, { metadata });
  return {
    ok: true,
    deleted: true,
    logDate,
    bookingRef: targetRef,
    remainingRecords: summary.totalRecords,
    summary,
  };
}

export async function exportArchiveBundle(kv, { from = '', to = '', dates = null, encryptSecret = '' } = {}) {
  if (!kv) return { ok: false, status: 503, code: 'ARCHIVE_KV_UNBOUND', error: 'Archive KV storage is not bound.' };
  const list = await listArchiveLogs(kv);
  const dateFilterSet = Array.isArray(dates) && dates.length ? new Set(dates) : null;
  const targetDays = (list.days || [])
    .filter(d => {
      if (dateFilterSet && !dateFilterSet.has(d.logDate)) return false;
      if (from && d.logDate < from) return false;
      if (to && d.logDate > to) return false;
      return true;
    })
    .sort((a, b) => a.logDate.localeCompare(b.logDate));

  const logs = [];
  let totalRecords = 0;
  let totalRawBytes = 0;
  let totalStoredBytes = 0;

  for (const day of targetDays) {
    const ab = await kv.get(`${ARCHIVE_LOG_PREFIX}${day.logDate}`, 'arrayBuffer');
    if (!ab) continue;
    const doc = await gunzipJson(ab).catch(() => null);
    if (!doc) continue;
    logs.push(doc);
    totalRecords += Number(doc.summary?.totalRecords || 0);
    totalRawBytes += Number(day.rawBytes || 0);
    totalStoredBytes += Number(day.storedBytes || 0);
  }

  const logsDigest = crypto.createHash('sha256').update(JSON.stringify(logs), 'utf8').digest('hex');
  const bundle = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    source: 'ilongostan-archive-vault',
    daysCount: logs.length,
    totalRecords,
    totalRawBytes,
    totalStoredBytes,
    bundleSha256: logsDigest,
    logs,
  };

  if (encryptSecret) {
    return {
      ok: true,
      encrypted: true,
      bundle: encryptVaultPayload(bundle, encryptSecret),
    };
  }
  return { ok: true, encrypted: false, bundle };
}

export async function wipeArchiveVault(kv, { upToDate = '', dates = null, expectedBundleSha256 = '' } = {}) {
  if (!kv) return { ok: false, status: 503, code: 'ARCHIVE_KV_UNBOUND', error: 'Archive KV storage is not bound.' };
  const list = await listArchiveLogs(kv);
  const dateFilterSet = Array.isArray(dates) && dates.length ? new Set(dates) : null;
  const targetDays = (list.days || [])
    .filter(d => {
      if (dateFilterSet && !dateFilterSet.has(d.logDate)) return false;
      if (upToDate && d.logDate > upToDate) return false;
      return true;
    })
    .sort((a, b) => a.logDate.localeCompare(b.logDate));

  if (expectedBundleSha256) {
    const checkExport = await exportArchiveBundle(kv, {
      to: upToDate,
      dates: targetDays.map(d => d.logDate),
    });
    if (!checkExport.ok || checkExport.bundle?.bundleSha256 !== expectedBundleSha256) {
      return {
        ok: false,
        status: 409,
        code: 'ARCHIVE_DIGEST_MISMATCH',
        error: 'Cloud archive changed since your export. Export a fresh backup before wiping.',
        currentBundleSha256: checkExport.bundle?.bundleSha256 || '',
      };
    }
  }

  const deletedDates = [];
  for (const day of targetDays) {
    await kv.delete(`${ARCHIVE_LOG_PREFIX}${day.logDate}`);
    deletedDates.push(day.logDate);
  }

  const meta = await readArchiveMeta(kv);
  const prevDeleted = Array.isArray(meta.deletedDates) ? meta.deletedDates : [];
  await writeArchiveMeta(kv, {
    lastWipedAt: new Date().toISOString(),
    lastWipedCount: deletedDates.length,
    deletedDates: [...new Set([...prevDeleted, ...deletedDates])].slice(-60),
  });

  return {
    ok: true,
    deletedDaysCount: deletedDates.length,
    deletedDates,
  };
}

export async function purgeEntireArchiveVault(kv) {
  if (!kv) {
    return {
      ok: true,
      kvBound: false,
      deletedKeysCount: 0,
      deletedLogDaysCount: 0,
      metaCleared: false,
    };
  }
  const allKeys = [];
  let cursor;
  let guard = 0;
  do {
    const res = await kv.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const k of res?.keys || []) {
      if (k?.name) allKeys.push(String(k.name));
    }
    cursor = res?.list_complete ? undefined : res?.cursor;
    guard += 1;
  } while (cursor && guard < 100);

  let deletedLogDaysCount = 0;
  let metaCleared = false;
  for (const name of allKeys) {
    await kv.delete(name);
    if (name.startsWith(ARCHIVE_LOG_PREFIX)) deletedLogDaysCount += 1;
    if (name === ARCHIVE_META_KEY) metaCleared = true;
  }
  if (!metaCleared) {
    await kv.delete(ARCHIVE_META_KEY).catch(() => {});
    metaCleared = true;
  }

  return {
    ok: true,
    kvBound: true,
    deletedKeysCount: allKeys.length,
    deletedLogDaysCount,
    metaCleared,
  };
}
