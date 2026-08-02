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

const { prisma } = require('../lib/prisma');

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
 * Weekly offs come from Organization.weeklyOffDays (default [0] = Sunday).
 * Holidays of type 'full' are excluded from business days; 'half' stay as
 * business days but count 0.5 towards effectiveWorkingDays.
 */
async function calculateCalendar(orgId, from, to) {
  // Normalise to IST calendar-day keys, then work in UTC-midnight bounds so the
  // range aligns exactly with the @db.Date columns being queried.
  const fromKey = toISTDateKey(from);
  const toKey = toISTDateKey(to);
  if (!fromKey || !toKey) {
    return {
      totalCalendarDays: 0, sundays: 0, fullHolidays: 0, halfHolidays: 0,
      businessDates: [], totalBusinessDays: 0, effectiveWorkingDays: 0,
      holidayMap: {}, holidayList: [], allDates: [], weeklyOffSet: new Set([0]),
      fromKey: null, toKey: null
    };
  }
  const fromDate = dateKeyToUtcMidnight(fromKey);
  const toDate = dateKeyToUtcMidnight(toKey);

  const [holidays, org] = await Promise.all([
    prisma.holiday.findMany({
      where: { orgId, date: { gte: fromDate, lte: toDate } },
      select: { date: true, name: true, type: true }
    }),
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { weeklyOffDays: true }
    })
  ]);
  const weeklyOffSet = new Set(Array.isArray(org?.weeklyOffDays) && org.weeklyOffDays.length ? org.weeklyOffDays : [0]);
  const holidayMap = {};
  const holidayList = [];
  for (const h of holidays) {
    const dk = h.date.toISOString().split('T')[0];
    holidayMap[dk] = h.type;
    holidayList.push({ date: dk, name: h.name, type: h.type });
  }
  let weeklyOffs = 0, fullHolidays = 0, halfHolidays = 0;
  const businessDates = [];
  const allDates = [];
  let dt = new Date(fromDate);
  while (dt <= toDate) {
    const dk = dt.toISOString().split('T')[0];
    allDates.push(dk);
    if (weeklyOffSet.has(dt.getUTCDay())) weeklyOffs++;
    else if (holidayMap[dk] === 'full') fullHolidays++;
    else { businessDates.push(dk); if (holidayMap[dk] === 'half') halfHolidays++; }
    dt = new Date(dt.getTime() + 86400000);
  }
  return {
    totalCalendarDays: allDates.length, sundays: weeklyOffs, fullHolidays, halfHolidays,
    businessDates, totalBusinessDays: businessDates.length,
    effectiveWorkingDays: businessDates.length - halfHolidays * 0.5,
    holidayMap, holidayList, allDates, weeklyOffSet,
    fromKey, toKey
  };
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
function buildEffectiveStatusResolver({ calendar, population, markedByWorkerDay, todayStr, lastSeenByWorker }) {
  const businessDateSet = new Set(calendar.businessDates);
  const popMap = new Map();
  for (const p of population) popMap.set(p.workerId, p);

  return function resolveEffective(workerId, dateKey) {
    const marked = markedByWorkerDay.get(workerId + '|' + dateKey);
    if (marked) return { status: marked, isAutoAbsent: false };

    const p = popMap.get(workerId);
    if (!p) return { status: null, isAutoAbsent: false };
    if (!businessDateSet.has(dateKey)) return { status: null, isAutoAbsent: false };  // R10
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
  const resolve = buildEffectiveStatusResolver({ calendar, population, markedByWorkerDay, todayStr, lastSeenByWorker });

  const totals = emptyBucket();
  totals.expectedWorkerDays = 0;
  const byDay = new Map();
  const byWorker = new Map();

  for (const p of population) {
    const wb = emptyBucket();
    byWorker.set(p.workerId, wb);
    for (const dk of calendar.businessDates) {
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
  splitUnmarkedBusinessDates,
  deriveEffectiveStatus,
  resolveExpectedPopulation,
  buildEffectiveStatusResolver,
  getEffectiveAttendance
};
