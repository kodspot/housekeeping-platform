'use strict';

// How one person's month is counted (services/attendance-calendar.js summarisePeriod), in the
// three ways a hospital can choose (setting "Weekly offs and holidays are counted"):
//   CLASSIC   as before: must give exactly the numbers pinned in
//             test/integration/attendance-month-examples.int.test.js;
//   FIXED     fixed weekly off days, counted only for the days a person was employed, and a
//             day never paid twice;
//   FLEXIBLE  the hospital works every day; each person takes the month's offs on any day.
// September 2026 (30 days, Sundays 6, 13, 20, 27) and October 2026 (31 days, Sundays 4, 11, 18,
// 25; a full holiday on Tue 20, a half-day holiday on Fri 30, a holiday on Sunday 25).
// The same people as the database test. No database: Prisma is not touched.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath; stub.loaded = true; stub.exports = { prisma: {} };
require.cache[prismaPath] = stub;
const { summarisePeriod } = require('../src/services/attendance-calendar');

const TODAY = '2026-12-30';
const key = (month, n) => `2026-${String(month).padStart(2, '0')}-${String(n).padStart(2, '0')}`;
function calendar(month, last, mode, holidays = {}) {
  const days = [];
  for (let n = 1; n <= last; n++) {
    const entry = holidays[n] || null;
    days.push({ key: key(month, n), mode, offWeekday: new Date(key(month, n) + 'T00:00:00Z').getUTCDay() === 0, holiday: entry === 'full' || entry === 'half' ? entry : null, entry });
  }
  return { days };
}
const { PEOPLE, OCT_HOLIDAYS, FIXED, FLEXIBLE, CLASSIC, row, except } = require('./month-examples');
const marks = (month, present, other = {}) => {
  const m = {};
  for (const n of present) m[key(month, n)] = 'PRESENT';
  for (const [status, days] of Object.entries(other)) for (const n of days) m[key(month, n)] = status;
  return m;
};
const marksOf = (name) => marks(PEOPLE[name].month, PEOPLE[name].present, PEOPLE[name].other);
const count = (name, mode) => {
  const p = PEOPLE[name];
  return summarisePeriod(calendar(p.month, p.last, mode, p.month === 10 ? OCT_HOLIDAYS : {}), marksOf(name), new Date(p.join + 'T00:00:00Z'), TODAY, null);
};

test('CLASSIC: exactly the numbers the reports gave before (the database test pins the same)', () => {
  const expected = CLASSIC;
  for (const [name, want] of Object.entries(expected)) {
    const s = count(name, 'CLASSIC');
    assert.deepEqual([s.present, s.absent, s.autoAbsent, s.leave, s.halfDay, s.payableDays, s.attendancePercent], want, name);
  }
  assert.deepEqual([count('Ravi', 'CLASSIC').offDaysWorked, count('Nina', 'CLASSIC').offDaysWorked, count('Hitesh', 'CLASSIC').offDaysWorked], [4, 2, 0], 'the individual report\'s "weekly offs worked"');
});

test('FIXED weekly off: the same totals for a full month; offs and holidays only for the days employed, and paid once', () => {
  for (const [name, want] of Object.entries(FIXED)) assert.deepEqual(row(count(name, 'FIXED')), want, name);
});

test('FLEXIBLE offs: a day not worked is one of the month\'s offs first, Absent only after they are used; holidays are apart', () => {
  for (const [name, want] of Object.entries(FLEXIBLE)) assert.deepEqual(row(count(name, 'FLEXIBLE')), want, name);
  // October: 3 offs + 2 holidays = the 5 paid days the old counting gave (4 Sundays + 1 holiday):
  // a holiday on a Sunday is not also an off.
});

