'use strict';

// Floor check-in API for supervisors (owner decisions 2026-12-23). Rules and data model:
// services/floor-check-in.js and prisma FloorCheckIn. Every query is limited to the
// user's hospital (orgId).

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { uploadToR2 } = require('../lib/r2');
const { validateImageBuffer } = require('../errors');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');
const { withAncestors, pathName, endsAtFor, checkInRules, checkInNeeded, istDateStr } = require('../services/floor-check-in');

const MAX_AGE_MS = 24 * 60 * 60 * 1000; // an offline check-in may arrive up to 24 h after its scan
const CLOCK_SLACK_MS = 2 * 60 * 1000; // a phone clock a little ahead of the server

async function supervisorFloorCheckInRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('SUPERVISOR'));
  fastify.register(checkInPhotoRoute);

  // The phone's view: the hospital's check-in rules (read-only) and my check-ins today.
  fastify.get('/floor-check-ins/mine', async (request) => {
    const orgId = request.user.orgId;
    const now = new Date();
    const rules = await checkInRules(orgId);
    const rows = await prisma.floorCheckIn.findMany({
      where: {
        orgId, supervisorId: request.user.id,
        OR: [{ date: new Date(istDateStr(now) + 'T00:00:00Z') }, { endsAt: { gt: now } }]
      },
      orderBy: { scannedAt: 'desc' },
      take: 50,
      select: { id: true, locationId: true, scannedAt: true, endsAt: true, method: true }
    });
    const checkIns = [];
    for (const r of rows) {
      const chain = await withAncestors(orgId, r.locationId);
      checkIns.push({ ...r, floorName: pathName(chain, r.locationId), active: r.scannedAt <= now && r.endsAt > now });
    }
    return { rules, checkIns };
  });

  // Before the cleaning screen takes photos: does this place need a check-in now?
  // { needed: false } or { needed: true, floorId, floorName, roomQrChecksIn }.
  fastify.get('/floor-check-ins/needed', async (request) => {
    const { locationId } = z.object({ locationId: z.string().uuid() }).parse(request.query);
    const needs = await checkInNeeded(request.user.orgId, request.user.id, locationId, new Date());
    if (!needs) return { needed: false };
    return { needed: true, floorId: needs.floorId, floorName: needs.floorName, roomQrChecksIn: needs.roomQrChecksIn };
  });

  // Check in by scan: the floor's poster, or a room under it when the hospital allows that.
  // A phone without network keeps the scan in its outbox and sends it later with the scanned
  // code and how long it waited (scannedAgoMs, by the phone's own clock, as cleaning records).
  fastify.post('/floor-check-ins', async (request, reply) => {
    const orgId = request.user.orgId;
    const body = z.object({
      locationId: z.string().uuid().optional(),
      qrCode: z.string().min(4).max(32).regex(/^[A-Za-z0-9_-]+$/).optional(),
      scannedAt: z.string().datetime().optional(),
      scannedAgoMs: z.number().int().min(0).max(MAX_AGE_MS).optional(),
      clientRef: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional()
    }).refine((b) => b.locationId || b.qrCode, { message: 'locationId or qrCode is required' }).parse(request.body);

    // The same offline check-in sent again: saved once. Answered before the checks below, as
    // cleaning records are, so a saved one is never refused later (setting switched off; bug O3).
    if (body.clientRef) {
      const prev = await prisma.floorCheckIn.findUnique({ where: { orgId_clientRef: { orgId, clientRef: body.clientRef } } });
      if (prev && prev.supervisorId === request.user.id) return reply.code(200).send({ checkIn: prev, duplicate: true });
      if (prev) return reply.code(409).send({ error: 'Duplicate request', code: 'DUPLICATE' });
    }

    const rules = await checkInRules(orgId);
    if (!rules.required) return reply.code(409).send({ error: 'Floor check-in is not used in this hospital', code: 'CHECK_IN_OFF' });

    const now = request.receivedAt; // when the request came in, as for cleaning records (bug O1)
    const scannedAt = body.scannedAgoMs != null ? new Date(now - body.scannedAgoMs)
      : body.scannedAt ? new Date(body.scannedAt) : new Date(now);
    if (scannedAt.getTime() > now + CLOCK_SLACK_MS || scannedAt.getTime() < now - MAX_AGE_MS) {
      return reply.code(400).send({ error: 'Scan time is not within the last 24 hours', code: 'BAD_SCAN_TIME' });
    }

    let locationId = body.locationId;
    if (!locationId) {
      const byCode = await prisma.location.findFirst({ where: { orgId, qrCode: { in: [body.qrCode, body.qrCode.toUpperCase()] } }, select: { id: true } });
      if (!byCode) return reply.code(404).send({ error: 'Location not found' });
      locationId = byCode.id;
    }
    const chain = await withAncestors(orgId, locationId);
    if (!chain.length || chain[0].isActive === false) return reply.code(404).send({ error: 'Location not found' });
    let floor = null;
    let method = 'FLOOR_QR';
    if (chain[0].type === 'FLOOR') floor = chain[0];
    else if (rules.roomQrChecksIn) { floor = chain.find((l) => l.type === 'FLOOR') || null; method = 'ROOM_QR'; }
    if (!floor) {
      return reply.code(400).send({
        error: rules.roomQrChecksIn ? 'This place is not on a floor; no check-in is needed' : 'Scan the floor\'s check-in poster to check in',
        code: 'NOT_A_FLOOR'
      });
    }

    const endsAt = await endsAtFor(orgId, request.user.id, scannedAt, rules.lasts);
    let checkIn;
    try {
      checkIn = await prisma.floorCheckIn.create({
        data: {
          orgId, supervisorId: request.user.id, locationId: floor.id,
          date: new Date(istDateStr(scannedAt) + 'T00:00:00Z'), scannedAt, endsAt,
          method, byUserId: request.user.id, clientRef: body.clientRef || null
        }
      });
    } catch (err) {
      if (err && err.code === 'P2002' && body.clientRef) { // two copies of one offline check-in raced
        const prev = await prisma.floorCheckIn.findUnique({ where: { orgId_clientRef: { orgId, clientRef: body.clientRef } } });
        if (prev && prev.supervisorId === request.user.id) return reply.code(200).send({ checkIn: prev, duplicate: true });
      }
      throw err;
    }
    audit({
      ...auditCtx(request), action: 'floor_check_in', entityType: 'FloorCheckIn', entityId: checkIn.id,
      newValue: { locationId: floor.id, method, scannedAt, endsAt }
    });
    return reply.code(201).send({ checkIn: { ...checkIn, floorName: pathName(chain, floor.id) } });
  });
}

