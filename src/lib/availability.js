const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PAYMENT_STATES = new Set(['unpaid', 'partial', 'paid']);
const CANCEL_SOURCES = new Set(['guest_online', 'guest_via_reception', 'hotel_cancel', 'hotel_delete']);

export const HOTEL_TIMEZONE_OFFSET_HOURS = 3;
export const BUSINESS_DAY_CUTOFF_HOUR_EAT = 6;
export const STANDARD_CHECK_IN_TIME = '13:00';
export const STANDARD_CHECK_OUT_TIME = '10:00';

export function safeJsonParse(raw, fallback = []) {
  try {
    const parsed = JSON.parse(raw || '');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function todayUtcIso(nowMs = Date.now()) {
  const ms = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ms).toISOString().slice(0, 10);
}

export function todayEatIso(nowMs = Date.now()) {
  const ms = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ms + HOTEL_TIMEZONE_OFFSET_HOURS * 3600_000).toISOString().slice(0, 10);
}

/**
 * Returns the active hotel business day in East Africa Time (UTC+3),
 * rolling over at 06:00 EAT (so 00:00–05:59 EAT belongs to yesterday's business day).
 */
export function hotelBusinessDayEatIso(nowMs = Date.now()) {
  const ms = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ms + (HOTEL_TIMEZONE_OFFSET_HOURS - BUSINESS_DAY_CUTOFF_HOUR_EAT) * 3600_000)
    .toISOString()
    .slice(0, 10);
}

export function getHotelBusinessDayInfo(nowMs = Date.now()) {
  const ms = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const eatDate = new Date(ms + HOTEL_TIMEZONE_OFFSET_HOURS * 3600_000);
  const calendarDateEat = eatDate.toISOString().slice(0, 10);
  const eatHour = eatDate.getUTCHours();
  const eatMinute = eatDate.getUTCMinutes();
  const eatTime = `${String(eatHour).padStart(2, '0')}:${String(eatMinute).padStart(2, '0')}`;
  const businessDay = hotelBusinessDayEatIso(ms);
  return {
    businessDay,
    nextBusinessDay: addDaysIso(businessDay, 1),
    calendarDateEat,
    eatTime,
    eatHour,
    eatMinute,
    isLateNightWindow: businessDay < calendarDateEat,
    cutoffTimeEat: '06:00',
    checkInTimeEat: STANDARD_CHECK_IN_TIME,
    checkOutTimeEat: STANDARD_CHECK_OUT_TIME,
    serverNowMs: ms,
  };
}

/**
 * Returns situational late-night booking info strictly for bookings created past midnight
 * (00:00-05:59 EAT before the 06:00 EAT hotel business-day rollover). Returns null otherwise.
 */
export function getBookingLateNightInfo(booking) {
  if (!booking || typeof booking !== 'object') return null;
  const rawCreated = booking.createdAt ?? booking.created_at ?? '';
  const createdMs = typeof rawCreated === 'number' ? rawCreated : Date.parse(String(rawCreated || '').trim());
  if (!Number.isFinite(createdMs)) return null;

  const createdInfo = getHotelBusinessDayInfo(createdMs);
  if (!createdInfo.isLateNightWindow) return null;

  const checkInDate = String(booking.checkInDate ?? booking.check_in_date ?? '').trim() || createdInfo.businessDay;
  const checkOutDate = String(booking.checkOutDate ?? booking.check_out_date ?? '').trim() || addDaysIso(checkInDate, 1);
  const isSameDayImmediate = Boolean(checkInDate && checkInDate === createdInfo.businessDay);

  if (isSameDayImmediate) {
    return {
      isLateNightBooking: true,
      isSameDayImmediate: true,
      bookedTimeEat: createdInfo.eatTime,
      businessDay: createdInfo.businessDay,
      calendarDateEat: createdInfo.calendarDateEat,
      checkInDate,
      checkOutDate,
      title: 'Late-Night Same-Day Booking (until 06:00 EAT)',
      message: `Bookings made before 06:00 EAT (${createdInfo.eatTime} EAT) count for the ${checkInDate} hotel day with immediate room entry. Check-out stays ${checkOutDate} at 10:00 EAT.`,
      shortPdfNote: `Booked at ${createdInfo.eatTime} EAT (before 06:00 EAT) for the ${checkInDate} hotel day with immediate room entry. Check-out stays ${checkOutDate} at 10:00 EAT.`,
    };
  }

  return {
    isLateNightBooking: true,
    isSameDayImmediate: false,
    bookedTimeEat: createdInfo.eatTime,
    businessDay: createdInfo.businessDay,
    calendarDateEat: createdInfo.calendarDateEat,
    checkInDate,
    checkOutDate,
    title: 'Late-Night Booking Info (Booked Past Midnight)',
    message: `Booked past midnight at ${createdInfo.eatTime} EAT. Standard check-in for ${checkInDate} opens at 13:00 EAT and check-out stays ${checkOutDate} at 10:00 EAT (immediate room entry before 06:00 EAT applies to the ${createdInfo.businessDay} hotel day).`,
    shortPdfNote: `Booked at ${createdInfo.eatTime} EAT (past midnight). Check-in for ${checkInDate} opens at 13:00 EAT; check-out stays ${checkOutDate} at 10:00 EAT.`,
  };
}

