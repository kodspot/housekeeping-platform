'use strict';

// scripts/copy-photos.js verify: compares every photo in both stores, then looks up every photo the
// database names. It reads the whole database, so this test makes its own small one, away from the
// other tests' rows. Needs a disposable PostgreSQL (INTEGRATION_DATABASE_URL); skipped otherwise.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { twoStores } = require('../copy-photos-helper');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const NAME = `copy_photos_${process.pid}`;
const key = (n) => `uploads/a/${n}.webp`;
let admin, s, url;
const verify = () => s.run('verify', '--from', 'main', '--to', 'second', { DATABASE_URL: url });

before(async () => {
  if (skip) return;
  const { PrismaClient } = require('@prisma/client');
  admin = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  await admin.$executeRawUnsafe(`CREATE DATABASE ${NAME}`);
  url = Object.assign(new URL(DB_URL), { pathname: `/${NAME}` }).href;
  const db = new PrismaClient({ datasources: { db: { url } } });
  await db.$executeRawUnsafe('CREATE TABLE "Organization" ("logoUrl" text, name text)');
  await db.$executeRawUnsafe('CREATE TABLE "Ticket" ("imageUrls" text[], "resolvedImageUrl" text)');
  await db.$executeRawUnsafe(`INSERT INTO "Organization" VALUES ('/images/${key(1)}', 'A'), (NULL, 'B'), ('https://elsewhere.example/logo.png', 'C')`);
  await db.$executeRawUnsafe(`INSERT INTO "Ticket" VALUES (ARRAY['/images/${key(2)}', '/images/${key(3)}'], '/images/${key('lost-long-ago')}'), ('{}', NULL)`);
  await db.$disconnect();
  s = await twoStores();
  for (const n of [1, 2, 3, 4]) { s.put(s.main, key(n), `photo ${n}`); s.put(s.second, key(n), `photo ${n}`); }
});
after(async () => {
  if (skip) return;
  s?.close();
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await admin.$disconnect();
});

test('all the same: ok; a photo missing in both stores is counted apart', { skip }, async () => {
  const r = await verify();
  assert.equal(r.code, 0, r.text + r.details);
  assert.match(r.text, /^same=4 not_the_same=0 missing=0 removed_on_purpose=0 failed=0$/m);
  assert.match(r.text, /^found=3 missing=0 already_missing=1 failed=0$/m);
  assert.doesNotMatch(r.text, /uploads\//);
});

test('same size but other content, or a photo not copied: not ok', { skip }, async () => {
  s.put(s.second, key(1), 'photo X');
  s.second.objects.delete(`/second/${key(2)}`);
  const r = await verify();
  assert.equal(r.code, 1);
  assert.match(r.text, /^same=2 not_the_same=1 missing=1 removed_on_purpose=0 failed=0$/m);
  assert.match(r.text, /^found=2 missing=1 already_missing=1 failed=0$/m, 'the ticket\'s photo is in the old store only');
});
