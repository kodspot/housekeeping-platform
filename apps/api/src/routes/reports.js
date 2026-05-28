'use strict';

// Reports — comprehensive PDF exports across the platform.
//
// Single endpoint `GET /reports/full` returns an organization-wide multi-section
// PDF combining: Overview KPIs, Cleaning Trend, Top Workers, Supervisor activity,
// Top Locations, Tickets summary, and Attendance summary.
//
// Designed to be future-proof: each section is rendered by an independent
// `render*Section` helper. Adding a new section = write one helper + one call
// in the main handler. No coupling to any other route — all queries are
// self-contained and read-only.

const PDFDocument = require('pdfkit');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istNow() { return new Date(Date.now() + IST_OFFSET_MS); }
function istToday() { return istNow().toISOString().split('T')[0]; }
function istDayStart(dateStr) { return new Date(dateStr + 'T00:00:00+05:30'); }
function istDayEnd(dateStr) { return new Date(dateStr + 'T23:59:59.999+05:30'); }

function fmtDateIN(d) {
  if (!d) return '—';
  try {
    return new Date(d).toLocaleDateString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata'
    });
  } catch (_) { return String(d).slice(0, 10); }
}

function fmtDateTimeIN(d) {
  if (!d) return '—';
  try {
    return new Date(d).toLocaleString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata'
    });
  } catch (_) { return String(d); }
}

function safe(str, max) {
  if (str == null) return '';
  const s = String(str);
  if (max && s.length > max) return s.slice(0, max - 1) + '…';
  return s;
}

// ── PDF rendering primitives ───────────────────────────────────────────────

function ensureSpace(doc, needed) {
  // doc.page.margins is set at construction time.
  const bottom = doc.page.height - doc.page.margins.bottom;
  if (doc.y + needed > bottom) doc.addPage();
}

function sectionHeader(doc, title) {
  ensureSpace(doc, 36);
  doc.moveDown(0.6);
  doc.fontSize(12).font('Helvetica-Bold').fillColor('#0f172a').text(title);
  const y = doc.y + 2;
  doc.moveTo(doc.page.margins.left, y)
    .lineTo(doc.page.width - doc.page.margins.right, y)
    .lineWidth(0.6).strokeColor('#cbd5e1').stroke();
  doc.moveDown(0.5);
  doc.fillColor('#0f172a');
}

function kpiGrid(doc, items) {
  // Render KPI cards in 3 columns per row.
  const cols = 3;
  const gap = 8;
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const cardW = (innerW - gap * (cols - 1)) / cols;
  const cardH = 44;

  let i = 0;
  while (i < items.length) {
    ensureSpace(doc, cardH + 6);
    const rowY = doc.y;
    for (let c = 0; c < cols && i < items.length; c++, i++) {
      const x = doc.page.margins.left + c * (cardW + gap);
      const item = items[i];
      doc.roundedRect(x, rowY, cardW, cardH, 6)
        .lineWidth(0.6).strokeColor('#e2e8f0').fillColor('#f8fafc').fillAndStroke();
      doc.fillColor('#475569').font('Helvetica').fontSize(7.5)
        .text(item.label, x + 8, rowY + 6, { width: cardW - 16, lineBreak: false });
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(15)
        .text(String(item.value), x + 8, rowY + 18, { width: cardW - 16, lineBreak: false });
      if (item.sub) {
        doc.fillColor('#64748b').font('Helvetica').fontSize(7)
          .text(item.sub, x + 8, rowY + 34, { width: cardW - 16, lineBreak: false });
      }
    }
    doc.y = rowY + cardH + 6;
  }
  doc.fillColor('#0f172a');
}

