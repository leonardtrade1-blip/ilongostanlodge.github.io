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

export const DEFAULT_GMAIL_SENDER_EMAIL = 'ilongostanhotels@gmail.com';
export const DEFAULT_NO_REPLY_EMAIL = 'noreply@ilongostan.com';

export function resetEmailTokenCache() {
  gmailTokenCache.clear();
}

function stripCrLf(val) {
  return String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function resolveGmailSenderEmail(env) {
  return stripCrLf(env?.GMAIL_SENDER_EMAIL || DEFAULT_GMAIL_SENDER_EMAIL);
}

export function resolveNoReplyEmail(env) {
  return stripCrLf(env?.NO_REPLY_EMAIL || DEFAULT_NO_REPLY_EMAIL);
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

export function buildBookingRfcMessageId(bookingRef, revision = 1) {
  const safeRef = String(bookingRef || 'booking')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
  const rev = Math.max(1, Math.round(Number(revision || 1) || 1));
  return `<ilo-${safeRef || 'booking'}-v${rev}@ilongostan.com>`;
}

export async function countRecentOutboundEmails(db, hours = 24) {
  if (!db) return 0;
  try {
    const cutoffIso = new Date(Date.now() - Math.max(1, Number(hours) || 24) * 3600_000).toISOString();
    const row = await db.prepare(
      `SELECT COUNT(*) AS cnt
       FROM email_alerts_log
       WHERE direction IN ('outbound', 'outbound_guest', 'outbound_guest_amendment', 'outbound_guest_checkout', 'outbound_guest_status')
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
  noReply = false,
  messageId = '',
  extraHeaders = {},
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
  const safeMsgId = stripCrLf(messageId);
  const resolvedMessageId = safeMsgId && safeMsgId.startsWith('<') && safeMsgId.endsWith('>')
    ? safeMsgId
    : `<${crypto.randomUUID()}@${domainPart}>`;

  const mixedBoundary = `ilo_mix_${crypto.randomUUID().replace(/-/g, '')}`;
  const altBoundary = `ilo_alt_${crypto.randomUUID().replace(/-/g, '')}`;

  const customHeaderLines = [];
  if (noReply) {
    customHeaderLines.push('Auto-Submitted: auto-generated');
    customHeaderLines.push('X-Auto-Response-Suppress: All');
  }
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      const safeK = stripCrLf(k).replace(/[^A-Za-z0-9-]/g, '');
      const safeV = stripCrLf(v);
      if (safeK && safeV) customHeaderLines.push(`${safeK}: ${safeV}`);
    }
  }

  const headers = [
    `From: ${safeFromName} <${safeFromEmail}>`,
    `To: <${safeToEmail}>`,
    safeReplyTo ? `Reply-To: <${safeReplyTo}>` : '',
    `Subject: ${encodeMimeSubject(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${resolvedMessageId}`,
    ...customHeaderLines,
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
  const sender = resolveGmailSenderEmail(env);
  const oauthAccount = stripCrLf(env?.GMAIL_OAUTH_ACCOUNT || '').toLowerCase();
  if (oauthAccount && oauthAccount !== sender.toLowerCase()) {
    return {
      ok: false,
      provider: 'gmail_api',
      sender,
      status: 'sender_account_mismatch',
      detail: 'GMAIL_OAUTH_ACCOUNT does not match GMAIL_SENDER_EMAIL',
    };
  }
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
  const sender = resolveGmailSenderEmail(env);
  const scriptAccount = stripCrLf(env?.GMAIL_APPS_SCRIPT_ACCOUNT || '').toLowerCase();
  if (scriptAccount && scriptAccount !== sender.toLowerCase()) {
    return {
      ok: false,
      provider: 'google_apps_script',
      sender,
      status: 'sender_account_mismatch',
      detail: 'GMAIL_APPS_SCRIPT_ACCOUNT does not match GMAIL_SENDER_EMAIL',
    };
  }

  const payload = {
    secret,
    to: stripCrLf(messageOpts.toEmail),
    replyTo: stripCrLf(messageOpts.replyTo),
    noReply: Boolean(messageOpts.noReply),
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
  const extraHeadersObj = {
    ...(messageOpts.noReply ? { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' } : {}),
    ...(messageOpts.extraHeaders && typeof messageOpts.extraHeaders === 'object' ? messageOpts.extraHeaders : {}),
  };
  const body = {
    sender: { name: stripCrLf(messageOpts.fromName || 'ILONGOSTAN'), email: sender },
    to: [{ email: stripCrLf(messageOpts.toEmail) }],
    replyTo: messageOpts.replyTo ? { email: stripCrLf(messageOpts.replyTo) } : undefined,
    headers: Object.keys(extraHeadersObj).length ? extraHeadersObj : undefined,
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
  const extraHeadersObj = {
    ...(messageOpts.noReply ? { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' } : {}),
    ...(messageOpts.extraHeaders && typeof messageOpts.extraHeaders === 'object' ? messageOpts.extraHeaders : {}),
  };
  const body = {
    from: `${stripCrLf(messageOpts.fromName || 'ILONGOSTAN')} <${sender}>`,
    to: [stripCrLf(messageOpts.toEmail)],
    reply_to: messageOpts.replyTo ? stripCrLf(messageOpts.replyTo) : undefined,
    headers: Object.keys(extraHeadersObj).length ? extraHeadersObj : undefined,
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
        sender: resolveGmailSenderEmail(env),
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
    `Hold Policy       : Online booking stays active until check-out (${booking?.checkOutTime || booking?.hotel_check_out_time || '10:00'} EAT on ${b.checkOutDate}) if not checked in.`,
    `Total Due Arrival : ${totalStr} (TZS 0 Paid Online - Pay Cash / M-Pesa / Yas Mixx / Airtel Money at Reception)`,
    (b.depositAmountTzs > 0 || b.paymentState === 'paid' || b.paymentState === 'partial')
      ? `Payment Policy    : Zero online refunds. After payment, only upgrades are allowed (no downgrades). For emergencies, contact front desk.`
      : '',
    lateInfo ? `Late-Night Notice : ${lateInfo.message}` : '',
    ``,
    `QUICK LINKS`,
    `-----------`,
    `View QR Pass & Express Pre-Check-In : ${portalUrl}`,
    `Google Maps Directions              : ${mapsUrl}`,
    `24/7 Reception Phone / WhatsApp     : ${b.hotelPhone} / +${b.hotelWhatsapp}`,
    ``,
    `This is an automated confirmation — please do not reply to this email. For assistance or arrival updates, call or WhatsApp 24/7 reception at ${b.hotelPhone}.`,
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
                <strong>Express Front-Desk Check-In &amp; Hold Policy:</strong> Present the attached PDF QR code (or reference <strong>${htmlEsc(b.bookingRef)}</strong>) at our 24/7 reception desk. Settle on arrival via Cash (TZS), M-Pesa, Yas Mixx, or Airtel Money. Online reservations stay active until check-out at <strong>${htmlEsc(booking?.checkOutTime || booking?.hotel_check_out_time || '10:00')} EAT</strong> on <strong>${htmlEsc(b.checkOutDate)}</strong> if not checked in.
              </div>

              <div style="margin:0 0 16px;">
                <a class="ilo-cta-btn" href="${htmlEsc(portalUrl)}" style="display:inline-block;background:#d4a853;color:#0b0d18;text-decoration:none;font-weight:700;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 8px 8px 0;white-space:nowrap;">Open Pass &amp; Pre-Check-In</a><a class="ilo-cta-btn" href="${htmlEsc(mapsUrl)}" style="display:inline-block;background:#0b0d18;color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 0 8px 0;white-space:nowrap;">Google Maps Directions</a>
              </div>

              <p style="margin:0;font-size:12px;color:#64748b;line-height:1.5;">
                This is an automated confirmation &mdash; please do not reply to this email. Need to adjust your arrival time or reach 24/7 reception? Call <strong>${htmlEsc(b.hotelPhone)}</strong> or WhatsApp <strong>+${htmlEsc(b.hotelWhatsapp)}</strong>.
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

async function finalizeAtomicEmailSlot(db, tableName, bookingRef, recipient, { ok, provider = 'none', rfcMessageId = '' }) {
  if (!ALLOWED_EMAIL_LOCK_TABLES[tableName]) {
    throw new Error(`Unsupported email lock table: ${tableName}`);
  }
  if (!db || !bookingRef) return;
  const nowIso = new Date().toISOString();
  try {
    if (ok) {
      if (tableName === 'booking_guest_emails' && rfcMessageId) {
        try {
          await db.prepare(
            `UPDATE booking_guest_emails
             SET status = 'sent', provider = ?, recipient = ?, sent_at = COALESCE(sent_at, ?), rfc_message_id = COALESCE(?, rfc_message_id)
             WHERE booking_ref = ?`
          ).bind(String(provider || 'none').slice(0, 60), recipient, nowIso, rfcMessageId, bookingRef).run();
          return;
        } catch {}
      }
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

async function claimAmendmentEmailSlot(db, bookingRef, revision, recipient) {
  if (!db || !bookingRef) return { claimed: true, mode: 'no_db' };
  const rev = Math.max(2, Math.round(Number(revision || 2) || 2));
  const nowIso = new Date().toISOString();
  const STALE_LEASE_MS = 5 * 60 * 1000;
  try {
    const ins = await db.prepare(
      `INSERT OR IGNORE INTO booking_amendment_emails(booking_ref, revision, recipient, status, provider, claimed_at, sent_at)
       VALUES(?, ?, ?, 'sending', 'pending', ?, NULL)`
    ).bind(bookingRef, rev, recipient, nowIso).run();
    if (Number(ins?.meta?.changes || 0) === 1) {
      return { claimed: true, mode: 'inserted' };
    }
    const row = await db.prepare(
      `SELECT status, provider, recipient, claimed_at, sent_at
       FROM booking_amendment_emails
       WHERE booking_ref = ? AND revision = ?`
    ).bind(bookingRef, rev).first();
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
        `UPDATE booking_amendment_emails
         SET status = 'sending', provider = 'pending', recipient = ?, claimed_at = ?
         WHERE booking_ref = ? AND revision = ? AND status = 'sending' AND claimed_at = ?`
      ).bind(recipient, nowIso, bookingRef, rev, row.claimed_at).run();
      if (Number(reclaim?.meta?.changes || 0) === 1) return { claimed: true, mode: 'reclaimed_stale' };
      return { claimed: false, alreadySent: true, inFlight: true, status: 'already_sent', provider: row.provider || 'pending', recipient: row.recipient || recipient };
    }
    const upd = await db.prepare(
      `UPDATE booking_amendment_emails
       SET status = 'sending', provider = 'pending', recipient = ?, claimed_at = ?
       WHERE booking_ref = ? AND revision = ? AND status != 'sent' AND status != 'sending'`
    ).bind(recipient, nowIso, bookingRef, rev).run();
    if (Number(upd?.meta?.changes || 0) === 1) return { claimed: true, mode: 'retried' };
    return { claimed: false, alreadySent: true, status: 'already_sent', provider: row.provider || 'none', recipient: row.recipient || recipient };
  } catch {
    return { claimed: true, mode: 'fallback_unlocked' };
  }
}

async function finalizeAmendmentEmailSlot(db, bookingRef, revision, recipient, { ok, provider = 'none', rfcMessageId = '' }) {
  if (!db || !bookingRef) return;
  const rev = Math.max(2, Math.round(Number(revision || 2) || 2));
  const nowIso = new Date().toISOString();
  try {
    if (ok) {
      await db.prepare(
        `UPDATE booking_amendment_emails
         SET status = 'sent', provider = ?, recipient = ?, rfc_message_id = COALESCE(?, rfc_message_id), sent_at = COALESCE(sent_at, ?)
         WHERE booking_ref = ? AND revision = ?`
      ).bind(String(provider || 'none').slice(0, 60), recipient, rfcMessageId || null, nowIso, bookingRef, rev).run();
    } else {
      await db.prepare(
        `UPDATE booking_amendment_emails
         SET status = 'failed_retryable', provider = ?, recipient = ?
         WHERE booking_ref = ? AND revision = ? AND status = 'sending'`
      ).bind(String(provider || 'none').slice(0, 60), recipient, bookingRef, rev).run();
    }
  } catch {}
}

async function fetchBookingEmailThreadIds(db, bookingRef, beforeRevision = 999) {
  if (!db || !bookingRef) return [];
  const ids = [];
  try {
    const rootRow = await db.prepare(
      "SELECT rfc_message_id FROM booking_guest_emails WHERE booking_ref = ? AND status = 'sent' LIMIT 1"
    ).bind(bookingRef).first();
    if (rootRow?.rfc_message_id && String(rootRow.rfc_message_id).startsWith('<')) {
      ids.push(String(rootRow.rfc_message_id).trim());
    }
  } catch {}
  try {
    const amendRows = await db.prepare(
      "SELECT rfc_message_id FROM booking_amendment_emails WHERE booking_ref = ? AND revision < ? AND status = 'sent' ORDER BY revision ASC"
    ).bind(bookingRef, beforeRevision).all();
    for (const r of amendRows?.results || []) {
      const mid = String(r?.rfc_message_id || '').trim();
      if (mid && mid.startsWith('<') && !ids.includes(mid)) ids.push(mid);
    }
  } catch {}
  return ids;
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
  const replyTo = resolveNoReplyEmail(env);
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
        sender: resolveGmailSenderEmail(env),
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
        sender: resolveGmailSenderEmail(env),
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

    const rfcMessageId = buildBookingRfcMessageId(b.bookingRef, 1);
    const dispatchRes = await dispatchWithFailover(
      env,
      providers,
      {
        fromName,
        toEmail: recipient,
        replyTo,
        noReply: true,
        messageId: rfcMessageId,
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
      rfcMessageId: dispatchRes.ok ? rfcMessageId : '',
    });
    finalized = true;

    await logEmailAudit(db, {
      direction: 'outbound_guest',
      recipient,
      sender: dispatchRes.sender || resolveGmailSenderEmail(env),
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

export function buildGuestAmendmentEmailText(booking, hotel = null, amendmentEntry = null, publicOrigin = 'https://ilongostan.com') {
  const b = normalizePdfBooking(booking, hotel, { latestAmendment: amendmentEntry });
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const portalUrl = `${origin}/portal?ref=${encodeURIComponent(b.bookingRef)}`;
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${b.lat},${b.lng}`;
  const rev = Math.max(2, Number(b.revision || amendmentEntry?.rev || 2));
  const totalStr = `TZS ${Math.round(b.totalTzs).toLocaleString('en-US')}`;
  const depositTzs = Math.max(0, Number(b.depositAmountTzs || amendmentEntry?.depositAmountTzs || 0));
  const balanceDue = b.paymentState === 'paid' && depositTzs === 0
    ? 0
    : Math.max(0, b.totalTzs - depositTzs);
  const deltaTzs = Number(amendmentEntry?.deltaTzs || 0);
  const changes = Array.isArray(amendmentEntry?.changes) ? amendmentEntry.changes : [];
  const headline = amendmentEntry?.kind === 'room_upgrade'
    ? `ROOM UPGRADE CONFIRMED (REV ${rev})`
    : `UPDATED BOOKING CONFIRMATION (REV ${rev})`;

  return [
    `ILONGOSTAN LODGE - ${headline}`,
    `SUPERSEDES PREVIOUS CONFIRMATION (REV ${rev - 1})`,
    ``,
    `Dear ${b.guestName},`,
    `Your reservation ${b.bookingRef} at ${b.hotelName} has been updated in place with front-desk reception.`,
    `This confirmation (Rev ${rev}) replaces all previous versions — any previous room assignment has been automatically released.`,
    `Your updated All-in-One PDF (${buildBookingPdfFilename(b)}) is attached.`,
    ``,
    changes.length ? `WHAT CHANGED (REV ${rev - 1} -> REV ${rev})` : '',
    changes.length ? `-----------------------------------` : '',
    ...changes.map(c => `- ${c.label || c.field}: ${c.from || '-'} -> ${c.to || '-'}`),
    deltaTzs !== 0 ? `- Price Difference : ${deltaTzs > 0 ? '+' : '-'}TZS ${Math.abs(Math.round(deltaTzs)).toLocaleString('en-US')}` : '',
    ``,
    `UPDATED BOOKING SUMMARY`,
    `-----------------------`,
    `Booking Reference : ${b.bookingRef} (Rev ${rev})`,
    `Branch            : ${b.hotelName} (${b.hotelAddress})`,
    `Assigned Room     : Room ${b.roomName}${b.roomFloor ? ` (${b.roomFloor})` : ''}${b.roomTypeName ? ` - ${b.roomTypeName}` : ''}`,
    `Guest             : ${b.guestName}${b.guestPhone ? ` (${b.guestPhone})` : ''}`,
    `Check-In          : ${b.checkInDate} (from 13:00 EAT)`,
    `Check-Out         : ${b.checkOutDate} (by ${booking?.checkOutTime || booking?.hotel_check_out_time || '10:00'} EAT) - ${b.nights} night(s)`,
    b.expectedArrivalTime ? `Expected Arrival  : ${b.expectedArrivalTime} EAT` : '',
    `Updated Total     : ${totalStr}`,
    depositTzs > 0 ? `Deposit Credited  : TZS ${Math.round(depositTzs).toLocaleString('en-US')}` : (b.paymentState === 'partial' ? `Deposit Status    : Deposit recorded and credited to this upgraded stay` : ''),
    `Balance at Desk   : TZS ${Math.round(balanceDue).toLocaleString('en-US')}`,
    ``,
    `View Updated QR Pass : ${portalUrl}`,
    `Google Maps          : ${mapsUrl}`,
    `24/7 Reception       : ${b.hotelPhone} / +${b.hotelWhatsapp}`,
    ``,
    `This is an automated update — please do not reply to this email. For assistance, call or WhatsApp 24/7 reception at ${b.hotelPhone}.`,
  ].filter(Boolean).join('\n');
}

export function buildGuestAmendmentEmailHtml(booking, hotel = null, amendmentEntry = null, publicOrigin = 'https://ilongostan.com') {
  const b = normalizePdfBooking(booking, hotel, { latestAmendment: amendmentEntry });
  const origin = String(publicOrigin || 'https://ilongostan.com').replace(/\/+$/, '');
  const portalUrl = `${origin}/portal?ref=${encodeURIComponent(b.bookingRef)}`;
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${b.lat},${b.lng}`;
  const rev = Math.max(2, Number(b.revision || amendmentEntry?.rev || 2));
  const totalStr = `TZS ${Math.round(b.totalTzs).toLocaleString('en-US')}`;
  const nightlyStr = `TZS ${Math.round(b.pricePerNightTzs).toLocaleString('en-US')}`;
  const depositTzs = Math.max(0, Number(b.depositAmountTzs || amendmentEntry?.depositAmountTzs || 0));
  const isPaidFull = b.paymentState === 'paid' && (depositTzs === 0 || depositTzs >= b.totalTzs);
  const balanceDue = isPaidFull ? 0 : Math.max(0, b.totalTzs - depositTzs);
  const balanceStr = `TZS ${Math.round(balanceDue).toLocaleString('en-US')}`;
  const deltaTzs = Number(amendmentEntry?.deltaTzs || 0);
  const changes = Array.isArray(amendmentEntry?.changes) ? amendmentEntry.changes : [];
  const headline = amendmentEntry?.kind === 'room_upgrade'
    ? `Room Upgrade Confirmed (Rev ${rev})`
    : `Booking Updated &amp; Confirmed (Rev ${rev})`;

  const changesHtml = changes.length ? `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;margin-bottom:16px;border-collapse:separate;">
      <tr>
        <td style="padding:14px 16px;">
          <div style="font-size:11px;font-weight:700;color:#065f46;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;">What Changed (Rev ${rev - 1} &rarr; Rev ${rev})</div>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:12.5px;color:#0f172a;">
            ${changes.map(c => `
              <tr>
                <td style="padding:5px 10px 5px 0;color:#065f46;font-weight:700;white-space:nowrap;vertical-align:top;">${htmlEsc(c.label || c.field)}</td>
                <td style="padding:5px 0;vertical-align:top;"><span style="color:#64748b;text-decoration:line-through;">${htmlEsc(c.from || '-')}</span> &rarr; <strong>${htmlEsc(c.to || '-')}</strong></td>
              </tr>
            `).join('')}
            ${deltaTzs !== 0 ? `
              <tr>
                <td style="padding:6px 10px 2px 0;color:#065f46;font-weight:700;white-space:nowrap;">Price Difference</td>
                <td style="padding:6px 0 2px;font-weight:700;color:${deltaTzs > 0 ? '#8a6a28' : '#047857'};">${deltaTzs > 0 ? '+' : '-'}TZS ${Math.abs(Math.round(deltaTzs)).toLocaleString('en-US')}</td>
              </tr>
            ` : ''}
          </table>
        </td>
      </tr>
    </table>
  ` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:20px 10px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td style="background:#0b0d18;padding:22px 24px;border-bottom:4px solid #d4a853;text-align:left;">
              <div style="font-size:11px;letter-spacing:2px;color:#d4a853;font-weight:700;text-transform:uppercase;">Ilongostan Lodge &bull; Supersedes Rev ${rev - 1}</div>
              <h1 style="margin:5px 0 3px;font-size:20px;line-height:1.25;color:#ffffff;font-weight:700;">${headline}</h1>
              <div style="font-size:13px;color:#cbd5e1;">${htmlEsc(b.hotelName)} &bull; Ref <strong style="color:#d4a853;">${htmlEsc(b.bookingRef)}</strong></div>
            </td>
          </tr>
          <tr>
            <td style="padding:22px 24px;text-align:left;">
              <p style="margin:0 0 12px;font-size:15px;color:#1e293b;">Dear <strong>${htmlEsc(b.guestName)}</strong>,</p>
              <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#334155;">
                Your reservation has been updated in place with reception. <strong>This updated confirmation (Rev ${rev}) supersedes all previous versions</strong> and your previous room assignment has been automatically released. Your revised PDF (<strong>${htmlEsc(buildBookingPdfFilename(b))}</strong>) is attached.
              </p>

              ${changesHtml}

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fdfbf7;border:1px solid #e7d9b8;border-radius:10px;margin-bottom:18px;border-collapse:separate;">
                <tr>
                  <td style="padding:16px 18px;">
                    <div style="font-size:11px;font-weight:700;color:#8a6a28;letter-spacing:1.2px;text-transform:uppercase;margin-bottom:10px;">Updated Reservation Summary (Rev ${rev})</div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;color:#0f172a;">
                      <tr><td style="width:118px;color:#64748b;font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #f1e8d4;">Booking Ref</td><td style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.bookingRef)}</strong> (Rev ${rev})</td></tr>
                      <tr><td style="width:118px;color:#64748b;font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #f1e8d4;">Assigned Room</td><td style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>Room ${htmlEsc(b.roomName)}</strong>${b.roomTypeName ? ` &middot; ${htmlEsc(b.roomTypeName)}` : ''}${b.roomFloor ? ` (${htmlEsc(b.roomFloor)})` : ''}</td></tr>
                      <tr><td style="width:118px;color:#64748b;font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #f1e8d4;">Primary Guest</td><td style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.guestName)}</strong>${b.guestPhone ? ` &middot; ${htmlEsc(b.guestPhone)}` : ''}</td></tr>
                      <tr><td style="width:118px;color:#64748b;font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #f1e8d4;">Stay Dates</td><td style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(b.checkInDate)}</strong> &rarr; <strong>${htmlEsc(b.checkOutDate)}</strong> (${b.nights} night${b.nights > 1 ? 's' : ''} &times; ${htmlEsc(nightlyStr)})</td></tr>
                      <tr><td style="width:118px;color:#64748b;font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #f1e8d4;">Updated Total</td><td style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(totalStr)}</strong></td></tr>
                      ${depositTzs > 0 ? `<tr><td style="width:118px;color:#065f46;font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #f1e8d4;">Deposit Credited</td><td style="padding:7px 0;border-bottom:1px solid #f1e8d4;color:#065f46;"><strong>-TZS ${Math.round(depositTzs).toLocaleString('en-US')}</strong></td></tr>` : ''}
                      <tr><td style="width:118px;color:#64748b;font-weight:600;padding:8px 10px 2px 0;">Balance at Desk</td><td style="padding:8px 0 2px;"><strong style="color:#065f46;font-size:15px;">${htmlEsc(balanceStr)}</strong></td></tr>
                    </table>
                  </td>
                </tr>
              </table>

              <div style="margin:0 0 16px;">
                <a href="${htmlEsc(portalUrl)}" style="display:inline-block;background:#d4a853;color:#0b0d18;text-decoration:none;font-weight:700;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 8px 8px 0;">Open Updated QR Pass</a><a href="${htmlEsc(mapsUrl)}" style="display:inline-block;background:#0b0d18;color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 0 8px 0;">Google Maps Directions</a>
              </div>

              <p style="margin:0;font-size:12px;color:#64748b;line-height:1.5;">
                This is an automated update &mdash; please do not reply to this email. For assistance, call <strong>${htmlEsc(b.hotelPhone)}</strong> or WhatsApp <strong>+${htmlEsc(b.hotelWhatsapp)}</strong>.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;padding:14px 20px;border-top:1px solid #e5e7eb;font-size:11px;color:#64748b;text-align:center;">
              &copy; ${new Date().getFullYear()} ILONGOSTAN LODGE &bull; ${htmlEsc(b.hotelAddress)}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Dispatches an RFC 5322 threaded updated confirmation + revised PDF (Rev N) strictly ONCE per (bookingRef, revision).
 * Automatically threads into the original Rev 1 confirmation in Gmail via In-Reply-To / References + matching subject.
 */
export async function sendGuestBookingAmendmentEmail(
  env,
  db,
  booking,
  hotel = null,
  {
    amendmentEntry = null,
    recipientEmail = '',
    extras = {},
    publicOrigin = 'https://ilongostan.com',
    rawFetch = fetch,
    timeoutMs = 5500,
  } = {}
) {
  const rev = Math.max(2, Math.round(Number(booking?.revision || amendmentEntry?.rev || 2) || 2));
  const b = normalizePdfBooking({ ...booking, revision: rev }, hotel, { ...extras, latestAmendment: amendmentEntry });
  const recipient = stripCrLf(recipientEmail || b.guestEmail).toLowerCase();
  const replyTo = resolveNoReplyEmail(env);
  const providers = getConfiguredEmailProviders(env);

  if (!recipient || !recipient.includes('@')) {
    return {
      ok: false,
      status: 'missing_recipient',
      provider: 'none',
      recipient: '',
      revision: rev,
      filename: buildBookingPdfFilename(b),
      detail: 'No valid guest email address.',
    };
  }

  const claim = await claimAmendmentEmailSlot(db, b.bookingRef, rev, recipient);
  if (!claim.claimed) {
    return {
      ok: false,
      alreadySent: true,
      status: 'already_sent',
      provider: claim.provider || 'none',
      recipient: claim.recipient || recipient,
      revision: rev,
      filename: buildBookingPdfFilename(b),
      detail: `Updated confirmation email for Rev ${rev} was already sent.`,
    };
  }

  let finalized = false;
  try {
    const pdf = generateBookingConfirmationPdf(b, hotel, { ...extras, latestAmendment: amendmentEntry, publicOrigin });
    const fromName = stripCrLf(env?.BOOKING_FROM_NAME || 'ILONGOSTAN');
    const subject = `Re: ${fromName} - Booking Confirmation & Check-In PDF (${b.bookingRef})`;
    const textBody = buildGuestAmendmentEmailText(b, hotel, amendmentEntry, publicOrigin);
    const htmlBody = buildGuestAmendmentEmailHtml(b, hotel, amendmentEntry, publicOrigin);
    const rfcMessageId = buildBookingRfcMessageId(b.bookingRef, rev);
    const prevThreadIds = await fetchBookingEmailThreadIds(db, b.bookingRef, rev);
    const extraHeaders = prevThreadIds.length
      ? {
          'In-Reply-To': prevThreadIds[prevThreadIds.length - 1],
          References: prevThreadIds.join(' '),
        }
      : {};

    if (!providers.length) {
      await finalizeAmendmentEmailSlot(db, b.bookingRef, rev, recipient, { ok: false, provider: 'none' });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest_amendment',
        recipient,
        sender: resolveGmailSenderEmail(env),
        subject,
        bookingRef: b.bookingRef,
        provider: 'd1_audit_only',
        status: 'not_configured',
        detail: `Rev ${rev}: No outbound guest email provider configured.`,
      });
      return {
        ok: false,
        status: 'not_configured',
        provider: 'none',
        recipient,
        revision: rev,
        filename: pdf.filename,
        pdfBytes: pdf.bytes,
        detail: 'No outbound email provider configured.',
      };
    }

    const cap = getDailyEmailCap(env, providers);
    const sentToday = await countRecentOutboundEmails(db, 24);
    if (sentToday >= cap) {
      await finalizeAmendmentEmailSlot(db, b.bookingRef, rev, recipient, { ok: false, provider: providers[0] });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest_amendment',
        recipient,
        sender: resolveGmailSenderEmail(env),
        subject,
        bookingRef: b.bookingRef,
        provider: providers[0],
        status: 'quota_capped',
        detail: `Rev ${rev}: Daily outbound cap (${cap}) reached (${sentToday} sent in last 24h).`,
      });
      return {
        ok: false,
        status: 'quota_capped',
        provider: providers[0],
        recipient,
        revision: rev,
        filename: pdf.filename,
        pdfBytes: pdf.bytes,
        detail: `Daily email safety cap (${cap}/24h) reached.`,
      };
    }

    const dispatchRes = await dispatchWithFailover(
      env,
      providers,
      {
        fromName,
        toEmail: recipient,
        replyTo,
        noReply: true,
        messageId: rfcMessageId,
        extraHeaders,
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

    await finalizeAmendmentEmailSlot(db, b.bookingRef, rev, recipient, {
      ok: Boolean(dispatchRes.ok),
      provider: dispatchRes.provider,
      rfcMessageId: dispatchRes.ok ? rfcMessageId : '',
    });
    finalized = true;

    await logEmailAudit(db, {
      direction: 'outbound_guest_amendment',
      recipient,
      sender: dispatchRes.sender || resolveGmailSenderEmail(env),
      subject,
      bookingRef: b.bookingRef,
      provider: dispatchRes.provider,
      status: dispatchRes.status,
      detail: `rev:${rev}${prevThreadIds.length ? ` threaded:${prevThreadIds.length}` : ''} ${dispatchRes.detail || ''}`.trim(),
    });

    return {
      ok: Boolean(dispatchRes.ok),
      status: dispatchRes.status,
      provider: dispatchRes.provider,
      recipient,
      revision: rev,
      threaded: prevThreadIds.length > 0,
      rfcMessageId,
      filename: pdf.filename,
      pdfBytes: pdf.bytes,
      detail: dispatchRes.detail || '',
    };
  } finally {
    if (!finalized) {
      await finalizeAmendmentEmailSlot(db, b.bookingRef, rev, recipient, { ok: false, provider: 'error' });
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
    headline: 'Asante Sana for Staying With Us',
    openingNote: 'Thank you for staying with us at Ilongostan Lodge Dodoma. We hope you had a comfortable stay and wish you safe travels ahead.',
    closingNote: 'We look forward to welcoming you again on your next visit to Dodoma.',
    teamSignature: 'Ilongostan Lodge Dodoma Team',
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
    headline: 'Asante Sana for Staying With Us',
    openingNote: 'Thank you for staying with us at Ilongostan Lodge Mbeya. We hope you rested well and wish you a safe journey onward.',
    closingNote: 'We hope to welcome you back whenever you visit Mbeya again.',
    teamSignature: 'Ilongostan Lodge Mbeya Team',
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
    headline: 'Asante Sana & Safe Travels',
    openingNote: 'Thank you for staying with us at Ilongostan Lodge Dar es Salaam. We hope you had a restful stay and wish you a smooth, safe trip ahead.',
    closingNote: 'We would be glad to welcome you again next time you are in Dar es Salaam.',
    teamSignature: 'Ilongostan Lodge Dar es Salaam Team',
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
    ? `${fmtTzsEmail(totals.balanceDue)} (Due)`
    : 'TZS 0 (Paid)';

  return [
    `ILONGOSTAN LODGE - MASTER STAY INVOICE`,
    ``,
    `Dear ${b.guestName},`,
    ``,
    profile.openingNote,
    ``,
    `Your Master Stay Invoice is attached as a PDF.`,
    ``,
    `STAY SUMMARY`,
    `------------`,
    `Booking Ref  : ${b.bookingRef}`,
    `Invoice      : ${data.invoiceNumber}`,
    `Branch       : ${b.hotelName}`,
    `Room         : Room ${b.roomName}${b.roomTypeName ? ` (${b.roomTypeName})` : ''}`,
    `Check-In     : ${data.checkInDisplay}`,
    `Check-Out    : ${data.checkOutDisplay} (${b.nights} night${b.nights > 1 ? 's' : ''})`,
    totals.kitchenChargesTotal > 0 ? `Room Charges : ${fmtTzsEmail(totals.roomChargesTotal)}` : null,
    totals.kitchenChargesTotal > 0 ? `Kitchen & Bar: ${fmtTzsEmail(totals.kitchenChargesTotal)}` : null,
    `Total        : ${fmtTzsEmail(totals.totalCharges)}`,
    `Paid         : ${fmtTzsEmail(totals.totalPaid)}`,
    `Balance      : ${balanceText}`,
    ``,
    `This is an automated message — please do not reply to this email. If you have any questions or feedback, call 24/7 reception at ${b.hotelPhone} or message us on WhatsApp (+${b.hotelWhatsapp}).`,
    ``,
    `Book again : ${rebookUrl}`,
    `My stays   : ${portalUrl}`,
    ``,
    profile.closingNote,
    ``,
    `Warm regards,`,
    profile.teamSignature,
    `Tel: ${b.hotelPhone} | WhatsApp: +${b.hotelWhatsapp}`,
  ].filter(line => line !== null).join('\n');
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
    ? `<strong style="color:#be123c;font-size:14px;">${htmlEsc(fmtTzsEmail(totals.balanceDue))}</strong> <span style="color:#be123c;font-size:12px;">(Due)</span>`
    : `<strong style="color:#047857;font-size:14px;">TZS 0</strong> <span style="color:#047857;font-size:12px;">(Paid)</span>`;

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
              <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#334155;">
                ${htmlEsc(profile.openingNote)}
              </p>
              <p style="margin:0 0 18px;font-size:14px;line-height:1.55;color:#334155;">
                Your <strong>Master Stay Invoice</strong> is attached as a PDF.
              </p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fdfbf7;border:1px solid #e7d9b8;border-radius:10px;margin-bottom:18px;border-collapse:separate;">
                <tr>
                  <td class="ilo-summary-pad" style="padding:16px 18px;">
                    <div style="font-size:11px;font-weight:700;color:#8a6a28;letter-spacing:1.2px;text-transform:uppercase;margin-bottom:10px;">Stay Summary</div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;color:#0f172a;">
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Booking Ref</td>
                        <td class="ilo-kv-val" style="padding:7px 0;font-family:'Courier New',Courier,monospace;font-weight:700;color:#0b0d18;border-bottom:1px solid #f1e8d4;">${htmlEsc(b.bookingRef)}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Room</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>Room ${htmlEsc(b.roomName)}</strong>${b.roomTypeName ? ` (${htmlEsc(b.roomTypeName)})` : ''} &middot; ${htmlEsc(b.hotelName)}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Check-In</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(data.checkInDisplay)}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Check-Out</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(data.checkOutDisplay)}</strong> <span style="color:#64748b;font-size:12px;">(${b.nights} night${b.nights > 1 ? 's' : ''})</span></td>
                      </tr>
                      ${totals.kitchenChargesTotal > 0 ? `<tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Room Charges</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;">${htmlEsc(fmtTzsEmail(totals.roomChargesTotal))}</td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Kitchen &amp; Bar</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;">${htmlEsc(fmtTzsEmail(totals.kitchenChargesTotal))}</td>
                      </tr>` : ''}
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Total</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong>${htmlEsc(fmtTzsEmail(totals.totalCharges))}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:7px 12px 7px 0;vertical-align:top;border-bottom:1px solid #f1e8d4;">Paid</td>
                        <td class="ilo-kv-val" style="padding:7px 0;border-bottom:1px solid #f1e8d4;"><strong style="color:#047857;">${htmlEsc(fmtTzsEmail(totals.totalPaid))}</strong></td>
                      </tr>
                      <tr>
                        <td class="ilo-kv-label" style="width:118px;white-space:nowrap;color:#64748b;font-size:12px;font-weight:600;padding:9px 12px 2px 0;vertical-align:top;">Balance</td>
                        <td class="ilo-kv-val" style="padding:8px 0 2px;vertical-align:top;">${balanceBadge}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 16px;font-size:13px;line-height:1.55;color:#334155;">
                This is an automated message &mdash; please do not reply to this email. If you have any questions or feedback, call 24/7 reception at <strong>${htmlEsc(b.hotelPhone)}</strong> or message us on <a href="${htmlEsc(waUrl)}" style="color:#047857;font-weight:600;text-decoration:none;">WhatsApp (+${htmlEsc(b.hotelWhatsapp)})</a>.
              </p>

              <div style="margin:0 0 18px;">
                <a class="ilo-cta-btn" href="${htmlEsc(rebookUrl)}" style="display:inline-block;background:#d4a853;color:#0b0d18;text-decoration:none;font-weight:700;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 8px 8px 0;white-space:nowrap;">Book Again</a><a class="ilo-cta-btn" href="${htmlEsc(portalUrl)}" style="display:inline-block;background:#0b0d18;color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:11px 16px;border-radius:8px;margin:0 0 8px 0;white-space:nowrap;">My Stays</a>
              </div>

              <p style="margin:0;font-size:13px;line-height:1.6;color:#334155;">
                ${htmlEsc(profile.closingNote)}<br><br>
                Warm regards,<br>
                <strong style="color:#0b0d18;">${htmlEsc(profile.teamSignature)}</strong><br>
                <span style="font-size:12px;color:#64748b;">Tel: ${htmlEsc(b.hotelPhone)} &bull; WhatsApp: +${htmlEsc(b.hotelWhatsapp)}</span>
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;padding:14px 20px;border-top:1px solid #e5e7eb;font-size:11px;color:#64748b;text-align:center;">
              &copy; ${new Date().getFullYear()} ILONGOSTAN LODGE &bull; ${htmlEsc(b.hotelAddress)}
              <div style="margin-top:4px;">Branches: <a href="${htmlEsc(`${origin}/dodoma`)}" style="color:#64748b;text-decoration:none;">Dodoma</a> &bull; <a href="${htmlEsc(`${origin}/mbeya`)}" style="color:#64748b;text-decoration:none;">Mbeya</a> &bull; <a href="${htmlEsc(`${origin}/dar`)}" style="color:#64748b;text-decoration:none;">Dar es Salaam</a></div>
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
 * Generates the Master Stay Invoice PDF and emails a branch-tailored thank-you
 * and stay summary strictly ONCE per checked-out booking.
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
  const replyTo = resolveNoReplyEmail(env);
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
    const subject = `Thank you for staying at ${b.hotelName} - Master Stay Invoice (${b.bookingRef})`;
    const textBody = buildGuestCheckoutThankYouText(b, folio, hotel, publicOrigin);
    const htmlBody = buildGuestCheckoutThankYouHtml(b, folio, hotel, publicOrigin);

    if (!providers.length) {
      await finalizeCheckoutEmailSlot(db, b.bookingRef, recipient, { ok: false, provider: 'none' });
      finalized = true;
      await logEmailAudit(db, {
        direction: 'outbound_guest_checkout',
        recipient,
        sender: resolveGmailSenderEmail(env),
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
        sender: resolveGmailSenderEmail(env),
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
        noReply: true,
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
      sender: dispatchRes.sender || resolveGmailSenderEmail(env),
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
 * Uses Cloudflare Email Sending (env.EMAIL_SENDER) if bound, optional Gmail/Apps Script/Brevo/Resend relay,
 * and always records an audit trail row in D1 email_alerts_log.
 *
 * Both NEW_BOOKING and CANCELLED_BOOKING alerts to ilongostanhotels@gmail.com are suppressed
 * because ilongostanhotels@gmail.com is the outbound sender (confirmations & cancellation notices
 * go directly to customers and appear in its Sent folder, while PMS tracks all bookings/cancels live).
 * Explicit SYSTEM_ALERT notifications still dispatch to STAFF_ALERT_EMAIL when instructed.
 */
const ALLOWED_STAFF_ALERT_EVENTS = new Set(['SYSTEM_ALERT']);

export async function sendStaffBookingEmail(env, db, booking, hotel, eventKind = '', rawFetch = fetch) {
  const normalizedKind = String(eventKind || '').trim();
  if (normalizedKind === 'NEW_BOOKING' || normalizedKind === 'CANCELLED_BOOKING') {
    return { ok: false, provider: 'filtered', status: 'skipped_sender_owned', skipped: true };
  }
  if (!ALLOWED_STAFF_ALERT_EVENTS.has(normalizedKind)) {
    return { ok: false, provider: 'filtered', status: 'skipped_non_urgent', skipped: true };
  }
  const recipient = String(env?.STAFF_ALERT_EMAIL || hotel?.email || DEFAULT_GMAIL_SENDER_EMAIL).trim();
  const sender = env?.EMAIL_SENDER
    ? String(env?.BOOKING_FROM_EMAIL || 'bookings@ilongostan.com').trim()
    : resolveGmailSenderEmail(env);
  const subject = stripCrLf(booking?.subject || `[SYSTEM ALERT] ${hotel?.city || booking.hotel_id || 'ILONGOSTAN'}`);

  const textBody = booking?.message
    ? [
        `Ilongostan Lodge — System Alert`,
        `Event: ${normalizedKind}`,
        String(booking.message),
      ].join('\n')
    : [
        `Ilongostan Lodge — ${hotel?.name || booking.hotel_id}`,
        `Event: ${normalizedKind}`,
        `Reference: ${booking.booking_ref || 'N/A'} (PMS ID: ${booking.pms_booking_id || 'locked'})`,
        `Room: ${booking.room_name || 'N/A'}`,
        `Dates: ${booking.check_in_date || ''} -> ${booking.check_out_date || ''} (${booking.nights || 1} night(s))`,
        `Guest: ${booking.guest_name || ''} | Phone: ${booking.guest_phone || ''}${booking.guest_email ? ` | Email: ${booking.guest_email}` : ''}`,
        `Total Quoted: TZS ${Number(booking.total_tzs || 0).toLocaleString()}`,
        booking.expected_arrival_time ? `ETA: ${booking.expected_arrival_time}` : '',
        booking.special_requests ? `Notes: ${booking.special_requests}` : '',
      ].filter(Boolean).join('\n');

  let provider = 'd1_audit_only';
  let status = 'logged';
  let detail = '';
  let effectiveSender = sender;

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
            'Auto-Submitted: auto-generated',
            'X-Auto-Response-Suppress: All',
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
          fromName: `${stripCrLf(env?.BOOKING_FROM_NAME || 'ILONGOSTAN')} System Alerts`,
          toEmail: recipient,
          noReply: true,
          subject,
          textBody,
        },
        rawFetch,
        5500
      );
      provider = res.provider;
      status = res.status;
      detail = res.detail || '';
      if (res.sender) effectiveSender = res.sender;
    } else {
      detail = 'Staff alerted in real-time via HOTEL PMS WebSocket + FCM; outbound CF Email/Gmail/Resend will send automatically once configured.';
    }
  }

  await logEmailAudit(db, {
    direction: 'outbound',
    recipient,
    sender: effectiveSender,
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
  const recipient = stripCrLf(booking?.guestEmail || booking?.guest_email || b.guestEmail || '').toLowerCase();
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
      sender: resolveGmailSenderEmail(env),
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
    subject = `Reservation Cancelled via Front Desk — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Reservation Cancelled via Front Desk';
    intro = `Our front desk at ${b.hotelName} has processed your request to cancel your reservation (${b.bookingRef}).`;
  } else if (src === 'hotel_delete') {
    subject = `Reservation Cancelled by Front Desk — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Cancelled by Front Desk / Management';
    intro = `Your reservation (${b.bookingRef}) at ${b.hotelName} was cancelled and removed by hotel front desk / management.`;
  } else if (src === 'hotel_cancel') {
    subject = `Reservation Cancelled by Front Desk — ${b.hotelName} (${b.bookingRef})`;
    heading = 'Cancelled by Front Desk / Management';
    intro = `Your reservation (${b.bookingRef}) at ${b.hotelName} was cancelled by hotel front desk / management.`;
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
    `This is an automated notice — please do not reply to this email. Questions? Contact 24/7 Reception Phone / WhatsApp: ${b.hotelPhone}${b.hotelWhatsapp ? ` / +${b.hotelWhatsapp}` : ''}`,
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
          <p style="margin:0;font-size:12px;color:#64748b;">This is an automated notice &mdash; please do not reply to this email. Questions? Contact 24/7 reception at <strong>${htmlEsc(b.hotelPhone)}</strong>.</p>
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
      replyTo: resolveNoReplyEmail(env),
      noReply: true,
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
    sender: dispatchRes.sender || resolveGmailSenderEmail(env),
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
  const forwardTo = String(env?.STAFF_ALERT_EMAIL || DEFAULT_GMAIL_SENDER_EMAIL).trim();
  const from = String(message?.from || 'unknown').slice(0, 160);
  const to = String(message?.to || 'bookings@ilongostan.com').slice(0, 160);
  const subject = String(message?.headers?.get?.('subject') || '(No Subject)').slice(0, 200);

  const rawTo = String(message?.to || '').trim();
  const toMatch = rawTo.match(/<([^>]+)>/);
  const toAddr = (toMatch ? toMatch[1] : rawTo).trim().toLowerCase();
  if (/^(no-?reply|do-?not-?reply)([@+._-]|$)/i.test(toAddr)) {
    if (typeof message?.setReject === 'function') {
      message.setReject('This automated mailbox does not accept replies. Please call or WhatsApp ILONGOSTAN LODGE 24/7 Reception.');
    }
    if (env?.DB) {
      await logEmailAudit(env.DB, {
        direction: 'inbound',
        recipient: toAddr,
        sender: from,
        subject: `${subject} [to:${to}]`,
        bookingRef: null,
        provider: 'cloudflare_email_routing',
        status: 'rejected_noreply',
        detail: 'Rejected reply to automated no-reply address',
      });
    }
    return { forwarded: false, rejected: true, status: 'rejected_noreply' };
  }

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