async function runBatchWithRetry(db, stmts, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await db.batch(stmts);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || '');
      const transient = /D1_ERROR|SQLITE_BUSY|SQLITE_LOCKED|database is locked|cannot start a transaction|Network connection lost|internal error|reset|timeout|temporarily/i.test(msg);
      if (!transient || i === attempts - 1) throw err;
      await new Promise(r => setTimeout(r, 65 * (i + 1)));
    }
  }
  throw lastErr;
}

export function addDaysIso(dateStr, days) {
  if (!ISO_DATE_RE.test(String(dateStr || ''))) return '';
  const dt = new Date(`${dateStr}T12:00:00Z`);
  if (!Number.isFinite(dt.getTime()) || dt.toISOString().slice(0, 10) !== dateStr) return '';
  dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
  return dt.toISOString().slice(0, 10);
}

export function expandStayDates(checkInDate, checkOutDate, maxNights = 60) {
  if (!ISO_DATE_RE.test(String(checkInDate || '')) || !ISO_DATE_RE.test(String(checkOutDate || ''))) return [];
  if (checkOutDate <= checkInDate) return [];
  const dates = [];
  let cursor = checkInDate;
  while (cursor < checkOutDate && dates.length <= maxNights) {
    dates.push(cursor);
    cursor = addDaysIso(cursor, 1);
    if (!cursor) return [];
  }
  if (dates.length === 0 || dates.length > maxNights || cursor !== checkOutDate) return [];
  return dates;
}

export function inferRoomTypeId(hotelId, room, existingRoomTypeById = new Map(), roomTypes = []) {
  const existing = existingRoomTypeById.get(String(room.id));
  if (existing) return existing;
  const price = Number(room.price || 0);
  const nameUpper = String(room.name || '').toUpperCase();

  if (hotelId === 'lodge3') {
    if (nameUpper.includes('840') || nameUpper.includes('740')) return 'lodge3-king';
    if (nameUpper.includes('830') || nameUpper.includes('730')) return 'lodge3-prince';
    if (price >= 70000) return 'lodge3-king';
    if (price >= 60000) return 'lodge3-queen';
    if (price >= 50000) return 'lodge3-executive';
    return 'lodge3-standard';
  }
  if (hotelId === 'lodge2') {
    if (price >= 35000) return 'lodge2-executive';
    if (price >= 30000) return 'lodge2-comfort';
    return 'lodge2-standard';
  }
  if (hotelId === 'lodge1') {
    if (price >= 50000) return 'lodge1-deluxe';
    if (price >= 45000) return 'lodge1-executive';
    return 'lodge1-standard';
  }
  const sorted = [...roomTypes].sort((a, b) => Math.abs(a.price_tzs - price) - Math.abs(b.price_tzs - price));
  return sorted[0]?.id || `${hotelId}-standard`;
}

/**
 * Queries indexed availability for a hotel over [checkInDate, checkOutDate).
 * Guardrail #1: Always uses composite indexes idx_avail_hotel_date / idx_avail_hotel_type_date.
 */
