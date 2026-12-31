'use strict';

// Vacant rooms (owner rules 2026-12-23). A supervisor marks a patient room empty with one
// photo; it stays vacant until someone marks it occupied. A cleaning round is not required
// when the room was vacant at the round's start, and a cleaning record always counts as
// cleaned. An admin can end a vacancy or reject it (rejected = ignored by the sums).
//
// The hospital setting cleaning.vacantRooms only decides whether NEW marks can be made.
// Vacancies already stored always count, so switching it off never rewrites past reports.

const { prisma } = require('../lib/prisma');
const { getSettings } = require('./settings');
const { istAt } = require('./floor-check-in');
const { orgRoundTimes, nightOf } = require('./round-times');

const VACANT_TYPES = ['ROOM', 'ICU', 'WARD']; // patient rooms; a ward only when every bed is empty

async function vacancyEnabled(orgId) {
  return (await getSettings(orgId))['cleaning.vacantRooms'] === true;
}

// Why a location cannot be marked vacant: a code, or null when it can. Weekly rooms have
// no round start to judge by, so they are left out (CUSTOM counts as daily).
async function notMarkable(orgId, location) {
  if (!VACANT_TYPES.includes(location.type)) return 'NOT_A_PATIENT_ROOM';
  const schedule = await prisma.cleaningSchedule.findFirst({
    where: { orgId, locationId: location.id, isActive: true }, select: { frequency: true, shifts: true }
  });
  if (!schedule || !schedule.shifts.length || schedule.frequency === 'WEEKLY') return 'NO_DAILY_SCHEDULE';
  return null;
}

const MARK_ERRORS = {
  NOT_A_PATIENT_ROOM: 'Only patient rooms (Room, ICU, Ward) can be marked empty',
  NO_DAILY_SCHEDULE: 'This room has no daily cleaning schedule, so it cannot be marked empty'
};

// The room's vacancies that are still running (normally none or one). `db`: a transaction.
function openVacancies(orgId, locationId, db = prisma) {
  return db.roomVacancy.findMany({
    where: { orgId, locationId, occupiedAt: null, rejectedAt: null }, orderBy: { vacantAt: 'desc' }
  });
}

const CLOCK_SLACK_MS = 2 * 60 * 1000; // a phone clock a little off (as floor-check-ins.js)

// Ends every running vacancy of a room at `at` (never before it began). One that began more
// than the slack after `at` is left running: a tap that reached the server late says nothing
// about a room marked empty after it was pressed (bug V2). Returns the rows ended.
async function endVacancies(orgId, locationId, at, byUserId, endReason) {
  const open = await openVacancies(orgId, locationId);
  const ended = [];
  for (const v of open) {
    if (v.vacantAt.getTime() > at.getTime() + CLOCK_SLACK_MS) continue;
    ended.push(await prisma.roomVacancy.update({
      where: { id: v.id },
      data: { occupiedAt: at > v.vacantAt ? at : v.vacantAt, occupiedById: byUserId, endReason: endReason || null }
    }));
  }
  return ended;
}

// ── The cleaning sums (dashboard, analytics, NABH, PDF, AI) ──

// The moment a round is judged for an India date: its start. A round that runs over
// midnight is judged at the start of the day, the first moment it is running on that date
// (the screens file night cleanings under the date they were pressed).
// shortcut: night rounds have known date bugs (BUGS.md N1–N5); revisit with them.
function roundStart(times, dateStr, shift) {
  const c = times[shift] || times.GENERAL;
  const start = c.startHour * 60 + (c.startMin || 0);
  const end = c.endHour * 60 + (c.endMin || 0);
  return istAt(dateStr, 0, end > start ? start : 0);
}

// Was the room vacant when this round started? `periods` are the room's vacancies
// ({ vacantAt, occupiedAt }, rejected ones left out). A round that has not started yet is
// judged as of now, so a room vacant now shows as vacant for today's later rounds.
function vacantAtRoundStart(periods, times, dateStr, shift, now, wholeNights = false) {
  if (!periods || !periods.length) return false;
  const night = wholeNights ? nightOf(times, shift, dateStr) : null;
  const t = Math.min(night ? night.from : roundStart(times, dateStr, shift), now.getTime());
  return periods.some((v) => v.vacantAt.getTime() <= t && (!v.occupiedAt || v.occupiedAt.getTime() > t));
}

