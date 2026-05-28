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
const { normalizeReportSignatories, drawReportSignatories } = require('../lib/report-signatories');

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
  // We must temporarily zero the bottom margin while drawing — otherwise
  // PDFKit will auto-insert a new blank page because the y coordinate falls
  // inside the bottom-margin guard band (this caused the 6 blank pages bug).
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const origBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 22;
    const left = doc.page.margins.left;
    const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const halfW = innerW / 2;
    doc.fontSize(7).font('Helvetica').fillColor('#94a3b8');
    doc.text(orgName, left, y, { width: halfW, align: 'left', lineBreak: false });
    doc.text('Page ' + (i + 1) + ' of ' + range.count, left + halfW, y,
      { width: halfW, align: 'right', lineBreak: false });
    doc.page.margins.bottom = origBottom;
  }
}

// ── Chart primitives ───────────────────────────────────────────────────────

function barChart(doc, data, opts) {
  // Simple vertical-bar chart inside the current text flow.
  // data: [{ label, value }]  opts: { height, color, yLabel }
  if (!data || !data.length) {
    doc.fillColor('#94a3b8').font('Helvetica-Oblique').fontSize(8)
      .text('No data to chart.', doc.page.margins.left, doc.y);
    doc.moveDown(0.4);
    return;
  }
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const height = (opts && opts.height) || 110;
  const color = (opts && opts.color) || '#2563eb';
  const labelH = 14;
  const valueH = 10;
  const totalH = height + labelH + valueH + 6;
  ensureSpace(doc, totalH + 6);

  const top = doc.y;
  const left = doc.page.margins.left;
  const chartBottom = top + height;
  const barCount = data.length;
  const gap = barCount > 30 ? 1 : (barCount > 15 ? 2 : 4);
  const barW = Math.max(2, (innerW - gap * (barCount - 1)) / barCount);
  const maxVal = Math.max(1, ...data.map(d => Number(d.value) || 0));

  // Baseline
  doc.moveTo(left, chartBottom).lineTo(left + innerW, chartBottom)
    .lineWidth(0.5).strokeColor('#cbd5e1').stroke();

  // Bars + value labels
  for (let i = 0; i < data.length; i++) {
    const v = Number(data[i].value) || 0;
    const h = (v / maxVal) * (height - 4);
    const x = left + i * (barW + gap);
    const y = chartBottom - h;
    doc.rect(x, y, barW, h).fillColor(color).fill();
    // value label above bar (only if bar is wide enough or count is small)
    if (barCount <= 20) {
      doc.fillColor('#475569').font('Helvetica').fontSize(6)
        .text(String(v), x, y - valueH, { width: barW, align: 'center', lineBreak: false });
    }
  }

  // X labels — only show every Nth label to avoid overlap.
  const labelStride = Math.max(1, Math.ceil(barCount / 12));
  for (let i = 0; i < data.length; i++) {
    if (i % labelStride !== 0 && i !== data.length - 1) continue;
    const x = left + i * (barW + gap);
    doc.fillColor('#475569').font('Helvetica').fontSize(6)
      .text(String(data[i].label), x - 8, chartBottom + 2,
        { width: barW + 16, align: 'center', lineBreak: false });
  }

  doc.y = chartBottom + labelH + 6;
  doc.fillColor('#0f172a');
}

