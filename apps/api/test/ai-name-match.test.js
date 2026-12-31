'use strict';

// Bug I5: asking the AI assistant about "Ramesh Kumar" could show "Ram". The person lookup
// took the first worker whose full name appears anywhere in the question, so "ram" inside
// "ramesh" matched. Only whole names count now, and the longest (most specific) one wins.
// Prisma stubbed: the hospital's workers and supervisors are given per test.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const people = { workers: [], supervisors: [] };
const fakePrisma = {
  worker: { findMany: async () => people.workers },
  user: { findMany: async () => people.supervisors }
};
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const { findPersonByName } = require('../src/routes/ai').dataForTests;

const found = async (message) => (await findPersonByName('org-1', message))?.name ?? null;

test('"Ramesh Kumar" finds Ramesh Kumar, not Ram', async () => {
  people.workers = [{ id: 'w1', name: 'Ram' }, { id: 'w2', name: 'Ramesh Kumar' }];
  people.supervisors = [];
  assert.equal(await found('Give me details of Ramesh Kumar'), 'Ramesh Kumar');
  assert.equal(await found('attendance of ramesh'), 'Ramesh Kumar', 'first name only');
  assert.equal(await found('details of Ram'), 'Ram');
  assert.equal(await found("Ram's attendance"), 'Ram');
});

test('the longest whole name wins across workers and supervisors', async () => {
  people.workers = [{ id: 'w1', name: 'Meena' }];
  people.supervisors = [{ id: 'u1', name: 'Meena Devi' }];
  const person = await findPersonByName('org-1', 'tell me about Meena Devi');
  assert.deepEqual(person, { type: 'supervisor', id: 'u1', name: 'Meena Devi' });
  assert.equal(await found('tell me about Meena'), 'Meena');
});

test('a supervisor\'s own worker entry (same name) is still found as the worker, as before', async () => {
  people.workers = [{ id: 'w9', name: 'Sunil Rao' }];
  people.supervisors = [{ id: 'u9', name: 'Sunil Rao' }];
  assert.deepEqual(await findPersonByName('org-1', 'details of sunil rao'), { type: 'worker', id: 'w9', name: 'Sunil Rao' });
});

test('nobody is found when no name is in the question', async () => {
  people.workers = [{ id: 'w1', name: 'Ram' }];
  people.supervisors = [];
  assert.equal(await found('show the program for today'), null, '"ram" inside "program" is not Ram');
});
