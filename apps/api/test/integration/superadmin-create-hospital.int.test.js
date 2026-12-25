'use strict';

// BUGS.md G1 (first half): the super admin's "New Organization" form sends email '' when the
// e-mail box is empty, plus the attendance mode, weekly offs, thresholds and NABH switch. The
// create route refused the empty e-mail and silently dropped the rest, so a new hospital
// started in "basic" with Sunday off whatever was chosen on the form.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, owner;
const newTag = () => crypto.randomUUID().slice(0, 8);
const create = (payload) => inject({ method: 'POST', url: '/api/superadmin/organizations', payload, headers: { authorization: `Bearer ${owner}` } });
const stored = (id) => prisma.organization.findUnique({ where: { id } });

// The body the form builds for a new hospital (superadmin-dashboard.html, orgForm submit).
const formBody = (tag, changes = {}) => ({
  name: `Form Hospital ${tag}`, slug: `form-${tag}`, type: 'HOSPITAL', enabledModules: ['hk', 'complaints'],
  attendanceMode: 'semi', weeklyOffDays: [0, 6], presentThreshold: 0.8, halfDayThreshold: 0.5, nabhEnabled: false,
  phone: '', email: '', address: '', ...changes
});

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${newTag()}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

test('the form with no e-mail creates the hospital with the choices made on it', { skip }, async () => {
  const tag = newTag();
  const res = await create(formBody(tag));
  assert.equal(res.statusCode, 200, res.body);
  const org = await stored(res.json().id);
  assert.deepEqual(
    { slug: org.slug, email: org.email, enabledModules: org.enabledModules, attendanceMode: org.attendanceMode, weeklyOffDays: org.weeklyOffDays, presentThreshold: org.presentThreshold, halfDayThreshold: org.halfDayThreshold, nabhEnabled: org.nabhEnabled },
    { slug: `form-${tag}`, email: null, enabledModules: ['hk', 'complaints'], attendanceMode: 'semi', weeklyOffDays: [0, 6], presentThreshold: 0.8, halfDayThreshold: 0.5, nabhEnabled: false }
  );
});

test('a typed e-mail is kept, wrong values are still refused, and a name alone still gets the defaults', { skip }, async () => {
  const tag = newTag();
  const withEmail = await create(formBody(tag, { email: `office-${tag}@example.invalid` }));
  assert.equal(withEmail.statusCode, 200, withEmail.body);
  assert.equal((await stored(withEmail.json().id)).email, `office-${tag}@example.invalid`);

  for (const wrong of [{ email: 'not-an-email' }, { attendanceMode: 'sometimes' }, { weeklyOffDays: [7] }, { presentThreshold: 2 }]) {
    const t = newTag();
    const res = await create(formBody(t, { email: `office-${t}@example.invalid`, ...wrong }));
    assert.equal(res.statusCode, 400, `${JSON.stringify(wrong)} -> ${res.statusCode} ${res.body}`);
  }

  const nameOnly = await create({ name: `Name Only ${newTag()}` });
  assert.equal(nameOnly.statusCode, 200, nameOnly.body);
  const org = await stored(nameOnly.json().id);
  assert.deepEqual(
    { email: org.email, attendanceMode: org.attendanceMode, weeklyOffDays: org.weeklyOffDays, nabhEnabled: org.nabhEnabled, enabledModules: org.enabledModules },
    { email: null, attendanceMode: 'basic', weeklyOffDays: [0], nabhEnabled: true, enabledModules: ['hk'] }
  );
});
