'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeListingResponse } = require('../src/index.js');

// Live /api/posts shape observed 2026-12-01 across 11 handles: items carry an extra string `pu`
// (optional preview image, used only as an <img> thumbnail by the page's renderer app.62.js).
const base = { iu: 'a', hu: 'b', lc: '1', cc: '2', pd: '2 hours ago', c: '', co: 'SHORT' };
const body = o => JSON.stringify(o);

test('root item with optional string `pu` is supported and yields the same tuple', () => {
  const without = decodeListingResponse(body({ p: [{ ...base, id: '1' }] }));
  const withPu = decodeListingResponse(body({ p: [{ ...base, id: '1', pu: 'https://x/preview' }] }));
  assert.equal(withPu.supported, true);
  assert.deepEqual(withPu.tuples, without.tuples);
});
test('carousel child with optional string `pu` is supported', () => {
  const r = decodeListingResponse(body({ p: [{ ...base, id: '1', om: [{ ...base, hu: 'c', pu: 'p' }] }] }));
  assert.equal(r.supported, true);
  assert.equal(r.tuples.length, 2);
});
test('`pu` must be a string (type control)', () => {
  const r = decodeListingResponse(body({ p: [{ ...base, id: '1', pu: 5 }] }));
  assert.equal(r.supported, false);
  assert.equal(r.reason, 'unknown-listing-field');
  assert.deepEqual(r.fields, { where: 'item', keys: r.fields.keys, bad: 'pu' });
});
test('`pu` must be bounded in length', () => {
  const r = decodeListingResponse(body({ p: [{ ...base, id: '1', pu: 'x'.repeat(9000) }] }));
  assert.equal(r.supported, false);
  assert.equal(r.reason, 'listing-exceeds-decoder-bound');
});
test('`pu` does not relax other unknown-field refusals (negative control)', () => {
  const r = decodeListingResponse(body({ p: [{ ...base, id: '1', pu: 'p', zz: 'unknown' }] }));
  assert.equal(r.supported, false);
  assert.equal(r.reason, 'unknown-listing-field');
  assert.equal(r.fields.bad, 'zz');
});
test('`pu` does not replace identity: a missing locator is still refused', () => {
  const { hu, ...noHu } = base;
  const r = decodeListingResponse(body({ p: [{ ...noHu, id: '1', pu: 'p' }] }));
  assert.equal(r.supported, false);
});
