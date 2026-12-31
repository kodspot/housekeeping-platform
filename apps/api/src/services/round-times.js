'use strict';

// Cleaning ROUND times (Shift enum + ShiftConfig), not employee work shifts (WorkShift).
// Hours are India time. A hospital's saved ShiftConfig rows replace these defaults.
const { IST_OFFSET_MS, toISTDateKey } = require('./attendance-calendar');

const DEFAULT_ROUND_TIMES = Object.freeze({
  MORNING:   Object.freeze({ startHour: 6, startMin: 0, endHour: 14, endMin: 0 }),
  AFTERNOON: Object.freeze({ startHour: 14, startMin: 0, endHour: 18, endMin: 0 }),
  EVENING:   Object.freeze({ startHour: 18, startMin: 0, endHour: 22, endMin: 0 }),
  NIGHT:     Object.freeze({ startHour: 22, startMin: 0, endHour: 6, endMin: 0 }),
  GENERAL:   Object.freeze({ startHour: 0, startMin: 0, endHour: 0, endMin: 0 })
});

// The defaults with the hospital's saved rows (prisma.shiftConfig.findMany) laid over them.
function roundTimes(rows) {
  const times = { ...DEFAULT_ROUND_TIMES };
  for (const r of rows) {
    times[r.shift] = { startHour: r.startHour, startMin: r.startMin, endHour: r.endHour, endMin: r.endMin };
  }
  return times;
}

// Each hospital's round times, kept 5 minutes so every cleaning submission does not read
// the database. Saving new round times must call forgetRoundTimes (bug C2).
// shortcut: kept in this process only; with several app servers, clear it on all of them.
const cache = new Map();
const CACHE_MS = 5 * 60 * 1000;

async function orgRoundTimes(prisma, orgId) {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.times;
  const times = roundTimes(await prisma.shiftConfig.findMany({ where: { orgId } }));
  cache.set(orgId, { times, at: Date.now() });
  return times;
}

// Where a cleaning round stands on an India date at the moment `now`: 'upcoming' (not started
// yet), 'running' or 'ended'. Today's figures count only rounds that have started, and a round
// is missed only once it has ended (owner's rule 2026-12-24, bug R2). Past dates: every round
// has ended. The whole-day General round ends at 23:00, as the overdue list always had it.
// shortcut: a round over midnight (22:00-06:00) is 'upcoming' between its two parts; revisit
// with the night-round bugs (BUGS.md N1-N5).
function roundState(times, shift, dateStr, now) {
  const today = toISTDateKey(now);
  if (dateStr < today) return 'ended';
  if (dateStr > today) return 'upcoming';
  const india = new Date(now.getTime() + IST_OFFSET_MS);
  const mins = india.getUTCHours() * 60 + india.getUTCMinutes();
  if (shift === 'GENERAL') return mins >= 23 * 60 ? 'ended' : 'running';
  const c = times[shift];
  if (!c) return 'running';
  const start = c.startHour * 60 + (c.startMin || 0);
  const end = c.endHour * 60 + (c.endMin || 0);
  if (end > start) return mins < start ? 'upcoming' : mins >= end ? 'ended' : 'running';
  return mins >= start || mins < end ? 'running' : 'upcoming';
}

// The night of a round over midnight that begins on an India date, as { from, to }; null for a daytime round.
function nightOf(times, shift, dateStr) {
  const c = shift === 'GENERAL' ? null : times[shift];
  if (!c) return null;
  const start = c.startHour * 60 + (c.startMin || 0), end = c.endHour * 60 + (c.endMin || 0);
  if (end >= start) return null;
  const day = Date.parse(dateStr + 'T00:00:00Z') - IST_OFFSET_MS;
  return { from: new Date(day + start * 60000), to: new Date(day + (end + 1440) * 60000) };
}

// Today's screens: has this round nothing to show yet? A round over midnight never: between its end
// and its next start the records counted are last night's, so its rooms are required and the ones
// not done were missed (they were left out, and the night read 60 of 60).
function notStartedToday(times, shift, dateStr, now) {
  const c = times[shift];
  if (shift !== 'GENERAL' && c && c.endHour * 60 + (c.endMin || 0) < c.startHour * 60 + (c.startMin || 0)) return dateStr > toISTDateKey(now);
  return roundState(times, shift, dateStr, now) === 'upcoming';
}

// The one occurrence of a round that the moment `at` belongs to, as { from, to } (to is
// exclusive): the India day for a daytime round. A round over midnight (20:00-06:00) is one
// night: it runs from its start to the next day's start, so 01:00 belongs to the night that
// began the evening before, and that evening's round is a new one (bug N3).
function roundOccurrence(times, shift, at) {
  const dayStart = new Date(toISTDateKey(at) + 'T00:00:00+05:30');
  const DAY = 24 * 60 * 60 * 1000;
  const c = shift === 'GENERAL' ? null : times[shift];
  const start = c ? c.startHour * 60 + (c.startMin || 0) : 0;
  const end = c ? c.endHour * 60 + (c.endMin || 0) : 0;
  if (!c || end >= start) return { from: dayStart, to: new Date(dayStart.getTime() + DAY) };
  const mins = (at.getTime() - dayStart.getTime()) / 60000;
  const from = new Date(dayStart.getTime() + (mins < start ? start - 1440 : start) * 60000);
  return { from, to: new Date(from.getTime() + DAY) };
}

// The India day a cleaning's round belongs to: a night round's cleaning at 01:00 belongs to the
// day the night began.
const roundDay = (times, shift, at) => toISTDateKey(roundOccurrence(times, shift, at).from);

// Which records count on today's screens. A round over midnight is one night (roundOccurrence,
// bug N3): `at` picks the night, and 23:00 and 01:00 count for the same night (bug N5).
// Other rounds: the India day from dayStart. `from` is the earliest moment to read.
function todaysRounds(times, at, dayStart) {
  const nights = {};
  for (const [s, c] of Object.entries(times)) {
    if (s !== 'GENERAL' && c.endHour * 60 + (c.endMin || 0) < c.startHour * 60 + (c.startMin || 0)) nights[s] = roundOccurrence(times, s, at);
  }
  const from = new Date(Math.min(dayStart.getTime(), ...Object.values(nights).map(w => w.from.getTime())));
  const counts = (r) => nights[r.shift] ? r.cleanedAt >= nights[r.shift].from && r.cleanedAt < nights[r.shift].to : r.cleanedAt >= dayStart;
  return { from, counts };
}

function forgetRoundTimes(orgId) {
  cache.delete(orgId);
}

module.exports = { DEFAULT_ROUND_TIMES, roundTimes, orgRoundTimes, forgetRoundTimes, roundState, notStartedToday, roundOccurrence, roundDay, nightOf, todaysRounds };
