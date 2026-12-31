'use strict';

// Offs noted in advance (owner 2026-12-30). A worker tells the supervisor "I am taking my off
// tomorrow": she may note it, so the day's list shows him as off and the admin can tell a
// planned off from a day nobody knew about. The note is only a label: the counting is the
// same with or without it (services/attendance-calendar.js pickOffs, swappedOffs). For people
// who take their offs on any day; and for people with fixed off days who work one of them and
// take another day instead (a swapped off).
// Supervisors and admins of the hospital; every row carries the hospital's id.

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { getISTDateStr, dateKeyToUtcMidnight, calculateCalendar } = require('../services/attendance-calendar');

const DAYS_AHEAD = 62; // an off is noted for today or the coming two months
const dayKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !isNaN(new Date(s + 'T00:00:00Z').getTime()) && new Date(s + 'T00:00:00Z').toISOString().startsWith(s), 'Not a date');
const plus = (key, days) => new Date(dateKeyToUtcMidnight(key).getTime() + days * 86400000).toISOString().slice(0, 10);

async function plannedOffRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN', 'SUPERVISOR'));

  // The offs noted for a span of days (at most 62), with who is off and who noted it.
  fastify.get('/attendance/planned-offs', async (request, reply) => {
    const orgId = request.user.orgId;
    const q = z.object({ from: dayKey, to: dayKey }).safeParse(request.query);
    if (!q.success || q.data.to < q.data.from || q.data.to > plus(q.data.from, DAYS_AHEAD)) return reply.code(400).send({ error: 'Give from and to as dates, at most 62 days apart' });
    const rows = await prisma.plannedOff.findMany({
      where: { orgId, date: { gte: dateKeyToUtcMidnight(q.data.from), lte: dateKeyToUtcMidnight(q.data.to) } },
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, date: true, notedById: true, createdAt: true, worker: { select: { id: true, name: true, employeeId: true } } }
    });
    const ids = [...new Set(rows.map((r) => r.notedById))];
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    return {
      plannedOffs: rows.map((r) => ({ id: r.id, date: r.date.toISOString().slice(0, 10), worker: r.worker, notedBy: names.get(r.notedById) || null, notedAt: r.createdAt }))
    };
  });

  // Note an off. Noted twice: the first note stays (two supervisors may hear of the same off).
  fastify.post('/attendance/planned-offs', async (request, reply) => {
    const orgId = request.user.orgId;
    const body = z.object({ workerId: z.string().uuid(), date: dayKey }).strict().parse(request.body || {});
    const today = getISTDateStr();
    if (body.date < today || body.date > plus(today, DAYS_AHEAD)) return reply.code(400).send({ error: 'An off is noted for today or a coming day (up to two months ahead)', code: 'OFF_DATE' });
    const worker = await prisma.worker.findFirst({ where: { id: body.workerId, orgId, isActive: true }, select: { id: true, name: true } });
    if (!worker) return reply.code(404).send({ error: 'Person not found' });

    const cal = await calculateCalendar(orgId, body.date, body.date);
    const day = cal.forWorker(worker.id).days[0];
    // Offs on any day: any day can be noted. Fixed off days: a working day can be noted as the
    // off taken in place of an off day the person works (a swapped off). The old counting knows neither.
    if (day.mode === 'CLASSIC') {
      return reply.code(400).send({ code: 'OFF_NOT_ON_ANY_DAY', error: 'This hospital counts weekly offs as before, so an off cannot be noted. The admin chooses the weekly-off rule in Settings > Weekly offs.' });
    }
    if (day.mode === 'FIXED' && day.offWeekday) return reply.code(400).send({ code: 'OFF_ALREADY', error: 'That day is already ' + worker.name + '\'s weekly off' });
    if (day.holiday === 'full') return reply.code(400).send({ error: 'That day is a holiday: no off is needed', code: 'OFF_ON_HOLIDAY' });
    const date = dateKeyToUtcMidnight(body.date);
    const worked = await prisma.attendance.findFirst({ where: { orgId, workerId: worker.id, date, status: { in: ['PRESENT', 'HALF_DAY'] } }, select: { id: true } });
    if (worked) return reply.code(409).send({ error: worker.name + ' is marked as working that day. Change the mark first if that is wrong.', code: 'OFF_DAY_WORKED' });

    // Others already off that day: told with the answer, so a crowded day is noticed.
    const others = await prisma.plannedOff.findMany({ where: { orgId, date, workerId: { not: worker.id } }, select: { worker: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
    const existing = await prisma.plannedOff.findUnique({ where: { workerId_date: { workerId: worker.id, date } }, select: { id: true } });
    let row = existing;
    if (!row) {
      try {
        row = await prisma.plannedOff.create({ data: { orgId, workerId: worker.id, date, notedById: request.user.id }, select: { id: true } });
        audit({ ...auditCtx(request), orgId, action: 'off_planned', entityType: 'PlannedOff', entityId: row.id, newValue: { workerId: worker.id, date: body.date } });
      } catch (e) {
        if (e.code !== 'P2002') throw e; // noted by someone else in the same moment: theirs stays
        row = await prisma.plannedOff.findUnique({ where: { workerId_date: { workerId: worker.id, date } }, select: { id: true } });
      }
    }
    return reply.code(existing ? 200 : 201).send({ id: row.id, workerId: worker.id, date: body.date, alreadyNoted: !!existing, othersOff: others.map((o) => o.worker.name) });
  });

  // Take a note back (he comes to work after all, or changes the day).
  fastify.delete('/attendance/planned-offs/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const row = await prisma.plannedOff.findFirst({ where: { id: request.params.id, orgId }, select: { id: true, workerId: true, date: true } });
    if (!row) return reply.code(404).send({ error: 'Not found' });
    // A day that is over keeps its note: what was planned then is history, as a past day's mark.
    if (row.date.toISOString().slice(0, 10) < getISTDateStr()) return reply.code(400).send({ error: 'That day is over: its note stays', code: 'OFF_NOTE_PAST' });
    await prisma.plannedOff.delete({ where: { id: row.id } });
    audit({ ...auditCtx(request), orgId, action: 'off_plan_removed', entityType: 'PlannedOff', entityId: row.id, oldValue: { workerId: row.workerId, date: row.date.toISOString().slice(0, 10) } });
    return { removed: true };
  });
}

module.exports = plannedOffRoutes;
