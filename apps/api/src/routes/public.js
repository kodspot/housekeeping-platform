'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { uploadToR2, getFromR2 } = require('../lib/r2');
const { byIpAnd, fieldOf, perAddressLimit } = require('../middleware/rateLimits');
const { validateImageBuffer } = require('../errors');
const { audit } = require('../lib/audit');
const { notifyAdmins, notifySupervisors, createNotification } = require('./notifications');
const { emailAdmins, escHtml } = require('../lib/email');
const crypto = require('crypto');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');
const { getISTDateStr, IST_OFFSET_MS } = require('../services/attendance-calendar');
const { settingOf, keepsClockTimes } = require('../services/settings');

// Minutes since midnight in India, whatever zone the server's own clock is set to (bug C11).
const indiaMinutes = (now) => Math.floor(((now.getTime() + IST_OFFSET_MS) % 86400000) / 60000);

const ISSUE_TYPES = ['NOT_CLEAN', 'BAD_SMELL', 'BROKEN_EQUIPMENT', 'WATER_ISSUE', 'PEST', 'LINEN', 'WASTE', 'OTHER'];
// Issue type → readable ticket title (moved out of the complaint route, unchanged).
const ISSUE_LABELS = {
  NOT_CLEAN: 'Room Not Clean',
  BAD_SMELL: 'Bad Smell / Odor',
  BROKEN_EQUIPMENT: 'Broken Equipment',
  WATER_ISSUE: 'Water / Plumbing Issue',
  PEST: 'Pest Problem',
  LINEN: 'Linen / Bedding Issue',
  WASTE: 'Waste Not Cleared',
  OTHER: 'Other Issue'
};
// The phone's id for one complaint or nursing report (M23), as for room vacancies.
const CLIENT_REF_RE = /^[A-Za-z0-9_-]{8,64}$/;
const NURSING_ISSUE_TYPES = ['DIRTY_ROOM', 'BIOHAZARD', 'LINEN_SOILED', 'SPILL', 'BATHROOM_DIRTY', 'EQUIPMENT_DIRTY', 'WASTE_OVERFLOW', 'OTHER'];

// Nursing issue type → priority mapping (hospital urgency)
const NURSING_PRIORITY_MAP = {
  BIOHAZARD: 'URGENT',
  SPILL: 'HIGH',
  WASTE_OVERFLOW: 'HIGH',
  DIRTY_ROOM: 'NORMAL',
  LINEN_SOILED: 'NORMAL',
  BATHROOM_DIRTY: 'NORMAL',
  EQUIPMENT_DIRTY: 'NORMAL',
  OTHER: 'NORMAL'
};

