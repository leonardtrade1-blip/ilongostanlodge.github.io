#!/usr/bin/env node
/**
 * One-command cutover to attach your Cloudflare Registrar `.com` domain
 * to `ilongostan-lodge-web` on leonardtrade1@gmail.com (`162bb8e9ee91cf94c58f149168e03ec4`).
 *
 * Usage:
 *   npm run domain:attach -- <yourdomain.com> [--dry-run] [--update-pms]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WEBSITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_TOML = path.join(WEBSITE_ROOT, 'wrangler.toml');
const HOTEL_WRANGLER_TOML = path.resolve(WEBSITE_ROOT, '..', 'HOTEL', 'server', 'free-worker', 'wrangler.toml');
const DEFAULT_TOKEN_FILE = 'C:\\Users\\MKT\\.hotel-release-secrets\\cloudflare-website-api-token.txt';
const ACCOUNT_ID = '162bb8e9ee91cf94c58f149168e03ec4';

function printUsage() {
  console.log(`Usage:
  npm run domain:attach -- <yourdomain.com> [--dry-run] [--update-pms]

Options:
  --dry-run      Validate domain & print updated config changes without editing files or deploying.
  --update-pms   Also update HOTEL PMS WEBSITE_SYNC_WEBHOOK_URL to https://<domain>/webhooks/pms-sync.
  --help, -h     Show this help message.

Prerequisites:
  Buy your .com domain inside Cloudflare Registrar on leonardtrade1@gmail.com:
  https://dash.cloudflare.com/${ACCOUNT_ID}/domains/register`);
}

function normalizeDomain(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(cleaned)) {
    throw new Error(`Invalid domain "${raw}". Pass a bare apex domain such as ilongostanlodge.com.`);
  }
  return cleaned;
}

function loadApiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_API_TOKEN.trim()) {
    return process.env.CLOUDFLARE_API_TOKEN.trim();
  }
  if (fs.existsSync(DEFAULT_TOKEN_FILE)) {
    const token = fs.readFileSync(DEFAULT_TOKEN_FILE, 'utf8').trim();
    if (token) return token;
  }
  throw new Error(`Missing CLOUDFLARE_API_TOKEN and token file ${DEFAULT_TOKEN_FILE}`);
}

async function verifyZoneActive(domain, token) {
  const url = `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(domain)}&account.id=${ACCOUNT_ID}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const data = await res.json();
  if (!res.ok || !data?.success) {
    throw new Error(`Cloudflare Zones API error (${res.status}): ${JSON.stringify(data?.errors || data)}`);
  }
  const zone = Array.isArray(data.result) ? data.result.find(z => String(z.name || '').toLowerCase() === domain) : null;
  if (!zone) {
    throw new Error(
      `Zone "${domain}" not found on Cloudflare account ${ACCOUNT_ID}.\n` +
      `Register or add "${domain}" at: https://dash.cloudflare.com/${ACCOUNT_ID}/domains/register`
    );
  }
  if (String(zone.status || '').toLowerCase() !== 'active') {
    throw new Error(`Zone "${domain}" exists (id=${zone.id}) but status is "${zone.status}" (expected "active").`);
  }
  return zone;
}

const DEFAULT_WORKERS_ORIGIN = 'https://ilongostan-lodge-web.ilongostanlodge.workers.dev';
const PUBLIC_ORIGIN_FILES = [
  'public/index.html',
  'public/dodoma.html',
  'public/mbeya.html',
  'public/dar.html',
  'public/portal.html',
  'public/privacy.html',
  'public/sitemap.xml',
  'public/robots.txt',
  'public/llms.txt',
  'public/llms-full.txt',
];

function escapeRegExp(val) {
  return String(val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectPreviousOrigins(tomlContent) {
  const origins = new Set([DEFAULT_WORKERS_ORIGIN]);
  const siteMatch = tomlContent.match(/^SITE_ORIGIN\s*=\s*"([^"]+)"/m);
  if (siteMatch?.[1]) {
    origins.add(siteMatch[1].trim().replace(/\/+$/, ''));
  }
  const canonMatch = tomlContent.match(/^CANONICAL_DOMAIN\s*=\s*"([^"]+)"/m);
  if (canonMatch?.[1]?.trim()) {
    const clean = canonMatch[1].trim().toLowerCase().replace(/^www\./, '');
    origins.add(`https://${clean}`);
    origins.add(`https://www.${clean}`);
  }
  return Array.from(origins).filter(Boolean);
}

function rewritePublicOriginText(content, domain, previousOrigins) {
  const targetOrigin = `https://${domain}`;
  let next = content;
  for (const prev of previousOrigins) {
    if (prev && prev !== targetOrigin) {
      next = next.replace(new RegExp(escapeRegExp(prev), 'g'), targetOrigin);
    }
  }
  return next;
}

function rewriteWebsiteToml(content, domain) {
  let next = content
    .replace(/^SITE_ORIGIN\s*=.*$/m, `SITE_ORIGIN = "https://${domain}"`)
    .replace(/^CANONICAL_DOMAIN\s*=.*$/m, `CANONICAL_DOMAIN = "${domain}"`)
    .replace(/^BOOKING_FROM_EMAIL\s*=.*$/m, `BOOKING_FROM_EMAIL = "bookings@${domain}"`);

  const routesBlock =
    `routes = [\n` +
    `  { pattern = "${domain}", custom_domain = true },\n` +
    `  { pattern = "www.${domain}", custom_domain = true }\n` +
    `]`;

  if (/^routes\s*=\s*\[[\s\S]*?^\]/m.test(next)) {
    next = next.replace(/^routes\s*=\s*\[[\s\S]*?^\]/m, routesBlock);
  } else {
    next = next.replace(/^# Cloudflare Registrar \.com Custom Domains[\s\S]*?(?=\n\[\[d1_databases\]\])/m, '').trimEnd() + '\n';
    if (/^\[assets\]/m.test(next)) {
      next = next.replace(/^\[assets\]/m, `${routesBlock}\n\n[assets]`);
    } else if (/^\[vars\]/m.test(next)) {
      next = next.replace(/^\[vars\]/m, `${routesBlock}\n\n[vars]`);
    } else {
      next = `${next.trimEnd()}\n\n${routesBlock}\n`;
    }
  }
  return next;
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const dryRun = args.includes('--dry-run');
  const updatePms = args.includes('--update-pms');
  const domainArg = args.find(a => !a.startsWith('-'));
  if (!domainArg) {
    printUsage();
    process.exit(1);
  }

  const domain = normalizeDomain(domainArg);

  console.log(`Checking Cloudflare zone "${domain}" on account ${ACCOUNT_ID}...`);
  let token = '';
  if (!dryRun) {
    token = loadApiToken();
    const zone = await verifyZoneActive(domain, token);
    console.log(`Active Cloudflare zone verified: ${zone.name} (id=${zone.id})`);
  } else {
    console.log('[--dry-run] Skipping live Cloudflare Zones API lookup and deploy.');
  }

  const currentToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
  const updatedToml = rewriteWebsiteToml(currentToml, domain);
  const previousOrigins = collectPreviousOrigins(currentToml);

  const staticUpdates = [];
  for (const relPath of PUBLIC_ORIGIN_FILES) {
    const absPath = path.join(WEBSITE_ROOT, relPath);
    if (!fs.existsSync(absPath)) continue;
    const raw = fs.readFileSync(absPath, 'utf8');
    const rewritten = rewritePublicOriginText(raw, domain, previousOrigins);
    staticUpdates.push({ relPath, absPath, changed: rewritten !== raw, rewritten });
  }

  if (dryRun) {
    console.log('--- Proposed wrangler.toml changes ---');
    console.log(updatedToml);
    console.log('--- Proposed static origin updates -> https://' + domain + ' ---');
    for (const item of staticUpdates) {
      console.log(`  ${item.changed ? '[UPDATE]' : '[UNCHANGED]'} ${item.relPath}`);
    }
    if (updatePms && fs.existsSync(HOTEL_WRANGLER_TOML)) {
      console.log('--- Proposed HOTEL/server/free-worker/wrangler.toml update ---');
      console.log(`  WEBSITE_SYNC_WEBHOOK_URL = "https://${domain}/webhooks/pms-sync"`);
    }
    process.exit(0);
  }

  fs.writeFileSync(WRANGLER_TOML, updatedToml, 'utf8');
  console.log(`Updated ${WRANGLER_TOML} for https://${domain} (+ www.${domain} 301 redirect).`);
  for (const item of staticUpdates) {
    if (item.changed) {
      fs.writeFileSync(item.absPath, item.rewritten, 'utf8');
      console.log(`Updated static SEO/canonical URLs in ${item.relPath} -> https://${domain}`);
    }
  }

  execSync('npx --yes wrangler deploy', {
    cwd: WEBSITE_ROOT,
    stdio: 'inherit',
    env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });

  if (updatePms && fs.existsSync(HOTEL_WRANGLER_TOML)) {
    const hotelToml = fs.readFileSync(HOTEL_WRANGLER_TOML, 'utf8');
    const updatedHotelToml = hotelToml.replace(
      /^WEBSITE_SYNC_WEBHOOK_URL\s*=.*$/m,
      `WEBSITE_SYNC_WEBHOOK_URL = "https://${domain}/webhooks/pms-sync"`
    );
    fs.writeFileSync(HOTEL_WRANGLER_TOML, updatedHotelToml, 'utf8');
    console.log(`Updated ${HOTEL_WRANGLER_TOML} WEBSITE_SYNC_WEBHOOK_URL -> https://${domain}/webhooks/pms-sync`);
    console.log('Run `cd ..\\HOTEL\\server\\free-worker && node build.cjs && npx wrangler deploy` under leonardmalaysian@gmail.com to apply.');
  }

  console.log(`\nCustom domain https://${domain} deployed! Remaining 2 one-time dashboard clicks:`);
  console.log(`1. Firebase Auth Authorized Domains (add "${domain}"):\n   https://console.firebase.google.com/project/ilongostan-lodge-guests-tz/authentication/settings`);
  console.log(`2. Cloudflare Email Routing (route bookings@${domain} -> ilongostanhotels@gmail.com & Worker email handler):\n   https://dash.cloudflare.com/${ACCOUNT_ID}/${domain}/email/routing/overview`);
}

main().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