function renderTable(doc, columns, rows, opts) {
  // Render a simple bordered table.
  // columns: [{ key, label, width (fraction of innerW), align? }]
  // rows: array of objects. opts.maxRows limits output.
  opts = opts || {};
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const totalW = columns.reduce((s, c) => s + c.width, 0);
  const colWs = columns.map(c => (c.width / totalW) * innerW);

  const headerH = 16;
  const rowH = opts.rowH || 14;
  const padding = 4;

  function drawHeader() {
    ensureSpace(doc, headerH + rowH);
    const y = doc.y;
    let x = doc.page.margins.left;
    doc.rect(doc.page.margins.left, y, innerW, headerH)
      .fillColor('#1e293b').fill();
    for (let i = 0; i < columns.length; i++) {
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8)
        .text(columns[i].label, x + padding, y + 4, {
          width: colWs[i] - padding * 2,
          align: columns[i].align || 'left',
          lineBreak: false
        });
      x += colWs[i];
    }
    doc.y = y + headerH;
    doc.fillColor('#0f172a');
  }

  drawHeader();
  if (!rows.length) {
    const y = doc.y;
    doc.rect(doc.page.margins.left, y, innerW, rowH)
      .lineWidth(0.4).strokeColor('#e2e8f0').stroke();
    doc.fillColor('#94a3b8').font('Helvetica-Oblique').fontSize(8)
      .text('No data for this period.', doc.page.margins.left + padding, y + 3, {
        width: innerW - padding * 2, align: 'center', lineBreak: false
      });
    doc.y = y + rowH;
    doc.fillColor('#0f172a');
    return;
  }

  const limit = opts.maxRows ? Math.min(rows.length, opts.maxRows) : rows.length;
  for (let r = 0; r < limit; r++) {
    if (doc.y + rowH > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    const bg = r % 2 === 0 ? '#ffffff' : '#f8fafc';
    doc.rect(doc.page.margins.left, y, innerW, rowH).fillColor(bg).fill();
    doc.rect(doc.page.margins.left, y, innerW, rowH)
      .lineWidth(0.3).strokeColor('#e2e8f0').stroke();
    let x = doc.page.margins.left;
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const raw = rows[r][col.key];
      const val = raw == null ? '—' : String(raw);
      doc.fillColor('#0f172a').font('Helvetica').fontSize(8)
        .text(val, x + padding, y + 3, {
          width: colWs[i] - padding * 2,
          align: col.align || 'left',
          lineBreak: false,
          ellipsis: true
        });
      x += colWs[i];
    }
    doc.y = y + rowH;
  }

  if (rows.length > limit) {
    const y = doc.y;
    doc.fillColor('#64748b').font('Helvetica-Oblique').fontSize(7)
      .text('… and ' + (rows.length - limit) + ' more row(s) not shown.',
        doc.page.margins.left, y + 2, { width: innerW, align: 'right', lineBreak: false });
    doc.y = y + 12;
  }
  doc.fillColor('#0f172a');
}

function addFooter(doc, orgName) {
  // Footer on each page: org name + page X of Y.
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const y = doc.page.height - 28;
    doc.fontSize(7).font('Helvetica').fillColor('#94a3b8')
      .text(orgName, doc.page.margins.left, y, {
        width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
        align: 'left', lineBreak: false
      });
    doc.text('Page ' + (i + 1) + ' of ' + range.count, doc.page.margins.left, y, {
      width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
      align: 'right', lineBreak: false
    });
  }
}

// ── Data gatherers (read-only) ─────────────────────────────────────────────

