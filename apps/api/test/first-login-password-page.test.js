'use strict';

// Master plan M35. A user whose password was set by the owner (new admin or supervisor, or a reset)
// is refused by the API until they choose their own (PASSWORD_CHANGE_REQUIRED). The login pages
// now ask for it right after signing in, before keeping the login, so the user is never left
// signed in to screens that cannot load.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const PAGES = [
  ['admin-login.html', 'ADMIN', 'token'],
  ['supervisor-login.html', 'SUPERVISOR', 'sup_token']
];

function open(file, role, { mustChange, passwordAnswer = { status: 200, body: { success: true, token: 'T2' } } }) {
  const p = openPage(file);
  const store = new Map();
  const sent = [];
  p.page.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  p.page.fetch = async (url, opts = {}) => {
    sent.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : undefined });
    const a = url === '/api/auth/login'
      ? { status: 200, body: { token: 'T1', user: { id: 'u1', name: 'New User', role, orgId: 'o1', orgSlug: 'demo', mustChangePassword: mustChange } } }
      : passwordAnswer;
    return { ok: a.status < 300, status: a.status, json: async () => a.body };
  };
  p.$('email').value = 'new@example.invalid';
  p.$('password').value = 'Start12345';
  const submit = (id) => p.$(id).listeners.submit[0]({ preventDefault() {} });
  return { ...p, store, sent, submit };
}

for (const [file, role, key] of PAGES) {
  test(`${file}: a password set by the owner is changed before the login is kept`, async () => {
    const p = open(file, role, { mustChange: true });
    await p.submit('loginForm');
    assert.equal(p.store.get(key), undefined, 'not signed in yet');
    assert.equal(p.$('pwForm').style.display, 'block', 'asks for their own password');
    assert.equal(p.$('loginForm').style.display, 'none');

    p.$('newPassword').value = 'MyOwn12345';
    p.$('newPassword2').value = 'MyOwn12345';
    await p.submit('pwForm');
    const change = p.sent.find((r) => r.url === '/api/auth/password');
    assert.ok(change, 'the change is sent');
    assert.equal(change.method, 'PATCH');
    assert.equal(change.headers.Authorization, 'Bearer T1');
    assert.deepEqual(change.body, { currentPassword: 'Start12345', newPassword: 'MyOwn12345' });
    assert.equal(p.store.get(key), 'T2', 'kept with the login the change gave');
  });

  test(`${file}: two different new passwords are not sent`, async () => {
    const p = open(file, role, { mustChange: true });
    await p.submit('loginForm');
    p.$('newPassword').value = 'MyOwn12345';
    p.$('newPassword2').value = 'MyOwn12346';
    await p.submit('pwForm');
    assert.equal(p.sent.filter((r) => r.url === '/api/auth/password').length, 0);
    assert.match(p.$(file === 'admin-login.html' ? 'error' : 'pwError').textContent, /not the same/);
    assert.equal(p.store.get(key), undefined);
  });

  test(`${file}: a password the server refuses is explained; still not signed in`, async () => {
    const p = open(file, role, { mustChange: true, passwordAnswer: { status: 400, body: { error: 'Validation failed', details: ['newPassword: Password must contain at least one number'] } } });
    await p.submit('loginForm');
    p.$('newPassword').value = 'weakpassword';
    p.$('newPassword2').value = 'weakpassword';
    await p.submit('pwForm');
    assert.match(p.$(file === 'admin-login.html' ? 'error' : 'pwError').textContent, /capital letter, a small letter and a number/);
    assert.equal(p.store.get(key), undefined);
  });

  test(`${file}: a login without the flag is kept at once (unchanged)`, async () => {
    const p = open(file, role, { mustChange: false });
    await p.submit('loginForm');
    assert.equal(p.store.get(key), 'T1');
    assert.equal(p.sent.filter((r) => r.url === '/api/auth/password').length, 0);
  });
}
