'use strict';

/*
 * Employee 360 — READ-ONLY intelligence layer.
 *
 * Aggregates existing production data for a single Worker or Supervisor.
 * It NEVER writes and NEVER recomputes business logic:
 *   - Attendance hours/OT/late are read from persisted Attendance fields
 *     (computed elsewhere by services/attendance-calc.js).
 *   - Payroll/calendar stays in /attendance/report (deep-linked by the UI).
 *   - Cleaning/ticket/leave summaries are simple indexed reads.
 *
 * All queries are single-employee and date-bounded (default 90d, max 366d),
 * so live aggregation is cheap; no rollup/cache is required at this stage.
 */

const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function istDateStr(d) {
  return new Date((d ? d.getTime() : Date.now()) + IST_OFFSET_MS).toISOString().split('T')[0];
}
function isValidDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}
function dateOnly(dstr) {
  // Attendance/TimePunch.date is stored as @db.Date (UTC midnight)
  return new Date(dstr + 'T00:00:00Z');
}
function tsStart(dstr) { return new Date(dstr + 'T00:00:00+05:30'); }
function tsEnd(dstr) { return new Date(dstr + 'T23:59:59.999+05:30'); }

const STATUS_PRIO = { PRESENT: 4, HALF_DAY: 3, LEAVE: 2, ABSENT: 1 };

