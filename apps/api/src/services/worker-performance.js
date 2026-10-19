'use strict';

const { Prisma } = require('@prisma/client');

/**
 * Per-worker performance metrics for GET /analytics/workers.
 *
 * Aggregates in PostgreSQL instead of loading every linked cleaning record.
 * The previous nested-relation query materialised all records for all active
 * workers (all history when no date range is given — the admin dashboard
 * default) and used ~160 MiB per request at production volume, growing daily.
 *
 * Response shape is unchanged: [{ id, name, phone, cleaningCount,
 * flaggedCount, locationTicketCount, supervisors: [{ id, name }], score }]
 * sorted by score desc, ties in worker-name order. supervisors is now ordered
 * by name (it was previously in arbitrary record order).
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} orgId
 * @param {{ gte?: Date, lte?: Date }} dateFilter  cleanedAt bounds (also applied to ticket createdAt)
 */
async function getWorkerPerformance(prisma, orgId, dateFilter = {}) {
  const bounds = [];
  if (dateFilter.gte) bounds.push(Prisma.sql`cr."cleanedAt" >= ${dateFilter.gte}`);
  if (dateFilter.lte) bounds.push(Prisma.sql`cr."cleanedAt" <= ${dateFilter.lte}`);
  const recordBounds = bounds.length ? Prisma.sql`AND ${Prisma.join(bounds, ' AND ')}` : Prisma.empty;

  // Queries run one at a time: each is small and fast, and the API's
  // connection pool is only 3 connections.
  const workers = await prisma.$queryRaw`
    SELECT w.id, w.name, w.phone,
           COUNT(cr.id)::int AS "cleaningCount",
           (COUNT(cr.id) FILTER (WHERE cr.status = 'FLAGGED'))::int AS "flaggedCount"
    FROM "Worker" w
    LEFT JOIN "_CleaningRecordToWorker" l ON l."B" = w.id
    LEFT JOIN "CleaningRecord" cr ON cr.id = l."A" ${recordBounds}
    WHERE w."orgId" = ${orgId} AND w."isActive" = true
    GROUP BY w.id, w.name, w.phone
    ORDER BY w.name ASC`;

  const workerLocations = await prisma.$queryRaw`
    SELECT DISTINCT l."B" AS "workerId", cr."locationId"
    FROM "_CleaningRecordToWorker" l
    JOIN "Worker" w ON w.id = l."B"
    JOIN "CleaningRecord" cr ON cr.id = l."A" ${recordBounds}
    WHERE w."orgId" = ${orgId} AND w."isActive" = true`;

  const workerSupervisors = await prisma.$queryRaw`
    SELECT DISTINCT l."B" AS "workerId", u.id, u.name
    FROM "_CleaningRecordToWorker" l
    JOIN "Worker" w ON w.id = l."B"
    JOIN "CleaningRecord" cr ON cr.id = l."A" ${recordBounds}
    JOIN "User" u ON u.id = cr."supervisorId"
    WHERE w."orgId" = ${orgId} AND w."isActive" = true
    ORDER BY u.name ASC, u.id ASC`;

  const locationsByWorker = new Map();
  const allLocationIds = new Set();
  for (const row of workerLocations) {
    if (!locationsByWorker.has(row.workerId)) locationsByWorker.set(row.workerId, []);
    locationsByWorker.get(row.workerId).push(row.locationId);
    allLocationIds.add(row.locationId);
  }

  const supervisorsByWorker = new Map();
  for (const row of workerSupervisors) {
    if (!supervisorsByWorker.has(row.workerId)) supervisorsByWorker.set(row.workerId, []);
    supervisorsByWorker.get(row.workerId).push({ id: row.id, name: row.name });
  }

  const ticketsByLocation = new Map();
  if (allLocationIds.size > 0) {
    const ticketGroups = await prisma.ticket.groupBy({
      by: ['locationId'],
      where: {
        orgId,
        locationId: { in: [...allLocationIds] },
        ...((dateFilter.gte || dateFilter.lte) ? { createdAt: dateFilter } : {})
      },
      _count: true
    });
    for (const g of ticketGroups) ticketsByLocation.set(g.locationId, g._count);
  }

  const result = workers.map((w) => {
    let locationTicketCount = 0;
    for (const locId of locationsByWorker.get(w.id) || []) {
      locationTicketCount += ticketsByLocation.get(locId) || 0;
    }
    const score = w.cleaningCount - (w.flaggedCount * 3) - locationTicketCount;
    return {
      id: w.id,
      name: w.name,
      phone: w.phone,
      cleaningCount: w.cleaningCount,
      flaggedCount: w.flaggedCount,
      locationTicketCount,
      supervisors: supervisorsByWorker.get(w.id) || [],
      score
    };
  });

  // Stable sort: equal scores keep worker-name order, as before.
  result.sort((a, b) => b.score - a.score);
  return result;
}

module.exports = { getWorkerPerformance };
