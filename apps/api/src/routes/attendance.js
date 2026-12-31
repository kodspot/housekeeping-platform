'use strict';

const crypto = require('crypto');
const { z } = require('zod');
const PDFDocument = require('pdfkit');
const { prisma } = require('../lib/prisma');
const { heavyGate } = require('../lib/heavy-gate');
const { forgetRoundTimes } = require('../services/round-times');
const { uploadToR2, getFromR2 } = require('../lib/r2');
const { validateImageBuffer } = require('../errors');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');
const { getOrgReportSignatories, drawReportSignatories } = require('../lib/report-signatories');
const { recalculateAndPersist, shiftToAbsoluteTimes, closeOpenDays } = require('../services/attendance-calc');
const { keepsClockTimes } = require('../services/settings');
const { correctionsOf } = require('../services/clock-corrections');
// Calendar + effective-status business rules live in one place so the monthly
// report, the individual report, the daily grid and Employee 360 can never drift.
const {
  calculateCalendar,
  hospitalOffRuleByMonth,
  summarisePeriod,
  flexOffDays,
  flexOffDaysByWorker,
  offsByDay,
  deriveEffectiveStatus,
  toDateKey,
  getISTDateStr,
  IST_OFFSET_MS,
  STATUS_PRIO: SHARED_STATUS_PRIO
} = require('../services/attendance-calendar');
const { offInfoForDay } = require('../services/weekly-offs');
const { joinDate } = require('../lib/join-date');
// Per-employee day-by-day data, shared with Employee 360.
const {
  resolveEmployee,
  buildEmployeeDays,
  formatWorkMins,
  formatClockIST
} = require('../services/employee-days');

const VALID_STATUSES = ['PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY'];
const VALID_SHIFTS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];
const TIME_STR_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

// R4 — inactive workers stop accruing automatic absences after the last day we
// actually saw them in the period. The data model has no dateOfLeaving, so a
// deactivated worker would otherwise be reported absent for every business day
// after they left. Active workers are unbounded (null) and behave as before.
function lastSeenKey(worker, markedDays) {
  if (!worker || worker.isActive !== false) return null;
  if (!markedDays) return null;
  let last = null;
  for (const dk of Object.keys(markedDays)) {
    if (!last || dk > last) last = dk;
  }
  return last;
}

// Supervisor-first sort by employeeId numeric part (matches frontend sorting)
function supervisorFirstSort(a, b) {
  const aType = a.worker.type === 'SUPERVISOR' ? 0 : 1;
  const bType = b.worker.type === 'SUPERVISOR' ? 0 : 1;
  if (aType !== bType) return aType - bType;
  const aNum = parseInt((a.worker.employeeId || '').replace(/\D/g, '')) || 9999;
  const bNum = parseInt((b.worker.employeeId || '').replace(/\D/g, '')) || 9999;
  return aNum - bNum || (a.worker.employeeId || '').localeCompare(b.worker.employeeId || '') || a.worker.name.localeCompare(b.worker.name);
}

function parseIdList(raw) {
  const values = [];
  const parts = Array.isArray(raw) ? raw : [raw];
  for (const p of parts) {
    if (typeof p !== 'string') continue;
    for (const item of p.split(',')) {
      const v = item.trim();
      if (v) values.push(v);
    }
  }
  return [...new Set(values)];
}

function normalizeWorkerType(raw) {
  if (!raw) return null;
  const v = String(raw).trim().toUpperCase();
  return v === 'WORKER' || v === 'SUPERVISOR' ? v : null;
}

function intersectIds(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return [];
  const bSet = new Set(b);
  return a.filter(id => bSet.has(id));
}

function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
}

function normalizeTimeInput(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s || null;
}

function parseISTTimeToUtc(dateStr, timeStr, previousDate) {
  const m = TIME_STR_RE.exec(timeStr || '');
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const dt = new Date(dateStr + 'T00:00:00Z');
  dt.setUTCHours(hh - 5, mm - 30, 0, 0);
  if (previousDate && dt <= previousDate) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt;
}

async function resolveReportWorkShift(orgId, workShiftId, reply) {
  if (!workShiftId) return { ok: true, id: null, name: null };
  if (!isUuid(workShiftId)) {
    reply.code(400).send({ error: 'Invalid workShiftId' });
    return { ok: false };
  }

  const ws = await prisma.workShift.findFirst({
    where: { id: workShiftId, orgId, isActive: true },
    select: { id: true, name: true }
  });
  if (!ws) {
    reply.code(404).send({ error: 'Work shift not found' });
    return { ok: false };
  }

  return { ok: true, id: ws.id, name: ws.name || null };
}

async function resolveOrgDefaultWorkShiftId(orgId) {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { defaultWorkShiftId: true }
  });
  const defaultWorkShiftId = org?.defaultWorkShiftId || null;
  if (!defaultWorkShiftId) return null;

  const ws = await prisma.workShift.findFirst({
    where: { id: defaultWorkShiftId, orgId, isActive: true },
    select: { id: true }
  });
  return ws ? ws.id : null;
}

async function ensureAttendanceEnabled(orgId, reply) {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { attendanceMode: true } });
  if (!org || org.attendanceMode === 'off') {
    reply.code(403).send({
      error: 'ATTENDANCE_DISABLED',
      message: 'Attendance module is disabled for this organization'
    });
    return false;
  }
  return true;
}

async function resolveReportWorkerIds(orgId, fromDate, toDate, filters) {
  const { workerId, workerIds, locationId, shift, workerType, workShiftId } = filters || {};

  let workerIdFilter = [];
  if (workerId) workerIdFilter.push(workerId);
  workerIdFilter.push(...parseIdList(workerIds));
  workerIdFilter = [...new Set(workerIdFilter)];
  if (!workerIdFilter.length) workerIdFilter = null;

  const normalizedType = normalizeWorkerType(workerType);
  if (normalizedType || workShiftId) {
    const scopedWorkerWhere = { orgId };
    if (normalizedType) scopedWorkerWhere.type = normalizedType;
    // The work shift chooses the people (their usual one, or worked on a day of the period), never
    // the days: a person's days on another work shift read Absent and were missing from the pay.
    if (workShiftId) {
      const worked = fromDate && toDate ? { attendance: { some: { orgId, workShiftId, status: { in: ['PRESENT', 'HALF_DAY'] }, date: { gte: fromDate, lte: toDate } } } } : null;
      scopedWorkerWhere.OR = [{ workShiftId }, ...(worked ? [worked] : [])];
    }

    const typedWorkers = await prisma.worker.findMany({
      where: scopedWorkerWhere,
      select: { id: true }
    });
    const typedIds = typedWorkers.map(w => w.id);
    workerIdFilter = workerIdFilter ? intersectIds(workerIdFilter, typedIds) : typedIds;
  }

  let rosteredIds = null;
  if (locationId) {
    const rosterWhere = { orgId, locationId, date: { gte: fromDate, lte: toDate } };
    if (shift && VALID_SHIFTS.includes(shift)) rosterWhere.shift = shift;

    const allRosters = await prisma.dutyRoster.findMany({
      where: rosterWhere,
      select: { workers: { select: { workerId: true } } }
    });

    const rosteredSet = new Set();
    for (const r of allRosters) {
      for (const w of r.workers) rosteredSet.add(w.workerId);
    }
    rosteredIds = [...rosteredSet];
    workerIdFilter = workerIdFilter ? intersectIds(workerIdFilter, rosteredIds) : rosteredIds;
  }

  return { workerIdFilter, normalizedType, rosteredIds };
}

// ── Individual attendance report PDF (landscape A4) ──────────────────────
// Deliberately separate from the monthly report's PDF builder: this one is
// one-employee/one-row-per-day, the monthly one is one-row-per-employee.
// Neither shares rendering code, so changes here cannot affect payroll output.
function renderIndividualAttendancePdf(report, orgName, signatories) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 32 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const L = 32;
    const pageW = doc.page.width - 64;
    const bottomLimit = () => doc.page.height - 42;
    const emp = report.employee;
    const cal = report.calendar;
    const sum = report.summary;
    const num = (v) => (v % 1 === 0 ? String(v) : v.toFixed(1));

    // ── Header ──
    doc.fontSize(16).font('Helvetica-Bold').fillColor('#0f766e')
      .text('Individual Attendance Report', L, 30, { width: pageW, align: 'center' });
    doc.fontSize(9).font('Helvetica').fillColor('#555555')
      .text(orgName, L, 50, { width: pageW, align: 'center' });

    doc.fontSize(11).font('Helvetica-Bold').fillColor('#111111')
      .text(emp.name + (emp.employeeId ? ('   (' + emp.employeeId + ')') : ''), L, 68);
    // Role label comes from Worker.type, not the request persona, and is
    // suppressed when the designation already says the same thing (otherwise a
    // supervisor reads "Supervisor | Housekeeping | Supervisor").
    const roleLabel = emp.roleLabel || (emp.isSupervisor ? 'Supervisor' : 'Worker');
    const designationSaysRole = (emp.designation || '').trim().toLowerCase() === roleLabel.toLowerCase();
    doc.fontSize(8).font('Helvetica').fillColor('#555555').text([
      emp.designation,
      emp.department,
      designationSaysRole ? null : roleLabel,
      emp.workShift ? ('Work Shift: ' + emp.workShift.name) : null,
      emp.joinDate ? ('Joined: ' + toDateKey(emp.joinDate)) : null,
      emp.active === false ? 'Inactive' : null
    ].filter(Boolean).join('    |    '), L, 84);

    const fromFmt = new Date(report.period.from + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const toFmt = new Date(report.period.to + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
    doc.fontSize(8).fillColor('#333333').text('Period: ' + fromFmt + '  to  ' + toFmt, L, 97);

    // ── Summary box: calendar row + attendance row (mirrors the monthly report) ──
    let y = 112;
    const boxH = 74;
    doc.save();
    doc.roundedRect(L, y, pageW, boxH, 4).fillAndStroke('#f0fdf4', '#d1fae5');

    const calItems = [['Total Days', String(cal.totalCalendarDays)], ['Weekly Offs', String(cal.sundays)], ['Holidays', String(cal.fullHolidays)]];
    if (cal.halfHolidays > 0) calItems.push(['Half Holidays', String(cal.halfHolidays)]);
    calItems.push(['Business Days', String(cal.totalBusinessDays)]);
    const calColW = pageW / calItems.length;
    for (let i = 0; i < calItems.length; i++) {
      const x = L + i * calColW;
      const isLast = i === calItems.length - 1;
      doc.fontSize(11).font('Helvetica-Bold').fillColor(isLast ? '#166534' : '#555555');
      doc.text(calItems[i][1], x, y + 8, { width: calColW, align: 'center' });
      doc.fontSize(6.5).font('Helvetica').fillColor('#777777');
      doc.text(calItems[i][0], x, y + 22, { width: calColW, align: 'center' });
    }
    doc.moveTo(L + 10, y + 32).lineTo(L + pageW - 10, y + 32).strokeColor('#d1fae5').lineWidth(0.5).stroke();

    const attItems = [
      ['Present', String(sum.present), '#166534'],
      ['Absent', String(sum.absent), '#991b1b'],
      ['Leave', String(sum.leave), '#92400e'],
      ['Half Day', String(sum.halfDay), '#1e40af'],
      ['Unmarked', String(sum.unmarked), '#6b7280'],
      ['Worked', formatWorkMins(report.hours.totalWorkMins), '#0f766e'],
      ['Overtime', formatWorkMins(report.hours.overtimeMins), '#0f766e'],
      ['Payable Days', num(sum.payableDays), '#0d9488'],
      ['Attendance', sum.attendancePercent + '%', sum.attendancePercent >= 80 ? '#166534' : sum.attendancePercent >= 50 ? '#92400e' : '#991b1b']
    ];
    const attColW = pageW / attItems.length;
    for (let i = 0; i < attItems.length; i++) {
      const x = L + i * attColW;
      doc.fontSize(10.5).font('Helvetica-Bold').fillColor(attItems[i][2]);
      doc.text(attItems[i][1], x, y + 38, { width: attColW, align: 'center' });
      doc.fontSize(6.5).font('Helvetica').fillColor('#777777');
      doc.text(attItems[i][0], x, y + 52, { width: attColW, align: 'center' });
    }
    doc.restore();
    y += boxH + 6;

    if (cal.holidays && cal.holidays.length) {
      const hNames = cal.holidays.map(h => h.name + (h.type === 'half' ? ' (½)' : '')).join(', ');
      doc.fontSize(7).font('Helvetica').fillColor('#777777').text('Holidays in period: ' + hNames, L, y, { width: pageW });
      y += 12;
    }
    y += 4;

    // ── Day-by-day table ──
    const cols = [
      ['Date', 52], ['Day', 26], ['Status', 48], ['Work Shift', 58], ['Round', 44],
      ['In', 30], ['Out', 30], ['Hours', 38], ['OT', 34], ['Late', 28], ['Early', 28],
      ['Floor / Area', 86], ['Rooms', 30], ['Photo', 26], ['Marked By', 62], ['Remarks', 88]
    ];
    const drawHead = (yy) => {
      let x = L;
      doc.save();
      doc.rect(L, yy, pageW, 17).fill('#0d9488');
      doc.font('Helvetica-Bold').fontSize(7).fillColor('#ffffff');
      cols.forEach(([t, w]) => { doc.text(t, x + 3, yy + 5.5, { width: w - 4 }); x += w; });
      doc.restore();
      return yy + 17;
    };

    doc.fontSize(10).font('Helvetica-Bold').fillColor('#0f766e').text('Day-by-Day Record', L, y);
    y += 15;
    y = drawHead(y);

    const rowH = 15;
    const ordered = [...report.days].reverse(); // oldest → newest
    for (const d of ordered) {
      if (y + rowH > bottomLimit()) { doc.addPage(); y = drawHead(40); }
      let x = L;
      const bg = d.status === 'ABSENT' ? '#fef2f2'
        : d.status === 'LEAVE' ? '#fffbeb'
        : d.status === 'HALF_DAY' ? '#eff6ff'
        : (!d.isBusinessDay ? '#f8fafc' : '#ffffff');
      doc.save();
      doc.rect(L, y, pageW, rowH).fillAndStroke(bg, '#e8e8e8');

      const remarkParts = [];
      if (d.note) remarkParts.push(d.note);
      // An off of the month, as the page says it: which one, noted in advance, or taken in place of an off day worked.
      if (d.isOff) remarkParts.push(d.offSwapped ? 'off in place of an off day worked' : 'off ' + d.offNumber + ' of the month' + (d.offPlanned ? ', noted in advance' : ''));
      if (d.isAutoAbsent) remarkParts.push('not marked');
      if (d.holiday) remarkParts.push(d.holiday === 'half' ? 'half holiday' : 'holiday');
      if (d.leave && d.leave.length) remarkParts.push('leave: ' + d.leave.map(l => l.code || l.type).join(','));
      if (d.audit && d.audit.length) remarkParts.push('edited x' + d.audit.length);
      if (d.breakMins) remarkParts.push('break ' + formatWorkMins(d.breakMins));
      const remarks = remarkParts.length ? remarkParts.join(' · ') : '-';

      const statusLabel = (d.status || (d.isOff ? 'OFF' : '-')) + (d.halfDayType ? (d.halfDayType === 'FIRST_HALF' ? ' (1st)' : ' (2nd)') : '');
      const vals = [
        d.date, d.dow, statusLabel, d.workShift || '-', d.cleaningShift || '-',
        formatClockIST(d.clockIn), formatClockIST(d.clockOut), formatWorkMins(d.workMins || 0),
        d.overtimeMins ? ('+' + formatWorkMins(d.overtimeMins)) : '-',
        d.lateByMins ? (d.lateByMins + 'm') : '-',
        d.earlyByMins ? (d.earlyByMins + 'm') : '-',
        d.location || (d.rooms && d.rooms.length ? (d.rooms.length + ' areas') : '-'),
        String(d.roomCount || 0),
        d.attendancePhoto ? 'Yes' : '-',
        d.markedBy || '-',
        remarks
      ];
      doc.font('Helvetica').fontSize(7);
      cols.forEach(([t, w], i) => {
        if (i === 2) {
          doc.font('Helvetica-Bold').fillColor(
            d.status === 'PRESENT' ? '#166534'
              : d.status === 'ABSENT' ? '#991b1b'
              : d.status === 'LEAVE' ? '#92400e'
              : d.status === 'HALF_DAY' ? '#1e40af' : '#64748b'
          );
        } else {
          doc.font('Helvetica').fillColor('#334155');
        }
        doc.text(String(vals[i]).slice(0, 60), x + 3, y + 4, { width: w - 4, height: rowH - 2, ellipsis: true, lineBreak: false });
        x += w;
      });
      doc.restore();
      y += rowH;
    }

    if (!ordered.length) {
      doc.font('Helvetica').fontSize(9).fillColor('#999999')
        .text('No attendance activity recorded for this period.', L, y + 8, { width: pageW, align: 'center' });
      y += 24;
    }

    // Legend
    if (y + 16 > bottomLimit()) { doc.addPage(); y = 40; }
    y += 6;
    doc.fontSize(6.5).font('Helvetica').fillColor('#777777').text(
      'Absent includes business days that ended without any attendance being marked. Weekly offs, holidays, days before joining, and — for an ' +
      'inactive employee — days after their last recorded day are excluded. Shaded rows are non-business days. ' +
      'Payable Days = Present + Half×0.5 + Leave + Holidays + the paid Weekly Offs, by the hospital\'s rules for weekly offs (Settings); a day worked on a paid weekly off counts towards both.',
      L, y, { width: pageW }
    );
    y += 18;

    // ── Cleaning & room detail appendix ──
    const cleaningDays = ordered.filter(d => d.cleaning && d.cleaning.length);
    if (cleaningDays.length) {
      doc.addPage();
      y = 40;
      doc.fontSize(11).font('Helvetica-Bold').fillColor('#0f766e').text('Cleaning & Room Details', L, y);
      y += 15;
      doc.fontSize(7).font('Helvetica').fillColor('#777777')
        .text('Rooms/areas worked on each day with photo-evidence counts.', L, y, { width: pageW });
      y += 10;
      if (report.cleaning && report.cleaning.truncated) {
        doc.fontSize(7).font('Helvetica-Bold').fillColor('#92400e').text(
          'Note: this employee has ' + report.cleaning.totalCount + ' cleaning records in this period. '
          + 'The detail below shows the most recent ' + report.cleaning.limit
          + ' — narrow the date range to see the remainder.',
          L, y, { width: pageW }
        );
        y += 10;
      }
      y += 8;

      for (const d of cleaningDays) {
        if (y + 22 > bottomLimit()) { doc.addPage(); y = 40; }
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f766e').text(
          d.date + '  (' + d.dow + ')  —  ' + d.cleaning.length + ' record' + (d.cleaning.length === 1 ? '' : 's') +
          ', ' + (d.imageCount || 0) + ' image' + ((d.imageCount || 0) === 1 ? '' : 's'),
          L, y, { width: pageW }
        );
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
          doc.text(line.slice(0, 200), L, y, { width: pageW, height: 10, ellipsis: true, lineBreak: false });
          y += 11;
        }
        y += 4;
      }
    }

    // ── Totals + signatories ──
    if (y + 30 > bottomLimit()) { doc.addPage(); y = 40; }
    y += 6;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f766e').text(
      'Totals — Present ' + sum.present + '   Absent ' + sum.absent +
      (sum.autoAbsent ? (' (incl. ' + sum.autoAbsent + ' unmarked)') : '') +
      '   Leave ' + sum.leave + '   Half ' + sum.halfDay +
      '   Payable ' + num(sum.payableDays) + ' days (of ' + (sum.calendarDays || cal.totalCalendarDays) + ' calendar days)' +
      (cal.offsCounted ? ('   Offs taken ' + sum.offsTaken + ' of ' + sum.offsAllowed + '   Days not paid ' + num(sum.daysNotPaid)) : '') +
      (sum.weeklyOffDaysWorked ? ('   Off days worked ' + sum.weeklyOffDaysWorked) : '') +
      (sum.holidaysWorked ? ('   Holidays worked ' + sum.holidaysWorked) : '') +
      '   Worked ' + formatWorkMins(report.hours.totalWorkMins) +
      '   Overtime ' + formatWorkMins(report.hours.overtimeMins) +
      '   Late days ' + report.punctuality.lateDays +
      '   Cleanings ' + (report.cleaning.totalCount != null ? report.cleaning.totalCount : report.cleaning.total),
      L, y, { width: pageW }
    );

    try {
      drawReportSignatories(doc, signatories, { title: 'Authorized Signatories', reserveBottom: 18 });
    } catch (e) { /* signatories are optional */ }

    // Footer on the final page
    const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
    const origBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.fontSize(7).font('Helvetica').fillColor('#999999')
      .text('Generated on ' + now + '  |  ' + orgName, L, doc.page.height - 32, { width: pageW, align: 'center' });
    doc.page.margins.bottom = origBottom;

    doc.end();
  });
}

