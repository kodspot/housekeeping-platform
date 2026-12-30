'use strict';

// The people of the two example months, shared by the counting tests.
// September 2026: 30 days, Sundays 6, 13, 20, 27. October 2026: 31 days, Sundays 4, 11, 18, 25;
// a full holiday on Tue 20, a half-day holiday on Fri 30 and a holiday on Sunday 25.

const all = (last) => Array.from({ length: last }, (_, i) => i + 1);
const except = (last, offs) => all(last).filter(n => !offs.includes(n));
const SEP_SUN = [6, 13, 20, 27], OCT_SUN = [4, 11, 18, 25];
const OCT_HOLIDAYS = { 20: 'full', 30: 'half', 25: 'full' };

// name: { month, last (day of the month), present: [days], other: { STATUS: [days] }, join }
const PEOPLE = {
  // September: offs on any day (the live hospital's way)
  Ravi: { month: 9, last: 30, present: except(30, [2, 9, 16, 23]), other: {}, join: '2026-01-01' },
  Asha: { month: 9, last: 30, present: except(30, [2, 16]), other: {}, join: '2026-01-01' },
  Mohan: { month: 9, last: 30, present: except(30, [2, 3, 9, 16, 23, 24]), other: {}, join: '2026-01-01' },
  Nina: { month: 9, last: 30, present: except(30, [18, 25]).filter(n => n >= 16), other: {}, join: '2026-09-16' },
  Leela: { month: 9, last: 30, present: except(30, [2, 9, 16, 23]), other: { LEAVE: [2, 9, 16, 23] }, join: '2026-01-01' },
  Kiran: { month: 9, last: 30, present: except(30, [2, 9, 16, 23]), other: { ABSENT: [2, 9, 16, 23] }, join: '2026-01-01' },
  // September: people who do not work Sundays
  Sunita: { month: 9, last: 30, present: except(30, SEP_SUN), other: {}, join: '2026-01-01' },
  Arun: { month: 9, last: 30, present: except(30, [...SEP_SUN, 10, 11]), other: {}, join: '2026-01-01' },
  Priya: { month: 9, last: 30, present: except(30, SEP_SUN.slice(1)), other: {}, join: '2026-01-01' },
  Neha: { month: 9, last: 30, present: except(30, SEP_SUN).filter(n => n >= 16), other: {}, join: '2026-09-16' },
  // October: holidays
  Hari: { month: 10, last: 31, present: except(31, [...OCT_SUN, 20]), other: {}, join: '2026-01-01' },
  Hema: { month: 10, last: 31, present: except(31, [...OCT_SUN, 20, 30]), other: { HALF_DAY: [30] }, join: '2026-01-01' },
  Hitesh: { month: 10, last: 31, present: except(31, OCT_SUN), other: {}, join: '2026-01-01' },
  Heena: { month: 10, last: 31, present: except(31, [...OCT_SUN, 20]), other: { LEAVE: [20] }, join: '2026-01-01' },
  Harsh: { month: 10, last: 31, present: except(31, OCT_SUN).filter(n => n >= 21), other: {}, join: '2026-10-21' },
  Himani: { month: 10, last: 31, present: except(31, [...OCT_SUN, 20, 21]), other: {}, join: '2026-01-01' }
};

