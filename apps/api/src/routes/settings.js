'use strict';

// Hospital settings: read, change (password asked again), history. Only the hospital's
// admins and the super admin (with a hospital chosen, X-Org-Id) get here; supervisors are
// refused. The list of settings and their defaults: services/settings.js.

const { z } = require('zod');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { prisma } = require('../lib/prisma');
const { safeCompareKeys } = require('./auth');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { auditCtx, audit, auditInTransaction } = require('../lib/audit');
const { confirmSecret, confirmed, CONFIRM_REQUIRED } = require('../lib/settings-confirm');
const { SETTINGS, isValid, describeSettings, changeSetting, settingHistory } = require('../services/settings');
const { startMonth, setHospitalRule, setHospitalCounting, setPeopleRule, describeWeeklyOffs, previewChange } = require('../services/weekly-offs');

const CONFIRM_MINUTES = 15; // as GitHub "sudo mode": one password check covers a short burst of changes

// Hospital details its admins keep up to date themselves (owner 2026-12-28), with the limits of
// the super admin's hospital form. They are Organization columns (read by the NABH report, QR
// cards and pages), not OrgSetting rows. The name, web address (slug), type, modules and
// attendance rules stay with the owner. The logo: POST /locations/org-logo.
const HOSPITAL_DETAILS = { name: true, logoUrl: true, phone: true, email: true, address: true };
const detailsSchema = z.object({
  phone: z.string().max(20).optional(),
  email: z.string().email().max(200).optional().or(z.literal('')),
  address: z.string().max(500).optional()
}).strict();

// Weekly offs (owner 2026-12-30): the hospital's rule and the people who differ, changed by the
// hospital's own admins. A change starts with this month or the next; earlier months keep theirs.
const offDays = z.array(z.number().int().min(0).max(6)).min(1).max(6);
const startsFrom = z.enum(['this', 'next']);
// month: the starting month the check showed ('YYYY-MM'). The page sends it with the save, so a
// dialog left open over the end of a month saves what it announced or is refused.
const startMonthShown = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional();
const hospitalRule = z.object({ mode: z.enum(['FIXED', 'FLEXIBLE', 'CLASSIC']), days: offDays, from: startsFrom, month: startMonthShown }).strict();
const peopleRule = z.object({
  workerIds: z.array(z.string().uuid()).min(1).max(500),
  rule: z.object({ mode: z.enum(['FIXED', 'FLEXIBLE']), days: offDays }).strict().nullable(),
  from: startsFrom, month: startMonthShown
}).strict();
const NOT_OURS = { error: 'One of these people is not in this hospital', code: 'PERSON_NOT_FOUND' };
const NOT_AS_BEFORE = { error: 'While the hospital counts "as before", everyone is counted the same way. Choose the hospital\'s rule first; a person\'s own weekly off can start in the same month.', code: 'OWN_RULE_NOT_AS_BEFORE' };
// The month a change starts in: this month or the next, never one that is over.
function monthOfChange(data, reply) {
  const month = data.month || startMonth(data.from);
  if (month === startMonth('this') || month === startMonth('next')) return month;
  reply.code(409).send({ error: 'The month has changed since this was checked. Check the change again.', code: 'MONTH_PASSED' });
  return null;
}

// 5 password checks per 15 minutes per address and account (wrong-password guessing).
const confirmRateLimit = {
  max: 5,
  timeWindow: 15 * 60 * 1000,
  hook: 'preHandler',
  keyGenerator: (req) => `${req.ip}|${(req.user && req.user.id) || 'anon'}`
};

