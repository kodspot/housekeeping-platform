'use strict';

/*
 * Per-employee day-by-day attendance data — READ ONLY.
 *
 * Extracted verbatim from routes/employee360.js so that both consumers can
 * share one implementation:
 *   - GET /employee360/:id/days      + /employee360/:id/report.pdf  (observational)
 *   - GET /attendance/report/individual + its PDF                   (payroll-consistent)
 *
 * It NEVER writes and NEVER recomputes business logic:
 *   - Attendance hours/OT/late are read from persisted Attendance fields
 *     (computed at write time by services/attendance-calc.js).
 *   - Business days / weekly offs / holidays come from
 *     services/attendance-calendar.js, so the "unmarked → absent" rule is
 *     identical to the one the monthly attendance report applies.
 *
 * All queries are single-employee and date-bounded (default 90d, max 366d),
 * so live aggregation is cheap; no rollup/cache is required at this stage.
 */

const { prisma } = require('../lib/prisma');
const { safeErrorMessage } = require('../lib/redact');
const { calculateCalendar, toDateKey, flexOffDaysByWorker, offsByDay, summarisePeriod } = require('./attendance-calendar');
const { roomsDueNotDone } = require('./rounds-due');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function istDateStr(d) {
  return new Date((d ? d.getTime() : Date.now()) + IST_OFFSET_MS).toISOString().split('T')[0];
}
function isValidDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}
function dateOnly(dstr) {
  // Attendance/TimePunch.date is stored as @db.Date (UTC midnight)
  return new Date(dstr + 'T00:00:00Z');
}
function tsStart(dstr) { return new Date(dstr + 'T00:00:00+05:30'); }
function tsEnd(dstr) { return new Date(dstr + 'T23:59:59.999+05:30'); }

const STATUS_PRIO = { PRESENT: 4, HALF_DAY: 3, LEAVE: 2, ABSENT: 1 };
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Cleaning records feeding the per-day detail are capped for memory/latency.
// When the cap is reached the report MUST say so — silently truncating evidence
// in a document used for NABH review is not acceptable.
const CLEANING_RECORD_LIMIT = 500;
// Before this day the supervisor's page saved the hospital's default work shift on her own mark
// without anyone choosing it, so older days keep being judged by her usual one ("old days must not
// change"). shortcut: a fixed date; set it to the day of the production release that brings this in.
const rules = { dayShiftFrom: '2027-01-15' };

// A failed optional read keeps its fallback, as before, and the error is logged (bug R17).
// No request logger reaches this service: the console it is.
function logged(what, fallback) {
  return (err) => { console.error(`[employee-days] ${what} failed:`, safeErrorMessage(err)); return fallback(); }; // the redacted reason: a raw message can echo query values
}

function istDayKeyFromTs(ts) {
  return new Date(new Date(ts).getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
}
function dowOf(dstr) { return DOW[new Date(dstr + 'T00:00:00Z').getUTCDay()]; }
function dateKeyOf(v) { return toDateKey(v); }
function locationLabel(loc) {
  if (!loc) return null;
  return (loc.parent ? loc.parent.name + ' › ' : '') + loc.name;
}

// Duration/clock formatting shared by both PDF generators.
function formatWorkMins(m) { if (m == null) return '-'; const h = Math.floor(m / 60), mm = m % 60; return h + 'h' + (mm ? (' ' + mm + 'm') : ''); }
function formatClockIST(ts) { if (!ts) return '-'; const d = new Date(new Date(ts).getTime() + IST_OFFSET_MS); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); }

// Resolve a date window from query (default last 90 days IST, capped at 366).
function resolveRange(q) {
  const todayStr = istDateStr();
  const toStr = isValidDateStr(q.to) ? q.to : todayStr;
  let fromStr = isValidDateStr(q.from) ? q.from : null;
  if (!fromStr) {
    const d = new Date(dateOnly(toStr).getTime() - 89 * 86400000);
    fromStr = d.toISOString().split('T')[0];
  }
  if (dateOnly(fromStr) > dateOnly(toStr)) return { err: 'from date must be on or before to date' };
  if ((dateOnly(toStr) - dateOnly(fromStr)) / 86400000 > 366) return { err: 'Date range cannot exceed 366 days' };
  return { fromStr, toStr };
}

