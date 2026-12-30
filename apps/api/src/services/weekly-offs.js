'use strict';

// Weekly offs: every change to them goes through here, so each one is kept with the month it
// starts in (the months before it never change) and with who made it. Reading them for a
// month: services/attendance-calendar.js (hospitalOffRuleByMonth).

const { auditInTransaction } = require('../lib/audit');
const { keepMonth, valueInMonth } = require('./settings');
const { OFF_DAYS_KEY, offDaysOf } = require('./attendance-calendar');

const same = (a, b) => a.length === b.length && a.every((n, i) => n === b[i]);

// Sets the hospital's weekly off days from `month` ('YYYY-MM') on, inside the caller's
// transaction. Nothing is written when that month already has these days. The caller keeps
// Organization.weeklyOffDays (the days chosen last). Gives { oldDays, days, changed }.
async function setHospitalOffDays(tx, { orgId, days, month, actor, ctx }) {
  days = offDaysOf(days);
  const [org, saved] = await Promise.all([
    tx.organization.findUnique({ where: { id: orgId }, select: { weeklyOffDays: true } }),
    tx.orgSetting.findUnique({ where: { orgId_key: { orgId, key: OFF_DAYS_KEY + '.months' } } })
  ]);
  const history = saved && Array.isArray(saved.value) && saved.value.length ? saved.value : null;
  const before = offDaysOf(org && org.weeklyOffDays); // what every month had while no history was kept
  const oldDays = offDaysOf(history ? valueInMonth(history, month, [0]) : before);
  if (same(oldDays, days)) return { oldDays, days, changed: false };
  await keepMonth(tx, { orgId, key: OFF_DAYS_KEY, oldValue: before, value: days, month, actorId: actor.id });
  await auditInTransaction(tx, {
    orgId, actorType: actor.role.toLowerCase(), actorId: actor.id,
    action: 'setting_changed', entityType: 'OrgSetting', entityId: OFF_DAYS_KEY,
    oldValue: { value: oldDays }, newValue: { value: days, from: month },
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent
  });
  return { oldDays, days, changed: true };
}

module.exports = { setHospitalOffDays };