async function gatherReportData(orgId, fromDate, toDate) {
  const todayStr = istToday();
  const todayStart = istDayStart(todayStr);
  const todayEnd = istDayEnd(todayStr);

  // Top-level counts in parallel.
  const [
    org,
    activeWorkers,
    activeSupervisors,
    activeLocations,
    cleaningInPeriod,
    cleaningToday,
    openTickets,
    ticketsInPeriod,
    overdueCount
  ] = await Promise.all([
    prisma.organization.findFirst({ where: { id: orgId }, select: { name: true } }),
    prisma.worker.count({ where: { orgId, isActive: true, type: 'WORKER' } }),
    prisma.user.count({ where: { orgId, role: 'SUPERVISOR', isActive: true } }),
    prisma.location.count({ where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } } }),
    prisma.cleaningRecord.count({ where: { orgId, cleanedAt: { gte: fromDate, lte: toDate } } }),
    prisma.cleaningRecord.count({ where: { orgId, cleanedAt: { gte: todayStart, lte: todayEnd } } }),
    prisma.ticket.count({ where: { orgId, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
    prisma.ticket.count({ where: { orgId, createdAt: { gte: fromDate, lte: toDate } } }),
    prisma.cleaningRecord.count({ where: { orgId, status: 'FLAGGED', cleanedAt: { gte: fromDate, lte: toDate } } })
  ]);

  // Daily cleaning trend across the period (capped at 31 rows displayed).
  const trendRows = await prisma.$queryRaw`
    SELECT DATE("cleanedAt" AT TIME ZONE 'Asia/Kolkata') as date, COUNT(*)::int as count
    FROM "CleaningRecord"
    WHERE "orgId"::text = ${orgId}
      AND "cleanedAt" >= ${fromDate}
      AND "cleanedAt" <= ${toDate}
    GROUP BY DATE("cleanedAt" AT TIME ZONE 'Asia/Kolkata')
    ORDER BY date DESC
  `;

  // Top workers by cleaning count + flag count in period.
  const workersWithRecords = await prisma.worker.findMany({
    where: { orgId, isActive: true, type: 'WORKER' },
    select: {
      id: true, name: true, employeeId: true,
      cleaningRecords: {
        where: { cleanedAt: { gte: fromDate, lte: toDate } },
        select: { id: true, status: true }
      }
    }
  });
  const workerRows = workersWithRecords.map(w => {
    const total = w.cleaningRecords.length;
    const flagged = w.cleaningRecords.filter(r => r.status === 'FLAGGED').length;
    return {
      name: safe(w.name, 32),
      employeeId: w.employeeId || '—',
      cleanings: total,
      flagged,
      score: total - flagged * 3
    };
  }).filter(r => r.cleanings > 0).sort((a, b) => b.score - a.score || b.cleanings - a.cleanings);

  // Supervisor activity in period.
  const supervisors = await prisma.user.findMany({
    where: { orgId, role: 'SUPERVISOR', isActive: true },
    select: {
      id: true, name: true, email: true,
      cleaningRecords: {
        where: { cleanedAt: { gte: fromDate, lte: toDate } },
        select: { id: true }
      }
    }
  });
  const supervisorRows = supervisors.map(s => ({
    name: safe(s.name, 28),
    email: safe(s.email, 32),
    records: s.cleaningRecords.length
  })).sort((a, b) => b.records - a.records);

  // Top locations by cleaning count.
  const locations = await prisma.location.findMany({
    where: { orgId, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } },
    select: {
      id: true, name: true, type: true,
      parent: { select: { name: true } },
      cleaningRecords: {
        where: { cleanedAt: { gte: fromDate, lte: toDate } },
        select: { id: true, status: true }
      }
    }
  });
  const locationRows = locations.map(l => {
    const total = l.cleaningRecords.length;
    const flagged = l.cleaningRecords.filter(r => r.status === 'FLAGGED').length;
    return {
      name: (l.parent ? l.parent.name + ' → ' : '') + safe(l.name, 28),
      type: l.type,
      cleanings: total,
      flagged
    };
  }).filter(r => r.cleanings > 0).sort((a, b) => b.cleanings - a.cleanings);

  // Ticket breakdown.
  let ticketStatusGroups = [];
  let ticketPriorityGroups = [];
  try {
    [ticketStatusGroups, ticketPriorityGroups] = await Promise.all([
      prisma.ticket.groupBy({
        by: ['status'],
        where: { orgId, createdAt: { gte: fromDate, lte: toDate } },
        _count: true
      }),
      prisma.ticket.groupBy({
        by: ['priority'],
        where: { orgId, createdAt: { gte: fromDate, lte: toDate } },
        _count: true
      })
    ]);
  } catch (_) { /* schema variations — gracefully degrade */ }

  // Attendance summary in period (gracefully degrade if table absent).
  let attendanceGroups = [];
  try {
    attendanceGroups = await prisma.attendance.groupBy({
      by: ['status'],
      where: { orgId, date: { gte: fromDate, lte: toDate } },
      _count: true
    });
  } catch (_) { /* attendance optional */ }

  return {
    orgName: org?.name || 'Organization',
    activeWorkers,
    activeSupervisors,
    activeLocations,
    cleaningInPeriod,
    cleaningToday,
    openTickets,
    ticketsInPeriod,
    overdueCount,
    trendRows,
    workerRows,
    supervisorRows,
    locationRows,
    ticketStatusGroups,
    ticketPriorityGroups,
    attendanceGroups
  };
}