export async function queryHotelAvailability(db, hotelSlugOrId, checkInDate, checkOutDate, nowMs = Date.now(), { minCheckInDate = null, excludeBookingRef = '' } = {}) {
  const hotel = await db.prepare(
    'SELECT * FROM hotels WHERE slug = ? OR id = ? LIMIT 1'
  ).bind(hotelSlugOrId, hotelSlugOrId).first();
  if (!hotel) return null;

  const stayDates = expandStayDates(checkInDate, checkOutDate, 60);
  if (!stayDates.length) {
    throw Object.assign(new Error('Invalid date range (must be 1 to 60 nights)'), { status: 400, code: 'INVALID_DATE_RANGE' });
  }
  const nights = stayDates.length;
  const businessDayInfo = getHotelBusinessDayInfo(nowMs);
  const heatmapStart = (minCheckInDate && /^\d{4}-\d{2}-\d{2}$/.test(minCheckInDate))
    ? minCheckInDate
    : businessDayInfo.businessDay;

  const [tierRows, roomRows, busyRows, heatmapRows, syncRow] = await Promise.all([
    db.prepare('SELECT * FROM room_types WHERE hotel_id = ? ORDER BY sort_order ASC').bind(hotel.id).all(),
    db.prepare('SELECT id, hotel_id, room_type_id, name, floor, price_tzs, is_active, is_ooo FROM rooms WHERE hotel_id = ? AND is_active = 1 ORDER BY price_tzs ASC, name ASC').bind(hotel.id).all(),
    db.prepare(
      "SELECT DISTINCT room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available'"
    ).bind(hotel.id, checkInDate, checkOutDate).all(),
    db.prepare(
      "SELECT DISTINCT date, room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available' ORDER BY date ASC"
    ).bind(hotel.id, heatmapStart, addDaysIso(heatmapStart, 30)).all(),
    db.prepare('SELECT pms_epoch, pms_seq, business_day, last_synced_at, last_status FROM sync_state WHERE hotel_id = ?').bind(hotel.id).first(),
  ]);

  const busyIds = new Set((busyRows.results || []).map(r => String(r.room_id)));
  let currentRoomId = null;
  const cleanExcludeRef = String(excludeBookingRef || '').trim().toUpperCase();
  if (cleanExcludeRef) {
    const ownBooking = await db.prepare(
      "SELECT room_id, check_in_date, check_out_date FROM bookings WHERE hotel_id = ? AND booking_ref = ? AND status NOT IN ('cancelled', 'checked_out') LIMIT 1"
    ).bind(hotel.id, cleanExcludeRef).first().catch(() => null);
    if (ownBooking?.room_id) {
      currentRoomId = String(ownBooking.room_id);
      if (busyIds.has(currentRoomId)) {
        const [extBusy, otherOverlap] = await Promise.all([
          db.prepare(
            `SELECT 1 AS hit FROM availability_calendar
             WHERE hotel_id = ? AND room_id = ? AND date >= ? AND date < ? AND status != 'available'
               AND NOT (source_kind IN ('website_booking', 'booking') AND date >= ? AND date < ?)
             LIMIT 1`
          ).bind(hotel.id, currentRoomId, checkInDate, checkOutDate, ownBooking.check_in_date, ownBooking.check_out_date).first().catch(() => null),
          db.prepare(
            `SELECT 1 AS hit FROM bookings
             WHERE hotel_id = ? AND room_id = ? AND booking_ref != ? AND status NOT IN ('cancelled', 'checked_out')
               AND check_in_date < ? AND check_out_date > ?
             LIMIT 1`
          ).bind(hotel.id, currentRoomId, cleanExcludeRef, checkOutDate, checkInDate).first().catch(() => null),
        ]);
        if (!extBusy && !otherOverlap) {
          busyIds.delete(currentRoomId);
        }
      }
    }
  }
  const activeRooms = (roomRows.results || []);
  const bookableRoomIds = new Set(activeRooms.filter(r => !r.is_ooo).map(r => String(r.id)));
  const totalBookableRooms = bookableRoomIds.size;

  const tiers = (tierRows.results || []).map(tier => {
    const tierRooms = activeRooms.filter(r => r.room_type_id === tier.id);
    const availableRooms = tierRooms
      .filter(r => !r.is_ooo && !busyIds.has(String(r.id)))
      .map(r => ({
        id: r.id,
        name: r.name,
        floor: r.floor,
        priceTzs: Number(r.price_tzs),
        totalNightsTzs: Number(r.price_tzs) * nights,
      }));
    const allRooms = tierRooms.map(r => ({
      id: r.id,
      name: r.name,
      floor: r.floor,
      priceTzs: Number(r.price_tzs),
      available: !r.is_ooo && !busyIds.has(String(r.id)),
      isOoo: Boolean(r.is_ooo),
    }));
    return {
      id: tier.id,
      slug: tier.slug,
      name: tier.name,
      categoryLabel: tier.category_label,
      description: tier.description,
      priceTzs: Number(tier.price_tzs),
      totalNightsTzs: Number(tier.price_tzs) * nights,
      maxGuests: Number(tier.max_guests || 2),
      youtubeId: tier.youtube_id || '',
      features: safeJsonParse(tier.features_json, []),
      photos: safeJsonParse(tier.photos_json, []),
      totalRooms: tierRooms.length,
      availableCount: availableRooms.length,
      availableRooms,
      rooms: allRooms,
    };
  });

  const bookedCountByDate = new Map();
  for (const row of heatmapRows.results || []) {
    const rid = String(row.room_id || '');
    if (!bookableRoomIds.has(rid)) continue;
    const d = String(row.date || '');
    bookedCountByDate.set(d, (bookedCountByDate.get(d) || 0) + 1);
  }

  const heatmap = Array.from(bookedCountByDate.entries()).map(([date, bookedCount]) => ({
    date,
    bookedCount,
    availableCount: Math.max(0, totalBookableRooms - bookedCount),
  }));

  return {
    hotel: {
      id: hotel.id,
      slug: hotel.slug,
      name: hotel.name,
      city: hotel.city,
      address: hotel.address,
      phone: hotel.phone,
      whatsapp: hotel.whatsapp,
      email: hotel.email,
      tagline: hotel.tagline,
      description: hotel.description,
      mapEmbedUrl: hotel.map_embed_url,
      heroImage: hotel.hero_image,
      roomCount: Number(hotel.room_count),
      minPriceTzs: Number(hotel.min_price_tzs),
      maxPriceTzs: Number(hotel.max_price_tzs),
      badgeLabel: hotel.badge_label,
    },
    checkInDate,
    checkOutDate,
    nights,
    totalBookableRooms,
    totalAvailableCount: tiers.reduce((acc, t) => acc + t.availableCount, 0),
    tiers,
    heatmap,
    sync: syncRow || null,
    businessDayInfo,
    ...(currentRoomId ? { currentRoomId } : {}),
  };
}

