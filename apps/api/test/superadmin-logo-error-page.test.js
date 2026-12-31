'use strict';

// The super admin's hospital form saves the hospital, then uploads the chosen logo. When the logo
// upload failed, the page showed "Org saved but logo upload failed" and at once "Organization
// updated", and closed the form: the failure was easy to miss (the owner saw no new logo).
// Now the form stays open with the reason; the hospital itself is saved, so Save again edits it.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

// Opens the page signed in as the super admin, with its own form handler ready to run.
function openSignedIn() {
  const run = vm.runInContext;
  vm.runInContext = (code, ctx, opts) => {
    if (ctx.App) Object.assign(ctx.App, { getToken: () => 't', getUser: () => ({ role: 'SUPER_ADMIN' }) });
    return run(code, ctx, opts);
  };
  let p;
  try { p = openPage('superadmin-dashboard.html'); } finally { vm.runInContext = run; }
  const { page, $, toasts } = p;
  page.FormData = class { append() {} };
  page.getModuleCheckboxes = () => ['hk'];
  const errors = [];
  const closed = [];
  const requests = [];
  Object.assign(page.App, {
    showError: (id, msg) => errors.push(msg), hideError() {}, closeModal: (id) => closed.push(id), apiFetchJson: async () => null
  });
  // answers: url -> { status, body }
  const answer = (answers) => {
    page.App.apiFetch = async (url, opts = {}) => {
      requests.push({ url, method: opts.method || 'GET' });
      const a = answers[url];
      if (!a) return null;
      return { ok: a.status < 300, status: a.status, json: async () => a.body };
    };
  };
  const save = () => $('orgForm').listeners.submit[0]({ preventDefault() {}, target: { querySelector: () => ({}) } });
  $('orgLogoFile').files = [{ name: 'logo.png' }];
  return { page, $, toasts, errors, closed, requests, answer, save };
}

test('editing a hospital: a failed logo upload keeps the form open with the reason, no success message', async () => {
  const s = openSignedIn();
  s.$('orgId').value = 'o-1';
  s.answer({
    '/superadmin/organizations/o-1': { status: 200, body: { id: 'o-1' } },
    '/superadmin/organizations/o-1/logo': { status: 400, body: { error: 'Only JPEG, PNG, WebP, GIF or SVG allowed' } }
  });
  await s.save();
  assert.deepEqual(s.closed, [], 'form stays open');
  assert.deepEqual(s.toasts.filter((t) => t.type === 'success'), [], 'no success message');
  assert.equal(s.errors.at(-1), 'Saved, but the logo was not uploaded: Only JPEG, PNG, WebP, GIF or SVG allowed. Press Save to try again, or choose another file.');
});

test('new hospital: after a failed logo upload, Save again edits the saved hospital (never a second one)', async () => {
  const s = openSignedIn();
  s.$('orgId').value = '';
  s.answer({
    '/superadmin/organizations': { status: 201, body: { id: 'o-new' } },
    '/superadmin/organizations/o-new': { status: 200, body: { id: 'o-new' } },
    '/superadmin/organizations/o-new/logo': { status: 500, body: { error: 'Internal Server Error' } }
  });
  await s.save();
  assert.deepEqual(s.closed, []);
  assert.match(s.errors.at(-1), /^Saved, but the logo was not uploaded: Internal Server Error\./);
  await s.save();
  assert.deepEqual(s.requests.map((r) => r.method + ' ' + r.url), [
    'POST /superadmin/organizations', 'POST /superadmin/organizations/o-new/logo',
    'PATCH /superadmin/organizations/o-new', 'POST /superadmin/organizations/o-new/logo'
  ]);
});

test('no connection during the logo upload: also shown, form stays open', async () => {
  const s = openSignedIn();
  s.$('orgId').value = 'o-1';
  s.answer({ '/superadmin/organizations/o-1': { status: 200, body: { id: 'o-1' } } });
  await s.save();
  assert.deepEqual(s.closed, []);
  assert.match(s.errors.at(-1), /^Saved, but the logo was not uploaded: no connection\./);
});

test('logo uploaded: form closes with the success message, as before', async () => {
  const s = openSignedIn();
  s.$('orgId').value = 'o-1';
  s.answer({
    '/superadmin/organizations/o-1': { status: 200, body: { id: 'o-1' } },
    '/superadmin/organizations/o-1/logo': { status: 200, body: { logoUrl: '/images/uploads/o-1/x.webp' } }
  });
  await s.save();
  assert.deepEqual(s.closed, ['orgModal']);
  assert.deepEqual(s.toasts, [{ msg: 'Organization updated', type: 'success' }]);
  assert.deepEqual(s.errors, []);
});