// ── PDF assembly ───────────────────────────────────────────────────────────

function buildReportPDF(data, fromStr, toStr) {
  const doc = new PDFDocument({
    size: 'A4',
    bufferPages: true,
    margins: { top: 48, bottom: 48, left: 40, right: 40 }
  });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const ready = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  // Title block.
  doc.fontSize(18).font('Helvetica-Bold').fillColor('#0f172a')
    .text('Organization Report', { align: 'center' });
  doc.moveDown(0.2);
  doc.fontSize(11).font('Helvetica').fillColor('#475569')
    .text(data.orgName, { align: 'center' });
  doc.moveDown(0.2);
  const periodLine = fromStr === toStr
    ? 'Period: ' + fmtDateIN(fromStr)
    : 'Period: ' + fmtDateIN(fromStr) + '  →  ' + fmtDateIN(toStr);
  doc.fontSize(9).fillColor('#64748b').text(periodLine, { align: 'center' });
  doc.fontSize(8).fillColor('#94a3b8')
    .text('Generated: ' + fmtDateTimeIN(new Date()) + ' IST', { align: 'center' });
  doc.moveDown(0.6);

  // 1. Overview KPIs.
  sectionHeader(doc, '1. Overview');
  kpiGrid(doc, [
    { label: 'Active Workers', value: data.activeWorkers },
    { label: 'Active Supervisors', value: data.activeSupervisors },
    { label: 'Active Locations', value: data.activeLocations },
    { label: 'Cleanings (Period)', value: data.cleaningInPeriod, sub: 'Today: ' + data.cleaningToday },
    { label: 'Open Tickets (Now)', value: data.openTickets, sub: 'New in period: ' + data.ticketsInPeriod },
    { label: 'Flagged Cleanings', value: data.overdueCount, sub: 'In selected period' }
  ]);

  // 2. Cleaning Trend.
  sectionHeader(doc, '2. Cleaning Trend (Daily)');
  const trend = (data.trendRows || []).map(r => ({
    date: typeof r.date === 'string' ? r.date.slice(0, 10) : new Date(r.date).toISOString().slice(0, 10),
    count: r.count
  }));
  renderTable(doc, [
    { key: 'date', label: 'Date', width: 2 },
    { key: 'count', label: 'Cleanings', width: 1, align: 'right' }
  ], trend, { maxRows: 31 });

  // 3. Top Workers.
  sectionHeader(doc, '3. Worker Performance');
  renderTable(doc, [
    { key: 'name', label: 'Name', width: 3 },
    { key: 'employeeId', label: 'Emp ID', width: 1.2 },
    { key: 'cleanings', label: 'Cleanings', width: 1, align: 'right' },
    { key: 'flagged', label: 'Flagged', width: 1, align: 'right' },
    { key: 'score', label: 'Score', width: 1, align: 'right' }
  ], data.workerRows, { maxRows: 25 });

  // 4. Supervisor Activity.
  sectionHeader(doc, '4. Supervisor Activity');
  renderTable(doc, [
    { key: 'name', label: 'Name', width: 2.2 },
    { key: 'email', label: 'Email', width: 3 },
    { key: 'records', label: 'Cleanings Logged', width: 1.4, align: 'right' }
  ], data.supervisorRows, { maxRows: 20 });

  // 5. Top Locations.
  sectionHeader(doc, '5. Location Activity');
  renderTable(doc, [
    { key: 'name', label: 'Location', width: 3.5 },
    { key: 'type', label: 'Type', width: 1.2 },
    { key: 'cleanings', label: 'Cleanings', width: 1, align: 'right' },
    { key: 'flagged', label: 'Flagged', width: 1, align: 'right' }
  ], data.locationRows, { maxRows: 25 });

  // 6. Tickets summary.
  sectionHeader(doc, '6. Tickets Summary');
  const statusRows = (data.ticketStatusGroups || []).map(g => ({
    status: g.status, count: g._count
  }));
  const priorityRows = (data.ticketPriorityGroups || []).map(g => ({
    priority: g.priority, count: g._count
  }));
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#334155').text('By Status');
  renderTable(doc, [
    { key: 'status', label: 'Status', width: 2 },
    { key: 'count', label: 'Count', width: 1, align: 'right' }
  ], statusRows);
  doc.moveDown(0.3);
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#334155').text('By Priority');
  renderTable(doc, [
    { key: 'priority', label: 'Priority', width: 2 },
    { key: 'count', label: 'Count', width: 1, align: 'right' }
  ], priorityRows);

  // 7. Attendance summary (optional).
  sectionHeader(doc, '7. Attendance Summary');
  if (!data.attendanceGroups || data.attendanceGroups.length === 0) {
    doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
      .text('Attendance data not available for the selected period.');
  } else {
    const attRows = data.attendanceGroups.map(g => ({ status: g.status, count: g._count }));
    renderTable(doc, [
      { key: 'status', label: 'Status', width: 2 },
      { key: 'count', label: 'Records', width: 1, align: 'right' }
    ], attRows);
  }

  // Footer on every page.
  addFooter(doc, data.orgName);

  doc.end();
  return ready;
}

