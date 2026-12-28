'use strict';

// Vacant rooms API (owner rules 2026-12-23). Rules and data model:
// services/room-vacancy.js and prisma RoomVacancy. Every query is limited to the user's
// hospital (orgId).

const { z } = require('zod');
const { Prisma } = require('@prisma/client');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { audit, auditCtx } = require('../lib/audit');
const { uploadToR2 } = require('../lib/r2');
const { validateImageBuffer } = require('../errors');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');
const { istAt, pathName, checkInNeeded, roomQrCheckIn } = require('../services/floor-check-in');
const { MARK_ERRORS, vacancyEnabled, notMarkable, openVacancies, endVacancies } = require('../services/room-vacancy');

const MAX_AGE_MS = 24 * 60 * 60 * 1000; // an offline mark may arrive up to 24 h after it was pressed
const CLIENT_REF_RE = /^[A-Za-z0-9_-]{8,64}$/;
const reasonField = z.string().trim().min(5, 'Give a reason (at least 5 letters)').max(300);

// The moment the button was pressed: the phone says how long ago (by its own clock, as
// cleaning records and floor check-ins do), counted back from when the request came in
// (receivedAt, not after the photo was read: bug O1); anything else means that moment.
function pressedAt(agoMs, receivedAt) {
  const n = Number(agoMs);
  return new Date(receivedAt - (Number.isFinite(n) && n >= 0 && n <= MAX_AGE_MS ? n : 0));
}

const fieldValue = (f) => (f != null && typeof f === 'object' && 'value' in f ? f.value : f);

const LIST_MAX = 500; // rows in the admin list

// Like withAncestors (services/floor-check-in.js) for a whole list: the locations and their
// parents loaded one tree level per query (M60), then each chain read from memory.
// The same helper is in routes/floor-check-ins.js.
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

