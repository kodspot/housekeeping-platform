'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');
const { z } = require('zod');
const { audit, auditInTransaction, auditCtx } = require('../lib/audit');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { isUnsafeSvg, UNSAFE_SVG_ERROR, replaceOrgLogo } = require('../lib/org-logo');
const { confirmed, CONFIRM_REQUIRED } = require('../lib/settings-confirm');
const { APP_URL } = require('../config/env');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');

const LOCATION_TYPES = ['BUILDING', 'FLOOR', 'ROOM', 'CORRIDOR', 'WASHROOM', 'ICU', 'LOBBY', 'KITCHEN', 'WARD', 'MEETING_ROOM', 'NURSE_STATION', 'OFFICE', 'OTHER'];
const CONTAINER_TYPES = ['BUILDING', 'FLOOR'];

// Generate 8-char alphanumeric QR code (A-Z, 0-9 only — no _ or - to avoid URL/regex issues)
const QR_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
async function generateUniqueQrCode(maxAttempts = 10) {
  for (let i = 0; i < maxAttempts; i++) {
    let code = '';
    for (let j = 0; j < 8; j++) code += QR_CHARS[crypto.randomInt(36)];
    const existing = await prisma.location.findUnique({ where: { qrCode: code } });
    if (!existing) return code;
  }
  throw new Error('Failed to generate unique QR code');
}

// n codes at once for a bulk add: random codes, those already in use dropped, until n are found.
async function generateUniqueQrCodes(n) {
  const codes = new Set();
  for (let round = 0; round < 10 && codes.size < n; round++) {
    const batch = new Set();
    while (batch.size < n - codes.size) {
      let code = '';
      for (let j = 0; j < 8; j++) code += QR_CHARS[crypto.randomInt(36)];
      if (!codes.has(code)) batch.add(code);
    }
    const taken = new Set((await prisma.location.findMany({ where: { qrCode: { in: [...batch] } }, select: { qrCode: true } })).map((l) => l.qrCode));
    for (const code of batch) if (!taken.has(code)) codes.add(code);
  }
  if (codes.size < n) throw new Error('Failed to generate unique QR codes');
  return [...codes];
}

// One-time startup: fix any existing QR codes that contain _ or - (from old base64url generation)
async function migrateSpecialCharQrCodes() {
  try {
    const bad = await prisma.$queryRaw`SELECT id, "qrCode", name FROM "Location" WHERE "qrCode" ~ '[^A-Z0-9]'`;
    if (!bad.length) return;
    console.log(`[QR-migration] Found ${bad.length} QR code(s) with special characters — regenerating...`);
    for (const loc of bad) {
      const newCode = await generateUniqueQrCode();
      await prisma.location.update({ where: { id: loc.id }, data: { qrCode: newCode } });
      console.log(`[QR-migration]   ${loc.qrCode} → ${newCode}  (${loc.name})`);
    }
    console.log(`[QR-migration] Done. ${bad.length} code(s) fixed.`);
  } catch (err) {
    console.error('[QR-migration] Error:', err.message);
  }
}

