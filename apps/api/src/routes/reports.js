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
const { heavyGate } = require('../lib/heavy-gate');
const { getFromR2 } = require('../lib/r2');
const { safeErrorMessage, safeStackFrames } = require('../lib/redact');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { normalizeReportSignatories, drawReportSignatories } = require('../lib/report-signatories');
// Single authority for effective attendance — see services/attendance-calendar.js
const { getEffectiveAttendance } = require('../services/attendance-calendar');
const { getReportActivity } = require('../services/report-activity');
const { vacantRounds } = require('../services/room-vacancy');
const { weeklyRounds } = require('../services/weekly-rounds');
const { orgRoundTimes, roundState, todaysRounds } = require('../services/round-times');
const sharp = require('sharp');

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

function fmtInt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Math.round(v).toLocaleString('en-IN');
}

function resetCursorX(doc) {
  doc.x = doc.page.margins.left;
}

function extractR2KeyFromImagePath(imagePath) {
  if (!imagePath || typeof imagePath !== 'string') return null;
  let key = imagePath.trim();
  if (key.startsWith('/images/')) key = key.slice(8);
  if (!key.startsWith('uploads/')) return null;
  return key;
}

async function streamBodyToBuffer(body) {
  if (!body) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body.transformToByteArray === 'function') {
    const bytes = await body.transformToByteArray();
    return Buffer.from(bytes);
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  return null;
}

