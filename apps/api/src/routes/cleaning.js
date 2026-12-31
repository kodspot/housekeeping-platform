'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { uploadToR2 } = require('../lib/r2');
const sharp = require('sharp');
const { audit, auditCtx } = require('../lib/audit');
const { validateImageBuffer } = require('../errors');
const { safeErrorMessage } = require('../lib/redact');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');
const { DEFAULT_ROUND_TIMES, orgRoundTimes, roundOccurrence } = require('../services/round-times');
const { toISTDateKey, dateKeyToUtcMidnight, IST_OFFSET_MS } = require('../services/attendance-calendar');
const { heavyGate } = require('../lib/heavy-gate');
const { Readable } = require('node:stream');
const { checkInNeeded, roomQrCheckIn } = require('../services/floor-check-in');

// Why a room was cleaned again within the same round (CleaningRecord.extraReason).
const EXTRA_REASONS = ['SPILL', 'DISCHARGE', 'COMPLAINT', 'OTHER'];
const ROUNDS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];

function normalizeImageMime(file) {
  const raw = (file && file.mimetype ? String(file.mimetype) : '').toLowerCase().trim();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (raw === 'image/jpeg' || raw === 'image/png' || raw === 'image/webp' || raw === 'image/heic' || raw === 'image/heif') {
    return raw;
  }

  const name = (file && file.filename ? String(file.filename) : '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.heic')) return 'image/heic';
  if (name.endsWith('.heif')) return 'image/heif';
  return null;
}

async function normalizeImageBufferForUpload(buffer, mime, log) {
  // Fast path for natively accepted formats with valid signatures.
  if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
    if (!validateImageBuffer(buffer, mime)) return null;
    return { buffer, mimetype: mime };
  }

  // HEIC/HEIF fallback — convert to JPEG for consistent downstream handling.
  if (mime === 'image/heic' || mime === 'image/heif') {
    try {
      const converted = await sharp(buffer)
        .rotate() // respect EXIF orientation
        .jpeg({ quality: 88, mozjpeg: true })
        .toBuffer();
      if (!validateImageBuffer(converted, 'image/jpeg')) return null;
      return { buffer: converted, mimetype: 'image/jpeg' };
    } catch (err) {
      // The prebuilt sharp has no HEVC decoder, so most HEIC photos end here (bug C8).
      log.warn({ reason: safeErrorMessage(err) }, 'HEIC/HEIF photo could not be converted');
      return null;
    }
  }

  return null;
}