// The supervisor's selfie for one of their own check-ins (setting "Selfie on every floor").
// Sent right after the check-in; stored like attendance selfies (private bucket, relative path).
async function checkInPhotoRoute(fastify) {
  fastify.post('/floor-check-ins/:id/photo', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (!request.isMultipart()) return reply.code(400).send({ error: 'Multipart form data required' });
    const checkIn = await prisma.floorCheckIn.findFirst({ where: { id, orgId, supervisorId: request.user.id } });
    if (!checkIn) return reply.code(404).send({ error: 'Check-in not found' });
    if (checkIn.photoUrl) return reply.code(409).send({ error: 'This check-in already has a photo', code: 'PHOTO_EXISTS' });
    const photo = request.body && request.body.photo;
    const file = Array.isArray(photo) ? photo[0] : photo;
    if (!file || !file.mimetype) return reply.code(400).send({ error: 'Photo is required' });
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return reply.code(400).send({ error: 'Invalid image type' });
    const buffer = await file.toBuffer();
    if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) return reply.code(400).send({ error: 'Photo must be under ' + MAX_IMAGE_UPLOAD_MB + 'MB' });
    if (!validateImageBuffer(buffer, file.mimetype)) return reply.code(400).send({ error: 'Invalid image file' });
    const photoUrl = await uploadToR2(buffer, file.mimetype, orgId);
    const updated = await prisma.floorCheckIn.update({ where: { id }, data: { photoUrl } });
    audit({ ...auditCtx(request), action: 'floor_check_in_photo', entityType: 'FloorCheckIn', entityId: id, newValue: { photoUrl } });
    return { checkIn: updated };
  });
}

// ── Admin: the day's check-ins, and checking in for a supervisor (decision 8) ──
const LIST_MAX = 500; // rows in the admin list

