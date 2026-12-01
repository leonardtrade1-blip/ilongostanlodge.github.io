import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
}

console.log('1. Checking Wrangler login...');
console.log(run('npx', ['--yes', 'wrangler', 'whoami']));

console.log('2. Creating or locating D1 database ilongostan-lodge-db...');
let d1List = [];
try {
  d1List = JSON.parse(run('npx', ['--yes', 'wrangler', 'd1', 'list', '--json']));
} catch {}
let db = d1List.find(d => d.name === 'ilongostan-lodge-db');
if (!db) {
  run('npx', ['--yes', 'wrangler', 'd1', 'create', 'ilongostan-lodge-db']);
  d1List = JSON.parse(run('npx', ['--yes', 'wrangler', 'd1', 'list', '--json']));
  db = d1List.find(d => d.name === 'ilongostan-lodge-db');
}
if (!db?.uuid) throw new Error('Failed to create or retrieve D1 database UUID');

const wranglerTomlPath = path.join(ROOT, 'wrangler.toml');
let toml = fs.readFileSync(wranglerTomlPath, 'utf8');
toml = toml.replace(/database_id\s*=\s*"[^"]*"/, `database_id = "${db.uuid}"`);
fs.writeFileSync(wranglerTomlPath, toml, 'utf8');
console.log(`Updated wrangler.toml database_id = ${db.uuid}`);

console.log('3. Applying remote D1 migrations...');
run('npx', ['--yes', 'wrangler', 'd1', 'migrations', 'apply', 'ilongostan-lodge-db', '--remote']);

console.log('4. Deploying Cloudflare Worker + Static Assets...');
run('npx', ['--yes', 'wrangler', 'deploy']);

console.log('Done! Remember to set WEBSITE_BRIDGE_SECRET via `npx wrangler secret put WEBSITE_BRIDGE_SECRET` if migrating to a fresh Cloudflare account.');
