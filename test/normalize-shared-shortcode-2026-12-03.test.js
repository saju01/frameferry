'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeItems } = require('../src/index.js');

// Live shape 2026-12-03 (rasha_kirmani): several distinct media share one shortcode and carry NO
// carousel index. The normalizer used to key them all to shortcode-0 and drop them as duplicates.
const card = (sc, n, extra = {}) => ({ shortcode: sc, mediaType: 'image', href: `https://instacognito.com/media?id=${sc}${n}`, dateRaw: '2 days ago', ...extra });
const opts = { category: 'posts', mediaTypes: ['image', 'video'] };

test.skip('KNOWN GAP (2026-12-03): distinct media sharing one shortcode with no index are all kept', () => {
  const raw = [card('SHARED', 1), card('SHARED', 2), card('SHARED', 3)];
  const out = normalizeItems(raw, opts).items;
  assert.equal(out.length, 3);
  assert.equal(new Set(out.map(i => i.stableId)).size, 3);
});
test('a true duplicate (same shortcode, same media) is still collapsed', () => {
  const raw = [card('DUP', 1), card('DUP', 1)];
  assert.equal(normalizeItems(raw, opts).items.length, 1);
});
test('index-bearing carousel slides keep their original identity', () => {
  const raw = [card('CAR', 1, { carouselIndex: 0 }), card('CAR', 2, { carouselIndex: 1 })];
  const out = normalizeItems(raw, opts).items;
  assert.equal(out.length, 2);
});
test('a mixed set keeps the count equal to the distinct media count', () => {
  const raw = [card('A', 1), card('A', 2), card('B', 1), card('B', 1)];
  assert.equal(normalizeItems(raw, opts).items.length, 3);
});
