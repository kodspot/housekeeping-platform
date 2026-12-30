'use strict';

// Shared by the hospital-wall tests: two identical made-up hospitals, a full
// snapshot of one hospital's rows, and requests made as a given hospital's user.
// Needs INTEGRATION_DATABASE_URL (a disposable, migrated database).

const crypto = require('crypto');

let prisma;
let app;
let fakeS3;
let photo;

const istDay = (offsetDays = 0) => new Date(Date.now() + 5.5 * 3600000 + offsetDays * 86400000).toISOString().slice(0, 10);
const dateOnly = (offsetDays = 0) => new Date(istDay(offsetDays) + 'T00:00:00Z');

async function startApp() {
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#888888' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: process.env.INTEGRATION_DATABASE_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only',
    ADMIN_KEY: 'integration-test-only', R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
    RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
}

async function stopApp() {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
  if (fakeS3) fakeS3.close();
}

async function seedHospital(label) {
  const tag = crypto.randomUUID().slice(0, 8);
  const marker = `WALL${label}${tag}`;
  // QR codes in the app's own format (capitals and digits): the start-up QR clean-up in
  // locations.js rewrites any other code, in every hospital, whenever routes load.
  const TAG = tag.toUpperCase();
  const org = await prisma.organization.create({ data: { name: `${marker} Org`, slug: `wall-${label.toLowerCase()}-${tag}`, attendanceMode: 'advanced' } });
  const orgId = org.id;
  const today = dateOnly(0);
  const admin = await prisma.user.create({ data: { orgId, name: `${marker} Admin`, email: `admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const supUser = await prisma.user.create({ data: { orgId, name: `${marker} Sup`, email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.worker.create({ data: { orgId, name: `${marker} Sup`, type: 'SUPERVISOR', linkedUserId: supUser.id } });
  const worker = await prisma.worker.create({ data: { orgId, name: `${marker} Worker`, employeeId: `E-${tag}` } });
  const otherWorker = await prisma.worker.create({ data: { orgId, name: `${marker} Other`, employeeId: `O-${tag}` } });
  const inactiveWorker = await prisma.worker.create({ data: { orgId, name: `${marker} Former`, isActive: false } });
  const inactiveSup = await prisma.user.create({ data: { orgId, name: `${marker} FormerSup`, email: `former-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR', isActive: false } });
  const building = await prisma.location.create({ data: { orgId, name: `${marker} Block`, type: 'BUILDING', qrCode: `WALL${TAG}B` } });
  const floor = await prisma.location.create({ data: { orgId, name: `${marker} Floor`, type: 'FLOOR', parentId: building.id, qrCode: `WALL${TAG}F` } });
  const room = await prisma.location.create({ data: { orgId, name: `${marker} Room`, type: 'ROOM', parentId: floor.id, qrCode: `WALL${TAG}R` } });
  const emptyRoom = await prisma.location.create({ data: { orgId, name: `${marker} Empty`, type: 'ROOM', parentId: floor.id, qrCode: `WALL${TAG}E` } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: room.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  await prisma.workerAssignment.create({ data: { orgId, workerId: worker.id, locationId: room.id } });
  const workShift = await prisma.workShift.create({ data: { orgId, name: `${marker} Shift`, startHour: 9, endHour: 17 } });
  const record = await prisma.cleaningRecord.create({
    data: { orgId, locationId: room.id, supervisorId: supUser.id, workers: { connect: [{ id: worker.id }] }, images: { create: [{ imageUrl: `/images/uploads/${orgId}/wall.webp` }] } }
  });
  const ticket = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: `${marker} Ticket` } });
  const assignedTicket = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: `${marker} Assigned`, assignedToId: supUser.id } });
  const attendance = await prisma.attendance.create({ data: { orgId, workerId: worker.id, markedById: supUser.id, date: today, shift: 'GENERAL', status: 'PRESENT' } });
  const punch = await prisma.timePunch.create({ data: { orgId, workerId: worker.id, punchTime: new Date(Date.now() - 3600000), punchType: 'IN', date: today, shift: 'GENERAL' } });
  const roster = await prisma.dutyRoster.create({ data: { orgId, date: today, shift: 'GENERAL', locationId: floor.id, supervisorId: supUser.id, workers: { create: [{ workerId: worker.id }] } } });
  const holiday = await prisma.holiday.create({ data: { orgId, date: new Date('2027-01-26T00:00:00Z'), name: `${marker} Holiday` } });
  const plannedOff = await prisma.plannedOff.create({ data: { orgId, workerId: otherWorker.id, date: new Date(today.getTime() + 3 * 86400000), notedById: supUser.id } });
  const policy = await prisma.leavePolicy.create({ data: { orgId, name: `${marker} Leave`, code: `L${tag.slice(0, 4)}`, type: 'PAID' } });
  // Balance for this year and for the year of ':inTwoWeeks' (the leave request date): late December they differ.
  for (const year of new Set([0, 14].map((d) => new Date(Date.now() + d * 86400000).getFullYear()))) {
    await prisma.leaveBalance.create({ data: { orgId, workerId: worker.id, policyId: policy.id, year, balance: 10 } });
  }
  const leaveRequest = await prisma.leaveRequest.create({ data: { orgId, workerId: worker.id, policyId: policy.id, fromDate: dateOnly(7), toDate: dateOnly(7), days: 1 } });
  // Floor check-in on, so its routes can be tried (off is the default for these made-up hospitals).
  await prisma.orgSetting.create({ data: { orgId, key: 'supervisor.floorCheckInRequired', value: true } });
  // The supervisor is checked in on the floor all day, so cleaning there is allowed (step 3).
  const checkIn = await prisma.floorCheckIn.create({ data: { orgId, supervisorId: supUser.id, locationId: floor.id, date: today, scannedAt: new Date(Date.now() - 3600000), endsAt: new Date(Date.now() + 12 * 3600000), method: 'FLOOR_QR', byUserId: supUser.id } });
  // Vacant rooms on, with one room vacant now and one rejected vacancy, so those routes can be tried.
  await prisma.orgSetting.create({ data: { orgId, key: 'cleaning.vacantRooms', value: true } });
  const vacantRoom = await prisma.location.create({ data: { orgId, name: `${marker} Vacant`, type: 'ROOM', parentId: floor.id, qrCode: `WALL${TAG}V` } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: vacantRoom.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  const vacancy = await prisma.roomVacancy.create({ data: { orgId, locationId: vacantRoom.id, vacantAt: new Date(Date.now() - 7200000), vacantById: supUser.id, photoUrl: `/images/uploads/${orgId}/vacant.webp` } });
  const rejectedVacancy = await prisma.roomVacancy.create({ data: { orgId, locationId: vacantRoom.id, vacantAt: new Date(Date.now() - 3 * 86400000), vacantById: supUser.id, photoUrl: `/images/uploads/${orgId}/vacant-old.webp`, occupiedAt: new Date(Date.now() - 2 * 86400000), occupiedById: admin.id, rejectedAt: new Date(Date.now() - 86400000), rejectedById: admin.id, rejectReason: `${marker} never empty` } });
  const notification = await prisma.notification.create({ data: { orgId, userId: admin.id, type: 'ticket_created', title: `${marker} Note` } });

  const jwt = require('jsonwebtoken');
  const sign = (u) => jwt.sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return {
    orgId, marker,
    tokens: { ADMIN: sign(admin), SUPERVISOR: sign(supUser) },
    ids: {
      room: room.id, floor: floor.id, emptyRoom: emptyRoom.id, worker: worker.id, otherWorker: otherWorker.id,
      inactiveWorker: inactiveWorker.id, inactiveSup: inactiveSup.id, supUser: supUser.id, record: record.id,
      ticket: ticket.id, assignedTicket: assignedTicket.id, attendance: attendance.id, punch: punch.id, roster: roster.id,
      holiday: holiday.id, workShift: workShift.id, policy: policy.id, leaveRequest: leaveRequest.id, notification: notification.id,
      vacantRoom: vacantRoom.id, vacancy: vacancy.id, rejectedVacancy: rejectedVacancy.id,
      roomQr: room.qrCode, checkIn: checkIn.id, plannedOff: plannedOff.id
    }
  };
}

const SNAPSHOT_TABLES = ['organization', 'user', 'worker', 'location', 'cleaningSchedule', 'workerAssignment', 'workShift',
  'cleaningRecord', 'ticket', 'attendance', 'timePunch', 'dutyRoster', 'holiday', 'leavePolicy', 'leaveRequest', 'notification', 'leaveBalance', 'floorCheckIn', 'roomVacancy', 'plannedOff'];

// Names of the tables whose rows differ between two snapshots.
function changedTables(before, after) {
  const a = JSON.parse(before);
  const b = JSON.parse(after);
  return SNAPSHOT_TABLES.filter((t, i) => JSON.stringify(a[i]) !== JSON.stringify(b[i]));
}

// Every row that belongs to a hospital, as stable text (order: SNAPSHOT_TABLES).
async function snapshot(orgId) {
  const where = { orgId };
  const rows = await Promise.all([
    prisma.organization.findUnique({ where: { id: orgId } }),
    prisma.user.findMany({ where }), prisma.worker.findMany({ where }), prisma.location.findMany({ where }),
    prisma.cleaningSchedule.findMany({ where }), prisma.workerAssignment.findMany({ where }), prisma.workShift.findMany({ where }),
    prisma.cleaningRecord.findMany({ where, include: { images: true, workers: { select: { id: true } } } }),
    prisma.ticket.findMany({ where }), prisma.attendance.findMany({ where }), prisma.timePunch.findMany({ where }),
    prisma.dutyRoster.findMany({ where, include: { workers: true } }), prisma.holiday.findMany({ where }),
    prisma.leavePolicy.findMany({ where }), prisma.leaveRequest.findMany({ where }), prisma.notification.findMany({ where }),
    prisma.leaveBalance.findMany({ where }), prisma.floorCheckIn.findMany({ where }), prisma.roomVacancy.findMany({ where }),
    prisma.plannedOff.findMany({ where })
  ]);
  return JSON.stringify(rows, (k, v) => (Array.isArray(v) ? [...v].sort((a, b) => String(a && a.id).localeCompare(String(b && b.id))) : v));
}

// ":name" -> refs hospital's id; ":own.name" -> the caller's own id; ":today" etc. -> dates.
function fill(value, refs, own) {
  if (typeof value === 'string') {
    const dates = { ':today': istDay(0), ':tomorrow': istDay(1), ':inTwoDays': istDay(2), ':inTwoWeeks': istDay(14), ':now': new Date().toISOString() };
    if (value in dates) return dates[value];
    return value
      .replace(/:(today|tomorrow|inTwoDays|inTwoWeeks)/g, (m) => dates[m])
      .replace(/:own\.([a-zA-Z]+)/g, (m, k) => (k in own.ids ? own.ids[k] : m))
      .replace(/:([a-zA-Z]+)/g, (m, k) => (k in refs.ids ? refs.ids[k] : m));
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, refs, own));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, refs, own)]));
  return value;
}

function multipart(fields) {
  const boundary = `----walltest${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${typeof v === 'string' ? v : JSON.stringify(v)}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="proof.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

// pathRefs fills the path's ":name" ids, bodyRefs fills the body's; caller signs the request.
async function call({ method, path, body }, { pathRefs, bodyRefs, caller, role }) {
  const headers = { authorization: `Bearer ${caller.tokens[role]}` };
  let payload;
  if (body && body.multipart) {
    const mp = multipart(fill(body.multipart, bodyRefs, caller));
    payload = mp.payload;
    Object.assign(headers, mp.headers);
  } else if (body) {
    payload = fill(body, bodyRefs, caller);
  }
  return app.inject({ method, url: fill(path, pathRefs, caller), headers, ...(payload ? { payload } : {}) });
}

const leakedFrom = (hospital, text) => [hospital.marker, ...Object.values(hospital.ids)].filter((s) => text.includes(s));

module.exports = { startApp, stopApp, seedHospital, snapshot, changedTables, call, leakedFrom, inject: (opts) => app.inject(opts) };
