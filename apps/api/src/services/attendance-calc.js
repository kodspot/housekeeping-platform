'use strict';

const { prisma } = require('../lib/prisma');
const { getSettings } = require('./settings');

/**
 * Resolves which cleaning shift a worker should be on for a given date.
 * Priority: DutyRoster → Worker.defaultShift → first active ShiftConfig
 * NOTE: This is for CLEANING shifts only. For work/attendance shifts, use resolveWorkerWorkShift.
 */
async function resolveWorkerShift(orgId, workerId, date) {
  // 1. Check DutyRoster for this worker on this date
  const roster = await prisma.dutyRosterWorker.findFirst({
    where: {
      worker: { id: workerId },
      roster: { orgId, date }
    },
    select: { roster: { select: { shift: true } } }
  });
  if (roster) return roster.roster.shift;

  // 2. Fall back to worker's default shift
  const worker = await prisma.worker.findUnique({
    where: { id: workerId },
    select: { defaultShift: true }
  });
  if (worker?.defaultShift) return worker.defaultShift;

  // 3. Fall back to first active shift config
  const sc = await prisma.shiftConfig.findFirst({
    where: { orgId, isActive: true },
    select: { shift: true },
    orderBy: { createdAt: 'asc' }
  });
  return sc?.shift || 'GENERAL';
}

/**
 * Resolves the worker's work shift (for attendance/time-tracking).
 * Returns the full WorkShift record or null if none assigned.
 */
async function resolveWorkerWorkShift(orgId, workerId) {
  try {
    const worker = await prisma.worker.findUnique({
      where: { id: workerId },
      select: {
        workShiftId: true,
        workShift: true
      }
    });
    if (worker?.workShift?.isActive) return worker.workShift;
  } catch {
    // WorkShift migration not yet applied
  }
  return null;
}

/**
 * Gets configured breaks from a WorkShift record.
 * Returns the same format as getConfiguredBreaks for compatibility.
 */
function getWorkShiftBreaks(workShift) {
  if (!workShift) return [];
  if (workShift.breaks && Array.isArray(workShift.breaks) && workShift.breaks.length > 0) {
    return workShift.breaks.map(b => ({
      name: b.name || 'Break',
      startHour: b.startHour,
      startMin: b.startMin || 0,
      durationMins: b.durationMins || 30
    }));
  }
  return [];
}

/**
 * Gets configured breaks for a shift. Uses `breaks` JSON if present,
 * falls back to legacy lunch fields.
 */
function getConfiguredBreaks(shiftConfig) {
  if (!shiftConfig) return [];

  // Prefer new multi-break JSON
  if (shiftConfig.breaks && Array.isArray(shiftConfig.breaks) && shiftConfig.breaks.length > 0) {
    return shiftConfig.breaks.map(b => ({
      name: b.name || 'Break',
      startHour: b.startHour,
      startMin: b.startMin || 0,
      durationMins: b.durationMins || 30
    }));
  }

  // Fall back to legacy lunch fields
  if (shiftConfig.lunchStartHour != null) {
    return [{
      name: 'Lunch',
      startHour: shiftConfig.lunchStartHour,
      startMin: shiftConfig.lunchStartMin || 0,
      durationMins: shiftConfig.lunchDurationMins || 30
    }];
  }

  return [];
}

/**
 * Converts a break config + reference date into absolute Date objects.
 * e.g. { startHour: 13, startMin: 0, durationMins: 60 } on 2026-04-18
 *   → { start: 2026-04-18T07:30:00Z (IST 13:00), end: 2026-04-18T08:30:00Z (IST 14:00) }
 * shiftTimes (from shiftToAbsoluteTimes): in an overnight shift, a break after midnight
 * (02:00 in 22:00-06:00) is on the next day.
 */
function breakToAbsoluteTimes(brk, dateStr, shiftTimes) {
  // Create times in IST context: subtract 5:30 to store as UTC
  let startUtc = new Date(dateStr + 'T00:00:00Z');
  startUtc.setUTCHours(brk.startHour - 5, brk.startMin - 30, 0, 0);
  // Overnight shift: a break whose time tomorrow is still before the shift ends is after midnight (bug N1)
  const nextDay = new Date(startUtc.getTime() + 24 * 60 * 60000);
  if (shiftTimes && nextDay < shiftTimes.end) startUtc = nextDay;
  const endUtc = new Date(startUtc.getTime() + brk.durationMins * 60000);
  return { name: brk.name, start: startUtc, end: endUtc, durationMins: brk.durationMins };
}

