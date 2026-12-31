'use strict';

const { prisma } = require('../lib/prisma');
const { heavyGate } = require('../lib/heavy-gate');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { getWorkerPerformance } = require('../services/worker-performance');
const { DEFAULT_ROUND_TIMES, roundTimes, orgRoundTimes, roundState, notStartedToday, roundDay, nightOf, todaysRounds } = require('../services/round-times');
const { vacantRounds } = require('../services/room-vacancy');
const { weeklyRounds } = require('../services/weekly-rounds');
const { checkInRules } = require('../services/floor-check-in');
// Single authority for effective attendance — see services/attendance-calendar.js
const {
  calculateCalendar,
  resolveExpectedPopulation,
  effectiveStatusResolver,
  pickBestStatus,
  getISTDateStr,
  toISTDateKey,
  dateKeyToUtcMidnight
} = require('../services/attendance-calendar');

// IST helpers — server runs in UTC, users are in India (UTC+05:30)
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istNow() { return new Date(Date.now() + IST_OFFSET_MS); }
function istToday() { return istNow().toISOString().split('T')[0]; }
function istDayStart(dateStr) { return new Date(dateStr + 'T00:00:00+05:30'); }
function istDayEnd(dateStr) { return new Date(dateStr + 'T23:59:59.999+05:30'); }
function istHourMin() { const n = istNow(); return n.getUTCHours() * 60 + n.getUTCMinutes(); }

function isoDateKey(date) {
  return date.toISOString().split('T')[0];
}

function buildCoverageEntry(location) {
  return {
    id: location.id,
    name: location.name,
    parentName: location.parent?.name || null,
    rosterCount: 0,
    dateKeys: new Set(),
    shifts: new Set(),
    supervisors: new Map(),
    assignedWorkerSlots: 0,
    uniqueWorkers: new Set(),
    present: 0,
    halfDay: 0,
    absent: 0,
    leave: 0,
    unmarked: 0
  };
}

function applyStatusCount(target, status) {
  if (status === 'PRESENT') target.present++;
  else if (status === 'HALF_DAY') target.halfDay++;
  else if (status === 'ABSENT') target.absent++;
  else if (status === 'LEAVE') target.leave++;
  else target.unmarked++;
}

async function buildFloorCoverageSummary(orgId, fromDate, toDate) {
  // Roster and attendance dates are @db.Date (UTC midnight of the India date). India midnight
  // is the day before in UTC, so compare India dates (bug R1).
  const days = { gte: dateKeyToUtcMidnight(toISTDateKey(fromDate)), lte: dateKeyToUtcMidnight(toISTDateKey(toDate)) };
  const rosters = await prisma.dutyRoster.findMany({
    where: { orgId, date: days },
    select: {
      id: true,
      date: true,
      shift: true,
      locationId: true,
      location: {
        select: { id: true, name: true, parent: { select: { name: true } } }
      },
      supervisorId: true,
      supervisor: {
        select: {
          id: true,
          name: true,
          linkedWorkerProfile: { select: { id: true } }
        }
      },
      workers: { select: { workerId: true } }
    },
    orderBy: [{ date: 'asc' }, { shift: 'asc' }, { createdAt: 'asc' }]
  });

  if (!rosters.length) {
    return { floors: [], supervisors: [] };
  }

  const workerIds = [...new Set(rosters.flatMap(r => r.workers.map(w => w.workerId)))];
  const supervisorWorkerIds = [...new Set(rosters.map(r => r.supervisor?.linkedWorkerProfile?.id).filter(Boolean))];
  const shifts = [...new Set(rosters.map(r => r.shift))];

  // Effective attendance for rostered workers.
  //
  // Two deliberate corrections, both required for the platform-wide "effective
  // attendance" interpretation (services/attendance-calendar.js):
  //   1. A worker marked in a DIFFERENT shift bucket on the same day is no
  //      longer counted as unmarked — the platform rule is best-status-per-day.
  //      Without this, aligning to auto-absent would report a genuinely present
  //      worker as ABSENT purely because the bucket differed.
  //   2. A rostered worker with no attendance on an ENDED business day is now
  //      ABSENT rather than unmarked (R1–R4, incl. the inactive-worker bound).
  const allRosteredIds = [...new Set([...workerIds, ...supervisorWorkerIds])];
  const [attendanceRows, supervisorAttendanceRows, coverageCalendar, coveragePopulation] = await Promise.all([
    workerIds.length ? prisma.attendance.findMany({
      where: {
        orgId,
        workerId: { in: workerIds },
        date: days
      },
      select: { workerId: true, date: true, shift: true, status: true }
    }) : [],
    supervisorWorkerIds.length ? prisma.attendance.findMany({
      where: {
        orgId,
        workerId: { in: supervisorWorkerIds },
        date: days
      },
      select: { workerId: true, date: true, shift: true, status: true }
    }) : [],
    calculateCalendar(orgId, fromDate, toDate),
    allRosteredIds.length
      ? resolveExpectedPopulation(orgId, { workerIds: allRosteredIds, observedWorkerIds: allRosteredIds })
      : Promise.resolve([])
  ]);

  // Exact (worker|date|shift) hits keep their original precedence; the
  // per-day best status is the fallback across buckets.
  const attendanceByKey = new Map();
  const supervisorAttendanceByKey = new Map();
  const bestByWorkerDay = new Map();
  const lastSeenByWorker = new Map();
  const noteRow = (row, exactMap) => {
    const dk = isoDateKey(row.date);
    exactMap.set(row.workerId + '|' + dk + '|' + row.shift, row.status);
    const dayKey = row.workerId + '|' + dk;
    bestByWorkerDay.set(dayKey, pickBestStatus(bestByWorkerDay.get(dayKey), row.status));
    const seen = lastSeenByWorker.get(row.workerId);
    if (!seen || dk > seen) lastSeenByWorker.set(row.workerId, dk);
  };
  for (const row of attendanceRows) noteRow(row, attendanceByKey);
  for (const row of supervisorAttendanceRows) noteRow(row, supervisorAttendanceByKey);

  const resolveEffective = await effectiveStatusResolver(orgId, {
    calendar: coverageCalendar,
    population: coveragePopulation,
    markedByWorkerDay: bestByWorkerDay,
    todayStr: getISTDateStr(),
    lastSeenByWorker
  });
  // Rostered date/shift pair → effective status (R9).
  const coverageStatus = (exactMap, workerId, dateKey, shift) =>
    exactMap.get(workerId + '|' + dateKey + '|' + shift)
      || resolveEffective(workerId, dateKey).status;

  const floorMap = new Map();
  const supervisorMap = new Map();

  for (const roster of rosters) {
    const floorKey = roster.locationId;
    const dateKey = isoDateKey(roster.date);
    if (!floorMap.has(floorKey)) floorMap.set(floorKey, buildCoverageEntry(roster.location));
    const floor = floorMap.get(floorKey);
    floor.rosterCount++;
    floor.dateKeys.add(dateKey);
    floor.shifts.add(roster.shift);
    floor.supervisors.set(roster.supervisorId, { id: roster.supervisor.id, name: roster.supervisor.name });
    floor.assignedWorkerSlots += roster.workers.length;

    for (const rosterWorker of roster.workers) {
      floor.uniqueWorkers.add(rosterWorker.workerId);
      const status = coverageStatus(attendanceByKey, rosterWorker.workerId, dateKey, roster.shift);
      applyStatusCount(floor, status);
    }

    if (!supervisorMap.has(roster.supervisorId)) {
      supervisorMap.set(roster.supervisorId, {
        id: roster.supervisor.id,
        name: roster.supervisor.name,
        linkedWorkerId: roster.supervisor.linkedWorkerProfile?.id || null,
        rosterCount: 0,
        shifts: new Set(),
        dates: new Set(),
        floors: new Map(),
        totalWorkerAssignments: 0,
        present: 0,
        halfDay: 0,
        absent: 0,
        leave: 0,
        unmarked: 0,
        seenAttendanceKeys: new Set()
      });
    }

    const supervisor = supervisorMap.get(roster.supervisorId);
    supervisor.rosterCount++;
    supervisor.shifts.add(roster.shift);
    supervisor.dates.add(dateKey);
    supervisor.totalWorkerAssignments += roster.workers.length;
    supervisor.floors.set(floorKey, {
      id: roster.location.id,
      name: roster.location.name,
      parentName: roster.location.parent?.name || null
    });

    if (supervisor.linkedWorkerId) {
      const attendanceKey = supervisor.linkedWorkerId + '|' + dateKey + '|' + roster.shift;
      if (!supervisor.seenAttendanceKeys.has(attendanceKey)) {
        supervisor.seenAttendanceKeys.add(attendanceKey);
        const status = coverageStatus(supervisorAttendanceByKey, supervisor.linkedWorkerId, dateKey, roster.shift);
        applyStatusCount(supervisor, status);
      }
    }
  }

  const floors = [...floorMap.values()].map(floor => {
    const marked = floor.present + floor.halfDay + floor.absent + floor.leave;
    const totalSlots = floor.assignedWorkerSlots;
    return {
      id: floor.id,
      name: floor.name,
      parentName: floor.parentName,
      rosterCount: floor.rosterCount,
      activeDates: floor.dateKeys.size,
      shifts: [...floor.shifts],
      supervisors: [...floor.supervisors.values()],
      assignedWorkerSlots: totalSlots,
      uniqueWorkerCount: floor.uniqueWorkers.size,
      present: floor.present,
      halfDay: floor.halfDay,
      absent: floor.absent,
      leave: floor.leave,
      unmarked: floor.unmarked,
      marked,
      coverageRate: totalSlots > 0 ? Math.round(((floor.present + floor.halfDay) / totalSlots) * 100) : null
    };
  }).sort((a, b) => {
    const parentCompare = (a.parentName || '').localeCompare(b.parentName || '');
    return parentCompare || a.name.localeCompare(b.name);
  });

  const supervisors = [...supervisorMap.values()].map(supervisor => {
    const totalChecks = supervisor.present + supervisor.halfDay + supervisor.absent + supervisor.leave + supervisor.unmarked;
    return {
      id: supervisor.id,
      name: supervisor.name,
      rosterCount: supervisor.rosterCount,
      activeDates: supervisor.dates.size,
      shifts: [...supervisor.shifts],
      floors: [...supervisor.floors.values()].sort((a, b) => {
        const parentCompare = (a.parentName || '').localeCompare(b.parentName || '');
        return parentCompare || a.name.localeCompare(b.name);
      }),
      totalWorkerAssignments: supervisor.totalWorkerAssignments,
      attendanceSummary: {
        present: supervisor.present,
        halfDay: supervisor.halfDay,
        absent: supervisor.absent,
        leave: supervisor.leave,
        unmarked: supervisor.unmarked,
        total: totalChecks
      },
      coverageRate: totalChecks > 0 ? Math.round(((supervisor.present + supervisor.halfDay) / totalChecks) * 100) : null
    };
  }).sort((a, b) => b.rosterCount - a.rosterCount || b.totalWorkerAssignments - a.totalWorkerAssignments || a.name.localeCompare(b.name));

  return { floors, supervisors };
}

