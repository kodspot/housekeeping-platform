'use strict';

const PDFDocument = require('pdfkit');
const { prisma } = require('../lib/prisma');
const { heavyGate } = require('../lib/heavy-gate');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { getOrgReportSignatories, drawReportSignatories } = require('../lib/report-signatories');
// Single authority for effective attendance — see services/attendance-calendar.js
const { getEffectiveAttendance } = require('../services/attendance-calendar');
const { vacantRounds, recordedDays, VACANT_TYPES } = require('../services/room-vacancy');
const { orgRoundTimes, roundState } = require('../services/round-times');

// ── Date / IST helpers (UTC server, India users) ──
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istNow() { return new Date(Date.now() + IST_OFFSET_MS); }
function istToday() { return istNow().toISOString().split('T')[0]; }
function istDayStart(dateStr) { return new Date(dateStr + 'T00:00:00+05:30'); }
function istDayEnd(dateStr) { return new Date(dateStr + 'T23:59:59.999+05:30'); }
function isoDateKey(d) { return new Date(d.getTime() + IST_OFFSET_MS).toISOString().split('T')[0]; }

function isValidDateStr(s) {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function fmtDateIN(s) {
  return new Date(s + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// Ensure the NABH feature is enabled for the requesting org.
async function ensureNabhEnabled(orgId, reply) {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { nabhEnabled: true } });
  if (!org) { reply.code(404).send({ error: 'Organization not found' }); return null; }
  if (!org.nabhEnabled) { reply.code(403).send({ error: 'NABH Compliance Reports are not enabled for this organization.' }); return null; }
  return org;
}

// ── Core compliance computation (shared by preview + PDF) ──
async function computeComplianceReport(orgId, fromStr, toStr) {
  const fromDate = istDayStart(fromStr);
  const toDate = istDayEnd(toStr);

  // Iterate calendar dates in IST
  const allDates = [];
  { let cur = fromStr; while (cur <= toStr) { allDates.push(cur); const nd = new Date(istDayStart(cur).getTime() + 86400000 + IST_OFFSET_MS); cur = nd.toISOString().split('T')[0]; } }
  const daysInPeriod = allDates.length;

  // Attendance is no longer fetched here — it comes from the shared
  // getEffectiveAttendance() below, which applies the platform-wide
  // unmarked→absent interpretation.
  const [org, locations, cleaningRecords, tickets, workersAgg, supervisorsAgg, shiftConfigRows, cleaningStaff, recorded] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, name: true, slug: true, type: true, address: true, phone: true, email: true, logoUrl: true }
    }),
    prisma.location.findMany({
      where: { orgId, isActive: true },
      select: {
        id: true, name: true, type: true, parentId: true, createdAt: true,
        parent: { select: { id: true, name: true, type: true } },
        cleaningSchedules: { where: { isActive: true }, select: { shifts: true, frequency: true } }
      }
    }),
    // Up to 400 days of records: only the columns read below. A record's room (type, floor)
    // comes from `locations` above, by locationId (M25).
    prisma.cleaningRecord.findMany({
      where: { orgId, cleanedAt: { gte: fromDate, lte: toDate } },
      select: {
        locationId: true, shift: true, cleanedAt: true, status: true, isLate: true, extraReason: true,
        _count: { select: { images: true } }
      }
    }),
    prisma.ticket.findMany({
      where: { orgId, createdAt: { gte: fromDate, lte: toDate } },
      select: { id: true, status: true, priority: true, createdAt: true, resolvedAt: true, source: true }
    }),
    prisma.worker.count({ where: { orgId, isActive: true } }),
    prisma.user.count({ where: { orgId, role: 'SUPERVISOR', isActive: true } }),
    prisma.shiftConfig.findMany({ where: { orgId }, select: { shift: true, startHour: true, startMin: true, endHour: true, endMin: true } }),
    prisma.worker.count({ where: { orgId, isActive: true, type: { not: 'SUPERVISOR' } } }), // workersAgg also counts the supervisors' attendance entries
    recordedDays(orgId)
  ]);

  // Only count cleanable leaf locations (exclude BUILDING/FLOOR) for compliance math
  const cleanableTypes = new Set();
  const allTypes = new Set(locations.map(l => l.type));
  for (const t of allTypes) { if (t !== 'BUILDING' && t !== 'FLOOR') cleanableTypes.add(t); }
  const cleanableLocations = locations.filter(l => cleanableTypes.has(l.type));

  // Schedule adherence: required vs done per location per shift across all days in period.
  // For WEEKLY schedules, count once per 7-day window; for DAILY/MORE_OFTEN, once per day.
  // Result: completion percentage that reflects schedule (handles orgs using any subset of shifts).
  let totalRequired = 0;
  let totalDone = 0;
  // Rooms in use (owner decision 2026-12-31, in place of 2026-12-23): the report's result is "rounds
  // done of the rounds of rooms and areas in use", counted on the days the hospital records its empty
  // rooms. On other days nobody knows which rooms were empty, so patient rooms get no percentage: only
  // what is known is given (inUse.recorded false). complianceRate stays "of all scheduled rounds".
  const vac = await vacantRounds(orgId, fromDate, toDate);
  let totalVacant = 0;
  // Rounds not started yet (today's later rounds, future days) are not required (bug R2).
  const nabhTimes = await orgRoundTimes(prisma, orgId);
  const nabhNow = new Date();
  const hasStarted = (shift, dateKey) => roundState(nabhTimes, shift, dateKey, nabhNow) !== 'upcoming';
  const recordsByLocDayShift = new Map(); // "locId|YYYY-MM-DD|SHIFT" → 1
  for (const r of cleaningRecords) {
    const dk = isoDateKey(r.cleanedAt);
    if (!r.extraReason) recordsByLocDayShift.set(r.locationId + '|' + dk + '|' + r.shift, 1); // an extra cleaning (extraReason set) never counts as the round's cleaning
  }

  // Per-shift breakdown (only counts shifts that are actually scheduled — empty shifts hidden)
  const shiftStats = {}; // shift → { required, done }
  // Per-location-type breakdown (positive: ROOM, CORRIDOR, WASHROOM, NURSE_STATION, etc.)
  const typeStats = {}; // type → { required, done }
  // Per-floor breakdown (parent name)
  const floorStats = new Map(); // parentName → { name, required, done, locCount }
  const scheduledRounds = new Set(); // "locId|SHIFT"
  const recordedDates = allDates.filter(d => d <= istToday() && recorded.some(p => d >= p.from && (!p.to || d <= p.to)));
  const isRecorded = recordedDates.length > 0;
  const useDates = isRecorded ? recordedDates : allDates;
  const useStat = () => ({ required: 0, done: 0, vacant: 0, unknown: false });
  const inUse = useStat();
  let areasDone = 0; // rounds done in places that cannot be marked empty
  const cleanedDays = { required: 0, done: 0 }; // rooms with 2+ rounds a day, on their days with a cleaning (not recorded periods)
  // A place misses nothing before it was in the app: counted from the day after it was added, or from its first cleaning.
  const firstCleaned = new Map();
  for (const r of cleaningRecords) {
    const dk = isoDateKey(r.cleanedAt);
    if (!firstCleaned.has(r.locationId) || dk < firstCleaned.get(r.locationId)) firstCleaned.set(r.locationId, dk);
  }
  const cleanedPlaces = new Set(cleaningRecords.map(r => r.locationId));
  const neverCleaned = []; // places that existed all the period, are scheduled and have no record in it (not those empty all of it)
  let weeklyPlaces = false;

  for (const loc of cleanableLocations) {
    const sch = loc.cleaningSchedules[0];
    if (!sch || !sch.shifts || !sch.shifts.length) continue;
    const isWeekly = sch.frequency === 'WEEKLY';
    if (isWeekly) weeklyPlaces = true;

    // Number of "expected occurrences" in this period for this location
    const occurrences = isWeekly ? Math.max(1, Math.ceil(daysInPeriod / 7)) : daysInPeriod;
    const reqPerShift = occurrences;

    const floorKey = loc.parent ? loc.parent.name : '—';
    let floor = floorStats.get(floorKey);
    if (!floor) { floor = { name: floorKey, required: 0, done: 0, locCount: 0, inUse: useStat() }; floorStats.set(floorKey, floor); }
    floor.locCount++;

    if (!typeStats[loc.type]) typeStats[loc.type] = { required: 0, done: 0, inUse: useStat() };
    const countedBefore = totalRequired - totalVacant;

    for (const shift of sch.shifts) {
      scheduledRounds.add(loc.id + '|' + shift);
      if (!shiftStats[shift]) shiftStats[shift] = { required: 0, done: 0, inUse: useStat() };
      // Daily rooms: one round for each day on which this round has started (or was cleaned).
      const startedDays = isWeekly ? null : allDates.filter(d => hasStarted(shift, d) || recordsByLocDayShift.has(loc.id + '|' + d + '|' + shift));
      const reqThisShift = isWeekly ? reqPerShift : startedDays.length;
      shiftStats[shift].required += reqThisShift;
      typeStats[loc.type].required += reqThisShift;
      floor.required += reqThisShift;
      totalRequired += reqThisShift;

      // Count done occurrences
      if (isWeekly) {
        // For WEEKLY: count up to 1 per 7-day window
        const weeksDone = new Set();
        let dayIdx = 0;
        for (const dateKey of allDates) {
          if (recordsByLocDayShift.has(loc.id + '|' + dateKey + '|' + shift)) {
            weeksDone.add(Math.floor(dayIdx / 7));
          }
          dayIdx++;
        }
        const done = Math.min(weeksDone.size, occurrences);
        shiftStats[shift].done += done;
        typeStats[loc.type].done += done;
        floor.done += done;
        totalDone += done;
      } else {
        // For DAILY (or any non-WEEKLY): count one done per day with a record for this shift
        let done = 0;
        for (const dateKey of startedDays) {
          if (recordsByLocDayShift.has(loc.id + '|' + dateKey + '|' + shift)) done++;
          else if (vac.isVacant(loc.id, dateKey, shift)) totalVacant++;
        }
        shiftStats[shift].done += done;
        typeStats[loc.type].done += done;
        floor.done += done;
        totalDone += done;
      }
    }
    // The same rounds for the rooms and areas in use.
    const unknown = !isRecorded && VACANT_TYPES.includes(loc.type); // a patient room: nobody knows when it was empty
    const existsFrom = [isoDateKey(new Date(loc.createdAt.getTime() + 86400000)), firstCleaned.get(loc.id)].filter(Boolean).sort()[0];
    const placeDates = useDates.filter(d => d >= existsFrom);
    const doneOn = (shift, d) => recordsByLocDayShift.has(loc.id + '|' + d + '|' + shift);
    for (const shift of sch.shifts) {
      const groups = [inUse, shiftStats[shift].inUse, typeStats[loc.type].inUse, floor.inUse];
      let required, done, vacant = 0;
      if (isWeekly) {
        required = Math.ceil(placeDates.length / 7);
        done = new Set(placeDates.map((d, i) => (doneOn(shift, d) ? Math.floor(i / 7) : -1)).filter(w => w >= 0)).size;
      } else {
        const days = placeDates.filter(d => hasStarted(shift, d) || doneOn(shift, d));
        done = days.filter(d => doneOn(shift, d)).length;
        vacant = days.filter(d => !doneOn(shift, d) && vac.isVacant(loc.id, d, shift)).length;
        required = days.length - vacant;
      }
      for (const g of groups) {
        g.done += done;
        if (unknown) { g.unknown = true; continue; }
        g.required += required; g.vacant += vacant;
      }
      if (!unknown) areasDone += done;
    }
    if (unknown && !isWeekly && sch.shifts.length > 1) {
      for (const d of allDates) {
        if (!sch.shifts.some(shift => doneOn(shift, d))) continue;
        cleanedDays.required += sch.shifts.filter(shift => hasStarted(shift, d) || doneOn(shift, d)).length;
        cleanedDays.done += sch.shifts.filter(shift => doneOn(shift, d)).length;
      }
    }
    if (!cleanedPlaces.has(loc.id) && loc.createdAt <= fromDate && totalRequired - totalVacant > countedBefore) neverCleaned.push(loc.name);
  }

  const percent = (done, required) => (required > 0 ? Math.round((done / required) * 1000) / 10 : null);
  // A group with patient rooms whose empty days are not known has its rounds done, and no percentage.
  const useOut = g => ({ required: g.unknown ? null : g.required, done: g.done, vacant: g.vacant, rate: g.unknown ? null : percent(g.done, g.required) });
  const complianceRate = totalRequired > 0 ? Math.round((totalDone / totalRequired) * 1000) / 10 : null;

  // Cleaning records summary
  const totalRecords = cleaningRecords.length;
  // Every record is one of three: a scheduled round done, the same round cleaned again (an extra cleaning
  // too), or a cleaning outside today's schedule (a round or a place that is not in it).
  const onScheduleRecords = cleaningRecords.filter(r => scheduledRounds.has(r.locationId + '|' + r.shift)).length;
  const repeatRecords = onScheduleRecords - totalDone;
  const otherRecords = totalRecords - onScheduleRecords;
  const recordsWithPhotos = cleaningRecords.filter(r => (r._count?.images || 0) > 0).length;
  const documentationRate = totalRecords > 0 ? Math.round((recordsWithPhotos / totalRecords) * 1000) / 10 : null;
  const onTimeRecords = cleaningRecords.filter(r => !r.isLate).length;
  const onTimeRate = totalRecords > 0 ? Math.round((onTimeRecords / totalRecords) * 1000) / 10 : null;
  const flaggedRecords = cleaningRecords.filter(r => r.status === 'FLAGGED').length;

  // Supervisor verification — by construction every CleaningRecord has supervisorId (Restrict),
  // so verification rate is 100% as long as records exist. Show it explicitly for NABH.
  const verificationRate = totalRecords > 0 ? 100 : null;

  // Ticket summary
  const totalTickets = tickets.length;
  // Resolved now: a complaint the patient rejected is open again and is not counted (bug T6).
  const isResolved = t => t.status === 'RESOLVED' || t.status === 'CLOSED';
  const resolvedTickets = tickets.filter(isResolved).length;
  const openTickets = tickets.filter(t => t.status === 'OPEN' || t.status === 'IN_PROGRESS').length;
  const ticketResolutionRate = totalTickets > 0 ? Math.round((resolvedTickets / totalTickets) * 1000) / 10 : null;

  // Mean time to resolve (hours)
  let mttrHours = null;
  const resolvedWithTimes = tickets.filter(t => isResolved(t) && t.resolvedAt && t.createdAt);
  if (resolvedWithTimes.length) {
    const totalMs = resolvedWithTimes.reduce((s, t) => s + (new Date(t.resolvedAt).getTime() - new Date(t.createdAt).getTime()), 0);
    mttrHours = Math.round((totalMs / resolvedWithTimes.length) / 36000) / 100; // hours, 2-decimal
  }

  // Attendance: average per-day present rate across the period.
  //
  // Uses the shared effective-attendance interpretation, so a business day that
  // ended with staff unmarked now counts those worker-days as ABSENT instead of
  // omitting them from the denominator (R1-R4). Previously the denominator was
  // "rows that happened to exist that day", which inflated the reported rate on
  // days with sparse marking. Business days only — weekly offs and holidays are
  // never counted.
  //
  // Finished days only (today counted just the people marked so far). A day without a mark counts as
  // absent only for somebody whose attendance was marked on 3 or more of the 7 days before it: a worker sent
  // elsewhere, a student between internships or an account nobody uses is not a person absent every
  // day (owner, 31 Dec 2026). Marks always count. How many were left out is said in the report. This
  // is for this report only: the attendance report and paid days count every day as before.
  const eff = await getEffectiveAttendance(orgId, fromStr, toStr);
  const dayBefore = (dk, n) => new Date(Date.parse(dk + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
  const marked = new Set((await prisma.attendance.findMany({
    where: { orgId, date: { gte: new Date(dayBefore(fromStr, 7) + 'T00:00:00Z'), lte: new Date(toStr + 'T00:00:00Z') } },
    select: { workerId: true, date: true }
  })).map(a => a.workerId + '|' + a.date.toISOString().slice(0, 10)));
  const markedRegularly = (workerId, dk) => [1, 2, 3, 4, 5, 6, 7].filter(n => marked.has(workerId + '|' + dayBefore(dk, n))).length >= 3;
  const byDay = new Map(); // date → { came, expected }
  const leftOut = new Set();
  for (const p of eff.population) {
    for (const dk of eff.calendar.forWorker(p.workerId).businessDates) {
      const status = dk < eff.todayStr ? eff.resolve(p.workerId, dk).status : null;
      if (!status) continue;
      if (status === 'ABSENT' && !marked.has(p.workerId + '|' + dk) && !markedRegularly(p.workerId, dk)) { leftOut.add(p.workerId); continue; }
      const d = byDay.get(dk) || { came: 0, expected: 0 };
      d.expected++;
      d.came += status === 'PRESENT' ? 1 : status === 'HALF_DAY' ? 0.5 : 0;
      byDay.set(dk, d);
    }
  }
  const attendanceRate = byDay.size > 0
    ? Math.round(([...byDay.values()].reduce((sum, d) => sum + (d.came / d.expected) * 100, 0) / byDay.size) * 10) / 10 : null;

  // Sort floors deterministically (most rooms first, then alphabetical)
  const floors = [...floorStats.values()].map(f => ({
    ...f,
    inUse: useOut(f.inUse),
    rate: f.required > 0 ? Math.round((f.done / f.required) * 1000) / 10 : null
  })).sort((a, b) => (b.locCount - a.locCount) || a.name.localeCompare(b.name));

  // Prepare shift list (only shifts actually used by this org's schedules — handles orgs with only MORNING etc.)
  const shifts = Object.keys(shiftStats).map(s => ({
    shift: s,
    required: shiftStats[s].required,
    done: shiftStats[s].done,
    inUse: useOut(shiftStats[s].inUse),
    rate: shiftStats[s].required > 0 ? Math.round((shiftStats[s].done / shiftStats[s].required) * 1000) / 10 : null
  })).sort((a, b) => {
    const order = { MORNING: 1, AFTERNOON: 2, EVENING: 3, NIGHT: 4, GENERAL: 5 };
    return (order[a.shift] || 99) - (order[b.shift] || 99);
  });

  // Per-type breakdown sorted by required desc
  const types = Object.keys(typeStats).map(t => ({
    type: t,
    required: typeStats[t].required,
    done: typeStats[t].done,
    inUse: useOut(typeStats[t].inUse),
    rate: typeStats[t].required > 0 ? Math.round((typeStats[t].done / typeStats[t].required) * 1000) / 10 : null
  })).sort((a, b) => (b.required - a.required) || a.type.localeCompare(b.type)); // equal entries by name (bug R12)

  const today = istToday();
  const includesToday = fromStr <= today && today <= toStr;
  const longEnough = daysInPeriod >= 7; // over a shorter period "never cleaned" says little
  const dates = (a, b) => (a === b ? fmtDateIN(a) : fmtDateIN(a) + ' to ' + fmtDateIN(b));

  return {
    org,
    period: { from: fromStr, to: toStr, days: daysInPeriod, ...(includesToday ? { includesToday } : {}) },
    summary: {
      totalLocations: cleanableLocations.length,
      scheduledLocations: cleanableLocations.filter(l => l.cleaningSchedules[0]?.shifts?.length).length,
      complianceRate,
      totalRequired,
      totalDone,
      inUse: {
        recorded: isRecorded,
        ...(isRecorded ? { from: recordedDates[0], to: recordedDates[recordedDates.length - 1], days: recordedDates.length } : {}),
        ...useOut(inUse),
        // Not recorded: the percentage of the places that cannot be marked empty (corridors, washrooms, ...).
        ...(isRecorded ? {} : { areas: { required: inUse.required, done: areasDone, rate: percent(areasDone, inUse.required) } }),
        ...(isRecorded || !cleanedDays.required ? {} : { cleanedDays: { ...cleanedDays, rate: percent(cleanedDays.done, cleanedDays.required) } })
      },
      ...(vac.any ? {
        vacantRounds: totalVacant,
        rateExcludingVacant: totalRequired - totalVacant > 0 ? Math.round((totalDone / (totalRequired - totalVacant)) * 1000) / 10 : null
      } : {}),
      totalRecords,
      repeatRecords,
      otherRecords,
      ...(longEnough && neverCleaned.length ? { neverCleaned: { count: neverCleaned.length, names: neverCleaned.sort().slice(0, 20) } } : {}),
      recordsWithPhotos,
      documentationRate,
      onTimeRate,
      flaggedRecords,
      verificationRate,
      totalTickets,
      resolvedTickets,
      openTickets,
      ticketResolutionRate,
      mttrHours,
      activeWorkers: workersAgg,
      cleaningStaff,
      activeSupervisors: supervisorsAgg,
      attendanceRate,
      leftOutPeople: leftOut.size
    },
    // How the figures are counted, in the same words on the screen and in the PDF.
    howToRead: [
      !inUse.unknown
        ? 'Result: rounds done out of the rounds of the rooms and areas in use.' +
          (isRecorded ? ' Rounds of rooms recorded as empty (each with a photo) are left out.' : '') +
          (isRecorded && recordedDates.length < daysInPeriod ? ` It covers ${recordedDates.length} ${recordedDates.length === 1 ? 'day' : 'days'}, ${dates(recordedDates[0], recordedDates[recordedDates.length - 1])}; on the other days of the period empty rooms were not recorded.` : '')
        : 'Empty rooms were not recorded in this period, so the app cannot tell an empty room from a missed one and gives no percentage for patient rooms. Areas that cannot be marked empty (corridors, washrooms, nurse stations) have a percentage, of all their scheduled rounds.' +
          (cleanedDays.required ? ' "On days with a cleaning" looks at rooms with two or more rounds a day: of a room\'s rounds on the days it was cleaned at least once, how many were done. A day without any cleaning is not in it, so the real result can be lower.' : ''),
      'All figures use the cleaning schedule of each place as it is today, and count only rounds that have started.',
      `If every room had been in use on every day of the period, ${totalRequired.toLocaleString('en-IN')} rounds would have been scheduled.` +
        (weeklyPlaces ? ' A place cleaned once a week counts once for every 7 days of the period, a part of a week included.' : ''),
      `The ${totalRecords} cleaning records are: ${totalDone} rounds done, ${repeatRecords} further cleanings of a round already done, and ${otherRecords} outside today's schedule (a round or a place that is not in it). Only the first group raises the result.`,
      ...(includesToday ? ['The period includes today, which is not over: rounds still running today count as not done yet.'] : []),
      'On time: of the cleanings recorded, those not made after their round had ended (a General round and an extra cleaning are never late). Rounds never cleaned are not in this figure.',
      'Attendance: finished working days only. Somebody who was not marked on a day counts as absent only if their attendance was marked on 3 or more of the 7 days before it.' +
        (leftOut.size ? ` ${leftOut.size} ${leftOut.size === 1 ? 'person without regular attendance marks is' : 'people without regular attendance marks are'} left out on the days without a mark.` : ''),
      'Complaints: those received in this period.'
    ],
    shifts,
    types,
    floors,
    shiftConfigRows
  };
}

async function nabhRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // Status — lets the frontend conditionally show the NABH nav item
  fastify.get('/nabh/status', async (request) => {
    const orgId = request.user.orgId;
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { nabhEnabled: true } });
    return { enabled: !!(org && org.nabhEnabled) };
  });

  // JSON preview — used by the admin UI to show numbers before generating PDF
  fastify.get('/nabh/preview', heavyGate.longPeriodOptions, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!(await ensureNabhEnabled(orgId, reply))) return;
    const { from, to } = request.query;
    if (!isValidDateStr(from) || !isValidDateStr(to)) return reply.code(400).send({ error: 'Valid from and to dates required (YYYY-MM-DD)' });
    if (from > to) return reply.code(400).send({ error: 'From date must be before or equal to To date' });
    const days = Math.round((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000) + 1;
    if (days > 400) return reply.code(400).send({ error: 'Date range cannot exceed 400 days' });
    const data = await computeComplianceReport(orgId, from, to);
    return data;
  });

  // PDF download
  fastify.get('/nabh/report/pdf', heavyGate.routeOptions, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!(await ensureNabhEnabled(orgId, reply))) return;
    const { from, to } = request.query;
    if (!isValidDateStr(from) || !isValidDateStr(to)) return reply.code(400).send({ error: 'Valid from and to dates required (YYYY-MM-DD)' });
    if (from > to) return reply.code(400).send({ error: 'From date must be before or equal to To date' });
    const days = Math.round((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000) + 1;
    if (days > 400) return reply.code(400).send({ error: 'Date range cannot exceed 400 days' });
    audit({ ...auditCtx(request), action: 'nabh_report_pdf_exported', newValue: { from, to } });

    const data = await computeComplianceReport(orgId, from, to);
    const reportSignatories = await getOrgReportSignatories(prisma, orgId);
    let buffer;
    try {
      buffer = await renderNabhPdf(data, reportSignatories);
    } catch (err) {
      request.log && request.log.error({ err }, 'NABH PDF render failed');
      return reply.code(500).send({ error: 'Failed to render NABH PDF report' });
    }

    const filename = 'NABH-Compliance-' + (data.org?.slug || 'org') + '-' + from + '-to-' + to + '.pdf';
    return reply
      .type('application/pdf')
      .header('Content-Disposition', 'attachment; filename="' + filename + '"')
      .header('Cache-Control', 'no-store')
      .send(buffer);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  PDF rendering — positive, professional layout for NABH presentation
// ─────────────────────────────────────────────────────────────────────────────
function renderNabhPdf(data, reportSignatories) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 50, left: 40, right: 40 }, bufferPages: true });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {

    const pageW = doc.page.width - 80;
    const orgName = data.org?.name || 'Organization';
    const s = data.summary;

    // Colors — calm, accreditation-friendly palette
    const C = {
      primary: '#0d9488',  // teal — same as app brand
      accent:  '#166534',  // green — positive
      ink:     '#0f172a',
      sub:     '#475569',
      mute:    '#94a3b8',
      bg:      '#f0fdf4',
      bgAlt:   '#f8fafc',
      border:  '#d1fae5',
      borderAlt:'#e2e8f0',
      warn:    '#b45309'
    };

    function band(color) { doc.rect(0, doc.y - 4, doc.page.width, 1).fill(color); }

    function sectionTitle(text) {
      if (doc.y > doc.page.height - 90) {
        doc.addPage();
        doc.rect(0, 0, doc.page.width, 4).fill(C.primary);
        doc.y = 30;
      }
      doc.moveDown(0.6);
      doc.fontSize(11).font('Helvetica-Bold').fillColor(C.primary).text(text, 40, doc.y, { width: pageW });
      doc.moveTo(40, doc.y + 2).lineTo(40 + pageW, doc.y + 2).strokeColor(C.border).lineWidth(0.8).stroke();
      doc.moveDown(0.4);
    }

    // ── COVER ──────────────────────────────────────────────────────────────
    // Top accent band
    doc.rect(0, 0, doc.page.width, 6).fill(C.primary);

    doc.y = 70;
    doc.fontSize(22).font('Helvetica-Bold').fillColor(C.ink).text('NABH Compliance Report', { align: 'center' });
    doc.moveDown(0.2);
    doc.fontSize(11).font('Helvetica').fillColor(C.sub).text('Housekeeping & Environmental Cleaning', { align: 'center' });
    doc.moveDown(1.5);

    // Org card
    const cardY = doc.y;
    doc.roundedRect(60, cardY, doc.page.width - 120, 130, 8).fillAndStroke(C.bg, C.border);
    doc.fontSize(8).font('Helvetica').fillColor(C.sub).text('PREPARED FOR', 60, cardY + 14, { width: doc.page.width - 120, align: 'center' });
    doc.moveDown(0.2);
    doc.fontSize(18).font('Helvetica-Bold').fillColor(C.ink).text(orgName, 60, cardY + 30, { width: doc.page.width - 120, align: 'center' });
    if (data.org?.address) {
      doc.fontSize(9).font('Helvetica').fillColor(C.sub).text(data.org.address, 60, cardY + 56, { width: doc.page.width - 120, align: 'center' });
    }
    // Period
    const periodTxt = fmtDateIN(data.period.from) + '  to  ' + fmtDateIN(data.period.to) + '   (' + data.period.days + ' day' + (data.period.days !== 1 ? 's' : '') + ')';
    doc.fontSize(8).font('Helvetica').fillColor(C.sub).text('REPORTING PERIOD', 60, cardY + 78, { width: doc.page.width - 120, align: 'center' });
    doc.fontSize(13).font('Helvetica-Bold').fillColor(C.accent).text(periodTxt, 60, cardY + 92, { width: doc.page.width - 120, align: 'center' });

    doc.y = cardY + 150;

    // Headline metric — Compliance Score
    const use = s.inUse;
    const score = use.rate;
    const count = (n) => Number(n || 0).toLocaleString('en-IN');
    const known = use.required != null; // false: patient rooms, and nobody recorded which were empty
    const scoreTitle = known ? 'ROUNDS DONE IN ROOMS AND AREAS IN USE' : 'CLEANING ROUNDS DONE';
    const scoreText = known ? (score == null ? '—' : score + '%') : count(use.done);
    const scoreLabel = !known ? 'No percentage: empty rooms were not recorded in this period' :
                       score == null ? 'No rounds in use in this period' :
                       score >= 90 ? 'Excellent: 90% or more of the rounds in use done' :
                       score >= 75 ? 'Good: 75% or more of the rounds in use done' :
                       score >= 60 ? 'On track — continuous improvement underway' :
                                     'Continuous improvement initiative in progress';
    const scoreNote = !known ? '' : count(use.done) + ' of ' + count(use.required) + ' rounds' + (use.recorded ? '; ' + count(use.vacant) + ' in rooms recorded empty left out' : '') +
      (use.recorded && use.days < data.period.days ? '; ' + use.days + ' days, ' + fmtDateIN(use.from) + ' to ' + fmtDateIN(use.to) : '');
    // Positive framing: always use teal/green tones — never red/orange on the score itself.
    const scoreColor = score == null ? C.mute : score >= 75 ? C.accent : C.primary;

    const hY = doc.y;
    doc.roundedRect(80, hY, doc.page.width - 160, 110, 10).fillAndStroke('#ffffff', C.border);
    doc.fontSize(8).font('Helvetica').fillColor(C.sub).text(scoreTitle, 80, hY + 14, { width: doc.page.width - 160, align: 'center' });
    doc.fontSize(46).font('Helvetica-Bold').fillColor(scoreColor).text(scoreText, 80, hY + 30, { width: doc.page.width - 160, align: 'center' });
    doc.fontSize(10).font('Helvetica').fillColor(C.sub).text(scoreLabel, 80, hY + 84, { width: doc.page.width - 160, align: 'center' });
    if (scoreNote) doc.fontSize(8).fillColor(C.sub).text(scoreNote, 80, hY + 97, { width: doc.page.width - 160, align: 'center' });
    doc.y = hY + 130;

    // Highlight chips (positive framing)
    const chips = [
      ...(known ? [['Rounds in Use', count(use.required)], ['Rounds Done', count(use.done)]]
        : [['Rounds Done', count(use.done)], ['Corridors, washrooms ...', use.areas.rate == null ? '—' : use.areas.rate + '%']]),
      ['Cleaning Records', String(s.totalRecords || 0)],
      ['Photo Evidence', s.documentationRate == null ? '—' : s.documentationRate + '%']
    ];
    const chipW = (doc.page.width - 80) / chips.length;
    const chipY = doc.y + 6;
    for (let i = 0; i < chips.length; i++) {
      const x = 40 + i * chipW + 4;
      const w = chipW - 8;
      doc.roundedRect(x, chipY, w, 50, 6).fillAndStroke(C.bgAlt, C.borderAlt);
      doc.fontSize(15).font('Helvetica-Bold').fillColor(C.ink).text(chips[i][1], x, chipY + 9, { width: w, align: 'center' });
      doc.fontSize(7.5).font('Helvetica').fillColor(C.sub).text(chips[i][0].toUpperCase(), x, chipY + 32, { width: w, align: 'center' });
    }
    doc.y = chipY + 70;

    // Cover footer — must disable bottom margin so absolute-positioned text near
    // the page edge does NOT trigger PDFKit's auto-pagination.
    const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
    const coverBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.fontSize(8).font('Helvetica').fillColor(C.mute)
      .text('Generated on ' + now, 40, doc.page.height - 60, { width: pageW, align: 'center', lineBreak: false });
    doc.fontSize(7).fillColor(C.mute)
      .text('All cleaning records summarised here were entered by a signed-in supervisor and timestamped by the Kodspot platform.',
        40, doc.page.height - 42, { width: pageW, align: 'center', lineBreak: false });
    doc.page.margins.bottom = coverBottom;

    // ── PAGE 2: EXECUTIVE SUMMARY ─────────────────────────────────────────
    doc.addPage();
    doc.rect(0, 0, doc.page.width, 4).fill(C.primary);
    doc.y = 30;
    doc.fontSize(14).font('Helvetica-Bold').fillColor(C.ink).text('Executive Summary', { align: 'left' });
    doc.moveDown(0.2);
    doc.fontSize(9).font('Helvetica').fillColor(C.sub).text(
      'This report consolidates housekeeping evidence for NABH review across cleaning compliance, ' +
      'documentation, supervisor records, complaint resolution, and staffing. All figures are derived ' +
      'directly from the operational system records.', { align: 'left' });

    sectionTitle('Headline Indicators');
    const headline = [
      use.required != null ? ['Rooms and Areas in Use', use.rate == null ? '—' : use.rate + '%', C.accent]
        : ['Corridors, Washrooms, Other Areas', use.areas.rate == null ? '—' : use.areas.rate + '%', C.accent],
      ['Documentation Coverage', s.documentationRate == null ? '—' : s.documentationRate + '%', C.primary],
      ['Recorded by a Supervisor', s.verificationRate == null ? '—' : s.verificationRate + '%', C.accent],
      ['On-Time Cleaning', s.onTimeRate == null ? '—' : s.onTimeRate + '%', C.primary],
      ['Complaint Resolution', s.ticketResolutionRate == null ? '—' : s.ticketResolutionRate + '%', C.primary],
      ['Avg Attendance', s.attendanceRate == null ? '—' : s.attendanceRate + '%', C.accent]
    ];
    drawMetricGrid(doc, headline, 40, doc.y, pageW, C);

    sectionTitle('Operations at a Glance');
    const ops = [
      ['Cleanable Locations', String(s.totalLocations || 0)],
      ['Locations with Schedule', String(s.scheduledLocations || 0)],
      ['Cleaning Staff', String(s.cleaningStaff || 0)],
      ['Active Supervisors', String(s.activeSupervisors || 0)],
      ['Cleaning Records', String(s.totalRecords || 0)],
      ['Records with Photos', String(s.recordsWithPhotos || 0)],
      ['Complaints Received', String(s.totalTickets || 0)],
      ['Complaints Resolved', String(s.resolvedTickets || 0)]
    ];
    if (use.recorded) ops.push(['Rounds in Empty Rooms', count(use.vacant)]);
    if (use.cleanedDays) ops.push(['On Days With a Cleaning', use.cleanedDays.rate + '%']);
    drawKeyValueGrid(doc, ops, 40, doc.y, pageW, C, 4);

    const useCells = (g) => [g.inUse.required == null ? '—' : String(g.inUse.required), String(g.inUse.done), g.inUse.rate == null ? '—' : g.inUse.rate + '%'];
    // ── SHIFT BREAKDOWN ──────────────────────────────────────────────────
    sectionTitle('Result by Cleaning Round');
    if (!data.shifts.length) {
      drawNote(doc, 'No scheduled cleaning rounds in this period.', C);
    } else {
      const shiftLabels = { MORNING: 'Morning', AFTERNOON: 'Afternoon', EVENING: 'Evening', NIGHT: 'Night', GENERAL: 'General' };
      const rows = data.shifts.map(sh => [
        shiftLabels[sh.shift] || sh.shift,
        ...useCells(sh)
      ]);
      drawTable(doc, ['Round', 'Rounds in Use', 'Done', 'Result'], rows, [pageW * 0.4, pageW * 0.2, pageW * 0.2, pageW * 0.2], C, true);
    }

    // ── LOCATION TYPE BREAKDOWN ──────────────────────────────────────────
    sectionTitle('Result by Area Type');
    if (!data.types.length) {
      drawNote(doc, 'No area-type breakdown available.', C);
    } else {
      const typeLabel = (t) => t.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
      const rows = data.types.map(t => [
        typeLabel(t.type),
        ...useCells(t)
      ]);
      drawTable(doc, ['Area Type', 'Rounds in Use', 'Done', 'Result'], rows, [pageW * 0.4, pageW * 0.2, pageW * 0.2, pageW * 0.2], C, true);
    }

    // ── FLOOR-LEVEL ────────────────────────────────────────────────────
    sectionTitle('Result by Floor / Department');
    if (!data.floors.length) {
      drawNote(doc, 'No floor-level coverage data available for this period.', C);
    } else {
      const rows = data.floors.slice(0, 30).map(f => [
        f.name,
        String(f.locCount),
        ...useCells(f)
      ]);
      drawTable(doc, ['Floor / Department', 'Locations', 'Rounds in Use', 'Done', 'Result'],
        rows, [pageW * 0.36, pageW * 0.14, pageW * 0.16, pageW * 0.16, pageW * 0.18], C, true);
      if (data.floors.length > 30) {
        doc.moveDown(0.2);
        doc.fontSize(7.5).font('Helvetica-Oblique').fillColor(C.mute).text('Showing top 30 of ' + data.floors.length + ' floors/departments.', { align: 'center' });
      }
    }

    // ── DOCUMENTATION & VERIFICATION ──────────────────────────────────────
    sectionTitle('Documentation & Verification Evidence');
    const docRows = [
      ['Total Cleaning Records', String(s.totalRecords || 0)],
      ['Records with Photo Evidence', String(s.recordsWithPhotos || 0) + (s.documentationRate != null ? '  (' + s.documentationRate + '%)' : '')],
      ['Recorded by a Supervisor', String(s.totalRecords || 0) + (s.verificationRate != null ? '  (' + s.verificationRate + '%)' : '')],
      ['On-Time Submissions', String((s.totalRecords || 0) - 0) /* placeholder, computed below */]
    ];
    // Fix on-time count from rate
    const onTimeCount = s.onTimeRate != null && s.totalRecords ? Math.round((s.onTimeRate / 100) * s.totalRecords) : (s.totalRecords || 0);
    docRows[3][1] = String(onTimeCount) + (s.onTimeRate != null ? '  (' + s.onTimeRate + '%)' : '');
    drawKeyValueGrid(doc, docRows, 40, doc.y, pageW, C, 2);

    // Positive narrative
    doc.moveDown(0.4);
    doc.fontSize(8.5).font('Helvetica-Oblique').fillColor(C.sub).text(
      'Every cleaning record in this report was entered by a supervisor signed in to the app and ' +
      'time-stamped. Photo evidence is captured wherever available, supporting NABH audit traceability.',
      40, doc.y, { width: pageW, align: 'justify' });

    // ── COMPLAINT MANAGEMENT ──────────────────────────────────────────────
    sectionTitle('Complaint & Issue Management');
    const ticketRows = [
      ['Complaints Received', String(s.totalTickets || 0)],
      ['Complaints Resolved', String(s.resolvedTickets || 0) + (s.ticketResolutionRate != null ? '  (' + s.ticketResolutionRate + '%)' : '')],
      ['Still Open (of these)', String(s.openTickets || 0)],
      ['Avg. Resolution Time', s.mttrHours == null ? '—' : s.mttrHours + ' hours']
    ];
    drawKeyValueGrid(doc, ticketRows, 40, doc.y, pageW, C, 2);

    // ── STAFFING & ATTENDANCE ─────────────────────────────────────────────
    sectionTitle('Staffing & Attendance');
    const staffRows = [
      ['Cleaning Staff', String(s.cleaningStaff || 0)],
      ['Active Supervisors', String(s.activeSupervisors || 0)],
      ['Period Attendance Rate', s.attendanceRate == null ? '—' : s.attendanceRate + '%'],
      ['Flagged Records', String(s.flaggedRecords || 0)]
    ];
    drawKeyValueGrid(doc, staffRows, 40, doc.y, pageW, C, 2);

    // ── HOW TO READ ───────────────────────────────────────────────────────
    sectionTitle('How to Read These Figures');
    const notes = data.howToRead.slice();
    if (s.neverCleaned) notes.push('Scheduled places without one cleaning record in the period: ' + s.neverCleaned.count + (use.recorded ? ' (rooms recorded as empty all the time are not counted here).' : '. A patient room among them may have been empty all the time; this was not recorded.'));
    doc.fontSize(8.5).font('Helvetica').fillColor(C.sub);
    for (const line of notes) doc.text('•  ' + line, 40, doc.y, { width: pageW, paragraphGap: 2 });

    // ── ATTESTATION ───────────────────────────────────────────────────────
    sectionTitle('Attestation');
    doc.fontSize(8.5).font('Helvetica').fillColor(C.sub).text(
      'I confirm that the figures presented above are generated directly from the Kodspot operational system ' +
      'and accurately reflect the housekeeping activities recorded during the reporting period.',
      40, doc.y, { width: pageW, align: 'justify' });
    doc.moveDown(1.6);

    // Organization-configurable signatories (shared with dashboard/analytics/attendance reports).
    drawReportSignatories(doc, reportSignatories, {
      title: 'Authorized Signatories',
      reserveBottom: 20
    });

    // Footer on every page — capture the real page count BEFORE the loop and zero
    // the bottom margin per page so writing at page.height - 25 cannot trigger
    // PDFKit's auto-pagination (which was previously creating blank trailing pages).
    const range = doc.bufferedPageRange();
    const pageCount = range.count;
    for (let i = range.start; i < range.start + pageCount; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      doc.fontSize(7).font('Helvetica').fillColor(C.mute).text(
        orgName + '  |  NABH Compliance Report  |  ' + fmtDateIN(data.period.from) + ' – ' + fmtDateIN(data.period.to) + '  |  Page ' + (i - range.start + 1) + ' of ' + pageCount,
        40, doc.page.height - 25,
        { width: pageW, align: 'center', lineBreak: false }
      );
    }
    doc.flushPages();

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ── Reusable PDF helpers ────────────────────────────────────────────────────
function drawMetricGrid(doc, items, x, y, totalW, C) {
  const cols = 3;
  const rows = Math.ceil(items.length / cols);
  const cellW = totalW / cols;
  const cellH = 42;
  const needed = rows * cellH + 8;
  if (y + needed > doc.page.height - 50) {
    doc.addPage();
    doc.rect(0, 0, doc.page.width, 4).fill(C.primary);
    y = 30;
  }
  for (let i = 0; i < items.length; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const cx = x + c * cellW + 3;
    const cy = y + r * cellH + 3;
    const w = cellW - 6;
    const h = cellH - 6;
    doc.roundedRect(cx, cy, w, h, 5).fillAndStroke('#ffffff', C.borderAlt);
    doc.fontSize(7).font('Helvetica').fillColor(C.sub).text(items[i][0].toUpperCase(), cx + 8, cy + 6, { width: w - 16 });
    doc.fontSize(15).font('Helvetica-Bold').fillColor(items[i][2] || C.ink).text(items[i][1], cx + 8, cy + 17, { width: w - 16 });
  }
  doc.y = y + rows * cellH + 4;
}

function drawKeyValueGrid(doc, items, x, y, totalW, C, cols) {
  cols = cols || 2;
  const rows = Math.ceil(items.length / cols);
  const cellW = totalW / cols;
  const cellH = 28;
  const needed = rows * cellH + 8;
  if (y + needed > doc.page.height - 50) {
    doc.addPage();
    doc.rect(0, 0, doc.page.width, 4).fill(C.primary);
    y = 30;
  }
  for (let i = 0; i < items.length; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const cx = x + c * cellW;
    const cy = y + r * cellH;
    const w = cellW;
    doc.rect(cx, cy, w, cellH).fillAndStroke(r % 2 === 0 ? '#ffffff' : C.bgAlt, C.borderAlt);
    doc.fontSize(8).font('Helvetica').fillColor(C.sub).text(items[i][0], cx + 8, cy + 7, { width: w * 0.6 - 12 });
    doc.fontSize(9.5).font('Helvetica-Bold').fillColor(C.ink).text(items[i][1], cx + w * 0.6, cy + 7, { width: w * 0.4 - 8, align: 'right' });
  }
  doc.y = y + rows * cellH + 4;
}

function drawTable(doc, headers, rows, colWidths, C, zebra) {
  const startX = 40;
  let cy = doc.y;
  const headerH = 20;

  // Header
  doc.rect(startX, cy, colWidths.reduce((a, b) => a + b, 0), headerH).fill(C.primary);
  let cx = startX;
  doc.fontSize(8).font('Helvetica-Bold').fillColor('#ffffff');
  for (let i = 0; i < headers.length; i++) {
    doc.text(headers[i], cx + 6, cy + 6, { width: colWidths[i] - 12, align: i === 0 ? 'left' : 'center' });
    cx += colWidths[i];
  }
  cy += headerH;

  // Rows
  doc.font('Helvetica').fontSize(8.5);
  for (let r = 0; r < rows.length; r++) {
    // Page break check
    if (cy + 18 > doc.page.height - 60) {
      doc.addPage();
      doc.rect(0, 0, doc.page.width, 4).fill(C.primary);
      cy = 30;
      // Repeat header
      doc.rect(startX, cy, colWidths.reduce((a, b) => a + b, 0), headerH).fill(C.primary);
      cx = startX;
      doc.fontSize(8).font('Helvetica-Bold').fillColor('#ffffff');
      for (let i = 0; i < headers.length; i++) {
        doc.text(headers[i], cx + 6, cy + 6, { width: colWidths[i] - 12, align: i === 0 ? 'left' : 'center' });
        cx += colWidths[i];
      }
      cy += headerH;
      doc.font('Helvetica').fontSize(8.5);
    }
    const bg = zebra && r % 2 === 1 ? C.bgAlt : '#ffffff';
    doc.rect(startX, cy, colWidths.reduce((a, b) => a + b, 0), 18).fillAndStroke(bg, C.borderAlt);
    cx = startX;
    for (let i = 0; i < rows[r].length; i++) {
      const isLast = i === rows[r].length - 1;
      doc.fillColor(isLast ? C.accent : C.ink).font(isLast ? 'Helvetica-Bold' : 'Helvetica');
      doc.text(rows[r][i], cx + 6, cy + 5, { width: colWidths[i] - 12, align: i === 0 ? 'left' : 'center' });
      cx += colWidths[i];
    }
    cy += 18;
  }
  doc.y = cy + 4;
}

function drawNote(doc, text, C) {
  doc.fontSize(8.5).font('Helvetica-Oblique').fillColor(C.sub).text(text, 40, doc.y, { width: doc.page.width - 80, align: 'left' });
  doc.moveDown(0.4);
}

module.exports = nabhRoutes;
