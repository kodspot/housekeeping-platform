'use strict';

// Which occurrence of a round a moment belongs to (bug N3): the India day for daytime
// rounds, the whole night for a round over midnight.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://unused:unused@127.0.0.1:1/unused';
const { roundTimes, roundOccurrence } = require('../src/services/round-times');

const times = roundTimes([
  { shift: 'MORNING', startHour: 8, startMin: 0, endHour: 11, endMin: 0 },
  { shift: 'NIGHT', startHour: 20, startMin: 0, endHour: 6, endMin: 0 }
]);
const ist = (s) => new Date(s + '+05:30');
const occ = (shift, at) => {
  const o = roundOccurrence(times, shift, ist(at));
  return [o.from.toISOString(), o.to.toISOString()];
};
const span = (from, to) => [ist(from).toISOString(), ist(to).toISOString()];

test('a daytime round and the General round are the India day', () => {
  assert.deepEqual(occ('MORNING', '2026-09-17T09:15:00'), span('2026-09-17T00:00:00', '2026-09-18T00:00:00'));
  assert.deepEqual(occ('GENERAL', '2026-09-17T23:59:00'), span('2026-09-17T00:00:00', '2026-09-18T00:00:00'));
  assert.deepEqual(occ('MORNING', '2026-09-17T00:10:00'), span('2026-09-17T00:00:00', '2026-09-18T00:00:00'));
});

test('a night round is one night: 1 AM belongs to the evening before', () => {
  const lastNight = span('2026-09-16T20:00:00', '2026-09-17T20:00:00');
  assert.deepEqual(occ('NIGHT', '2026-09-17T01:00:00'), lastNight);
  assert.deepEqual(occ('NIGHT', '2026-09-17T05:59:00'), lastNight);
  assert.deepEqual(occ('NIGHT', '2026-09-17T10:00:00'), lastNight, 'sent late in the morning: still last night');
  const tonight = span('2026-09-17T20:00:00', '2026-09-18T20:00:00');
  assert.deepEqual(occ('NIGHT', '2026-09-17T20:00:00'), tonight);
  assert.deepEqual(occ('NIGHT', '2026-09-17T23:30:00'), tonight);
});