test('FLEXIBLE offs: Leave is paid only beyond the offs; unmarked days use the offs before Leave does', () => {
  // 24 worked, 4 days simply not worked, 2 days of Leave: the 4 are his offs, the Leave is paid.
  const s = summarisePeriod(calendar(9, 30, 'FLEXIBLE'), marks(9, except(30, [2, 3, 9, 16, 23, 24]), { LEAVE: [23, 24] }), new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual(row(s), [24, 0, 2, 0, 30, 4, 4, 0, 0, 92]);
  // 25 worked, 1 day not worked, 4 days of Leave: 1 + 3 are his offs, 1 Leave is paid.
  const t = summarisePeriod(calendar(9, 30, 'FLEXIBLE'), marks(9, except(30, [2, 3, 9, 16, 23]), { LEAVE: [3, 9, 16, 23] }), new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual(row(t), [25, 0, 1, 0, 30, 4, 4, 0, 0, 96]);
});

test('two months in one report: each month keeps its own offs and its own counting', () => {
  const sep = calendar(9, 30, 'CLASSIC'), oct = calendar(10, 31, 'FLEXIBLE', OCT_HOLIDAYS);
  const both = { days: [...sep.days, ...oct.days] };
  const m = { ...marksOf('Ravi'), ...marksOf('Hari') };
  const s = summarisePeriod(both, m, new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.equal(s.payableDays, 30 + 31, 'September as before, October flexible');
  assert.equal(s.absent, 4, 'September\'s weekday offs still read Absent: that month keeps the old counting');
});

test('part of a flexible month: the offs of the days shown; a day still open is neither off nor Absent', () => {
  // 1-15 September: Sundays 6 and 13, so 2 offs. He did not work the 2nd, the 9th and the 10th.
  const half = { days: calendar(9, 30, 'FLEXIBLE').days.slice(0, 15) };
  const s = summarisePeriod(half, marks(9, except(15, [2, 9, 10])), new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual(row(s), [12, 1, 0, 0, 14, 2, 2, 0, 0, 92]);
  // Looked at on 10 September: the 10th and later are still open.
  const open = summarisePeriod(calendar(9, 30, 'FLEXIBLE'), marks(9, except(9, [2, 9])), new Date('2026-01-01T00:00:00Z'), '2026-09-10', null);
  assert.deepEqual([open.present, open.absent, open.unmarked, open.offsTaken], [7, 0, 21, 2]);
});

// ── Which days read "Off" (flexOffDays): the same rule as the count, day by day ──
const { flexOffDays } = require('../src/services/attendance-calendar');

test('flexible month, day by day: the first days not worked are the offs, in date order; later ones are absences', () => {
  // Mohan did not work the 2nd, 3rd, 9th, 16th, 23rd and 24th: the first four are his offs.
  const offs = flexOffDays(calendar(9, 30, 'FLEXIBLE'), marksOf('Mohan'), new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual([...offs.entries()], [['2026-09-02', 1], ['2026-09-03', 2], ['2026-09-09', 3], ['2026-09-16', 4]]);
  // Days marked Absent count the same; Leave days are used only when offs are left over.
  const leela = flexOffDays(calendar(9, 30, 'FLEXIBLE'), marksOf('Leela'), new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual([...leela.keys()], ['2026-09-02', '2026-09-09', '2026-09-16', '2026-09-23']);
  // A holiday is never an off; a month counted another way has none.
  const hari = flexOffDays(calendar(10, 31, 'FLEXIBLE', OCT_HOLIDAYS), marksOf('Hari'), new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual([...hari.keys()], ['2026-10-04', '2026-10-11', '2026-10-18']);
  assert.equal(flexOffDays(calendar(9, 30, 'FIXED'), marksOf('Mohan'), new Date('2026-01-01T00:00:00Z'), TODAY, null).size, 0);
  // A day still open (today or later) is not an off yet.
  assert.deepEqual([...flexOffDays(calendar(9, 30, 'FLEXIBLE'), {}, new Date('2026-01-01T00:00:00Z'), '2026-09-03', null).keys()], ['2026-09-01', '2026-09-02']);
});

// ── Review findings (30 Dec), each failing before its fix ──

test('flexible offs: Leave on a half-day holiday is one day at most, as in a fixed hospital', () => {
  // Works every Mon-Sat except the holiday (20th); the 3 Sundays not worked are the offs; Leave on the half-day holiday (30th).
  const m = marks(10, except(31, [4, 11, 18, 25, 20, 30]), { LEAVE: [30] });
  const flex = summarisePeriod(calendar(10, 31, 'FLEXIBLE', OCT_HOLIDAYS), m, new Date('2026-01-01T00:00:00Z'), TODAY, null);
  const fixed = summarisePeriod(calendar(10, 31, 'FIXED', OCT_HOLIDAYS), m, new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.equal(fixed.payableDays, 31);
  assert.equal(flex.payableDays, 31, 'not 31.5');
});

test('new counting: a day worked before the recorded joining date still counts as worked', () => {
  // Joining date entered as the 16th, but she was marked Present on the 14th and 15th too.
  const m = marks(9, except(30, [6, 13, 20, 27]).filter(n => n >= 14));
  for (const mode of ['FIXED', 'FLEXIBLE']) {
    const s = summarisePeriod(calendar(9, 30, mode), m, new Date('2026-09-16T00:00:00Z'), TODAY, null);
    assert.deepEqual([s.present, s.payableDays, s.offsAllowed], [15, 17, 2], mode + ': 15 days worked + the 2 Sundays since she joined');
  }
});

test('flexible offs: "not marked" absences are counted in date order, like the day list', () => {
  // Not worked: 2 (marked Absent), 3, 9, 16 (not marked), 23 (marked Absent), 24 (not marked).
  // The first four are the offs; the 23rd (marked) and the 24th (not marked) are the absences.
  const m = marks(9, except(30, [2, 3, 9, 16, 23, 24]), { ABSENT: [2, 23] });
  const s = summarisePeriod(calendar(9, 30, 'FLEXIBLE'), m, new Date('2026-01-01T00:00:00Z'), TODAY, null);
  assert.deepEqual([s.absent, s.autoAbsent], [2, 1]);
});

// ── Offs noted in advance (owner 2026-12-30): a label, never a rule ──
const noted = (cal, days) => ({ ...cal, planned: new Set(days.map(n => key(9, n))) });
const offsOf = (cal, m) => [...flexOffDays(cal, m, '2026-01-01', TODAY, null).keys()].sort().map(k => Number(k.slice(8)));

test('notes decide which days read Off, never how many: every total is the same with and without them', () => {
  const cal = calendar(9, 30, 'FLEXIBLE');
  const m = marks(9, except(30, [2, 3, 9, 16, 23, 24])); // 6 days off, 4 offs
  const plain = summarisePeriod(cal, m, '2026-01-01', TODAY, null);
  assert.deepEqual([plain.offsAllowed, plain.offsTaken, plain.absent, plain.payableDays], [4, 4, 2, 28]);
  for (const days of [[23, 24], [24], [2, 3, 9, 16, 23, 24], [10], []]) {
    assert.deepEqual(summarisePeriod(noted(cal, days), m, '2026-01-01', TODAY, null), plain, 'noted: ' + days.join(','));
  }
  assert.deepEqual(offsOf(cal, m), [2, 3, 9, 16], 'no notes: the first four days not worked');
  assert.deepEqual(offsOf(noted(cal, [23, 24]), m), [2, 3, 23, 24], 'the noted days first, then by date');
  assert.deepEqual(offsOf(noted(cal, [2, 3, 9, 16, 23, 24]), m), [2, 3, 9, 16], 'more notes than offs: the first four by date');
  assert.deepEqual(offsOf(noted(cal, [10]), m), [2, 3, 9, 16], 'a note on a day he then worked is nothing');
});

test('notes never push paid Leave out: days not worked fill the offs before Leave days, noted or not', () => {
  const cal = calendar(9, 30, 'FLEXIBLE');
  const m = marks(9, except(30, [2, 9, 16, 23, 24]), { LEAVE: [2, 9, 16, 23], ABSENT: [24] });
  const plain = summarisePeriod(cal, m, '2026-01-01', TODAY, null);
  assert.deepEqual([plain.offsTaken, plain.leave, plain.absent, plain.payableDays], [4, 1, 0, 30]);
  assert.deepEqual(summarisePeriod(noted(cal, [23]), m, '2026-01-01', TODAY, null), plain);
  assert.deepEqual(offsOf(noted(cal, [23]), m), [2, 9, 23, 24], 'the Absent day, then Leave days: the noted one first');
});

// Review, 30 Dec: the one figure that can move with a note. Which day is left over as the
// absence changes, so "of which not marked" follows it; the absences themselves do not.
test('the "not marked" share of the absences follows the day that reads Absent', () => {
  const cal = calendar(9, 30, 'FLEXIBLE');
  const m = marks(9, except(30, [1, 2, 3, 4, 10]), { ABSENT: [10] }); // four days unmarked, one marked Absent
  const plain = summarisePeriod(cal, m, '2026-01-01', TODAY, null), withNote = summarisePeriod(noted(cal, [10]), m, '2026-01-01', TODAY, null);
  assert.deepEqual([plain.absent, plain.autoAbsent, withNote.absent, withNote.autoAbsent], [1, 0, 1, 1]);
  assert.deepEqual({ ...withNote, autoAbsent: 0 }, plain, 'nothing else moves');
});

// ── The hospital's paid-day rules (settings, owner 2026-12-30). Left alone they change nothing. ──
const withRule = (cal, change) => ({ ...cal, days: cal.days.map(change) });
const person = (name) => marks(PEOPLE[name].month, PEOPLE[name].present, PEOPLE[name].other);

test('a holiday on a Sunday with offs on any day: one paid day by default; "the off is still given" keeps as many offs as the month has Sundays', () => {
  const oct = calendar(10, 31, 'FLEXIBLE', OCT_HOLIDAYS); // Sunday the 25th is a holiday
  assert.deepEqual(row(summarisePeriod(oct, person('Hari'), '2026-01-01', TODAY, null)), FLEXIBLE.Hari, 'default: 3 offs');
  const both = withRule(oct, d => (d.key === key(10, 25) ? { ...d, offKept: true } : d));
  // Hari did not work his 3 other Sundays: 3 offs taken, the 4th not taken; the holiday is paid as before.
  assert.deepEqual(row(summarisePeriod(both, person('Hari'), '2026-01-01', TODAY, null)), [26, 0, 0, 0, 32, 4, 3, 1, 0, 100]);
  assert.deepEqual(offsOf2(both, person('Hari')), [4, 11, 18], 'the holiday itself is never one of the offs');
});
const offsOf2 = (cal, m) => [...flexOffDays(cal, m, '2026-01-01', TODAY, null).keys()].sort().map(k => Number(k.slice(8)));

test('offs not taken: paid by default as "off days worked"; when they lapse only the offs taken are paid', () => {
  const sep = calendar(9, 30, 'FLEXIBLE');
  assert.deepEqual(row(summarisePeriod(sep, person('Asha'), '2026-01-01', TODAY, null)), FLEXIBLE.Asha); // 28 worked, 2 offs taken, 2 not: 32
  const lapse = withRule(sep, d => ({ ...d, pay: { offsPaid: true, unusedLapse: true } }));
  assert.deepEqual(row(summarisePeriod(lapse, person('Asha'), '2026-01-01', TODAY, null)), [28, 0, 0, 0, 30, 4, 2, 2, 0, 100], '28 worked + the 2 offs she took; the 2 not taken are shown, not paid');
  assert.deepEqual(row(summarisePeriod(lapse, person('Ravi'), '2026-01-01', TODAY, null)), FLEXIBLE.Ravi, 'someone who took all four is as before');
  assert.deepEqual(row(summarisePeriod(lapse, person('Mohan'), '2026-01-01', TODAY, null)), FLEXIBLE.Mohan);
});

test('weekly offs that are not paid days: offs still read as offs, never absences, and add nothing to the payable days', () => {
  const unpaid = d => ({ ...d, pay: { offsPaid: false, unusedLapse: false } });
  const fixed = withRule(calendar(9, 30, 'FIXED'), unpaid), flex = withRule(calendar(9, 30, 'FLEXIBLE'), unpaid);
  assert.deepEqual(row(summarisePeriod(fixed, person('Sunita'), '2026-01-01', TODAY, null)), [26, 0, 0, 0, 26, 4, 4, 0, 0, 100], 'Mon-Sat worked: 26 days, 4 offs shown, 0 absences');
  assert.deepEqual(row(summarisePeriod(fixed, person('Priya'), '2026-01-01', TODAY, null)), [27, 0, 0, 0, 27, 4, 3, 1, 0, 100], 'a Sunday worked is a day worked');
  assert.deepEqual(row(summarisePeriod(fixed, person('Arun'), '2026-01-01', TODAY, null)), [24, 2, 0, 0, 24, 4, 4, 0, 0, 92]);
  assert.deepEqual(row(summarisePeriod(flex, person('Ravi'), '2026-01-01', TODAY, null)), [26, 0, 0, 0, 26, 4, 4, 0, 0, 100]);
  assert.deepEqual(row(summarisePeriod(flex, person('Mohan'), '2026-01-01', TODAY, null)), [24, 2, 0, 0, 24, 4, 4, 0, 0, 92], 'two days beyond his offs are still absences');
  // Holidays stay paid.
  const oct = withRule(calendar(10, 31, 'FIXED', OCT_HOLIDAYS), unpaid);
  assert.equal(summarisePeriod(oct, person('Hari'), '2026-01-01', TODAY, null).payableDays, FIXED.Hari[4] - 3); // the 3 Sundays that are not holidays are unpaid; the holiday on Sunday the 25th is paid (review, 30 Dec)
});

test('the old counting takes no notice of these rules', () => {
  const classic = withRule(calendar(9, 30, 'CLASSIC'), d => ({ ...d, offKept: true, pay: { offsPaid: false, unusedLapse: true } }));
  const s = summarisePeriod(classic, person('Ravi'), '2026-01-01', TODAY, null);
  assert.deepEqual([s.present, s.absent, s.autoAbsent, s.leave, s.halfDay, s.payableDays, s.attendancePercent], CLASSIC.Ravi);
});

// ── Swapped off (owner 2026-12-30): fixed Sunday off, works a Sunday, takes Tuesday instead ──
test('a noted day off in place of an off day worked reads Off, not Absent; the pay is the same with or without the note', () => {
  const cal = calendar(9, 30, 'FIXED');
  const m = marks(9, except(30, [8, 13, 20, 27])); // worked Sunday the 6th, not Tuesday the 8th
  const plain = summarisePeriod(cal, m, '2026-01-01', TODAY, null);
  assert.deepEqual(row(plain), [26, 1, 0, 0, 30, 4, 3, 1, 0, 100], 'no note: one absence and one off day worked');
  const swapped = summarisePeriod(noted(cal, [8]), m, '2026-01-01', TODAY, null);
  assert.deepEqual(row(swapped), [26, 0, 0, 0, 30, 4, 4, 0, 0, 100], 'noted: his four offs, no absence, the same 30 days');
  assert.deepEqual([plain.autoAbsent, swapped.autoAbsent], [1, 0]);
  assert.deepEqual([...flexOffDays(noted(cal, [8]), m, '2026-01-01', TODAY, null)], [[key(9, 8), 'swap']]);
  assert.equal(flexOffDays(cal, m, '2026-01-01', TODAY, null).size, 0, 'without a note a fixed month has no such days');
});

test('a swap needs an off day that was worked: a note alone leaves the absence; two notes for one Sunday worked swap the first', () => {
  const cal = calendar(9, 30, 'FIXED');
  const noSunday = marks(9, except(30, [6, 8, 13, 20, 27])); // no Sunday worked, Tuesday the 8th not worked
  assert.deepEqual(row(summarisePeriod(noted(cal, [8]), noSunday, '2026-01-01', TODAY, null)), [25, 1, 0, 0, 29, 4, 4, 0, 0, 96]);
  const two = marks(9, except(30, [8, 15, 13, 20, 27])); // Sunday the 6th worked; the 8th and the 15th not
  assert.deepEqual(row(summarisePeriod(noted(cal, [8, 15]), two, '2026-01-01', TODAY, null)), [25, 1, 0, 0, 29, 4, 4, 0, 0, 96], 'one swap, one absence');
  assert.deepEqual([...flexOffDays(noted(cal, [8, 15]), two, '2026-01-01', TODAY, null).keys()], [key(9, 8)]);
  // A note on a day he worked, or on Leave, is nothing.
  const worked = marks(9, except(30, [13, 20, 27]));
  assert.deepEqual(row(summarisePeriod(noted(cal, [8]), worked, '2026-01-01', TODAY, null)), row(summarisePeriod(cal, worked, '2026-01-01', TODAY, null)));
});

// ── Independent review, 30 Dec 2026: weekly offs that are not paid must not take a holiday or a Leave day with them ──
test('review: offs not paid, fixed off days: a holiday on the person\'s off day is still a paid holiday', () => {
  const unpaid = d => ({ ...d, pay: { offsPaid: false, unusedLapse: false } });
  const oct = withRule(calendar(10, 31, 'FIXED', OCT_HOLIDAYS), unpaid); // Sunday the 25th and Tuesday the 20th are holidays
  const hari = summarisePeriod(oct, person('Hari'), '2026-01-01', TODAY, null);
  // 26 days worked (the half-day holiday tops no day up: he was Present) + 2 holidays; the 3 other Sundays are unpaid offs.
  assert.deepEqual([hari.present, hari.paidHolidays, hari.offsAllowed, hari.payableDays], [26, 2, 3, 28]);
  // Offs paid (the default): the Sunday holiday is the off day's one paid day, as it always was.
  assert.deepEqual(row(summarisePeriod(calendar(10, 31, 'FIXED', OCT_HOLIDAYS), person('Hari'), '2026-01-01', TODAY, null)), FIXED.Hari);
});

test('review: offs not paid, offs on any day: a Leave day stays a paid Leave day; only days not worked are the unpaid offs', () => {
  const unpaid = d => ({ ...d, pay: { offsPaid: false, unusedLapse: false } });
  const flex = withRule(calendar(9, 30, 'FLEXIBLE'), unpaid);
  const oneLeave = summarisePeriod(flex, marks(9, except(30, [10]), { LEAVE: [10] }), '2026-01-01', TODAY, null);
  assert.deepEqual([oneLeave.present, oneLeave.leave, oneLeave.offsTaken, oneLeave.payableDays], [29, 1, 0, 30], '29 worked + the Leave day');
  const leela = summarisePeriod(flex, person('Leela'), '2026-01-01', TODAY, null); // 26 worked, Leave on 4 days
  assert.deepEqual([leela.present, leela.leave, leela.offsTaken, leela.absent, leela.payableDays], [26, 4, 0, 0, 30]);
  // With paid offs (the default) her Leave days are her offs, paid once: as before.
  assert.deepEqual(row(summarisePeriod(calendar(9, 30, 'FLEXIBLE'), person('Leela'), '2026-01-01', TODAY, null)), FLEXIBLE.Leela);
});
