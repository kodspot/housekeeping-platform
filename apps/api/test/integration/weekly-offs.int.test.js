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

// ── A person's own weekly off (Hospital D: the hospital has Sunday off, some people differ) ──
const FRI = [4, 11, 18, 25];
const from2026 = (mode, days) => [{ from: null, value: null }, { from: '2026-01', value: { mode, days } }];
const MIXED = {
  Sunita: { present: except(30, SUN) },                       // the hospital's Sunday
  Ravi: { present: except(30, [2, 9, 16, 23]) },              // rotates: 4 weekdays off, works Sundays
  Asha: { present: except(30, [2, 16]) },                     // rotates: took 2 of her 4 offs
  Mohan: { present: except(30, [2, 3, 9, 16, 23, 24]) },      // rotates: 6 days off, so 2 absences
  Farah: { present: except(30, FRI) },                        // always Friday off, works Sundays
  Gopal: { present: except(30, [...FRI, 10]) }                // Friday off, and missed the 10th
};
const OWN = { Ravi: from2026('FLEXIBLE', [0]), Asha: from2026('FLEXIBLE', [0]), Mohan: from2026('FLEXIBLE', [0]), Farah: from2026('FIXED', [5]), Gopal: from2026('FIXED', [5]) };
const MIXED_WANT = {
  Sunita: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],
  Ravi: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],
  Asha: [28, 0, 0, 0, 32, 4, 2, 2, 0, 100],
  Mohan: [24, 2, 0, 0, 28, 4, 4, 0, 0, 92],
  Farah: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],
  Gopal: [25, 1, 0, 0, 29, 4, 4, 0, 0, 96]
};
let mixed;
async function mixedHospital() {
  if (mixed) return mixed;
  mixed = await hospital('Offs mixed', { settings: [[KEY, 'FIXED']], people: MIXED });
  for (const [name, weeklyOff] of Object.entries(OWN)) await prisma.worker.update({ where: { id: mixed.ids[name] }, data: { weeklyOff } });
  return mixed;
}

test('Hospital D, one hospital and three ways: Sunday off, Friday off and rotating, each person by their own rule', { skip }, async () => {
  const h = await mixedHospital();
  const s = await september(h);
  for (const [name, want] of Object.entries(MIXED_WANT)) assert.deepEqual(row(s[name]), want, name);
  // Without their own rule the same marks would read: Ravi 4 absences, Farah 4 absences and 4 off days worked.
  const plain = await hospital('Offs not mixed', { settings: [[KEY, 'FIXED']], people: { Ravi: MIXED.Ravi, Farah: MIXED.Farah } });
  const p = await september(plain);
  assert.deepEqual([row(p.Ravi), row(p.Farah)], [[26, 4, 0, 0, 30, 4, 0, 4, 0, 100], [26, 4, 0, 0, 30, 4, 0, 4, 0, 100]]);
});

