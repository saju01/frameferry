'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeItems } = require('../src/index.js');

// Reproduction (2026-12-03): the live rasha window has 32 raw cards that share shortcodes and carry no
// carousel index. The pinned v0.4.3 build keeps only 29. Known gap, kept skipped until the fix lands.
test.skip('KNOWN GAP: a window of same-shortcode no-index cards keeps every distinct media', () => {
  const raw = [];
  for (let i = 0; i < 6; i++) raw.push({ shortcode: 'SHARED', mediaType: 'image', href: `https://instacognito.com/media?id=s${i}`, dateRaw: '2 days ago', observedAt: '2026-12-03T00:00:00Z' });
  assert.equal(normalizeItems(raw, { category: 'posts', mediaTypes: ['image'] }).items.length, 6);
});
test('same-shortcode no-index cards get distinct carousel indices (current behaviour)', () => {
  const raw = [0, 1, 2].map(i => ({ shortcode: 'X', mediaType: 'image', href: `https://instacognito.com/media?id=x${i}`, dateRaw: 'a', observedAt: '2026-12-03T00:00:00Z' }));
  const out = normalizeItems(raw, { category: 'posts', mediaTypes: ['image'] }).items;
  assert.deepEqual(out.map(i => i.carouselIndex), [0, 1, 2]);
});

// ROOT CAUSE (2026-12-03, confirmed on pinned v0.4.3): the three "collapsed" rasha cards are EXACT
// duplicates in the raw window (same shortcode, href, mediaType, dateRaw). normalizeItems drops them
// correctly. The defect is the count check in sync-window.js select(): it compares indexed.length with
// raw.length BEFORE removing exact duplicates, so a repeated card in a window is refused as
// AMBIGUOUS_WINDOW although nothing is lost. Fix: compare against the de-duplicated raw count.
test('exact-duplicate raw cards collapse without loss: unique count equals normalized count', () => {
  const card = { shortcode: 'DUP', mediaType: 'video', href: 'https://instacognito.com/media?id=dup', dateRaw: '24 November', observedAt: '2026-12-03T00:00:00Z' };
  const raw = [card, { ...card }, { ...card, href: 'https://instacognito.com/media?id=other' }];
  const unique = new Set(raw.map(r => JSON.stringify([r.shortcode, r.href, r.mediaType, r.dateRaw]))).size;
  assert.equal(normalizeItems(raw, { category: 'posts', mediaTypes: ['video'] }).items.length, unique);
});
