'use strict';

// Review 28 Dec 2026 (superadmin-stale-form-overwrites-contact): the owner's Edit form was filled
// from the hospital list loaded when the dashboard opened, and Save sends phone, e-mail and address
// back. A hospital admin's newer change on Settings (printed on the NABH report) was silently undone.
// Scenario: dashboard open since morning; the admin changes the phone; the owner edits a module.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

function openSuperAdmin() {
  const run = vm.runInContext;
  vm.runInContext = (code, ctx, opts) => {
    try { return run(code, ctx, opts); } catch (e) { if (e !== '') throw e; }
  };
  let p;
  try { p = openPage('superadmin-dashboard.html'); } finally { vm.runInContext = run; }
  p.page.MOD = { get: () => ({ label: '', color: '', icon: '' }), buildCheckboxes() {} };
  return p;
}

const org = (phone) => ({ id: 'o-1', name: 'Demo City', slug: 'demo-city', status: 'ACTIVE', phone, email: 'desk@example.invalid', address: 'Road 1', enabledModules: ['hk'] });

test('Edit fills the form from the hospital as it is now, not from the list loaded earlier', async () => {
  const { page, $ } = openSuperAdmin();
  page.allOrgs = [org('020-OLD')];
  page.App.apiFetchJson = async (url) => (url === '/superadmin/organizations' ? [org('020-NEW')] : null);
  await page.editOrg('o-1');
  assert.equal($('orgPhone').value, '020-NEW');
  assert.equal($('orgId').value, 'o-1');
});

test('Edit when the latest details cannot be loaded: no form with old details, the owner is told', async () => {
  const { page, $, toasts } = openSuperAdmin();
  page.allOrgs = [org('020-OLD')];
  page.App.apiFetchJson = async () => null;
  await page.editOrg('o-1');
  assert.equal($('orgPhone').value, '');
  assert.equal(toasts.at(-1).type, 'error');
});
