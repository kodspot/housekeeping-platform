'use strict';

// BUGS.md S7: for an e-mail used in several hospitals, login answered with the list of those
// hospitals (ids and roles) BEFORE checking the password, so anyone could learn where an
// e-mail has accounts. The list is given only after a correct password.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let A, B;
const email = `shared-${crypto.randomUUID().slice(0, 8)}@example.invalid`;
const login = (payload) => inject({ method: 'POST', url: '/api/auth/login', payload });

before(async () => {
  if (skip) return;
  await startApp();
  const { prisma } = require('../../src/lib/prisma');
  A = await seedHospital('A');
  B = await seedHospital('B');
  const passwordHash = await require('bcrypt').hash('Right-Passw0rd!', 4);
  for (const h of [A, B]) await prisma.user.create({ data: { orgId: h.orgId, name: 'Shared Person', email, passwordHash, role: 'ADMIN' } });
});
after(stopApp);

test('wrong password: no list of hospitals, the same answer as any wrong login', { skip }, async () => {
  const res = await login({ email, password: 'wrong-password' });
  assert.equal(res.statusCode, 401, res.body);
  assert.deepEqual(res.json(), { error: 'Invalid credentials' });
  assert.ok(!res.body.includes(A.orgId) && !res.body.includes(B.orgId));
});

test('right password: the person is asked which hospital, then signs in', { skip }, async () => {
  const ask = await login({ email, password: 'Right-Passw0rd!' });
  assert.equal(ask.statusCode, 400, ask.body);
  assert.deepEqual(ask.json().organizations.map((o) => o.orgId).sort(), [A.orgId, B.orgId].sort());
  const res = await login({ email, password: 'Right-Passw0rd!', orgId: B.orgId });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().user.orgId, B.orgId);
});
