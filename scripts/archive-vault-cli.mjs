import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { signBridgeHeaders } from '../src/lib/pmsBridge.js';
import { decryptVaultPayload } from '../src/lib/archiveVault.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(cur);
    }
  }
  return args;
}

function readSecretFromEnvOrDisk() {
  const comKey = String(process.env.COM_ADMIN_KEY || '').trim();
  const envBridge = String(process.env.WEBSITE_BRIDGE_SECRET || '').trim();
  if (comKey || envBridge) {
    return { comKey, bridgeSecret: envBridge };
  }
  const diskBridgePath = 'C:\\Users\\MKT\\.hotel-release-secrets\\website-bridge-secret.txt';
  try {
    if (fs.existsSync(diskBridgePath)) {
      return { comKey: '', bridgeSecret: fs.readFileSync(diskBridgePath, 'utf8').trim() };
    }
  } catch {}
  return { comKey: '', bridgeSecret: '' };
}

async function resolveAuthHeaders(baseUrl, method, pathname, rawBody, creds) {
  if (creds.comKey) {
    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-COM-Client': 'archive-vault-cli/1.0' },
      body: JSON.stringify({ username: 'leonard', password: creds.comKey }),
    });
    const loginData = await loginRes.json().catch(() => ({}));
    if (!loginRes.ok || !loginData?.token) {
      throw new Error(`COM login failed: HTTP ${loginRes.status} ${loginData?.error || ''}`);
    }
    return { Authorization: `Bearer ${loginData.token}`, 'X-COM-Client': 'archive-vault-cli/1.0' };
  }
  if (creds.bridgeSecret) {
    const sigHeaders = signBridgeHeaders({
      method,
      pathname,
      rawBody: rawBody || '',
      secret: creds.bridgeSecret,
    });
    return { ...sigHeaders, 'X-COM-Client': 'archive-vault-cli/1.0' };
  }
  throw new Error('Set COM_ADMIN_KEY or WEBSITE_BRIDGE_SECRET (or run on owner workstation with bridge secret).');
}

function verifyPlainBundleIntegrity(bundle) {
  if (!bundle || !Array.isArray(bundle.logs)) {
    throw new Error('Invalid archive bundle structure.');
  }
  const computedBundleSha = crypto.createHash('sha256').update(JSON.stringify(bundle.logs), 'utf8').digest('hex');
  if (bundle.bundleSha256 && bundle.bundleSha256 !== computedBundleSha) {
    throw new Error(`Bundle SHA-256 mismatch: expected ${bundle.bundleSha256}, got ${computedBundleSha}`);
  }
  for (const log of bundle.logs) {
    if (!log?.logDate || !log?.integrity?.sha256) continue;
    const { integrity: _ign, ...bodyWithoutIntegrity } = log;
    const daySha = crypto.createHash('sha256').update(JSON.stringify(bodyWithoutIntegrity), 'utf8').digest('hex');
    if (daySha !== log.integrity.sha256) {
      throw new Error(`Day log ${log.logDate} SHA-256 verification failed.`);
    }
  }
  return computedBundleSha;
}

async function cmdExport(args) {
  const baseUrl = String(args.url || 'https://ilongostan.com').replace(/\/+$/, '');
  const outDir = path.resolve(String(args.out || './archive-vault-exports'));
  const encrypt = Boolean(args.encrypt);
  const from = String(args.from || '');
  const to = String(args.to || '');
  const creds = readSecretFromEnvOrDisk();

  const qs = new URLSearchParams();
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  if (encrypt) qs.set('encrypt', '1');
  const pathname = '/api/admin/archive/export';
  const queryStr = qs.toString();
  const fullUrl = `${baseUrl}${pathname}${queryStr ? `?${queryStr}` : ''}`;

  const authHeaders = await resolveAuthHeaders(baseUrl, 'GET', pathname, '', creds);
  const res = await fetch(fullUrl, { method: 'GET', headers: authHeaders });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.bundle) {
    throw new Error(`Export failed: HTTP ${res.status} ${data?.error || 'Unknown error'}`);
  }

  if (encrypt) {
    const encSecret = creds.comKey || creds.bridgeSecret;
    const decrypted = decryptVaultPayload(data.bundle, encSecret);
    verifyPlainBundleIntegrity(decrypted);
  } else {
    verifyPlainBundleIntegrity(data.bundle);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const ext = encrypt ? '.ilovault.json' : '.json';
  const outPath = path.join(outDir, `ilongostan-archive-vault-${stamp}${ext}`);
  fs.writeFileSync(outPath, JSON.stringify(data.bundle, null, 2), 'utf8');

  console.log(
    JSON.stringify({
      ok: true,
      outPath,
      encrypted: encrypt,
      daysCount: Number(data.bundle.daysCount || 0),
      totalRecords: Number(data.bundle.totalRecords || 0),
      bundleSha256: data.bundle.bundleSha256 || '',
    })
  );
}

async function cmdDecrypt(args) {
  const inPath = path.resolve(String(args.in || ''));
  const outPath = path.resolve(String(args.out || ''));
  if (!inPath || !fs.existsSync(inPath)) {
    throw new Error('Provide --in <encrypted-file.ilovault.json>');
  }
  const creds = readSecretFromEnvOrDisk();
  const secret = String(args.secret || creds.comKey || creds.bridgeSecret || '');
  const envelope = JSON.parse(fs.readFileSync(inPath, 'utf8'));
  const plain = decryptVaultPayload(envelope, secret);
  verifyPlainBundleIntegrity(plain);
  const finalOut = outPath || inPath.replace(/\.ilovault\.json$/i, '.decrypted.json');
  fs.writeFileSync(finalOut, JSON.stringify(plain, null, 2), 'utf8');
  console.log(JSON.stringify({ ok: true, outPath: finalOut, daysCount: plain.daysCount, totalRecords: plain.totalRecords }));
}

async function cmdWipe(args) {
  const baseUrl = String(args.url || 'https://ilongostan.com').replace(/\/+$/, '');
  const confirm = String(args.confirm || '');
  const fromExportPath = args['from-export'] ? path.resolve(String(args['from-export'])) : '';
  if (confirm !== 'WIPE ARCHIVE') {
    throw new Error('Pass --confirm "WIPE ARCHIVE" explicitly.');
  }
  let expectedBundleSha256 = String(args.sha256 || '');
  if (fromExportPath) {
    const bundle = JSON.parse(fs.readFileSync(fromExportPath, 'utf8'));
    expectedBundleSha256 = bundle.bundleSha256 || expectedBundleSha256;
  }
  if (!expectedBundleSha256) {
    throw new Error('Provide --from-export <exported-file> or --sha256 <bundleSha256> to guard against unbacked wipes.');
  }

  const creds = readSecretFromEnvOrDisk();
  const pathname = '/api/admin/archive/wipe';
  const payload = JSON.stringify({
    confirm: 'WIPE ARCHIVE',
    ...(args['up-to-date'] ? { upToDate: String(args['up-to-date']) } : {}),
    expectedBundleSha256,
  });
  const authHeaders = await resolveAuthHeaders(baseUrl, 'POST', pathname, payload, creds);
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: payload,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(`Wipe failed: HTTP ${res.status} ${data?.error || 'Unknown error'}`);
  }
  console.log(JSON.stringify(data));
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

if (cmd === 'export') {
  await cmdExport(args);
} else if (cmd === 'decrypt') {
  await cmdDecrypt(args);
} else if (cmd === 'wipe') {
  await cmdWipe(args);
} else {
  console.error('Usage: node scripts/archive-vault-cli.mjs <export|decrypt|wipe> [options]');
  process.exit(1);
}
