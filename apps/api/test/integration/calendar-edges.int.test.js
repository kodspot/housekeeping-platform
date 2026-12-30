'use strict';

// Weekly offs, holidays and night shifts at the edges of the calendar (owner 2026-12-30:
// "not checked earlier"): February, December into January, a rule that changes at the new
// year, the day's list on 31 December, and a night shift beside a weekly off and a holiday.
//
// The clock stands still on 5 March 2027, so every day of the three months is over.
// Needs a disposable, migrated PostgreSQL database: INTEGRATION_DATABASE_URL=postgresql://... npm test

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { row } = require('../month-examples');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const FIXED_NOW = Date.parse('2027-03-05T06:30:00.000Z');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}
const KEY = 'attendance.offCounting';
const MONTHS = { dec: [2026, 12, 31], jan: [2027, 1, 31], feb: [2027, 2, 28] };
const day = (m, n) => new RealDate(RealDate.UTC(MONTHS[m][0], MONTHS[m][1] - 1, n));
const allBut = (m, off) => Array.from({ length: MONTHS[m][2] }, (_, i) => i + 1).filter(n => !off.includes(n));
const SUN = { dec: [6, 13, 20, 27], jan: [3, 10, 17, 24, 31], feb: [7, 14, 21, 28] };
let prisma, app;

