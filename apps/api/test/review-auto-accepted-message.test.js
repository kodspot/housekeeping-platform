'use strict';

// Bug T11: the patient's review page said "You've already submitted your review" when the fix
// had been accepted automatically (the 30-minute review time ran out and staff's ticket list
// closed it). The server answers an accepted fix the same way either way (already_reviewed,
// CONFIRMED), so the page must not say the patient sent a review. A rejection is always the
// patient's own, so its wording stays.
// Runs the page's own script (test/page-script.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage, settle } = require('./page-script');

const TOKEN = 'a'.repeat(64);
const fiveMinutesAgo = () => new Date(Date.now() - 5 * 60000).toISOString();

async function reviewPage(answer) {
  const { el } = loadPage('review.html', {
    pathname: '/review/' + TOKEN,
    respond: (url) => (url === '/api/public/review/' + TOKEN ? answer : {})
  });
  await settle();
  return el('root').innerHTML;
}

test('an accepted fix does not say the patient sent a review', async () => {
  const html = await reviewPage({ status: 'already_reviewed', reviewStatus: 'CONFIRMED', reviewedAt: fiveMinutesAgo() });
  assert.doesNotMatch(html, /already submitted|Thank you for your feedback/);
  assert.match(html, /has been accepted \(5 min ago\)/);
});

test('a rejected fix still says the patient\'s review was received, as before', async () => {
  const html = await reviewPage({ status: 'already_reviewed', reviewStatus: 'REJECTED', reviewedAt: fiveMinutesAgo() });
  assert.match(html, /You've already submitted your review \(5 min ago\)/);
  assert.match(html, /❌ Rejected/);
  assert.match(html, /Thank you for your feedback!/);
});
