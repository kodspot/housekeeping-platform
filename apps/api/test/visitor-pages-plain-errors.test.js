'use strict';

// Master audit M57. The visitor pages read the answer as JSON before checking it: the
// complaint and nursing forms (scan.html), the worker's QR attendance mark (attendance.html)
// and the guest's review link (review.html, opening it and Confirm / Not Resolved). When
// something else answered instead of the app (a proxy error page in a deploy gap, an empty 502,
// a Wi-Fi login page), the visitor saw a raw parser message such as "Unexpected token '<' ...
// is not valid JSON". Now one plain message; when the app itself answers, its own error text
// is still shown.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, json, tick } = require('./visitor-page-sandbox');

const NOT_THE_APP = [
  ['a proxy error page', () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } })],
  ['an empty 502', () => new Response(null, { status: 502 })],
  ['a Wi-Fi login page', () => new Response('<!DOCTYPE html><title>Sign in</title>', { status: 200, headers: { 'content-type': 'text/html' } })]
];

// scan.html for room ROOM0001; `answer` answers the form's POST.
function openScan({ type = 'ROOM', modules = ['hk'], answer }) {
  return openPage('scan.html', {
    pathname: '/s/ROOM0001',
    fetch: async (url) => {
      if (url.endsWith('/children')) return json(200, []);
      if (url.startsWith('/api/public/location/')) return json(200, { id: 'loc-1', name: 'Ward 1', type, orgName: 'Test Hospital', orgSlug: 'test', enabledModules: modules });
      if (url.startsWith('/api/public/ticket-status/')) return json(200, { status: 'OPEN' });
      return answer();
    }
  });
}
const pick = (issue) => ({ target: { closest: () => ({ dataset: { issue }, classList: { add() {} } }) } });

async function sendComplaint(answer) {
  const page = openScan({ answer });
  await tick();
  page.el('issueGrid').handlers.click[0](pick('NOT_CLEAN'));
  await page.el('submitBtn').handlers.click[0]();
  return page;
}

async function sendNursingReport(answer) {
  const page = openScan({ type: 'FLOOR', modules: ['hk', 'nursing'], answer });
  await tick();
  page.el('nursingLocation').value = 'loc-1';
  page.el('nursingIssueGrid').handlers.click[0](pick('SPILL'));
  page.el('nurseNameField').value = 'Nurse Asha';
  await page.el('nursingSubmitBtn').handlers.click[0]();
  return page;
}

async function markAttendance(answer) {
  const page = openPage('attendance.html', {
    pathname: '/a/ROOM0001',
    fetch: async (url) => {
      if (url.startsWith('/api/public/location/')) return json(200, { name: 'Ward 1', type: 'ROOM', orgName: 'Test Hospital', attendanceMode: 'advanced' });
      if (url.startsWith('/api/public/attendance/workers')) return json(200, { date: '2026-12-25', workers: [{ id: 'w1', name: 'Asha' }], availableWorkShifts: [] });
      return answer();
    }
  });
  await tick();
  page.el('attWorkerList').onclick({ target: { closest: () => ({ dataset: { wid: 'w1', wname: 'Asha' }, classList: { add() {}, contains: () => false } }) } });
  await tick();
  page.el('attSnapBtn').handlers.click[0]();
  await page.el('attSubmitBtn').handlers.click[0]();
  return page;
}

// review.html for a guest's link; `load` answers the link (GET), `submit` the guest's answer (POST).
function openReview({ load, submit }) {
  return openPage('review.html', {
    pathname: '/review/' + 'a'.repeat(64),
    fetch: async (url, opts = {}) => (opts.method === 'POST' ? submit() : load())
  });
}
const pendingReview = () => json(200, { status: 'pending', expiresAt: null, ticket: { title: 'Room Not Clean — Ward 1', locationName: 'Ward 1', orgName: 'Test Hospital', resolvedNote: 'Cleaned again', resolvedImageUrl: null, resolvedAt: new Date().toISOString(), createdAt: new Date().toISOString() } });

