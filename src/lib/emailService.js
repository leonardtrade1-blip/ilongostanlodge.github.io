import crypto from 'node:crypto';
import {
  generateBookingConfirmationPdf,
  normalizePdfBooking,
  buildBookingPdfFilename,
} from './bookingPdf.js';
import {
  generateMasterStayInvoicePdf,
  buildMasterInvoiceFilename,
  normalizeMasterFolioData,
} from './masterFolioPdf.js';

const gmailTokenCache = new Map();

export function resetEmailTokenCache() {
  gmailTokenCache.clear();
}

function stripCrLf(val) {
  return String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function htmlEsc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapBase64(b64, lineLength = 76) {
  const clean = String(b64 || '').replace(/[\r\n\s]+/g, '');
  const out = [];
  for (let i = 0; i < clean.length; i += lineLength) {
    out.push(clean.slice(i, i + lineLength));
  }
  return out.join('\r\n');
}

function encodeMimeSubject(subject) {
  const clean = stripCrLf(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function hasGmailApiConfig(env) {
  return Boolean(
    String(env?.GMAIL_CLIENT_ID || '').trim() &&
    String(env?.GMAIL_CLIENT_SECRET || '').trim() &&
    String(env?.GMAIL_REFRESH_TOKEN || '').trim()
  );
}

function hasAppsScriptConfig(env) {
  return Boolean(
    String(env?.GMAIL_APPS_SCRIPT_URL || '').trim() &&
    String(env?.GMAIL_APPS_SCRIPT_SECRET || '').trim()
  );
}

export function getConfiguredEmailProviders(env) {
  const hasCanon = Boolean(String(env?.CANONICAL_DOMAIN || '').trim());
  const list = [];

  if (hasCanon && env?.BREVO_API_KEY) list.push('brevo');
  if (hasCanon && env?.RESEND_API_KEY) list.push('resend');
  if (hasGmailApiConfig(env)) list.push('gmail_api');
  if (hasAppsScriptConfig(env)) list.push('google_apps_script');
  if (!hasCanon && env?.BREVO_API_KEY) list.push('brevo');
  if (!hasCanon && env?.RESEND_API_KEY) list.push('resend');

  return list;
}

export function getDailyEmailCap(env, providers = []) {
  const customCap = Number(env?.GUEST_EMAIL_DAILY_CAP);
  if (Number.isFinite(customCap) && customCap > 0) return Math.floor(customCap);
  if (providers.includes('gmail_api')) return 450;
  if (providers.includes('brevo')) return 280;
  return 90;
}

export async function countRecentOutboundEmails(db, hours = 24) {
  if (!db) return 0;
  try {
    const cutoffIso = new Date(Date.now() - Math.max(1, Number(hours) || 24) * 3600_000).toISOString();
    const row = await db.prepare(
      `SELECT COUNT(*) AS cnt
       FROM email_alerts_log
       WHERE direction IN ('outbound', 'outbound_guest', 'outbound_guest_checkout')
         AND status = 'sent'
         AND created_at >= ?`
    ).bind(cutoffIso).first();
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

async function logEmailAudit(db, {
  direction = 'outbound',
  recipient = '',
  sender = '',
  subject = '',
  bookingRef = null,
  provider = 'none',
  status = 'logged',
  detail = '',
}) {
  if (!db) return;
  try {
    await db.prepare(
      `INSERT INTO email_alerts_log(id, direction, recipient, sender, subject, booking_ref, provider, status, detail, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      `eml_${crypto.randomUUID()}`,
      direction,
      String(recipient || '').slice(0, 200),
      String(sender || '').slice(0, 200),
      String(subject || '').slice(0, 240),
      bookingRef || null,
      String(provider || 'none').slice(0, 60),
      String(status || 'unknown').slice(0, 60),
      String(detail || '').slice(0, 500),
      new Date().toISOString()
    ).run();
  } catch {}
}

function buildMimeMessage({
  fromName = 'ILONGOSTAN',
  fromEmail,
  toEmail,
  replyTo,
  subject,
  textBody,
  htmlBody,
  attachment,
}) {
  const safeFromEmail = stripCrLf(fromEmail);
  const safeToEmail = stripCrLf(toEmail);
  const safeReplyTo = stripCrLf(replyTo);
  const safeFromName = stripCrLf(fromName).replace(/["<>]/g, '');
  const domainPart = safeFromEmail.split('@')[1] || 'ilongostan.com';

  const mixedBoundary = `ilo_mix_${crypto.randomUUID().replace(/-/g, '')}`;
  const altBoundary = `ilo_alt_${crypto.randomUUID().replace(/-/g, '')}`;

  const headers = [
    `From: ${safeFromName} <${safeFromEmail}>`,
    `To: <${safeToEmail}>`,
    safeReplyTo ? `Reply-To: <${safeReplyTo}>` : '',
    `Subject: ${encodeMimeSubject(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domainPart}>`,
    'MIME-Version: 1.0',
  ].filter(Boolean);

  if (!htmlBody && !attachment) {
    return [
      ...headers,
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(Buffer.from(String(textBody || ''), 'utf8').toString('base64')),
      '',
    ].join('\r\n');
  }

  const parts = [...headers];
  if (attachment) {
    parts.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
    parts.push('');
    parts.push(`--${mixedBoundary}`);
  }

  if (htmlBody) {
    parts.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    parts.push('');
    parts.push(`--${altBoundary}`);
    parts.push('Content-Type: text/plain; charset="utf-8"');
    parts.push('Content-Transfer-Encoding: base64');
    parts.push('');
    parts.push(wrapBase64(Buffer.from(String(textBody || ''), 'utf8').toString('base64')));
    parts.push(`--${altBoundary}`);
    parts.push('Content-Type: text/html; charset="utf-8"');
    parts.push('Content-Transfer-Encoding: base64');
    parts.push('');
    parts.push(wrapBase64(Buffer.from(String(htmlBody || ''), 'utf8').toString('base64')));
    parts.push(`--${altBoundary}--`);
  } else {
    parts.push('Content-Type: text/plain; charset="utf-8"');
    parts.push('Content-Transfer-Encoding: base64');
    parts.push('');
    parts.push(wrapBase64(Buffer.from(String(textBody || ''), 'utf8').toString('base64')));
  }

  if (attachment) {
    const safeFilename = stripCrLf(attachment.filename || 'Ilongostan-Booking.pdf').replace(/["\\/]/g, '_');
    parts.push(`--${mixedBoundary}`);
    parts.push(`Content-Type: ${stripCrLf(attachment.mimeType || 'application/pdf')}; name="${safeFilename}"`);
    parts.push(`Content-Disposition: attachment; filename="${safeFilename}"`);
    parts.push('Content-Transfer-Encoding: base64');
    parts.push('');
    parts.push(wrapBase64(attachment.contentBase64));
    parts.push(`--${mixedBoundary}--`);
  }

  parts.push('');
  return parts.join('\r\n');
}

async function getGmailAccessToken(env, rawFetch = fetch, forceRefresh = false) {
  const clientId = String(env.GMAIL_CLIENT_ID || '').trim();
  const clientSecret = String(env.GMAIL_CLIENT_SECRET || '').trim();
  const refreshToken = String(env.GMAIL_REFRESH_TOKEN || '').trim();
  const cacheKey = `${clientId}:${refreshToken.slice(-8)}`;
  const now = Date.now();

  if (!forceRefresh) {
    const cached = gmailTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > now + 60_000) {
      return cached.accessToken;
    }
  } else {
    gmailTokenCache.delete(cacheKey);
  }

  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const tokenRes = await rawFetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(4500),
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData?.access_token) {
    throw Object.assign(
      new Error(tokenData?.error_description || tokenData?.error || `OAuth HTTP ${tokenRes.status}`),
      { status: tokenRes.status || 401 }
    );
  }

  const ttlSec = Math.max(120, Number(tokenData.expires_in || 3600));
  gmailTokenCache.set(cacheKey, {
    accessToken: tokenData.access_token,
    expiresAt: now + ttlSec * 1000,
  });
  return tokenData.access_token;
}

async function sendViaGmailApi(env, messageOpts, rawFetch = fetch, timeoutMs = 5500) {
  const sender = stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com');
  const rawMime = buildMimeMessage({ ...messageOpts, fromEmail: sender });
  const rawB64Url = Buffer.from(rawMime, 'utf8').toString('base64url');

  let accessToken = await getGmailAccessToken(env, rawFetch, false);
  let res = await rawFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw: rawB64Url }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 401) {
    accessToken = await getGmailAccessToken(env, rawFetch, true);
    res = await rawFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw: rawB64Url }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return {
      ok: false,
      provider: 'gmail_api',
      sender,
      status: `http_${res.status}`,
      detail: errText,
    };
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: true,
    provider: 'gmail_api',
    sender,
    status: 'sent',
    detail: data?.id ? `gmail_msg_id:${data.id}` : 'sent',
  };
}

async function sendViaAppsScript(env, messageOpts, rawFetch = fetch, timeoutMs = 6500) {
  const url = String(env?.GMAIL_APPS_SCRIPT_URL || '').trim();
  const secret = String(env?.GMAIL_APPS_SCRIPT_SECRET || '').trim();
  const sender = stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com');

  const payload = {
    secret,
    to: stripCrLf(messageOpts.toEmail),
    replyTo: stripCrLf(messageOpts.replyTo),
    senderName: stripCrLf(messageOpts.fromName || 'ILONGOSTAN'),
    subject: stripCrLf(messageOpts.subject),
    textBody: String(messageOpts.textBody || ''),
    htmlBody: String(messageOpts.htmlBody || ''),
    attachments: messageOpts.attachment ? [
      {
        filename: stripCrLf(messageOpts.attachment.filename),
        mimeType: stripCrLf(messageOpts.attachment.mimeType || 'application/pdf'),
        contentBase64: String(messageOpts.attachment.contentBase64 || ''),
      },
    ] : [],
  };

  const res = await rawFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => '');
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {}

  if (!res.ok || !parsed?.ok) {
    return {
      ok: false,
      provider: 'google_apps_script',
      sender,
      status: res.ok ? 'failed' : `http_${res.status}`,
      detail: parsed?.error || text.slice(0, 300) || 'Apps Script relay error',
    };
  }
  return {
    ok: true,
    provider: 'google_apps_script',
    sender,
    status: 'sent',
    detail: parsed.remainingQuota !== undefined ? `remaining_quota:${parsed.remainingQuota}` : 'sent',
  };
}

async function sendViaBrevo(env, messageOpts, rawFetch = fetch, timeoutMs = 5500) {
  const sender = stripCrLf(
    env?.CANONICAL_DOMAIN
      ? (env?.BOOKING_FROM_EMAIL || `bookings@${env.CANONICAL_DOMAIN}`)
      : (env?.GMAIL_SENDER_EMAIL || env?.BOOKING_FROM_EMAIL || 'bookings@ilongostan.com')
  );
  const body = {
    sender: { name: stripCrLf(messageOpts.fromName || 'ILONGOSTAN'), email: sender },
    to: [{ email: stripCrLf(messageOpts.toEmail) }],
    replyTo: messageOpts.replyTo ? { email: stripCrLf(messageOpts.replyTo) } : undefined,
    subject: stripCrLf(messageOpts.subject),
    textContent: String(messageOpts.textBody || ''),
    htmlContent: messageOpts.htmlBody ? String(messageOpts.htmlBody) : undefined,
    attachment: messageOpts.attachment
      ? [{ name: stripCrLf(messageOpts.attachment.filename), content: String(messageOpts.attachment.contentBase64 || '') }]
      : undefined,
  };

  const res = await rawFetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': String(env.BREVO_API_KEY || '').trim(),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, provider: 'brevo', sender, status: `http_${res.status}`, detail: errText };
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: true,
    provider: 'brevo',
    sender,
    status: 'sent',
    detail: data?.messageId ? `brevo_id:${data.messageId}` : 'sent',
  };
}

async function sendViaResend(env, messageOpts, rawFetch = fetch, timeoutMs = 5500) {
  const sender = stripCrLf(env?.BOOKING_FROM_EMAIL || 'bookings@ilongostan.com');
  const body = {
    from: `${stripCrLf(messageOpts.fromName || 'ILONGOSTAN')} <${sender}>`,
    to: [stripCrLf(messageOpts.toEmail)],
    reply_to: messageOpts.replyTo ? stripCrLf(messageOpts.replyTo) : undefined,
    subject: stripCrLf(messageOpts.subject),
    text: String(messageOpts.textBody || ''),
    html: messageOpts.htmlBody ? String(messageOpts.htmlBody) : undefined,
    attachments: messageOpts.attachment
      ? [{ filename: stripCrLf(messageOpts.attachment.filename), content: String(messageOpts.attachment.contentBase64 || '') }]
      : undefined,
  };

  const res = await rawFetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${String(env.RESEND_API_KEY || '').trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, provider: 'resend', sender, status: `http_${res.status}`, detail: errText };
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: true,
    provider: 'resend',
    sender,
    status: 'sent',
    detail: data?.id ? `resend_id:${data.id}` : 'sent',
  };
}

async function dispatchWithFailover(env, providers, messageOpts, rawFetch = fetch, timeoutMs = 5500) {
  let lastResult = { ok: false, provider: 'none', sender: '', status: 'not_configured', detail: 'No outbound email provider configured.' };

  for (const provider of providers) {
    try {
      let res;
      if (provider === 'gmail_api') {
        res = await sendViaGmailApi(env, messageOpts, rawFetch, timeoutMs);
      } else if (provider === 'google_apps_script') {
        res = await sendViaAppsScript(env, messageOpts, rawFetch, timeoutMs);
      } else if (provider === 'brevo') {
        res = await sendViaBrevo(env, messageOpts, rawFetch, timeoutMs);
      } else if (provider === 'resend') {
        res = await sendViaResend(env, messageOpts, rawFetch, timeoutMs);
      } else {
        continue;
      }
      if (res.ok) return res;
      lastResult = res;
    } catch (err) {
      lastResult = {
        ok: false,
        provider,
        sender: stripCrLf(env?.GMAIL_SENDER_EMAIL || env?.BOOKING_FROM_EMAIL || 'leonardtrade1@gmail.com'),
        status: 'failed',
        detail: String(err?.message || err),
      };
    }
  }
  return lastResult;
}

export function buildGuestBookingEmailText(booking, hotel = null, publicOrigin = 'https://ilongostan.com') {
  const b = normalizePdfBooking(booking, hotel);
  const lateInfo = b.lateNightNotice && b.lateNightNotice.isLateNightBooking ? b.lateNightNotice : null;
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${b.lat},${b.lng}`;
  const portalUrl = `${origin}/portal?ref=${encodeURIComponent(b.bookingRef)}`;
  const totalStr = `TZS ${Math.round(b.totalTzs).toLocaleString('en-US')}`;
  const checkInDesc = lateInfo?.isSameDayImmediate
    ? `${b.checkInDate} (immediate entry before 06:00 EAT; booked at ${lateInfo.bookedTimeEat} EAT)`
    : `${b.checkInDate} (from 13:00 EAT)`;

  return [
    `ILONGOSTAN LODGE - OFFICIAL BOOKING CONFIRMATION, QR PASS & RECEIPT`,
    ``,
    `Dear ${b.guestName},`,
    `Your reservation at ${b.hotelName} is confirmed with front-desk reception.`,
    `Your All-in-One PDF (Booking Details + Check-In QR Code + Official TZS Receipt) is attached to this email (${buildBookingPdfFilename(b)}).`,
    ``,
    `BOOKING SUMMARY`,
    `---------------`,
    `Booking Reference : ${b.bookingRef}`,
    `Reservation ID    : ${b.pmsBookingId}`,
    `Branch            : ${b.hotelName} (${b.hotelAddress})`,
    `Assigned Room     : Room ${b.roomName}${b.roomFloor ? ` (${b.roomFloor})` : ''}${b.roomTypeName ? ` - ${b.roomTypeName}` : ''}`,
    `Check-In          : ${checkInDesc}`,
    `Check-Out         : ${b.checkOutDate} (by ${booking?.checkOutTime || booking?.hotel_check_out_time || '10:00'} EAT) - ${b.nights} night(s)`,
    b.expectedArrivalTime ? `Expected Arrival  : ${b.expectedArrivalTime} EAT` : '',
    `Hold Policy       : Unpaid reservations are held until ${booking?.unpaidHoldUntil || booking?.hotel_unpaid_hold_until || '21:00'} EAT on check-in date; fully paid bookings remain guaranteed until check-out (${booking?.checkOutTime || booking?.hotel_check_out_time || '10:00'} EAT).`,
    `Total Due Arrival : ${totalStr} (TZS 0 Paid Online - Pay Cash / M-Pesa / Yas Mixx / Airtel Money at Reception)`,
    lateInfo ? `Late-Night Notice : ${lateInfo.message}` : '',
    ``,
    `QUICK LINKS`,
    `-----------`,
    `View QR Pass & Express Pre-Check-In : ${portalUrl}`,
    `Google Maps Directions              : ${mapsUrl}`,
    `24/7 Reception Phone / WhatsApp     : ${b.hotelPhone} / +${b.hotelWhatsapp}`,
    ``,
    `Thank you for choosing Ilongostan Lodge.`,
  ].filter(Boolean).join('\n');
}

export function buildGuestBookingEmailHtml(booking, hotel = null, publicOrigin = 'https://ilongostan.com') {
  const b = normalizePdfBooking(booking, hotel);
  const lateInfo = b.lateNightNotice && b.lateNightNotice.isLateNightBooking ? b.lateNightNotice : null;
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${b.lat},${b.lng}`;
  const portalUrl = `${origin}/portal?ref=${encodeURIComponent(b.bookingRef)}`;
  const totalStr = `TZS ${Math.round(b.totalTzs).toLocaleString('en-US')}`;
  const nightlyStr = `TZS ${Math.round(b.pricePerNightTzs).toLocaleString('en-US')}`;
  const isCancelled = b.status === 'cancelled';
  const checkInPolicyHtml = lateInfo?.isSameDayImmediate
    ? `<span style="color:#8a6a28;">(immediate entry before 06:00 EAT)</span>`
    : `<span style="color:#64748b;">(from 13:00 EAT)</span>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <style>
    @media only screen and (max-width: 520px) {
      .ilo-email-outer { padding: 12px 6px !important; }
      .ilo-email-pad { padding: 18px 14px !important; }
      .ilo-summary-pad { padding: 14px 12px !important; }
      .ilo-kv-label { width: 88px !important; padding-right: 10px !important; font-size: 12px !important; }
      .ilo-kv-val { font-size: 13px !important; }
      .ilo-cta-btn { display: inline-block !important; width: auto !important; margin: 0 8px 8px 0 !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;-webkit-text-size-adjust:100%;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="ilo-email-outer" style="background:#f3f4f6;padding:20px 10px;">
    <tr>
      <td align="center">
        <!--[if mso]><table role="presentation" width="600" align="center" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td class="ilo-email-pad" style="background:#0b0d18;padding:22px 24px;border-bottom:4px solid #d4a853;text-align:left;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td width="44" valign="middle" style="padding-right:12px;">
                    <img src="${htmlEsc(origin)}/brand-bed-96x96.png" width="36" height="36" alt="ILONGOSTAN LODGE" style="display:block;width:36px;height:36px;border-radius:8px;border:1px solid #d4a853;">
                  </td>
                  <td valign="middle">
                    <div style="font-size:11px;letter-spacing:2px;color:#d4a853;font-weight:700;text-transform:uppercase;">Ilongostan Lodge &bull; Tanzania</div>
                    <h1 style="margin:4px 0 3px;font-size:21px;line-height:1.25;color:#ffffff;font-weight:700;">${isCancelled ? 'Reservation Cancellation Notice' : 'Your Stay &amp; Check-In PDF Are Ready'}</h1>
                    <div style="font-size:13px;line-height:1.4;color:#cbd5e1;">${htmlEsc(b.hotelName)} &bull; Ref <strong style="color:#d4a853;white-space:nowrap;">${htmlEsc(b.bookingRef)}</strong></div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="ilo-email-pad" style="padding:22px 24px;text-align:left;">
              <p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#1e293b;">
                Dear <strong>${htmlEsc(b.guestName)}</strong>,
              </p>
              <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#334155;">
                Your reservation at <strong>${htmlEsc(b.hotelName)}</strong> is confirmed.
                Your official PDF (<strong style="word-break:break-word;">${htmlEsc(buildBookingPdfFilename(b))}</strong>) is attached with your <strong>Booking Details, Check-In QR Code, and Itemized TZS Receipt</strong>.
              </p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fdfbf7;border:1px solid #e7d9b8;border-radius:10px;margin-bottom:18px;border-collapse:separate;">
                <tr>
                  <td class="ilo-summary-pad" style="padding:16px 18px;">
                    <div style="font-size:11px;font-weight:700;color:#8a6a28;letter-spacing:1.2px;text-transform:uppercase;margin-bottom:10px;">Booking Details &amp; Folio Summary</div>

                    <div style="padding:10px 12px;background:#ffffff;border:1px solid #eadcc0;border-radius:8px;margin-bottom:12px;">
                      <div style="font-size:10px;font-weight:700;color:#64748b;letter-spacing:1px;text-transform:uppercase;margin-bottom:3px;">Booking Reference</div>
                      <div style="font-family:'Courier New',Courier,monospace;font-size:16px;font-weight:700;letter-spacing:0.6px;color:#0b0d18;line-height:1.3;">${htmlEsc(b.bookingRef)}</div>
                    </div>

                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;color:#0f172a;">
                      <tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:8px 12px 8px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Property</td>
                        <td class="ilo-kv-val" style="padding:8px 0;line-height:1.45;text-align:left;vertical-align:top;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.hotelName)}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:8px 12px 8px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Room</td>
                        <td class="ilo-kv-val" style="padding:8px 0;line-height:1.45;text-align:left;vertical-align:top;border-bottom:1px solid #f1e8d4;"><strong>Room ${htmlEsc(b.roomName)}</strong>${b.roomTypeName ? ` &middot; ${htmlEsc(b.roomTypeName)}` : ''}${b.roomFloor ? ` <span style="color:#64748b;">(${htmlEsc(b.roomFloor)})</span>` : ''}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:8px 12px 8px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Check-In</td>
                        <td class="ilo-kv-val" style="padding:8px 0;line-height:1.45;text-align:left;vertical-align:top;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.checkInDate)}</strong> ${checkInPolicyHtml}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:8px 12px 8px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Check-Out</td>
                        <td class="ilo-kv-val" style="padding:8px 0;line-height:1.45;text-align:left;vertical-align:top;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.checkOutDate)}</strong> <span style="color:#64748b;">(by ${htmlEsc(booking?.checkOutTime || booking?.hotel_check_out_time || '10:00')} EAT &middot; ${b.nights} night${b.nights > 1 ? 's' : ''})</span></td>
                      </tr>
                      ${b.expectedArrivalTime ? `<tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:8px 12px 8px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Arrival ETA</td>
                        <td class="ilo-kv-val" style="padding:8px 0;line-height:1.45;text-align:left;vertical-align:top;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.expectedArrivalTime)} EAT</strong></td>
                      </tr>` : ''}
                      <tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:8px 12px 8px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Rate</td>
                        <td class="ilo-kv-val" style="padding:8px 0;line-height:1.45;text-align:left;vertical-align:top;border-bottom:1px solid #f1e8d4;">${b.nights} night${b.nights > 1 ? 's' : ''} &times; ${htmlEsc(nightlyStr)}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:98px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:9px 12px 2px 0;vertical-align:top;">Total Due</td>
                        <td class="ilo-kv-val" style="padding:8px 0 2px;line-height:1.45;text-align:left;vertical-align:top;"><strong style="color:#065f46;font-size:15px;white-space:nowrap;">${htmlEsc(totalStr)}</strong> <span style="color:#64748b;font-size:12px;">(Pay at reception &middot; TZS 0 online)</span></td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              ${lateInfo ? `
              <div style="background:#fffbeb;border:1px solid #e7d9b8;border-radius:10px;padding:12px 14px;margin-bottom:18px;font-size:13px;line-height:1.5;color:#78350f;">
                <strong>${htmlEsc(lateInfo.title)}:</strong> ${htmlEsc(lateInfo.message)}
              </div>
              ` : ''}

              <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;padding:12px 14px;margin-bottom:18px;font-size:13px;line-height:1.5;color:#065f46;">
                <strong>Express Front-Desk Check-In &amp; Hold Policy:</strong> Present the attached PDF QR code (or reference <strong>${htmlEsc(b.bookingRef)}</strong>) at our 24/7 reception desk. Settle on arrival via Cash (TZS), M-Pesa, Yas Mixx, or Airtel Money. Unpaid holds remain active until <strong>${htmlEsc(booking?.unpaidHoldUntil || booking?.hotel_unpaid_hold_until || '21:00')} EAT</strong> on check-in date (paid reservations are guaranteed until check-out at <strong>${htmlEsc(booking?.checkOutTime || booking?.hotel_check_out_time || '10:00')} EAT</strong>).
              </div>

              <div style="margin:0 0 16px;">
                <a class="ilo-cta-btn" href="${htmlEsc(portalUrl)}" style="display:inline-block;background:#d4a853;color:#0b0d18;text-decoration:none;font-weight:700;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 8px 8px 0;white-space:nowrap;">Open Pass &amp; Pre-Check-In</a><a class="ilo-cta-btn" href="${htmlEsc(mapsUrl)}" style="display:inline-block;background:#0b0d18;color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 0 8px 0;white-space:nowrap;">Google Maps Directions</a>
              </div>

              <p style="margin:0;font-size:12px;color:#64748b;line-height:1.5;">
                Need to adjust your arrival time or reach 24/7 reception? Call <strong>${htmlEsc(b.hotelPhone)}</strong> or reply directly to this email.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;padding:14px 20px;border-top:1px solid #e5e7eb;font-size:11px;color:#64748b;text-align:center;">
              &copy; ${new Date().getFullYear()} ILONGOSTAN LODGE &bull; ${htmlEsc(b.hotelAddress)}
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

const ALLOWED_EMAIL_LOCK_TABLES = {
  booking_guest_emails: 'outbound_guest',
  booking_checkout_emails: 'outbound_guest_checkout',
};

async function claimAtomicEmailSlot(db, tableName, bookingRef, recipient) {
  const auditDirection = ALLOWED_EMAIL_LOCK_TABLES[tableName];
  if (!auditDirection) {
    throw new Error(`Unsupported email lock table: ${tableName}`);
  }
  if (!db || !bookingRef) return { claimed: true, mode: 'no_db' };
  const nowIso = new Date().toISOString();
  const STALE_LEASE_MS = 5 * 60 * 1000;
  try {
    const ins = await db.prepare(
      `INSERT OR IGNORE INTO ${tableName}(booking_ref, recipient, status, provider, claimed_at, sent_at)
       VALUES(?, ?, 'sending', 'pending', ?, NULL)`
    ).bind(bookingRef, recipient, nowIso).run();
    if (Number(ins?.meta?.changes || 0) === 1) {
      return { claimed: true, mode: 'inserted' };
    }

    const row = await db.prepare(
      `SELECT status, provider, recipient, claimed_at, sent_at
       FROM ${tableName}
       WHERE booking_ref = ?`
    ).bind(bookingRef).first();

    if (!row) return { claimed: false, alreadySent: true, status: 'already_sent' };
    if (row.status === 'sent') {
      return {
        claimed: false,
        alreadySent: true,
        status: 'already_sent',
        provider: row.provider || 'none',
        recipient: row.recipient || recipient,
        sentAt: row.sent_at || null,
      };
    }
    if (row.status === 'sending') {
      const claimedMs = Date.parse(row.claimed_at || '');
      const isStale = Number.isFinite(claimedMs) && (Date.now() - claimedMs > STALE_LEASE_MS);
      if (!isStale) {
        return {
          claimed: false,
          alreadySent: true,
          inFlight: true,
          status: 'already_sent',
          provider: row.provider || 'pending',
          recipient: row.recipient || recipient,
        };
      }
      const reclaim = await db.prepare(
        `UPDATE ${tableName}
         SET status = 'sending', provider = 'pending', recipient = ?, claimed_at = ?
         WHERE booking_ref = ? AND status = 'sending' AND claimed_at = ?`
      ).bind(recipient, nowIso, bookingRef, row.claimed_at).run();
      if (Number(reclaim?.meta?.changes || 0) === 1) {
        return { claimed: true, mode: 'reclaimed_stale' };
      }
      return {
        claimed: false,
        alreadySent: true,
        inFlight: true,
        status: 'already_sent',
        provider: row.provider || 'pending',
        recipient: row.recipient || recipient,
      };
    }

    const upd = await db.prepare(
      `UPDATE ${tableName}
       SET status = 'sending', provider = 'pending', recipient = ?, claimed_at = ?
       WHERE booking_ref = ? AND status != 'sent' AND status != 'sending'`
    ).bind(recipient, nowIso, bookingRef).run();
    if (Number(upd?.meta?.changes || 0) === 1) {
      return { claimed: true, mode: 'retried' };
    }
    return {
      claimed: false,
      alreadySent: true,
      status: 'already_sent',
      provider: row.provider || 'none',
      recipient: row.recipient || recipient,
    };
  } catch {
    try {
      const sentRow = await db.prepare(
        `SELECT provider, recipient, created_at
         FROM email_alerts_log
         WHERE booking_ref = ? AND direction = ? AND status = 'sent'
         LIMIT 1`
      ).bind(bookingRef, auditDirection).first();
      if (sentRow) {
        return {
          claimed: false,
          alreadySent: true,
          status: 'already_sent',
          provider: sentRow.provider || 'none',
          recipient: sentRow.recipient || recipient,
          sentAt: sentRow.created_at || null,
        };
      }
    } catch {}
    return { claimed: true, mode: 'fallback_unlocked' };
  }
}

async function finalizeAtomicEmailSlot(db, tableName, bookingRef, recipient, { ok, provider = 'none' }) {
  if (!ALLOWED_EMAIL_LOCK_TABLES[tableName]) {
    throw new Error(`Unsupported email lock table: ${tableName}`);
  }
  if (!db || !bookingRef) return;
  const nowIso = new Date().toISOString();
  try {
    if (ok) {
      await db.prepare(
        `UPDATE ${tableName}
         SET status = 'sent', provider = ?, recipient = ?, sent_at = COALESCE(sent_at, ?)
         WHERE booking_ref = ?`
      ).bind(String(provider || 'none').slice(0, 60), recipient, nowIso, bookingRef).run();
    } else {
      await db.prepare(
        `UPDATE ${tableName}
         SET status = 'failed_retryable', provider = ?, recipient = ?
         WHERE booking_ref = ? AND status = 'sending'`
      ).bind(String(provider || 'none').slice(0, 60), recipient, bookingRef).run();
    }
  } catch {}
}

async function claimSingleGuestEmailSlot(db, bookingRef, recipient) {
  return claimAtomicEmailSlot(db, 'booking_guest_emails', bookingRef, recipient);
}

async function finalizeSingleGuestEmailSlot(db, bookingRef, recipient, result) {
  return finalizeAtomicEmailSlot(db, 'booking_guest_emails', bookingRef, recipient, result);
}

async function claimCheckoutEmailSlot(db, bookingRef, recipient) {
  return claimAtomicEmailSlot(db, 'booking_checkout_emails', bookingRef, recipient);
}

async function finalizeCheckoutEmailSlot(db, bookingRef, recipient, result) {
  return finalizeAtomicEmailSlot(db, 'booking_checkout_emails', bookingRef, recipient, result);
}

/**
 * Generates the All-in-One Booking Confirmation + QR Pass + Receipt PDF and emails it
 * strictly ONCE per booking to the authenticated guest via configured providers.
 */
export async function sendGuestBookingPdfEmail(
  env,
  db,
  booking,
  hotel = null,
  {
    recipientEmail = '',
    extras = {},
    publicOrigin = 'https://ilongostan.com',
    rawFetch = fetch,
    timeoutMs = 5500,
  } = {}
) {
  const b = normalizePdfBooking(booking, hotel, extras);
  const recipient = stripCrLf(recipientEmail || b.guestEmail).toLowerCase();
  const replyTo = stripCrLf(env?.STAFF_ALERT_EMAIL || hotel?.email || 'ilongostanhotels@gmail.com');
  const providers = getConfiguredEmailProviders(env);

  if (!recipient || !recipient.includes('@')) {
    return {
      ok: false,
      status: 'missing_recipient',
      provider: 'none',
      recipient: '',
      filename: buildBookingPdfFilename(b),
      detail: 'No valid guest email address.',
    };
  }

  const claim = await claimSingleGuestEmailSlot(db, b.bookingRef, recipient);
  if (!claim.claimed) {
    return {
      ok: false,
      alreadySent: true,
      status: 'already_sent',
      provider: claim.provider || 'none',
      recipient: claim.recipient || recipient,
      filename: buildBookingPdfFilename(b),
      detail: claim.inFlight
        ? 'Confirmation email is already being sent for this booking.'
        : 'Confirmation email was already sent once for this booking.',
    };
  }

  let finalized = false;
  try {
    const pdf = generateBookingConfirmationPdf(b, hotel, { ...extras, publicOrigin });
    const fromName = stripCrLf(env?.BOOKING_FROM_NAME || 'ILONGOSTAN');
    const subject = b.status === 'cancelled'
      ? `[Cancelled] ${fromName} Reservation & Receipt (${b.bookingRef})`
      : `${fromName} - Booking Confirmation & Check-In PDF (${b.bookingRef})`;
    const textBody = buildGuestBookingEmailText(b, hotel, publicOrigin);
    const htmlBody = buildGuestBookingEmailHtml(b, hotel, publicOrigin);

    if (!providers.length) {
      await finalizeSingleGuestEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: 'none' });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest',
        recipient,
        sender: stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
        subject,
        bookingRef: b.bookingRef,
        provider: 'd1_audit_only',
        status: 'not_configured',
        detail: 'No outbound guest email provider secret is configured yet.',
      });
      return {
        ok: false,
        status: 'not_configured',
        provider: 'none',
        recipient,
        filename: pdf.filename,
        pdfBytes: pdf.bytes,
        detail: 'No outbound email provider configured.',
      };
    }

    const cap = getDailyEmailCap(env, providers);
    const sentToday = await countRecentOutboundEmails(db, 24);
    if (sentToday >= cap) {
      await finalizeSingleGuestEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: providers[0] });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest',
        recipient,
        sender: stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
        subject,
        bookingRef: b.bookingRef,
        provider: providers[0],
        status: 'quota_capped',
        detail: `Daily outbound cap (${cap}) reached (${sentToday} sent in last 24h).`,
      });
      return {
        ok: false,
        status: 'quota_capped',
        provider: providers[0],
        recipient,
        filename: pdf.filename,
        pdfBytes: pdf.bytes,
        detail: `Daily free email safety cap (${cap}/24h) reached.`,
      };
    }

    const dispatchRes = await dispatchWithFailover(
      env,
      providers,
      {
        fromName,
        toEmail: recipient,
        replyTo,
        subject,
        textBody,
        htmlBody,
        attachment: {
          filename: pdf.filename,
          mimeType: 'application/pdf',
          contentBase64: pdf.base64,
        },
      },
      rawFetch,
      timeoutMs
    );

    await finalizeSingleGuestEmailSlot(db, b.bookingRef, recipient, {
      ok: Boolean(dispatchRes.ok),
      provider: dispatchRes.provider,
    });
    finalized = true;

    await logEmailAudit(db, {
      direction: 'outbound_guest',
      recipient,
      sender: dispatchRes.sender || stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
      subject,
      bookingRef: b.bookingRef,
      provider: dispatchRes.provider,
      status: dispatchRes.status,
      detail: dispatchRes.detail,
    });

    return {
      ok: Boolean(dispatchRes.ok),
      status: dispatchRes.status,
      provider: dispatchRes.provider,
      recipient,
      filename: pdf.filename,
      pdfBytes: pdf.bytes,
      detail: dispatchRes.detail || '',
    };
  } finally {
    if (!finalized) {
      await finalizeSingleGuestEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: 'error' });
    }
  }
}

const CHECKOUT_BRANCH_PROFILES = {
  dodoma: {
    slug: 'dodoma',
    lodgeId: 'lodge3',
    name: 'Ilongostan Lodge Dodoma',
    city: 'Dodoma',
    address: 'Dodoma, Tanzania',
    phone: '0744306626',
    whatsapp: '255744306626',
    rebookPath: '/dodoma',
    landmark: "in the heart of Tanzania's capital city, Dodoma",
    headline: "Asante Sana for Staying With Us in Tanzania's Capital",
    openingNote: "It was a genuine privilege to welcome you to our flagship capital branch in Dodoma. Whether your visit brought you to Tanzania's capital for executive engagements or a tranquil city retreat, we trust our handcrafted rooms, serene courtyard, and attentive 24/7 reception team made every moment effortless.",
    closingNote: 'Whenever your schedule brings you back to Dodoma, your preferred suite awaits with instant direct booking and around-the-clock hospitality.',
    teamSignature: 'The General Manager & Front Desk Team, Ilongostan Lodge Dodoma',
  },
  mbeya: {
    slug: 'mbeya',
    lodgeId: 'lodge2',
    name: 'Ilongostan Lodge Mbeya',
    city: 'Mbeya',
    address: '4C4P+69, Mbeya, Tanzania',
    phone: '0767306626',
    whatsapp: '255767306626',
    rebookPath: '/mbeya',
    landmark: 'at 4C4P+69 in the cool Southern Highlands of Mbeya',
    headline: 'Asante Sana for Visiting Us in the Southern Highlands',
    openingNote: 'Thank you for making our heritage Southern Highlands branch at 4C4P+69 your home in Mbeya. Surrounded by crisp highland air and quiet courtyard greenery, our entire hospitality team takes deep pride in providing genuine Tanzanian warmth, spotless rooms, and attentive 24/7 care.',
    closingNote: 'We look forward to welcoming you back to the peaceful Southern Highlands of Mbeya on your next journey south.',
    teamSignature: 'The General Manager & Hospitality Team, Ilongostan Lodge Mbeya',
  },
  dar: {
    slug: 'dar',
    lodgeId: 'lodge1',
    name: 'Ilongostan Lodge Dar es Salaam',
    city: 'Dar es Salaam',
    address: 'Airport Rd, Dar es Salaam, Tanzania',
    phone: '0759306656',
    whatsapp: '255759306656',
    rebookPath: '/dar',
    landmark: 'along Airport Rd, minutes from Julius Nyerere International Airport',
    headline: 'Asante Sana & Safe Travels From Dar es Salaam',
    openingNote: 'Thank you for choosing Ilongostan Lodge Dar es Salaam on Airport Rd, just minutes from Julius Nyerere International Airport. Whether you paused with us between coastal flights or concluded business in Dar es Salaam, we hope our cool, quiet air-conditioned rooms and 24/7 reception brought calm and comfort to your journey.',
    closingNote: 'Wishing you smooth onward travels — whenever you land in Dar es Salaam again, our Airport Rd team is ready to welcome you home.',
    teamSignature: 'The General Manager & Airport Corridor Team, Ilongostan Lodge Dar es Salaam',
  },
};

function getCheckoutBranchProfile(booking) {
  const slug = String(booking?.hotelSlug || '').trim().toLowerCase();
  if (slug && CHECKOUT_BRANCH_PROFILES[slug]) return CHECKOUT_BRANCH_PROFILES[slug];
  const id = String(booking?.hotelId || '').trim().toLowerCase();
  if (id === 'lodge2') return CHECKOUT_BRANCH_PROFILES.mbeya;
  if (id === 'lodge1') return CHECKOUT_BRANCH_PROFILES.dar;
  return CHECKOUT_BRANCH_PROFILES.dodoma;
}

function fmtTzsEmail(amount) {
  return `TZS ${Math.round(Number(amount || 0) || 0).toLocaleString('en-US')}`;
}

export function buildGuestCheckoutThankYouText(booking, folio = null, hotel = null, publicOrigin = 'https://ilongostan.com') {
  const data = normalizeMasterFolioData(booking, folio, hotel, { publicOrigin });
  const { booking: b, totals } = data;
  const profile = getCheckoutBranchProfile(b);
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const rebookUrl = `${origin}${profile.rebookPath}`;
  const portalUrl = `${origin}/portal#stays`;
  const balanceText = totals.balanceDue > 0
    ? `${fmtTzsEmail(totals.balanceDue)} (Balance Due)`
    : 'TZS 0 (Settled in Full)';

  return [
    `ILONGOSTAN LODGE - THANK YOU FOR YOUR STAY & MASTER STAY INVOICE`,
    `${profile.headline.toUpperCase()}`,
    ``,
    `Dear ${b.guestName},`,
    ``,
    profile.openingNote,
    ``,
    `OFFICIAL MASTER STAY INVOICE ATTACHED (PDF)`,
    `------------------------------------------`,
    `Your itemized Master Guest Stay Folio Invoice (${data.filename} | Invoice #${data.invoiceNumber}) is attached to this email for your personal or corporate expense records.`,
    ``,
    `STAY & FOLIO SUMMARY`,
    `--------------------`,
    `Booking Reference : ${b.bookingRef}`,
    `Invoice Number    : ${data.invoiceNumber}`,
    `Branch            : ${b.hotelName} (${profile.landmark})`,
    `Room              : Room ${b.roomName}${b.roomTypeName ? ` - ${b.roomTypeName}` : ''}${b.roomFloor ? ` (${b.roomFloor})` : ''}`,
    `Check-In (EAT)    : ${data.checkInDisplay}`,
    `Check-Out (EAT)   : ${data.checkOutDisplay}`,
    `Total Nights      : ${b.nights} night(s)`,
    `Room Cleared      : ${data.roomClearedLabel}`,
    `Room Charges      : ${fmtTzsEmail(totals.roomChargesTotal)}`,
    totals.kitchenChargesTotal > 0 ? `Kitchen & Bar     : ${fmtTzsEmail(totals.kitchenChargesTotal)}` : '',
    `Total Stay Charges: ${fmtTzsEmail(totals.totalCharges)}`,
    `Total Paid        : ${fmtTzsEmail(totals.totalPaid)}`,
    `Balance Status    : ${balanceText}`,
    ``,
    `SHARE YOUR FEEDBACK & STAY CONNECTED`,
    `------------------------------------`,
    `Your comfort matters deeply to us. Reply directly to this email or message our 24/7 reception team anytime if we can assist with receipts, feedback, or future stays.`,
    `Direct Rebook (${profile.city})      : ${rebookUrl}`,
    `Guest Stays & History Portal    : ${portalUrl}`,
    `24/7 Reception Phone / WhatsApp : ${b.hotelPhone} / +${b.hotelWhatsapp}`,
    ``,
    `OUR SISTER BRANCHES ACROSS TANZANIA`,
    `-----------------------------------`,
    `Dodoma        : ${origin}/dodoma | 0744306626 (+255744306626)`,
    `Mbeya         : ${origin}/mbeya | 0767306626 (+255767306626)`,
    `Dar es Salaam : ${origin}/dar | 0759306656 (+255759306656)`,
    ``,
    profile.closingNote,
    `Warm regards,`,
    profile.teamSignature,
  ].filter(line => line !== '').join('\n');
}

export function buildGuestCheckoutThankYouHtml(booking, folio = null, hotel = null, publicOrigin = 'https://ilongostan.com') {
  const data = normalizeMasterFolioData(booking, folio, hotel, { publicOrigin });
  const { booking: b, totals } = data;
  const profile = getCheckoutBranchProfile(b);
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const rebookUrl = `${origin}${profile.rebookPath}`;
  const portalUrl = `${origin}/portal#stays`;
  const waUrl = `https://wa.me/${b.hotelWhatsapp}`;
  const hasBalanceDue = totals.balanceDue > 0;
  const balanceBadge = hasBalanceDue
    ? `<strong style="color:#be123c;font-size:14px;">${htmlEsc(fmtTzsEmail(totals.balanceDue))}</strong> <span style="color:#be123c;font-size:12px;">(Balance Due)</span>`
    : `<strong style="color:#047857;font-size:14px;">TZS 0</strong> <span style="color:#047857;font-size:12px;">(Settled in Full &bull; Checked Out)</span>`;

  const sisterCards = Object.values(CHECKOUT_BRANCH_PROFILES).map(br => {
    const isCurrent = br.slug === profile.slug;
    return `<td width="33.33%" valign="top" style="padding:6px;">
      <div style="background:${isCurrent ? '#fffbeb' : '#ffffff'};border:1px solid ${isCurrent ? '#d4a853' : '#e2e8f0'};border-radius:8px;padding:10px 8px;text-align:center;">
        <div style="font-size:11px;font-weight:700;color:#0b0d18;margin-bottom:3px;">${htmlEsc(br.city)}</div>
        <div style="font-size:11px;color:#475569;margin-bottom:5px;">${htmlEsc(br.phone)}</div>
        <a href="${htmlEsc(`${origin}${br.rebookPath}`)}" style="font-size:11px;font-weight:700;color:#8a6a28;text-decoration:none;">Explore &rarr;</a>
      </div>
    </td>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <style>
    @media only screen and (max-width: 520px) {
      .ilo-email-outer { padding: 12px 6px !important; }
      .ilo-email-pad { padding: 18px 14px !important; }
      .ilo-summary-pad { padding: 14px 12px !important; }
      .ilo-kv-label { width: 108px !important; padding-right: 10px !important; font-size: 12px !important; }
      .ilo-kv-val { font-size: 13px !important; }
      .ilo-cta-btn { display: inline-block !important; width: auto !important; margin: 0 8px 8px 0 !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;-webkit-text-size-adjust:100%;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="ilo-email-outer" style="background:#f3f4f6;padding:20px 10px;">
    <tr>
      <td align="center">
        <!--[if mso]><table role="presentation" width="600" align="center" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td class="ilo-email-pad" style="background:#0b0d18;padding:22px 24px;border-bottom:4px solid #d4a853;text-align:left;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td width="44" valign="middle" style="padding-right:12px;">
                    <img src="${htmlEsc(origin)}/brand-bed-96x96.png" width="36" height="36" alt="ILONGOSTAN LODGE" style="display:block;width:36px;height:36px;border-radius:8px;border:1px solid #d4a853;">
                  </td>
                  <td valign="middle">
                    <div style="font-size:11px;letter-spacing:2px;color:#d4a853;font-weight:700;text-transform:uppercase;">Ilongostan Lodge &bull; Tanzania</div>
                    <h1 style="margin:4px 0 3px;font-size:20px;line-height:1.25;color:#ffffff;font-weight:700;">${htmlEsc(profile.headline)}</h1>
                    <div style="font-size:13px;line-height:1.4;color:#cbd5e1;">${htmlEsc(b.hotelName)} &bull; Invoice <strong style="color:#d4a853;white-space:nowrap;">#${htmlEsc(data.invoiceNumber)}</strong></div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="ilo-email-pad" style="padding:22px 24px;text-align:left;">
              <p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#1e293b;">
                Dear <strong>${htmlEsc(b.guestName)}</strong>,
              </p>
              <p style="margin:0 0 16px;font-size:14px;line-height:1.65;color:#334155;">
                ${htmlEsc(profile.openingNote)}
              </p>

              <div style="background:#fffbeb;border:1px solid #d4a853;border-left:4px solid #d4a853;border-radius:10px;padding:13px 15px;margin-bottom:18px;">
                <div style="font-size:11px;font-weight:700;letter-spacing:1.1px;text-transform:uppercase;color:#8a6a28;margin-bottom:4px;">Master Stay Invoice Attached (PDF)</div>
                <div style="font-size:13px;line-height:1.5;color:#451a03;">
                  Your official itemized <strong>Master Guest Stay Folio Invoice</strong> (<strong style="word-break:break-word;">${htmlEsc(data.filename)}</strong>) is attached to this email with your EAT check-in &amp; check-out timestamps, room &amp; incidental charges, and payment records.
                </div>
              </div>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fdfbf7;border:1px solid #e7d9b8;border-radius:10px;margin-bottom:18px;border-collapse:separate;">
                <tr>
                  <td class="ilo-summary-pad" style="padding:16px 18px;">
                    <div style="font-size:11px;font-weight:700;color:#8a6a28;letter-spacing:1.2px;text-transform:uppercase;margin-bottom:10px;">Stay Timeline &amp; Master Folio Summary</div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;color:#0f172a;">
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Booking Ref</td>
                        <td class="ilo-kv-val" style="padding:7px 0;font-family:'Courier New',Courier,monospace;font-weight:700;color:#0b0d18;border-bottom:1px solid #f1e8d4;">${htmlEsc(b.bookingRef)} <span style="font-family:sans-serif;font-weight:400;color:#64748b;font-size:12px;">(${htmlEsc(data.invoiceNumber)})</span></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Property &amp; Room</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.hotelName)}</strong> &middot; Room ${htmlEsc(b.roomName)}${b.roomTypeName ? ` (${htmlEsc(b.roomTypeName)})` : ''}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Check-In (EAT)</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(data.checkInDisplay)}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Check-Out (EAT)</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(data.checkOutDisplay)}</strong> <span style="color:#64748b;font-size:12px;">(${b.nights} night${b.nights > 1 ? 's' : ''})</span></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Room</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;">${htmlEsc(fmtTzsEmail(totals.roomChargesTotal))}</td>
                      </tr>
                      ${totals.kitchenChargesTotal > 0 ? `<tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Kitchen &amp; Bar</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;">${htmlEsc(fmtTzsEmail(totals.kitchenChargesTotal))}</td>
                      </tr>` : ''}
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Total Charges</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(fmtTzsEmail(totals.totalCharges))}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Total Paid</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong style="color:#047857;">${htmlEsc(fmtTzsEmail(totals.totalPaid))}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:9px 12px 2px 0;vertical-align:top;">Balance Status</td>
                        <td class="ilo-kv-val" style="padding:8px 0 2px;vertical-align:top;">${balanceBadge}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin-bottom:18px;font-size:13px;line-height:1.55;color:#334155;">
                <strong>We Value Your Stay Feedback:</strong> How was your time at ${htmlEsc(b.hotelName)}? Reply directly to this email or message our 24/7 front desk on <a href="${htmlEsc(waUrl)}" style="color:#047857;font-weight:600;text-decoration:none;">WhatsApp (+${htmlEsc(b.hotelWhatsapp)})</a> &mdash; our General Manager personally reviews every guest note.
              </div>

              <div style="margin:0 0 18px;">
                <a class="ilo-cta-btn" href="${htmlEsc(rebookUrl)}" style="display:inline-block;background:#d4a853;color:#0b0d18;text-decoration:none;font-weight:700;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 8px 8px 0;white-space:nowrap;">Book ${htmlEsc(profile.city)} Direct</a><a class="ilo-cta-btn" href="${htmlEsc(portalUrl)}" style="display:inline-block;background:#0b0d18;color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 0 8px 0;white-space:nowrap;">View My Stays &amp; History</a>
              </div>

              <p style="margin:0 0 18px;font-size:13px;line-height:1.6;color:#334155;">
                ${htmlEsc(profile.closingNote)}<br>
                <strong style="color:#0b0d18;">${htmlEsc(profile.teamSignature)}</strong><br>
                <span style="font-size:12px;color:#64748b;">24/7 Reception: ${htmlEsc(b.hotelPhone)} &bull; WhatsApp: +${htmlEsc(b.hotelWhatsapp)}</span>
              </p>

              <div style="border-top:1px solid #e2e8f0;padding-top:14px;">
                <div style="font-size:11px;font-weight:700;color:#64748b;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;text-align:center;">Our Sister Branches Across Tanzania</div>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>${sisterCards}</tr>
                </table>
              </div>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;padding:14px 20px;border-top:1px solid #e5e7eb;font-size:11px;color:#64748b;text-align:center;">
              &copy; ${new Date().getFullYear()} ILONGOSTAN LODGE &bull; ${htmlEsc(b.hotelAddress)}
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Generates the Master Stay Invoice PDF and emails a branch-tailored 5-star thank-you
 * + itemized folio summary strictly ONCE per checked-out booking.
 */
export async function sendGuestCheckoutThankYouEmail(
  env,
  db,
  booking,
  hotel = null,
  {
    folio = null,
    lodgeSettings = null,
    recipientEmail = '',
    publicOrigin = 'https://ilongostan.com',
    rawFetch = fetch,
    timeoutMs = 6000,
  } = {}
) {
  const data = normalizeMasterFolioData(booking, folio, hotel, { lodgeSettings, publicOrigin });
  const b = data.booking;
  const fallbackFilename = data.filename || buildMasterInvoiceFilename(b, folio);
  const recipient = stripCrLf(recipientEmail || b.guestEmail).toLowerCase();
  const replyTo = stripCrLf(env?.STAFF_ALERT_EMAIL || lodgeSettings?.email || hotel?.email || 'ilongostanhotels@gmail.com');
  const providers = getConfiguredEmailProviders(env);

  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipient)) {
    return {
      ok: false,
      status: 'missing_recipient',
      provider: 'none',
      recipient: '',
      filename: fallbackFilename,
      invoiceNumber: data.invoiceNumber,
      pdfBytes: null,
      detail: 'No valid guest email address.',
    };
  }

  const claim = await claimCheckoutEmailSlot(db, b.bookingRef, recipient);
  if (!claim.claimed) {
    return {
      ok: false,
      alreadySent: true,
      status: 'already_sent',
      provider: claim.provider || 'none',
      recipient: claim.recipient || recipient,
      filename: fallbackFilename,
      invoiceNumber: data.invoiceNumber,
      pdfBytes: null,
      detail: claim.inFlight
        ? 'Checkout thank-you invoice email is already being sent for this booking.'
        : 'Checkout thank-you invoice email was already sent once for this booking.',
    };
  }

  let finalized = false;
  try {
    const pdf = generateMasterStayInvoicePdf(b, folio, hotel, { lodgeSettings, publicOrigin });
    const fromName = stripCrLf(env?.BOOKING_FROM_NAME || 'ILONGOSTAN');
    const subject = `Thank You for Staying at ${b.hotelName} - Master Stay Invoice (${b.bookingRef})`;
    const textBody = buildGuestCheckoutThankYouText(b, folio, hotel, publicOrigin);
    const htmlBody = buildGuestCheckoutThankYouHtml(b, folio, hotel, publicOrigin);

    if (!providers.length) {
      await finalizeCheckoutEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: 'none' });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest_checkout',
        recipient,
        sender: stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
        subject,
        bookingRef: b.bookingRef,
        provider: 'd1_audit_only',
        status: 'not_configured',
        detail: 'No outbound guest email provider secret is configured yet.',
      });
      return {
        ok: false,
        status: 'not_configured',
        provider: 'none',
        recipient,
        filename: pdf.filename,
        invoiceNumber: pdf.invoiceNumber,
        pdfBytes: pdf.bytes,
        detail: 'No outbound email provider configured.',
      };
    }

    const cap = getDailyEmailCap(env, providers);
    const sentToday = await countRecentOutboundEmails(db, 24);
    if (sentToday >= cap) {
      await finalizeCheckoutEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: providers[0] });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest_checkout',
        recipient,
        sender: stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
        subject,
        bookingRef: b.bookingRef,
        provider: providers[0],
        status: 'quota_capped',
        detail: `Daily outbound cap (${cap}) reached (${sentToday} sent in last 24h).`,
      });
      return {
        ok: false,
        status: 'quota_capped',
        provider: providers[0],
        recipient,
        filename: pdf.filename,
        invoiceNumber: pdf.invoiceNumber,
        pdfBytes: pdf.bytes,
        detail: `Daily free email safety cap (${cap}/24h) reached.`,
      };
    }

    const dispatchRes = await dispatchWithFailover(
      env,
      providers,
      {
        fromName,
        toEmail: recipient,
        replyTo,
        subject,
        textBody,
        htmlBody,
        attachment: {
          filename: pdf.filename,
          mimeType: 'application/pdf',
          contentBase64: pdf.base64,
        },
      },
      rawFetch,
      timeoutMs
    );

    await finalizeCheckoutEmailSlot(db, b.bookingRef, recipient, {
      ok: Boolean(dispatchRes.ok),
      provider: dispatchRes.provider,
    });
    finalized = true;

    await logEmailAudit(db, {
      direction: 'outbound_guest_checkout',
      recipient,
      sender: dispatchRes.sender || stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
      subject,
      bookingRef: b.bookingRef,
      provider: dispatchRes.provider,
      status: dispatchRes.status,
      detail: dispatchRes.detail,
    });

    return {
      ok: Boolean(dispatchRes.ok),
      status: dispatchRes.status,
      provider: dispatchRes.provider,
      recipient,
      filename: pdf.filename,
      invoiceNumber: pdf.invoiceNumber,
      pdfBytes: pdf.bytes,
      detail: dispatchRes.detail || '',
    };
  } finally {
    if (!finalized) {
      await finalizeCheckoutEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: 'error' });
    }
  }
}

/**
 * Staff email alert dispatcher & inbound Cloudflare Email Routing logger.
 * Uses Cloudflare Email Sending (env.EMAIL_SENDER) if bound, optional Resend/Brevo/Gmail relay,
 * and always records an audit trail row in D1 email_alerts_log.
 */
const ALLOWED_STAFF_ALERT_EVENTS = new Set(['NEW_BOOKING', 'CANCELLED_BOOKING']);

export async function sendStaffBookingEmail(env, db, booking, hotel, eventKind = 'NEW_BOOKING', rawFetch = fetch) {
  if (!ALLOWED_STAFF_ALERT_EVENTS.has(String(eventKind || '').trim())) {
    return { provider: 'filtered', status: 'skipped_non_urgent' };
  }
  const recipient = String(env?.STAFF_ALERT_EMAIL || hotel?.email || 'ilongostanhotels@gmail.com').trim();
  const sender = String(env?.BOOKING_FROM_EMAIL || 'bookings@ilongostan.com').trim();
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
      let emailPayload = { from: sender, to: recipient, subject, text: textBody };
      try {
        const mod = await import('cloudflare:email');
        if (mod?.EmailMessage) {
          const safeSender = stripCrLf(sender);
          const safeRecipient = stripCrLf(recipient);
          const rawMime = [
            `From: <${safeSender}>`,
            `To: <${safeRecipient}>`,
            `Subject: ${encodeMimeSubject(subject)}`,
            `Date: ${new Date().toUTCString()}`,
            `Message-ID: <${crypto.randomUUID()}@${safeSender.split('@')[1] || 'ilongostan.com'}>`,
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=utf-8',
            '',
            textBody,
          ].join('\r\n');
          emailPayload = new mod.EmailMessage(safeSender, safeRecipient, rawMime);
        }
      } catch {}
      await env.EMAIL_SENDER.send(emailPayload);
      provider = 'cloudflare_email_service';
      status = 'sent';
    } catch (err) {
      provider = 'cloudflare_email_service';
      status = 'failed';
      detail = String(err?.message || err);
    }
  } else {
    const fallbackProviders = getConfiguredEmailProviders(env);
    if (fallbackProviders.length) {
      const res = await dispatchWithFailover(
        env,
        fallbackProviders,
        {
          fromName: `${stripCrLf(env?.BOOKING_FROM_NAME || 'ILONGOSTAN')} PMS Alerts`,
          toEmail: recipient,
          replyTo: recipient,
          subject,
          textBody,
        },
        rawFetch,
        5500
      );
      provider = res.provider;
      status = res.status;
      detail = res.detail || '';
    } else {
      detail = 'Staff alerted in real-time via HOTEL PMS WebSocket + FCM; outbound CF Email/Gmail/Resend will send automatically once configured.';
    }
  }

  await logEmailAudit(db, {
    direction: 'outbound',
    recipient,
    sender,
    subject,
    bookingRef: booking.booking_ref || null,
    provider,
    status,
    detail,
  });

  return { provider, status };
}

/**
 * Sends a single guest-facing status notification email when the hotel or reception
 * cancels or deletes a reservation, so the guest always has a permanent Gmail record.
 */
export async function sendGuestStatusEmail(
  env,
  db,
  booking,
  hotel = null,
  {
    cancelSource = '',
    cancelNote = '',
    publicOrigin = 'https://ilongostan.com',
    rawFetch = fetch,
    timeoutMs = 5500,
  } = {}
) {
  const b = normalizePdfBooking(booking, hotel);
  const recipient = String(booking?.guestEmail || booking?.guest_email || b.guestEmail || '').trim().toLowerCase();
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipient) || !b.bookingRef) {
    return { ok: false, status: 'skipped_no_email' };
  }

  if (db) {
    const already = await db.prepare(
      `SELECT id FROM email_alerts_log
       WHERE booking_ref = ? AND direction = 'outbound_guest_status' AND status = 'sent'
       LIMIT 1`
    ).bind(b.bookingRef).first().catch(() => null);
    if (already) {
      return { ok: true, alreadySent: true, status: 'already_sent', recipient };
    }
  }

  const providers = getConfiguredEmailProviders(env);
  if (!providers.length) {
    await logEmailAudit(db, {
      direction: 'outbound_guest_status',
      recipient,
      sender: stripCrLf(env?.GMAIL_SENDER_EMAIL || env?.BOOKING_FROM_EMAIL || 'leonardtrade1@gmail.com'),
      subject: `Reservation Update — ${b.hotelName} (${b.bookingRef})`,
      bookingRef: b.bookingRef,
      provider: 'none',
      status: 'not_configured',
      detail: 'No outbound email provider configured',
    });
    return { ok: false, status: 'not_configured', recipient };
  }

  const src = String(cancelSource || booking?.cancelSource || booking?.cancel_source || '').trim().toLowerCase();
  const note = String(cancelNote || booking?.cancelNote || booking?.cancel_note || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 300);
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const portalUrl = `${origin}/portal#stays`;

  let subject;
  let heading;
  let intro;
  if (src === 'guest_online') {
    subject = `Reservation Cancelled — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Reservation Cancelled';
    intro = `Your reservation (${b.bookingRef}) at ${b.hotelName} has been cancelled online as requested. Keep this email in your Gmail for your records.`;
  } else if (src === 'guest_via_reception') {
    subject = `Reservation Cancelled at Your Request — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Reservation Cancelled at Your Request';
    intro = `Our reception desk at ${b.hotelName} has processed your request to cancel your reservation (${b.bookingRef}).`;
  } else if (src === 'hotel_delete') {
    subject = `Reservation Removed by Hotel — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Reservation Removed by Hotel';
    intro = `${b.hotelName} removed your reservation (${b.bookingRef}) after manager verification.`;
  } else if (src === 'hotel_cancel') {
    subject = `Reservation Cancelled by Hotel — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Reservation Cancelled by Hotel';
    intro = `${b.hotelName} cancelled your reservation (${b.bookingRef}) after manager verification.`;
  } else {
    subject = `Reservation Update — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Reservation Status Updated';
    intro = `Your reservation (${b.bookingRef}) at ${b.hotelName} has been updated.`;
  }

  const textBody = [
    `ILONGOSTAN LODGE — ${heading.toUpperCase()}`,
    ``,
    `Dear ${b.guestName},`,
    intro,
    note ? `Hotel Note: ${note}` : '',
    ``,
    `Booking Reference : ${b.bookingRef}`,
    `Branch            : ${b.hotelName}`,
    `Room              : Room ${b.roomName}`,
    `Dates             : ${b.checkInDate} -> ${b.checkOutDate} (${b.nights} night(s))`,
    ``,
    `View full booking history in your Google-backed Guest Account: ${portalUrl}`,
    `24/7 Reception Phone / WhatsApp: ${b.hotelPhone}${b.hotelWhatsapp ? ` / +${b.hotelWhatsapp}` : ''}`,
  ].filter(Boolean).join('\n');

  const htmlBody = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:20px 10px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb;">
        <tr><td style="background:#0b0d18;padding:22px 24px;border-bottom:4px solid #d4a853;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
            <tr>
              <td width="44" valign="middle" style="padding-right:12px;">
                <img src="${htmlEsc(origin)}/brand-bed-96x96.png" width="36" height="36" alt="ILONGOSTAN LODGE" style="display:block;width:36px;height:36px;border-radius:8px;border:1px solid #d4a853;">
              </td>
              <td valign="middle">
                <div style="font-size:11px;letter-spacing:2px;color:#d4a853;font-weight:700;text-transform:uppercase;">Ilongostan Lodge &bull; Tanzania</div>
                <h1 style="margin:4px 0 3px;font-size:20px;color:#ffffff;font-weight:700;">${htmlEsc(heading)}</h1>
                <div style="font-size:13px;color:#cbd5e1;">${htmlEsc(b.hotelName)} &bull; Ref <strong style="color:#d4a853;">${htmlEsc(b.bookingRef)}</strong></div>
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:22px 24px;font-size:14px;line-height:1.6;color:#334155;">
          <p style="margin:0 0 12px;">Dear <strong>${htmlEsc(b.guestName)}</strong>,</p>
          <p style="margin:0 0 14px;">${htmlEsc(intro)}</p>
          ${note ? `<div style="background:#fffbeb;border:1px solid #e7d9b8;border-radius:10px;padding:12px 14px;margin-bottom:14px;color:#78350f;"><strong>Hotel Note:</strong> ${htmlEsc(note)}</div>` : ''}
          <div style="background:#fdfbf7;border:1px solid #e7d9b8;border-radius:10px;padding:14px 16px;margin-bottom:16px;font-size:13px;">
            <div><strong>Room:</strong> Room ${htmlEsc(b.roomName)}</div>
            <div><strong>Dates:</strong> ${htmlEsc(b.checkInDate)} &rarr; ${htmlEsc(b.checkOutDate)} (${b.nights} night${b.nights > 1 ? 's' : ''})</div>
          </div>
          <div style="margin:0 0 14px;">
            <a href="${htmlEsc(portalUrl)}" style="display:inline-block;background:#d4a853;color:#0b0d18;text-decoration:none;font-weight:700;font-size:13px;padding:11px 16px;border-radius:8px;">Open My Stays &amp; History</a>
          </div>
          <p style="margin:0;font-size:12px;color:#64748b;">Questions? Contact 24/7 reception at <strong>${htmlEsc(b.hotelPhone)}</strong>.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  const fromName = `${stripCrLf(env?.BOOKING_FROM_NAME || 'ILONGOSTAN')}`;
  const dispatchRes = await dispatchWithFailover(
    env,
    providers,
    {
      fromName,
      toEmail: recipient,
      replyTo: hotel?.email || env?.STAFF_ALERT_EMAIL || 'ilongostanhotels@gmail.com',
      subject,
      textBody,
      htmlBody,
    },
    rawFetch,
    timeoutMs
  );

  await logEmailAudit(db, {
    direction: 'outbound_guest_status',
    recipient,
    sender: dispatchRes.sender || stripCrLf(env?.GMAIL_SENDER_EMAIL || 'leonardtrade1@gmail.com'),
    subject,
    bookingRef: b.bookingRef,
    provider: dispatchRes.provider,
    status: dispatchRes.status,
    detail: dispatchRes.detail || '',
  });

  return {
    ok: Boolean(dispatchRes.ok),
    status: dispatchRes.status,
    provider: dispatchRes.provider,
    recipient,
    detail: dispatchRes.detail || '',
  };
}

export async function handleInboundEmailMessage(message, env) {
  const forwardTo = String(env?.STAFF_ALERT_EMAIL || 'ilongostanhotels@gmail.com').trim();
  const from = String(message?.from || 'unknown').slice(0, 160);
  const to = String(message?.to || 'bookings@ilongostan.com').slice(0, 160);
  const subject = String(message?.headers?.get?.('subject') || '(No Subject)').slice(0, 200);

  const rawFrom = String(message?.from || '').trim();
  const fromMatch = rawFrom.match(/<([^>]+)>/);
  const fromAddr = (fromMatch ? fromMatch[1] : rawFrom).trim().toLowerCase();
  const autoSubmitted = String(message?.headers?.get?.('auto-submitted') || '').trim().toLowerCase();
  const precedence = String(message?.headers?.get?.('precedence') || '').trim().toLowerCase();
  const isAutomatedNoise =
    !fromAddr ||
    fromAddr === '<>' ||
    (autoSubmitted && autoSubmitted !== 'no') ||
    ['bulk', 'junk', 'list', 'auto_reply', 'auto-reply'].includes(precedence) ||
    /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?|notifications?|auto-?reply)([@+._-]|$)/i.test(fromAddr);

  if (isAutomatedNoise) {
    if (env?.DB) {
      await logEmailAudit(env.DB, {
        direction: 'inbound',
        recipient: forwardTo,
        sender: from,
        subject: `${subject} [to:${to}]`,
        bookingRef: null,
        provider: 'cloudflare_email_routing',
        status: 'filtered_automated',
        detail: 'Suppressed automated, bulk, or no-reply inbound email',
      });
    }
    return { forwarded: false, status: 'filtered_automated' };
  }

  if (env?.DB) {
    await logEmailAudit(env.DB, {
      direction: 'inbound',
      recipient: forwardTo,
      sender: from,
      subject: `${subject} [to:${to}]`,
      bookingRef: null,
      provider: 'cloudflare_email_routing',
      status: 'forwarded',
      detail: 'Forwarded to staff inbox',
    });
  }

  if (typeof message?.forward === 'function') {
    await message.forward(forwardTo);
  }
  return { forwarded: true, status: 'forwarded' };
}