async function cleaningRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);

  function timeInMinutes(h, m) { return h * 60 + m; }
  // Minutes since midnight in India, whatever zone the server's own clock is set to (bug C11).
  function indiaMinutes(now) { return Math.floor(((now.getTime() + 5.5 * 60 * 60 * 1000) % 86400000) / 60000); }

  // True when `nowMins` falls inside the shift's own configured window.
  // Handles both normal (start < end) and overnight (start > end) ranges.
  function isInsideShiftWindow(shift, configs, nowMins) {
    if (shift === 'GENERAL') return true;
    const c = configs[shift];
    if (!c) return false;
    const start = timeInMinutes(c.startHour, c.startMin);
    const end   = timeInMinutes(c.endHour,   c.endMin);
    if (end > start)  return nowMins >= start && nowMins < end;   // normal
    if (end < start)  return nowMins >= start || nowMins < end;   // overnight
    return false; // zero-length window (only valid for GENERAL, handled above)
  }

  // Returns the active shift that started most recently (smallest elapsed time).
  // Used ONLY for labelling — stamping CleaningRecord.expectedShift on late
  // submissions and for analytics overdue/coverage hints. Frontend uses the
  // same picker (supervisor-clean.html getExpectedShift), so backend and UI
  // never disagree when admins configure overlapping windows.
  function getExpectedShiftFromConfig(configs, now) {
    const nowMins = indiaMinutes(now);
    let best = null;
    let bestElapsed = Infinity;
    for (const shift of ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT']) {
      const c = configs[shift];
      if (!c) continue;
      if (!isInsideShiftWindow(shift, configs, nowMins)) continue;
      const start = timeInMinutes(c.startHour, c.startMin);
      const end   = timeInMinutes(c.endHour,   c.endMin);
      const elapsed = (end > start)
        ? (nowMins - start)
        : (nowMins >= start ? (nowMins - start) : (1440 - start + nowMins));
      if (elapsed < bestElapsed) { best = shift; bestElapsed = elapsed; }
    }
    return best || 'GENERAL';
  }

  // Late-submission check: a submission is on-time as long as `now` is inside
  // the submitted shift's own window. Previously this required `shift ===
  // expectedShift` which broke when admins set overlapping cleaning windows
  // (e.g. MORNING 06–14, AFTERNOON 12–18 — at 13:30 both are valid, but the
  // old code picked MORNING first and rejected AFTERNOON as SHIFT_MISMATCH).
  function isWithinShiftWindowConfig(shift, configs, now) {
    if (shift === 'GENERAL') return true;
    const nowMins = indiaMinutes(now);
    return isInsideShiftWindow(shift, configs, nowMins);
  }

  // Check if a shift's time window has already started (rejects future shifts)
  function hasShiftStarted(shift, configs, now) {
    if (shift === 'GENERAL') return true;
    const c = configs[shift];
    if (!c) return true;
    const nowMins = indiaMinutes(now);
    const startMins = timeInMinutes(c.startHour, c.startMin);
    const endMins = timeInMinutes(c.endHour, c.endMin);
    if (endMins > startMins) {
      return nowMins >= startMins;
    }
    // A round over midnight (20:00-06:00) has always started: after it ends, the moment belongs
    // to the night that began the evening before (roundOccurrence, bug N3), so a record pressed
    // at 07:00 is a late one for last night, with a reason, like a day round after it ended.
    // It used to be refused as "not started yet" (bug N4).
    return true;
  }

  // What a submit answers with (also when a record is sent again).
  const SUBMIT_INCLUDE = {
    location: { select: { id: true, name: true, type: true } },
    supervisor: { select: { id: true, name: true } },
    workers: { select: { id: true, name: true } },
    images: { select: { id: true, imageUrl: true, createdAt: true } }
  };
  const CLIENT_REF_RE = /^[A-Za-z0-9-]{10,64}$/;
  // A record that waited on the phone keeps the time she pressed Submit, up to a week back (a day
  // off in between is normal). Filed under the day it arrived it took that day's round.
  const MAX_SEND_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
  // From when a saved record means "already cleaned in this round": the India day, as always. In a
  // round over midnight a second pass after midnight is accepted (this hospital does two), and a
  // cleaning at 01:00 still does not block the round of the next evening (bug N3).
  const sameRoundFrom = (round, at) => new Date(Math.max(round.from.getTime(), dateKeyToUtcMidnight(toISTDateKey(at)).getTime() - IST_OFFSET_MS));
  // ... and until when: the end of that India day. A second pass at 00:30 does not block the first
  // one of 23:00 that was still waiting on another phone.
  const sameRoundTo = (round, at) => new Date(Math.min(round.to.getTime(), dateKeyToUtcMidnight(toISTDateKey(at)).getTime() - IST_OFFSET_MS + 24 * 60 * 60 * 1000));
  const TEXT_MAX = 500; // note and late reason (supervisor-clean.html maxlength)
  // Said only to a page that has the box (it sends a record number); an old page open since before the update keeps its old text.
  const againHint = (clientRef) => (clientRef ? ' If it was cleaned again, tick "Extra cleaning" on the form, choose the reason and submit again.' : '');
  const findByClientRef = (orgId, clientRef) =>
    prisma.cleaningRecord.findFirst({ where: { orgId, clientRef }, include: SUBMIT_INCLUDE });

  // Submit cleaning record (Supervisor) — multipart form
  fastify.post('/cleaning-records', {
    preHandler: [requireRole('SUPERVISOR')]
  }, async (request, reply) => {
    const orgId = request.user.orgId;

    const fieldValue = (f) => {
      if (f == null) return undefined;
      if (typeof f === 'object' && 'value' in f) return f.value;
      return f;
    };

    const locationId = fieldValue(request.body.locationId);
    const workerIdsRaw = fieldValue(request.body.workerIds);
    const shift = fieldValue(request.body.shift) || 'GENERAL';
    const notes = fieldValue(request.body.notes);
    const lateReason = fieldValue(request.body.lateReason);
    const clientRef = fieldValue(request.body.clientRef) || null;
    // Extra cleaning (owner 2026-12-30): the room was already cleaned in this round and was
    // cleaned again, for one of these reasons. Kept apart from the round's own record.
    const extraReason = fieldValue(request.body.extraReason) || null;
    if (extraReason && !EXTRA_REASONS.includes(extraReason)) return reply.code(400).send({ error: 'Choose the reason for the extra cleaning' });
    const submittedAt = Number(fieldValue(request.body.submittedAt));
    const sentAt = Number(fieldValue(request.body.sentAt));

    if (!locationId) return reply.code(400).send({ error: 'locationId is required' });
    if (clientRef && !CLIENT_REF_RE.test(clientRef)) return reply.code(400).send({ error: 'Invalid clientRef' });

    // Sent again from the phone's outbox (lost answer, retry): answer with the saved record.
    if (clientRef) {
      const saved = await findByClientRef(orgId, clientRef);
      if (saved) return saved;
    }

    // The page's own limit on both boxes (maxlength 500), after the resend check so a record
    // saved before this limit is still answered (M53). Browsers send each line break of a
    // multipart field as CRLF but maxlength counts it once, so count it once here too.
    const pageLength = (s) => s.replace(/\r\n/g, '\n').length;
    if (typeof notes === 'string' && pageLength(notes) > TEXT_MAX) {
      return reply.code(400).send({ error: 'Notes must be at most ' + TEXT_MAX + ' characters' });
    }
    if (typeof lateReason === 'string' && pageLength(lateReason) > TEXT_MAX) {
      return reply.code(400).send({ error: 'Late reason must be at most ' + TEXT_MAX + ' characters' });
    }

    // Every check below is made at the moment Submit was pressed on the phone (outbox sends
    // may arrive later). Only the phone's "how long ago" is used (sentAt - submittedAt, both
    // from the phone's clock), so a wrong or changed phone clock cannot move the time; the
    // same correction analytics SDKs use. Up to a week back; otherwise the arrival time.
    // Arrival = when the request came in, not after its photos were read (bug O1).
    const receivedMs = request.receivedAt;
    const waitedMs = sentAt - submittedAt;
    const at = Number.isFinite(waitedMs) && waitedMs >= 0 && waitedMs <= MAX_SEND_DELAY_MS
      ? new Date(receivedMs - waitedMs)
      : new Date(receivedMs);

    // Validate location belongs to same org and is active
    const location = await prisma.location.findFirst({
      where: { id: locationId, orgId, isActive: true }
    });
    if (!location) return reply.code(404).send({ error: 'Location not found or inactive' });

    // A refused attempt is kept for the admin (owner 2026-12-30): who pressed, for which room and
    // round, when, and why it was refused. Not waited for. One press makes one row: the phone
    // does not send a refused record again by itself.
    const noteRefusal = (code, more) => audit({
      ...auditCtx(request), action: 'cleaning_record_refused', entityType: 'Location', entityId: location.id,
      newValue: { code, locationName: location.name, shift: ROUNDS.includes(shift) ? shift : null, clientRef, at: at.toISOString(), ...more } // only a known round is kept: this can run before the round is checked
    });

    // Floor check-in (hospital setting; owner decisions 2026-12-23), judged at press time.
    const needs = await checkInNeeded(orgId, request.user.id, location.id, at);
    if (needs && needs.roomQrChecksIn) {
      await roomQrCheckIn(orgId, request.user.id, needs, at);
    } else if (needs) {
      noteRefusal('CHECK_IN_REQUIRED', { floorName: needs.floorName });
      return reply.code(409).send({
        error: `Check in on ${needs.floorName} first: scan the floor's check-in poster.`,
        code: 'CHECK_IN_REQUIRED', floorId: needs.floorId, floorName: needs.floorName
      });
    }

    // Parse worker IDs
    let workerIdList = [];
    try {
      workerIdList = typeof workerIdsRaw === 'string' ? JSON.parse(workerIdsRaw) : (workerIdsRaw || []);
    } catch { /* array parse failed */ }

    if (!Array.isArray(workerIdList) || workerIdList.length === 0) {
      return reply.code(400).send({ error: 'At least one worker must be selected' });
    }

    // Validate workers belong to same org
    const workers = await prisma.worker.findMany({
      where: { id: { in: workerIdList }, orgId, isActive: true }
    });
    if (workers.length !== workerIdList.length) {
      return reply.code(400).send({ error: 'One or more workers not found or inactive' });
    }

    // Validate shift
    const validShifts = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];
    if (!validShifts.includes(shift)) {
      return reply.code(400).send({ error: 'Invalid shift value' });
    }

    // Block future shifts: cannot submit cleaning for a shift that hasn't started yet
    const shiftConfigs = await orgRoundTimes(prisma, orgId);
    if (!hasShiftStarted(shift, shiftConfigs, at)) {
      noteRefusal('FUTURE_SHIFT');
      return reply.code(400).send({
        error: 'Cannot submit cleaning for the ' + shift + ' round — it has not started yet.',
        code: 'FUTURE_SHIFT'
      });
    }

    // Duplicate submission guard (configurable per org)
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { allowDuplicateCleaning: true }
    });

    // An extra cleaning is one only when the round already has its record; a reason sent for a
    // room not yet cleaned in this round is simply the round's cleaning.
    let isExtra = false;
    if (!org?.allowDuplicateCleaning || extraReason) {
      // Once per round: the India day, or the whole night for a round over midnight (bug N3).
      const round = roundOccurrence(shiftConfigs, shift, at);
      const existingRecord = await prisma.cleaningRecord.findFirst({
        where: {
          orgId,
          locationId,
          shift,
          cleanedAt: { gte: sameRoundFrom(round, at), lt: sameRoundTo(round, at) }
        },
        select: {
          id: true,
          cleanedAt: true,
          supervisor: { select: { name: true } }
        }
      });
      isExtra = !!existingRecord && !!extraReason;
      if (existingRecord && !isExtra && !org?.allowDuplicateCleaning) {
        // The same record sent again while its first copy was being saved: answer with that copy.
        const saved = clientRef && await findByClientRef(orgId, clientRef);
        if (saved) return saved;
        const time = existingRecord.cleanedAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
        noteRefusal('DUPLICATE_CLEANING', { existingRecordId: existingRecord.id });
        return reply.code(409).send({
          error: `This location was already cleaned for the ${shift} round today at ${time} by ${existingRecord.supervisor?.name || 'a supervisor'}.${againHint(clientRef)}`,
          code: 'DUPLICATE_CLEANING',
          existingRecordId: existingRecord.id,
          canBeExtra: true
        });
      }
    }

    // Shift validation: detect if submission is outside the shift window
    const expectedShift = getExpectedShiftFromConfig(shiftConfigs, at);
    // An extra cleaning happens when it is needed, not in the round's hours: it is never "late".
    const isLate = !isExtra && !isWithinShiftWindowConfig(shift, shiftConfigs, at);

    // If submitting outside the shift window, lateReason is required. Checked before any photo
    // is stored, so a refused record leaves no photo behind (C1).
    if (isLate && (!lateReason || !lateReason.trim())) {
      noteRefusal('SHIFT_MISMATCH', { expectedShift });
      return reply.code(400).send({
        error: 'You are submitting for the ' + shift + ' round outside its time window (the ' + expectedShift + ' round is running now). Please provide a reason.',
        code: 'SHIFT_MISMATCH',
        expectedShift
      });
    }

    // Handle image upload(s)
    const imageField = request.body.image;
    if (!imageField) return reply.code(400).send({ error: 'At least one image is required' });

    const files = Array.isArray(imageField) ? imageField : [imageField];
    const uploadedUrls = [];
    let uploadFailures = 0;

    for (const file of files) {
      const normalizedMime = normalizeImageMime(file);
      if (!normalizedMime) {
        return reply.code(400).send({ error: 'Invalid image type. Only JPG, PNG, WebP, HEIC allowed.' });
      }

      const rawBuffer = await file.toBuffer();
      if (rawBuffer.length > MAX_IMAGE_UPLOAD_BYTES) {
        return reply.code(400).send({ error: 'Image too large. Max ' + MAX_IMAGE_UPLOAD_MB + 'MB per file.' });
      }

      const normalized = await normalizeImageBufferForUpload(rawBuffer, normalizedMime, request.log);
      if (!normalized && (normalizedMime === 'image/heic' || normalizedMime === 'image/heif')) {
        return reply.code(400).send({ error: 'HEIC photos cannot be read. Please take the photo again with the camera, or choose a JPG photo.' });
      }
      if (!normalized) {
        return reply.code(400).send({ error: 'Invalid image file. Please upload a valid JPG, PNG, WebP, or HEIC image.' });
      }

      try {
        const url = await uploadToR2(normalized.buffer, normalized.mimetype, orgId);
        uploadedUrls.push(url);
      } catch (uploadErr) {
        uploadFailures++;
        fastify.log.error({ err: uploadErr, orgId, locationId }, 'R2 image upload failed — continuing with remaining images');
      }
    }

    if (uploadedUrls.length === 0) {
      return reply.code(502).send({ error: 'Image upload failed. Please check your network and try again.', code: 'UPLOAD_FAILED' });
    }

    const record = await prisma.$transaction(async (tx) => {
      // Re-check duplicate inside transaction. A read then a write is not enough on its own: two
      // supervisors at the same moment both read nothing (bug C7). Lock this room and round until
      // the transaction ends, so the second one waits and then sees the first record.
      if (!org?.allowDuplicateCleaning && !isExtra) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId + '|' + locationId + '|' + shift}))`;
        const round = roundOccurrence(shiftConfigs, shift, at);
        const dup = await tx.cleaningRecord.findFirst({
          where: { orgId, locationId, shift, cleanedAt: { gte: sameRoundFrom(round, at), lt: sameRoundTo(round, at) } },
          select: { id: true, cleanedAt: true, supervisor: { select: { name: true } } }
        });
        if (dup) {
          const time = dup.cleanedAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
          const err = new Error(`This location was already cleaned for the ${shift} round today at ${time} by ${dup.supervisor?.name || 'a supervisor'}.${againHint(clientRef)}`);
          err.statusCode = 409;
          err.code = 'DUPLICATE_CLEANING';
          err.existingRecordId = dup.id;
          throw err;
        }
      }
      return tx.cleaningRecord.create({
        data: {
          orgId,
          locationId,
          supervisorId: request.user.id,
          shift,
          expectedShift: isLate ? expectedShift : null,
          isLate,
          lateReason: isLate ? (lateReason || '').trim() : null,
          extraReason: isExtra ? extraReason : null,
          notes: notes || null,
          cleanedAt: at,
          clientRef,
          workers: { connect: workerIdList.map(id => ({ id })) },
          images: {
            create: uploadedUrls.map(url => ({ imageUrl: url }))
          }
        },
        include: SUBMIT_INCLUDE
      });
    // The photos are already in the bucket: at a busy moment wait for a connection as long as any
    // other query does (Prisma's pool_timeout, 10 s), not the 2 s default, rather than make the
    // phone send them all again (load check L5).
    }, { maxWait: 10000 }).catch(async err => {
      // The same record arrived twice at the same moment: the other copy was saved (the unique
      // clientRef, or the "already cleaned" re-check that waited for it on the room's lock).
      if ((err.code === 'P2002' || err.code === 'DUPLICATE_CLEANING') && clientRef) {
        const saved = await findByClientRef(orgId, clientRef);
        if (saved) { reply.send(saved); return null; }
      }
      if (err.statusCode === 409) {
        noteRefusal(err.code || 'DUPLICATE_CLEANING', { existingRecordId: err.existingRecordId });
        reply.code(409).send({ error: err.message, code: err.code, existingRecordId: err.existingRecordId });
        return null;
      }
      throw err;
    });
    if (!record) return;

    // If some images failed upload, include a warning (record still saved)
    if (uploadFailures > 0) {
      audit({ ...auditCtx(request), action: 'cleaning_image_upload_partial_failure', entityType: 'CleaningRecord', entityId: record.id, newValue: { locationId, shift, uploadedCount: uploadedUrls.length, failedCount: uploadFailures } });
      return { ...record, _warning: `${uploadFailures} image(s) failed to upload. The cleaning record was saved with ${uploadedUrls.length} image(s).` };
    }

    audit({ ...auditCtx(request), action: 'cleaning_record_submitted', entityType: 'CleaningRecord', entityId: record.id, newValue: { locationId, locationName: record.location?.name, shift, workerCount: workerIdList.length, imageCount: uploadedUrls.length, isLate, ...(isExtra ? { extraReason } : {}) } });

    return record;
  });

  // List cleaning records
  fastify.get('/cleaning-records', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request) => {
    const orgId = request.user.orgId;
    const { locationId, workerId, supervisorId, shift, from, to, status, page, limit, search, isLate, sort } = request.query;

    const where = { orgId };
    if (locationId) where.locationId = locationId;
    if (shift) where.shift = shift;
    if (status) where.status = status;
    if (workerId) where.workers = { some: { id: workerId } };
    if (isLate === 'true') where.isLate = true;
    if (isLate === 'false') where.isLate = false;

    // Search by location name
    if (search && search.trim()) {
      where.location = { name: { contains: search.trim(), mode: 'insensitive' } };
    }

    // Admin can filter by supervisorId; supervisors see only own records
    if (request.user.role === 'SUPERVISOR') {
      where.supervisorId = request.user.id;
    } else if (supervisorId) {
      where.supervisorId = supervisorId;
    }

    if (from || to) {
      where.cleanedAt = {};
      if (from) where.cleanedAt.gte = new Date(from.length === 10 ? from + 'T00:00:00+05:30' : from);
      if (to) where.cleanedAt.lte = new Date(to.length === 10 ? to + 'T23:59:59.999+05:30' : to);
    } else {
      // Default visibility window: last 30 days, to keep the default list light.
      // Photos are kept, so callers pass ?from=/?to= for older records (the admin
      // page's date filters do; CSV export uses /cleaning-records/export which
      // keeps its own explicit window handling).
      const thirty = new Date();
      thirty.setDate(thirty.getDate() - 30);
      where.cleanedAt = { gte: thirty };
    }

    const take = Math.min(parseInt(limit) || 50, 100);
    const skip = ((parseInt(page) || 1) - 1) * take;

    // Determine sort order
    let orderBy = { cleanedAt: 'desc' };
    if (sort === 'oldest') orderBy = { cleanedAt: 'asc' };
    if (sort === 'location') orderBy = [{ location: { name: 'asc' } }, { cleanedAt: 'desc' }];

    const [rows, total, flaggedCount, lateCount] = await Promise.all([
      prisma.cleaningRecord.findMany({
        where,
        orderBy,
        take,
        skip,
        include: {
          location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } },
          supervisor: { select: { id: true, name: true } },
          workers: { select: { id: true, name: true } },
          images: { select: { id: true, imageUrl: true } }
        }
      }),
      prisma.cleaningRecord.count({ where }),
      prisma.cleaningRecord.count({ where: { ...where, status: 'FLAGGED' } }),
      prisma.cleaningRecord.count({ where: { ...where, isLate: true } })
    ]);
    // Every photo is already loaded; Prisma's _count counted every hospital's photos on each call (load check).
    const records = rows.map(r => ({ ...r, _count: { images: r.images.length } }));

    const pages = Math.ceil(total / take);
    return { records, total, page: Math.floor(skip / take) + 1, pages, totalPages: pages, flaggedCount, lateCount };
  });

  // Get single cleaning record
  fastify.get('/cleaning-records/:id', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    const { id } = request.params;
    const record = await prisma.cleaningRecord.findFirst({
      where: { id, orgId: request.user.orgId },
      include: {
        location: { select: { id: true, name: true, type: true, qrCode: true, parent: { select: { name: true } } } },
        supervisor: { select: { id: true, name: true, email: true } },
        workers: { select: { id: true, name: true, phone: true } },
        images: { select: { id: true, imageUrl: true, createdAt: true } }
      }
    });
    if (!record) return reply.code(404).send({ error: 'Record not found' });
    return record;
  });

  // Export cleaning records as CSV (Admin only)
  fastify.get('/cleaning-records/export', {
    // A whole-history export is a heavy report: one per hospital at a time (bug S15).
    preHandler: [requireRole('ADMIN'), heavyGate.enter], onResponse: heavyGate.leave, onRequestAbort: heavyGate.leave
  }, async (request, reply) => {
    const orgId = request.user.orgId;
    const { locationId, shift, from, to, status, isLate } = request.query;

    const where = { orgId };
    if (locationId) where.locationId = locationId;
    if (shift) where.shift = shift;
    if (status) where.status = status;
    if (isLate === 'true') where.isLate = true;
    if (from || to) {
      where.cleanedAt = {};
      if (from) where.cleanedAt.gte = new Date(from.length === 10 ? from + 'T00:00:00+05:30' : from);
      if (to) where.cleanedAt.lte = new Date(to.length === 10 ? to + 'T23:59:59.999+05:30' : to);
    }

    // Read in batches and stream the file out (bug C3: it silently stopped at the newest 5,000
    // rows). Memory stays bounded whatever the period; the bytes are as before.
    const BATCH = 2000;
    const include = {
      location: { select: { name: true, type: true } },
      supervisor: { select: { name: true } },
      workers: { select: { name: true } }
    };

    // Build CSV
    const esc = (v) => {
      if (v == null) return '';
      let s = String(v);
      // Guard against CSV formula injection
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return s.includes(',') || s.includes('"') || s.includes('\n') ? '"' + s.replace(/"/g, '""') + '"' : s;
    };

    const header = 'Date,Time,Location,Type,Shift,Supervisor,Workers,Status,Late,Late Reason,Notes,Extra Cleaning';
    const row = (r) => {
      const d = new Date(r.cleanedAt);
      return [
        d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }),
        d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
        esc(r.location?.name),
        esc(r.location?.type),
        r.shift,
        esc(r.supervisor?.name),
        esc(r.workers?.map(w => w.name).join('; ')),
        r.status,
        r.isLate ? 'Yes' : 'No',
        esc(r.lateReason),
        esc(r.notes),
        r.extraReason || '' // SPILL, DISCHARGE, COMPLAINT or OTHER: cleaned again within the round
      ].join(',');
    };

    async function* lines() {
      yield header;
      let cursor = null;
      for (;;) {
        const batch = await prisma.cleaningRecord.findMany({
          where,
          orderBy: [{ cleanedAt: 'desc' }, { id: 'desc' }],
          take: BATCH,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          include
        });
        for (const r of batch) yield '\n' + row(r);
        if (batch.length < BATCH) return;
        cursor = batch[batch.length - 1].id;
      }
    }
    audit({ ...auditCtx(request), action: 'cleaning_records_exported', newValue: { from, to } });
    const filename = `cleaning-records-${new Date().toISOString().split('T')[0]}.csv`;

    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${filename}"`);
    return reply.send(Readable.from(lines()));
  });

  // Flag / unflag a cleaning record (Admin only)
  fastify.patch('/cleaning-records/:id/flag', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const record = await prisma.cleaningRecord.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!record) return reply.code(404).send({ error: 'Record not found' });

    const newStatus = record.status === 'FLAGGED' ? 'SUBMITTED' : 'FLAGGED';
    const reason = request.body && typeof request.body.reason === 'string' ? request.body.reason.trim() : null;
    // The page's limit (admin-cleaning.html #flagReason maxlength); unflagging stores no reason.
    if (newStatus === 'FLAGGED' && reason && reason.length > TEXT_MAX) {
      return reply.code(400).send({ error: 'Flag reason must be at most ' + TEXT_MAX + ' characters' });
    }

    const updated = await prisma.cleaningRecord.update({
      where: { id },
      data: {
        status: newStatus,
        flagReason: newStatus === 'FLAGGED' ? (reason || null) : null
      }
    });

    await prisma.auditLog.create({
      data: {
        orgId: request.user.orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: newStatus === 'FLAGGED' ? 'cleaning_record_flagged' : 'cleaning_record_unflagged',
        entityType: 'CleaningRecord',
        entityId: id,
        newValue: newStatus === 'FLAGGED' && reason ? { reason } : undefined
      }
    });

    return updated;
  });

  // ── Shift Config: Get org shift timings ──
  fastify.get('/shift-config', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request) => {
    const orgId = request.user.orgId;
    const rows = await prisma.shiftConfig.findMany({ where: { orgId } });
    const savedShifts = new Set(rows.map(r => r.shift));
    const savedMap = {};
    for (const r of rows) savedMap[r.shift] = r;
    const configs = { ...DEFAULT_ROUND_TIMES };
    for (const r of rows) {
      configs[r.shift] = {
        startHour: r.startHour, startMin: r.startMin,
        endHour: r.endHour, endMin: r.endMin,
        lunchStartHour: r.lunchStartHour, lunchStartMin: r.lunchStartMin,
        lunchDurationMins: r.lunchDurationMins
      };
    }
    return ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'].map(shift => ({
      shift,
      startHour: configs[shift].startHour,
      startMin: configs[shift].startMin,
      endHour: configs[shift].endHour,
      endMin: configs[shift].endMin,
      lunchStartHour: configs[shift].lunchStartHour ?? null,
      lunchStartMin: configs[shift].lunchStartMin ?? null,
      lunchDurationMins: configs[shift].lunchDurationMins ?? null,
      isDefault: !savedShifts.has(shift),
      isActive: savedMap[shift] ? savedMap[shift].isActive : true
    }));
  });

  // ── Org Cleaning Settings: Get ──
  fastify.get('/cleaning-settings', {
    preHandler: [requireRole('ADMIN')]
  }, async (request) => {
    const org = await prisma.organization.findUnique({
      where: { id: request.user.orgId },
      select: { allowDuplicateCleaning: true }
    });
    return { allowDuplicateCleaning: org?.allowDuplicateCleaning ?? false };
  });

  // ── Org Cleaning Settings: Update ──
  fastify.patch('/cleaning-settings', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const schema = z.object({
      allowDuplicateCleaning: z.boolean()
    });
    const data = schema.parse(request.body);

    const updated = await prisma.organization.update({
      where: { id: request.user.orgId },
      data: { allowDuplicateCleaning: data.allowDuplicateCleaning },
      select: { allowDuplicateCleaning: true }
    });

    await prisma.auditLog.create({
      data: {
        orgId: request.user.orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'cleaning_settings_updated',
        entityType: 'Organization',
        newValue: data
      }
    });

    return updated;
  });

  // ── My Day: supervisor's own cleaning records + ticket activity for a given date (default today, IST) ──
  // GET /api/my-day?date=YYYY-MM-DD&days=N
  //   - days=1 (default): single-day view, returns records for `date`
  //   - days=2..30: range view, returns records for the last N IST days ending at `date`
  // Returns { date, days, from, cleaning: { count, records }, tickets: { count, records } }
  fastify.get('/my-day', {
    preHandler: [requireRole('SUPERVISOR', 'ADMIN')]
  }, async (request) => {
    const orgId = request.user.orgId;
    const userId = request.user.id;

    // Compute IST day window. Default to "today in IST".
    // Accepts ?date=YYYY-MM-DD; falls back to current IST day.
    let dateStr = (request.query.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const now = new Date();
      // Convert UTC to IST (UTC+5:30) by adding offset, then formatting YMD.
      const istMs = now.getTime() + (5.5 * 60 * 60 * 1000);
      const ist = new Date(istMs);
      const y = ist.getUTCFullYear();
      const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
      const d = String(ist.getUTCDate()).padStart(2, '0');
      dateStr = `${y}-${m}-${d}`;
    }

    // Clamp `days` to [1, 30]. Anything outside this range is treated as 1.
    // Caps the size of one request; any past date can be chosen (photos are kept).
    let days = parseInt(request.query.days, 10);
    if (!Number.isFinite(days) || days < 1) days = 1;
    if (days > 30) days = 30;

    const dayEnd   = new Date(dateStr + 'T23:59:59.999+05:30');
    // Range start = dateStr - (days-1) days at 00:00 IST.
    const fromDateObj = new Date(dateStr + 'T00:00:00+05:30');
    fromDateObj.setUTCDate(fromDateObj.getUTCDate() - (days - 1));
    const dayStart = fromDateObj;
    // Format `from` as YYYY-MM-DD (IST) for the client to display.
    const fromY = fromDateObj.getUTCFullYear();
    const fromM = String(fromDateObj.getUTCMonth() + 1).padStart(2, '0');
    const fromD = String(fromDateObj.getUTCDate()).padStart(2, '0');
    const fromStr = `${fromY}-${fromM}-${fromD}`;

    // Cleaning records I submitted in this window
    const cleaningWhere = {
      orgId,
      supervisorId: userId,
      cleanedAt: { gte: dayStart, lte: dayEnd }
    };

    // Tickets I resolved (or am currently working on) in this window
    // - resolved by me today: resolvedAt in window AND any of my resolutions
    //   (resolvedBy is not tracked; we infer via assignedToId === me AND resolvedAt set)
    // - picked up but still IN_PROGRESS today
    const ticketWhere = {
      orgId,
      assignedToId: userId,
      OR: [
        { resolvedAt: { gte: dayStart, lte: dayEnd } },
        { status: 'IN_PROGRESS', updatedAt: { gte: dayStart, lte: dayEnd } }
      ]
    };

    const [cleaningRows, ticketRecords] = await Promise.all([
      prisma.cleaningRecord.findMany({
        where: cleaningWhere,
        orderBy: { cleanedAt: 'desc' },
        select: {
          id: true,
          shift: true,
          cleanedAt: true,
          isLate: true,
          status: true,
          notes: true,
          expectedShift: true,
          lateReason: true,
          extraReason: true,
          flagReason: true,
          location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } },
          images: { select: { id: true, imageUrl: true } },
          workers: { select: { id: true, name: true } }
        }
      }),
      prisma.ticket.findMany({
        where: ticketWhere,
        orderBy: [{ resolvedAt: 'desc' }, { updatedAt: 'desc' }],
        select: {
          id: true,
          title: true,
          status: true,
          priority: true,
          resolvedAt: true,
          resolvedImageUrl: true,
          resolvedNote: true,
          imageUrl: true,
          imageUrls: true,
          updatedAt: true,
          createdAt: true,
          location: { select: { id: true, name: true, type: true } }
        }
      })
    ]);
    // Which working day or night each record belongs to, for the page's headings ("Night of
    // 28 Dec"): the rule today's screens use (roundOccurrence: a round over midnight is one night,
    // so 03:00 belongs to the night that began the evening before). Which records the day lists
    // is not changed by this (owner review 29 Dec 2026).
    const times = await orgRoundTimes(prisma, orgId);
    const overMidnight = (shift) => {
      const c = shift === 'GENERAL' ? null : times[shift];
      return !!c && c.endHour * 60 + (c.endMin || 0) < c.startHour * 60 + (c.startMin || 0);
    };
    // Workers and photos are already loaded; Prisma's _count counted every hospital's rows (load check).
    const cleaningRecords = cleaningRows.map(({ extraReason, ...r }) => ({
      ...r,
      ...(extraReason ? { extraReason } : {}), // only on an extra cleaning; every other record's answer is as it always was
      _count: { workers: r.workers.length, images: r.images.length },
      nightRound: overMidnight(r.shift),
      roundDate: toISTDateKey(roundOccurrence(times, r.shift, r.cleanedAt).from)
    }));

    return {
      date: dateStr,
      days,
      from: fromStr,
      cleaning: { count: cleaningRecords.length, records: cleaningRecords },
      tickets:  { count: ticketRecords.length,   records: ticketRecords }
    };
  });
}

module.exports = cleaningRoutes;
