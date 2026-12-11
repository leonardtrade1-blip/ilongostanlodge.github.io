import crypto from 'node:crypto';
import { MEMBERSHIP_REQUIRED_STAYS } from './bookingPolicy.js';

export function hashGuestEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !clean.includes('@')) return '';
  return crypto.createHash('sha256').update(clean, 'utf8').digest('hex');
}

export function hashGuestPhone(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (digits.length < 7) return '';
  const tail9 = digits.slice(-9);
  return crypto.createHash('sha256').update(tail9, 'utf8').digest('hex');
}

export function buildRecordCompletedStayStatement(db, row = {}, nowMs = Date.now(), source = 'pms_checkout') {
  if (!db || !row) return null;
  const bookingRef = String(row.booking_ref || row.bookingRef || '').trim().toUpperCase();
  if (!bookingRef) return null;

  const guestUid = String(row.guest_uid || row.guestUid || '').trim() || null;
  const emailHash = hashGuestEmail(row.guest_email || row.guestEmail || '') || null;
  const phoneHash = hashGuestPhone(row.guest_phone || row.guestPhone || '') || null;
  if (!guestUid && !emailHash && !phoneHash) return null;

  const hotelId = String(row.hotel_id || row.hotelId || 'lodge3').trim();
  const nights = Math.max(1, Math.min(365, Math.round(Number(row.nights || 1) || 1)));
  const checkInDate = String(row.check_in_date || row.checkInDate || '').trim();
  const checkOutDate = String(row.check_out_date || row.checkOutDate || '').trim();
  const completedAt = String(row.checked_out_at || row.checkedOutAt || new Date(nowMs).toISOString()).trim();

  return db.prepare(
    `INSERT OR IGNORE INTO guest_completed_stays(
       booking_ref, guest_uid, guest_email_hash, guest_phone_hash,
       hotel_id, nights, check_in_date, check_out_date, completed_at, source
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    bookingRef,
    guestUid,
    emailHash,
    phoneHash,
    hotelId,
    nights,
    checkInDate,
    checkOutDate,
    completedAt,
    String(source || 'pms_checkout').slice(0, 40)
  );
}

export async function recordCompletedStay(db, row = {}, nowMs = Date.now(), source = 'pms_checkout') {
  const stmt = buildRecordCompletedStayStatement(db, row, nowMs, source);
  if (!stmt) return { recorded: false };
  try {
    const res = await stmt.run();
    return { recorded: Number(res?.meta?.changes || 0) > 0 };
  } catch (err) {
    if (/no such table/i.test(String(err?.message || err || ''))) {
      return { recorded: false, skippedMissingTable: true };
    }
    throw err;
  }
}

export function buildEmptyMembershipStatus(threshold = MEMBERSHIP_REQUIRED_STAYS) {
  const cleanThreshold = Math.max(1, Math.round(Number(threshold) || MEMBERSHIP_REQUIRED_STAYS));
  return {
    isMember: false,
    tier: 'standard',
    completedStays: 0,
    completedBookingsCount: 0,
    threshold: cleanThreshold,
    staysRemaining: cleanThreshold,
    progressPercent: 0,
    ruleSummary: `Earn Member status after ${cleanThreshold} completed stays (1 completed day = 1 stay).`,
  };
}

export async function getGuestMembershipStatus(
  db,
  { uid = '', email = '', emailVerified = false, threshold = MEMBERSHIP_REQUIRED_STAYS } = {}
) {
  const cleanThreshold = Math.max(1, Math.round(Number(threshold) || MEMBERSHIP_REQUIRED_STAYS));
  const cleanUid = String(uid || '').trim();
  const cleanEmail = emailVerified ? String(email || '').trim().toLowerCase() : '';
  const emailHash = cleanEmail ? hashGuestEmail(cleanEmail) : '';

  if (!db || (!cleanUid && !emailHash)) {
    return buildEmptyMembershipStatus(cleanThreshold);
  }

  const queries = [];
  if (cleanUid) {
    queries.push(
      db.prepare('SELECT booking_ref, nights, hotel_id, check_in_date, check_out_date, completed_at FROM guest_completed_stays WHERE guest_uid = ? LIMIT 500')
        .bind(cleanUid).all().catch(() => ({ results: [] }))
    );
    queries.push(
      db.prepare("SELECT booking_ref, nights, hotel_id, check_in_date, check_out_date, checked_out_at AS completed_at FROM bookings WHERE guest_uid = ? AND status = 'checked_out' LIMIT 200")
        .bind(cleanUid).all().catch(() => ({ results: [] }))
    );
  }
  if (emailHash) {
    queries.push(
      db.prepare('SELECT booking_ref, nights, hotel_id, check_in_date, check_out_date, completed_at FROM guest_completed_stays WHERE guest_email_hash = ? LIMIT 500')
        .bind(emailHash).all().catch(() => ({ results: [] }))
    );
    queries.push(
      db.prepare("SELECT booking_ref, nights, hotel_id, check_in_date, check_out_date, checked_out_at AS completed_at FROM bookings WHERE LOWER(guest_email) = ? AND status = 'checked_out' LIMIT 200")
        .bind(cleanEmail).all().catch(() => ({ results: [] }))
    );
  }

  const resultSets = await Promise.all(queries);
  const byRef = new Map();
  for (const res of resultSets) {
    for (const row of res?.results || []) {
      const ref = String(row?.booking_ref || '').trim().toUpperCase();
      if (!ref || byRef.has(ref)) continue;
      byRef.set(ref, {
        bookingRef: ref,
        nights: Math.max(1, Math.round(Number(row.nights || 1) || 1)),
        hotelId: String(row.hotel_id || ''),
        checkInDate: String(row.check_in_date || ''),
        checkOutDate: String(row.check_out_date || ''),
        completedAt: String(row.completed_at || ''),
      });
    }
  }

  let completedStays = 0;
  for (const entry of byRef.values()) {
    completedStays += entry.nights;
  }

  const isMember = completedStays >= cleanThreshold;
  return {
    isMember,
    tier: isMember ? 'member' : 'standard',
    completedStays,
    completedBookingsCount: byRef.size,
    threshold: cleanThreshold,
    staysRemaining: Math.max(0, cleanThreshold - completedStays),
    progressPercent: Math.min(100, Math.round((completedStays / cleanThreshold) * 100)),
    ruleSummary: `Earn Member status after ${cleanThreshold} completed stays (1 completed day = 1 stay).`,
  };
}

export async function getAdminMembersSummary(db, threshold = MEMBERSHIP_REQUIRED_STAYS) {
  const cleanThreshold = Math.max(1, Math.round(Number(threshold) || MEMBERSHIP_REQUIRED_STAYS));
  if (!db) {
    return {
      threshold: cleanThreshold,
      totalCompletedStaysRows: 0,
      totalCompletedNights: 0,
      qualifiedMembersCount: 0,
      recentCompletedStays: [],
    };
  }
  try {
    const res = await db.prepare(
      `SELECT booking_ref, guest_uid, guest_email_hash, guest_phone_hash, hotel_id, nights, check_in_date, check_out_date, completed_at
       FROM guest_completed_stays
       ORDER BY completed_at DESC LIMIT 1000`
    ).all();
    const rows = res?.results || [];
    const totalsByGuest = new Map();
    let totalCompletedNights = 0;
    for (const r of rows) {
      const nights = Math.max(1, Math.round(Number(r.nights || 1) || 1));
      totalCompletedNights += nights;
      const key = r.guest_uid ? `u:${r.guest_uid}` : (r.guest_email_hash ? `e:${r.guest_email_hash}` : (r.guest_phone_hash ? `p:${r.guest_phone_hash}` : `ref:${r.booking_ref}`));
      totalsByGuest.set(key, (totalsByGuest.get(key) || 0) + nights);
    }
    let qualifiedMembersCount = 0;
    for (const total of totalsByGuest.values()) {
      if (total >= cleanThreshold) qualifiedMembersCount += 1;
    }
    return {
      threshold: cleanThreshold,
      totalCompletedStaysRows: rows.length,
      totalCompletedNights,
      qualifiedMembersCount,
      recentCompletedStays: rows.slice(0, 25).map(r => ({
        bookingRef: r.booking_ref,
        hotelId: r.hotel_id,
        nights: Math.max(1, Math.round(Number(r.nights || 1) || 1)),
        checkInDate: r.check_in_date,
        checkOutDate: r.check_out_date,
        completedAt: r.completed_at,
        hasAccount: Boolean(r.guest_uid || r.guest_email_hash),
      })),
    };
  } catch {
    return {
      threshold: cleanThreshold,
      totalCompletedStaysRows: 0,
      totalCompletedNights: 0,
      qualifiedMembersCount: 0,
      recentCompletedStays: [],
    };
  }
}
