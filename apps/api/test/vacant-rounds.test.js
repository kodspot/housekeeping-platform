'use strict';

// Vacant rooms, rule 2 (owner, 2026-12-23): a round is not required only if the room was
// vacant when the round STARTED. Times below are India time on 17 Dec 2026.

const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://unused:unused@127.0.0.1:1/unused';
const { vacantAtRoundStart, roundStart } = require('../src/services/room-vacancy');
const { DEFAULT_ROUND_TIMES } = require('../src/services/round-times');

const times = { ...DEFAULT_ROUND_TIMES, MORNING: { startHour: 9, startMin: 0, endHour: 13, endMin: 0 }, AFTERNOON: { startHour: 13, startMin: 0, endHour: 17, endMin: 0 } };
const at = (day, hhmm) => new Date(`2026-12-${day}T${hhmm}:00+05:30`);
const DAY = '2026-12-17';
const later = at(18, '12:00'); // the report is opened the next day
const vacant = (from, to, shift, now = later, day = DAY) => vacantAtRoundStart([{ vacantAt: from, occupiedAt: to }], times, day, shift, now);

test('patient leaves at 10:30: the morning round stays required, the afternoon is vacant', () => {
  assert.equal(vacant(at(17, '10:30'), null, 'MORNING'), false);
  assert.equal(vacant(at(17, '10:30'), null, 'AFTERNOON'), true);
});

test('vacant since yesterday, patient admitted 12:55: morning vacant (not missed), afternoon required', () => {
  assert.equal(vacant(at(16, '15:00'), at(17, '12:55'), 'MORNING'), true);
  assert.equal(vacant(at(16, '15:00'), at(17, '12:55'), 'AFTERNOON'), false);
});

test('patient admitted 9:05, just after the round started: that round is still vacant', () => {
  assert.equal(vacant(at(16, '15:00'), at(17, '09:05'), 'MORNING'), true);
});

test('marked vacant at 12:56 to escape a late round: the round stays required', () => {
  assert.equal(vacant(at(17, '12:56'), null, 'MORNING'), false);
});

test('vacant then occupied a minute later inside a round excuses nothing', () => {
  assert.equal(vacant(at(17, '10:00'), at(17, '10:01'), 'MORNING'), false);
  assert.equal(vacant(at(17, '10:00'), at(17, '10:01'), 'AFTERNOON'), false);
});

test('marked exactly at the round start counts; occupied exactly at the start does not', () => {
  assert.equal(vacant(at(17, '09:00'), null, 'MORNING'), true);
  assert.equal(vacant(at(16, '09:00'), at(17, '09:00'), 'MORNING'), false);
});

test('a round that has not started yet is judged as of now', () => {
  const now = at(17, '11:00');
  assert.equal(vacant(at(17, '10:30'), null, 'AFTERNOON', now), true, 'vacant now: the afternoon shows vacant');
  assert.equal(vacant(at(17, '08:00'), at(17, '10:45'), 'AFTERNOON', now), false, 'occupied again before it starts: required');
  assert.equal(vacant(at(17, '11:30'), null, 'AFTERNOON', now), false, 'a mark later than now is not known yet');
});

test('the whole-day General round is judged at the start of the India day', () => {
  assert.equal(vacant(at(16, '23:00'), null, 'GENERAL'), true);
  assert.equal(vacant(at(17, '00:30'), null, 'GENERAL'), false, 'patient was there at midnight');
  assert.equal(vacant(at(16, '23:00'), at(17, '09:30'), 'GENERAL'), true, 'admitted in the morning: that day is vacant');
  assert.equal(roundStart(times, DAY, 'GENERAL'), at(17, '00:00').getTime());
});

test('a night round (22:00-06:00) is judged at the start of the day it is filed under', () => {
  assert.equal(roundStart(times, DAY, 'NIGHT'), at(17, '00:00').getTime());
  assert.equal(roundStart(times, DAY, 'MORNING'), at(17, '09:00').getTime());
});

test('no vacancies, or only other days: required', () => {
  assert.equal(vacantAtRoundStart([], times, DAY, 'MORNING', later), false);
  assert.equal(vacantAtRoundStart(undefined, times, DAY, 'MORNING', later), false);
  assert.equal(vacant(at(15, '08:00'), at(16, '20:00'), 'MORNING'), false);
});
