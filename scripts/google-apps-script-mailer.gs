/**
 * Ilongostan Lodge — Zero-Cost Google Apps Script Email Relay (Fallback Provider)
 * Quota: 100 recipients/day FREE forever on consumer Gmail (ilongostanhotels@gmail.com)
 *        with zero OAuth2 refresh-token expiration risk.
 *
 * Setup:
 *  1. Open https://script.google.com while signed in as ilongostanhotels@gmail.com.
 *  2. Create a new project ("Ilongostan Lodge Email Relay") and paste this file into Code.gs.
 *  3. Project Settings -> Script Properties -> Add property:
 *       Key:   MAILER_SECRET
 *       Value: <random 64-char hex string shared with Cloudflare Worker GMAIL_APPS_SCRIPT_SECRET>
 *  4. Deploy -> New deployment -> Type: Web app
 *       Execute as: Me (ilongostanhotels@gmail.com)
 *       Who has access: Anyone
 *  5. Copy the Web App URL into Cloudflare Worker secret `GMAIL_APPS_SCRIPT_URL`
 *     and set `GMAIL_APPS_SCRIPT_ACCOUNT` to `ilongostanhotels@gmail.com`.
 */

function constantTimeEquals_(a, b) {
  var strA = String(a || '');
  var strB = String(b || '');
  if (!strA || strA.length !== strB.length) return false;
  var diff = 0;
  for (var i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'ilongostan-lodge-apps-script-relay',
    remainingQuota: MailApp.getRemainingDailyQuota(),
  });
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: 'Missing request payload' });
    }
    var payload = JSON.parse(e.postData.contents);
    var expectedSecret = PropertiesService.getScriptProperties().getProperty('MAILER_SECRET') || '';
    if (!expectedSecret || !constantTimeEquals_(payload.secret, expectedSecret)) {
      return jsonResponse_({ ok: false, error: 'Unauthorized relay secret' });
    }

    var to = String(payload.to || '').trim();
    var subject = String(payload.subject || '').trim();
    if (!to || to.indexOf('@') < 1 || !subject) {
      return jsonResponse_({ ok: false, error: 'Recipient and subject are required' });
    }

    var remaining = MailApp.getRemainingDailyQuota();
    if (remaining <= 0) {
      return jsonResponse_({ ok: false, error: 'Apps Script daily email quota exhausted', remainingQuota: 0 });
    }

    var blobs = [];
    if (Array.isArray(payload.attachments)) {
      for (var i = 0; i < payload.attachments.length; i++) {
        var att = payload.attachments[i];
        if (!att || !att.contentBase64 || !att.filename) continue;
        var decoded = Utilities.base64Decode(String(att.contentBase64));
        blobs.push(Utilities.newBlob(decoded, String(att.mimeType || 'application/pdf'), String(att.filename)));
      }
    }

    var NO_REPLY_EMAIL = 'noreply@ilongostan.com';
    var effectiveReplyTo = String(payload.replyTo || '').trim();
    if (!effectiveReplyTo && payload.noReply) {
      effectiveReplyTo = NO_REPLY_EMAIL;
    }

    var mailOptions = {
      name: String(payload.senderName || 'ILONGOSTAN').slice(0, 80),
      replyTo: effectiveReplyTo || NO_REPLY_EMAIL,
      htmlBody: payload.htmlBody ? String(payload.htmlBody) : undefined,
      attachments: blobs.length ? blobs : undefined,
    };

    MailApp.sendEmail(to, subject, String(payload.textBody || ''), mailOptions);

    return jsonResponse_({
      ok: true,
      remainingQuota: MailApp.getRemainingDailyQuota(),
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: String(err && err.message ? err.message : err),
    });
  }
}
