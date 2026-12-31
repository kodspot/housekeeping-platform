'use strict';

// Offs noted in advance (owner 2026-12-30): a supervisor may note "Ravi is off tomorrow". The
// note is a label only: payable days, offs and absences are the same with or without it; it
// decides which of the days not worked read "Off" when there are more of them than offs, and
// lets the admin tell a planned off from a day nobody knew about.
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
const sep = (n) => new Date(Date.UTC(2026, 8, n));
const india = (ahead = 0) => new Date(Date.now() + 330 * 60000 + ahead * 86400000).toISOString().slice(0, 10);
let prisma, app, flex, fixed, classic;

async function hospital(name, mode, people) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}`, weeklyOffDays: [0] } });
  const orgId = org.id;
  const mk = (role, n) => prisma.user.create({ data: { orgId, name: `${name} ${n}`, role, email: `${n}-${tag}@example.invalid`, passwordHash: 'x' } });
  const admin = await mk('ADMIN', 'admin'), sup1 = await mk('SUPERVISOR', 'sup1'), sup2 = await mk('SUPERVISOR', 'sup2');
  if (mode) await prisma.orgSetting.create({ data: { orgId, key: KEY, value: mode, updatedById: admin.id } });
  const ids = {};
  for (const [i, [person, p]] of Object.entries(people).entries()) {
    const w = await prisma.worker.create({ data: { orgId, name: person, employeeId: `E-${i + 1}`, dateOfJoin: new Date('2026-01-01T00:00:00Z') } });
    ids[person] = w.id;
    const mark = (n, status) => ({ orgId, workerId: w.id, markedById: admin.id, date: sep(n), shift: 'GENERAL', status, source: 'supervisor' });
    const rows = p.present.map(n => mark(n, 'PRESENT'));
    for (const [status, days] of Object.entries(p.other || {})) for (const n of days) rows.push(mark(n, status));
    await prisma.attendance.createMany({ data: rows });
  }
  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, ids, users: { admin, sup1, sup2 }, tokens: { admin: sign(admin), sup1: sign(sup1), sup2: sign(sup2) } };
}
const call = (token, method, url, payload) => app.inject({ method, url: '/api/' + url, payload, headers: { authorization: `Bearer ${token}` } });
const september = async (h) => Object.fromEntries((await call(h.tokens.admin, 'GET', 'attendance/report?from=2026-09-01&to=2026-09-30')).json().workers.map(w => [w.worker.name, w]));
const listRow = async (h, date, name) => (await call(h.tokens.sup1, 'GET', 'attendance?date=' + date)).json().records.find(r => r.worker && r.worker.id === h.ids[name]);
const note = (h, who, name, date) => call(h.tokens[who], 'POST', 'attendance/planned-offs', { workerId: h.ids[name], date });

const PEOPLE = {
  Mohan: { present: except(30, [2, 3, 9, 16, 23, 24]) },                         // 6 days off: 4 offs, 2 absences
  Ravi: { present: except(30, [2, 9, 16, 23]) },
  Leela: { present: except(30, [2, 9, 16, 23, 24]), other: { LEAVE: [2, 9, 16, 23], ABSENT: [24] } }  // Leave on 4 days, Absent on one
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  flex = await hospital('Planned flex', 'FLEXIBLE', PEOPLE);
  fixed = await hospital('Planned fixed', 'FIXED', { Sunita: { present: [] } });
  classic = await hospital('Planned classic', null, { Kamla: { present: [] } });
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

test('a noted off changes no number: the planned days read Off, the days nobody knew about read Absent', { skip }, async () => {
  const before = await september(flex);
  assert.deepEqual(row(before.Mohan), [24, 2, 0, 0, 28, 4, 4, 0, 0, 92]);
  const days = async () => Object.fromEntries((await call(flex.tokens.admin, 'GET', `attendance/report/individual?id=${flex.ids.Mohan}&type=worker&from=2026-09-01&to=2026-09-30`)).json().days
    .filter(d => d.isOff || d.isAutoAbsent).map(d => [d.date.slice(8), d.isOff ? (d.offPlanned ? 'off, noted' : 'off') : 'absent']));
  assert.deepEqual(await days(), { '02': 'off', '03': 'off', '09': 'off', '16': 'off', 23: 'absent', 24: 'absent' }, 'no notes: the first four days are the offs');

  // He had told the supervisor about the 23rd and the 24th.
  await prisma.plannedOff.createMany({ data: [23, 24].map(n => ({ orgId: flex.orgId, workerId: flex.ids.Mohan, date: sep(n), notedById: flex.users.sup1.id })) });
  const after = await september(flex);
  assert.deepEqual(row(after.Mohan), row(before.Mohan), 'the same present, absent, payable days and offs');
  assert.equal(after.Mohan.autoAbsent, 2);
  assert.deepEqual(await days(), { '02': 'off', '03': 'off', '09': 'absent', '16': 'absent', 23: 'off, noted', 24: 'off, noted' }, 'the planned days are offs; the last two not planned are the absences');
  // The admin's daily list says which it was.
  const planned = await listRow(flex, '2026-09-23', 'Mohan'), unplanned = await listRow(flex, '2026-09-02', 'Mohan'), absent = await listRow(flex, '2026-09-09', 'Mohan');
  assert.deepEqual([planned.isOff, planned.offToday, planned.offNotedBy], [true, 'planned', 'Planned flex sup1']);
  assert.deepEqual([unplanned.isOff, unplanned.offToday], [true, null]);
  assert.deepEqual([!!absent.isOff, absent.effectiveStatus, absent.isAutoAbsent], [false, 'ABSENT', true]);
  // The CSV and the shared reading agree.
  const csv = (await call(flex.tokens.admin, 'GET', 'attendance/report/csv?from=2026-09-01&to=2026-09-30')).body.split('\n');
  const cols = csv[0].split(','), mohan = csv.find(l => l.includes('Mohan')).split(',');
  assert.deepEqual([mohan[cols.indexOf('Absent')], mohan[cols.indexOf('Payable Days')], mohan[cols.indexOf('Offs Taken')]], ['2', '28', '4']);
  const { getEffectiveAttendance } = require('../../src/services/attendance-calendar');
  const eff = await getEffectiveAttendance(flex.orgId, '2026-09-01', '2026-09-30');
  assert.equal(eff.byWorker.get(flex.ids.Mohan).absent, 2);
  assert.deepEqual([eff.resolve(flex.ids.Mohan, '2026-09-09').status, eff.resolve(flex.ids.Mohan, '2026-09-23').isOff], ['ABSENT', true]);
});

test('paid Leave is not pushed out by a note: unmarked and Absent days still fill the offs before Leave days', { skip }, async () => {
  const before = await september(flex);
  // Leela: 4 Leave days and 1 Absent day, 4 offs: the Absent day and 3 Leave days are offs, 1 Leave day is paid.
  assert.deepEqual(row(before.Leela), [25, 0, 1, 0, 30, 4, 4, 0, 0, 96]);
  await prisma.plannedOff.create({ data: { orgId: flex.orgId, workerId: flex.ids.Leela, date: sep(23), notedById: flex.users.sup1.id } });
  assert.deepEqual(row((await september(flex)).Leela), row(before.Leela));
});

test('a supervisor notes an off for tomorrow; a second supervisor sees it and cannot double it; it can be taken back', { skip }, async () => {
  const today = india(), tomorrow = india(1);
  const first = await note(flex, 'sup1', 'Ravi', tomorrow);
  assert.equal(first.statusCode, 201, first.body);
  assert.deepEqual([first.json().date, first.json().alreadyNoted, first.json().othersOff], [tomorrow, false, []]);
  const again = await note(flex, 'sup2', 'Ravi', tomorrow);
  assert.deepEqual([again.statusCode, again.json().id, again.json().alreadyNoted], [200, first.json().id, true]);
  const other = await note(flex, 'sup2', 'Mohan', tomorrow);
  assert.deepEqual(other.json().othersOff, ['Ravi'], 'she is told who else is off that day');

  const listed = (await call(flex.tokens.sup2, 'GET', `attendance/planned-offs?from=${today}&to=${tomorrow}`)).json().plannedOffs;
  assert.deepEqual(listed.map(p => [p.worker.name, p.date, p.notedBy]), [['Ravi', tomorrow, 'Planned flex sup1'], ['Mohan', tomorrow, 'Planned flex sup2']]);

  // Today's list says he is off tomorrow; tomorrow's list starts him as off, with who noted it.
  const onToday = await listRow(flex, today, 'Ravi'), onTomorrow = await listRow(flex, tomorrow, 'Ravi');
  assert.deepEqual([onToday.offRule, onToday.offToday, onToday.offTomorrow], ['FLEXIBLE', null, true]);
  assert.deepEqual([onTomorrow.offToday, onTomorrow.offNotedBy, onTomorrow.plannedOffId, onTomorrow.status], ['planned', 'Planned flex sup1', first.json().id, null]);
  assert.ok(onToday.monthOffsAllowed >= 4 && onToday.monthOffsAllowed <= 5, 'as many offs as the month has Sundays');
  assert.equal(typeof onToday.monthOffsTaken, 'number');
  if (tomorrow.slice(0, 7) === today.slice(0, 7)) assert.equal(onToday.monthOffsNoted, 1);

  // He changes his mind: the note is taken back, by the other supervisor.
  const gone = await call(flex.tokens.sup2, 'DELETE', 'attendance/planned-offs/' + first.json().id);
  assert.deepEqual([gone.statusCode, gone.json()], [200, { removed: true }]);
  assert.equal((await listRow(flex, tomorrow, 'Ravi')).offToday, null);
  await new Promise(r => setTimeout(r, 200)); // the history rows are written after the answer
  const log = await prisma.auditLog.findMany({ where: { orgId: flex.orgId, action: { in: ['off_planned', 'off_plan_removed'] } }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(log.map(l => [l.action, l.actorId]), [['off_planned', flex.users.sup1.id], ['off_planned', flex.users.sup2.id], ['off_plan_removed', flex.users.sup2.id]]);
});

test('what cannot be noted: a past day, too far ahead, a fixed weekly off, a hospital counting as before, a day already worked', { skip }, async () => {
  const code = async (res) => [(await res).statusCode, (await res).json().code];
  assert.deepEqual(await code(note(flex, 'sup1', 'Ravi', india(-1))), [400, 'OFF_DATE']);
  assert.deepEqual(await code(note(flex, 'sup1', 'Ravi', india(70))), [400, 'OFF_DATE']);
  assert.equal((await note(flex, 'sup1', 'Ravi', 'tomorrow')).statusCode, 400);
  // Fixed off days (owner 2026-12-30): a working day can be noted as a swapped off; their own off day cannot.
  const d0 = new Date(india() + 'T00:00:00Z');
  const sunday = new Date(d0.getTime() + (((7 - d0.getUTCDay()) % 7) || 7) * 86400000).toISOString().slice(0, 10);
  assert.deepEqual(await code(call(fixed.tokens.sup1, 'POST', 'attendance/planned-offs', { workerId: fixed.ids.Sunita, date: sunday })), [400, 'OFF_ALREADY']);
  assert.deepEqual(await code(call(classic.tokens.sup1, 'POST', 'attendance/planned-offs', { workerId: classic.ids.Kamla, date: india(1) })), [400, 'OFF_NOT_ON_ANY_DAY']);
  // Marked Present today: no off for today.
  await prisma.attendance.create({ data: { orgId: flex.orgId, workerId: flex.ids.Leela, markedById: flex.users.admin.id, date: new Date(india() + 'T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  assert.deepEqual(await code(note(flex, 'sup1', 'Leela', india())), [409, 'OFF_DAY_WORKED']);
  // A holiday needs no off.
  await prisma.holiday.create({ data: { orgId: flex.orgId, date: new Date(india(5) + 'T00:00:00Z'), name: 'Founders day', type: 'full' } });
  assert.deepEqual(await code(note(flex, 'sup1', 'Ravi', india(5))), [400, 'OFF_ON_HOLIDAY']);
  assert.equal(await prisma.plannedOff.count({ where: { orgId: { in: [fixed.orgId, classic.orgId] } } }), 0);
});

test('the hospital wall: another hospital cannot note, see or remove this hospital\'s offs', { skip }, async () => {
  const mine = await note(flex, 'sup1', 'Ravi', india(2));
  assert.equal(mine.statusCode, 201, mine.body);
  const other = await hospital('Planned other', 'FLEXIBLE', { Bina: { present: [] } });
  assert.equal((await call(other.tokens.sup1, 'POST', 'attendance/planned-offs', { workerId: flex.ids.Ravi, date: india(3) })).statusCode, 404);
  assert.equal((await call(other.tokens.admin, 'DELETE', 'attendance/planned-offs/' + mine.json().id)).statusCode, 404);
  assert.deepEqual((await call(other.tokens.admin, 'GET', `attendance/planned-offs?from=${india()}&to=${india(10)}`)).json().plannedOffs, []);
  assert.equal(await prisma.plannedOff.count({ where: { id: mine.json().id } }), 1, 'still there');
  assert.equal((await call(flex.tokens.sup1, 'GET', 'attendance/planned-offs?from=2026-01-01&to=2026-12-31')).statusCode, 400, 'at most 62 days at a time');
});

test('the day\'s list: a fixed weekly off day starts the person as off; a hospital counting as before gets nothing new', { skip }, async () => {
  const d = new Date(india() + 'T00:00:00Z');
  const sunday = new Date(d.getTime() + ((7 - d.getUTCDay()) % 7) * 86400000).toISOString().slice(0, 10);
  const saturday = new Date(new Date(sunday + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
  const onSunday = (await call(fixed.tokens.sup1, 'GET', 'attendance?date=' + sunday)).json().records[0];
  const onSaturday = (await call(fixed.tokens.sup1, 'GET', 'attendance?date=' + saturday)).json().records[0];
  assert.deepEqual([onSunday.offRule, onSunday.offToday, onSunday.offTomorrow], ['FIXED', 'weekly', false]);
  assert.deepEqual([onSaturday.offRule, onSaturday.offToday, onSaturday.offTomorrow], ['FIXED', null, true]);
  assert.equal('monthOffsAllowed' in onSunday, false, 'no count of offs for a fixed weekly off');
  const old = (await call(classic.tokens.sup1, 'GET', 'attendance?date=' + sunday)).json().records[0];
  assert.deepEqual(['offRule' in old, 'offToday' in old, 'offTomorrow' in old], [false, false, false]);
});

// ── Independent review, 30 Dec 2026 ──
test('review: the list\'s month figures, pinned on a month that is over', { skip }, async () => {
  const h = await hospital('Planned figures', 'FLEXIBLE', { Ravi: { present: except(30, [2, 9, 16, 23]) }, Asha: { present: except(30, [2, 16]) }, Mohan: { present: except(30, [2, 3, 9, 16, 23, 24]) } });
  await prisma.plannedOff.create({ data: { orgId: h.orgId, workerId: h.ids.Mohan, date: sep(24), notedById: h.users.sup1.id } });
  const figures = async (name) => { const r = await listRow(h, '2026-09-17', name); return [r.offRule, r.monthOffsAllowed, r.monthOffsTaken, r.monthOffsNoted, r.offToday, r.offTomorrow]; };
  assert.deepEqual(await figures('Ravi'), ['FLEXIBLE', 4, 4, 0, null, false]);
  assert.deepEqual(await figures('Asha'), ['FLEXIBLE', 4, 2, 0, null, false], 'two of her four offs taken');
  assert.deepEqual(await figures('Mohan'), ['FLEXIBLE', 4, 4, 0, null, false], 'a noted day that is over is among the offs taken, not counted again as noted');
});

test('review: a person marked as working on a noted day is not shown as off', { skip }, async () => {
  const h = await hospital('Planned worked', 'FLEXIBLE', { Ravi: { present: [] } });
  const made = await note(h, 'sup1', 'Ravi', india());
  assert.equal(made.statusCode, 201, made.body);
  assert.equal((await listRow(h, india(), 'Ravi')).offToday, 'planned');
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: h.ids.Ravi, markedById: h.users.sup1.id, date: new Date(india() + 'T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  const r = await listRow(h, india(), 'Ravi');
  assert.deepEqual([r.status, r.offToday, r.offRule], ['PRESENT', null, 'FLEXIBLE'], 'he came to work after all');
});

test('review: a note of a day that is over stays: it cannot be taken back later', { skip }, async () => {
  const h = await hospital('Planned past', 'FLEXIBLE', { Mohan: { present: except(30, [2, 3, 9, 16, 23, 24]) } });
  const old = await prisma.plannedOff.create({ data: { orgId: h.orgId, workerId: h.ids.Mohan, date: sep(23), notedById: h.users.sup1.id } });
  for (const who of ['sup1', 'admin']) {
    const res = await call(h.tokens[who], 'DELETE', 'attendance/planned-offs/' + old.id);
    assert.deepEqual([res.statusCode, res.json().code], [400, 'OFF_NOTE_PAST'], who);
  }
  assert.equal(await prisma.plannedOff.count({ where: { id: old.id } }), 1);
});

// ── Swapped off (owner 2026-12-30) ──
test('fixed Sunday off, works a Sunday and takes Tuesday instead: noted, Tuesday reads Off on every screen and the pay is unchanged', { skip }, async () => {
  const h = await hospital('Planned swap', 'FIXED', { Vijay: { present: except(30, [8, 13, 20, 27]) }, Sunita: { present: except(30, [6, 13, 20, 27]) } });
  const before = (await september(h)).Vijay;
  assert.deepEqual(row(before), [26, 1, 0, 0, 30, 4, 3, 1, 0, 100]);
  assert.deepEqual((await listRow(h, '2026-09-08', 'Vijay')).effectiveStatus, 'ABSENT');
  await prisma.plannedOff.create({ data: { orgId: h.orgId, workerId: h.ids.Vijay, date: sep(8), notedById: h.users.sup1.id } });
  const after = (await september(h)).Vijay;
  assert.deepEqual(row(after), [26, 0, 0, 0, 30, 4, 4, 0, 0, 100]);
  const day = await listRow(h, '2026-09-08', 'Vijay');
  assert.deepEqual([day.isOff, day.offSwapped, day.effectiveStatus, !!day.isAutoAbsent, day.offToday, day.offNotedBy], [true, true, null, false, 'planned', 'Planned swap sup1']);
  const days = (await call(h.tokens.admin, 'GET', `attendance/report/individual?id=${h.ids.Vijay}&type=worker&from=2026-09-01&to=2026-09-30`)).json();
  assert.deepEqual(days.days.filter(d => d.isOff).map(d => [d.date, d.offSwapped, d.offNumber]), [['2026-09-08', true, null]]);
  assert.deepEqual(row(days.summary), row(after));
  const { getEffectiveAttendance } = require('../../src/services/attendance-calendar');
  assert.equal((await getEffectiveAttendance(h.orgId, '2026-09-01', '2026-09-30')).byWorker.get(h.ids.Vijay).absent, 0);
  assert.equal((await call(h.tokens.admin, 'GET', 'attendance/report/pdf?from=2026-09-01&to=2026-09-30')).statusCode, 200);
  assert.deepEqual(row((await september(h)).Sunita), [26, 0, 0, 0, 30, 4, 4, 0, 0, 100], 'a colleague without a note is as before');
  // Noting it through the app: a coming working day is accepted.
  const d0 = new Date(india() + 'T00:00:00Z');
  const weekday = new Date(d0.getTime() + (d0.getUTCDay() === 6 ? 2 : 1) * 86400000).toISOString().slice(0, 10); // tomorrow, or Monday when tomorrow is Sunday
  const made = await note(h, 'sup1', 'Vijay', weekday);
  assert.equal(made.statusCode, 201, made.body);
  assert.deepEqual([(await listRow(h, weekday, 'Vijay')).offToday, (await listRow(h, weekday, 'Vijay')).offRule], ['planned', 'FIXED']);
});

test('review: the last day before a month counted "as before": a note for the 1st is not "off tomorrow"', { skip }, async () => {
  const h = await hospital('Planned back', 'CLASSIC', { Gita: { present: [] } });
  await prisma.orgSetting.create({ data: { orgId: h.orgId, key: KEY + '.months', value: [{ from: null, value: 'FLEXIBLE' }, { from: '2026-10', value: 'CLASSIC' }], updatedById: h.users.admin.id } });
  const noted = (day) => prisma.plannedOff.create({ data: { orgId: h.orgId, workerId: h.ids.Gita, date: new Date(day + 'T00:00:00Z'), notedById: h.users.sup1.id } });
  await noted('2026-09-30');
  await noted('2026-10-01'); // noted while the hospital still counted the new way
  const on29 = await listRow(h, '2026-09-29', 'Gita'), on30 = await listRow(h, '2026-09-30', 'Gita');
  assert.deepEqual([on29.offRule, on29.offTomorrow], ['FLEXIBLE', true]);
  assert.deepEqual([on30.offToday, on30.offTomorrow], ['planned', false], 'October counts as before: a note means nothing there');
});
