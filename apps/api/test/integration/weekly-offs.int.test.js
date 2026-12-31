'use strict';

// Weekly offs (owner 2026-12-30): which days of the week are off, for the hospital and for a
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

// ── Independent review, 30 Dec 2026 ──
test('review: a hospital that counts "as before" counts everyone as before, also a person with a rule of their own', { skip }, async () => {
  const people = { Ravi: MIXED.Ravi, Neha: { present: except(30, SUN).filter(n => n >= 16), join: '2026-09-16' } };
  const plain = await hospital('Offs classic plain', { people });
  const h = await hospital('Offs classic own', { people });
  await prisma.worker.update({ where: { id: h.ids.Ravi }, data: { weeklyOff: from2026('FLEXIBLE', [0]) } });
  await prisma.worker.update({ where: { id: h.ids.Neha }, data: { weeklyOff: from2026('FIXED', [0]) } });
  const a = await september(plain), b = await september(h);
  for (const name of ['Ravi', 'Neha']) assert.deepEqual({ ...b[name], worker: null }, { ...a[name], worker: null }, name);
  assert.deepEqual([b.Ravi.absent, b.Ravi.payableDays, b.Neha.payableDays], [4, 30, 17], 'the old numbers: weekdays off are absences; Sundays before joining are paid');
});

test('review: more own rules. Rotating with 8 offs in a Sunday hospital; rotating, then a fixed Friday', { skip }, async () => {
  const h = await hospital('Offs own more', {
    settings: [[KEY, 'FIXED']],
    people: {
      Ravi: { present: except(30, [1, 2, 8, 9, 15, 16, 22, 23]) },   // 8 weekdays off, works the weekends
      Farah: { present: except(30, FRI) }                            // rotating until August, Friday from September
    }
  });
  await prisma.worker.update({ where: { id: h.ids.Ravi }, data: { weeklyOff: from2026('FLEXIBLE', [0, 6]) } });
  await prisma.worker.update({ where: { id: h.ids.Farah }, data: { weeklyOff: [...from2026('FLEXIBLE', [0]), { from: '2026-09', value: { mode: 'FIXED', days: [5] } }] } });
  const s = await september(h);
  assert.deepEqual(row(s.Ravi), [22, 0, 0, 0, 30, 8, 8, 0, 0, 100], 'as many offs as the month has Saturdays and Sundays');
  assert.deepEqual(row(s.Farah), [26, 0, 0, 0, 30, 4, 4, 0, 0, 100], 'September by the fixed Friday');
});

test('review: a holiday on a person\'s own off day is that off, not a second paid day; a holiday on their working day is paid', { skip }, async () => {
  const h = await hospital('Offs own holiday', {
    settings: [[KEY, 'FIXED']],
    people: { Gita: { present: except(30, [...FRI, 14]) }, Sunita: { present: except(30, [...SUN, 11, 14]) } }
  });
  await prisma.worker.update({ where: { id: h.ids.Gita }, data: { weeklyOff: from2026('FIXED', [5]) } });
  await prisma.holiday.createMany({ data: [11, 14].map(n => ({ orgId: h.orgId, date: sep(n), name: 'Holiday ' + n, type: 'full' })) }); // a Friday and a Monday
  const s = await september(h);
  assert.deepEqual([row(s.Gita), s.Gita.paidHolidays], [[25, 0, 0, 0, 30, 4, 4, 0, 0, 100], 1], 'Friday the 11th is her off; Monday the 14th her holiday');
  assert.deepEqual([row(s.Sunita), s.Sunita.paidHolidays], [[24, 0, 0, 0, 30, 4, 4, 0, 0, 100], 2]);
});

test('review: the individual report\'s heading counts the person\'s own off days, not the hospital\'s', { skip }, async () => {
  const h = await hospital('Offs own heading', { settings: [[KEY, 'FIXED']], people: { Gita: { present: except(30, [...FRI, ...SAT]) }, Sunita: { present: except(30, SUN) } } });
  await prisma.worker.update({ where: { id: h.ids.Gita }, data: { weeklyOff: from2026('FIXED', [5, 6]) } });
  const of = async (name) => (await call(h.token, 'GET', `attendance/report/individual?id=${h.ids[name]}&type=worker&from=2026-09-01&to=2026-09-30`)).json();
  const gita = await of('Gita'), sunita = await of('Sunita');
  assert.deepEqual([gita.calendar.sundays, gita.calendar.totalBusinessDays, gita.summary.workingDays, gita.summary.offsAllowed], [8, 22, 22, 8]);
  assert.deepEqual([sunita.calendar.sundays, sunita.calendar.totalBusinessDays], [4, 26], 'a person on the hospital\'s rule: as before');
});