function stackedBar(doc, segments, opts) {
  // Horizontal stacked bar — used for status breakdowns (attendance, tickets).
  // segments: [{ label, value, color }]
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const height = (opts && opts.height) || 18;
  const legendH = 14;
  const totalH = height + legendH + 8;
  ensureSpace(doc, totalH);

  const total = segments.reduce((s, x) => s + (Number(x.value) || 0), 0);
  const top = doc.y;
  const left = doc.page.margins.left;

  if (total <= 0) {
    doc.rect(left, top, innerW, height).fillColor('#e2e8f0').fill();
    doc.fillColor('#94a3b8').font('Helvetica-Oblique').fontSize(7)
      .text('No data', left, top + 5, { width: innerW, align: 'center', lineBreak: false });
    doc.y = top + height + 8;
    doc.fillColor('#0f172a');
    return;
  }

  let cursor = left;
  for (const seg of segments) {
    const v = Number(seg.value) || 0;
    if (v <= 0) continue;
    const w = (v / total) * innerW;
    doc.rect(cursor, top, w, height).fillColor(seg.color).fill();
    if (w > 22) {
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7)
        .text(String(v), cursor, top + 5, { width: w, align: 'center', lineBreak: false });
    }
    cursor += w;
  }

  // Legend row
  let lx = left;
  const ly = top + height + 4;
  doc.font('Helvetica').fontSize(7);
  for (const seg of segments) {
    const txt = seg.label + ': ' + (seg.value || 0);
    doc.rect(lx, ly + 1, 8, 8).fillColor(seg.color).fill();
    doc.fillColor('#334155').text(txt, lx + 12, ly, { lineBreak: false });
    lx += 12 + doc.widthOfString(txt) + 14;
    if (lx > left + innerW - 60) { lx = left; doc.y = ly + 12; }
  }

  doc.y = top + height + legendH + 6;
  doc.fillColor('#0f172a');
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
    prisma.organization.findFirst({
      where: { id: orgId },
      select: { name: true, reportSignatories: true }
    }),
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

  // Shift progress (today): how many scheduled vs completed per shift.
  let shiftProgress = null;
  try {
    const [schedules, todayRecs] = await Promise.all([
      prisma.cleaningSchedule.findMany({
        where: { orgId, isActive: true },
        select: { locationId: true, shifts: true }
      }),
      prisma.cleaningRecord.findMany({
        where: { orgId, cleanedAt: { gte: todayStart, lte: todayEnd } },
        select: { locationId: true, shift: true }
      })
    ]);
    const completed = new Set(todayRecs.map(r => r.locationId + '|' + r.shift));
    const req = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    const done = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    for (const s of schedules) {
      for (const sh of s.shifts) {
        req[sh] = (req[sh] || 0) + 1;
        if (completed.has(s.locationId + '|' + sh)) done[sh] = (done[sh] || 0) + 1;
      }
    }
    shiftProgress = { req, done };
  } catch (_) { /* optional */ }

  // Overdue cleanings today (locations × shifts whose window has passed without a record).
  let overdueToday = 0;
  try {
    if (shiftProgress) {
      // Coarse approximation: required − done across all shifts. Accurate enough
      // for a one-line KPI; the dashboard endpoint does the time-window filtering.
      const reqTotal = Object.values(shiftProgress.req).reduce((s, n) => s + n, 0);
      const doneTotal = Object.values(shiftProgress.done).reduce((s, n) => s + n, 0);
      overdueToday = Math.max(0, reqTotal - doneTotal);
    }
  } catch (_) { /* optional */ }

  // Problem locations: combine ticket count + flagged count per location across the period.
  let problemLocations = [];
  try {
    const ticketGroups = await prisma.ticket.groupBy({
      by: ['locationId'],
      where: { orgId, createdAt: { gte: fromDate, lte: toDate }, locationId: { not: null } },
      _count: true
    });
    const ticketByLoc = new Map(ticketGroups.map(g => [g.locationId, g._count]));
    problemLocations = locations.map(l => {
      const flagged = l.cleaningRecords.filter(r => r.status === 'FLAGGED').length;
      const tickets = ticketByLoc.get(l.id) || 0;
      const score = flagged * 2 + tickets;
      return {
        name: (l.parent ? l.parent.name + ' → ' : '') + safe(l.name, 28),
        type: l.type,
        flagged,
        tickets,
        score
      };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score);
  } catch (_) { /* optional */ }

  return {
    orgName: org?.name || 'Organization',
    signatories: normalizeReportSignatories(org?.reportSignatories || []),
    activeWorkers,
    activeSupervisors,
    activeLocations,
    cleaningInPeriod,
    cleaningToday,
    openTickets,
    ticketsInPeriod,
    overdueCount,
    overdueToday,
    trendRows,
    workerRows,
    supervisorRows,
    locationRows,
    ticketStatusGroups,
    ticketPriorityGroups,
    attendanceGroups,
    shiftProgress,
    problemLocations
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

  // 2. Cleaning Trend — bar chart + table.
  sectionHeader(doc, '2. Cleaning Trend (Daily)');
  // Sort chronologically (ascending) for the chart, dates compressed to MM-DD.
  const trendAsc = (data.trendRows || []).map(r => ({
    date: typeof r.date === 'string' ? r.date.slice(0, 10) : new Date(r.date).toISOString().slice(0, 10),
    count: Number(r.count) || 0
  })).sort((a, b) => a.date.localeCompare(b.date));
  barChart(doc, trendAsc.map(r => ({ label: r.date.slice(5), value: r.count })), {
    height: 110, color: '#2563eb'
  });
  // Also include a compact table (most recent first) for raw values.
  const trendDesc = trendAsc.slice().reverse();
  renderTable(doc, [
    { key: 'date', label: 'Date', width: 2 },
    { key: 'count', label: 'Cleanings', width: 1, align: 'right' }
  ], trendDesc, { maxRows: 14 });

  // 3. Today's Shift Progress.
  sectionHeader(doc, '3. Today\u2019s Shift Progress');
  if (data.shiftProgress) {
    const sp = data.shiftProgress;
    const order = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];
    const progressRows = order
      .filter(k => (sp.req[k] || 0) > 0)
      .map(k => {
        const req = sp.req[k] || 0;
        const done = sp.done[k] || 0;
        const pct = req > 0 ? Math.round((done / req) * 100) : 0;
        return { shift: k, required: req, completed: done, percent: pct + '%' };
      });
    if (progressRows.length) {
      // Chart by % done per shift.
      barChart(doc, progressRows.map(r => ({ label: r.shift.slice(0, 3), value: parseInt(r.percent) })), {
        height: 80, color: '#0ea5e9'
      });
      renderTable(doc, [
        { key: 'shift', label: 'Shift', width: 2 },
        { key: 'required', label: 'Required', width: 1, align: 'right' },
        { key: 'completed', label: 'Completed', width: 1, align: 'right' },
        { key: 'percent', label: 'Done %', width: 1, align: 'right' }
      ], progressRows);
      doc.fontSize(7).font('Helvetica-Oblique').fillColor('#94a3b8')
        .text('Overdue (required \u2212 completed) so far today: ' + data.overdueToday);
      doc.fillColor('#0f172a');
    } else {
      doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
        .text('No active cleaning schedules configured.');
      doc.fillColor('#0f172a');
    }
  } else {
    doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
      .text('Shift progress data not available.');
    doc.fillColor('#0f172a');
  }

  // 4. Top Workers.
  sectionHeader(doc, '4. Worker Performance');
  renderTable(doc, [
    { key: 'name', label: 'Name', width: 3 },
    { key: 'employeeId', label: 'Emp ID', width: 1.2 },
    { key: 'cleanings', label: 'Cleanings', width: 1, align: 'right' },
    { key: 'flagged', label: 'Flagged', width: 1, align: 'right' },
    { key: 'score', label: 'Score', width: 1, align: 'right' }
  ], data.workerRows, { maxRows: 30 });

  // 5. Supervisor Activity.
  sectionHeader(doc, '5. Supervisor Activity');
  renderTable(doc, [
    { key: 'name', label: 'Name', width: 2.2 },
    { key: 'email', label: 'Email', width: 3 },
    { key: 'records', label: 'Cleanings Logged', width: 1.4, align: 'right' }
  ], data.supervisorRows, { maxRows: 25 });

  // 6. Top Locations.
  sectionHeader(doc, '6. Location Activity');
  renderTable(doc, [
    { key: 'name', label: 'Location', width: 3.5 },
    { key: 'type', label: 'Type', width: 1.2 },
    { key: 'cleanings', label: 'Cleanings', width: 1, align: 'right' },
    { key: 'flagged', label: 'Flagged', width: 1, align: 'right' }
  ], data.locationRows, { maxRows: 30 });

  // 7. Problem Locations (flagged cleanings + tickets).
  sectionHeader(doc, '7. Problem Locations');
  if (data.problemLocations && data.problemLocations.length) {
    renderTable(doc, [
      { key: 'name', label: 'Location', width: 3.5 },
      { key: 'type', label: 'Type', width: 1.2 },
      { key: 'flagged', label: 'Flagged', width: 1, align: 'right' },
      { key: 'tickets', label: 'Tickets', width: 1, align: 'right' },
      { key: 'score', label: 'Risk', width: 1, align: 'right' }
    ], data.problemLocations, { maxRows: 20 });
  } else {
    doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
      .text('No problem locations in this period \u2014 nothing flagged or ticketed.');
    doc.fillColor('#0f172a');
  }

  // 8. Tickets summary — stacked bar + breakdown tables.
  sectionHeader(doc, '8. Tickets Summary');
  const statusRows = (data.ticketStatusGroups || []).map(g => ({
    status: g.status, count: g._count
  }));
  const priorityRows = (data.ticketPriorityGroups || []).map(g => ({
    priority: g.priority, count: g._count
  }));
  const ticketColors = {
    OPEN: '#ef4444', IN_PROGRESS: '#f59e0b', RESOLVED: '#10b981', CLOSED: '#64748b'
  };
  if (statusRows.length) {
    stackedBar(doc, statusRows.map(r => ({
      label: r.status, value: r.count, color: ticketColors[r.status] || '#94a3b8'
    })), { height: 16 });
  }
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#334155').text('By Status');
  doc.moveDown(0.15);
  renderTable(doc, [
    { key: 'status', label: 'Status', width: 2 },
    { key: 'count', label: 'Count', width: 1, align: 'right' }
  ], statusRows);
  doc.moveDown(0.3);
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#334155').text('By Priority');
  doc.moveDown(0.15);
  renderTable(doc, [
    { key: 'priority', label: 'Priority', width: 2 },
    { key: 'count', label: 'Count', width: 1, align: 'right' }
  ], priorityRows);

  // 9. Attendance summary — stacked bar + table.
  sectionHeader(doc, '9. Attendance Summary');
  if (!data.attendanceGroups || data.attendanceGroups.length === 0) {
    doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
      .text('Attendance data not available for the selected period.');
    doc.fillColor('#0f172a');
  } else {
    const attColors = {
      PRESENT: '#10b981', HALF_DAY: '#f59e0b', LEAVE: '#3b82f6', ABSENT: '#ef4444'
    };
    stackedBar(doc, data.attendanceGroups.map(g => ({
      label: g.status, value: g._count, color: attColors[g.status] || '#94a3b8'
    })), { height: 16 });
    const attRows = data.attendanceGroups.map(g => ({ status: g.status, count: g._count }));
    renderTable(doc, [
      { key: 'status', label: 'Status', width: 2 },
      { key: 'count', label: 'Records', width: 1, align: 'right' }
    ], attRows);
  }

  // 10. Sign-off block (admin-configurable per organization).
  sectionHeader(doc, '10. Sign-off');
  if (!drawReportSignatories(doc, data.signatories, { title: 'Authorized Signatories' })) {
    doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
      .text('No signatories configured. Admin can set them from dashboard/analytics export settings.');
    doc.fillColor('#0f172a');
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

  // Get organization-level signatories used in exported PDFs.
  fastify.get('/reports/signatories', async (request, reply) => {
    try {
      const orgId = request.user.orgId;
      const org = await prisma.organization.findFirst({
        where: { id: orgId },
        select: { reportSignatories: true }
      });
      return { signatories: normalizeReportSignatories(org?.reportSignatories || []) };
    } catch (err) {
      request.log.error({ err }, 'reports.signatories.get failed');
      return reply.code(500).send({ error: 'SIGNATORIES_FETCH_FAILED', message: 'Failed to load signatories' });
    }
  });

  // Update organization-level signatories used in exported PDFs.
  fastify.put('/reports/signatories', async (request, reply) => {
    try {
      const orgId = request.user.orgId;
      const body = request.body || {};
      if (!Array.isArray(body.signatories)) {
        return reply.code(400).send({ error: 'INVALID_SIGNATORIES', message: 'signatories must be an array' });
      }
      const signatories = normalizeReportSignatories(body.signatories);
      await prisma.organization.update({
        where: { id: orgId },
        data: { reportSignatories: signatories }
      });
      return { ok: true, signatories };
    } catch (err) {
      request.log.error({ err }, 'reports.signatories.put failed');
      return reply.code(500).send({ error: 'SIGNATORIES_SAVE_FAILED', message: 'Failed to save signatories' });
    }
  });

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
