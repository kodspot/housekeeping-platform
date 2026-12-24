'use strict';

// BUGS.md S6: a photo link (?token=...) kept working with an old login after the password
// was changed or the user was logged out everywhere, and after the hospital was suspended,
// because the photo path checked less than every other request does.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A;
const photo = (token) => inject({ method: 'GET', url: `/api/images/uploads/${A.orgId}/wall.webp?token=${token}` });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
});
after(stopApp);

test('a current login reaches the photo store (the made-up file itself does not exist)', { skip }, async () => {
  assert.equal((await photo(A.tokens.SUPERVISOR)).statusCode, 404);
});

test('after a password change (or forced logout) the old login no longer opens photos', { skip }, async () => {
  await prisma.user.update({ where: { id: A.ids.supUser }, data: { tokenInvalidBefore: new Date(Date.now() + 60000) } });
  try {
    assert.equal((await photo(A.tokens.SUPERVISOR)).statusCode, 401);
    assert.equal((await photo(A.tokens.ADMIN)).statusCode, 404, 'another user of the hospital is not affected');
  } finally { await prisma.user.update({ where: { id: A.ids.supUser }, data: { tokenInvalidBefore: null } }); }
});

test('a suspended hospital\'s logins no longer open photos', { skip }, async () => {
  await prisma.organization.update({ where: { id: A.orgId }, data: { status: 'SUSPENDED' } });
  try {
    assert.equal((await photo(A.tokens.SUPERVISOR)).statusCode, 403);
    assert.equal((await photo(A.tokens.ADMIN)).statusCode, 403);
  } finally { await prisma.organization.update({ where: { id: A.orgId }, data: { status: 'ACTIVE' } }); }
});
