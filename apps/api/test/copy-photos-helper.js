'use strict';

// Runs scripts/copy-photos.js the way infrastructure/photo-store.sh does (piped into node), between two fake stores.
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createFakeS3 } = require('../../../e2e/fake-s3');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'copy-photos.js');

async function twoStores() {
  const main = createFakeS3(); // as Cloudflare R2
  const second = createFakeS3({ versioned: true }); // as Amazon S3 with versions
  for (const s of [main, second]) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); }
  const at = (s) => `http://127.0.0.1:${s.address().port}`;
  const env = {
    ...process.env, S3_ENDPOINT: at(main), S3_REGION: 'auto', R2_BUCKET_NAME: 'main', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's',
    PHOTOS2_ENDPOINT: at(second), PHOTOS2_REGION: 'ap-south-1', PHOTOS2_BUCKET: 'second', PHOTOS2_KEY_ID: 'k', PHOTOS2_SECRET: 's'
  };
  const put = (s, key, text, extra) => {
    const body = Buffer.from(text);
    const etag = require('node:crypto').createHash('md5').update(body).digest('hex');
    s.objects.set(`/${s === main ? 'main' : 'second'}/${key}`, { body, type: 'image/webp', cache: 'public, max-age=31536000, immutable', etag, time: new Date(), ...extra });
  };
  async function run(...args) {
    const more = typeof args.at(-1) === 'object' ? args.pop() : {};
    const child = spawn(process.execPath, ['-', ...args], { cwd: path.join(__dirname, '..'), env: { ...env, ...more } });
    const out = { text: '', details: '' };
    child.stdout.on('data', (d) => { out.text += d; });
    child.stderr.on('data', (d) => { out.details += d; });
    child.stdin.end(fs.readFileSync(SCRIPT));
    [out.code] = await once(child, 'close');
    return out;
  }
  const close = () => { for (const s of [main, second]) { s.closeAllConnections(); s.close(); } };
  return { main, second, put, run, close };
}

module.exports = { twoStores };
