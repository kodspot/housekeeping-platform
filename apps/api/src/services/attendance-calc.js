'use strict';

const { prisma } = require('../lib/prisma');

/**
 * Resolves which shift a worker should be on for a given date.
 * Priority: DutyRoster → Worker.defaultShift → first active ShiftConfig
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
 */
function breakToAbsoluteTimes(brk, dateStr) {
  // Create times in IST context: subtract 5:30 to store as UTC
  const startUtc = new Date(dateStr + 'T00:00:00Z');
  startUtc.setUTCHours(brk.startHour - 5, brk.startMin - 30, 0, 0);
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
 * Returns the computed fields to write to the Attendance record.
 */
async function calculateDailySummary(orgId, workerId, dateStr, shift) {
  // Fetch punches, shift config, and org thresholds in parallel
  const dateObj = new Date(dateStr + 'T00:00:00Z');

  const [punches, shiftConfig, org] = await Promise.all([
    prisma.timePunch.findMany({
      where: { orgId, workerId, date: dateObj, shift, isAutoBreak: false },
      orderBy: { punchTime: 'asc' }
    }),
    prisma.shiftConfig.findFirst({
      where: { orgId, shift, isActive: true }
    }),
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { attendanceMode: true, presentThreshold: true, halfDayThreshold: true }
    })
  ]);

  if (!punches.length || !shiftConfig) {
    return null; // Nothing to calculate
  }

  const mode = org?.attendanceMode || 'basic';
  if (mode === 'basic' || mode === 'off') return null;

  const presentThreshold = org?.presentThreshold ?? 0.75;
  const halfDayThreshold = org?.halfDayThreshold ?? 0.40;
  const graceMinutes = shiftConfig.graceMinutes ?? 10;

  const shiftTimes = shiftToAbsoluteTimes(shiftConfig, dateStr);
  const configuredBreaks = getConfiguredBreaks(shiftConfig);
  const absoluteBreaks = configuredBreaks.map(b => breakToAbsoluteTimes(b, dateStr));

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
    const outTime = (i < punches.length && punches[i].punchType === 'OUT')
      ? punches[i].punchTime
      : shiftTimes.end;
    pairs.push({ inTime, outTime });
    if (i < punches.length && punches[i].punchType === 'OUT') i++;
  }

  if (pairs.length === 0) return null;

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
      if (overlap > 0 && shiftConfig.autoDeductBreaks !== false) {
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

  // Expected working minutes (shift duration minus configured breaks)
  const shiftDurationMins = Math.round((shiftTimes.end - shiftTimes.start) / 60000);
  const totalConfiguredBreakMins = absoluteBreaks.reduce((sum, b) => sum + b.durationMins, 0);
  const expectedWorkMins = shiftDurationMins - totalConfiguredBreakMins;

  // Overtime and shortfall
  const overtimeMins = Math.max(0, totalWorkMins - expectedWorkMins);
  const shortfallMins = Math.max(0, expectedWorkMins - totalWorkMins);

  // Late and early calculations
  const lateByMins = Math.max(0, Math.round((firstIn - shiftTimes.start) / 60000));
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
    isLate: lateByMins > graceMinutes
  };
}

/**
 * Recalculates and persists the daily summary for a worker.
 * Creates/updates the Attendance record with computed fields.
 * In semi mode, also generates auto-break TimePunches.
 */
async function recalculateAndPersist(orgId, workerId, dateStr, shift, markedById) {
  if (!markedById) throw new Error('recalculateAndPersist requires markedById');
  const summary = await calculateDailySummary(orgId, workerId, dateStr, shift);
  if (!summary) return null;

  const dateObj = new Date(dateStr + 'T00:00:00Z');

  // In semi mode, generate auto-break punches
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { attendanceMode: true }
  });

  if (org?.attendanceMode === 'semi') {
    // Get shift config for break times
    const shiftConfig = await prisma.shiftConfig.findFirst({
      where: { orgId, shift, isActive: true }
    });

    if (shiftConfig?.autoDeductBreaks !== false) {
      const configuredBreaks = getConfiguredBreaks(shiftConfig);
      const absoluteBreaks = configuredBreaks.map(b => breakToAbsoluteTimes(b, dateStr));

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
    punchCount: summary.punchCount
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
      ...attendanceData
    },
    update: {
      status: summary.autoStatus,
      ...attendanceData
    },
    include: {
      worker: { select: { id: true, name: true, employeeId: true } }
    }
  });

  return { attendance: result, summary };
}

module.exports = {
  resolveWorkerShift,
  getConfiguredBreaks,
  calculateDailySummary,
  recalculateAndPersist,
  overlapMinutes,
  shiftToAbsoluteTimes,
  breakToAbsoluteTimes
};
