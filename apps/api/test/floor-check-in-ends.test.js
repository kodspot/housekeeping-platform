'use strict';

// When a floor check-in ends (owner decision 6, 2026-12-23): today's work shift end, a night
// shift the next morning, midnight India time once the shift is over or none is known.

const { test } = require('node:test');
const assert = require('node:assert/strict');
// Only the pure time rule is tested; the database client is created but never used.
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://unit:unit@127.0.0.1:1/unit';
const { checkInEndsAt } = require('../src/services/floor-check-in');

const ist = (s) => new Date(s + '+05:30');
const DAY = { startHour: 8, startMin: 0, endHour: 16, endMin: 0 };
const NIGHT = { startHour: 22, startMin: 0, endHour: 6, endMin: 0 };
const ends = (scan, o) => checkInEndsAt({ scannedAt: ist(scan), lasts: 'WORK_SHIFT_END', ...o }).toISOString();

test('during a day shift: until the shift ends', () => {
  assert.equal(ends('2026-12-23T10:00:00', { todayShift: DAY }), ist('2026-12-23T16:00:00').toISOString());
});

test('before the shift starts (early arrival): until that shift ends', () => {
  assert.equal(ends('2026-12-23T07:30:00', { todayShift: DAY }), ist('2026-12-23T16:00:00').toISOString());
});

test('after the shift ended: until midnight', () => {
  assert.equal(ends('2026-12-23T17:00:00', { todayShift: DAY }), ist('2026-12-24T00:00:00').toISOString());
});

test('no shift known: until midnight', () => {
  assert.equal(ends('2026-12-23T10:00:00', {}), ist('2026-12-24T00:00:00').toISOString());
});

test('night shift started today: until next morning', () => {
  assert.equal(ends('2026-12-23T23:00:00', { todayShift: NIGHT }), ist('2026-12-24T06:00:00').toISOString());
});

test('after midnight inside last night\'s shift: until this morning', () => {
  assert.equal(ends('2026-12-24T02:00:00', { yesterdayShift: NIGHT, todayShift: DAY }), ist('2026-12-24T06:00:00').toISOString());
});

test('"end of the day" setting: midnight India time, even just before midnight', () => {
  const at = checkInEndsAt({ scannedAt: ist('2026-12-23T23:59:00'), lasts: 'DAY_END', todayShift: DAY });
  assert.equal(at.toISOString(), ist('2026-12-24T00:00:00').toISOString());
});

test('just after midnight India time (still the day before in UTC): ends at the next midnight', () => {
  assert.equal(ends('2026-12-24T00:10:00', {}), ist('2026-12-25T00:00:00').toISOString());
});