// ── Route ──────────────────────────────────────────────────────────────────

async function reportsRoutes(fastify, _opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // GET /reports/full?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Returns an organization-wide multi-section PDF.
  fastify.get('/reports/full', async (request, reply) => {
    try {
      const orgId = request.user.orgId;
      const todayStr = istToday();
      const toStr = (request.query.to && /^\d{4}-\d{2}-\d{2}$/.test(request.query.to))
        ? request.query.to : todayStr;
      // Default lookback: 30 days.
      let fromStr;
      if (request.query.from && /^\d{4}-\d{2}-\d{2}$/.test(request.query.from)) {
        fromStr = request.query.from;
      } else {
        const d = new Date(istDayStart(toStr).getTime() - 29 * 86400000);
        fromStr = new Date(d.getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
      }
      if (fromStr > toStr) {
        return reply.code(400).send({ error: 'INVALID_RANGE', message: 'from must be on or before to' });
      }

      const fromDate = istDayStart(fromStr);
      const toDate = istDayEnd(toStr);

      const data = await gatherReportData(orgId, fromDate, toDate);
      const buffer = await buildReportPDF(data, fromStr, toStr);

      const filename = 'organization-report-' + fromStr + '-to-' + toStr + '.pdf';
      return reply
        .type('application/pdf')
        .header('Content-Disposition', 'attachment; filename="' + filename + '"')
        .header('Cache-Control', 'no-store')
        .send(buffer);
    } catch (err) {
      request.log.error({ err }, 'reports.full failed');
      return reply.code(500).send({ error: 'REPORT_FAILED', message: 'Failed to generate report' });
    }
  });
}

module.exports = reportsRoutes;