/**
 * Calculates the overlap in minutes between two time ranges.
 * overlap = max(0, min(end1, end2) - max(start1, start2))
 */
function overlapMinutes(start1, end1, start2, end2) {
  const overlapStart = start1 > start2 ? start1 : start2;
  const overlapEnd = end1 < end2 ? end1 : end2;
  const diff = (overlapEnd - overlapStart) / 60000;
  return diff > 0 ? Math.round(diff) : 0;
}

/**
 * Gets shift start/end as absolute Date objects for a given date.
 */
function shiftToAbsoluteTimes(shiftConfig, dateStr) {
  const startUtc = new Date(dateStr + 'T00:00:00Z');
  startUtc.setUTCHours(shiftConfig.startHour - 5, (shiftConfig.startMin || 0) - 30, 0, 0);
  const endUtc = new Date(dateStr + 'T00:00:00Z');
  endUtc.setUTCHours(shiftConfig.endHour - 5, (shiftConfig.endMin || 0) - 30, 0, 0);
  // Handle overnight shifts (end < start)
  if (endUtc <= startUtc) endUtc.setDate(endUtc.getDate() + 1);
  return { start: startUtc, end: endUtc };
}

/**
 * Core calculation engine: computes daily attendance summary from time punches.
 *
 * SEMI mode: Only real IN + OUT exist. System auto-deducts configured breaks.
 * ADVANCED mode: Multiple IN/OUT pairs. Gaps between pairs = breaks.
 *
 * When workShiftId is provided, uses WorkShift for break/time config.
 * Otherwise falls back to ShiftConfig (backward compat).
 *
 * Returns the computed fields to write to the Attendance record.
 */