async function loadOrgLogoBuffer(logoPath, log) {
  const key = extractR2KeyFromImagePath(logoPath);
  if (!key) return null;
  try {
    const response = await getFromR2(key);
    const rawBuffer = await streamBodyToBuffer(response && response.Body);
    if (!rawBuffer || !rawBuffer.length) return null;
    // Convert to PNG so PDFKit can reliably embed uploaded logos (uploads are often WebP).
    return await sharp(rawBuffer)
      .rotate()
      .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
      .png({ quality: 92 })
      .toBuffer();
  } catch (err) {
    // The report is still made, without the logo.
    log.warn({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'report logo could not be loaded');
    return null;
  }
}

function buildReportReference(orgName, generatedAt) {
  const prefix = (String(orgName || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 4) || 'ORG');
  const stamp = generatedAt.toISOString().replace(/[-:TZ.]/g, '').slice(0, 12);
  return 'HKR-' + prefix + '-' + stamp;
}

// ── PDF rendering primitives ───────────────────────────────────────────────

function ensureSpace(doc, needed) {
  const bottom = doc.page.height - doc.page.margins.bottom;
  if (doc.y + needed > bottom) {
    doc.addPage();
  }
  resetCursorX(doc);
}

function sectionHeader(doc, title) {
  resetCursorX(doc);
  ensureSpace(doc, 36);
  doc.moveDown(0.6);
  resetCursorX(doc);
  doc.fontSize(12).font('Helvetica-Bold').fillColor('#0f172a')
    .text(title, doc.page.margins.left, doc.y, {
      width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
      align: 'left'
    });
  const y = doc.y + 2;
  doc.moveTo(doc.page.margins.left, y)
    .lineTo(doc.page.width - doc.page.margins.right, y)
    .lineWidth(0.6).strokeColor('#cbd5e1').stroke();
  doc.moveDown(0.5);
  resetCursorX(doc);
  doc.fillColor('#0f172a');
}

function kpiGrid(doc, items) {
  const cols = 3;
  const gap = 10;
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const cardW = (innerW - gap * (cols - 1)) / cols;
  const cardH = 50;

  let i = 0;
  while (i < items.length) {
    ensureSpace(doc, cardH + 6);
    resetCursorX(doc);
    const rowY = doc.y;
    for (let c = 0; c < cols && i < items.length; c++, i++) {
      const x = doc.page.margins.left + c * (cardW + gap);
      const item = items[i];
      const valueText = item.valueText != null
        ? String(item.valueText)
        : (typeof item.value === 'number' ? fmtInt(item.value) : String(item.value || '0'));
      doc.roundedRect(x, rowY, cardW, cardH, 6)
        .lineWidth(0.6).strokeColor('#dbe3ee').fillColor('#f8fafc').fillAndStroke();
      doc.fillColor('#475569').font('Helvetica').fontSize(7.5)
        .text(item.label, x + 8, rowY + 6, { width: cardW - 16, lineBreak: false });
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(15)
        .text(valueText, x + 8, rowY + 19, { width: cardW - 16, lineBreak: false });
      if (item.sub) {
        doc.fillColor('#64748b').font('Helvetica').fontSize(7)
          .text(item.sub, x + 8, rowY + 37, { width: cardW - 16, lineBreak: false });
      }
    }
    doc.y = rowY + cardH + 6;
  }
  resetCursorX(doc);
  doc.fillColor('#0f172a');
}

function renderTable(doc, columns, rows, opts) {
  opts = opts || {};
  resetCursorX(doc);
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const totalW = columns.reduce((s, c) => s + c.width, 0);
  const colWs = columns.map(c => (c.width / totalW) * innerW);

  const headerH = 17;
  const rowH = opts.rowH || 15;
  const padding = 5;

  function drawHeader() {
    ensureSpace(doc, headerH + rowH);
    resetCursorX(doc);
    const y = doc.y;
    let x = doc.page.margins.left;
    doc.rect(doc.page.margins.left, y, innerW, headerH)
      .fillColor('#1d2b42').fill();
    for (let i = 0; i < columns.length; i++) {
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8)
        .text(columns[i].label, x + padding, y + 4.5, {
          width: colWs[i] - padding * 2,
          align: columns[i].align || 'left',
          lineBreak: false
        });
      x += colWs[i];
    }
    doc.y = y + headerH;
    resetCursorX(doc);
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
    resetCursorX(doc);
    doc.fillColor('#0f172a');
    return;
  }

  const limit = opts.maxRows ? Math.min(rows.length, opts.maxRows) : rows.length;
  for (let r = 0; r < limit; r++) {
    if (doc.y + rowH > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      drawHeader();
    }
    resetCursorX(doc);
    const y = doc.y;
    const bg = r % 2 === 0 ? '#ffffff' : '#f8fafc';
    doc.rect(doc.page.margins.left, y, innerW, rowH).fillColor(bg).fill();
    doc.rect(doc.page.margins.left, y, innerW, rowH)
      .lineWidth(0.3).strokeColor('#e2e8f0').stroke();
    let x = doc.page.margins.left;
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const raw = rows[r][col.key];
      const maybeFormatted = typeof col.format === 'function' ? col.format(raw, rows[r], r) : raw;
      const val = maybeFormatted == null || maybeFormatted === '' ? '—' : String(maybeFormatted);
      doc.fillColor('#0f172a').font('Helvetica').fontSize(8)
        .text(val, x + padding, y + 3.5, {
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
  resetCursorX(doc);
  doc.fillColor('#0f172a');
}

function addFooter(doc, meta) {
  // Footer on each page: org name + report ref + page X of Y.
  // We must temporarily zero the bottom margin while drawing — otherwise
  // PDFKit will auto-insert a new blank page because the y coordinate falls
  // inside the bottom-margin guard band (this caused the 6 blank pages bug).
  const range = doc.bufferedPageRange();
  const orgName = safe(meta && meta.orgName ? meta.orgName : 'Organization', 64);
  const reportRef = meta && meta.reportRef ? String(meta.reportRef) : '';
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const origBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    const left = doc.page.margins.left;
    const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const topY = 30;
    doc.moveTo(left, topY).lineTo(left + innerW, topY)
      .lineWidth(0.5).strokeColor('#dbe3ee').stroke();

    doc.fontSize(7).font('Helvetica').fillColor('#94a3b8');
    doc.text(orgName, left, 20, { width: innerW * 0.58, align: 'left', lineBreak: false });
    doc.text('Official Housekeeping Report', left + innerW * 0.58, 20, {
      width: innerW * 0.42,
      align: 'right',
      lineBreak: false
    });

    const y = doc.page.height - 22;
    const thirdW = innerW / 3;
    doc.fontSize(7).font('Helvetica').fillColor('#94a3b8');
    doc.text(orgName, left, y, { width: thirdW, align: 'left', lineBreak: false });
    if (reportRef) {
      doc.text('Ref: ' + reportRef, left + thirdW, y, {
        width: thirdW,
        align: 'center',
        lineBreak: false
      });
    }
    doc.text('Page ' + (i + 1) + ' of ' + range.count, left + thirdW * 2, y,
      { width: thirdW, align: 'right', lineBreak: false });

    doc.page.margins.bottom = origBottom;
  }
}

// ── Chart primitives ───────────────────────────────────────────────────────

function barChart(doc, data, opts) {
  opts = opts || {};
  const source = Array.isArray(data) ? data : [];
  if (!source.length) {
    resetCursorX(doc);
    doc.fillColor('#94a3b8').font('Helvetica-Oblique').fontSize(8)
      .text('No data to chart.', doc.page.margins.left, doc.y);
    doc.moveDown(0.4);
    resetCursorX(doc);
    return;
  }

  const maxBars = Math.max(3, opts.maxBars || 28);
  const normalized = source.length > maxBars
    ? source.filter(function (_, idx) {
      // Evenly sample points while keeping first and last markers for readability.
      if (idx === 0 || idx === source.length - 1) return true;
      const stride = Math.ceil(source.length / (maxBars - 2));
      return idx % stride === 0;
    })
    : source;

  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const chartH = opts.height || 110;
  const color = opts.color || '#2563eb';
  const topPad = 6;
  const bottomPad = 17;
  const leftPad = 27;
  const rightPad = 4;
  const totalH = chartH + topPad + bottomPad + 8;
  ensureSpace(doc, totalH);

  const top = doc.y;
  const left = doc.page.margins.left;
  const plotLeft = left + leftPad;
  const plotTop = top + topPad;
  const plotW = Math.max(24, innerW - leftPad - rightPad);
  const plotH = chartH;
  const plotBottom = plotTop + plotH;
  const maxVal = Math.max(1, ...normalized.map(function (d) { return Number(d.value) || 0; }));

  // Horizontal gridlines with compact axis values.
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const ratio = i / ticks;
    const y = plotBottom - ratio * plotH;
    const label = fmtInt(Math.round(ratio * maxVal));
    doc.moveTo(plotLeft, y).lineTo(plotLeft + plotW, y)
      .lineWidth(i === 0 ? 0.7 : 0.35)
      .strokeColor(i === 0 ? '#cbd5e1' : '#e2e8f0')
      .stroke();
    doc.fillColor('#94a3b8').font('Helvetica').fontSize(6.5)
      .text(label, left, y - 3, { width: leftPad - 5, align: 'right', lineBreak: false });
  }

  const barCount = normalized.length;
  const gap = barCount > 24 ? 1.3 : (barCount > 14 ? 2.1 : 3.2);
  const barW = Math.max(2.4, (plotW - gap * (barCount - 1)) / barCount);
  for (let i = 0; i < barCount; i++) {
    const point = normalized[i];
    const value = Number(point.value) || 0;
    const h = (value / maxVal) * plotH;
    const x = plotLeft + i * (barW + gap);
    const y = plotBottom - h;
    doc.rect(x, y, barW, h).fillColor(color).fill();

    if ((opts.showValues !== false) && (barCount <= 18 || barW >= 8)) {
      const valueLabel = fmtInt(value);
      doc.fillColor('#334155').font('Helvetica').fontSize(6)
        .text(valueLabel, x - 6, Math.max(plotTop - 8, y - 8), {
          width: barW + 12,
          align: 'center',
          lineBreak: false
        });
    }
  }

  const labelStride = Math.max(1, Math.ceil(barCount / 10));
  for (let i = 0; i < barCount; i++) {
    if (i % labelStride !== 0 && i !== barCount - 1) continue;
    const label = String(normalized[i].label || '');
    const x = plotLeft + i * (barW + gap);
    doc.fillColor('#475569').font('Helvetica').fontSize(6.2)
      .text(label, x - 10, plotBottom + 2.5, {
        width: barW + 20,
        align: 'center',
        lineBreak: false,
        ellipsis: true
      });
  }

  doc.y = plotBottom + bottomPad;
  resetCursorX(doc);
  doc.fillColor('#0f172a');
}

function stackedBar(doc, segments, opts) {
  opts = opts || {};
  const list = Array.isArray(segments) ? segments : [];
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const height = opts.height || 18;
  const left = doc.page.margins.left;
  const total = list.reduce(function (sum, s) { return sum + (Number(s.value) || 0); }, 0);

  // Estimate legend wrapping to reserve enough space up front.
  doc.font('Helvetica').fontSize(7);
  let lines = 1;
  let lineUsed = 0;
  for (const seg of list) {
    const legendTxt = String(seg.label || 'Unknown') + ': ' + fmtInt(seg.value || 0);
    const itemW = 8 + 4 + doc.widthOfString(legendTxt) + 12;
    if (lineUsed > 0 && lineUsed + itemW > innerW) {
      lines += 1;
      lineUsed = itemW;
    } else {
      lineUsed += itemW;
    }
  }
  ensureSpace(doc, height + 8 + lines * 11 + 6);

  const top = doc.y;
  if (total <= 0) {
    doc.rect(left, top, innerW, height).fillColor('#e2e8f0').fill();
    doc.fillColor('#94a3b8').font('Helvetica-Oblique').fontSize(7)
      .text('No data', left, top + 5, { width: innerW, align: 'center', lineBreak: false });
    doc.y = top + height + 10;
    resetCursorX(doc);
    doc.fillColor('#0f172a');
    return;
  }

  const positiveSegments = list.filter(function (seg) {
    return (Number(seg.value) || 0) > 0;
  });
  let cursor = left;
  for (let i = 0; i < positiveSegments.length; i++) {
    const seg = positiveSegments[i];
    const value = Number(seg.value) || 0;
    const rawW = (value / total) * innerW;
    const w = i === positiveSegments.length - 1 ? (left + innerW - cursor) : rawW;
    doc.rect(cursor, top, w, height).fillColor(seg.color || '#94a3b8').fill();
    if (w >= 24) {
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7)
        .text(fmtInt(value), cursor, top + 5, { width: w, align: 'center', lineBreak: false });
    }
    cursor += w;
  }

  let lx = left;
  let ly = top + height + 4;
  doc.font('Helvetica').fontSize(7);
  for (const seg of list) {
    const legendTxt = String(seg.label || 'Unknown') + ': ' + fmtInt(seg.value || 0);
    const itemW = 8 + 4 + doc.widthOfString(legendTxt) + 12;
    if (lx > left && lx + itemW > left + innerW) {
      lx = left;
      ly += 11;
    }
    doc.rect(lx, ly + 1, 8, 8).fillColor(seg.color || '#94a3b8').fill();
    doc.fillColor('#334155').text(legendTxt, lx + 12, ly, { lineBreak: false });
    lx += itemW;
  }

  doc.y = ly + 12;
  resetCursorX(doc);
  doc.fillColor('#0f172a');
}