// Like withAncestors (services/floor-check-in.js) for a whole list: the locations and their
// parents loaded one tree level per query (M60), then each chain read from memory.
// The same helper is in routes/room-vacancies.js.
async function chainsFor(orgId, locationIds) {
  const byId = new Map();
  let next = [...new Set(locationIds)];
  for (let depth = 0; next.length && depth < 12; depth++) {
    const locs = await prisma.location.findMany({ where: { orgId, id: { in: next } }, select: { id: true, name: true, type: true, parentId: true, isActive: true } });
    for (const l of locs) byId.set(l.id, l);
    next = [...new Set(locs.map((l) => l.parentId).filter((p) => p && !byId.has(p)))];
  }
  return (id) => {
    const chain = [];
    for (let l = byId.get(id); l && chain.length < 12; l = byId.get(l.parentId)) chain.push(l);
    return chain;
  };
}

async function adminFloorCheckInRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // Every check-in made on an India date, newest first, with names for the screen.
  fastify.get('/floor-check-ins', async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) return reply.code(400).send({ error: 'Choose a hospital first' });
    const { date } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(request.query);
    // One row more than shown, to tell the page the list was cut (M60).
    const rows = await prisma.floorCheckIn.findMany({
      where: { orgId, date: new Date(date + 'T00:00:00Z') },
      orderBy: { scannedAt: 'desc' },
      take: LIST_MAX + 1
    });
    const truncated = rows.length > LIST_MAX;
    if (truncated) rows.length = LIST_MAX;
    const userIds = [...new Set(rows.flatMap((r) => [r.supervisorId, r.byUserId]))];
    const users = userIds.length ? await prisma.user.findMany({ where: { orgId, id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    const chainOf = await chainsFor(orgId, rows.map((r) => r.locationId));
    const now = new Date();
    const checkIns = [];
    for (const r of rows) {
      const chain = chainOf(r.locationId);
      checkIns.push({
        id: r.id, supervisorId: r.supervisorId, supervisorName: names.get(r.supervisorId) || null,
        locationId: r.locationId, floorName: pathName(chain, r.locationId),
        scannedAt: r.scannedAt, endsAt: r.endsAt, createdAt: r.createdAt, method: r.method,
        byName: names.get(r.byUserId) || null, reason: r.reason, photoUrl: r.photoUrl, active: r.scannedAt <= now && r.endsAt > now
      });
    }
    return { checkIns, truncated };
  });

  fastify.post('/floor-check-ins/on-behalf', async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) return reply.code(400).send({ error: 'Choose a hospital first' });
    const body = z.object({
      supervisorId: z.string().uuid(),
      locationId: z.string().uuid(),
      reason: z.string().trim().min(5, 'Give a reason (at least 5 letters)').max(300)
    }).parse(request.body);
    const sup = await prisma.user.findFirst({ where: { id: body.supervisorId, orgId, role: 'SUPERVISOR', isActive: true }, select: { id: true, name: true } });
    if (!sup) return reply.code(404).send({ error: 'Supervisor not found' });
    const chain = await withAncestors(orgId, body.locationId);
    if (!chain.length || chain[0].isActive === false) return reply.code(404).send({ error: 'Location not found' });
    if (chain[0].type !== 'FLOOR') return reply.code(400).send({ error: 'Choose a floor', code: 'NOT_A_FLOOR' });
    const rules = await checkInRules(orgId);
    const scannedAt = new Date();
    const endsAt = await endsAtFor(orgId, sup.id, scannedAt, rules.lasts);
    const checkIn = await prisma.floorCheckIn.create({
      data: {
        orgId, supervisorId: sup.id, locationId: chain[0].id, date: new Date(istDateStr(scannedAt) + 'T00:00:00Z'),
        scannedAt, endsAt, method: 'ADMIN', byUserId: request.user.id, reason: body.reason
      }
    });
    audit({
      ...auditCtx(request), action: 'floor_check_in_by_admin', entityType: 'FloorCheckIn', entityId: checkIn.id,
      newValue: { supervisorId: sup.id, supervisorName: sup.name, locationId: chain[0].id, floorName: pathName(chain, chain[0].id), reason: body.reason, endsAt }
    });
    return reply.code(201).send({ checkIn: { ...checkIn, floorName: pathName(chain, chain[0].id), supervisorName: sup.name } });
  });
}

// Supervisors and admins get separate role checks (each plugin keeps its own hooks).
async function floorCheckInRoutes(fastify) {
  fastify.register(supervisorFloorCheckInRoutes);
  fastify.register(adminFloorCheckInRoutes);
}

module.exports = floorCheckInRoutes;
