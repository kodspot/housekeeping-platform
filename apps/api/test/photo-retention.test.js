'use strict';

// Hospitals keep their data (decision 2026-12-05; DPDP Rules 2025 rule 8(3) asks for at
// least one year). The background scheduler used to delete cleaning photos, ticket
// photos and attendance selfies after 30 days and blank guests' names and phone numbers
// after 180 days. This runs every job the scheduler starts, against a fake database
// full of old data, and fails if any photo is deleted or any guest detail is blanked.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const deletedPhotos = [];
const calls = [];
const oldPhoto = '/images/uploads/org-a/old.webp';
const oldRow = {
  id: 'row-1', imageUrl: oldPhoto, imageUrls: [oldPhoto], resolvedImageUrl: oldPhoto,
  reviewImageUrl: oldPhoto, photoUrl: oldPhoto, loginAt: new Date(0), lastSeenAt: new Date(0)
};
const photoTables = new Set(['cleaningImage', 'ticket', 'attendance']);

// Fake database: every table answers; photo tables return one very old photo.
const prisma = new Proxy({}, {
  get: (_, table) => ({
    findMany: async () => { calls.push(`${table}.findMany`); return photoTables.has(table) ? [oldRow] : []; },
    findFirst: async () => null,
    updateMany: async () => { calls.push(`${table}.updateMany`); return { count: 0 }; },
    update: async () => ({}),
    delete: async () => ({}),
    deleteMany: async () => ({ count: 0 })
  })
});

function fakeModule(relPath, exports) {
  const file = require.resolve(path.join(__dirname, '..', relPath));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
fakeModule('src/lib/prisma.js', { prisma });
fakeModule('src/lib/r2.js', { deleteFromR2: async (url) => { deletedPhotos.push(url); } });

const { startCleanupScheduler } = require('../src/services/cleanup');

test('the background jobs never delete photos or guest details', async () => {
  const jobs = [];
  const realTimeout = global.setTimeout;
  const realInterval = global.setInterval;
  global.setTimeout = (fn) => { jobs.push(fn); return 0; };
  global.setInterval = (fn) => { jobs.push(fn); return 0; };
  try {
    startCleanupScheduler({ debug() {}, info() {}, warn() {}, error() {} });
  } finally {
    global.setTimeout = realTimeout;
    global.setInterval = realInterval;
  }

  jobs.forEach((run) => run()); // the start-up run, the 5-minute run and the daily run
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.ok(calls.includes('loginSession.findMany'), 'the scheduled jobs really ran');
  assert.deepEqual(deletedPhotos, [], 'no photo may be deleted by a background job');
  assert.ok(!calls.includes('ticket.updateMany'), 'guest names and phone numbers are kept');
});