/**
 * Reconciles a PMS snapshot into D1 `rooms`, `hotels`, and 90-day `availability_calendar` atomically.
 * Guards against out-of-order stale snapshots using monotonic `(epoch, seq)` ordering.
 */
export async function reconcileSnapshotToD1(db, snapshot, statusLabel = 'synced', options = {}) {
  if (!snapshot || !snapshot.lodgeId) return { ok: false, reason: 'INVALID_SNAPSHOT' };
  const hotelId = String(snapshot.lodgeId);
  const nowMs = Number.isFinite(Number(options?.nowMs)) ? Number(options.nowMs) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const windowStart = ISO_DATE_RE.test(String(snapshot.currentBusinessDay || ''))
    ? String(snapshot.currentBusinessDay)
    : hotelBusinessDayEatIso(nowMs);
  const windowEnd = addDaysIso(windowStart, 95);

  const [existingRoomsRes, existingTiersRes, curSync] = await Promise.all([
    db.prepare('SELECT id, room_type_id FROM rooms WHERE hotel_id = ?').bind(hotelId).all(),
    db.prepare('SELECT id, price_tzs FROM room_types WHERE hotel_id = ? ORDER BY sort_order ASC').bind(hotelId).all(),
    db.prepare('SELECT pms_epoch, pms_seq, business_day, last_status FROM sync_state WHERE hotel_id = ?').bind(hotelId).first(),
  ]);

  const inEpoch = Number(snapshot.epoch || 0);
  const inSeq = Number(snapshot.seq || 0);
  const curEpoch = Number(curSync?.pms_epoch || 0);
  const curSeq = Number(curSync?.pms_seq || 0);
  if (
    !options.force &&
    inEpoch > 0 &&
    curEpoch > 0 &&
    (inEpoch < curEpoch || (inEpoch === curEpoch && inSeq > 0 && curSeq > 0 && inSeq < curSeq))
  ) {
    return {
      ok: true,
      skipped: true,
      reason: 'stale_snapshot',
      hotelId,
      pmsEpoch: curEpoch,
      pmsSeq: curSeq,
    };
  }

  const hasUrgentStatusUpdate = Array.isArray(snapshot.websiteBookingStatuses)
    && snapshot.websiteBookingStatuses.some(s => {
      const st = String(s?.status || '').trim().toLowerCase();
      return st === 'cancelled' || st === 'checked_out' || st === 'checked_in';
    });

  // Cron heartbeat fast-path: skip expensive DELETE+INSERT batch when PMS (epoch, seq, business_day) is unchanged.
  if (
    !options.force &&
    !options.isWebhook &&
    !hasUrgentStatusUpdate &&
    inEpoch > 0 &&
    inSeq > 0 &&
    curEpoch === inEpoch &&
    curSeq === inSeq &&
    curSync?.business_day === windowStart &&
    curSync?.last_status &&
    curSync.last_status !== 'degraded' &&
    curSync.last_status !== 'seeded' &&
    curSync.last_status !== 'booking_locked'
  ) {
    await db.prepare(
      'UPDATE sync_state SET last_synced_at = ?, last_status = ?, last_error = NULL WHERE hotel_id = ?'
    ).bind(nowIso, statusLabel, hotelId).run();
    return {
      ok: true,
      unchanged: true,
      hotelId,
      roomsSynced: 0,
      busyCells: 0,
      pmsEpoch: curEpoch,
      pmsSeq: curSeq,
    };
  }

  const existingTierByRoom = new Map((existingRoomsRes.results || []).map(r => [String(r.id), String(r.room_type_id)]));
  const roomTypes = existingTiersRes.results || [];
  const pmsRooms = Array.isArray(snapshot.rooms) ? snapshot.rooms : [];

  const statements = [];
  const roomTypeByRoom = new Map(existingTierByRoom);

  if (pmsRooms.length > 0) {
    const incomingIds = new Set(pmsRooms.map(r => String(r.id)));
    for (const oldRow of existingRoomsRes.results || []) {
      if (!incomingIds.has(String(oldRow.id))) {
        statements.push(
          db.prepare('UPDATE rooms SET is_active = 0, updated_at = ? WHERE id = ? AND hotel_id = ?').bind(nowIso, oldRow.id, hotelId)
        );
      }
    }

    let minPrice = Number.MAX_SAFE_INTEGER;
    let maxPrice = 0;
    for (const r of pmsRooms) {
      const rid = String(r.id);
      const rTypeId = inferRoomTypeId(hotelId, r, existingTierByRoom, roomTypes);
      roomTypeByRoom.set(rid, rTypeId);
      const price = Number(r.price || 0);
      if (price > 0 && price < minPrice) minPrice = price;
      if (price > maxPrice) maxPrice = price;
      statements.push(
        db.prepare(
          `INSERT INTO rooms(id, hotel_id, room_type_id, name, floor, price_tzs, is_active, is_ooo, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             room_type_id = excluded.room_type_id,
             name = excluded.name,
             floor = excluded.floor,
             price_tzs = excluded.price_tzs,
             is_active = 1,
             is_ooo = excluded.is_ooo,
             updated_at = excluded.updated_at`
        ).bind(rid, hotelId, rTypeId, String(r.name), String(r.floor || ''), price, r.isOoo ? 1 : 0, nowIso)
      );
    }

    statements.push(
      db.prepare('UPDATE hotels SET room_count = ?, min_price_tzs = ?, max_price_tzs = ?, updated_at = ? WHERE id = ?')
        .bind(pmsRooms.length, minPrice === Number.MAX_SAFE_INTEGER ? 0 : minPrice, maxPrice, nowIso, hotelId)
    );
  }

  const policy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : null;
  if (policy) {
    const holdUntil = HHMM_RE.test(String(policy.unpaidHoldUntil || '')) ? String(policy.unpaidHoldUntil) : '';
    const checkOutTime = HHMM_RE.test(String(policy.checkOutTime || '')) ? String(policy.checkOutTime) : '';
    if (holdUntil || checkOutTime) {
      statements.push(
        db.prepare(
          `UPDATE hotels
           SET unpaid_hold_until = CASE WHEN ? != '' THEN ? ELSE unpaid_hold_until END,
               check_out_time = CASE WHEN ? != '' THEN ? ELSE check_out_time END
           WHERE id = ?`
        ).bind(holdUntil, holdUntil, checkOutTime, checkOutTime, hotelId)
      );
    }
  }

  const transitions = [];
  const hasWebsiteBookingStatuses = Array.isArray(snapshot.websiteBookingStatuses);
  const inHouseRoomIds = new Set(
    (Array.isArray(snapshot.occupiedRanges) ? snapshot.occupiedRanges : [])
      .filter(r => r && r.kind === 'in_house_folio' && r.roomId)
      .map(r => String(r.roomId))
  );

  if (hasWebsiteBookingStatuses) {
    const existingRes = await db.prepare(
      'SELECT booking_ref, status, cancel_source, pms_sync_status, created_at, room_id FROM bookings WHERE hotel_id = ?'
    ).bind(hotelId).all().catch(() => ({ results: [] }));
    const existingByRef = new Map((existingRes?.results || []).map(r => [String(r.booking_ref).toUpperCase(), r]));
    const incomingRefs = new Set();

    for (const statusEntry of snapshot.websiteBookingStatuses) {
      if (!statusEntry || typeof statusEntry !== 'object') continue;
      const bookingRef = String(statusEntry.ref || '').trim().toUpperCase();
      if (!bookingRef) continue;
      incomingRefs.add(bookingRef);
      const pmsStatus = String(statusEntry.status || '').trim().toLowerCase();
      const nextRoomId = String(statusEntry.roomId || '').trim();
      const nextRoomName = String(statusEntry.roomName || '').trim();
      const nextRoomTypeId = nextRoomId ? String(roomTypeByRoom.get(nextRoomId) || '') : '';
      const depositAmountTzs = Math.max(0, Math.round(Number(statusEntry.depositAmount) || 0));
      const pmsRevision = Math.max(0, Math.round(Number(statusEntry.revision) || 0));
      const pmsPricePerNight = Math.max(0, Math.round(Number(statusEntry.pricePerNight) || 0));
      const pmsTotalTzs = Math.max(0, Math.round(Number(statusEntry.totalQuotedPrice) || 0));
      const pmsCheckIn = ISO_DATE_RE.test(String(statusEntry.checkInDate || '')) ? String(statusEntry.checkInDate) : '';
      const pmsCheckOut = ISO_DATE_RE.test(String(statusEntry.checkOutDate || '')) ? String(statusEntry.checkOutDate) : '';
      const pmsNights = pmsCheckIn && pmsCheckOut ? expandStayDates(pmsCheckIn, pmsCheckOut, 60).length : 0;
      const paymentState = PAYMENT_STATES.has(String(statusEntry.paymentState || '').toLowerCase())
        ? String(statusEntry.paymentState).toLowerCase()
        : '';
      const cancelSource = CANCEL_SOURCES.has(String(statusEntry.cancelSource || '').toLowerCase())
        ? String(statusEntry.cancelSource).toLowerCase()
        : '';
      const cancelNote = String(statusEntry.cancelNote || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 300);
      const eventIso = (raw) => {
        const ms = Date.parse(String(raw || ''));
        return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
      };
      const cancelledAtIso = eventIso(statusEntry.cancelledAt) || nowIso;
      const checkedInAtIso = eventIso(statusEntry.checkedInAt) || nowIso;
      const checkedOutAtIso = eventIso(statusEntry.checkedOutAt) || nowIso;
      const prev = existingByRef.get(bookingRef);

      if (pmsStatus === 'cancelled') {
        const effectiveCancelSource = cancelSource || (prev?.cancel_source === 'guest_online' ? 'guest_online' : 'hotel_cancel');
        if (prev && prev.status !== 'cancelled') {
          transitions.push({ bookingRef, hotelId, kind: 'cancelled', cancelSource: effectiveCancelSource, cancelNote });
        }
        statements.push(
          db.prepare(
            `UPDATE bookings
             SET status = 'cancelled',
                 cancelled_at = COALESCE(cancelled_at, ?),
                 cancel_source = CASE WHEN ? != '' THEN ? ELSE cancel_source END,
                 cancel_note = CASE WHEN ? != '' THEN ? ELSE cancel_note END,
                 updated_at = ?
             WHERE hotel_id = ? AND booking_ref = ?
               AND (status != 'cancelled'
                    OR (? != '' AND COALESCE(cancel_source, '') != ?)
                    OR (? != '' AND COALESCE(cancel_note, '') != ?))`
          ).bind(
            cancelledAtIso, effectiveCancelSource, effectiveCancelSource, cancelNote, cancelNote, nowIso, hotelId, bookingRef,
            effectiveCancelSource, effectiveCancelSource, cancelNote, cancelNote
          )
        );
      } else if (pmsStatus === 'checked_out') {
        if (prev && prev.status !== 'checked_out' && prev.status !== 'cancelled') {
          transitions.push({
            bookingRef,
            hotelId,
            kind: 'checked_out',
            checkedInAt: eventIso(statusEntry.checkedInAt) || '',
            checkedOutAt: checkedOutAtIso,
            stayId: String(statusEntry.stayId || '').trim(),
          });
        }
        statements.push(
          db.prepare(
            `UPDATE bookings
             SET status = 'checked_out',
                 checked_in_at = COALESCE(checked_in_at, ?),
                 checked_out_at = COALESCE(checked_out_at, ?),
                 payment_state = CASE WHEN ? != '' THEN ? ELSE payment_state END,
                 deposit_amount_tzs = CASE WHEN ? > 0 THEN ? ELSE deposit_amount_tzs END,
                 revision = CASE WHEN ? > COALESCE(revision, 1) THEN ? ELSE COALESCE(revision, 1) END,
                 room_id = CASE WHEN ? != '' THEN ? ELSE room_id END,
                 room_type_id = CASE WHEN ? != '' THEN ? ELSE room_type_id END,
                 room_name = CASE WHEN ? != '' THEN ? ELSE room_name END,
                 price_per_night_tzs = CASE WHEN ? > 0 THEN ? ELSE price_per_night_tzs END,
                 total_tzs = CASE WHEN ? > 0 THEN ? ELSE total_tzs END,
                 updated_at = ?
             WHERE hotel_id = ? AND booking_ref = ? AND status NOT IN ('cancelled', 'checked_out')`
          ).bind(
            eventIso(statusEntry.checkedInAt) || null, checkedOutAtIso, paymentState, paymentState,
            depositAmountTzs, depositAmountTzs, pmsRevision, pmsRevision,
            nextRoomId, nextRoomId, nextRoomTypeId, nextRoomTypeId, nextRoomName, nextRoomName,
            pmsPricePerNight, pmsPricePerNight, pmsTotalTzs, pmsTotalTzs, nowIso, hotelId, bookingRef
          )
        );
      } else if (pmsStatus === 'checked_in') {
        if (prev && prev.status !== 'checked_in' && prev.status !== 'checked_out' && prev.status !== 'cancelled') {
          transitions.push({
            bookingRef,
            hotelId,
            kind: 'checked_in',
            checkedInAt: checkedInAtIso,
            stayId: String(statusEntry.stayId || '').trim(),
          });
        }
        statements.push(
          db.prepare(
            `UPDATE bookings
             SET status = 'checked_in',
                 checked_in_at = COALESCE(checked_in_at, ?),
                 payment_state = CASE WHEN ? != '' THEN ? ELSE payment_state END,
                 deposit_amount_tzs = CASE WHEN ? > 0 THEN ? ELSE deposit_amount_tzs END,
                 revision = CASE WHEN ? > COALESCE(revision, 1) THEN ? ELSE COALESCE(revision, 1) END,
                 room_id = CASE WHEN ? != '' THEN ? ELSE room_id END,
                 room_type_id = CASE WHEN ? != '' THEN ? ELSE room_type_id END,
                 room_name = CASE WHEN ? != '' THEN ? ELSE room_name END,
                 price_per_night_tzs = CASE WHEN ? > 0 THEN ? ELSE price_per_night_tzs END,
                 total_tzs = CASE WHEN ? > 0 THEN ? ELSE total_tzs END,
                 updated_at = ?
             WHERE hotel_id = ? AND booking_ref = ? AND status NOT IN ('cancelled', 'checked_out')`
          ).bind(
            checkedInAtIso, paymentState, paymentState,
            depositAmountTzs, depositAmountTzs, pmsRevision, pmsRevision,
            nextRoomId, nextRoomId, nextRoomTypeId, nextRoomTypeId, nextRoomName, nextRoomName,
            pmsPricePerNight, pmsPricePerNight, pmsTotalTzs, pmsTotalTzs, nowIso, hotelId, bookingRef
          )
        );
      } else if (pmsStatus === 'deposit_paid' || pmsStatus === 'guaranteed_deposit') {
        const pay = paymentState || 'partial';
        statements.push(
          db.prepare(
            `UPDATE bookings
             SET status = 'deposit_paid',
                 payment_state = ?,
                 deposit_amount_tzs = CASE WHEN ? > 0 THEN ? ELSE deposit_amount_tzs END,
                 revision = CASE WHEN ? > COALESCE(revision, 1) THEN ? ELSE COALESCE(revision, 1) END,
                 room_id = CASE WHEN ? != '' THEN ? ELSE room_id END,
                 room_type_id = CASE WHEN ? != '' THEN ? ELSE room_type_id END,
                 room_name = CASE WHEN ? != '' THEN ? ELSE room_name END,
                 check_in_date = CASE WHEN ? != '' AND ? > 0 THEN ? ELSE check_in_date END,
                 check_out_date = CASE WHEN ? != '' AND ? > 0 THEN ? ELSE check_out_date END,
                 nights = CASE WHEN ? > 0 THEN ? ELSE nights END,
                 price_per_night_tzs = CASE WHEN ? > 0 THEN ? ELSE price_per_night_tzs END,
                 total_tzs = CASE WHEN ? > 0 THEN ? ELSE total_tzs END,
                 updated_at = ?
             WHERE hotel_id = ? AND booking_ref = ? AND status IN ('confirmed_unpaid', 'deposit_paid', 'guaranteed_deposit')`
          ).bind(
            pay, depositAmountTzs, depositAmountTzs, pmsRevision, pmsRevision,
            nextRoomId, nextRoomId, nextRoomTypeId, nextRoomTypeId, nextRoomName, nextRoomName,
            pmsCheckIn, pmsNights, pmsCheckIn, pmsCheckOut, pmsNights, pmsCheckOut, pmsNights, pmsNights,
            pmsPricePerNight, pmsPricePerNight, pmsTotalTzs, pmsTotalTzs, nowIso, hotelId, bookingRef
          )
        );
      } else if (pmsStatus === 'confirmed_unpaid') {
        statements.push(
          db.prepare(
            `UPDATE bookings
             SET room_id = CASE WHEN ? != '' THEN ? ELSE room_id END,
                 room_type_id = CASE WHEN ? != '' THEN ? ELSE room_type_id END,
                 room_name = CASE WHEN ? != '' THEN ? ELSE room_name END,
                 check_in_date = CASE WHEN ? != '' AND ? > 0 THEN ? ELSE check_in_date END,
                 check_out_date = CASE WHEN ? != '' AND ? > 0 THEN ? ELSE check_out_date END,
                 nights = CASE WHEN ? > 0 THEN ? ELSE nights END,
                 price_per_night_tzs = CASE WHEN ? > 0 THEN ? ELSE price_per_night_tzs END,
                 total_tzs = CASE WHEN ? > 0 THEN ? ELSE total_tzs END,
                 payment_state = CASE WHEN ? != '' THEN ? ELSE payment_state END,
                 deposit_amount_tzs = CASE WHEN ? > 0 THEN ? ELSE deposit_amount_tzs END,
                 revision = CASE WHEN ? > COALESCE(revision, 1) THEN ? ELSE COALESCE(revision, 1) END,
                 updated_at = ?
             WHERE hotel_id = ? AND booking_ref = ? AND status IN ('confirmed_unpaid', 'deposit_paid', 'guaranteed_deposit')`
          ).bind(
            nextRoomId, nextRoomId, nextRoomTypeId, nextRoomTypeId, nextRoomName, nextRoomName,
            pmsCheckIn, pmsNights, pmsCheckIn, pmsCheckOut, pmsNights, pmsCheckOut, pmsNights, pmsNights,
            pmsPricePerNight, pmsPricePerNight, pmsTotalTzs, pmsTotalTzs,
            paymentState, paymentState, depositAmountTzs, depositAmountTzs, pmsRevision, pmsRevision,
            nowIso, hotelId, bookingRef
          )
        );
      }
    }

    // Hard-deleted booking reconciliation ("no matter what"):
    // If an active LOCKED reservation created >30s prior to snapshot.serverTimestamp disappeared from PMS websiteBookingStatuses
    // (for example, permanently removed by front desk/management), automatically cancel & notify as 'hotel_delete'.
    const rawSnapTs = snapshot?.serverTimestamp;
    const snapMs = typeof rawSnapTs === 'number'
      ? rawSnapTs
      : (/^\d{10,16}$/.test(String(rawSnapTs || '').trim()) ? Number(rawSnapTs) : Date.parse(String(rawSnapTs || '')));
    if (pmsRooms.length > 0 && Number.isFinite(snapMs)) {
      const missingCancelNote = 'Cancelled by hotel front desk / management';
      for (const [ref, prev] of existingByRef.entries()) {
        if (incomingRefs.has(ref)) continue;
        if (!['confirmed_unpaid', 'deposit_paid', 'guaranteed_deposit'].includes(String(prev.status || '').toLowerCase())) continue;
        if (String(prev.pms_sync_status || '').toUpperCase() !== 'LOCKED') continue;
        if (inHouseRoomIds.has(String(prev.room_id || ''))) continue;
        const createdMs = Date.parse(String(prev.created_at || ''));
        if (!Number.isFinite(createdMs) || createdMs >= snapMs - 30_000) continue;

        transitions.push({
          bookingRef: ref,
          hotelId,
          kind: 'cancelled',
          cancelSource: 'hotel_delete',
          cancelNote: missingCancelNote,
        });
        statements.push(
          db.prepare(
            `UPDATE bookings
             SET status = 'cancelled',
                 cancelled_at = COALESCE(cancelled_at, ?),
                 cancel_source = CASE WHEN COALESCE(cancel_source, '') = '' THEN 'hotel_delete' ELSE cancel_source END,
                 cancel_note = CASE WHEN COALESCE(cancel_note, '') = '' THEN ? ELSE cancel_note END,
                 updated_at = ?
             WHERE hotel_id = ? AND booking_ref = ? AND status IN ('confirmed_unpaid', 'deposit_paid', 'guaranteed_deposit')`
          ).bind(nowIso, missingCancelNote, nowIso, hotelId, ref)
        );
      }
    }
  }

  const snapshotServerTs = Number.isFinite(
    typeof snapshot?.serverTimestamp === 'number'
      ? snapshot.serverTimestamp
      : (/^\d{10,16}$/.test(String(snapshot?.serverTimestamp || '').trim()) ? Number(snapshot.serverTimestamp) : Date.parse(String(snapshot?.serverTimestamp || '')))
  )
    ? new Date(
        typeof snapshot?.serverTimestamp === 'number'
          ? snapshot.serverTimestamp
          : (/^\d{10,16}$/.test(String(snapshot?.serverTimestamp || '').trim()) ? Number(snapshot.serverTimestamp) : Date.parse(String(snapshot.serverTimestamp)))
      ).toISOString()
    : nowIso;

  // Replace dynamic availability rows inside [windowStart, windowEnd) from PMS ranges,
  // while preserving website_booking rows for non-cancelled D1 bookings created strictly after snapshot.serverTimestamp.
  statements.push(
    db.prepare(
      `DELETE FROM availability_calendar
       WHERE hotel_id = ? AND date >= ? AND date < ?
         AND NOT (
           source_kind = 'website_booking'
           AND EXISTS (
             SELECT 1 FROM bookings b
             WHERE b.hotel_id = availability_calendar.hotel_id
               AND b.room_id = availability_calendar.room_id
               AND b.status != 'cancelled'
               AND availability_calendar.date >= b.check_in_date
               AND availability_calendar.date < b.check_out_date
               AND b.created_at > ?
           )
         )`
    ).bind(hotelId, windowStart, windowEnd, snapshotServerTs)
  );

  const seenCell = new Set();
  const cells = [];
  for (const range of Array.isArray(snapshot.occupiedRanges) ? snapshot.occupiedRanges : []) {
    const rid = String(range.roomId || '');
    const rTypeId = roomTypeByRoom.get(rid);
    if (!rid || !rTypeId) continue;
    const clippedStart = range.checkInDate < windowStart ? windowStart : range.checkInDate;
    const clippedEnd = range.checkOutDate > windowEnd ? windowEnd : range.checkOutDate;
    const dates = expandStayDates(clippedStart, clippedEnd, 95);
    for (const d of dates) {
      const cellKey = `${rid}:${d}`;
      if (seenCell.has(cellKey)) continue;
      seenCell.add(cellKey);
      cells.push([
        hotelId,
        rTypeId,
        rid,
        d,
        range.kind === 'out_of_order' ? 'ooo' : 'booked',
        String(range.kind || 'pms_sync'),
        nowIso,
      ]);
    }
    if (!hasWebsiteBookingStatuses && range.kind === 'in_house_folio' && rid && range.checkInDate && range.checkOutDate) {
      statements.push(
        db.prepare(
          `UPDATE bookings
           SET status = 'checked_in', updated_at = ?
           WHERE hotel_id = ? AND room_id = ? AND status = 'confirmed_unpaid'
             AND check_in_date < ? AND check_out_date > ?`
        ).bind(nowIso, hotelId, rid, range.checkOutDate, range.checkInDate)
      );
    }
  }

  // Pack 10 rows per INSERT OR REPLACE (70 bound params <= D1 100-param limit) inside the same atomic batch
  const ROWS_PER_STMT = 10;
  for (let i = 0; i < cells.length; i += ROWS_PER_STMT) {
    const chunk = cells.slice(i, i + ROWS_PER_STMT);
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
    const flatParams = chunk.flat();
    statements.push(
      db.prepare(
        `INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at)
         VALUES ${placeholders}`
      ).bind(...flatParams)
    );
  }

  statements.push(
    db.prepare(
      `INSERT INTO sync_state(hotel_id, pms_epoch, pms_seq, business_day, last_synced_at, last_status, last_error)
       VALUES(?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(hotel_id) DO UPDATE SET
         pms_epoch = excluded.pms_epoch,
         pms_seq = excluded.pms_seq,
         business_day = excluded.business_day,
         last_synced_at = excluded.last_synced_at,
         last_status = excluded.last_status,
         last_error = NULL`
    ).bind(hotelId, inEpoch, inSeq, windowStart, nowIso, statusLabel)
  );

  await runBatchWithRetry(db, statements);

  return { ok: true, hotelId, roomsSynced: pmsRooms.length, busyCells: seenCell.size, transitions };
}
