#!/usr/bin/env node
/**
 * Ilongostan Lodge — Interactive Gmail Sender Verification & Cutover Server
 *
 * Serves a local-only (127.0.0.1) verification dashboard at /start so the owner
 * can authorize `ilongostanhotels@gmail.com` via Google OAuth2 (Gmail API, 500/day)
 * OR connect a Google Apps Script relay under `ilongostanhotels@gmail.com` (100/day),
 * strictly verifies the authenticated Google email matches `ilongostanhotels@gmail.com`,
 * updates `C:\Users\MKT\.hotel-release-secrets\gmail-mailer-secrets.json` (with backup),
 * and pushes live secrets directly to Cloudflare Workers (`ilongostan-lodge-web`).
 *
 * Usage:
 *   npm run mail:rotate-sender
 *   node scripts/rotate-gmail-sender.mjs --no-open --port 8789
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const TARGET_SENDER = 'ilongostanhotels@gmail.com';
const NO_REPLY_EMAIL = 'noreply@ilongostan.com';
const SECRETS_DIR = 'C:\\Users\\MKT\\.hotel-release-secrets';
const GMAIL_SECRETS_PATH = path.join(SECRETS_DIR, 'gmail-mailer-secrets.json');
const CF_TOKEN_PATH = path.join(SECRETS_DIR, 'cloudflare-website-api-token.txt');
const CF_ACCOUNT_ID = '162bb8e9ee91cf94c58f149168e03ec4';
const CF_WORKER_NAME = 'ilongostan-lodge-web';
const OAUTH_SCOPES = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email';

function parseArgs(argv) {
  const args = { port: 8789, redirectUri: '', code: '', dryRun: false, skipCloudflare: false, noOpen: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) args.port = Number(argv[++i]) || 8789;
    else if (a === '--redirect-uri' && argv[i + 1]) args.redirectUri = String(argv[++i]).trim();
    else if (a === '--code' && argv[i + 1]) args.code = String(argv[++i]).trim();
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--skip-cloudflare') args.skipCloudflare = true;
    else if (a === '--no-open' || a === '--server') args.noOpen = true;
  }
  return args;
}

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

function readExistingSecrets() {
  if (!fs.existsSync(GMAIL_SECRETS_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(GMAIL_SECRETS_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}

async function putWranglerSecret(key, value, cfToken) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/workers/scripts/${CF_WORKER_NAME}/secrets`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${cfToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: key, text: String(value), type: 'secret_text' }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(`Cloudflare secret upload failed for ${key} (HTTP ${res.status}): ${JSON.stringify(data?.errors || [])}`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 65536) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function renderShellPage(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escHtml(title)}</title>
  <style>
    :root { --bg:#07070d; --card:#12131f; --gold:#d4a853; --gold-lt:#f0d38c; --text:#f3f4f6; --muted:#9ca3af; --ok:#34d399; --err:#fb7185; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:radial-gradient(circle at top,#17182a 0%,var(--bg) 60%); color:var(--text); min-height:100vh; padding:24px 16px 48px; }
    .wrap { max-width:760px; margin:0 auto; display:flex; flex-direction:column; gap:18px; }
    .header { background:linear-gradient(155deg,#171829,#0c0d16); border:1px solid rgba(212,168,83,.42); border-radius:20px; padding:22px 24px; }
    .kicker { font-size:11px; letter-spacing:2px; text-transform:uppercase; color:var(--gold); font-weight:700; }
    h1 { margin:6px 0 8px; font-size:1.55rem; color:#fff; }
    .sub { margin:0; color:var(--muted); font-size:.92rem; line-height:1.55; }
    .pills { display:flex; flex-wrap:wrap; gap:8px; margin-top:14px; }
    .pill { font-size:.76rem; font-weight:700; padding:5px 11px; border-radius:999px; background:rgba(212,168,83,.12); border:1px solid rgba(212,168,83,.35); color:var(--gold-lt); }
    .pill.ok { background:rgba(52,211,153,.12); border-color:rgba(52,211,153,.4); color:#a7f3d0; }
    .card { background:var(--card); border:1px solid rgba(255,255,255,.1); border-radius:18px; padding:20px 22px; }
    .card h2 { margin:0 0 8px; font-size:1.12rem; color:var(--gold-lt); }
    .card p { margin:0 0 12px; color:var(--muted); font-size:.88rem; line-height:1.55; }
    .step-box { background:rgba(255,255,255,.03); border:1px solid rgba(255,255,255,.08); border-radius:12px; padding:12px 14px; margin-bottom:12px; font-size:.85rem; line-height:1.55; }
    .copy-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-top:8px; }
    code.uri { background:#090a12; border:1px solid rgba(212,168,83,.35); color:var(--gold-lt); padding:8px 11px; border-radius:9px; font-size:.82rem; word-break:break-all; flex:1; }
    label { display:block; font-size:.75rem; font-weight:700; letter-spacing:.7px; text-transform:uppercase; color:var(--muted); margin:10px 0 5px; }
    input[type="text"], input[type="url"], input[type="password"] { width:100%; padding:10px 12px; border-radius:10px; border:1px solid rgba(255,255,255,.16); background:#0a0b13; color:#fff; font-size:.88rem; }
    .btn { display:inline-flex; align-items:center; justify-content:center; gap:8px; padding:11px 18px; border-radius:11px; border:1px solid rgba(255,255,255,.16); background:rgba(255,255,255,.06); color:#fff; font-weight:700; font-size:.88rem; cursor:pointer; text-decoration:none; }
    .btn:hover { border-color:var(--gold); }
    .btn-gold { background:linear-gradient(135deg,#e2b963,#c49234); color:#090910; border-color:#f0d38c; }
    .btn-gold:hover { filter:brightness(1.06); }
    .btn-row { display:flex; flex-wrap:wrap; gap:10px; margin-top:12px; }
    .alert { padding:14px 16px; border-radius:12px; font-size:.88rem; line-height:1.55; margin-bottom:14px; }
    .alert.ok { background:rgba(52,211,153,.12); border:1px solid rgba(52,211,153,.45); color:#a7f3d0; }
    .alert.err { background:rgba(251,113,133,.12); border:1px solid rgba(251,113,133,.45); color:#fecdd3; }
    details { margin-top:10px; }
    summary { cursor:pointer; color:var(--gold-lt); font-size:.83rem; font-weight:600; }
  </style>
</head>
<body>
  <div class="wrap">${bodyHtml}</div>
</body>
</html>`;
}

async function exchangeAndActivate({ code, clientId, clientSecret, redirectUri, dryRun, skipCloudflare, customClient }) {
  const tokenBody = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenBody.toString(),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token || !tokenJson.refresh_token) {
    throw new Error(
      `OAuth token exchange failed (HTTP ${tokenRes.status}): ${tokenJson.error_description || tokenJson.error || 'missing refresh_token (ensure prompt=consent)'}`
    );
  }

  const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
  });
  const userJson = await userRes.json().catch(() => ({}));
  const authedEmail = String(userJson.email || '').trim().toLowerCase();
  if (authedEmail !== TARGET_SENDER) {
    throw new Error(
      `SAFETY BLOCK: Signed-in account was "${authedEmail || 'unknown'}", NOT "${TARGET_SENDER}". No secrets were modified. Please sign in strictly with ${TARGET_SENDER}.`
    );
  }

  if (dryRun) {
    return { authedEmail, health: null, provider: 'gmail_api', dryRun: true };
  }

  const existing = readExistingSecrets();
  if (fs.existsSync(GMAIL_SECRETS_PATH)) {
    const backupPath = path.join(SECRETS_DIR, `gmail-mailer-secrets.backup-${Date.now()}.json`);
    fs.copyFileSync(GMAIL_SECRETS_PATH, backupPath);
  }
  const updated = {
    ...existing,
    GMAIL_SENDER_EMAIL: TARGET_SENDER,
    GMAIL_OAUTH_ACCOUNT: TARGET_SENDER,
    GMAIL_CLIENT_ID: clientId,
    GMAIL_CLIENT_SECRET: clientSecret,
    GMAIL_REFRESH_TOKEN: tokenJson.refresh_token,
    oauthScopeGranted: String(tokenJson.scope || OAUTH_SCOPES),
    oauthCapturedAt: new Date().toISOString(),
  };
  delete updated.GMAIL_APPS_SCRIPT_URL;
  delete updated.appsScriptProjectUrl;
  fs.writeFileSync(GMAIL_SECRETS_PATH, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

  if (!skipCloudflare) {
    if (!fs.existsSync(CF_TOKEN_PATH)) {
      throw new Error(`Missing ${CF_TOKEN_PATH}; cannot push secrets to Cloudflare automatically.`);
    }
    const cfToken = fs.readFileSync(CF_TOKEN_PATH, 'utf8').trim();
    if (customClient) {
      await putWranglerSecret('GMAIL_CLIENT_ID', clientId, cfToken);
      await putWranglerSecret('GMAIL_CLIENT_SECRET', clientSecret, cfToken);
    }
    await putWranglerSecret('GMAIL_REFRESH_TOKEN', tokenJson.refresh_token, cfToken);
    await putWranglerSecret('GMAIL_OAUTH_ACCOUNT', TARGET_SENDER, cfToken);
  }

  let health = null;
  try {
    const hr = await fetch('https://ilongostan.com/api/health');
    if (hr.ok) health = await hr.json();
  } catch {}
  return { authedEmail, health, provider: 'gmail_api', dryRun: false };
}

async function activateAppsScript({ scriptUrl, dryRun, skipCloudflare }) {
  const cleanUrl = String(scriptUrl || '').trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/\s]+\/exec$/i.test(cleanUrl)) {
    throw new Error('Please paste a valid Google Apps Script Web App URL ending in /exec (https://script.google.com/macros/s/.../exec).');
  }

  const probe = await fetch(cleanUrl, { redirect: 'follow' });
  const text = await probe.text().catch(() => '');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (!probe.ok || !parsed?.ok) {
    throw new Error(`Apps Script health check failed (HTTP ${probe.status}). Make sure deployment is "Execute as: Me (${TARGET_SENDER})" and "Who has access: Anyone".`);
  }

  if (!dryRun) {
    const existing = readExistingSecrets();
    if (fs.existsSync(GMAIL_SECRETS_PATH)) {
      const backupPath = path.join(SECRETS_DIR, `gmail-mailer-secrets.backup-${Date.now()}.json`);
      fs.copyFileSync(GMAIL_SECRETS_PATH, backupPath);
    }
    const updated = {
      ...existing,
      GMAIL_SENDER_EMAIL: TARGET_SENDER,
      GMAIL_APPS_SCRIPT_ACCOUNT: TARGET_SENDER,
      GMAIL_APPS_SCRIPT_URL: cleanUrl,
      appsScriptUpdatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(GMAIL_SECRETS_PATH, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

    if (!skipCloudflare) {
      if (!fs.existsSync(CF_TOKEN_PATH)) {
        throw new Error(`Missing ${CF_TOKEN_PATH}; cannot push secrets to Cloudflare automatically.`);
      }
      const cfToken = fs.readFileSync(CF_TOKEN_PATH, 'utf8').trim();
      await putWranglerSecret('GMAIL_APPS_SCRIPT_URL', cleanUrl, cfToken);
      await putWranglerSecret('GMAIL_APPS_SCRIPT_ACCOUNT', TARGET_SENDER, cfToken);
    }
  }

  let health = null;
  try {
    const hr = await fetch('https://ilongostan.com/api/health');
    if (hr.ok) health = await hr.json();
  } catch {}
  return { remainingQuota: parsed.remainingQuota, health, provider: 'google_apps_script' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const existing = readExistingSecrets();
  const defaultClientId = String(existing.GMAIL_CLIENT_ID || '').trim();
  const defaultClientSecret = String(existing.GMAIL_CLIENT_SECRET || '').trim();
  const defaultRedirectUri = args.redirectUri || `http://127.0.0.1:${args.port}/oauth/callback`;

  // Direct manual --code mode
  if (args.code) {
    if (!defaultClientId || !defaultClientSecret) {
      throw new Error('GMAIL_CLIENT_ID or GMAIL_CLIENT_SECRET missing in gmail-mailer-secrets.json');
    }
    const res = await exchangeAndActivate({
      code: args.code,
      clientId: defaultClientId,
      clientSecret: defaultClientSecret,
      redirectUri: defaultRedirectUri,
      dryRun: args.dryRun,
      skipCloudflare: args.skipCloudflare,
      customClient: false,
    });
    console.log(`VERIFICATION_COMPLETE provider=${res.provider} sender=${res.authedEmail}`);
    return;
  }

  let activeFlow = {
    state: crypto.randomBytes(16).toString('hex'),
    clientId: defaultClientId,
    clientSecret: defaultClientSecret,
    redirectUri: defaultRedirectUri,
    customClient: false,
  };
  let completedInfo = null;

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${args.port}`);
      const p = reqUrl.pathname;

      if (p === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          done: Boolean(completedInfo),
          targetSender: TARGET_SENDER,
          provider: completedInfo?.provider || null,
          health: completedInfo?.health || null,
        }));
        return;
      }

      if (p === '/' || p === '/start') {
        const gcpCredsUrl = 'https://console.cloud.google.com/apis/credentials?project=ilongostan-mail-relay';
        const appsScriptUrl = 'https://script.google.com';
        const doneBanner = completedInfo
          ? `<div class="alert ok"><strong>VERIFIED &amp; LIVE!</strong> System email sender is now active as <strong>${escHtml(TARGET_SENDER)}</strong> via <strong>${escHtml(completedInfo.provider)}</strong> (No-Reply: <code>${escHtml(NO_REPLY_EMAIL)}</code>).</div>`
          : '';
        const html = renderShellPage('Verify System Email Sender — ILONGOSTAN', `
          <div class="header">
            <div class="kicker">ILONGOSTAN LODGE &middot; SYSTEM EMAIL SECURITY CUTOVER</div>
            <h1>Verify Outbound Sender: <span style="color:var(--gold-lt);">${escHtml(TARGET_SENDER)}</span></h1>
            <p class="sub">
              Legacy <code>leonardtrade1@gmail.com</code> secrets have already been removed from live Cloudflare Workers so it can never be exposed. Complete either Method 1 (recommended, 500 emails/day) or Method 2 (100 emails/day) below to activate <strong>${escHtml(TARGET_SENDER)}</strong> live.
            </p>
            <div class="pills">
              <span class="pill ok">Legacy Sender Disconnected</span>
              <span class="pill">From: ${escHtml(TARGET_SENDER)}</span>
              <span class="pill">Reply-To: ${escHtml(NO_REPLY_EMAIL)}</span>
              <span class="pill">Alerts: Cancels Only</span>
            </div>
          </div>

          ${doneBanner}

          <div class="card">
            <h2>Method 1 (Recommended) &mdash; Gmail REST API (500 emails/day)</h2>
            <p>Connects <strong>${escHtml(TARGET_SENDER)}</strong> directly via OAuth2 so every booking confirmation and checkout invoice sends from <strong>${escHtml(TARGET_SENDER)}</strong> and appears in its Sent folder.</p>

            <div class="step-box">
              <strong>Step 1:</strong> Add this exact Redirect URI to your OAuth client in Google Cloud Console (takes 10 seconds), then click Save:
              <div class="copy-row">
                <code class="uri" id="redirUri">${escHtml(defaultRedirectUri)}</code>
                <button type="button" class="btn" onclick="navigator.clipboard?.writeText(document.getElementById('redirUri').textContent);this.textContent='Copied!';setTimeout(()=>this.textContent='Copy URI',1500);">Copy URI</button>
                <a class="btn" href="${gcpCredsUrl}" target="_blank" rel="noopener">Open GCP Credentials &rarr;</a>
              </div>
            </div>

            <form method="POST" action="/begin-oauth">
              <input type="hidden" name="redirectUri" value="${escHtml(defaultRedirectUri)}" />
              <details>
                <summary>Optional: Use a different OAuth Client ID/Secret (e.g. created directly under ${escHtml(TARGET_SENDER)})</summary>
                <label for="customClientId">Custom Google OAuth Client ID</label>
                <input id="customClientId" name="clientId" type="text" placeholder="Leave blank to reuse existing ilongostan-mail-relay client" />
                <label for="customClientSecret">Custom Google OAuth Client Secret</label>
                <input id="customClientSecret" name="clientSecret" type="password" placeholder="Leave blank to reuse existing client secret" />
              </details>
              <div class="btn-row">
                <button type="submit" class="btn btn-gold">Step 2: Sign In &amp; Authorize ${escHtml(TARGET_SENDER)} with Google &rarr;</button>
              </div>
            </form>
          </div>

          <div class="card">
            <h2>Method 2 (Alternative &mdash; Zero GCP Console) &mdash; Google Apps Script Relay (100 emails/day)</h2>
            <p>Open Apps Script signed in strictly as <strong>${escHtml(TARGET_SENDER)}</strong>, paste <code>scripts/google-apps-script-mailer.gs</code>, set Script Property <code>MAILER_SECRET</code> (matching <code>GMAIL_APPS_SCRIPT_SECRET</code> in <code>.hotel-release-secrets\\gmail-mailer-secrets.json</code>), deploy as Web App (<em>Execute as: Me, Who has access: Anyone</em>), and paste the <code>/exec</code> URL below:</p>
            <div class="btn-row" style="margin-bottom:12px;">
              <a class="btn" href="${appsScriptUrl}" target="_blank" rel="noopener">Open Google Apps Script &rarr;</a>
            </div>
            <form method="POST" action="/save-apps-script">
              <label for="scriptUrl">Deployed Web App URL (https://script.google.com/macros/s/.../exec)</label>
              <input id="scriptUrl" name="scriptUrl" type="url" required placeholder="https://script.google.com/macros/s/.../exec" />
              <div class="btn-row">
                <button type="submit" class="btn btn-gold">Verify &amp; Activate Apps Script Live &rarr;</button>
              </div>
            </form>
          </div>
        `);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (p === '/begin-oauth' && req.method === 'POST') {
        const raw = await readBody(req);
        const form = new URLSearchParams(raw);
        const customId = String(form.get('clientId') || '').trim();
        const customSec = String(form.get('clientSecret') || '').trim();
        const redir = String(form.get('redirectUri') || defaultRedirectUri).trim();
        const useCustom = Boolean(customId && customSec);

        const clientId = useCustom ? customId : defaultClientId;
        const clientSecret = useCustom ? customSec : defaultClientSecret;
        if (!clientId || !clientSecret) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Missing OAuth Client', `<div class="alert err">Missing OAuth Client ID/Secret.</div><a class="btn" href="/start">&larr; Back</a>`));
          return;
        }

        activeFlow = {
          state: crypto.randomBytes(16).toString('hex'),
          clientId,
          clientSecret,
          redirectUri: redir,
          customClient: useCustom,
        };

        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redir);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', OAUTH_SCOPES);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'consent select_account');
        authUrl.searchParams.set('login_hint', TARGET_SENDER);
        authUrl.searchParams.set('state', activeFlow.state);

        res.writeHead(302, { Location: authUrl.toString() });
        res.end();
        return;
      }

      if (p === '/oauth/callback') {
        const err = reqUrl.searchParams.get('error');
        const code = reqUrl.searchParams.get('code');
        const state = reqUrl.searchParams.get('state');
        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Authorization Cancelled', `
            <div class="alert err"><strong>Google OAuth error:</strong> ${escHtml(err)}</div>
            <a class="btn btn-gold" href="/start">&larr; Return to Verification Wizard</a>
          `));
          return;
        }
        if (!code || state !== activeFlow.state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Invalid OAuth State', `
            <div class="alert err"><strong>Invalid OAuth callback:</strong> State mismatch or missing code. Please restart from the wizard.</div>
            <a class="btn btn-gold" href="/start">&larr; Return to Verification Wizard</a>
          `));
          return;
        }

        try {
          const result = await exchangeAndActivate({
            code,
            clientId: activeFlow.clientId,
            clientSecret: activeFlow.clientSecret,
            redirectUri: activeFlow.redirectUri,
            dryRun: args.dryRun,
            skipCloudflare: args.skipCloudflare,
            customClient: activeFlow.customClient,
          });
          completedInfo = result;
          console.log(`VERIFICATION_COMPLETE provider=${result.provider} sender=${result.authedEmail}`);
          const providersStr = Array.isArray(result.health?.guestEmailProviders)
            ? result.health.guestEmailProviders.join(', ')
            : 'gmail_api';
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Verified & Live — ILONGOSTAN', `
            <div class="header">
              <div class="kicker" style="color:var(--ok);">VERIFICATION COMPLETE &middot; LIVE ON CLOUDFLARE</div>
              <h1>${escHtml(result.authedEmail)} Is Now Live!</h1>
              <p class="sub">
                Google OAuth verified strictly as <strong>${escHtml(result.authedEmail)}</strong>, local backup updated safely, and Cloudflare Worker secrets (<code>GMAIL_REFRESH_TOKEN</code> + <code>GMAIL_OAUTH_ACCOUNT</code>) pushed live.
              </p>
              <div class="pills">
                <span class="pill ok">Live Providers: ${escHtml(providersStr)}</span>
                <span class="pill ok">Reply-To: ${escHtml(NO_REPLY_EMAIL)}</span>
                <span class="pill ok">Zero leonardtrade1 Exposure</span>
              </div>
              <div class="btn-row">
                <a class="btn btn-gold" href="https://ilongostan.com/dodoma">Open ilongostan.com &rarr;</a>
                <a class="btn" href="/start">Back to Wizard</a>
              </div>
            </div>
          `));
        } catch (ex) {
          console.error(`VERIFICATION_ERROR: ${ex?.message || ex}`);
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Verification Failed', `
            <div class="alert err"><strong>Verification Blocked:</strong> ${escHtml(ex?.message || String(ex))}</div>
            <a class="btn btn-gold" href="/start">&larr; Try Again with ${escHtml(TARGET_SENDER)}</a>
          `));
        }
        return;
      }

      if (p === '/save-apps-script' && req.method === 'POST') {
        const raw = await readBody(req);
        const form = new URLSearchParams(raw);
        const scriptUrl = String(form.get('scriptUrl') || '').trim();
        try {
          const result = await activateAppsScript({
            scriptUrl,
            dryRun: args.dryRun,
            skipCloudflare: args.skipCloudflare,
          });
          completedInfo = result;
          console.log(`VERIFICATION_COMPLETE provider=${result.provider} sender=${TARGET_SENDER}`);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Apps Script Active — ILONGOSTAN', `
            <div class="header">
              <div class="kicker" style="color:var(--ok);">APPS SCRIPT VERIFIED &middot; LIVE ON CLOUDFLARE</div>
              <h1>${escHtml(TARGET_SENDER)} Apps Script Relay Is Live!</h1>
              <p class="sub">Remaining daily quota reported: <strong>${escHtml(result.remainingQuota ?? 'ok')}</strong>. Cloudflare Worker secrets updated live.</p>
              <div class="btn-row">
                <a class="btn btn-gold" href="https://ilongostan.com/dodoma">Open ilongostan.com &rarr;</a>
                <a class="btn" href="/start">Back to Wizard</a>
              </div>
            </div>
          `));
        } catch (ex) {
          console.error(`APPS_SCRIPT_ERROR: ${ex?.message || ex}`);
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShellPage('Apps Script Verification Failed', `
            <div class="alert err"><strong>Verification Failed:</strong> ${escHtml(ex?.message || String(ex))}</div>
            <a class="btn btn-gold" href="/start">&larr; Back to Wizard</a>
          `));
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (ex) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Server error: ${ex?.message || ex}`);
    }
  });

  server.listen(args.port, '127.0.0.1', () => {
    const startUrl = `http://127.0.0.1:${args.port}/start`;
    console.log(`ILONGOSTAN_MAIL_WIZARD_READY ${startUrl}`);
    if (!args.noOpen) {
      openBrowser(startUrl);
    }
  });
}

main().catch(err => {
  console.error(`\nERROR: ${err?.message || err}\n`);
  process.exit(1);
});
