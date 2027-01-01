'use strict';

// scripts/backup-store.js as the backup scripts run it: `node -e "<script>" <action> <name>`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { createFakeS3 } = require('../../../e2e/fake-s3');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'backup-store.js'), 'utf8');

test('a copy is stored and read back byte for byte; the newest one and its age are found', async (t) => {
  const s3 = createFakeS3().listen(0, '127.0.0.1'); await once(s3, 'listening');
  t.after(() => { s3.closeAllConnections(); s3.close(); });
  const env = { ...process.env, BACKUP_S3_BUCKET: 'b', BACKUP_S3_KEY_ID: 'k', BACKUP_S3_SECRET: 's', BACKUP_S3_ENDPOINT: `http://127.0.0.1:${s3.address().port}` };
  async function run(args, input = '', more = {}) {
    const child = spawn(process.execPath, ['-e', SCRIPT, ...args], { cwd: path.join(__dirname, '..'), env: { ...env, ...more } });
    const out = []; child.stdout.on('data', (d) => out.push(d)); child.stderr.resume(); child.stdin.end(input);
    const [code] = await once(child, 'close');
    return { code, body: Buffer.concat(out), text: Buffer.concat(out).toString().trim() };
  }
  assert.equal((await run(['age', 'google'])).text, 'none');
  assert.equal((await run(['newest', 'google'])).code, 1);

  const bytes = require('node:crypto').randomBytes(300000);
  for (const hour of ['01', '03', '02']) {
    for (const kind of ['manifest', 'dump']) assert.equal((await run(['put', `google/db-20270101T${hour}0000Z.${kind}.gpg`], bytes)).code, 0);
  }
  await run(['put', 'oracle/db-20270109T000000Z.dump.gpg'], bytes);
  assert.equal((await run(['newest', 'google'])).text, 'google/db-20270101T030000Z.dump.gpg', 'the other server\'s copies do not count');
  assert.ok(bytes.equals((await run(['get', 'google/db-20270101T030000Z.dump.gpg'])).body));

  s3.objects.get('/b/google/db-20270101T030000Z.dump.gpg').time = new Date(Date.now() - 200 * 60000);
  assert.equal((await run(['age', 'google'])).text, '200');

  assert.equal((await run(['put', 'google/empty'])).code, 1, 'an empty file is no backup');
  assert.equal((await run(['age', 'google'], '', { BACKUP_S3_SECRET: '' })).code, 1);
  s3.fail = 403;
  assert.equal((await run(['put', 'google/x'], bytes)).code, 1);
  assert.equal((await run(['age', 'google'])).code, 1);
});