function renderTitleBlock(doc, data, fromStr, toStr, meta) {
  const left = doc.page.margins.left;
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  resetCursorX(doc);

  if (meta && meta.logoBuffer) {
    const logoWrapSize = 66;
    const logoSize = 48;
    const lx = left + (innerW - logoWrapSize) / 2;
    const ly = doc.y;
    doc.roundedRect(lx, ly, logoWrapSize, logoWrapSize, 8)
      .lineWidth(0.8).strokeColor('#dbe3ee').fillColor('#ffffff').fillAndStroke();
    try {
      doc.image(meta.logoBuffer, lx + (logoWrapSize - logoSize) / 2, ly + (logoWrapSize - logoSize) / 2, {
        fit: [logoSize, logoSize],
        align: 'center',
        valign: 'center'
      });
    } catch (_) {
      // Ignore logo decode errors and continue with text-only header.
    }
    doc.y = ly + logoWrapSize + 8;
  }

  doc.fontSize(22).font('Helvetica-Bold').fillColor('#0f172a')
    .text('Organization Report', left, doc.y, { width: innerW, align: 'center' });
  doc.moveDown(0.12);

  doc.fontSize(13).font('Helvetica-Bold').fillColor('#334155')
    .text(data.orgName, left, doc.y, { width: innerW, align: 'center' });

  if (data.orgType) {
    doc.moveDown(0.05);
    doc.fontSize(8.3).font('Helvetica').fillColor('#64748b')
      .text('Type: ' + String(data.orgType).toUpperCase(), left, doc.y, { width: innerW, align: 'center' });
  }

  const periodLine = fromStr === toStr
    ? 'Reporting Period: ' + fmtDateIN(fromStr)
    : 'Reporting Period: ' + fmtDateIN(fromStr) + ' to ' + fmtDateIN(toStr);
  doc.moveDown(0.06);
  doc.fontSize(9.5).font('Helvetica').fillColor('#64748b')
    .text(periodLine, left, doc.y, { width: innerW, align: 'center' });

  const generatedAt = meta && meta.generatedAt ? meta.generatedAt : new Date();
  doc.fontSize(8).font('Helvetica').fillColor('#94a3b8')
    .text('Generated: ' + fmtDateTimeIN(generatedAt) + ' IST', left, doc.y + 1, { width: innerW, align: 'center' });

  const cards = [
    { label: 'Document Ref', value: meta && meta.reportRef ? meta.reportRef : '—' },
    { label: 'Prepared On', value: fmtDateTimeIN(generatedAt) + ' IST' },
    { label: 'Classification', value: 'Internal Official Document' }
  ];
  const gap = 9;
  const cardH = 34;
  ensureSpace(doc, cardH + 16);
  const cardY = doc.y + 10;
  const cardW = (innerW - gap * (cards.length - 1)) / cards.length;

  for (let i = 0; i < cards.length; i++) {
    const x = left + i * (cardW + gap);
    const card = cards[i];
    doc.roundedRect(x, cardY, cardW, cardH, 6)
      .lineWidth(0.6).strokeColor('#dbe3ee').fillColor('#f8fafc').fillAndStroke();
    doc.fontSize(7).font('Helvetica').fillColor('#64748b')
      .text(card.label, x + 8, cardY + 6, { width: cardW - 16, lineBreak: false });
    doc.fontSize(8.2).font('Helvetica-Bold').fillColor('#0f172a')
      .text(card.value, x + 8, cardY + 17, { width: cardW - 16, lineBreak: false, ellipsis: true });
  }
  doc.y = cardY + cardH + 8;
  resetCursorX(doc);
}

