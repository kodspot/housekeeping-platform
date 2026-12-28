'use strict';

// Hospital logo uploads: shared by the super admin and the hospital admin routes.
const { prisma } = require('./prisma');
const { uploadToR2 } = require('./r2');

const UNSAFE_SVG_ERROR = 'SVG files must not contain scripts or event handlers';

// XSS prevention: an SVG logo must not carry scripts or event handlers.
function isUnsafeSvg(mimetype, buffer) {
  if (mimetype !== 'image/svg+xml') return false;
  const svgStr = buffer.toString('utf8').toLowerCase();
  return svgStr.includes('<script') || svgStr.includes('javascript:') || svgStr.includes('onerror') || svgStr.includes('onload');
}

// The new file is stored first: if storing fails, the hospital keeps its old logo. The old file is
// kept (owner policy 2026-12-05: nothing is deleted automatically): top bars and supervisors'
// phones still hold its address and would show no logo until they read the new one (review 28 Dec 2026).
async function replaceOrgLogo({ orgId, buffer, mimetype }) {
  const logoPath = await uploadToR2(buffer, mimetype, orgId);
  await prisma.organization.update({ where: { id: orgId }, data: { logoUrl: logoPath } });
  return logoPath;
}

module.exports = { UNSAFE_SVG_ERROR, isUnsafeSvg, replaceOrgLogo };