test('review: the day\'s list on the last day of a month reads tomorrow by next month\'s rule', { skip }, async () => {
  const h = await hospital('Offs month end', { settings: [[KEY, 'FIXED']], people: { Gita: { present: [] } } });
  // From October her off is Thursday (1 October 2026 is a Thursday); September is the hospital's Sunday.
  await prisma.worker.update({ where: { id: h.ids.Gita }, data: { weeklyOff: [{ from: null, value: null }, { from: '2026-10', value: { mode: 'FIXED', days: [4] } }] } });
  const r = (await call(h.token, 'GET', 'attendance?date=2026-09-30')).json().records[0];
  assert.deepEqual([r.offRule, r.offToday, r.offTomorrow], ['FIXED', null, true]);
  const sat = (await call(h.token, 'GET', 'attendance?date=2026-09-26')).json().records[0]; // Saturday: Sunday follows
  assert.deepEqual([sat.offToday, sat.offTomorrow], [null, true]);
});

test('review: a change saved through the page\'s route is counted in this month\'s report', { skip }, async () => {
  const d = new Date(Date.now() + 330 * 60000), y = d.getUTCFullYear(), m = d.getUTCMonth(), today = d.getUTCDate();
  const first = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10), last = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
  const daysIn = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const isSun = (n) => new Date(Date.UTC(y, m, n)).getUTCDay() === 0;
  const sundays = Array.from({ length: daysIn }, (_, i) => i + 1).filter(isSun).length;
  const past = today - 1, pastSundays = Array.from({ length: past }, (_, i) => i + 1).filter(isSun).length;
  const h = await hospital('Offs put then count', { settings: [[KEY, 'FIXED']], people: {} });
  const w = await prisma.worker.create({ data: { orgId: h.orgId, name: 'Kamal', employeeId: 'K-1', dateOfJoin: new Date(first + 'T00:00:00Z') } }); // no marks this month
  const mine = async () => (await call(h.token, 'GET', `attendance/report?from=${first}&to=${last}`)).json().workers.find(x => x.worker.id === w.id);
  assert.deepEqual([(await mine()).absent, (await mine()).offsAllowed], [past - pastSundays, sundays], 'fixed Sunday: every weekday so far is an absence');
  const { setHospitalRule, startMonth } = require('../../src/services/weekly-offs');
  await setHospitalRule({ orgId: h.orgId, mode: 'FLEXIBLE', days: [0], month: startMonth('this'), actor: { id: h.admin.id, role: 'ADMIN' }, ctx: {} });
  const after = await mine();
  assert.deepEqual([after.absent, after.offsAllowed, after.offsTaken], [Math.max(0, past - sundays), sundays, Math.min(past, sundays)], 'offs on any day: the first days not worked are the offs');
  await setHospitalRule({ orgId: h.orgId, mode: 'FIXED', days: [0], month: startMonth('this'), actor: { id: h.admin.id, role: 'ADMIN' }, ctx: {} });
  await setHospitalRule({ orgId: h.orgId, mode: 'FLEXIBLE', days: [0], month: startMonth('next'), actor: { id: h.admin.id, role: 'ADMIN' }, ctx: {} });
  assert.equal((await mine()).absent, past - pastSundays, 'a change that waits for next month leaves this month as it is');
});

// ── A holiday on the day's list (owner 2026-12-30) ──
test('the day\'s list names the hospital\'s holiday of that day, unless it counts as before; another hospital\'s holiday is not told', { skip }, async () => {
  const classic = await hospital('Offs holiday list', { settings: [[KEY, 'FIXED']], people: { Sunita: { present: [] } } });
  const other = await hospital('Offs holiday other', { settings: [[KEY, 'FLEXIBLE']], people: { Bina: { present: [] } } });
  // The live hospital (31 Dec 2026): counting as before, everyone starts Present on every day.
  const asBefore = await hospital('Offs holiday before', { people: { Uma: { present: [] } } });
  await prisma.holiday.create({ data: { orgId: asBefore.orgId, date: sep(10), name: 'Diwali', type: 'full' } });
  assert.equal('holiday' in (await call(asBefore.token, 'GET', 'attendance?date=2026-09-10')).json(), false);
  await prisma.holiday.createMany({ data: [{ orgId: classic.orgId, date: sep(10), name: 'Diwali', type: 'full' }, { orgId: classic.orgId, date: sep(11), name: 'Founders day', type: 'half' },
    { orgId: classic.orgId, date: sep(12), name: 'Choice day', type: 'optional' }, { orgId: other.orgId, date: sep(14), name: 'Their day', type: 'full' }] });
  const list = async (h, date) => (await call(h.token, 'GET', 'attendance?date=' + date)).json();
  assert.deepEqual((await list(classic, '2026-09-10')).holiday, { name: 'Diwali', type: 'full' });
  assert.deepEqual((await list(classic, '2026-09-11')).holiday, { name: 'Founders day', type: 'half' });
  assert.equal('holiday' in (await list(classic, '2026-09-12')), false, 'an optional holiday is not counted, so the list is as on any day');
  assert.equal('holiday' in (await list(classic, '2026-09-14')), false, 'the other hospital\'s holiday');
  assert.equal('holiday' in (await list(classic, '2026-09-15')), false);
  assert.deepEqual((await list(other, '2026-09-14')).holiday, { name: 'Their day', type: 'full' });
});