async function settingsRoutes(fastify) {
  const guard = [authenticateJWT, requireRole('ADMIN')];

  // The super admin must pick a hospital first (X-Org-Id); hospital admins always have one.
  function orgOf(request, reply) {
    if (!request.user.orgId) { reply.code(400).send({ error: 'Choose a hospital first' }); return null; }
    return request.user.orgId;
  }

  fastify.post('/settings/confirm-password', { preHandler: guard, config: { rateLimit: confirmRateLimit } }, async (request, reply) => {
    const { password } = z.object({ password: z.string().min(1).max(200) }).parse(request.body);
    const user = await prisma.user.findUnique({ where: { id: request.user.id }, select: { passwordHash: true } });
    // The owner (super admin) signs in with the admin key only, so the key confirms too (constant-time,
    // as at sign-in); a password set at first set-up still works. Hospital admins: their own password.
    const ownerKey = request.user.role === 'SUPER_ADMIN' && !!process.env.ADMIN_KEY && safeCompareKeys(password, process.env.ADMIN_KEY);
    const ok = ownerKey || (!!(user && user.passwordHash) && await bcrypt.compare(password, user.passwordHash));
    if (!ok) {
      audit({ ...auditCtx(request), action: 'settings_password_check_failed', entityType: 'User', entityId: request.user.id });
      // 400, not 401: the pages treat 401 as "signed out" and would log the admin out.
      return reply.code(400).send({ error: 'Password is incorrect', code: 'WRONG_PASSWORD' });
    }
    const confirmToken = jwt.sign({ userId: request.user.id, purpose: 'settings' }, confirmSecret(), { expiresIn: CONFIRM_MINUTES * 60 });
    return { confirmToken, expiresInSec: CONFIRM_MINUTES * 60 };
  });

  fastify.get('/settings', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const [described, hospital] = await Promise.all([
      describeSettings(orgId),
      prisma.organization.findUnique({ where: { id: orgId }, select: HOSPITAL_DETAILS })
    ]);
    return { ...described, hospital };
  });

  fastify.patch('/settings/hospital-details', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    const data = detailsSchema.parse(request.body || {});
    if (data.email === '') data.email = null;
    const before = await prisma.organization.findUnique({ where: { id: orgId }, select: HOSPITAL_DETAILS });
    const changed = Object.keys(data).filter((k) => (data[k] || null) !== (before[k] || null));
    if (!changed.length) return before;
    const oldValue = Object.fromEntries(changed.map((k) => [k, before[k]]));
    const newValue = Object.fromEntries(changed.map((k) => [k, data[k]]));
    const ctx = auditCtx(request);
    return prisma.$transaction(async (tx) => {
      const updated = await tx.organization.update({ where: { id: orgId }, data: newValue, select: HOSPITAL_DETAILS });
      await auditInTransaction(tx, { ...ctx, orgId, action: 'hospital_details_changed', entityType: 'Organization', entityId: orgId, oldValue, newValue });
      return updated;
    });
  });

  fastify.get('/settings/weekly-offs', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    return describeWeeklyOffs(orgId);
  });

  // What a change would mean for the staff, before it is saved. Reads only.
  fastify.post('/settings/weekly-offs/preview', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    let preview;
    if ('workerIds' in body) {
      const data = peopleRule.parse(body);
      preview = await previewChange(orgId, { workerIds: data.workerIds, rule: data.rule }, startMonth(data.from));
    } else {
      const data = hospitalRule.parse(body);
      preview = await previewChange(orgId, { hospital: { mode: data.mode, days: data.days } }, startMonth(data.from));
    }
    if (!preview) return reply.code(404).send(NOT_OURS);
    if (preview.notAsBefore) return reply.code(400).send(NOT_AS_BEFORE);
    return preview;
  });

  fastify.put('/settings/weekly-offs', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    const data = hospitalRule.parse(request.body || {});
    const month = monthOfChange(data, reply);
    if (!month) return;
    return setHospitalRule({ orgId, mode: data.mode, days: data.days, month, actor: request.user, ctx: auditCtx(request) });
  });

  fastify.put('/settings/weekly-offs/people', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    const data = peopleRule.parse(request.body || {});
    const month = monthOfChange(data, reply);
    if (!month) return;
    const saved = await setPeopleRule({ orgId, workerIds: data.workerIds, rule: data.rule, month, actor: request.user, ctx: auditCtx(request) });
    if (!saved) return reply.code(404).send(NOT_OURS);
    if (saved.notAsBefore) return reply.code(400).send(NOT_AS_BEFORE);
    return saved;
  });

  fastify.put('/settings/:key', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const { key } = request.params;
    const def = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : null;
    if (!def) return reply.code(404).send({ error: 'No such setting' });
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    const body = request.body || {};
    if (!('value' in body) || !isValid(def, body.value)) return reply.code(400).send({ error: 'Not an allowed value for this setting' });
    const ctx = auditCtx(request);
    // The off counting belongs to the weekly offs: one writer, so its month history and the days' stay together.
    if (key === 'attendance.offCounting') return setHospitalCounting({ orgId, mode: body.value, actor: request.user, ctx });
    return changeSetting({ orgId, key, value: body.value, actor: request.user, ctx });
  });

  fastify.get('/settings/:key/history', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const { key } = request.params;
    if (!Object.prototype.hasOwnProperty.call(SETTINGS, key)) return reply.code(404).send({ error: 'No such setting' });
    return { history: await settingHistory(orgId, key) };
  });
}

module.exports = settingsRoutes;
