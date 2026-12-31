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
const { heavyGate } = require('../lib/heavy-gate');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { getOrgReportSignatories, drawReportSignatories } = require('../lib/report-signatories');
// Shared with routes/attendance.js — see services/employee-days.js
const {
  IST_OFFSET_MS,
  STATUS_PRIO,
  istDateStr,
  isValidDateStr,
  dateOnly,
  tsStart,
  tsEnd,
  dateKeyOf,
  resolveRange,
  resolveEmployee,
  buildEmployeeDays
} = require('../services/employee-days');


function pdfHM(m) { if (m == null) return '-'; const h = Math.floor(m / 60), mm = m % 60; return h + 'h' + (mm ? (' ' + mm + 'm') : ''); }
function pdfClock(ts) { if (!ts) return '-'; const d = new Date(new Date(ts).getTime() + IST_OFFSET_MS); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); }

// Detailed day-by-day employee attendance report (landscape A4).
// Reuses buildEmployeeDays output — no business logic is recomputed here.
//
// Layout:
//   1. Identity header (employee + period + org)
//   2. KPI cards
//   3. Day-by-day attendance table (one row per day)
//   4. Cleaning & room detail appendix (only days that have cleaning records)
//   5. Totals + authorized signatories
function renderEmployeePdf(emp, period, data, orgName, signatories) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const pageW = doc.page.width - 56;
    const bottomLimit = () => doc.page.height - 40;

    // ── 1. Header ──
    doc.fontSize(16).font('Helvetica-Bold').fillColor('#0f766e').text('Employee Attendance Report', 28, 30);
    doc.fontSize(10).font('Helvetica').fillColor('#111111').text(emp.name + (emp.employeeId ? ('   (' + emp.employeeId + ')') : ''), 28, 52);
    // Role from Worker.type; suppressed when the designation already states it.
    const roleLabel = emp.roleLabel || (emp.isSupervisor ? 'Supervisor' : 'Worker');
    const designationSaysRole = (emp.designation || '').trim().toLowerCase() === roleLabel.toLowerCase();
    doc.fontSize(8).fillColor('#555555').text([
      emp.designation,
      emp.department,
      designationSaysRole ? null : roleLabel,
      emp.workShift ? ('Work Shift: ' + emp.workShift.name) : null,
      emp.joinDate ? ('Joined: ' + dateKeyOf(emp.joinDate)) : null,
      emp.active === false ? 'Inactive' : null
    ].filter(Boolean).join('    |    '), 28, 68);
    doc.fontSize(8).fillColor('#555555').text('Period: ' + period.from + '  to  ' + period.to + (orgName ? ('      ' + orgName) : ''), 28, 82);

    // ── 2. KPI cards ──
    const k = data.kpis;
    const kpis = [
      ['Attendance', k.attendancePercent + '%'],
      ['Present', k.present],
      ['Absent', k.absent],
      ['Leave', k.leave],
      ['Half Day', k.halfDay],
      ['Worked', pdfHM(k.totalWorkMins)],
      ['Overtime', pdfHM(k.overtimeMins)],
      ['Shortfall', pdfHM(k.shortfallMins)],
      ['Late Days', k.lateDays],
      ['Early Outs', k.earlyOutDays],
      ['Cleanings', data.cleaning.total],
      ['Flagged', data.cleaning.flagged],
      ...(k.payableDays != null ? [['Paid Days', k.payableDays], ['Offs Taken', k.offsTaken + ' of ' + k.offsAllowed], ['Days Not Paid', k.daysNotPaid]] : [])
    ];
    let kx = 28, ky = 100;
    kpis.forEach(([l, v]) => {
      doc.roundedRect(kx, ky, 88, 30, 3).fillAndStroke('#f0fdfa', '#99f6e4');
      doc.fillColor('#0f766e').font('Helvetica-Bold').fontSize(11).text(String(v), kx + 6, ky + 5, { width: 78 });
      doc.fillColor('#555555').font('Helvetica').fontSize(7).text(l, kx + 6, ky + 20, { width: 78 });
      kx += 94; if (kx > pageW - 40) { kx = 28; ky += 36; }
    });
    let y = ky + 42;

    // ── 3. Day-by-day table ──
    const cols = [
      ['Date', 52], ['Day', 26], ['Status', 46], ['Work Shift', 58], ['Round', 44],
      ['In', 30], ['Out', 30], ['Hours', 38], ['OT', 34], ['Late', 28], ['Early', 28],
      ['Floor / Area', 84], ['Rooms', 28], ['Photo', 26], ['Marked By', 60], ['Remarks', 86]
    ];
    const drawHead = (yy) => {
      let x = 28;
      doc.rect(28, yy, pageW, 16).fill('#0f766e');
      doc.font('Helvetica-Bold').fontSize(7).fillColor('#ffffff');
      cols.forEach(([t, w]) => { doc.fillColor('#ffffff').text(t, x + 3, yy + 5, { width: w - 4 }); x += w; });
      return yy + 16;
    };
    doc.fontSize(10).font('Helvetica-Bold').fillColor('#0f766e').text('Day-by-Day Attendance', 28, y);
    y += 16;
    y = drawHead(y);

    const rowH = 15;
    const ordered = [...data.days].reverse(); // oldest → newest
    doc.font('Helvetica').fontSize(7);
    for (const d of ordered) {
      if (y + rowH > bottomLimit()) { doc.addPage(); y = drawHead(40); }
      let x = 28;
      const bg = d.status === 'ABSENT' ? '#fef2f2' : (d.status === 'LEAVE' ? '#fffbeb' : (d.status === 'HALF_DAY' ? '#eff6ff' : '#ffffff'));
      doc.rect(28, y, pageW, rowH).fillAndStroke(bg, '#eeeeee');

      const remarkParts = [];
      if (d.note) remarkParts.push(d.note);
      if (d.isAutoAbsent) remarkParts.push('not marked');
      if (d.leave && d.leave.length) remarkParts.push('leave: ' + d.leave.map(l => l.code || l.type).join(','));
      if (d.audit && d.audit.length) remarkParts.push('edited x' + d.audit.length);
      if (d.breakMins) remarkParts.push('break ' + pdfHM(d.breakMins));
      const remarks = remarkParts.length ? remarkParts.join(' · ') : '-';

      const statusLabel = (d.status || '-') + (d.halfDayType ? (d.halfDayType === 'FIRST_HALF' ? ' (1st)' : ' (2nd)') : '');
      const vals = [
        d.date, d.dow, statusLabel, d.workShift || '-', d.cleaningShift || '-',
        pdfClock(d.clockIn), pdfClock(d.clockOut), pdfHM(d.workMins || 0),
        d.overtimeMins ? ('+' + pdfHM(d.overtimeMins)) : '-',
        d.lateByMins ? (d.lateByMins + 'm') : '-',
        d.earlyByMins ? (d.earlyByMins + 'm') : '-',
        d.location || (d.rooms && d.rooms.length ? (d.rooms.length + ' areas') : '-'),
        String(d.roomCount || 0),
        d.attendancePhoto ? 'Yes' : '-',
        d.markedBy || '-',
        remarks
      ];
      doc.fillColor('#111111');
      cols.forEach(([t, w], i) => {
        doc.text(String(vals[i]).slice(0, 60), x + 3, y + 4, { width: w - 4, height: rowH - 2, ellipsis: true, lineBreak: false });
        x += w;
      });
      y += rowH;
    }

    if (!ordered.length) {
      doc.font('Helvetica').fontSize(8).fillColor('#777777').text('No attendance activity recorded for this period.', 28, y + 6, { width: pageW });
      y += 20;
    }

    // ── 4. Cleaning & room detail appendix ──
    const cleaningDays = ordered.filter(d => d.cleaning && d.cleaning.length);
    if (cleaningDays.length) {
      doc.addPage();
      y = 40;
      doc.fontSize(11).font('Helvetica-Bold').fillColor('#0f766e').text('Cleaning & Room Details', 28, y);
      y += 6;
      doc.fontSize(7).font('Helvetica').fillColor('#777777')
        .text('Rooms/areas worked on each day, with photo evidence counts.', 28, y + 8, { width: pageW });
      y += 18;
      if (data.cleaning && data.cleaning.truncated) {
        doc.fontSize(7).font('Helvetica-Bold').fillColor('#92400e').text(
          'Note: this employee has ' + data.cleaning.totalCount + ' cleaning records in this period. '
          + 'The detail below shows the most recent ' + data.cleaning.limit
          + ' — narrow the date range to see the remainder.',
          28, y, { width: pageW }
        );
        y += 10;
      }
      y += 6;

      for (const d of cleaningDays) {
        if (y + 22 > bottomLimit()) { doc.addPage(); y = 40; }
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f766e')
          .text(d.date + '  (' + d.dow + ')  —  ' + d.cleaning.length + ' record' + (d.cleaning.length === 1 ? '' : 's') + ', ' + (d.imageCount || 0) + ' image' + ((d.imageCount || 0) === 1 ? '' : 's'), 28, y, { width: pageW });
        y += 12;
        doc.font('Helvetica').fontSize(7.5).fillColor('#333333');
        for (const c of d.cleaning) {
          if (y + 11 > bottomLimit()) { doc.addPage(); y = 40; }
          const tags = [];
          if (c.shift) tags.push(String(c.shift).charAt(0) + String(c.shift).slice(1).toLowerCase());
          if (c.isLate) tags.push('late');
          if (c.status === 'FLAGGED') tags.push('flagged');
          tags.push((c.images ? c.images.length : 0) + ' img');
          let line = '   • ' + c.location + '   [' + tags.join(' · ') + ']';
          if (c.notes) line += '   — ' + c.notes;
          doc.text(line.slice(0, 200), 28, y, { width: pageW, height: 10, ellipsis: true, lineBreak: false });
          y += 11;
        }
        y += 4;
      }
    }

    // ── 5. Totals + signatories ──
    if (y + 30 > bottomLimit()) { doc.addPage(); y = 40; }
    y += 8;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f766e').text(
      'Totals — Present ' + k.present + '   Absent ' + k.absent +
      (k.autoAbsentDays ? (' (incl. ' + k.autoAbsentDays + ' unmarked)') : '') +
      '   Leave ' + k.leave + '   Half ' + k.halfDay +
      '   Worked ' + pdfHM(k.totalWorkMins) + '   Overtime ' + pdfHM(k.overtimeMins) +
      '   Late days ' + k.lateDays + '   Cleanings ' + data.cleaning.total,
      28, y, { width: pageW }
    );
    y += 14;
    doc.font('Helvetica').fontSize(6.5).fillColor('#888888').text(
      'Days shown as Absent include business days that ended without any attendance being marked. ' +
      'Weekly offs, holidays and days before joining are excluded. This report is observational — ' +
      'payable-day calculations are produced by the monthly attendance report.',
      28, y, { width: pageW }
    );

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
  fastify.get('/employee360/:id/report.pdf', heavyGate.routeOptions, async (request, reply) => {
    const orgId = request.user.orgId;
    const type = (request.query.type === 'supervisor') ? 'supervisor' : 'worker';
    const range = resolveRange(request.query);
    if (range.err) return reply.code(400).send({ error: range.err });
    const ctx = await resolveEmployee(orgId, request.params.id, type);
    if (!ctx) return reply.code(404).send({ error: 'Employee not found' });
    // Person kept in newValue, not entityId: the days list reads rows by the worker's id as attendance edits.
    audit({ ...auditCtx(request), action: 'employee360_pdf_exported', newValue: { from: range.fromStr, to: range.toStr, employeeId: request.params.id, type } });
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
