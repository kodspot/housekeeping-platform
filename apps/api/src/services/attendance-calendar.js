'use strict';

/*
 * Attendance calendar & effective-status rules — READ ONLY.
 *
 * This module owns two questions, and nothing else:
 *   1. "Which days in this range are business days?"  (weekly offs + holidays)
 *   2. "What is this employee's effective status on a given day?"
 *      (specifically: an ended business day with no attendance row is ABSENT)
 *
 * It is deliberately separate from services/attendance-calc.js:
 *   - attendance-calc.js derives status from TimePunch rows and PERSISTS it.
 *   - this module derives status from the ABSENCE of an Attendance row and
 *     NEVER writes. It must also work in `basic`/`off` attendance modes, where
 *     attendance-calc.js intentionally returns null because no punches exist.
 *
 * Consumers: routes/attendance.js (monthly + individual reports, daily grid),
 * services/employee-days.js.
 */

const { Prisma } = require('@prisma/client');
const { prisma } = require('../lib/prisma');
const { SETTINGS, isValid, valueInMonth } = require('./settings');

const OFF_DAYS_KEY = 'attendance.weeklyOffDays'; // history row: OFF_DAYS_KEY + '.months'
const PAY_KEYS = ['attendance.holidayOnOffDay', 'attendance.unusedOffs', 'attendance.weeklyOffPaid', 'attendance.leavePaid'];

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Best-status-wins priority used platform-wide when a worker holds more than
// one Attendance row for a date (one per cleaning shift bucket).
const STATUS_PRIO = { PRESENT: 4, HALF_DAY: 3, LEAVE: 2, ABSENT: 1 };

// ── DATE BOUNDARY CONTRACT ────────────────────────────────────────────────
// Attendance.date and Holiday.date are @db.Date — stored date-only, read back
// as UTC midnight. Business days are IST calendar days.
//
// Canonical input to this service is a 'YYYY-MM-DD' string. Date objects are
// also accepted and normalised to the IST calendar day they fall on, because
// callers pass three different styles:
//
//   new Date('2026-08-05T00:00:00Z')      → '2026-08-05'   (attendance.js)
//   new Date('2026-08-05T00:00:00+05:30') → '2026-08-05'   (nabh/reports/analytics)
//   new Date() minus 7 days (has a time)  → its IST day     (ai.js)
//
// Normalisation happens HERE and nowhere else. Callers must never convert
// dates themselves — that duplication is what shifted the reporting window by
// a day in the first place.
function toISTDateKey(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})$/.exec(value.trim());
    if (m) return m[1];                       // already canonical
  }
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return null;
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
}

/** UTC-midnight Date for a date key — matches how @db.Date reads back. */
function dateKeyToUtcMidnight(key) {
  return new Date(key + 'T00:00:00Z');
}

/** Today's date string in IST (UTC+5:30) — servers run in UTC. */
function getISTDateStr() {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().split('T')[0];
}

/** Normalises a Date | string | null into a 'YYYY-MM-DD' key (or null). */
function toDateKey(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString().split('T')[0];
}

/** Returns the more favourable of two attendance statuses. */
function pickBestStatus(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (STATUS_PRIO[b] || 0) > (STATUS_PRIO[a] || 0) ? b : a;
}

/**
 * Resolves the working calendar for an org over a date range.
 *
 * Weekly offs: the hospital's rule of each month (hospitalOffRuleByMonth; Sunday when none
 * was chosen), and a person's own where they have one (forWorker).
 * Holidays of type 'full' are excluded from business days; 'half' stay as
 * business days but count 0.5 towards effectiveWorkingDays.
 */
