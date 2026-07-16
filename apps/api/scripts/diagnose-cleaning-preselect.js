'use strict';

/*
 * READ-ONLY diagnostic: Cleaning "present worker" pre-selection.
 *
 * Verifies, at the data level, whether workers who are marked PRESENT would be
 * pre-selected on the Cleaning Record page. It reproduces the EXACT matching
 * logic used by two production endpoints:
 *   - GET /attendance/present-workers   (apps/api/src/routes/attendance.js)
 *   - GET /duty-roster/floor-workers    (apps/api/src/routes/duty-roster.js)
 *
 * Both match present attendance for a floor with:
 *   { orgId, date, status: 'PRESENT',
 *     OR: [ { locationId: floorId },
 *           { locationId: null, workerId: { in: rosterWorkerIds } } ] }
 *
 * This script performs ONLY reads (findMany). It never writes.
 *
 * Usage (run where DATABASE_URL is reachable, e.g. on the API host/container):
 *   node scripts/diagnose-cleaning-preselect.js
 *   node scripts/diagnose-cleaning-preselect.js --date=2026-07-16
 *   node scripts/diagnose-cleaning-preselect.js --date=2026-07-16 --org=<slug>
 *   node scripts/diagnose-cleaning-preselect.js --floor="Floor 1"
 */