async function publicRoutes(fastify, opts) {
  // Every route here is open to anyone: one allowance per address on top of each route's own
  // limit (bug S13). Generous for a hospital Wi-Fi shared by many visitors and workers.
  fastify.addHook('onRequest', perAddressLimit(300));

  function auditPublicAttendance(orgId, action, details, entityType, entityId, request) {
    // No hospital identified (made-up or malformed code): there is no hospital's audit log to
    // write to, and anyone can send these, so an info line only (production logs warnings and
    // up, so a flood cannot push real errors out of the size-capped log either) (bug S13).
    if (!orgId) {
      request?.log?.info({ action, reason: details?.reason }, 'public attendance request refused');
      return;
    }
    // Text the caller chose is cut, so one row stays small whatever was sent.
    const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v);
    audit({
      orgId,
      actorType: 'public',
      actorId: null,
      action,
      entityType: entityType || null,
      entityId: entityId || null,
      newValue: details ? Object.fromEntries(Object.entries(details).map(([k, v]) => [k, cut(v, 64)])) : null,
      ipAddress: request?.ip || null,
      userAgent: cut(request?.headers?.['user-agent'], 200) || null
    });
  }

  // A complaint or nursing report sent again after its answer was lost (M23): answered with the
  // ticket already saved, so there is one ticket and one round of alerts. A clientRef used for
  // another room or form is refused, so an anonymous sender is never shown someone else's ticket.
  async function answeredSaved(reply, location, clientRef, source) {
    const saved = await prisma.ticket.findUnique({
      where: { orgId_clientRef: { orgId: location.orgId, clientRef } },
      select: { id: true, title: true, status: true, priority: true, createdAt: true, locationId: true, source: true, location: { select: { name: true } } }
    });
    if (!saved) return false;
    if (saved.locationId !== location.id || saved.source !== source) return reply.code(400).send({ error: 'Invalid clientRef' });
    const ticket = { id: saved.id, title: saved.title, status: saved.status };
    if (source === 'NURSING') ticket.priority = saved.priority;
    ticket.location = saved.location.name;
    ticket.createdAt = saved.createdAt;
    return reply.send({ success: true, duplicate: true, ticket });
  }
  // Two copies of one complaint or report arrived at the same moment: the other copy was saved.
  async function answeredOnRace(err, reply, location, clientRef, source) {
    if (err && err.code === 'P2002' && clientRef && await answeredSaved(reply, location, clientRef, source)) return null;
    throw err;
  }

  // ── Public: Get location info by QR code (no auth required) ──
  // Returns minimal location info for the complaint form
  // No-store: prevents browser/proxy from serving a stale active/inactive answer
  // after admin toggles the location.
  fastify.get('/public/location/:code', async (request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    const code = request.params.code.toUpperCase().trim();
    if (!code || code.length < 4 || code.length > 20) {
      return reply.code(400).send({ error: 'Invalid code' });
    }

    const location = await prisma.location.findUnique({
      where: { qrCode: code },
      select: {
        id: true,
        name: true,
        type: true,
        orgId: true,
        isActive: true,
        parent: { select: { name: true, isActive: true, parentId: true } },
        org: { select: { name: true, status: true, slug: true, enabledModules: true, attendanceMode: true } }
      }
    });

    if (!location || !location.isActive) {
      return reply.code(404).send({ error: 'Location not found' });
    }

    if (location.parent && location.parent.isActive === false) {
      return reply.code(404).send({ error: 'Location not found' });
    }

    // Check grandparent (BUILDING) when scanning a ROOM — safety net for any
    // data where a grandparent may still be inactive despite the room/floor being active
    if (location.parent && location.parent.parentId) {
      const grandparent = await prisma.location.findUnique({
        where: { id: location.parent.parentId },
        select: { isActive: true }
      });
      if (grandparent && grandparent.isActive === false) {
        return reply.code(404).send({ error: 'Location not found' });
      }
    }

    if (location.org.status !== 'ACTIVE') {
      return reply.code(410).send({ error: 'This facility is currently not accepting complaints' });
    }

    return {
      id: location.id,
      name: location.name,
      type: location.type,
      parentName: location.parent?.name || null,
      orgName: location.org.name,
      orgSlug: location.org.slug,
      enabledModules: location.org.enabledModules || ['hk'],
      attendanceMode: location.org.attendanceMode || 'basic'
    };
  });

  // ── Public: Submit a complaint (no auth required) ──
  // Stricter rate limiting for anonymous complaint submission
  fastify.post('/public/complaint', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: 900000,
        hook: 'preHandler',
        keyGenerator: byIpAnd((req) => fieldOf(req.body && req.body.locationId))
      }
    }
  }, async (request, reply) => {
    let data, imageUrl = null;
    let _pendingImages = []; // Array of { buffer, mimetype }

    // Same rules with or without a photo (bug S12).
    const schema = z.object({
      locationId: z.string().uuid(),
      issueType: z.enum(ISSUE_TYPES),
      description: z.string().max(500).optional(),
      guestName: z.string().max(100).optional(),
      guestPhone: z.string().max(20).optional(),
      clientRef: z.string().regex(CLIENT_REF_RE).optional()
    });

    if (request.isMultipart()) {
      const fieldValue = (f) => {
        if (f == null) return undefined;
        if (typeof f === 'object' && 'value' in f) return f.value;
        return f;
      };

      data = {
        locationId: fieldValue(request.body.locationId),
        issueType: fieldValue(request.body.issueType),
        description: fieldValue(request.body.description)?.replace(/\r\n/g, '\n').trim() || null, // a line break counts once, as in the box
        guestName: fieldValue(request.body.guestName)?.trim() || null,
        guestPhone: fieldValue(request.body.guestPhone)?.trim() || null,
        clientRef: fieldValue(request.body.clientRef) || null
      };
      // Empty fields are simply absent; the stored values stay as they were.
      schema.parse(Object.fromEntries(Object.entries(data).filter(([, v]) => v != null)));


      // Support multiple images: field name "images" (array) or legacy "image" (single)
      let imageFiles = request.body.images || request.body.image;
      if (imageFiles) {
        if (!Array.isArray(imageFiles)) imageFiles = [imageFiles];
        // Limit to 5 images
        if (imageFiles.length > 5) {
          return reply.code(400).send({ error: 'Maximum 5 images allowed.' });
        }
        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
        for (const file of imageFiles) {
          if (!file || !file.mimetype) continue;
          if (!allowedTypes.includes(file.mimetype)) {
            return reply.code(400).send({ error: 'Invalid image type. Use JPEG, PNG or WebP.' });
          }
          const buffer = await file.toBuffer();
          if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) {
            return reply.code(400).send({ error: 'Each image must be under ' + MAX_IMAGE_UPLOAD_MB + 'MB.' });
          }
          if (!validateImageBuffer(buffer, file.mimetype)) {
            return reply.code(400).send({ error: 'Invalid image file' });
          }
          _pendingImages.push({ buffer, mimetype: file.mimetype });
        }
      }
    } else {
      data = schema.parse(request.body);
    }

    // Validate required fields
    if (!data.locationId || !data.issueType) {
      return reply.code(400).send({ error: 'locationId and issueType are required' });
    }

    if (!ISSUE_TYPES.includes(data.issueType)) {
      return reply.code(400).send({ error: 'Invalid issue type' });
    }

    // Sanitize phone — only keep digits, +, -, spaces
    if (data.guestPhone) {
      data.guestPhone = data.guestPhone.replace(/[^\d+\-\s()]/g, '').substring(0, 20);
    }

    // Look up location to get orgId
    const location = await prisma.location.findUnique({
      where: { id: data.locationId },
      select: { id: true, orgId: true, name: true, isActive: true, org: { select: { status: true } } }
    });

    if (!location || !location.isActive) {
      return reply.code(404).send({ error: 'Location not found' });
    }

    if (location.org.status !== 'ACTIVE') {
      return reply.code(410).send({ error: 'This facility is currently not accepting complaints' });
    }

    if (data.clientRef && await answeredSaved(reply, location, data.clientRef, 'PUBLIC')) return reply;

    // Handle image uploads with proper orgId
    let imageUrls = [];
    if (_pendingImages.length > 0) {
      const uploadPromises = _pendingImages.map(img => uploadToR2(img.buffer, img.mimetype, location.orgId));
      imageUrls = await Promise.all(uploadPromises);
    }
    // Set legacy imageUrl to first image for backward compat
    imageUrl = imageUrls.length > 0 ? imageUrls[0] : null;

    const title = ISSUE_LABELS[data.issueType] + ' — ' + location.name;

    const ticket = await prisma.ticket.create({
      data: {
        orgId: location.orgId,
        locationId: data.locationId,
        title,
        description: data.description || null,
        imageUrl: imageUrl,
        imageUrls: imageUrls.filter(Boolean),
        priority: 'NORMAL',
        source: 'PUBLIC',
        guestName: data.guestName || null,
        guestPhone: data.guestPhone || null,
        issueType: data.issueType,
        clientRef: data.clientRef || null
      },
      select: {
        id: true,
        title: true,
        issueType: true,
        status: true,
        createdAt: true,
        location: { select: { name: true } }
      }
    }).catch((err) => answeredOnRace(err, reply, location, data.clientRef, 'PUBLIC'));
    if (!ticket) return reply;

    // Audit log: the address and browser are the only trace of an anonymous sender (M56)
    await prisma.auditLog.create({
      data: {
        orgId: location.orgId,
        actorType: 'guest',
        actorId: data.guestName || 'anonymous',
        action: 'ticket_public_create',
        entityType: 'Ticket',
        entityId: ticket.id,
        ipAddress: request.ip, userAgent: (request.headers['user-agent'] || '').slice(0, 200) || null,
        newValue: { issueType: data.issueType, locationName: location.name, guestName: data.guestName }
      }
    });

    // Notify admins about new public complaint
    notifyAdmins(location.orgId, {
      type: 'public_complaint',
      title: 'New public complaint',
      body: ticket.title,
      entityId: ticket.id
    }).catch(() => {});

    // Notify supervisors about new public complaint
    notifySupervisors(location.orgId, {
      type: 'public_complaint',
      title: 'New public complaint',
      body: ticket.title,
      entityId: ticket.id
    }).catch(() => {});

    // Email admins about the new complaint
    emailAdmins(prisma, location.orgId, 'New Public Complaint',
      `<p><span class="label">Issue:</span> <span class="val">${escHtml(ticket.title)}</span></p>
       <p><span class="label">Location:</span> <span class="val">${escHtml(location.name)}</span></p>
       ${data.guestName ? `<p><span class="label">Guest:</span> <span class="val">${escHtml(data.guestName)}</span></p>` : ''}
       ${data.description ? `<p><span class="label">Details:</span> <span class="val">${escHtml(data.description)}</span></p>` : ''}
       <p style="margin-top:16px;color:#888;font-size:12px">Please log in to the dashboard to review and assign this ticket.</p>`
    ).catch(() => {});

    return {
      success: true,
      ticket: {
        id: ticket.id,
        title: ticket.title,
        status: ticket.status,
        location: ticket.location.name,
        createdAt: ticket.createdAt
      }
    };
  });

  // ── Public: Track ticket status (no auth, rate-limited) ──
  fastify.get('/public/ticket-status/:id', {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: 60000,
        keyGenerator: byIpAnd((req) => req.params.id)
      }
    }
  }, async (request, reply) => {
    const { id } = request.params;
    if (!id || id.length < 10) return reply.code(400).send({ error: 'Invalid ticket ID' });

    const ticket = await prisma.ticket.findFirst({
      where: { id, source: { in: ['PUBLIC', 'NURSING'] } },
      select: {
        id: true,
        status: true,
        title: true,
        issueType: true,
        createdAt: true,
        resolvedAt: true,
        reviewStatus: true,
        reviewToken: true,
        reviewExpiresAt: true,
        location: { select: { name: true } }
      }
    });

    if (!ticket) return reply.code(404).send({ error: 'Ticket not found' });

    const result = {
      id: ticket.id,
      status: ticket.status,
      title: ticket.title,
      issueType: ticket.issueType,
      location: ticket.location?.name || null,
      createdAt: ticket.createdAt,
      resolvedAt: ticket.resolvedAt
    };

    // If resolved and review is pending, include the review URL
    if (ticket.reviewToken && ticket.reviewStatus === 'PENDING' && ticket.reviewExpiresAt > new Date()) {
      result.reviewUrl = '/review/' + ticket.reviewToken;
      result.reviewExpiresAt = ticket.reviewExpiresAt;
    }
    if (ticket.reviewStatus && ticket.reviewStatus !== 'PENDING') {
      result.reviewStatus = ticket.reviewStatus;
    }

    return result;
  });

  // ── Public: Serve resolved proof image for review pages (no auth) ──
  // Uses the review token as auth — only valid PENDING reviews can access the image
  fastify.get('/public/review-image/:token', {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: 60000,
        keyGenerator: byIpAnd((req) => req.params.token)
      }
    }
  }, async (request, reply) => {
    const { token } = request.params;
    if (!token || token.length !== 64) {
      return reply.code(404).send({ error: 'Not found' });
    }

    const ticket = await prisma.ticket.findUnique({
      where: { reviewToken: token },
      select: { resolvedImageUrl: true, reviewExpiresAt: true }
    });

    if (!ticket || !ticket.resolvedImageUrl) {
      return reply.code(404).send({ error: 'Image not found' });
    }

    // Allow access for active reviews (not yet expired + 1 hour grace)
    if (ticket.reviewExpiresAt) {
      const grace = new Date(ticket.reviewExpiresAt.getTime() + 60 * 60 * 1000);
      if (new Date() > grace) {
        return reply.code(410).send({ error: 'Review expired' });
      }
    }

    // Extract R2 key from stored path: /images/uploads/orgId/file.webp
    let key = ticket.resolvedImageUrl;
    if (key.startsWith('/images/')) key = key.slice(8);
    if (!key || !key.startsWith('uploads/')) {
      return reply.code(404).send({ error: 'Image not found' });
    }

    try {
      const response = await getFromR2(key);
      reply.header('Content-Type', response.ContentType || 'image/webp');
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(response.Body);
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
        return reply.code(404).send({ error: 'Image not found' });
      }
      throw err;
    }
  });

  // ── Public: Get review page data (no auth required) ──
  fastify.get('/public/review/:token', {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: 900000,
        keyGenerator: byIpAnd((req) => req.params.token)
      }
    }
  }, async (request, reply) => {
    const { token } = request.params;
    if (!token || token.length !== 64) {
      return reply.code(404).send({ error: 'Invalid review link' });
    }

    const ticket = await prisma.ticket.findUnique({
      where: { reviewToken: token },
      select: {
        id: true,
        title: true,
        issueType: true,
        status: true,
        source: true,
        resolvedImageUrl: true,
        resolvedNote: true,
        resolvedAt: true,
        reviewStatus: true,
        reviewExpiresAt: true,
        reviewedAt: true,
        createdAt: true,
        location: { select: { name: true, type: true } },
        org: { select: { name: true } }
      }
    });

    if (!ticket) {
      return reply.code(404).send({ error: 'Invalid review link' });
    }

    // Already reviewed
    if (ticket.reviewStatus !== 'PENDING') {
      return {
        status: 'already_reviewed',
        reviewStatus: ticket.reviewStatus,
        reviewedAt: ticket.reviewedAt
      };
    }

    // Expired
    if (ticket.reviewExpiresAt && new Date() > ticket.reviewExpiresAt) {
      // Auto-close
      await prisma.ticket.update({
        where: { reviewToken: token },
        data: { reviewStatus: 'CONFIRMED', status: 'CLOSED', reviewedAt: new Date() }
      });
      return {
        status: 'expired',
        message: 'This review link has expired. The resolution has been automatically accepted.'
      };
    }

    return {
      status: 'pending',
      ticket: {
        title: ticket.title,
        issueType: ticket.issueType,
        resolvedImageUrl: ticket.resolvedImageUrl,
        resolvedNote: ticket.resolvedNote,
        resolvedAt: ticket.resolvedAt,
        createdAt: ticket.createdAt,
        locationName: ticket.location.name,
        locationType: ticket.location.type,
        orgName: ticket.org.name
      },
      expiresAt: ticket.reviewExpiresAt
    };
  });

  // ── Public: Submit review (confirm/reject resolution) ──
  // Supports multipart for image upload on rejection
  fastify.post('/public/review/:token', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: 900000,
        keyGenerator: byIpAnd((req) => req.params.token)
      }
    }
  }, async (request, reply) => {
    const { token } = request.params;
    if (!token || token.length !== 64) {
      return reply.code(404).send({ error: 'Invalid review link' });
    }

    let action, note, reviewImageBuffer = null, reviewImageMime = null;

    if (request.isMultipart()) {
      const fieldValue = (f) => {
        if (f == null) return undefined;
        if (typeof f === 'object' && 'value' in f) return f.value;
        return f;
      };
      action = fieldValue(request.body.action);
      note = fieldValue(request.body.note)?.replace(/\r\n/g, '\n').trim() || null; // a line break counts once, as in the box
      // Same limit as without a photo and the page's maxlength (S12 family, M53).
      if (note && note.length > 500) {
        return reply.code(400).send({ error: 'Note must be 500 characters or fewer.' });
      }

      // Handle optional rejection image
      const imageFile = request.body.reviewImage;
      if (imageFile && imageFile.mimetype) {
        const file = Array.isArray(imageFile) ? imageFile[0] : imageFile;
        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
        if (allowedTypes.includes(file.mimetype)) {
          const buffer = await file.toBuffer();
          if (buffer.length <= MAX_IMAGE_UPLOAD_BYTES && validateImageBuffer(buffer, file.mimetype)) {
            reviewImageBuffer = buffer;
            reviewImageMime = file.mimetype;
          }
        }
      }
    } else {
      try {
        const schema = z.object({
          action: z.enum(['CONFIRM', 'REJECT']),
          note: z.string().max(500).optional()
        });
        const parsed = schema.parse(request.body);
        action = parsed.action;
        note = parsed.note?.trim() || null;
      } catch {
        return reply.code(400).send({ error: 'Invalid request. action must be CONFIRM or REJECT.' });
      }
    }

    if (!action || !['CONFIRM', 'REJECT'].includes(action)) {
      return reply.code(400).send({ error: 'Invalid request. action must be CONFIRM or REJECT.' });
    }

    const ticket = await prisma.ticket.findUnique({
      where: { reviewToken: token },
      select: {
        id: true,
        orgId: true,
        title: true,
        status: true,
        priority: true,
        reviewStatus: true,
        reviewExpiresAt: true,
        assignedToId: true,
        rejectionCount: true,
        location: { select: { name: true } }
      }
    });

    if (!ticket) {
      return reply.code(404).send({ error: 'Invalid review link' });
    }

    // Already reviewed
    if (ticket.reviewStatus !== 'PENDING') {
      return reply.code(400).send({ error: 'This resolution has already been reviewed.' });
    }

    // Expired
    if (ticket.reviewExpiresAt && new Date() > ticket.reviewExpiresAt) {
      await prisma.ticket.update({
        where: { reviewToken: token },
        data: { reviewStatus: 'CONFIRMED', status: 'CLOSED', reviewedAt: new Date() }
      });
      return reply.code(400).send({ error: 'This review link has expired. The resolution has been automatically accepted.' });
    }

    const now = new Date();

    if (action === 'CONFIRM') {
      await prisma.ticket.update({
        where: { reviewToken: token },
        data: {
          reviewStatus: 'CONFIRMED',
          reviewNote: note,
          reviewedAt: now,
          status: 'CLOSED'
        }
      });

      await prisma.auditLog.create({
        data: {
          orgId: ticket.orgId,
          actorType: 'guest',
          action: 'ticket_review_confirmed',
          entityType: 'Ticket',
          entityId: ticket.id,
          newValue: { reviewStatus: 'CONFIRMED' }
        }
      });

      return { success: true, message: 'Thank you for confirming the resolution!' };
    }

    // ── REJECT: reopen ticket with escalation logic ──
    const newRejectionCount = (ticket.rejectionCount || 0) + 1;

    // Upload rejection image if provided
    let reviewImageUrl = null;
    if (reviewImageBuffer) {
      reviewImageUrl = await uploadToR2(reviewImageBuffer, reviewImageMime, ticket.orgId);
    }

    // Escalate priority to URGENT after 2+ rejections
    const escalatedPriority = newRejectionCount >= 2 ? 'URGENT' : ticket.priority;

    await prisma.ticket.update({
      where: { reviewToken: token },
      data: {
        reviewStatus: 'REJECTED',
        reviewNote: note,
        reviewedAt: now,
        reviewImageUrl: reviewImageUrl,
        status: 'OPEN',
        assignedToId: null,
        rejectionCount: newRejectionCount,
        priority: escalatedPriority,
        // Clear review token — a new one will be generated on next resolve
        reviewToken: null,
        reviewExpiresAt: null
      }
    });

    await prisma.auditLog.create({
      data: {
        orgId: ticket.orgId,
        actorType: 'guest',
        action: 'ticket_review_rejected',
        entityType: 'Ticket',
        entityId: ticket.id,
        newValue: {
          reviewStatus: 'REJECTED',
          reviewNote: note,
          rejectionCount: newRejectionCount,
          escalated: newRejectionCount >= 2,
          hasImage: !!reviewImageUrl
        }
      }
    });

    // Notify admins about rejection (with escalation info)
    const escalationNote = newRejectionCount >= 2
      ? ` ⚠️ ESCALATED (rejected ${newRejectionCount} times)`
      : '';
    notifyAdmins(ticket.orgId, {
      type: 'ticket_review_rejected',
      title: 'Resolution rejected by guest' + escalationNote,
      body: ticket.title + (ticket.location ? ' — ' + ticket.location.name : ''),
      entityId: ticket.id
    }).catch(() => {});

    // Notify supervisors about the rejection (the one who fixed it gets the message below instead)
    notifySupervisors(ticket.orgId, {
      type: 'ticket_review_rejected',
      title: 'Guest rejected resolution' + escalationNote,
      body: ticket.title + (ticket.location ? ' — ' + ticket.location.name : ''),
      entityId: ticket.id,
      exceptUserId: ticket.assignedToId
    }).catch(() => {});

    // Notify the supervisor who resolved it
    if (ticket.assignedToId) {
      createNotification({
        orgId: ticket.orgId,
        userId: ticket.assignedToId,
        type: 'ticket_review_rejected',
        title: 'Guest rejected your resolution' + (newRejectionCount >= 2 ? ' (ESCALATED)' : ''),
        body: ticket.title + (ticket.location ? ' — ' + ticket.location.name : ''),
        entityId: ticket.id
      }).catch(() => {});
    }

    return {
      success: true,
      message: 'Your feedback has been recorded. The issue has been re-opened and our team will address it again.',
      rejectionCount: newRejectionCount,
      escalated: newRejectionCount >= 2
    };
  });

  // ── Public: Get children locations of a floor (for nursing dropdown) ──
  // Only returns data if org has 'nursing' module enabled — prevents hospital structure scraping
  fastify.get('/public/location/:code/children', {
    config: {
      rateLimit: {
        max: 20,
        timeWindow: 60000,
        keyGenerator: byIpAnd((req) => req.params.code)
      }
    }
  }, async (request, reply) => {
    const code = request.params.code.toUpperCase().trim();
    if (!code || code.length < 4 || code.length > 20) {
      return reply.code(400).send({ error: 'Invalid code' });
    }

    const location = await prisma.location.findUnique({
      where: { qrCode: code },
      select: {
        id: true,
        type: true,
        isActive: true,
        org: { select: { status: true, enabledModules: true } }
      }
    });

    if (!location || !location.isActive) {
      return reply.code(404).send({ error: 'Location not found' });
    }
    if (location.org.status !== 'ACTIVE') {
      return reply.code(410).send({ error: 'Facility not available' });
    }

    // Security: only allow if nursing module is enabled
    const modules = location.org.enabledModules || [];
    if (!modules.includes('nursing')) {
      return reply.code(403).send({ error: 'Not available' });
    }

    // Only FLOOR type locations have nursing children
    if (location.type !== 'FLOOR') {
      return reply.code(400).send({ error: 'This location does not support nursing reports' });
    }

    const children = await prisma.location.findMany({
      where: { parentId: location.id, isActive: true },
      select: { id: true, name: true, type: true },
      orderBy: { sortOrder: 'asc' }
    });

    return children;
  });

  // ── Public: Submit a nursing complaint (no auth, nurse name required) ──
  fastify.post('/public/nursing-complaint', {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: 900000,
        hook: 'preHandler',
        keyGenerator: byIpAnd((req) => fieldOf(req.body && req.body.locationId))
      }
    }
  }, async (request, reply) => {
    let data, _pendingImages = [];

    // Same rules with or without a photo (bug S12).
    const schema = z.object({
      locationId: z.string().uuid(),
      issueType: z.enum(NURSING_ISSUE_TYPES),
      description: z.string().max(500).optional(),
      nurseName: z.string().min(1).max(100),
      nurseEmployeeId: z.string().max(50).optional(),
      clientRef: z.string().regex(CLIENT_REF_RE).optional()
    });

    if (request.isMultipart()) {
      const fieldValue = (f) => {
        if (f == null) return undefined;
        if (typeof f === 'object' && 'value' in f) return f.value;
        return f;
      };

      data = {
        locationId: fieldValue(request.body.locationId),
        issueType: fieldValue(request.body.issueType),
        description: fieldValue(request.body.description)?.replace(/\r\n/g, '\n').trim() || null, // a line break counts once, as in the box
        nurseName: fieldValue(request.body.nurseName)?.trim() || null,
        nurseEmployeeId: fieldValue(request.body.nurseEmployeeId)?.trim() || null,
        clientRef: fieldValue(request.body.clientRef) || null
      };
      // Empty fields are simply absent; the stored values stay as they were.
      schema.parse(Object.fromEntries(Object.entries(data).filter(([, v]) => v != null)));


      // Support multiple images
      let imageFiles = request.body.images || request.body.image;
      if (imageFiles) {
        if (!Array.isArray(imageFiles)) imageFiles = [imageFiles];
        if (imageFiles.length > 5) {
          return reply.code(400).send({ error: 'Maximum 5 images allowed.' });
        }
        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
        for (const file of imageFiles) {
          if (!file || !file.mimetype) continue;
          if (!allowedTypes.includes(file.mimetype)) {
            return reply.code(400).send({ error: 'Invalid image type. Use JPEG, PNG or WebP.' });
          }
          const buffer = await file.toBuffer();
          if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) {
            return reply.code(400).send({ error: 'Each image must be under ' + MAX_IMAGE_UPLOAD_MB + 'MB.' });
          }
          if (!validateImageBuffer(buffer, file.mimetype)) {
            return reply.code(400).send({ error: 'Invalid image file' });
          }
          _pendingImages.push({ buffer, mimetype: file.mimetype });
        }
      }
    } else {
      data = schema.parse(request.body);
    }

    // Validate required fields
    if (!data.locationId || !data.issueType) {
      return reply.code(400).send({ error: 'locationId and issueType are required' });
    }
    if (!data.nurseName) {
      return reply.code(400).send({ error: 'Nurse name is required' });
    }
    if (!NURSING_ISSUE_TYPES.includes(data.issueType)) {
      return reply.code(400).send({ error: 'Invalid issue type' });
    }

    // Look up location to get orgId
    const location = await prisma.location.findUnique({
      where: { id: data.locationId },
      select: {
        id: true, orgId: true, name: true, isActive: true,
        parent: { select: { name: true } },
        org: { select: { status: true, enabledModules: true } }
      }
    });

    if (!location || !location.isActive) {
      return reply.code(404).send({ error: 'Location not found' });
    }
    if (location.org.status !== 'ACTIVE') {
      return reply.code(410).send({ error: 'This facility is currently not accepting complaints' });
    }

    // Verify nursing module is enabled
    const modules = location.org.enabledModules || [];
    if (!modules.includes('nursing')) {
      return reply.code(403).send({ error: 'Nursing module is not enabled for this facility' });
    }

    if (data.clientRef && await answeredSaved(reply, location, data.clientRef, 'NURSING')) return reply;

    // Upload images
    let imageUrls = [];
    if (_pendingImages.length > 0) {
      const uploadPromises = _pendingImages.map(img => uploadToR2(img.buffer, img.mimetype, location.orgId));
      imageUrls = await Promise.all(uploadPromises);
    }
    const imageUrl = imageUrls.length > 0 ? imageUrls[0] : null;

    // Map issue type to readable title
    const NURSING_ISSUE_LABELS = {
      DIRTY_ROOM: 'Dirty Room',
      BIOHAZARD: 'Biohazard',
      LINEN_SOILED: 'Soiled Linen',
      SPILL: 'Spill / Wet Floor',
      BATHROOM_DIRTY: 'Dirty Bathroom',
      EQUIPMENT_DIRTY: 'Dirty Equipment',
      WASTE_OVERFLOW: 'Waste Overflow',
      OTHER: 'Other Issue'
    };

    const floorName = location.parent?.name;
    const title = '🏥 ' + (NURSING_ISSUE_LABELS[data.issueType] || data.issueType) + ' — ' + location.name + (floorName ? ' (' + floorName + ')' : '');

    // Priority mapped by issue severity
    const priority = NURSING_PRIORITY_MAP[data.issueType] || 'NORMAL';

    const ticket = await prisma.ticket.create({
      data: {
        orgId: location.orgId,
        locationId: data.locationId,
        title,
        description: data.description || null,
        imageUrl,
        imageUrls: imageUrls.filter(Boolean),
        priority,
        source: 'NURSING',
        issueType: data.issueType,
        nurseName: data.nurseName,
        nurseEmployeeId: data.nurseEmployeeId || null,
        clientRef: data.clientRef || null
      },
      select: {
        id: true,
        title: true,
        issueType: true,
        status: true,
        priority: true,
        createdAt: true,
        location: { select: { name: true } }
      }
    }).catch((err) => answeredOnRace(err, reply, location, data.clientRef, 'NURSING'));
    if (!ticket) return reply;

    // Audit log with IP
    await prisma.auditLog.create({
      data: {
        orgId: location.orgId,
        actorType: 'nurse',
        actorId: data.nurseName,
        action: 'ticket_nursing_create',
        entityType: 'Ticket',
        entityId: ticket.id,
        ipAddress: request.ip, userAgent: (request.headers['user-agent'] || '').slice(0, 200) || null,
        newValue: {
          issueType: data.issueType,
          locationName: location.name,
          nurseName: data.nurseName,
          nurseEmployeeId: data.nurseEmployeeId || null,
          priority
        }
      }
    });

    // Notify admins + supervisors about nursing complaint (urgent path)
    const alertEmoji = priority === 'URGENT' ? '🚨' : priority === 'HIGH' ? '⚠️' : '🏥';
    notifyAdmins(location.orgId, {
      type: 'nursing_complaint',
      title: alertEmoji + ' Nursing report (' + priority + ')',
      body: ticket.title,
      entityId: ticket.id
    }).catch(() => {});

    notifySupervisors(location.orgId, {
      type: 'nursing_complaint',
      title: alertEmoji + ' Nursing report (' + priority + ')',
      body: ticket.title,
      entityId: ticket.id
    }).catch(() => {});

    // Email admins
    emailAdmins(prisma, location.orgId, alertEmoji + ' Nursing Report — ' + (NURSING_ISSUE_LABELS[data.issueType] || data.issueType),
      `<p><span class="label">Issue:</span> <span class="val">${escHtml(ticket.title)}</span></p>
       <p><span class="label">Location:</span> <span class="val">${escHtml(location.name)}</span></p>
       <p><span class="label">Priority:</span> <span class="val" style="color:${priority === 'URGENT' ? '#ef4444' : priority === 'HIGH' ? '#f59e0b' : '#64748b'}">${priority}</span></p>
       <p><span class="label">Nurse:</span> <span class="val">${escHtml(data.nurseName)}${data.nurseEmployeeId ? ' (ID: ' + escHtml(data.nurseEmployeeId) + ')' : ''}</span></p>
       ${data.description ? `<p><span class="label">Details:</span> <span class="val">${escHtml(data.description)}</span></p>` : ''}
       <p style="margin-top:16px;color:#888;font-size:12px">Please log in to the dashboard to review and assign this ticket.</p>`
    ).catch(() => {});

    return {
      success: true,
      ticket: {
        id: ticket.id,
        title: ticket.title,
        status: ticket.status,
        priority: ticket.priority,
        location: ticket.location.name,
        createdAt: ticket.createdAt
      }
    };
  });

  // ═══════════════════════════════════════════════════════════════
  // PUBLIC ATTENDANCE — Self-service via QR scan (advanced mode)
  // ═══════════════════════════════════════════════════════════════

  const VALID_ATT_SHIFTS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function isInWorkShiftWindow(shift, nowMins) {
    const start = (shift.startHour || 0) * 60 + (shift.startMin || 0);
    const end = (shift.endHour || 0) * 60 + (shift.endMin || 0);
    if (start === end) return true;
    if (end > start) return nowMins >= start && nowMins < end;
    return nowMins >= start || nowMins < end;
  }

  function detectCurrentWorkShift(workShifts) {
    if (!Array.isArray(workShifts) || workShifts.length === 0) return null;
    const nowMins = indiaMinutes(new Date());
    let active = null;
    let activeStart = -1;
    for (const ws of workShifts) {
      if (!isInWorkShiftWindow(ws, nowMins)) continue;
      const start = (ws.startHour || 0) * 60 + (ws.startMin || 0);
      if (start > activeStart) {
        active = ws;
        activeStart = start;
      }
    }
    return active || workShifts[0];
  }

  // ── Public: Get workers rostered at a QR location for attendance marking ──
  fastify.get('/public/attendance/workers', {
    config: { rateLimit: { max: 30, timeWindow: 60000, keyGenerator: byIpAnd((req) => req.query.locationCode) } }
  }, async (request, reply) => {
    const code = (request.query.locationCode || '').toUpperCase().trim();
    const requestedShiftToken = (request.query.shift || '').trim();
    const requestedShift = requestedShiftToken.toUpperCase();
    const requestedWorkShiftId = (request.query.workShiftId || '').trim();
    if (!code || code.length < 4 || code.length > 20) {
      auditPublicAttendance(null, 'public_attendance_workers_failed', { reason: 'invalid_location_code', locationCode: code || null }, 'Attendance', null, request);
      return reply.code(400).send({ error: 'Invalid location code' });
    }
    if (requestedWorkShiftId && !UUID_RE.test(requestedWorkShiftId)) {
      auditPublicAttendance(null, 'public_attendance_workers_failed', { reason: 'invalid_work_shift_id', locationCode: code, requestedWorkShiftId }, 'Attendance', null, request);
      return reply.code(400).send({ error: 'Invalid workShiftId' });
    }

    const location = await prisma.location.findUnique({
      where: { qrCode: code },
      select: { id: true, name: true, orgId: true, isActive: true,
        parent: { select: { name: true } },
        org: { select: { name: true, status: true, attendanceMode: true, defaultWorkShiftId: true } }
      }
    });

    if (!location || !location.isActive || location.org.status !== 'ACTIVE') {
      auditPublicAttendance(location?.orgId || null, 'public_attendance_workers_failed', { reason: 'location_not_found_or_inactive', locationCode: code }, 'Attendance', null, request);
      return reply.code(404).send({ error: 'Location not found' });
    }
    if (location.org.attendanceMode !== 'advanced') {
      auditPublicAttendance(location.orgId, 'public_attendance_workers_failed', { reason: 'attendance_mode_not_advanced', locationCode: code, attendanceMode: location.org.attendanceMode }, 'Attendance', null, request);
      return reply.code(403).send({ error: 'Self-service attendance is not enabled for this facility' });
    }

    const orgId = location.orgId;
    if (!(await settingOf(orgId, 'attendance.workerQr'))) {
      auditPublicAttendance(orgId, 'public_attendance_workers_failed', { reason: 'worker_qr_off', locationCode: code }, 'Attendance', null, request);
      return reply.code(403).send({ error: 'Your supervisor marks attendance here' });
    }

    // Work-shift driven public attendance (never cleaning shift driven).
    const workShifts = await prisma.workShift.findMany({
      where: { orgId, isActive: true },
      select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true },
      orderBy: [{ startHour: 'asc' }, { startMin: 'asc' }]
    });
    if (!workShifts.length) {
      auditPublicAttendance(orgId, 'public_attendance_workers_failed', { reason: 'no_active_work_shifts', locationCode: code }, 'Attendance', null, request);
      return reply.code(403).send({ error: 'No active work shifts configured' });
    }
    const orgDefaultWorkShiftId = location.org.defaultWorkShiftId || null;
    let selectedWorkShift = null;
    if (requestedWorkShiftId) {
      selectedWorkShift = workShifts.find((w) => w.id === requestedWorkShiftId) || null;
      if (!selectedWorkShift) {
        auditPublicAttendance(orgId, 'public_attendance_workers_failed', { reason: 'work_shift_not_found', locationCode: code, requestedWorkShiftId }, 'Attendance', null, request);
        return reply.code(400).send({ error: 'Selected work shift not found' });
      }
    } else if (requestedShiftToken) {
      // Backward compatibility for stale frontends that still send `shift`.
      if (UUID_RE.test(requestedShiftToken)) {
        selectedWorkShift = workShifts.find((w) => w.id === requestedShiftToken) || null;
      } else {
        const legacyName = requestedShiftToken.toLowerCase();
        selectedWorkShift = workShifts.find((w) => (w.name || '').toLowerCase() === legacyName) || null;
      }
      // If a legacy cleaning-shift enum is sent, ignore it and continue with auto-detect.
      if (!selectedWorkShift && !VALID_ATT_SHIFTS.includes(requestedShift)) {
        auditPublicAttendance(orgId, 'public_attendance_workers_failed', {
          reason: 'legacy_shift_token_not_mapped',
          locationCode: code,
          requestedShift: requestedShiftToken
        }, 'Attendance', null, request);
      }
    } else {
      if (orgDefaultWorkShiftId) {
        selectedWorkShift = workShifts.find((w) => w.id === orgDefaultWorkShiftId) || null;
      }
      if (!selectedWorkShift) selectedWorkShift = detectCurrentWorkShift(workShifts);
    }
    if (!selectedWorkShift) selectedWorkShift = detectCurrentWorkShift(workShifts);

    // Get today's date
    const dateStr = getISTDateStr(); // the India date, whatever the server clock's zone (bug C11)
    const dateObj = new Date(dateStr + 'T00:00:00Z');

    // Roster lookup is by location/date only. Cleaning shift buckets in rosters
    // are independent from WorkShift selection used for attendance capture.
    const rosters = await prisma.dutyRoster.findMany({
      where: { orgId, date: dateObj, locationId: location.id },
      select: { id: true }
    });

    let workers = [];
    let rosterSource = 'roster'; // 'roster' | 'all_workers' | 'roster_plus_remaining'
    if (rosters.length > 0) {
      const rosterWorkerRows = await prisma.dutyRosterWorker.findMany({
        where: { rosterId: { in: rosters.map(r => r.id) } },
        select: {
          workerId: true,
          worker: { select: { id: true, name: true, employeeId: true, isActive: true, type: true, workShiftId: true } }
        }
      });
      workers = rosterWorkerRows.filter(rw => rw.worker.isActive && rw.worker.type !== 'SUPERVISOR').map(rw => rw.worker);
    }

    // Always load full active worker pool so workers not present in today's roster
    // can still self-mark when supervisors missed adding them to roster.
    const allActiveWorkers = await prisma.worker.findMany({
      where: { orgId, isActive: true, type: 'WORKER' },
      select: { id: true, name: true, employeeId: true, workShiftId: true },
      orderBy: { name: 'asc' }
    });

    // No rosters at this location/date → show all workers.
    if (workers.length === 0) {
      workers = allActiveWorkers;
      rosterSource = 'all_workers';
    } else {
      const rosterIds = new Set(workers.map((w) => w.id));
      const remaining = allActiveWorkers.filter((w) => !rosterIds.has(w.id));
      if (remaining.length > 0) {
        workers = workers.concat(remaining);
        rosterSource = 'roster_plus_remaining';
      }
    }

    // Deduplicate workers (in case same worker appears in multiple rosters)
    const seen = new Set();
    workers = workers.filter(w => { if (seen.has(w.id)) return false; seen.add(w.id); return true; });

    // Get already-marked attendance for today so UI can show status.
    // Prefer self-source marks if multiple rows exist from legacy shift-bucket behavior.
    const existing = await prisma.attendance.findMany({
      where: { orgId, date: dateObj, workerId: { in: workers.map(w => w.id) } },
      orderBy: [{ updatedAt: 'desc' }],
      select: { workerId: true, status: true, source: true, shift: true, workShiftId: true }
    });
    const markedMap = {};
    for (const a of existing) {
      if (!markedMap[a.workerId]) {
        markedMap[a.workerId] = { status: a.status, source: a.source, shift: a.shift, workShiftId: a.workShiftId || null };
      }
    }

    return {
      location: { id: location.id, name: location.name, parentName: location.parent?.name || null },
      orgName: location.org.name,
      // `shift` and `availableShifts` are kept for backward compatibility with older
      // attendance.html clients that still read those fields; they now carry WorkShift names.
      shift: selectedWorkShift ? selectedWorkShift.name : '',
      availableShifts: workShifts.map((w) => w.name),
      selectedWorkShiftId: selectedWorkShift ? selectedWorkShift.id : null,
      selectedWorkShift: selectedWorkShift ? {
        id: selectedWorkShift.id,
        name: selectedWorkShift.name,
        startHour: selectedWorkShift.startHour,
        startMin: selectedWorkShift.startMin,
        endHour: selectedWorkShift.endHour,
        endMin: selectedWorkShift.endMin
      } : null,
      availableWorkShifts: workShifts,
      date: dateStr,
      rosterSource,
      workers: workers.map(w => ({
        id: w.id,
        name: w.name,
        employeeId: w.employeeId || null,
        workShiftId: w.workShiftId || null,
        marked: markedMap[w.id] || null
      }))
    };
  });

  // ── Public: Mark attendance with photo (self-service) ──
  fastify.post('/public/attendance/mark', {
    config: { rateLimit: { max: 20, timeWindow: 60000, hook: 'preHandler',
        keyGenerator: byIpAnd((req) => fieldOf(req.body && req.body.workerId)) } }
  }, async (request, reply) => {
    if (!request.isMultipart()) {
      auditPublicAttendance(null, 'public_attendance_mark_failed', { reason: 'multipart_required' }, 'Attendance', null, request);
      return reply.code(400).send({ error: 'Multipart form data required' });
    }

    const fieldValue = (f) => {
      if (f == null) return undefined;
      if (typeof f === 'object' && 'value' in f) return f.value;
      return f;
    };

    const locationCode = (fieldValue(request.body.locationCode) || '').toUpperCase().trim();
    const workerId = fieldValue(request.body.workerId);
    const status = fieldValue(request.body.status) || 'PRESENT';
    const requestedShiftToken = (fieldValue(request.body.shift) || '').trim();
    const requestedShift = requestedShiftToken.toUpperCase();
    const requestedWorkShiftId = (fieldValue(request.body.workShiftId) || '').trim();
    const clientRequestId = fieldValue(request.body.clientRequestId);

    if (!locationCode || !workerId) {
      auditPublicAttendance(null, 'public_attendance_mark_failed', { reason: 'location_or_worker_missing', locationCode: locationCode || null, workerId: workerId || null }, 'Attendance', null, request);
      return reply.code(400).send({ error: 'locationCode and workerId are required' });
    }

    const VALID_STATUSES = ['PRESENT', 'HALF_DAY'];
    if (!VALID_STATUSES.includes(status)) {
      auditPublicAttendance(null, 'public_attendance_mark_failed', { reason: 'invalid_status', locationCode, workerId, status }, 'Attendance', null, request);
      return reply.code(400).send({ error: 'Status must be PRESENT or HALF_DAY' });
    }
    if (requestedWorkShiftId && !UUID_RE.test(requestedWorkShiftId)) {
      auditPublicAttendance(null, 'public_attendance_mark_failed', { reason: 'invalid_work_shift_id', locationCode, workerId, requestedWorkShiftId }, 'Attendance', null, request);
      return reply.code(400).send({ error: 'Invalid workShiftId' });
    }

    // Lookup location
    const location = await prisma.location.findUnique({
      where: { qrCode: locationCode },
      select: { id: true, orgId: true, isActive: true,
        org: { select: { status: true, attendanceMode: true } }
      }
    });

    if (!location || !location.isActive || location.org.status !== 'ACTIVE') {
      auditPublicAttendance(location?.orgId || null, 'public_attendance_mark_failed', { reason: 'location_not_found_or_inactive', locationCode, workerId }, 'Attendance', null, request);
      return reply.code(404).send({ error: 'Location not found' });
    }
    if (location.org.attendanceMode !== 'advanced') {
      auditPublicAttendance(location.orgId, 'public_attendance_mark_failed', { reason: 'attendance_mode_not_advanced', locationCode, workerId, attendanceMode: location.org.attendanceMode }, 'Attendance', null, request);
      return reply.code(403).send({ error: 'Self-service attendance is not enabled' });
    }

    const orgId = location.orgId;
    if (!(await settingOf(orgId, 'attendance.workerQr'))) {
      auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'worker_qr_off', locationCode, workerId }, 'Attendance', null, request);
      return reply.code(403).send({ error: 'Your supervisor marks attendance here' });
    }

    // Idempotency check by clientRequestId (scoped to org)
    if (clientRequestId && clientRequestId.length >= 10) {
      const existing = await prisma.attendance.findFirst({
        where: { orgId, note: { contains: clientRequestId } },
        select: { id: true }
      });
      if (existing) return { success: true, attendanceId: existing.id, duplicate: true };
    }

    // Verify worker belongs to this org
    const worker = await prisma.worker.findFirst({
      where: { id: workerId, orgId, isActive: true },
      select: { id: true, name: true, workShiftId: true }
    });
    if (!worker) {
      auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'worker_not_found', locationCode, workerId }, 'Attendance', null, request);
      return reply.code(404).send({ error: 'Worker not found' });
    }

    // Resolve WorkShift for this attendance. Backward compatibility:
    // - prefer explicit workShiftId
    // - allow legacy clients sending UUID in `shift`
    // - else fall back to worker default
    // Attendance shift bucket is always GENERAL for public self-service flow.
    let effectiveWorkShiftId = requestedWorkShiftId || null;
    if (!effectiveWorkShiftId && requestedShiftToken && UUID_RE.test(requestedShiftToken)) {
      effectiveWorkShiftId = requestedShiftToken;
    }
    if (!effectiveWorkShiftId && worker.workShiftId) {
      effectiveWorkShiftId = worker.workShiftId;
    }

    let effectiveWorkShift = null;
    if (effectiveWorkShiftId) {
      effectiveWorkShift = await prisma.workShift.findFirst({
        where: { id: effectiveWorkShiftId, orgId, isActive: true },
        select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true }
      });
      if (!effectiveWorkShift) {
        auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'work_shift_not_found', workerId, locationCode, workShiftId: effectiveWorkShiftId }, 'Attendance', null, request);
        return reply.code(400).send({ error: 'Selected work shift is invalid' });
      }
      effectiveWorkShiftId = effectiveWorkShift.id;
    } else if (requestedShiftToken) {
      // Legacy path: stale frontend may send work shift NAME in `shift`.
      if (!VALID_ATT_SHIFTS.includes(requestedShift)) {
        effectiveWorkShift = await prisma.workShift.findFirst({
          where: {
            orgId,
            isActive: true,
            name: { equals: requestedShiftToken, mode: 'insensitive' }
          },
          select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true }
        });
        if (effectiveWorkShift) effectiveWorkShiftId = effectiveWorkShift.id;
      }
    }
    const shift = 'GENERAL';

    const dateStr = getISTDateStr(); // the India date, whatever the server clock's zone (bug C11)
    const dateObj = new Date(dateStr + 'T00:00:00Z');

    // A mark already made by a supervisor or the admin stays as it is, whatever is sent here.
    const decided = await prisma.attendance.findFirst({ where: { orgId, workerId: worker.id, date: dateObj, OR: [{ source: { not: 'self' } }, { source: null }] }, select: { id: true, status: true } });
    if (decided) return { success: true, attendanceId: decided.id, duplicate: true, status: decided.status, message: 'Attendance already marked' };

    // Handle photo
    let photoUrl = null, photoHash = null;
    const photoFile = request.body.photo;
    if (photoFile && photoFile.mimetype) {
      const file = Array.isArray(photoFile) ? photoFile[0] : photoFile;
      const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
      if (!allowedTypes.includes(file.mimetype)) {
        auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'invalid_image_type', workerId, locationCode, mimeType: file.mimetype }, 'Attendance', null, request);
        return reply.code(400).send({ error: 'Invalid image type. Use JPEG, PNG or WebP.' });
      }
      const buffer = await file.toBuffer();
      if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) {
        auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'image_too_large', workerId, locationCode, size: buffer.length }, 'Attendance', null, request);
        return reply.code(400).send({ error: 'Photo must be under ' + MAX_IMAGE_UPLOAD_MB + 'MB' });
      }
      if (!validateImageBuffer(buffer, file.mimetype)) {
        auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'invalid_image_buffer', workerId, locationCode }, 'Attendance', null, request);
        return reply.code(400).send({ error: 'Invalid image file' });
      }
      photoHash = crypto.createHash('md5').update(buffer).digest('hex');
      try {
        photoUrl = await uploadToR2(buffer, file.mimetype, orgId);
      } catch (err) {
        auditPublicAttendance(orgId, 'public_attendance_mark_failed', {
          reason: 'photo_upload_failed',
          workerId,
          locationCode,
          message: err && err.message ? err.message : 'Upload failed'
        }, 'Attendance', null, request);
        throw err;
      }
    }

    // ── Fraud detection flags ──
    const fraudFlags = [];

    // Check duplicate photo (same hash used for a different worker within 7 days)
    if (photoHash) {
      const duplicatePhoto = await prisma.attendance.findFirst({
        where: {
          photoHash,
          orgId,
          workerId: { not: workerId },
          date: { gte: new Date(new Date().setDate(new Date().getDate() - 7)) }
        },
        select: { id: true, worker: { select: { name: true } }, date: true }
      });
      if (duplicatePhoto) {
        fraudFlags.push('DUPLICATE_PHOTO:' + duplicatePhoto.worker.name);
      }
    }

    // Check if marking is outside selected WorkShift window.
    if (effectiveWorkShift) {
      const nowMins = indiaMinutes(new Date());
      if (!isInWorkShiftWindow(effectiveWorkShift, nowMins)) {
        fraudFlags.push('OUT_OF_WORK_SHIFT_WINDOW:' + effectiveWorkShift.name + ':' + Math.floor(nowMins / 60) + 'h');
      }
    }

    // We need a "system" user to act as markedBy for self-service
    // Use the first admin of the org as a fallback marker
    const adminUser = await prisma.user.findFirst({
      where: { orgId, role: 'ADMIN', isActive: true },
      select: { id: true }
    });
    if (!adminUser) {
      auditPublicAttendance(orgId, 'public_attendance_mark_failed', { reason: 'org_configuration_error_no_admin', workerId, locationCode }, 'Attendance', null, request);
      return reply.code(500).send({ error: 'Organization configuration error' });
    }

    const note = clientRequestId ? 'self|' + clientRequestId : 'self';

    // Upsert attendance
    try {
      const attendance = await prisma.attendance.upsert({
        where: { workerId_date_shift: { workerId: worker.id, date: dateObj, shift } },
        update: {
          status,
          workShiftId: effectiveWorkShiftId || null,
          photoUrl: photoUrl || undefined,
          photoHash: photoHash || undefined,
          source: 'self',
          locationId: location.id,
          fraudFlags: fraudFlags.length ? { set: fraudFlags } : undefined,
          note
        },
        create: {
          orgId,
          workerId: worker.id,
          markedById: adminUser.id,
          date: dateObj,
          shift,
          status,
          workShiftId: effectiveWorkShiftId || null,
          photoUrl,
          photoHash,
          source: 'self',
          locationId: location.id,
          fraudFlags,
          note
        }
      });

      // Auto punch-in for self QR attendance when status is PRESENT.
      // Guarded so repeated QR submissions don't create duplicate IN punches.
      if (status === 'PRESENT') {
        const lastPunch = await prisma.timePunch.findFirst({
          where: { orgId, workerId: worker.id, date: dateObj, shift, isAutoBreak: false },
          orderBy: { punchTime: 'desc' },
          select: { punchType: true }
        });
        if (!lastPunch || lastPunch.punchType === 'OUT') {
          const punchData = {
            orgId,
            workerId: worker.id,
            punchTime: new Date(),
            punchType: 'IN',
            date: dateObj,
            shift,
            source: 'self',
            markedById: adminUser.id,
            locationId: location.id,
            photoUrl: photoUrl || null,
            photoHash: photoHash || null,
            note: clientRequestId ? ('Self QR punch-in|' + clientRequestId) : 'Self QR punch-in'
          };
          if (effectiveWorkShiftId) punchData.workShiftId = effectiveWorkShiftId;
          await prisma.timePunch.create({ data: punchData });
          if (await keepsClockTimes(orgId)) await prisma.attendance.updateMany({ where: { id: attendance.id, orgId, firstIn: null }, data: { firstIn: punchData.punchTime } });
        }
      }

      // Log to audit with IP
      await prisma.auditLog.create({
        data: {
          orgId,
          actorType: 'guest',
          action: 'attendance_self_marked',
          entityType: 'Attendance',
          entityId: attendance.id,
          ipAddress: request.ip || null,
          userAgent: request.headers['user-agent'] || null,
          newValue: {
            workerId: worker.id,
            workerName: worker.name,
            shift,
            workShiftId: effectiveWorkShiftId || null,
            status,
            locationId: location.id,
            fraudFlags: fraudFlags.length ? fraudFlags : undefined
          }
        }
      }).catch(() => {}); // non-blocking

      return {
        success: true,
        attendanceId: attendance.id,
        warning: fraudFlags.length ? fraudFlags : undefined
      };
    } catch (err) {
      // P2002 = unique constraint (already marked)
      if (err.code === 'P2002') {
        return { success: true, duplicate: true, message: 'Attendance already marked' };
      }
      auditPublicAttendance(orgId, 'public_attendance_mark_failed', {
        reason: 'system_error',
        workerId,
        locationCode,
        requestedShift: requestedShift || null,
        message: err && err.message ? err.message : 'Unknown error'
      }, 'Attendance', null, request);
      throw err;
    }
  });
}

module.exports = publicRoutes;
