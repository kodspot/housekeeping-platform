'use strict';

// Master audit note SA1: the super admin's organization create and edit answers returned the
// whole stored row, including the stored AI key. The page reads only the new hospital's id
// from these answers (superadmin-dashboard.html orgForm submit), so the key is left out;
// every other field stays. The key itself is kept in the database unchanged.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, owner;
const newTag = () => crypto.randomUUID().slice(0, 8);
const auth = (token) => ({ authorization: `Bearer ${token}` });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  const su = await prisma.user.create({ data: { name: 'Owner', email: `sa1-owner-${newTag()}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

test('the create answer has the new hospital but no stored AI key', { skip }, async () => {
  const tag = newTag();
  const res = await inject({ method: 'POST', url: '/api/superadmin/organizations', payload: { name: `SA1 Hospital ${tag}`, slug: `sa1-${tag}` }, headers: auth(owner) });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.slug, `sa1-${tag}`);
  assert.ok(body.id && body.name && body.status, 'the other fields stay');
  assert.ok(!('aiApiKey' in body), 'no aiApiKey in the answer');
});

test('the edit answer has the changes but no stored AI key, and the key stays stored', { skip }, async () => {
  const tag = newTag();
  const org = await prisma.organization.create({ data: { name: `SA1 Keyed ${tag}`, slug: `sa1-key-${tag}`, aiProvider: 'gemini', aiApiKey: 'stored-ciphertext-' + tag } });
  const res = await inject({ method: 'PATCH', url: `/api/superadmin/organizations/${org.id}`, payload: { name: `SA1 Renamed ${tag}` }, headers: auth(owner) });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.name, `SA1 Renamed ${tag}`);
  assert.equal(body.aiProvider, 'gemini', 'the other fields stay');
  assert.ok(!('aiApiKey' in body), 'no aiApiKey in the answer');
  assert.equal((await prisma.organization.findUnique({ where: { id: org.id } })).aiApiKey, 'stored-ciphertext-' + tag);
});

test('a hospital admin still cannot use these routes', { skip }, async () => {
  const tag = newTag();
  const org = await prisma.organization.create({ data: { name: `SA1 Admin ${tag}`, slug: `sa1-adm-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `sa1-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await inject({ method: 'PATCH', url: `/api/superadmin/organizations/${org.id}`, payload: { name: 'x' }, headers: auth(token) });
  assert.equal(res.statusCode, 403, res.body);
});
