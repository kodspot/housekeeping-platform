'use strict';

// Weekly offs: every change to them goes through here, so each one is kept with the month it
// starts in (the months before it never change) and with who made it. Reading them for a
// month: services/attendance-calendar.js (hospitalOffRuleByMonth, calendar.forWorker).
//
// The hospital's rule: how offs are counted ('attendance.offCounting': FIXED for everyone on
// the same days, FLEXIBLE on any day, CLASSIC as before) and on which days of the week.
// A person's own rule (Worker.weeklyOff): FIXED days or FLEXIBLE, for people who differ.

const { prisma } = require('../lib/prisma');
const { auditInTransaction } = require('../lib/audit');
const { SETTINGS, isValid, indiaMonth, monthsWith, keepMonth, valueInMonth } = require('./settings');
const {
  OFF_DAYS_KEY, offDaysOf, hospitalOffRuleByMonth, ownOffRule, calculateCalendar, summarisePeriod, flexOffDays,
  pickBestStatus, getISTDateStr, dateKeyToUtcMidnight
} = require('./attendance-calendar');

const MODE_KEY = 'attendance.offCounting';
const same = (a, b) => a.length === b.length && a.every((n, i) => n === b[i]);
const plain = (rule) => (rule ? { mode: rule.mode, days: [...rule.days].sort() } : null);
const sameRule = (a, b) => (!a && !b) || (!!a && !!b && a.mode === b.mode && same(a.days, b.days));
// A change starts with this month or the next (India time): 'this' | 'next' => 'YYYY-MM'.
const startMonth = (from) => indiaMonth(from === 'next' ? 1 : 0);
// A change waiting to start after `month` (chosen "from next month"), or undefined. Choosing
// again from this month replaces it, also with the value this month already has.
const waiting = (history, month) => (Array.isArray(history) ? history : []).filter((e) => e.from !== null && e.from > month).pop();
const lastDay = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

// Sets the hospital's weekly off days from `month` ('YYYY-MM') on, inside the caller's
// transaction. Nothing is written when that month already has these days. The caller keeps
// Organization.weeklyOffDays (the days chosen last). Gives { oldDays, days, changed }.
async function setHospitalOffDays(tx, { orgId, days, month, actor, ctx }) {
  days = offDaysOf(days);
  const [org, saved] = await Promise.all([
    tx.organization.findUnique({ where: { id: orgId }, select: { weeklyOffDays: true } }),
    tx.orgSetting.findUnique({ where: { orgId_key: { orgId, key: OFF_DAYS_KEY + '.months' } } })
  ]);
  const history = saved && Array.isArray(saved.value) && saved.value.length ? saved.value : null;
  const before = offDaysOf(org && org.weeklyOffDays); // what every month had while no history was kept
  const later = waiting(history, month);
  const oldDays = offDaysOf(later ? later.value : history ? valueInMonth(history, month, [0]) : before);
  if (same(oldDays, days) && !later) return { oldDays, days, changed: false };
  await keepMonth(tx, { orgId, key: OFF_DAYS_KEY, oldValue: before, value: days, month, actorId: actor.id });
  await auditInTransaction(tx, {
    orgId, actorType: actor.role.toLowerCase(), actorId: actor.id,
    action: 'setting_changed', entityType: 'OrgSetting', entityId: OFF_DAYS_KEY,
    oldValue: { value: oldDays }, newValue: { value: days, from: month },
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent
  });
  return { oldDays, days, changed: true };
}

// The hospital's rule from `month` on: the counting and the days together, each kept with its
// month and in the history. Gives { from, mode, days, changed }.
async function setHospitalRule({ orgId, mode, days, month, actor, ctx }) {
  const def = SETTINGS[MODE_KEY];
  return prisma.$transaction(async (tx) => {
    const [row, saved] = await Promise.all([
      tx.orgSetting.findUnique({ where: { orgId_key: { orgId, key: MODE_KEY } } }),
      tx.orgSetting.findUnique({ where: { orgId_key: { orgId, key: MODE_KEY + '.months' } } })
    ]);
    const before = row && isValid(def, row.value) ? row.value : def.default; // every month's value while no history was kept
    const history = saved && Array.isArray(saved.value) && saved.value.length ? saved.value : null;
    const later = waiting(history, month);
    const oldMode = later ? later.value : history ? valueInMonth(history, month, def.default) : before;
    let changed = false;
    if (oldMode !== mode || later) {
      changed = true;
      await tx.orgSetting.upsert({
        where: { orgId_key: { orgId, key: MODE_KEY } },
        create: { orgId, key: MODE_KEY, value: mode, updatedById: actor.id },
        update: { value: mode, updatedById: actor.id }
      });
      await keepMonth(tx, { orgId, key: MODE_KEY, oldValue: before, value: mode, month, actorId: actor.id });
      await auditInTransaction(tx, {
        orgId, actorType: actor.role.toLowerCase(), actorId: actor.id,
        action: 'setting_changed', entityType: 'OrgSetting', entityId: MODE_KEY,
        oldValue: { value: oldMode }, newValue: { value: mode, from: month },
        ipAddress: ctx.ipAddress, userAgent: ctx.userAgent
      });
    }
    const off = await setHospitalOffDays(tx, { orgId, days, month, actor, ctx });
    if (off.changed) await tx.organization.update({ where: { id: orgId }, data: { weeklyOffDays: off.days } });
    return { from: month, mode, days: off.days, changed: changed || off.changed };
  });
}

