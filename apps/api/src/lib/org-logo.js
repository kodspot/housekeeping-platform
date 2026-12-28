'use strict';

// Hospital logo uploads: shared by the super admin and the hospital admin routes.
const { prisma } = require('./prisma');
const { uploadToR2, deleteFromR2 } = require('./r2');
const { safeErrorMessage } = require('./redact');

const UNSAFE_SVG_ERROR = 'SVG files must not contain scripts or event handlers';

// XSS prevention: an SVG logo must not carry scripts or event handlers.
function isUnsafeSvg(mimetype, buffer) {
  if (mimetype !== 'image/svg+xml') return false;
  const svgStr = buffer.toString('utf8').toLowerCase();
  return svgStr.includes('<script') || svgStr.includes('javascript:') || svgStr.includes('onerror') || svgStr.includes('onload');
}

// The new file is stored first and the old one removed last: if storing fails, the hospital keeps
// its old logo. A failed removal only leaves an unused file in the bucket.
async function replaceOrgLogo({ orgId, oldUrl, buffer, mimetype, log }) {
  const logoPath = await uploadToR2(buffer, mimetype, orgId);
  await prisma.organization.update({ where: { id: orgId }, data: { logoUrl: logoPath } });
  if (oldUrl) {
    try { await deleteFromR2(oldUrl); } catch (e) { log.warn({ reason: safeErrorMessage(e) }, 'Failed to delete old logo'); }
  }
  return logoPath;
}

module.exports = { UNSAFE_SVG_ERROR, isUnsafeSvg, replaceOrgLogo };
