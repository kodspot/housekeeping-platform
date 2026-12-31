'use strict';

// The usual rule for weekly offs (owner 2026-12-31): a month gives each person as many offs as it
// has Sundays, on any day. Unused offs end with the month and add nothing; only the days beyond
// the offs lower the paid days, and the offs never make the paid days more than the month's days.
// Months of 28, 29, 30 and 31 days, people who join or leave during the month, and Leave days
// (setting "Leave days are paid"). Every report must show the same numbers.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app;

const RULE = [['attendance.offCounting', 'FLEXIBLE'], ['attendance.unusedOffs', 'LAPSE'], ['attendance.holidayOnOffDay', 'BOTH']];
const daysIn = (month) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate();
const all = (month) => Array.from({ length: daysIn(month) }, (_, i) => i + 1);
const dateOf = (month, n) => new Date(month + '-' + String(n).padStart(2, '0') + 'T00:00:00Z');
const sundays = (month) => all(month).filter(n => dateOf(month, n).getUTCDay() === 0).length;

// people: { name: { off: [days with no mark], marks: { day: 'LEAVE' | 'PAID_LEAVE' | 'ABSENT' | 'HALF_DAY' }, join, leftAfter } }; every other day is Present.
async function hospital(month, people, settings = RULE, holidays = []) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Month rule ' + tag, slug: 'month-rule-' + tag } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  await prisma.orgSetting.createMany({ data: settings.map(([key, value]) => ({ orgId, key, value, updatedById: admin.id })) });
  await prisma.holiday.createMany({ data: holidays.map(([n, type]) => ({ orgId, date: dateOf(month, n), name: 'Holiday ' + n, type })) });
  const ids = {};
  for (const [i, [name, p]] of Object.entries(people).entries()) {
    const w = await prisma.worker.create({ data: { orgId, name, employeeId: 'E-' + (i + 1), dateOfJoin: p.join ? dateOf(month, p.join) : new Date('2020-01-01T00:00:00Z'), isActive: !p.leftAfter } });
    ids[name] = w.id;
    const days = all(month).filter(n => !(p.off || []).includes(n) && !(p.join && n < p.join) && !(p.leftAfter && n > p.leftAfter));
    await prisma.attendance.createMany({ data: days.map(n => {
      const m = (p.marks || {})[n] || 'PRESENT', paid = m === 'PAID_LEAVE';
      return { orgId, workerId: w.id, markedById: admin.id, date: dateOf(month, n), shift: 'GENERAL', status: paid ? 'LEAVE' : m, note: paid ? 'PAID_LEAVE' : null, halfDayType: m === 'HALF_DAY' ? 'FIRST_HALF' : null, source: 'supervisor' };
    }) });
  }
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, token, ids, month };
}

async function get(h, url) {
  const res = await app.inject({ method: 'GET', url: '/api/' + url, headers: { authorization: `Bearer ${h.token}` } });
  assert.equal(res.statusCode, 200, url + ' ' + res.body.slice(0, 200));
  return res;
}

// The words drawn on a PDF: pdfkit writes text as hex strings inside compressed streams.
function pdfText(buf) {
  let text = '';
  const raw = buf.toString('latin1'), re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    let body;
    try { body = zlib.inflateSync(buf.subarray(start, raw.indexOf('endstream', start))).toString('latin1'); } catch { continue; } // an image or a font
    for (const part of body.match(/\[[^\]]*\] TJ/g) || []) text += (part.match(/<[0-9a-fA-F]+>/g) || []).map(x => Buffer.from(x.slice(1, -1), 'hex').toString('latin1')).join('') + '|';
  }
  return text;
}