// [present, absent, leave, half days, payable, offs allowed, offs taken, off days worked, holidays worked, attendance %]
const FIXED = {
  Sunita: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],  // every Mon-Sat
  Arun: [24, 2, 0, 0, 28, 4, 4, 0, 0, 92],     // missed 2 days
  Priya: [27, 0, 0, 0, 31, 4, 3, 1, 0, 100],   // also worked one Sunday: paid on top, shown apart
  Neha: [13, 0, 0, 0, 15, 2, 2, 0, 0, 100],    // joined on the 16th: 2 Sundays, not 4 (old counting: 17)
  Ravi: [26, 4, 0, 0, 30, 4, 0, 4, 0, 100],    // works Sundays, off on weekdays: in a fixed hospital those are absences
  Leela: [26, 0, 4, 0, 34, 4, 0, 4, 0, 100],   // paid Leave on weekdays and every Sunday worked
  Hari: [26, 0, 0, 0, 31, 4, 4, 0, 0, 100],    // Present on the half-day holiday: one day, not 1.5 (old: 31.5)
  Hema: [25, 0, 0, 1, 31, 4, 4, 0, 0, 98],     // Half day on the half-day holiday: one day
  Hitesh: [27, 0, 0, 0, 32, 4, 4, 0, 1, 100],  // worked on the holiday: the holiday and the day's work
  Heena: [26, 0, 0, 0, 31, 4, 4, 0, 0, 100],   // Leave marked on the holiday: the holiday only (old: 32.5)
  Harsh: [10, 0, 0, 0, 11, 1, 1, 0, 0, 100],   // joined after the holiday: not credited (old: 15.5)
  Himani: [25, 1, 0, 0, 30, 4, 4, 0, 0, 96]    // the holiday is not an absence; the 21st is
};
const FLEXIBLE = {
  Ravi: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],    // 4 weekdays off: his 4 offs, no absence (old: Absent 4)
  Asha: [28, 0, 0, 0, 32, 4, 2, 2, 0, 100],    // took 2 offs: the other 2 are off days worked
  Mohan: [24, 2, 0, 0, 28, 4, 4, 0, 0, 92],    // 6 days off: 4 offs, 2 absences
  Nina: [13, 0, 0, 0, 15, 2, 2, 0, 0, 100],    // joined on the 16th: 2 offs for her part of the month
  Leela: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],   // her 4 days of Leave are her 4 offs: not paid twice (old: 34)
  Kiran: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],   // marked Absent on his 4 offs: still his offs
  Sunita: [26, 0, 0, 0, 30, 4, 4, 0, 0, 100],  // takes her offs on Sundays
  Arun: [24, 2, 0, 0, 28, 4, 4, 0, 0, 92],
  Priya: [27, 0, 0, 0, 31, 4, 3, 1, 0, 100],
  Hari: [26, 0, 0, 0, 31, 3, 3, 0, 0, 100],    // Diwali not worked: paid, no off used, not Absent
  Hitesh: [27, 0, 0, 0, 32, 3, 3, 0, 1, 100],  // worked on the holiday: shown as a holiday worked
  Heena: [26, 0, 0, 0, 31, 3, 3, 0, 0, 100],   // Leave on the holiday: the holiday only
  Harsh: [10, 0, 0, 0, 11, 0, 0, 0, 0, 100],   // joined after Diwali: only the holiday of his own days (the 25th)
  Himani: [25, 1, 0, 0, 30, 3, 3, 0, 0, 96]
};
// The old counting: [present, absent, of which automatic, leave, half days, payable, attendance %]
const CLASSIC = {
  Ravi: [26, 4, 4, 0, 0, 30, 100], Asha: [28, 2, 2, 0, 0, 32, 100], Mohan: [24, 6, 6, 0, 0, 28, 92],
  Nina: [13, 2, 2, 0, 0, 17, 50], Leela: [26, 0, 0, 4, 0, 34, 100], Kiran: [26, 4, 0, 0, 0, 30, 100],
  Sunita: [26, 0, 0, 0, 0, 30, 100], Arun: [24, 2, 2, 0, 0, 28, 92], Priya: [27, 0, 0, 0, 0, 31, 100], Neha: [13, 0, 0, 0, 0, 17, 50],
  Hari: [26, 0, 0, 0, 0, 31.5, 100], Hema: [25, 0, 0, 0, 1, 31, 98], Hitesh: [27, 0, 0, 0, 0, 32.5, 100],
  Heena: [26, 0, 0, 1, 0, 32.5, 100], Harsh: [10, 0, 0, 0, 0, 15.5, 38], Himani: [25, 1, 1, 0, 0, 30.5, 96]
};
const row = (s) => [s.present, s.absent, s.leave, s.halfDay, s.payableDays, s.offsAllowed, s.offsTaken, s.offDaysWorked, s.holidaysWorked, s.attendancePercent];

module.exports = { PEOPLE, OCT_HOLIDAYS, FIXED, FLEXIBLE, CLASSIC, row, except };