// people: { name: { dec: [days present], jan: [...], feb: [...] } }
async function hospital(name, settings, people) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}`, weeklyOffDays: [0], attendanceMode: 'semi' } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  for (const [key, value] of settings) await prisma.orgSetting.create({ data: { orgId, key, value, updatedById: admin.id } });
  const ids = {};
  for (const [person, months] of Object.entries(people)) {
    const w = await prisma.worker.create({ data: { orgId, name: person, dateOfJoin: new RealDate('2026-01-01T00:00:00Z') } });
    ids[person] = w.id;
    const rows = [];
    for (const [m, days] of Object.entries(months)) for (const n of days) rows.push({ orgId, workerId: w.id, markedById: admin.id, date: day(m, n), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' });
    await prisma.attendance.createMany({ data: rows });
  }
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, admin, token, ids };
}
const get = (h, url) => app.inject({ method: 'GET', url: '/api/' + url, headers: { authorization: `Bearer ${h.token}` } });
const report = async (h, from, to, name) => {
  const res = await get(h, `attendance/report?from=${from}&to=${to}`);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  return res.json().workers.find(w => w.worker.name === name);
};

before(async () => {
  if (skip) return;
  global.Date = FixedDate;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('offs on any day through December (4 Sundays), January (5) and February (4, 28 days): each month its own offs; three months and a part of two months add up', { skip }, async () => {
  const h = await hospital('Edges flex', [[KEY, 'FLEXIBLE']], {
    Ravi: { dec: allBut('dec', [2, 9, 16, 23]), jan: allBut('jan', [5, 12, 19, 26, 27]), feb: allBut('feb', [2, 9, 16, 23]) }
  });
  assert.deepEqual(row(await report(h, '2026-12-01', '2026-12-31', 'Ravi')), [27, 0, 0, 0, 31, 4, 4, 0, 0, 100]);
  assert.deepEqual(row(await report(h, '2027-01-01', '2027-01-31', 'Ravi')), [26, 0, 0, 0, 31, 5, 5, 0, 0, 100], 'five Sundays: five offs');
  assert.deepEqual(row(await report(h, '2027-02-01', '2027-02-28', 'Ravi')), [24, 0, 0, 0, 28, 4, 4, 0, 0, 100]);
  assert.deepEqual(row(await report(h, '2026-12-01', '2027-02-28', 'Ravi')), [77, 0, 0, 0, 90, 13, 13, 0, 0, 100], 'the three months together: 90 days');
  // 15 December to 15 January: the offs of the days shown, month by month (2 Sundays each side).
  assert.deepEqual(row(await report(h, '2026-12-15', '2027-01-15', 'Ravi')), [28, 0, 0, 0, 32, 4, 4, 0, 0, 100]);
  // One day more off in February than its Sundays: an absence, not a fifth off.
  const mohan = await hospital('Edges flex 2', [[KEY, 'FLEXIBLE']], { Mohan: { feb: allBut('feb', [2, 9, 16, 23, 24]) } });
  assert.deepEqual(row(await report(mohan, '2027-02-01', '2027-02-28', 'Mohan')), [23, 1, 0, 0, 27, 4, 4, 0, 0, 96]);
});

test('the weekly off changes from Sunday to Friday at the new year: December by Sunday, January by Friday; on 31 December the list already knows tomorrow', { skip }, async () => {
  const fri = [1, 8, 15, 22, 29];
  const h = await hospital('Edges fixed', [[KEY, 'FIXED'], ['attendance.weeklyOffDays.months', [{ from: null, value: [0] }, { from: '2027-01', value: [5] }]]], {
    Sunita: { dec: allBut('dec', SUN.dec), jan: allBut('jan', fri) }
  });
  assert.deepEqual(row(await report(h, '2026-12-01', '2026-12-31', 'Sunita')), [27, 0, 0, 0, 31, 4, 4, 0, 0, 100]);
  assert.deepEqual(row(await report(h, '2027-01-01', '2027-01-31', 'Sunita')), [26, 0, 0, 0, 31, 5, 5, 0, 0, 100], 'five Fridays in January 2027');
  assert.deepEqual(row(await report(h, '2026-12-01', '2027-01-31', 'Sunita')), [53, 0, 0, 0, 62, 9, 9, 0, 0, 100]);
  const list = async (date) => { const r = (await get(h, 'attendance?date=' + date)).json().records[0]; return [r.offRule, r.offToday, r.offTomorrow]; };
  assert.deepEqual(await list('2026-12-31'), ['FIXED', null, true], 'Thursday 31 December: tomorrow, Friday 1 January, is the weekly off by January\'s rule');
  assert.deepEqual(await list('2027-01-01'), ['FIXED', 'weekly', false]);
  assert.deepEqual(await list('2026-12-27'), ['FIXED', 'weekly', false], 'a Sunday in December is still the off');
  assert.deepEqual(await list('2027-01-03'), ['FIXED', null, false], 'a Sunday in January is a working day');
  assert.deepEqual(await list('2027-02-28'), ['FIXED', null, false], 'the last day of February reads into March without trouble');
});

test('a night shift belongs to the day it starts on: the morning after is still the weekly off or the holiday, and a night that starts on the holiday is work on the holiday', { skip }, async () => {
  // Sunday off; Monday 18 January 2027 is a holiday. Nisha works every night that starts Monday to
  // Saturday, except the night of the holiday. Nitin works the night of the holiday too.
  const worked = allBut('jan', [...SUN.jan, 18]);
  const h = await hospital('Edges night', [[KEY, 'FIXED']], { Nisha: { jan: worked }, Nitin: { jan: [...worked, 18] } });
  await prisma.holiday.create({ data: { orgId: h.orgId, date: day('jan', 18), name: 'Founders day', type: 'full' } });
  // Her clock times for the night of Saturday the 16th: in at 22:00, out on Sunday at 06:00. Both belong to the 16th.
  const india = (d, hhmm) => new RealDate(RealDate.parse(`2027-01-${d}T${hhmm}:00Z`) - 330 * 60000);
  await prisma.timePunch.createMany({ data: [
    { orgId: h.orgId, workerId: h.ids.Nisha, date: day('jan', 16), shift: 'GENERAL', punchType: 'IN', punchTime: india('16', '22:00'), markedById: h.admin.id, source: 'supervisor' },
    { orgId: h.orgId, workerId: h.ids.Nisha, date: day('jan', 16), shift: 'GENERAL', punchType: 'OUT', punchTime: india('17', '06:00'), markedById: h.admin.id, source: 'supervisor' }
  ] });
  const nisha = await report(h, '2027-01-01', '2027-01-31', 'Nisha'), nitin = await report(h, '2027-01-01', '2027-01-31', 'Nitin');
  assert.deepEqual([row(nisha), nisha.paidHolidays], [[25, 0, 0, 0, 31, 5, 5, 0, 0, 100], 1], '25 nights + 5 Sundays + the holiday');
  assert.deepEqual([row(nitin), nitin.paidHolidays], [[26, 0, 0, 0, 32, 5, 5, 0, 1, 100], 1], 'the night that starts on the holiday is paid on top, as a holiday worked');
  // Sunday the 17th, the morning she clocked out: her off, not an absence, and no mark of its own.
  const sunday = (await get(h, 'attendance?date=2027-01-17')).json().records.find(r => r.worker.id === h.ids.Nisha);
  assert.deepEqual([sunday.status, sunday.effectiveStatus, !!sunday.isAutoAbsent, sunday.offToday, sunday.firstIn, sunday.lastOut], [null, null, false, 'weekly', null, null]);
  // Monday the 18th, the holiday: named on the list, neither absent nor off for her.
  const monday = (await get(h, 'attendance?date=2027-01-18')).json();
  const her = monday.records.find(r => r.worker.id === h.ids.Nisha);
  assert.deepEqual([monday.holiday, her.effectiveStatus, !!her.isAutoAbsent], [{ name: 'Founders day', type: 'full' }, null, false]);
});