// ── The hospital's paid-day rules (settings on the Settings page, owner 2026-12-30) ──
test('paid-day rules chosen by the admin start with their month: unpaid offs and lapsing offs from October leave September as it was; a hospital counting as before is never touched', { skip }, async () => {
  const people = { Asha: MIXED.Asha, Sunita: MIXED.Sunita };
  const months = (value, old) => [{ from: null, value: old }, { from: '2026-10', value }];
  const lapse = await hospital('Offs lapse', { settings: [[KEY, 'FLEXIBLE'], ['attendance.unusedOffs', 'LAPSE'], ['attendance.unusedOffs.months', months('LAPSE', 'PAID')]], people });
  const unpaid = await hospital('Offs unpaid', { settings: [[KEY, 'FIXED'], ['attendance.weeklyOffPaid', false], ['attendance.weeklyOffPaid.months', months(false, true)]], people });
  const both = async (h, name) => {
    const sepRow = (await september(h))[name];
    const oct = (await call(h.token, 'GET', 'attendance/report?from=2026-10-01&to=2026-10-31')).json().workers.find(w => w.worker.name === name);
    return [sepRow.payableDays, oct.payableDays, oct.offsAllowed, oct.offsTaken, oct.absent];
  };
  // October has no marks: 4 Sundays. Asha (offs on any day): 4 offs taken from her days not worked.
  assert.deepEqual(await both(lapse, 'Asha'), [32, 4, 4, 4, 27], 'September: both offs not taken are paid, as before; October: the 4 offs she took');
  assert.deepEqual(await both(unpaid, 'Sunita'), [30, 0, 4, 4, 27], 'September: 26 worked + 4 paid Sundays; October: Sundays are offs but not paid');
  // Changed now through the settings service: this month on; September stays.
  const { changeSetting } = require('../../src/services/settings');
  const now = await hospital('Offs unpaid now', { settings: [[KEY, 'FIXED']], people });
  const before = await september(now);
  await changeSetting({ orgId: now.orgId, key: 'attendance.weeklyOffPaid', value: false, actor: { id: now.admin.id, role: 'ADMIN' }, ctx: {} });
  await changeSetting({ orgId: now.orgId, key: 'attendance.holidayOnOffDay', value: 'BOTH', actor: { id: now.admin.id, role: 'ADMIN' }, ctx: {} });
  assert.deepEqual(await september(now), before);
  // "As before": the rules are saved but not used.
  const classic = await hospital('Offs classic rules', { settings: [['attendance.weeklyOffPaid', false], ['attendance.unusedOffs', 'LAPSE'], ['attendance.holidayOnOffDay', 'BOTH']], people });
  const plain = await hospital('Offs classic plain 2', { people });
  assert.deepEqual({ ...(await september(classic)).Asha, worker: null }, { ...(await september(plain)).Asha, worker: null });
});

test('a holiday on a Sunday, offs on any day, through the report: the setting gives the off back', { skip }, async () => {
  const mk = (name, extra) => hospital(name, { settings: [[KEY, 'FLEXIBLE'], ...extra], people: { Hari: { present: except(30, [...SUN]) } } });
  const one = await mk('Offs holiday one', []), keep = await mk('Offs holiday both', [['attendance.holidayOnOffDay', 'BOTH']]);
  for (const h of [one, keep]) await prisma.holiday.create({ data: { orgId: h.orgId, date: sep(13), name: 'Festival', type: 'full' } }); // a Sunday
  const a = (await september(one)).Hari, b = (await september(keep)).Hari;
  // He did not work the 3 other Sundays (his offs) nor the holiday.
  assert.deepEqual([row(a), a.paidHolidays], [[26, 0, 0, 0, 30, 3, 3, 0, 0, 100], 1], 'as today: 26 worked + the holiday + 3 offs');
  assert.deepEqual([row(b), b.paidHolidays], [[26, 0, 0, 0, 31, 4, 3, 1, 0, 100], 1], '4 offs as the month has 4 Sundays: the one not taken is paid as an off day worked');
  const day = (await call(keep.token, 'GET', 'attendance?date=2026-09-13')).json().records[0];
  assert.deepEqual([!!day.isOff, day.effectiveStatus], [false, null], 'the holiday itself is neither an off nor an absence');
});