// Stitch supervisor User + linked Worker into a single employee context. Read-only.
async function resolveEmployee(orgId, id, type) {
  let user = null, worker = null;
  if (type === 'supervisor') {
    user = await prisma.user.findFirst({
      where: { id, orgId, role: 'SUPERVISOR' },
      select: {
        id: true, name: true, employeeId: true, department: true, designation: true, isActive: true, createdAt: true,
        linkedWorkerProfile: {
          select: {
            id: true, name: true, employeeId: true, department: true, designation: true, dateOfJoin: true, isActive: true,
            workShift: { select: { id: true, name: true } }
          }
        }
      }
    });
    if (!user) return null;
    worker = user.linkedWorkerProfile || null;
  } else {
    worker = await prisma.worker.findFirst({
      where: { id, orgId },
      select: {
        id: true, name: true, employeeId: true, department: true, designation: true, dateOfJoin: true, isActive: true,
        type: true,
        workShift: { select: { id: true, name: true } }
      }
    });
    if (!worker) return null;
  }
  const workerId = worker ? worker.id : null;
  const supervisorUserId = user ? user.id : null;
  // The Attendance module resolves everyone from Worker rows (its picker is fed
  // by /attendance/report/workers), so `type` alone would label a supervisor
  // "Worker". Worker.type carries the real role — use it for the display label.
  const isSupervisorRole = type === 'supervisor' || (worker && worker.type === 'SUPERVISOR');
  const employee = {
    id, type, isSupervisor: type === 'supervisor',
    roleLabel: isSupervisorRole ? 'Supervisor' : 'Worker',
    workerType: (worker && worker.type) || null,
    name: (user && user.name) || (worker && worker.name) || 'Employee',
    employeeId: (worker && worker.employeeId) || (user && user.employeeId) || null,
    department: (worker && worker.department) || (user && user.department) || null,
    designation: (worker && worker.designation) || (user && user.designation) || null,
    active: user ? user.isActive : (worker ? worker.isActive : true),
    joinDate: (worker && worker.dateOfJoin) || (user && user.createdAt) || null,
    workShift: (worker && worker.workShift) || null,
    linkedWorkerId: workerId
  };
  return { employee, worker, user, workerId, supervisorUserId, type };
}

// Cleaning summary of the whole period, counted in the database. Used when the per-day
// detail stopped at CLEANING_RECORD_LIMIT, so the numbers never stop there (bug R8).
async function cleaningSummaryInDb(orgId, where) {
  const groups = await prisma.cleaningRecord.groupBy({ by: ['shift', 'status', 'isLate'], where, _count: { _all: true } });
  let flagged = 0, late = 0; const byShift = {};
  for (const g of groups) {
    byShift[g.shift] = (byShift[g.shift] || 0) + g._count._all;
    if (g.status === 'FLAGGED') flagged += g._count._all;
    if (g.isLate) late += g._count._all;
  }
  const rooms = await prisma.cleaningRecord.groupBy({ by: ['locationId'], where, _count: { _all: true } });
  const locs = await prisma.location.findMany({
    where: { orgId, id: { in: rooms.map(g => g.locationId) } },
    select: { id: true, name: true, parent: { select: { name: true } } }
  });
  const labels = new Map(locs.map(l => [l.id, locationLabel(l)]));
  const locCount = {};
  for (const g of rooms) { const ln = labels.get(g.locationId) || 'Unknown'; locCount[ln] = (locCount[ln] || 0) + g._count._all; }
  const topLocations = Object.entries(locCount).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([name, count]) => ({ name, count }));
  return { flagged, late, byShift, topLocations };
}

