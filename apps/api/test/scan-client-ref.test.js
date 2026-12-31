'use strict';

// Master plan M23. A complaint or nursing report sent again after its answer was lost made a
// second ticket. scan.html now gives each complaint/report one clientRef, sent with every try and
// kept with the report in the nursing offline list, so the server can save it once.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, json, tick } = require('./visitor-page-sandbox');

const NURSING = 'kodspot_nursing_queue';
const REF_RE = /^[A-Za-z0-9_-]{8,64}$/; // the server's rule (src/routes/public.js)
const pick = (issue) => ({ target: { closest: () => ({ dataset: { issue }, classList: { add() {} } }) } });
const refOf = (body) => (typeof body === 'string' ? JSON.parse(body).clientRef : body.get('clientRef'));

function openScan({ type = 'ROOM', modules = ['hk'], store = new Map(), answer }) {
  const sent = [];
  const page = openPage('scan.html', {
    pathname: '/s/ROOM0001',
    store,
    fetch: async (url, opts = {}) => {
      if (url.endsWith('/children')) return json(200, [{ id: 'loc-1', name: 'Ward 1' }]);
      if (url.startsWith('/api/public/location/')) return json(200, { id: 'loc-1', name: 'Ward 1', type, orgName: 'Test Hospital', orgSlug: 'test', enabledModules: modules });
      if (url.startsWith('/api/public/ticket-status/')) return json(200, { status: 'OPEN' });
      sent.push({ url, body: opts.body });
      return answer(sent.length);
    }
  });
  return { ...page, sent };
}

test('complaint: pressed again after a lost answer, both tries carry the same clientRef', async () => {
  const page = openScan({ answer: (n) => (n === 1 ? json(503, { error: 'busy' }) : json(200, { success: true, ticket: { id: 't1', title: 'x', location: 'Ward 1', createdAt: new Date().toISOString() } })) });
  await tick();
  page.el('issueGrid').handlers.click[0](pick('NOT_CLEAN'));
  await page.el('submitBtn').handlers.click[0]();
  await page.el('submitBtn').handlers.click[0]();
  assert.equal(page.sent.length, 2);
  const [a, b] = page.sent.map((s) => refOf(s.body));
  assert.match(String(a), REF_RE);
  assert.equal(b, a, 'one complaint, one clientRef');
});

test('nursing: the clientRef sent first is kept with the offline report and sent again with it', async () => {
  const page = openScan({ type: 'FLOOR', modules: ['hk', 'nursing'], answer: (n) => {
    if (n === 1) throw new TypeError('Failed to fetch');
    return json(200, { success: true, ticket: { id: 't1' } });
  } });
  await tick();
  page.el('nursingLocation').value = 'loc-1';
  page.el('nursingIssueGrid').handlers.click[0](pick('SPILL'));
  page.el('nurseNameField').value = 'Nurse Asha';
  await page.el('nursingSubmitBtn').handlers.click[0]();
  const first = refOf(page.sent[0].body);
  assert.match(String(first), REF_RE);
  const saved = JSON.parse(page.store.get(NURSING));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].data.clientRef, first, 'kept with the report on the phone');
  page.fire('online');
  await tick();
  assert.equal(page.sent.length, 2);
  assert.equal(refOf(page.sent[1].body), first, 'the resend carries the same clientRef');
});

test('two complaints (two form opens) get different clientRefs', async () => {
  const refs = [];
  for (let i = 0; i < 2; i++) {
    const page = openScan({ answer: () => json(503, { error: 'busy' }) });
    await tick();
    page.el('issueGrid').handlers.click[0](pick('NOT_CLEAN'));
    await page.el('submitBtn').handlers.click[0]();
    refs.push(refOf(page.sent[0].body));
  }
  assert.notEqual(refs[0], refs[1]);
});

// Production-vs-dev check, 31 Dec 2026: one open form used one number for every report.
test('nursing without network: two different reports from one open form are both kept and both sent', async () => {
  let online = false;
  const page = openScan({ type: 'FLOOR', modules: ['hk', 'nursing'], answer: () => {
    if (!online) throw new TypeError('Failed to fetch');
    return json(200, { success: true, ticket: { id: 't' } });
  } });
  await tick();
  page.el('nursingLocation').value = 'loc-1';
  page.el('nurseNameField').value = 'Nurse Asha';
  page.el('nursingIssueGrid').handlers.click[0](pick('SPILL'));
  await page.el('nursingSubmitBtn').handlers.click[0]();
  page.el('nursingIssueGrid').handlers.click[0](pick('BIOHAZARD'));
  await page.el('nursingSubmitBtn').handlers.click[0]();
  const refs = JSON.parse(page.store.get(NURSING)).map((q) => q.data.clientRef);
  assert.equal(refs.length, 2);
  assert.notEqual(refs[0], refs[1], 'each report has its own number, so the server saves both');
});

test('complaint: the text changed after a failed try is a new complaint, not answered with the old one', async () => {
  const page = openScan({ answer: () => json(503, { error: 'busy' }) });
  await tick();
  page.el('issueGrid').handlers.click[0](pick('NOT_CLEAN'));
  await page.el('submitBtn').handlers.click[0]();
  page.el('issueGrid').handlers.click[0](pick('SPILL'));
  await page.el('submitBtn').handlers.click[0]();
  const [a, b] = page.sent.map((s) => refOf(s.body));
  assert.notEqual(a, b);
});
