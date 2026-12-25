'use strict';

// Bug G3: the super admin's Admins / Supervisors tables always showed "—" in the Organization
// column. GET /api/superadmin/users answers each user's hospital as `org: { id, name }`
// (routes/superadmin.js), but the page read `u.organization`, which the API never sends.
// Scenario: the super admin opens the Admins tab to see which hospital each admin belongs to.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

// The page stops at its sign-in check (the sandbox has no token); its functions exist by then.
function openSuperAdmin() {
  const run = vm.runInContext;
  vm.runInContext = (code, ctx, opts) => {
    try { return run(code, ctx, opts); } catch (e) { if (e !== '') throw e; }
  };
  try { return openPage('superadmin-dashboard.html'); } finally { vm.runInContext = run; }
}

// One user as GET /api/superadmin/users answers it.
const apiUser = (name, orgName) => ({
  id: 'u-' + name, name, email: name + '@example.invalid', phone: null, role: 'ADMIN',
  orgId: 'o-1', isActive: true, createdAt: '2026-12-01T00:00:00.000Z', org: { id: 'o-1', name: orgName }
});

test('Admins table shows each admin\'s hospital name from the API answer', async () => {
  const { page, $ } = openSuperAdmin();
  page.App.apiFetchJson = async () => [apiUser('asha', 'City Hospital')];
  await page.loadUsers('ADMIN');
  const cells = [...$('adminBody').innerHTML.matchAll(/<td class="hide-mobile">([^<]*)<\/td>/g)].map((m) => m[1]);
  assert.deepEqual(cells, ['—', 'City Hospital'], 'phone cell, then organization cell');
});

test('Supervisors table escapes the hospital name', async () => {
  const { page, $ } = openSuperAdmin();
  page.App.apiFetchJson = async () => [apiUser('ravi', 'A&B <Care>')];
  await page.loadUsers('SUPERVISOR');
  assert.match($('supBody').innerHTML, /<td class="hide-mobile">A&amp;B &lt;Care&gt;<\/td>/);
});
