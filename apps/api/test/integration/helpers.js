'use strict';

// Shared helpers for opt-in PostgreSQL integration tests.
// Only ever used against a disposable database (INTEGRATION_DATABASE_URL).

const crypto = require('node:crypto');

// Deterministic pseudo-random generator so failures are reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

/**
 * Seed one organisation with supervisors, workers (last one inactive), rooms,
 * cleaning records (linked to 1-3 workers, ~15% flagged, some with images)
 * and tickets, spread over 2026-09-01..2026-10-19.
 */
async function seedOrg(prisma, rand, label, { workers: nWorkers, records: nRecords, tickets: nTickets }) {
  const id = crypto.randomUUID();
  await prisma.organization.create({ data: { id, name: `${label} Org`, slug: `${label}-${id.slice(0, 8)}` } });
  const admin = await prisma.user.create({ data: { orgId: id, name: `${label} Admin`, email: `admin-${id.slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const supervisors = [];
  for (const name of ['Sup C', 'Sup A', 'Sup B']) {
    supervisors.push(await prisma.user.create({ data: { orgId: id, name, email: `${name.replace(' ', '')}-${id.slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } }));
  }
  const workers = [];
  for (let i = 0; i < nWorkers; i++) {
    workers.push(await prisma.worker.create({ data: { orgId: id, name: `Worker ${String.fromCharCode(65 + (i % 26))}${i}`, phone: i % 2 ? `90000000${i}` : null, isActive: i !== nWorkers - 1 } }));
  }
  const locations = [];
  for (let i = 0; i < 5; i++) {
    locations.push(await prisma.location.create({ data: { orgId: id, name: `Room ${i}`, type: 'ROOM', qrCode: `${label}-${id.slice(0, 8)}-${i}`.toUpperCase().replace(/[^A-Z0-9]/g, '') } }));
  }
  const start = Date.parse('2026-09-01T00:00:00Z');
  const span = Date.parse('2026-10-19T23:59:00Z') - start;
  for (let i = 0; i < nRecords; i++) {
    const linked = new Set();
    const n = 1 + Math.floor(rand() * 3);
    while (linked.size < n) linked.add(workers[Math.floor(rand() * workers.length)].id);
    const nImages = rand() < 0.4 ? 1 + Math.floor(rand() * 3) : 0;
    await prisma.cleaningRecord.create({
      data: {
        orgId: id,
        locationId: locations[Math.floor(rand() * locations.length)].id,
        supervisorId: supervisors[Math.floor(rand() * supervisors.length)].id,
        status: rand() < 0.15 ? 'FLAGGED' : 'SUBMITTED',
        cleanedAt: new Date(start + Math.floor(rand() * span)),
        workers: { connect: [...linked].map((wid) => ({ id: wid })) },
        images: { create: Array.from({ length: nImages }, (_, k) => ({ imageUrl: `/images/${id}/cleaning/${i}-${k}.webp` })) }
      }
    });
  }
  for (let i = 0; i < nTickets; i++) {
    await prisma.ticket.create({
      data: { orgId: id, locationId: locations[Math.floor(rand() * locations.length)].id, title: `Ticket ${i}`, createdAt: new Date(start + Math.floor(rand() * span)) }
    });
  }
  return { orgId: id, adminId: admin.id };
}

module.exports = { rng, seedOrg };