async function calculateDailySummary(orgId, workerId, dateStr, shift, workShiftId, rule) {
  // Fetch punches, shift config, and org thresholds in parallel
  const dateObj = new Date(dateStr + 'T00:00:00Z');

  const queries = [
    prisma.timePunch.findMany({
      where: { orgId, workerId, date: dateObj, shift, isAutoBreak: false },
      orderBy: { punchTime: 'asc' }
    }),
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { attendanceMode: true, presentThreshold: true, halfDayThreshold: true }
    })
  ];

  // The day's own copy of the rule when it has one; else the WorkShift, else the ShiftConfig
  if (rule) {
    queries.push(rule);
  } else if (workShiftId) {
    queries.push(prisma.workShift.findUnique({ where: { id: workShiftId } }));
  } else {
    queries.push(prisma.shiftConfig.findFirst({ where: { orgId, shift, isActive: true } }));
  }

  const [allPunches, org, shiftOrWorkShift] = await Promise.all(queries);

  // A break taken before any clock-in (worker marked Present on the roster, never punched in)
  // is not a clock-in: leave those break pairs out, so its end is not read as "first in" (bug A8).
  let lead = 0;
  while (allPunches[lead]?.punchType === 'OUT' && allPunches[lead].note
    && allPunches[lead + 1]?.punchType === 'IN' && allPunches[lead + 1].note === allPunches[lead].note) lead += 2;
  const punches = allPunches.slice(lead);

  if (!punches.length || !shiftOrWorkShift) {
    return null; // Nothing to calculate
  }

  const mode = org?.attendanceMode || 'basic';
  if (mode === 'basic' || mode === 'off') return null;

  const presentThreshold = org?.presentThreshold ?? 0.75;
  const halfDayThreshold = org?.halfDayThreshold ?? 0.40;
  const graceMinutes = shiftOrWorkShift.graceMinutes ?? 10;

  // Build unified config from WorkShift or ShiftConfig
  const shiftTimesConfig = {
    startHour: shiftOrWorkShift.startHour,
    startMin: shiftOrWorkShift.startMin || 0,
    endHour: shiftOrWorkShift.endHour,
    endMin: shiftOrWorkShift.endMin || 0
  };
  const shiftTimes = shiftToAbsoluteTimes(shiftTimesConfig, dateStr);
  const configuredBreaks = (workShiftId || rule)
    ? getWorkShiftBreaks(shiftOrWorkShift)
    : getConfiguredBreaks(shiftOrWorkShift);
  const absoluteBreaks = configuredBreaks.map(b => breakToAbsoluteTimes(b, dateStr, shiftTimes));
  const shouldAutoDeduct = shiftOrWorkShift.autoDeductBreaks !== false;

  // Pair punches: [IN, OUT], [IN, OUT], ...
  // Handles edge cases: leading OUTs are skipped, consecutive INs use first IN
  const pairs = [];
  let i = 0;
  while (i < punches.length) {
    // Find next IN punch (skip any leading OUTs)
    while (i < punches.length && punches[i].punchType !== 'IN') i++;
    if (i >= punches.length) break;

    const inTime = punches[i].punchTime;
    i++;

    // Skip consecutive INs (keep first IN as the clock-in time)
    while (i < punches.length && punches[i].punchType === 'IN') i++;

    // Match with next OUT, or use shift end as virtual OUT
    const realOut = i < punches.length && punches[i].punchType === 'OUT';
    const outTime = realOut ? punches[i].punchTime : shiftTimes.end;
    pairs.push({ inTime, outTime, assumed: !realOut });
    if (realOut) i++;
  }

  if (pairs.length === 0) return null;
  // No clock-out closes the day: its hours are counted to the end of the work shift (W6).
  const finishAssumed = pairs[pairs.length - 1].assumed;

  const firstIn = pairs[0].inTime;
  const lastOut = pairs[pairs.length - 1].outTime;

  let totalWorkMins = 0;
  let totalBreakMins = 0;

  if (mode === 'semi') {
    // SEMI MODE: 1 pair (IN + OUT), auto-deduct configured breaks
    const grossMins = Math.round((lastOut - firstIn) / 60000);

    // Calculate overlap of each configured break with the actual work window
    for (const brk of absoluteBreaks) {
      const overlap = overlapMinutes(firstIn, lastOut, brk.start, brk.end);
      if (overlap > 0 && shouldAutoDeduct) {
        totalBreakMins += overlap;
      }
    }

    totalWorkMins = grossMins - totalBreakMins;
  } else {
    // ADVANCED MODE: Multiple pairs — gaps between pairs are breaks
    for (const pair of pairs) {
      totalWorkMins += Math.round((pair.outTime - pair.inTime) / 60000);
    }
    // Breaks = gaps between consecutive pairs
    for (let i = 1; i < pairs.length; i++) {
      const gap = Math.round((pairs[i].inTime - pairs[i - 1].outTime) / 60000);
      if (gap > 0) totalBreakMins += gap;
    }
  }

  // Expected working minutes: the shift's length, less its breaks when they are unpaid.
  // Breaks that are part of the paid day are not cut from the hours, so they are not taken off
  // the target either (W18: a plain 9-5 day showed 30 minutes of overtime).
  // shortcut: advanced mode keeps the old target (breaks there are measured from the Break
  // buttons and always unpaid); give it a paid-break rule when a hospital in that mode asks.
  const shiftDurationMins = Math.round((shiftTimes.end - shiftTimes.start) / 60000);
  const totalConfiguredBreakMins = absoluteBreaks.reduce((sum, b) => sum + b.durationMins, 0);
  const breaksArePaid = mode === 'semi' && !shouldAutoDeduct;
  const expectedWorkMins = shiftDurationMins - (breaksArePaid ? 0 : totalConfiguredBreakMins);

  // Late and early calculations. Late counts only after the grace time, then in full (W8).
  const minsAfterStart = Math.max(0, Math.round((firstIn - shiftTimes.start) / 60000));
  const lateByMins = minsAfterStart > graceMinutes ? minsAfterStart : 0;

  // Overtime and shortfall (owner 2026-12-30, W15). A start within the grace time is on time:
  // those minutes are not short. Overtime is the time after the shift's end that is beyond a
  // full day, counted in full once it reaches the hospital's minimum; coming early, or making
  // up a late start, is not overtime.
  const fullDayMins = totalWorkMins + (lateByMins ? 0 : minsAfterStart);
  const shortfallMins = Math.max(0, expectedWorkMins - fullDayMins);
  const afterShiftEndMins = Math.max(0, Math.round((lastOut - shiftTimes.end) / 60000));
  const extraMins = Math.min(afterShiftEndMins, Math.max(0, fullDayMins - expectedWorkMins));
  const overtimeMins = extraMins >= (shiftOrWorkShift.overtimeAfterMins ?? 60) ? extraMins : 0;
  const earlyByMins = Math.max(0, Math.round((shiftTimes.end - lastOut) / 60000));

  // Auto-status calculation
  let autoStatus;
  if (expectedWorkMins <= 0) {
    autoStatus = 'PRESENT';
  } else {
    const ratio = totalWorkMins / expectedWorkMins;
    if (ratio >= presentThreshold) autoStatus = 'PRESENT';
    else if (ratio >= halfDayThreshold) autoStatus = 'HALF_DAY';
    else autoStatus = 'ABSENT';
  }

  return {
    firstIn,
    lastOut,
    totalWorkMins: Math.max(0, totalWorkMins),
    totalBreakMins,
    expectedWorkMins: Math.max(0, expectedWorkMins),
    overtimeMins,
    shortfallMins,
    lateByMins,
    earlyByMins,
    punchCount: punches.length,
    autoStatus,
    isLate: lateByMins > 0,
    finishAssumed
  };
}

