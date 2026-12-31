'use strict';

// Every route module the app serves, in one place: index.js and the route-list test
// (test/routes-snapshot.test.js) both use this, so a new module cannot be missed.

const healthRoutes = require('./health');
const authRoutes = require('./auth');
const superadminRoutes = require('./superadmin');
const locationRoutes = require('./locations');
const workerRoutes = require('./workers');
const supervisorRoutes = require('./supervisors');
const cleaningRoutes = require('./cleaning');
const ticketRoutes = require('./tickets');
const analyticsRoutes = require('./analytics');
const publicRoutes = require('./public');
const imageRoutes = require('./images');
const notificationRoutes = require('./notifications');
const auditLogRoutes = require('./audit-logs');
const attendanceRoutes = require('./attendance');
const dutyRosterRoutes = require('./duty-roster');
const holidayRoutes = require('./holidays');
const { countServed } = require('../lib/served');
const plannedOffRoutes = require('./planned-offs');
const aiRoutes = require('./ai');
const timePunchRoutes = require('./time-punch');
const leaveRoutes = require('./leave');
const workShiftRoutes = require('./work-shifts');
const nabhRoutes = require('./nabh');
const reportsRoutes = require('./reports');
const employee360Routes = require('./employee360');
const settingsRoutes = require('./settings');
const floorCheckInRoutes = require('./floor-check-ins');
const roomVacancyRoutes = require('./room-vacancies');
const pageRoutes = require('./pages');

function registerRoutes(fastify) {
  countServed(fastify); // requests answered and server errors since the start (lib/served.js)

  // Health check at root (for Docker healthcheck)
  fastify.register(healthRoutes);

  // All API data routes under /api prefix
  fastify.register(async function apiRoutes(api) {
    api.register(healthRoutes);
    api.register(authRoutes);
    api.register(superadminRoutes);
    api.register(locationRoutes);
    api.register(workerRoutes);
    api.register(supervisorRoutes);
    api.register(cleaningRoutes);
    api.register(ticketRoutes);
    api.register(analyticsRoutes);
    api.register(publicRoutes);
    api.register(imageRoutes);
    api.register(notificationRoutes);
    api.register(auditLogRoutes);
    api.register(attendanceRoutes);
    api.register(dutyRosterRoutes);
    api.register(holidayRoutes);
    api.register(aiRoutes);
    api.register(timePunchRoutes);
    api.register(leaveRoutes);
    api.register(workShiftRoutes);
    api.register(nabhRoutes);
    api.register(reportsRoutes);
    api.register(employee360Routes);
    api.register(settingsRoutes);
    api.register(floorCheckInRoutes);
    api.register(roomVacancyRoutes);
    api.register(plannedOffRoutes);
  }, { prefix: '/api' });

  // Page-serving routes (org-scoped URLs, short QR, etc.)
  fastify.register(pageRoutes);
}

module.exports = { registerRoutes };
