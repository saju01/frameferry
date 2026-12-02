'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeListingResponse } = require('../src/index.js');

// Live /api/posts root shape observed 2026-12-02: { p: [...], pc: string, x: boolean }.
const base = { iu: 'a', hu: 'b', lc: '1', cc: '2', pd: '2 hours ago', c: '', co: 'SHORT', id: '1' };
const body = o => JSON.stringify(o);

test('root boolean `x` is admitted and leaves the tuples unchanged', () => {
  const without = decodeListingResponse(body({ p: [base], pc: 'cur' }));
  const withX = decodeListingResponse(body({ p: [base], pc: 'cur', x: false }));
  assert.equal(withX.supported, true);
  assert.deepEqual(withX.tuples, without.tuples);
});
test('root `x: true` is admitted too', () => {
  assert.equal(decodeListingResponse(body({ p: [base], x: true })).supported, true);
});
test('root `x` must be a boolean (type control)', () => {
  const r = decodeListingResponse(body({ p: [base], x: 'false' }));
  assert.equal(r.supported, false);
  assert.equal(r.reason, 'unknown-listing-field');
  assert.equal(r.fields.bad, 'x');
});
test('an unrelated root key is still refused (negative control)', () => {
  const r = decodeListingResponse(body({ p: [base], zz: true }));
  assert.equal(r.supported, false);
  assert.equal(r.fields.bad, 'zz');
});
test('`x` does not relax item-level checks', () => {
  const { hu, ...noHu } = base;
  assert.equal(decodeListingResponse(body({ p: [noHu], x: true })).supported, false);
});
