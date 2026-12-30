'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

async function holidayRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // ── List holidays for org (optional year filter) ──
  fastify.get('/holidays', async (request, reply) => {
    const orgId = request.user.orgId;
    const { year } = request.query;

    const where = { orgId };
    if (year && /^\d{4}$/.test(year)) {
      where.date = {
        gte: new Date(year + '-01-01T00:00:00Z'),
        lte: new Date(year + '-12-31T23:59:59Z')
      };
    }

    return prisma.holiday.findMany({
      where,
      orderBy: { date: 'asc' },
      select: { id: true, date: true, name: true, type: true, isRecurring: true, createdAt: true }
    });
  });

  // ── Add holiday ──
  fastify.post('/holidays', async (request, reply) => {
    const orgId = request.user.orgId;
    const schema = z.object({
      date: z.string().refine(isValidDateStr, 'Invalid date (YYYY-MM-DD)'),
      name: z.string().min(1).max(200).trim(),
      type: z.enum(['full', 'half', 'optional']).default('full'),
      isRecurring: z.boolean().default(false)
    });

    const data = schema.parse(request.body);

    // Check uniqueness
    const existing = await prisma.holiday.findUnique({
      where: { orgId_date: { orgId, date: new Date(data.date + 'T00:00:00Z') } }
    });
    if (existing) {
      return reply.code(409).send({ error: 'A holiday already exists on this date' });
    }

    const holiday = await prisma.holiday.create({
      data: {
        orgId,
        date: new Date(data.date + 'T00:00:00Z'),
        name: data.name,
        type: data.type,
        isRecurring: data.isRecurring
      }
    });

    // A holiday changes payable days, also of a month that has passed: it is kept in the history.
    audit({ ...auditCtx(request), action: 'holiday_added', entityType: 'Holiday', entityId: holiday.id, newValue: { date: data.date, name: data.name, type: data.type } });

    return reply.code(201).send(holiday);
  });

  // ── Bulk add holidays (for presets) ──
  fastify.post('/holidays/bulk', async (request, reply) => {
    const orgId = request.user.orgId;
    const schema = z.object({
      holidays: z.array(z.object({
        date: z.string().refine(isValidDateStr),
        name: z.string().min(1).max(200).trim(),
        type: z.enum(['full', 'half', 'optional']).default('full'),
        isRecurring: z.boolean().default(false)
      })).min(1).max(50)
    });

    const { holidays } = schema.parse(request.body);
    let created = 0;
    let skipped = 0;
    const added = [];

    for (const h of holidays) {
      try {
        await prisma.holiday.create({
          data: {
            orgId,
            date: new Date(h.date + 'T00:00:00Z'),
            name: h.name,
            type: h.type,
            isRecurring: h.isRecurring
          }
        });
        created++;
        added.push({ date: h.date, name: h.name, type: h.type });
      } catch (e) {
        // Unique constraint violation — skip duplicates
        if (e.code === 'P2002') { skipped++; continue; }
        throw e;
      }
    }

    if (added.length) audit({ ...auditCtx(request), action: 'holidays_added', entityType: 'Holiday', newValue: { count: added.length, holidays: added } });

    return { created, skipped };
  });

  // ── Delete holiday ──
  fastify.delete('/holidays/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;

    const holiday = await prisma.holiday.findFirst({ where: { id, orgId } });
    if (!holiday) {
      return reply.code(404).send({ error: 'Holiday not found' });
    }

    await prisma.holiday.delete({ where: { id } });
    audit({ ...auditCtx(request), action: 'holiday_removed', entityType: 'Holiday', entityId: id, oldValue: { date: holiday.date.toISOString().slice(0, 10), name: holiday.name, type: holiday.type } });
    return { success: true };
  });
}

module.exports = holidayRoutes;