// The copy of a work shift's rule that a day is judged by (W19). `breaks` is already in the
// one list form (getWorkShiftBreaks / getConfiguredBreaks).
function ruleCopy(src, workShiftId, breaks, bucket) {
  return {
    workShiftId: workShiftId || null, name: src.name || null,
    startHour: src.startHour, startMin: src.startMin || 0, endHour: src.endHour, endMin: src.endMin || 0,
    graceMinutes: src.graceMinutes ?? 10, autoDeductBreaks: src.autoDeductBreaks !== false, breaks,
    // No work shift: the times are the cleaning round's, so the copy says which round's.
    ...(workShiftId ? {} : { bucket })
  };
}

// The day's attendance row and the rule the day is judged by (see recalculateAndPersist).
// rule is null when there is no work shift and no round times to judge by.
async function dayRule(orgId, workerId, dateStr, shift, workShiftId) {
  const dateObj = new Date(dateStr + 'T00:00:00Z');

  // Preserve explicit manual admin edits: recalc should continue updating
  // time metrics, but must not silently revert admin-decided attendance status.
  const existingAttendance = await prisma.attendance.findUnique({
    where: { workerId_date_shift: { workerId, date: dateObj, shift } },
    select: {
      id: true,
      status: true,
      halfDayType: true,
      source: true,
      workShiftId: true,
      shiftRule: true,
      markedBy: { select: { role: true } }
    }
  });

  // The work shift picked for that day decides (W9): the one saved on the day's attendance,
  // before the worker's own assignment that the caller passes.
  if (existingAttendance?.workShiftId) workShiftId = existingAttendance.workShiftId;
  // A worker without a work shift follows the hospital's default one (bug A2), as the
  // roster and the attendance QR already do. No default: the cleaning round's times, as before.
  if (!workShiftId) {
    const o = await prisma.organization.findUnique({ where: { id: orgId }, select: { defaultWorkShiftId: true } });
    const def = o?.defaultWorkShiftId
      && await prisma.workShift.findFirst({ where: { id: o.defaultWorkShiftId, orgId, isActive: true }, select: { id: true } });
    if (def) workShiftId = def.id;
  }

  // The day is judged by its own copy of that work shift's rule, taken at its first judgement:
  // editing the work shift later does not re-judge old days (W19). Another work shift picked
  // for the day brings its own rule.
  let rule = existingAttendance?.shiftRule;
  if (!rule || rule.workShiftId !== (workShiftId || null) || (!workShiftId && rule.bucket !== shift)) {
    const src = workShiftId
      ? await prisma.workShift.findUnique({ where: { id: workShiftId } })
      : await prisma.shiftConfig.findFirst({ where: { orgId, shift, isActive: true } });
    rule = src ? ruleCopy(src, workShiftId, workShiftId ? getWorkShiftBreaks(src) : getConfiguredBreaks(src), shift) : null;
  }
  // The hospital's overtime minimum is part of the day's rule: changing the setting later does
  // not re-judge old days.
  if (rule && rule.overtimeAfterMins == null) {
    rule = { ...rule, overtimeAfterMins: Number((await getSettings(orgId))['attendance.overtimeAfter']) };
  }
  return { existingAttendance, workShiftId, rule };
}

// A clock-out pressed "now" is taken as the real finish only until this long after the day's
// work shift ended; later the finish time is asked for (a Punch OUT the next morning used to
// record a 25-hour day, bug A1). A team working late is inside it.
const LIVE_CLOCK_OUT_HOURS = 6;