// ── Data gatherers (read-only) ─────────────────────────────────────────────

// A failed section stays empty, as before, and the error is logged (bug R17). The route passes
// request.log; direct callers (tests) get the console.
async function gatherReportData(orgId, fromDate, toDate, log = { error: (obj, msg) => console.error(msg, obj.reason) }) {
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
      select: {
        name: true,
        type: true,
        logoUrl: true,
        reportSignatories: true
      }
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
  // The column holds UTC without a zone: say so first, then move to India time (bug R14).
  const trendRows = await prisma.$queryRaw`
    SELECT DATE(("cleanedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') as date, COUNT(*)::int as count
    FROM "CleaningRecord"
    WHERE "orgId"::text = ${orgId}
      AND "cleanedAt" >= ${fromDate}
      AND "cleanedAt" <= ${toDate}
    GROUP BY DATE(("cleanedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
    ORDER BY date DESC
  `;

  // Worker, supervisor and location counts, aggregated in SQL (each list is
  // in name order, so the stable sorts below break ties by name).
  const activity = await getReportActivity(prisma, orgId, fromDate, toDate);
  const locationLabel = l => (l.parentName !== null ? l.parentName + ' > ' : '') + safe(l.name, 28); // not an arrow: the PDF font has none (bug R15)

  // Top workers by cleaning count + flag count in period.
  const workerRows = activity.workers.map(w => ({
    name: safe(w.name, 32),
    employeeId: w.employeeId || '—',
    cleanings: w.cleanings,
    flagged: w.flagged,
    score: w.cleanings - w.flagged * 3
  })).filter(r => r.cleanings > 0).sort((a, b) => b.score - a.score || b.cleanings - a.cleanings);

  // Supervisor activity in period.
  const supervisorRows = activity.supervisors.map(s => ({
    name: safe(s.name, 28),
    email: safe(s.email, 32),
    records: s.records
  })).sort((a, b) => b.records - a.records);

  // Top locations by cleaning count.
  const locationRows = activity.locations.map(l => ({
    name: locationLabel(l),
    type: l.type,
    cleanings: l.cleanings,
    flagged: l.flagged
  })).filter(r => r.cleanings > 0).sort((a, b) => b.cleanings - a.cleanings);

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
  } catch (err) { log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.ticketGroups failed'); }

  // Attendance summary in period (gracefully degrade if table absent).
  //
  // Uses the shared effective-attendance interpretation so this report agrees
  // with /attendance/report: ended business days with no record count as
  // ABSENT (R1-R4). The [{ status, _count }] shape is preserved exactly so the
  // PDF rendering below is unchanged.
  let attendanceGroups = [];
  try {
    const eff = await getEffectiveAttendance(orgId, fromDate, toDate);
    attendanceGroups = [
      { status: 'PRESENT', _count: eff.totals.present },
      { status: 'ABSENT', _count: eff.totals.absent },
      { status: 'LEAVE', _count: eff.totals.leave },
      { status: 'HALF_DAY', _count: eff.totals.halfDay }
    ].filter(g => g._count > 0);
  } catch (err) { log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.attendance failed'); }

  // Shift progress (today): how many scheduled vs completed per shift.
  let shiftProgress = null;
  try {
    // Only rounds that have started count today (bug R2); a night round is the night running now (bug N5).
    const times = await orgRoundTimes(prisma, orgId);
    const now = new Date();
    const rounds = todaysRounds(times, now, todayStart);
    const [schedules, todayRecs] = await Promise.all([
      prisma.cleaningSchedule.findMany({
        where: { orgId, isActive: true },
        select: { locationId: true, shifts: true }
      }),
      prisma.cleaningRecord.findMany({
        where: { orgId, extraReason: null, cleanedAt: { gte: rounds.from, lte: todayEnd } }, // an extra cleaning (extraReason set) never counts as the round's cleaning
        select: { locationId: true, shift: true, cleanedAt: true }
      })
    ]);
    const completed = new Set(todayRecs.filter(rounds.counts).map(r => r.locationId + '|' + r.shift));
    const req = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    const done = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    // Vacant rooms: a round is not required when the room was vacant at its start and was
    // not cleaned. No vacancies: { req, done } exactly as before.
    const vac = await vacantRounds(orgId, todayStart, todayEnd);
    const weekly = await weeklyRounds(orgId, todayStart, todayEnd);
    const vacant = { MORNING: 0, AFTERNOON: 0, EVENING: 0, NIGHT: 0, GENERAL: 0 };
    let upcoming = 0;
    for (const s of schedules) {
      for (const sh of s.shifts) {
        const isDone = completed.has(s.locationId + '|' + sh);
        if (!isDone && roundState(times, sh, todayStr, now) === 'upcoming') { upcoming++; continue; }
        if (!isDone && weekly.notDue(s.locationId, todayStr, sh)) continue; // weekly room cleaned this week (bug R4)
        if (!isDone && vac.isVacant(s.locationId, todayStr, sh)) { vacant[sh] = (vacant[sh] || 0) + 1; continue; }
        req[sh] = (req[sh] || 0) + 1;
        if (isDone) done[sh] = (done[sh] || 0) + 1;
      }
    }
    // upcoming: rounds not started yet, only when there are some (the PDF's empty-table line).
    shiftProgress = { req, done, ...(vac.any ? { vacant } : {}), ...(upcoming ? { upcoming } : {}) };
  } catch (err) { log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.shiftProgress failed'); }

  // Overdue cleanings today (locations × shifts whose window has passed without a record).
  let overdueToday = 0;
  try {
    if (shiftProgress) {
      // Rounds that have started and are not done yet (required − done).
      const reqTotal = Object.values(shiftProgress.req).reduce((s, n) => s + n, 0);
      const doneTotal = Object.values(shiftProgress.done).reduce((s, n) => s + n, 0);
      overdueToday = Math.max(0, reqTotal - doneTotal);
    }
  } catch (err) { log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.overdue failed'); }

  // Problem locations: combine ticket count + flagged count per location across the period.
  let problemLocations = [];
  try {
    // Every ticket has a room (locationId is required): a "not null" filter here was
    // refused by Prisma, the error was swallowed and this section was always empty (bug R9).
    const ticketGroups = await prisma.ticket.groupBy({
      by: ['locationId'],
      where: { orgId, createdAt: { gte: fromDate, lte: toDate } },
      _count: true
    });
    const ticketByLoc = new Map(ticketGroups.map(g => [g.locationId, g._count]));
    problemLocations = activity.locations.map(l => {
      const flagged = l.flagged;
      const tickets = ticketByLoc.get(l.id) || 0;
      const score = flagged * 2 + tickets;
      return {
        name: locationLabel(l),
        type: l.type,
        flagged,
        tickets,
        score
      };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score);
  } catch (err) { log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.problemLocations failed'); }

  return {
    orgName: org?.name || 'Organization',
    orgType: org?.type || null,
    orgLogoUrl: org?.logoUrl || null,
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

function buildReportPDF(data, fromStr, toStr, meta) {
  meta = meta || {};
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

  renderTitleBlock(doc, data, fromStr, toStr, meta);

  // 1. Overview KPIs.
  sectionHeader(doc, '1. Overview');
  kpiGrid(doc, [
    { label: 'Active Workers', value: data.activeWorkers },
    { label: 'Active Supervisors', value: data.activeSupervisors },
    { label: 'Active Locations', value: data.activeLocations },
    { label: 'Cleanings (Period)', value: data.cleaningInPeriod, sub: 'Today: ' + fmtInt(data.cleaningToday) },
    { label: 'Open Tickets (Now)', value: data.openTickets, sub: 'New in period: ' + fmtInt(data.ticketsInPeriod) },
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
    { key: 'count', label: 'Cleanings', width: 1, align: 'right', format: fmtInt }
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
        return { shift: k, required: req, completed: done, percentValue: pct, percent: pct + '%' };
      });
    const vacantToday = sp.vacant ? Object.values(sp.vacant).reduce((s, n) => s + n, 0) : 0;
    if (progressRows.length) {
      // Chart by % done per shift.
      barChart(doc, progressRows.map(r => ({ label: r.shift.slice(0, 3), value: r.percentValue })), {
        height: 80,
        color: '#0ea5e9',
        showValues: true,
        maxBars: 10
      });
      renderTable(doc, [
        { key: 'shift', label: 'Shift', width: 2 },
        { key: 'required', label: 'Required', width: 1, align: 'right', format: fmtInt },
        { key: 'completed', label: 'Completed', width: 1, align: 'right', format: fmtInt },
        { key: 'percent', label: 'Done %', width: 1, align: 'right' }
      ], progressRows);
      doc.fontSize(7).font('Helvetica-Oblique').fillColor('#94a3b8')
        .text('Not done yet today (rounds that have started): ' + fmtInt(data.overdueToday));
      if (vacantToday > 0) doc.text('Rounds not required today because the room is vacant (no patient): ' + fmtInt(vacantToday));
      doc.fillColor('#0f172a');
    } else {
      doc.fontSize(8).font('Helvetica-Oblique').fillColor('#94a3b8')
        .text(vacantToday > 0 ? 'No cleaning required today: every scheduled room is vacant (' + fmtInt(vacantToday) + ' rounds).'
          : sp.upcoming ? 'No round has started yet today.' : 'No active cleaning schedules configured.');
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
    { key: 'cleanings', label: 'Cleanings', width: 1, align: 'right', format: fmtInt },
    { key: 'flagged', label: 'Flagged', width: 1, align: 'right', format: fmtInt },
    { key: 'score', label: 'Score', width: 1, align: 'right', format: fmtInt }
  ], data.workerRows, { maxRows: 30 });

  // 5. Supervisor Activity.
  sectionHeader(doc, '5. Supervisor Activity');
  renderTable(doc, [
    { key: 'name', label: 'Name', width: 2.2 },
    { key: 'email', label: 'Email', width: 3 },
    { key: 'records', label: 'Cleanings Logged', width: 1.4, align: 'right', format: fmtInt }
  ], data.supervisorRows, { maxRows: 25 });

  // 6. Top Locations.
  sectionHeader(doc, '6. Location Activity');
  renderTable(doc, [
    { key: 'name', label: 'Location', width: 3.5 },
    { key: 'type', label: 'Type', width: 1.2 },
    { key: 'cleanings', label: 'Cleanings', width: 1, align: 'right', format: fmtInt },
    { key: 'flagged', label: 'Flagged', width: 1, align: 'right', format: fmtInt }
  ], data.locationRows, { maxRows: 30 });

  // 7. Problem Locations (flagged cleanings + tickets).
  sectionHeader(doc, '7. Problem Locations');
  if (data.problemLocations && data.problemLocations.length) {
    renderTable(doc, [
      { key: 'name', label: 'Location', width: 3.5 },
      { key: 'type', label: 'Type', width: 1.2 },
      { key: 'flagged', label: 'Flagged', width: 1, align: 'right', format: fmtInt },
      { key: 'tickets', label: 'Tickets', width: 1, align: 'right', format: fmtInt },
      { key: 'score', label: 'Risk', width: 1, align: 'right', format: fmtInt }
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
    { key: 'count', label: 'Count', width: 1, align: 'right', format: fmtInt }
  ], statusRows);
  doc.moveDown(0.3);
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#334155').text('By Priority');
  doc.moveDown(0.15);
  renderTable(doc, [
    { key: 'priority', label: 'Priority', width: 2 },
    { key: 'count', label: 'Count', width: 1, align: 'right', format: fmtInt }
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
      { key: 'count', label: 'Records', width: 1, align: 'right', format: fmtInt }
    ], attRows);
  }

  // 10. Sign-off block (admin-configurable per organization).
  sectionHeader(doc, '10. Sign-off');
  drawReportSignatories(doc, data.signatories, { title: 'Authorized Signatories' });

  // Footer on every page.
  addFooter(doc, {
    orgName: data.orgName,
    reportRef: meta.reportRef
  });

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
      request.log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.signatories.get failed');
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
      request.log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.signatories.put failed');
      return reply.code(500).send({ error: 'SIGNATORIES_SAVE_FAILED', message: 'Failed to save signatories' });
    }
  });

  // GET /reports/full?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Returns an organization-wide multi-section PDF.
  fastify.get('/reports/full', heavyGate.routeOptions, async (request, reply) => {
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
      if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
        return reply.code(400).send({ error: 'INVALID_RANGE', message: 'Choose dates that exist.' });
      }
      // The longest period, as for the other reports (it had none; the page now offers the
      // period: owner review 29 Dec 2026). One report at a time per hospital is heavyGate's job.
      if ((toDate - fromDate) / 86400000 > 366) { // toDate is the end of its day: 366 days, both ends counted
        return reply.code(400).send({ error: 'INVALID_RANGE', message: 'Choose a period of up to 366 days.' });
      }
      audit({ ...auditCtx(request), action: 'full_report_exported', newValue: { from: fromStr, to: toStr } });

      const data = await gatherReportData(orgId, fromDate, toDate, request.log);
      const generatedAt = new Date();
      const reportRef = buildReportReference(data.orgName, generatedAt);
      const logoBuffer = await loadOrgLogoBuffer(data.orgLogoUrl, request.log);
      const buffer = await buildReportPDF(data, fromStr, toStr, {
        generatedAt,
        reportRef,
        logoBuffer
      });

      const filename = 'organization-report-' + fromStr + '-to-' + toStr + '.pdf';
      return reply
        .type('application/pdf')
        .header('Content-Disposition', 'attachment; filename="' + filename + '"')
        .header('Cache-Control', 'no-store')
        .send(buffer);
    } catch (err) {
      request.log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'reports.full failed');
      return reply.code(500).send({ error: 'REPORT_FAILED', message: 'Failed to generate report' });
    }
  });
}

module.exports = reportsRoutes;
// For the saved-answer test (test/integration/golden-screens.int.test.js).
module.exports.gatherReportData = gatherReportData;
// For test/report-logo-failure-logged.test.js.
module.exports.loadOrgLogoBuffer = loadOrgLogoBuffer;