test('Hospital D: the CSV, the individual report, the daily list, the employee page and the shared reading agree with the screen', { skip }, async () => {
  const h = await mixedHospital();
  const s = await september(h);
  const [header, ...lines] = (await call(h.token, 'GET', 'attendance/report/csv?from=2026-09-01&to=2026-09-30')).body.split('\n');
  const cols = header.split(',');
  for (const line of lines) {
    const v = line.split(','), r = Object.fromEntries(cols.map((c, i) => [c, v[i]])), w = s[r['Worker Name']];
    assert.deepEqual([r.Present, r.Absent, r['Payable Days'], r['Offs Allowed'], r['Offs Taken'], r['Off Days Worked']],
      [w.present, w.absent, w.payableDays, w.offsAllowed, w.offsTaken, w.offDaysWorked].map(String), r['Worker Name']);
  }
  for (const name of Object.keys(MIXED_WANT)) {
    const res = await call(h.token, 'GET', `attendance/report/individual?id=${h.ids[name]}&type=worker&from=2026-09-01&to=2026-09-30`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    assert.deepEqual(row(res.json().summary), MIXED_WANT[name], name + ' (individual report)');
  }
  // Day by day.
  const dayOf = async (date, name) => {
    const res = await call(h.token, 'GET', 'attendance?date=' + date);
    const r = res.json().records.find(x => x.worker && x.worker.id === h.ids[name]);
    return [r.status, r.effectiveStatus, !!r.isAutoAbsent, !!r.isOff, r.offNumber || null];
  };
  assert.deepEqual(await dayOf('2026-09-02', 'Ravi'), [null, null, false, true, 1], 'a rotating person\'s weekday off reads Off');
  assert.deepEqual(await dayOf('2026-09-24', 'Mohan'), [null, 'ABSENT', true, false, null], 'after his 4 offs: an absence');
  assert.deepEqual(await dayOf('2026-09-04', 'Farah'), [null, null, false, false, null], 'her Friday is her weekly off: not expected');
  assert.deepEqual(await dayOf('2026-09-04', 'Sunita'), ['PRESENT', 'PRESENT', false, false, null]);
  assert.deepEqual(await dayOf('2026-09-06', 'Sunita'), [null, null, false, false, null], 'the hospital\'s Sunday');
  assert.deepEqual(await dayOf('2026-09-10', 'Gopal'), [null, 'ABSENT', true, false, null]);
  // The employee page's days.
  const farah = (await call(h.token, 'GET', `attendance/report/individual?id=${h.ids.Farah}&type=worker&from=2026-09-01&to=2026-09-30`)).json().days;
  assert.deepEqual(farah.filter(d => d.isAutoAbsent).map(d => d.date), [], 'no absence on her Fridays');
  assert.equal(farah.find(d => d.date === '2026-09-04'), undefined, 'nothing is expected of her on a Friday');
  assert.equal(farah.find(d => d.date === '2026-09-06').isBusinessDay, true, 'Sunday is a working day for her');
  // Analytics, NABH and AI read through this.
  const { getEffectiveAttendance } = require('../../src/services/attendance-calendar');
  const eff = await getEffectiveAttendance(h.orgId, '2026-09-01', '2026-09-30');
  const absent = (name) => eff.byWorker.get(h.ids[name]).absent;
  assert.deepEqual(Object.keys(MIXED_WANT).map(absent), [0, 0, 0, 2, 0, 1]);
  assert.equal(eff.byWorker.get(h.ids.Farah).present, 26);
  // The PDF is produced.
  const pdf = await call(h.token, 'GET', 'attendance/report/pdf?from=2026-09-01&to=2026-09-30');
  assert.equal(pdf.statusCode, 200, pdf.body.slice(0, 200));
});

test('a person moves to rotating offs from October: September keeps the hospital\'s Sunday; back again later: that month is the hospital\'s', { skip }, async () => {
  const h = await hospital('Offs person change', { settings: [[KEY, 'FIXED']], people: { Ravi: MIXED.Ravi, Asha: MIXED.Asha } });
  await prisma.worker.update({ where: { id: h.ids.Ravi }, data: { weeklyOff: [{ from: null, value: null }, { from: '2026-10', value: { mode: 'FLEXIBLE', days: [0] } }] } });
  await prisma.worker.update({ where: { id: h.ids.Asha }, data: { weeklyOff: [{ from: null, value: null }, { from: '2026-01', value: { mode: 'FLEXIBLE', days: [0] } }, { from: '2026-09', value: null }] } });
  const s = await september(h);
  assert.deepEqual(row(s.Ravi), [26, 4, 0, 0, 30, 4, 0, 4, 0, 100], 'September: Sunday off, so his weekdays are absences');
  assert.deepEqual(row(s.Asha), [28, 2, 0, 0, 32, 4, 0, 4, 0, 100], 'back on the hospital\'s Sunday from September');
  const both = (await call(h.token, 'GET', 'attendance/report?from=2026-09-01&to=2026-10-31')).json().workers.find(w => w.worker.name === 'Ravi');
  assert.equal(both.payableDays, 30 + 4, 'October, not worked at all: his 4 offs, counted the rotating way');
  assert.equal(both.absent, 4 + (31 - 4), 'October: the days beyond his 4 offs are absences');
});

test('a person\'s own weekly off stays in their hospital: the same staff id in another hospital is counted by that hospital\'s rule', { skip }, async () => {
  const h = await mixedHospital();
  const other = await hospital('Offs other', { settings: [[KEY, 'FIXED']], people: { Ravi: MIXED.Ravi } });
  assert.deepEqual(row((await september(other)).Ravi), [26, 4, 0, 0, 30, 4, 0, 4, 0, 100]);
  const res = await call(other.token, 'GET', `attendance/report/individual?id=${h.ids.Ravi}&type=worker&from=2026-09-01&to=2026-09-30`);
  assert.equal(res.statusCode, 404);
});