// When the day's work shift ends, or null when there is nothing to judge by.
async function dayShiftEnd(orgId, workerId, dateStr, shift, workShiftId) {
  const { rule } = await dayRule(orgId, workerId, dateStr, shift, workShiftId);
  return rule ? shiftToAbsoluteTimes(rule, dateStr).end : null;
}

/**
 * Recalculates and persists the daily summary for a worker.
 * Creates/updates the Attendance record with computed fields.
 * In semi mode, also generates auto-break TimePunches.
 * When workShiftId is provided, uses WorkShift for break config.
 */
async function recalculateAndPersist(orgId, workerId, dateStr, shift, markedById, workShiftId) {
  if (!markedById) throw new Error('recalculateAndPersist requires markedById');
  const dateObj = new Date(dateStr + 'T00:00:00Z');
  const day = await dayRule(orgId, workerId, dateStr, shift, workShiftId);
  const { existingAttendance, rule } = day;
  workShiftId = day.workShiftId;
  if (!rule) return null; // no work shift and no round times: nothing to judge by

  const summary = await calculateDailySummary(orgId, workerId, dateStr, shift, workShiftId, rule);
  if (!summary) return null;
  const preserveManualAdminStatus = !!(
    existingAttendance &&
    existingAttendance.source === 'admin' &&
    (existingAttendance.markedBy?.role === 'ADMIN' || existingAttendance.markedBy?.role === 'SUPER_ADMIN')
  );
  // A person sets the day's mark and hours never change it (owner 2026-12-30, W16): a wrong or
  // forgotten clock-out could otherwise halve a payable day. Only a day with no mark yet takes
  // one from its hours. What the hours suggest goes back to the caller (markSuggestion).
  const statusForPersist = existingAttendance ? existingAttendance.status : summary.autoStatus;
  const sourceForPersist = existingAttendance ? (existingAttendance.source || undefined) : 'auto';
  const halfDayTypeForPersist = existingAttendance ? (existingAttendance.halfDayType || null) : null;

  // In semi mode, generate auto-break punches
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { attendanceMode: true }
  });

  if (org?.attendanceMode === 'semi') {
    if (rule.autoDeductBreaks !== false) {
      const absoluteBreaks = rule.breaks.map(b => breakToAbsoluteTimes(b, dateStr, shiftToAbsoluteTimes(rule, dateStr)));

      const autoBreakPunches = [];
      for (const brk of absoluteBreaks) {
        const overlap = overlapMinutes(summary.firstIn, summary.lastOut, brk.start, brk.end);
        if (overlap > 0) {
          // Clamp break to actual work window
          const effectiveStart = brk.start < summary.firstIn ? summary.firstIn : brk.start;
          const effectiveEnd = brk.end > summary.lastOut ? summary.lastOut : brk.end;
          autoBreakPunches.push(
            { orgId, workerId, date: dateObj, shift, punchTime: effectiveStart, punchType: 'OUT', isAutoBreak: true, source: 'system', note: brk.name },
            { orgId, workerId, date: dateObj, shift, punchTime: effectiveEnd, punchType: 'IN', isAutoBreak: true, source: 'system', note: brk.name }
          );
        }
      }

      // Atomic delete+create to prevent duplicate auto-breaks from concurrent requests
      await prisma.$transaction([
        prisma.timePunch.deleteMany({
          where: { orgId, workerId, date: dateObj, shift, isAutoBreak: true }
        }),
        ...(autoBreakPunches.length > 0
          ? [prisma.timePunch.createMany({ data: autoBreakPunches })]
          : [])
      ]);
    }
  }

  // Upsert the Attendance record with computed fields
  const attendanceData = {
    firstIn: summary.firstIn,
    lastOut: summary.lastOut,
    totalWorkMins: summary.totalWorkMins,
    totalBreakMins: summary.totalBreakMins,
    expectedWorkMins: summary.expectedWorkMins,
    overtimeMins: summary.overtimeMins,
    shortfallMins: summary.shortfallMins,
    lateByMins: summary.lateByMins,
    earlyByMins: summary.earlyByMins,
    punchCount: summary.punchCount,
    finishAssumed: summary.finishAssumed,
    shiftRule: rule
  };

  const result = await prisma.attendance.upsert({
    where: { workerId_date_shift: { workerId, date: dateObj, shift } },
    create: {
      orgId,
      workerId,
      markedById: markedById,
      date: dateObj,
      shift,
      status: summary.autoStatus,
      source: 'auto',
      workShiftId: workShiftId || null,
      ...attendanceData
    },
    update: {
      status: statusForPersist,
      source: sourceForPersist,
      halfDayType: halfDayTypeForPersist,
      workShiftId: workShiftId || undefined,
      ...attendanceData
    },
    include: {
      worker: { select: { id: true, name: true, employeeId: true } }
    }
  });

  return { attendance: result, summary, preservedManualAdminStatus: preserveManualAdminStatus };
}

