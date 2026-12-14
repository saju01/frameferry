'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeListingResponse } = require('../src/index.js');

// Live /api/posts root item shape observed 2026-12-14: base fields plus optional `tu`, a list of tagged-user
// records { id, u, fn, pp, iv? } (1..15 per post). The live renderer reads `tu` only for the tagged-people popover.
const base = { iu: 'a', hu: 'b', lc: '1', cc: '2', pd: '2 hours ago', c: '', co: 'SHORT', id: '1' };
const rec = (extra = {}) => ({ id: '11', u: 'someone', fn: 'Some One', pp: 'p.jpg', ...extra });
const body = o => JSON.stringify(o);
const dec = items => decodeListingResponse(body({ p: items, pc: 'cur', x: false }));

test('root item `tu` (with and without iv) is admitted and leaves the tuples unchanged', () => {
  const without = dec([base]);
  const withTu = dec([{ ...base, tu: [rec(), rec({ iv: true }), rec({ iv: false })] }]);
  assert.equal(withTu.supported, true);
  assert.deepEqual(withTu.tuples, without.tuples);
  assert.equal(withTu.records, 1);
});
test('an empty `tu` list is admitted', () => {
  assert.equal(dec([{ ...base, tu: [] }]).supported, true);
});
test('`tu` is admitted together with the other optional fields (pu, vc) and a video item', () => {
  const photo = dec([{ ...base, pu: 'x', vc: '5', tu: [rec()] }]);
  assert.equal(photo.supported, true);
  const video = decodeListingResponse(body({ p: [{ iu: 'a', vu: 'v', hu: 'b', vhu: 'v', lc: '1', cc: '2', pd: '1 day ago', c: '', co: 'VID', id: '2', tu: [rec()] }] }));
  assert.equal(video.supported, true);
});
test('the maximum observed list (15 records) and the bound (64) are admitted; one more is refused', () => {
  assert.equal(dec([{ ...base, tu: Array.from({ length: 15 }, () => rec()) }]).supported, true);
  assert.equal(dec([{ ...base, tu: Array.from({ length: 64 }, () => rec()) }]).supported, true);
  const over = dec([{ ...base, tu: Array.from({ length: 65 }, () => rec()) }]);
  assert.equal(over.supported, false);
  assert.equal(over.reason, 'unknown-listing-field');
  assert.equal(over.fields.bad, 'tu');
});
test('`tu` must be an array (type control)', () => {
  for (const bad of ['x', 1, true, null, { id: '1' }]) {
    const r = dec([{ ...base, tu: bad }]);
    assert.equal(r.supported, false, JSON.stringify(bad));
    assert.equal(r.reason, 'unknown-listing-field');
    assert.equal(r.fields.bad, 'tu');
  }
});
test('every record must be a plain object (element type control)', () => {
  for (const bad of ['x', 1, null, [], [rec()]]) assert.equal(dec([{ ...base, tu: [bad] }]).supported, false);
});
test('records with an unknown key are still refused (negative control)', () => {
  const r = dec([{ ...base, tu: [rec({ zz: 'x' })] }]);
  assert.equal(r.supported, false);
  assert.equal(r.fields.bad, 'tu');
});
// `fn` (full name) is absent on some tagged users: observed live on 2026-12-14 (for example 16 of 17 records and
// 58 of 59 records in two different listings carried it). id/u/pp were present on every record.
test('a tagged user without `fn` is admitted (observed live); a mixed list is admitted too', () => {
  const noFn = rec(); delete noFn.fn;
  assert.equal(dec([{ ...base, tu: [noFn] }]).supported, true);
  assert.equal(dec([{ ...base, tu: [rec(), noFn, rec({ iv: true })] }]).supported, true);
  const noFnIv = { ...noFn, iv: false };
  assert.equal(dec([{ ...base, tu: [noFnIv] }]).supported, true);
});
test('records need id/u/pp as bounded strings; fn is optional but bounded; iv must be boolean when present', () => {
  for (const k of ['id', 'u', 'pp']) {
    const missing = rec(); delete missing[k];
    assert.equal(dec([{ ...base, tu: [missing] }]).supported, false, 'missing ' + k);
  }
  for (const k of ['id', 'u', 'fn', 'pp']) {
    assert.equal(dec([{ ...base, tu: [rec({ [k]: 7 })] }]).supported, false, 'number ' + k);
    assert.equal(dec([{ ...base, tu: [rec({ [k]: 'x'.repeat(8193) })] }]).supported, false, 'long ' + k);
  }
  assert.equal(dec([{ ...base, tu: [rec({ fn: null })] }]).supported, false);
  assert.equal(dec([{ ...base, tu: [rec({ iv: 'true' })] }]).supported, false);
  assert.equal(dec([{ ...base, tu: [rec({ iv: 1 })] }]).supported, false);
});
test('`tu` on a carousel child is still refused (never observed there)', () => {
  const child = { iu: 'c', hu: 'd', lc: '1', cc: '2', pd: '2 hours ago', c: '', tu: [rec()] };
  const r = dec([{ ...base, om: [child] }]);
  assert.equal(r.supported, false);
  assert.equal(r.reason, 'unknown-listing-field');
  assert.equal(r.fields.where, 'child');
  assert.equal(r.fields.bad, 'tu');
  const ok = dec([{ ...base, tu: [rec()], om: [{ iu: 'c', hu: 'd', lc: '1', cc: '2', pd: '2 hours ago', c: '' }] }]);
  assert.equal(ok.supported, true);
});
test('`tu` does not relax other checks (an unrelated item key is still refused)', () => {
  const r = dec([{ ...base, tu: [rec()], zz: 'x' }]);
  assert.equal(r.supported, false);
  assert.equal(r.fields.bad, 'zz');
});