async function supervisorRoomVacancyRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('SUPERVISOR'));

  // The cleaning screen asks before showing the room: can it be marked empty, is it vacant now?
  fastify.get('/room-vacancies/room', async (request, reply) => {
    const orgId = request.user.orgId;
    const { locationId } = z.object({ locationId: z.string().uuid() }).parse(request.query);
    const location = await prisma.location.findFirst({ where: { id: locationId, orgId, isActive: true }, select: { id: true, type: true } });
    if (!location) return reply.code(404).send({ error: 'Location not found' });
    const [enabled, why, open] = await Promise.all([vacancyEnabled(orgId), notMarkable(orgId, location), openVacancies(orgId, locationId)]);
    let vacancy = null;
    if (open.length) {
      const by = await prisma.user.findFirst({ where: { id: open[0].vacantById, orgId }, select: { name: true } });
      vacancy = { id: open[0].id, vacantAt: open[0].vacantAt, byName: by ? by.name : null };
    }
    return { enabled, canMark: enabled && !why && !vacancy, vacancy };
  });

  // "Room empty (no patient)": one photo, taken at the room.
  fastify.post('/room-vacancies', async (request, reply) => {
    const orgId = request.user.orgId;
    if (!request.isMultipart()) return reply.code(400).send({ error: 'Multipart form data required' });
    const body = request.body || {};
    const parsed = z.object({
      locationId: z.string().uuid(),
      clientRef: z.string().regex(CLIENT_REF_RE).optional()
    }).parse({ locationId: fieldValue(body.locationId), clientRef: fieldValue(body.clientRef) || undefined });
    const at = pressedAt(fieldValue(body.agoMs), request.receivedAt);

    if (parsed.clientRef) { // the same offline mark sent again: saved once
      const prev = await prisma.roomVacancy.findUnique({ where: { orgId_clientRef: { orgId, clientRef: parsed.clientRef } } });
      if (prev) return reply.code(200).send({ vacancy: prev, duplicate: true });
    }
    if (!(await vacancyEnabled(orgId))) {
      return reply.code(409).send({ error: 'Vacant rooms are not used in this hospital', code: 'VACANT_OFF' });
    }
    const location = await prisma.location.findFirst({ where: { id: parsed.locationId, orgId, isActive: true }, select: { id: true, type: true, name: true } });
    if (!location) return reply.code(404).send({ error: 'Location not found' });
    const why = await notMarkable(orgId, location);
    if (why) return reply.code(400).send({ error: MARK_ERRORS[why], code: why });

    // The same floor check-in rule as cleaning, judged at press time.
    const needs = await checkInNeeded(orgId, request.user.id, location.id, at);
    if (needs && needs.roomQrChecksIn) {
      await roomQrCheckIn(orgId, request.user.id, needs, at);
    } else if (needs) {
      return reply.code(409).send({
        error: `Check in on ${needs.floorName} first: scan the floor's check-in poster.`,
        code: 'CHECK_IN_REQUIRED', floorId: needs.floorId, floorName: needs.floorName
      });
    }
    // Marked empty already: by the other copy of this same mark (sent twice at once, answered
    // as a mark sent again), or by someone else.
    const alreadyVacant = async () => {
      const prev = parsed.clientRef && await prisma.roomVacancy.findUnique({ where: { orgId_clientRef: { orgId, clientRef: parsed.clientRef } } });
      if (prev) return reply.code(200).send({ vacancy: prev, duplicate: true });
      return reply.code(409).send({ error: 'This room is already marked empty', code: 'ALREADY_VACANT' });
    };
    if ((await openVacancies(orgId, location.id)).length) return alreadyVacant();

    const file = Array.isArray(body.image) ? body.image[0] : body.image;
    if (!file || !file.mimetype) return reply.code(400).send({ error: 'A photo of the empty room is required', code: 'PHOTO_REQUIRED' });
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return reply.code(400).send({ error: 'Invalid image type' });
    const buffer = await file.toBuffer();
    if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) return reply.code(400).send({ error: 'Photo must be under ' + MAX_IMAGE_UPLOAD_MB + 'MB' });
    if (!validateImageBuffer(buffer, file.mimetype)) return reply.code(400).send({ error: 'Invalid image file' });
    const photoUrl = await uploadToR2(buffer, file.mimetype, orgId);

    // Check again and save with the room locked (bug V1: two marks at the same moment both
    // passed the check above and both saved). The second waits, then finds the first.
    let vacancy;
    try {
      vacancy = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId + '|' + location.id + '|vacant'}))`;
        if ((await openVacancies(orgId, location.id, tx)).length) return null;
        return tx.roomVacancy.create({
          data: { orgId, locationId: location.id, vacantAt: at, vacantById: request.user.id, photoUrl, clientRef: parsed.clientRef || null }
        });
      }, { maxWait: 10000 }); // the photo is stored: wait for a connection like any query (L5)
    } catch (err) {
      if (err && err.code === 'P2002' && parsed.clientRef) { // two copies of one offline mark raced
        const prev = await prisma.roomVacancy.findUnique({ where: { orgId_clientRef: { orgId, clientRef: parsed.clientRef } } });
        if (prev) return reply.code(200).send({ vacancy: prev, duplicate: true });
      }
      throw err;
    }
    if (!vacancy) return alreadyVacant();
    audit({
      ...auditCtx(request), action: 'room_marked_vacant', entityType: 'RoomVacancy', entityId: vacancy.id,
      newValue: { locationId: location.id, locationName: location.name, vacantAt: at, photoUrl }
    });
    return reply.code(201).send({ vacancy });
  });

  // "Patient is here now": one tap, no photo. By room, so it also works for a mark that is
  // still waiting on the phone; nothing running = nothing to do.
  fastify.post('/room-vacancies/occupied', async (request, reply) => {
    const orgId = request.user.orgId;
    const body = z.object({ locationId: z.string().uuid(), agoMs: z.number().optional() }).parse(request.body);
    const location = await prisma.location.findFirst({ where: { id: body.locationId, orgId }, select: { id: true, name: true } });
    if (!location) return reply.code(404).send({ error: 'Location not found' });
    const at = pressedAt(body.agoMs, request.receivedAt);
    const ended = await endVacancies(orgId, location.id, at, request.user.id);
    for (const v of ended) {
      audit({
        ...auditCtx(request), action: 'room_marked_occupied', entityType: 'RoomVacancy', entityId: v.id,
        newValue: { locationId: location.id, locationName: location.name, vacantAt: v.vacantAt, occupiedAt: v.occupiedAt }
      });
    }
    return { ended: ended.length };
  });
}

// ── Admin: the vacancy list, ending and rejecting ──
async function adminRoomVacancyRoutes(fastify) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  const own = async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) { reply.code(400).send({ error: 'Choose a hospital first' }); return null; }
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const vacancy = await prisma.roomVacancy.findFirst({ where: { id, orgId } });
    if (!vacancy) { reply.code(404).send({ error: 'Vacancy not found' }); return null; }
    return vacancy;
  };

  // state=open: rooms vacant now, longest first. state=all: every vacancy that began in
  // the India-date range (newest first), for history. cleanedSince = the first cleaning
  // recorded in the room after it was marked empty (and before it was occupied again).
  fastify.get('/room-vacancies', async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) return reply.code(400).send({ error: 'Choose a hospital first' });
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const q = z.object({
      state: z.enum(['open', 'all']).default('open'),
      from: z.string().regex(dateRe).optional(),
      to: z.string().regex(dateRe).optional(),
      locationId: z.string().uuid().optional()
    }).parse(request.query);
    const where = { orgId };
    if (q.locationId) where.locationId = q.locationId;
    if (q.state === 'open') Object.assign(where, { occupiedAt: null, rejectedAt: null });
    else if (q.from || q.to) {
      where.vacantAt = {};
      if (q.from) where.vacantAt.gte = new Date(istAt(q.from, 0, 0));
      if (q.to) where.vacantAt.lt = new Date(istAt(q.to, 24, 0));
    }
    // One row more than shown, to tell the page the list was cut (M60).
    const rows = await prisma.roomVacancy.findMany({ where, orderBy: { vacantAt: q.state === 'open' ? 'asc' : 'desc' }, take: LIST_MAX + 1 });
    const truncated = rows.length > LIST_MAX;
    if (truncated) rows.length = LIST_MAX;
    const userIds = [...new Set(rows.flatMap((r) => [r.vacantById, r.occupiedById, r.rejectedById]).filter(Boolean))];
    const users = userIds.length ? await prisma.user.findMany({ where: { orgId, id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    const chainOf = await chainsFor(orgId, rows.map((r) => r.locationId));
    // The first cleaning in each vacancy's own time window, for the whole list in one query.
    const firstCleaned = new Map();
    if (rows.length) {
      const found = await prisma.$queryRaw`
        SELECT v.id, (SELECT MIN(c."cleanedAt") FROM "CleaningRecord" c
                      WHERE c."orgId" = v."orgId" AND c."locationId" = v."locationId" AND c."cleanedAt" >= v."vacantAt"
                        AND (v."occupiedAt" IS NULL OR c."cleanedAt" <= v."occupiedAt")) AS "cleanedSince"
        FROM "RoomVacancy" v WHERE v."orgId" = ${orgId} AND v.id IN (${Prisma.join(rows.map((r) => r.id))})`;
      for (const f of found) firstCleaned.set(f.id, f.cleanedSince);
    }
    const vacancies = [];
    for (const r of rows) {
      const chain = chainOf(r.locationId);
      vacancies.push({
        id: r.id, locationId: r.locationId, roomName: chain.length ? pathName(chain, chain[0].id) : null,
        vacantAt: r.vacantAt, createdAt: r.createdAt, vacantByName: names.get(r.vacantById) || null, photoUrl: r.photoUrl,
        occupiedAt: r.occupiedAt, occupiedByName: names.get(r.occupiedById) || null, endReason: r.endReason,
        rejectedAt: r.rejectedAt, rejectedByName: names.get(r.rejectedById) || null, rejectReason: r.rejectReason,
        cleanedSince: firstCleaned.get(r.id) || null,
        status: r.rejectedAt ? 'REJECTED' : r.occupiedAt ? 'ENDED' : 'VACANT'
      });
    }
    return { vacancies, truncated };
  });

  // The room is in use again (the admin knows before a supervisor scans it).
  fastify.post('/room-vacancies/:id/end', async (request, reply) => {
    const vacancy = await own(request, reply);
    if (!vacancy) return;
    const { reason } = z.object({ reason: reasonField }).parse(request.body);
    if (vacancy.occupiedAt || vacancy.rejectedAt) return reply.code(409).send({ error: 'This vacancy has already ended', code: 'NOT_OPEN' });
    const updated = await prisma.roomVacancy.update({
      where: { id: vacancy.id }, data: { occupiedAt: new Date(), occupiedById: request.user.id, endReason: reason }
    });
    audit({
      ...auditCtx(request), action: 'room_vacancy_ended_by_admin', entityType: 'RoomVacancy', entityId: vacancy.id,
      newValue: { locationId: vacancy.locationId, occupiedAt: updated.occupiedAt, reason }
    });
    return { vacancy: updated };
  });

  // The vacancy was never true: the sums ignore it, so its uncleaned rounds count as
  // missed again. A running vacancy also ends now. Nothing is deleted.
  fastify.post('/room-vacancies/:id/reject', async (request, reply) => {
    const vacancy = await own(request, reply);
    if (!vacancy) return;
    const { reason } = z.object({ reason: reasonField }).parse(request.body);
    if (vacancy.rejectedAt) return reply.code(409).send({ error: 'This vacancy is already rejected', code: 'ALREADY_REJECTED' });
    const now = new Date();
    const updated = await prisma.roomVacancy.update({
      where: { id: vacancy.id },
      data: {
        rejectedAt: now, rejectedById: request.user.id, rejectReason: reason,
        ...(vacancy.occupiedAt ? {} : { occupiedAt: now, occupiedById: request.user.id })
      }
    });
    audit({
      ...auditCtx(request), action: 'room_vacancy_rejected', entityType: 'RoomVacancy', entityId: vacancy.id,
      oldValue: { occupiedAt: vacancy.occupiedAt }, newValue: { locationId: vacancy.locationId, rejectedAt: now, reason }
    });
    return { vacancy: updated };
  });

  // Undo a rejection (as unflagging a cleaning record). The vacancy counts again for the
  // time it ran; one that was still running when rejected stays ended at that moment.
  fastify.post('/room-vacancies/:id/unreject', async (request, reply) => {
    const vacancy = await own(request, reply);
    if (!vacancy) return;
    if (!vacancy.rejectedAt) return reply.code(409).send({ error: 'This vacancy is not rejected', code: 'NOT_REJECTED' });
    const updated = await prisma.roomVacancy.update({
      where: { id: vacancy.id }, data: { rejectedAt: null, rejectedById: null, rejectReason: null }
    });
    audit({
      ...auditCtx(request), action: 'room_vacancy_unrejected', entityType: 'RoomVacancy', entityId: vacancy.id,
      oldValue: { rejectedAt: vacancy.rejectedAt, reason: vacancy.rejectReason }, newValue: { locationId: vacancy.locationId }
    });
    return { vacancy: updated };
  });
}

// Supervisors and admins get separate role checks (each plugin keeps its own hooks).
async function roomVacancyRoutes(fastify) {
  fastify.register(supervisorRoomVacancyRoutes);
  fastify.register(adminRoomVacancyRoutes);
}

module.exports = roomVacancyRoutes;