async function calculateCalendar(orgId, from, to, options = {}) {
  // Normalise to IST calendar-day keys, then work in UTC-midnight bounds so the
  // range aligns exactly with the @db.Date columns being queried.
  const fromKey = toISTDateKey(from);
  const toKey = toISTDateKey(to);
  if (!fromKey || !toKey) {
    const empty = {
      totalCalendarDays: 0, sundays: 0, fullHolidays: 0, halfHolidays: 0,
      businessDates: [], totalBusinessDays: 0, effectiveWorkingDays: 0,
      holidayMap: {}, holidayList: [], allDates: [], weeklyOffSet: new Set([0]),
      fromKey: null, toKey: null
    };
    return hidden(empty, { days: [], businessSet: new Set(), forWorker: () => empty, offRule: () => ({ mode: SETTINGS['attendance.offCounting'].default, days: new Set([0]), own: false }) });
  }
  const fromDate = dateKeyToUtcMidnight(fromKey);
  const toDate = dateKeyToUtcMidnight(toKey);

  const [holidays, savedRuleOf, ownRules, plannedOffs] = await Promise.all([
    prisma.holiday.findMany({
      where: { orgId, date: { gte: fromDate, lte: toDate } },
      select: { date: true, name: true, type: true }
    }),
    hospitalOffRuleByMonth(orgId),
    // The people of this hospital with a weekly off of their own (most hospitals: none).
    prisma.worker.findMany({ where: { orgId, weeklyOff: { not: Prisma.DbNull } }, select: { id: true, weeklyOff: true } }),
    // Offs noted in advance for the period's days (people with offs on any day).
    prisma.plannedOff.findMany({ where: { orgId, date: { gte: fromDate, lte: toDate } }, select: { id: true, workerId: true, date: true, notedById: true, createdAt: true } })
  ]);
  const plannedById = new Map(); // workerId => Map(day => the note)
  for (const p of plannedOffs) {
    if (!plannedById.has(p.workerId)) plannedById.set(p.workerId, new Map());
    plannedById.get(p.workerId).set(p.date.toISOString().split('T')[0], { id: p.id, notedById: p.notedById, notedAt: p.createdAt });
  }
  // options (the weekly-offs preview only): a rule not saved yet. hospitalRule: month => rule
  // or null; ownRules: Map(workerId => history).
  const ruleOf = options.hospitalRule ? (month) => options.hospitalRule(month) || savedRuleOf(month) : savedRuleOf;
  const paidLeaveById = await paidLeaveDays(orgId, fromKey, toKey, ruleOf);
  const holidayMap = {};
  const holidayList = [];
  for (const h of holidays) {
    const dk = h.date.toISOString().split('T')[0];
    holidayMap[dk] = h.type;
    holidayList.push({ date: dk, name: h.name, type: h.type });
  }
  const allDates = [];
  for (let dt = new Date(fromDate); dt <= toDate; dt = new Date(dt.getTime() + 86400000)) allDates.push(dt.toISOString().split('T')[0]);

  // The period laid out by one weekly-off rule (month => { mode, days }): the hospital's, or a
  // person's own. `days` has one entry per day, for summarisePeriod and the per-day rules.
  const layout = (rule) => {
    let weeklyOffs = 0, fullHolidays = 0, halfHolidays = 0, flexibleOffs = 0;
    const businessDates = [];
    const days = [];
    for (const dk of allDates) {
      const { mode, days: offWeekdays, keepOff, pay } = rule(dk.slice(0, 7)); // each month by its own rule
      const offWeekday = offWeekdays.has(dateKeyToUtcMidnight(dk).getUTCDay());
      const holiday = holidayMap[dk] === 'full' || holidayMap[dk] === 'half' ? holidayMap[dk] : null;
      // Offs on any day: a holiday on a counted weekday is the holiday; whether the month still
      // gives that off is the hospital's choice (setting 'attendance.holidayOnOffDay').
      const offKept = mode === 'FLEXIBLE' && holiday === 'full' && offWeekday && !!keepOff;
      if (mode === 'FLEXIBLE') {
        // The person works any day: an off weekday is a working day and stands for one off
        // taken on any day. A holiday on it is the holiday, not a second off.
        if (holiday === 'full') { fullHolidays++; if (offKept) { weeklyOffs++; flexibleOffs++; } }
        else {
          businessDates.push(dk);
          if (offWeekday) { weeklyOffs++; flexibleOffs++; }
          if (holiday === 'half') halfHolidays++;
        }
      } else if (offWeekday) weeklyOffs++;
      else if (holiday === 'full') fullHolidays++;
      else { businessDates.push(dk); if (holiday === 'half') halfHolidays++; }
      const day = { key: dk, mode, offWeekday, holiday, entry: holidayMap[dk] || null };
      if (offKept) day.offKept = true;
      if (pay && (!pay.offsPaid || pay.unusedLapse || (pay.leave && pay.leave !== 'ALL')) && mode !== 'CLASSIC') day.pay = pay; // only where a rule differs from the usual
      days.push(day);
    }
    return { weeklyOffs, fullHolidays, halfHolidays, flexibleOffs, businessDates, days };
  };

  const base = layout(ruleOf);
  // Working days for the headings: in flexible months each person works the days less the offs.
  const totalBusinessDays = base.businessDates.length - base.flexibleOffs;
  const calendar = {
    totalCalendarDays: allDates.length, sundays: base.weeklyOffs, fullHolidays: base.fullHolidays, halfHolidays: base.halfHolidays,
    businessDates: base.businessDates, totalBusinessDays,
    effectiveWorkingDays: totalBusinessDays - base.halfHolidays * 0.5,
    holidayMap, holidayList, allDates,
    weeklyOffSet: ruleOf(toKey.slice(0, 7)).days, // the period's last month; day by day: `days`
    fromKey, toKey
  };
  // A person's own calendar (owner 2026-12-30): the hospital's, or the period laid out by the
  // person's own weekly off in the months it applies. Counting one person always goes through
  // forWorker(workerId): { days, businessDates, businessSet, planned, and the totals sundays,
  // fullHolidays, halfHolidays, totalBusinessDays, effectiveWorkingDays }. planned: the
  // person's offs noted in advance in the period, Map(day => note), or undefined. paidLeave: the
  // days marked Paid Leave (a Set), only where the hospital pays that Leave alone.
  const ownById = new Map(ownRules.map(w => [w.id, w.weeklyOff]));
  for (const [id, history] of options.ownRules || []) ownById.set(id, history);
  const views = new Map(); // one layout per different rule, shared by the people who have it
  const withNotes = new Map(); // workerId => the person's view carrying their planned offs and paid leave
  const forWorker = (workerId) => {
    const planned = plannedById.get(workerId), paidLeave = paidLeaveById.get(workerId);
    if (!planned && !paidLeave) return ruleView(workerId);
    if (!withNotes.has(workerId)) withNotes.set(workerId, hidden(Object.create(ruleView(workerId)), { planned, paidLeave }));
    return withNotes.get(workerId);
  };
  const ruleView = (workerId) => {
    const history = ownById.get(workerId);
    if (!Array.isArray(history) || !history.length) return calendar;
    const k = JSON.stringify(history);
    if (!views.has(k)) {
      // A month the hospital counts "as before" is counted so for everyone: own rules rest.
      const ownIn = (month) => (ruleOf(month).mode === 'CLASSIC' ? null : ownOffRule(history, month));
      const own = layout((month) => { const h = ruleOf(month), mine = ownIn(month); return mine ? { ...mine, keepOff: h.keepOff, pay: h.pay } : h; });
      const business = own.businessDates.length - own.flexibleOffs;
      views.set(k, hidden({ businessDates: own.businessDates }, {
        days: own.days, businessSet: new Set(own.businessDates),
        // The period's totals for this person, named as the hospital calendar's.
        sundays: own.weeklyOffs, fullHolidays: own.fullHolidays, halfHolidays: own.halfHolidays,
        totalBusinessDays: business, effectiveWorkingDays: business - own.halfHolidays * 0.5,
        offRule: (month) => { const mine = ownIn(month); return mine ? { ...mine, own: true } : { ...ruleOf(month), own: false }; }
      }));
    }
    return views.get(k);
  };
  // Not enumerable: some answers send the calendar as it is, and the per-day list must not
  // travel to phones.
  // offRule(month): the weekly-off rule in words-ready form, { mode, days: Set, own: is it the person's own }.
  return hidden(calendar, { days: base.days, businessSet: new Set(base.businessDates), forWorker, offRule: (month) => ({ ...ruleOf(month), own: false }) });
}