// The counting alone, from this month (the old Settings page's list and its history's Restore):
// the days stay as this month has them, and a change waiting for next month is replaced whole,
// as on the weekly-offs page. Gives what changeSetting gives: { key, oldValue, value }.
async function setHospitalCounting({ orgId, mode, actor, ctx }) {
  const month = indiaMonth();
  const now = (await hospitalOffRuleByMonth(orgId))(month);
  const saved = await setHospitalRule({ orgId, mode, days: [...now.days], month, actor, ctx });
  return { key: MODE_KEY, oldValue: now.mode, value: saved.mode };
}

// A person's own rule counts only in months the hospital does not count "as before": there
// everyone is counted as before (review, 30 Dec). So none is given while the starting month is
// such a month; the hospital's rule is changed first.
async function ownRulesCount(orgId, month) {
  return (await hospitalOffRuleByMonth(orgId))(month).mode !== 'CLASSIC';
}

// Some people's own weekly off from `month` on; rule null puts them back on the hospital's
// rule. Only this hospital's people: anyone else makes the whole change fail.
// Gives { from, changed: n } or null when a person is not this hospital's.
async function setPeopleRule({ orgId, workerIds, rule, month, actor, ctx }) {
  if (rule && !(await ownRulesCount(orgId, month))) return { notAsBefore: true };
  const value = rule ? { mode: rule.mode, days: offDaysOf(rule.days) } : null;
  const ids = [...new Set(workerIds)];
  return prisma.$transaction(async (tx) => {
    const workers = await tx.worker.findMany({ where: { orgId, id: { in: ids } }, select: { id: true, weeklyOff: true } });
    if (workers.length !== ids.length) return null;
    let changed = 0;
    for (const w of workers) {
      const history = Array.isArray(w.weeklyOff) ? w.weeklyOff : [];
      const later = waiting(history, month);
      const old = later ? plain(ownOffRule([later], later.from)) : plain(ownOffRule(history, month));
      if (sameRule(old, value) && !later) continue;
      changed++;
      await tx.worker.update({ where: { id: w.id }, data: { weeklyOff: monthsWith(history, null, month, value) } });
      await auditInTransaction(tx, {
        orgId, actorType: actor.role.toLowerCase(), actorId: actor.id,
        action: 'weekly_off_changed', entityType: 'Worker', entityId: w.id,
        oldValue: { value: old }, newValue: { value, from: month },
        ipAddress: ctx.ipAddress, userAgent: ctx.userAgent
      });
    }
    return { from: month, changed };
  });
}

