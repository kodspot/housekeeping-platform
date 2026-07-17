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

const PDFDocument = require('pdfkit');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { getOrgReportSignatories, drawReportSignatories } = require('../lib/report-signatories');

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
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function istDayKeyFromTs(ts) {
  return new Date(new Date(ts).getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
}
function dowOf(dstr) { return DOW[new Date(dstr + 'T00:00:00Z').getUTCDay()]; }

// Resolve a date window from query (default last 90 days IST, capped at 366).
function resolveRange(q) {
  const todayStr = istDateStr();
  const toStr = isValidDateStr(q.to) ? q.to : todayStr;
  let fromStr = isValidDateStr(q.from) ? q.from : null;
  if (!fromStr) {
    const d = new Date(dateOnly(toStr).getTime() - 89 * 86400000);
    fromStr = d.toISOString().split('T')[0];
  }
  if (dateOnly(fromStr) > dateOnly(toStr)) return { err: 'from date must be on or before to date' };
  if ((dateOnly(toStr) - dateOnly(fromStr)) / 86400000 > 366) return { err: 'Date range cannot exceed 366 days' };
  return { fromStr, toStr };
}

// Stitch supervisor User + linked Worker into a single employee context. Read-only.
async function resolveEmployee(orgId, id, type) {
  let user = null, worker = null;
  if (type === 'supervisor') {
    user = await prisma.user.findFirst({
      where: { id, orgId, role: 'SUPERVISOR' },
      select: {
        id: true, name: true, employeeId: true, department: true, designation: true, isActive: true, createdAt: true,
        linkedWorkerProfile: {
          select: {
            id: true, name: true, employeeId: true, department: true, designation: true, dateOfJoin: true, isActive: true,
            workShift: { select: { id: true, name: true } }
          }
        }
      }
    });
    if (!user) return null;
    worker = user.linkedWorkerProfile || null;
  } else {
    worker = await prisma.worker.findFirst({
      where: { id, orgId },
      select: {
        id: true, name: true, employeeId: true, department: true, designation: true, dateOfJoin: true, isActive: true,
        workShift: { select: { id: true, name: true } }
      }
    });
    if (!worker) return null;
  }
  const workerId = worker ? worker.id : null;
  const supervisorUserId = user ? user.id : null;
  const employee = {
    id, type, isSupervisor: type === 'supervisor',
    name: (user && user.name) || (worker && worker.name) || 'Employee',
    employeeId: (worker && worker.employeeId) || (user && user.employeeId) || null,
    department: (worker && worker.department) || (user && user.department) || null,
    designation: (worker && worker.designation) || (user && user.designation) || null,
    active: user ? user.isActive : (worker ? worker.isActive : true),
    joinDate: (worker && worker.dateOfJoin) || (user && user.createdAt) || null,
    workShift: (worker && worker.workShift) || null,
    linkedWorkerId: workerId
  };
  return { employee, worker, user, workerId, supervisorUserId, type };
}

// Bulk-read persisted data for the period and bucket it per calendar day.
// No N+1 (fixed parallel query set), no recompute (reads persisted fields).
async function buildEmployeeDays(orgId, ctx, fromStr, toStr) {
  const { workerId, supervisorUserId, type } = ctx;
  const fromDate = dateOnly(fromStr), toDate = dateOnly(toStr);
  const cFrom = tsStart(fromStr), cTo = tsEnd(toStr);

  const cleaningWhere = type === 'supervisor'
    ? (supervisorUserId ? { orgId, supervisorId: supervisorUserId, cleanedAt: { gte: cFrom, lte: cTo } } : null)
    : (workerId ? { orgId, workers: { some: { id: workerId } }, cleanedAt: { gte: cFrom, lte: cTo } } : null);

  const [attendance, punches, cleaning, tickets, ticketsOpen, leaveTx, leaveBalances] = await Promise.all([
    workerId ? prisma.attendance.findMany({
      where: { orgId, workerId, date: { gte: fromDate, lte: toDate } },
      select: {
        id: true, date: true, status: true, halfDayType: true, shift: true, source: true, note: true, photoUrl: true,
        firstIn: true, lastOut: true, totalWorkMins: true, totalBreakMins: true, overtimeMins: true, shortfallMins: true,
        lateByMins: true, earlyByMins: true, locationId: true,
        workShift: { select: { name: true } }, markedBy: { select: { name: true } }
      },
      orderBy: { date: 'desc' }
    }) : [],
    workerId ? prisma.timePunch.findMany({
      where: { orgId, workerId, date: { gte: fromDate, lte: toDate } },
      select: { punchType: true, punchTime: true, date: true, note: true, isAutoBreak: true, shift: true },
      orderBy: { punchTime: 'asc' }
    }) : [],
    cleaningWhere ? prisma.cleaningRecord.findMany({
      where: cleaningWhere, orderBy: { cleanedAt: 'desc' }, take: 500,
      select: { id: true, cleanedAt: true, shift: true, status: true, isLate: true, notes: true, location: { select: { name: true, parent: { select: { name: true } } } }, images: { select: { imageUrl: true } } }
    }) : [],
    (type === 'supervisor' && supervisorUserId)
      ? prisma.ticket.findMany({ where: { orgId, assignedToId: supervisorUserId, updatedAt: { gte: cFrom, lte: cTo } }, orderBy: { updatedAt: 'desc' }, take: 300, select: { id: true, title: true, status: true, priority: true, updatedAt: true, location: { select: { name: true } } } })
      : (workerId ? prisma.ticket.findMany({ where: { orgId, resolvedWorkers: { some: { id: workerId } }, updatedAt: { gte: cFrom, lte: cTo } }, orderBy: { updatedAt: 'desc' }, take: 300, select: { id: true, title: true, status: true, priority: true, updatedAt: true, location: { select: { name: true } } } }) : []),
    (type === 'supervisor' && supervisorUserId) ? prisma.ticket.count({ where: { orgId, assignedToId: supervisorUserId, status: { in: ['OPEN', 'IN_PROGRESS'] } } }) : Promise.resolve(0),
    workerId ? prisma.leaveTransaction.findMany({ where: { orgId, workerId, createdAt: { gte: cFrom, lte: cTo } }, orderBy: { createdAt: 'desc' }, take: 300, select: { type: true, amount: true, reason: true, date: true, createdAt: true, policy: { select: { code: true } } } }).catch(() => []) : [],
    workerId ? prisma.leaveBalance.findMany({ where: { orgId, workerId, year: Number(toStr.slice(0, 4)) }, select: { balance: true, totalCredited: true, totalUsed: true, carriedOver: true, policy: { select: { name: true, code: true } } } }).catch(() => []) : []
  ]);

  // Audit — scoped to this employee's attendance rows + worker id, within the period.
  const attIds = attendance.map(a => a.id);
  const auditEntityIds = workerId ? [...attIds, workerId] : attIds;
  let audit = [];
  if (auditEntityIds.length) {
    const orCond = [{ entityId: { in: auditEntityIds } }];
    if (supervisorUserId) orCond.push({ actorId: supervisorUserId });
    audit = await prisma.auditLog.findMany({
      where: { orgId, createdAt: { gte: cFrom, lte: cTo }, OR: orCond },
      select: { actorId: true, actorType: true, action: true, entityType: true, entityId: true, oldValue: true, newValue: true, createdAt: true },
      orderBy: { createdAt: 'desc' }, take: 300
    }).catch(() => []);
  }
  const actorIds = [...new Set(audit.filter(a => a.actorId).map(a => a.actorId))];
  const actorMap = new Map();
  if (actorIds.length) {
    const actors = await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } });
    for (const u of actors) actorMap.set(u.id, u.name);
  }

  // Bucket everything by IST day key
  const dayMap = new Map();
  const ensure = (dk) => {
    let d = dayMap.get(dk);
    if (!d) { d = { date: dk, dow: dowOf(dk), attendanceRows: [], punches: [], cleaning: [], tickets: [], leave: [], audit: [] }; dayMap.set(dk, d); }
    return d;
  };
  for (const a of attendance) ensure(a.date.toISOString().split('T')[0]).attendanceRows.push(a);
  for (const p of punches) ensure(p.date.toISOString().split('T')[0]).punches.push(p);
  for (const c of cleaning) ensure(istDayKeyFromTs(c.cleanedAt)).cleaning.push(c);
  for (const t of tickets) ensure(istDayKeyFromTs(t.updatedAt)).tickets.push(t);
  for (const lx of leaveTx) ensure(lx.date ? lx.date.toISOString().split('T')[0] : istDayKeyFromTs(lx.createdAt)).leave.push(lx);
  for (const au of audit) ensure(istDayKeyFromTs(au.createdAt)).audit.push(au);

  const days = [];
  let present = 0, absent = 0, leaveC = 0, halfDay = 0, totalWorkMins = 0, overtimeMins = 0, shortfallMins = 0, daysWithHours = 0, lateDays = 0, earlyOutDays = 0;
  const monthMap = new Map();

  for (const dk of [...dayMap.keys()].sort((a, b) => b.localeCompare(a))) {
    const d = dayMap.get(dk);
    let best = null, wm = 0, ot = 0, sf = 0, brk = 0, late = 0, early = 0, fin = null, fout = null, photo = null, hasHours = false;
    for (const a of d.attendanceRows) {
      if (!best || (STATUS_PRIO[a.status] || 0) > (STATUS_PRIO[best.status] || 0)) best = a;
      if (a.totalWorkMins != null) { wm += a.totalWorkMins; hasHours = true; }
      if (a.overtimeMins) ot += a.overtimeMins;
      if (a.shortfallMins) sf += a.shortfallMins;
      if (a.totalBreakMins) brk += a.totalBreakMins;
      if (a.lateByMins && a.lateByMins > late) late = a.lateByMins;
      if (a.earlyByMins && a.earlyByMins > early) early = a.earlyByMins;
      if (a.firstIn && (!fin || new Date(a.firstIn) < new Date(fin))) fin = a.firstIn;
      if (a.lastOut && (!fout || new Date(a.lastOut) > new Date(fout))) fout = a.lastOut;
      if (a.photoUrl && !photo) photo = a.photoUrl;
    }
    const realPunches = d.punches.filter(p => !p.isAutoBreak);
    if (!fin) { const p = realPunches.find(x => x.punchType === 'IN'); if (p) fin = p.punchTime; }
    if (!fout) { const outs = realPunches.filter(x => x.punchType === 'OUT'); if (outs.length) fout = outs[outs.length - 1].punchTime; }

    const status = best ? best.status : null;
    if (status === 'PRESENT') present++; else if (status === 'ABSENT') absent++; else if (status === 'LEAVE') leaveC++; else if (status === 'HALF_DAY') halfDay++;
    if (hasHours) { totalWorkMins += wm; daysWithHours++; }
    overtimeMins += ot; shortfallMins += sf;
    if (late > 0) lateDays++;
    if (early > 0) earlyOutDays++;

    const mk = dk.slice(0, 7);
    let mm = monthMap.get(mk); if (!mm) { mm = { month: mk, present: 0, absent: 0, leave: 0, halfDay: 0, workMins: 0 }; monthMap.set(mk, mm); }
    if (status === 'PRESENT') mm.present++; else if (status === 'ABSENT') mm.absent++; else if (status === 'LEAVE') mm.leave++; else if (status === 'HALF_DAY') mm.halfDay++;
    mm.workMins += wm;

    const cleaningImages = [];
    const cleaningItems = d.cleaning.map(c => {
      const imgs = (c.images || []).map(i => i.imageUrl);
      for (const u of imgs) cleaningImages.push(u);
      return { location: c.location ? ((c.location.parent ? c.location.parent.name + ' › ' : '') + c.location.name) : 'Location', shift: c.shift, status: c.status, isLate: c.isLate, notes: c.notes || null, images: imgs };
    });

    days.push({
      date: dk, dow: d.dow,
      status, halfDayType: best ? best.halfDayType : null,
      workShift: best && best.workShift ? best.workShift.name : null,
      cleaningShift: best ? best.shift : null,
      source: best ? best.source : null, note: best ? best.note : null,
      markedBy: best && best.markedBy ? best.markedBy.name : null,
      clockIn: fin, clockOut: fout,
      workMins: wm, overtimeMins: ot, shortfallMins: sf, breakMins: brk,
      lateByMins: late, earlyByMins: early,
      attendancePhoto: photo,
      punches: d.punches.map(p => ({ type: p.punchType, time: p.punchTime, note: p.note, isAutoBreak: p.isAutoBreak })),
      cleaning: cleaningItems,
      cleaningImages,
      cleaningCount: d.cleaning.length,
      tickets: d.tickets.map(t => ({ title: t.title, status: t.status, priority: t.priority, location: t.location ? t.location.name : null })),
      leave: d.leave.map(l => ({ type: l.type, amount: l.amount, reason: l.reason, code: l.policy ? l.policy.code : '' })),
      audit: d.audit.map(a => ({ action: a.action, actorName: a.actorId ? (actorMap.get(a.actorId) || 'Unknown') : a.actorType, at: a.createdAt, status: (a.newValue && a.newValue.status) || null, oldStatus: (a.oldValue && a.oldValue.status) || null, editReason: (a.newValue && a.newValue.editReason) || null }))
    });
  }

  const markedDays = present + absent + leaveC + halfDay;
  const attendancePercent = markedDays > 0 ? Math.round(((present + 0.5 * halfDay) / markedDays) * 100) : 0;
  const avgWorkMins = daysWithHours > 0 ? Math.round(totalWorkMins / daysWithHours) : 0;

  let cFlagged = 0, cLate = 0; const byShift = {}; const locCount = {};
  for (const c of cleaning) {
    if (c.status === 'FLAGGED') cFlagged++;
    if (c.isLate) cLate++;
    byShift[c.shift] = (byShift[c.shift] || 0) + 1;
    const ln = c.location ? ((c.location.parent ? c.location.parent.name + ' › ' : '') + c.location.name) : 'Unknown';
    locCount[ln] = (locCount[ln] || 0) + 1;
  }
  const topLocations = Object.entries(locCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));

  let tResolved = 0; for (const t of tickets) { if (t.status === 'RESOLVED' || t.status === 'CLOSED') tResolved++; }
  const ticketsSummary = { assigned: (type === 'supervisor' ? tickets.length : 0), resolved: tResolved, open: ticketsOpen };

  const months = [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month));

  return {
    kpis: { present, absent, leave: leaveC, halfDay, markedDays, attendancePercent, totalWorkMins, overtimeMins, shortfallMins, avgWorkMins, lateDays, earlyOutDays, daysWithHours },
    cleaning: { total: cleaning.length, flagged: cFlagged, late: cLate, byShift, topLocations },
    tickets: ticketsSummary,
    leave: { year: Number(toStr.slice(0, 4)), balances: leaveBalances.map(b => ({ policy: b.policy ? b.policy.name : 'Leave', code: b.policy ? b.policy.code : '', balance: b.balance, credited: b.totalCredited, used: b.totalUsed, carriedOver: b.carriedOver })) },
    trends: { months },
    days
  };
}

