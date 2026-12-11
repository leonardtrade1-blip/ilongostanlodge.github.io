# HOTEL PMS Website Bridge Specification: In-Place Booking Amendments & Upgrades

This document defines the exact, drop-in contract required on the **HOTEL PMS** Cloudflare Worker (`C:\Users\MKT\Desktop\HOTEL\server\free-worker\`) so that **in-place room upgrades (including paid/deposit bookings), unpaid room changes/downgrades, date adjustments, and guest detail updates** execute atomically under ONE immutable `bookingRef` and `pmsBookingId` with zero ghost bookings and full deposit preservation.

The Website (`https://ilongostan.com`) is already live and wired to call this endpoint via `amendPmsBooking()` in `src/lib/pmsBridge.js`. Until deployed on HOTEL PMS, material amendments gracefully return `501 PMS_AMEND_BRIDGE_PENDING` (without mutating D1 or creating duplicates), while ETA/notes/guests-only updates seamlessly fall back to `mode: 'update_arrival'`.

---

## 1. Route Addition (`server/free-worker/routing.cjs`)

Add a route match alongside `webBridgeLock` and `webBridgeCancel`:

```js
let webBridgeAmend = path.match(/^\/api\/website-bridge\/lodges\/([^/]+)\/bookings\/amend$/);
if (webBridgeAmend && method === 'POST') {
  return { kind: 'WEBSITE_BRIDGE_AMEND', lodgeId: decodeURIComponent(webBridgeAmend[1]) };
}
```

Authentication uses the exact same HMAC verification (`verifyBridgeRequest(request, rawBodyBytes, env)` + nonce replay guard) as `WEBSITE_BRIDGE_LOCK` and `WEBSITE_BRIDGE_CANCEL`.

---

## 2. Request & Response Contract

### Request (`POST /api/website-bridge/lodges/:lodgeId/bookings/amend`)
```json
{
  "websiteBookingRef": "ILO-DOD-20261210-A1B2C3",
  "pmsBookingId": "web_ilo-dod-20261210-a1b2c3",
  "expectedRevision": 1,
  "isPaidOrDeposit": true,
  "roomId": "do-840",
  "checkInDate": "2026-12-12",
  "checkOutDate": "2026-12-14",
  "guestName": "Amina Juma",
  "guestPhone": "0744306626",
  "guestsCount": 2,
  "expectedArrivalTime": "15:00",
  "specialRequests": "High floor, co-guest: Juma Ali",
  "reason": "Guest upgraded room online"
}
```

### Success Response (`200 OK`, `Cache-Control: no-store`)
```json
{
  "ok": true,
  "amended": true,
  "pmsBookingId": "web_ilo-dod-20261210-a1b2c3",
  "websiteBookingRef": "ILO-DOD-20261210-A1B2C3",
  "lodgeId": "lodge3",
  "revision": 2,
  "roomId": "do-840",
  "roomName": "840",
  "pricePerNight": 80000,
  "nights": 2,
  "totalQuotedPrice": 160000,
  "depositAmount": 100000,
  "paymentState": "partial",
  "status": "deposit_paid",
  "epoch": 12,
  "seq": 481,
  "snapshot": { "...": "buildPublicLodgeSnapshot(lodgeId, latestState, { epoch, seq })" }
}
```

### Structured Error Responses
| HTTP | `code` | When |
| :--- | :--- | :--- |
| `404` | `BOOKING_NOT_FOUND` | Website booking not found in lodge state |
| `409` | `BOOKING_ALREADY_CHECKED_IN` | `target.bookingStatus === 'checked_in'` |
| `409` | `BOOKING_ALREADY_CHECKED_OUT` | `target.bookingStatus === 'checked_out' \|\| Boolean(target.checkedOutAt)` |
| `409` | `BOOKING_CANCELLED` | `target.bookingStatus === 'cancelled'` (include `cancelSource`, `cancelNote`, `cancelledAt`) |
| `403` | `PAID_UPGRADE_ONLY` | Booking has `deposit.amount > 0` or `guaranteed_deposit`, and requested change downgrades room rate, stays at same/lower rate on room swap, or reduces nights/total |
| `403` | `PAID_NAME_LOCKED` | Booking has `deposit.amount > 0` or `guaranteed_deposit`, and `guestName` differs from `target.customerName` |
| `409` | `ROOM_UNAVAILABLE` | Requested `roomId` is OOO or occupied on any night in `[checkInDate, checkOutDate)` by any OTHER booking/folio (include `availableRoomIds` + fresh `snapshot`) |
| `400` | `INVALID_DATES` / `PAST_CHECK_IN_DATE` | Invalid date format or check-in prior to allowed hotel business day |

---

## 3. Reference Durable Object Handler (`server/free-worker/lodgeRealtime.cjs`)

```js
if (selected.kind === 'WEBSITE_BRIDGE_AMEND') {
  const websiteBookingRef = clip(body?.websiteBookingRef || '', 80).toUpperCase();
  const pmsBookingId = clip(body?.pmsBookingId || '', 120);
  const state = resolveWebsiteBridgeState(lodgeId);
  const target = (Array.isArray(state.bookings) ? state.bookings : []).find(
    b => b && b.source === 'WEBSITE' && ((pmsBookingId && b.id === pmsBookingId) || (websiteBookingRef && String(b.externalUid || '').toUpperCase() === websiteBookingRef))
  );
  if (!target) {
    return Response.json({ code: 'BOOKING_NOT_FOUND', error: 'Website booking not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if (target.bookingStatus === 'checked_in') {
    return Response.json({ code: 'BOOKING_ALREADY_CHECKED_IN', error: 'Guest has already checked in at front desk' }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }
  if (target.bookingStatus === 'checked_out' || Boolean(target.checkedOutAt)) {
    return Response.json({ code: 'BOOKING_ALREADY_CHECKED_OUT', error: 'Guest has already checked out at front desk' }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }
  if (target.bookingStatus === 'cancelled') {
    return Response.json({
      code: 'BOOKING_CANCELLED',
      error: 'Cannot amend a cancelled booking',
      cancelSource: target.cancelSource || 'hotel_cancel',
      cancelNote: target.cancelGuestNote || '',
      cancelledAt: target.cancelledAt || null,
    }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }

  const depositAmount = Math.max(0, Number(target.deposit?.amount) || 0);
  const hasDeposit = target.bookingStatus === 'guaranteed_deposit' || depositAmount > 0;

  const nextRoomId = clip(body?.roomId || target.roomId, 100);
  const nextCheckIn = clip(body?.checkInDate || target.checkInDate, 20);
  const nextCheckOut = clip(body?.checkOutDate || target.checkOutDate, 20);
  const nextGuestName = clip(body?.guestName !== undefined ? body.guestName : target.customerName, 120);
  const nextGuestPhone = clip(body?.guestPhone !== undefined ? body.guestPhone : target.customerPhone, 40);
  const nextEta = clip(body?.expectedArrivalTime !== undefined ? body.expectedArrivalTime : (target.confirmedArrivalTime || ''), 16);
  const nextGuestsCount = Math.max(1, Math.min(10, Math.round(Number(body?.guestsCount || 2) || 2)));
  const reason = clip(body?.reason || 'Amended online by guest', 200);

  const oldRooms = Array.isArray(state.rooms) ? state.rooms : [];
  const curRoomObj = oldRooms.find(r => r && String(r.id) === String(target.roomId));
  const oldNights = Math.max(1, Number(target.durationNights) || diffNights(target.checkInDate, target.checkOutDate) || 1);
  const oldPricePerNight = Number(curRoomObj?.price || Math.round(Number(target.totalQuotedPrice || 0) / oldNights));
  const oldTotal = Number(target.totalQuotedPrice || oldPricePerNight * oldNights);

  const newNights = diffNights(nextCheckIn, nextCheckOut);
  if (newNights < 1 || newNights > 60) {
    return Response.json({ code: 'INVALID_DATES', error: 'Valid check-in and later check-out dates are required' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const roomChanged = String(nextRoomId) !== String(target.roomId);
  const datesChanged = nextCheckIn !== target.checkInDate || nextCheckOut !== target.checkOutDate;
  const nameChanged = nextGuestName.trim().toLowerCase() !== String(target.customerName || '').trim().toLowerCase();

  // Authoritative Paid / Deposit guards
  if (hasDeposit && nameChanged) {
    return Response.json({
      code: 'PAID_NAME_LOCKED',
      error: 'Primary guest name is locked on paid reservations. Please contact reception with ID.',
      depositAmount,
    }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }

  // Atomic live availability check excluding THIS booking's own room allocation
  const stateWithoutSelf = {
    ...state,
    bookings: (state.bookings || []).filter(b => b && b.id !== target.id),
  };
  const avail = evaluateRoomAvailability(stateWithoutSelf, {
    roomId: nextRoomId,
    candidateRoomIds: [nextRoomId],
    allowAutoAssignRoom: false,
    checkInDate: nextCheckIn,
    checkOutDate: nextCheckOut,
  });
  if (!avail.available || !avail.assignedRoom) {
    const meta = getSeqState();
    return Response.json({
      code: 'ROOM_UNAVAILABLE',
      error: avail.conflictReason || 'Selected room is no longer available for those dates.',
      availableRoomIds: avail.availableRoomIds,
      snapshot: buildPublicLodgeSnapshot(lodgeId, state, meta),
    }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }

  const assignedRoom = avail.assignedRoom;
  const newPricePerNight = Number(assignedRoom.price || 0);
  const newTotalQuotedPrice = newNights * newPricePerNight;

  if (hasDeposit) {
    if (newNights < oldNights || (roomChanged && !(newPricePerNight > oldPricePerNight && newTotalQuotedPrice > oldTotal)) || (!roomChanged && datesChanged && newTotalQuotedPrice < oldTotal)) {
      return Response.json({
        code: 'PAID_UPGRADE_ONLY',
        error: 'A deposit has already been recorded on this reservation. Online changes are strictly upgrade-only.',
        depositAmount,
      }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
  }

  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const eatHhmm = formatEatHhmm(nowMs);
  const nextRevision = Math.max(1, Number(target.revision || 1)) + 1;
  const prevLog = Array.isArray(target.amendmentLog) ? target.amendmentLog : [];
  const nextLog = [
    ...prevLog.slice(-9),
    {
      rev: nextRevision,
      at: nowIso,
      actor: 'guest_online',
      fromRoom: target.roomName,
      toRoom: String(assignedRoom.name),
      fromDates: `${target.checkInDate} -> ${target.checkOutDate}`,
      toDates: `${nextCheckIn} -> ${nextCheckOut}`,
      fromTotal: oldTotal,
      toTotal: newTotalQuotedPrice,
      deltaTzs: newTotalQuotedPrice - oldTotal,
      reason,
    },
  ];

  const nextNotes = mergeWebsiteBookingNotes(target.notes, {
    hasSpecialReq: body?.specialRequests !== undefined,
    specialRequests: body?.specialRequests,
    hasGuestsCount: body?.guestsCount !== undefined,
    guestsCount: nextGuestsCount,
  });

  // Preserve target.deposit untouched!
  const commitRes = await commitCommand({
    cmdId: `web_amend:${target.id}:rev${nextRevision}:${nowMs}`,
    entity: 'bookings',
    action: 'WEBSITE_BOOKING_AMEND',
    operation: 'UPDATE',
    entityId: target.id,
    changedFields: [
      'roomId', 'roomName', 'customerName', 'customerPhone',
      'checkInDate', 'checkOutDate', 'durationNights', 'totalQuotedPrice',
      'confirmedArrivalTime', 'arrivalConfirmationStatus', 'confirmedAt',
      'notes', 'revision', 'amendmentLog', 'lastAmendedAt',
    ],
    payload: {
      id: target.id,
      roomId: String(assignedRoom.id),
      roomName: String(assignedRoom.name),
      customerName: nextGuestName,
      customerPhone: nextGuestPhone,
      checkInDate: nextCheckIn,
      checkOutDate: nextCheckOut,
      durationNights: newNights,
      totalQuotedPrice: newTotalQuotedPrice,
      ...(nextEta ? { confirmedArrivalTime: nextEta, arrivalConfirmationStatus: 'confirmed', confirmedAt: eatHhmm } : {}),
      notes: nextNotes,
      revision: nextRevision,
      amendmentLog: nextLog,
      lastAmendedAt: nowIso,
    },
    originDeviceId: 'ilongostan-website-edge',
  }, null, null);

  // Optional: broadcast front-desk operational alert for room/date change
  runBackgroundTask(flushVaultToFirestore({ force: true, includeFullState: false }));
  const latestAfterAmend = resolveWebsiteBridgeState(lodgeId);
  const seqAfterAmend = getSeqState();
  const amendEpoch = commitRes.epoch ?? seqAfterAmend.epoch;
  const amendSeq = commitRes.seq ?? seqAfterAmend.seq;
  const paymentState = depositAmount >= newTotalQuotedPrice && newTotalQuotedPrice > 0
    ? 'paid'
    : (hasDeposit ? 'partial' : 'unpaid');

  return Response.json({
    ok: true,
    amended: true,
    pmsBookingId: target.id,
    websiteBookingRef: target.externalUid || websiteBookingRef,
    lodgeId,
    revision: nextRevision,
    roomId: String(assignedRoom.id),
    roomName: String(assignedRoom.name),
    pricePerNight: newPricePerNight,
    nights: newNights,
    totalQuotedPrice: newTotalQuotedPrice,
    depositAmount,
    paymentState,
    status: hasDeposit ? 'deposit_paid' : 'confirmed_unpaid',
    epoch: amendEpoch,
    seq: amendSeq,
    snapshot: buildPublicLodgeSnapshot(lodgeId, latestAfterAmend, { epoch: amendEpoch, seq: amendSeq }),
  }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}
```

---

## 4. Snapshot Status Projection Addition (`server/free-worker/websiteBridge.cjs`)

In `buildWebsiteBookingStatuses()`, add these 6 backwards-compatible fields to each `byRef.set(ref, { ... })` entry so reception-initiated deposits, upgrades, and revisions stay 100% synchronized with the website:

```js
depositAmount: Math.max(0, Number(b.deposit?.amount) || 0),
revision: Math.max(1, Number(b.revision) || 1),
pricePerNight: roomPriceMap.get(String(folioOverride?.roomId || b.roomId || '')) || 0,
totalQuotedPrice: Math.max(0, Number(b.totalQuotedPrice) || 0),
checkInDate: normalizeEatDate(b.checkInDate) || '',
checkOutDate: normalizeEatDate(b.checkOutDate) || '',
```
