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

// The room's vacancies that are still running (normally none or one).
function openVacancies(orgId, locationId) {
  return prisma.roomVacancy.findMany({
    where: { orgId, locationId, occupiedAt: null, rejectedAt: null }, orderBy: { vacantAt: 'desc' }
  });
}

// Ends every running vacancy of a room at `at` (never before it began). Returns the rows.
async function endVacancies(orgId, locationId, at, byUserId, endReason) {
  const open = await openVacancies(orgId, locationId);
  const ended = [];
  for (const v of open) {
    ended.push(await prisma.roomVacancy.update({
      where: { id: v.id },
      data: { occupiedAt: at > v.vacantAt ? at : v.vacantAt, occupiedById: byUserId, endReason: endReason || null }
    }));
  }
  return ended;
}

module.exports = { VACANT_TYPES, MARK_ERRORS, vacancyEnabled, notMarkable, openVacancies, endVacancies };
