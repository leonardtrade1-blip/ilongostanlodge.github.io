import crypto from 'node:crypto';

/**
 * Staff email alert dispatcher & inbound Cloudflare Email Routing logger.
 * Uses Cloudflare Email Sending (env.EMAIL_SENDER) if bound, optional Resend API,
 * and always records an audit trail row in D1 email_alerts_log.
 */
export async function sendStaffBookingEmail(env, db, booking, hotel, eventKind = 'NEW_BOOKING', rawFetch = fetch) {
  const recipient = String(env?.STAFF_ALERT_EMAIL || hotel?.email || 'ilongo1@yahoo.com').trim();
  const sender = String(env?.BOOKING_FROM_EMAIL || 'bookings@ilongostanlodge.com').trim();
  const subject = eventKind === 'CANCELLED_BOOKING'
    ? `[CANCELLED] ${hotel?.city || booking.hotel_id} • ${booking.room_name} (${booking.booking_ref})`
    : `[NEW BOOKING] ${hotel?.city || booking.hotel_id} • ${booking.room_name} (${booking.booking_ref})`;

  const textBody = [
    `Ilongostan Lodge — ${hotel?.name || booking.hotel_id}`,
    `Event: ${eventKind}`,
    `Reference: ${booking.booking_ref} (PMS ID: ${booking.pms_booking_id || 'locked'})`,
    `Room: ${booking.room_name}`,
    `Dates: ${booking.check_in_date} -> ${booking.check_out_date} (${booking.nights} night(s))`,
    `Guest: ${booking.guest_name} | Phone: ${booking.guest_phone}${booking.guest_email ? ` | Email: ${booking.guest_email}` : ''}`,
    `Total Quoted: TZS ${Number(booking.total_tzs || 0).toLocaleString()}`,
    booking.expected_arrival_time ? `ETA: ${booking.expected_arrival_time}` : '',
    booking.special_requests ? `Notes: ${booking.special_requests}` : '',
  ].filter(Boolean).join('\n');

  let provider = 'd1_audit_only';
  let status = 'logged';
  let detail = '';

  if (env?.EMAIL_SENDER && typeof env.EMAIL_SENDER.send === 'function') {
    try {
      await env.EMAIL_SENDER.send({
        from: sender,
        to: recipient,
        subject,
        text: textBody,
      });
      provider = 'cloudflare_email_service';
      status = 'sent';
    } catch (err) {
      provider = 'cloudflare_email_service';
      status = 'failed';
      detail = String(err?.message || err);
    }
  } else if (env?.RESEND_API_KEY) {
    try {
      const res = await rawFetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: sender,
          to: [recipient],
          subject,
          text: textBody,
        }),
      });
      provider = 'resend';
      status = res.ok ? 'sent' : `http_${res.status}`;
      if (!res.ok) detail = await res.text().catch(() => '');
    } catch (err) {
      provider = 'resend';
      status = 'failed';
      detail = String(err?.message || err);
    }
  } else {
    detail = 'Staff alerted in real-time via HOTEL PMS WebSocket + FCM; outbound CF Email/Resend will send automatically once domain is attached.';
  }

  try {
    await db.prepare(
      `INSERT INTO email_alerts_log(id, direction, recipient, sender, subject, booking_ref, provider, status, detail, created_at)
       VALUES(?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      `eml_${crypto.randomUUID()}`,
      recipient,
      sender,
      subject,
      booking.booking_ref || null,
      provider,
      status,
      detail.slice(0, 500),
      new Date().toISOString()
    ).run();
  } catch {}

  return { provider, status };
}

export async function handleInboundEmailMessage(message, env) {
  const forwardTo = String(env?.STAFF_ALERT_EMAIL || 'ilongo1@yahoo.com').trim();
  const from = String(message?.from || 'unknown').slice(0, 160);
  const to = String(message?.to || 'bookings@ilongostanlodge.com').slice(0, 160);
  const subject = String(message?.headers?.get?.('subject') || '(No Subject)').slice(0, 200);

  if (env?.DB) {
    try {
      await env.DB.prepare(
        `INSERT INTO email_alerts_log(id, direction, recipient, sender, subject, booking_ref, provider, status, detail, created_at)
         VALUES(?, 'inbound', ?, ?, ?, NULL, 'cloudflare_email_routing', 'forwarded', 'Forwarded to staff inbox', ?)`
      ).bind(`eml_in_${crypto.randomUUID()}`, forwardTo, from, `${subject} [to:${to}]`, new Date().toISOString()).run();
    } catch {}
  }

  if (typeof message?.forward === 'function') {
    await message.forward(forwardTo);
  }
}
