'use strict';

// Bug I8: on the AI Assistant page the "Clear" chat button stayed hidden after a reload,
// even with the saved conversation back on screen. The "show Clear when there is history"
// check ran as the page loaded, before the saved chat is read back (that waits for the
// /ai/status answer), so it always saw an empty history.
// Runs the page's own script (public/admin-ai.html) in a small fake browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin-ai.html'), 'utf8');
const PAGE_SCRIPT = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];

function fakeElement() {
  return {
    style: {}, dataset: {}, className: '', textContent: '', innerHTML: '', value: '', disabled: false,
    scrollTop: 0, scrollHeight: 0, children: [],
    addEventListener() {}, appendChild(child) { this.children.push(child); }, remove() {},
    querySelectorAll: () => [], scrollIntoView() {},
    classList: { add() {}, remove() {}, contains: () => false }
  };
}

async function openPage(savedChat) {
  const elements = new Map();
  const byId = (id) => { if (!elements.has(id)) elements.set(id, fakeElement()); return elements.get(id); };
  const store = new Map([['kodspot_ai_chat_demo', JSON.stringify(savedChat)]]);
  const answers = { '/ai/status': { enabled: true, provider: 'gemini', model: 'test-model' }, '/ai/suggestions': { suggestions: [] } };
  const App = {
    esc: (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    $: byId,
    initAdmin: () => true,
    initNotifications() {},
    getOrgSlug: () => 'demo',
    apiFetch: async (url) => ({ ok: true, json: async () => answers[url] })
  };
  const sandbox = {
    App, console, JSON, Date, Math,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    document: { querySelector: () => byId('.container'), createElement: () => fakeElement() }
  };
  vm.createContext(sandbox);
  vm.runInContext(PAGE_SCRIPT, sandbox, { filename: 'admin-ai.html' });
  await new Promise((resolve) => setImmediate(resolve)); // the page's start-up (status, saved chat) finishes
  return { clearButton: byId('clearChatBtn'), messages: byId('chatMessages') };
}

const WELCOME = { type: 'bot', text: 'Hey there!', ts: 1, source: null };

test('after a reload with a saved conversation, the Clear button is shown', async () => {
  const page = await openPage([WELCOME, { type: 'user', text: 'How is today?', ts: 2 }, { type: 'bot', text: 'All good', ts: 3, source: 'instant' }]);
  assert.equal(page.messages.children.length, 3, 'the saved conversation is back on screen');
  assert.equal(page.clearButton.style.display, 'block');
});

test('with only the welcome message saved, the Clear button stays hidden', async () => {
  const page = await openPage([WELCOME]);
  assert.equal(page.messages.children.length, 1);
  assert.notEqual(page.clearButton.style.display, 'block');
});