async function confirmReview(submit) {
  const page = openReview({ load: pendingReview, submit });
  await tick();
  page.window.submitReview('CONFIRM');
  await tick();
  return page;
}

for (const [what, answer] of NOT_THE_APP) {
  test(`complaint form: ${what} shows one plain message`, async () => {
    const page = await sendComplaint(answer);
    assert.equal(page.el('formError').textContent, 'Failed to submit');
    assert.equal(page.el('submitBtn').disabled, false, 'the visitor can send again');
  });

  test(`nursing form: ${what} shows one plain message`, async () => {
    const page = await sendNursingReport(answer);
    assert.equal(page.el('nursingFormError').textContent, 'Failed to submit');
    assert.equal(page.store.get('kodspot_nursing_queue'), undefined, 'an answer came: not saved offline (unchanged)');
  });

  test(`QR attendance: ${what} shows one plain message`, async () => {
    const page = await markAttendance(answer);
    assert.equal(page.el('attError').textContent, 'Failed to mark attendance');
    assert.equal(page.store.get('kodspot_att_queue'), undefined, 'an answer came: not saved offline (unchanged)');
  });

  test(`review link: ${what} when it opens shows one plain message`, async () => {
    const page = openReview({ load: answer });
    await tick();
    assert.match(page.el('root').innerHTML, /This review link is invalid or has expired\./);
  });

  test(`review link: ${what} on Confirm shows one plain message`, async () => {
    const page = await confirmReview(answer);
    // Owner review 29 Dec 2026 (requirement changed): shown on the page, not in a browser pop-up.
    assert.equal(page.el('rvSubmitError').textContent, 'Something went wrong. Please try again.');
    assert.deepEqual(page.alerts, []);
    assert.equal(page.el('btnConfirm').disabled, false, 'the guest can press again');
  });
}

test('the app\'s own error text is still shown (unchanged)', async () => {
  const refused = () => json(400, { error: 'Maximum 5 images allowed.' });
  assert.equal((await sendComplaint(refused)).el('formError').textContent, 'Maximum 5 images allowed.');
  assert.equal((await sendNursingReport(refused)).el('nursingFormError').textContent, 'Maximum 5 images allowed.');
  assert.equal((await markAttendance(() => json(404, { error: 'Worker not found' }))).el('attError').textContent, 'Worker not found');
});

test('a complaint the app takes is still saved for its status page (unchanged)', async () => {
  const page = await sendComplaint(() => json(200, { success: true, ticket: { id: 'abcdef12-0000-4000-8000-000000000001', title: 'Room Not Clean — Ward 1', location: 'Ward 1', createdAt: new Date().toISOString() } }));
  assert.equal(page.el('formError').textContent, undefined, 'no error shown');
  assert.equal(JSON.parse(page.store.get('kodspot_tickets'))[0].id, 'abcdef12-0000-4000-8000-000000000001');
});

test('review link: the app\'s own answers are still shown (unchanged)', async () => {
  const open = openReview({ load: pendingReview });
  await tick();
  assert.match(open.el('root').innerHTML, /Was this resolved to your satisfaction\?/);

  const unknown = openReview({ load: () => json(404, { error: 'Invalid review link' }) });
  await tick();
  assert.match(unknown.el('root').innerHTML, /Invalid review link/);

  const twice = await confirmReview(() => json(400, { error: 'This resolution has already been reviewed.' }));
  assert.equal(twice.el('rvSubmitError').textContent, 'This resolution has already been reviewed.');
  assert.deepEqual(twice.alerts, []);

  const thanked = await confirmReview(() => json(200, { success: true, message: 'Thank you for confirming the resolution!' }));
  assert.deepEqual(thanked.alerts, []);
  assert.match(thanked.el('root').innerHTML, /Thank you for confirming the resolution!/);
});
