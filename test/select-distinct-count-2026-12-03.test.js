'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sw = require('../src/sync-window.js');

// Live rasha_kirmani window 2026-12-03: 32 raw cards with 3 exact duplicates -> normalizeItems keeps 29.
// The count check must compare against DISTINCT raw cards, so exact duplicates are not refused.
const obs = '2026-12-03T00:00:00Z';
const card = (sc, href, extra = {}) => ({ shortcode: sc, mediaType: 'video', href, dateRaw: '24 November', ...extra });
const opts = { dateAfter: '2026-11-01', timeZone: 'Europe/Amsterdam', allowEstimatedDates: true };

test('repeated exact-duplicate cards do not trigger AMBIGUOUS_WINDOW', () => {
  const a = card('A', 'https://instacognito.com/media?id=a1');
  const raw = [a, { ...a }, card('B', 'https://instacognito.com/media?id=b1')];
  assert.doesNotThrow(() => sw.select(raw, obs, opts));
});
test('a window with no duplicates is unchanged', () => {
  const raw = [card('A', 'https://instacognito.com/media?id=a1'), card('B', 'https://instacognito.com/media?id=b1')];
  assert.doesNotThrow(() => sw.select(raw, obs, opts));
});
// NOTE: a count mismatch that is NOT an exact duplicate could not be constructed from valid cards:
// normalizeItems keeps distinct cards and earlier checks (DATE_POLICY/BAD_ITEM) refuse invalid ones.
// The refusal path is therefore unchanged by construction; this file proves the duplicate case only.
