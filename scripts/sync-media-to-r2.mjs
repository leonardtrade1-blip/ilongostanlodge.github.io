import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA_ROOT = path.join(ROOT, 'public', 'media');
const BUCKET = process.env.R2_BUCKET || 'ilongostan-media';

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const files = walk(MEDIA_ROOT);
let uploaded = 0;
for (const file of files) {
  const rel = path.relative(path.join(ROOT, 'public'), file).split(path.sep).join('/');
  const ext = path.extname(file).toLowerCase();
  const contentType = ext === '.avif' ? 'image/avif' : (ext === '.webp' ? 'image/webp' : (ext === '.json' ? 'application/json' : 'application/octet-stream'));
  console.log(`Uploading ${rel} (${contentType}) -> r2://${BUCKET}/${rel}`);
  execFileSync('npx', ['--yes', 'wrangler', 'r2', 'object', 'put', `${BUCKET}/${rel}`, '--file', file, '--content-type', contentType, '--remote'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  uploaded++;
}
console.log(`Done: uploaded ${uploaded} optimized media files to R2 bucket ${BUCKET}.`);