// What the supervisor is asked after a clock-out with short hours: keep Present, or Half day?
// Null when the day is not marked Present or its hours make a full day.
function markSuggestion(result) {
  if (!result || result.attendance.status !== 'PRESENT' || result.summary.autoStatus === 'PRESENT' || result.summary.finishAssumed) return null;
  const s = result.summary;
  return {
    attendanceId: result.attendance.id, status: 'HALF_DAY',
    halfDayType: s.lateByMins > s.earlyByMins ? 'SECOND_HALF' : 'FIRST_HALF',
    workedMins: s.totalWorkMins, expectedMins: s.expectedWorkMins
  };
}

// Days left without a clock-out (W6): when a worker is next clocked in, the earlier days of the
// last week whose last clock is an IN are refigured, which counts them to the end of their work
// shift and marks them "finish assumed". The mark and the payable day do not change, and no
// overtime comes from it. A real finish entered later replaces the assumption. Nothing runs on
// a timer: a day is closed only once the person has started another one.
async function closeOpenDays(orgId, workerIds, beforeDateStr, actorId) {
  if (!workerIds.length) return 0;
  const before = new Date(beforeDateStr + 'T00:00:00Z');
  const punches = await prisma.timePunch.findMany({
    where: { orgId, workerId: { in: workerIds }, isAutoBreak: false, date: { gte: new Date(before.getTime() - 7 * 86400000), lt: before } },
    orderBy: { punchTime: 'asc' },
    select: { workerId: true, date: true, shift: true, punchType: true }
  });
  const last = new Map(); // "worker|date|bucket" -> its last punch
  for (const p of punches) last.set(p.workerId + '|' + p.date.toISOString().slice(0, 10) + '|' + p.shift, p);
  const open = [...last.values()].filter(p => p.punchType === 'IN');
  if (!open.length) return 0;
  // Only a day whose clock-in is shown (firstIn): before a hospital kept clock times, every photo
  // left a clock-in in the background and nobody clocked out; those old days are never refigured.
  // Only a day that has a mark: one nobody saved stays as the hospital knows it, or a clock-in
  // could turn an absence of a finished month into a paid day (owner 2026-12-31: past months
  // do not change). Not again a day already closed; and never a day marked Absent or Leave: a clock-in left on
  // it (a mark corrected later) is not work, so it gets no hours.
  const rows = await prisma.attendance.findMany({
    where: { orgId, OR: open.map(p => ({ workerId: p.workerId, date: p.date, shift: p.shift })) },
    select: { workerId: true, date: true, shift: true, status: true, finishAssumed: true, firstIn: true }
  });
  const toClose = new Set(rows.filter(a => a.firstIn && a.finishAssumed !== true && a.status !== 'ABSENT' && a.status !== 'LEAVE')
    .map(a => a.workerId + '|' + a.date.toISOString().slice(0, 10) + '|' + a.shift));
  let n = 0;
  for (const p of open) {
    const dateStr = p.date.toISOString().slice(0, 10);
    if (!toClose.has(p.workerId + '|' + dateStr + '|' + p.shift)) continue;
    if (await recalculateAndPersist(orgId, p.workerId, dateStr, p.shift, actorId, null)) n++;
  }
  return n;
}

module.exports = {
  resolveWorkerShift,
  resolveWorkerWorkShift,
  getConfiguredBreaks,
  getWorkShiftBreaks,
  calculateDailySummary,
  recalculateAndPersist,
  markSuggestion,
  dayShiftEnd,
  closeOpenDays,
  LIVE_CLOCK_OUT_HOURS,
  overlapMinutes,
  shiftToAbsoluteTimes,
  breakToAbsoluteTimes
};
