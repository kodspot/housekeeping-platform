'use strict';

const DEFAULT_REPORT_SIGNATORIES = Object.freeze([
  { name: '', designation: 'Incharge Housekeeping', signatureLabel: 'Signature' },
  { name: '', designation: 'Coordinator Housekeeping', signatureLabel: 'Signature' },
  { name: '', designation: 'Principal', signatureLabel: 'Signature' }
]);

function normalizeReportSignatories(raw) {
  let list = raw;
  if (!Array.isArray(list)) {
    if (typeof raw === 'string') {
      try { list = JSON.parse(raw); } catch (_) { list = []; }
    } else {
      list = [];
    }
  }

  const out = [];
  for (let i = 0; i < list.length && out.length < 12; i++) {
    const row = list[i] || {};
    const name = String(row.name || '').trim().slice(0, 120);
    const designation = String(row.designation || '').trim().slice(0, 140);
    const signatureLabel = String(row.signatureLabel || '').trim().slice(0, 40);
    if (!name && !designation) continue;
    out.push({
      name,
      designation,
      signatureLabel: signatureLabel || 'Signature'
    });
  }
  return out;
}

function getEffectiveReportSignatories(raw) {
  const normalized = normalizeReportSignatories(raw);
  if (normalized.length) return normalized;
  // Always keep signature spaces available in generated reports, even when
  // an organization has not configured custom signatories yet.
  return DEFAULT_REPORT_SIGNATORIES.map(function (row) {
    return { name: row.name, designation: row.designation, signatureLabel: row.signatureLabel };
  });
}

async function getOrgReportSignatories(prisma, orgId) {
  const org = await prisma.organization.findFirst({
    where: { id: orgId },
    select: { reportSignatories: true }
  });
  return normalizeReportSignatories(org?.reportSignatories || []);
}

function ensureSpaceWithReserve(doc, needed, reserveBottom) {
  const reserved = reserveBottom || 0;
  const bottom = doc.page.height - doc.page.margins.bottom - reserved;
  if (doc.y + needed > bottom) doc.addPage();
}

function drawReportSignatories(doc, signatories, opts) {
  const list = getEffectiveReportSignatories(signatories);
  if (!list.length) return false;

  opts = opts || {};
  const title = opts.title || 'Report Sign-off';
  const reserveBottom = opts.reserveBottom || 0;

  const left = doc.page.margins.left;
  const innerW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const cols = list.length === 1 ? 1 : (list.length === 2 ? 2 : 3);
  const gap = 10;
  const cardW = (innerW - (cols - 1) * gap) / cols;
  // Keep enough vertical room for an actual hand signature above the line.
  const signatureAreaHeight = Math.max(16, Number(opts.signatureAreaHeight) || 24);
  const lineTopPadding = 12;
  const nameTopGap = 12;
  const designationGap = 13;
  const cardH = Math.max(
    68,
    Number(opts.cardH) || (lineTopPadding + signatureAreaHeight + nameTopGap + designationGap + 12)
  );

  const rows = Math.ceil(list.length / cols);
  const totalH = 26 + rows * (cardH + 10);
  ensureSpaceWithReserve(doc, totalH, reserveBottom);

  doc.moveDown(0.5);
  doc.fontSize(11).font('Helvetica-Bold').fillColor('#0f172a').text(title);
  doc.moveDown(0.15);

  for (let r = 0; r < rows; r++) {
    ensureSpaceWithReserve(doc, cardH + 10, reserveBottom);
    const y = doc.y;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (idx >= list.length) break;
      const row = list[idx];
      const x = left + c * (cardW + gap);

      doc.roundedRect(x, y, cardW, cardH, 4)
        .lineWidth(0.5).strokeColor('#e2e8f0').stroke();

      const lineY = y + lineTopPadding + signatureAreaHeight;
      doc.moveTo(x + 8, lineY).lineTo(x + cardW - 8, lineY)
        .lineWidth(0.8).strokeColor('#94a3b8').stroke();

      doc.fontSize(6.5).font('Helvetica').fillColor('#64748b')
        .text(row.signatureLabel || 'Signature', x + 8, lineY - 10,
          { width: cardW - 16, align: 'right', lineBreak: false });

      doc.fontSize(9).font('Helvetica-Bold').fillColor('#0f172a')
        .text(row.name || ' ', x + 8, lineY + nameTopGap,
          { width: cardW - 16, align: 'center', lineBreak: false, ellipsis: true });

      doc.fontSize(7.5).font('Helvetica').fillColor('#475569')
        .text(row.designation || ' ', x + 8, lineY + nameTopGap + designationGap,
          { width: cardW - 16, align: 'center', lineBreak: false, ellipsis: true });
    }
    doc.y = y + cardH + 10;
  }

  doc.fillColor('#0f172a');
  return true;
}

module.exports = {
  DEFAULT_REPORT_SIGNATORIES,
  normalizeReportSignatories,
  getEffectiveReportSignatories,
  getOrgReportSignatories,
  drawReportSignatories
};