async function locationRoutes(fastify, opts) {
  // Run migration once on first route registration
  migrateSpecialCharQrCodes();

  fastify.addHook('preHandler', authenticateJWT);

  // List locations (flat or tree)
  fastify.get('/locations', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request) => {
    const orgId = request.user.orgId;
    const { tree, parentId, type, active } = request.query;

    const where = { orgId };
    if (parentId !== undefined) where.parentId = parentId || null;
    if (type) where.type = type;
    if (active !== undefined) where.isActive = active === 'true';
    // active=true also drops switched-off floors and rooms; otherwise children stay as they are
    const childWhere = active === 'true' ? { isActive: true } : undefined;

    const locations = await prisma.location.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        children: tree === 'true' ? {
          where: childWhere,
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          include: {
            children: {
              where: childWhere,
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }]
            }
          }
        } : false,
        cleaningSchedules: true
      }
    });
    const list = tree === 'true' && parentId === undefined ? locations.filter(l => l.parentId === null) : locations;

    // Prisma's _count counts every hospital's rows on each call (load check): count only the listed locations.
    const ids = list.map(l => l.id);
    const [records, tickets] = await Promise.all([
      prisma.cleaningRecord.groupBy({ by: ['locationId'], where: { orgId, locationId: { in: ids } }, _count: { _all: true } }),
      prisma.ticket.groupBy({ by: ['locationId'], where: { orgId, locationId: { in: ids } }, _count: { _all: true } })
    ]);
    const recordCount = new Map(records.map(r => [r.locationId, r._count._all]));
    const ticketCount = new Map(tickets.map(t => [t.locationId, t._count._all]));
    return list.map(l => ({ ...l, _count: { cleaningRecords: recordCount.get(l.id) || 0, tickets: ticketCount.get(l.id) || 0 } }));
  });

  // Get single location
  fastify.get('/locations/:id', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    const { id } = request.params;
    const location = await prisma.location.findFirst({
      where: { id, orgId: request.user.orgId },
      include: {
        children: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
        parent: { select: { id: true, name: true, type: true } },
        cleaningSchedules: true
      }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found' });
    return location;
  });

  // Resolve QR code → location (used by supervisor scan)
  // Cache-Control: no-store is critical — without it, browsers cache the 200/410
  // response by default and supervisors keep seeing stale active/inactive state
  // for several minutes after admin toggles the location.
  fastify.get('/locations/qr/:code', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    const code = request.params.code.toUpperCase().trim();
    const location = await prisma.location.findUnique({
      where: { qrCode: code },
      include: {
        parent: { select: { id: true, name: true, type: true, isActive: true, parentId: true } },
        cleaningSchedules: true
      }
    });
    if (!location || location.orgId !== request.user.orgId) {
      return reply.code(404).send({ error: 'Location not found' });
    }
    if (!location.isActive) {
      return reply.code(410).send({ error: 'Location is deactivated' });
    }
    // Check all ancestors are active (handles BUILDING → FLOOR → ROOM hierarchy)
    if (location.parent) {
      if (location.parent.isActive === false) {
        return reply.code(410).send({ error: 'Parent location is deactivated' });
      }
      // Check grandparent (e.g. building when scanning a room) — safety net for
      // any existing data where a grandparent may still be inactive
      if (location.parent.parentId) {
        const grandparent = await prisma.location.findFirst({
          where: { id: location.parent.parentId },
          select: { isActive: true }
        });
        if (grandparent && grandparent.isActive === false) {
          return reply.code(410).send({ error: 'Parent location is deactivated' });
        }
      }
    }
    return location;
  });

  // Generate QR image (SVG) for printing
  fastify.get('/locations/:id/qr-image', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const location = await prisma.location.findFirst({
      where: { id, orgId: request.user.orgId },
      select: { qrCode: true, name: true, type: true }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found' });

    const qrData = `${APP_URL}/s/${location.qrCode}`;
    const svg = await QRCode.toString(qrData, {
      type: 'svg',
      errorCorrectionLevel: 'H',
      margin: 2,
      width: 1024,
      color: { dark: '#1e293b', light: '#ffffff' }
    });

    reply.header('Content-Type', 'image/svg+xml');
    reply.header('Cache-Control', 'public, max-age=86400');
    reply.header('X-QR-Url', qrData); // printed on the Locations page card (bug C5)
    return svg;
  });

  // Generate Attendance QR image (SVG) — points to /a/{code}
  fastify.get('/locations/:id/qr-image-attendance', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const location = await prisma.location.findFirst({
      where: { id, orgId: request.user.orgId },
      select: { qrCode: true, name: true, type: true }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found' });

    const qrData = `${APP_URL}/a/${location.qrCode}`;
    const svg = await QRCode.toString(qrData, {
      type: 'svg',
      errorCorrectionLevel: 'H',
      margin: 2,
      width: 1024,
      color: { dark: '#1e293b', light: '#ffffff' }
    });

    reply.header('Content-Type', 'image/svg+xml');
    reply.header('Cache-Control', 'public, max-age=86400');
    return svg;
  });

  // Bulk QR SVG generation — returns all SVGs in one response to avoid rate limit issues
  const qrSvgOpts = { type: 'svg', errorCorrectionLevel: 'H', margin: 2, width: 1024, color: { dark: '#1e293b', light: '#ffffff' } };
  fastify.post('/locations/qr-svgs', {
    preHandler: [requireRole('ADMIN')]
  }, async (request) => {
    const schema = z.object({
      ids: z.array(z.string().uuid()).min(1).max(500),
      type: z.enum(['scan', 'attendance'])
    });
    const { ids, type } = schema.parse(request.body);

    const locations = await prisma.location.findMany({
      where: { id: { in: ids }, orgId: request.user.orgId },
      select: { id: true, qrCode: true }
    });

    const prefix = type === 'attendance' ? '/a/' : '/s/';
    const svgs = {};
    const urls = {}; // the address each QR encodes, printed on the card (bug C5)
    for (const loc of locations) {
      urls[loc.id] = `${APP_URL}${prefix}${loc.qrCode}`;
      svgs[loc.id] = await QRCode.toString(urls[loc.id], qrSvgOpts);
    }
    return { svgs, urls };
  });

  // Create location (Admin only)
  fastify.post('/locations', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const schema = z.object({
      name: z.string().min(1).max(200).trim(),
      type: z.enum(LOCATION_TYPES),
      parentId: z.string().uuid().optional().nullable(),
      sortOrder: z.number().int().default(0),
      notes: z.string().max(500).optional()
    });

    const data = schema.parse(request.body);
    const orgId = request.user.orgId;

    if (data.parentId) {
      const parent = await prisma.location.findFirst({ where: { id: data.parentId, orgId } });
      if (!parent) return reply.code(400).send({ error: 'Parent location not found' });
      if (!CONTAINER_TYPES.includes(parent.type)) {
        return reply.code(400).send({ error: 'Locations can only be placed inside a Building or Floor' });
      }
    }

    // Check duplicate name within same parent
    const duplicate = await prisma.location.findFirst({
      where: { orgId, parentId: data.parentId || null, name: data.name, isActive: true }
    });
    if (duplicate) return reply.code(409).send({ error: 'A location with this name already exists in this parent' });

    const qrCode = await generateUniqueQrCode();

    // Retry-safe: if a race condition causes duplicate qrCode (P2002), retry with a new code
    let location;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const code = attempt === 0 ? qrCode : await generateUniqueQrCode();
        location = await prisma.location.create({
          data: { ...data, orgId, qrCode: code },
          include: { parent: { select: { id: true, name: true, type: true } } }
        });
        break;
      } catch (err) {
        if (err.code === 'P2002' && attempt < 2) continue;
        throw err;
      }
    }

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'location_created',
        entityType: 'Location',
        entityId: location.id,
        newValue: { name: data.name, type: data.type, qrCode: location.qrCode }
      }
    });

    return location;
  });

  // Add a list of locations under one parent in one go (master audit M44: a new hospital's rooms
  // were added one by one, hundreds of saves before day 1). The same checks as a single add, all or
  // nothing.
  fastify.post('/locations/bulk', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const schema = z.object({
      type: z.enum(LOCATION_TYPES),
      parentId: z.string().uuid().optional().nullable(),
      names: z.array(z.string().trim().min(1).max(200)).min(1).max(300)
    });
    const data = schema.parse(request.body);
    const orgId = request.user.orgId;
    const parentId = data.parentId || null;

    if (parentId) {
      const parent = await prisma.location.findFirst({ where: { id: parentId, orgId } });
      if (!parent) return reply.code(400).send({ error: 'Parent location not found' });
      if (!CONTAINER_TYPES.includes(parent.type)) {
        return reply.code(400).send({ error: 'Locations can only be placed inside a Building or Floor' });
      }
    }
    const seen = new Set();
    const repeated = data.names.filter((n) => { const k = n.toLowerCase(); if (seen.has(k)) return true; seen.add(k); return false; });
    if (repeated.length) return reply.code(400).send({ error: 'The same name is in the list more than once: ' + [...new Set(repeated)].slice(0, 10).join(', ') });
    const existing = await prisma.location.findMany({
      where: { orgId, parentId, isActive: true, name: { in: data.names } }, select: { name: true }
    });
    if (existing.length) {
      return reply.code(409).send({ error: 'Already in this parent: ' + existing.map((l) => l.name).slice(0, 10).join(', '), existing: existing.map((l) => l.name) });
    }

    let created;
    for (let attempt = 0; attempt < 2; attempt++) {
      const codes = await generateUniqueQrCodes(data.names.length);
      try {
        // The rooms and their audit row are saved together, or nothing is.
        created = await prisma.$transaction(async (tx) => {
          const rows = [];
          for (let i = 0; i < data.names.length; i++) {
            rows.push(await tx.location.create({
              data: { orgId, name: data.names[i], type: data.type, parentId, qrCode: codes[i] },
              select: { id: true, name: true, qrCode: true }
            }));
          }
          await auditInTransaction(tx, {
            ...auditCtx(request),
            action: 'location_bulk_created',
            entityType: 'Location',
            entityId: parentId,
            newValue: { count: rows.length, type: data.type, parentId, names: rows.slice(0, 50).map((l) => l.name) }
          });
          return rows;
        }, { timeout: 30000 });
        break;
      } catch (err) {
        if (err.code === 'P2002' && attempt === 0) continue; // a code taken at the same moment: new codes
        throw err;
      }
    }

    return { count: created.length, created };
  });

  // Update location (Admin only)
  fastify.patch('/locations/:id', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      name: z.string().min(1).max(200).trim().optional(),
      type: z.enum(LOCATION_TYPES).optional(),
      parentId: z.string().uuid().optional().nullable(),
      sortOrder: z.number().int().optional(),
      notes: z.string().max(500).optional(),
      isActive: z.boolean().optional()
    });

    const data = schema.parse(request.body);
    const orgId = request.user.orgId;

    const existing = await prisma.location.findFirst({ where: { id, orgId } });
    if (!existing) return reply.code(404).send({ error: 'Location not found' });

    // Check duplicate name within same parent (if name or parentId is changing)
    if (data.name || data.parentId !== undefined) {
      const checkName = data.name || existing.name;
      const checkParent = data.parentId !== undefined ? (data.parentId || null) : existing.parentId;
      const duplicate = await prisma.location.findFirst({
        where: { orgId, parentId: checkParent, name: checkName, isActive: true, id: { not: id } }
      });
      if (duplicate) return reply.code(409).send({ error: 'A location with this name already exists in this parent' });
    }

    if (data.parentId) {
      if (data.parentId === id) return reply.code(400).send({ error: 'Location cannot be its own parent' });
      const parent = await prisma.location.findFirst({ where: { id: data.parentId, orgId } });
      if (!parent) return reply.code(400).send({ error: 'Parent location not found' });
      if (!CONTAINER_TYPES.includes(parent.type)) {
        return reply.code(400).send({ error: 'Locations can only be placed inside a Building or Floor' });
      }
      // Prevent circular references — walk up from proposed parent to root
      let cursor = parent;
      const visited = new Set([id]);
      while (cursor && cursor.parentId) {
        if (visited.has(cursor.parentId)) return reply.code(400).send({ error: 'Circular reference detected' });
        visited.add(cursor.parentId);
        cursor = await prisma.location.findFirst({ where: { id: cursor.parentId, orgId }, select: { id: true, parentId: true } });
      }
    }

    const updated = await prisma.location.update({ where: { id }, data });

    // Track cascade outcome so the API response can carry an authoritative
    // "this is what actually changed in the database" summary back to the UI.
    let activatedAncestors = 0;
    let activatedDescendants = 0;
    let deactivatedDescendants = 0;
    let cascadeAction = null; // 'activated' | 'deactivated' | null

    // Invariant: "if a location is active, all its ancestors must also be active".
    //
    // UP cascade — runs whenever isActive:true is saved, even if the location was
    // already active in the DB.  Reason: before this fix was deployed, admins could
    // activate an individual room while its parent floor was still inactive (the room
    // showed "Active" in the UI but QR scan returned 410 because the parent check
    // failed).  By always walking up on any isActive:true save we self-heal that
    // pre-existing broken data and prevent the same class of bug in the future.
    //
    // DOWN cascade — only runs when transitioning inactive→active, mirroring the
    // deactivation cascade so all descendants become usable again as a group.
    if (data.isActive === true) {
      // Walk UP: find every inactive ancestor and collect their IDs
      const ancestorIds = [];
      const parentIdToCheck = data.parentId !== undefined ? (data.parentId || null) : existing.parentId;
      if (parentIdToCheck) {
        let anc = await prisma.location.findFirst({ where: { id: parentIdToCheck, orgId }, select: { id: true, parentId: true, isActive: true } });
        while (anc) {
          if (!anc.isActive) ancestorIds.push(anc.id);
          anc = anc.parentId ? await prisma.location.findFirst({ where: { id: anc.parentId, orgId }, select: { id: true, parentId: true, isActive: true } }) : null;
        }
      }

      // Walk DOWN: only needed when going inactive → active
      let descendantIds = [];
      if (!existing.isActive) {
        const collectAllDescendants = async (pid) => {
          const children = await prisma.location.findMany({ where: { parentId: pid, orgId }, select: { id: true } });
          let ids = children.map(c => c.id);
          for (const child of children) ids = ids.concat(await collectAllDescendants(child.id));
          return ids;
        };
        descendantIds = await collectAllDescendants(id);
      }

      const cascadeIds = [...new Set([...ancestorIds, ...descendantIds])];
      const allScheduleIds = [id, ...cascadeIds];
      if (cascadeIds.length > 0) {
        await prisma.location.updateMany({ where: { id: { in: cascadeIds } }, data: { isActive: true } });
      }
      await prisma.cleaningSchedule.updateMany({ where: { locationId: { in: allScheduleIds } }, data: { isActive: true } });
      activatedAncestors = ancestorIds.length;
      activatedDescendants = descendantIds.length;
      cascadeAction = 'activated';
    }

    // Deactivation via PATCH (Edit modal "Inactive" option) — must mirror the
    // DELETE endpoint's DOWN cascade.  Without this, setting a FLOOR to Inactive
    // via the Edit modal leaves all its rooms with isActive=true in the DB; the
    // QR scan parent-check still rejects them, but the admin tree, cleaning
    // record screens, scheduling and other "list active locations" queries
    // continue to surface those rooms as active — producing the exact symptom
    // the admin reports as "I deactivated it but it's still active everywhere".
    if (data.isActive === false && existing.isActive) {
      const collectAllDescendants = async (pid) => {
        const children = await prisma.location.findMany({ where: { parentId: pid, orgId, isActive: true }, select: { id: true } });
        let ids = children.map(c => c.id);
        for (const child of children) ids = ids.concat(await collectAllDescendants(child.id));
        return ids;
      };
      const descendantIds = await collectAllDescendants(id);
      const allIds = [id, ...descendantIds];
      if (descendantIds.length > 0) {
        await prisma.location.updateMany({ where: { id: { in: descendantIds } }, data: { isActive: false } });
      }
      await prisma.cleaningSchedule.updateMany({ where: { locationId: { in: allIds }, isActive: true }, data: { isActive: false } });
      deactivatedDescendants = descendantIds.length;
      cascadeAction = 'deactivated';
    }

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'location_updated',
        entityType: 'Location',
        entityId: id,
        oldValue: { name: existing.name, type: existing.type },
        newValue: data
      }
    });

    // Build a human-readable confirmation that reflects what actually changed
    // in the database (post-cascade), so the admin UI can show a trustworthy
    // success toast — not just a generic "saved".
    const typeLabel = (existing.type || 'LOCATION').replace(/_/g, ' ').toLowerCase();
    const typeLabelCap = typeLabel.charAt(0).toUpperCase() + typeLabel.slice(1);
    let confirmMessage;
    if (cascadeAction === 'activated') {
      const parts = [];
      if (activatedDescendants > 0) parts.push(activatedDescendants + ' child ' + (activatedDescendants === 1 ? 'location' : 'locations'));
      if (activatedAncestors > 0) parts.push(activatedAncestors + ' parent ' + (activatedAncestors === 1 ? 'location' : 'locations'));
      confirmMessage = typeLabelCap + ' "' + existing.name + '" activated' + (parts.length ? ' (also activated ' + parts.join(' and ') + ')' : '');
    } else if (cascadeAction === 'deactivated') {
      confirmMessage = typeLabelCap + ' "' + existing.name + '" deactivated' +
        (deactivatedDescendants > 0 ? ' (also deactivated ' + deactivatedDescendants + ' child ' + (deactivatedDescendants === 1 ? 'location' : 'locations') + ')' : '');
    } else {
      confirmMessage = typeLabelCap + ' "' + existing.name + '" updated';
    }

    return {
      ...updated,
      cascade: {
        action: cascadeAction,
        activatedAncestors,
        activatedDescendants,
        deactivatedDescendants
      },
      confirmMessage
    };
  });

  // Deactivate location (Admin only) — with dependency check
  fastify.delete('/locations/:id', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const { force } = request.query;
    const orgId = request.user.orgId;

    const location = await prisma.location.findFirst({ where: { id, orgId } });
    if (!location) return reply.code(404).send({ error: 'Location not found' });
    if (!location.isActive) return reply.code(400).send({ error: 'Location is already deactivated' });

    // Check dependencies
    const [childCount, cleaningCount, ticketCount] = await Promise.all([
      prisma.location.count({ where: { parentId: id } }),
      prisma.cleaningRecord.count({ where: { locationId: id } }),
      prisma.ticket.count({ where: { locationId: id } })
    ]);

    if ((childCount > 0 || cleaningCount > 0 || ticketCount > 0) && force !== 'true') {
      return reply.code(409).send({
        error: 'Location has dependencies',
        dependencies: { children: childCount, cleaningRecords: cleaningCount, tickets: ticketCount }
      });
    }

    // Cascade deactivation to all descendant locations
    async function collectDescendantIds(parentId) {
      const children = await prisma.location.findMany({ where: { parentId, isActive: true }, select: { id: true } });
      let ids = children.map(c => c.id);
      for (const child of children) {
        ids = ids.concat(await collectDescendantIds(child.id));
      }
      return ids;
    }
    const descendantIds = await collectDescendantIds(id);
    const allIds = [id, ...descendantIds];

    await prisma.$transaction([
      prisma.location.updateMany({ where: { id: { in: allIds } }, data: { isActive: false } }),
      prisma.cleaningSchedule.updateMany({ where: { locationId: { in: allIds }, isActive: true }, data: { isActive: false } }),
    ]);

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'location_deactivated',
        entityType: 'Location',
        entityId: id,
        newValue: descendantIds.length > 0 ? { cascadedCount: descendantIds.length } : undefined
      }
    });

    return { success: true, message: 'Location deactivated' + (descendantIds.length > 0 ? ' (including ' + descendantIds.length + ' child location' + (descendantIds.length > 1 ? 's' : '') + ')' : ''), confirmMessage: (function() {
      const tl = (location.type || 'LOCATION').replace(/_/g, ' ').toLowerCase();
      const tlc = tl.charAt(0).toUpperCase() + tl.slice(1);
      return tlc + ' "' + location.name + '" deactivated' + (descendantIds.length > 0 ? ' (also deactivated ' + descendantIds.length + ' child ' + (descendantIds.length === 1 ? 'location' : 'locations') + ')' : '');
    })() };
  });

  // === Cleaning Schedules ===

  fastify.get('/locations/:id/schedule', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    const { id } = request.params;
    const schedule = await prisma.cleaningSchedule.findUnique({
      where: { locationId: id },
      include: { location: { select: { id: true, name: true, type: true } } }
    });
    if (!schedule || schedule.orgId !== request.user.orgId) {
      // A room without a schedule is normal: the cleaning screen asks with ?optional=1 and gets null, not a 404
      // every phone logs as an error (bug C9). Without the flag (older cached screens) the answer is unchanged.
      if (request.query.optional === '1') return reply.send(null);
      return reply.code(404).send({ error: 'No schedule found for this location' });
    }
    return schedule;
  });

  fastify.put('/locations/:id/schedule', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    const location = await prisma.location.findFirst({ where: { id, orgId } });
    if (!location) return reply.code(404).send({ error: 'Location not found' });

    const schema = z.object({
      frequency: z.enum(['ONCE_DAILY', 'TWICE_DAILY', 'THRICE_DAILY', 'WEEKLY', 'CUSTOM']),
      shifts: z.array(z.enum(['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'])).min(1),
      notes: z.string().max(500).optional(),
      isActive: z.boolean().default(true)
    });

    const data = schema.parse(request.body);
    const before = await prisma.cleaningSchedule.findFirst({ where: { locationId: id, orgId }, select: { frequency: true, shifts: true, isActive: true } });

    const schedule = await prisma.cleaningSchedule.upsert({
      where: { locationId: id },
      create: { orgId, locationId: id, ...data },
      update: data,
      include: { location: { select: { id: true, name: true, type: true } } }
    });

    // Reports count past days by today's schedule, so who changed it, when, and from what is kept.
    const now = { frequency: schedule.frequency, shifts: schedule.shifts, isActive: schedule.isActive };
    if (JSON.stringify(before) !== JSON.stringify(now)) {
      audit({ ...auditCtx(request), action: 'cleaning_schedule_changed', entityType: 'Location', entityId: id, oldValue: before, newValue: { locationName: location.name, ...now } });
    }

    return schedule;
  });

  // Full location hierarchy as a tree for admin UI
  // No-store: admin toggles isActive frequently and the tree must always reflect
  // the latest DB state without browser HTTP caching interfering.
  fastify.get('/locations/tree', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    const orgId = request.user.orgId;
    const { active } = request.query;

    const where = { orgId };
    if (active !== undefined) where.isActive = active === 'true';

    const allLocations = await prisma.location.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true, name: true, type: true, parentId: true,
        qrCode: true, sortOrder: true, isActive: true, notes: true,
        cleaningSchedules: { select: { frequency: true, shifts: true, isActive: true } },
        _count: {
          select: {
            cleaningRecords: true,
            tickets: { where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } },
            children: true
          }
        }
      }
    });

    // Build tree in-memory — O(n) with a map
    const nodeMap = new Map();
    for (const loc of allLocations) {
      nodeMap.set(loc.id, { ...loc, schedule: loc.cleaningSchedules[0] || null, children: [] });
    }

    const roots = [];
    for (const node of nodeMap.values()) {
      if (node.parentId && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId).children.push(node);
      } else if (!node.parentId) {
        // True root node (building with no parent) — always show
        roots.push(node);
      } else {
        // Orphan node: has a parentId but the parent was NOT returned by the query.
        // This happens when active=true filter excludes an inactive parent floor while
        // the child room has stale isActive=true data (pre-cascade-fix inconsistency).
        // In the active-only view these orphans would appear floating at building level
        // which is confusing. Only include them when showing all locations (no filter).
        if (active === undefined) {
          roots.push(node);
        }
        // When active=true is requested, skip orphan nodes — they violate the
        // "active child must have active parent" invariant and are self-healing:
        // once admin activates the parent floor (triggering UP/DOWN cascade), the
        // room will correctly appear nested under its floor.
      }
    }

    // Clean up: remove the flat cleaningSchedules array (already in .schedule)
    function clean(node) {
      delete node.cleaningSchedules;
      for (const child of node.children) clean(child);
      return node;
    }

    return roots.map(clean);
  });

  // ── Admin Logo Upload ──
  fastify.post('/locations/org-logo', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    // Changed on the Settings page, so the password is asked again as for every setting.
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    if (!request.isMultipart()) return reply.code(400).send({ error: 'Multipart form data required' });

    const file = request.body.file;
    if (!file || !file.mimetype) return reply.code(400).send({ error: 'No file uploaded' });

    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml'];
    if (!allowed.includes(file.mimetype)) return reply.code(400).send({ error: 'Only JPEG, PNG, WebP, GIF or SVG allowed' });

    const buffer = await file.toBuffer();
    if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) return reply.code(400).send({ error: 'File too large (' + MAX_IMAGE_UPLOAD_MB + ' MB max)' });

    if (isUnsafeSvg(file.mimetype, buffer)) return reply.code(400).send({ error: UNSAFE_SVG_ERROR });

    const orgId = request.user.orgId;
    const logoPath = await replaceOrgLogo({ orgId, buffer, mimetype: file.mimetype });

    await prisma.auditLog.create({
      data: { orgId, actorType: 'admin', actorId: request.user.id, action: 'organization_logo_updated', entityType: 'Organization', entityId: orgId }
    });

    return { logoUrl: logoPath };
  });
}

module.exports = locationRoutes;
