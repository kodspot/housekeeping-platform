'use strict';

// scripts/copy-photos.js verify: compares every photo in both stores, then looks up every photo the
// database names. Needs a disposable, migrated PostgreSQL database (INTEGRATION_DATABASE_URL); skipped otherwise.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { twoStores } = require('../copy-photos-helper');

const skip = !process.env.INTEGRATION_DATABASE_URL && 'INTEGRATION_DATABASE_URL not set';
const FORWARD = ['--from', 'main', '--to', 'second', { DATABASE_URL: process.env.INTEGRATION_DATABASE_URL }];
const id = `copy-${randomUUID()}`;
const key = (n) => `uploads/${id}/${n}.webp`;
let prisma, s, before1;

const counts = (r) => Object.fromEntries([...r.text.matchAll(/(\w+)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
// Other tests share the database: only the difference this test makes is checked.
const databaseLine = (r) => counts({ text: r.text.slice(r.text.indexOf('photos the database names')) });

before(async () => {
  if (skip) return;
  const { PrismaClient } = require('@prisma/client');
  prisma = new PrismaClient({ datasources: { db: { url: process.env.INTEGRATION_DATABASE_URL } } });
  s = await twoStores();
  for (const n of [1, 2, 3, 4]) { s.put(s.main, key(n), `photo ${n}`); s.put(s.second, key(n), `photo ${n}`); }
  before1 = databaseLine(await s.run('verify', ...FORWARD));
  await prisma.organization.create({ data: { id, name: 'Copy test', slug: id, logoUrl: `/images/${key(1)}` } });
  const room = await prisma.location.create({ data: { orgId: id, name: 'Room', type: 'ROOM', qrCode: id } });
  await prisma.ticket.create({ data: { orgId: id, locationId: room.id, title: 'Test', imageUrls: [`/images/${key(2)}`, `/images/${key(3)}`], resolvedImageUrl: `/images/${key('lost-long-ago')}` } });
});
after(async () => {
  if (skip) return;
  await prisma.organization.delete({ where: { id } });
  await prisma.$disconnect(); s.close();
});

test('all the same: ok; a photo missing in both stores is counted apart', { skip }, async () => {
  const r = await s.run('verify', ...FORWARD);
  assert.equal(counts(r).same, 4, r.text + r.details);
  const db = databaseLine(r);
  assert.equal(db.found - before1.found, 3, r.text);
  assert.equal(db.already_missing - before1.already_missing, 1);
  assert.equal(db.missing, 0);
  assert.equal(r.code, 0, r.text + r.details);
  assert.doesNotMatch(r.text, /uploads\//);
});

test('same size but other content, or a photo not copied: not ok', { skip }, async () => {
  s.put(s.second, key(1), 'photo X');
  s.second.objects.delete(`/second/${key(2)}`);
  const r = await s.run('verify', ...FORWARD);
  assert.equal(r.code, 1);
  assert.match(r.text, /same=2 not_the_same=1 missing=1 removed_on_purpose=0 failed=0/);
  assert.equal(databaseLine(r).missing, 1, 'the ticket\'s photo is in the old store only');
});