async function employee360Routes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // ── Employee 360 aggregation (read-only) ──
  fastify.get('/employee360/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;
    const type = (request.query.type === 'supervisor') ? 'supervisor' : 'worker';

    // ── Resolve date window (default last 90 days IST, capped at 366) ──
    const todayStr = istDateStr();
    let toStr = isValidDateStr(request.query.to) ? request.query.to : todayStr;
    let fromStr = isValidDateStr(request.query.from) ? request.query.from : null;
    if (!fromStr) {
      const d = new Date(dateOnly(toStr).getTime() - 89 * 86400000);
      fromStr = d.toISOString().split('T')[0];
    }
    if (dateOnly(fromStr) > dateOnly(toStr)) {
      return reply.code(400).send({ error: 'from date must be on or before to date' });
    }
    if ((dateOnly(toStr) - dateOnly(fromStr)) / 86400000 > 366) {
      return reply.code(400).send({ error: 'Date range cannot exceed 366 days' });
    }
    const fromDate = dateOnly(fromStr);
    const toDate = dateOnly(toStr);

    // ── Resolve identity (stitch supervisor User + linked Worker) ──
    let user = null;          // supervisor persona (cleaning/tickets/roster)
    let worker = null;        // worker record (attendance/leave/punches)
    if (type === 'supervisor') {
      user = await prisma.user.findFirst({
        where: { id, orgId, role: 'SUPERVISOR' },
        select: {
          id: true, name: true, employeeId: true,
          department: true, designation: true, isActive: true, createdAt: true,
          linkedWorkerProfile: {
            select: {
              id: true, name: true, employeeId: true, department: true, designation: true,
              dateOfJoin: true, isActive: true,
              workShift: { select: { id: true, name: true } }
            }
          }
        }
      });
      if (!user) return reply.code(404).send({ error: 'Supervisor not found' });
      worker = user.linkedWorkerProfile || null;
    } else {
      worker = await prisma.worker.findFirst({
        where: { id, orgId },
        select: {
          id: true, name: true, employeeId: true, department: true, designation: true,
          dateOfJoin: true, isActive: true,
          workShift: { select: { id: true, name: true } }
        }
      });
      if (!worker) return reply.code(404).send({ error: 'Worker not found' });
    }

    const workerId = worker ? worker.id : null;
    const supervisorUserId = user ? user.id : null;

    const employee = {
      id,
      type,
      isSupervisor: type === 'supervisor',
      name: (user && user.name) || (worker && worker.name) || 'Employee',
      employeeId: (worker && worker.employeeId) || (user && user.employeeId) || null,
      department: (worker && worker.department) || (user && user.department) || null,
      designation: (worker && worker.designation) || (user && user.designation) || null,
      active: user ? user.isActive : (worker ? worker.isActive : true),
      joinDate: (worker && worker.dateOfJoin) || (user && user.createdAt) || null,
      workShift: (worker && worker.workShift) || null,
      linkedWorkerId: workerId
    };

    // ── Parallel data fetch (all reads, all bounded) ──
    const currentYear = Number(todayStr.slice(0, 4));

    const attendanceP = workerId ? prisma.attendance.findMany({
      where: { orgId, workerId, date: { gte: fromDate, lte: toDate } },
      select: {
        date: true, status: true, shift: true,
        totalWorkMins: true, overtimeMins: true, shortfallMins: true,
        lateByMins: true, earlyByMins: true, photoUrl: true, updatedAt: true,
        workShift: { select: { id: true, name: true } }
      },
      orderBy: { date: 'desc' }
    }) : Promise.resolve([]);

    // Cleaning summary — persona-aware
    const cleaningWhere = type === 'supervisor'
      ? { orgId, supervisorId: supervisorUserId, cleanedAt: { gte: tsStart(fromStr), lte: tsEnd(toStr) } }
      : (workerId ? { orgId, workers: { some: { id: workerId } }, cleanedAt: { gte: tsStart(fromStr), lte: tsEnd(toStr) } } : null);

    const cleaningTotalP = cleaningWhere ? prisma.cleaningRecord.count({ where: cleaningWhere }) : Promise.resolve(0);
    const cleaningFlaggedP = cleaningWhere ? prisma.cleaningRecord.count({ where: { ...cleaningWhere, status: 'FLAGGED' } }) : Promise.resolve(0);
    const cleaningLateP = cleaningWhere ? prisma.cleaningRecord.count({ where: { ...cleaningWhere, isLate: true } }) : Promise.resolve(0);
    const cleaningByShiftP = cleaningWhere ? prisma.cleaningRecord.groupBy({ by: ['shift'], where: cleaningWhere, _count: true }) : Promise.resolve([]);
    const cleaningTopLocP = cleaningWhere ? prisma.cleaningRecord.groupBy({
      by: ['locationId'], where: cleaningWhere, _count: true,
      orderBy: { _count: { locationId: 'desc' } }, take: 5
    }) : Promise.resolve([]);
    const cleaningRecentP = cleaningWhere ? prisma.cleaningRecord.findMany({
      where: cleaningWhere, orderBy: { cleanedAt: 'desc' }, take: 8,
      select: { id: true, cleanedAt: true, shift: true, status: true, isLate: true, location: { select: { name: true } }, images: { select: { imageUrl: true }, take: 1 } }
    }) : Promise.resolve([]);

    // Tickets — supervisor persona (assigned) / worker persona (resolved via M2M)
    const ticketsP = (type === 'supervisor')
      ? Promise.all([
          prisma.ticket.count({ where: { orgId, assignedToId: supervisorUserId } }),
          prisma.ticket.count({ where: { orgId, assignedToId: supervisorUserId, status: { in: ['RESOLVED', 'CLOSED'] } } }),
          prisma.ticket.count({ where: { orgId, assignedToId: supervisorUserId, status: { in: ['OPEN', 'IN_PROGRESS'] } } })
        ])
      : (workerId
          ? Promise.all([
              prisma.ticket.count({ where: { orgId, resolvedWorkers: { some: { id: workerId } } } }),
              prisma.ticket.count({ where: { orgId, resolvedWorkers: { some: { id: workerId } }, status: { in: ['RESOLVED', 'CLOSED'] } } }),
              Promise.resolve(0)
            ])
          : Promise.resolve([0, 0, 0]));
    const ticketsRecentP = (type === 'supervisor')
      ? prisma.ticket.findMany({ where: { orgId, assignedToId: supervisorUserId }, orderBy: { updatedAt: 'desc' }, take: 6, select: { id: true, title: true, status: true, priority: true, updatedAt: true, location: { select: { name: true } } } })
      : Promise.resolve([]);

    // Leave — balances (current year) + recent ledger. Degrade gracefully if unmigrated.
    const leaveBalancesP = workerId ? prisma.leaveBalance.findMany({
      where: { orgId, workerId, year: currentYear },
      select: { balance: true, totalCredited: true, totalUsed: true, carriedOver: true, policy: { select: { name: true, code: true } } }
    }).catch(() => []) : Promise.resolve([]);
    const leaveRecentP = workerId ? prisma.leaveTransaction.findMany({
      where: { orgId, workerId }, orderBy: { createdAt: 'desc' }, take: 8,
      select: { type: true, amount: true, reason: true, date: true, createdAt: true, policy: { select: { code: true } } }
    }).catch(() => []) : Promise.resolve([]);

    const [
      attendance, cleaningTotal, cleaningFlagged, cleaningLate, cleaningByShift, cleaningTopLoc, cleaningRecent,
      ticketsCounts, ticketsRecent, leaveBalances, leaveRecent
    ] = await Promise.all([
      attendanceP, cleaningTotalP, cleaningFlaggedP, cleaningLateP, cleaningByShiftP, cleaningTopLocP, cleaningRecentP,
      ticketsP, ticketsRecentP, leaveBalancesP, leaveRecentP
    ]);

    // ── Dedup attendance per day (best status wins) — mirrors existing platform rule ──
    const dayBest = new Map();
    for (const r of attendance) {
      const dk = r.date.toISOString().split('T')[0];
      const cur = dayBest.get(dk);
      if (!cur || (STATUS_PRIO[r.status] || 0) > (STATUS_PRIO[cur.status] || 0)) dayBest.set(dk, r);
    }
    const bestRows = [...dayBest.values()];

    let present = 0, absent = 0, leave = 0, halfDay = 0;
    let totalWorkMins = 0, overtimeMins = 0, shortfallMins = 0, daysWithHours = 0;
    let lateDays = 0, earlyOutDays = 0, lateByMinsTotal = 0;
    const monthMap = new Map(); // 'YYYY-MM' -> buckets

    for (const r of bestRows) {
      if (r.status === 'PRESENT') present++;
      else if (r.status === 'ABSENT') absent++;
      else if (r.status === 'LEAVE') leave++;
      else if (r.status === 'HALF_DAY') halfDay++;

      if (r.totalWorkMins != null) { totalWorkMins += r.totalWorkMins; daysWithHours++; }
      if (r.overtimeMins) overtimeMins += r.overtimeMins;
      if (r.shortfallMins) shortfallMins += r.shortfallMins;
      if (r.lateByMins && r.lateByMins > 0) { lateDays++; lateByMinsTotal += r.lateByMins; }
      if (r.earlyByMins && r.earlyByMins > 0) earlyOutDays++;

      const mk = r.date.toISOString().slice(0, 7);
      let m = monthMap.get(mk);
      if (!m) { m = { month: mk, present: 0, absent: 0, leave: 0, halfDay: 0, workMins: 0 }; monthMap.set(mk, m); }
      if (r.status === 'PRESENT') m.present++;
      else if (r.status === 'ABSENT') m.absent++;
      else if (r.status === 'LEAVE') m.leave++;
      else if (r.status === 'HALF_DAY') m.halfDay++;
      if (r.totalWorkMins != null) m.workMins += r.totalWorkMins;
    }

    const markedDays = present + absent + leave + halfDay;
    // Simple OBSERVED attendance ratio (NOT payroll — payroll lives in /attendance/report)
    const attendancePercent = markedDays > 0 ? Math.round(((present + 0.5 * halfDay) / markedDays) * 100) : 0;
    const avgWorkMins = daysWithHours > 0 ? Math.round(totalWorkMins / daysWithHours) : 0;

    const byShift = {};
    for (const g of cleaningByShift) byShift[g.shift] = g._count;

    // Resolve top-location names
    const locIds = cleaningTopLoc.map(g => g.locationId);
    const locs = locIds.length ? await prisma.location.findMany({ where: { id: { in: locIds }, orgId }, select: { id: true, name: true } }) : [];
    const locName = {};
    for (const l of locs) locName[l.id] = l.name;
    const topLocations = cleaningTopLoc.map(g => ({ name: locName[g.locationId] || 'Unknown', count: g._count }));

    const months = [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month));

    // ── Unified recent timeline (indexed sources only) ──
    const timeline = [];
    for (const r of bestRows.slice(0, 10)) {
      timeline.push({
        ts: r.updatedAt || r.date,
        kind: 'attendance',
        title: r.status.replace('_', ' '),
        subtitle: r.date.toISOString().split('T')[0] + ' · ' + (r.workShift ? r.workShift.name : (r.shift || '').toLowerCase())
      });
    }
    for (const c of cleaningRecent) {
      timeline.push({
        ts: c.cleanedAt,
        kind: 'cleaning',
        title: 'Cleaning · ' + (c.location ? c.location.name : 'Location'),
        subtitle: (c.shift || '').charAt(0) + (c.shift || '').slice(1).toLowerCase() + (c.isLate ? ' · late' : '') + (c.status === 'FLAGGED' ? ' · flagged' : '')
      });
    }
    for (const t of ticketsRecent) {
      timeline.push({
        ts: t.updatedAt,
        kind: 'ticket',
        title: 'Ticket · ' + (t.title || 'Issue'),
        subtitle: (t.location ? t.location.name + ' · ' : '') + t.status.replace('_', ' ')
      });
    }
    for (const lx of leaveRecent) {
      timeline.push({
        ts: lx.createdAt,
        kind: 'leave',
        title: 'Leave ' + lx.type + (lx.policy ? ' · ' + lx.policy.code : ''),
        subtitle: (lx.amount > 0 ? '+' : '') + lx.amount + (lx.reason ? ' · ' + lx.reason : '')
      });
    }
    timeline.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
    const timelineTop = timeline.slice(0, 25);

    // ── Photos (attendance selfies + cleaning images) ──
    const photos = [];
    for (const r of attendance) {
      if (r.photoUrl) {
        photos.push({ url: r.photoUrl, kind: 'attendance', ts: r.date, caption: r.status.replace('_', ' ') });
        if (photos.length >= 8) break;
      }
    }
    for (const c of cleaningRecent) {
      if (c.images && c.images[0]) {
        photos.push({ url: c.images[0].imageUrl, kind: 'cleaning', ts: c.cleanedAt, caption: (c.location ? c.location.name : 'Cleaning') });
        if (photos.length >= 16) break;
      }
    }

    return {
      employee,
      period: { from: fromStr, to: toStr, days: Math.round((toDate - fromDate) / 86400000) + 1 },
      attendance: { present, absent, leave, halfDay, markedDays, attendancePercent, hasWorkerRecord: !!workerId },
      hours: { totalWorkMins, overtimeMins, shortfallMins, avgWorkMins, daysWithHours },
      punctuality: { lateDays, earlyOutDays, lateByMinsTotal },
      cleaning: { total: cleaningTotal, flagged: cleaningFlagged, late: cleaningLate, byShift, topLocations },
      tickets: { assigned: ticketsCounts[0] || 0, resolved: ticketsCounts[1] || 0, open: ticketsCounts[2] || 0 },
      leave: {
        year: currentYear,
        balances: leaveBalances.map(b => ({ policy: b.policy ? b.policy.name : 'Leave', code: b.policy ? b.policy.code : '', balance: b.balance, credited: b.totalCredited, used: b.totalUsed, carriedOver: b.carriedOver })),
        recent: leaveRecent.map(t => ({ type: t.type, amount: t.amount, reason: t.reason, date: t.date, code: t.policy ? t.policy.code : '' }))
      },
      trends: { months },
      timeline: timelineTop,
      photos
    };
  });
}

module.exports = employee360Routes;