function pdfHM(m) { if (m == null) return '-'; const h = Math.floor(m / 60), mm = m % 60; return h + 'h' + (mm ? (' ' + mm + 'm') : ''); }
function pdfClock(ts) { if (!ts) return '-'; const d = new Date(new Date(ts).getTime() + IST_OFFSET_MS); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); }

// Detailed day-by-day employee PDF (landscape). Reuses buildEmployeeDays output.
function renderEmployeePdf(emp, period, data, orgName, signatories) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const pageW = doc.page.width - 56;

    doc.fontSize(16).font('Helvetica-Bold').fillColor('#0f766e').text('Employee Record', 28, 30);
    doc.fontSize(10).font('Helvetica').fillColor('#111111').text(emp.name + (emp.employeeId ? ('   (' + emp.employeeId + ')') : ''), 28, 52);
    doc.fontSize(8).fillColor('#555555').text([emp.designation, emp.department, emp.isSupervisor ? 'Supervisor' : 'Worker', emp.workShift ? ('Work Shift: ' + emp.workShift.name) : null].filter(Boolean).join('    |    '), 28, 68);
    doc.fontSize(8).fillColor('#555555').text('Period: ' + period.from + '  to  ' + period.to + (orgName ? ('      ' + orgName) : ''), 28, 82);

    const k = data.kpis;
    const kpis = [['Attendance', k.attendancePercent + '%'], ['Present', k.present], ['Absent', k.absent], ['Leave', k.leave], ['Half Day', k.halfDay], ['Worked', pdfHM(k.totalWorkMins)], ['Overtime', pdfHM(k.overtimeMins)], ['Late Days', k.lateDays], ['Cleanings', data.cleaning.total]];
    let kx = 28, ky = 100;
    kpis.forEach(([l, v]) => {
      doc.roundedRect(kx, ky, 88, 30, 3).fillAndStroke('#f0fdfa', '#99f6e4');
      doc.fillColor('#0f766e').font('Helvetica-Bold').fontSize(11).text(String(v), kx + 6, ky + 5, { width: 78 });
      doc.fillColor('#555555').font('Helvetica').fontSize(7).text(l, kx + 6, ky + 20, { width: 78 });
      kx += 94; if (kx > pageW - 40) { kx = 28; ky += 36; }
    });
    let y = ky + 42;

    const cols = [['Date', 56], ['Day', 30], ['Status', 50], ['Work Shift', 66], ['Round', 52], ['In', 32], ['Out', 32], ['Hours', 42], ['OT', 40], ['Late', 30], ['Photo', 32], ['Clean', 30], ['Supervisor', 78], ['Remarks', 96]];
    const drawHead = (yy) => {
      let x = 28;
      doc.rect(28, yy, pageW, 16).fill('#0f766e');
      doc.font('Helvetica-Bold').fontSize(7).fillColor('#ffffff');
      cols.forEach(([t, w]) => { doc.fillColor('#ffffff').text(t, x + 3, yy + 5, { width: w - 4 }); x += w; });
      return yy + 16;
    };
    y = drawHead(y);

    const rowH = 15;
    doc.font('Helvetica').fontSize(7);
    for (const d of [...data.days].reverse()) {
      if (y + rowH > doc.page.height - 40) { doc.addPage(); y = drawHead(40); }
      let x = 28;
      const bg = d.status === 'ABSENT' ? '#fef2f2' : (d.status === 'LEAVE' ? '#fffbeb' : (d.status === 'HALF_DAY' ? '#eff6ff' : '#ffffff'));
      doc.rect(28, y, pageW, rowH).fillAndStroke(bg, '#eeeeee');
      const remarks = d.note || (d.audit.length ? ('edited x' + d.audit.length) : (d.leave.length ? ('leave: ' + d.leave.map(l => l.code || l.type).join(',')) : '-'));
      const vals = [d.date, d.dow, d.status || '-', d.workShift || '-', d.cleaningShift || '-', pdfClock(d.clockIn), pdfClock(d.clockOut), pdfHM(d.workMins || 0), d.overtimeMins ? ('+' + pdfHM(d.overtimeMins)) : '-', d.lateByMins ? (d.lateByMins + 'm') : '-', d.attendancePhoto ? 'Yes' : '-', String(d.cleaningCount || 0), d.markedBy || '-', remarks];
      doc.fillColor('#111111');
      cols.forEach(([t, w], i) => { doc.text(String(vals[i]).slice(0, 46), x + 3, y + 4, { width: w - 4, height: rowH - 2, ellipsis: true, lineBreak: false }); x += w; });
      y += rowH;
    }

    if (y + 24 > doc.page.height - 40) { doc.addPage(); y = 40; }
    y += 8;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f766e').text('Totals — Present ' + k.present + '   Absent ' + k.absent + '   Leave ' + k.leave + '   Half ' + k.halfDay + '   Worked ' + pdfHM(k.totalWorkMins) + '   Overtime ' + pdfHM(k.overtimeMins) + '   Late days ' + k.lateDays + '   Cleanings ' + data.cleaning.total, 28, y, { width: pageW });

    try { drawReportSignatories(doc, signatories, { title: 'Authorized Signatories' }); } catch (e) { /* signatories optional */ }
    doc.end();
  });
}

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

  // ── Day-first consolidated records (read-only) ──
  fastify.get('/employee360/:id/days', async (request, reply) => {
    const orgId = request.user.orgId;
    const type = (request.query.type === 'supervisor') ? 'supervisor' : 'worker';
    const range = resolveRange(request.query);
    if (range.err) return reply.code(400).send({ error: range.err });
    const ctx = await resolveEmployee(orgId, request.params.id, type);
    if (!ctx) return reply.code(404).send({ error: type === 'supervisor' ? 'Supervisor not found' : 'Worker not found' });
    const data = await buildEmployeeDays(orgId, ctx, range.fromStr, range.toStr);
    return { employee: ctx.employee, period: { from: range.fromStr, to: range.toStr }, ...data };
  });

  // ── Detailed day-by-day employee PDF (read-only) ──
  fastify.get('/employee360/:id/report.pdf', async (request, reply) => {
    const orgId = request.user.orgId;
    const type = (request.query.type === 'supervisor') ? 'supervisor' : 'worker';
    const range = resolveRange(request.query);
    if (range.err) return reply.code(400).send({ error: range.err });
    const ctx = await resolveEmployee(orgId, request.params.id, type);
    if (!ctx) return reply.code(404).send({ error: 'Employee not found' });
    const data = await buildEmployeeDays(orgId, ctx, range.fromStr, range.toStr);
    const [org, signatories] = await Promise.all([
      prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } }),
      getOrgReportSignatories(prisma, orgId).catch(() => [])
    ]);
    const buffer = await renderEmployeePdf(ctx.employee, { from: range.fromStr, to: range.toStr }, data, org ? org.name : '', signatories);
    const fname = 'employee-' + (ctx.employee.name || 'record').replace(/[^a-z0-9]+/gi, '-') + '-' + range.fromStr + '-to-' + range.toStr + '.pdf';
    return reply.type('application/pdf').header('Content-Disposition', 'attachment; filename="' + fname + '"').send(buffer);
  });
}

module.exports = employee360Routes;
