'use strict';

// The Settings page's "Hospital details" section (owner 2026-12-28): the hospital's admins
// change its logo and contact phone, e-mail and address themselves, with the password asked
// again as for every setting. Runs admin-settings.html's own script in the page sandbox.

const test = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const HOSPITAL = { name: 'Demo Night Hospital', logoUrl: '/images/uploads/o1/logo.webp', phone: '020-1111', email: 'desk@example.invalid', address: 'Old <Road> 1' };

async function openSettings() {
  const p = openPage('admin-settings.html', { answer: ({ url }) => (url === '/settings' ? { body: { groups: [], hospital: HOSPITAL } } : null) });
  await p.settle();
  const sent = [];
  p.page.FormData = class { constructor() { this.parts = {}; } append(k, v) { this.parts[k] = v; } };
  p.page.App.apiFetch = async (url, opts = {}) => {
    sent.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
    const body = url === '/settings/confirm-password' ? { confirmToken: 'ct', expiresInSec: 900 }
      : url === '/settings' ? { groups: [], hospital: HOSPITAL } : { ok: true };
    return { ok: true, status: 200, json: async () => body };
  };
  return { ...p, sent };
}

test('the section shows the hospital\'s logo and contact details', async () => {
  const { $ } = await openSettings();
  assert.equal($('hdPhone').value, '020-1111');
  assert.equal($('hdEmail').value, 'desk@example.invalid');
  assert.equal($('hdAddress').value, 'Old <Road> 1');
  assert.match($('hdLogo').innerHTML, /<img /);
});

test('saving changed details asks for the password, then sends only what changed', async () => {
  const { page, $, sent, toasts } = await openSettings();
  $('hdPhone').value = ' 020-3333 ';
  $('hdAddress').value = 'New Road 2';
  $('hdSave').onclick();
  assert.equal($('stPwWrap').style.display, '', 'password asked');
  assert.equal($('stChange').innerHTML, '<b>Phone</b>: 020-1111 → <b>020-3333</b><br><b>Address</b>: Old &lt;Road&gt; 1 → <b>New Road 2</b>');
  $('stPassword').value = 'pw';
  await page.save();
  assert.deepEqual(sent.slice(0, 2).map((r) => r.method + ' ' + r.url), ['POST /settings/confirm-password', 'PATCH /settings/hospital-details']);
  assert.deepEqual(JSON.parse(sent[1].body), { phone: '020-3333', address: 'New Road 2' });
  assert.equal(sent[1].headers['X-Confirm-Token'], 'ct');
  assert.deepEqual(toasts.at(-1), { msg: 'Hospital details saved', type: 'success' });
});

test('nothing changed: no password asked, nothing sent', async () => {
  const { $, sent, toasts } = await openSettings();
  $('hdSave').onclick();
  assert.deepEqual(sent, []);
  assert.equal(toasts.at(-1).msg, 'Nothing to save: the details are as before.');
});

test('a new logo is uploaded with the password pass to the logo route', async () => {
  const { page, $, sent, toasts } = await openSettings();
  const file = { name: 'new-logo.png' };
  $('hdLogoFile').files = [file];
  $('hdLogoFile').listeners.change[0].call($('hdLogoFile'));
  assert.match($('stChange').innerHTML, /new-logo\.png/);
  $('stPassword').value = 'pw';
  await page.save();
  const upload = sent.find((r) => r.url === '/locations/org-logo');
  assert.equal(upload.method, 'POST');
  assert.equal(upload.body.parts.file, file);
  assert.equal(upload.headers['X-Confirm-Token'], 'ct');
  assert.deepEqual(toasts.at(-1), { msg: 'Logo saved', type: 'success' });
});

// Review of 28 Dec: on slow 3G an admin can press Cancel while the save is on its way. The save
// still went through, but the page then threw (pending was cleared) and said nothing.
test('Cancel pressed while the save is on its way: the change is still reported as saved', async () => {
  const { page, $, sent, toasts } = await openSettings();
  let release;
  const slow = new Promise((r) => { release = r; });
  const fetch = page.App.apiFetch;
  page.App.apiFetch = async (url, opts) => { if (url === '/settings/hospital-details') await slow; return fetch(url, opts); };
  $('hdPhone').value = '020-4444';
  $('hdSave').onclick();
  $('stPassword').value = 'pw';
  const saving = page.save();
  await new Promise((r) => setTimeout(r, 10));
  $('stCancel').onclick();
  release();
  await saving;
  assert.ok(sent.some((r) => r.method === 'PATCH' && r.url === '/settings/hospital-details'), 'the change was sent');
  assert.deepEqual(toasts.at(-1), { msg: 'Hospital details saved', type: 'success' });
});

// Review 28 Dec 2026 (superadmin-logo-change-stale-topbar): after a new logo the top bar kept the
// old logo's address (kept on the computer at sign-in or Enter) until the next sign-in or Enter.
for (const [who, selectedOrgId] of [['hospital admin', null], ['super admin inside the hospital', 'org-1']]) {
  test(`${who}: after a new logo is saved the top bar shows it at once`, async () => {
    const { page, $ } = await openSettings();
    const store = new Map([['orgLogoUrl', '/images/uploads/o1/logo.webp']]);
    if (selectedOrgId) { store.set('selectedOrgId', selectedOrgId); store.set('selectedOrgLogoUrl', '/images/uploads/o1/logo.webp'); }
    page.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
    let brandShown = 0;
    page.App.applyOrgBrand = () => { brandShown++; };
    const fetch = page.App.apiFetch;
    page.App.apiFetch = async (url, opts) => (url === '/locations/org-logo'
      ? { ok: true, status: 200, json: async () => ({ logoUrl: '/images/uploads/o1/new.webp' }) }
      : fetch(url, opts));
    $('hdLogoFile').files = [{ name: 'new.png' }];
    $('hdLogoFile').listeners.change[0].call($('hdLogoFile'));
    $('stPassword').value = 'pw';
    await page.save();
    assert.equal(store.get('orgLogoUrl'), '/images/uploads/o1/new.webp');
    if (selectedOrgId) assert.equal(store.get('selectedOrgLogoUrl'), '/images/uploads/o1/new.webp');
    else assert.equal(store.has('selectedOrgLogoUrl'), false, 'an admin gets no super admin key');
    assert.equal(brandShown, 1, 'top bar drawn again');
  });
}
