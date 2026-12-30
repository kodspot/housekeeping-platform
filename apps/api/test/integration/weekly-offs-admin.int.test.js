'use strict';

// The hospital's admins manage weekly offs themselves (owner 2026-12-30): the hospital's rule
// and the people who differ, each change from this month or the next, with the password asked
// again, a preview before saving and a history of who changed what. Supervisors and other
// hospitals are refused.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { except } = require('../month-examples');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const PASSWORD = 'Weekly-offs-pass-1';
const SUN = [6, 13, 20, 27];
const sep = (n) => new Date(Date.UTC(2026, 8, n));
const month = (ahead) => { const d = new Date(Date.now() + 330 * 60000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + ahead, 1)).toISOString().slice(0, 7); };
let prisma, app, A, B, owner;

async function hospital(name, people) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}`, weeklyOffDays: [0] } });
  const orgId = org.id;
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const admin = await prisma.user.create({ data: { orgId, name: name + ' admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash } });
  const sup = await prisma.user.create({ data: { orgId, name: name + ' supervisor', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash } });
  await prisma.orgSetting.create({ data: { orgId, key: 'attendance.offCounting', value: 'FIXED', updatedById: admin.id } });
  const ids = {};
  for (const [i, [person, present]] of Object.entries(people).entries()) {
    const w = await prisma.worker.create({ data: { orgId, name: person, employeeId: `E-${i + 1}`, dateOfJoin: new Date('2026-01-01T00:00:00Z') } });
    ids[person] = w.id;
    await prisma.attendance.createMany({ data: present.map(n => ({ orgId, workerId: w.id, markedById: admin.id, date: sep(n), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' })) });
  }
  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, admin, ids, tokens: { admin: sign(admin), sup: sign(sup) } };
}

const call = (token, method, url, { body, confirm, org } = {}) => app.inject({
  method, url: '/api/settings/' + url, payload: body,
  headers: { authorization: `Bearer ${token}`, ...(confirm ? { 'x-confirm-token': confirm } : {}), ...(org ? { 'x-org-id': org } : {}) }
});
async function pass(token, password = PASSWORD, org) {
  const res = await call(token, 'POST', 'confirm-password', { body: { password }, org });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().confirmToken;
}
const describe = async (h) => (await call(h.tokens.admin, 'GET', 'weekly-offs')).json();
const audits = (h, where) => prisma.auditLog.findMany({ where: { orgId: h.orgId, ...where }, orderBy: { createdAt: 'asc' } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  A = await hospital('Weekly A', { Sunita: except(30, SUN), Ravi: except(30, [2, 9, 16, 23]), Asha: except(30, [2, 16]) });
  B = await hospital('Weekly B', { Bina: except(30, SUN) });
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

test('the page\'s data: the hospital\'s rule, its people and no change yet', { skip }, async () => {
  const d = await describe(A);
  assert.deepEqual(d.hospital, { mode: 'FIXED', days: [0], next: null });
  assert.deepEqual([d.thisMonth, d.nextMonth], [month(0), month(1)]);
  assert.deepEqual(d.people.map(p => [p.name, p.own]), [['Asha', null], ['Ravi', null], ['Sunita', null]]);
  assert.deepEqual(d.history, []);
});

test('a supervisor is refused everywhere, and a change needs the password asked again', { skip }, async () => {
  const body = { mode: 'FIXED', days: [5], from: 'next' };
  for (const [method, url, payload] of [['GET', 'weekly-offs'], ['POST', 'weekly-offs/preview', body], ['PUT', 'weekly-offs', body], ['PUT', 'weekly-offs/people', { workerIds: [A.ids.Ravi], rule: null, from: 'this' }]]) {
    assert.equal((await call(A.tokens.sup, method, url, { body: payload })).statusCode, 403, method + ' ' + url);
  }
  for (const [url, payload] of [['weekly-offs', body], ['weekly-offs/people', { workerIds: [A.ids.Ravi], rule: { mode: 'FLEXIBLE', days: [0] }, from: 'this' }]]) {
    const res = await call(A.tokens.admin, 'PUT', url, { body: payload });
    assert.deepEqual([res.statusCode, res.json().code], [403, 'CONFIRM_REQUIRED'], url);
  }
  assert.deepEqual((await describe(A)).hospital, { mode: 'FIXED', days: [0], next: null }, 'nothing was saved');
});

test('values that make no sense are refused', { skip }, async () => {
  const confirm = await pass(A.tokens.admin);
  for (const body of [{ mode: 'FIXED', days: [], from: 'this' }, { mode: 'FIXED', days: [0, 1, 2, 3, 4, 5, 6], from: 'this' }, { mode: 'FIXED', days: [7], from: 'this' },
    { mode: 'SOMETIMES', days: [0], from: 'this' }, { mode: 'FIXED', days: [0], from: 'last' }, { mode: 'FIXED', days: [0] }]) {
    assert.equal((await call(A.tokens.admin, 'PUT', 'weekly-offs', { body, confirm })).statusCode, 400, JSON.stringify(body));
  }
  for (const body of [{ workerIds: [], rule: null, from: 'this' }, { workerIds: ['not-an-id'], rule: null, from: 'this' }, { workerIds: [A.ids.Ravi], rule: { mode: 'CLASSIC', days: [0] }, from: 'this' }]) {
    assert.equal((await call(A.tokens.admin, 'PUT', 'weekly-offs/people', { body, confirm })).statusCode, 400, JSON.stringify(body));
  }
});

test('the preview shows what a change means for the staff and saves nothing', { skip }, async () => {
  const { previewChange } = require('../../src/services/weekly-offs');
  // Everyone takes offs on any day, counted from September 2026.
  const flex = await previewChange(A.orgId, { hospital: { mode: 'FLEXIBLE', days: [0] } }, '2026-09');
  assert.deepEqual([flex.month, flex.started, flex.checked, flex.offDaysInMonth], ['2026-09', true, 3, { before: 4, after: 4 }]);
  assert.deepEqual(flex.people.map(p => [p.name, p.before.absent, p.after.absent, p.before.payableDays, p.after.payableDays]),
    [['Asha', 2, 0, 32, 32], ['Ravi', 4, 0, 30, 30]], 'their weekdays off stop being absences; Sunita is as before, so she is not listed');
  // Sunday to Friday: September has 4 of each, but the people worked Fridays and not Sundays.
  const fri = await previewChange(A.orgId, { hospital: { mode: 'FIXED', days: [5] } }, '2026-09');
  assert.deepEqual(fri.people.find(p => p.name === 'Sunita').after, { offsAllowed: 4, absent: 4, leave: 0, payableDays: 30 });
  // One person only.
  const one = await previewChange(A.orgId, { workerIds: [A.ids.Ravi], rule: { mode: 'FLEXIBLE', days: [0] } }, '2026-09');
  assert.deepEqual([one.checked, one.people.map(p => [p.name, p.before.absent, p.after.absent])], [1, [['Ravi', 4, 0]]]);
  assert.equal(await previewChange(A.orgId, { workerIds: [B.ids.Bina], rule: null }, '2026-09'), null, 'another hospital\'s person');
  // Through the page's route, for next month: nobody has marks there yet.
  const res = await call(A.tokens.admin, 'POST', 'weekly-offs/preview', { body: { mode: 'FIXED', days: [5, 6], from: 'next' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().month, res.json().started, res.json().people], [month(1), false, []]);
  assert.ok(res.json().offDaysInMonth.after >= 8);
  assert.equal((await call(A.tokens.admin, 'POST', 'weekly-offs/preview', { body: { workerIds: [B.ids.Bina], rule: null, from: 'this' } })).statusCode, 404);
  // Nothing was saved.
  assert.deepEqual((await describe(A)).hospital, { mode: 'FIXED', days: [0], next: null });
  assert.equal((await audits(A, { action: { in: ['setting_changed', 'weekly_off_changed'] } })).length, 0);
});

test('Sunday to Friday from next month: this month keeps Sunday, the history says who; chosen again for this month, it replaces the waiting change', { skip }, async () => {
  const confirm = await pass(A.tokens.admin);
  const res = await call(A.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [5], from: 'next' }, confirm });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { from: month(1), mode: 'FIXED', days: [5], changed: true });
  let d = await describe(A);
  assert.deepEqual(d.hospital, { mode: 'FIXED', days: [0], next: { from: month(1), mode: 'FIXED', days: [5] } });
  assert.deepEqual(d.history.map(h => [h.by, h.what, h.oldValue, h.newValue, h.from]), [['Weekly A admin', 'days', [0], [5], month(1)]]);
  // The same again: nothing new in the history.
  assert.equal((await call(A.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [5], from: 'next' }, confirm })).json().changed, false);
  assert.equal((await describe(A)).history.length, 1);
  // The waiting change is taken away by choosing the current rule again from this month.
  assert.equal((await call(A.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [0], from: 'this' }, confirm })).json().changed, true);
  assert.deepEqual((await describe(A)).hospital, { mode: 'FIXED', days: [0], next: null });
  // Flexible offs counted like Saturdays and Sundays, from this month.
  await call(A.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FLEXIBLE', days: [6, 0], from: 'this' }, confirm });
  d = await describe(A);
  assert.deepEqual(d.hospital, { mode: 'FLEXIBLE', days: [0, 6], next: null });
  assert.deepEqual(d.history.slice(0, 2).map(h => h.what).sort(), ['counting', 'days']);
  // September 2026 still has Sunday off for everyone, counted the fixed way.
  const sepRow = (await app.inject({ method: 'GET', url: '/api/attendance/report?from=2026-09-01&to=2026-09-30', headers: { authorization: `Bearer ${A.tokens.admin}` } })).json().workers.find(w => w.worker.name === 'Ravi');
  assert.deepEqual([sepRow.absent, sepRow.offsAllowed, sepRow.offDaysWorked], [4, 4, 4]);
  // The old Settings page still reads the counting.
  const settings = (await app.inject({ method: 'GET', url: '/api/settings', headers: { authorization: `Bearer ${A.tokens.admin}` } })).json();
  assert.equal(settings.groups.flatMap(g => g.settings).find(s => s.key === 'attendance.offCounting').value, 'FLEXIBLE');
});

test('some people get a weekly off of their own, and go back to the hospital\'s; only this hospital\'s people', { skip }, async () => {
  const confirm = await pass(A.tokens.admin);
  const rule = { mode: 'FIXED', days: [5] };
  const mixedIn = await call(A.tokens.admin, 'PUT', 'weekly-offs/people', { body: { workerIds: [A.ids.Ravi, B.ids.Bina], rule, from: 'this' }, confirm });
  assert.equal(mixedIn.statusCode, 404, 'one of them is another hospital\'s: nobody is changed');
  assert.equal((await prisma.worker.findUnique({ where: { id: A.ids.Ravi } })).weeklyOff, null);

  const res = await call(A.tokens.admin, 'PUT', 'weekly-offs/people', { body: { workerIds: [A.ids.Ravi, A.ids.Asha], rule, from: 'this' }, confirm });
  assert.deepEqual([res.statusCode, res.json()], [200, { from: month(0), changed: 2 }]);
  assert.deepEqual((await prisma.worker.findUnique({ where: { id: A.ids.Ravi } })).weeklyOff, [{ from: null, value: null }, { from: month(0), value: rule }]);
  let d = await describe(A);
  assert.deepEqual(d.people.map(p => [p.name, p.own]), [['Asha', rule], ['Ravi', rule], ['Sunita', null]]);
  assert.deepEqual(d.history.slice(0, 2).map(h => [h.what, h.by, h.oldValue, h.newValue]).sort(), [['person', 'Weekly A admin', null, rule], ['person', 'Weekly A admin', null, rule]]);
  assert.deepEqual(d.history.slice(0, 2).map(h => h.person).sort(), ['Asha', 'Ravi']);
  // Asha goes back to the hospital's rule from next month.
  await call(A.tokens.admin, 'PUT', 'weekly-offs/people', { body: { workerIds: [A.ids.Asha], rule: null, from: 'next' }, confirm });
  d = await describe(A);
  assert.deepEqual(d.people.find(p => p.name === 'Asha'), { id: A.ids.Asha, name: 'Asha', employeeId: 'E-3', type: 'WORKER', own: rule, next: { from: month(1), own: null } });
  // Decided otherwise: her rule chosen again from this month takes the waiting change away.
  await call(A.tokens.admin, 'PUT', 'weekly-offs/people', { body: { workerIds: [A.ids.Asha], rule, from: 'this' }, confirm });
  d = await describe(A);
  assert.deepEqual([d.people.find(p => p.name === 'Asha').own, d.people.find(p => p.name === 'Asha').next], [rule, undefined]);
  assert.deepEqual([d.history[0].oldValue, d.history[0].newValue], [null, rule], 'the history shows what was waiting and what replaced it');
  // The other hospital sees none of this, and its people stay untouched.
  const other = await describe(B);
  assert.deepEqual([other.people.map(p => p.name), other.history, other.hospital], [['Bina'], [], { mode: 'FIXED', days: [0], next: null }]);
});

test('another hospital\'s admin cannot change this hospital; the owner chooses a hospital first and confirms with the admin key', { skip }, async () => {
  const confirmB = await pass(B.tokens.admin);
  const res = await call(B.tokens.admin, 'PUT', 'weekly-offs/people', { body: { workerIds: [A.ids.Sunita], rule: { mode: 'FLEXIBLE', days: [0] }, from: 'this' }, confirm: confirmB });
  assert.equal(res.statusCode, 404);
  assert.equal((await prisma.worker.findUnique({ where: { id: A.ids.Sunita } })).weeklyOff, null);
  assert.equal((await call(B.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [3], from: 'this' }, confirm: confirmB, org: A.orgId })).statusCode, 403, 'naming another hospital is refused');

  assert.equal((await call(owner, 'GET', 'weekly-offs')).statusCode, 400, 'no hospital chosen');
  const key = await pass(owner, 'integration-test-only', B.orgId);
  const saved = await call(owner, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [1, 2], from: 'this' }, confirm: key, org: B.orgId });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual((await describe(B)).hospital, { mode: 'FIXED', days: [1, 2], next: null });
  assert.deepEqual((await prisma.organization.findUnique({ where: { id: B.orgId } })).weeklyOffDays, [1, 2], 'the hospital record holds the days chosen last');
  assert.notDeepEqual((await describe(A)).hospital.days, [1, 2], 'hospital A is untouched');
});

// ── Independent review, 30 Dec 2026 ──
test('review: a change waiting for next month is not pulled into this month by a save that changes nothing', { skip }, async () => {
  const h = await hospital('Weekly waiting', { Sunita: except(30, SUN) });
  const confirm = await pass(h.tokens.admin);
  await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FLEXIBLE', days: [5], from: 'next' }, confirm });
  const waiting = { mode: 'FIXED', days: [0], next: { from: month(1), mode: 'FLEXIBLE', days: [5] } };
  assert.deepEqual((await describe(h)).hospital, waiting);
  // The Settings page and its API still tell this month's counting, not the one that is waiting.
  const counted = async () => (await app.inject({ method: 'GET', url: '/api/settings', headers: { authorization: `Bearer ${h.tokens.admin}` } })).json()
    .groups.flatMap(g => g.settings).find(s => s.key === 'attendance.offCounting').value;
  assert.equal(await counted(), 'FIXED');
  // The owner saves the hospital form from a page that still sends the weekly off days it loaded.
  const record = await prisma.organization.findUnique({ where: { id: h.orgId }, select: { weeklyOffDays: true } });
  const res = await app.inject({ method: 'PATCH', url: `/api/superadmin/organizations/${h.orgId}`, payload: { weeklyOffDays: record.weeklyOffDays, phone: '020-1' }, headers: { authorization: `Bearer ${owner}` } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual((await describe(h)).hospital, waiting, 'this month keeps Sunday; the change still waits');
});

test('review: the counting changed on the old Settings page replaces a waiting change whole (counting and days)', { skip }, async () => {
  const h = await hospital('Weekly old page', { Sunita: except(30, SUN) });
  const confirm = await pass(h.tokens.admin);
  await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FLEXIBLE', days: [0, 6], from: 'next' }, confirm });
  const res = await call(h.tokens.admin, 'PUT', 'attendance.offCounting', { body: { value: 'FIXED' }, confirm });
  assert.deepEqual([res.statusCode, res.json()], [200, { key: 'attendance.offCounting', oldValue: 'FIXED', value: 'FIXED' }]);
  assert.deepEqual((await describe(h)).hospital, { mode: 'FIXED', days: [0], next: null }, 'next month is not left with Saturday and Sunday nobody chose');
  // And a real change of the counting there still works, from this month.
  const flex = await call(h.tokens.admin, 'PUT', 'attendance.offCounting', { body: { value: 'FLEXIBLE' }, confirm });
  assert.deepEqual(flex.json(), { key: 'attendance.offCounting', oldValue: 'FIXED', value: 'FLEXIBLE' });
  assert.deepEqual((await describe(h)).hospital, { mode: 'FLEXIBLE', days: [0], next: null });
});

test('review: the save is for the month the check showed; a month already over is refused; a body that is no form is refused', { skip }, async () => {
  const h = await hospital('Weekly month', { Sunita: except(30, SUN) });
  const confirm = await pass(h.tokens.admin);
  // Checked just before midnight on the last day ("next month" was month(1)), saved just after: still that month.
  const ok = await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [5], from: 'next', month: month(1) }, confirm });
  assert.deepEqual([ok.statusCode, ok.json().from], [200, month(1)]);
  for (const [url, body] of [['weekly-offs', { mode: 'FIXED', days: [3], from: 'this', month: month(-1) }], ['weekly-offs', { mode: 'FIXED', days: [3], from: 'next', month: month(2) }],
    ['weekly-offs/people', { workerIds: [h.ids.Sunita], rule: null, from: 'this', month: month(-1) }]]) {
    const res = await call(h.tokens.admin, 'PUT', url, { body, confirm });
    assert.deepEqual([res.statusCode, res.json().code], [409, 'MONTH_PASSED'], JSON.stringify(body));
  }
  assert.equal((await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FIXED', days: [3], from: 'this', month: 'January' }, confirm })).statusCode, 400);
  assert.deepEqual((await describe(h)).hospital, { mode: 'FIXED', days: [0], next: { from: month(1), mode: 'FIXED', days: [5] } });
  const odd = await app.inject({ method: 'POST', url: '/api/settings/weekly-offs/preview', payload: '"abc"', headers: { authorization: `Bearer ${h.tokens.admin}`, 'content-type': 'application/json' } });
  assert.equal(odd.statusCode, 400, odd.body);
});

test('review: while the hospital counts "as before" nobody gets a rule of their own; "As before" can be chosen again by a hospital that had it', { skip }, async () => {
  const h = await hospital('Weekly classic', { Sunita: except(30, SUN) });
  await prisma.orgSetting.deleteMany({ where: { orgId: h.orgId, key: 'attendance.offCounting' } }); // a hospital from before: no choice saved
  const confirm = await pass(h.tokens.admin);
  let d = await describe(h);
  assert.deepEqual([d.hospital.mode, d.hadClassic], ['CLASSIC', true]);
  const body = { workerIds: [h.ids.Sunita], rule: { mode: 'FLEXIBLE', days: [0] }, from: 'this' };
  for (const [method, url] of [['PUT', 'weekly-offs/people'], ['POST', 'weekly-offs/preview']]) {
    const res = await call(h.tokens.admin, method, url, { body, confirm });
    assert.deepEqual([res.statusCode, res.json().code], [400, 'OWN_RULE_NOT_AS_BEFORE'], method + ' ' + url);
  }
  assert.equal((await prisma.worker.findUnique({ where: { id: h.ids.Sunita } })).weeklyOff, null);
  // The hospital moves to offs on any day from next month: a person's own rule may start then, not this month.
  await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FLEXIBLE', days: [0], from: 'next' }, confirm });
  assert.equal((await call(h.tokens.admin, 'PUT', 'weekly-offs/people', { body, confirm })).statusCode, 400);
  assert.equal((await call(h.tokens.admin, 'PUT', 'weekly-offs/people', { body: { ...body, rule: { mode: 'FIXED', days: [5] }, from: 'next' }, confirm })).statusCode, 200);
  // A mistake can be taken back: "As before" again from this month.
  await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'FLEXIBLE', days: [0], from: 'this' }, confirm });
  d = await describe(h);
  assert.deepEqual([d.hospital.mode, d.hadClassic], ['FLEXIBLE', true], 'the page still offers "As before"');
  const back = await call(h.tokens.admin, 'PUT', 'weekly-offs', { body: { mode: 'CLASSIC', days: [0], from: 'this' }, confirm });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal((await describe(h)).hospital.mode, 'CLASSIC');
  assert.equal((await describe(A)).hadClassic, false, 'a hospital that never counted as before is not offered it');
});

test('review: the check counts the offs a flexible month really gives: a holiday on an off weekday is the holiday', { skip }, async () => {
  const h = await hospital('Weekly preview holiday', { Sunita: except(30, SUN) });
  await prisma.holiday.create({ data: { orgId: h.orgId, date: sep(13), name: 'Festival', type: 'full' } }); // a Sunday
  const { previewChange } = require('../../src/services/weekly-offs');
  assert.deepEqual((await previewChange(h.orgId, { hospital: { mode: 'FLEXIBLE', days: [0] } }, '2026-09')).offDaysInMonth, { before: 4, after: 3 });
  assert.deepEqual((await previewChange(h.orgId, { hospital: { mode: 'FIXED', days: [0, 6] } }, '2026-09')).offDaysInMonth, { before: 4, after: 8 }, 'pinned: 4 Saturdays and 4 Sundays');
});
