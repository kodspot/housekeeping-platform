'use strict';

// scripts/copy-photos.js moves a hospital's photos to another store: nothing lost, nothing
// overwritten, nothing deleted, and a photo removed on purpose is not brought back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { twoStores } = require('./copy-photos-helper');

const FORWARD = ['--from', 'main', '--to', 'second'];

test('copies only what is missing, keeps type and cache settings, and can run again', async (t) => {
  const s = await twoStores(); t.after(s.close);
  for (let i = 1; i <= 7; i++) s.put(s.main, `uploads/a/${i}.webp`, `photo ${i}`);
  s.put(s.main, 'uploads/b/logo.png', 'logo', { type: 'image/png' });
  s.put(s.main, 'other/file.txt', 'not a photo');
  s.put(s.second, 'uploads/a/1.webp', 'photo 1');
  let r = await s.run('copy', ...FORWARD);
  assert.equal(r.code, 0, r.text + r.details);
  assert.match(r.text, /copied=7 already_there=1 removed_on_purpose=0 different=0 failed=0/);
  const logo = s.second.objects.get('/second/uploads/b/logo.png');
  assert.deepEqual([logo.body.toString(), logo.type, logo.cache], ['logo', 'image/png', 'public, max-age=31536000, immutable']);
  assert.equal(s.second.objects.has('/second/other/file.txt'), false);
  r = await s.run('copy', ...FORWARD);
  assert.match(r.text, /copied=0 already_there=8/);
  assert.equal(s.main.objects.size, 9, 'the source is only read');
  assert.ok(s.main.requests.every((q) => /^GET|^HEAD/.test(q)));
  assert.ok(![...s.main.requests, ...s.second.requests].some((q) => q.startsWith('DELETE') || q.startsWith('POST')), 'nothing is ever deleted');
});

test('a different photo under the same name is reported, never overwritten; no name in the output', async (t) => {
  const s = await twoStores(); t.after(s.close);
  s.put(s.main, 'uploads/a/1.webp', 'longer text');
  s.put(s.second, 'uploads/a/1.webp', 'mine');
  s.put(s.main, 'uploads/a/2.webp', 'same');
  s.put(s.second, 'uploads/a/2.webp', 'same', { etag: 'made another way' });
  const r = await s.run('copy', ...FORWARD);
  assert.equal(r.code, 1);
  assert.match(r.text, /copied=0 already_there=1 removed_on_purpose=0 different=1 failed=0/);
  assert.equal(s.second.objects.get('/second/uploads/a/1.webp').body.toString(), 'mine');
  assert.doesNotMatch(r.text, /uploads/);
  assert.match(r.details, /different uploads\/a\/1\.webp/);
});

test('a photo removed on purpose in the destination is not brought back', async (t) => {
  const s = await twoStores(); t.after(s.close);
  s.put(s.main, 'uploads/a/1.webp', 'x'); s.put(s.second, 'uploads/a/1.webp', 'x');
  await fetch(`http://127.0.0.1:${s.second.address().port}/second/uploads/a/1.webp`, { method: 'DELETE' });
  const r = await s.run('copy', ...FORWARD);
  assert.equal(r.code, 0, r.text + r.details);
  assert.match(r.text, /copied=0 already_there=0 removed_on_purpose=1/);
});

test('a store that refuses, a missing setting or a wrong direction is a failure', async (t) => {
  const s = await twoStores(); t.after(s.close);
  s.put(s.main, 'uploads/a/1.webp', 'x');
  assert.equal((await s.run('copy', '--from', 'main', '--to', 'main')).code, 1);
  assert.equal((await s.run('copy', ...FORWARD, { PHOTOS2_SECRET: '' })).code, 1);
  s.second.fail = 403;
  assert.equal((await s.run('copy', ...FORWARD)).code, 1);
  assert.equal((await s.run('check')).code, 1, 'the store test notices it too');
});

test('the store test passes on two good stores and warns when deleted photos would not stay hidden', async (t) => {
  const s = await twoStores(); t.after(s.close);
  const r = await s.run('check');
  assert.equal(r.code, 0, r.text + r.details);
  assert.match(r.text, /store test ok: 2 store\(s\)/);
  assert.match(r.text, /WARNING: the main store keeps no delete markers/);
  s.main.fail = 403;
  assert.equal((await s.run('check')).code, 1);
});

test('every photo column has "url" in its name: verify finds columns by that', () => {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
  const photoFields = [...schema.matchAll(/^\s+(\w*(?:photo|image|logo(?!ut)|selfie|picture)\w*)\s+String/gim)].map((m) => m[1]);
  assert.ok(photoFields.length >= 9);
  assert.deepEqual(photoFields.filter((f) => !/url|hash/i.test(f)), []);
});
