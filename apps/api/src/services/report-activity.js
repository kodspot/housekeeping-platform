'use strict';

/**
 * Per-worker, per-supervisor and per-location cleaning counts for the
 * organisation PDF report (GET /reports/full).
 *
 * Counts are aggregated in PostgreSQL. The previous implementation loaded
 * every cleaning record in the period through the worker, supervisor and
 * location relations; at production volume that held ~150 MiB per request
 * (the worker many-to-many alone ~100 MiB) and the route accepts any date
 * range, so it grew with history. See services/worker-performance.js for the
 * same fix on /analytics/workers.
 *
 * Inputs are ordered by name then id, so callers that stable-sort by count
 * get ties in name order (the old order was arbitrary).
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} orgId
 * @param {Date} fromDate  cleanedAt lower bound (inclusive)
 * @param {Date} toDate    cleanedAt upper bound (inclusive)
 * @returns {Promise<{
 *   workers: { id: string, name: string, employeeId: string|null, cleanings: number, flagged: number }[],
 *   supervisors: { id: string, name: string, email: string, records: number }[],
 *   locations: { id: string, name: string, type: string, parentName: string|null, cleanings: number, flagged: number }[]
 * }>}
 *   workers: active WORKER-type workers with at least one record in the period.
 *   supervisors: every active supervisor (records may be 0).
 *   locations: every active cleanable location (counts may be 0).
 */
async function getReportActivity(prisma, orgId, fromDate, toDate) {
  const cleanedAt = { gte: fromDate, lte: toDate };

  // Queries run one at a time: each is small and fast, and the API's
  // connection pool is only 3 connections.
  const workers = await prisma.$queryRaw`
    SELECT w.id, w.name, w."employeeId",
           COUNT(cr.id)::int AS cleanings,
           (COUNT(cr.id) FILTER (WHERE cr.status = 'FLAGGED'))::int AS flagged
    FROM "Worker" w
    JOIN "_CleaningRecordToWorker" l ON l."B" = w.id
    JOIN "CleaningRecord" cr ON cr.id = l."A"
    WHERE w."orgId" = ${orgId} AND w."isActive" = true AND w.type = 'WORKER'
      AND cr."cleanedAt" >= ${fromDate} AND cr."cleanedAt" <= ${toDate}
    GROUP BY w.id, w.name, w."employeeId"
    ORDER BY w.name ASC, w.id ASC`;

  const supervisorList = await prisma.user.findMany({
    where: { orgId, role: 'SUPERVISOR', isActive: true },
    select: { id: true, name: true, email: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }]
  });
  const recordsBySupervisor = new Map();
  if (supervisorList.length > 0) {
    const groups = await prisma.cleaningRecord.groupBy({
      by: ['supervisorId'],
      where: { supervisorId: { in: supervisorList.map(s => s.id) }, cleanedAt },
      _count: { _all: true }
    });
    for (const g of groups) recordsBySupervisor.set(g.supervisorId, g._count._all);
  }

  const locationList = await prisma.location.findMany({
    where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } },
    select: { id: true, name: true, type: true, parent: { select: { name: true } } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }]
  });
  // Records always belong to their location's organisation, so filtering by
  // orgId (indexed with cleanedAt) is equivalent to filtering by location.
  const locationGroups = await prisma.cleaningRecord.groupBy({
    by: ['locationId', 'status'],
    where: { orgId, cleanedAt },
    _count: { _all: true }
  });
  const countsByLocation = new Map();
  for (const g of locationGroups) {
    const c = countsByLocation.get(g.locationId) || { cleanings: 0, flagged: 0 };
    c.cleanings += g._count._all;
    if (g.status === 'FLAGGED') c.flagged += g._count._all;
    countsByLocation.set(g.locationId, c);
  }

  return {
    workers,
    supervisors: supervisorList.map(s => ({ ...s, records: recordsBySupervisor.get(s.id) || 0 })),
    locations: locationList.map(l => {
      const c = countsByLocation.get(l.id) || { cleanings: 0, flagged: 0 };
      return { id: l.id, name: l.name, type: l.type, parentName: l.parent ? l.parent.name : null, cleanings: c.cleanings, flagged: c.flagged };
    })
  };
}

module.exports = { getReportActivity };
