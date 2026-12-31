'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { getISTDateStr } = require('../services/attendance-calendar');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');

const VALID_SHIFTS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function isUniqueConstraintError(err) {
  return !!(err && err.code === 'P2002');
}

async function dutyRosterRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN', 'SUPERVISOR'));

  // ── Get my roster for a date/shift (Supervisor) ──
  fastify.get('/duty-roster/mine', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, shift } = request.query;

    if (!date || !isValidDateStr(date)) {
      return reply.code(400).send({ error: 'Valid date required (YYYY-MM-DD)' });
    }
    if (!shift || !VALID_SHIFTS.includes(shift)) {
      return reply.code(400).send({ error: 'Valid shift required' });
    }

    const dateObj = new Date(date + 'T00:00:00Z');

    const roster = await prisma.dutyRoster.findFirst({
      where: { orgId, date: dateObj, shift, supervisorId: request.user.id },
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
        },
        workers: {
          include: {
            worker: { select: { id: true, name: true, employeeId: true, isActive: true } }
          },
          orderBy: { worker: { name: 'asc' } }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    return roster;
  });

  // ── Get all my rosters for a date/shift (Supervisor) ──
  fastify.get('/duty-roster/mine-all', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, shift } = request.query;

    if (!date || !isValidDateStr(date)) {
      return reply.code(400).send({ error: 'Valid date required (YYYY-MM-DD)' });
    }
    if (!shift || !VALID_SHIFTS.includes(shift)) {
      return reply.code(400).send({ error: 'Valid shift required' });
    }

    const dateObj = new Date(date + 'T00:00:00Z');
    const rosters = await prisma.dutyRoster.findMany({
      where: { orgId, date: dateObj, shift, supervisorId: request.user.id },
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
        },
        workers: {
          include: {
            worker: { select: { id: true, name: true, employeeId: true, isActive: true } }
          },
          orderBy: { worker: { name: 'asc' } }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    return { rosters };
  });

  // ── List rosters for a date (Admin: all, Supervisor: own) ──
  fastify.get('/duty-roster', async (request) => {
    const orgId = request.user.orgId;
    const { date, shift, locationId } = request.query;

    const where = { orgId };
    if (date && isValidDateStr(date)) where.date = new Date(date + 'T00:00:00Z');
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;
    if (locationId) where.locationId = locationId;

    // Supervisors only see their own rosters
    if (request.user.role === 'SUPERVISOR') {
      where.supervisorId = request.user.id;
    }

    const rosters = await prisma.dutyRoster.findMany({
      where,
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { name: true } } }
        },
        supervisor: { select: { id: true, name: true } },
        _count: { select: { workers: true } }
      },
      orderBy: [{ date: 'desc' }, { shift: 'asc' }]
    });

    return { rosters };
  });

  // ── Create roster (Supervisor assigns self to location) ──
  fastify.post('/duty-roster', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      locationId: z.string().uuid()
    });

    const data = schema.parse(request.body);

    if (!isValidDateStr(data.date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    // Only allow today or yesterday for supervisors
    const dateObj = new Date(data.date + 'T00:00:00Z');
    const today = new Date(getISTDateStr() + 'T00:00:00Z'); // today in India (UTC midnight is still yesterday until 05:30 IST)
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (request.user.role !== 'ADMIN') {
      if (dateObj < yesterday) {
        return reply.code(400).send({ error: 'Can only create rosters for today or yesterday' });
      }
      if (dateObj > today) {
        return reply.code(400).send({ error: 'Cannot create rosters for future dates' });
      }
    }

    // Validate location belongs to org
    const location = await prisma.location.findFirst({
      where: { id: data.locationId, orgId, isActive: true }
    });
    if (!location) {
      return reply.code(404).send({ error: 'Location not found' });
    }

    // Idempotency guard: if exact roster already exists, return it.
    const existing = await prisma.dutyRoster.findFirst({
      where: {
        orgId,
        date: dateObj,
        shift: data.shift,
        supervisorId: request.user.id,
        locationId: data.locationId
      },
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
        },
        workers: {
          include: { worker: { select: { id: true, name: true, employeeId: true, isActive: true } } },
          orderBy: { worker: { name: 'asc' } }
        }
      }
    });
    if (existing) {
      return existing;
    }

    let roster;
    try {
      roster = await prisma.dutyRoster.create({
        data: {
          orgId,
          date: dateObj,
          shift: data.shift,
          locationId: data.locationId,
          supervisorId: request.user.id
        },
        include: {
          location: {
            select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
          },
          workers: true
        }
      });
    } catch (err) {
      // Race-safe idempotency: concurrent requests for same roster should return the same row.
      if (!isUniqueConstraintError(err)) throw err;
      const raced = await prisma.dutyRoster.findFirst({
        where: {
          orgId,
          date: dateObj,
          shift: data.shift,
          supervisorId: request.user.id,
          locationId: data.locationId
        },
        include: {
          location: {
            select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
          },
          workers: true
        }
      });
      if (!raced) throw err;
      return raced;
    }

    audit({ ...auditCtx(request), action: 'duty_roster_created', entityType: 'DutyRoster', entityId: roster.id, newValue: { date: data.date, shift: data.shift, locationName: roster.location?.name } });

    return roster;
  });

  // ── Atomic bulk create/get rosters for multiple floors ──
  fastify.post('/duty-roster/bulk', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      locationIds: z.array(z.string().uuid()).min(1).max(50).transform(ids => [...new Set(ids)])
    });

    const data = schema.parse(request.body);
    if (!isValidDateStr(data.date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    const dateObj = new Date(data.date + 'T00:00:00Z');
    const today = new Date(getISTDateStr() + 'T00:00:00Z'); // today in India (UTC midnight is still yesterday until 05:30 IST)
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (request.user.role !== 'ADMIN') {
      if (dateObj < yesterday) {
        return reply.code(400).send({ error: 'Can only create rosters for today or yesterday' });
      }
      if (dateObj > today) {
        return reply.code(400).send({ error: 'Cannot create rosters for future dates' });
      }
    }

    const locations = await prisma.location.findMany({
      where: { id: { in: data.locationIds }, orgId, isActive: true },
      select: { id: true }
    });
    if (locations.length !== data.locationIds.length) {
      return reply.code(400).send({ error: 'One or more locations not found or inactive' });
    }

    let txResult;
    try {
      txResult = await prisma.$transaction(async (tx) => {
        let createdCount = 0;
        const rosterIds = [];

        for (const locationId of data.locationIds) {
          let roster = await tx.dutyRoster.findFirst({
            where: {
              orgId,
              date: dateObj,
              shift: data.shift,
              supervisorId: request.user.id,
              locationId
            },
            select: { id: true }
          });

          if (!roster) {
            roster = await tx.dutyRoster.create({
              data: {
                orgId,
                date: dateObj,
                shift: data.shift,
                locationId,
                supervisorId: request.user.id
              },
              select: { id: true }
            });
            createdCount++;
          }

          rosterIds.push(roster.id);
        }

        return { rosterIds, createdCount };
      });
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;

      // Concurrent request created one/all rosters first. Return the now-existing set.
      const raced = await prisma.dutyRoster.findMany({
        where: {
          orgId,
          date: dateObj,
          shift: data.shift,
          supervisorId: request.user.id,
          locationId: { in: data.locationIds }
        },
        select: { id: true, locationId: true }
      });

      if (raced.length !== data.locationIds.length) {
        throw err;
      }

      const byLocation = new Map(raced.map(r => [r.locationId, r.id]));
      txResult = {
        rosterIds: data.locationIds.map(locationId => byLocation.get(locationId)).filter(Boolean),
        createdCount: 0
      };
    }

    const rosters = await prisma.dutyRoster.findMany({
      where: { id: { in: txResult.rosterIds }, orgId },
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
        },
        workers: {
          include: { worker: { select: { id: true, name: true, employeeId: true, isActive: true } } },
          orderBy: { worker: { name: 'asc' } }
        }
      }
    });

    const byId = new Map(rosters.map(r => [r.id, r]));
    const orderedRosters = txResult.rosterIds.map(id => byId.get(id)).filter(Boolean);

    audit({
      ...auditCtx(request),
      action: 'duty_roster_bulk_create',
      entityType: 'DutyRoster',
      newValue: {
        date: data.date,
        shift: data.shift,
        locationCount: data.locationIds.length,
        createdCount: txResult.createdCount,
        existingCount: data.locationIds.length - txResult.createdCount,
        rosterIds: txResult.rosterIds
      }
    });

    return {
      rosters: orderedRosters,
      createdCount: txResult.createdCount,
      existingCount: data.locationIds.length - txResult.createdCount
    };
  });

  // ── Update roster location (change floor) ──
  fastify.patch('/duty-roster/:id', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    const roster = await prisma.dutyRoster.findFirst({ where: { id, orgId } });
    if (!roster) return reply.code(404).send({ error: 'Roster not found' });

    // Only own rosters for supervisors
    if (request.user.role === 'SUPERVISOR' && roster.supervisorId !== request.user.id) {
      return reply.code(403).send({ error: 'Not your roster' });
    }

    const schema = z.object({ locationId: z.string().uuid() });
    const data = schema.parse(request.body);

    const location = await prisma.location.findFirst({
      where: { id: data.locationId, orgId, isActive: true }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found' });

    const updated = await prisma.dutyRoster.update({
      where: { id },
      data: { locationId: data.locationId },
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
        },
        workers: {
          include: { worker: { select: { id: true, name: true, employeeId: true, isActive: true } } },
          orderBy: { worker: { name: 'asc' } }
        }
      }
    });

    audit({ ...auditCtx(request), action: 'duty_roster_location_changed', entityType: 'DutyRoster', entityId: id, oldValue: { locationId: roster.locationId }, newValue: { locationId: data.locationId, locationName: updated.location?.name } });

    return updated;
  });

  // ── Update workers in roster ──
  fastify.put('/duty-roster/:id/workers', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    const roster = await prisma.dutyRoster.findFirst({ where: { id, orgId } });
    if (!roster) return reply.code(404).send({ error: 'Roster not found' });

    if (request.user.role === 'SUPERVISOR' && roster.supervisorId !== request.user.id) {
      return reply.code(403).send({ error: 'Not your roster' });
    }

    const schema = z.object({
      workerIds: z.array(z.string().uuid()).max(200).transform(ids => [...new Set(ids)]),
      // The list as this phone last read it. Changed since then on another phone (one supervisor
      // may use two): what she added and removed here is applied to the list of now, so neither
      // phone's change is lost. Pages from before this field do not send it: the list is replaced.
      was: z.array(z.string().uuid()).max(500).optional()
    });
    const data = schema.parse(request.body);

    // Validate workers belong to org and are active
    if (data.workerIds.length > 0) {
      const workers = await prisma.worker.findMany({
        where: { id: { in: data.workerIds }, orgId, isActive: true },
        select: { id: true }
      });
      if (workers.length !== new Set(data.workerIds).size) {
        return reply.code(400).send({ error: 'One or more workers not found or inactive' });
      }
    }

    // Replace all roster workers in a transaction; two Saves at the same moment wait for each other
    let merged = false;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "DutyRoster" WHERE "id" = ${id} FOR UPDATE`;
      if (data.was) {
        const now = (await tx.dutyRosterWorker.findMany({ where: { rosterId: id }, select: { workerId: true } })).map(w => w.workerId);
        const was = new Set(data.was), ticked = new Set(data.workerIds);
        merged = now.length !== was.size || now.some(w => !was.has(w));
        if (merged) data.workerIds = [...new Set([...now.filter(w => !was.has(w) || ticked.has(w)), ...data.workerIds.filter(w => !was.has(w))])];
      }
      await tx.dutyRosterWorker.deleteMany({ where: { rosterId: id } });
      if (data.workerIds.length > 0) await tx.dutyRosterWorker.createMany({ data: data.workerIds.map(wId => ({ rosterId: id, workerId: wId })) });
    });

    // Return updated roster
    const updated = await prisma.dutyRoster.findFirst({
      where: { id },
      include: {
        location: {
          select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } }
        },
        workers: {
          include: { worker: { select: { id: true, name: true, employeeId: true, isActive: true } } },
          orderBy: { worker: { name: 'asc' } }
        }
      }
    });

    audit({ ...auditCtx(request), action: 'duty_roster_workers_updated', entityType: 'DutyRoster', entityId: id, newValue: { workerCount: data.workerIds.length, workerIds: data.workerIds } });

    return merged ? { ...updated, merged } : updated;
  });

  // ── Get suggested workers for a location (from WorkerAssignment defaults) ──
  fastify.get('/duty-roster/suggested-workers', async (request, reply) => {
    const orgId = request.user.orgId;
    const { locationId } = request.query;

    if (!locationId) {
      return reply.code(400).send({ error: 'locationId required' });
    }

    // Get workers assigned to this location via WorkerAssignment (admin defaults)
    const assigned = await prisma.workerAssignment.findMany({
      where: { locationId, orgId },
      include: {
        worker: { select: { id: true, name: true, employeeId: true, isActive: true, type: true } }
      }
    });
    const suggested = assigned
      .filter(a => a.worker.isActive && a.worker.type !== 'SUPERVISOR')
      .map(a => a.worker);

    // Build a floor-activity score so workers who have actually worked on this floor
    // are shown first in large worker lists.
    const topScoreByWorkerId = new Map();

    // Strong signal: explicit assignment defaults for this location.
    for (const w of suggested) {
      topScoreByWorkerId.set(w.id, (topScoreByWorkerId.get(w.id) || 0) + 1000);
    }

    // Historical signal: workers previously added to rosters for this location.
    const recentRosters = await prisma.dutyRoster.findMany({
      where: { orgId, locationId },
      select: { id: true },
      orderBy: { date: 'desc' },
      take: 180
    });

    if (recentRosters.length > 0) {
      const rosterWorkers = await prisma.dutyRosterWorker.findMany({
        where: { rosterId: { in: recentRosters.map(r => r.id) } },
        select: { workerId: true }
      });

      for (const rw of rosterWorkers) {
        topScoreByWorkerId.set(rw.workerId, (topScoreByWorkerId.get(rw.workerId) || 0) + 20);
      }
    }

    // Additional signal: past attendance marked with this exact location.
    const recentLocationAttendance = await prisma.attendance.findMany({
      where: { orgId, locationId },
      select: { workerId: true },
      orderBy: { date: 'desc' },
      take: 1500
    });

    for (const rec of recentLocationAttendance) {
      topScoreByWorkerId.set(rec.workerId, (topScoreByWorkerId.get(rec.workerId) || 0) + 5);
    }

    // Also get ALL active workers for the "add more" list
    const allWorkers = await prisma.worker.findMany({
      where: { orgId, isActive: true, type: 'WORKER' },
      select: { id: true, name: true, employeeId: true },
      orderBy: { name: 'asc' }
    });

    const prioritizedWorkerIds = Array.from(topScoreByWorkerId.entries())
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([workerId]) => workerId);

    const priorityIndex = new Map(prioritizedWorkerIds.map((id, idx) => [id, idx]));
    const sortedWorkers = allWorkers.slice().sort((a, b) => {
      const ai = priorityIndex.has(a.id) ? priorityIndex.get(a.id) : Number.MAX_SAFE_INTEGER;
      const bi = priorityIndex.has(b.id) ? priorityIndex.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
      return (a.name || '').localeCompare(b.name || '');
    });

    // A supervisor opening an empty list for this floor: her people on the floor she was on last
    // that day (each floor keeps its own list, but the team usually comes along).
    let fromFloor = null;
    if (request.user.role === 'SUPERVISOR' && isValidDateStr(request.query.date || '')) {
      const last = await prisma.dutyRoster.findFirst({
        where: { orgId, supervisorId: request.user.id, date: new Date(request.query.date + 'T00:00:00Z'), locationId: { not: locationId }, workers: { some: {} } },
        orderBy: { updatedAt: 'desc' },
        select: { location: { select: { name: true } }, workers: { select: { workerId: true } } }
      });
      const active = new Set(allWorkers.map((w) => w.id));
      const ids = last ? last.workers.map((w) => w.workerId).filter((id) => active.has(id)) : [];
      if (ids.length) fromFloor = { name: last.location.name, workerIds: ids };
    }

    return {
      suggested,
      allWorkers: sortedWorkers,
      prioritizedWorkerIds,
      ...(fromFloor ? { fromFloor } : {})
    };
  });

  // ── Get locations with roster data for a date (for admin floor dropdown) ──
  fastify.get('/duty-roster/locations', async (request) => {
    const orgId = request.user.orgId;
    const { date, shift } = request.query;

    const where = { orgId };
    if (date && isValidDateStr(date)) where.date = new Date(date + 'T00:00:00Z');
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;

    const rosters = await prisma.dutyRoster.findMany({
      where,
      select: {
        locationId: true,
        location: {
          select: { id: true, name: true, type: true, parent: { select: { name: true } } }
        },
        supervisor: { select: { name: true } },
        _count: { select: { workers: true } }
      },
      distinct: ['locationId']
    });

    return {
      floors: rosters.map(r => ({
        id: r.location.id,
        name: r.location.name,
        type: r.location.type,
        parentName: r.location.parent?.name || null,
        supervisorName: r.supervisor.name,
        workerCount: r._count.workers
      }))
    };
  });

  // ── Get workers assigned to a floor for today (for cleaning record page) ──
  // Returns workers from all rosters for this location+date (any shift, any supervisor).
  // Pre-flags isPresent so the cleaning page can pre-select present workers.
  fastify.get('/duty-roster/floor-workers', async (request, reply) => {
    const orgId = request.user.orgId;
    const { locationId, date, shift } = request.query;

    if (!locationId) return reply.code(400).send({ error: 'locationId required' });
    if (!date || !isValidDateStr(date)) return reply.code(400).send({ error: 'Valid date required (YYYY-MM-DD)' });
    if (shift && !VALID_SHIFTS.includes(shift)) return reply.code(400).send({ error: 'Invalid shift' });

    const location = await prisma.location.findFirst({
      where: { id: locationId, orgId, isActive: true },
      select: { id: true }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found' });

    const dateObj = new Date(date + 'T00:00:00Z');

    // Roster workers for this floor today.
    // If shift is passed, restrict to that cleaning round; otherwise include all shifts.
    const rosters = await prisma.dutyRoster.findMany({
      where: {
        orgId,
        locationId,
        date: dateObj,
        ...(shift ? { shift } : {})
      },
      select: {
        workers: {
          select: {
            worker: { select: { id: true, name: true, employeeId: true, isActive: true } }
          }
        }
      }
    });

    // Deduplicate workers across rosters.
    const workerMap = new Map();
    for (const roster of rosters) {
      for (const rw of roster.workers) {
        if (rw.worker.isActive && !workerMap.has(rw.worker.id)) {
          workerMap.set(rw.worker.id, { id: rw.worker.id, name: rw.worker.name, employeeId: rw.worker.employeeId, isPresent: false });
        }
      }
    }

    const rosterWorkerIds = [...workerMap.keys()];

    // Floor-present workers from attendance rows saved with this location.
    // Backward compatibility: include null-location rows for workers known in floor rosters.
    const presentRecords = await prisma.attendance.findMany({
      where: {
        orgId,
        date: dateObj,
        status: 'PRESENT',
        OR: [
          { locationId },
          ...(rosterWorkerIds.length ? [{ locationId: null, workerId: { in: rosterWorkerIds } }] : [])
        ]
      },
      select: {
        workerId: true,
        worker: {
          select: {
            id: true,
            name: true,
            employeeId: true,
            isActive: true
          }
        }
      }
    });

    // Ensure present workers are included even if they came via attendance-only paths.
    for (const rec of presentRecords) {
      const w = rec.worker;
      if (!w || !w.isActive) continue;
      if (!workerMap.has(w.id)) {
        workerMap.set(w.id, { id: w.id, name: w.name, employeeId: w.employeeId, isPresent: true });
      } else {
        workerMap.get(w.id).isPresent = true;
      }
    }

    if (workerMap.size === 0) {
      return { workers: [], hasRoster: false };
    }

    const workers = [...workerMap.values()].sort((a, b) => {
      if (a.isPresent !== b.isPresent) return a.isPresent ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '');
    });

    return { workers, hasRoster: rosters.length > 0 };
  });

  // ── Get all floor assignments for specific workers on a date ──
  // Returns every floor a worker is rostered to on the given date across ALL supervisors.
  // Used by supervisor-attendance to show complete multi-floor assignment info per worker.
  fastify.get('/duty-roster/worker-floors', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, workerIds } = request.query;

    if (!date || !isValidDateStr(date)) return reply.code(400).send({ error: 'Valid date required (YYYY-MM-DD)' });

    // Accept workerIds as comma-separated string or repeated query params
    const rawIds = workerIds
      ? (Array.isArray(workerIds) ? workerIds : workerIds.split(',').map(s => s.trim()).filter(Boolean))
      : [];
    if (!rawIds.length) return { floors: {} };

    // Clamp to 200 IDs to avoid oversized queries
    const ids = rawIds.slice(0, 200);
    const dateObj = new Date(date + 'T00:00:00Z');

    // Fetch all roster-worker rows for this org+date where workerId is in our list
    const rosterWorkers = await prisma.dutyRosterWorker.findMany({
      where: {
        workerId: { in: ids },
        roster: { orgId, date: dateObj }
      },
      select: {
        workerId: true,
        roster: {
          select: {
            location: {
              select: { id: true, name: true, parent: { select: { name: true } } }
            }
          }
        }
      }
    });

    // Build workerId → unique floor list
    const floors = {};
    for (const rw of rosterWorkers) {
      const loc = rw.roster.location;
      if (!loc) continue;
      if (!floors[rw.workerId]) floors[rw.workerId] = [];
      const already = floors[rw.workerId].some(f => f.locationId === loc.id);
      if (!already) {
        floors[rw.workerId].push({
          locationId: loc.id,
          name: loc.name,
          parentName: loc.parent ? loc.parent.name : null
        });
      }
    }

    return { floors };
  });

  // ── Delete roster (admin only, or supervisor own) ──
  fastify.delete('/duty-roster/:id', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    const roster = await prisma.dutyRoster.findFirst({ where: { id, orgId } });
    if (!roster) return reply.code(404).send({ error: 'Roster not found' });

    if (request.user.role === 'SUPERVISOR' && roster.supervisorId !== request.user.id) {
      return reply.code(403).send({ error: 'Not your roster' });
    }

    await prisma.dutyRoster.delete({ where: { id } });

    audit({ ...auditCtx(request), action: 'duty_roster_deleted', entityType: 'DutyRoster', entityId: id, oldValue: { date: roster.date, shift: roster.shift, locationId: roster.locationId } });

    return { success: true };
  });
}

module.exports = dutyRosterRoutes;
