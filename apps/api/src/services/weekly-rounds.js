'use strict';

// Rooms scheduled "Weekly" (CleaningSchedule.frequency WEEKLY), on screens that judge one day
// at a time: the dashboard, overdue list, room board, heatmap, room history, problem
// locations, the PDF's round progress and the AI assistant (bug R4). The schedule has no
// weekday, so a weekly room is due on a day only when its round was not cleaned in the six
// days before; cleaned within the week = not due that day. Period totals (analytics report,
// NABH) already count one round per seven days and do not use this.

const { prisma } = require('../lib/prisma');
const { toISTDateKey } = require('./attendance-calendar');

const DAY_MS = 24 * 60 * 60 * 1000;
const daysBefore = (dateStr, n) => new Date(Date.parse(dateStr + 'T00:00:00Z') - n * DAY_MS).toISOString().slice(0, 10);

// For screens covering [from, to]. `any` is false when the hospital has no weekly room (the
// screens then stay exactly as before).
async function weeklyRounds(orgId, from, to) {
  const schedules = await prisma.cleaningSchedule.findMany({
    where: { orgId, isActive: true, frequency: 'WEEKLY' }, select: { locationId: true }
  });
  if (!schedules.length) return { any: false, notDue: () => false, shifts: () => [] };
  const weekly = new Set(schedules.map((s) => s.locationId));
  const records = await prisma.cleaningRecord.findMany({
    where: { orgId, extraReason: null, locationId: { in: [...weekly] }, cleanedAt: { gte: new Date(from.getTime() - 6 * DAY_MS), lte: to } }, // an extra cleaning (extraReason set) never counts as the round's cleaning
    select: { locationId: true, shift: true, cleanedAt: true }
  });
  const cleanedOn = new Map(); // "locationId|shift" -> India dates with a cleaning
  for (const r of records) {
    const key = r.locationId + '|' + r.shift;
    if (!cleanedOn.has(key)) cleanedOn.set(key, new Set());
    cleanedOn.get(key).add(toISTDateKey(r.cleanedAt));
  }
  // Not due: a weekly room whose round was cleaned on one of the six days before `dateStr`.
  const notDue = (locationId, dateStr, shift) => {
    if (!weekly.has(locationId)) return false;
    const days = cleanedOn.get(locationId + '|' + shift);
    if (!days) return false;
    for (let n = 1; n <= 6; n++) if (days.has(daysBefore(dateStr, n))) return true;
    return false;
  };
  return {
    any: true,
    notDue,
    // The required rounds of a room on a date that are not due and were not cleaned that day.
    shifts: (locationId, dateStr, requiredShifts, isDone) =>
      (weekly.has(locationId) ? requiredShifts.filter((s) => !isDone(s) && notDue(locationId, dateStr, s)) : [])
  };
}

module.exports = { weeklyRounds };