const path = require('path');
try {
  // Load repo-root .env if present; harmless if the file is missing or env is
  // already provided by the container/host.
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '..', '.env') });
} catch (_) { /* dotenv optional */ }

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function istTodayStr() {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

function isValidDateStr(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

async function main() {
  const dateStr = arg('date', istTodayStr());
  const orgFilter = arg('org', null);       // org slug (optional)
  const floorFilter = arg('floor', null);   // location name substring (optional)

  if (!isValidDateStr(dateStr)) {
    console.error('Invalid --date. Use YYYY-MM-DD.');
    process.exit(1);
  }
  const dateObj = new Date(dateStr + 'T00:00:00Z');

  console.log('='.repeat(72));
  console.log('Cleaning pre-selection diagnostic  |  date=' + dateStr +
    (orgFilter ? '  org=' + orgFilter : '') +
    (floorFilter ? '  floor~="' + floorFilter + '"' : ''));
  console.log('='.repeat(72));

  // Resolve org scope (optional)
  let orgIds = null;
  if (orgFilter) {
    const orgs = await prisma.organization.findMany({
      where: { slug: orgFilter },
      select: { id: true, name: true, slug: true }
    });
    if (!orgs.length) {
      console.error('No organization found with slug "' + orgFilter + '".');
      process.exit(1);
    }
    orgIds = orgs.map((o) => o.id);
  }

  // All rosters for the date (optionally org-scoped). These define the floors
  // and the roster worker sets — exactly the inputs the endpoints use.
  const rosters = await prisma.dutyRoster.findMany({
    where: {
      date: dateObj,
      ...(orgIds ? { orgId: { in: orgIds } } : {})
    },
    select: {
      id: true,
      orgId: true,
      shift: true,
      locationId: true,
      location: { select: { id: true, name: true, type: true, parent: { select: { id: true, name: true } } } },
      workers: { select: { workerId: true, worker: { select: { id: true, name: true, employeeId: true, isActive: true, workShiftId: true } } } }
    },
    orderBy: [{ orgId: 'asc' }, { locationId: 'asc' }, { shift: 'asc' }]
  });

  if (!rosters.length) {
    console.log('\nNo duty rosters found for this date. Nothing to check.');
    console.log('(If cleaning pre-selection is empty, the most common cause is: no roster exists for that floor/date.)');
    await prisma.$disconnect();
    return;
  }

  // Group rosters by floor (orgId + locationId), matching how present-workers /
  // floor-workers key their query (locationId = the roster floor).
  const floors = new Map();
  for (const r of rosters) {
    const key = r.orgId + '|' + r.locationId;
    if (!floors.has(key)) {
      floors.set(key, { orgId: r.orgId, locationId: r.locationId, location: r.location, shifts: new Set(), workerMap: new Map() });
    }
    const f = floors.get(key);
    f.shifts.add(r.shift);
    for (const rw of r.workers) {
      if (!f.workerMap.has(rw.workerId)) f.workerMap.set(rw.workerId, rw.worker);
    }
  }

  const globalMismatches = [];
  let floorsChecked = 0;

  for (const f of floors.values()) {
    const floorName = (f.location?.parent?.name ? f.location.parent.name + ' > ' : '') + (f.location?.name || f.locationId);
    if (floorFilter && !floorName.toLowerCase().includes(floorFilter.toLowerCase())) continue;
    floorsChecked++;

    const rosterWorkerIds = [...f.workerMap.keys()];

    // (1) Present-workers/floor-workers EXACT match set.
    const presentMatched = await prisma.attendance.findMany({
      where: {
        orgId: f.orgId,
        date: dateObj,
        status: 'PRESENT',
        OR: [
          { locationId: f.locationId },
          ...(rosterWorkerIds.length ? [{ locationId: null, workerId: { in: rosterWorkerIds } }] : [])
        ]
      },
      select: { workerId: true, locationId: true, shift: true, workShiftId: true, source: true, photoUrl: true }
    });
    const preselectSet = new Set(presentMatched.map((a) => a.workerId));

    // (2) ALL attendance that day for the roster workers (any status / any location)
    //     — used to explain WHY a rostered+present worker might not be pre-selected.
    const allForRoster = rosterWorkerIds.length ? await prisma.attendance.findMany({
      where: { orgId: f.orgId, date: dateObj, workerId: { in: rosterWorkerIds } },
      select: { workerId: true, status: true, locationId: true, shift: true, workShiftId: true, source: true, photoUrl: true }
    }) : [];
    const attByWorker = new Map();
    for (const a of allForRoster) {
      // keep the most-favorable status per worker for classification
      const prio = { PRESENT: 4, HALF_DAY: 3, LEAVE: 2, ABSENT: 1 };
      const cur = attByWorker.get(a.workerId);
      if (!cur || (prio[a.status] || 0) > (prio[cur.status] || 0)) attByWorker.set(a.workerId, a);
    }

    let cPreselect = 0, cPresentHidden = 0, cNotPresent = 0, cNoRow = 0;
    const rows = [];

    for (const wid of rosterWorkerIds) {
      const w = f.workerMap.get(wid);
      if (!w.isActive) continue;
      const att = attByWorker.get(wid) || null;
      let verdict, reason;

      if (preselectSet.has(wid)) {
        verdict = 'PRE-SELECT';
        reason = 'PRESENT + matches floor (locationId=' + (presentMatched.find(a => a.workerId === wid)?.locationId ?? 'null') + ')';
        cPreselect++;
      } else if (att && att.status === 'PRESENT') {
        // Present, but did not match this floor's OR clause.
        verdict = 'HIDDEN (bug-class)';
        if (att.locationId && att.locationId !== f.locationId) {
          reason = 'PRESENT but attendance.locationId points to a DIFFERENT location (' + att.locationId + ') than roster floor (' + f.locationId + ')';
        } else {
          reason = 'PRESENT but not matched (locationId=' + String(att.locationId) + ', not roster-null-branch). Check roster membership/shift.';
        }
        cPresentHidden++;
        globalMismatches.push({ floor: floorName, worker: w.name, employeeId: w.employeeId, reason });
      } else if (att) {
        verdict = 'not pre-select';
        reason = 'status=' + att.status + ' (only PRESENT pre-selects)';
        cNotPresent++;
      } else {
        verdict = 'not pre-select';
        reason = 'no attendance row for this date';
        cNoRow++;
      }
      rows.push({ name: w.name, employeeId: w.employeeId || '-', verdict, reason });
    }

    // Present rows matched via locationId that are NOT in the roster (attendance-only tier-0).
    const presentNonRoster = presentMatched.filter((a) => !f.workerMap.has(a.workerId));

    console.log('\n' + '-'.repeat(72));
    console.log('FLOOR: ' + floorName + '  [locationId=' + f.locationId + ']  org=' + f.orgId);
    console.log('  rounds: ' + [...f.shifts].join(', '));
    console.log('  rostered workers: ' + rosterWorkerIds.length +
      '   | would pre-select: ' + cPreselect +
      '   | PRESENT-but-hidden: ' + cPresentHidden +
      '   | not-present: ' + (cNotPresent + cNoRow));
    if (presentNonRoster.length) {
      console.log('  + ' + presentNonRoster.length + ' present via locationId but NOT in floor roster (still pre-selected via attendance-only path)');
    }
    for (const r of rows) {
      const flag = r.verdict === 'HIDDEN (bug-class)' ? '  <<< ' : '   ';
      console.log('   [' + r.verdict.padEnd(18) + ']' + flag + r.name + ' (' + r.employeeId + ') — ' + r.reason);
    }
  }

  console.log('\n' + '='.repeat(72));
  console.log('SUMMARY: floors checked=' + floorsChecked + ', PRESENT-but-hidden cases=' + globalMismatches.length);
  if (globalMismatches.length) {
    console.log('\nThese PRESENT workers would NOT be pre-selected in cleaning (root cause candidates):');
    for (const m of globalMismatches) {
      console.log('  - [' + m.floor + '] ' + m.worker + ' (' + m.employeeId + '): ' + m.reason);
    }
    console.log('\nInterpretation:');
    console.log('  * "different location" => attendance was marked/tagged to another floor than the roster.');
    console.log('  * "check roster membership/shift" => attendance exists but worker is not in this floor roster.');
  } else {
    console.log('\nNo PRESENT-but-hidden cases found. Every PRESENT rostered worker would pre-select correctly.');
    console.log('If cleaning still shows nothing pre-checked, verify: (a) a roster exists for the floor/date,');
    console.log('(b) workers were actually saved as PRESENT, (c) cleaning is scanning the same floor (floorId).');
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error('Diagnostic failed:', e.message);
  try { await prisma.$disconnect(); } catch (_) {}
  process.exit(1);
});
