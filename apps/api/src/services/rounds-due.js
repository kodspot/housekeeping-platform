'use strict';

// A supervisor's rooms that were due and not done (owner 2026-12-30). For the floors she worked
// on a day (a floor check-in, or a floor roster she held), the scheduled rounds of the rooms
// under them that ended with no cleaning record by anyone. The rule is the room heatmap's
// (routes/analytics.js): the round was scheduled for that India date, the room was not vacant
// at its start, a weekly room was not cleaned earlier that week, and the round has ended.
// Read only. Two supervisors on one floor both see the same rooms.

const { prisma } = require('../lib/prisma');
const { toISTDateKey, IST_OFFSET_MS } = require('./attendance-calendar');
const { orgRoundTimes, roundState, roundOccurrence, nightOf } = require('./round-times');
const { vacantRounds } = require('./room-vacancy');
const { weeklyRounds } = require('./weekly-rounds');

const DAY_MS = 24 * 60 * 60 * 1000;
const indiaDayStart = (key) => new Date(Date.parse(key + 'T00:00:00Z') - IST_OFFSET_MS);

// placesByDay: Map(India date => Set of location ids she worked from: floors, or any place a
// roster was opened on). Gives Map(date => [{ room, floor, round }]) for the days that have any.
// hours: { from, to } minutes of the day she works (or a function of the date), or null: with it only rounds that overlap them
// are hers (a 9 to 5 supervisor is not shown the night round's rooms). A round she cleaned in that
// day is hers too; when she cleaned only outside those hours (a night supervisor with no work shift
// of her own), only those rounds are.
async function roomsDueNotDone(orgId, placesByDay, now = new Date(), hours = null, supervisorId = null) {
  const out = new Map();
  const dates = [...placesByDay.keys()].sort();
  if (!dates.length) return out;
  const locations = await prisma.location.findMany({
    where: { orgId, isActive: true },
    select: { id: true, name: true, type: true, parentId: true, cleaningSchedules: { where: { isActive: true }, select: { shifts: true }, take: 1 } }
  });
  const byId = new Map(locations.map((l) => [l.id, l]));
  // The place of the day's set that a room sits under (itself included), or null.
  const under = (loc, places) => {
    for (let l = loc, n = 0; l && n < 12; l = byId.get(l.parentId), n++) if (places.has(l.id)) return l;
    return null;
  };
  const rooms = locations.filter((l) => l.type !== 'BUILDING' && l.type !== 'FLOOR' && l.cleaningSchedules[0] && l.cleaningSchedules[0].shifts.length);
  const hers = new Map(); // date => [{ loc, place }]
  const ids = new Set();
  for (const dk of dates) {
    const list = [];
    for (const loc of rooms) {
      const place = under(loc, placesByDay.get(dk));
      if (place) { list.push({ loc, place }); ids.add(loc.id); }
    }
    if (list.length) hers.set(dk, list);
  }
  if (!ids.size) return out;
  // A day more at the end: a night round is one night, and its cleaning after midnight belongs to the day it started on.
  const from = indiaDayStart(dates[0]), to = new Date(indiaDayStart(dates[dates.length - 1]).getTime() + 2 * DAY_MS - 1);
  const [records, times, vac, weekly] = await Promise.all([
    prisma.cleaningRecord.findMany({ where: { orgId, extraReason: null, locationId: { in: [...ids] }, cleanedAt: { gte: from, lte: to } }, select: { locationId: true, shift: true, cleanedAt: true, supervisorId: true } }), // an extra cleaning (extraReason set) never counts as the round's cleaning
    orgRoundTimes(prisma, orgId), vacantRounds(orgId, from, to, true), weeklyRounds(orgId, from, to)
  ]);
  const dayOf = (r) => toISTDateKey(roundOccurrence(times, r.shift, r.cleanedAt).from);
  const done = new Set(records.map((r) => r.locationId + '|' + dayOf(r) + '|' + r.shift));
  for (const [dk, list] of hers) {
    const missed = [];
    const cleanedIn = new Set(supervisorId ? records.filter((r) => r.supervisorId === supervisorId && dayOf(r) === dk).map((r) => r.shift) : []);
    const dayHours = typeof hours === 'function' ? hours(dk) : hours;
    const otherHours = cleanedIn.size > 0 && ![...cleanedIn].some((s) => inHours(times[s], dayHours));
    const isHers = (s) => cleanedIn.has(s) || (!otherHours && inHours(times[s], dayHours));
    for (const { loc, place } of list) {
      for (const round of loc.cleaningSchedules[0].shifts) {
        if (done.has(loc.id + '|' + dk + '|' + round) || !isHers(round)) continue;
        if (roundState(times, round, dk, now) !== 'ended' || now < nightOf(times, round, dk)?.to) continue; // still to come or running: not missed
        if (vac.isVacant(loc.id, dk, round) || weekly.notDue(loc.id, dk, round)) continue;
        missed.push({ room: loc.name, floor: place.name, round });
      }
    }
    missed.sort((a, b) => a.room.localeCompare(b.room) || a.round.localeCompare(b.round));
    if (missed.length) out.set(dk, missed);
  }
  return out;
}

// Does a round (hours of the day, possibly over midnight) overlap her working hours?
function inHours(round, hours) {
  if (!round || !hours) return true;
  const span = (from, to) => (to > from ? [[from, to]] : [[from, 1440], [0, to]]);
  const a = span(round.startHour * 60 + (round.startMin || 0), round.endHour * 60 + (round.endMin || 0)), b = span(hours.from, hours.to);
  return a.some(([f, t]) => b.some(([g, u]) => f < u && g < t));
}

module.exports = { roomsDueNotDone, inHours };
