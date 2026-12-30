'use strict';

// Weekly offs (owner 2026-12-31): which days of the week are off, for the hospital and for a
// person, and what a change does. Each test is one real situation in September 2026
// (30 days; Fridays 4, 11, 18, 25; Saturdays 5, 12, 19, 26; Sundays 6, 13, 20, 27).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { row, except } = require('../month-examples');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const KEY = 'attendance.offCounting';
const SAT = [5, 12, 19, 26], SUN = [6, 13, 20, 27];
const sep = (n) => new Date(Date.UTC(2026, 8, n));
let prisma, app, owner;

// A hospital with its people's September. people: { name: { present: [days], other: { STATUS: [days] }, join } }
async function hospital(name, { offDays = [0], settings = [], people = {} } = {}) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}`, weeklyOffDays: offDays } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  for (const [key, value] of settings) await prisma.orgSetting.create({ data: { orgId, key, value, updatedById: admin.id } });
  const ids = {};
  for (const [i, [person, p]] of Object.entries(people).entries()) {
    const w = await prisma.worker.create({ data: { orgId, name: person, employeeId: `E-${i + 1}`, dateOfJoin: new Date((p.join || '2026-01-01') + 'T00:00:00Z') } });
    ids[person] = w.id;
    const mark = (n, status) => ({ orgId, workerId: w.id, markedById: admin.id, date: sep(n), shift: 'GENERAL', status, source: 'supervisor' });
    const rows = p.present.map(n => mark(n, 'PRESENT'));
    for (const [status, days] of Object.entries(p.other || {})) for (const n of days) rows.push(mark(n, status));
    await prisma.attendance.createMany({ data: rows });
  }
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, admin, token, ids };
}

const call = (token, method, url, payload) => app.inject({ method, url: '/api/' + url, payload, headers: { authorization: `Bearer ${token}` } });
async function september(h) {
  const res = await call(h.token, 'GET', 'attendance/report?from=2026-09-01&to=2026-09-30');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  return Object.fromEntries(res.json().workers.map(w => [w.worker.name, w]));
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const su = await prisma.user.create({ data: { name: 'Owner', role: 'SUPER_ADMIN', email: `owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

// [present, absent, leave, half days, payable, offs allowed, offs taken, off days worked, holidays worked, attendance %]
const TWO_DAYS = {
  Bina: { present: except(30, [...SAT, ...SUN]) },                // every Monday to Friday
  Chetan: { present: except(30, [...SAT.slice(1), ...SUN]) },     // also worked one Saturday
  Dev: { present: except(30, [...SAT, ...SUN, 10, 11]) }          // missed two working days
};

test('Hospital B, Saturday and Sunday off for everyone: 22 working days and 8 paid offs', { skip }, async () => {
  const h = await hospital('Offs sat sun', { offDays: [0, 6], settings: [[KEY, 'FIXED']], people: TWO_DAYS });
  const s = await september(h);
  assert.deepEqual(row(s.Bina), [22, 0, 0, 0, 30, 8, 8, 0, 0, 100]);
  assert.deepEqual(row(s.Chetan), [23, 0, 0, 0, 31, 8, 7, 1, 0, 100], 'the Saturday worked is paid on top');
  assert.deepEqual(row(s.Dev), [20, 2, 0, 0, 28, 8, 8, 0, 0, 91]);
});

test('flexible offs counted like Saturdays and Sundays: 8 offs in the month, on any day', { skip }, async () => {
  const h = await hospital('Offs flexible two', {
    offDays: [0, 6], settings: [[KEY, 'FLEXIBLE']],
    people: {
      Ravi: { present: except(30, [1, 2, 8, 9, 15, 16, 22, 23]) },             // 8 weekdays off
      Asha: { present: except(30, [1, 2, 8, 9, 15]) },                         // 5 days off: 3 offs not taken
      Mohan: { present: except(30, [1, 2, 3, 8, 9, 10, 15, 16, 22, 23]) }      // 10 days off: 8 offs, 2 absences
    }
  });
  const s = await september(h);
  assert.deepEqual(row(s.Ravi), [22, 0, 0, 0, 30, 8, 8, 0, 0, 100]);
  assert.deepEqual(row(s.Asha), [25, 0, 0, 0, 33, 8, 5, 3, 0, 100]);
  assert.deepEqual(row(s.Mohan), [20, 2, 0, 0, 28, 8, 8, 0, 0, 91]);
});

test('the weekly off day changes from Sunday to Friday: the months before the change keep their numbers', { skip }, async () => {
  const h = await hospital('Offs sunday to friday', {
    settings: [[KEY, 'FIXED']],
    people: { Sunita: { present: except(30, SUN) }, Arun: { present: except(30, [...SUN, 10, 11]) } }
  });
  const before = await september(h);
  assert.deepEqual(row(before.Sunita), [26, 0, 0, 0, 30, 4, 4, 0, 0, 100]);
  const res = await call(owner, 'PATCH', `superadmin/organizations/${h.orgId}`, { weeklyOffDays: [5] });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.deepEqual(await september(h), before, 'September 2026 is unchanged');
  // The change is kept with the month it starts in, and with who made it.
  const thisMonth = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 7);
  const months = await prisma.orgSetting.findUnique({ where: { orgId_key: { orgId: h.orgId, key: 'attendance.weeklyOffDays.months' } } });
  assert.deepEqual(months.value, [{ from: null, value: [0] }, { from: thisMonth, value: [5] }]);
  const log = await prisma.auditLog.findFirst({ where: { orgId: h.orgId, action: 'setting_changed', entityId: 'attendance.weeklyOffDays' } });
  assert.deepEqual([log.oldValue, log.newValue, log.actorType], [{ value: [0] }, { value: [5], from: thisMonth }, 'super_admin']);
  // The same days sent again (the owner's form sends every field): nothing new is recorded.
  await call(owner, 'PATCH', `superadmin/organizations/${h.orgId}`, { weeklyOffDays: [5], phone: '1' });
  assert.equal(await prisma.auditLog.count({ where: { orgId: h.orgId, action: 'setting_changed', entityId: 'attendance.weeklyOffDays' } }), 1);
});