// Bulk-read persisted data for the period and bucket it per calendar day.
// No N+1 (fixed parallel query set), no recompute (reads persisted fields).
async function buildEmployeeDays(orgId, ctx, fromStr, toStr) {
  const { workerId, supervisorUserId, type } = ctx;
  const fromDate = dateOnly(fromStr), toDate = dateOnly(toStr);
  const cFrom = tsStart(fromStr), cTo = tsEnd(toStr);

  const cleaningWhere = type === 'supervisor'
    ? (supervisorUserId ? { orgId, supervisorId: supervisorUserId, cleanedAt: { gte: cFrom, lte: cTo } } : null)
    : (workerId ? { orgId, workers: { some: { id: workerId } }, cleanedAt: { gte: cFrom, lte: cTo } } : null);

  const [attendance, punches, cleaning, tickets, ticketsOpen, leaveTx, leaveBalances] = await Promise.all([
    workerId ? prisma.attendance.findMany({
      where: { orgId, workerId, date: { gte: fromDate, lte: toDate } },
      select: {
        id: true, date: true, status: true, halfDayType: true, shift: true, source: true, note: true, photoUrl: true,
        firstIn: true, lastOut: true, totalWorkMins: true, totalBreakMins: true, overtimeMins: true, shortfallMins: true,
        lateByMins: true, earlyByMins: true, locationId: true,
        workShift: { select: { name: true, startHour: true, startMin: true, endHour: true, endMin: true } }, markedBy: { select: { name: true } }
      },
      orderBy: { date: 'desc' }
    }) : [],
    workerId ? prisma.timePunch.findMany({
      where: { orgId, workerId, date: { gte: fromDate, lte: toDate } },
      select: { punchType: true, punchTime: true, date: true, note: true, isAutoBreak: true, shift: true },
      orderBy: { punchTime: 'asc' }
    }) : [],
    cleaningWhere ? prisma.cleaningRecord.findMany({
      where: cleaningWhere, orderBy: { cleanedAt: 'desc' }, take: CLEANING_RECORD_LIMIT,
      select: { id: true, cleanedAt: true, shift: true, status: true, isLate: true, notes: true, location: { select: { name: true, parent: { select: { name: true } } } }, images: { select: { imageUrl: true } } }
    }) : [],
    (type === 'supervisor' && supervisorUserId)
      ? prisma.ticket.findMany({ where: { orgId, assignedToId: supervisorUserId, updatedAt: { gte: cFrom, lte: cTo } }, orderBy: { updatedAt: 'desc' }, take: 300, select: { id: true, title: true, status: true, priority: true, updatedAt: true, location: { select: { name: true } } } })
      : (workerId ? prisma.ticket.findMany({ where: { orgId, resolvedWorkers: { some: { id: workerId } }, updatedAt: { gte: cFrom, lte: cTo } }, orderBy: { updatedAt: 'desc' }, take: 300, select: { id: true, title: true, status: true, priority: true, updatedAt: true, location: { select: { name: true } } } }) : []),
    (type === 'supervisor' && supervisorUserId) ? prisma.ticket.count({ where: { orgId, assignedToId: supervisorUserId, status: { in: ['OPEN', 'IN_PROGRESS'] } } }) : Promise.resolve(0),
    workerId ? prisma.leaveTransaction.findMany({ where: { orgId, workerId, createdAt: { gte: cFrom, lte: cTo } }, orderBy: { createdAt: 'desc' }, take: 300, select: { type: true, amount: true, reason: true, date: true, createdAt: true, policy: { select: { code: true } } } }).catch(logged('leave transactions', () => [])) : [],
    workerId ? prisma.leaveBalance.findMany({ where: { orgId, workerId, year: Number(toStr.slice(0, 4)) }, select: { balance: true, totalCredited: true, totalUsed: true, carriedOver: true, policy: { select: { name: true, code: true } } } }).catch(logged('leave balances', () => [])) : []
  ]);

  // Working calendar — single source of truth, shared with the monthly report.
  const calendar = await calculateCalendar(orgId, fromStr, toStr);

  // A supervisor's day (owner 2026-12-30): the floors she checked in on, and how many clock
  // times she entered by hand in the period (start times given with the Save, finish times
  // entered later). Nobody approves those; the admin sees how often it happens.
  const isSup = type === 'supervisor' && !!supervisorUserId;
  const [floorCheckIns, startTimesEntered, finishTimesEntered, floorRosters, refusals] = isSup ? await Promise.all([
    prisma.floorCheckIn.findMany({
      where: { orgId, supervisorId: supervisorUserId, date: { gte: fromDate, lte: toDate } },
      orderBy: { scannedAt: 'asc' },
      select: { date: true, scannedAt: true, method: true, locationId: true, location: { select: { name: true } } }
    }).catch(logged('floor check-ins', () => [])),
    prisma.timePunch.count({ where: { orgId, markedById: supervisorUserId, date: { gte: fromDate, lte: toDate }, note: { startsWith: 'Start time entered' } } }).catch(logged('start times entered', () => 0)),
    prisma.timePunch.count({ where: { orgId, markedById: supervisorUserId, date: { gte: fromDate, lte: toDate }, note: { startsWith: 'Finish entered later' } } }).catch(logged('finish times entered', () => 0)),
    // What she handled (owner 2026-12-30): the floor rosters she held, and her cleaning records that were refused.
    prisma.dutyRoster.findMany({ where: { orgId, supervisorId: supervisorUserId, date: { gte: fromDate, lte: toDate } }, select: { date: true, locationId: true } }).catch(logged('floor rosters', () => [])),
    prisma.auditLog.findMany({
      // Read by when the row was written, a week beyond the period's end: a record that waited on
      // the phone is filed under the day she pressed, up to a week before it arrived.
      where: { orgId, actorId: supervisorUserId, action: 'cleaning_record_refused', createdAt: { gte: cFrom, lte: new Date(cTo.getTime() + 7 * 24 * 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' }, take: 500, select: { createdAt: true, newValue: true }
    }).then(rows => rows.reverse()).catch(logged('refused records', () => []))
  ]) : [[], 0, 0, [], []];

  // Only count the full set when the cap was actually hit — no cost otherwise.
  const cleaningTruncated = cleaningWhere ? cleaning.length >= CLEANING_RECORD_LIMIT : false;
  const cleaningTotalCount = cleaningTruncated
    ? await prisma.cleaningRecord.count({ where: cleaningWhere }).catch(logged('cleaning count', () => cleaning.length))
    : cleaning.length;

  // Resolve the floor/location stored on attendance rows into readable labels.
  const attLocIds = [...new Set(attendance.map(a => a.locationId).filter(Boolean))];
  const attLocMap = new Map();
  if (attLocIds.length) {
    const locs = await prisma.location.findMany({
      where: { id: { in: attLocIds }, orgId },
      select: { id: true, name: true, parent: { select: { name: true } } }
    }).catch(logged('attendance locations', () => []));
    for (const l of locs) attLocMap.set(l.id, locationLabel(l));
  }

  // Audit — scoped to this employee's attendance rows + worker id, within the period.
  const attIds = attendance.map(a => a.id);
  const auditEntityIds = workerId ? [...attIds, workerId] : attIds;
  let audit = [];
  if (auditEntityIds.length) {
    const orCond = [{ entityId: { in: auditEntityIds } }];
    if (supervisorUserId) orCond.push({ actorId: supervisorUserId });
    audit = await prisma.auditLog.findMany({
      where: { orgId, createdAt: { gte: cFrom, lte: cTo }, OR: orCond },
      select: { actorId: true, actorType: true, action: true, entityType: true, entityId: true, oldValue: true, newValue: true, createdAt: true },
      orderBy: { createdAt: 'desc' }, take: 300
    }).catch(logged('audit', () => []));
  }
  const actorIds = [...new Set(audit.filter(a => a.actorId).map(a => a.actorId))];
  const actorMap = new Map();
  if (actorIds.length) {
    const actors = await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } });
    for (const u of actors) actorMap.set(u.id, u.name);
  }

  // Bucket everything by IST day key
  const dayMap = new Map();
  const ensure = (dk) => {
    let d = dayMap.get(dk);
    if (!d) { d = { date: dk, dow: dowOf(dk), attendanceRows: [], punches: [], cleaning: [], tickets: [], leave: [], audit: [] }; dayMap.set(dk, d); }
    return d;
  };
  for (const a of attendance) ensure(a.date.toISOString().split('T')[0]).attendanceRows.push(a);
  for (const p of punches) ensure(p.date.toISOString().split('T')[0]).punches.push(p);
  for (const c of cleaning) ensure(istDayKeyFromTs(c.cleanedAt)).cleaning.push(c);
  for (const t of tickets) ensure(istDayKeyFromTs(t.updatedAt)).tickets.push(t);
  for (const lx of leaveTx) ensure(lx.date ? lx.date.toISOString().split('T')[0] : istDayKeyFromTs(lx.createdAt)).leave.push(lx);
  for (const au of audit) ensure(istDayKeyFromTs(au.createdAt)).audit.push(au);
  for (const f of floorCheckIns) { const e = ensure(f.date.toISOString().split('T')[0]); (e.floors = e.floors || []).push({ floor: f.location ? f.location.name : 'Floor', at: f.scannedAt, method: f.method }); }
  // A supervisor's refused records (when she pressed, also for a record that waited on the phone),
  // and the rounds that were due on her floors of the day and ended with no record by anyone.
  let refusedCount = 0, notDoneCount = 0;
  for (const a of refusals) {
    const v = a.newValue || {};
    const at = v.at && !isNaN(Date.parse(v.at)) ? new Date(v.at) : a.createdAt;
    const dk = istDayKeyFromTs(at);
    if (dk < fromStr || dk > toStr) continue;
    const e = ensure(dk);
    (e.refused = e.refused || []).push({ room: v.locationName || 'Room', round: v.shift || null, code: v.code || null, at });
    refusedCount++;
  }
  if (isSup) {
    const placesByDay = new Map();
    const addPlace = (date, id) => { const dk = date.toISOString().split('T')[0]; if (!placesByDay.has(dk)) placesByDay.set(dk, new Set()); placesByDay.get(dk).add(id); };
    for (const f of floorCheckIns) addPlace(f.date, f.locationId);
    for (const r of floorRosters) addPlace(r.date, r.locationId);
    // The work shift she worked that day, else her usual one, else the hospital's: the rounds outside it were not hers.
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { defaultWorkShiftId: true } });
    const shiftId = (ctx.worker && ctx.worker.workShift && ctx.worker.workShift.id) || (org && org.defaultWorkShiftId);
    const ws = shiftId ? await prisma.workShift.findFirst({ where: { id: shiftId, orgId }, select: { startHour: true, startMin: true, endHour: true, endMin: true } }) : null;
    const hoursOf = (s) => (s ? { from: s.startHour * 60 + s.startMin, to: s.endHour * 60 + s.endMin } : null);
    const dayShift = new Map(attendance.filter(a => a.workShift).map(a => [a.date.toISOString().split('T')[0], a.workShift]).filter(([dk]) => dk >= rules.dayShiftFrom));
    const hours = (dk) => hoursOf(dayShift.get(dk) || ws);
    const notDone = await roomsDueNotDone(orgId, placesByDay, new Date(), hours, supervisorUserId).catch(logged('rooms due and not done', () => new Map()));
    for (const [dk, list] of notDone) { ensure(dk).notDone = list; notDoneCount += list.length; }
  }

  // ── Auto-absent: ended business days with no attendance row ──
  // Uses the same calendar the monthly report uses, so the two can never drift.
  const todayKey = istDateStr();
  const joinKey = dateKeyOf(ctx.worker && ctx.worker.dateOfJoin);
  // R4: a deactivated worker stops accruing automatic absences after the last
  // day we actually saw them — the schema has no dateOfLeaving, so anything
  // beyond that would be fabricated absence for someone who may have left.
  let lastSeenKey = null;
  if (ctx.worker && ctx.worker.isActive === false) {
    for (const a of attendance) {
      const dk = a.date.toISOString().split('T')[0];
      if (!lastSeenKey || dk > lastSeenKey) lastSeenKey = dk;
    }
  }
  // Flexible offs (owner 2026-12-30): the days not worked that count as this person's offs,
  // by the same rule as the monthly report. They read "Off", not Absent.
  // Judged on whole calendar months, so a day reads the same here as on the daily list, whatever
  // period this view shows (review finding, 30 Dec). Only the period's own days are listed.
  const view = workerId ? calendar.forWorker(workerId) : calendar; // the person's own weekly off
  const whole = workerId && offsByDay(view)
    ? await flexOffDaysByWorker(orgId, fromStr, toStr, [{ workerId, dateOfJoin: ctx.worker && ctx.worker.dateOfJoin, endKey: lastSeenKey }], todayKey)
    : null;
  const offDays = new Map([...((whole && whole.offs.get(workerId)) || new Map())].filter(([dk]) => dk >= fromStr && dk <= toStr));
  for (const dk of offDays.keys()) ensure(dk).isOff = true;
  if (workerId) {
    for (const dk of view.businessDates) {
      if (dk >= todayKey) continue;                 // day still open
      if (joinKey && dk < joinKey) continue;        // not employed yet
      if (lastSeenKey && dk > lastSeenKey) continue; // R4
      const entry = ensure(dk);
      if (!entry.attendanceRows.length && !entry.isOff) entry.isAutoAbsent = true;
    }
  }

  const days = [];
  let offDaysCount = 0;
  let present = 0, absent = 0, leaveC = 0, halfDay = 0, totalWorkMins = 0, overtimeMins = 0, shortfallMins = 0, daysWithHours = 0, lateDays = 0, earlyOutDays = 0, autoAbsentDays = 0;
  const monthMap = new Map();

  for (const dk of [...dayMap.keys()].sort((a, b) => b.localeCompare(a))) {
    const d = dayMap.get(dk);
    let best = null, wm = 0, ot = 0, sf = 0, brk = 0, late = 0, early = 0, fin = null, fout = null, photo = null, hasHours = false;
    let attLocation = null;
    for (const a of d.attendanceRows) {
      if (!best || (STATUS_PRIO[a.status] || 0) > (STATUS_PRIO[best.status] || 0)) best = a;
      if (!attLocation && a.locationId && attLocMap.has(a.locationId)) attLocation = attLocMap.get(a.locationId);
      if (a.totalWorkMins != null) { wm += a.totalWorkMins; hasHours = true; }
      if (a.overtimeMins) ot += a.overtimeMins;
      if (a.shortfallMins) sf += a.shortfallMins;
      if (a.totalBreakMins) brk += a.totalBreakMins;
      if (a.lateByMins && a.lateByMins > late) late = a.lateByMins;
      if (a.earlyByMins && a.earlyByMins > early) early = a.earlyByMins;
      if (a.firstIn && (!fin || new Date(a.firstIn) < new Date(fin))) fin = a.firstIn;
      if (a.lastOut && (!fout || new Date(a.lastOut) > new Date(fout))) fout = a.lastOut;
      if (a.photoUrl && !photo) photo = a.photoUrl;
    }
    const realPunches = d.punches.filter(p => !p.isAutoBreak);
    if (!fin) { const p = realPunches.find(x => x.punchType === 'IN'); if (p) fin = p.punchTime; }
    if (!fout) { const outs = realPunches.filter(x => x.punchType === 'OUT'); if (outs.length) fout = outs[outs.length - 1].punchTime; }

    const isAutoAbsent = !best && !!d.isAutoAbsent;
    if (isAutoAbsent) autoAbsentDays++;
    const status = best ? best.status : (isAutoAbsent ? 'ABSENT' : null);
    const isOff = !!d.isOff; // counted as an off: not an absence, and Leave marked on it is not a paid leave day
    if (isOff) offDaysCount++;
    else if (status === 'PRESENT') present++; else if (status === 'ABSENT') absent++; else if (status === 'LEAVE') leaveC++; else if (status === 'HALF_DAY') halfDay++;
    if (hasHours) { totalWorkMins += wm; daysWithHours++; }
    overtimeMins += ot; shortfallMins += sf;
    if (late > 0) lateDays++;
    if (early > 0) earlyOutDays++;

    const mk = dk.slice(0, 7);
    let mm = monthMap.get(mk); if (!mm) { mm = { month: mk, present: 0, absent: 0, leave: 0, halfDay: 0, workMins: 0 }; monthMap.set(mk, mm); }
    if (isOff) { /* an off: none of the four */ } else if (status === 'PRESENT') mm.present++; else if (status === 'ABSENT') mm.absent++; else if (status === 'LEAVE') mm.leave++; else if (status === 'HALF_DAY') mm.halfDay++;
    mm.workMins += wm;

    const cleaningImages = [];
    const cleaningItems = d.cleaning.map(c => {
      const imgs = (c.images || []).map(i => i.imageUrl);
      for (const u of imgs) cleaningImages.push(u);
      return { location: locationLabel(c.location) || 'Location', shift: c.shift, status: c.status, isLate: c.isLate, notes: c.notes || null, images: imgs };
    });
    // Distinct rooms/areas actually worked on this day (from cleaning records).
    const rooms = [...new Set(cleaningItems.map(c => c.location).filter(Boolean))];

    days.push({
      date: dk, dow: d.dow,
      status, halfDayType: best ? best.halfDayType : null,
      isAutoAbsent,
      isOff, offNumber: isOff && offDays.get(dk) !== 'swap' ? offDays.get(dk) : null,
      ...(offDays.get(dk) === 'swap' ? { offSwapped: true } : {}), // fixed off days: taken in place of an off day worked
      ...(isOff && view.planned && view.planned.has(dk) ? { offPlanned: true } : {}), // noted in advance by a supervisor
      floors: d.floors || [], // a supervisor's floor check-ins that day, in time order
      ...(d.refused ? { refused: d.refused } : {}), // her cleaning records the server refused that day
      ...(d.notDone ? { notDone: d.notDone } : {}), // rounds due on her floors that ended with no record
      isBusinessDay: view.businessSet.has(dk),
      holiday: calendar.holidayMap[dk] || null,
      location: attLocation || (rooms.length === 1 ? rooms[0] : null),
      rooms,
      roomCount: rooms.length,
      imageCount: cleaningImages.length + (photo ? 1 : 0),
      workShift: best && best.workShift ? best.workShift.name : null,
      cleaningShift: best ? best.shift : null,
      source: best ? best.source : null, note: best ? best.note : null,
      markedBy: best && best.markedBy ? best.markedBy.name : null,
      clockIn: fin, clockOut: fout,
      workMins: wm, overtimeMins: ot, shortfallMins: sf, breakMins: brk,
      lateByMins: late, earlyByMins: early,
      attendancePhoto: photo,
      punches: d.punches.map(p => ({ type: p.punchType, time: p.punchTime, note: p.note, isAutoBreak: p.isAutoBreak })),
      cleaning: cleaningItems,
      cleaningImages,
      cleaningCount: d.cleaning.length,
      tickets: d.tickets.map(t => ({ title: t.title, status: t.status, priority: t.priority, location: t.location ? t.location.name : null })),
      leave: d.leave.map(l => ({ type: l.type, amount: l.amount, reason: l.reason, code: l.policy ? l.policy.code : '' })),
      audit: d.audit.map(a => ({ action: a.action, actorName: a.actorId ? (actorMap.get(a.actorId) || 'Unknown') : a.actorType, at: a.createdAt, status: (a.newValue && a.newValue.status) || null, oldStatus: (a.oldValue && a.oldValue.status) || null, editReason: (a.newValue && a.newValue.editReason) || null }))
    });
  }

  const markedDays = present + absent + leaveC + halfDay;
  const attendancePercent = markedDays > 0 ? Math.round(((present + 0.5 * halfDay) / markedDays) * 100) : 0;
  const avgWorkMins = daysWithHours > 0 ? Math.round(totalWorkMins / daysWithHours) : 0;

  let cFlagged = 0, cLate = 0; let byShift = {}; const locCount = {};
  for (const c of cleaning) {
    if (c.status === 'FLAGGED') cFlagged++;
    if (c.isLate) cLate++;
    byShift[c.shift] = (byShift[c.shift] || 0) + 1;
    const ln = c.location ? ((c.location.parent ? c.location.parent.name + ' › ' : '') + c.location.name) : 'Unknown';
    locCount[ln] = (locCount[ln] || 0) + 1;
  }
  let topLocations = Object.entries(locCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
  if (cleaningTruncated) ({ flagged: cFlagged, late: cLate, byShift, topLocations } = await cleaningSummaryInDb(orgId, cleaningWhere));

  let tResolved = 0; for (const t of tickets) { if (t.status === 'RESOLVED' || t.status === 'CLOSED') tResolved++; }
  const ticketsSummary = { assigned: (type === 'supervisor' ? tickets.length : 0), resolved: tResolved, open: ticketsOpen };

  // Where offs are counted: the paid days, by the same calculation as the monthly report.
  const paid = workerId && view.days.some(d => d.mode !== 'CLASSIC')
    ? summarisePeriod(view, Object.fromEntries(days.filter(d => d.status && !d.isAutoAbsent).map(d => [d.date, d.status])), ctx.worker && ctx.worker.dateOfJoin, todayKey, lastSeenKey)
    : null;
  const months = [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month));

  return {
    kpis: { present, absent, leave: leaveC, halfDay, markedDays, attendancePercent, totalWorkMins, overtimeMins, shortfallMins, avgWorkMins, lateDays, earlyOutDays, daysWithHours, autoAbsentDays, offDays: offDaysCount, startTimesEntered, finishTimesEntered,
      ...(paid ? { payableDays: paid.payableDays, offsAllowed: paid.offsAllowed, offsTaken: paid.offsTaken, daysNotPaid: paid.daysNotPaid } : {}) },
    // A supervisor's period: records refused, and rounds due on her floors that were not done.
    ...(isSup ? { supervisorWork: { refused: refusedCount, notDone: notDoneCount } } : {}),
    // The person's weekly off in the period's last month: the hospital's rule, or their own.
    weeklyOff: workerId ? (({ mode, days, own }) => ({ mode, days: [...days].sort(), own }))(view.offRule(toStr.slice(0, 7))) : null,
    cleaning: {
      total: cleaningTotalCount, flagged: cFlagged, late: cLate, byShift, topLocations,
      totalCount: cleaningTotalCount, truncated: cleaningTruncated, limit: CLEANING_RECORD_LIMIT
    },
    tickets: ticketsSummary,
    leave: { year: Number(toStr.slice(0, 4)), balances: leaveBalances.map(b => ({ policy: b.policy ? b.policy.name : 'Leave', code: b.policy ? b.policy.code : '', balance: b.balance, credited: b.totalCredited, used: b.totalUsed, carriedOver: b.carriedOver })) },
    trends: { months },
    calendar,
    days
  };
}

module.exports = {
  rules,
  IST_OFFSET_MS,
  STATUS_PRIO,
  DOW,
  istDateStr,
  isValidDateStr,
  dateOnly,
  tsStart,
  tsEnd,
  istDayKeyFromTs,
  dowOf,
  dateKeyOf,
  locationLabel,
  formatWorkMins,
  formatClockIST,
  resolveRange,
  resolveEmployee,
  buildEmployeeDays
};