async function analyticsRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // Day-1 checklist on the admin home (master plan M45): counts only, no lists.
  fastify.get('/analytics/onboarding', async (request) => {
    const orgId = request.user.orgId;
    const [rooms, floors, scheduledRooms, workers, supervisors, cleaning, checkIn, rules, workShifts] = await Promise.all([
      prisma.location.count({ where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } } }),
      prisma.location.count({ where: { orgId, isActive: true, type: 'FLOOR' } }),
      prisma.cleaningSchedule.count({ where: { orgId, isActive: true, location: { isActive: true } } }),
      prisma.worker.count({ where: { orgId, isActive: true, type: 'WORKER' } }),
      prisma.user.count({ where: { orgId, role: 'SUPERVISOR', isActive: true } }),
      prisma.cleaningRecord.findFirst({ where: { orgId }, select: { id: true } }),
      prisma.floorCheckIn.findFirst({ where: { orgId }, select: { id: true } }),
      checkInRules(orgId),
      prisma.workShift.count({ where: { orgId, isActive: true } })
    ]);
    return {
      rooms, scheduledRooms, workers, supervisors,
      firstCleaning: !!cleaning,
      // Printing leaves no trace: the first floor check-in shows a poster is up and works.
      floorPostersNeeded: rules.required && floors > 0,
      floorCheckedIn: !!checkIn,
      // G5: the first check-in waits for the supervisor's own attendance, which the phone
      // offers only from an active work shift (supervisor-scan.html).
      workShiftNeeded: rules.required,
      workShifts
    };
  });

  // Dashboard overview
  fastify.get('/analytics/dashboard', async (request) => {
    const orgId = request.user.orgId;
    const todayIST = istToday();
    const todayStart = istDayStart(todayIST);
    const todayEnd = istDayEnd(todayIST);
    const yesterdayDate = new Date(todayStart.getTime() - 86400000);
    const yesterdayIST = new Date(yesterdayDate.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
    const yesterdayStart = istDayStart(yesterdayIST);
    const weekAgoDate = new Date(todayStart.getTime() - 7 * 86400000);
    const weekAgoIST = new Date(weekAgoDate.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
    const weekAgo = istDayStart(weekAgoIST);
    const nowForRounds = new Date(), rounds = todaysRounds(await orgRoundTimes(prisma, orgId), nowForRounds, todayStart); // a night round: the night running now, as the room board (bug N5)

    const [
      totalLocations,
      activeWorkers,
      activeSupervisors,
      todayRecords,
      yesterdayRecords,
      weekRecords,
      openTickets,
      totalRecords,
      scheduledCount,
      schedules,
      todayCleaningShifts,
      shiftConfigRows,
      floorCoverage
    ] = await Promise.all([
      prisma.location.count({ where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } } }),
      prisma.worker.count({ where: { orgId, isActive: true, type: 'WORKER' } }),
      prisma.user.count({ where: { orgId, role: 'SUPERVISOR', isActive: true } }),
      prisma.cleaningRecord.count({ where: { orgId, cleanedAt: { gte: todayStart } } }),
      prisma.cleaningRecord.count({ where: { orgId, cleanedAt: { gte: yesterdayStart, lt: todayStart } } }),
      prisma.cleaningRecord.count({ where: { orgId, cleanedAt: { gte: weekAgo } } }),
      prisma.ticket.count({ where: { orgId, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      prisma.cleaningRecord.count({ where: { orgId } }),
      prisma.cleaningSchedule.count({ where: { orgId, isActive: true } }),
      // Fetch schedules with shifts for progress calculation
      prisma.cleaningSchedule.findMany({
        where: { orgId, isActive: true },
        select: { locationId: true, shifts: true }
      }),
      // Today's cleaning records (shift + location) for progress
      prisma.cleaningRecord.findMany({
        where: { orgId, extraReason: null, cleanedAt: { gte: rounds.from, lte: todayEnd } }, // an extra cleaning (extraReason set) never counts as the round's cleaning
        select: { locationId: true, shift: true, cleanedAt: true }
      }),
      // Org shift config
      prisma.shiftConfig.findMany({ where: { orgId } }),
      buildFloorCoverageSummary(orgId, todayStart, todayEnd)
    ]);

    // New attendance/leave/time-punch queries — gracefully degrade if tables not migrated yet
    let todayAttendanceCounts = [];
    let pendingLeaveRequests = 0;
    let todayTimePunchSummary = [];
    try {
      [todayAttendanceCounts, pendingLeaveRequests, todayTimePunchSummary] = await Promise.all([
        prisma.attendance.groupBy({
          by: ['status'],
          where: { orgId, date: dateKeyToUtcMidnight(todayIST) }, // @db.Date: todayStart would be yesterday (bug R1)
          _count: true
        }),
        prisma.leaveRequest.count({ where: { orgId, status: 'PENDING' } }),
        prisma.timePunch.findMany({
          where: { orgId, date: dateKeyToUtcMidnight(todayIST), isAutoBreak: false },
          select: { workerId: true, punchType: true },
          distinct: ['workerId', 'punchType']
        })
      ]);
    } catch (_) { /* tables may not exist yet — dashboard still works */ }

    const weeklyAvg = weekRecords > 0 ? Math.round(weekRecords / 7 * 10) / 10 : 0;

    // Calculate shift-wise progress
    const shiftRequired = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    const shiftDone = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    const completedSet = new Set(todayCleaningShifts.filter(rounds.counts).map(r => r.locationId + '|' + r.shift));
    let totalRequired = 0;
    let totalDone = 0;
    // Vacant rooms: a round is not required when the room was vacant at the round's start
    // and was not cleaned (services/room-vacancy.js). No vacancies: nothing changes.
    const vac = await vacantRounds(orgId, todayStart, todayEnd);
    const weekly = await weeklyRounds(orgId, todayStart, todayEnd);
    const shiftVacant = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    let totalVacant = 0;
    const shiftUpcoming = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 }, roundTimesNow = roundTimes(shiftConfigRows); // not started yet: not counted today (bug R2)
    for (const sched of schedules) {
      for (const shift of sched.shifts) {
        const done = completedSet.has(sched.locationId + '|' + shift);
        if (!done && notStartedToday(roundTimesNow, shift, todayIST, nowForRounds)) { shiftUpcoming[shift] = (shiftUpcoming[shift] || 0) + 1; continue; }
        if (!done && weekly.notDue(sched.locationId, todayIST, shift)) continue; // weekly room cleaned this week: not due (bug R4)
        if (!done && vac.isVacant(sched.locationId, todayIST, shift)) {
          shiftVacant[shift] = (shiftVacant[shift] || 0) + 1;
          totalVacant++;
          continue;
        }
        shiftRequired[shift] = (shiftRequired[shift] || 0) + 1;
        totalRequired++;
        if (done) {
          shiftDone[shift] = (shiftDone[shift] || 0) + 1;
          totalDone++;
        }
      }
    }
    const vacantRoomsNow = vac.any
      ? (await prisma.roomVacancy.findMany({ where: { orgId, occupiedAt: null, rejectedAt: null }, distinct: ['locationId'], select: { locationId: true } })).length
      : 0;
    // Shown only for hospitals with vacancies: { required, done } stays as before for others.
    const progress = (shift) => (vac.any
      ? { required: shiftRequired[shift], done: shiftDone[shift], upcoming: shiftUpcoming[shift], vacant: shiftVacant[shift] }
      : { required: shiftRequired[shift], done: shiftDone[shift], upcoming: shiftUpcoming[shift] });
    const completionRate = totalRequired > 0 ? Math.round(totalDone / totalRequired * 100) : null;

    // Build shift config with defaults
    const defaultShifts = roundTimes(shiftConfigRows);

    // Build attendance summary from today's data
    const attendanceSummary = { present: 0, absent: 0, leave: 0, halfDay: 0 };
    for (const row of todayAttendanceCounts) {
      if (row.status === 'PRESENT') attendanceSummary.present = row._count;
      else if (row.status === 'ABSENT') attendanceSummary.absent = row._count;
      else if (row.status === 'LEAVE') attendanceSummary.leave = row._count;
      else if (row.status === 'HALF_DAY') attendanceSummary.halfDay = row._count;
    }

    // Build time-punch summary
    const punchedInWorkers = new Set();
    const punchedOutWorkers = new Set();
    for (const p of todayTimePunchSummary) {
      if (p.punchType === 'IN') punchedInWorkers.add(p.workerId);
      if (p.punchType === 'OUT') punchedOutWorkers.add(p.workerId);
    }
    // Workers currently clocked in = have IN but no OUT (or last punch is IN)
    const clockedInCount = [...punchedInWorkers].filter(id => !punchedOutWorkers.has(id)).length;

    return {
      totalLocations,
      activeWorkers,
      activeSupervisors,
      todayRecords,
      yesterdayRecords,
      weeklyAvg,
      openTickets,
      totalRecords,
      scheduledLocations: scheduledCount,
      completionRate,
      ...(vac.any ? { vacantRounds: totalVacant, doneRounds: totalDone, requiredRounds: totalRequired, vacantRoomsNow } : {}),
      shiftProgress: {
        MORNING: progress('MORNING'),
        AFTERNOON: progress('AFTERNOON'),
        EVENING: progress('EVENING'),
        NIGHT: progress('NIGHT'),
        GENERAL: progress('GENERAL')
      },
      shiftConfig: defaultShifts,
      // List of shifts the admin has explicitly saved a window for. Used by the
      // dashboard so AFTERNOON (etc.) is still surfaced as "configured but
      // no rooms scheduled" instead of silently disappearing when required=0.
      configuredShifts: shiftConfigRows.map(r => r.shift),
      attendanceSummary,
      pendingLeaveRequests,
      floorCoverage: floorCoverage.floors,
      supervisorCoverage: floorCoverage.supervisors,
      timePunchSummary: {
        totalPunchedIn: punchedInWorkers.size,
        totalPunchedOut: punchedOutWorkers.size,
        currentlyClockedIn: clockedInCount
      }
    };
  });

  // Per-worker cleaning performance (for admin dashboard)
  fastify.get('/analytics/worker-performance', async (request) => {
    const orgId = request.user.orgId;
    const days = Math.min(parseInt(request.query.days) || 30, 365);
    const sinceIST = new Date(istNow().getTime() - days * 86400000);
    const sinceStr = sinceIST.toISOString().split('T')[0];
    const since = istDayStart(sinceStr);

    // Counted in the database, not by loading every record of up to a year (as /analytics/workers).
    const workers = await prisma.$queryRaw`
      SELECT w.id, w."employeeId", w.name, w."isActive",
             COUNT(DISTINCT cr.id)::int AS "totalRecords",
             COUNT(ci.id)::int AS "totalImages",
             MAX(cr."cleanedAt") AS "lastCleaningAt"
      FROM "Worker" w
      LEFT JOIN "_CleaningRecordToWorker" l ON l."B" = w.id
      LEFT JOIN "CleaningRecord" cr ON cr.id = l."A" AND cr."orgId" = ${orgId} AND cr."cleanedAt" >= ${since}
      LEFT JOIN "CleaningImage" ci ON ci."cleaningRecordId" = cr.id
      WHERE w."orgId" = ${orgId}
      GROUP BY w.id
      ORDER BY w.name ASC, w.id ASC`;

    return { days, workers };
  });

  // Cleaning activity trend (daily counts for last N days)
  fastify.get('/analytics/cleaning-trend', async (request) => {
    const orgId = request.user.orgId;
    const days = Math.min(parseInt(request.query.days) || 7, 90);
    const sinceIST = new Date(istNow().getTime() - days * 86400000);
    const sinceStr = sinceIST.toISOString().split('T')[0];
    const since = istDayStart(sinceStr);

    // The column holds UTC without a zone: say so first, then move to India time (bug R14).
    const trend = await prisma.$queryRaw`
      SELECT DATE(("cleanedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') as date, COUNT(*)::int as count
       FROM "CleaningRecord"
       WHERE "orgId"::text = ${orgId} AND "cleanedAt" >= ${since}
       GROUP BY DATE(("cleanedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
       ORDER BY date ASC`;

    // Fill in all days in range (include 0-count days for proper chart)
    const allDays = [];
    const now = istNow();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000);
      allDays.push(d.toISOString().split('T')[0]);
    }
    const countMap = new Map((trend || []).map(d => {
      const dateStr = typeof d.date === 'string' ? d.date.split('T')[0] : new Date(d.date).toISOString().split('T')[0];
      return [dateStr, d.count];
    }));
    return { trend: allDays.map(date => ({ date, count: countMap.get(date) || 0 })) };
  });

  // Worker performance — ranked with flagged records, ticket correlation, supervisor associations
  fastify.get('/analytics/workers', async (request) => {
    const orgId = request.user.orgId;
    const { from, to } = request.query;

    const dateFilter = {};
    if (from) dateFilter.gte = istDayStart(from);
    if (to) dateFilter.lte = istDayEnd(to);
    // Aggregated in the database: loading every linked record (all history by
    // default) used ~160 MiB per request and OOM-killed the API under load.
    return getWorkerPerformance(prisma, orgId, dateFilter);
  });

  // Location cleaning history
  fastify.get('/analytics/locations', async (request) => {
    const orgId = request.user.orgId;
    const { from, to } = request.query;

    const dateFilter = {};
    if (from) dateFilter.gte = istDayStart(from);
    if (to) dateFilter.lte = istDayEnd(to);

    const locations = await prisma.location.findMany({
      where: { orgId, isActive: true },
      select: {
        id: true, name: true, type: true,
        // Counted in the database (no dates = all history), and only this hospital's records.
        _count: { select: { cleaningRecords: { where: { orgId, cleanedAt: dateFilter } } } },
        cleaningSchedules: {
          select: { frequency: true, shifts: true }
        }
      },
      orderBy: [{ type: 'asc' }, { name: 'asc' }]
    });

    return locations.map(l => ({
      id: l.id,
      name: l.name,
      type: l.type,
      cleaningCount: l._count.cleaningRecords,
      schedule: l.cleaningSchedules[0] || null
    }));
  });

  // Supervisor activity + attendance stats
  fastify.get('/analytics/supervisors', async (request) => {
    const orgId = request.user.orgId;
    const { from, to } = request.query;

    const dateFilter = {};
    if (from) dateFilter.gte = istDayStart(from);
    if (to) dateFilter.lte = istDayEnd(to);

    const supervisors = await prisma.user.findMany({
      where: { orgId, role: 'SUPERVISOR', isActive: true },
      select: {
        id: true, name: true, email: true,
        linkedWorkerProfile: { select: { id: true } },
        // Counted in the database, and only this hospital's records (a moved supervisor's
        // records stay with the hospital that holds them).
        _count: { select: { cleaningRecords: { where: { orgId, cleanedAt: dateFilter } } } }
      },
      orderBy: { name: 'asc' }
    });

    // Gather attendance for linked workers (Attendance.date is @db.Date: UTC midnight of the India date, bug R1)
    const attDateFilter = {};
    if (from) attDateFilter.gte = dateKeyToUtcMidnight(from);
    if (to) attDateFilter.lte = dateKeyToUtcMidnight(to);

    const linkedWorkerIds = supervisors
      .filter(s => s.linkedWorkerProfile)
      .map(s => s.linkedWorkerProfile.id);

    let attByWorker = {};
    if (linkedWorkerIds.length > 0) {
      const attRecords = await prisma.attendance.findMany({
        where: {
          orgId,
          workerId: { in: linkedWorkerIds },
          ...(Object.keys(attDateFilter).length ? { date: attDateFilter } : {})
        },
        select: { workerId: true, status: true, date: true }
      });
      // Deduplicate per worker per day (shared best-status rule)
      const dayBest = {};
      for (const r of attRecords) {
        const dk = r.date.toISOString().split('T')[0];
        const key = r.workerId + '|' + dk;
        dayBest[key] = { workerId: r.workerId, date: r.date, status: pickBestStatus(dayBest[key] && dayBest[key].status, r.status) };
      }
      for (const r of Object.values(dayBest)) {
        if (!attByWorker[r.workerId]) attByWorker[r.workerId] = { present: 0, absent: 0, leave: 0, halfDay: 0, total: 0 };
        const s = attByWorker[r.workerId];
        s.total++;
        if (r.status === 'PRESENT') s.present++;
        else if (r.status === 'ABSENT') s.absent++;
        else if (r.status === 'LEAVE') s.leave++;
        else if (r.status === 'HALF_DAY') s.halfDay++;
      }

      // Effective attendance: ended business days with no record count as
      // ABSENT (R1–R4). Only possible when the caller supplied a date range —
      // without bounds there is no calendar to reason about.
      if (from && to) {
        const supCal = await calculateCalendar(orgId, istDayStart(from), istDayStart(to));
        const supPop = await resolveExpectedPopulation(orgId, {
          workerIds: linkedWorkerIds, observedWorkerIds: linkedWorkerIds
        });
        const bestMap = new Map();
        const lastSeen = new Map();
        for (const r of Object.values(dayBest)) {
          const dk = r.date.toISOString().split('T')[0];
          bestMap.set(r.workerId + '|' + dk, r.status);
          const prev = lastSeen.get(r.workerId);
          if (!prev || dk > prev) lastSeen.set(r.workerId, dk);
        }
        const resolveSup = await effectiveStatusResolver(orgId, {
          calendar: supCal, population: supPop, markedByWorkerDay: bestMap,
          todayStr: getISTDateStr(), lastSeenByWorker: lastSeen
        });
        for (const wid of linkedWorkerIds) {
          for (const dk of supCal.forWorker(wid).businessDates) { // the person's own weekly off
            const eff = resolveSup(wid, dk);
            if (!eff.isAutoAbsent) continue;
            if (!attByWorker[wid]) attByWorker[wid] = { present: 0, absent: 0, leave: 0, halfDay: 0, total: 0 };
            attByWorker[wid].absent++;
            attByWorker[wid].total++;
          }
        }
      }
    }

    return supervisors.map(s => {
      const wid = s.linkedWorkerProfile?.id;
      const att = wid ? (attByWorker[wid] || { present: 0, absent: 0, leave: 0, halfDay: 0, total: 0 }) : null;
      return {
        id: s.id,
        name: s.name,
        email: s.email,
        recordCount: s._count.cleaningRecords,
        attendance: att
      };
    }).sort((a, b) => b.recordCount - a.recordCount);
  });

  // Overdue cleaning detection
  // Compares required shifts from CleaningSchedule against today's CleaningRecords
  fastify.get('/analytics/overdue', async (request) => {
    const orgId = request.user.orgId;
    const { date } = request.query;

    // Target date — defaults to today (IST)
    const targetDateStr = date || istToday();
    const dayStart = istDayStart(targetDateStr);
    const dayEnd = istDayEnd(targetDateStr);

    // Determine which shifts should be considered overdue by current IST time
    // Only flag shifts whose window has passed (avoids false positives for future shifts)
    const isToday = targetDateStr === istToday();

    // Fetch org shift config for accurate shift windows
    const odConfigs = roundTimes(await prisma.shiftConfig.findMany({ where: { orgId } }));

    const nowMinsOd = istHourMin();
    function isShiftOverdue(shift) {
      if (!isToday) return true; // past dates: all shifts overdue
      if (shift === 'GENERAL') return nowMinsOd >= 23 * 60; // end of day
      const c = odConfigs[shift];
      if (!c) return false;
      const endMins = c.endHour * 60 + c.endMin;
      const startMins = c.startHour * 60 + c.startMin;
      if (endMins > startMins) {
        // Normal range: overdue once past end time
        return nowMinsOd >= endMins;
      } else {
        // Overnight range (e.g. 22-6): overdue once past end time (next day morning)
        // At 7AM, NIGHT (22-6) is overdue. At 5AM, NIGHT is still active.
        return nowMinsOd >= endMins && nowMinsOd < startMins;
      }
    }

    // 1. Fetch all active schedules for this org with location info
    //    Single query — filtered at DB level for performance
    const schedules = await prisma.cleaningSchedule.findMany({
      where: { orgId, isActive: true },
      select: {
        locationId: true,
        shifts: true,
        frequency: true,
        location: {
          select: {
            id: true, name: true, type: true, qrCode: true, isActive: true,
            parent: { select: { id: true, name: true, type: true } }
          }
        }
      }
    });

    // Filter to active locations only
    const activeSchedules = schedules.filter(s => s.location.isActive);
    if (activeSchedules.length === 0) return { overdue: [], summary: { total: 0, checked: 0 } };

    // 2. Fetch all cleaning records for these locations on the target date
    //    Single bulk query with orgId + date range index
    const locationIds = activeSchedules.map(s => s.locationId);
    // Today, a night round is checked against the night that ended this morning (bug N5).
    const rounds = isToday ? todaysRounds(odConfigs, dayStart, dayStart) : { from: dayStart, counts: () => true };

    const records = (await prisma.cleaningRecord.findMany({
      where: {
        orgId,
        locationId: { in: locationIds },
        cleanedAt: { gte: rounds.from, lte: dayEnd }
      },
      select: {
        locationId: true,
        shift: true,
        cleanedAt: true,
        supervisorId: true, extraReason: true,
        supervisor: { select: { id: true, name: true } }
      }
    })).filter(rounds.counts);

    // 3. Build a lookup: locationId → Set of completed shifts + last record info
    const completedMap = new Map();
    for (const rec of records) {
      if (!completedMap.has(rec.locationId)) {
        completedMap.set(rec.locationId, { shifts: new Set(), lastRecord: null });
      }
      const entry = completedMap.get(rec.locationId);
      if (!rec.extraReason) entry.shifts.add(rec.shift);
      if (!entry.lastRecord || rec.cleanedAt > entry.lastRecord.cleanedAt) {
        entry.lastRecord = rec;
      }
    }

    // 4. Compare required vs completed and build overdue list
    const overdue = [];
    const vac = await vacantRounds(orgId, dayStart, dayEnd);
    const weekly = await weeklyRounds(orgId, dayStart, dayEnd);
    let vacantCount = 0; // ended rounds left out because the room was vacant

    for (const schedule of activeSchedules) {
      const completed = completedMap.get(schedule.locationId);
      const completedShifts = completed ? completed.shifts : new Set();

      for (const requiredShift of schedule.shifts) {
        if (completedShifts.has(requiredShift)) continue;
        if (!isShiftOverdue(requiredShift)) continue;
        if (weekly.notDue(schedule.locationId, targetDateStr, requiredShift)) continue; // weekly room cleaned this week (bug R4)
        if (vac.isVacant(schedule.locationId, targetDateStr, requiredShift)) { vacantCount++; continue; }

        overdue.push({
          location: schedule.location,
          missingShift: requiredShift,
          scheduledFrequency: schedule.frequency,
          lastCleaningAt: completed?.lastRecord?.cleanedAt || null,
          lastSupervisor: completed?.lastRecord?.supervisor || null,
          date: targetDateStr
        });
      }
    }

    // Sort: by location type, then name for consistent display
    overdue.sort((a, b) =>
      a.location.type.localeCompare(b.location.type) ||
      a.location.name.localeCompare(b.location.name) ||
      a.missingShift.localeCompare(b.missingShift)
    );

    return {
      overdue,
      summary: {
        total: overdue.length,
        checked: activeSchedules.length,
        date: targetDateStr,
        ...(vac.any ? { vacant: vacantCount } : {}),
        byShift: {
          MORNING: overdue.filter(o => o.missingShift === 'MORNING').length,
          AFTERNOON: overdue.filter(o => o.missingShift === 'AFTERNOON').length,
          EVENING: overdue.filter(o => o.missingShift === 'EVENING').length,
          NIGHT: overdue.filter(o => o.missingShift === 'NIGHT').length,
          GENERAL: overdue.filter(o => o.missingShift === 'GENERAL').length
        }
      }
    };
  });

  // Problem locations — combines overdue, flagged records, and tickets
  fastify.get('/analytics/problem-locations', async (request) => {
    const orgId = request.user.orgId;
    const { days } = request.query;

    const lookbackDays = Math.min(parseInt(days) || 7, 90);
    const sinceIST = new Date(istNow().getTime() - lookbackDays * 86400000);
    const sinceStr = sinceIST.toISOString().split('T')[0];
    const since = istDayStart(sinceStr);

    // 3 parallel queries across the lookback window
    const [flaggedRecords, openTickets, schedules] = await Promise.all([
      // Flagged cleaning records
      prisma.cleaningRecord.findMany({
        where: { orgId, status: 'FLAGGED', cleanedAt: { gte: since } },
        select: { locationId: true, cleanedAt: true }
      }),
      // Open/in-progress tickets
      prisma.ticket.findMany({
        where: { orgId, status: { in: ['OPEN', 'IN_PROGRESS'] }, createdAt: { gte: since } },
        select: { locationId: true, priority: true, createdAt: true }
      }),
      // Active schedules (for overdue calculation)
      prisma.cleaningSchedule.findMany({
        where: { orgId, isActive: true },
        select: { locationId: true, shifts: true }
      })
    ]);

    // Count overdue shifts for today (IST)
    const todayStr = istToday();
    const todayStart = istDayStart(todayStr);
    const todayEnd = istDayEnd(todayStr);
    const nowMins = istHourMin();

    // Use org shift config for accurate cutoffs (consistent with overdue endpoint)
    const shiftCfgRows = await prisma.shiftConfig.findMany({ where: { orgId } });
    // Unlike the other screens, an unsaved General round here runs 6:00-23:00.
    const OD_DEFAULTS = { ...DEFAULT_ROUND_TIMES, GENERAL: { startHour: 6, startMin: 0, endHour: 23, endMin: 0 } };
    const shiftCfg = { ...OD_DEFAULTS };
    for (const r of shiftCfgRows) {
      shiftCfg[r.shift] = { startHour: r.startHour, startMin: r.startMin, endHour: r.endHour, endMin: r.endMin };
    }
    function shiftEndMins(shift) {
      const c = shiftCfg[shift] || OD_DEFAULTS.GENERAL;
      return c.endHour * 60 + (c.endMin || 0);
    }

    const scheduledLocationIds = schedules.map(s => s.locationId);
    // A night round is checked against the night that ended this morning (bug N5).
    const rounds = todaysRounds(shiftCfg, todayStart, todayStart);
    let todayRecords = [];
    if (scheduledLocationIds.length > 0) {
      todayRecords = (await prisma.cleaningRecord.findMany({
        where: { orgId, extraReason: null, locationId: { in: scheduledLocationIds }, cleanedAt: { gte: rounds.from, lte: todayEnd } },
        select: { locationId: true, shift: true, cleanedAt: true }
      })).filter(rounds.counts);
    }

    const completedToday = new Map();
    for (const rec of todayRecords) {
      if (!completedToday.has(rec.locationId)) completedToday.set(rec.locationId, new Set());
      completedToday.get(rec.locationId).add(rec.shift);
    }

    // Build score per location
    const scoreMap = new Map();

    function getEntry(locationId) {
      if (!scoreMap.has(locationId)) {
        scoreMap.set(locationId, { flaggedCount: 0, ticketCount: 0, overdueShifts: 0, urgentTickets: 0, score: 0 });
      }
      return scoreMap.get(locationId);
    }

    for (const rec of flaggedRecords) {
      getEntry(rec.locationId).flaggedCount++;
    }

    for (const ticket of openTickets) {
      const entry = getEntry(ticket.locationId);
      entry.ticketCount++;
      if (ticket.priority === 'HIGH' || ticket.priority === 'URGENT') entry.urgentTickets++;
    }

    const vac = await vacantRounds(orgId, todayStart, todayEnd);
    const weekly = await weeklyRounds(orgId, todayStart, todayEnd);
    for (const schedule of schedules) {
      const done = completedToday.get(schedule.locationId) || new Set();
      let missed = 0;
      for (const shift of schedule.shifts) {
        if (!done.has(shift) && nowMins >= shiftEndMins(shift) && !vac.isVacant(schedule.locationId, todayStr, shift) && !weekly.notDue(schedule.locationId, todayStr, shift)) missed++;
      }
      if (missed > 0) getEntry(schedule.locationId).overdueShifts = missed;
    }

    // Weighted score: overdue matters most, then flagged, then tickets, urgent tickets extra
    for (const entry of scoreMap.values()) {
      entry.score = (entry.overdueShifts * 10) + (entry.flaggedCount * 5) + (entry.urgentTickets * 4) + (entry.ticketCount * 2);
    }

    // Only include locations that actually have issues
    const problemIds = [...scoreMap.entries()].filter(([, e]) => e.score > 0).map(([id]) => id);
    if (problemIds.length === 0) return { locations: [], lookbackDays };

    // Fetch location details in one query
    const locations = await prisma.location.findMany({
      where: { id: { in: problemIds } },
      select: {
        id: true, name: true, type: true, qrCode: true,
        parent: { select: { id: true, name: true, type: true } }
      }
    });

    const locMap = new Map(locations.map(l => [l.id, l]));

    const ranked = problemIds.map(id => ({
      location: locMap.get(id),
      ...scoreMap.get(id)
    })).filter(r => r.location).sort((a, b) => b.score - a.score);

    return { locations: ranked, lookbackDays };
  });

  // Room status board — visual overview of all scannable locations' cleaning status
  // Excludes structural containers (BUILDING, FLOOR) — they don't get cleaned
  // Accepts optional ?date=YYYY-MM-DD (default: today) and ?shift=MORNING|AFTERNOON|EVENING|NIGHT|GENERAL (default: all)
  fastify.get('/analytics/room-status', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, shift } = request.query;

    // Validate date param
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (date && !dateRe.test(date)) return reply.code(400).send({ error: 'Invalid date format. Use YYYY-MM-DD.' });
    const validShifts = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];
    if (shift && !validShifts.includes(shift)) return reply.code(400).send({ error: 'Invalid shift. Use MORNING, AFTERNOON, EVENING, NIGHT, or GENERAL.' });

    // Determine target date range (IST)
    const targetDateStr = date || istToday();
    const dayStart = istDayStart(targetDateStr);
    const dayEnd = istDayEnd(targetDateStr);
    if (isNaN(dayStart.getTime())) return reply.code(400).send({ error: 'Invalid date value.' });
    const isToday = targetDateStr === istToday();

    // Fetch shift configs to know which shifts have started
    const shiftConfigs = roundTimes(await prisma.shiftConfig.findMany({ where: { orgId } }));

    // For past dates, all shifts are considered started/due
    // For today, check current IST time against shift windows
    const isFuture = dayStart > new Date();
    const boardNow = new Date();
    function hasShiftStarted(s) {
      if (isFuture) return false; // future dates: no shifts are due yet
      if (!isToday) return true; // past dates: all shifts are finalized
      return !notStartedToday(shiftConfigs, s, targetDateStr, boardNow); // as the dashboard, PDF and AI
    }

    // Today, a night round shows the night running now, or the one that ended this morning (bug N5).
    const rounds = isToday ? todaysRounds(shiftConfigs, new Date(), dayStart) : { from: dayStart, counts: () => true };

    const locations = await prisma.location.findMany({
      where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } },
      select: {
        id: true, name: true, type: true,
        parent: { select: { name: true, sortOrder: true } },
        cleaningSchedules: { select: { shifts: true }, where: { isActive: true } },
        cleaningRecords: {
          where: { cleanedAt: { gte: rounds.from, lte: dayEnd } },
          select: { shift: true, cleanedAt: true, extraReason: true, supervisor: { select: { name: true } } },
          orderBy: { cleanedAt: 'desc' }
        }
      },
      orderBy: [{ parent: { sortOrder: 'asc' } }, { parent: { name: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }]
    });

    const vac = await vacantRounds(orgId, dayStart, dayEnd);
    const weekly = await weeklyRounds(orgId, dayStart, dayEnd);
    // The rooms empty at this moment and since when (today's board only; the rooms the dashboard's
    // "vacant now" counts). Shown beside the cleaning status, which it does not change: a room
    // cleaned this morning and empty since noon is "Cleaned" and "vacant now" (owner review 29 Dec 2026).
    const emptySince = new Map();
    if (vac.any && isToday) {
      const open = await prisma.roomVacancy.findMany({ where: { orgId, occupiedAt: null, rejectedAt: null }, select: { locationId: true, vacantAt: true }, orderBy: { vacantAt: 'asc' } });
      for (const v of open) if (!emptySince.has(v.locationId)) emptySince.set(v.locationId, v.vacantAt);
    }

    return locations.map(loc => {
      loc.cleaningRecords = loc.cleaningRecords.filter(rounds.counts);
      let requiredShifts = loc.cleaningSchedules[0]?.shifts || [];
      let completedShifts = loc.cleaningRecords.filter(r => !r.extraReason).map(r => r.shift);

      // If shift filter is active, narrow to that single shift
      if (shift) {
        requiredShifts = requiredShifts.includes(shift) ? [shift] : [];
        completedShifts = completedShifts.filter(s => s === shift);
      }

      // Rounds the room was vacant for (and not cleaned) are not required.
      const vacantShifts = vac.shifts(loc.id, targetDateStr, requiredShifts, s => completedShifts.includes(s));
      if (vacantShifts.length) requiredShifts = requiredShifts.filter(s => !vacantShifts.includes(s));
      // A weekly room cleaned earlier this week is not due on this day (bug R4).
      const notDueShifts = weekly.shifts(loc.id, targetDateStr, requiredShifts, s => completedShifts.includes(s));
      if (notDueShifts.length) requiredShifts = requiredShifts.filter(s => !notDueShifts.includes(s));

      // Only evaluate shifts that have already started
      const dueShifts = requiredShifts.filter(s => hasShiftStarted(s));
      const allDueDone = dueShifts.length > 0 && dueShifts.every(s => completedShifts.includes(s));
      const someDueDone = !allDueDone && dueShifts.some(s => completedShifts.includes(s));
      const hasAnyDone = completedShifts.length > 0;

      let status;
      if (requiredShifts.length === 0) {
        status = vacantShifts.length ? 'VACANT' : notDueShifts.length ? 'NOT_DUE' : 'NO_SCHEDULE';
      } else if (allDueDone && dueShifts.length === requiredShifts.length) {
        status = 'CLEANED';
      } else if (allDueDone && dueShifts.length < requiredShifts.length) {
        status = 'CLEANED';
      } else if (someDueDone || hasAnyDone) {
        status = 'PARTIAL';
      } else if (dueShifts.length > 0) {
        status = 'NOT_CLEANED';
      } else {
        status = 'UPCOMING';
      }

      // Find the last cleaning record relevant to the filter
      const filteredRecords = shift
        ? loc.cleaningRecords.filter(r => r.shift === shift)
        : loc.cleaningRecords;

      return {
        id: loc.id,
        name: loc.name,
        type: loc.type,
        parentName: loc.parent?.name || null,
        status,
        requiredShifts,
        dueShifts,
        completedShifts,
        ...(vac.any ? { vacantShifts, vacantNow: emptySince.has(loc.id), vacantSince: emptySince.get(loc.id) || null } : {}),
        ...(weekly.any ? { notDueShifts } : {}),
        lastCleanedAt: filteredRecords[0]?.cleanedAt || null,
        lastSupervisor: filteredRecords[0]?.supervisor?.name || null
      };
    });
  });

  // ── Comprehensive report for analytics page (period-based) ──
  // Accepts ?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Returns: summary, cleaning by shift, location breakdown, ticket stats, top workers, top supervisors
  fastify.get('/analytics/report', heavyGate.longPeriodOptions, async (request, reply) => {
    const orgId = request.user.orgId;
    const { from, to } = request.query;

    // Default: today — validate date format
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (from && !dateRe.test(from)) return reply.code(400).send({ error: 'Invalid from date format. Use YYYY-MM-DD.' });
    if (to && !dateRe.test(to)) return reply.code(400).send({ error: 'Invalid to date format. Use YYYY-MM-DD.' });
    const periodStartStr = from || istToday();
    const periodEndStr = to || istToday();
    const periodStart = istDayStart(periodStartStr);
    const periodEnd = istDayEnd(periodEndStr);
    if (isNaN(periodStart.getTime()) || isNaN(periodEnd.getTime())) return reply.code(400).send({ error: 'Invalid date value.' });
    if (periodStart > periodEnd) return reply.code(400).send({ error: 'from date must be before or equal to to date.' });
    // Every room is looped over every day below, on the thread all hospitals share (bug R16).
    if (Math.round((periodEnd - periodStart) / 86400000) > 366) return reply.code(400).send({ error: 'Choose a period of up to 366 days.' });

    // Calculate days in period (minimum 1 for single-day)
    const periodMs = periodEnd - periodStart;
    const daysInPeriod = Math.max(1, Math.round(periodMs / (1000 * 60 * 60 * 24)));

    // C1 FIX: For single-day periods, previous period = the day before (not same day)
    const prevDuration = Math.max(periodMs, 86400000); // at least 1 day
    const prevEnd = new Date(periodStart.getTime() - 1);
    const prevStartDate = new Date(prevEnd.getTime() - prevDuration + 1);
    const prevStartStr = new Date(prevStartDate.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
    const prevEndStr = new Date(prevEnd.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
    const prevStart = istDayStart(prevStartStr);

    // All parallel queries
    const [
      cleaningRecords,
      prevCleaningCount,
      prevFlaggedCount,
      tickets,
      prevTicketCount,
      locations,
      workers,
      supervisors,
      scheduleCount,
      floorCoverage
    ] = await Promise.all([
      // Current period cleaning records
      prisma.cleaningRecord.findMany({
        where: { orgId, cleanedAt: { gte: periodStart, lte: periodEnd } },
        // Scalars only: nested location/supervisor/workers objects per record
        // made long periods ("This Year") OOM the API. Worker and supervisor
        // rankings are aggregated separately below.
        select: {
          id: true, shift: true, status: true, cleanedAt: true, extraReason: true,
          locationId: true, supervisorId: true,
          _count: { select: { images: true } }
        }
      }),
      // Previous period count for comparison
      prisma.cleaningRecord.count({
        where: { orgId, cleanedAt: { gte: prevStart, lte: prevEnd } }
      }),
      // Previous period flagged count
      prisma.cleaningRecord.count({
        where: { orgId, cleanedAt: { gte: prevStart, lte: prevEnd }, status: 'FLAGGED' }
      }),
      // Current period tickets
      prisma.ticket.findMany({
        where: { orgId, createdAt: { gte: periodStart, lte: periodEnd } },
        select: {
          id: true, title: true, priority: true, status: true, source: true,
          issueType: true, createdAt: true, resolvedAt: true,
          locationId: true,
          location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } }
        }
      }),
      // Previous period ticket count
      prisma.ticket.count({
        where: { orgId, createdAt: { gte: prevStart, lte: prevEnd } }
      }),
      // All active cleanable locations
      prisma.location.findMany({
        where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } },
        select: {
          id: true, name: true, type: true,
          parent: { select: { name: true } },
          cleaningSchedules: { select: { shifts: true, frequency: true }, where: { isActive: true } }
        }
      }),
      // Active workers
      prisma.worker.findMany({
        where: { orgId, isActive: true },
        select: { id: true, name: true, employeeId: true }
      }),
      // Active supervisors
      prisma.user.findMany({
        where: { orgId, role: 'SUPERVISOR', isActive: true },
        select: { id: true, name: true }
      }),
      // Total active schedules
      prisma.cleaningSchedule.count({ where: { orgId, isActive: true } }),
      buildFloorCoverageSummary(orgId, periodStart, periodEnd)
    ]);

    // ── Summary ──
    const totalRecords = cleaningRecords.length;
    const flaggedRecords = cleaningRecords.filter(r => r.status === 'FLAGGED').length;
    const totalImages = cleaningRecords.reduce((s, r) => s + r._count.images, 0);
    const changePercent = prevCleaningCount > 0 ? Math.round((totalRecords - prevCleaningCount) / prevCleaningCount * 100) : (totalRecords > 0 ? 100 : 0);
    const flaggedRate = totalRecords > 0 ? Math.round(flaggedRecords / totalRecords * 1000) / 10 : 0;
    const prevFlaggedRate = prevCleaningCount > 0 ? Math.round(prevFlaggedCount / prevCleaningCount * 1000) / 10 : 0;
    const avgPerDay = daysInPeriod > 0 ? Math.round(totalRecords / daysInPeriod * 10) / 10 : 0;

    // ── By Shift ──
    const byShift = {};
    for (const r of cleaningRecords) {
      byShift[r.shift] = (byShift[r.shift] || 0) + 1;
    }

    // ── Daily trend within period ──
    const dayMap = new Map();
    // Per-shift daily trend: { date → { MORNING: N, AFTERNOON: N, ... } }
    const shiftDayMap = new Map();
    for (const r of cleaningRecords) {
      const day = new Date(r.cleanedAt.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
      dayMap.set(day, (dayMap.get(day) || 0) + 1);
      if (!shiftDayMap.has(day)) shiftDayMap.set(day, {});
      const sd = shiftDayMap.get(day);
      sd[r.shift] = (sd[r.shift] || 0) + 1;
    }
    // Fill all days in range (iterate IST dates)
    const trend = [];
    const shiftTrend = [];
    const allDates = [];
    { let cur = periodStartStr; while (cur <= periodEndStr) { allDates.push(cur); const nd = new Date(istDayStart(cur).getTime() + 86400000 + IST_OFFSET_MS); cur = nd.toISOString().split('T')[0]; } }
    for (const key of allDates) {
      trend.push({ date: key, count: dayMap.get(key) || 0 });
      const sd = shiftDayMap.get(key) || {};
      shiftTrend.push({
        date: key,
        MORNING: sd.MORNING || 0,
        AFTERNOON: sd.AFTERNOON || 0,
        EVENING: sd.EVENING || 0,
        NIGHT: sd.NIGHT || 0,
        GENERAL: sd.GENERAL || 0
      });
    }

    // ── Shift completion rates (required vs done per shift across period) ──
    // Compute how many location-days each shift was required vs completed
    const shiftCompletionData = { MORNING: { required: 0, done: 0 }, AFTERNOON: { required: 0, done: 0 }, EVENING: { required: 0, done: 0 }, NIGHT: { required: 0, done: 0 }, GENERAL: { required: 0, done: 0 } };

    // ── Location breakdown ──
    const locRecordMap = new Map();
    // Also build per-location per-day per-shift lookup for shift completion rates
    const locDayShiftMap = new Map(); // locationId|date → Set of shifts
    for (const r of cleaningRecords) {
      if (!locRecordMap.has(r.locationId)) locRecordMap.set(r.locationId, []);
      locRecordMap.get(r.locationId).push(r.shift);
    }
    // A round is done on the day it belongs to: a night cleaned at 01:00 is the night before (a
    // cleaned night read as missed). The last night's part after midnight lies beyond the period.
    const reportTimes = await orgRoundTimes(prisma, orgId);
    const lastNight = await prisma.cleaningRecord.findMany({
      where: { orgId, shift: 'NIGHT', extraReason: null, cleanedAt: { gt: periodEnd, lte: new Date(periodEnd.getTime() + 12 * 3600000) } },
      select: { locationId: true, shift: true, cleanedAt: true, extraReason: true }
    });
    for (const r of cleaningRecords.concat(lastNight)) {
      const key = r.locationId + '|' + roundDay(reportTimes, r.shift, r.cleanedAt);
      if (!locDayShiftMap.has(key)) locDayShiftMap.set(key, new Set());
      if (!r.extraReason) locDayShiftMap.get(key).add(r.shift);
    }

    // Vacant rooms: a round the room was vacant for at its start, and not cleaned, is not
    // required. Weekly rooms cannot be marked vacant.
    const vac = await vacantRounds(orgId, periodStart, periodEnd, true);
    const vacantByLoc = new Map(); // locationId → vacant rounds in the period
    const doneByLoc = new Map(); // locationId → required rounds that were done (bug R5)
    // Rounds not started yet (today's later rounds, future days) are not required (bug R2).
    const upcomingByLoc = new Map();
    const reportNow = new Date();
    // Today's night begins this evening, also when it is 02:00 now (that is last night, yesterday's).
    const notStarted = (s, dateKey) => roundState(reportTimes, s, dateKey, reportNow) === 'upcoming' || reportNow < nightOf(reportTimes, s, dateKey)?.from;

    // Compute shift completion rates across all locations and days
    for (const loc of locations) {
      const schedule = loc.cleaningSchedules[0];
      const requiredShifts = schedule ? schedule.shifts : [];
      const frequency = schedule ? schedule.frequency : null;
      if (requiredShifts.length === 0) continue;

      const loopDays = frequency === 'WEEKLY' ? Math.max(1, Math.ceil(daysInPeriod / 7)) : daysInPeriod;
      for (const s of requiredShifts) {
        if (shiftCompletionData[s]) shiftCompletionData[s].required += loopDays;
      }

      // Count how many location-day-shift combos were completed
      // For WEEKLY schedules, only count up to 1 per week (7-day window)
      if (frequency === 'WEEKLY') {
        const weekDone = {}; // shift → Set of week indices where at least one record exists
        let dayIdx = 0;
        for (const dateKey of allDates) {
          const completedShifts = locDayShiftMap.get(loc.id + '|' + dateKey);
          if (completedShifts) {
            const weekNum = Math.floor(dayIdx / 7);
            for (const s of requiredShifts) {
              if (completedShifts.has(s) && shiftCompletionData[s]) {
                if (!weekDone[s]) weekDone[s] = new Set();
                weekDone[s].add(weekNum);
              }
            }
          }
          dayIdx++;
        }
        for (const s of requiredShifts) {
          if (shiftCompletionData[s] && weekDone[s]) {
            shiftCompletionData[s].done += weekDone[s].size;
            doneByLoc.set(loc.id, (doneByLoc.get(loc.id) || 0) + weekDone[s].size);
          }
        }
      } else {
        for (const dateKey of allDates) {
          const completedShifts = locDayShiftMap.get(loc.id + '|' + dateKey);
          if (completedShifts) {
            for (const s of requiredShifts) {
              if (completedShifts.has(s) && shiftCompletionData[s]) {
                shiftCompletionData[s].done++;
                doneByLoc.set(loc.id, (doneByLoc.get(loc.id) || 0) + 1);
              }
            }
          }
          const upcomingShifts = requiredShifts.filter(s => !(completedShifts && completedShifts.has(s)) && notStarted(s, dateKey));
          for (const s of upcomingShifts) {
            upcomingByLoc.set(loc.id, (upcomingByLoc.get(loc.id) || 0) + 1);
            if (shiftCompletionData[s]) shiftCompletionData[s].required--;
          }
          for (const s of vac.shifts(loc.id, dateKey, requiredShifts.filter(s => !upcomingShifts.includes(s)), x => !!completedShifts && completedShifts.has(x))) {
            vacantByLoc.set(loc.id, (vacantByLoc.get(loc.id) || 0) + 1);
            if (!shiftCompletionData[s]) continue;
            shiftCompletionData[s].required--;
            shiftCompletionData[s].vacant = (shiftCompletionData[s].vacant || 0) + 1;
          }
        }
      }
    }

    // Build ticket count map for O(1) lookup instead of O(locations×tickets)
    const ticketCountByLoc = new Map();
    for (const t of tickets) {
      ticketCountByLoc.set(t.locationId, (ticketCountByLoc.get(t.locationId) || 0) + 1);
    }

    // C2 FIX: Account for schedule frequency when calculating expected cleanings
    const locationBreakdown = locations.map(loc => {
      const schedule = loc.cleaningSchedules[0];
      const requiredShifts = schedule ? schedule.shifts : [];
      const frequency = schedule ? schedule.frequency : null;
      const expectedPerDay = requiredShifts.length;

      // Adjust expected count based on frequency
      let expectedTotal;
      if (expectedPerDay === 0) {
        expectedTotal = 0;
      } else if (frequency === 'WEEKLY') {
        expectedTotal = expectedPerDay * Math.max(1, Math.ceil(daysInPeriod / 7));
      } else {
        // DAILY (default) or other frequencies
        expectedTotal = expectedPerDay * daysInPeriod;
      }
      const vacant = vacantByLoc.get(loc.id) || 0;
      expectedTotal = Math.max(0, expectedTotal - vacant - (upcomingByLoc.get(loc.id) || 0));

      const actualRecords = locRecordMap.get(loc.id) || [];
      // Completion counts required rounds that were done, not every record: a second record in
      // a round, or one in a round the room is not scheduled for, adds nothing (bug R5).
      const done = doneByLoc.get(loc.id) || 0;
      const completionRate = expectedTotal > 0 ? Math.min(100, Math.round(done / expectedTotal * 100)) : (actualRecords.length > 0 ? 100 : null);

      return {
        id: loc.id,
        name: loc.name,
        type: loc.type,
        parentName: loc.parent?.name || null,
        cleaned: actualRecords.length,
        done,
        expected: expectedTotal,
        ...(vac.any ? { vacant } : {}),
        completionRate,
        tickets: ticketCountByLoc.get(loc.id) || 0,
        hasSchedule: requiredShifts.length > 0
      };
    }).sort((a, b) => ((a.completionRate ?? 999) - (b.completionRate ?? 999)) || a.name.localeCompare(b.name)); // equal entries by name (bug R12)

    // Overall completion rate across all scheduled locations
    const totalExpected = locationBreakdown.reduce((s, l) => s + l.expected, 0);
    const totalCleaned = locationBreakdown.reduce((s, l) => s + l.done, 0); // required rounds done
    const overallCompletionRate = totalExpected > 0 ? Math.round(totalCleaned / totalExpected * 100) : null;

    // ── Ticket stats ──
    const ticketsByPriority = {};
    const ticketsByStatus = {};
    const ticketsBySource = { INTERNAL: 0, PUBLIC: 0 };
    const ticketsByIssueType = {};
    const ticketsByLocation = new Map();
    let resolvedCount = 0, resolutionTotal = 0;

    for (const t of tickets) {
      ticketsByPriority[t.priority] = (ticketsByPriority[t.priority] || 0) + 1;
      ticketsByStatus[t.status] = (ticketsByStatus[t.status] || 0) + 1;
      ticketsBySource[t.source || 'INTERNAL'] = (ticketsBySource[t.source || 'INTERNAL'] || 0) + 1;
      if (t.issueType) ticketsByIssueType[t.issueType] = (ticketsByIssueType[t.issueType] || 0) + 1;

      if (!ticketsByLocation.has(t.locationId)) {
        ticketsByLocation.set(t.locationId, { name: (t.location.parent?.name ? t.location.parent.name + ' → ' : '') + t.location.name, count: 0 });
      }
      ticketsByLocation.get(t.locationId).count++;

      // Resolved now: a complaint the patient rejected is open again and is not counted (bug T6).
      if (t.resolvedAt && (t.status === 'RESOLVED' || t.status === 'CLOSED')) {
        resolvedCount++;
        resolutionTotal += (new Date(t.resolvedAt) - new Date(t.createdAt));
      }
    }
    const avgResolutionMs = resolvedCount > 0 ? Math.round(resolutionTotal / resolvedCount) : 0;

    // Equal entries by name, so they keep their place between page loads (bug R12).
    const ticketLocations = [...ticketsByLocation.values()].sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name)).slice(0, 10);

    // ── Worker performance (with quality metrics), aggregated in the database ──
    const workerRows = await prisma.$queryRaw`
      SELECT w.id, w.name,
             COUNT(*)::int AS records,
             (COUNT(*) FILTER (WHERE cr.status = 'FLAGGED'))::int AS flagged,
             COALESCE(SUM(ic.n), 0)::int AS images
      FROM "CleaningRecord" cr
      JOIN "_CleaningRecordToWorker" l ON l."A" = cr.id
      JOIN "Worker" w ON w.id = l."B"
      -- Photos of this hospital's records in the period only, not of every hospital (R20).
      LEFT JOIN LATERAL (SELECT COUNT(*) AS n FROM "CleaningImage" ci WHERE ci."cleaningRecordId" = cr.id) ic ON true
      WHERE cr."orgId" = ${orgId} AND cr."cleanedAt" >= ${periodStart} AND cr."cleanedAt" <= ${periodEnd}
      GROUP BY w.id, w.name
      ORDER BY records DESC, w.name ASC, w.id ASC
      LIMIT 10`;
    const topWorkers = workerRows.map(w => ({
      ...w,
      flaggedRate: w.records > 0 ? Math.round(w.flagged / w.records * 1000) / 10 : 0,
      score: w.records - (w.flagged * 3)
    }));

    // ── Supervisor performance (with quality metrics) ──
    const supMap = new Map();
    for (const r of cleaningRecords) {
      if (!r.supervisorId) continue;
      if (!supMap.has(r.supervisorId)) supMap.set(r.supervisorId, { id: r.supervisorId, name: null, records: 0, flagged: 0 });
      const entry = supMap.get(r.supervisorId);
      entry.records++;
      if (r.status === 'FLAGGED') entry.flagged++;
    }
    const supNames = supMap.size > 0
      ? await prisma.user.findMany({ where: { id: { in: [...supMap.keys()] } }, select: { id: true, name: true } })
      : [];
    for (const u of supNames) supMap.get(u.id).name = u.name;
    const topSupervisors = [...supMap.values()].map(s => ({
      ...s,
      flaggedRate: s.records > 0 ? Math.round(s.flagged / s.records * 1000) / 10 : 0
    })).sort((a, b) => b.records - a.records || String(a.name).localeCompare(String(b.name))).slice(0, 10);

    return {
      period: { from: periodStartStr, to: periodEndStr, days: daysInPeriod },
      summary: {
        totalRecords,
        prevRecords: prevCleaningCount,
        changePercent,
        flaggedRecords,
        flaggedRate,
        prevFlaggedRate,
        totalImages,
        totalLocations: locations.length,
        scheduledLocations: scheduleCount,
        overallCompletionRate,
        ...(vac.any ? { vacantRounds: [...vacantByLoc.values()].reduce((s, n) => s + n, 0), cleanedRounds: totalCleaned, expectedRounds: totalExpected } : {}),
        avgPerDay,
        totalWorkers: workers.length,
        totalSupervisors: supervisors.length,
        totalTickets: tickets.length,
        prevTickets: prevTicketCount
      },
      byShift,
      shiftTrend,
      shiftCompletion: {
        MORNING: { ...shiftCompletionData.MORNING, rate: shiftCompletionData.MORNING.required > 0 ? Math.min(100, Math.round(shiftCompletionData.MORNING.done / shiftCompletionData.MORNING.required * 100)) : null },
        AFTERNOON: { ...shiftCompletionData.AFTERNOON, rate: shiftCompletionData.AFTERNOON.required > 0 ? Math.min(100, Math.round(shiftCompletionData.AFTERNOON.done / shiftCompletionData.AFTERNOON.required * 100)) : null },
        EVENING: { ...shiftCompletionData.EVENING, rate: shiftCompletionData.EVENING.required > 0 ? Math.min(100, Math.round(shiftCompletionData.EVENING.done / shiftCompletionData.EVENING.required * 100)) : null },
        NIGHT: { ...shiftCompletionData.NIGHT, rate: shiftCompletionData.NIGHT.required > 0 ? Math.min(100, Math.round(shiftCompletionData.NIGHT.done / shiftCompletionData.NIGHT.required * 100)) : null },
        GENERAL: { ...shiftCompletionData.GENERAL, rate: shiftCompletionData.GENERAL.required > 0 ? Math.min(100, Math.round(shiftCompletionData.GENERAL.done / shiftCompletionData.GENERAL.required * 100)) : null }
      },
      trend,
      locationBreakdown,
      ticketStats: {
        total: tickets.length,
        byPriority: ticketsByPriority,
        byStatus: ticketsByStatus,
        bySource: ticketsBySource,
        byIssueType: ticketsByIssueType,
        topLocations: ticketLocations,
        resolved: resolvedCount,
        avgResolutionHours: avgResolutionMs > 0 ? Math.round(avgResolutionMs / (1000 * 60 * 60) * 10) / 10 : null
      },
      floorCoverage: floorCoverage.floors,
      supervisorCoverage: floorCoverage.supervisors,
      topWorkers,
      topSupervisors
    };
  });

  // ── Room status heatmap — multi-day room status matrix ──
  // Returns per-location, per-day status for the given date range
  // GET /analytics/room-heatmap?from=YYYY-MM-DD&to=YYYY-MM-DD
  fastify.get('/analytics/room-heatmap', async (request, reply) => {
    const orgId = request.user.orgId;
    const { from, to } = request.query;

    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return reply.code(400).send({ error: 'from date required (YYYY-MM-DD).' });
    if (!to || !dateRe.test(to)) return reply.code(400).send({ error: 'to date required (YYYY-MM-DD).' });

    const periodStart = istDayStart(from);
    const periodEnd = istDayEnd(to);
    if (isNaN(periodStart.getTime()) || isNaN(periodEnd.getTime())) return reply.code(400).send({ error: 'Invalid date value.' });
    if (periodStart > periodEnd) return reply.code(400).send({ error: 'from date must be before or equal to to date.' });

    const daysInPeriod = Math.max(1, Math.round((periodEnd - periodStart) / (1000 * 60 * 60 * 24)));
    if (daysInPeriod > 90) return reply.code(400).send({ error: 'Maximum 90 days range.' });

    // Build list of IST dates
    const dates = [];
    { let cur = from; while (cur <= to) { dates.push(cur); const nd = new Date(istDayStart(cur).getTime() + 86400000 + IST_OFFSET_MS); cur = nd.toISOString().split('T')[0]; } }

    // Fetch all cleanable locations with their schedules
    const locations = await prisma.location.findMany({
      where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } },
      select: {
        id: true, name: true, type: true,
        parent: { select: { name: true } },
        cleaningSchedules: { select: { shifts: true }, where: { isActive: true } }
      },
      orderBy: [{ type: 'asc' }, { name: 'asc' }]
    });

    const locationIds = locations.map(l => l.id);

    // Fetch cleaning records for these locations in the date range
    const records = await prisma.cleaningRecord.findMany({
      where: {
        orgId,
        locationId: { in: locationIds },
        cleanedAt: { gte: periodStart, lte: periodEnd }, extraReason: null
      },
      select: { locationId: true, shift: true, cleanedAt: true }
    });

    // Build lookup: locationId → date → Set of completed shifts
    const recordMap = new Map();
    for (const r of records) {
      const dateKey = new Date(r.cleanedAt.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
      const locKey = r.locationId + '|' + dateKey;
      if (!recordMap.has(locKey)) recordMap.set(locKey, new Set());
      recordMap.get(locKey).add(r.shift);
    }

    const vac = await vacantRounds(orgId, periodStart, periodEnd);
    const weekly = await weeklyRounds(orgId, periodStart, periodEnd);
    const hmTimes = await orgRoundTimes(prisma, orgId);
    const hmNow = new Date();

    // Compute status per location per day
    const rows = locations.map(loc => {
      const requiredShifts = loc.cleaningSchedules[0]?.shifts || [];
      if (requiredShifts.length === 0) {
        return {
          id: loc.id,
          name: loc.name,
          type: loc.type,
          parentName: loc.parent?.name || null,
          days: dates.map(date => ({ date, status: 'NO_SCHEDULE', done: 0, required: 0 }))
        };
      }

      const days = dates.map(date => {
        const completedShifts = recordMap.get(loc.id + '|' + date) || new Set();
        // Only rounds that have started count (bug R2): today's later rounds and future days do not.
        const started = requiredShifts.filter(s => completedShifts.has(s) || roundState(hmTimes, s, date, hmNow) !== 'upcoming');
        const done = started.filter(s => completedShifts.has(s)).length;
        // Rounds the room was vacant for (and not cleaned) are not required.
        const vacantShifts = vac.shifts(loc.id, date, started, s => completedShifts.has(s));
        const vacant = vacantShifts.length;
        // A weekly room cleaned earlier that week is not due on this day (bug R4).
        const notDueShifts = weekly.shifts(loc.id, date, started, s => completedShifts.has(s));
        const required = started.length - vacant - notDueShifts.length;
        // Missed = a required round that has ended without a cleaning; one still running is not.
        const missed = started.some(s => !completedShifts.has(s) && !vacantShifts.includes(s) && !notDueShifts.includes(s) && roundState(hmTimes, s, date, hmNow) === 'ended');

        let status;
        if (required === 0) {
          status = started.length === 0 ? 'UPCOMING' : vacant ? 'VACANT' : 'NOT_DUE'; // nothing was required (yet)
        } else if (done === required) {
          status = 'CLEANED';
        } else if (done > 0) {
          status = 'PARTIAL';
        } else {
          status = missed ? 'NOT_CLEANED' : 'UPCOMING';
        }

        return vacant ? { date, status, done, required, vacant } : { date, status, done, required };
      });

      return {
        id: loc.id,
        name: loc.name,
        type: loc.type,
        parentName: loc.parent?.name || null,
        days
      };
    });

    // Compute summary score per location (ratio of red days) for sorting
    const scoredRows = rows.map(row => {
      const scheduled = row.days.filter(d => d.status !== 'NO_SCHEDULE' && d.status !== 'UPCOMING' && d.status !== 'VACANT' && d.status !== 'NOT_DUE');
      const redDays = scheduled.filter(d => d.status === 'NOT_CLEANED').length;
      const partialDays = scheduled.filter(d => d.status === 'PARTIAL').length;
      const score = scheduled.length > 0 ? Math.round((1 - (redDays + partialDays * 0.5) / scheduled.length) * 100) : 100;
      return { ...row, score };
    });

    return { dates, locations: scoredRows };
  });

  // ── Room history — single room's daily cleaning history ──
  // GET /analytics/room/:id/history?days=7
  fastify.get('/analytics/room/:id/history', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;
    const days = Math.min(parseInt(request.query.days) || 7, 90);

    // Verify location belongs to org
    const location = await prisma.location.findFirst({
      where: { id, orgId },
      select: {
        id: true, name: true, type: true,
        parent: { select: { name: true } },
        cleaningSchedules: { select: { shifts: true, frequency: true }, where: { isActive: true } }
      }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found.' });

    const sinceIST = new Date(istNow().getTime() - days * 86400000);
    const sinceStr = sinceIST.toISOString().split('T')[0];
    const since = istDayStart(sinceStr);

    // Fetch cleaning records for this location
    const records = await prisma.cleaningRecord.findMany({
      where: { locationId: id, orgId, cleanedAt: { gte: since } },
      select: {
        id: true, shift: true, cleanedAt: true, status: true, notes: true, extraReason: true,
        supervisor: { select: { name: true } },
        workers: { select: { name: true }, orderBy: { name: 'asc' } }, // a fixed order (seen once in CI)
        images: { select: { id: true } }
      },
      orderBy: [{ cleanedAt: 'desc' }, { id: 'asc' }] // equal times keep a fixed order (bug R12)
    });

    // Fetch active tickets for this location
    const activeTickets = await prisma.ticket.findMany({
      where: { locationId: id, orgId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      select: { id: true, title: true, priority: true, status: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], // equal times keep a fixed order (bug R12)
      take: 5
    });

    const requiredShifts = location.cleaningSchedules[0]?.shifts || [];

    // Build per-day breakdown
    const dailyMap = new Map();
    for (const r of records) {
      const dateKey = new Date(r.cleanedAt.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
      if (!dailyMap.has(dateKey)) dailyMap.set(dateKey, []);
      if (!r.extraReason) dailyMap.get(dateKey).push(r.shift);
    }

    const vac = await vacantRounds(orgId, since, new Date());
    const weekly = await weeklyRounds(orgId, since, new Date());
    const histTimes = await orgRoundTimes(prisma, orgId);
    const histNow = new Date();
    // The room's vacant periods in the window ("vacant 10:30 → occupied 15:10"), newest first.
    const vacancies = await prisma.roomVacancy.findMany({
      where: { orgId, locationId: id, OR: [{ occupiedAt: null }, { occupiedAt: { gte: since } }] },
      orderBy: { vacantAt: 'desc' }, take: 10,
      select: { id: true, vacantAt: true, occupiedAt: true, rejectedAt: true }
    });
    const dailyStatus = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(istNow().getTime() - i * 86400000);
      const dateKey = d.toISOString().split('T')[0];
      const completedShifts = dailyMap.get(dateKey) || [];
      // Only rounds that have started count (bug R2).
      const started = requiredShifts.filter(s => completedShifts.includes(s) || roundState(histTimes, s, dateKey, histNow) !== 'upcoming');
      const done = started.filter(s => completedShifts.includes(s)).length;
      // Rounds the room was vacant for (and not cleaned) are not required.
      const vacantShifts = vac.shifts(id, dateKey, started, s => completedShifts.includes(s));
      const vacant = vacantShifts.length;
      // A weekly room cleaned earlier that week is not due on this day (bug R4).
      const notDueShifts = weekly.shifts(id, dateKey, started, s => completedShifts.includes(s));
      const required = started.length - vacant - notDueShifts.length;
      // Missed = a required round that has ended without a cleaning; one still running is not.
      const missed = started.some(s => !completedShifts.includes(s) && !vacantShifts.includes(s) && !notDueShifts.includes(s) && roundState(histTimes, s, dateKey, histNow) === 'ended');

      let status;
      if (requiredShifts.length === 0) {
        status = 'NO_SCHEDULE';
      } else if (required === 0) {
        status = started.length === 0 ? 'UPCOMING' : vacant ? 'VACANT' : 'NOT_DUE'; // nothing was required (yet)
      } else if (done === required) {
        status = 'CLEANED';
      } else if (done > 0) {
        status = 'PARTIAL';
      } else {
        status = missed ? 'NOT_CLEANED' : 'UPCOMING';
      }

      dailyStatus.push({
        date: dateKey,
        status,
        completedShifts,
        requiredShifts,
        done,
        required,
        ...(vacant ? { vacant } : {})
      });
    }

    return {
      location: {
        id: location.id,
        name: location.name,
        type: location.type,
        parentName: location.parent?.name || null,
        schedule: location.cleaningSchedules[0] || null
      },
      dailyStatus,
      ...(vacancies.length ? { vacancies } : {}),
      recentRecords: records.slice(0, 10).map(r => ({
        id: r.id,
        shift: r.shift,
        cleanedAt: r.cleanedAt,
        status: r.status,
        supervisor: r.supervisor?.name || null,
        workers: r.workers.map(w => w.name),
        notes: r.notes,
        imageCount: r.images.length
      })),
      activeTickets,
      days
    };
  });

  // ── Cleaning images for a specific date, with shift filter ──
  // Returns cleaning records that have images for the specified date
  // Used by dashboard (photo gallery) and analytics (image review). Any past day: photos are kept.
  // GET /analytics/cleaning-images?date=YYYY-MM-DD&shift=MORNING|AFTERNOON|EVENING|NIGHT|GENERAL
  fastify.get('/analytics/cleaning-images', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, shift } = request.query;

    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!date || !dateRe.test(date)) {
      return reply.code(400).send({ error: 'date parameter required (YYYY-MM-DD).' });
    }

    const dayStart = istDayStart(date);
    const dayEnd = istDayEnd(date);
    if (isNaN(dayStart.getTime())) {
      return reply.code(400).send({ error: 'Invalid date value.' });
    }

    const where = {
      orgId,
      cleanedAt: { gte: dayStart, lte: dayEnd },
      images: { some: { imageUrl: { not: '' } } }
    };
    if (shift && ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'].includes(shift)) {
      where.shift = shift;
    }

    const records = await prisma.cleaningRecord.findMany({
      where,
      orderBy: { cleanedAt: 'desc' },
      take: 500, // a day of one hospital can pass 200; the photos themselves load while scrolling
      select: {
        id: true,
        shift: true,
        status: true,
        cleanedAt: true,
        notes: true,
        location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } },
        supervisor: { select: { id: true, name: true } },
        workers: { select: { id: true, name: true } },
        images: {
          where: { imageUrl: { not: '' } },
          select: { id: true, imageUrl: true, createdAt: true }
        }
      }
    });

    // Filter out records where all images have been cleaned up (empty URLs)
    const withImages = records.filter(r => r.images.length > 0);

    return { records: withImages, date };
  });
}

module.exports = analyticsRoutes;