// name => [paid days, offs allowed, offs taken, days not paid], after checking that the CSV, the
// monthly PDF, the person's own report (page and PDF) and the employee page (and PDF) say the same.
async function reports(h, { pdfs = true } = {}) {
  const range = `from=${h.month}-01&to=${h.month}-${daysIn(h.month)}`;
  const body = (await get(h, 'attendance/report?' + range)).json();
  const [head, ...lines] = (await get(h, 'attendance/report/csv?' + range)).body.split('\n').map(l => l.split(','));
  const pdf = pdfs ? pdfText((await get(h, 'attendance/report/pdf?' + range)).rawPayload) : '';
  const out = {};
  for (const w of body.workers) {
    const name = w.worker.name, id = h.ids[name];
    const row = [w.payableDays, w.offsAllowed, w.offsTaken, w.daysNotPaid];
    const line = lines.find(l => l[0] === name);
    assert.deepEqual(['Payable Days', 'Offs Allowed', 'Offs Taken', 'Days Not Paid'].map(c => Number(line[head.indexOf(c)])), row, name + ': CSV');
    const own = (await get(h, `attendance/report/individual?id=${id}&type=worker&${range}`)).json().summary;
    assert.deepEqual([own.payableDays, own.offsAllowed, own.offsTaken, own.daysNotPaid], row, name + ': own report');
    const page = (await get(h, `employee360/${id}/days?type=worker&${range}`)).json().kpis;
    assert.deepEqual([page.payableDays, page.offsAllowed, page.offsTaken, page.daysNotPaid], row, name + ': employee page');
    if (pdfs) {
      assert.ok(pdf.includes(`|${row[0]}|${w.attendancePercent}%|${row[2]} of ${row[1]}|${row[3]}|`), `${name}: monthly PDF ${row}`);
      const ownPdf = pdfText((await get(h, `attendance/report/individual/pdf?id=${id}&type=worker&${range}`)).rawPayload).replace(/\|/g, ' ');
      assert.match(ownPdf, new RegExp(`Payable ${row[0]} days .*Offs taken ${row[2]} of ${row[1]} +Days not paid ${row[3]}`), name + ': own PDF');
      const pagePdf = pdfText((await get(h, `employee360/${id}/report.pdf?type=worker&${range}`)).rawPayload);
      assert.ok(pagePdf.includes(`|${row[0]}|Paid Days|${row[2]} of ${row[1]}|Offs Taken|${row[3]}|Days Not Paid|`), name + ': employee PDF');
    }
    out[name] = row;
  }
  return out;
}

