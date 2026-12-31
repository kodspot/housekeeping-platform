'use strict';

// Owner review 29 Dec 2026, issue 6 (BUGS.md Q8): the dashboard's "Export PDF" downloaded the last
// 30 days at once. It now asks for the period first: today, yesterday, 7 days, 30 days or own
// dates (India dates), and sends them to GET /api/reports/full.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./page-script');

const india = (back = 0) => new Date(Date.now() + 5.5 * 3600000 - back * 86400000).toISOString().slice(0, 10);

function dashboard() {
  const { page, el, calls } = loadPage('admin-dashboard.html');
  const toasts = [];
  page.App.toast = (msg, type) => { toasts.push([msg, type]); };
  const asked = () => calls.filter((u) => u.startsWith('/reports/full'));
  return { page, el, asked, toasts };
}

test('the button asks for the period; nothing is downloaded before a choice is confirmed', async () => {
  const { page, asked } = dashboard();
  page.openExportPeriod();
  assert.deepEqual(asked(), []);
});

for (const [choice, from, to] of [['today', india(), india()], ['yesterday', india(1), india(1)], ['7', india(6), india()], ['30', india(29), india()]]) {
  test(`"${choice}" asks for ${choice === '7' || choice === '30' ? 'the last ' + choice + ' days ending today' : choice}`, async () => {
    const { page, el, asked } = dashboard();
    page.openExportPeriod();
    page.pickExportPeriod(choice);
    assert.ok(el('expPeriodText').textContent.length > 0, 'the chosen period is shown in words');
    await page.exportFullReport();
    assert.deepEqual(asked(), [`/reports/full?from=${from}&to=${to}`]);
  });
}

test('own dates are sent as chosen', async () => {
  const { page, el, asked } = dashboard();
  page.openExportPeriod();
  page.pickExportPeriod('custom');
  el('expFrom').value = india(40);
  el('expTo').value = india(10);
  await page.exportFullReport();
  assert.deepEqual(asked(), [`/reports/full?from=${india(40)}&to=${india(10)}`]);
});

test('own dates the server would refuse are stopped on the page with the reason', async () => {
  for (const [from, to, why] of [[india(400), india(), /366 days/], [india(1), india(3), /before/], ['', india(), /both dates/i], [india(2), india(-3), /future|today/i]]) {
    const { page, el, asked, toasts } = dashboard();
    page.openExportPeriod();
    page.pickExportPeriod('custom');
    el('expFrom').value = from;
    el('expTo').value = to;
    await page.exportFullReport();
    assert.deepEqual(asked(), [], `${from}..${to}`);
    assert.match(toasts[0][0], why);
  }
});