// For one of the cleaning sums over [from, to]: which of a room's required rounds are
// vacant. `any` is false when the hospital has no vacancy in the period (the sums then
// stay exactly as before). A cleaned round is never vacant: pass isDone.
// wholeNights: for the sums that file a night under the day it began (period report, employee
// page), the night is judged at its own start that evening.
async function vacantRounds(orgId, from, to, wholeNights = false) {
  const rows = await prisma.roomVacancy.findMany({
    where: { orgId, rejectedAt: null, vacantAt: { lte: to }, OR: [{ occupiedAt: null }, { occupiedAt: { gte: from } }] },
    select: { locationId: true, vacantAt: true, occupiedAt: true }
  });
  if (!rows.length) return { any: false, isVacant: () => false, shifts: () => [] };
  const times = await orgRoundTimes(prisma, orgId);
  const now = new Date();
  const byRoom = new Map();
  for (const r of rows) {
    if (!byRoom.has(r.locationId)) byRoom.set(r.locationId, []);
    byRoom.get(r.locationId).push(r);
  }
  const isVacant = (locationId, dateStr, shift) => vacantAtRoundStart(byRoom.get(locationId), times, dateStr, shift, now, wholeNights);
  return {
    any: true,
    isVacant,
    // The required rounds of a room on a date that are vacant and not cleaned.
    shifts: (locationId, dateStr, requiredShifts, isDone) =>
      (byRoom.has(locationId) ? requiredShifts.filter((s) => !isDone(s) && isVacant(locationId, dateStr, s)) : [])
  };
}

// The periods of India days on which the hospital records its empty rooms: [{ from, to }] (to null:
// until now), [] when it never did. From the first full day after the setting was switched on until
// the last full day before it was switched off. Every change of the setting is in the audit log; a
// hospital without a change there has it as it began (or since the first mark, whichever is earlier).
async function recordedDays(orgId) {
  const [row, first, changes, org] = await Promise.all([
    prisma.orgSetting.findUnique({ where: { orgId_key: { orgId, key: 'cleaning.vacantRooms' } }, select: { value: true, updatedAt: true } }),
    prisma.roomVacancy.findFirst({ where: { orgId, rejectedAt: null }, orderBy: { vacantAt: 'asc' }, select: { vacantAt: true } }),
    prisma.auditLog.findMany({ where: { orgId, action: 'setting_changed', entityType: 'OrgSetting', entityId: 'cleaning.vacantRooms' }, orderBy: { createdAt: 'asc' }, select: { createdAt: true, oldValue: true, newValue: true } }),
    prisma.organization.findUnique({ where: { id: orgId }, select: { createdAt: true } })
  ]);
  const day = (d, plus) => new Date(d.getTime() + 330 * 60000 + plus * 86400000).toISOString().slice(0, 10);
  if (!changes.length) {
    const on = !!row && row.value === true;
    const starts = [on ? row.updatedAt : null, first ? first.vacantAt : null].filter(Boolean).sort((a, b) => a - b);
    return starts.length ? [{ from: day(starts[0], 1), to: on || !row ? null : day(row.updatedAt, -1) }] : [];
  }
  const isOn = (v) => !!v && v.value === true;
  const periods = [];
  let since = isOn(changes[0].oldValue) ? org.createdAt : null;
  for (const c of changes) {
    if (isOn(c.newValue)) { since = since || c.createdAt; continue; }
    if (since) periods.push({ from: day(since, 1), to: day(c.createdAt, -1) });
    since = null;
  }
  if (since) periods.push({ from: day(since, 1), to: null });
  return periods;
}

module.exports = { recordedDays, VACANT_TYPES, MARK_ERRORS, vacancyEnabled, notMarkable, openVacancies, endVacancies, roundStart, vacantAtRoundStart, vacantRounds };
