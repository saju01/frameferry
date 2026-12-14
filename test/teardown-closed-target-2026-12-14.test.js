'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { setup, F } = require('./fixtures/browser-lifecycle.cjs');
const W = require('../src/sync-window.js');

// Observed 2026-12-14 in a visible (headed) Chrome: syncWindow closes its own page in `finally` and only then
// stops the refusal watcher. A watcher sample that is IN FLIGHT when the page closes fails with Playwright's
// "Target page, context or browser has been closed". That was recorded as a global BROWSER_TRANSPORT stop, which
// turned a handle that had fully succeeded (or a handle-local UNSUPPORTED_LISTING_FORMAT) into a failed run.
// These tests model that: a headed Chrome takes a while to close, the watcher keeps polling (every 50 ms) during it,
// and a sample started during the close dies exactly as Playwright reports it when the owned page goes away.
const CLOSED = 'page.evaluate: Target page, context or browser has been closed';
const pause = ms => new Promise(r => setTimeout(r, ms));

async function run(t, { failWhen, errorText = CLOSED }) {
  const x = await setup(t), nc = x.browser.newContext.bind(x.browser), observe = F.observeWindowSnapshot;
  let closing = false, killed = 0, inFlight = 0;
  F.observeWindowSnapshot = async (p, args) => {
    if (!args.refusalOnly) return observe(p, args);
    if (failWhen(() => closing)) { killed++; await pause(30); throw new Error(errorText); }
    inFlight++;
    try { return await observe(p, args); } finally { inFlight--; }
  };
  x.browser.newContext = async o => {
    const c = await nc(o), np = c.newPage.bind(c);
    c.newPage = async () => { const p = await np(), close = p.close.bind(p); p.close = async () => { closing = true; await pause(300); return close(); }; return p; };
    return c;
  };
  let result;
  try { result = await W.syncWindow(x.config, x.deps); } finally { F.observeWindowSnapshot = observe; }
  const stored = JSON.parse(await fs.readFile(x.config.resultFile));
  return { result, stored, killed };
}

test('a sample killed by our OWN page close does not stop a handle that already succeeded', async t => {
  const { result, killed } = await run(t, { failWhen: closing => closing() });
  assert.ok(killed >= 0);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.handles.example.status, 'COMPLETE');
  assert.equal(result.stoppedGlobally === true, false);
});

test('the same error while the page is NOT being closed by us is still a global BROWSER_TRANSPORT stop (negative control)', async t => {
  let n = 0;
  const { result, killed } = await run(t, { failWhen: closing => !closing() && ++n === 2 });
  assert.equal(killed, 1);
  assert.notEqual(result.status, 'COMPLETE');
  assert.equal(result.error.code, 'BROWSER_TRANSPORT');
});

test('a different failure of the in-flight sample at close is still a stop (negative control)', async t => {
  const { result } = await run(t, { failWhen: closing => closing(), errorText: 'observation failed for another reason' });
  assert.notEqual(result.status, 'COMPLETE');
  assert.equal(result.error.code, 'BROWSER_TRANSPORT');
});
