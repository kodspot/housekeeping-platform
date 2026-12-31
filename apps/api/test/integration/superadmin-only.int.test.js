'use strict';

// Only the super admin crosses hospitals. Every /api/superadmin path must refuse a hospital's
// admin and supervisor, whatever ids they send, and change nothing.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, stopApp, seedHospital, snapshot, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const ROUTES = fs.readFileSync(path.join(__dirname, '..', 'routes.snapshot.txt'), 'utf8').split(/\r?\n/)
  .filter((l) => /^[A-Z]+ \/api\/superadmin(\/|$)/.test(l)).map((l) => l.split(' '));

let A;
before(async () => { if (!skip) { await startApp(); A = await seedHospital('A'); } });
after(stopApp);

test('the super admin paths are found', { skip }, () => { assert.ok(ROUTES.length >= 15, `found ${ROUTES.length}`); });

test('every super admin path refuses a hospital admin and a supervisor', { skip }, async () => {
  const before = await snapshot(A.orgId);
  const let_in = [];
  for (const [method, p] of ROUTES) {
    // Its own hospital's id where a hospital is asked for: even that is not allowed.
    const url = p.replace(/:[A-Za-z]+/g, A.orgId);
    for (const role of ['ADMIN', 'SUPERVISOR']) {
      const res = await inject({ method, url, headers: { authorization: `Bearer ${A.tokens[role]}` }, ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) });
      // 429: the path's own strict request limit answered first (data reset); still refused.
      if (![401, 403, 429].includes(res.statusCode)) let_in.push(`${role} ${method} ${p} -> ${res.statusCode}`);
    }
  }
  assert.deepEqual(let_in, []);
  assert.equal(await snapshot(A.orgId), before, 'nothing changed');
});
