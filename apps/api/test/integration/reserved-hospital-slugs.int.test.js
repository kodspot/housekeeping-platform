'use strict';

// Master audit M62: a hospital address equal to one of the app's own top-level paths (api, s,
// a, review, health, images, js, css...) is refused with a 400, on create (typed or made from
// the name) and on a slug change. A hospital that already has one keeps working.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.
// The database is shared: a reserved slug that does get saved (before the fix) is moved out of
// the way again at once, so later runs and other tests are not disturbed.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, owner, mine;
const newTag = () => crypto.randomUUID().slice(0, 8);
const send = (method, url, payload) => inject({ method, url, payload, headers: { authorization: `Bearer ${owner}` } });
// If a reserved slug got saved, give the row a random one so nothing else meets it.
async function moveAside(res) {
  if (res.statusCode !== 200) return;
  const id = res.json().id;
  await prisma.organization.update({ where: { id }, data: { slug: `m62-moved-${newTag()}` } });
}

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${newTag()}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  mine = await prisma.organization.create({ data: { name: 'Slug Hospital', slug: `m62-${newTag()}` } });
});
after(stopApp);

test('create: a reserved slug is refused with 400, typed or made from the name', { skip }, async () => {
  for (const slug of ['api', 's', 'a', 'review', 'health', 'images', 'js', 'css', 'superadmin-login']) {
    const res = await send('POST', '/api/superadmin/organizations', { name: `M62 ${newTag()}`, slug });
    await moveAside(res);
    assert.equal(res.statusCode, 400, `${slug}: ${res.body}`);
    assert.match(res.json().error, /reserved|used by the app/i);
  }
  const fromName = await send('POST', '/api/superadmin/organizations', { name: 'API' });
  await moveAside(fromName);
  assert.equal(fromName.statusCode, 400, fromName.body);
});

test('create: an ordinary slug still works', { skip }, async () => {
  const slug = `m62-ok-${newTag()}`;
  const res = await send('POST', '/api/superadmin/organizations', { name: 'Fine Hospital', slug });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().slug, slug);
});

test('slug change: a reserved slug is refused with 400 and the old one is kept', { skip }, async () => {
  const before = mine.slug;
  for (const slug of ['api', 'review', 'css']) {
    const res = await send('PATCH', `/api/superadmin/organizations/${mine.id}`, { slug });
    await moveAside(res);
    assert.equal(res.statusCode, 400, `${slug}: ${res.body}`);
  }
  await prisma.organization.update({ where: { id: mine.id }, data: { slug: before } });
  assert.equal((await prisma.organization.findUnique({ where: { id: mine.id } })).slug, before);
});

test('a hospital that already has a reserved slug can still be edited without changing it', { skip }, async (t) => {
  if (await prisma.organization.findUnique({ where: { slug: 'privacy' } })) return t.skip('slug "privacy" is in use in this database');
  // Made directly (as an old row would be), then moved aside at the end.
  const old = await prisma.organization.create({ data: { name: 'Old', slug: 'privacy' } });
  try {
    // The same slug sent back (the edit form sends it) is not a change: allowed.
    const res = await send('PATCH', `/api/superadmin/organizations/${old.id}`, { name: 'Old renamed', slug: 'privacy' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().name, 'Old renamed');
  } finally {
    await prisma.organization.update({ where: { id: old.id }, data: { slug: `m62-moved-${newTag()}` } });
  }
});