// What the weekly-offs page shows: the hospital's rule now and from next month, every active
// person with their own rule (or none), and the last changes with who made them.
async function describeWeeklyOffs(orgId) {
  const thisMonth = indiaMonth(), nextMonth = indiaMonth(1);
  const [ruleOf, workers, log] = await Promise.all([
    hospitalOffRuleByMonth(orgId),
    prisma.worker.findMany({
      where: { orgId, isActive: true },
      select: { id: true, name: true, employeeId: true, type: true, weeklyOff: true },
      orderBy: { name: 'asc' }
    }),
    prisma.auditLog.findMany({
      where: { orgId, OR: [{ action: 'setting_changed', entityId: { in: [MODE_KEY, OFF_DAYS_KEY] } }, { action: 'weekly_off_changed' }] },
      orderBy: { createdAt: 'desc' }, take: 30,
      select: { createdAt: true, actorId: true, actorType: true, action: true, entityId: true, oldValue: true, newValue: true }
    })
  ]);
  const now = plain(ruleOf(thisMonth)), next = plain(ruleOf(nextMonth));
  // A hospital that counted "as before" at any time may choose it again (to take a change back).
  const modeHistory = await prisma.orgSetting.findUnique({ where: { orgId_key: { orgId, key: MODE_KEY + '.months' } }, select: { value: true } });
  const hadClassic = now.mode === 'CLASSIC' || next.mode === 'CLASSIC' ||
    (!!modeHistory && Array.isArray(modeHistory.value) && modeHistory.value.some((e) => e && e.value === 'CLASSIC'));
  const people = workers.map((w) => {
    const history = Array.isArray(w.weeklyOff) ? w.weeklyOff : [];
    const own = plain(ownOffRule(history, thisMonth)), ownNext = plain(ownOffRule(history, nextMonth));
    return { id: w.id, name: w.name, employeeId: w.employeeId, type: w.type, own, next: sameRule(own, ownNext) ? undefined : { from: nextMonth, own: ownNext } };
  });
  const userIds = [...new Set(log.map((r) => r.actorId).filter(Boolean))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  const workerNames = new Map(workers.map((w) => [w.id, w.name]));
  return {
    thisMonth, nextMonth,
    hospital: { mode: now.mode, days: now.days, next: sameRule(now, next) ? null : { from: nextMonth, mode: next.mode, days: next.days } },
    hadClassic,
    people,
    history: log.map((r) => ({
      at: r.createdAt, by: names.get(r.actorId) || r.actorType,
      what: r.action === 'weekly_off_changed' ? 'person' : r.entityId === MODE_KEY ? 'counting' : 'days',
      person: r.action === 'weekly_off_changed' ? (workerNames.get(r.entityId) || 'A person no longer active') : null,
      oldValue: r.oldValue ? r.oldValue.value : null,
      newValue: r.newValue ? r.newValue.value : null,
      from: r.newValue ? (r.newValue.from || null) : null
    }))
  };
}

// What a change would mean before it is saved: the starting month counted as now and as it
// would be, for each person whose numbers differ. change: { hospital: { mode, days } } or
// { workerIds, rule }. Reads only; nothing is written.
async function previewChange(orgId, change, month) {
  const first = month + '-01', last = lastDay(month), todayStr = getISTDateStr();
  const ruleOf = await hospitalOffRuleByMonth(orgId);
  const options = {};
  let ids = null;
  if (change.hospital) {
    const days = new Set(offDaysOf(change.hospital.days));
    // The hospital's other paid-day rules (settings) stay as each month has them.
    options.hospitalRule = (m) => (m >= month ? { ...ruleOf(m), mode: change.hospital.mode, days } : null);
  } else {
    if (change.rule && ruleOf(month).mode === 'CLASSIC') return { notAsBefore: true };
    ids = [...new Set(change.workerIds)];
    const value = change.rule ? { mode: change.rule.mode, days: offDaysOf(change.rule.days) } : null;
    const rows = await prisma.worker.findMany({ where: { orgId, id: { in: ids } }, select: { id: true, weeklyOff: true } });
    if (rows.length !== ids.length) return null;
    options.ownRules = new Map(rows.map((w) => [w.id, monthsWith(Array.isArray(w.weeklyOff) ? w.weeklyOff : [], null, month, value)]));
  }
  const [before, after, workers, marks] = await Promise.all([
    calculateCalendar(orgId, first, last),
    calculateCalendar(orgId, first, last, options),
    prisma.worker.findMany({
      where: { orgId, isActive: true, ...(ids ? { id: { in: ids } } : {}) },
      select: { id: true, name: true, employeeId: true, dateOfJoin: true }, orderBy: { name: 'asc' }
    }),
    prisma.attendance.findMany({
      where: { orgId, date: { gte: dateKeyToUtcMidnight(first), lte: dateKeyToUtcMidnight(last) }, ...(ids ? { workerId: { in: ids } } : {}) },
      select: { workerId: true, date: true, status: true }
    })
  ]);
  const byWorker = new Map();
  for (const r of marks) {
    const m = byWorker.get(r.workerId) || {};
    const dk = r.date.toISOString().split('T')[0];
    m[dk] = pickBestStatus(m[dk], r.status);
    byWorker.set(r.workerId, m);
  }
  // What a person would notice: absences, paid Leave and payable days. (Offs taken and off
  // days worked are left out: in a month still running they move as the days pass.)
  const pick = (c) => ({ offsAllowed: c.offsAllowed, absent: c.absent, leave: c.leave, payableDays: c.payableDays });
  const people = [];
  for (const w of first <= todayStr ? workers : []) { // a month not begun has no marks to compare
    const a = pick(summarisePeriod(before.forWorker(w.id), byWorker.get(w.id), w.dateOfJoin, todayStr, null));
    const b = pick(summarisePeriod(after.forWorker(w.id), byWorker.get(w.id), w.dateOfJoin, todayStr, null));
    if (JSON.stringify(a) !== JSON.stringify(b)) people.push({ id: w.id, name: w.name, employeeId: w.employeeId, before: a, after: b });
  }
  // The month's off days as the counting gives them: in a flexible month a full holiday on an
  // off weekday is the holiday, not one of the offs.
  const offDaysIn = (cal) => cal.days.filter((d) => d.offWeekday && !(d.mode === 'FLEXIBLE' && d.holiday === 'full' && !d.offKept)).length;
  return {
    month, started: first <= todayStr, // false: the month has not begun, so nobody has marks in it yet
    hospitalNow: plain(ruleOf(month)),
    offDaysInMonth: change.hospital ? { before: offDaysIn(before), after: offDaysIn(after) } : null,
    checked: workers.length, people
  };
}

const nextDay = (key) => new Date(dateKeyToUtcMidnight(key).getTime() + 86400000).toISOString().slice(0, 10);

// What a day's attendance list shows about weekly offs (owner 2026-12-30), for the people on
// it: people: [{ workerId, dateOfJoin }]. Gives Map(workerId => info); nobody of a hospital
// that counts "as before" is in it, so its lists stay as they are.
//   offRule 'FIXED' | 'FLEXIBLE'; offToday 'weekly' (the person's fixed off day) | 'planned'
//   (an off noted for the day; for fixed off days: taken in place of one worked) | null;
//   offTomorrow; for 'planned': plannedOffId, offNotedBy.
//   FLEXIBLE also: monthOffsAllowed, monthOffsTaken (the month's offs so far), monthOffsNoted
//   (noted for today or later, not counted yet).
async function offInfoForDay(orgId, date, people, todayStr) {
  const out = new Map();
  if (!people.length) return out;
  const month = date.slice(0, 7), last = lastDay(month), next = nextDay(date);
  const cal = await calculateCalendar(orgId, month + '-01', next > last ? next : last);
  const flexible = [], swapping = []; // swapping: fixed off days, with an off noted for this day in place of one worked
  for (const p of people) {
    const view = cal.forWorker(p.workerId);
    const day = view.days.find((d) => d.key === date), tomorrow = view.days.find((d) => d.key === next);
    if (!day || day.mode === 'CLASSIC') continue;
    const info = { offRule: day.mode, offToday: day.mode === 'FIXED' && day.offWeekday ? 'weekly' : null, offTomorrow: !!tomorrow && tomorrow.mode === 'FIXED' && tomorrow.offWeekday };
    out.set(p.workerId, info);
    const note = view.planned && view.planned.get(date), noteTomorrow = view.planned && view.planned.get(next);
    if (note && !info.offToday) Object.assign(info, { offToday: 'planned', plannedOffId: note.id, notedById: note.notedById });
    if (tomorrow && tomorrow.mode !== 'CLASSIC' && noteTomorrow && !info.offTomorrow) Object.assign(info, { offTomorrow: true, plannedOffTomorrowId: noteTomorrow.id });
    if (day.mode === 'FLEXIBLE') flexible.push([p, view, info]);
    else if (info.offToday === 'planned') swapping.push([p, view, info]);
  }
  if (flexible.length || swapping.length) {
    const rows = await prisma.attendance.findMany({
      where: { orgId, workerId: { in: [...flexible, ...swapping].map(([p]) => p.workerId) }, date: { gte: dateKeyToUtcMidnight(month + '-01'), lte: dateKeyToUtcMidnight(last) } },
      select: { workerId: true, date: true, status: true }
    });
    const marksOf = new Map();
    for (const r of rows) {
      const m = marksOf.get(r.workerId) || {};
      const dk = r.date.toISOString().split('T')[0];
      m[dk] = pickBestStatus(m[dk], r.status);
      marksOf.set(r.workerId, m);
    }
    // Marked as working on a noted day: he came after all, so the list does not call him off.
    for (const [p, , info] of [...flexible, ...swapping]) {
      const st = (marksOf.get(p.workerId) || {})[date];
      if (info.offToday === 'planned' && (st === 'PRESENT' || st === 'HALF_DAY')) {
        info.offToday = null; delete info.plannedOffId; delete info.notedById;
      }
    }
    for (const [p, view, info] of flexible) {
      const marks = marksOf.get(p.workerId) || {};
      const monthView = { days: view.days.filter((d) => d.key.slice(0, 7) === month), planned: view.planned };
      const taken = flexOffDays(monthView, marks, p.dateOfJoin, todayStr, null);
      info.monthOffsAllowed = summarisePeriod(monthView, marks, p.dateOfJoin, todayStr, null).offsAllowed;
      info.monthOffsTaken = taken.size;
      info.monthOffsNoted = [...(view.planned ? view.planned.keys() : [])]
        .filter((k) => k.slice(0, 7) === month && k >= todayStr && !taken.has(k) && marks[k] !== 'PRESENT' && marks[k] !== 'HALF_DAY').length;
    }
  }
  const userIds = [...new Set([...out.values()].map((i) => i.notedById).filter(Boolean))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  for (const info of out.values()) {
    if (info.notedById) info.offNotedBy = names.get(info.notedById) || null;
    delete info.notedById;
  }
  return out;
}

module.exports = { startMonth, setHospitalOffDays, setHospitalRule, setHospitalCounting, setPeopleRule, describeWeeklyOffs, previewChange, offInfoForDay, nextDay };