before(async () => {
  if (skip) return;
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
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('months of 28, 29, 30 and 31 days: only the days beyond the offs lower the paid days', { skip }, async () => {
  const months = { '2026-02': [28, 4], '2024-02': [29, 4], '2026-09': [30, 4], '2026-11': [30, 5], '2026-07': [31, 4], '2026-08': [31, 5] };
  for (const [month, [length, offs]] of Object.entries(months)) {
    assert.deepEqual([daysIn(month), sundays(month)], [length, offs], month);
    const missed = [0, 2, 4, 5, 6, 8];
    // The days off are spread over the month, some at its very end.
    const people = Object.fromEntries(missed.map(n => ['Off' + n, { off: [length, 3, 10, 1, 17, 18, 24, length - 1].slice(0, n) }]));
    const got = await reports(await hospital(month, people));
    for (const n of missed) assert.deepEqual(got['Off' + n], [length - Math.max(0, n - offs), offs, Math.min(n, offs), Math.max(0, n - offs)], `${month}, ${n} days not worked`);
  }
});

test('a person who joins or leaves during the month: offs only for the days they were employed', { skip }, async () => {
  // August 2026: Sundays 2, 9, 16, 23, 30.
  const got = await reports(await hospital('2026-08', {
    Joined: { join: 17 }, JoinedOff2: { join: 17, off: [20, 21] }, JoinedOff4: { join: 17, off: [20, 21, 25, 31] },
    Left: { leftAfter: 15 }, LeftOff3: { leftAfter: 15, off: [4, 5, 6] }
  }));
  assert.deepEqual(got, { Joined: [15, 2, 0, 0], JoinedOff2: [15, 2, 2, 0], JoinedOff4: [13, 2, 2, 2], Left: [15, 2, 0, 0], LeftOff3: [14, 2, 2, 1] });
});

test('eight Leave days in a month with five offs: the setting decides the three beyond them', { skip }, async () => {
  const days = [3, 4, 5, 6, 10, 11, 12, 13];
  const marks = (kinds) => Object.fromEntries(days.map((n, i) => [n, kinds[i % kinds.length]]));
  const people = {
    Regular: { marks: marks(['LEAVE']) }, Paid: { marks: marks(['PAID_LEAVE']) }, Mixed: { marks: marks(['LEAVE', 'PAID_LEAVE']) }, Absent: { marks: marks(['ABSENT']) },
    Five: { marks: Object.fromEntries(days.slice(0, 5).map(n => [n, 'LEAVE'])) }
  };
  const want = { Regular: [28, 5, 5, 3], Paid: [28, 5, 5, 3], Mixed: [28, 5, 5, 3], Absent: [28, 5, 5, 3], Five: [31, 5, 5, 0] };
  const with_ = (value) => hospital('2026-08', people, value ? [...RULE, ['attendance.leavePaid', value]] : RULE);
  assert.deepEqual(await reports(await with_('NONE')), want);
  assert.deepEqual(await reports(await with_('MARKED')), { ...want, Paid: [31, 5, 5, 0], Mixed: [31, 5, 5, 0] }, 'Mixed: the four Regular days use up offs first');
  const paid = { ...want, Regular: [31, 5, 5, 0], Paid: [31, 5, 5, 0], Mixed: [31, 5, 5, 0] };
  assert.deepEqual(await reports(await with_('ALL')), paid);
  assert.deepEqual(await reports(await with_(null)), paid, 'not chosen: as it was');
});

test('fixed weekly off days follow the Leave setting too; "as before" never does', { skip }, async () => {
  const sun = [2, 9, 16, 23, 30], people = { Ravi: { off: sun, marks: { 4: 'LEAVE', 5: 'PAID_LEAVE' } } };
  const paid = async (mode, leave) => (await get(await hospital('2026-08', people, [['attendance.offCounting', mode], ['attendance.leavePaid', leave]]), 'attendance/report?from=2026-08-01&to=2026-08-31')).json().workers[0];
  assert.deepEqual([(await paid('FIXED', 'ALL')).payableDays, (await paid('FIXED', 'MARKED')).payableDays, (await paid('FIXED', 'NONE')).payableDays], [31, 30, 29]);
  assert.equal((await paid('FIXED', 'NONE')).leave, 2, 'still shown as Leave');
  const before = await paid('CLASSIC', 'NONE');
  assert.deepEqual([before.payableDays, 'daysNotPaid' in before], [31, false]);
});

test('a change of the Leave setting starts with its month: earlier months keep their paid days', { skip }, async () => {
  const h = await hospital('2026-08', { Ravi: { marks: { 3: 'LEAVE', 4: 'LEAVE', 5: 'LEAVE', 6: 'LEAVE', 7: 'LEAVE', 10: 'LEAVE' } } },
    [...RULE, ['attendance.leavePaid', 'NONE'], ['attendance.leavePaid.months', [{ from: null, value: 'ALL' }, { from: '2026-09', value: 'NONE' }]]]);
  assert.deepEqual((await reports(h, { pdfs: false })).Ravi, [31, 5, 5, 0]);
});

test('holidays: an off on a half-day holiday is one paid day; work on a full holiday adds a day, as today', { skip }, async () => {
  const got = await reports(await hospital('2026-08', {
    Half: { off: [15] }, HalfBeyond: { off: [3, 4, 5, 6, 7, 15] }, HalfLeave: { off: [3, 4, 5, 6, 7], marks: { 15: 'LEAVE' } }, Rest: { off: [20] }, Work: {}, HalfDay: { marks: { 11: 'HALF_DAY' } }
  }, [...RULE, ['attendance.leavePaid', 'NONE']], [[15, 'half'], [20, 'full']]));
  assert.deepEqual(got, {
    Half: [32, 5, 1, 0], // one more for the holiday on the 20th, worked
    HalfBeyond: [31.5, 5, 5, 0.5], HalfLeave: [31.5, 5, 5, 0.5], Rest: [31, 5, 0, 0], Work: [32, 5, 0, 0], HalfDay: [31.5, 5, 0, 0]
  });
});

test('December 2026 counted "as before": every Sunday is added on top of the days worked', { skip }, async () => {
  const h = await hospital('2026-12', { Every: {}, Off4: { off: [2, 9, 16, 23] }, Leave4: { marks: { 2: 'LEAVE', 9: 'LEAVE', 16: 'LEAVE', 23: 'LEAVE' } } }, []);
  const rows = (await get(h, 'attendance/report?from=2026-12-01&to=2026-12-31')).json().workers;
  assert.deepEqual(Object.fromEntries(rows.map(w => [w.worker.name, w.payableDays])), { Every: 35, Off4: 31, Leave4: 35 });
});

test('another hospital never sees these people', { skip }, async () => {
  const a = await hospital('2026-08', { Ravi: {} }), b = await hospital('2026-08', { Bina: { marks: { 3: 'PAID_LEAVE' } } }, [...RULE, ['attendance.leavePaid', 'MARKED']]);
  assert.deepEqual(Object.keys(await reports(b, { pdfs: false })), ['Bina']);
  for (const url of [`attendance/report/individual?id=${a.ids.Ravi}&type=worker&from=2026-08-01&to=2026-08-31`, `employee360/${a.ids.Ravi}/days?type=worker&from=2026-08-01&to=2026-08-31`]) {
    const res = await app.inject({ method: 'GET', url: '/api/' + url, headers: { authorization: `Bearer ${b.token}` } });
    assert.equal(res.statusCode, 404, url);
  }
});

test('a hospital created from now on starts with this rule', { skip }, () => {
  const start = Object.fromEntries(require('../../src/services/settings').newHospitalSettings().map(s => [s.key, s.value]));
  assert.deepEqual([start['attendance.offCounting'], start['attendance.unusedOffs'], start['attendance.holidayOnOffDay'], start['attendance.leavePaid'], 'attendance.weeklyOffPaid' in start],
    ['FLEXIBLE', 'LAPSE', 'BOTH', 'MARKED', false]);
});