function hidden(obj, props) {
  for (const [k, value] of Object.entries(props)) Object.defineProperty(obj, k, { value, enumerable: false });
  return obj;
}

// The days marked Paid Leave in the months where the hospital pays only that Leave:
// Map(workerId => Set of days). Every other hospital: nothing is read.
// shortcut: Leave given from a leave balance (routes/leave.js, no screen uses it) counts as Regular
// Leave here; when a screen for leave balances arrives, take its paid policies too.
async function paidLeaveDays(orgId, fromKey, toKey, ruleOf) {
  const out = new Map(), months = new Set();
  for (let d = dateKeyToUtcMidnight(fromKey.slice(0, 7) + '-01'); d <= dateKeyToUtcMidnight(toKey); d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.add(d.toISOString().slice(0, 7));
  if (![...months].some(m => ruleOf(m).pay && ruleOf(m).pay.leave === 'MARKED')) return out;
  const rows = await prisma.attendance.findMany({
    where: { orgId, date: { gte: dateKeyToUtcMidnight(fromKey), lte: dateKeyToUtcMidnight(toKey) }, status: 'LEAVE', note: 'PAID_LEAVE' },
    select: { workerId: true, date: true }
  });
  for (const r of rows) {
    if (!out.has(r.workerId)) out.set(r.workerId, new Set());
    out.get(r.workerId).add(r.date.toISOString().split('T')[0]);
  }
  return out;
}

// Whether a person's Leave day is a paid day, by the hospital's rule of that month (pay: day.pay).
const leaveIsPaid = (pay, view, key) => {
  const rule = (pay && pay.leave) || 'ALL';
  return rule === 'ALL' || (rule === 'MARKED' && !!view.paidLeave && view.paidLeave.has(key));
};

// Whether a person's view can have days that read "Off" by their attendance: a month of offs on
// any day, or a note (a swapped off of a person with fixed off days). Else nothing is looked up.
const offsByDay = (view) => (view.days || []).some(d => d.mode === 'FLEXIBLE') || !!view.planned;

// A calendar's view of one person; a calendar made by hand (tests) is everyone's.
const viewOf = (calendar, workerId) => (calendar && calendar.forWorker ? calendar.forWorker(workerId) : calendar);
const businessSetOf = (view) => view.businessSet || new Set(view.businessDates);

// A person's own weekly off in a month, from Worker.weeklyOff: [{ from: 'YYYY-MM' | null,
// value: { mode: 'FIXED' | 'FLEXIBLE', days: [0..6] } | null }] (null: the hospital's rule).
// Gives { mode, days: Set } or null.
function ownOffRule(history, month) {
  const v = valueInMonth(history, month, null);
  if (!v || (v.mode !== 'FIXED' && v.mode !== 'FLEXIBLE')) return null;
  return { mode: v.mode, days: new Set(offDaysOf(v.days)) };
}

// The weekly off days of a list as saved: none chosen has always been counted as Sunday.
const offDaysOf = (v) => {
  const days = Array.isArray(v) ? v.filter(n => Number.isInteger(n) && n >= 0 && n <= 6) : [];
  return days.length ? [...new Set(days)].sort() : [0];
};

// The hospital's weekly-off rule of each month: how offs are counted (the setting
// 'attendance.offCounting') and on which days of the week (Organization.weeklyOffDays). Both
// keep, beside the value, from which month each value applied (OrgSetting rows '<key>.months',
// services/settings.js): a change starts with a month, and the months before it never change.
// Gives month ('YYYY-MM') => { mode, days: Set of 0 (Sunday) .. 6 }.
async function hospitalOffRuleByMonth(orgId) {
  const key = 'attendance.offCounting';
  const def = SETTINGS[key];
  const [rows, org] = await Promise.all([
    prisma.orgSetting.findMany({ where: { orgId, key: { in: [key, key + '.months', OFF_DAYS_KEY + '.months', ...PAY_KEYS.flatMap(k => [k, k + '.months'])] } }, select: { key: true, value: true } }),
    prisma.organization.findUnique({ where: { id: orgId }, select: { weeklyOffDays: true } })
  ]);
  const saved = (k) => (rows.find(r => r.key === k) || {}).value;
  const known = (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(def.choices, v) ? v : def.default);
  const modeMonths = saved(key + '.months'), dayMonths = saved(OFF_DAYS_KEY + '.months');
  const modeNow = known(saved(key));
  // A monthly setting's value in a month: by its history, else the value saved, else the default.
  const inMonth = (k, month) => {
    const d = SETTINGS[k], months = saved(k + '.months');
    const v = Array.isArray(months) && months.length ? valueInMonth(months, month, d.default) : saved(k);
    return isValid(d, v) ? v : d.default;
  };
  const byMonth = new Map();
  return (month) => {
    if (!byMonth.has(month)) {
      byMonth.set(month, {
        mode: Array.isArray(modeMonths) && modeMonths.length ? known(valueInMonth(modeMonths, month, def.default)) : modeNow,
        days: new Set(offDaysOf(Array.isArray(dayMonths) && dayMonths.length ? valueInMonth(dayMonths, month, [0]) : org && org.weeklyOffDays)),
        // The hospital's paid-day rules of the month (settings; a person's own weekly off follows them too).
        keepOff: inMonth('attendance.holidayOnOffDay', month) === 'BOTH',
        pay: { offsPaid: inMonth('attendance.weeklyOffPaid', month) !== false, unusedLapse: inMonth('attendance.unusedOffs', month) === 'LAPSE', leave: inMonth('attendance.leavePaid', month) }
      });
    }
    return byMonth.get(month);
  };
}

// Which counting applies to each month: month => mode (see hospitalOffRuleByMonth).
async function offCountingByMonth(orgId) {
  const ruleOf = await hospitalOffRuleByMonth(orgId);
  return (month) => ruleOf(month).mode;
}

/**
 * One person's attendance over a period, counted by each month's own rule (owner decisions
 * 2026-12-30). The monthly report, its CSV and PDF and the individual report all use this.
 *
 * CLASSIC (as before): every Present, Leave and half day of the period counts, plus every
 * weekly-off day and holiday of the period, for everyone.
 * FIXED and FLEXIBLE: only the days the person was employed count; a day is never paid twice
 * (Leave or Absent marked on an off or a holiday is ignored; a half-day holiday tops the day
 * up to one day at most); work on an off or a holiday is counted on top and shown separately.
 * FLEXIBLE: the month's offs (as many as it has off weekdays) are taken on any day. Days not
 * worked fill them first, unmarked and Absent days before Leave days; only the rest is Absent
 * or (paid) Leave. Offs not taken are "off days worked".
 * daysNotPaid (FIXED and FLEXIBLE only): the days not worked that are neither an off, a holiday
 * nor paid Leave. Half days are not in it: each counts as half a paid day.
 *
 * calendar: the person's own view (calendar.forWorker(workerId)), or a hand-made { days }.
 * marks: { 'YYYY-MM-DD': status } (the best status per day). endKey: the last day to expect
 * the person (a deactivated worker's last attendance day), or null. Pure: no I/O.
 */
function summarisePeriod(calendar, marks, dateOfJoin, todayStr, endKey) {
  marks = marks || {};
  const joinKey = toDateKey(dateOfJoin);
  const out = {
    present: 0, absent: 0, autoAbsent: 0, leave: 0, halfDay: 0, unmarked: 0,
    sundays: 0, paidHolidays: 0, halfHolidays: 0, workingDays: 0, payableDays: 0,
    offsAllowed: 0, offsTaken: 0, offDaysWorked: 0, holidaysWorked: 0
  };
  let i = 0;
  const all = calendar.days || [];
  while (i < all.length) {
    // One calendar month at a time: the offs of a flexible month belong to that month.
    const month = all[i].key.slice(0, 7), mode = all[i].mode;
    let j = i;
    while (j < all.length && all[j].key.slice(0, 7) === month) j++;
    const seg = all.slice(i, j);
    i = j;

    if (mode === 'CLASSIC') {
      for (const d of seg) {
        const st = marks[d.key];
        if (st === 'PRESENT') out.present++;
        else if (st === 'HALF_DAY') out.halfDay++;
        else if (st === 'LEAVE') out.leave++;
        else if (st === 'ABSENT') out.absent++;
        const business = !d.offWeekday && d.holiday !== 'full';
        if (d.offWeekday) {
          out.sundays++; out.offsAllowed++; out.payableDays++;
          if (st !== 'PRESENT' && st !== 'HALF_DAY') out.offsTaken++;
          else if (!d.entry) out.offDaysWorked++;
        } else if (d.holiday === 'full') {
          out.paidHolidays++; out.payableDays++;
          if (st === 'PRESENT' || st === 'HALF_DAY') out.holidaysWorked++;
        } else {
          out.workingDays++;
          if (d.holiday === 'half') { out.halfHolidays++; out.payableDays += 0.5; }
        }
        if (st === 'PRESENT' || st === 'LEAVE') out.payableDays++;
        else if (st === 'HALF_DAY') out.payableDays += 0.5;
        if (!st && business && !(joinKey && d.key < joinKey) && !(endKey && d.key > endKey)) {
          if (d.key < todayStr) { out.absent++; out.autoAbsent++; } else out.unmarked++;
        }
      }
      continue;
    }

    out.daysNotPaid = out.daysNotPaid || 0;
    const flexible = mode === 'FLEXIBLE';
    // The hospital's paid-day rules of the month, where they differ from the usual (settings).
    const pay = seg.find(d => d.pay) ? seg.find(d => d.pay).pay : null;
    const offPaid = pay && pay.offsPaid === false ? 0 : 1;
    let offs = 0; // flexible month: its offs and what may fill them
    const halfOff = new Set(); // days not worked on a half-day holiday: half a paid day of their own
    const notWorked = [], leaveDays = [], unmarked = new Set(); // flexible month: its days not worked and its Leave days, in date order
    for (const d of seg) {
      const st = marks[d.key];
      const worked = st === 'PRESENT' ? 1 : st === 'HALF_DAY' ? 0.5 : 0;
      if ((joinKey && d.key < joinKey) || (endKey && d.key > endKey)) {
        // Not employed that day: no off, holiday, Leave or absence. Work marked on it still counts
        // (a joining date entered late must not make worked days disappear).
        if (st === 'PRESENT') out.present++; else if (st === 'HALF_DAY') out.halfDay++;
        out.payableDays += worked;
        continue;
      }
      if (st === 'PRESENT') out.present++;
      else if (st === 'HALF_DAY') out.halfDay++;
      // A full holiday is a paid holiday. On a fixed off day it is that off day's one paid day,
      // unless the hospital's offs are not paid days: then it is the holiday that is paid.
      if (d.holiday === 'full' && (flexible || !d.offWeekday || !offPaid)) {
        out.paidHolidays++; out.payableDays += 1 + worked;
        if (worked) out.holidaysWorked++;
        if (d.offKept) offs++; // the hospital still gives the off of that weekday
        continue;
      }
      if (!flexible && d.offWeekday) {
        out.sundays++; out.offsAllowed++; out.payableDays += offPaid + worked;
        if (worked) out.offDaysWorked++; else out.offsTaken++;
        continue;
      }
      // A working day.
      out.workingDays++;
      if (flexible && d.offWeekday) offs++;
      let value = worked;
      if (st === 'LEAVE') { if (flexible) leaveDays.push(d.key); else { out.leave++; if (leaveIsPaid(pay, calendar, d.key)) value = 1; else out.daysNotPaid++; } }
      else if (st === 'ABSENT') { if (flexible) notWorked.push(d.key); else { out.absent++; out.daysNotPaid++; } }
      else if (!st) {
        if (d.key >= todayStr) out.unmarked++;
        else if (flexible) { notWorked.push(d.key); unmarked.add(d.key); }
        else { out.absent++; out.autoAbsent++; out.daysNotPaid++; }
      }
      if (d.holiday === 'half') {
        out.halfHolidays++;
        // The half holiday tops the day up to one day at most. A flexible month's Leave day is
        // paid as an off or as Leave (one day) below, so it gets no half on top.
        if (!value && (st || d.key < todayStr)) halfOff.add(d.key);
        if (!(flexible && st === 'LEAVE')) {
          value = Math.min(1, value + 0.5);
          if (halfOff.has(d.key)) out.daysNotPaid -= 0.5;
        }
      }
      out.payableDays += value;
    }
    if (!flexible) {
      // Swapped offs: a noted day not worked stands for an off day that was worked. It reads
      // Off, not Absent, and the off day worked is an ordinary day worked. The pay is the same.
      for (const k of swappedOffs(seg, marks, calendar.planned, joinKey, endKey, todayStr)) {
        out.absent--; if (!marks[k]) out.autoAbsent--;
        out.daysNotPaid -= halfOff.has(k) ? 0.5 : 1;
        out.offsTaken++; out.offDaysWorked--;
      }
    }
    if (flexible) {
      // The same days as flexOffDays. Where offs are not paid days, a Leave day is never made an
      // off: it stays the paid Leave day it is everywhere else.
      const isPaid = (k) => leaveIsPaid(pay, calendar, k);
      const taken = new Set(pickOffs(offs, notWorked, offPaid ? leaveDays : [], calendar.planned, isPaid));
      const absences = notWorked.filter(k => !taken.has(k));
      const leaveLeft = leaveDays.filter(k => !taken.has(k)), paidLeave = leaveLeft.filter(isPaid).length;
      out.daysNotPaid += absences.length + leaveLeft.length - paidLeave;
      for (const k of halfOff) {
        const leave = marks[k] === 'LEAVE';
        // An off on a half-day holiday is one paid day, not one and a half.
        if (taken.has(k)) { if (!leave) { out.daysNotPaid += 0.5; if (offPaid) out.payableDays -= 0.5; } }
        // Leave that is not paid keeps the half holiday, as an absence does.
        else if (leave && !isPaid(k)) { out.daysNotPaid -= 0.5; out.payableDays += 0.5; }
      }
      out.absent += absences.length;
      out.autoAbsent += absences.filter(k => unmarked.has(k)).length;
      out.leave += leaveLeft.length;
      out.sundays += offs; out.offsAllowed += offs;
      out.offsTaken += taken.size;
      out.offDaysWorked += offs - taken.size;
      out.workingDays -= offs;
      // Offs taken are paid; those not taken too, unless the hospital lets them lapse; none when offs are unpaid.
      out.payableDays += (pay && pay.unusedLapse ? taken.size : offs) * offPaid + paidLeave;
    }
  }
  const pct = out.workingDays > 0 ? Math.round(((out.present + out.halfDay * 0.5) / out.workingDays) * 100) : 0;
  out.attendancePercent = Math.min(pct, 100);
  return out;
}

// Which days of a flexible month are the person's offs: of the days not worked (unmarked or
// Absent) as many as the month has offs, then Leave days for the offs still left (Leave that is
// not paid before Leave that is). Within each,
// the days noted in advance (planned: a Map or Set of days) come first, then by date: so a
// planned off reads Off and the day nobody knew about reads Absent when the offs run out. How
// many days are offs, absences and paid Leave never depends on the notes.
function pickOffs(offs, notWorked, leave, planned, isPaid = () => true) {
  const first = (keys) => (planned ? [...keys.filter(k => planned.has(k)), ...keys.filter(k => !planned.has(k))] : keys);
  return [...first(notWorked).slice(0, offs), ...[...first(leave.filter(k => !isPaid(k))), ...first(leave.filter(isPaid))].slice(0, Math.max(0, offs - notWorked.length))];
}

// Swapped offs (owner 2026-12-30): a person with fixed off days works one of them and takes
// another day off instead, which the supervisor notes. Each noted day not worked stands for one
// off day worked in the same month (as many as there are, by date). seg: one fixed month's
// days. Gives the noted days that count as offs. Pay never depends on it.
function swappedOffs(seg, marks, planned, joinKey, endKey, todayStr) {
  if (!planned) return [];
  let worked = 0;
  const noted = [];
  for (const d of seg) {
    if ((joinKey && d.key < joinKey) || (endKey && d.key > endKey)) continue;
    const st = marks[d.key];
    if (d.offWeekday) { if (st === 'PRESENT' || st === 'HALF_DAY') worked++; continue; }
    if (d.holiday === 'full') continue;
    if (planned.has(d.key) && (st === 'ABSENT' || (!st && d.key < todayStr))) noted.push(d.key);
  }
  return noted.slice(0, worked);
}

/**
 * In a month of fixed off days: the swapped offs (swappedOffs), with the value 'swap'.
 * The days that count as one person's offs in the flexible months of a calendar (see
 * summarisePeriod): the days not worked, in date order, until the month's offs are used;
 * unmarked and Absent days first, then Leave days. Every per-day view uses this, so a day
 * reads "Off" where the monthly report counted it as one. Pure: no I/O. Gives a Map of
 * day key -> its number among that month's offs (1, 2, ...).
 */
function flexOffDays(calendar, marks, dateOfJoin, todayStr, endKey) {
  marks = marks || {};
  const joinKey = toDateKey(dateOfJoin);
  const out = new Map();
  const byMonth = new Map();
  for (const d of calendar.days || []) {
    if (d.mode !== 'FLEXIBLE' && !(d.mode === 'FIXED' && calendar.planned)) continue;
    if (!byMonth.has(d.key.slice(0, 7))) byMonth.set(d.key.slice(0, 7), []);
    byMonth.get(d.key.slice(0, 7)).push(d);
  }
  for (const seg of byMonth.values()) {
    if (seg[0].mode === 'FIXED') { // fixed off days: only swapped offs, marked 'swap' in place of a number
      for (const dk of swappedOffs(seg, marks, calendar.planned, joinKey, endKey, todayStr)) out.set(dk, 'swap');
      continue;
    }
    let offs = 0;
    const notWorked = [], leave = [];
    for (const d of seg) {
      if ((joinKey && d.key < joinKey) || (endKey && d.key > endKey)) continue;
      if (d.holiday === 'full') { if (d.offKept) offs++; continue; }
      if (d.offWeekday) offs++;
      const st = marks[d.key];
      if (st === 'LEAVE') leave.push(d.key);
      else if (st === 'ABSENT' || (!st && d.key < todayStr)) notWorked.push(d.key);
    }
    const offsPaid = !seg.some(d => d.pay && d.pay.offsPaid === false); // not paid: Leave days stay Leave (see summarisePeriod)
    const pay = (seg.find(d => d.pay) || {}).pay;
    for (const dk of pickOffs(offs, notWorked, offsPaid ? leave : [], calendar.planned, k => leaveIsPaid(pay, calendar, k))) out.set(dk, 0);
    [...out.keys()].filter(k => k.slice(0, 7) === seg[0].key.slice(0, 7)).sort().forEach((k, i) => out.set(k, i + 1));
  }
  return out;
}

/**
 * flexOffDays for some people, judged on whole calendar months whatever period a screen shows:
 * a day is an off while the person has offs left THAT MONTH, so the same day reads the same on
 * the daily list, a week's view and a report (review finding, 30 Dec). people:
 * [{ workerId, dateOfJoin, endKey }]. Gives { offs: Map(workerId -> Map(day -> number)),
 * calendar, marks: Map(workerId -> { day: status }) } for the whole months; `offs` holds only
 * the people with a flexible month. Reads nothing more than the calendar when nobody has one.
 */
async function flexOffDaysByWorker(orgId, from, to, people, todayStr) {
  const fromKey = toISTDateKey(from), toKey = toISTDateKey(to);
  const out = { offs: new Map(), calendar: null, marks: new Map() };
  if (!fromKey || !toKey || !people.length) return out;
  const first = fromKey.slice(0, 8) + '01';
  const last = new Date(Date.UTC(Number(toKey.slice(0, 4)), Number(toKey.slice(5, 7)), 0)).toISOString().slice(0, 10);
  out.calendar = await calculateCalendar(orgId, first, last);
  // Only the people with a flexible month, by the hospital's rule or their own.
  people = people.filter(p => offsByDay(out.calendar.forWorker(p.workerId)));
  if (!people.length) return out;
  const rows = await prisma.attendance.findMany({
    where: { orgId, workerId: { in: people.map(p => p.workerId) }, date: { gte: dateKeyToUtcMidnight(first), lte: dateKeyToUtcMidnight(last) } },
    select: { workerId: true, date: true, status: true }
  });
  for (const r of rows) {
    const marks = out.marks.get(r.workerId) || {};
    const dk = r.date.toISOString().split('T')[0];
    marks[dk] = pickBestStatus(marks[dk], r.status);
    out.marks.set(r.workerId, marks);
  }
  for (const p of people) out.offs.set(p.workerId, flexOffDays(out.calendar.forWorker(p.workerId), out.marks.get(p.workerId), p.dateOfJoin, todayStr, p.endKey || null));
  return out;
}

/**
 * Splits a worker's unmarked business days into:
 *   - pastUnmarked: the day has ended (IST) → reported as ABSENT
 *   - openUnmarked: today or later      → stays UNMARKED
 *
 * Days before the worker joined are counted in neither bucket, so a new joiner
 * never shows absents for a period they were not employed in.
 *
 * Pure function — no I/O, so the rule is testable without a database.
 *
 * @param businessDates array of 'YYYY-MM-DD' (from calculateCalendar)
 * @param markedDays    object keyed by 'YYYY-MM-DD' -> status (truthy = marked)
 * @param dateOfJoin    Date | string | null
 * @param todayStr      'YYYY-MM-DD' in IST
 */
function splitUnmarkedBusinessDates(businessDates, markedDays, dateOfJoin, todayStr, expectedToKey) {
  let pastUnmarked = 0;
  let openUnmarked = 0;
  const joinKey = toDateKey(dateOfJoin);
  for (const dk of businessDates) {
    if (markedDays && markedDays[dk]) continue;      // already has a status
    if (joinKey && dk < joinKey) continue;            // not employed yet
    if (expectedToKey && dk > expectedToKey) continue; // R4: past last known day
    if (dk < todayStr) pastUnmarked++;                // day has ended → ABSENT
    else openUnmarked++;                              // today/future → stays UNMARKED
  }
  return { pastUnmarked, openUnmarked };
}

/**
 * Single-day form of the same rule, for grids and per-day views.
 * Returns the status to DISPLAY. Never mutates or persists anything.
 *
 * @returns { status, isAutoAbsent }
 */
function deriveEffectiveStatus({ status, dateKey, businessDateSet, dateOfJoin, todayStr }) {
  if (status) return { status, isAutoAbsent: false };
  if (!dateKey || !businessDateSet || !businessDateSet.has(dateKey)) return { status: null, isAutoAbsent: false };
  if (dateKey >= todayStr) return { status: null, isAutoAbsent: false };
  const joinKey = toDateKey(dateOfJoin);
  if (joinKey && dateKey < joinKey) return { status: null, isAutoAbsent: false };
  return { status: 'ABSENT', isAutoAbsent: true };
}

// ══════════════════════════════════════════════════════════════════════════
// SHARED EFFECTIVE-ATTENDANCE INTERPRETATION
//
// "Unmarked" cannot be derived from attendance rows alone — it is the ABSENCE
// of a row, so it only exists relative to an expected population. Different
// read-only consumers expect different populations:
//
//   scope 'active-workers'  → active workers (+ inactive ones that have rows)
//                             expected on every business day in range
//   scope 'roster'          → workers on a DutyRoster, expected only on the
//                             date/shift they were actually rostered for
//
// Both share ONE interpretation of a single worker-day, implemented once in
// buildEffectiveStatusResolver(). No consumer re-implements this.
//
// Business rules (R1–R10), verified against /attendance/report:
//   R1  population = isActive workers + inactive workers holding >=1 row
//   R2  expectedFrom = max(from, dateOfJoin)
//   R3  active worker expectedTo = min(to, yesterday IST)
//   R4  INACTIVE worker expectedTo additionally capped at their LAST attendance
//       date in range — never fabricate absence for someone who may have left
//   R5  workerType filters worker.type
//   R6  workShiftId filters the worker's CURRENT assignment
//   R7  locationId narrows population via roster membership; expected days stay
//       the full period
//   R8  shift filters attendance rows, not the population
//   R9  roster scope expects only rostered date/shift pairs
//   R10 weekly offs and full holidays are never expected
//
// NOTHING here writes. All functions are read-only.
// ══════════════════════════════════════════════════════════════════════════

/**
 * Resolves who was expected to have attendance, with per-worker bounds.
 * `observedWorkerIds` are worker ids seen in the period's attendance rows —
 * they let inactive workers be included (R1) without a second round-trip.
 */
async function resolveExpectedPopulation(orgId, opts = {}) {
  const { workerIds = null, workerType = null, workShiftId = null, observedWorkerIds = [] } = opts;

  const and = [];
  if (workerType) and.push({ type: workerType });
  if (workShiftId) and.push({ workShiftId });
  if (Array.isArray(workerIds) && workerIds.length) and.push({ id: { in: workerIds } });

  // R1: active workers, plus inactive workers that actually have rows in range.
  const activeOrObserved = observedWorkerIds.length
    ? { OR: [{ isActive: true }, { id: { in: observedWorkerIds } }] }
    : { isActive: true };

  const where = { orgId, ...activeOrObserved };
  if (and.length) where.AND = and;

  const rows = await prisma.worker.findMany({
    where,
    select: { id: true, name: true, employeeId: true, type: true, isActive: true, dateOfJoin: true }
  });

  return rows.map(w => ({
    workerId: w.id,
    name: w.name,
    employeeId: w.employeeId,
    type: w.type,
    isActive: w.isActive,
    dateOfJoin: w.dateOfJoin
  }));
}

/**
 * The single interpretation of one worker-day. Everything else composes this.
 * Returns a pure `(workerId, dateKey) => { status, isAutoAbsent }`.
 */
function buildEffectiveStatusResolver({ calendar, population, markedByWorkerDay, todayStr, lastSeenByWorker, offDaysByWorker }) {
  // Each person by their own calendar: the hospital's weekly off, or the person's own.
  const sets = new Map();
  const businessDay = (workerId, dateKey) => {
    const view = viewOf(calendar, workerId);
    if (!sets.has(view)) sets.set(view, businessSetOf(view));
    return sets.get(view).has(dateKey);
  };
  const popMap = new Map();
  for (const p of population) popMap.set(p.workerId, p);

  // Flexible months: a day that counts as one of the person's offs is not expected (not an
  // absence, also when someone marked it Absent or Leave), exactly as the monthly report counts.
  const offsByWorker = new Map();
  const offDaysOf = (workerId) => {
    if (offDaysByWorker && offDaysByWorker.has(workerId)) return offDaysByWorker.get(workerId); // judged on whole months
    if (!offsByWorker.has(workerId)) {
      const p = popMap.get(workerId);
      const view = p ? viewOf(calendar, workerId) : null;
      if (!view || !offsByDay(view)) offsByWorker.set(workerId, null);
      else {
        const marks = {};
        for (const d of view.days) { const st = markedByWorkerDay.get(workerId + '|' + d.key); if (st) marks[d.key] = st; }
        const endKey = !p.isActive && lastSeenByWorker ? (lastSeenByWorker.get(workerId) || null) : null;
        offsByWorker.set(workerId, flexOffDays(view, marks, p.dateOfJoin, todayStr, endKey));
      }
    }
    return offsByWorker.get(workerId);
  };

  return function resolveEffective(workerId, dateKey) {
    const offs = offDaysOf(workerId);
    if (offs && offs.has(dateKey)) return { status: null, isAutoAbsent: false, isOff: true };
    const marked = markedByWorkerDay.get(workerId + '|' + dateKey);
    if (marked) return { status: marked, isAutoAbsent: false };

    const p = popMap.get(workerId);
    if (!p) return { status: null, isAutoAbsent: false };
    if (!businessDay(workerId, dateKey)) return { status: null, isAutoAbsent: false };  // R10
    if (dateKey >= todayStr) return { status: null, isAutoAbsent: false };            // R3
    const joinKey = toDateKey(p.dateOfJoin);
    if (joinKey && dateKey < joinKey) return { status: null, isAutoAbsent: false };   // R2
    if (!p.isActive) {                                                                // R4
      const lastSeen = lastSeenByWorker ? lastSeenByWorker.get(workerId) : null;
      if (!lastSeen || dateKey > lastSeen) return { status: null, isAutoAbsent: false };
    }
    return { status: 'ABSENT', isAutoAbsent: true };
  };
}

// buildEffectiveStatusResolver with flexible offs judged on whole calendar months (one more
// read in a hospital with flexible offs, none elsewhere). Callers use this one.
async function effectiveStatusResolver(orgId, opts) {
  const people = (opts.population || []).map(p => ({
    workerId: p.workerId, dateOfJoin: p.dateOfJoin,
    endKey: !p.isActive && opts.lastSeenByWorker ? (opts.lastSeenByWorker.get(p.workerId) || null) : null
  }));
  const whole = people.some(p => offsByDay(viewOf(opts.calendar, p.workerId)))
    ? await flexOffDaysByWorker(orgId, opts.calendar.fromKey, opts.calendar.toKey, people, opts.todayStr)
    : null;
  return buildEffectiveStatusResolver({ ...opts, offDaysByWorker: whole ? whole.offs : null });
}

function emptyBucket() {
  return { present: 0, absent: 0, leave: 0, halfDay: 0, unmarked: 0, autoAbsent: 0 };
}
function countInto(bucket, status, isAutoAbsent) {
  if (status === 'PRESENT') bucket.present++;
  else if (status === 'HALF_DAY') bucket.halfDay++;
  else if (status === 'LEAVE') bucket.leave++;
  else if (status === 'ABSENT') { bucket.absent++; if (isAutoAbsent) bucket.autoAbsent++; }
  else bucket.unmarked++;
}

/**
 * Aggregate effective attendance for a period — the entry point for consumers
 * that previously ran their own `groupBy(status)` (NABH, org report, AI).
 *
 * Returns totals plus byDay / byWorker breakdowns. Read-only.
 */
async function getEffectiveAttendance(orgId, from, to, opts = {}) {
  const { workerIds = null, workerType = null, workShiftId = null, shift = null } = opts;

  // Same normalisation as calculateCalendar, so the rows fetched and the
  // business days evaluated always describe the identical window. Bounds are
  // UTC midnight because Attendance.date is @db.Date — inclusive at both ends.
  const fromKey = toISTDateKey(from);
  const toKey = toISTDateKey(to);
  if (!fromKey || !toKey) {
    const emptyCal = await calculateCalendar(orgId, from, to);
    return {
      calendar: emptyCal, totals: Object.assign(emptyBucket(), { expectedWorkerDays: 0 }),
      byDay: new Map(), byWorker: new Map(), population: [],
      resolve: () => ({ status: null, isAutoAbsent: false }),
      markedByWorkerDay: new Map(), lastSeenByWorker: new Map(), todayStr: getISTDateStr()
    };
  }

  const attWhere = {
    orgId,
    date: { gte: dateKeyToUtcMidnight(fromKey), lte: dateKeyToUtcMidnight(toKey) }
  };
  if (shift) attWhere.shift = shift;
  if (Array.isArray(workerIds) && workerIds.length) attWhere.workerId = { in: workerIds };

  const [calendar, rows] = await Promise.all([
    calculateCalendar(orgId, fromKey, toKey),
    prisma.attendance.findMany({
      where: attWhere,
      select: { workerId: true, date: true, status: true }
    })
  ]);

  // Best status per worker per day (platform-wide dedup rule), and the last
  // date each worker was actually seen (R4 bound for inactive workers).
  const markedByWorkerDay = new Map();
  const lastSeenByWorker = new Map();
  const observed = new Set();
  for (const r of rows) {
    const dk = r.date.toISOString().split('T')[0];
    const key = r.workerId + '|' + dk;
    markedByWorkerDay.set(key, pickBestStatus(markedByWorkerDay.get(key), r.status));
    observed.add(r.workerId);
    const seen = lastSeenByWorker.get(r.workerId);
    if (!seen || dk > seen) lastSeenByWorker.set(r.workerId, dk);
  }

  const population = await resolveExpectedPopulation(orgId, {
    workerIds, workerType, workShiftId, observedWorkerIds: [...observed]
  });

  const todayStr = getISTDateStr();
  const resolve = await effectiveStatusResolver(orgId, { calendar, population, markedByWorkerDay, todayStr, lastSeenByWorker });

  const totals = emptyBucket();
  totals.expectedWorkerDays = 0;
  const byDay = new Map();
  const byWorker = new Map();

  for (const p of population) {
    const wb = emptyBucket();
    byWorker.set(p.workerId, wb);
    for (const dk of calendar.forWorker(p.workerId).businessDates) { // the person's own working days
      const eff = resolve(p.workerId, dk);
      if (!eff.status) continue;              // not expected (pre-join, post-exit, still open)
      let db = byDay.get(dk);
      if (!db) { db = emptyBucket(); byDay.set(dk, db); }
      countInto(db, eff.status, eff.isAutoAbsent);
      countInto(wb, eff.status, eff.isAutoAbsent);
      countInto(totals, eff.status, eff.isAutoAbsent);
      totals.expectedWorkerDays++;
    }
  }

  return { calendar, totals, byDay, byWorker, population, resolve, markedByWorkerDay, lastSeenByWorker, todayStr };
}

module.exports = {
  STATUS_PRIO,
  IST_OFFSET_MS,
  getISTDateStr,
  toISTDateKey,
  dateKeyToUtcMidnight,
  toDateKey,
  pickBestStatus,
  calculateCalendar,
  OFF_DAYS_KEY,
  offDaysOf,
  hospitalOffRuleByMonth,
  ownOffRule,
  viewOf,
  offsByDay,
  offCountingByMonth,
  summarisePeriod,
  flexOffDays,
  flexOffDaysByWorker,
  effectiveStatusResolver,
  splitUnmarkedBusinessDates,
  deriveEffectiveStatus,
  resolveExpectedPopulation,
  buildEffectiveStatusResolver,
  getEffectiveAttendance
};
