const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function safeJsonParse(raw, fallback = []) {
  try {
    const parsed = JSON.parse(raw || '');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function todayUtcIso() {
  return new Date().toISOString().slice(0, 10);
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
export async function queryHotelAvailability(db, hotelSlugOrId, checkInDate, checkOutDate) {
  const hotel = await db.prepare(
    'SELECT * FROM hotels WHERE slug = ? OR id = ? LIMIT 1'
  ).bind(hotelSlugOrId, hotelSlugOrId).first();
  if (!hotel) return null;

  const stayDates = expandStayDates(checkInDate, checkOutDate, 60);
  if (!stayDates.length) {
    throw Object.assign(new Error('Invalid date range (must be 1 to 60 nights)'), { status: 400, code: 'INVALID_DATE_RANGE' });
  }
  const nights = stayDates.length;

  const [tierRows, roomRows, busyRows, heatmapRows, syncRow] = await Promise.all([
    db.prepare('SELECT * FROM room_types WHERE hotel_id = ? ORDER BY sort_order ASC').bind(hotel.id).all(),
    db.prepare('SELECT id, hotel_id, room_type_id, name, floor, price_tzs, is_active, is_ooo FROM rooms WHERE hotel_id = ? AND is_active = 1 ORDER BY price_tzs ASC, name ASC').bind(hotel.id).all(),
    db.prepare(
      "SELECT DISTINCT room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available'"
    ).bind(hotel.id, checkInDate, checkOutDate).all(),
    db.prepare(
      "SELECT DISTINCT date, room_id FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ? AND status != 'available' ORDER BY date ASC"
    ).bind(hotel.id, todayUtcIso(), addDaysIso(todayUtcIso(), 30)).all(),
    db.prepare('SELECT pms_epoch, pms_seq, business_day, last_synced_at, last_status FROM sync_state WHERE hotel_id = ?').bind(hotel.id).first(),
  ]);

  const busyIds = new Set((busyRows.results || []).map(r => String(r.room_id)));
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
  };
}

/**
 * Reconciles a PMS snapshot into D1 `rooms`, `hotels`, and 90-day `availability_calendar`.
 */
export async function reconcileSnapshotToD1(db, snapshot, statusLabel = 'synced') {
  if (!snapshot || !snapshot.lodgeId) return { ok: false, reason: 'INVALID_SNAPSHOT' };
  const hotelId = String(snapshot.lodgeId);
  const nowIso = new Date().toISOString();
  const windowStart = snapshot.currentBusinessDay || todayUtcIso();
  const windowEnd = addDaysIso(windowStart, 95);

  const [existingRoomsRes, existingTiersRes] = await Promise.all([
    db.prepare('SELECT id, room_type_id FROM rooms WHERE hotel_id = ?').bind(hotelId).all(),
    db.prepare('SELECT id, price_tzs FROM room_types WHERE hotel_id = ? ORDER BY sort_order ASC').bind(hotelId).all(),
  ]);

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

  // Replace dynamic availability rows inside [windowStart, windowEnd) strictly from authoritative PMS ranges
  statements.push(
    db.prepare('DELETE FROM availability_calendar WHERE hotel_id = ? AND date >= ? AND date < ?')
      .bind(hotelId, windowStart, windowEnd)
  );

  const seenCell = new Set();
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
      statements.push(
        db.prepare(
          `INSERT OR REPLACE INTO availability_calendar(hotel_id, room_type_id, room_id, date, status, source_kind, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?)`
        ).bind(hotelId, rTypeId, rid, d, range.kind === 'out_of_order' ? 'ooo' : 'booked', String(range.kind || 'pms_sync'), nowIso)
      );
    }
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
    ).bind(hotelId, Number(snapshot.epoch || 0), Number(snapshot.seq || 0), windowStart, nowIso, statusLabel)
  );

  // Execute in chunks of 80 statements (safe for D1 batch limits)
  for (let i = 0; i < statements.length; i += 80) {
    await db.batch(statements.slice(i, i + 80));
  }

  return { ok: true, hotelId, roomsSynced: pmsRooms.length, busyCells: seenCell.size };
}