async function attendanceRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN', 'SUPERVISOR'));

  function auditFailure(request, action, entityType, details, entityId) {
    audit({
      ...auditCtx(request),
      action,
      entityType: entityType || null,
      entityId: entityId || null,
      newValue: details || null
    });
  }

  // ── Get attendance for a date/shift/location/work-shift ──
  // Workers come from DutyRoster (if rosterId or locationId provided)
  fastify.get('/attendance', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, shift, locationId, rosterId, workShiftId } = request.query;

    if (!date || !isValidDateStr(date)) {
      return reply.code(400).send({ error: 'Valid date parameter required (YYYY-MM-DD)' });
    }

    if (workShiftId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workShiftId)) {
      return reply.code(400).send({ error: 'Invalid workShiftId' });
    }

    const dateObj = new Date(date + 'T00:00:00Z');
    const where = { orgId, date: dateObj };
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;

    if (workShiftId) {
      const ws = await prisma.workShift.findFirst({
        where: { id: workShiftId, orgId, isActive: true },
        select: { id: true }
      });
      if (!ws) {
        return reply.code(404).send({ error: 'Work shift not found' });
      }

      // Backward compatibility: include legacy rows that may have null attendance.workShiftId
      // but whose worker currently belongs to the selected work shift.
      where.AND = where.AND || [];
      where.AND.push({
        OR: [
          { workShiftId },
          { workShiftId: null, worker: { workShiftId } }
        ]
      });
    }

    // Determine which workers to show
    let rosterWorkerIds = null;
    let rosterLocationId = null;

    if (rosterId) {
      const roster = await prisma.dutyRoster.findFirst({
        where: { id: rosterId, orgId },
        select: { id: true, locationId: true }
      });
      if (!roster) {
        return reply.code(404).send({ error: 'Roster not found' });
      }
      rosterLocationId = roster.locationId || null;
      // Get workers from specific roster
      const rosterWorkers = await prisma.dutyRosterWorker.findMany({
        where: { rosterId, roster: { orgId } },
        select: { workerId: true }
      });
      rosterWorkerIds = rosterWorkers.map(rw => rw.workerId);
    } else if (locationId) {
      rosterLocationId = locationId;
      // Get workers from duty roster(s) for this location/date.
      // If shift is omitted, include all shift buckets for the selected date.
      const rosterWhere = { orgId, date: dateObj, locationId };
      if (shift && VALID_SHIFTS.includes(shift)) rosterWhere.shift = shift;

      const rosters = await prisma.dutyRoster.findMany({
        where: rosterWhere,
        select: { id: true }
      });
      if (rosters.length > 0) {
        const rosterWorkers = await prisma.dutyRosterWorker.findMany({
          where: { rosterId: { in: rosters.map(r => r.id) } },
          select: { workerId: true }
        });
        rosterWorkerIds = rosterWorkers.map(rw => rw.workerId);
      } else {
        // Keep empty list so we can still surface direct location-tagged records
        // (for example supervisor self-check-ins) below.
        rosterWorkerIds = [];
      }
    }

    // If a specific roster was requested and it has no workers, return empty.
    // For location-level queries we still query attendance rows tagged with locationId
    // so admin/supervisor can see direct location-marked records.
    if (rosterId && rosterWorkerIds !== null && rosterWorkerIds.length === 0) {
      return {
        records: [],
        summary: { present: 0, absent: 0, leave: 0, halfDay: 0, unmarked: 0, total: 0 }
      };
    }

    // Filter attendance by roster workers if available
    if (rosterWorkerIds && rosterWorkerIds.length > 0) {
      // Roster-scoped fetch: constrain to roster worker IDs.
      // For location-scoped reads, keep rows tied to the selected location (or legacy null)
      // so records from another floor do not leak into this floor's view.
      if (rosterLocationId && !rosterId) {
        where.OR = [
          {
            AND: [
              { workerId: { in: rosterWorkerIds } },
              { OR: [{ locationId: rosterLocationId }, { locationId: null }] }
            ]
          },
          { locationId: rosterLocationId }
        ];
      } else {
        where.OR = [{ workerId: { in: rosterWorkerIds } }];
      }
      // Only add locationId fallback when fetching by location (not by specific roster).
      // When a rosterId is given we must not pull in the supervisor's own self-attendance
      // record (which carries the same locationId) — that would make the supervisor appear
      // as an unassigned worker in the list, duplicating their self-check-in card.
    } else if (rosterLocationId && !rosterId) {
      // Location filter with no roster workers for the selected date/shift scope.
      // Still include direct location-tagged attendance rows.
      where.locationId = rosterLocationId;
    }

    // Get existing attendance records (gracefully handle missing workShift migration)
    let records;
    try {
      records = await prisma.attendance.findMany({
        where,
        include: {
          worker: { select: { id: true, name: true, employeeId: true, type: true, isActive: true, workShiftId: true, dateOfJoin: true } },
          markedBy: { select: { id: true, name: true } },
          workShift: { select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true } }
        },
        orderBy: { worker: { name: 'asc' } }
      });
    } catch {
      records = await prisma.attendance.findMany({
        where,
        include: {
          worker: { select: { id: true, name: true, employeeId: true, type: true, isActive: true, dateOfJoin: true } },
          markedBy: { select: { id: true, name: true } }
        },
        orderBy: { worker: { name: 'asc' } }
      });
    }

    // Get all workers that should appear
    let allWorkers;
    if (rosterWorkerIds && rosterWorkerIds.length > 0) {
      allWorkers = await prisma.worker.findMany({
        where: { id: { in: rosterWorkerIds }, orgId, isActive: true, ...(workShiftId ? { workShiftId } : {}) },
        select: { id: true, name: true, employeeId: true, type: true, isActive: true, workShiftId: true, dateOfJoin: true },
        orderBy: { name: 'asc' }
      });
    } else if (!locationId && !rosterId) {
      // No filter — all active workers
      allWorkers = await prisma.worker.findMany({
        where: { orgId, isActive: true, ...(workShiftId ? { workShiftId } : {}) },
        select: { id: true, name: true, employeeId: true, type: true, isActive: true, workShiftId: true, dateOfJoin: true },
        orderBy: { name: 'asc' }
      });
    } else {
      allWorkers = [];
    }

    // Merge: workers with records + workers without records (unmarked)
    const result = [];
    const recordMap = {};
    const workerTimeAgg = {};
    const STATUS_PRIO = SHARED_STATUS_PRIO; // shared: services/attendance-calendar.js

    const toEpoch = (v) => {
      if (!v) return null;
      const ts = new Date(v).getTime();
      return Number.isFinite(ts) ? ts : null;
    };

    for (const r of records) {
      const existing = recordMap[r.workerId];
      if (!existing) {
        recordMap[r.workerId] = r;
      } else {
        const existingPrio = STATUS_PRIO[existing.status] || 0;
        const nextPrio = STATUS_PRIO[r.status] || 0;
        if (nextPrio > existingPrio) {
          recordMap[r.workerId] = r;
        } else if (nextPrio === existingPrio) {
          const existingTimeScore = (existing.firstIn ? 1 : 0) + (existing.lastOut ? 1 : 0);
          const nextTimeScore = (r.firstIn ? 1 : 0) + (r.lastOut ? 1 : 0);
          if (nextTimeScore > existingTimeScore) {
            recordMap[r.workerId] = r;
          } else if (nextTimeScore === existingTimeScore) {
            const existingTs = toEpoch(existing.updatedAt || existing.createdAt) || 0;
            const nextTs = toEpoch(r.updatedAt || r.createdAt) || 0;
            if (nextTs > existingTs) recordMap[r.workerId] = r;
          }
        }
      }

      const agg = workerTimeAgg[r.workerId] || {
        firstIn: null,
        lastOut: null,
        totalWorkMins: 0,
        overtimeMins: 0,
        shortfallMins: 0,
        hasTotalWorkMins: false,
        photoUrl: null,
        fraudFlags: []
      };

      // A worker can legitimately hold more than one attendance row for a date
      // (one per shift bucket) — e.g. a public QR self-mark lands in GENERAL while
      // the supervisor marks the roster's cleaning shift. The photo may therefore
      // live on a row that loses the "best status" dedup below, which previously
      // made a successfully-uploaded selfie look missing in the UI. Keep the first
      // photo we find for the worker so it can be used as a fallback.
      if (!agg.photoUrl && r.photoUrl) agg.photoUrl = r.photoUrl;
      if (Array.isArray(r.fraudFlags) && r.fraudFlags.length) {
        for (const flag of r.fraudFlags) {
          if (!agg.fraudFlags.includes(flag)) agg.fraudFlags.push(flag);
        }
      }

      const rFirstInTs = toEpoch(r.firstIn);
      const aggFirstInTs = toEpoch(agg.firstIn);
      if (rFirstInTs !== null && (aggFirstInTs === null || rFirstInTs < aggFirstInTs)) {
        agg.firstIn = r.firstIn;
      }

      const rLastOutTs = toEpoch(r.lastOut);
      const aggLastOutTs = toEpoch(agg.lastOut);
      if (rLastOutTs !== null && (aggLastOutTs === null || rLastOutTs > aggLastOutTs)) {
        agg.lastOut = r.lastOut;
      }

      if (r.totalWorkMins != null) {
        agg.totalWorkMins += r.totalWorkMins;
        agg.hasTotalWorkMins = true;
      }
      if (r.overtimeMins != null) agg.overtimeMins += r.overtimeMins;
      if (r.shortfallMins != null) agg.shortfallMins += r.shortfallMins;
      if (r.finishAssumed) agg.finishAssumed = true; // no clock-out recorded: counted to the shift's end

      workerTimeAgg[r.workerId] = agg;
    }

    for (const w of allWorkers) {
      if (recordMap[w.id]) {
        const r = recordMap[w.id];
        const agg = !shift ? workerTimeAgg[w.id] : null;
        const mediaAgg = workerTimeAgg[w.id] || null;
        result.push({
          attendanceId: r.id,
          worker: w,
          status: r.status,
          halfDayType: r.halfDayType || null,
          shift: r.shift,
          workShift: r.workShift || null,
          note: r.note,
          markedBy: r.markedBy,
          photoUrl: r.photoUrl || (mediaAgg && mediaAgg.photoUrl) || null,
          source: r.source || null,
          fraudFlags: (r.fraudFlags && r.fraudFlags.length) ? r.fraudFlags : ((mediaAgg && mediaAgg.fraudFlags) || []),
          firstIn: agg ? (agg.firstIn || null) : (r.firstIn || null),
          lastOut: agg ? (agg.lastOut || null) : (r.lastOut || null),
          totalWorkMins: agg ? (agg.hasTotalWorkMins ? agg.totalWorkMins : null) : (r.totalWorkMins ?? null),
          overtimeMins: agg ? agg.overtimeMins : (r.overtimeMins || 0),
          shortfallMins: agg ? agg.shortfallMins : (r.shortfallMins || 0),
          finishAssumed: agg ? !!agg.finishAssumed : !!r.finishAssumed,
          createdAt: r.createdAt
        });
      } else {
        result.push({
          attendanceId: null,
          worker: w,
          status: null,
          halfDayType: null,
          shift: shift || null,
          workShift: null,
          note: null,
          markedBy: null,
          photoUrl: null,
          source: null,
          fraudFlags: [],
          firstIn: null,
          lastOut: null,
          totalWorkMins: null,
          overtimeMins: 0,
          shortfallMins: 0,
          createdAt: null
        });
      }
    }

    // Also add records for workers not in the allWorkers list (edge case: unassigned but marked)
    for (const r of records) {
      if (!allWorkers.find(w => w.id === r.workerId)) {
        const agg = !shift ? workerTimeAgg[r.workerId] : null;
        const mediaAgg = workerTimeAgg[r.workerId] || null;
        result.push({
          attendanceId: r.id,
          worker: r.worker,
          status: r.status,
          halfDayType: r.halfDayType || null,
          shift: r.shift,
          workShift: r.workShift || null,
          note: r.note,
          markedBy: r.markedBy,
          photoUrl: r.photoUrl || (mediaAgg && mediaAgg.photoUrl) || null,
          source: r.source || null,
          fraudFlags: (r.fraudFlags && r.fraudFlags.length) ? r.fraudFlags : ((mediaAgg && mediaAgg.fraudFlags) || []),
          firstIn: agg ? (agg.firstIn || null) : (r.firstIn || null),
          lastOut: agg ? (agg.lastOut || null) : (r.lastOut || null),
          totalWorkMins: agg ? (agg.hasTotalWorkMins ? agg.totalWorkMins : null) : (r.totalWorkMins ?? null),
          overtimeMins: agg ? agg.overtimeMins : (r.overtimeMins || 0),
          shortfallMins: agg ? agg.shortfallMins : (r.shortfallMins || 0),
          finishAssumed: agg ? !!agg.finishAssumed : !!r.finishAssumed,
          createdAt: r.createdAt
        });
      }
    }

    // A mark set by the admin is the admin's to change (the Save keeps it): the supervisor's page says so at the first tap.
    if (request.user.role === 'SUPERVISOR') {
      const byAdmin = new Set((await prisma.attendance.findMany({
        where: { orgId, id: { in: result.filter(r => r.attendanceId && r.source === 'admin').map(r => r.attendanceId) }, markedBy: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } } }, select: { id: true }
      })).map(a => a.id));
      for (const r of result) if (byAdmin.has(r.attendanceId)) r.adminLocked = true;
    }

    // Start or finish times somebody corrected: who, when, why and what they were before.
    const corrected = await correctionsOf(orgId, result.map(r => r.attendanceId).filter(Boolean));
    for (const r of result) if (corrected[r.attendanceId]) r.timesCorrected = corrected[r.attendanceId];

    // ── Effective status overlay (display only) ──
    // Once a business day has ended, an unmarked worker is effectively ABSENT.
    // This is exposed as SEPARATE fields — `status` is deliberately left null.
    // The supervisor marking screen pre-selects its radio buttons from `status`
    // and submits whatever is checked, so writing ABSENT into `status` here
    // would cause a supervisor's next save to persist ABSENT for everyone.
    // Read-only consumers (the admin daily grid) use `effectiveStatus` instead.
    const todayISTStr = getISTDateStr();
    let autoAbsentCount = 0, offCount = 0, offMarkedAbsent = 0;
    if (date < todayISTStr) {
      const dayCal = await calculateCalendar(orgId, date, date);
      for (const r of result) {
        const eff = deriveEffectiveStatus({
          status: r.status,
          dateKey: date,
          businessDateSet: dayCal.forWorker(r.worker.id).businessSet, // the person's own weekly off
          dateOfJoin: r.worker && r.worker.dateOfJoin,
          todayStr: todayISTStr
        });
        r.effectiveStatus = eff.status;
        r.isAutoAbsent = eff.isAutoAbsent;
        if (eff.isAutoAbsent) autoAbsentCount++;
      }
      // Flexible offs (owner 2026-12-30): a day not worked reads "Off" while the person still
      // has offs left that month, as the monthly report counts it; only later ones are Absent.
      if (result.some(r => offsByDay(dayCal.forWorker(r.worker.id)))) {
        const whole = await flexOffDaysByWorker(orgId, date, date, result.map(r => ({ workerId: r.worker.id, dateOfJoin: r.worker.dateOfJoin })), todayISTStr);
        for (const r of result) {
          const offs = whole.offs.get(r.worker.id);
          if (!offs || !offs.has(date)) continue;
          if (r.isAutoAbsent) autoAbsentCount--;
          if (r.status === 'ABSENT') offMarkedAbsent++;
          offCount++;
          r.isOff = true;
          if (offs.get(date) === 'swap') r.offSwapped = true; // fixed off days: taken in place of an off day worked
          else {
            r.offNumber = offs.get(date);
            r.offsAllowed = summarisePeriod(whole.calendar.forWorker(r.worker.id), whole.marks.get(r.worker.id), r.worker.dateOfJoin, todayISTStr, null).offsAllowed;
          }
          r.isAutoAbsent = false;
          r.effectiveStatus = r.status;
        }
      }
    } else {
      for (const r of result) {
        r.effectiveStatus = r.status;
        r.isAutoAbsent = false;
      }
    }

    // Weekly offs on the list (owner 2026-12-30): who is off today (a fixed off day, or an off
    // noted in advance) and, for offs on any day, how many the person has left this month.
    // Nothing is added in a hospital that counts as before.
    const offInfo = await offInfoForDay(orgId, date, result.filter(r => r.worker).map(r => ({ workerId: r.worker.id, dateOfJoin: r.worker.dateOfJoin })), todayISTStr);
    for (const r of result) { if (r.worker && offInfo.has(r.worker.id)) Object.assign(r, offInfo.get(r.worker.id)); }

    // Summary stats. Existing fields keep their exact meaning (the supervisor
    // screen reads `unmarked` as its work queue); effective* are additive.
    let present = 0, absent = 0, leave = 0, halfDay = 0, unmarked = 0;
    for (const r of result) {
      if (!r.status) unmarked++;
      else if (r.status === 'PRESENT') present++;
      else if (r.status === 'ABSENT') absent++;
      else if (r.status === 'LEAVE') leave++;
      else if (r.status === 'HALF_DAY') halfDay++;
    }

    // A holiday on the list's day (owner 2026-12-30): on a full holiday the supervisor's page
    // starts with nobody ticked, so one quick Save cannot mark the whole team as working. Not in a
    // hospital counting "as before": it starts with everyone Present on every day, as always.
    const countsAsBefore = ((await hospitalOffRuleByMonth(orgId))(date.slice(0, 7))).mode === 'CLASSIC';
    const dayHoliday = countsAsBefore ? null : await prisma.holiday.findFirst({
      where: { orgId, date: new Date(date + 'T00:00:00Z'), type: { in: ['full', 'half'] } }, select: { name: true, type: true }
    });

    return {
      records: result,
      ...(dayHoliday ? { holiday: dayHoliday } : {}),
      summary: {
        present, absent, leave, halfDay, unmarked, total: result.length,
        autoAbsent: autoAbsentCount,
        effectiveAbsent: absent + autoAbsentCount - offMarkedAbsent,
        effectiveUnmarked: unmarked - autoAbsentCount,
        off: offCount // flexible offs: days not worked that count as the person's offs
      }
    };
  });

  // ── Bulk mark attendance (create or update) ──
  fastify.post('/attendance/bulk', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      rosterId: z.string().uuid().optional(),
      locationId: z.string().uuid().optional(),
      records: z.array(z.object({
        workerId: z.string().uuid(),
        shift: z.enum(VALID_SHIFTS).optional(),
        status: z.enum(VALID_STATUSES),
        workShiftId: z.string().uuid().optional().nullable(),
        note: z.string().max(500).optional().nullable(),
        halfDayType: z.enum(['FIRST_HALF', 'SECOND_HALF']).optional().nullable(),
        // What the page last showed for this worker (null = no mark). A mark changed by someone
        // else since then is kept, not overwritten. Pages from before this field do not send it.
        was: z.enum(VALID_STATUSES).nullable().optional(),
        // When the worker really started, as the supervisor states it (she may arrive after
        // them): becomes the clock-in for a worker marked Present. Left out: the moment of saving.
        startTime: z.string().datetime().optional()
      })).min(1).max(200),
      reason: z.string().max(500).optional() // why saved marks are being changed (a supervisor's correction)
    });

    let data;
    try {
      data = schema.parse(request.body);
    } catch (err) {
      auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', {
        reason: 'schema_validation_failed',
        issues: err && err.issues ? err.issues.map(i => ({ path: i.path, message: i.message })) : undefined
      });
      throw err;
    }

    // Enforce halfDayType presence whenever status=HALF_DAY. The DB schema makes
    // it optional, but functionally a half-day mark without a first/second-half
    // selection is meaningless (payroll, reports, and the supervisor UI all
    // expect it). Catching this here gives a clear 400 instead of silently
    // storing NULL that later surfaces as "HALF DAY (?)" in the admin grid.
    {
      const offender = data.records.find(r => r.status === 'HALF_DAY' && !r.halfDayType);
      if (offender) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', {
          reason: 'half_day_missing_half_day_type',
          date: data.date,
          shift: data.shift,
          workerId: offender.workerId
        });
        return reply.code(400).send({ error: 'halfDayType (FIRST_HALF or SECOND_HALF) is required when status is HALF_DAY' });
      }
    }

    if (!isValidDateStr(data.date)) {
      auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', { reason: 'invalid_date', date: data.date, shift: data.shift });
      return reply.code(400).send({ error: 'Invalid date' });
    }

    // Only allow today or yesterday (admins can override)
    const dateObj = new Date(data.date + 'T00:00:00Z');
    const today = new Date(getISTDateStr() + 'T00:00:00Z'); // today in India (UTC midnight is still yesterday until 05:30 IST)
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (request.user.role !== 'ADMIN') {
      if (dateObj < yesterday) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', { reason: 'date_before_allowed_window', date: data.date, shift: data.shift });
        return reply.code(400).send({ error: 'Supervisors can only mark attendance for today or yesterday' });
      }
      if (dateObj > today) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', { reason: 'future_date_not_allowed', date: data.date, shift: data.shift });
        return reply.code(400).send({ error: 'Cannot mark attendance for future dates' });
      }
    }

    // Validate all workers belong to org and are active
    const workerIds = data.records.map(r => r.workerId);
    const workers = await prisma.worker.findMany({
      where: { id: { in: workerIds }, orgId, isActive: true },
      select: { id: true, workShiftId: true }
    });
    if (workers.length !== new Set(workerIds).size) {
      auditFailure(request, 'attendance_mark_failed_workers', 'Attendance', {
        reason: 'worker_not_found_or_inactive',
        date: data.date,
        shift: data.shift,
        requestedWorkerIds: workerIds
      });
      return reply.code(400).send({ error: 'One or more workers not found or inactive' });
    }
    const workerShiftMap = {};
    for (const w of workers) workerShiftMap[w.id] = w.workShiftId || null;
    const orgDefaultWorkShiftId = await resolveOrgDefaultWorkShiftId(orgId);

    // If any record provides an explicit workShiftId, verify each one belongs to this org
    // before we let it land on the Attendance row (defence against cross-tenant FK abuse).
    const explicitWorkShiftIds = Array.from(new Set(
      data.records
        .map(r => r.workShiftId)
        .filter(v => typeof v === 'string' && v.length > 0)
    ));
    if (explicitWorkShiftIds.length > 0) {
      const orgShifts = await prisma.workShift.findMany({
        where: { id: { in: explicitWorkShiftIds }, orgId },
        select: { id: true }
      });
      if (orgShifts.length !== explicitWorkShiftIds.length) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', {
          reason: 'work_shift_not_found_or_cross_org',
          date: data.date,
          shift: data.shift,
          requestedWorkShiftIds: explicitWorkShiftIds
        });
        return reply.code(400).send({ error: 'One or more work shifts are invalid' });
      }
    }

    let rosterLocationId = null;
    if (data.rosterId) {
      const roster = await prisma.dutyRoster.findFirst({
        where: { id: data.rosterId, orgId },
        select: { id: true, locationId: true, supervisorId: true }
      });
      if (!roster) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', {
          reason: 'roster_not_found',
          rosterId: data.rosterId,
          date: data.date,
          shift: data.shift
        });
        return reply.code(404).send({ error: 'Roster not found' });
      }
      if (request.user.role === 'SUPERVISOR' && roster.supervisorId !== request.user.id) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', {
          reason: 'roster_not_owned_by_supervisor',
          rosterId: data.rosterId,
          date: data.date,
          shift: data.shift
        });
        return reply.code(403).send({ error: 'Not your roster' });
      }
      rosterLocationId = roster.locationId || null;
    }

    // Allow locationId without a roster (e.g. supervisor self-checkin from QR scan).
    // Validate that the location exists in the org so we can safely tag the attendance row.
    if (!data.rosterId && data.locationId) {
      const loc = await prisma.location.findFirst({
        where: { id: data.locationId, orgId },
        select: { id: true }
      });
      if (!loc) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', {
          reason: 'location_not_found',
          locationId: data.locationId,
          date: data.date,
          shift: data.shift
        });
        return reply.code(404).send({ error: 'Location not found' });
      }
      rosterLocationId = data.locationId;
    }

    // ── Self-attendance bucket consolidation ──
    // When a supervisor marks themselves (single record where workerId matches
    // their linked Worker), redirect the upsert into any existing attendance
    // row for that worker+date — regardless of which shift bucket it lives in.
    // This prevents the duplicate-row data corruption where the supervisor
    // self-marks PRESENT in GENERAL while an admin-marked HALF_DAY/LEAVE row
    // already exists in MORNING (or any other bucket). Without this, both
    // rows survive and downstream dedupers ("best status wins") can hide the
    // admin's override behind a fresh PRESENT.
    // Scope: SUPERVISOR role only, single record, the record's workerId must
    // resolve to the supervisor's own linked worker. Admin bulk marking is
    // untouched — admins may legitimately use different shift buckets.
    if (request.user.role === 'SUPERVISOR' && data.records.length === 1) {
      const selfRec = data.records[0];
      const selfWorker = await prisma.worker.findFirst({
        where: { linkedUserId: request.user.id, orgId, isActive: true },
        select: { id: true }
      });
      if (selfWorker && selfWorker.id === selfRec.workerId) {
        const existingSelf = await prisma.attendance.findFirst({
          where: { orgId, workerId: selfWorker.id, date: dateObj },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
          select: { id: true, shift: true }
        });
        const incomingShift = selfRec.shift || data.shift;
        if (existingSelf && existingSelf.shift !== incomingShift) {
          // Redirect the record into the existing bucket so the upsert hits the
          // same composite key (workerId, date, shift) and updates in place.
          selfRec.shift = existingSelf.shift;
        }
      }
    }

    // Upsert all records in a transaction for atomicity
    const source = request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin';
    // A mark sent again exactly as it is saved is left alone: who recorded it, its source and
    // its time of change stay (owner 2026-12-30, bug A9). The page sends only new or changed
    // marks; an older page kept on a phone still sends every worker on the list.
    const savedRows = await prisma.attendance.findMany({
      where: { orgId, date: dateObj, workerId: { in: data.records.map(r => r.workerId) } },
      select: {
        id: true, workerId: true, shift: true, status: true, workShiftId: true, halfDayType: true, note: true,
        source: true, updatedAt: true, lastOut: true, markedById: true, markedBy: { select: { name: true, role: true } }
      }
    });
    const savedByKey = new Map(savedRows.map(r => [r.workerId + '|' + r.shift, r]));
    // One day, one row: a mark saved under another round's name (an admin edit asks for one) is the
    // person's mark of the day. The supervisor's list writes to it, not a second row beside it.
    if (request.user.role === 'SUPERVISOR') {
      for (const rec of data.records) {
        const bucket = rec.shift || data.shift;
        const own = savedRows.filter(r => r.workerId === rec.workerId);
        if (own.length === 1 && own[0].shift !== bucket) rec.shift = own[0].shift;
      }
    }
    const leftAlone = new Set(); // "workerId|bucket" of marks sent again unchanged
    // Marks this save must not overwrite (owner 2026-12-30): one set by the admin is locked for
    // supervisors, and one changed by someone else since the page was loaded is the newer one
    // (an old page still shows the worker unsaved, with the default Present). They are kept
    // and named in the answer, so the page can tell the supervisor.
    const isSupervisor = request.user.role === 'SUPERVISOR';
    const kept = new Map(); // "workerId|bucket" -> { saved, locked }
    const corrected = []; // saved marks whose status this save changes: the history keeps the old value
    // What a record writes: its bucket and the row's fields.
    const markOf = (rec) => {
      const recShift = rec.shift || data.shift;
      // Explicit per-record workShiftId wins (e.g. supervisor selects a work shift on QR scan);
      // otherwise fall back to the worker's default workShiftId, then org default.
      const recWorkShiftId = (rec.workShiftId !== undefined && rec.workShiftId !== null)
        ? rec.workShiftId
        : (workerShiftMap[rec.workerId] || orgDefaultWorkShiftId || null);
      const fields = {
        status: rec.status,
        workShiftId: recWorkShiftId,
        halfDayType: rec.status === 'HALF_DAY' ? (rec.halfDayType || null) : null,
        note: rec.note?.trim() || null,
        markedById: request.user.id,
        source
      };
      if (rosterLocationId) fields.locationId = rosterLocationId;
      const key = rec.workerId + '|' + recShift;
      const saved = savedByKey.get(key);
      const locked = !!saved && isSupervisor && saved.source === 'admin' && ['ADMIN', 'SUPER_ADMIN'].includes(saved.markedBy?.role);
      // Changed by someone else since her page was loaded. Her own mark is never "someone else's":
      // when the answer of her first Save was lost, her page still shows the person unsaved.
      const byOther = !!saved && rec.was !== undefined && rec.was !== saved.status && saved.markedById !== request.user.id;
      // Two people saying the same (Present and Present) is no conflict: the saved mark stays, a photo is still
      // added. When her page did show the mark, a change of the half, leave type or work shift is a real change.
      const same = !!saved && saved.status === fields.status && (byOther || (locked && rec.was !== saved.status)
        || (saved.workShiftId === fields.workShiftId && saved.halfDayType === fields.halfDayType && saved.note === fields.note));
      return { recShift, fields, key, saved, same, locked, byOther };
    };
    for (const rec of data.records) {
      const { key, saved, same, locked, byOther } = markOf(rec);
      if (!saved || same) continue; // a new mark, or the same mark again (left alone below)
      if (locked || byOther) kept.set(key, { saved, locked });
      else if (saved.status !== rec.status) corrected.push({ rec, saved });
    }
    const correctionReason = data.reason?.trim() || null;
    if (isSupervisor && !correctionReason && corrected.some(c => c.rec.was)) { // a mark her page showed as saved
      auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', { reason: 'correction_without_reason', date: data.date, shift: data.shift });
      return reply.code(400).send({ error: 'A reason is needed to change a saved mark' });
    }

    // Clock-in with the mark (owner 2026-12-30; W7). Where the hospital keeps clock times, a
    // worker newly marked Present is clocked in by the same Save: at the start time the
    // supervisor states, else at this moment. Before, only a photo upload did it, so a worker
    // saved with a reason had no clock-in. Who entered a stated time and when stays on the
    // punch (markedById, createdAt next to punchTime). Nobody approves it.
    const now = new Date();
    const dayStart = new Date(dateObj.getTime() - IST_OFFSET_MS); // midnight in India
    for (const rec of data.records) {
      if (!rec.startTime) continue;
      const t = new Date(rec.startTime);
      if (t < dayStart || t >= new Date(dayStart.getTime() + 36 * 3600000) || t > new Date(now.getTime() + 60000)) {
        auditFailure(request, 'attendance_mark_failed_validation', 'Attendance', { reason: 'start_time_out_of_range', date: data.date, shift: data.shift, workerId: rec.workerId });
        return reply.code(400).send({ error: 'The start time must be on the attendance day and not in the future' });
      }
    }
    const clockIns = [];
    const clockedInAt = new Map(); // "workerId|bucket" -> a clock-in made before this Save
    const timesKept = ['semi', 'advanced'].includes((await prisma.organization.findUnique({ where: { id: orgId }, select: { attendanceMode: true } }))?.attendanceMode)
      && await keepsClockTimes(orgId);
    if (timesKept) {
      const present = data.records.filter(rec => rec.status === 'PRESENT' && !kept.has(markOf(rec).key) && !markOf(rec).same);
      const punches = present.length ? await prisma.timePunch.findMany({
        where: { orgId, date: dateObj, workerId: { in: present.map(r => r.workerId) }, isAutoBreak: false },
        select: { workerId: true, shift: true, punchType: true, punchTime: true }, orderBy: { punchTime: 'asc' }
      }) : [];
      const punched = new Set(punches.map(p => p.workerId + '|' + p.shift));
      for (const p of punches) if (p.punchType === 'IN' && !clockedInAt.has(p.workerId + '|' + p.shift)) clockedInAt.set(p.workerId + '|' + p.shift, p.punchTime);
      for (const rec of present) {
        const { recShift, fields, key } = markOf(rec);
        if (punched.has(key)) continue; // already has clock times that day
        // No stated time: "now" is right only for a supervisor (she is with the worker) marking today.
        if (!rec.startTime && (!isSupervisor || data.date !== getISTDateStr())) continue;
        clockIns.push({
          orgId, workerId: rec.workerId, punchTime: rec.startTime ? new Date(rec.startTime) : now, punchType: 'IN',
          date: dateObj, shift: recShift, source, markedById: request.user.id, locationId: rosterLocationId,
          workShiftId: fields.workShiftId, note: rec.startTime ? 'Start time entered with attendance' : 'Clocked in with attendance'
        });
      }
    }
    // A mark corrected from Present to Absent or Leave (review finding, 30 Dec): the clock-in
    // that a Save or a photo made for it is not work. When it is the day's only clock time it
    // goes with the correction (the history row says so); real clock times are never touched.
    const AUTO_CLOCK_IN = ['Clocked in with attendance', 'Start time entered with attendance', 'Auto punch-in from attendance photo'];
    // Only where clock times are kept: elsewhere no clock-in is shown, and old ones stay as they are.
    const undone = !timesKept ? [] : corrected.filter(c => c.saved.status === 'PRESENT' && (c.rec.status === 'ABSENT' || c.rec.status === 'LEAVE'));
    const loneClockIns = new Map(); // "workerId|bucket" -> punch id
    if (undone.length) {
      const punches = await prisma.timePunch.findMany({
        where: { orgId, date: dateObj, workerId: { in: undone.map(c => c.rec.workerId) }, isAutoBreak: false },
        select: { id: true, workerId: true, shift: true, punchType: true, note: true }
      });
      for (const c of undone) {
        const key = markOf(c.rec).key;
        const own = punches.filter(p => p.workerId + '|' + p.shift === key);
        if (own.length === 1 && own[0].punchType === 'IN' && AUTO_CLOCK_IN.includes(own[0].note)) { loneClockIns.set(key, own[0].id); c.clockInRemoved = true; }
      }
    }
    const before = [
      ...(clockIns.length ? [prisma.timePunch.createMany({ data: clockIns })] : []),
      ...(loneClockIns.size ? [prisma.timePunch.deleteMany({ where: { orgId, id: { in: [...loneClockIns.values()] } } })] : [])
    ];
    let results;
    try {
      results = (await prisma.$transaction([
        ...before,
        ...data.records.map(rec => {
          const { recShift, fields, key, saved, same } = markOf(rec);
          if (kept.has(key)) return prisma.attendance.findUniqueOrThrow({ where: { id: saved.id } });
          if (same) {
            leftAlone.add(key);
            return prisma.attendance.findUniqueOrThrow({ where: { id: saved.id } });
          }
          // A clock-in shows on the day's attendance at once ("at work since").
          const clockIn = clockIns.find(c => c.workerId === rec.workerId && c.shift === recShift);
          if (clockIn) fields.firstIn = clockIn.punchTime;
          else if (clockedInAt.has(key) && !saved?.firstIn) fields.firstIn = clockedInAt.get(key);
          if (loneClockIns.has(key)) fields.firstIn = null;
          return prisma.attendance.upsert({
            where: { workerId_date_shift: { workerId: rec.workerId, date: dateObj, shift: recShift } },
            create: { orgId, workerId: rec.workerId, date: dateObj, shift: recShift, ...fields },
            update: fields
          });
        })
      ])).slice(before.length);
    } catch (err) {
      auditFailure(request, 'attendance_mark_failed_system', 'Attendance', {
        reason: 'transaction_failed',
        date: data.date,
        shift: data.shift,
        recordCount: data.records.length,
        message: err && err.message ? err.message : 'Unknown error'
      });
      throw err;
    }

    // Earlier days these workers left without a clock-out are closed as "finish assumed" (W6):
    // they have started a new day. The Save itself is not failed by it.
    if (clockIns.length) {
      try {
        await closeOpenDays(orgId, clockIns.map(c => c.workerId), data.date, request.user.id);
      } catch (err) {
        request.log.error({ err, date: data.date }, 'attendance save: closing earlier days without a clock-out failed');
      }
    }

    // Another work shift for a day already clocked out: late, early leaving and overtime are
    // figured again by it. The mark and the clock times stay.
    for (const rec of data.records) {
      const { key, saved, fields, recShift, same } = markOf(rec);
      if (!saved || !saved.lastOut || same || kept.has(key) || !fields.workShiftId || saved.workShiftId === fields.workShiftId) continue;
      try {
        await recalculateAndPersist(orgId, rec.workerId, data.date, recShift, request.user.id, fields.workShiftId);
      } catch (err) {
        request.log.error({ err, workerId: rec.workerId, date: data.date }, 'attendance save: hours were not figured again for the changed work shift');
      }
    }

    // The history lists the marks this save wrote, not the ones it left alone.
    const written = data.records.filter(r => !leftAlone.has(r.workerId + '|' + (r.shift || data.shift)) && !kept.has(r.workerId + '|' + (r.shift || data.shift)));
    if (written.length) prisma.auditLog.create({
      data: {
        orgId,
        actorType: request.user.role === 'ADMIN' ? 'admin' : 'supervisor',
        actorId: request.user.id,
        action: 'attendance_marked',
        entityType: 'Attendance',
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        ...(corrected.length ? { oldValue: { records: corrected.map(c => ({ workerId: c.rec.workerId, status: c.saved.status, halfDayType: c.saved.halfDayType, note: c.saved.note, markedBy: c.saved.markedBy?.name || null, ...(c.clockInRemoved ? { clockInRemoved: true } : {}) })) } } : {}),
        newValue: {
          date: data.date,
          shift: data.shift,
          count: written.length,
          ...(correctionReason ? { reason: correctionReason } : {}),
          records: written.map(r => ({ workerId: r.workerId, shift: r.shift || data.shift, workShiftId: (r.workShiftId !== undefined && r.workShiftId !== null) ? r.workShiftId : (workerShiftMap[r.workerId] || orgDefaultWorkShiftId || null), status: r.status, halfDayType: r.halfDayType || null, note: r.note || null }))
        }
      }
    }).catch(() => {});

    const attendanceIdsByWorker = {};
    for (let i = 0; i < data.records.length; i++) {
      const rec = data.records[i];
      const out = results[i];
      if (rec && rec.workerId && out && out.id && !kept.has(rec.workerId + '|' + (rec.shift || data.shift))) {
        attendanceIdsByWorker[rec.workerId] = out.id;
      }
    }

    return {
      success: true, count: results.length, attendanceIdsByWorker,
      kept: [...kept.values()].map(k => ({
        workerId: k.saved.workerId, status: k.saved.status, halfDayType: k.saved.halfDayType,
        by: k.saved.markedBy?.name || null, at: k.saved.updatedAt, locked: k.locked
      }))
    };
  });

  // ── Update single attendance record ──
  fastify.patch('/attendance/:id', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    const schema = z.object({
      status: z.enum(VALID_STATUSES).optional(),
      halfDayType: z.enum(['FIRST_HALF', 'SECOND_HALF']).optional().nullable(),
      note: z.string().max(500).optional().nullable(),
      editReason: z.string().max(500).optional().nullable()
    });

    const data = schema.parse(request.body);
    const editReason = data.editReason?.trim() || null;

    const record = await prisma.attendance.findFirst({ where: { id, orgId } });
    if (!record) return reply.code(404).send({ error: 'Attendance record not found' });

    // Supervisors correct a mark made by a supervisor (their own or another's), for today or
    // yesterday, as on the Save; a mark set by the admin is locked for them (owner 2026-12-30).
    if (request.user.role === 'SUPERVISOR') {
      const marker = await prisma.user.findUnique({ where: { id: record.markedById }, select: { role: true } });
      if (record.source === 'admin' && ['ADMIN', 'SUPER_ADMIN'].includes(marker?.role)) {
        return reply.code(403).send({ error: 'This mark was set by the admin. Ask the admin to change it.' });
      }
      const yesterday = new Date(getISTDateStr() + 'T00:00:00Z');
      yesterday.setDate(yesterday.getDate() - 1);
      if (record.date < yesterday) {
        return reply.code(400).send({ error: 'Supervisors can only change attendance for today or yesterday' });
      }
    }

    // Resolve the effective status (incoming or unchanged) so we can keep
    // halfDayType consistent with it. Without this, toggling HALF_DAY → PRESENT
    // would leave a stale FIRST_HALF/SECOND_HALF value behind, which the admin
    // grid then surfaces as ghost data ("HALF DAY (1st)" on a PRESENT row).
    const effectiveStatus = data.status || record.status;
    if (effectiveStatus === 'HALF_DAY' && data.halfDayType === undefined && !record.halfDayType) {
      return reply.code(400).send({ error: 'halfDayType (FIRST_HALF or SECOND_HALF) is required when status is HALF_DAY' });
    }

    const editorSource = request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin';
    const updateData = {};
    if (data.status) updateData.status = data.status;
    if (data.note !== undefined) updateData.note = data.note?.trim() || null;
    if (effectiveStatus !== 'HALF_DAY') {
      // Clear stale half-day metadata whenever the row is no longer a half-day.
      updateData.halfDayType = null;
    } else if (data.halfDayType !== undefined) {
      updateData.halfDayType = data.halfDayType || null;
    }
    updateData.markedById = request.user.id;
    // PATCH reflects an intentional manual change, so store an explicit manual source.
    updateData.source = editorSource;

    const updated = await prisma.attendance.update({
      where: { id },
      data: updateData,
      include: {
        worker: { select: { id: true, name: true, employeeId: true, type: true } },
        markedBy: { select: { id: true, name: true } }
      }
    });

    const isAdminEditor = request.user.role === 'ADMIN' || request.user.role === 'SUPER_ADMIN';
    audit({
      ...auditCtx(request),
      action: isAdminEditor ? 'attendance_admin_edited' : 'attendance_updated',
      entityType: 'Attendance',
      entityId: id,
      oldValue: {
        status: record.status,
        halfDayType: record.halfDayType,
        note: record.note,
        source: record.source,
        markedById: record.markedById
      },
      newValue: {
        status: updated.status,
        halfDayType: updated.halfDayType,
        note: updated.note,
        source: updated.source,
        workerName: updated.worker?.name,
        editorId: request.user.id,
        editorName: request.user.name || null,
        editedAt: new Date().toISOString(),
        editReason
      }
    });

    return updated;
  });

  // ── Admin full attendance edit (supports unmarked + shift/work-shift + timing edits) ──
  fastify.post('/attendance/admin-edit-full', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      attendanceId: z.string().uuid().optional().nullable(),
      workerId: z.string().uuid(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      currentShift: z.enum(VALID_SHIFTS).optional().nullable(),
      targetShift: z.enum(VALID_SHIFTS),
      status: z.enum(VALID_STATUSES),
      halfDayType: z.enum(['FIRST_HALF', 'SECOND_HALF']).optional().nullable(),
      workShiftId: z.string().uuid().optional().nullable(),
      checkInTime: z.string().regex(TIME_STR_RE).optional().nullable(),
      checkOutTime: z.string().regex(TIME_STR_RE).optional().nullable(),
      teaBreakStart: z.string().regex(TIME_STR_RE).optional().nullable(),
      teaBreakEnd: z.string().regex(TIME_STR_RE).optional().nullable(),
      lunchBreakStart: z.string().regex(TIME_STR_RE).optional().nullable(),
      lunchBreakEnd: z.string().regex(TIME_STR_RE).optional().nullable(),
      editReason: z.string().min(3).max(500)
    });

    const data = schema.parse(request.body);
    const editReason = data.editReason.trim();

    if (!isValidDateStr(data.date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    if (data.status === 'HALF_DAY' && !data.halfDayType) {
      return reply.code(400).send({ error: 'halfDayType (FIRST_HALF or SECOND_HALF) is required when status is HALF_DAY' });
    }

    const normalizedTimes = {
      checkInTime: normalizeTimeInput(data.checkInTime),
      checkOutTime: normalizeTimeInput(data.checkOutTime),
      teaBreakStart: normalizeTimeInput(data.teaBreakStart),
      teaBreakEnd: normalizeTimeInput(data.teaBreakEnd),
      lunchBreakStart: normalizeTimeInput(data.lunchBreakStart),
      lunchBreakEnd: normalizeTimeInput(data.lunchBreakEnd)
    };
    const hasTimingEdit = Object.values(normalizedTimes).some(Boolean);

    if ((normalizedTimes.teaBreakStart && !normalizedTimes.teaBreakEnd) || (!normalizedTimes.teaBreakStart && normalizedTimes.teaBreakEnd)) {
      return reply.code(400).send({ error: 'Tea break requires both start and end times' });
    }
    if ((normalizedTimes.lunchBreakStart && !normalizedTimes.lunchBreakEnd) || (!normalizedTimes.lunchBreakStart && normalizedTimes.lunchBreakEnd)) {
      return reply.code(400).send({ error: 'Lunch break requires both start and end times' });
    }
    if ((normalizedTimes.checkInTime && !normalizedTimes.checkOutTime) || (!normalizedTimes.checkInTime && normalizedTimes.checkOutTime)) {
      return reply.code(400).send({ error: 'Check-in and check-out must be provided together' });
    }
    if (hasTimingEdit && (!normalizedTimes.checkInTime || !normalizedTimes.checkOutTime)) {
      return reply.code(400).send({ error: 'Timing edits require both check-in and check-out times' });
    }

    const dateObj = new Date(data.date + 'T00:00:00Z');

    const worker = await prisma.worker.findFirst({
      where: { id: data.workerId, orgId, isActive: true },
      select: { id: true, name: true, workShiftId: true }
    });
    if (!worker) {
      return reply.code(404).send({ error: 'Worker not found or inactive' });
    }

    if (data.workShiftId) {
      const ws = await prisma.workShift.findFirst({
        where: { id: data.workShiftId, orgId, isActive: true },
        select: { id: true }
      });
      if (!ws) {
        return reply.code(404).send({ error: 'Work shift not found' });
      }
    }

    const attendanceSelect = {
      id: true,
      workerId: true,
      date: true,
      shift: true,
      status: true,
      halfDayType: true,
      note: true,
      source: true,
      workShiftId: true,
      locationId: true,
      markedById: true
    };

    let existingAttendance = null;
    if (data.attendanceId) {
      existingAttendance = await prisma.attendance.findFirst({
        where: { id: data.attendanceId, orgId },
        select: attendanceSelect
      });
      if (!existingAttendance) {
        return reply.code(404).send({ error: 'Attendance record not found' });
      }
    }
    if (!existingAttendance && data.currentShift) {
      existingAttendance = await prisma.attendance.findFirst({
        where: {
          orgId,
          workerId: data.workerId,
          date: dateObj,
          shift: data.currentShift
        },
        select: attendanceSelect
      });
    }
    if (!existingAttendance) {
      existingAttendance = await prisma.attendance.findFirst({
        where: {
          orgId,
          workerId: data.workerId,
          date: dateObj,
          shift: data.targetShift
        },
        select: attendanceSelect
      });
    }

    if (existingAttendance && existingAttendance.workerId !== data.workerId) {
      return reply.code(400).send({ error: 'Worker mismatch for attendance record' });
    }

    if (existingAttendance && existingAttendance.shift !== data.targetShift) {
      const conflict = await prisma.attendance.findFirst({
        where: {
          orgId,
          workerId: data.workerId,
          date: dateObj,
          shift: data.targetShift,
          id: { not: existingAttendance.id }
        },
        select: { id: true }
      });
      if (conflict) {
        return reply.code(409).send({ error: 'Target shift already has attendance for this worker' });
      }
    }

    const orgDefaultWorkShiftId = await resolveOrgDefaultWorkShiftId(orgId);
    const sourceShift = existingAttendance ? existingAttendance.shift : data.targetShift;
    const effectiveWorkShiftId = data.workShiftId !== undefined
      ? (data.workShiftId || null)
      : ((existingAttendance?.workShiftId || worker.workShiftId || orgDefaultWorkShiftId) || null);

    const auditShifts = Array.from(new Set([sourceShift, data.targetShift].filter(Boolean)));
    const oldPunches = await prisma.timePunch.findMany({
      where: {
        orgId,
        workerId: data.workerId,
        date: dateObj,
        shift: { in: auditShifts },
        isAutoBreak: false
      },
      orderBy: { punchTime: 'asc' },
      select: {
        id: true,
        shift: true,
        punchType: true,
        punchTime: true,
        note: true,
        workShiftId: true
      }
    });

    let synthesizedPunches = [];
    if (hasTimingEdit) {
      let checkInAt = parseISTTimeToUtc(data.date, normalizedTimes.checkInTime, null);
      if (!checkInAt) {
        return reply.code(400).send({ error: 'Invalid check-in time' });
      }
      // Overnight shift (22:00-06:00): a check-in whose time tomorrow is still before the shift ends goes on the
      // next day when that is nearer this row's earliest stored punch (the worker QR files a 00:30 mark under that
      // morning's date), or with none, nearer the shift start (bug N2). The shift is the one the recalculation reads.
      const calcWorkShiftId = effectiveWorkShiftId || orgDefaultWorkShiftId;
      const dayShift = calcWorkShiftId
        ? await prisma.workShift.findFirst({ where: { id: calcWorkShiftId, orgId } })
        : await prisma.shiftConfig.findFirst({ where: { orgId, shift: data.targetShift, isActive: true } });
      if (dayShift) {
        const { start, end } = shiftToAbsoluteTimes(dayShift, data.date);
        const near = oldPunches.length ? oldPunches[0].punchTime : start;
        const nextDayIn = new Date(checkInAt.getTime() + 24 * 60 * 60000);
        if (nextDayIn < end && Math.abs(nextDayIn - near) < Math.abs(checkInAt - near)) checkInAt = nextDayIn;
      }

      const events = [{ punchType: 'IN', punchTime: checkInAt, note: null }];
      let cursor = checkInAt;

      // The two breaks go in the order they happen after the check-in, whichever box holds them: a Tea
      // Break later than the Lunch Break must not push lunch and the check-out to the next day (bug A28a).
      const breaks = [
        { start: normalizedTimes.teaBreakStart, end: normalizedTimes.teaBreakEnd, note: 'Tea Break', error: 'Invalid tea break timing' },
        { start: normalizedTimes.lunchBreakStart, end: normalizedTimes.lunchBreakEnd, note: 'Lunch Break', error: 'Invalid lunch break timing' }
      ].filter((b) => b.start && b.end);
      if (breaks.length === 2 && parseISTTimeToUtc(data.date, breaks[1].start, checkInAt) < parseISTTimeToUtc(data.date, breaks[0].start, checkInAt)) {
        breaks.reverse();
      }

      for (const b of breaks) {
        const outAt = parseISTTimeToUtc(data.date, b.start, cursor);
        const inAt = parseISTTimeToUtc(data.date, b.end, outAt);
        if (!outAt || !inAt || inAt <= outAt) {
          return reply.code(400).send({ error: b.error });
        }
        events.push({ punchType: 'OUT', punchTime: outAt, note: b.note });
        events.push({ punchType: 'IN', punchTime: inAt, note: b.note });
        cursor = inAt;
      }

      const checkOutAt = parseISTTimeToUtc(data.date, normalizedTimes.checkOutTime, cursor);
      if (!checkOutAt || checkOutAt <= cursor) {
        return reply.code(400).send({ error: 'Invalid check-out time' });
      }
      if ((checkOutAt.getTime() - checkInAt.getTime()) > (36 * 60 * 60 * 1000)) {
        return reply.code(400).send({ error: 'Shift duration is too large' });
      }
      events.push({ punchType: 'OUT', punchTime: checkOutAt, note: null });

      for (let i = 1; i < events.length; i++) {
        if (events[i].punchTime <= events[i - 1].punchTime) {
          return reply.code(400).send({ error: 'Invalid punch sequence' });
        }
      }

      synthesizedPunches = events.map((e) => ({
        orgId,
        workerId: data.workerId,
        punchTime: e.punchTime,
        punchType: e.punchType,
        date: dateObj,
        shift: data.targetShift,
        workShiftId: effectiveWorkShiftId,
        source: 'admin',
        markedById: request.user.id,
        note: e.note
      }));
    }

    let txResult;
    try {
      txResult = await prisma.$transaction(async (tx) => {
        let attendance = existingAttendance;
        if (!attendance && data.currentShift && data.currentShift !== data.targetShift) {
          attendance = await tx.attendance.findFirst({
            where: {
              orgId,
              workerId: data.workerId,
              date: dateObj,
              shift: data.currentShift
            },
            select: attendanceSelect
          });
        }
        if (!attendance) {
          attendance = await tx.attendance.findFirst({
            where: {
              orgId,
              workerId: data.workerId,
              date: dateObj,
              shift: data.targetShift
            },
            select: attendanceSelect
          });
        }

        if (attendance && attendance.shift !== data.targetShift) {
          const conflict = await tx.attendance.findFirst({
            where: {
              orgId,
              workerId: data.workerId,
              date: dateObj,
              shift: data.targetShift,
              id: { not: attendance.id }
            },
            select: { id: true }
          });
          if (conflict) {
            const err = new Error('Target shift already has attendance for this worker');
            err.code = 'ATTENDANCE_SHIFT_CONFLICT';
            throw err;
          }
        }

        const halfDayType = data.status === 'HALF_DAY' ? (data.halfDayType || null) : null;
        let updatedAttendance;
        if (attendance) {
          updatedAttendance = await tx.attendance.update({
            where: { id: attendance.id },
            data: {
              shift: data.targetShift,
              status: data.status,
              halfDayType,
              markedById: request.user.id,
              source: 'admin',
              workShiftId: effectiveWorkShiftId
            }
          });
        } else {
          updatedAttendance = await tx.attendance.create({
            data: {
              orgId,
              workerId: data.workerId,
              markedById: request.user.id,
              date: dateObj,
              shift: data.targetShift,
              status: data.status,
              halfDayType,
              source: 'admin',
              workShiftId: effectiveWorkShiftId
            }
          });
        }

        if (hasTimingEdit) {
          const shiftsToReplace = Array.from(new Set([sourceShift, data.targetShift].filter(Boolean)));
          await tx.timePunch.deleteMany({
            where: {
              orgId,
              workerId: data.workerId,
              date: dateObj,
              shift: { in: shiftsToReplace }
            }
          });
          if (synthesizedPunches.length > 0) {
            await tx.timePunch.createMany({ data: synthesizedPunches });
          }
        } else if (sourceShift && sourceShift !== data.targetShift) {
          await tx.timePunch.updateMany({
            where: {
              orgId,
              workerId: data.workerId,
              date: dateObj,
              shift: sourceShift
            },
            data: {
              shift: data.targetShift,
              workShiftId: effectiveWorkShiftId
            }
          });
        } else {
          await tx.timePunch.updateMany({
            where: {
              orgId,
              workerId: data.workerId,
              date: dateObj,
              shift: data.targetShift
            },
            data: {
              workShiftId: effectiveWorkShiftId
            }
          });
        }

        return {
          attendanceId: updatedAttendance.id,
          created: !attendance
        };
      });
    } catch (err) {
      if (err && err.code === 'ATTENDANCE_SHIFT_CONFLICT') {
        return reply.code(409).send({ error: err.message });
      }
      throw err;
    }

    // Without clock times nothing is worked out from a photo's hidden clock-in when the admin only
    // changes the mark: an Absent day used to get hours. A day with a real clock-out is.
    let recalcResult = null;
    try {
      if (hasTimingEdit || oldPunches.some(p => p.punchType === 'OUT') || await keepsClockTimes(orgId)) recalcResult = await recalculateAndPersist(orgId, data.workerId, data.date, data.targetShift, request.user.id, effectiveWorkShiftId);
    } catch (recalcErr) {
      fastify.log.error({ err: recalcErr, workerId: data.workerId, date: data.date, shift: data.targetShift }, 'recalculateAndPersist failed (admin full edit)');
    }

    const [updatedAttendance, newPunches] = await Promise.all([
      prisma.attendance.findFirst({
        where: { id: txResult.attendanceId, orgId },
        include: {
          worker: { select: { id: true, name: true, employeeId: true, type: true } },
          markedBy: { select: { id: true, name: true } },
          workShift: { select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true } }
        }
      }),
      prisma.timePunch.findMany({
        where: {
          orgId,
          workerId: data.workerId,
          date: dateObj,
          shift: data.targetShift,
          isAutoBreak: false
        },
        orderBy: { punchTime: 'asc' },
        select: {
          id: true,
          shift: true,
          punchType: true,
          punchTime: true,
          note: true,
          workShiftId: true
        }
      })
    ]);

    audit({
      ...auditCtx(request),
      action: 'attendance_admin_full_edited',
      entityType: 'Attendance',
      entityId: txResult.attendanceId,
      oldValue: {
        attendance: existingAttendance,
        punches: oldPunches
      },
      newValue: {
        attendanceId: txResult.attendanceId,
        workerId: data.workerId,
        date: data.date,
        fromShift: sourceShift,
        toShift: data.targetShift,
        status: data.status,
        halfDayType: data.status === 'HALF_DAY' ? (data.halfDayType || null) : null,
        workShiftId: effectiveWorkShiftId,
        editReason,
        created: txResult.created,
        timings: normalizedTimes,
        punches: newPunches,
        recalculated: !!recalcResult,
        preservedManualAdminStatus: !!(recalcResult && recalcResult.preservedManualAdminStatus)
      }
    });

    return {
      success: true,
      created: txResult.created,
      recalculated: !!recalcResult,
      preservedManualAdminStatus: !!(recalcResult && recalcResult.preservedManualAdminStatus),
      attendance: updatedAttendance
    };
  });

  // ── Upload photo for an attendance record (supervisor/admin) ──
  fastify.post('/attendance/:id/photo', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    if (!request.isMultipart()) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', { reason: 'multipart_required', attendanceId: id }, id);
      return reply.code(400).send({ error: 'Multipart form data required' });
    }

    const record = await prisma.attendance.findFirst({ where: { id, orgId } });
    if (!record) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', { reason: 'attendance_not_found', attendanceId: id }, id);
      return reply.code(404).send({ error: 'Attendance record not found' });
    }

    const photoFile = request.body.photo;
    if (!photoFile || !photoFile.mimetype) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', { reason: 'photo_missing', attendanceId: id, workerId: record.workerId }, id);
      return reply.code(400).send({ error: 'Photo is required' });
    }

    const file = Array.isArray(photoFile) ? photoFile[0] : photoFile;
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(file.mimetype)) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', { reason: 'invalid_image_type', attendanceId: id, workerId: record.workerId, mimeType: file.mimetype }, id);
      return reply.code(400).send({ error: 'Invalid image type' });
    }

    const buffer = await file.toBuffer();
    if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', { reason: 'image_too_large', attendanceId: id, workerId: record.workerId, size: buffer.length }, id);
      return reply.code(400).send({ error: 'Photo must be under ' + MAX_IMAGE_UPLOAD_MB + 'MB' });
    }
    if (!validateImageBuffer(buffer, file.mimetype)) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', { reason: 'invalid_image_buffer', attendanceId: id, workerId: record.workerId }, id);
      return reply.code(400).send({ error: 'Invalid image file' });
    }

    const photoHash = crypto.createHash('md5').update(buffer).digest('hex');

    // Fraud check: the same photo used before, for another worker or for this worker on another
    // day (only other workers were compared: owner review 29 Dec 2026). A record's own photo sent
    // again is a retry, not a repeat. Flagged for the admin, never refused (owner's decision).
    const duplicatePhoto = await prisma.attendance.findFirst({
      where: {
        photoHash,
        orgId,
        OR: [{ workerId: { not: record.workerId } }, { date: { not: record.date } }],
        date: { gte: new Date(new Date().setDate(new Date().getDate() - 7)) }
      },
      orderBy: { date: 'asc' },
      select: { id: true, workerId: true, worker: { select: { name: true } }, date: true }
    });

    let photoUrl;
    try {
      photoUrl = await uploadToR2(buffer, file.mimetype, orgId);
    } catch (err) {
      auditFailure(request, 'attendance_photo_upload_failed', 'Attendance', {
        reason: 'r2_upload_failed',
        attendanceId: id,
        workerId: record.workerId,
        message: err && err.message ? err.message : 'Upload failed'
      }, id);
      throw err;
    }

    const updateData = { photoUrl, photoHash };
    if (duplicatePhoto) {
      updateData.fraudFlags = [
        'DUPLICATE_PHOTO:' + duplicatePhoto.worker.name + ':' + duplicatePhoto.date.toISOString().slice(0, 10)
      ];
    }

    await prisma.attendance.update({
      where: { id },
      data: updateData
    });

    // Auto punch-in when supervisor/admin uploads photo for PRESENT attendance.
    // This keeps supervisor photo-mark flow consistent with QR self-mark flow.
    if (record.status === 'PRESENT') {
      const lastPunch = await prisma.timePunch.findFirst({
        where: { orgId, workerId: record.workerId, date: record.date, shift: record.shift, isAutoBreak: false },
        orderBy: { punchTime: 'desc' },
        select: { punchType: true }
      });
      if (!lastPunch || lastPunch.punchType === 'OUT') {
        try {
          const clockedInAt = new Date();
          // "At work since" shows at once, where the hospital keeps clock times. Elsewhere the clock-in stays in the background, as always.
          if (await keepsClockTimes(orgId)) await prisma.attendance.updateMany({ where: { id, firstIn: null }, data: { firstIn: clockedInAt } });
          await prisma.timePunch.create({
            data: {
              orgId,
              workerId: record.workerId,
              punchTime: clockedInAt,
              punchType: 'IN',
              date: record.date,
              shift: record.shift,
              source: request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin',
              markedById: request.user.id,
              locationId: record.locationId || null,
              photoUrl,
              photoHash,
              workShiftId: record.workShiftId || null,
              note: 'Auto punch-in from attendance photo'
            }
          });
        } catch (err) {
          // The photo is already persisted at this point. Failing the whole
          // request here returned a 500 for an upload that actually succeeded,
          // so the supervisor saw "photo upload failed" and re-uploaded an image
          // that was already saved. The auto punch-in is a convenience side
          // effect — log it and let the upload report success.
          auditFailure(request, 'attendance_photo_auto_punch_failed', 'Attendance', {
            reason: 'time_punch_create_failed',
            attendanceId: id,
            workerId: record.workerId,
            shift: record.shift,
            message: err && err.message ? err.message : 'Auto punch failed'
          }, id);
          request.log && request.log.error({ err, attendanceId: id, workerId: record.workerId }, 'attendance.photo.auto_punch_failed');
        }
      }
    }

    audit({ ...auditCtx(request), action: 'attendance_photo_uploaded', entityType: 'Attendance', entityId: id, newValue: { workerId: record.workerId, date: record.date, shift: record.shift, hasDuplicate: !!duplicatePhoto, duplicateWorker: duplicatePhoto?.worker?.name || null } });

    return {
      success: true,
      photoUrl,
      warning: !duplicatePhoto ? undefined
        : duplicatePhoto.workerId === record.workerId ? 'This photo was already used for ' + duplicatePhoto.worker.name + ' on ' + duplicatePhoto.date.toISOString().slice(0, 10)
          : 'This photo matches another worker (' + duplicatePhoto.worker.name + ')'
    };
  });

  // ── Report worker selection options ──
  fastify.get('/attendance/report/workers', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { from, to, locationId, shift, workerType, workShiftId } = request.query;

    if (!(await ensureAttendanceEnabled(orgId, reply))) return;

    const ws = await resolveReportWorkShift(orgId, workShiftId, reply);
    if (!ws.ok) return;
    const selectedWorkShiftId = ws.id;

    let fromDate = null;
    let toDate = null;

    if (from || to || locationId) {
      if (!from || !to || !isValidDateStr(from) || !isValidDateStr(to)) {
        return reply.code(400).send({ error: 'Valid from and to date parameters required (YYYY-MM-DD)' });
      }

      fromDate = new Date(from + 'T00:00:00Z');
      toDate = new Date(to + 'T00:00:00Z');

      if (fromDate > toDate) return reply.code(400).send({ error: 'From date must be before or equal to to date' });
      if ((toDate - fromDate) / 86400000 > 366) return reply.code(400).send({ error: 'Date range cannot exceed 366 days' });
      {
        const todayIST = new Date(getISTDateStr() + 'T00:00:00Z');
        if (fromDate > todayIST) return reply.code(400).send({ error: 'Report start date cannot be in the future' });
      }
    }

    const normalizedType = normalizeWorkerType(workerType);
    let workerIdFilter = null;

    if (fromDate && toDate) {
      const resolved = await resolveReportWorkerIds(orgId, fromDate, toDate, {
        locationId,
        shift,
        workerType,
        workShiftId: selectedWorkShiftId
      });
      workerIdFilter = resolved.workerIdFilter;
    }

    const where = { orgId, isActive: true };
    if (normalizedType) where.type = normalizedType;
    if (selectedWorkShiftId && !fromDate) where.workShiftId = selectedWorkShiftId; // with dates: resolveReportWorkerIds
    if (workerIdFilter !== null) {
      if (!workerIdFilter.length) return { workers: [] };
      where.id = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };
    }

    const workers = await prisma.worker.findMany({
      where,
      select: { id: true, name: true, employeeId: true, type: true },
      orderBy: [{ name: 'asc' }]
    });

    workers.sort((a, b) => {
      const aType = a.type === 'SUPERVISOR' ? 0 : 1;
      const bType = b.type === 'SUPERVISOR' ? 0 : 1;
      if (aType !== bType) return aType - bType;
      const aNum = parseInt((a.employeeId || '').replace(/\D/g, '')) || 9999;
      const bNum = parseInt((b.employeeId || '').replace(/\D/g, '')) || 9999;
      return aNum - bNum || (a.employeeId || '').localeCompare(b.employeeId || '') || (a.name || '').localeCompare(b.name || '');
    });

    return { workers };
  });

  // Report rows carry only workerId, date and status (M25): a year of a 300-person hospital
  // is ~110,000 rows, ~345 MB with every column and the worker on each row, ~37 MB like this.
  // People with rows who are not in the report's worker list (deactivated since) are
  // loaded here, once.
  const REPORT_ROW_SELECT = { workerId: true, date: true, status: true };
  async function workersOnlyInRows(orgId, records, listedWorkers) {
    const listed = new Set(listedWorkers.map(w => w.id));
    const ids = new Set();
    for (const r of records) if (!listed.has(r.workerId)) ids.add(r.workerId);
    if (!ids.size) return new Map();
    const workers = await prisma.worker.findMany({
      where: { orgId, id: { in: [...ids] } },
      select: { id: true, name: true, employeeId: true, type: true, isActive: true, dateOfJoin: true }
    });
    return new Map(workers.map(w => [w.id, w]));
  }

  // ── Attendance report (aggregated stats) ──
  fastify.get('/attendance/report', {
    preHandler: [requireRole('ADMIN'), heavyGate.enter], onResponse: heavyGate.leave, onRequestAbort: heavyGate.leave
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { from, to, workerId, workerIds, workerType, locationId, shift, workShiftId } = request.query;

    if (!from || !to || !isValidDateStr(from) || !isValidDateStr(to)) {
      return reply.code(400).send({ error: 'Valid from and to date parameters required (YYYY-MM-DD)' });
    }

    const fromDate = new Date(from + 'T00:00:00Z');
    const toDate = new Date(to + 'T00:00:00Z');

    if (fromDate > toDate) return reply.code(400).send({ error: 'From date must be before or equal to to date' });
    if ((toDate - fromDate) / 86400000 > 366) return reply.code(400).send({ error: 'Date range cannot exceed 366 days' });
    // Future-date guard: a from-date in the future is always a mistake (returns empty),
    // so reject it rather than wasting a calendar/roster scan. We allow to-date in the
    // future for ongoing-month/quarter style reports — those simply return partial data.
    {
      const todayIST = new Date(getISTDateStr() + 'T00:00:00Z');
      if (fromDate > todayIST) return reply.code(400).send({ error: 'Report start date cannot be in the future' });
    }

    if (!(await ensureAttendanceEnabled(orgId, reply))) return;

    const ws = await resolveReportWorkShift(orgId, workShiftId, reply);
    if (!ws.ok) return;
    const selectedWorkShiftId = ws.id;

    // ── Calculate business days from calendar ──
    const reportCal = await calculateCalendar(orgId, from, to);
    const { totalCalendarDays, sundays, fullHolidays, halfHolidays, totalBusinessDays, effectiveWorkingDays, holidayList } = reportCal;

    const { workerIdFilter, normalizedType } = await resolveReportWorkerIds(orgId, fromDate, toDate, {
      workerId,
      workerIds,
      workerType,
      locationId,
      shift,
      workShiftId: selectedWorkShiftId
    });

    // ── Build attendance filter ──
    const where = { orgId, date: { gte: fromDate, lte: toDate } };
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;

    if (workerIdFilter !== null) {
      if (!workerIdFilter.length) {
        return {
          workers: [],
          summary: {
            totalWorkingDays: 0,
            present: 0,
            absent: 0,
            leave: 0,
            halfDay: 0,
            unmarked: 0,
            payableDaysTotal: 0,
            totalPeople: 0,
            totalSupervisors: 0,
            totalWorkers: 0,
            attendancePercent: 0
          },
          calendar: {
            totalCalendarDays,
            sundays,
            fullHolidays,
            halfHolidays,
            totalBusinessDays,
            effectiveWorkingDays,
            holidays: holidayList
          },
          dateRange: { from, to },
          appliedFilters: {
            workerType: normalizedType || 'ALL',
            locationId: locationId || null,
            shift: shift && VALID_SHIFTS.includes(shift) ? shift : null,
            workShiftId: selectedWorkShiftId || null,
            selectedWorkers: 0
          }
        };
      }
      where.workerId = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };
    }

    const records = await prisma.attendance.findMany({
      where,
      select: REPORT_ROW_SELECT,
      orderBy: [{ date: 'asc' }, { worker: { name: 'asc' } }]
    });

    // ── Get all workers for the org (or filtered by roster location) ──
    const workerWhere = { orgId, isActive: true };
    if (normalizedType) workerWhere.type = normalizedType;
    if (workerIdFilter !== null) workerWhere.id = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };

    const allWorkers = await prisma.worker.findMany({
      where: workerWhere,
      select: { id: true, name: true, employeeId: true, type: true, isActive: true, dateOfJoin: true }
    });
    const rowWorkers = await workersOnlyInRows(orgId, records, allWorkers);

    // ── Initialize stats for all workers ──
    const workerStats = {};
    for (const w of allWorkers) {
      workerStats[w.id] = {
        worker: w, present: 0, absent: 0, leave: 0, halfDay: 0, total: 0,
        calendarDays: totalCalendarDays,
        workingDays: totalBusinessDays,
        sundays,
        paidHolidays: fullHolidays,
        halfHolidays
      };
    }

    // ── Fill in attendance records — deduplicate per worker per day (keep best status) ──
    const PRIO = SHARED_STATUS_PRIO; // shared: services/attendance-calendar.js
    const workerDayBest = {};
    for (const r of records) {
      if (!workerStats[r.workerId]) {
        workerStats[r.workerId] = {
          worker: rowWorkers.get(r.workerId), present: 0, absent: 0, leave: 0, halfDay: 0, total: 0,
          calendarDays: totalCalendarDays,
          workingDays: totalBusinessDays,
          sundays,
          paidHolidays: fullHolidays,
          halfHolidays
        };
      }
      const dk = r.date.toISOString().split('T')[0];
      const key = r.workerId;
      if (!workerDayBest[key]) workerDayBest[key] = {};
      const cur = workerDayBest[key][dk];
      if (!cur || (PRIO[r.status] || 0) > (PRIO[cur] || 0)) {
        workerDayBest[key][dk] = r.status;
      }
    }

    // ── Count from deduplicated day-level statuses ──
    for (const [wkId, days] of Object.entries(workerDayBest)) {
      const s = workerStats[wkId];
      if (!s) continue;
      for (const status of Object.values(days)) {
        s.total++;
        if (status === 'PRESENT') s.present++;
        else if (status === 'ABSENT') s.absent++;
        else if (status === 'LEAVE') s.leave++;
        else if (status === 'HALF_DAY') s.halfDay++;
      }
    }

    // ── Calculate percentages and payable days ──
    // Ended business days with no attendance row are reported as ABSENT.
    // payableDays and attendancePercent are unaffected by this (neither formula
    // references absent/unmarked) — only the absent/unmarked split changes.
    // One shared counting for this screen, its CSV, its PDF and the individual report, by each
    // month's own rule (services/attendance-calendar.js summarisePeriod; owner 2026-12-30).
    const todayISTStr = getISTDateStr();
    const workerSummaries = Object.values(workerStats).map(s => ({
      ...s,
      ...summarisePeriod(reportCal.forWorker(s.worker.id), workerDayBest[s.worker.id], s.worker.dateOfJoin, todayISTStr, lastSeenKey(s.worker, workerDayBest[s.worker.id]))
    }));
    workerSummaries.sort(supervisorFirstSort);

    let totP = 0, totA = 0, totL = 0, totH = 0, totWD = 0, totU = 0, totPay = 0, totAutoA = 0;
    for (const s of workerSummaries) {
      totP += s.present; totA += s.absent; totL += s.leave; totH += s.halfDay;
      totWD += s.workingDays; totU += s.unmarked; totPay += s.payableDays;
      totAutoA += s.autoAbsent || 0;
    }
    let totalSupervisors = 0;
    for (const s of workerSummaries) {
      if (s.worker.type === 'SUPERVISOR') totalSupervisors++;
    }
    const totalPeople = workerSummaries.length;
    const totalWorkers = totalPeople - totalSupervisors;

    return {
      workers: workerSummaries,
      summary: {
        totalWorkingDays: totWD,
        present: totP,
        absent: totA,
        leave: totL,
        halfDay: totH,
        unmarked: totU,
        autoAbsent: totAutoA,
        payableDaysTotal: totPay,
        totalPeople,
        totalSupervisors,
        totalWorkers,
        attendancePercent: totWD > 0 ? Math.min(Math.round(((totP + totH * 0.5) / totWD) * 100), 100) : 0
      },
      calendar: {
        totalCalendarDays,
        sundays,
        fullHolidays,
        halfHolidays,
        totalBusinessDays,
        effectiveWorkingDays,
        holidays: holidayList,
        // Offs are counted (a month not "as before"): only then does the page speak of offs taken and worked.
        ...(reportCal.days.some(d => d.mode !== 'CLASSIC') ? { offsCounted: true } : {}),
        ...(reportCal.days.some(d => d.pay && d.pay.unusedLapse) ? { offsLapse: true } : {}) // offs not taken add nothing
      },
      dateRange: { from, to },
      appliedFilters: {
        workerType: normalizedType || 'ALL',
        locationId: locationId || null,
        shift: shift && VALID_SHIFTS.includes(shift) ? shift : null,
        workShiftId: selectedWorkShiftId || null,
        selectedWorkers: workerIdFilter ? workerIdFilter.length : null
      }
    };
  });

  // ── Download attendance report as CSV ──
  fastify.get('/attendance/report/csv', {
    preHandler: [requireRole('ADMIN'), heavyGate.enter], onResponse: heavyGate.leave, onRequestAbort: heavyGate.leave
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { from, to, workerId, workerIds, workerType, locationId, shift, workShiftId } = request.query;

    if (!from || !to || !isValidDateStr(from) || !isValidDateStr(to)) {
      return reply.code(400).send({ error: 'Valid from and to dates required (YYYY-MM-DD)' });
    }

    const fromDate = new Date(from + 'T00:00:00Z');
    const toDate = new Date(to + 'T00:00:00Z');

    if (fromDate > toDate) return reply.code(400).send({ error: 'From date must be before or equal to to date' });
    if ((toDate - fromDate) / 86400000 > 366) return reply.code(400).send({ error: 'Date range cannot exceed 366 days' });
    {
      const todayIST = new Date(getISTDateStr() + 'T00:00:00Z');
      if (fromDate > todayIST) return reply.code(400).send({ error: 'Report start date cannot be in the future' });
    }

    if (!(await ensureAttendanceEnabled(orgId, reply))) return;

    const ws = await resolveReportWorkShift(orgId, workShiftId, reply);
    if (!ws.ok) return;
    const selectedWorkShiftId = ws.id;
    audit({ ...auditCtx(request), action: 'attendance_report_csv_exported', newValue: { from, to, workerId, workerIds } });

    const { workerIdFilter, normalizedType } = await resolveReportWorkerIds(orgId, fromDate, toDate, {
      workerId,
      workerIds,
      workerType,
      locationId,
      shift,
      workShiftId: selectedWorkShiftId
    });

    // ── Calendar calculations ──
    const csvCal = await calculateCalendar(orgId, from, to);
    const csvCalendarDays = csvCal.totalCalendarDays;
    // A hospital that counts "as before" and keeps no clock times gets the file it always had.
    const csvOffs = csvCal.days.some(d => d.mode !== 'CLASSIC'), csvTimes = await keepsClockTimes(orgId);
    // New columns go at the end, so a hospital's own sheet that reads the first columns keeps working.
    const CSV_HEADER = 'Worker Name,Employee ID,Type,Total Days,Working Days,Sundays+Holidays,Present,Absent,Leave,Half Day,Unmarked,Payable Days,Attendance %'
      + (csvOffs ? ',Offs Allowed,Offs Taken,Off Days Worked,Holidays Worked' : '') + (csvTimes ? ',Overtime Minutes,Assumed Finishes' : '') + (csvOffs ? ',Days Not Paid' : '');

    // ── Attendance + roster filtering ──
    const where = { orgId, date: { gte: fromDate, lte: toDate } };
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;
    if (workerIdFilter !== null) {
      if (!workerIdFilter.length) {
        const csv = CSV_HEADER;
        return reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="attendance-${from}-to-${to}.csv"`)
          .send(csv);
      }
      where.workerId = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };
    }

    // Every row of the period, as on the screen: a 10,000-row cap here silently turned the
    // later days into Absent (bug A6). Lean rows keep a year of 300 people at ~37 MB.
    const records = await prisma.attendance.findMany({
      where,
      select: { ...REPORT_ROW_SELECT, overtimeMins: true, finishAssumed: true },
      orderBy: [{ date: 'asc' }, { worker: { name: 'asc' } }]
    });

    // ── Get all workers (including those with zero attendance) ──
    const csvWorkerWhere = { orgId, isActive: true };
    if (normalizedType) csvWorkerWhere.type = normalizedType;
    if (workerIdFilter !== null) csvWorkerWhere.id = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };
    const allCsvWorkers = await prisma.worker.findMany({
      where: csvWorkerWhere,
      select: { id: true, name: true, employeeId: true, type: true, isActive: true, dateOfJoin: true }
    });
    const csvRowWorkers = await workersOnlyInRows(orgId, records, allCsvWorkers);

    // ── Deduplicate per worker per day ──
    const CSV_PRIO = SHARED_STATUS_PRIO; // shared: services/attendance-calendar.js
    const dayBest = {};
    for (const r of records) {
      const dk = r.date.toISOString().split('T')[0];
      const wid = r.workerId;
      if (!dayBest[wid]) dayBest[wid] = {};
      const cur = dayBest[wid][dk];
      if (!cur || (CSV_PRIO[r.status] || 0) > (CSV_PRIO[cur] || 0)) {
        dayBest[wid][dk] = r.status;
      }
    }

    // ── Initialize stats for all workers ──
    const csvWorkerStats = {};
    for (const w of allCsvWorkers) {
      csvWorkerStats[w.id] = {
        worker: w, present: 0, absent: 0, leave: 0, halfDay: 0, total: 0
      };
    }
    // Also include workers from records not in allCsvWorkers (edge case: deactivated but had attendance)
    for (const r of records) {
      if (!csvWorkerStats[r.workerId]) {
        csvWorkerStats[r.workerId] = {
          worker: csvRowWorkers.get(r.workerId), present: 0, absent: 0, leave: 0, halfDay: 0, total: 0
        };
      }
    }
    for (const r of records) { // for the payment model: overtime and finishes nobody recorded
      const s = csvWorkerStats[r.workerId];
      if (r.overtimeMins) s.overtimeMins = (s.overtimeMins || 0) + r.overtimeMins;
      if (r.finishAssumed) s.assumedFinishes = (s.assumedFinishes || 0) + 1;
    }
    for (const [wid, days] of Object.entries(dayBest)) {
      if (!csvWorkerStats[wid]) continue;
      const s = csvWorkerStats[wid];
      for (const status of Object.values(days)) {
        s.total++;
        if (status === 'PRESENT') s.present++;
        else if (status === 'ABSENT') s.absent++;
        else if (status === 'LEAVE') s.leave++;
        else if (status === 'HALF_DAY') s.halfDay++;
      }
    }

    // Ended business days with no attendance row are reported as ABSENT (see
    // summarisePeriod, services/attendance-calendar.js).
    const csvTodayISTStr = getISTDateStr();
    const csvRows = Object.values(csvWorkerStats).map(s => {
      const c = summarisePeriod(csvCal.forWorker(s.worker.id), dayBest[s.worker.id], s.worker.dateOfJoin, csvTodayISTStr, lastSeenKey(s.worker, dayBest[s.worker.id]));
      return { ...s, ...c, paidOffs: c.sundays + c.paidHolidays };
    });
    csvRows.sort(supervisorFirstSort);

    const esc = (v) => {
      if (v == null) return '';
      let s = String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return s.includes(',') || s.includes('"') || s.includes('\n') ? '"' + s.replace(/"/g, '""') + '"' : s;
    };

    const header = CSV_HEADER;
    const lines = csvRows.map(r => [
      esc(r.worker.name),
      esc(r.worker.employeeId),
      r.worker.type === 'SUPERVISOR' ? 'Supervisor' : 'Worker',
      csvCalendarDays,
      r.workingDays,
      r.paidOffs,
      r.present,
      r.absent,
      r.leave,
      r.halfDay,
      r.unmarked,
      r.payableDays % 1 === 0 ? r.payableDays : r.payableDays.toFixed(1),
      r.attendancePercent + '%',
      ...(csvOffs ? [r.offsAllowed, r.offsTaken, r.offDaysWorked, r.holidaysWorked] : []),
      ...(csvTimes ? [r.overtimeMins || 0, r.assumedFinishes || 0] : []),
      ...(csvOffs ? [r.daysNotPaid || 0] : [])
    ].join(','));

    const csv = [header, ...lines].join('\n');
    const filename = `attendance-${from}-to-${to}.csv`;

    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .send(csv);
  });

  // ── Download attendance report as PDF ──
  fastify.get('/attendance/report/pdf', {
    preHandler: [requireRole('ADMIN'), heavyGate.enter], onResponse: heavyGate.leave, onRequestAbort: heavyGate.leave
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { from, to, workerId, workerIds, workerType, locationId, shift, workShiftId } = request.query;

    if (!from || !to || !isValidDateStr(from) || !isValidDateStr(to)) {
      return reply.code(400).send({ error: 'Valid from and to dates required' });
    }

    const fromDate = new Date(from + 'T00:00:00Z');
    const toDate = new Date(to + 'T00:00:00Z');

    if (fromDate > toDate) return reply.code(400).send({ error: 'From date must be before or equal to to date' });
    if ((toDate - fromDate) / 86400000 > 366) return reply.code(400).send({ error: 'Date range cannot exceed 366 days' });
    {
      const todayIST = new Date(getISTDateStr() + 'T00:00:00Z');
      if (fromDate > todayIST) return reply.code(400).send({ error: 'Report start date cannot be in the future' });
    }

    if (!(await ensureAttendanceEnabled(orgId, reply))) return;

    const ws = await resolveReportWorkShift(orgId, workShiftId, reply);
    if (!ws.ok) return;
    const selectedWorkShiftId = ws.id;
    audit({ ...auditCtx(request), action: 'attendance_report_pdf_exported', newValue: { from, to, workerId, workerIds } });
    let reportSignatories = [];
    try {
      reportSignatories = await getOrgReportSignatories(prisma, orgId);
    } catch (err) {
      request.log && request.log.warn({ err, orgId }, 'attendance.report.pdf.signatories.load_failed');
      reportSignatories = [];
    }

    const { workerIdFilter, normalizedType } = await resolveReportWorkerIds(orgId, fromDate, toDate, {
      workerId,
      workerIds,
      workerType,
      locationId,
      shift,
      workShiftId: selectedWorkShiftId
    });

    // ── Calculate business days from calendar ──
    const pdfCal = await calculateCalendar(orgId, from, to);
    const pdfHolidayMap = pdfCal.holidayMap;
    const pdfHolidayList = pdfCal.holidayList;
    const pdfSundays = pdfCal.sundays, pdfFullHolidays = pdfCal.fullHolidays, pdfHalfHolidays = pdfCal.halfHolidays;
    const pdfTotalBusinessDays = pdfCal.totalBusinessDays;
    const pdfOffWeekday = new Set(pdfCal.days.filter(d => d.offWeekday).map(d => d.key)); // each month by its own weekly off days

    // ── Date-wise grid ──
    const dateStatusMap = {}; // workerId -> dateKey -> status

    // Build attendance filter
    const where = { orgId, date: { gte: fromDate, lte: toDate } };
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;
    if (workerIdFilter !== null) {
      if (!workerIdFilter.length) {
        const workerLabel = normalizedType === 'SUPERVISOR' ? 'Supervisors' : normalizedType === 'WORKER' ? 'Workers' : 'People';
        const doc = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 40, left: 40, right: 40 } });
        const chunks = [];
        doc.on('data', c => chunks.push(c));
        const pdfReady = new Promise((resolve, reject) => {
          doc.on('end', () => resolve(Buffer.concat(chunks)));
          doc.on('error', reject);
        });
        doc.fontSize(16).font('Helvetica-Bold').text('Attendance Report', { align: 'center' });
        doc.moveDown(0.6);
        doc.fontSize(10).font('Helvetica').text(`No ${workerLabel.toLowerCase()} found for selected filters.`, { align: 'center' });
        drawReportSignatories(doc, reportSignatories, { title: 'Authorized Signatories' });
        doc.end();

        const buffer = await pdfReady;
        const filename = 'attendance-report-' + from + '-to-' + to + '.pdf';
        return reply
          .type('application/pdf')
          .header('Content-Disposition', 'attachment; filename="' + filename + '"')
          .send(buffer);
      }
      where.workerId = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };
    }

    const records = await prisma.attendance.findMany({
      where,
      select: REPORT_ROW_SELECT,
      orderBy: [{ date: 'asc' }, { worker: { name: 'asc' } }]
    });

    // Fill date-wise status from attendance — deduplicate per worker per day (keep best status)
    const PDF_PRIO = SHARED_STATUS_PRIO; // shared: services/attendance-calendar.js
    for (const r of records) {
      const dk = r.date.toISOString().split('T')[0];
      if (!dateStatusMap[r.workerId]) dateStatusMap[r.workerId] = {};
      const cur = dateStatusMap[r.workerId][dk];
      if (!cur || (PDF_PRIO[r.status] || 0) > (PDF_PRIO[cur] || 0)) {
        dateStatusMap[r.workerId][dk] = r.status;
      }
    }

    // Get all workers for this org (or filtered)
    const pdfWorkerWhere = { orgId, isActive: true };
    if (normalizedType) pdfWorkerWhere.type = normalizedType;
    if (workerIdFilter !== null) pdfWorkerWhere.id = workerIdFilter.length === 1 ? workerIdFilter[0] : { in: workerIdFilter };

    const allPdfWorkers = await prisma.worker.findMany({
      where: pdfWorkerWhere,
      select: { id: true, name: true, employeeId: true, type: true, isActive: true, dateOfJoin: true }
    });
    const pdfRowWorkers = await workersOnlyInRows(orgId, records, allPdfWorkers);

    // Aggregate per worker from deduplicated day-level statuses
    const pdfCalendarDays = pdfCal.totalCalendarDays; // (in a flexible month the off weekdays are working days too)
    // A person's own weekly-off days that are days off (fixed), for the day grid.
    const pdfFixedOffs = new Map();
    const pdfFixedOffOf = (view) => {
      if (!pdfFixedOffs.has(view)) pdfFixedOffs.set(view, new Set(view.days.filter(d => d.offWeekday && d.mode !== 'FLEXIBLE').map(d => d.key)));
      return pdfFixedOffs.get(view);
    };
    const workerStats = {};
    for (const w of allPdfWorkers) {
      workerStats[w.id] = {
        worker: w, present: 0, absent: 0, leave: 0, halfDay: 0, total: 0,
        calendarDays: pdfCalendarDays,
        workingDays: pdfTotalBusinessDays,
        sundays: pdfSundays,
        paidHolidays: pdfFullHolidays,
        halfHolidays: pdfHalfHolidays
      };
    }
    // Also register workers that have attendance records but weren't in worker query
    for (const r of records) {
      if (!workerStats[r.workerId]) {
        workerStats[r.workerId] = {
          worker: pdfRowWorkers.get(r.workerId), present: 0, absent: 0, leave: 0, halfDay: 0, total: 0,
          calendarDays: pdfCalendarDays,
          workingDays: pdfTotalBusinessDays,
          sundays: pdfSundays,
          paidHolidays: pdfFullHolidays,
          halfHolidays: pdfHalfHolidays
        };
      }
    }
    // Count from deduplicated dateStatusMap
    for (const [wid, days] of Object.entries(dateStatusMap)) {
      if (!workerStats[wid]) continue;
      const s = workerStats[wid];
      for (const status of Object.values(days)) {
        if (!status) continue;
        s.total++;
        if (status === 'PRESENT') s.present++;
        else if (status === 'ABSENT') s.absent++;
        else if (status === 'LEAVE') s.leave++;
        else if (status === 'HALF_DAY') s.halfDay++;
      }
    }

    // Ended business days with no attendance row are reported as ABSENT (see
    // summarisePeriod, services/attendance-calendar.js).
    const pdfTodayISTStr = getISTDateStr();
    const rows = Object.values(workerStats).map(s => {
      const rowLastSeen = lastSeenKey(s.worker, dateStatusMap[s.worker.id]);
      const view = pdfCal.forWorker(s.worker.id); // the hospital's weekly off, or the person's own
      return {
        ...s, lastSeen: rowLastSeen, fixedOffs: pdfFixedOffOf(view), businessSet: view.businessSet,
        // Flexible months: the days that count as this person's offs (shown as O in the day grid)
        offDays: offsByDay(view) ? flexOffDays(view, dateStatusMap[s.worker.id], s.worker.dateOfJoin, pdfTodayISTStr, rowLastSeen) : null,
        ...summarisePeriod(view, dateStatusMap[s.worker.id], s.worker.dateOfJoin, pdfTodayISTStr, rowLastSeen)
      };
    });
    rows.sort(supervisorFirstSort);

    let totP = 0, totA = 0, totL = 0, totH = 0, totWD = 0, totU = 0, totPay = 0;
    for (const s of rows) { totP += s.present; totA += s.absent; totL += s.leave; totH += s.halfDay; totWD += s.workingDays; totU += s.unmarked; totPay += s.payableDays; }
    const avgPct = totWD > 0 ? Math.min(Math.round(((totP + totH * 0.5) / totWD) * 100), 100) : 0;

    // Resolve location + org name
    let locationLabel = null;
    if (locationId) {
      const loc = await prisma.location.findFirst({
        where: { id: locationId, orgId },
        select: { name: true, parent: { select: { name: true } } }
      });
      if (loc) locationLabel = loc.parent ? loc.parent.name + ' \u2192 ' + loc.name : loc.name;
    }
    const org = await prisma.organization.findFirst({ where: { id: orgId }, select: { name: true } });
    const orgName = org?.name || 'Organization';

    // Generate all dates in range from calendar helper
    const allDates = pdfCal.allDates;

    // ── Generate PDF ──
    const doc = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 40, left: 40, right: 40 } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const pdfReady = new Promise((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const pageW = doc.page.width - 80;

    // ── Page 1: Summary + Worker Table ──
    doc.fontSize(16).font('Helvetica-Bold').text('Attendance Report', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(10).font('Helvetica').fillColor('#555555').text(orgName, { align: 'center' });
    doc.moveDown(0.6);

    const fromFmt = new Date(from + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const toFmt = new Date(to + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
    let infoLine = 'Period: ' + fromFmt + '  to  ' + toFmt;
    if (shift) infoLine += '   |   Shift: ' + shift.charAt(0) + shift.slice(1).toLowerCase();
    if (selectedWorkShiftId) infoLine += '   |   People of work shift: ' + (ws.name || 'Selected Shift');
    if (locationLabel) infoLine += '   |   Location: ' + locationLabel;
    if (normalizedType) infoLine += '   |   Type: ' + (normalizedType === 'SUPERVISOR' ? 'Supervisors' : 'Workers');
    doc.fontSize(9).fillColor('#333333').text(infoLine, { align: 'center' });
    doc.moveDown(0.5);

    // Calendar breakdown line
    let calLine = 'Calendar Days: ' + pdfCalendarDays + '   |   Weekly offs: ' + pdfSundays + '   |   Holidays: ' + pdfFullHolidays;
    if (pdfHalfHolidays > 0) calLine += '   |   Half Holidays: ' + pdfHalfHolidays;
    calLine += '   |   Business Days: ' + pdfTotalBusinessDays;
    doc.fontSize(8).fillColor('#555555').text(calLine, { align: 'center' });
    if (pdfHolidayList.length > 0) {
      doc.moveDown(0.2);
      const hNames = pdfHolidayList.map(h => h.name + (h.type === 'half' ? ' (½)' : '')).join(', ');
      doc.fontSize(7).fillColor('#777777').text('Holidays: ' + hNames, { align: 'center' });
    }
    doc.moveDown(0.8);

    // Summary box — two-row layout: Calendar breakdown + Attendance stats
    doc.save();
    const boxY = doc.y;
    const boxH = 75;
    doc.roundedRect(40, boxY, pageW, boxH, 4).fillAndStroke('#f0fdf4', '#d1fae5');

    // Row 1: Calendar breakdown (Total → Sundays → Holidays → Business Days)
    const row1Y = boxY + 8;
    const calItems = [
      ['Total Days', String(pdfCalendarDays)], // (business days + offs + holidays counted the offs of an any-day month twice)
      ['Weekly Offs', String(pdfSundays)],
      ['Holidays', String(pdfFullHolidays)]
    ];
    if (pdfHalfHolidays > 0) calItems.push(['Half Holidays', String(pdfHalfHolidays)]);
    calItems.push(['Business Days', String(pdfTotalBusinessDays)]);
    const calColW = pageW / calItems.length;
    for (let i = 0; i < calItems.length; i++) {
      const x = 40 + i * calColW;
      const isLast = i === calItems.length - 1;
      doc.fontSize(11).font('Helvetica-Bold').fillColor(isLast ? '#166534' : '#555555');
      doc.text(calItems[i][1], x, row1Y, { width: calColW, align: 'center' });
      doc.fontSize(6.5).font('Helvetica').fillColor('#777777');
      doc.text(calItems[i][0], x, row1Y + 14, { width: calColW, align: 'center' });
    }

    // Divider line
    doc.moveTo(50, boxY + 32).lineTo(40 + pageW - 10, boxY + 32).strokeColor('#d1fae5').lineWidth(0.5).stroke();

    // Row 2: Attendance stats (Present → Absent → Leave → Half → Unmarked → Payable → Avg%)
    const row2Y = boxY + 38;
    const avgPayable = rows.length > 0 ? (totPay / rows.length) : 0;
    const avgPayStr = avgPayable % 1 === 0 ? String(avgPayable) : avgPayable.toFixed(1);
    const attItems = [
      ['Present', String(totP), '#166534'],
      ['Absent', String(totA), '#991b1b'],
      ['Leave', String(totL), '#92400e'],
      ['Half Day', String(totH), '#1e40af'],
      ['Unmarked', String(totU), '#6b7280'],
      ['Avg Payable', avgPayStr, '#0d9488'],
      ['Avg Attendance', avgPct + '%', avgPct >= 80 ? '#166534' : avgPct >= 50 ? '#92400e' : '#991b1b']
    ];
    const attColW = pageW / attItems.length;
    for (let i = 0; i < attItems.length; i++) {
      const x = 40 + i * attColW;
      doc.fontSize(11).font('Helvetica-Bold').fillColor(attItems[i][2]);
      doc.text(attItems[i][1], x, row2Y, { width: attColW, align: 'center' });
      doc.fontSize(6.5).font('Helvetica').fillColor('#777777');
      doc.text(attItems[i][0], x, row2Y + 14, { width: attColW, align: 'center' });
    }

    doc.restore();
    doc.y = boxY + boxH + 10;

    // Worker summary table
    // Total Days / Work Days / Sun+Hol are org-level constants — identical on
    // every row, and already stated twice above (the period sub-header and the
    // summary box). Dropping them from this table removes 33 redundant values,
    // widens the remaining columns enough that headers no longer wrap mid-word,
    // and loses no information. The CSV export deliberately keeps all original
    // columns: customers reconcile spreadsheets against it.
    // Widths are tuned so every header fits on ONE line at 7pt bold — the
    // previous layout wrapped "Present" and "Unmkd" mid-word. Fractions sum to
    // 1.00 with the fixed 20pt index column netted out of the last entry.
    const cols = [
      { label: '#', width: 20 },
      { label: 'Name', width: pageW * 0.22 },
      { label: 'Emp ID', width: pageW * 0.09 },
      { label: 'Type', width: pageW * 0.07 },
      { label: 'Present', width: pageW * 0.085 },
      { label: 'Absent', width: pageW * 0.085 },
      { label: 'Leave', width: pageW * 0.075 },
      { label: 'Half', width: pageW * 0.07 },
      { label: 'Unmarked', width: pageW * 0.09 },
      { label: 'Payable', width: pageW * 0.085 },
      { label: 'Att. %', width: pageW * 0.13 - 20 }
    ];
    // Where offs are counted, each person's offs and the days beyond them stand next to the payable days.
    const pdfOffs = pdfCal.days.some(d => d.mode !== 'CLASSIC');
    if (pdfOffs) {
      [0, 0.185, 0.085, 0.065, 0.075, 0.07, 0.065, 0.055, 0.09, 0.075, 0.08].forEach((w, i) => { if (i) cols[i].width = pageW * w; });
      cols.push({ label: 'Offs', width: pageW * 0.075 }, { label: 'Not paid', width: pageW * 0.08 - 20 });
    }
    const COL_TYPE = 3, COL_PAYABLE = 9, COL_PCT = 10;

    function drawTableHeader(startY) {
      doc.save();
      doc.rect(40, startY, pageW, 22).fill('#0d9488');
      let cx = 40;
      doc.fontSize(7).font('Helvetica-Bold').fillColor('#ffffff');
      for (const col of cols) {
        doc.text(col.label, cx + 3, startY + 7, { width: col.width - 6, align: col.label === '#' ? 'center' : 'left' });
        cx += col.width;
      }
      doc.restore();
      return startY + 22;
    }

    function drawTableRow(row, idx, startY) {
      const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      doc.save();
      doc.rect(40, startY, pageW, 20).fill(bg);
      doc.moveTo(40, startY + 20).lineTo(40 + pageW, startY + 20).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
      let cx = 40;
      doc.fontSize(7.5).font('Helvetica').fillColor('#334155');
      const payable = row.payableDays != null ? (row.payableDays % 1 === 0 ? String(row.payableDays) : row.payableDays.toFixed(1)) : '—';
      const workerType = row.worker.type === 'SUPERVISOR' ? 'Supv' : 'Worker';
      // Inactive staff stop accruing absences after their last recorded day, so
      // their grid rows go blank. Mark them here and explain it in the legend.
      const nameText = row.worker.name + (row.worker.isActive === false ? ' (I)' : '');
      const vals = [
        String(idx + 1), nameText, row.worker.employeeId || '—',
        workerType,
        String(row.present), String(row.absent),
        String(row.leave), String(row.halfDay), String(row.unmarked),
        payable, row.attendancePercent + '%',
        ...(pdfOffs ? [row.offsTaken + ' of ' + row.offsAllowed, String(row.daysNotPaid || 0)] : [])
      ];
      for (let i = 0; i < cols.length; i++) {
        const align = i === 0 ? 'center' : 'left';
        if (i === COL_PCT) {
          const pct = row.attendancePercent;
          doc.fillColor(pct >= 80 ? '#166534' : pct >= 50 ? '#92400e' : '#991b1b');
          doc.font('Helvetica-Bold');
        } else if (i === COL_PAYABLE) {
          doc.fillColor('#0d9488');
          doc.font('Helvetica-Bold');
        } else if (i === COL_TYPE) {
          doc.fillColor(row.worker.type === 'SUPERVISOR' ? '#7c3aed' : '#0d9488');
          doc.font('Helvetica-Bold');
        } else {
          doc.font('Helvetica').fillColor('#334155');
        }
        doc.text(vals[i], cx + 2, startY + 5, { width: cols[i].width - 4, align });
        cx += cols[i].width;
      }
      doc.restore();
      return startY + 20;
    }

    let tableY = drawTableHeader(doc.y);
    for (let i = 0; i < rows.length; i++) {
      if (tableY + 24 > doc.page.height - 60) {
        doc.addPage();
        tableY = drawTableHeader(40);
      }
      tableY = drawTableRow(rows[i], i, tableY);
    }

    if (rows.length === 0) {
      doc.moveDown(1);
      doc.fontSize(10).font('Helvetica').fillColor('#999999').text('No attendance records found for this period.', { align: 'center' });
    }

    // ── Page 2+: Date-wise Breakdown (paginated in chunks that fit) ──
    if (rows.length > 0 && allDates.length > 0) {
      const nameW = 100;
      const idW = 60;
      const fixedW = nameW + idW;
      const minDateColW = 18;
      const maxDateColW = 38;
      // How many date columns fit on one page?
      const maxDateCols = Math.floor((pageW - fixedW) / minDateColW);
      // Split allDates into chunks
      const dateChunks = [];
      for (let ci = 0; ci < allDates.length; ci += maxDateCols) {
        dateChunks.push(allDates.slice(ci, ci + maxDateCols));
      }

      const statusColors = { PRESENT: '#166534', ABSENT: '#991b1b', LEAVE: '#92400e', HALF_DAY: '#1e40af' };
      const statusLabels = { PRESENT: 'P', ABSENT: 'A', LEAVE: 'L', HALF_DAY: 'H' };

      for (let chunkIdx = 0; chunkIdx < dateChunks.length; chunkIdx++) {
        const chunkDates = dateChunks[chunkIdx];
        doc.addPage();

        const dateColW = Math.min(maxDateColW, Math.max(minDateColW, (pageW - fixedW) / chunkDates.length));
        const gridW = fixedW + dateColW * chunkDates.length;
        const fs = chunkDates.length > 20 ? 5.5 : chunkDates.length > 10 ? 6.5 : 7.5;
        const rowH = chunkDates.length > 20 ? 14 : 16;

        doc.fontSize(13).font('Helvetica-Bold').fillColor('#333333').text('Date-wise Breakdown', { align: 'center' });
        doc.moveDown(0.2);
        doc.fontSize(9).font('Helvetica').fillColor('#555555').text(infoLine, { align: 'center' });
        if (dateChunks.length > 1) {
          doc.moveDown(0.15);
          doc.fontSize(7).fillColor('#999999').text('Page ' + (chunkIdx + 1) + ' of ' + dateChunks.length + ' (dates ' + chunkDates[0].substring(8) + ' – ' + chunkDates[chunkDates.length - 1].substring(8) + ')', { align: 'center' });
        }
        doc.moveDown(0.4);

        function drawDateHeader(startY) {
          doc.save();
          doc.rect(40, startY, gridW, 28).fill('#0d9488');
          doc.fontSize(fs).font('Helvetica-Bold').fillColor('#ffffff');
          doc.text('Worker', 42, startY + 10, { width: nameW - 4 });
          doc.text('ID', 40 + nameW + 2, startY + 10, { width: idW - 4 });
          for (let i = 0; i < chunkDates.length; i++) {
            const x = 40 + fixedW + i * dateColW;
            const dd = new Date(chunkDates[i] + 'T00:00:00Z');
            const day = String(dd.getUTCDate());
            const mon = dd.toLocaleDateString('en', { month: 'short', timeZone: 'UTC' }).substring(0, 3);
            // Highlight weekly offs and holidays
            const isWeeklyOff = pdfOffWeekday.has(chunkDates[i]);
            const isHol = pdfHolidayMap[chunkDates[i]];
            if (isWeeklyOff || isHol) {
              doc.save();
              doc.rect(x, startY, dateColW, 28).fill(isWeeklyOff ? '#0f766e' : '#0e7490');
              doc.fontSize(fs).font('Helvetica-Bold').fillColor('#fef3c7');
              doc.text(day, x, startY + 4, { width: dateColW, align: 'center' });
              doc.fontSize(fs - 1.5).text(isWeeklyOff ? dd.toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' }).substring(0, 3) : mon, x, startY + 4 + fs + 1, { width: dateColW, align: 'center' });
              doc.restore();
            } else {
              doc.fontSize(fs).text(day, x, startY + 4, { width: dateColW, align: 'center' });
              doc.fontSize(fs - 1.5).text(mon, x, startY + 4 + fs + 1, { width: dateColW, align: 'center' });
            }
          }
          doc.restore();
          return startY + 28;
        }

        function drawDateRow(row, startY) {
          doc.save();
          doc.rect(40, startY, gridW, rowH).fill('#ffffff');
          doc.moveTo(40, startY + rowH).lineTo(40 + gridW, startY + rowH).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
          doc.fontSize(fs).font('Helvetica').fillColor('#334155');
          const nameTxt = row.worker.name
            + (row.worker.type === 'SUPERVISOR' ? ' (S)' : '')
            + (row.worker.isActive === false ? ' (I)' : '');
          doc.text(nameTxt, 42, startY + (rowH - fs) / 2, { width: nameW - 4, ellipsis: true });
          doc.fontSize(fs - 0.5).fillColor('#94a3b8');
          doc.text(row.worker.employeeId || '\u2014', 40 + nameW + 2, startY + (rowH - fs) / 2, { width: idW - 4 });
          for (let i = 0; i < chunkDates.length; i++) {
            const x = 40 + fixedW + i * dateColW;
            const dk = chunkDates[i];
            const isWeeklyOff = row.fixedOffs.has(dk); // flexible: a working day
            const isHol = pdfHolidayMap[dk] === 'full';
            const isOff = !!(row.offDays && row.offDays.has(dk));
            // Grey background for weekly offs / holidays
            if (isWeeklyOff || isHol) {
              doc.save();
              doc.rect(x, startY, dateColW, rowH).fill('#f1f5f9');
              doc.restore();
            }
            const status = dateStatusMap[row.worker.id]?.[dk];
            if (isOff) {
              // One of the person's offs of the month (also when someone marked the day Absent or Leave)
              doc.fontSize(fs).font('Helvetica-Bold').fillColor('#64748b');
              doc.text('O', x, startY + (rowH - fs) / 2, { width: dateColW, align: 'center' });
            } else if (status) {
              doc.fontSize(fs).font('Helvetica-Bold').fillColor(statusColors[status] || '#334155');
              doc.text(statusLabels[status] || '?', x, startY + (rowH - fs) / 2, { width: dateColW, align: 'center' });
            } else if (
              row.businessSet.has(dk) &&
              dk < pdfTodayISTStr &&
              !(toDateKey(row.worker.dateOfJoin) && dk < toDateKey(row.worker.dateOfJoin)) &&
              !(row.lastSeen && dk > row.lastSeen)
            ) {
              // Business day already ended with no attendance row \u2192 ABSENT
              doc.fontSize(fs).font('Helvetica-Bold').fillColor(statusColors.ABSENT);
              doc.text(statusLabels.ABSENT, x, startY + (rowH - fs) / 2, { width: dateColW, align: 'center' });
            }
          }
          doc.restore();
          return startY + rowH;
        }

        let gridY = drawDateHeader(doc.y);
        for (let i = 0; i < rows.length; i++) {
          if (gridY + rowH + 4 > doc.page.height - 60) {
            doc.addPage();
            gridY = drawDateHeader(40);
          }
          gridY = drawDateRow(rows[i], gridY);
        }

        // Legend on last chunk page
        if (chunkIdx === dateChunks.length - 1) {
          gridY += 15;
          if (gridY + 30 > doc.page.height - 60) { doc.addPage(); gridY = 50; }
          doc.fontSize(7).font('Helvetica').fillColor('#555555');
          doc.text('P = Present    A = Absent (includes ended days left unmarked)    L = Leave    H = Half Day', 40, gridY, { width: pageW });
          gridY += 10;
          doc.text('(blank) = Not a business day, still open, before the employee joined, or after an inactive employee’s last recorded day', 40, gridY, { width: pageW });
          gridY += 10;
          doc.text('(S) = Supervisor    (I) = Inactive employee    Highlighted columns = weekly offs / holidays (not counted as business days)' + (rows.some(r => r.offDays) ? '    O = one of the person\'s offs of the month' : ''), 40, gridY, { width: pageW });
        }
      }
    }

    // Admin-configurable sign-off block at report end.
    drawReportSignatories(doc, reportSignatories, {
      title: 'Authorized Signatories',
      reserveBottom: 18
    });

    // Footer on last page
    const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
    const origBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.fontSize(7).font('Helvetica').fillColor('#999999');
    doc.text('Generated on ' + now + '  |  ' + orgName, 40, doc.page.height - 35, { width: pageW, align: 'center' });
    doc.page.margins.bottom = origBottom;

    doc.end();

    const buffer = await pdfReady;
    const filename = 'attendance-report-' + from + '-to-' + to + '.pdf';

    return reply
      .type('application/pdf')
      .header('Content-Disposition', 'attachment; filename="' + filename + '"')
      .send(buffer);
  });

  // ══════════════════════════════════════════════════════════════════════
  // INDIVIDUAL ATTENDANCE REPORT
  //
  // The monthly report (/attendance/report) answers "how did everyone do?".
  // This answers "what exactly did ONE person do, day by day?" — check-in/out,
  // hours, overtime, lateness, floor, rooms worked, cleaning evidence and the
  // supervisor who marked them.
  //
  // Per-day data comes from services/employee-days.js (shared with Employee
  // 360, so the two can never disagree). The payroll framing — business days,
  // weekly offs, holidays, payable days — comes from the same
  // services/attendance-calendar.js the monthly report uses, so this report is
  // payroll-consistent. That is the deliberate difference from Employee 360,
  // which is intentionally observational.
  //
  // Both endpoints are additive; no existing report endpoint is affected.
  // ══════════════════════════════════════════════════════════════════════

  function validateIndividualRange(from, to, reply) {
    if (!from || !to || !isValidDateStr(from) || !isValidDateStr(to)) {
      reply.code(400).send({ error: 'Valid from and to date parameters required (YYYY-MM-DD)' });
      return null;
    }
    const fromDate = new Date(from + 'T00:00:00Z');
    const toDate = new Date(to + 'T00:00:00Z');
    if (fromDate > toDate) {
      reply.code(400).send({ error: 'From date must be before or equal to to date' });
      return null;
    }
    if ((toDate - fromDate) / 86400000 > 366) {
      reply.code(400).send({ error: 'Date range cannot exceed 366 days' });
      return null;
    }
    const todayIST = new Date(getISTDateStr() + 'T00:00:00Z');
    if (fromDate > todayIST) {
      reply.code(400).send({ error: 'Report start date cannot be in the future' });
      return null;
    }
    return { fromDate, toDate };
  }

  // Builds the payload shared by the JSON and PDF endpoints.
  async function buildIndividualReport(orgId, id, type, from, to) {
    const ctx = await resolveEmployee(orgId, id, type);
    if (!ctx) return null;

    const data = await buildEmployeeDays(orgId, ctx, from, to);
    const calendar = data.calendar;
    const view = ctx.worker ? calendar.forWorker(ctx.worker.id) : calendar; // the person's own weekly off
    const k = data.kpis;

    // Payroll framing — identical formulas to /attendance/report.
    const markedDays = {};
    for (const d of data.days) if (d.status && !d.isAutoAbsent) markedDays[d.date] = d.status;
    const todayISTStr = getISTDateStr();
    // The same counting as /attendance/report (summarisePeriod), so the two always agree.
    // A supervisor with no staff record has no attendance to expect: no absences, as before.
    const c = summarisePeriod(view, markedDays, ctx.worker && ctx.worker.dateOfJoin, todayISTStr,
      ctx.worker ? lastSeenKey(ctx.worker, markedDays) : '0000-00-00');
    // Days still open are counted without the "last seen" bound, as this report always did.
    c.unmarked = summarisePeriod(view, markedDays, ctx.worker && ctx.worker.dateOfJoin, todayISTStr, null).unmarked;
    const workingDays = c.workingDays;
    const payableDays = c.payableDays;
    const attendancePercent = c.attendancePercent;

    // Informational only — attendancePercent intentionally keeps the same
    // denominator as /attendance/report so the two reports always agree.
    // This exposes how many of those business days the employee was actually
    // on the payroll for, which matters for mid-period joiners.
    const joinKey = toDateKey(ctx.worker && ctx.worker.dateOfJoin);
    const businessDaysInService = joinKey
      ? view.businessDates.filter(d => d >= joinKey).length
      : workingDays;

    // Payable days can exceed the business-day count because weekly offs and
    // holidays are added, and a day worked ON a weekly off is counted as both.
    // Surfacing that count makes the payable figure self-explanatory and
    // pre-empts payroll queries. Purely informational — no formula change.
    const weeklyOffDaysWorked = c.offDaysWorked;

    return {
      employee: ctx.employee,
      period: { from, to },
      calendar: {
        totalCalendarDays: calendar.totalCalendarDays,
        // By the person's own weekly off where they have one (else these are the hospital's).
        sundays: view.sundays,
        fullHolidays: view.fullHolidays,
        halfHolidays: view.halfHolidays,
        totalBusinessDays: view.totalBusinessDays,
        effectiveWorkingDays: view.effectiveWorkingDays,
        ...(view.days.some(d => d.mode !== 'CLASSIC') ? { offsCounted: true } : {}),
        holidays: calendar.holidayList
      },
      // Payroll-consistent summary (matches /attendance/report for this worker)
      summary: {
        workingDays,
        businessDaysInService,
        weeklyOffDaysWorked,
        calendarDays: calendar.totalCalendarDays,
        present: c.present,
        absent: c.absent,
        leave: c.leave,
        halfDay: c.halfDay,
        autoAbsent: c.autoAbsent,
        unmarked: c.unmarked,
        payableDays,
        attendancePercent,
        offsAllowed: c.offsAllowed,
        offsTaken: c.offsTaken,
        ...(c.daysNotPaid != null ? { daysNotPaid: c.daysNotPaid } : {}),
        offsPlanned: data.days.filter(d => d.offPlanned).length, // of the offs, how many a supervisor noted in advance
        offDaysWorked: c.offDaysWorked,
        holidaysWorked: c.holidaysWorked
      },
      hours: {
        totalWorkMins: k.totalWorkMins,
        overtimeMins: k.overtimeMins,
        shortfallMins: k.shortfallMins,
        avgWorkMins: k.avgWorkMins,
        daysWithHours: k.daysWithHours,
        // Clock times this supervisor entered by hand in the period (nobody approves them)
        startTimesEntered: k.startTimesEntered || 0,
        finishTimesEntered: k.finishTimesEntered || 0
      },
      // A supervisor's period: records refused, and rounds due on her floors that were not done.
      ...(data.supervisorWork ? { supervisorWork: data.supervisorWork } : {}),
      punctuality: { lateDays: k.lateDays, earlyOutDays: k.earlyOutDays },
      cleaning: data.cleaning,
      tickets: data.tickets,
      leave: data.leave,
      trends: data.trends,
      days: data.days
    };
  }

  // ── Individual attendance report (JSON) ──
  fastify.get('/attendance/report/individual', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { id, workerId, type, from, to } = request.query;

    const employeeId = id || workerId;
    if (!employeeId || !isUuid(employeeId)) {
      return reply.code(400).send({ error: 'A valid worker id is required' });
    }
    const range = validateIndividualRange(from, to, reply);
    if (!range) return;

    if (!(await ensureAttendanceEnabled(orgId, reply))) return;

    const report = await buildIndividualReport(
      orgId, employeeId, type === 'supervisor' ? 'supervisor' : 'worker', from, to
    );
    if (!report) return reply.code(404).send({ error: 'Employee not found' });

    return report;
  });

  // ── Individual attendance report (PDF) ──
  fastify.get('/attendance/report/individual/pdf', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { id, workerId, type, from, to } = request.query;

    const employeeId = id || workerId;
    if (!employeeId || !isUuid(employeeId)) {
      return reply.code(400).send({ error: 'A valid worker id is required' });
    }
    const range = validateIndividualRange(from, to, reply);
    if (!range) return;

    if (!(await ensureAttendanceEnabled(orgId, reply))) return;

    const report = await buildIndividualReport(
      orgId, employeeId, type === 'supervisor' ? 'supervisor' : 'worker', from, to
    );
    if (!report) return reply.code(404).send({ error: 'Employee not found' });
    // Person kept in newValue, not entityId: Employee 360 reads rows by the worker's id as attendance edits.
    audit({ ...auditCtx(request), action: 'attendance_individual_pdf_exported', newValue: { from, to, employeeId, type: type === 'supervisor' ? 'supervisor' : 'worker' } });

    let reportSignatories = [];
    try {
      reportSignatories = await getOrgReportSignatories(prisma, orgId);
    } catch (err) {
      request.log && request.log.warn({ err, orgId }, 'attendance.report.individual.pdf.signatories.load_failed');
      reportSignatories = [];
    }

    const org = await prisma.organization.findFirst({ where: { id: orgId }, select: { name: true } });
    const buffer = await renderIndividualAttendancePdf(report, org?.name || 'Organization', reportSignatories);

    const safeName = (report.employee.name || 'employee').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    const filename = 'attendance-' + safeName + '-' + from + '-to-' + to + '.pdf';

    return reply
      .type('application/pdf')
      .header('Content-Disposition', 'attachment; filename="' + filename + '"')
      .send(buffer);
  });

  // ── Supervisor self-attendance: find or create linked Worker record ──
  fastify.get('/attendance/my-worker', async (request) => {
    const orgId = request.user.orgId;
    const userId = request.user.id;
    const { date, shift } = request.query || {};

    // Fetch full user details
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true, phone: true, employeeId: true, department: true, designation: true, gender: true, bloodGroup: true, dateOfBirth: true, dateOfJoin: true, address: true, aadharNo: true }
    });
    if (!user) return { worker: null };

    // First try: find Worker linked to this User
    let worker = await prisma.worker.findFirst({
      where: { linkedUserId: userId, orgId, isActive: true },
      select: { id: true, name: true, employeeId: true, workShiftId: true }
    });

    // Fallback: match by phone/email/name (for backward compat)
    if (!worker) {
      const conditions = [];
      if (user.phone) conditions.push({ phone: user.phone });
      if (user.email) conditions.push({ email: user.email });
      if (user.name) conditions.push({ name: user.name });
      if (conditions.length) {
        worker = await prisma.worker.findFirst({
          where: { orgId, isActive: true, OR: conditions },
          select: { id: true, name: true, employeeId: true, workShiftId: true }
        });
        // Link it if found but not yet linked
        if (worker) {
          await prisma.worker.update({ where: { id: worker.id }, data: { linkedUserId: userId, type: 'SUPERVISOR' } }).catch(() => {});
        }
      }
    }

    // Auto-create linked Worker if no match found
    if (!worker) {
      worker = await prisma.worker.create({
        data: {
          orgId, linkedUserId: userId, type: 'SUPERVISOR',
          name: user.name, phone: user.phone, email: user.email,
          employeeId: user.employeeId, department: user.department,
          designation: user.designation || 'Supervisor',
          gender: user.gender, bloodGroup: user.bloodGroup,
          dateOfBirth: user.dateOfBirth, dateOfJoin: joinDate(user.dateOfJoin),
          address: user.address, aadharNo: user.aadharNo
        },
        select: { id: true, name: true, employeeId: true }
      });
    }

    // Check if already marked for selected day/shift (defaults to today in IST).
    // When no shift is provided we deliberately look across ALL shift buckets so
    // any existing attendance (admin-marked LEAVE/HALF_DAY in MORNING, supervisor
    // self-marked PRESENT in GENERAL, etc.) is surfaced. Order by updatedAt desc
    // so the freshest row wins when multiple buckets exist for the same date —
    // this is what every consumer (scan screen, attendance page, dashboard)
    // expects: "what is this supervisor's *current* status today?".
    const dateStr = (typeof date === 'string' && isValidDateStr(date)) ? date : getISTDateStr();
    const dateObj = new Date(dateStr + 'T00:00:00Z');
    const where = { orgId, workerId: worker.id, date: dateObj };
    if (shift && VALID_SHIFTS.includes(shift)) where.shift = shift;

    const existing = await prisma.attendance.findFirst({
      where,
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true, status: true, shift: true, photoUrl: true,
        halfDayType: true, note: true, source: true,
        workShiftId: true,
        workShift: { select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true } },
        updatedAt: true
      }
    });

    return { worker, attendance: existing || null };
  });

  // ── Today's attendance overview (for dashboard) ──
  fastify.get('/attendance/today', async (request) => {
    const orgId = request.user.orgId;
    const today = new Date(getISTDateStr() + 'T00:00:00Z');

    const records = await prisma.attendance.findMany({
      where: { orgId, date: today },
      select: { workerId: true, status: true, worker: { select: { type: true } } }
    });

    const totalWorkers = await prisma.worker.count({ where: { orgId, isActive: true, type: 'WORKER' } });
    const totalSupervisors = await prisma.worker.count({ where: { orgId, isActive: true, type: 'SUPERVISOR' } });

    // Deduplicate across shifts: per worker, keep most-favorable status
    const PRIO = SHARED_STATUS_PRIO; // shared: services/attendance-calendar.js
    const workerBest = {};
    for (const r of records) {
      const cur = workerBest[r.workerId];
      if (!cur || (PRIO[r.status] || 0) > (PRIO[cur] || 0)) {
        workerBest[r.workerId] = r.status;
      }
    }

    const stats = { present: 0, absent: 0, leave: 0, halfDay: 0, marked: 0 };
    const supStats = { present: 0, absent: 0, leave: 0, halfDay: 0, marked: 0 };
    const workerTypeMap = {};
    for (const r of records) workerTypeMap[r.workerId] = r.worker?.type;
    for (const [wid, status] of Object.entries(workerBest)) {
      const isSup = workerTypeMap[wid] === 'SUPERVISOR';
      const target = isSup ? supStats : stats;
      if (status === 'PRESENT') target.present++;
      else if (status === 'ABSENT') target.absent++;
      else if (status === 'LEAVE') target.leave++;
      else if (status === 'HALF_DAY') target.halfDay++;
      target.marked++;
      // Also count in overall stats
      if (isSup) {
        if (status === 'PRESENT') stats.present++;
        else if (status === 'ABSENT') stats.absent++;
        else if (status === 'LEAVE') stats.leave++;
        else if (status === 'HALF_DAY') stats.halfDay++;
        stats.marked++;
      }
    }
    stats.unmarked = Math.max(0, (totalWorkers + totalSupervisors) - stats.marked);
    stats.totalWorkers = totalWorkers + totalSupervisors;
    supStats.unmarked = Math.max(0, totalSupervisors - supStats.marked);
    supStats.totalSupervisors = totalSupervisors;

    return { ...stats, supervisors: supStats };
  });

  // ── Floors with rostered workers (for attendance dropdowns) ──
  fastify.get('/attendance/floors', async (request) => {
    const orgId = request.user.orgId;
    const { date, shift } = request.query;
    const isAdmin = request.user.role !== 'SUPERVISOR';

    // Get roster data for the date/shift. An admin always gets one day (today in India when no
    // date is given), never every roster in history (bug A18).
    const rosterWhere = { orgId };
    if (date && isValidDateStr(date)) rosterWhere.date = new Date(date + 'T00:00:00Z');
    else if (isAdmin) rosterWhere.date = new Date(getISTDateStr() + 'T00:00:00Z');
    if (shift && VALID_SHIFTS.includes(shift)) rosterWhere.shift = shift;
    if (!isAdmin) rosterWhere.supervisorId = request.user.id;

    const rosters = await prisma.dutyRoster.findMany({
      where: rosterWhere,
      select: {
        id: true,
        locationId: true,
        supervisorId: true,
        location: {
          select: { id: true, name: true, type: true, parent: { select: { name: true } } }
        },
        supervisor: { select: { name: true } },
        _count: { select: { workers: true } },
        workers: isAdmin && { select: { workerId: true } } // admin list: each worker once per floor
      },
      orderBy: [{ location: { parent: { name: 'asc' } } }, { location: { name: 'asc' } }]
    });

    // Build roster map keyed by locationId (aggregate across supervisors and rounds): each
    // supervisor and each worker counted once per floor (bug A18)
    const rosterByLoc = {};
    for (const r of rosters) {
      if (!rosterByLoc[r.locationId]) {
        rosterByLoc[r.locationId] = { supervisors: new Map(), workerIds: new Set() };
      }
      rosterByLoc[r.locationId].supervisors.set(r.supervisorId, r.supervisor.name);
      for (const w of r.workers || []) rosterByLoc[r.locationId].workerIds.add(w.workerId);
    }

    // For admin: get floor-level locations (direct children of buildings) grouped by building
    if (isAdmin) {
      // Step 1: get all top-level buildings
      const buildings = await prisma.location.findMany({
        where: { orgId, isActive: true, parentId: null },
        select: { id: true, name: true },
        orderBy: { name: 'asc' }
      });

      // Step 2: get floor-level locations (direct children of buildings)
      const buildingIds = buildings.map(b => b.id);
      const floorLocations = await prisma.location.findMany({
        where: { orgId, isActive: true, parentId: { in: buildingIds } },
        select: { id: true, name: true, type: true, parentId: true },
        orderBy: { name: 'asc' }
      });

      // Build building name map
      const buildingMap = {};
      for (const b of buildings) buildingMap[b.id] = b.name;

      // Group floors by building
      const groups = [];
      for (const b of buildings) {
        const bFloors = floorLocations.filter(f => f.parentId === b.id);
        if (!bFloors.length) continue;
        groups.push({
          building: b.name,
          floors: bFloors.map(f => {
            const info = rosterByLoc[f.id];
            return {
              id: f.id,
              name: f.name,
              type: f.type,
              supervisorName: info ? [...info.supervisors.values()].join(', ') : null,
              workerCount: info ? info.workerIds.size : 0
            };
          })
        });
      }

      return { groups };
    }

    // For supervisor: only rostered floors
    return {
      floors: rosters.map(r => ({
        id: r.location.id,
        rosterId: r.id,
        name: r.location.name,
        type: r.location.type,
        parentName: r.location.parent?.name || null,
        supervisorName: r.supervisor.name,
        workerCount: r._count.workers
      }))
    };
  });

  // ── PUT /shift-config — Admin updates shift times + lunch config ──
  fastify.put('/shift-config', { preHandler: [requireRole('ADMIN')] }, async (request, reply) => {
    const orgId = request.user.orgId;
    const schema = z.object({
      shifts: z.array(z.object({
        shift: z.enum(['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL']),
        startHour: z.number().int().min(0).max(23),
        startMin: z.number().int().min(0).max(59).default(0),
        endHour: z.number().int().min(0).max(23),
        endMin: z.number().int().min(0).max(59).default(0),
        isActive: z.boolean().default(true),
        lunchStartHour: z.number().int().min(0).max(23).nullable().optional(),
        lunchStartMin: z.number().int().min(0).max(59).nullable().optional(),
        lunchDurationMins: z.number().int().min(15).max(120).nullable().optional(),
        breaks: z.array(z.object({
          name: z.string().min(1).max(50),
          startHour: z.number().int().min(0).max(23),
          startMin: z.number().int().min(0).max(59).default(0),
          durationMins: z.number().int().min(5).max(120)
        })).max(5).nullable().optional(),
        graceMinutes: z.number().int().min(0).max(60).default(10),
        autoDeductBreaks: z.boolean().default(true)
      })).min(1).max(5)
    });

    const { shifts } = schema.parse(request.body);

    // ── Overlap validation ──
    // Cleaning rounds (MORNING/AFTERNOON/EVENING/NIGHT) must occupy disjoint
    // windows on a 24-hour timeline. Touching boundaries (e.g. Morning ends
    // 11:00, Afternoon starts 11:00) are allowed because end is exclusive.
    // Wrap-around shifts (e.g. Night 22:00 → 06:00) are split into two
    // intervals before comparison. GENERAL is a catch-all bucket with no
    // window of its own — exclude it from the check.
    //
    // Without this guard, getExpectedShiftFromConfig() can mis-bucket a
    // cleaning submission and the server returns SHIFT_MISMATCH 400 to
    // supervisors in the field.
    const SHIFT_LABELS = { MORNING: 'Morning', AFTERNOON: 'Afternoon', EVENING: 'Evening', NIGHT: 'Night', GENERAL: 'General' };
    const toIntervals = (s) => {
      const start = s.startHour * 60 + s.startMin;
      const end = s.endHour * 60 + s.endMin;
      if (start === end) return []; // zero-length window — nothing to enforce
      if (end > start) return [[start, end]];
      return [[start, 1440], [0, end]]; // wraps midnight
    };
    const overlap = (a, b) => a[0] < b[1] && b[0] < a[1];
    const cleaningShifts = shifts.filter(s => s.shift !== 'GENERAL' && s.isActive !== false);
    for (let i = 0; i < cleaningShifts.length; i++) {
      for (let j = i + 1; j < cleaningShifts.length; j++) {
        const a = cleaningShifts[i];
        const b = cleaningShifts[j];
        const ai = toIntervals(a);
        const bi = toIntervals(b);
        for (const x of ai) {
          for (const y of bi) {
            if (overlap(x, y)) {
              const pad = (n) => (n < 10 ? '0' + n : '' + n);
              const fmt = (s) => pad(s.startHour) + ':' + pad(s.startMin) + '–' + pad(s.endHour) + ':' + pad(s.endMin);
              return reply.code(400).send({
                error: 'SHIFT_OVERLAP',
                message: `${SHIFT_LABELS[a.shift]} (${fmt(a)}) overlaps with ${SHIFT_LABELS[b.shift]} (${fmt(b)}). Cleaning rounds must occupy disjoint time windows.`,
                shifts: [a.shift, b.shift]
              });
            }
          }
        }
      }
    }

    const results = [];
    for (const s of shifts) {
      const { shift, ...updateFields } = s;
      const result = await prisma.shiftConfig.upsert({
        where: { orgId_shift: { orgId, shift } },
        create: { orgId, shift, ...updateFields },
        update: updateFields
      });
      results.push(result);
    }

    // The cleaning check must use the new times at once (bug C2)
    forgetRoundTimes(orgId);

    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'shift_config_updated',
        entityType: 'ShiftConfig',
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: { shifts: shifts.map(s => ({ shift: s.shift, startHour: s.startHour, startMin: s.startMin, endHour: s.endHour, endMin: s.endMin })) }
      }
    }).catch(() => {});

    return results;
  });

  // ── Get active work shifts (supervisor-accessible) ──
  fastify.get('/attendance/work-shifts', async (request) => {
    const orgId = request.user.orgId;
    const [shifts, defaultWorkShiftId] = await Promise.all([
      prisma.workShift.findMany({
        where: { orgId, isActive: true },
        select: {
          id: true, name: true, startHour: true, startMin: true,
          endHour: true, endMin: true, breaks: true, graceMinutes: true, autoDeductBreaks: true
        },
        orderBy: [{ startHour: 'asc' }, { startMin: 'asc' }]
      }),
      resolveOrgDefaultWorkShiftId(orgId)
    ]);
    const effectiveDefaultWorkShiftId = shifts.some(s => s.id === defaultWorkShiftId)
      ? defaultWorkShiftId
      : null;
    return {
      shifts: shifts.map(s => ({ ...s, isDefault: effectiveDefaultWorkShiftId === s.id })),
      defaultWorkShiftId: effectiveDefaultWorkShiftId
    };
  });

  // ── Assign/clear a worker's WorkShift from supervisor attendance context ──
  fastify.post('/attendance/worker-shift', async (request, reply) => {
    const orgId = request.user.orgId;
    const schema = z.object({
      rosterId: z.string().uuid(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      workerId: z.string().uuid(),
      workShiftId: z.string().uuid().nullable().optional()
    });
    let data;
    try {
      data = schema.parse(request.body);
    } catch (err) {
      auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', {
        reason: 'schema_validation_failed',
        issues: err && err.issues ? err.issues.map(i => ({ path: i.path, message: i.message })) : undefined
      });
      throw err;
    }
    if (!isValidDateStr(data.date)) {
      auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', { reason: 'invalid_date', workerId: data.workerId, date: data.date, shift: data.shift }, data.workerId);
      return reply.code(400).send({ error: 'Invalid date' });
    }

    const dateObj = new Date(data.date + 'T00:00:00Z');
    const roster = await prisma.dutyRoster.findFirst({
      where: { id: data.rosterId, orgId, date: dateObj, shift: data.shift },
      select: { id: true, supervisorId: true }
    });
    if (!roster) {
      auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', { reason: 'roster_not_found', rosterId: data.rosterId, workerId: data.workerId }, data.workerId);
      return reply.code(404).send({ error: 'Roster not found' });
    }
    if (request.user.role === 'SUPERVISOR' && roster.supervisorId !== request.user.id) {
      auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', { reason: 'forbidden_roster_access', rosterId: data.rosterId, workerId: data.workerId }, data.workerId);
      return reply.code(403).send({ error: 'Not your roster' });
    }

    const rosterWorker = await prisma.dutyRosterWorker.findFirst({
      where: { rosterId: data.rosterId, workerId: data.workerId },
      select: { id: true }
    });
    if (!rosterWorker) {
      auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', { reason: 'worker_not_in_roster', rosterId: data.rosterId, workerId: data.workerId }, data.workerId);
      return reply.code(400).send({ error: 'Worker is not in this roster' });
    }

    const worker = await prisma.worker.findFirst({
      where: { id: data.workerId, orgId, isActive: true },
      select: {
        id: true,
        name: true,
        workShiftId: true,
        workShift: { select: { id: true, name: true } }
      }
    });
    if (!worker) {
      auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', { reason: 'worker_not_found', rosterId: data.rosterId, workerId: data.workerId }, data.workerId);
      return reply.code(404).send({ error: 'Worker not found or inactive' });
    }

    const existingAtt = await prisma.attendance.findFirst({
      where: { orgId, workerId: data.workerId, date: dateObj, shift: data.shift },
      select: { id: true, markedById: true, source: true, workShiftId: true }
    });

    let ws = null;
    if (data.workShiftId) {
      ws = await prisma.workShift.findFirst({
        where: { id: data.workShiftId, orgId, isActive: true },
        select: { id: true, name: true }
      });
      if (!ws) {
        auditFailure(request, 'attendance_worker_shift_update_failed', 'Worker', { reason: 'work_shift_not_found', rosterId: data.rosterId, workerId: data.workerId, workShiftId: data.workShiftId }, data.workerId);
        return reply.code(404).send({ error: 'Work shift not found' });
      }
    }

    await prisma.worker.update({
      where: { id: data.workerId },
      data: { workShiftId: data.workShiftId || null }
    });

    const crossActorUpdate = !!(existingAtt && existingAtt.markedById && existingAtt.markedById !== request.user.id);

    audit({
      ...auditCtx(request),
      action: 'worker_work_shift_updated_by_supervisor',
      entityType: 'Worker',
      entityId: data.workerId,
      oldValue: {
        rosterId: data.rosterId,
        date: data.date,
        shift: data.shift,
        workShiftId: worker.workShiftId || null,
        workShiftName: worker.workShift?.name || null,
        existingAttendanceId: existingAtt?.id || null,
        existingAttendanceSource: existingAtt?.source || null,
        existingAttendanceMarkedById: existingAtt?.markedById || null
      },
      newValue: {
        rosterId: data.rosterId,
        date: data.date,
        shift: data.shift,
        workShiftId: data.workShiftId || null,
        workShiftName: ws?.name || null,
        crossActorUpdate
      }
    });

    return { success: true, workerId: data.workerId, workShiftId: data.workShiftId || null, workShiftName: ws?.name || null };
  });

  // ── Correct wrong worker selection by moving attendance to another worker ──
  fastify.post('/attendance/correct-worker', async (request, reply) => {
    const orgId = request.user.orgId;
    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      rosterId: z.string().uuid().optional(),
      fromWorkerId: z.string().uuid(),
      toWorkerId: z.string().uuid(),
      reason: z.string().min(3).max(300)
    });
    let data;
    try {
      data = schema.parse(request.body);
    } catch (err) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', {
        reason: 'schema_validation_failed',
        issues: err && err.issues ? err.issues.map(i => ({ path: i.path, message: i.message })) : undefined
      });
      throw err;
    }
    if (data.fromWorkerId === data.toWorkerId) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'same_source_target_worker', fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId, date: data.date, shift: data.shift });
      return reply.code(400).send({ error: 'Source and target worker cannot be same' });
    }
    if (!isValidDateStr(data.date)) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'invalid_date', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
      return reply.code(400).send({ error: 'Invalid date' });
    }

    const dateObj = new Date(data.date + 'T00:00:00Z');
    if (request.user.role === 'SUPERVISOR' && !data.rosterId) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'missing_roster_for_supervisor', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
      return reply.code(400).send({ error: 'rosterId is required for supervisor correction' });
    }
    if (data.rosterId) {
      const roster = await prisma.dutyRoster.findFirst({
        where: { id: data.rosterId, orgId, date: dateObj, shift: data.shift },
        select: { id: true, supervisorId: true }
      });
      if (!roster) {
        auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'roster_not_found', rosterId: data.rosterId, date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
        return reply.code(404).send({ error: 'Roster not found' });
      }
      if (request.user.role === 'SUPERVISOR' && roster.supervisorId !== request.user.id) {
        auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'forbidden_roster_access', rosterId: data.rosterId, date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
        return reply.code(403).send({ error: 'Not your roster' });
      }

      const inRoster = await prisma.dutyRosterWorker.findMany({
        where: { rosterId: data.rosterId, workerId: { in: [data.fromWorkerId, data.toWorkerId] } },
        select: { workerId: true }
      });
      const inSet = new Set(inRoster.map(r => r.workerId));
      if (!inSet.has(data.fromWorkerId) || !inSet.has(data.toWorkerId)) {
        auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'workers_not_in_roster', rosterId: data.rosterId, date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
        return reply.code(400).send({ error: 'Both workers must belong to selected roster' });
      }
    }

    const [fromWorker, toWorker] = await Promise.all([
      prisma.worker.findFirst({ where: { id: data.fromWorkerId, orgId, isActive: true }, select: { id: true, name: true } }),
      prisma.worker.findFirst({ where: { id: data.toWorkerId, orgId, isActive: true }, select: { id: true, name: true } })
    ]);
    if (!fromWorker || !toWorker) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'worker_not_found_or_inactive', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
      return reply.code(404).send({ error: 'Worker not found or inactive' });
    }

    const sourceAtt = await prisma.attendance.findFirst({
      where: { orgId, workerId: data.fromWorkerId, date: dateObj, shift: data.shift },
      select: {
        id: true, status: true, halfDayType: true, note: true, photoUrl: true, photoHash: true,
        source: true, locationId: true, fraudFlags: true, workShiftId: true, markedById: true,
        createdAt: true, updatedAt: true
      }
    });
    if (!sourceAtt) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'source_attendance_not_found', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
      return reply.code(404).send({ error: 'Source attendance not found' });
    }

    const targetAtt = await prisma.attendance.findFirst({
      where: { orgId, workerId: data.toWorkerId, date: dateObj, shift: data.shift },
      select: { id: true, status: true }
    });
    if (targetAtt) {
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'target_attendance_exists', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId, targetAttendanceId: targetAtt.id });
      return reply.code(409).send({ error: 'Target worker already has attendance for this date/shift' });
    }

    let moved;
    try {
      moved = await prisma.$transaction(async (tx) => {
        const sourcePunches = await tx.timePunch.findMany({
          where: { orgId, workerId: data.fromWorkerId, date: dateObj, shift: data.shift },
          select: { id: true, note: true, photoUrl: true, photoHash: true, punchType: true, markedById: true }
        });
        const targetPunches = await tx.timePunch.findMany({
          where: { orgId, workerId: data.toWorkerId, date: dateObj, shift: data.shift },
          select: { id: true }
        });
        if (targetPunches.length) {
          throw Object.assign(new Error('Target worker already has punch records for this date/shift'), { code: 'TARGET_PUNCH_EXISTS' });
        }

        const correctedNote = [
          sourceAtt.note || '',
          'Correction: moved from ' + fromWorker.name + ' to ' + toWorker.name + ' by supervisor. Reason: ' + data.reason
        ].filter(Boolean).join(' | ');

        const movedAtt = await tx.attendance.update({
          where: { id: sourceAtt.id },
          data: {
            workerId: data.toWorkerId,
            markedById: request.user.id,
            note: correctedNote,
            workShiftId: sourceAtt.workShiftId || null
          },
          select: { id: true }
        });

        for (const punch of sourcePunches) {
          const punchNote = [
            punch.note || '',
            'Correction moved from ' + fromWorker.name + ' to ' + toWorker.name + '. Reason: ' + data.reason
          ].filter(Boolean).join(' | ');
          await tx.timePunch.update({
            where: { id: punch.id },
            data: {
              workerId: data.toWorkerId,
              markedById: request.user.id,
              note: punchNote
            }
          });
        }

        return {
          attendanceId: movedAtt.id,
          movedPunchIds: sourcePunches.map(p => p.id),
          movedPunchCount: sourcePunches.length,
          movedPunchTypes: sourcePunches.map(p => p.punchType),
          hadPunchPhotos: sourcePunches.some(p => !!p.photoUrl),
          hadAttendancePhoto: !!sourceAtt.photoUrl
        };
      });
    } catch (err) {
      if (err && err.code === 'TARGET_PUNCH_EXISTS') {
        auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'target_punch_exists', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId });
        return reply.code(409).send({ error: 'Target worker already has punch records for this date/shift' });
      }
      auditFailure(request, 'attendance_worker_correction_failed', 'Attendance', { reason: 'transaction_failed', date: data.date, shift: data.shift, fromWorkerId: data.fromWorkerId, toWorkerId: data.toWorkerId, message: err && err.message ? err.message : 'Unknown error' });
      throw err;
    }

    audit({
      ...auditCtx(request),
      action: 'attendance_worker_corrected',
      entityType: 'Attendance',
      entityId: moved.attendanceId,
      oldValue: {
        attendanceId: sourceAtt.id,
        workerId: data.fromWorkerId,
        workerName: fromWorker.name,
        status: sourceAtt.status,
        source: sourceAtt.source,
        markedById: sourceAtt.markedById || null,
        workShiftId: sourceAtt.workShiftId || null,
        hadAttendancePhoto: !!sourceAtt.photoUrl,
        createdAt: sourceAtt.createdAt,
        updatedAt: sourceAtt.updatedAt
      },
      newValue: {
        attendanceId: moved.attendanceId,
        date: data.date,
        shift: data.shift,
        fromWorkerId: data.fromWorkerId,
        fromWorkerName: fromWorker.name,
        toWorkerId: data.toWorkerId,
        toWorkerName: toWorker.name,
        reason: data.reason,
        movedPunchCount: moved.movedPunchCount,
        movedPunchIds: moved.movedPunchIds,
        movedPunchTypes: moved.movedPunchTypes,
        hadPunchPhotos: moved.hadPunchPhotos,
        hadAttendancePhoto: moved.hadAttendancePhoto,
        crossActorCorrection: !!(sourceAtt.markedById && sourceAtt.markedById !== request.user.id)
      }
    });

    return { success: true, attendanceId: moved.attendanceId, movedPunchCount: moved.movedPunchCount };
  });

  // ── Get present workers for a date (supervisor-accessible, for cleaning flow) ──
  fastify.get('/attendance/present-workers', async (request, reply) => {
    const orgId = request.user.orgId;
    const { date, locationId } = request.query;
    if (!date || !isValidDateStr(date)) {
      return reply.code(400).send({ error: 'Valid date parameter required (YYYY-MM-DD)' });
    }

    if (locationId) {
      const location = await prisma.location.findFirst({
        where: { id: locationId, orgId, isActive: true },
        select: { id: true }
      });
      if (!location) {
        return reply.code(404).send({ error: 'Location not found' });
      }
    }

    const dateObj = new Date(date + 'T00:00:00Z');
    const where = { orgId, date: dateObj, status: 'PRESENT' };

    if (locationId) {
      const rosters = await prisma.dutyRoster.findMany({
        where: { orgId, date: dateObj, locationId },
        select: { workers: { select: { workerId: true } } }
      });
      const rosterWorkerIds = [];
      for (const r of rosters) {
        for (const rw of r.workers) rosterWorkerIds.push(rw.workerId);
      }
      const uniqueRosterWorkerIds = [...new Set(rosterWorkerIds)];

      // Marked on this floor, or added to this floor's roster by any supervisor today (a worker
      // is marked once a day and shows on every floor they were added to; owner 2026-12-07).
      where.OR = [{ locationId }];
      if (uniqueRosterWorkerIds.length > 0) {
        where.OR.push({ workerId: { in: uniqueRosterWorkerIds } });
      }
    }

    const records = await prisma.attendance.findMany({
      where,
      select: {
        // type: the cleaning form lists a supervisor's own record but does not tick it (W3)
        worker: { select: { id: true, name: true, employeeId: true, type: true } }
      }
    });
    // Deduplicate by worker ID
    const seen = new Set();
    const workers = [];
    for (const r of records) {
      if (!seen.has(r.worker.id)) {
        seen.add(r.worker.id);
        workers.push(r.worker);
      }
    }
    return { workers };
  });
}

module.exports = attendanceRoutes;
