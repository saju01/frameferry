const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { ZipWriter, ZIP32_MAX } = require('./zip.js');
const discovery = require('./discovery.js');

const VERSION = '0.4.4';
const PROVIDER_ORIGIN = 'https://instacognito.com';
const PROVIDER_PHOTO_URL = PROVIDER_ORIGIN + '/en/photo';
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_TIME_MS = 600000;
const DEFAULT_DELAY_MS = 0;
const DEFAULT_NETWORK_TIMEOUT_MS = 60000;
const VALID_CATEGORIES = ['posts', 'reels', 'stories', 'highlights'];
const VALID_MEDIA_TYPES = ['image', 'video'];
const DEFAULT_CATEGORIES = ['posts'];
const DEFAULT_MEDIA_TYPES = ['image', 'video'];
const ZIP32_HARD_MAX_BYTES = Math.min(ZIP32_MAX - 4096, 2 * 1024 * 1024 * 1024);
const ZIP32_HARD_MAX_ENTRIES = 5000;
const ZIP32_HARD_MAX_FILES = 3000;
const DEFAULT_CHECKPOINT_EVERY_ITEMS = 25;
// Discovery and acquisition are different deadlines. Sharing one budget is how a slow scan turned
// every item into "time budget reached": the scan spent the whole allowance and acquisition, the
// part that actually makes progress, got none. Capping discovery guarantees acquisition a share.
const DISCOVERY_BUDGET_RATIO = 0.5;
const MAX_AUDIT_ENTRIES = 20;
const LOCK_TAKEOVER_MAX_ATTEMPTS = 3;
// A claim whose owner cannot be identified at all is only recoverable once it is clearly not live.
const LOCK_CLAIM_MAX_AGE_MS = 15 * 60 * 1000;
// An entry carrying one of these is work that was never attempted, not a download that failed.
// Conflating the two is what reported 1514 "failures" for 1085 genuinely outstanding ids.
const PENDING_MARKERS = new Set(['pending fresh scan retry', 'awaiting rediscovery', 'acquisition budget reached', 'discovery budget reached', 'awaiting acquisition', 'provider deferred acquisition', 'carousel slide mapping unproven', 'time budget reached']);

class ArchiveError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
    this.details = details;
  }
}
class DeferredError extends ArchiveError {
  constructor(retryAt, message = 'provider requested retry later') {
    super('DEFERRED', message, { retryAt });
    this.retryAt = retryAt;
  }
}

function validateHandle(handle) {
  handle = String(handle || '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(handle) || handle.includes('..') || handle.startsWith('.')) {
    throw new ArchiveError('BAD_HANDLE', 'handle must use letters, digits, dot, or underscore');
  }
  return handle;
}
function redactSignedUrls(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  // Any media URL, whatever the query order. Keying on "?id=" meant a signature-first URL matched
  // nothing at all and was persisted verbatim.
  return text.replace(/https:\/\/instacognito\.com\/media(?:\?[^\s"'\\]*)?/gi, '[REDACTED instacognito media URL]');
}
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function jsonText(data) { return JSON.stringify(data, null, 2) + '\n'; }
function unique(list) { return [...new Set(list)]; }
function asPositiveIntOrDefault(value, fallback, label) {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new ArchiveError('BAD_ARGS', label + ' must be a positive number');
  return Math.floor(n);
}
function normalizeMediaType(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'image' || v === 'photo' || v === 'jpg' || v === 'png' || v === 'webp') return 'image';
  if (v === 'video' || v === 'reel' || v === 'mp4') return 'video';
  return 'unknown';
}
function sanitizeSignatureDiagnostics(d) {
  if (!d || typeof d !== 'object') return null;
  const num = v => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    headHex: typeof d.headHex === 'string' && /^[0-9a-f]{0,32}$/.test(d.headHex) ? d.headHex : null,
    streamedBytes: num(d.streamedBytes),
    contentTypeToken: typeof d.contentTypeToken === 'string' && d.contentTypeToken.length <= 64 ? d.contentTypeToken : null,
    httpStatus: num(d.httpStatus),
    declaredLength: num(d.declaredLength),
  };
}
function sanitizeContentTypeToken(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const token = raw.split(';')[0].trim().toLowerCase();
  if (token.length > 64 || !/^[a-z0-9][a-z0-9!#$&\-^_.+]*\/[a-z0-9][a-z0-9!#$&\-^_.+]*$/.test(token)) return null;
  return token;
}
function optionListText(list) { return list.join(', '); }
function parseChoiceList(raw, valid, label, defaults) {
  if (raw == null || raw === '') return [...defaults];
  const parts = String(raw).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) throw new ArchiveError('BAD_ARGS', label + ' requires at least one value');
  let expanded = parts;
  if (parts.includes('all')) {
    if (valid.includes('all')) expanded = [...valid].filter(v => v !== 'all');
    else expanded = [...valid];
  }
  const out = unique(expanded);
  for (const item of out) if (!valid.includes(item) && item !== 'all') throw new ArchiveError('BAD_ARGS', label + ' must be one of: ' + optionListText(valid));
  return out.filter(item => item !== 'all');
}
function parseCategories(raw) { return parseChoiceList(raw, VALID_CATEGORIES, '--categories', DEFAULT_CATEGORIES); }
function parseMediaTypes(raw) { return parseChoiceList(raw, VALID_MEDIA_TYPES, '--media-types', DEFAULT_MEDIA_TYPES); }

async function ensureNoSymlinkAncestors(target, { allowMissingLeaf = true } = {}) {
  const resolved = path.resolve(target);
  const parts = resolved.split(path.sep).filter(Boolean);
  let probe = path.isAbsolute(resolved) ? path.sep : '';
  let missing = false;
  for (let i = 0; i < parts.length; i++) {
    probe = path.join(probe, parts[i]);
    if (missing) continue;
    try {
      const st = await fsp.lstat(probe);
      if (st.isSymbolicLink()) throw new ArchiveError('BAD_OUTPUT', 'path contains symlink: ' + probe);
    } catch (err) {
      if (err.code === 'ENOENT' && allowMissingLeaf) {
        missing = true;
        continue;
      }
      if (err.code === 'ENOENT') throw new ArchiveError('BAD_OUTPUT', 'path ancestor missing: ' + probe);
      throw err;
    }
  }
  return resolved;
}
async function safeOutputRoot(output) {
  if (!output) throw new ArchiveError('BAD_OUTPUT', '--output is required');
  const resolved = path.resolve(output);
  const parts = resolved.split(path.sep).filter(Boolean);
  let probe = path.isAbsolute(resolved) ? path.sep : '';
  for (const part of parts) {
    probe = path.join(probe, part);
    try {
      const st = await fsp.lstat(probe);
      if (st.isSymbolicLink()) throw new ArchiveError('BAD_OUTPUT', 'output path contains symlink: ' + probe);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      break;
    }
  }
  await fsp.mkdir(resolved, { recursive: true, mode: 0o700 });
  const st = await fsp.lstat(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ArchiveError('BAD_OUTPUT', 'output must be a real directory');
  return await fsp.realpath(resolved);
}
async function ensureSafeDir(dir, root) {
  const resolved = path.resolve(dir);
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) throw new ArchiveError('BAD_OUTPUT', 'internal path escapes output root');
  const rel = path.relative(base, resolved);
  let probe = base;
  if (rel && rel !== '.') {
    for (const part of rel.split(path.sep)) {
      probe = path.join(probe, part);
      try {
        const st = await fsp.lstat(probe);
        if (st.isSymbolicLink()) throw new ArchiveError('BAD_OUTPUT', 'internal directory path contains symlink: ' + probe);
        if (!st.isDirectory()) throw new ArchiveError('BAD_OUTPUT', 'internal path is not a directory: ' + probe);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        break;
      }
    }
  }
  await fsp.mkdir(resolved, { recursive: true, mode: 0o700 });
  const st = await fsp.lstat(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ArchiveError('BAD_OUTPUT', 'internal directory must be a real directory');
  return resolved;
}
async function ensureSafeFileInsideRoot(root, relativePath) {
  const abs = path.resolve(root, relativePath);
  const base = path.resolve(root);
  if (!abs.startsWith(base + path.sep)) throw new ArchiveError('BAD_OUTPUT', 'file escapes output root');
  await ensureNoSymlinkAncestors(abs, { allowMissingLeaf: false });
  const st = await fsp.lstat(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new ArchiveError('BAD_OUTPUT', 'zip source must be a real file: ' + abs);
  return abs;
}
async function atomicWriteJson(file, data, mode = 0o600) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  await fsp.writeFile(tmp, redactSignedUrls(jsonText(data)), { mode });
  await fsp.chmod(tmp, mode);
  await fsp.rename(tmp, file);
  await fsp.chmod(file, mode);
}
async function readJson(file, fallback = null) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}
// A takeover claim is abandoned when it names a dead process on this host, or when it carries no
// usable owner at all and is old enough that no live taker could still be behind it. A claim naming
// a live pid, or one from another host, is never abandoned: it is contention, and it fails closed.
function claimIsAbandoned(claim, stat) {
  const ageMs = stat ? Date.now() - stat.mtimeMs : 0;
  if (!claim || !Number.isInteger(claim.pid)) return !!stat && ageMs > LOCK_CLAIM_MAX_AGE_MS;
  if (claim.host && claim.host !== os.hostname()) return false;
  if (!claim.host) return ageMs > LOCK_CLAIM_MAX_AGE_MS;
  return !isPidAlive(claim.pid);
}
function isPidAlive(pid) { try { process.kill(pid, 0); return true; } catch (err) { if (err && err.code === 'EPERM') return true; return false; } }
function profilePaths(root, handle) {
  validateHandle(handle);
  return {
    root,
    stateDir: path.join(root, '.frameferry', handle),
    mediaDir: path.join(root, 'media', handle),
    receiptDir: path.join(root, 'receipts', handle),
    lock: path.join(root, '.frameferry', handle, 'lock.json'),
    manifest: path.join(root, '.frameferry', handle, 'manifest.json'),
    owner: path.join(root, '.frameferry', handle, 'current-owner.json'),
    status: path.join(root, '.frameferry', handle, 'status.json')
  };
}
async function withLock(paths, runId, fn, attempt = 0) {
  await ensureSafeDir(paths.stateDir, paths.root);
  // The token makes the lock attributable to this exact acquisition, so a takeover that happens
  // while we hold it cannot be mistaken for our own lock on release.
  const token = crypto.randomUUID();
  try {
    const fd = await fsp.open(paths.lock, 'wx', 0o600);
    await fd.writeFile(JSON.stringify({ runId, token, pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }) + '\n');
    await fd.close();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (attempt >= LOCK_TAKEOVER_MAX_ATTEMPTS) throw new ArchiveError('LOCKED', 'profile lock could not be acquired within bounded stale-takeover attempts');
    const lock = await readJson(paths.lock, {});
    if (!lock.host || lock.host !== os.hostname()) throw new ArchiveError('LOCKED_FOREIGN', 'profile lock belongs to another or unknown host; failing closed', { lock });
    // A lock that names no pid cannot be proved stale. Assuming it is would hand a second writer
    // the profile on nothing more than a partial write.
    if (!Number.isInteger(lock.pid)) throw new ArchiveError('LOCKED', 'profile lock does not name a pid; failing closed rather than assuming it is stale', { lock });
    if (isPidAlive(lock.pid)) throw new ArchiveError('LOCKED', 'profile is locked by alive pid ' + lock.pid, { lock });
    // Renaming by path is not a claim: a caller that read this stale lock but acted late could move
    // the winner's fresh lock aside and become a second writer. The claim is therefore taken on the
    // exact inode observed. Only one caller can create that claim file, and the inode is re-checked
    // before anything is moved, so a lock that has already been replaced is left alone.
    const staleStat = await fsp.stat(paths.lock).catch(() => null);
    if (!staleStat) return withLock(paths, runId, fn, attempt + 1);
    const claimPath = paths.lock + '.claim-' + staleStat.ino;
    let claimFd;
    try { claimFd = await fsp.open(claimPath, 'wx', 0o600); }
    catch (claimErr) {
      if (claimErr.code !== 'EEXIST') throw claimErr;
      // An empty, anonymous claim was permanent: a taker killed between creating it and releasing
      // it blocked the handle for good. The claim now says who holds it, so an abandoned one can be
      // told apart from a live one and recovered -- while a live or unjudgeable claim still fails
      // closed, because recovering one of those is exactly how a second writer gets in.
      const claim = await readJson(claimPath, null).catch(() => null);
      const abandoned = claimIsAbandoned(claim, await fsp.stat(claimPath).catch(() => null));
      if (!abandoned) throw new ArchiveError('LOCKED', 'another run is already taking over this stale lock; failing closed', { lock, claim: claim ? { runId: claim.runId ?? null, pid: claim.pid ?? null, host: claim.host ?? null } : null });
      // Removing it does not itself grant the takeover: whoever wins the exclusive create below is
      // the single holder, and every loser sees a live claim and stops.
      await fsp.unlink(claimPath).catch(() => {});
      return withLock(paths, runId, fn, attempt + 1);
    }
    await claimFd.writeFile(JSON.stringify({ runId, token, pid: process.pid, host: os.hostname(), lockInode: staleStat.ino, createdAt: new Date().toISOString() }) + '\n').catch(() => {});
    try {
      const recheck = await fsp.stat(paths.lock).catch(() => null);
      if (recheck && recheck.ino === staleStat.ino) {
        await fsp.rename(paths.lock, paths.lock + '.stale-' + staleStat.ino + '-' + Date.now()).catch(renameErr => { if (renameErr.code !== 'ENOENT') throw renameErr; });
      }
    } finally {
      await claimFd.close().catch(() => {});
      await fsp.unlink(claimPath).catch(() => {});
    }
    return withLock(paths, runId, fn, attempt + 1);
  }
  // Between creating the lock and using it, confirm the file on disk is still the one we wrote.
  const held = await readJson(paths.lock, null);
  const heldStat = await fsp.stat(paths.lock).catch(() => null);
  if (!held || held.token !== token) throw new ArchiveError('LOCKED', 'profile lock was taken over during acquisition; failing closed', { lock: held });
  try { return await fn(); }
  finally {
    // Release only what is still, byte for byte and inode for inode, the lock this run created.
    const currentStat = await fsp.stat(paths.lock).catch(() => null);
    const current = await readJson(paths.lock, null).catch(() => null);
    if (current && currentStat && heldStat && currentStat.ino === heldStat.ino && current.token === token) await fsp.unlink(paths.lock).catch(() => {});
  }
}

function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  const sec = Number(value);
  if (Number.isFinite(sec)) return new Date(now + Math.max(0, sec) * 1000).toISOString();
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function parseDateText(value) {
  if (!value) return null;
  const clean = String(value).split('\n').map(s => s.trim()).filter(Boolean).at(-1) || String(value).trim();
  if (!/\b(?:19|20)\d{2}\b/.test(clean)) return clean;
  const t = Date.parse(clean);
  return Number.isFinite(t) ? new Date(t).toISOString() : clean;
}
function parseReportedTotal(text) {
  if (!text) return null;
  const s = String(text);
  const patterns = [
    /(\d+(?:[,. ]\d{3})*)\s*(?:posts?|post)\b/gi,
    /(?:posts?|post)\D{0,20}(\d+(?:[,. ]\d{3})*)/gi
  ];
  const candidates = [];
  for (const [score, re] of patterns.entries()) {
    for (const m of s.matchAll(re)) {
      const before = s.slice(Math.max(0, (m.index || 0) - 16), m.index || 0).toLowerCase();
      const after = s.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 16).toLowerCase();
      if (/following\s*$/.test(before) || /^\s*follow(?:ing|ers?)/.test(after)) continue;
      candidates.push({ value: m[1], score, index: m.index || 0 });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.score - b.score || a.index - b.index);
  return Number(String(candidates[0].value).replace(/[^0-9]/g, ''));
}
function legacyStableMediaId(item) {
  const shortcode = String(item.shortcode || '').trim();
  const index = Number.isInteger(item.carouselIndex) ? item.carouselIndex : 0;
  if (!shortcode) throw new ArchiveError('BAD_ITEM', 'media item missing shortcode');
  return (shortcode + '-' + index).replace(/[^A-Za-z0-9._-]/g, '_');
}
function stableMediaId(item, contentSha = null) {
  const shortcode = String(item.shortcode || '').trim();
  const index = Number.isInteger(item.carouselIndex) ? item.carouselIndex : 0;
  const category = VALID_CATEGORIES.includes(item.category) ? item.category : 'posts';
  const fingerprint = item.providerMediaFingerprint || providerMediaFingerprint(item.href);
  if (shortcode && fingerprint) return category + '__' + sha256(JSON.stringify([category, shortcode, fingerprint]));
  if (shortcode) {
    const base = (shortcode + '-' + index).replace(/[^A-Za-z0-9._-]/g, '_');
    return category === 'posts' ? base : (category + '__' + base);
  }
  if (!contentSha) throw new ArchiveError('BAD_ITEM', 'content-hash identity required when shortcode is unavailable');
  return (category + '__sha256-' + contentSha).replace(/[^A-Za-z0-9._-]/g, '_');
}
function fallbackFailureKey(item, index) {
  const category = VALID_CATEGORIES.includes(item?.category) ? item.category : 'posts';
  const shortcode = String(item?.shortcode || '').trim();
  return shortcode ? category + '__' + shortcode + '-' + (Number.isInteger(item.carouselIndex) ? item.carouselIndex : 0) : category + '__pending-' + index;
}
function normalizeItems(rawItems, opts = {}) {
  const options = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const category = VALID_CATEGORIES.includes(options.category) ? options.category : 'posts';
  const mediaTypes = options.mediaTypes || DEFAULT_MEDIA_TYPES;
  const allowedKnown = new Set(mediaTypes.map(normalizeMediaType));
  const seenRaw = new Set();
  const latest = new Map();
  for (const raw of rawItems || []) latest.set(rawCardIdentity(raw), raw);
  const seenStable = new Set();
  const seenPosts = new Set();
  const nextIndex = new Map();
  const items = [];
  for (const raw of latest.values()) {
    const mediaType = normalizeMediaType(raw.mediaType ?? raw.type);
    if (mediaType !== 'unknown' && allowedKnown.size && !allowedKnown.has(mediaType)) continue;
    const shortcode = String(raw.shortcode || raw.dataId || '').trim();
    const href = raw.href || null;
    const rawKey = [category, shortcode || '-', href || '-', mediaType, raw.dateRaw || raw.dateText || '-', raw.captionTruncated || raw.caption || '-', raw.highlightGroup || options.highlightGroup || '-'].join('|');
    if (seenRaw.has(rawKey)) continue;
    seenRaw.add(rawKey);
    let carouselIndex;
    if (Number.isInteger(raw.carouselIndex)) carouselIndex = raw.carouselIndex;
    else {
      const key = shortcode ? shortcode : '__missing-shortcode__';
      carouselIndex = nextIndex.get(key) || 0;
      nextIndex.set(key, carouselIndex + 1);
    }
    const dateRaw = raw.dateRaw ?? raw.dateText ?? null;
    const item = {
      category,
      shortcode: shortcode || null,
      carouselIndex,
      mediaType,
      href,
      dateRaw: dateRaw ? String(dateRaw).trim() : null,
      dateParsed: raw.dateParsed || parseDateText(dateRaw),
      captionTruncated: raw.captionTruncated ?? raw.caption ?? null,
      likes: raw.likes != null ? String(raw.likes) : null,
      comments: raw.comments != null ? String(raw.comments) : null,
      permalink: raw.permalink ?? null,
      highlightGroup: raw.highlightGroup ?? options.highlightGroup ?? null,
      rawPostId: shortcode || null,
      rawSlideCount: Number.isInteger(raw.slideCount) ? raw.slideCount : undefined,
      providerMediaFingerprint: providerMediaFingerprint(href),
      locatorObservedAt: raw.locatorObservedAt || raw.observedAt || new Date().toISOString(),
      metadataProvenance: raw.metadataProvenance || { observedAt: raw.observedAt || new Date().toISOString(), category, source: 'supported-ui', dateRaw, captionTruncated: raw.captionTruncated ?? raw.caption ?? null },
      identityBasis: shortcode ? 'provider-media-fingerprint-v1' : 'content-sha256'
    };
    item.identityDisposition = item.providerMediaFingerprint ? 'bound' : 'missing-provider-fingerprint';
    item.stableId = shortcode && item.providerMediaFingerprint ? stableMediaId(item) : null;
    if (item.stableId && seenStable.has(item.stableId)) continue;
    if (item.stableId) seenStable.add(item.stableId);
    if (shortcode) seenPosts.add(shortcode);
    item.providerMediaFingerprint = providerMediaFingerprint(href);
    items.push(item);
  }
  // How many slides this post actually showed in this observation. A single-slide post has an
  // unambiguous index; a carousel does not, and needs its mapping proved before it can be reused.
  if (options.dedupeSlotPositions) {
    const bySlot = new Map();
    for (const item of items) {
      const sk = item.shortcode ? item.shortcode + '|' + item.carouselIndex : Symbol();
      bySlot.set(sk, item);
    }
    items.length = 0;
    items.push(...bySlot.values());
  }
  const slideCounts = new Map();
  for (const item of items) if (item.shortcode) slideCounts.set(item.shortcode, Math.max(slideCounts.get(item.shortcode) || 0, Number.isInteger(item.carouselIndex) ? item.carouselIndex + 1 : 1));
  for (const item of items) item.slideCount = Number.isInteger(item.rawSlideCount) ? item.rawSlideCount : (item.shortcode ? slideCounts.get(item.shortcode) : 1);
  for (const item of items) delete item.rawSlideCount;
  return { items, uniquePostCount: seenPosts.size };
}
function validateProviderMediaUrl(raw) {
  let u;
  try { u = new URL(raw, PROVIDER_ORIGIN); } catch { throw new ArchiveError('BAD_URL', 'invalid media URL'); }
  if (!providerMediaIdentity(u.href)) throw new ArchiveError('BAD_URL', 'media URL must be https://instacognito.com/media?id=...');
  return u;
}
function parseIPv4Mapped(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.startsWith('::ffff:')) return h.slice(7);
  const m = h.match(/^0:0:0:0:0:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) { const a = parseInt(m[1], 16), b = parseInt(m[2], 16); return [a >> 8, a & 255, b >> 8, b & 255].join('.'); }
  return null;
}
function isPrivateIp(ip) {
  const mapped = parseIPv4Mapped(ip);
  if (mapped) return isPrivateIp(mapped);
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] === 0;
  }
  if (net.isIPv6(ip)) {
    const h = ip.toLowerCase();
    return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:');
  }
  return false;
}
function isPrivateHostLiteral(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || isPrivateIp(h);
}
async function validateRedirectTarget(raw, lookup = dns.lookup) {
  const u = new URL(raw);
  if (u.protocol !== 'https:') throw new ArchiveError('BAD_REDIRECT', 'redirect target must be HTTPS');
  if (isPrivateHostLiteral(u.hostname)) throw new ArchiveError('BAD_REDIRECT', 'redirect target is private/local');
  let addrs;
  try { addrs = await lookup(u.hostname, { all: true }); }
  catch { throw new ArchiveError('BAD_REDIRECT', 'redirect DNS lookup failed closed'); }
  if (!addrs || !addrs.length) throw new ArchiveError('BAD_REDIRECT', 'redirect DNS lookup returned no addresses');
  for (const a of addrs) if (isPrivateIp(a.address)) throw new ArchiveError('BAD_REDIRECT', 'redirect resolves to private/local address');
  return u;
}
function headerGet(res, name) { return res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null; }
async function fetchWithValidatedRedirects(url, { fetchImpl, remainingMs, maxRedirects = 5, dnsLookup, signal, stopOnDenial = false }) {
  let current = validateProviderMediaUrl(url).href;
  await validateRedirectTarget(current, dnsLookup);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchImpl(current, { redirect: 'manual', signal });
    if (res.status === 429) {
      const retryAt = parseRetryAfter(headerGet(res, 'retry-after')) || new Date(Date.now() + 3600000).toISOString();
      if (stopOnDenial) throw new DeferredError(retryAt);
      const waitMs = Math.max(0, Date.parse(retryAt) - Date.now());
      if (waitMs > remainingMs) throw new DeferredError(retryAt);
      if (waitMs) await delay(waitMs, undefined, { signal });
      remainingMs -= waitMs;
      continue;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = headerGet(res, 'location');
      if (!loc) throw new ArchiveError('BAD_REDIRECT', 'redirect missing Location');
      const next = new URL(loc, current).href;
      validateProviderMediaUrl(next);
      await validateRedirectTarget(next, dnsLookup);
      current = next;
      continue;
    }
    res.finalUrl = current;
    return res;
  }
  throw new ArchiveError('BAD_REDIRECT', 'too many redirects');
}
function mediaKindFromMagic(buf) {
  if (buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return 'png';
  if (buf.subarray(4, 8).toString() === 'ftyp') return 'mp4';
  if (buf.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}
function extFor(kind) { return kind === 'jpg' ? 'jpg' : kind; }
function responseBodyStream(res) {
  if (res.body && typeof res.body.getReader === 'function') return res.body;
  if (res.body && Symbol.asyncIterator in res.body) return res.body;
  throw new ArchiveError('BAD_CONTENT', 'response has no readable body');
}
async function streamResponseToPart(res, part, { maxBytes, signal, onPartCreated }) {
  const body = responseBodyStream(res);
  const fh = await fsp.open(part, 'wx', 0o600);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const head = [];
  try {
    // Ownership begins only after exclusive creation; EEXIST is never ours to clean.
    onPartCreated?.();
    if (body.getReader) {
      const reader = body.getReader();
      for (;;) {
        if (signal?.aborted) throw new ArchiveError('TIMEOUT', 'download timeout');
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        bytes += chunk.length;
        if (bytes > maxBytes) throw new ArchiveError('TOO_LARGE', 'download exceeds max bytes');
        if (Buffer.concat(head).length < 16) head.push(chunk.subarray(0, 16));
        hash.update(chunk);
        await fh.write(chunk);
      }
    } else {
      for await (const chunkRaw of body) {
        if (signal?.aborted) throw new ArchiveError('TIMEOUT', 'download timeout');
        const chunk = Buffer.from(chunkRaw);
        bytes += chunk.length;
        if (bytes > maxBytes) throw new ArchiveError('TOO_LARGE', 'download exceeds max bytes');
        if (Buffer.concat(head).length < 16) head.push(chunk.subarray(0, 16));
        hash.update(chunk);
        await fh.write(chunk);
      }
    }
  } finally {
    await fh.close();
  }
  const first = Buffer.concat(head).subarray(0, 16);
  const kind = mediaKindFromMagic(first);
  if (!kind) {
    // Diagnostics only: the first 16 header bytes as hex (never more) and the streamed length. The
    // rejected body is deleted by the caller; without this a global stop is unexplainable.
    throw new ArchiveError('BAD_SIGNATURE', 'download signature is not recognized media', {
      headHex: first.toString('hex'),
      streamedBytes: bytes,
    });
  }
  return { bytes, sha256: hash.digest('hex'), kind };
}
async function verifyReceipt(paths, receipt) {
  if (!receipt || !receipt.path || !receipt.sha256 || !Number.isInteger(receipt.bytes)) return false;
  const file = path.resolve(paths.root, receipt.path);
  if (!file.startsWith(paths.root + path.sep)) return false;
  try { await ensureNoSymlinkAncestors(file, { allowMissingLeaf: false }); }
  catch (err) { if (err.code === 'ENOENT' || err.code === 'BAD_OUTPUT') return false; throw err; }
  const st = await fsp.lstat(file).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size !== receipt.bytes) return false;
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 65536 })) digest.update(chunk);
  return digest.digest('hex') === receipt.sha256;
}
// Pending versus failed, and resolution that is proved rather than assumed.
function isPendingEntry(entry) { return !!entry && PENDING_MARKERS.has(String(entry.error || '')); }
// Older manifests only had `failed`, with unattempted work filed alongside real failures. Split
// them on read so a legacy manifest reports the same truth as a fresh one, without rewriting it.
function partitionPriorOutcomes(prior) {
  const failed = {};
  const pending = { ...(prior?.pending || {}) };
  for (const [id, entry] of Object.entries(prior?.failed || {})) {
    if (isPendingEntry(entry)) { pending[id] = entry; continue; }
    failed[id] = entry;
    // An older writer could record the same id in both maps. It is one piece of outstanding work
    // either way, so it is normalized to the failure record, which carries the real cause, rather
    // than being returned twice and counted twice downstream.
    delete pending[id];
  }
  return { failed, pending };
}
// An outstanding entry is cleared ONLY when a completed receipt for the same id is present and its
// bytes still hash to what the receipt claims. Presence alone is not proof, and anything that
// cannot be proved is retained rather than quietly dropped.
// Bytes hashing correctly is not enough: a receipt filed under the wrong key, or belonging to
// another handle, proves nothing about the id being cleared here.
function receiptMatchesIdentity(receipt, id, handle) {
  if (!receipt) return false;
  // Positive proof, not absence of contradiction. Treating a missing stableId or handle as "no
  // objection" let a receipt with no identity at all resolve any id asked of it.
  const receiptId = receiptStableId(receipt);
  if (!receiptId || !id || receiptId !== id) return false;
  if (!receipt.profileHandle || !handle || receipt.profileHandle !== handle) return false;
  const category = VALID_CATEGORIES.find(c => id.startsWith(c + '__')) || 'posts';
  if (receiptCategory(receipt) !== category) return false;
  if (id.startsWith(category + '__sha256-')) return id === category + '__sha256-' + receipt.sha256;
  if (new RegExp('^' + category + '__[a-f0-9]{64}$').test(id)) {
    if (!receipt.shortcode) return false;
    if (receipt.providerMediaFingerprint) return /^[a-f0-9]{64}$/.test(receipt.providerMediaFingerprint) && stableMediaId(receipt) === id;
    // Older manifest snapshots may omit a fingerprint that the immutable receipt file
    // still carries. Observation-specific reuse verifies its hash-bound ID separately.
    return receipt.identityBasis === 'provider-media-fingerprint-v1' && receipt.discoveryId === id;
  }
  if (!receipt.shortcode) return false;
  const legacy = (category === 'posts' ? '' : category + '__') + legacyStableMediaId(receipt);
  return legacy === id;
}
// A provider locator fingerprint can rotate across runs. It is NOT byte identity.
// Only an independently saved, bounded quarantine receipt and both rehashed files can
// certify an alias. This helper reads evidence; it never rewrites either media/receipt.
async function loadByteEvidence(paths, evidenceRoot, completed, handle, remainingMs) {
  const aliases = {};
  if (evidenceRoot == null) return { aliases, receipt: null };
  const reject = message => { throw new ArchiveError('BYTE_EVIDENCE', message); };
  if (typeof evidenceRoot !== 'string' || !evidenceRoot) reject('evidence root must be an explicit directory');
  const root = path.resolve(evidenceRoot);
  if (root === paths.root || root.startsWith(paths.root + path.sep) || paths.root.startsWith(root + path.sep)) reject('evidence and canonical roots must not overlap');
  const started = Date.now();
  const budget = Math.max(1, remainingMs);
  const checkBudget = () => { if (Date.now() - started >= budget) reject('byte evidence verification deadline reached'); };
  const ep = profilePaths(root, handle);
  try {
    await ensureNoSymlinkAncestors(ep.manifest, { allowMissingLeaf: false });
    const stat = await fsp.lstat(ep.manifest);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) reject('evidence manifest is not a bounded regular file');
    const bytes = await fsp.readFile(ep.manifest), manifest = JSON.parse(bytes);
    if (manifest.handle !== handle) reject('evidence manifest belongs to another handle');
    await ensureNoSymlinkAncestors(ep.owner, {allowMissingLeaf:false});
    const os = await fsp.lstat(ep.owner); if (!os.isFile() || os.size > 1024 * 1024) reject('evidence owner is not bounded');
    const owner = await readJson(ep.owner, null);
    if (!owner || owner.handle !== handle || owner.terminal !== true || evaluateOwnerRecord(owner).state === 'ACTIVE') reject('evidence owner is not terminal');
    const entries = Object.entries(manifest.completed || {});
    if (entries.length > 5000) reject('evidence receipt count exceeds bound');
    let total = 0;
    const byScope = new Map();
    for (const [id, r] of Object.entries(completed)) {
      const key = JSON.stringify([receiptCategory(r), r.shortcode, r.sha256, r.bytes]);
      (byScope.get(key) || byScope.set(key, []).get(key)).push([id,r]);
    }
    for (const [id, r] of entries) {
      checkBudget();
      if (!Number.isSafeInteger(r.bytes) || r.bytes <= 0 || r.bytes > 50 * 1024 * 1024) reject('invalid evidence item byte bound');
      total += r.bytes; if (total > 512 * 1024 * 1024) reject('evidence byte bound exceeded');
      if (!receiptMatchesIdentity(r,id,handle) || !r.providerMediaFingerprint || stableMediaId(r) !== id) reject('evidence receipt lacks exact fingerprint identity');
      if (!path.resolve(root,r.path).startsWith(ep.mediaDir + path.sep)) reject('evidence media escapes exact handle directory');
      const receiptFile = path.join(ep.receiptDir,id+'.json');
      await ensureNoSymlinkAncestors(receiptFile, {allowMissingLeaf:false});
      const rs = await fsp.lstat(receiptFile); if (!rs.isFile() || rs.size > 1024 * 1024) reject('evidence receipt is not bounded');
      const onDisk = await readJson(receiptFile,null);
      if (!onDisk || JSON.stringify(onDisk) !== JSON.stringify(r)) reject('evidence manifest and immutable receipt disagree');
      if (!await verifyReceipt(ep,r)) reject('evidence media failed byte verification');
      if (manifest.conflicts?.[id]) continue;
      const candidates = byScope.get(JSON.stringify([receiptCategory(r),r.shortcode,r.sha256,r.bytes])) || [];
      // Byte-identical duplicate slides remain ambiguous. Never choose by encounter index.
      if (candidates.length !== 1) continue;
      const [canonicalId,canonical] = candidates[0];
      if (!receiptMatchesIdentity(canonical,canonicalId,handle) || !path.resolve(paths.root,canonical.path).startsWith(paths.mediaDir + path.sep) || !await verifyReceipt(paths,canonical)) reject('canonical evidence failed identity/byte verification');
      aliases[id] = {canonicalId, fingerprint:r.providerMediaFingerprint, category:receiptCategory(r), rawPostId:r.shortcode, handle, sha256:r.sha256, bytes:r.bytes, evidence:'scoped-quarantine-byte-proof', evidenceManifestSha256:sha256(bytes), evidenceRunId:r.runId, observedAt:r.completedAt};
    }
    checkBudget();
    if (sha256(await fsp.readFile(ep.manifest)) !== sha256(bytes)) reject('evidence changed during verification');
    return {aliases,receipt:{manifestSha256:sha256(bytes),verifiedRefs:entries.length,verifiedBytes:total,unambiguousAliases:Object.keys(aliases).length}};
  } catch (err) { if (err.code === 'BYTE_EVIDENCE') throw err; reject('evidence input could not be safely verified'); }
}
async function reconcileAgainstReceipts(paths, completed, entries, handle = null) {
  const expectedHandle = handle || (paths && paths.stateDir ? path.basename(paths.stateDir) : null);
  const retained = {};
  const resolved = [];
  // Ids the manifest calls completed but whose receipt cannot be proved. They are owed, not done,
  // and must stop being counted as completed so the two maps can never claim the same id.
  const unverifiable = [];
  for (const [id, entry] of Object.entries(entries || {})) {
    const receipt = (completed || {})[id];
    if (receipt && receiptMatchesIdentity(receipt, id, expectedHandle) && await verifyReceipt(paths, receipt)) { resolved.push(id); continue; }
    if (receipt) unverifiable.push(id);
    retained[id] = entry;
  }
  return { retained, resolved: resolved.sort(), unverifiable: unverifiable.sort() };
}
// The three outcome maps answer one question each -- acquired, failed, owed -- and an id can only
// have one answer. A live run finished with 684 ids recorded as both completed and pending, so the
// invariant is now asserted on the way to disk rather than trusted.
function outcomeMapOverlaps(completed, failed, pending) {
  const completedIds = new Set(Object.keys(completed || {}));
  const failedIds = Object.keys(failed || {});
  const failedSet = new Set(failedIds);
  return {
    completedFailed: failedIds.filter(id => completedIds.has(id)).sort(),
    completedPending: Object.keys(pending || {}).filter(id => completedIds.has(id)).sort(),
    failedPending: Object.keys(pending || {}).filter(id => failedSet.has(id)).sort()
  };
}
function assertDisjointOutcomes(completed, failed, pending, stage) {
  const overlaps = outcomeMapOverlaps(completed, failed, pending);
  const total = overlaps.completedFailed.length + overlaps.completedPending.length + overlaps.failedPending.length;
  if (!total) return;
  throw new ArchiveError('INVARIANT', 'outcome maps must be pairwise disjoint before persisting (' + stage + ')', {
    stage,
    completedFailed: overlaps.completedFailed.slice(0, 20),
    completedPending: overlaps.completedPending.slice(0, 20),
    failedPending: overlaps.failedPending.slice(0, 20),
    overlapCount: total
  });
}
// Receipt files are committed to disk before the manifest learns about them, so a crash in between
// leaves a verifiable receipt the next run would otherwise re-download as an orphan.
async function adoptOrphanReceipts(paths, completed, handle) {
  const adopted = [];
  const names = await fsp.readdir(paths.receiptDir).catch(() => []);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (completed[id]) continue;
    const receipt = await readJson(path.join(paths.receiptDir, name), null).catch(() => null);
    if (!receipt || !receiptMatchesIdentity(receipt, id, handle)) continue;
    if (!await verifyReceipt(paths, receipt)) continue;
    completed[id] = receipt;
    adopted.push(id);
  }
  return adopted.sort();
}
function ownerRecord({ runId, handle, stage, status = 'RUNNING', terminal = false, startedAt, extra = {} }) {
  return { runId, handle, pid: process.pid, host: os.hostname(), stage, status, terminal, startedAt, updatedAt: new Date().toISOString(), ...extra };
}
// A claim is metadata, never authority. It is honoured only while the process it names is actually
// alive on this host; otherwise it is stale and gets reconciled. That is both halves of the rule:
// a dead claim must not block a resume, and a live one must not gain a second writer.
function evaluateOwnerRecord(owner) {
  if (!owner || !owner.runId) return { state: 'NONE', owner: owner || null };
  if (owner.terminal) return { state: 'TERMINAL', owner };
  if (owner.host && owner.host !== os.hostname()) return { state: 'FOREIGN', owner };
  if (Number.isInteger(owner.pid) && isPidAlive(owner.pid)) return { state: 'ACTIVE', owner };
  return { state: 'STALE', owner };
}
// Coverage is a fact about MEDIA, not about posts. The reported total is a post count, so reaching
// it says nothing about carousel slides still missing: with every post already on the cached first
// page the scan exited immediately and the outstanding slides were never rediscovered. Since signed
// URLs are deliberately never persisted, rediscovery is the only way an outstanding id can be
// retried at all -- stopping early is exactly what starved it.
function discoveryCoverageSatisfied({ reportedTotal, uniquePostCount, resumeTargets, discoveredIds, category = 'posts' }) {
  if (!reportedTotal) return false;
  if (!(uniquePostCount >= reportedTotal)) return false;
  for (const id of resumeTargets || []) {
    const targetCategory = VALID_CATEGORIES.find(c => id.startsWith(c + '__')) || 'posts';
    if (targetCategory === category && (!discoveredIds || !discoveredIds.has(id))) return false;
  }
  return true;
}
// `acceptExistingReceipt(receipt, stableId, handle, paths)` lets callers impose
// stricter reuse rules; it must tolerate nullish receipts and return false to reject reuse.
async function downloadOne(item, paths, { fetchImpl = globalThis.fetch, maxBytes = DEFAULT_MAX_BYTES, runId, remainingMs = DEFAULT_NETWORK_TIMEOUT_MS, dnsLookup, timeoutMs, signal, completedMap = {}, handle, stopOnDenial = false, acceptExistingReceipt = () => true, beforeCommit } = {}) {
  const observedFingerprint = providerMediaFingerprint(item.href);
  if (item.providerMediaFingerprint && item.providerMediaFingerprint !== observedFingerprint) throw new ArchiveError('IDENTITY_CONFLICT', 'provided fingerprint contradicts supported media locator');
  const ac = new AbortController();
  const onAbort = () => ac.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const deadline = Date.now() + Math.max(1, timeoutMs || remainingMs);
  const timer = setTimeout(() => ac.abort(), Math.max(1, deadline - Date.now()));
  const tempBase = path.join(paths.mediaDir, (item.stableId || fallbackFailureKey(item, 0)) + '.' + Date.now() + '-' + crypto.randomBytes(8).toString('hex') + '.part');
  let res, receiptStage, partOwned = false;
  const assertActive = () => {
    res?.assertActive?.();
    ac.signal.throwIfAborted();
    if (Date.now() >= deadline) throw new ArchiveError('TIMEOUT', 'download timeout');
  };
  try {
    res = await fetchWithValidatedRedirects(item.href, { fetchImpl, remainingMs, dnsLookup, signal: ac.signal, stopOnDenial });
    if ([401,403].includes(res.status)) throw new ArchiveError('DENIED', 'provider denied acquisition with HTTP ' + res.status);
    if (!res.ok) throw new ArchiveError('DOWNLOAD_FAILED', 'download failed with HTTP ' + res.status);
    const ct = (headerGet(res, 'content-type') || '').toLowerCase();
    if (ct.includes('text/html')) throw new ArchiveError('BAD_CONTENT', 'provider returned HTML instead of media');
    const declared = Number(headerGet(res, 'content-length') || '0');
    if (declared > maxBytes) throw new ArchiveError('TOO_LARGE', 'content-length exceeds max bytes');
    await ensureSafeDir(paths.mediaDir, paths.root);
    await ensureSafeDir(paths.receiptDir, paths.root);
    let got;
    try {
      got = await streamResponseToPart(res, tempBase, { maxBytes, signal: ac.signal, onPartCreated: () => { partOwned = true; } });
    } catch (sigErr) {
      if (sigErr && sigErr.code === 'BAD_SIGNATURE') {
        sigErr.details = {
          ...sigErr.details,
          contentTypeToken: sanitizeContentTypeToken(ct),
          httpStatus: typeof res.status === 'number' && Number.isFinite(res.status) && res.status >= 0 ? res.status : null,
          declaredLength: Number.isFinite(declared) && declared >= 0 ? declared : null,
        };
        // Positive evidence only: HTTP 200, a media content type, a declared AND streamed length of
        // exactly zero. That is the provider serving an empty body for this one item (observed
        // 2026-10-16, same item twice, other items in the same session fine). It is NOT a recognised
        // refusal, so it is item-local; any other unrecognised bytes stay a global BAD_SIGNATURE.
        const d = sigErr.details;
        if (d.streamedBytes === 0 && d.httpStatus === 200 && d.declaredLength === 0 && /^(image|video)\//.test(d.contentTypeToken || '')) {
          throw new ArchiveError('EMPTY_MEDIA', 'provider served an empty media body for this item', d);
        }
      }
      throw sigErr;
    }
    await res.close?.();
    assertActive();
    if (declared && declared !== got.bytes) throw new ArchiveError('BAD_LENGTH', 'content-length mismatch');
    const actualMediaType = normalizeMediaType(got.kind);
    const expectedMediaType = normalizeMediaType(item.mediaType);
    const mimeMediaType = ct.startsWith('image/') ? 'image' : ct.startsWith('video/') ? 'video' : 'unknown';
    if ((expectedMediaType !== 'unknown' && expectedMediaType !== actualMediaType) ||
        (mimeMediaType !== 'unknown' && mimeMediaType !== actualMediaType)) {
      throw new ArchiveError('MEDIA_TYPE_MISMATCH', 'delivered media magic contradicts expected type or MIME; item stays owed', {
        expectedMediaType,
        actualMediaType,
        magicContainer: got.kind || 'unknown',
        mimeClass: mimeMediaType,
        contentTypeToken: sanitizeContentTypeToken(ct),
        httpStatus: typeof res.status === 'number' && Number.isFinite(res.status) && res.status >= 0 ? res.status : null,
        declaredLength: Number.isFinite(declared) && declared >= 0 ? declared : null,
        streamedBytes: Number.isFinite(got.bytes) && got.bytes >= 0 ? got.bytes : null,
      });
    }
    const mediaType = actualMediaType;
    const stableId = item.stableId || stableMediaId(item, got.sha256);
    const ext = extFor(got.kind);
    const dest = path.join(paths.mediaDir, stableId + '.' + ext);
    let existing = completedMap[stableId];
    if (!receiptMatchesIdentity(existing, stableId, handle) || !acceptExistingReceipt(existing, stableId, handle, paths)) {
      const onDisk = await readJson(path.join(paths.receiptDir, stableId + '.json'), null);
      if (receiptMatchesIdentity(onDisk, stableId, handle) && acceptExistingReceipt(onDisk, stableId, handle, paths)) existing = onDisk;
    }
    // Matching bytes are not an identity. Without this check a receipt belonging to another handle
    // could be adopted wholesale just because the content happened to hash the same.
    const existingIsOurs = receiptMatchesIdentity(existing, stableId, handle) && acceptExistingReceipt(existing, stableId, handle, paths);
    if (existingIsOurs && existing.sha256 === got.sha256 && existing.bytes === got.bytes && await verifyReceipt(paths, existing)) {
      await fsp.rm(tempBase, { force: true }).then(() => { partOwned = false; }).catch(() => {});
      // Same bytes, so the media is the same, but it was just observed under the current provider
      // id. Refreshing the fingerprint keeps the slide mapping provable on the next run instead of
      // leaving a stale one that would force a re-acquire.
      await beforeCommit?.(ac.signal);assertActive();
      return { receipt: existing, fetchedButReused: true };
    }
    // Different bytes for an id whose stored receipt still verifies is a conflict, not an update.
    // Overwriting would destroy verified content on nothing better than slide position, so the
    // observation is reported and held instead.
    if (existingIsOurs && existing.sha256 !== got.sha256 && await verifyReceipt(paths, existing)) {
      await fsp.rm(tempBase, { force: true }).then(() => { partOwned = false; }).catch(() => {});
      await beforeCommit?.(ac.signal);assertActive();
      return { receipt: existing, fetchedButReused: true, conflict: { expectedSha256: existing.sha256, observedSha256: got.sha256, observedBytes: got.bytes, observedAt: new Date().toISOString(), observedProviderMediaFingerprint: item.providerMediaFingerprint || null, category: item.category, rawPostId: item.rawPostId || item.shortcode || null, metadataProvenance: item.metadataProvenance || null } };
    }
    const destinationExists = await fsp.lstat(dest).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
    if (destinationExists && !existingIsOurs) throw new ArchiveError('IDENTITY_CONFLICT', 'existing canonical destination lacks a positively bound receipt; held unchanged');
    if (destinationExists?.isSymbolicLink()) throw new ArchiveError('BAD_OUTPUT', 'canonical destination is a symlink');
    const receipt = {
      stableId,
      id: stableId,
      category: item.category,
      mediaType,
      shortcode: item.shortcode || null,
      carouselIndex: item.carouselIndex || 0,
      identityBasis: item.identityBasis || (item.shortcode ? 'provider-media-fingerprint-v1' : 'content-sha256'),
      providerMediaFingerprint: item.providerMediaFingerprint ?? providerMediaFingerprint(item.href),
      discoveryId: item.discoveryId || item.stableId || null,
      metadataProvenance: item.metadataProvenance || null,
      slideCount: Number.isInteger(item.slideCount) ? item.slideCount : 1,
      captionTruncated: item.captionTruncated ?? null,
      permalink: item.permalink ?? null,
      dateRaw: item.dateRaw ?? null,
      dateParsed: item.dateParsed ?? null,
      highlightGroup: item.highlightGroup ?? null,
      likes: item.likes ?? null,
      comments: item.comments ?? null,
      profileHandle: handle,
      path: path.relative(paths.root, dest),
      bytes: got.bytes,
      sha256: got.sha256,
      contentType: ct || 'application/octet-stream',
      sourceHost: 'instacognito.com',
      runId,
      completedAt: new Date().toISOString()
    };
    const receiptDest = path.join(paths.receiptDir, stableId + '.json');
    await ensureNoSymlinkAncestors(receiptDest);
    receiptStage = path.join(paths.receiptDir, path.basename(tempBase));
    try { await fsp.writeFile(receiptStage, redactSignedUrls(jsonText(receipt)), { mode: 0o600, flag: 'wx' }); }
    catch (err) {
      // Exclusive-create refusal proves we never owned this pathname.
      if (err.code === 'EEXIST') receiptStage = null;
      throw err;
    }
    await beforeCommit?.(ac.signal);
    // All awaited preparation is over. The stop gate and these two small renames
    // are one event-loop commit boundary: no abort/denial callback can interleave.
    // Save only the destination we own, for rollback if receipt publication fails.
    assertActive();
    const backup = tempBase + '.previous';
    let backedUp = false, published = false;
    try {
      if (destinationExists) { fs.renameSync(dest, backup); backedUp = true; }
      fs.renameSync(tempBase, dest); partOwned = false; published = true;
      fs.renameSync(receiptStage, receiptDest); receiptStage = null;
    } catch (err) {
      if (published) fs.unlinkSync(dest);
      if (backedUp) fs.renameSync(backup, dest);
      throw err;
    }
    if (backedUp) fs.unlinkSync(backup);
    return { receipt, fetchedButReused: false };
  } catch (err) {
    try { await res?.close?.(err); }
    finally {
      if (partOwned) await fsp.rm(tempBase, { force: true });
      if (receiptStage) await fsp.rm(receiptStage, { force: true });
    }
    if (err.name === 'AbortError') throw new ArchiveError('TIMEOUT', 'download timeout');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
function decideOutcome({ reportedTotal, uniquePostCount, failed, pending = 0, noGrowth, hitLimit, mode, reusedOnlyComplete = false }) {
  if (reportedTotal == null) return { status: 'ACTION_REQUIRED', reason: 'reported total could not be parsed' };
  if (failed > 0) return { status: 'PARTIAL', reason: failed + ' downloads failed' };
  if (pending > 0) return { status: 'PARTIAL', reason: pending + ' items pending acquisition' };
  if (hitLimit) return { status: 'PARTIAL', reason: 'bounded limit reached' };
  if (noGrowth && mode === 'full' && uniquePostCount < reportedTotal) return { status: 'PARTIAL', reason: 'no new cards loaded' };
  if (reportedTotal != null && uniquePostCount < reportedTotal) return { status: 'PARTIAL', reason: 'advertised shortfall ' + uniquePostCount + '/' + reportedTotal };
  return { status: 'COMPLETE', reason: reusedOnlyComplete ? 'all requested media reused from verified receipts' : 'reported total reached and downloads verified' };
}
function sanitizeFailedItem(item, error, index = 0, attempts = null, errorCode = null) {
  return {
    // How much budget this id has already consumed, carried across runs so acquisition can rotate
    // rather than spending every run on whichever id happens to sort first.
    attempts: Number.isInteger(attempts) ? attempts : (Number.isInteger(item?.attempts) ? item.attempts : 0),
    stableId: item.stableId || fallbackFailureKey(item, index),
    category: item.category || 'posts',
    shortcode: item.shortcode || null,
    carouselIndex: item.carouselIndex || 0,
    mediaType: item.mediaType || 'unknown',
    identityBasis: item.identityBasis || (item.shortcode ? 'provider-shortcode' : 'content-sha256'),
    providerMediaFingerprint: item.providerMediaFingerprint || null,
    rawPostId: item.rawPostId || item.shortcode || null,
    discoveryId: item.discoveryId || item.stableId || null,
    metadataProvenance: item.metadataProvenance || null,
    locatorObservedAt: item.locatorObservedAt || null,
    identityDisposition: item.identityDisposition || null,
    error: redactSignedUrls(error),
    ...(errorCode === 'MEDIA_TYPE_MISMATCH' && item._mismatchDiagnostics ? {
      mismatchDiagnostics: {
        expectedMediaType: ['image', 'video', 'unknown'].includes(item._mismatchDiagnostics.expectedMediaType) ? item._mismatchDiagnostics.expectedMediaType : 'unknown',
        actualMediaType: ['image', 'video', 'unknown'].includes(item._mismatchDiagnostics.actualMediaType) ? item._mismatchDiagnostics.actualMediaType : 'unknown',
        magicContainer: ['jpg', 'png', 'mp4', 'webp', 'unknown'].includes(item._mismatchDiagnostics.magicContainer) ? item._mismatchDiagnostics.magicContainer : 'unknown',
        mimeClass: ['image', 'video', 'unknown'].includes(item._mismatchDiagnostics.mimeClass) ? item._mismatchDiagnostics.mimeClass : 'unknown',
        contentTypeToken: typeof item._mismatchDiagnostics.contentTypeToken === 'string' && item._mismatchDiagnostics.contentTypeToken.length <= 64 ? item._mismatchDiagnostics.contentTypeToken : null,
        httpStatus: Number.isFinite(item._mismatchDiagnostics.httpStatus) && item._mismatchDiagnostics.httpStatus >= 0 ? item._mismatchDiagnostics.httpStatus : null,
        declaredLength: Number.isFinite(item._mismatchDiagnostics.declaredLength) && item._mismatchDiagnostics.declaredLength >= 0 ? item._mismatchDiagnostics.declaredLength : null,
        streamedBytes: Number.isFinite(item._mismatchDiagnostics.streamedBytes) && item._mismatchDiagnostics.streamedBytes >= 0 ? item._mismatchDiagnostics.streamedBytes : null,
      }
    } : {}),
  };
}
async function writeStatus(paths, status) { await atomicWriteJson(paths.status, status); return status; }
function makeSectionRecord(section = {}) {
  return {
    category: section.category,
    status: section.status || 'UNAVAILABLE',
    reason: section.reason || null,
    tabPresent: section.tabPresent ?? true,
    itemCount: section.itemCount ?? 0,
    downloadedCount: section.downloadedCount ?? 0,
    reusedCount: section.reusedCount ?? 0,
    failedCount: section.failedCount ?? 0,
    pendingCount: section.pendingCount ?? 0,
    mediaTypeFilterApplied: section.mediaTypeFilterApplied || DEFAULT_MEDIA_TYPES,
    evidence: section.evidence || {},
    items: section.items || [],
    reportedTotal: section.reportedTotal ?? null,
    // Everything discovered across the whole scan, not just what the last DOM happened to show.
    // scrapeCardSection has always passed this; it was being dropped here, so the outcome
    // decision could only ever see the visible page.
    uniquePostCount: section.uniquePostCount ?? null,
    noGrowth: !!section.noGrowth,
    hitLimit: !!section.hitLimit
  };
}
function publicItemSummary(item, index = 0) {
  return {
    stableId: item?.stableId || fallbackFailureKey(item, index),
    category: VALID_CATEGORIES.includes(item?.category) ? item.category : 'posts',
    shortcode: item?.shortcode || null,
    carouselIndex: Number.isInteger(item?.carouselIndex) ? item.carouselIndex : 0,
    mediaType: item?.mediaType || 'unknown',
    identityBasis: item?.identityBasis || (item?.shortcode ? 'provider-shortcode' : 'content-sha256'),
    providerMediaFingerprint: item?.providerMediaFingerprint || null,
    rawPostId: item?.rawPostId || item?.shortcode || null,
    metadataProvenance: item?.metadataProvenance || null,
    locatorObservedAt: item?.locatorObservedAt || null,
    captionTruncated: item?.captionTruncated ?? null,
    dateRaw: item?.dateRaw ?? null,
    dateParsed: item?.dateParsed ?? null,
    likes: item?.likes ?? null,
    comments: item?.comments ?? null,
    permalink: item?.permalink ?? null,
    highlightGroup: item?.highlightGroup ?? null
  };
}
function publicSectionRecord(section = {}) {
  const clean = makeSectionRecord(section);
  return {
    category: clean.category,
    status: clean.status,
    reason: clean.reason ? redactSignedUrls(clean.reason) : null,
    tabPresent: clean.tabPresent,
    itemCount: clean.itemCount,
    downloadedCount: clean.downloadedCount,
    reusedCount: clean.reusedCount,
    failedCount: clean.failedCount,
    pendingCount: clean.pendingCount,
    mediaTypeFilterApplied: clean.mediaTypeFilterApplied,
    evidence: clean.evidence || {},
    items: (clean.items || []).map((item, index) => publicItemSummary(item, index)),
    reportedTotal: clean.reportedTotal ?? null,
    noGrowth: !!clean.noGrowth,
    hitLimit: !!clean.hitLimit,
    uniquePostCount: clean.uniquePostCount ?? null
  };
}
function statusSectionRecord(section = {}) {
  const clean = publicSectionRecord(section);
  delete clean.items;
  return clean;
}
function publicProfile(profile = null) {
  if (!profile) return null;
  return {
    handle: profile.handle || null,
    reportedPostCount: profile.reportedPostCount ?? null,
    rawProfileText: profile.rawProfileText ? redactSignedUrls(String(profile.rawProfileText)) : null
  };
}
function receiptCategory(receipt) {
  return VALID_CATEGORIES.includes(receipt?.category) ? receipt.category : 'posts';
}
function receiptStableId(receipt) {
  return receipt?.stableId || receipt?.id || null;
}
function receiptIdentityBasis(receipt) {
  return receipt?.identityBasis || (receipt?.shortcode ? 'provider-shortcode' : 'content-sha256');
}
function receiptShortcode(receipt) {
  return typeof receipt?.shortcode === 'string' && receipt.shortcode.trim() ? receipt.shortcode.trim() : null;
}
function sectionOutcomeForCompleted(section, completedEntries, { mode }) {
  const items = section.items || [];
  const completedForSection = completedEntries.filter(receipt => receiptCategory(receipt) === section.category);
  if (section.category === 'posts') {
    const shortcodes = new Set();
    for (const item of items) if (item.shortcode) shortcodes.add(item.shortcode);
    for (const receipt of completedForSection) {
      const shortcode = receiptShortcode(receipt);
      if (shortcode) shortcodes.add(shortcode);
    }
    const outcome = decideOutcome({
      reportedTotal: section.reportedTotal,
      uniquePostCount: shortcodes.size,
      failed: section.failedCount,
      pending: section.pendingCount || 0,
      noGrowth: section.noGrowth,
      hitLimit: section.hitLimit,
      mode,
      reusedOnlyComplete: section.downloadedCount === 0 && section.reusedCount > 0
    });
    return { ...outcome, uniquePostCount: shortcodes.size };
  }
  if (section.failedCount > 0) return { status: 'PARTIAL', reason: section.reason || (section.failedCount + ' items failed') };
  if (section.pendingCount > 0) return { status: 'PARTIAL', reason: (section.pendingCount + ' items pending acquisition') };
  if (section.hitLimit) return { status: 'PARTIAL', reason: section.reason || 'bounded limit reached before section settled' };
  if (section.itemCount === 0) return { status: 'UNAVAILABLE', reason: section.reason || 'no visible items found' };
  if (section.noGrowth && mode === 'full') return { status: 'COMPLETE', reason: section.reason || 'visible section exhausted without further growth' };
  return { status: 'COMPLETE', reason: section.reason || 'section downloaded/reused successfully' };
}
function normalizeProvidedSections(sections, mediaTypes) {
  return (sections || []).map(section => {
    const norm = normalizeItems(section.items || [], { category: section.category, mediaTypes });
    return makeSectionRecord({
      category: section.category,
      status: section.status || (norm.items.length ? 'COMPLETE' : 'UNAVAILABLE'),
      reason: section.reason || null,
      tabPresent: section.tabPresent ?? true,
      itemCount: norm.items.length,
      downloadedCount: 0,
      reusedCount: 0,
      failedCount: 0,
      pendingCount: 0,
      mediaTypeFilterApplied: mediaTypes,
      evidence: section.evidence || {},
      items: norm.items,
      reportedTotal: section.reportedTotal ?? null,
      noGrowth: !!section.noGrowth,
      hitLimit: !!section.hitLimit
    });
  });
}
function legacyScanFromItems(opts) {
  const category = opts.category || 'posts';
  const norm = normalizeItems(opts.items || [], { category, mediaTypes: opts.mediaTypes || DEFAULT_MEDIA_TYPES });
  return {
    profile: opts.profile || null,
    sections: [makeSectionRecord({
      category,
      status: 'COMPLETE',
      reason: null,
      tabPresent: true,
      itemCount: norm.items.length,
      mediaTypeFilterApplied: opts.mediaTypes || DEFAULT_MEDIA_TYPES,
      evidence: { mode: 'synthetic-items' },
      items: norm.items,
      reportedTotal: opts.reportedTotal ?? null,
      noGrowth: !!opts.noGrowth,
      hitLimit: !!opts.hitLimit
    })]
  };
}
function finalGlobalOutcome(sections, failedCount, pendingCount = 0, outstandingCount = 0, conflictCount = 0) {
  if (sections.some(section => section.status === 'ACTION_REQUIRED')) return { status: 'ACTION_REQUIRED', reason: 'one or more requested sections could not prove completeness' };
  if (conflictCount > 0) return { status: 'PARTIAL', reason: conflictCount + ' conflicting contents held for review' };
  // Outstanding work carried from earlier runs counts too. Judging completeness on this run's own
  // counts alone let a scan that simply never re-saw an owed id report COMPLETE while owing it.
  if (sections.every(section => section.status === 'COMPLETE') && failedCount === 0 && pendingCount === 0 && outstandingCount === 0) return { status: 'COMPLETE', reason: 'all requested sections completed and downloads verified' };
  if (failedCount === 0 && pendingCount === 0 && outstandingCount > 0) return { status: 'PARTIAL', reason: outstandingCount + ' items still owed from earlier runs and not re-observed by this scan' };
  // Work that was never attempted is outstanding, not failed. Reporting it as failure is what made
  // a resumable backlog look like a wall of download errors.
  if (failedCount === 0 && pendingCount > 0) return { status: 'PARTIAL', reason: pendingCount + ' items pending acquisition, no download failures' };
  return { status: 'PARTIAL', reason: 'one or more requested sections were partial, unavailable, unsupported, or blocked' };
}
const budgetOrigins = new Map();
function elapsedSince(started) {
  if (!budgetOrigins.has(started)) {
    if (budgetOrigins.size >= 1000) budgetOrigins.delete(budgetOrigins.keys().next().value);
    budgetOrigins.set(started, performance.now() - Math.max(0, Date.now() - started));
  }
  return Math.max(Date.now() - started, performance.now() - budgetOrigins.get(started));
}
function remainingTimeout(started, maxTimeMs) { return Math.max(1, maxTimeMs - elapsedSince(started)); }
async function getRenderedCardState(page) {
  return page.locator('#post-container .post-card').evaluateAll(cards => ({
    count: cards.length,
    ids: [...new Set(cards.map(card => card.querySelector('.likes-trigger[data-id], .comments-trigger[data-id], [data-id]')?.getAttribute('data-id')).filter(Boolean))]
  }));
}
const PAGINATION_SENTINEL_ATTR = 'data-ff-pagination-sentinel';
// The provider creates exactly one IntersectionObserver, in `Te`, and re-creates it for every
// rendered batch to watch the top-level card of the newest last post. Wrapping the constructor
// after goto but before the search click means no observer can be created before the probe is
// in place, so the marked element is always the live pagination sentinel -- no inference from
// card markup, and correct even when that post carries no data-id at all.
async function installPaginationSentinelProbe(page) {
  return page.evaluate(attr => {
    if (window.__ffPaginationSentinelProbe) return true;
    const Native = window.IntersectionObserver;
    if (typeof Native !== 'function') return false;
    const markerOwner = new WeakMap();
    function Probed(callback, options) {
      const observer = new Native(callback, options);
      const nativeObserve = observer.observe.bind(observer);
      const nativeUnobserve = observer.unobserve.bind(observer);
      const nativeDisconnect = observer.disconnect.bind(observer);
      let markedTarget = null;
      const clearOwnedMarker = target => {
        try {
          if (target && markerOwner.get(target) === observer) {
            target.removeAttribute(attr);
            markerOwner.delete(target);
          }
        } catch { /* observational cleanup must not break provider lifecycle */ }
      };
      observer.unobserve = function (target) {
        const result = nativeUnobserve(target);
        clearOwnedMarker(target);
        if (markedTarget === target) markedTarget = null;
        return result;
      };
      observer.disconnect = function () {
        const result = nativeDisconnect();
        clearOwnedMarker(markedTarget);
        markedTarget = null;
        return result;
      };
      observer.observe = function (target) {
        const result = nativeObserve(target);
        try {
          for (const marked of document.querySelectorAll('[' + attr + ']')) marked.removeAttribute(attr);
          if (target && typeof target.setAttribute === 'function') {
            target.setAttribute(attr, '1');
            markerOwner.set(target, observer);
            markedTarget = target;
          }
        } catch { /* marking is best effort; never break the provider's own pagination */ }
        return result;
      };
      return observer;
    }
    Probed.prototype = Native.prototype;
    window.IntersectionObserver = Probed;
    window.__ffPaginationSentinelProbe = true;
    return true;
  }, PAGINATION_SENTINEL_ATTR);
}
// ---------------------------------------------------------------------------------------
// Render observation: the third channel of the readiness contract (see
// .review-evidence/readiness-contract-design.md). A settled endpoint says the bytes came
// back; it does not say the page has committed them. This probe observes, INSIDE the page
// and without issuing anything:
//   commitGen    - every commit into #post-container, whether or not it changed anything
//   identityGen  - only the commits that changed selection-relevant identity, so a benign
//                  engagement/caption/signed-URL rotation cannot invalidate a snapshot
//   requests     - the commitGen in effect when the page ISSUED each provider API request
// `window.fetch`/`XMLHttpRequest` are wrapped to read the URL and hand the call straight
// through; no request is created, delayed or modified. Bounded: 4096 cards, 256 request
// records; either ceiling sets `overflow`, which the caller treats as inconclusive.
const RENDER_OBSERVATION_KEY = '__ffWindowObservation';
// Admission bounds for the page-side evidence observer. These bound the OBSERVER's OWN
// ADDITIONAL work, never the browser's request memory - the request, the body and the parsed
// object are the application's pre-existing normal allocation, which a passive observer neither
// creates nor prolongs. The test runner's cgroup is not one of these bounds and is not evidence
// of a per-response ceiling.
//   maxBytes          one observation's admission ceiling, and the byte budget the bounded
//                     re-serialization of a parsed value is built under - every limit checked
//                     BEFORE the allocation it guards, so an oversized value is refused rather
//                     than copied. The text() path allocates nothing at all: its length is
//                     counted by an early-exiting scan.
//   maxActiveReads    how many observations may be ARMED at once, so the observer's additional
//                     work cannot scale with however many responses happen to land.
//   maxRetainedBytes  what may still be HELD afterwards - a different question with its own
//                     ceiling, reported as retainedBytes (UTF-8) and retainedBackingBytes.
// There is deliberately no peakObserverAllocationBytes: the withdrawn interposition's "measured
// high-water mark" was disproved, and nothing here claims to measure a heap.
const BODY_OBSERVATION_LIMITS = { maxBytes: 1048576, timeoutMs: 2000, maxActiveReads: 4, maxBodies: 64, maxRetainedBytes: 4194304 };
const renderObservationSource = (limits = {}) => {
  const b = { ...BODY_OBSERVATION_LIMITS, ...limits };
  return `(() => {
  const KEY = '__ffWindowObservation';
  if (window[KEY] && window[KEY].version === 2) return;
  const MAX_CARDS = 4096, MAX_REQUESTS = 256;
  const BODY = { maxBytes: ${Number(b.maxBytes)}, timeoutMs: ${Number(b.timeoutMs)}, maxActiveReads: ${Number(b.maxActiveReads)}, maxBodies: ${Number(b.maxBodies)}, maxRetainedBytes: ${Number(b.maxRetainedBytes)} };
  const LISTING = ['/api/posts', '/api/reels', '/api/stories', '/api/highlights'];
  const state = { version: 2, token: String(Date.now()) + '-' + Math.random().toString(36).slice(2),
    generation: 0, commitGen: 0, listingCommitGen: 0, identityGen: 0, requests: [], counts: {}, overflow: null, signature: null,
    bodies: [], arrivals: {}, retainedBytes: 0, retainedBackingBytes: 0,
    activeTaps: 0, refusedObservations: 0 };
  const cards = () => [...document.querySelectorAll('#post-container .post-card')];
  const identity = card => {
    const anchor = card.querySelector('.content-download-btn[href]');
    let locator = anchor ? anchor.href : '';
    try {
      const u = new URL(locator, location.href), ids = u.searchParams.getAll('id');
      if (u.protocol === 'https:' && u.hostname === 'instacognito.com' && !u.port && u.pathname === '/media' && !u.hash && ids.length === 1) locator = '/media?id=' + ids[0];
    } catch (e) { /* an unparseable locator stays itself and is never collapsed into another card */ }
    const likes = card.querySelector('.likes-trigger'), comments = card.querySelector('.comments-trigger');
    const marked = card.querySelector('[data-id]');
    const media = card.querySelector('.post-image, .story-image');
    const group = [...card.querySelectorAll('.post-footer .icon-group')].at(-1);
    const span = group ? group.querySelector('span') : null;
    return [
      (likes && likes.getAttribute('data-id')) || (comments && comments.getAttribute('data-id')) || (marked && marked.getAttribute('data-id')) || '',
      locator,
      (media && media.getAttribute('data-type')) || 'unknown',
      group ? String((span ? span.textContent : group.textContent) || '').trim() : null
    ];
  };
  const signature = () => {
    const list = cards();
    if (list.length > MAX_CARDS) { state.overflow = 'listing-exceeds-observation-bound'; return state.signature; }
    return JSON.stringify(list.map(identity));
  };
  const touches = record => {
    const node = record.target && record.target.nodeType === 1 ? record.target : (record.target ? record.target.parentElement : null);
    if (node && node.closest && node.closest('#post-container')) return true;
    return [...record.addedNodes, ...record.removedNodes].some(n => n.nodeType === 1 && (n.id === 'post-container' || (n.querySelector && n.querySelector('#post-container'))));
  };
  // A LISTING commit is the container or its cards being added or removed - the page painting a
  // listing. An engagement counter ticking, a caption changing or a signed URL rotating is a
  // commit into the container but paints no listing, and must never be able to stand in for one.
  const structural = record => record.type === 'childList' && [...record.addedNodes, ...record.removedNodes].some(n => n.nodeType === 1
    && ((n.matches && (n.matches('.post-card') || n.id === 'post-container')) || (n.querySelector && n.querySelector('.post-card, #post-container'))));
  const commit = records => {
    const relevant = records.filter(touches);
    if (!relevant.length) return;
    state.commitGen++;
    if (relevant.some(structural)) state.listingCommitGen++;
    const next = signature();
    if (next !== state.signature) { state.signature = next; state.identityGen++; }
  };
  const observer = new MutationObserver(commit);
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  // MutationObserver callbacks are delivered at the microtask checkpoint, so a commit made
  // earlier in the SAME task is still undelivered when that task goes on to issue a request.
  // Every ordering decision therefore drains the queue synchronously first: a listing painted
  // before fetch() was called must never look like one painted after it.
  const flush = () => commit(observer.takeRecords());
  const record = url => {
    try {
      flush();
      const u = new URL(String(url), location.href);
      if (u.origin !== location.origin || !u.pathname.startsWith('/api/')) return;
      if (state.requests.length >= MAX_REQUESTS) { state.overflow = 'request-observation-overflow'; return; }
      state.counts[u.pathname] = (state.counts[u.pathname] || 0) + 1;
      state.requests.push({ path: u.pathname, commitGen: state.commitGen, listingCommitGen: state.listingCommitGen, generation: state.generation });
    } catch (e) { state.overflow = 'unreadable-request-observation'; }
  };
  // PASSIVE observation of the APPLICATION's OWN consumption. See
  // .review-evidence/passive-design.md. The observer creates no Response, no ReadableStream, no
  // reader, no clone, no tee, no queue and no promise in the application's path. It never
  // consumes, cancels, locks or disturbs a body, so it can never force a page to read one.
  //
  // The mechanism is two hooks, both in the same spirit as the window.fetch wrapper above:
  //   - window.fetch reads the URL and, for a LISTING request, returns ONE chained native promise
  //     carrying the SAME native Response the platform produced - or the SAME rejection reason -
  //     taking that continuation as its chance to put the Response into a WeakMap;
  //   - Response.prototype.json / .text call through to the native method and, only for a
  //     registered listing response, likewise return ONE chained native promise carrying the SAME
  //     value or the SAME rejection, looking on the way at the value the APPLICATION asked for.
  // Because the observer's continuation is attached first, the observation is frozen BEFORE any
  // application code can see - or mutate - the parsed value.
  //
  // The chain is DELIBERATE, and is the repair for PASSIVE-L2. A side subscription marks a
  // rejection the application drops as HANDLED, which silently removes the page's global
  // 'unhandledrejection' event and any recovery the page performs in it - executable behaviour,
  // not cosmetics. Handing back the chained promise restores that event, with event.promise being
  // the promise the application holds, and adds no orphan rejection of its own. What the page can
  // OBSERVE is therefore unchanged: the same native Response object and body stream, native
  // headers, clone(), BYOB readers, bodyUsed and cancellation, the same parsed value, the same
  // rejection reason, the same global rejection event. The one withdrawn claim is the incidental
  // one that the returned PROMISE OBJECT for a listing request is identical to the platform's
  // own; it is now a chained native promise, and README/CHANGELOG say so.
  //
  // The interposition this replaces was withdrawn, not repaired: an independent review disproved
  // its acquisition/backing bound, its "measured peak" claim and its Response-equivalence claim.
  // There is therefore deliberately no peakObserverAllocationBytes here - the reported numbers
  // are admitted UTF-8 bytes, their UTF-16 upper bound, armed observations and refusals, and
  // nothing pretends to be a heap measurement.
  //
  // SUPPORTED paths are json() and text(). Everything else - arrayBuffer/blob/formData, raw
  // body-stream consumption, a clone's consumption, or no consumption at all - is typed
  // inconclusive and can never certify a window. An unsupported path is never a reason to start
  // a read of our own.
  const watched = new WeakMap();
  // UTF-8 length WITHOUT allocating: a string's byte length is the admission question, and
  // TextEncoder().encode() would itself be the unbounded copy being guarded against. Early-exits
  // at the ceiling, so the scan is bounded too.
  const utf8LengthWithin = (text, limit) => {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i), next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) { n += 4; i++; }
      else n += 3;
      if (n > limit) return -1;
    }
    return n;
  };
  // The UTF-8 byte length of the JSON-ESCAPED form of a string, quotes included, computed WITHOUT
  // producing that escaped form. The rules are JSON.stringify's own (QuoteJSONString): a quote, a
  // backslash and the five short escapes cost 2 bytes; any other control character and any LONE
  // surrogate cost 6 (\\u00XX / \\uXXXX); everything else costs its UTF-8 width, with a
  // well-formed surrogate PAIR costing 4. Early-exits at the ceiling, so an over-budget string is
  // refused after a bounded scan and is never materialized, and the size this returns is exactly
  // the size of the JSON.stringify output it admits.
  const escapedUtf8LengthWithin = (text, limit) => {
    let n = 2;
    if (n > limit) return -1;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 0x22 || c === 0x5C || c === 0x08 || c === 0x09 || c === 0x0A || c === 0x0C || c === 0x0D) n += 2;
      else if (c < 0x20) n += 6;
      else if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF) {
        const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (next >= 0xDC00 && next <= 0xDFFF) { n += 4; i++; } else n += 6;
      }
      else if (c >= 0xDC00 && c <= 0xDFFF) n += 6;
      else n += 3;
      if (n > limit) return -1;
    }
    return n;
  };
  // Bounded, faithful re-serialization of the value the application's own json() produced, so
  // that the SAME strict decoder validates it outside the page. It is deliberately NOT a summary
  // and NOT a verdict: it emits EVERY own key it finds, so unknown remainder still reaches the
  // decoder and is still refused there. A value that does not fit, or that cannot be represented,
  // is refused WHOLE - never truncated, summarized or partially accepted.
  //
  // Every limit is checked BEFORE the allocation it guards:
  //   - a string value or KEY is admitted on its ESCAPED UTF-8 size, computed by an early-exiting
  //     scan, so the escaped copy is produced only once it is known to fit (PASSIVE-L1: 200 NUL
  //     characters used to be escaped into 1202 characters before a 256-byte ceiling refused
  //     them);
  //   - an object is walked with a BOUNDED for-in that stops at the first key the remaining
  //     budget cannot pay for, so no complete key list of an arbitrarily wide object is built
  //     (PASSIVE-S1: Object.keys used to materialize all 50000 keys before admission).
  // What the second bound covers, precisely, is the OBSERVER's own explicit storage and its own
  // property visits: one key string and one emitted piece at a time, at most one visit per key it
  // actually emits, and at most the emitted budget in pieces. The enumeration the ENGINE performs
  // internally for a for-in walk is the platform's own, is not JS-owned storage here, and is NOT
  // claimed to be bounded by maxBytes. This is a bound on the observer's additional work, not a
  // heap-wide guarantee.
  //
  // Each node emits at least one byte before recursing, so the node count is bounded by the byte
  // budget; depth is capped separately because a deeply nested value would otherwise exhaust the
  // stack before the budget.
  const MAX_SERIALIZE_DEPTH = 16;
  // Returns { text } or a typed { reason }: 'oversized' when a BOUND refused it, 'unreadable'
  // when the value is not something this codebase can represent faithfully. The two are
  // different facts about the evidence and are never collapsed into one.
  const serializeWithin = (root, limit) => {
    const pieces = [];
    let used = 0, overflowed = false;
    // A caller passes 'bytes' only when it has ALREADY admitted the piece's exact UTF-8 size.
    const emit = (piece, bytes) => {
      const n = bytes === undefined ? utf8LengthWithin(piece, limit - used) : bytes;
      if (n < 0) { overflowed = true; return false; }
      used += n; pieces.push(piece); return true;
    };
    // A key or a string value: its escaped size is admitted BEFORE JSON.stringify is allowed to
    // build the escaped copy, so an over-budget string aborts the observation uncopied.
    const emitString = text => {
      const n = escapedUtf8LengthWithin(text, limit - used);
      if (n < 0) { overflowed = true; return false; }
      return emit(JSON.stringify(text), n);
    };
    const walk = (value, depth) => {
      if (depth > MAX_SERIALIZE_DEPTH) return false;
      if (value === null) return emit('null');
      const type = typeof value;
      if (type === 'string') return emitString(value);
      if (type === 'number') return Number.isFinite(value) ? emit(String(value)) : false;
      if (type === 'boolean') return emit(value ? 'true' : 'false');
      if (Array.isArray(value)) {
        if (!emit('[')) return false;
        for (let i = 0; i < value.length; i++) {
          if (i && !emit(',')) return false;
          if (!walk(value[i], depth + 1)) return false;
        }
        return emit(']');
      }
      // Anything that is not what JSON.parse produces - a Date, a Map, a boxed primitive, an
      // exotic object, a function, a symbol, a bigint, undefined - cannot be represented
      // faithfully here, so it leaves the observation unreadable rather than guessed at.
      if (type !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false;
      if (!emit('{')) return false;
      // One key at a time, in the same order Object.keys would report them - which is the order
      // JSON.stringify would serialize them - and stopping at the first key the budget cannot pay
      // for. Inherited enumerable keys are skipped, exactly as JSON serialization skips them.
      let first = true;
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        if (!first && !emit(',')) return false;
        first = false;
        if (!emitString(key)) return false;
        if (!emit(':')) return false;
        if (!walk(value[key], depth + 1)) return false;
      }
      return emit('}');
    };
    if (!walk(root, 0)) return { reason: overflowed ? 'oversized' : 'unreadable' };
    return { text: pieces.join('') };
  };
  const releaseRetained = target => {
    state.retainedBytes -= target.retainedBytes;
    state.retainedBackingBytes -= target.retainedBackingBytes;
    target.retainedBytes = 0; target.retainedBackingBytes = 0; target.text = null;
  };
  // Closing is the ONLY place an armed slot is given back, and it refuses an entry that is no
  // longer 'reading'. A timed-out or retired observation whose consumption completes LATER
  // therefore cannot resurrect either its evidence or its accounting.
  const close = (entry, next) => {
    if (entry.state !== 'reading') return;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    state.activeTaps--;
    entry.state = next;
    if (next !== 'read') { state.refusedObservations++; releaseRetained(entry); }
  };
  const admit = (entry, text) => {
    const bytes = utf8LengthWithin(text, BODY.maxBytes);
    // Over the ADMISSION ceiling: retain nothing at all rather than hold a prefix that could
    // never decode into complete evidence anyway.
    if (bytes < 0) { close(entry, 'oversized'); return; }
    // Make room within the RETENTION ceiling before holding anything new. The oldest retained
    // bodies are released first and become non-accepting evidence, which is truthful: their
    // bytes are gone, so they can no longer certify anything.
    for (const older of state.bodies) {
      if (state.retainedBytes + bytes <= BODY.maxRetainedBytes) break;
      if (older === entry || older.state !== 'read' || !older.retainedBytes) continue;
      releaseRetained(older); older.state = 'released';
    }
    if (state.retainedBytes + bytes > BODY.maxRetainedBytes) { close(entry, 'oversized'); return; }
    entry.text = text; entry.retainedBytes = bytes; entry.retainedBackingBytes = 2 * text.length;
    state.retainedBytes += entry.retainedBytes; state.retainedBackingBytes += entry.retainedBackingBytes;
    close(entry, 'read');
  };
  // Registers the NATIVE Response the application received. Nothing is read, wrapped or returned:
  // the application already has the object, and it keeps it.
  const registerBody = (pathname, response) => {
    if (!response || (typeof response !== 'object' && typeof response !== 'function')) return;
    if (state.bodies.length >= BODY.maxBodies) { state.overflow = 'body-observation-overflow'; return; }
    state.arrivals[pathname] = (state.arrivals[pathname] || 0) + 1;
    const entry = { path: pathname, ordinal: state.arrivals[pathname], generation: state.generation,
      status: typeof response.status === 'number' ? response.status : null,
      state: 'unconsumed', via: null, text: null, retainedBytes: 0, retainedBackingBytes: 0, timer: null };
    state.bodies.push(entry);
    try { watched.set(response, entry); } catch (e) { entry.state = 'unobserved'; }
  };
  // A supported consumption has STARTED. Arming costs a concurrency slot and a deadline, never a
  // read: at most maxActiveReads observations may be armed at once, so the observer's additional
  // bounded work cannot scale with however many responses happen to land.
  const arm = (entry, via) => {
    if (state.activeTaps >= BODY.maxActiveReads) { entry.state = 'unobserved'; return false; }
    state.activeTaps++;
    entry.state = 'reading'; entry.via = via;
    // Nothing of the application's is held, so this deadline releases only the observer's own
    // slot and types the observation inconclusive. The application's promise is untouched.
    entry.timer = setTimeout(() => close(entry, 'unreadable'), BODY.timeoutMs);
    return true;
  };
  // Runs in the FIRST continuation of the application's own promise, before application code can
  // see - or mutate - the value.
  const settle = (entry, extract, value) => {
    if (entry.state !== 'reading') return;
    let seen = null;
    try { seen = extract(value); } catch (e) { seen = null; }
    if (!seen || typeof seen.text !== 'string') { close(entry, (seen && seen.reason) || 'unreadable'); return; }
    admit(entry, seen.text);
  };
  const EXTRACT = {
    text: value => (typeof value === 'string' ? { text: value } : { reason: 'unreadable' }),
    json: value => serializeWithin(value, BODY.maxBytes)
  };
  const patch = (name, apply) => {
    const native = Response.prototype[name];
    if (typeof native !== 'function') return;
    const patched = function () {
      // The APPLICATION's own read, performed by the platform, returning the platform's own
      // promise.
      const result = native.apply(this, arguments);
      let entry = null;
      try { entry = watched.get(this) || null; } catch (e) { entry = null; }
      if (entry && entry.state === 'unconsumed') {
        try {
          // An OBSERVED path hands back the one chained native promise it built; every other
          // path - unsupported, unarmed, or failed to instrument - hands back the platform's own
          // promise object untouched.
          const chained = apply(entry, result);
          if (chained && typeof chained.then === 'function') return chained;
        } catch (e) { entry.state = 'unobserved'; }
      }
      return result;
    };
    try { Object.defineProperty(patched, 'name', { value: name, configurable: true }); } catch (e) { /* frozen function */ }
    try { Object.defineProperty(Response.prototype, name, { value: patched, writable: true, enumerable: false, configurable: true }); }
    catch (e) { /* a locked-down prototype leaves that path simply unobserved */ }
  };
  if (typeof Response === 'function' && Response.prototype) {
    for (const name of ['json', 'text']) patch(name, (entry, result) => {
      if (!result || typeof result.then !== 'function') { entry.state = 'unobserved'; return null; }
      if (!arm(entry, name)) return null;
      // ONE chained native promise, returned to the application in place of the platform's own.
      // It carries the SAME fulfilment value and the SAME rejection reason, and - because the
      // application receives the very promise the observer subscribed to, rather than a promise
      // the observer silently marked handled - a rejection the application drops still reaches
      // the page's global 'unhandledrejection' handler, with event.promise being the promise the
      // application itself holds. This is the PASSIVE-L2 repair: a side subscription suppressed
      // that event and with it whatever recovery the page performs in it. Exactly one promise is
      // created and exactly one is returned, so no orphan rejection is added either.
      // The observation still runs in the FIRST continuation, before application code sees the
      // value, and can never change what the application receives: a throw inside it is
      // contained, and a rejection is always re-thrown unchanged.
      return result.then(
        value => { try { settle(entry, EXTRACT[name], value); } catch (e) { entry.state = 'unobserved'; } return value; },
        reason => { try { close(entry, 'unreadable'); } catch (e) { /* the rejection still wins */ } throw reason; });
    });
    // Consumption paths this codebase does not observe are LABELLED, never read. Saying
    // "unsupported" out loud is the honest answer; inventing a second read to cover them is the
    // failure being removed.
    for (const name of ['arrayBuffer', 'blob', 'formData', 'bytes']) patch(name, entry => { entry.state = 'unsupported'; });
  }
  const fetchImpl = window.fetch;
  if (typeof fetchImpl === 'function') window.fetch = function (input) {
    try { record(input && typeof input === 'object' ? input.url : input); } catch (e) { state.overflow = 'unreadable-request-observation'; }
    const settled = fetchImpl.apply(this, arguments);
    let listing = null;
    try {
      const u = new URL(String(input && typeof input === 'object' ? input.url : input), location.href);
      if (u.origin === location.origin && LISTING.indexOf(u.pathname) >= 0) listing = u.pathname;
    } catch (e) { /* an unparseable URL is simply not observed, and then not evidence either */ }
    // Anything that is not a listing request is handed back exactly as the platform produced it.
    if (listing === null) return settled;
    const generation = state.generation;
    // ONE chained native promise, purely to learn which native Response arrived. The caller sees
    // the same fulfilment, the very same native Response object and the same rejection reason it
    // would have seen with no observer present - and, for a rejection it drops, the same global
    // 'unhandledrejection' event on the promise it actually holds (PASSIVE-L2; a side handler
    // used to suppress the failed-fetch notification). A retired generation registers nothing.
    return settled.then(response => {
      try { if (generation === state.generation) registerBody(listing, response); }
      catch (e) { state.overflow = 'unreadable-body-observation'; }
      return response;
    }, reason => { /* a failed request is transport evidence, never body evidence */ throw reason; });
  };
  const xhr = window.XMLHttpRequest;
  if (xhr && xhr.prototype && typeof xhr.prototype.open === 'function' && typeof xhr.prototype.send === 'function') {
    const open = xhr.prototype.open, send = xhr.prototype.send;
    xhr.prototype.open = function (method, url) { try { this.__ffObservedUrl = url; } catch (e) { /* frozen instance */ } return open.apply(this, arguments); };
    xhr.prototype.send = function () { try { record(this.__ffObservedUrl); } catch (e) { /* unreadable instance */ } return send.apply(this, arguments); };
  }
  state.reset = () => {
    state.generation++; state.requests = []; state.counts = {}; state.overflow = null;
    // A new search retires every body this generation registered: armed observations give back
    // their slot and their deadline, retained evidence is discarded, and nothing survives into
    // the next generation. A late completion finds a non-'reading' entry and does nothing, so it
    // can resurrect neither the evidence nor the accounting. The application's own reads, which
    // the observer never held, are untouched.
    for (const entry of state.bodies) {
      if (entry.state === 'reading') { state.activeTaps--; if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; } }
      entry.state = 'retired'; entry.text = null; entry.retainedBytes = 0; entry.retainedBackingBytes = 0;
    }
    state.bodies = []; state.arrivals = {}; state.retainedBytes = 0; state.retainedBackingBytes = 0;
  };
  // Bounded bytes with their trusted-channel coordinates. The decoded text is served only to
  // the single accepting read that decodes it; every other caller sees metadata only.
  // Exactly what these numbers say and nothing more: admitted UTF-8 bytes, their UTF-16 upper
  // bound, how many observations are armed and how many were refused at a bound - alongside the
  // configured ceilings those are measured against. There is no heap high-water claim here, and
  // the runner cgroup is not one either.
  state.bodyReport = includeText => ({ token: state.token, generation: state.generation, overflow: state.overflow,
    retainedBytes: state.retainedBytes, retainedBackingBytes: state.retainedBackingBytes,
    activeTaps: state.activeTaps, refusedObservations: state.refusedObservations,
    limits: { maxBytes: BODY.maxBytes, maxRetainedBytes: BODY.maxRetainedBytes,
      maxActiveReads: BODY.maxActiveReads, maxBodies: BODY.maxBodies, timeoutMs: BODY.timeoutMs },
    bodies: state.bodies.map(entry => ({ path: entry.path, ordinal: entry.ordinal, generation: entry.generation,
      status: entry.status, state: entry.state, via: entry.via, retainedBytes: entry.retainedBytes,
      retainedBackingBytes: entry.retainedBackingBytes,
      text: includeText && entry.state === 'read' ? entry.text : null })) });
  // The per-path counts are COMPLETE for this generation even when the bounded request list is
  // truncated, so a caller can prove the wrapper saw every request the transport monitor
  // attributed to this document.
  state.report = () => (flush(), { token: state.token, generation: state.generation, commitGen: state.commitGen,
    listingCommitGen: state.listingCommitGen, identityGen: state.identityGen, overflow: state.overflow,
    counts: { ...state.counts }, requests: state.requests.slice(-64) });
  state.signature = signature();
  window[KEY] = state;
})()`;
};
// Installed BEFORE the first navigation so no commit and no request can predate it. A page
// that cannot be instrumented leaves the observation unavailable, which is inconclusive at
// the acceptance seam - never an accepted window.
async function installRenderObservationProbe(page, limits = {}) {
  if (!page) return false;
  const source = renderObservationSource(limits || {});
  let installed = false;
  if (typeof page.addInitScript === 'function') {
    try { await page.addInitScript({ content: source }); installed = true; } catch { /* reported as unavailable */ }
  }
  if (typeof page.evaluate === 'function') {
    try { await page.evaluate(source); installed = true; } catch { /* about:blank or a closing page */ }
  }
  return installed;
}
// The page-side observer's own accounting - states, ordinals and byte counters, never the bytes.
// The single read that decodes a body takes it through observeWindowSnapshot instead, in the
// same round trip as the cards it must be compared against.
async function readListingBodyObservation(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  return page.evaluate(key => { const state = window[key]; return state && typeof state.bodyReport === 'function' ? state.bodyReport(false) : null; }, RENDER_OBSERVATION_KEY).catch(() => null);
}
// A new search retires what the previous generation's requests said about the listing, exactly
// as it retires the transport attribution generation.
async function beginRenderObservationGeneration(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  return page.evaluate(key => { const state = window[key]; if (!state || typeof state.reset !== 'function') return null; state.reset(); return state.generation; }, RENDER_OBSERVATION_KEY).catch(() => null);
}
async function readRenderObservation(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  return page.evaluate(key => { const state = window[key]; return state && typeof state.report === 'function' ? state.report() : null; }, RENDER_OBSERVATION_KEY).catch(() => null);
}
// ONE round trip for the cards AND the profile/category/challenge/section-error metadata AND
// the render generations. A transport epoch cannot detect a local-only DOM change, so the
// accepting read must not be able to straddle one: everything it compares comes from a single
// evaluation of a single document state.
// The card mapping below is deliberately identical to readRawCardsFromPage's; Playwright
// serializes each evaluated function separately, so they cannot share a closure. The
// "accepting snapshot reads exactly the cards readRawCardsFromPage reads" regression pins
// them together permanently.
async function observeWindowSnapshot(page, { handle, selector = CHALLENGE_SELECTOR, bodies = false, refusalOnly = false } = {}) {
  return page.evaluate(({ handle, selector, key, bodies, refusalOnly }) => {
    const visible = el => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const refusal = {
      challenge: [...document.querySelectorAll(selector)].some(visible),
      sectionError: ['error-private', 'error-not-found', 'error-no-content'].find(id => { const el = document.getElementById(id); return el && visible(el); }) || null
    };
    if (refusalOnly) return refusal;
    const section = document.querySelector('#profile-section');
    const name = (section && section.querySelector('.username-text') ? section.querySelector('.username-text').textContent : '') || '';
    const active = document.querySelector('#menu-wrapper .menu-item.active');
    const category = active ? active.getAttribute('data-id') : null;
    const state = window[key];
    const cards = [...document.querySelectorAll('#post-container .post-card')].map(card => {
      const media = card.querySelector('.post-image, .story-image');
      const download = card.querySelector('.content-download-btn[href]');
      const caption = card.querySelector('.post-content p')?.textContent?.trim() || null;
      const likesEl = card.querySelector('.likes-trigger');
      const commentsEl = card.querySelector('.comments-trigger');
      const dateGroup = [...card.querySelectorAll('.post-footer .icon-group')].at(-1);
      const dateText = dateGroup?.querySelector('span')?.textContent?.trim() || dateGroup?.textContent?.trim() || null;
      const shortcode = likesEl?.getAttribute('data-id') || commentsEl?.getAttribute('data-id') || card.querySelector('[data-id]')?.getAttribute('data-id') || '';
      return {
        shortcode,
        mediaType: media?.getAttribute('data-type') || 'unknown',
        href: download?.href || '',
        captionTruncated: caption,
        dateRaw: dateText,
        likes: likesEl?.querySelector('span')?.textContent?.trim() || null,
        comments: commentsEl?.querySelector('span')?.textContent?.trim() || null,
        permalink: null
      };
    });
    return {
      matched: name.replace(/^@/, '').trim().toLowerCase() === String(handle).toLowerCase(),
      text: section ? section.innerText : '',
      category: ['POSTS', 'REELS', 'STORIES', 'HIGHLIGHTS'].includes(category) ? category : null,
      ...refusal,
      cards,
      probe: state && typeof state.report === 'function' ? state.report() : null,
      // Requested ONLY by the accepting read, so a 250ms sampling loop never drags a bounded
      // body across the boundary, and so the bytes and the cards they must exhaustively match
      // always come from one evaluation of one document state.
      bodies: bodies && state && typeof state.bodyReport === 'function' ? state.bodyReport(true) : null
    };
  }, { handle, selector, key: RENDER_OBSERVATION_KEY, bodies, refusalOnly });
}
// The provider listing representation this codebase can actually READ, version 1.
//
// This is the `p`/`pc` object an authorized offline capture recorded and whose every rendered
// card was then verified tuple-by-tuple against the same capture's DOM: 12 records, one carrying
// a single `om` child, flattening to 13 cards (6 image / 7 video), with `co` === the card
// shortcode, `pd` === the card dateRaw, `vu`/`vhu` presence === the video type, and the rendered
// /media?id= identity === the REVERSE of `hu` (images) or `vhu` (videos).
//
// It is a CLOSED grammar on purpose. An unknown top-level key, an unknown item key, a missing
// required key, a non-string value or a variant the capture never showed makes the WHOLE body
// unsupported. A body that cannot be read exhaustively is a missing prerequisite - never a
// licence to certify whichever subset happened to be recognizable, which is exactly how a
// schema-free scanner promotes one familiar fragment to proof of a complete listing.
const LISTING_SCHEMA_VERSION = 1;
// 2026-12-02: `x` is a root-level boolean on the live /api/posts body. The live renderer (app.62.js)
// reads it only inside its stories-notes check (O.storiesNotes ... e?.x), never on the posts path, so it
// is admitted as an optional boolean that feeds no tuple field.
const LISTING_ROOT_KEYS = new Set(['p', 'pc', 'x']);
const LISTING_ITEM_REQUIRED = ['iu', 'hu', 'lc', 'cc', 'pd', 'c', 'id', 'co'];
// 2026-12-01: `pu` is the live renderer's optional preview image (app.62.js St(...,o.pu) only feeds
// the <img> thumbnail, never the data-src/download identity). Admitted as a bounded optional string.
const LISTING_ITEM_OPTIONAL = new Set(['vu', 'vhu', 'vc', 'om', 'pu', 'tu']);
const LISTING_DECODER_LIMITS = { maxRecords: 512, maxChildren: 64, maxTuples: 4096, maxStringLength: 8192, maxTextLength: 4194304, maxTagged: 64 };
// Code-point reversal, so a locator is reversed exactly as the page's own renderer reverses it.
function reverseLocator(value) { return [...value].reverse().join(''); }
// 2026-12-14: optional `tu` on /api/posts ROOT items (observed on every handle, 1..15 records, never on a
// carousel child). It is the tagged-users list: the live renderer (`app.75.js`) reads it only to build the
// "people tagged in this post" popover and never for the media link, shortcode or date, so no tuple field
// changes. Anything outside the observed shape is still refused: a bounded array of plain objects whose
// keys are id/u/pp (bounded strings, required), an optional bounded string `fn` (absent on some users) and an optional boolean `iv`.
const LISTING_TAGGED_KEYS = new Set(['id', 'u', 'fn', 'pp', 'iv']);
function validTaggedUsers(tu, bound) {
  if (!Array.isArray(tu) || tu.length > bound.maxTagged) return false;
  for (const rec of tu) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
    for (const key of Object.keys(rec)) if (!LISTING_TAGGED_KEYS.has(key)) return false;
    for (const key of ['id', 'u', 'pp']) {
      if (typeof rec[key] !== 'string' || rec[key].length > bound.maxStringLength) return false;
    }
    if (Object.prototype.hasOwnProperty.call(rec, 'fn') && (typeof rec.fn !== 'string' || rec.fn.length > bound.maxStringLength)) return false;
    if (Object.prototype.hasOwnProperty.call(rec, 'iv') && typeof rec.iv !== 'boolean') return false;
  }
  return true;
}
function decodeListingResponse(text, limits = {}) {
  const bound = { ...LISTING_DECODER_LIMITS, ...limits };
  // Diagnostics for an unsupported grammar: at most 8 key NAMES (short, [A-Za-z0-9_]) with the JS type of
  // their value. Never a value, never provider text.
  const keyInfo = o => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return [];
    return Object.keys(o).filter(k => /^[A-Za-z0-9_]{1,16}$/.test(k)).slice(0, 8).map(k => k + ':' + (Array.isArray(o[k]) ? 'array' : o[k] === null ? 'null' : typeof o[k]));
  };
  let probeFields = null;
  const fail = reason => ({ supported: false, reason, version: null, tuples: null, records: 0, children: 0, ...(probeFields ? { fields: probeFields } : {}) });
  if (typeof text !== 'string') return fail('unreadable-listing-body');
  if (text.length > bound.maxTextLength) return fail('listing-exceeds-decoder-bound');
  let root;
  try { root = JSON.parse(text); } catch { return fail('unparseable-listing-body'); }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return fail('unknown-listing-representation');
  for (const key of Object.keys(root)) if (!LISTING_ROOT_KEYS.has(key)) { probeFields = { where: 'root', keys: keyInfo(root), bad: key }; return fail('unknown-listing-field'); }
  if (!Array.isArray(root.p)) return fail('unknown-listing-representation');
  // `pc` is the opaque continuation cursor. It is not listing data and never becomes a tuple.
  if (Object.prototype.hasOwnProperty.call(root, 'pc') && typeof root.pc !== 'string') return fail('unknown-listing-field');
  // `x` is an optional boolean flag. Present but non-boolean is refused, so a type drift cannot pass silently.
  if (Object.prototype.hasOwnProperty.call(root, 'x') && typeof root.x !== 'boolean') { probeFields = { where: 'root', keys: keyInfo(root), bad: 'x' }; return fail('unknown-listing-field'); }
  if (root.p.length > bound.maxRecords) return fail('listing-exceeds-decoder-bound');
  const tuples = [];
  let children = 0;
  // Returns a typed reason, or null once the record has been turned into exactly one tuple.
  const readItem = (item, isChild, parentCo = null) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return 'unknown-listing-representation';
    for (const key of Object.keys(item)) {
      if (LISTING_ITEM_REQUIRED.includes(key) || LISTING_ITEM_OPTIONAL.has(key)) continue;
      probeFields = { where: isChild ? 'child' : 'item', keys: keyInfo(item), bad: key };
      return 'unknown-listing-field';
    }
    for (const key of LISTING_ITEM_REQUIRED) {
      // Captured roots and children can omit captions or engagement counts (e.g. hidden likes `lc` or
      // comments `cc`). A present field is still a bounded string; absence of any identity/date/media
      // field remains unsupported.
      if ((key === 'c' || key === 'lc' || key === 'cc') && !Object.prototype.hasOwnProperty.call(item, key)) continue;
      // 2026-10-16: the provider's live /api/posts carousel children no longer carry `id` (roots still
      // do). `id` is never read into a tuple, so a child without it loses no identity/date/media
      // evidence. A PRESENT child `id` must still be a bounded string; roots still require it.
      if ((key === 'id' || key === 'co') && isChild && !Object.prototype.hasOwnProperty.call(item, key)) continue;
      const value = item[key];
      if (typeof value !== 'string') { probeFields = { where: isChild ? 'child' : 'item', keys: keyInfo(item), bad: key }; return 'unknown-listing-field'; }
      if (value.length > bound.maxStringLength) return 'listing-exceeds-decoder-bound';
    }
    if (Object.prototype.hasOwnProperty.call(item, 'pu')) {
      if (typeof item.pu !== 'string') { probeFields = { where: isChild ? 'child' : 'item', keys: keyInfo(item), bad: 'pu' }; return 'unknown-listing-field'; }
      if (item.pu.length > bound.maxStringLength) return 'listing-exceeds-decoder-bound';
    }
    if (Object.prototype.hasOwnProperty.call(item, 'vc')) {
      if (typeof item.vc !== 'string') { probeFields = { where: isChild ? 'child' : 'item', keys: keyInfo(item), bad: 'vc' }; return 'unknown-listing-field'; }
      if (item.vc.length > bound.maxStringLength) return 'listing-exceeds-decoder-bound';
    }
    if (Object.prototype.hasOwnProperty.call(item, 'tu') && (isChild || !validTaggedUsers(item.tu, bound))) {
      probeFields = { where: isChild ? 'child' : 'item', keys: keyInfo(item), bad: 'tu' }; return 'unknown-listing-field';
    }
    const hasVu = Object.prototype.hasOwnProperty.call(item, 'vu');
    const hasVhu = Object.prototype.hasOwnProperty.call(item, 'vhu');
    if (hasVu !== hasVhu) return 'unknown-listing-field';
    // Observed video children use the same vu === vhu locator mapping as root videos.
    // Nested children remain unproven; accepting video children does not relax that boundary.
    if (isChild && Object.prototype.hasOwnProperty.call(item, 'om')) return 'unsupported-listing-variant';
    if (hasVu) {
      if (typeof item.vu !== 'string' || typeof item.vhu !== 'string') return 'unknown-listing-field';
      if (item.vu.length > bound.maxStringLength || item.vhu.length > bound.maxStringLength) return 'listing-exceeds-decoder-bound';
      // Every captured video had vu === vhu. Which variant the page renders when they DIFFER is
      // not established by that evidence, so the case stays explicitly unsupported.
      if (item.vu !== item.vhu) return 'unsupported-listing-variant';
    }
    const locator = hasVu ? item.vhu : item.hu;
    if (!locator) return 'unknown-listing-field';
    // Normalized through the SAME helper the DOM side uses, so the two identities are directly
    // comparable and a locator this codebase cannot reduce is unsupported rather than guessed.
    const identity = providerMediaIdentity(PROVIDER_ORIGIN + '/media?id=' + encodeURIComponent(reverseLocator(locator)));
    if (!identity) return 'unsupported-listing-variant';
    if (tuples.length >= bound.maxTuples) return 'listing-exceeds-decoder-bound';
    tuples.push({ shortcode: isChild && !Object.prototype.hasOwnProperty.call(item, 'co') ? parentCo : item.co, mediaIdentity: identity, mediaType: hasVu ? 'video' : 'image', dateRaw: item.pd });
    return null;
  };
  for (const item of root.p) {
    const bad = readItem(item, false);
    if (bad) return fail(bad);
    if (!Object.prototype.hasOwnProperty.call(item, 'om')) continue;
    if (!Array.isArray(item.om)) return fail('unknown-listing-field');
    if (item.om.length > bound.maxChildren) return fail('listing-exceeds-decoder-bound');
    // Flatten order is primary THEN its children, exactly as the capture rendered them.
    for (const child of item.om) {
      children++;
      const badChild = readItem(child, true, item.co);
      if (badChild) return fail(badChild);
    }
  }
  return { supported: true, reason: null, version: LISTING_SCHEMA_VERSION, tuples, records: root.p.length, children };
}
const CONTINUATION_REQUEST_PATH = '/api/posts';
const CONTINUATION_DENIAL_STATUSES = new Set([401, 403, 429]);
const LISTING_API_PATHS = new Set(['/api/posts', '/api/reels', '/api/stories', '/api/highlights']);
const CHALLENGE_SELECTOR = 'iframe[src*="captcha" i], iframe[src*="challenge" i], iframe[title*="challenge" i], .g-recaptcha, .h-captcha, #challenge-form, #cf-challenge-running, [data-captcha]';
// The provider continuation is a single POST to /api/posts with no cursor in either direction, so
// the only thing that can be observed about it is whether it was issued, whether it is still in
// flight, and whether it came back denied. That is exactly what the pagination stop decision needs:
// a window with no request at all is not evidence of a terminal boundary, a window whose request
// was answered is, and a denial must never be retried into.
// Refusal accounting and positive attribution are deliberately NOT the same scope.
// Everything the Page emits - child frames included, and traffic left over from a
// superseded document - keeps counting towards the conservative snapshot below, so a
// denial is never missed and "something is still moving" is never understated. Only
// requests the intended MAIN frame issued under the CURRENT generation may positively
// certify the DOM being read: a generation is retired by a main-frame navigation or by
// the caller announcing a new search, and a retired generation's requests can never be
// settled into the new one. Unrelated iframe traffic therefore cannot stand in for the
// main page's own listing response.
function attachContinuationRequestMonitor(page, { pathname = CONTINUATION_REQUEST_PATH, responseEvidence = null } = {}) {
  let startedCount = 0, settledCount = 0, failedCount = 0;
  const paths = {};
  let denial = null;
  const pending = new Set();
  let generationCount = 0;
  // Opt-in listing-response evidence. Off by default: every existing caller keeps exactly the
  // counters it had. This monitor records only TRUSTED TRANSPORT METADATA for each listing
  // response - path, status, issue order, settlement order, arrival order. It deliberately reads
  // no bytes: response.text()/body() transfer and decode a whole body before any size check and
  // cannot be cancelled, so they were never a bound. The bytes come from the page-side observer
  // instead - a bounded tap on the APPLICATION's own consumption, under the bounds carried here
  // - and are matched back to these receipts.
  const evidence = responseEvidence && typeof responseEvidence === 'object' ? {
    maxBytes: asPositiveIntOrDefault(responseEvidence.maxBytes, 1048576, 'responseEvidence.maxBytes'),
    maxReceipts: asPositiveIntOrDefault(responseEvidence.maxReceipts, 64, 'responseEvidence.maxReceipts'),
    timeoutMs: asPositiveIntOrDefault(responseEvidence.timeoutMs, 2000, 'responseEvidence.timeoutMs'),
    maxActiveReads: asPositiveIntOrDefault(responseEvidence.maxActiveReads, 4, 'responseEvidence.maxActiveReads'),
    maxBodies: asPositiveIntOrDefault(responseEvidence.maxBodies, 64, 'responseEvidence.maxBodies'),
    maxRetainedBytes: asPositiveIntOrDefault(responseEvidence.maxRetainedBytes, 4194304, 'responseEvidence.maxRetainedBytes')
  } : null;
  const requestGeneration = new WeakMap();
  // ISSUE order, not response order: which listing request was made last is what decides which
  // response is the current one, and a response that came back first can belong to either.
  const requestIssueSeq = new WeakMap();
  const newGeneration = () => ({ generation: ++generationCount, started: 0, settled: 0, failed: 0, paths: {}, pending: new Set(), receipts: [], receiptByRequest: new Map(), issueSeq: 0, receiptSeq: 0, finishedSeq: 0, arrivals: {}, overflow: null });
  let attributed = newGeneration();
  // A Request whose frame cannot be resolved (a worker, a detached frame) is not
  // evidence about the main document, so it is never attributed.
  const isMainFrame = request => {
    try { return typeof page?.mainFrame === 'function' && request.frame() === page.mainFrame(); } catch { return false; }
  };
  const wanted = pathname == null ? null : String(pathname).replace(/\/+$/, '');
  const matches = request => {
    try { const u = new URL(request.url()); return u.origin === PROVIDER_ORIGIN && (wanted == null ? u.pathname.startsWith('/api/') : u.pathname.replace(/\/+$/, '') === wanted); } catch { return false; }
  };
  const onRequest = request => {
    if (!matches(request)) return;
    startedCount++; pending.add(request);
    const pathname = new URL(request.url()).pathname;
    const label = ['/api/profile','/api/posts','/api/reels','/api/stories','/api/highlights'].includes(pathname) ? pathname : 'other-api';
    paths[label] = (paths[label] || 0) + 1;
    if (isMainFrame(request)) { attributed.started++; attributed.pending.add(request); attributed.paths[label] = (attributed.paths[label] || 0) + 1; requestGeneration.set(request, attributed); requestIssueSeq.set(request, ++attributed.issueSeq); }
  };
  const onSettled = request => {
    if (pending.delete(request)) settledCount++;
    if (attributed.pending.delete(request)) attributed.settled++;
    // Settlement ORDER within the generation, so a newest-issued listing response that came
    // back before an older one is visible as ambiguous rather than binding.
    const generation = requestGeneration.get(request);
    const receipt = generation ? generation.receiptByRequest.get(request) : null;
    if (receipt && !receipt.finishSeq) receipt.finishSeq = ++generation.finishedSeq;
  };
  const onFailed = request => { if (pending.has(request)) failedCount++; if (attributed.pending.has(request)) attributed.failed++; onSettled(request); };
  const onFrameNavigated = frame => { try { if (typeof page?.mainFrame === 'function' && frame === page.mainFrame()) attributed = newGeneration(); } catch { /* a page being torn down cannot certify anything */ } };
  let detached = false;
  // Refusal capture stays synchronous here, so a denial latched while a body is still decoding
  // keeps its precedence; the body read below never gates it.
  const captureEvidence = (response, request) => {
    const generation = requestGeneration.get(request);
    if (!generation || generation !== attributed) return;
    let pathname = null;
    try { pathname = new URL(request.url()).pathname; } catch { return; }
    // Only the LISTING endpoints carry a listing. Recording every /api/* response would let
    // ordinary profile or telemetry polling exhaust the receipt bound and make the evidence
    // permanently unavailable for the one response that matters.
    if (!LISTING_API_PATHS.has(pathname)) return;
    if (generation.receipts.length >= evidence.maxReceipts) { generation.overflow = 'receipt-observation-overflow'; return; }
    // ARRIVAL order within this generation and path. The page-side observer numbers the same
    // responses the same way, which is how a bounded body is matched back to the trusted
    // transport receipt it belongs to; a count that does not line up is unknown evidence.
    generation.arrivals[pathname] = (generation.arrivals[pathname] || 0) + 1;
    const receipt = { seq: requestIssueSeq.get(request) || ++generation.receiptSeq, finishSeq: 0,
      arrivalSeq: generation.arrivals[pathname], path: pathname, status: response.status() };
    generation.receipts.push(receipt);
    generation.receiptByRequest.set(request, receipt);
  };
  const onResponse = response => {
    let request;
    try { request = response.request(); } catch { return; }
    if (!matches(request)) return;
    const status = response.status();
    if (evidence && !detached) { try { captureEvidence(response, request); } catch { /* evidence is best effort; absence is inconclusive */ } }
    if (!CONTINUATION_DENIAL_STATUSES.has(status) || denial) return;
    let retryAfter = null;
    try { retryAfter = response.headers()['retry-after'] ?? null; } catch { retryAfter = null; }
    denial = { reason: 'provider denied continuation with HTTP ' + status, status, retryAt: parseRetryAfter(retryAfter) };
  };
  let attached = false;
  if (page && typeof page.on === 'function') {
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfinished', onSettled);
    page.on('requestfailed', onFailed);
    try { page.on('framenavigated', onFrameNavigated); } catch { /* stub pages need no navigation events */ }
    attached = true;
  }
  return {
    count: () => startedCount,
    snapshot: () => ({ started: startedCount, settled: settledCount, failed: failedCount, inFlight: pending.size, paths: { ...paths } }),
    // Positive attribution only: main frame, current generation. Never used for
    // refusals or for deciding that something is in flight.
    attributed: () => ({ generation: attributed.generation, started: attributed.started, settled: attributed.settled, failed: attributed.failed, inFlight: attributed.pending.size, paths: { ...attributed.paths } }),
    generation: () => attributed.generation,
    // Identity evidence for the CURRENT generation only: a retired generation's bodies say
    // nothing about the document being read now.
    receipts: () => ({ generation: attributed.generation, overflow: attributed.overflow, list: attributed.receipts.map(r => ({ seq: r.seq, finishSeq: r.finishSeq, arrivalSeq: r.arrivalSeq, path: r.path, status: r.status })) }),
    // The admitted observer bounds, so the page-side reader is installed under exactly the
    // limits this monitor's receipts were admitted under.
    evidenceLimits: () => (evidence ? { ...evidence } : null),
    // Announce a new search/category interaction: whatever the previous generation
    // observed stops being evidence about the DOM from here on.
    beginGeneration: () => { attributed = newGeneration(); return attributed.generation; },
    stop: reason => { denial ||= { reason, kind: 'request-limit', status: null, retryAt: null }; },
    inFlight: () => pending.size,
    denial: () => denial,
    detach() {
      detached = true;
      if (!attached) return;
      attached = false;
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfinished', onSettled);
      page.off('requestfailed', onFailed);
      try { page.off('framenavigated', onFrameNavigated); } catch { /* symmetric with attach */ }
      pending.clear();
      attributed.pending.clear();
    }
  };
}
async function detectContinuationDenial(page, continuationMonitor) {
  const latched = () => (typeof continuationMonitor?.denial === 'function' ? continuationMonitor.denial() : null);
  const denial = latched();
  if (denial) return denial;
  // CHALLENGE_SELECTOR is a selector list, so .first() is the first DOM match of ANY branch: a
  // hidden .g-recaptcha sitting above a visible #challenge-form would mask a live challenge.
  // Ask whether ANY match is visible, in one round trip, and fail open to "not blocked" if the
  // page cannot be evaluated at all.
  let challenged = false;
  try {
    challenged = await page.locator(CHALLENGE_SELECTOR).evaluateAll(els => els.some(el => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }));
  } catch { challenged = false; }
  // Sampling the latch only BEFORE this awaited read trusts `null` for however long the read
  // takes. A real HTTP refusal that lands inside it is the FIRST latched refusal - the monitor
  // never overwrites one - so it is re-read here SYNCHRONOUSLY, with no await in between, and
  // takes precedence over the challenge observation that was made before it.
  const during = latched();
  if (during) return during;
  if (challenged) return { reason: 'provider challenge or captcha is visible', status: null, retryAt: null };
  return null;
}
const MIN_GRACE_WINDOW_MS = 250;
const REARM_SETTLE_MS = 250;
// Retention of an ALREADY-pending render after triggers have stopped. Purely observational and
// hard-bounded: it issues no request, and it is the only thing these three constants govern.
const HALT_RETAIN_MS = 2000, HALT_RETAIN_POLL_MS = 125, HALT_RETAIN_SETTLE_MS = 300;
async function scrollLastCardCenterAndWaitForGrowth(page, beforeState, { started, maxTimeMs, growthWaitMs = 15000, settleMs = 1200, recenterEveryMs = 1000, maxRecenters = 3, targetUniqueCount = null, continuationMonitor = null, graceAttempts = 1, graceWaitMs = 4000, inFlightSettleMs = 4000, onBatchObserved = null } = {}) {
  let bestState = beforeState;
  let bestCount = beforeState.count || 0;
  let bestIds = new Set(beforeState.ids || []);
  let grew = false;
  let sawLoading = false;
  let lastGrowthAt = 0;
  let nextRecenterAt = 0;
  let recenterCount = 0;
  let waitedMs = 0;
  let graceAttemptsUsed = 0;
  let blocked = null;
  let settlementsUsed = 0;
  // One settlement extension before grace plus one per grace attempt, so the worst case stays
  // growthWaitMs + inFlightSettleMs + graceAttempts * (graceWaitMs + inFlightSettleMs), and every
  // one of those windows is still clamped by remainingTimeout(started, maxTimeMs).
  const maxSettlements = graceAttempts + 1;
  let sentinel = { sentinelIndex: null, sentinelId: null, sentinelSource: null };
  const monitorCount = () => (typeof continuationMonitor?.count === 'function' ? continuationMonitor.count() : 0);
  const latchedDenial = () => (typeof continuationMonitor?.denial === 'function' ? continuationMonitor.denial() : null);
  const requestsBefore = monitorCount();
  const continuationRequests = () => monitorCount() - requestsBefore;
  const inFlight = () => (typeof continuationMonitor?.inFlight === 'function' ? continuationMonitor.inFlight() : 0);
  // Triggering with no window left to observe the result in is a request the provider answers
  // into nothing: it costs a continuation against whatever rate budget exists and cannot report
  // what came back. remainingTimeout floors at 1, so an elapsed deadline shows up here as a
  // sub-threshold remainder rather than a negative one.
  const noWindowLeft = () => remainingTimeout(started, maxTimeMs) <= MIN_GRACE_WINDOW_MS;
  // A denial recorded at any point in this call has to survive EVERY return path, including the
  // ones that also grew: a batch can render while the next continuation is refused, and dropping
  // the denial there would let the caller trigger again into a provider that already said no.
  const decorate = state => {
    if (!blocked) blocked = latchedDenial();
    return { ...state, grew, sawLoading, waitedMs, recenterCount, ...sentinel, graceAttemptsUsed, continuationRequests: continuationRequests(), blocked, stopCause: blocked ? (blocked.kind || (blocked.status ? 'denied' : 'challenged')) : inFlight() > 0 ? 'awaiting-response' : elapsedSince(started) >= maxTimeMs ? 'deadline' : grew ? 'grew' : continuationRequests() ? 'awaiting-render' : 'no-trigger' };
  };
  // The provider hangs its pagination IntersectionObserver (rootMargin 200px) on the TOP-LEVEL
  // card of the last post, then appends that post's carousel slides as sibling .post-cards
  // after it. Centering the final DOM card parks the real sentinel several card heights above
  // the viewport, outside the observer's margin, and pagination stalls with no growth.
  //
  // installPaginationSentinelProbe marks whichever element the provider is actually observing,
  // which is authoritative and needs no inference from card markup. The two heuristics below it
  // are fail-closed fallbacks for pages where the probe was never installed (a caller driving
  // this function directly, or an attached page navigated outside our control).
  // scrollToIt=false reports the sentinel without touching the viewport, which is how a call
  // that must not trigger anything can still say which element the provider is watching.
  async function locatePaginationSentinel(scrollToIt) {
    const found = await page.evaluate(([attr, scrollToIt]) => {
      const scroll = el => { if (scrollToIt) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); };
      const cards = [...document.querySelectorAll('#post-container .post-card')];
      const idOf = card => card.querySelector('.likes-trigger[data-id], .comments-trigger[data-id], [data-id]')?.getAttribute('data-id') || '';
      const observed = document.querySelector('[' + attr + ']');
      if (observed && observed.isConnected) {
        scroll(observed);
        return { sentinelIndex: cards.indexOf(observed), sentinelId: idOf(observed) || null, sentinelSource: 'observed' };
      }
      if (!cards.length) return null;
      let index = cards.length - 1;
      const lastId = idOf(cards[index]);
      // Carousel slides inherit the parent's data-id, so the first card of the trailing same-id
      // run is that post's top-level card. Cards with no data-id at all (stories, highlight
      // stories, zero-engagement posts) carry no identity: fall back to the last card.
      if (lastId) while (index > 0 && idOf(cards[index - 1]) === lastId) index--;
      scroll(cards[index]);
      return { sentinelIndex: index, sentinelId: lastId || null, sentinelSource: lastId ? 'id-run' : 'last-card' };
    }, [PAGINATION_SENTINEL_ATTR, !!scrollToIt]);
    if (!found) return false;
    sentinel = found;
    return true;
  }
  const recenterPaginationSentinel = () => locatePaginationSentinel(true);
  // Count/post IDs do not identify a media batch. Parent retention fix preserved:
  // every poll captures media; callback/extraction failures propagate.
  async function notifyBatchObserved() {
    if (typeof onBatchObserved === 'function') return await onBatchObserved();
    return 0;
  }
  // Every scroll to the sentinel is a pagination trigger, including the in-window cadence
  // recenter: when an already-pending batch renders, the provider rebuilds its observer on the
  // new last card and the probe re-marks a DIFFERENT element, so the next recenter scrolls to an
  // element that has never intersected and fires it. Nothing may scroll into a denial or a
  // visible challenge, and a challenge found this way has to stick, because the DOM state that
  // proved it can be gone by the time the call returns.
  async function refreshBlocked() {
    if (!blocked) blocked = await detectContinuationDenial(page, continuationMonitor);
    return blocked;
  }
  // Re-centering an element that is already intersecting and unchanged produces no
  // IntersectionObserver callback, so the cadence recenters cannot by themselves wake a provider
  // observer that stayed silent on the same sentinel. A re-arm scrolls fully away first, lets the
  // browser deliver the leave, and then centers the sentinel again, which is a genuine fresh
  // enter transition.
  // Returns 'recentered' when the sentinel was genuinely re-armed, otherwise the reason it
  // refused, because those reasons are not interchangeable: a challenge, a denial or an exhausted
  // deadline really is the end of this call, but a continuation that started during the pause is
  // live work that still has to be observed.
  async function rearmPaginationSentinel() {
    const observedStillConnected = await page.evaluate(attr => {
      const observed = document.querySelector('[' + attr + ']');
      if (!observed || !observed.isConnected) return false;
      const top = document.querySelector('#post-container .post-card') || document.querySelector('#post-container') || document.body;
      if (top && typeof top.scrollIntoView === 'function') top.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
      else window.scrollTo(0, 0);
      return true;
    }, PAGINATION_SENTINEL_ATTR).catch(() => false);
    if (!observedStillConnected) return 'disconnected';
    await page.waitForTimeout(Math.min(REARM_SETTLE_MS, remainingTimeout(started, maxTimeMs)));
    // The pause is a window in which the world changes: a challenge can be rendered, a denial can
    // land, the deadline can run out, and the scroll-to-top above can itself have woken a
    // continuation. Every check that authorised this re-arm was made before that pause, so it is
    // stale, and the recenter below is a real pagination trigger. Re-check all three here rather
    // than scroll on a stale permission. refreshBlocked() latches whatever it finds, so a denial
    // or a challenge discovered in this gap still reaches the caller through decorate().
    if (await refreshBlocked()) return 'blocked';
    if (noWindowLeft()) return 'expired';
    // The scroll-to-top above is itself capable of waking the provider, so a continuation can be
    // running here that did not exist when this attempt was authorised. Refusing to recenter is
    // right -- it would race that request -- but refusing is not the same as concluding there is
    // nothing left, which is what the caller does with every other refusal.
    if (inFlight() > 0) return 'pending';
    return await recenterPaginationSentinel() ? 'recentered' : 'disconnected';
  }
  // One bounded observation window. The primary window, the in-flight settlement extension and
  // every grace window run through here, so they cannot drift apart. Returns a finished result
  // when growth settled (or the target was reached) and null when the window simply expired.
  async function runWaitWindow(windowMs, { allowRecenter = true } = {}) {
    const windowBudget = Math.max(1, Math.min(windowMs, remainingTimeout(started, maxTimeMs)));
    const deadline = Date.now() + windowBudget;
    nextRecenterAt = Date.now() + recenterEveryMs;
    while (Date.now() < deadline && elapsedSince(started) < maxTimeMs) {
      const now = Date.now();
      let haltAfterObserving = !!await refreshBlocked();
      // The guard rides the recenter path only, so it costs at most maxRecenters extra round
      // trips per window rather than one per poll tick. A denial stops the trigger, not the
      // observation: reading the DOM one more time before returning keeps a batch that really
      // did render from being reported as no growth.
      if (allowRecenter && inFlight() === 0 && continuationRequests() === 0 && now >= nextRecenterAt && recenterCount < maxRecenters) {
        if (await refreshBlocked()) haltAfterObserving = true;
        else {
          if (await recenterPaginationSentinel()) recenterCount++;
          nextRecenterAt = now + recenterEveryMs;
        }
      }
      const state = await getRenderedCardState(page);
      const stateIds = new Set(state.ids || []);
      // The provider replaces #post-container rather than appending, and a batch can be rendered
      // and replaced again inside a single window -- the caller would then never see it at all.
      // This poll already reads the card state, so hand every distinct rendering to the caller as
      // it appears. It is observation only: it never scrolls and never affects control flow.
      const mediaGrew = (await notifyBatchObserved(state)) > 0;
      const uniqueGrew = [...stateIds].some(id => !bestIds.has(id));
      const countGrew = state.count > bestCount;
      const loading = await page.locator('.loading, .spinner, [aria-busy="true"], [data-loading="true"]').count().catch(() => 0);
      sawLoading = sawLoading || loading > 0;
      if (countGrew || uniqueGrew || mediaGrew) {
        grew = true;
        lastGrowthAt = Date.now();
        bestState = state;
        bestCount = Math.max(bestCount, state.count);
        bestIds = stateIds;
        if (targetUniqueCount && bestIds.size >= targetUniqueCount && inFlight() === 0) {
          waitedMs += windowBudget - Math.max(0, deadline - Date.now());
          await refreshBlocked();
          return decorate(state);
        }
      }
      if (grew && inFlight() === 0 && loading === 0 && Date.now() - lastGrowthAt >= settleMs) {
        waitedMs += windowBudget - Math.max(0, deadline - Date.now());
        // A challenge that appeared mid-window must survive a growing return: decorate() only
        // folds in the monitor's HTTP latch, and the DOM check is the only thing that sees it.
        await refreshBlocked();
        return decorate(await getRenderedCardState(page));
      }
      if (haltAfterObserving) {
        // Stop TRIGGERS immediately - no scroll, no recenter, no request. What the provider was
        // already asked for may still be painting, though, and a batch that really did render is
        // observed data: discarding it would under-report while the refusal is reported anyway.
        // So keep OBSERVING until that render has settled or a bounded retention budget expires.
        // A single fixed sample cannot do this - it races the render - so this settles instead.
        const retainUntil = Date.now() + Math.max(1, Math.min(HALT_RETAIN_MS, remainingTimeout(started, maxTimeMs)));
        let last = await getRenderedCardState(page); await notifyBatchObserved();
        let changedAt = Date.now();
        while (Date.now() < retainUntil && elapsedSince(started) < maxTimeMs) {
          await page.waitForTimeout(Math.max(1, Math.min(HALT_RETAIN_POLL_MS, retainUntil - Date.now())));
          const next = await getRenderedCardState(page);
          await notifyBatchObserved();
          const priorIds = new Set(last.ids || []);
          if (next.count !== last.count || (next.ids || []).some(id => !priorIds.has(id))) changedAt = Date.now();
          last = next;
          // Nothing outstanding and nothing moving: the already-pending render is done.
          if (inFlight() === 0 && Date.now() - changedAt >= HALT_RETAIN_SETTLE_MS) break;
        }
        grew ||= last.count > bestCount || (last.ids || []).some(id => !bestIds.has(id));
        bestState = last;
        waitedMs += windowBudget - Math.max(0, deadline - Date.now());
        return decorate(last);
      }
      await page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now())));
    }
    waitedMs += windowBudget;
    return null;
  }
  // Settlement, never a retry: a continuation request that is still in flight has not had its
  // chance to render yet, so extend the wait rather than declaring a boundary. It triggers
  // nothing new and never spends a grace attempt, and the maxSettlements cap keeps the total
  // bounded whether the pending request predates this call or was issued by a grace re-arm.
  async function settleInFlightRequest(windowOptions = {}) {
    if (settlementsUsed >= maxSettlements || inFlight() === 0) return null;
    settlementsUsed++;
    return runWaitWindow(inFlightSettleMs, { ...windowOptions, allowRecenter: false });
  }
  // Never trigger into a denial. The opening recenter is itself a pagination trigger and the
  // monitor's denial latch outlives a single call, so a 429 recorded by an earlier page
  // iteration has to stop this one before anything is scrolled.
  if (await refreshBlocked()) return decorate(beforeState);
  // A continuation already pending on entry meets the opening recenter first, and with the
  // sentinel outside the viewport that scroll is a fresh enter transition: two requests would
  // run at once. Settle it first, with the cadence recenter suppressed so this window triggers
  // nothing, and read the sentinel without scrolling so it is still reported. The ordinary
  // opening recenter proceeds only once that request has actually been answered.
  if (inFlight() > 0) {
    await locatePaginationSentinel(false);
    const settledAtEntry = await settleInFlightRequest({ allowRecenter: false });
    if (settledAtEntry) return settledAtEntry;
    if (grew) return decorate(await getRenderedCardState(page));
    if (await refreshBlocked()) return decorate(await getRenderedCardState(page));
    // An elapsed settlement window is not evidence that the request died, and it is never
    // permission to retry. A request STILL pending here was never answered, so the opening
    // recenter would put a second continuation on the wire beside it; and an exhausted deadline
    // leaves no window to observe a trigger in. Neither needs a denial to be a reason to stop.
    // This exit runs after the denial check above, so nothing found here can hide one.
    if (inFlight() > 0 || noWindowLeft()) return decorate(await getRenderedCardState(page));
  }
  if (noWindowLeft()) return { ...decorate(beforeState), stopCause: 'deadline' };
  if (!await recenterPaginationSentinel()) return decorate(beforeState);
  recenterCount++;
  const settled = await runWaitWindow(growthWaitMs);
  if (settled) return settled;
  if (grew) return decorate(await getRenderedCardState(page));

  // The primary window ended with no growth. Before calling that a terminal boundary, spend a
  // bounded, request-aware grace budget: the production trace shows a first bounded trigger that
  // issued no continuation request at all followed by a second that returned HTTP 200 with 19
  // items, so one silent window is not evidence that the provider has nothing left.
  if (await refreshBlocked()) return decorate(await getRenderedCardState(page));

  const extended = await settleInFlightRequest();  // pre-grace settlement
  if (extended) return extended;
  if (grew) return decorate(await getRenderedCardState(page));
  if (await refreshBlocked()) return decorate(await getRenderedCardState(page));

  // Grace is deliberately narrow: only an authoritative observed sentinel that is still
  // connected, only when the monitor saw no continuation request at all in this call AND none is
  // still pending (a request that fired and produced no cards is a real boundary, and one that
  // is still running must be settled, not raced by a second trigger), and only inside the
  // global deadline.
  while (
    graceAttemptsUsed < graceAttempts
    && sentinel.sentinelSource === 'observed'
    && continuationMonitor
    && continuationRequests() === 0
    && inFlight() === 0
    && remainingTimeout(started, maxTimeMs) > MIN_GRACE_WINDOW_MS
  ) {
    if (await refreshBlocked()) break;
    graceAttemptsUsed++;
    const rearmed = await rearmPaginationSentinel();
    if (rearmed !== 'recentered') {
      // A re-arm that stood down because its own scroll-to-top started a continuation has real
      // work outstanding. Give it the same bounded, observation-only settlement the request
      // would have received had it arrived a moment earlier: it draws on the same capped
      // settlement budget, it scrolls nothing, so the no-retrigger guard is untouched, and the
      // result is reported honestly whether the batch lands or the window simply expires.
      if (rearmed === 'pending') {
        const settledAfterRearm = await settleInFlightRequest({ allowRecenter: false });
        if (settledAfterRearm) return settledAfterRearm;
        // Same evidence handling as the sibling settlement below: a challenge that appeared
        // while we waited lives only in the DOM, where decorate() cannot see it.
        await refreshBlocked();
      }
      break;
    }
    recenterCount++;
    const regrew = await runWaitWindow(graceWaitMs);
    if (regrew) return regrew;
    if (grew) break;
    // A request the re-arm just issued deserves the same bounded settlement as one that was
    // already running; without it the helper would report a boundary while its own trigger is
    // still in flight.
    const graceExtended = await settleInFlightRequest();
    if (graceExtended) return graceExtended;
    if (grew) break;
    if (await refreshBlocked()) break;
  }
  return decorate(await getRenderedCardState(page));
}
async function cleanupScrapeBrowser(page, browser) {
  if (page) await page.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
}
const PROFILE_READY_WAIT_MS = 8000;
const PROFILE_READY_POLL_MS = 250;
// /api/profile is answered independently of /api/posts, and the readiness trace shows it landing
// 1058ms after the search click for one handle and 32ms for another. A fixed 500ms sleep read the
// DOM before the response in the slow case and produced a blank profile with a null reported
// total, which downgrades an otherwise healthy section to ACTION_REQUIRED. Wait for the profile
// of the handle actually requested, bounded by the global deadline, and report honestly when it
// truly never arrives -- a missing total stays null, it is never invented.
async function waitForProfileReady(page, handle, { started, maxTimeMs, continuationMonitor = null, waitMs = PROFILE_READY_WAIT_MS } = {}) {
  const wanted = String(handle || '').replace(/^@/, '').trim().toLowerCase();
  const deadline = Date.now() + Math.max(1, Math.min(waitMs, remainingTimeout(started, maxTimeMs)));
  let last = { matched: false, hasTotal: false };
  while (Date.now() < deadline && elapsedSince(started) < maxTimeMs) {
    // A visible challenge or a latched HTTP denial ends the wait at once: no amount of waiting
    // makes a refused profile render, and that evidence has to reach the caller instead of being
    // spent as a timeout.
    const blocked = await detectContinuationDenial(page, continuationMonitor);
    if (blocked) return { ...last, ready: false, blocked };
    const seen = await page.evaluate(() => {
      const section = document.querySelector('#profile-section');
      return {
        text: section ? section.innerText : '',
        name: section?.querySelector('.username-text')?.textContent || ''
      };
    }).catch(() => ({ text: '', name: '' }));
    const shown = String(seen.name || '').replace(/^@/, '').trim().toLowerCase();
    // Readiness is the profile for the handle we asked for AND the metadata the section outcome
    // depends on. Rendered cards are the initial /api/posts response and are no evidence at all
    // that /api/profile has landed, which is exactly how the blank-profile run passed its check.
    last = { matched: !!wanted && shown === wanted, hasTotal: parseReportedTotal(seen.text) != null };
    if (last.matched && last.hasTotal) {
      // A refusal that started AND settled inside the profile read moves no boolean sampled
      // before it, and returning `blocked: null` here is how such a refusal used to disappear.
      // The profile really did render, so readiness stays truthful; the denial travels WITH it,
      // and every caller already refuses to go on while one is present - discover fails closed,
      // and the section loop records the refusal as evidence instead of attempting a tab.
      const latched = await detectContinuationDenial(page, continuationMonitor);
      return { ...last, ready: true, blocked: latched || null };
    }
    await page.waitForTimeout(Math.min(PROFILE_READY_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  const expired = await detectContinuationDenial(page, continuationMonitor);
  return { ...last, ready: false, blocked: expired || null };
}
async function extractProfileFromPage(page, handle) {
  const text = await page.locator('#profile-section').first().innerText({ timeout: 2000 }).catch(() => '');
  const username = await page.locator('#profile-section .username-text').first().innerText({ timeout: 1000 }).catch(() => '').then(v => String(v || '').replace(/^@/, '').trim() || handle);
  return { handle: username || handle, reportedPostCount: parseReportedTotal(text), rawProfileText: text ? redactSignedUrls(text) : null };
}
async function extractReportedTotalFromPage(page, timeoutMs = 2000) {
  const text = await page.locator('#profile-section, [id*=profile], [class*=profile]').first().innerText({ timeout: Math.max(1, timeoutMs) }).catch(() => '');
  return parseReportedTotal(text);
}
const SECTION_ERROR_CHECKS = [
  ['#error-private', 'BLOCKED', 'provider reports private or blocked content'],
  ['#error-not-found', 'BLOCKED', 'provider reports profile not found'],
  ['#error-no-content', 'UNAVAILABLE', null]
];
// Whether the node is showing and what it says are ONE observation. Asking the page
// twice - is it visible, then what is its text - lets the provider re-render between
// the two reads: the second read then waits out the page default timeout (30s in
// production) on a node that is already gone, and still reports that vanished node
// as a terminal section error long after the real response landed. That is the
// readiness race the full suite hit on a pending category response.
async function extractSectionError(page) {
  const seen = await page.evaluate(selectors => {
    const visible = el => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el && visible(el)) return { selector, text: String(el.innerText || el.textContent || '') };
    }
    return null;
  }, SECTION_ERROR_CHECKS.map(([selector]) => selector)).catch(() => null);
  if (!seen) return null;
  const check = SECTION_ERROR_CHECKS.find(([selector]) => selector === seen.selector);
  if (!check) return null;
  const [selector, status, defaultReason] = check;
  return { status, reason: seen.text.trim() || defaultReason || selector };
}
async function switchToCategoryTab(page, category, timeoutMs, initialPosts = false) {
  const upper = category.toUpperCase();
  const tab = page.locator('#menu-wrapper .menu-item[data-id="' + upper + '"]').first();
  if (await tab.count() === 0) return { tabPresent: false };
  const active = await tab.evaluate(el => el.classList.contains('active')).catch(() => false) || (initialPosts && category === 'posts');
  if (!active) {
    await page.evaluate(category => {
      const cards = [...document.querySelectorAll('#post-container .post-card')];
      window.__ffCategoryTransition = { category, cards, hrefs: cards.map(c => c.querySelector('.content-download-btn')?.href || '') };
    }, category);
    await tab.click({ timeout: timeoutMs });
  }
  await page.waitForTimeout(Math.min(250, Math.max(1, timeoutMs)));
  return { tabPresent: true };
}
async function waitForSectionReady(page, category, started, maxTimeMs, continuationMonitor = null) {
  let deadline = Date.now() + Math.min(8000, remainingTimeout(started, maxTimeMs));
  const pending = () => (continuationMonitor?.inFlight?.() || 0) > 0;
  const result = value => ({ ...value, transport: continuationMonitor?.snapshot?.() || null });
  // A boolean sampled on one side of the read answers only half the question. Sampling
  // "pending" BEFORE the read catches a response that settles during it; sampling it
  // AFTER catches one that starts during it; neither sees a response that started AND
  // finished inside the same read, which leaves the counters moved but both booleans
  // false. The transport epoch - the started/settled/failed/inFlight counters read as
  // one value - is what actually says "nothing moved while I was looking".
  // Counters alone do not describe the DOCUMENT an observation came from. A real main-frame
  // navigation retires the document without moving a single counter when neither document
  // issues an API request, and the retired document's absence then reads as quiet. The epoch
  // therefore carries the attribution generation and the attributed counters as well, so any
  // observation that straddles a navigation or a new search generation is discarded.
  const epoch = () => {
    const t = typeof continuationMonitor?.snapshot === 'function' ? continuationMonitor.snapshot() : null;
    if (!t) return 'no-transport-evidence';
    const n = value => (Number.isFinite(value) ? value : 0);
    const generation = typeof continuationMonitor?.generation === 'function' ? continuationMonitor.generation() : 0;
    const a = typeof continuationMonitor?.attributed === 'function' ? continuationMonitor.attributed() : null;
    const attributed = a ? n(a.started) + '/' + n(a.settled) + '/' + n(a.failed) + '/' + n(a.inFlight) : '-';
    return n(generation) + '|' + attributed + '|' + n(t.started) + '/' + n(t.settled) + '/' + n(t.failed) + '/' + n(t.inFlight);
  };
  // Every return of this function passes through here. A positively observed refusal dominates
  // the answer whether it was latched before the loop, during an awaited DOM read, or between
  // two reads of the same iteration: no return path may hand back cards, highlights or an
  // ordinary terminal error once the provider has refused.
  // Returns null when the classification did not survive its own final guard, which means the
  // caller must re-observe rather than return it.
  const settle = async (value, classifiedEpoch) => {
    // A latched HTTP refusal AND a challenge that became visible during the read: the codebase
    // treats both as the provider refusing, so both dominate the return. If the page cannot be
    // read at all, the latched transport denial still stands.
    const latched = await detectContinuationDenial(page, continuationMonitor)
      .catch(() => (typeof continuationMonitor?.denial === 'function' ? continuationMonitor.denial() : null));
    if (latched) return result({ kind: 'blocked', blocked: latched });
    // This guard is ITSELF an awaited DOM read, so it is one more seam a navigation can cross.
    // A classification validated before it describes a document that may already be retired, and
    // a retired document's absence, cards or highlights are not an answer about this one. The
    // sample is discarded and re-observed inside the ORIGINAL deadline - no extra grace, no extra
    // provider request. Only a positively latched refusal above may still answer immediately.
    if (classifiedEpoch !== undefined && epoch() !== classifiedEpoch) return null;
    return result(value);
  };
  // A discarded sample re-arms the bounded observation window rather than burning it.
  const rearm = () => { deadline = Date.now() + Math.min(8000, remainingTimeout(started, maxTimeMs)); };
  while (Date.now() < deadline && elapsedSince(started) < maxTimeMs) {
    const blocked = await detectContinuationDenial(page, continuationMonitor);
    if (blocked) return result({ kind: 'blocked', blocked });
    // Observe the SAME live request without a search/tab/scroll retry. Settlement
    // receives a bounded render grace; the caller deadline always remains hard.
    const beforePending = pending(), beforeEpoch = epoch();
    const err = await extractSectionError(page);
    const afterPending = pending(), afterEpoch = epoch();
    // An ORDINARY terminal classification ("this section has no content") is a claim
    // about a quiet page: nothing pending on either side of the atomic read, and an
    // unmoved epoch across it. A positively observed refusal (BLOCKED) is a claim about
    // the provider and still answers immediately, exactly as a latched denial does.
    const quiet = !beforePending && !afterPending && beforeEpoch === afterEpoch;
    if (!quiet) rearm();
    if (err && (quiet || err.status === 'BLOCKED')) {
      const settled = await settle({ kind: 'error', ...err }, afterEpoch);
      if (settled) return settled;
      rearm();
      continue;
    }
    if (category === 'highlights') {
      const highlightsEpoch = epoch();
      const count = await page.locator('#highlights-container .highlight').count().catch(() => 0);
      if (count > 0 && !pending() && epoch() === highlightsEpoch) {
        const settled = await settle({ kind: 'highlights' }, highlightsEpoch);
        if (settled) return settled;
        rearm();
        continue;
      }
    }
    const cardsEpoch = epoch();
    const cards = await page.locator('#post-container .post-card').count().catch(() => 0);
    if (cards > 0) {
      const bound = await page.evaluate(category => {
        const transition = window.__ffCategoryTransition;
        if (!transition || transition.category !== category) return true;
        const selected = document.querySelector('#menu-wrapper .menu-item.active');
        if (![category, transition.parentCategory].includes(selected?.getAttribute('data-id')?.toLowerCase())) return false;
        const cards = [...document.querySelectorAll('#post-container .post-card')];
        return cards.length > 0 && cards.every(card => { const oldIndex = transition.cards.indexOf(card); return oldIndex < 0 || (card.querySelector('.content-download-btn')?.href || '') !== transition.hrefs[oldIndex]; });
      }, category);
      // Counting the cards and proving they belong to this category are two awaited reads: the
      // listing may only be accepted if the epoch held across both of them.
      if (bound && !pending() && epoch() === cardsEpoch) {
        const settled = await settle({ kind: 'cards' }, cardsEpoch);
        if (settled) return settled;
        rearm();
        continue;
      }
    }
    // A transition during the card reads is the same evidence as one during the error read: the
    // sample is discarded and the bounded observation window is re-armed rather than burnt.
    if (epoch() !== cardsEpoch) rearm();
    await page.waitForTimeout(Math.min(200, Math.max(1, remainingTimeout(started, maxTimeMs))));
  }
  return await settle({ kind: pending() ? 'awaiting-response' : 'missing-observation', deadlineReached: elapsedSince(started) >= maxTimeMs });

}
// The provider re-renders #post-container in place rather than appending forever: the posts trace
// shows 22 -> 56 -> 83 -> 22 cards across three steps with every request answered 200. Reading the
// cards is therefore separate from turning them into items, so a scan can retain each batch as it
// is observed instead of keeping only whatever DOM happens to be last.
async function readRawCardsFromPage(page) {
  return page.locator('#post-container .post-card').evaluateAll(cards => cards.map(card => {
    const media = card.querySelector('.post-image, .story-image');
    const download = card.querySelector('.content-download-btn[href]');
    const caption = card.querySelector('.post-content p')?.textContent?.trim() || null;
    const likesEl = card.querySelector('.likes-trigger');
    const commentsEl = card.querySelector('.comments-trigger');
    const dateGroup = [...card.querySelectorAll('.post-footer .icon-group')].at(-1);
    const dateText = dateGroup?.querySelector('span')?.textContent?.trim() || dateGroup?.textContent?.trim() || null;
    const shortcode = likesEl?.getAttribute('data-id') || commentsEl?.getAttribute('data-id') || card.querySelector('[data-id]')?.getAttribute('data-id') || '';
    return {
      shortcode,
      mediaType: media?.getAttribute('data-type') || 'unknown',
      href: download?.href || '',
      captionTruncated: caption,
      dateRaw: dateText,
      likes: likesEl?.querySelector('span')?.textContent?.trim() || null,
      comments: commentsEl?.querySelector('span')?.textContent?.trim() || null,
      permalink: null
    };
  }));
}
function extractItemsFromRawCards(raw, options = {}) {
  const norm = normalizeItems(raw, { category: options.category || 'posts', mediaTypes: options.mediaTypes || DEFAULT_MEDIA_TYPES, highlightGroup: options.highlightGroup || null });
  return { items: norm.items, reportedTotal: options.reportedTotal ?? null, uniquePostCount: norm.uniquePostCount, noGrowth: !!options.noGrowth, hitLimit: !!options.hitLimit };
}
async function extractItemsFromPage(page, maybeOptions = {}, maybeFlags = {}) {
  let options = {};
  if (typeof maybeOptions === 'number') options = { reportedTotal: maybeOptions, ...maybeFlags };
  else options = maybeOptions || {};
  return extractItemsFromRawCards(await readRawCardsFromPage(page), options);
}
// Signed media URLs rotate between renders, so the raw href cannot be the identity of a slide.
// The provider media id is a locator fingerprint, NOT a cross-run byte identity; keeping the observable card in
// the key means genuinely distinct slides of the same post stay distinct rather than collapsing.
// Persist this sanitized observation key, never the locator. Cross-run equivalence of
// changed keys requires independently verified scoped bytes; encounter order is not proof.
function providerMediaFingerprint(href) {
  const identity = providerMediaIdentity(href);
  return identity ? sha256(identity) : null;
}
function providerMediaIdentity(href) {
  if (typeof href !== 'string' || !href) return null;
  try {
    const u = new URL(href);
    const ids = u.searchParams.getAll('id');
    if (u.protocol !== 'https:' || u.hostname !== 'instacognito.com' || u.port || u.username || u.password || u.pathname !== '/media' || u.hash || ids.length !== 1) return null;
    const id = ids[0];
    if (!id || id.length > 8192 || [...id].some(c => c.trim() === "" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return null;
    return '/media?id=' + id;
  } catch { return null; }
}
function rawCardIdentity(card) {
  const fingerprint = providerMediaFingerprint(card.href);
  return fingerprint ? JSON.stringify([card.shortcode || null, fingerprint])
    : JSON.stringify([card.shortcode || null, null, card.mediaType || null]);
}
async function scrapeCardSection(page, { category, mediaTypes, reportedTotal, started, maxTimeMs, maxPages, continuationMonitor = null, resumeTargets = null, onDiscoveryBatch = null, slicePages = 12, sliceTimeMs = 180000, maxObservedMedia = 100000, targetAliases = {}, requireTerminal = false, stopWhenTargetsObserved = false, targetPosts = [], resumeBySlot = false }) {
  const accumulated = new Map(), posts = new Set(), discoveredIds = new Set();
  let blocked = null, stopCause = 'page-limit', steps = 0, slice = 1, sliceStarted = Date.now(), sliceStep = 0, generation = 0;
  let finalState = null, activeStep = false;
  const observedAt = new Date().toISOString();
  await discovery.installCapture(page);
  const checkpoint = async (items = []) => {
    if (onDiscoveryBatch) await onDiscoveryBatch({ items, stopCause, frontier: { category, pages: steps + (activeStep ? 1 : 0), slice, generation, elapsedMs: elapsedSince(started), uniquePostCount: posts.size, uniqueMediaIdentityCount: discoveredIds.size, pendingRequests: continuationMonitor?.inFlight?.() || 0, lastSettled: !(continuationMonitor?.inFlight?.() > 0) } });
  };
  const retainVisibleBatch = async () => {
    const captured = await discovery.drainCapture(page);
    generation = captured.generation;
    const batches = [...captured.batches.filter(b => !b.category || b.category === category), { cards: await readRawCardsFromPage(page), observedAt: new Date().toISOString() }];
    const changed = new Map();
    for (const batch of batches) {
      const batchPostCounts = new Map();
      const batchCards = [];
      const batchSeenFingerprints = new Set();
      for (const card of batch.cards) {
        const fp = providerMediaFingerprint(card.href);
        const fk = fp ? (card.shortcode || '') + '|' + fp : null;
        if (fk && batchSeenFingerprints.has(fk)) continue;
        if (fk) batchSeenFingerprints.add(fk);
        batchCards.push(card);
        if (card.shortcode) batchPostCounts.set(card.shortcode, (batchPostCounts.get(card.shortcode) || 0) + 1);
      }
      // Instagram carousels have at most 20 slides. When the provider appends a fresh generation of an
      // already-rendered post into #post-container before removing the prior nodes, one DOM snapshot contains
      // N copies of the same carousel (e.g. 2x18 = 36 or 3x11 = 33). If resumeBySlot is active and a post has
      // already been observed with a smaller slideCount (<= 20) that divides the snapshot count, fold the
      // snapshot back into that single-generation slideCount and keep the newest generation's cards.
      if (resumeBySlot) {
        for (const [sc, count] of batchPostCounts.entries()) {
          let baseCount = null;
          for (const prev of accumulated.values()) {
            if (prev.shortcode === sc && Number.isInteger(prev.slideCount) && prev.slideCount > 0 && prev.slideCount <= 20) {
              baseCount = baseCount == null ? prev.slideCount : Math.min(baseCount, prev.slideCount);
            }
          }
          if (baseCount && count > baseCount && count % baseCount === 0) {
            batchPostCounts.set(sc, baseCount);
          } else if (!baseCount && count > 20) {
            for (let d = 2; d <= 5; d++) {
              if (count % d === 0 && (count / d) <= 20) { batchPostCounts.set(sc, count / d); break; }
            }
          }
        }
      }
      const batchNextIdx = new Map();
      for (const card of batchCards) {
        const sc = card.shortcode || null;
        let batchCarouselIndex = Number.isInteger(card.carouselIndex) ? card.carouselIndex : undefined;
        let batchSlideCount = Number.isInteger(card.slideCount) ? card.slideCount : undefined;
        if (sc && batchCarouselIndex === undefined) {
          const effCount = batchPostCounts.get(sc) || 1;
          const rawIdx = batchNextIdx.get(sc) || 0;
          batchNextIdx.set(sc, rawIdx + 1);
          batchCarouselIndex = resumeBySlot ? (rawIdx % effCount) : rawIdx;
          batchSlideCount = effCount;
        }
        const key = rawCardIdentity(card), prior = accumulated.get(key);
        // Compare observable fields, not polling timestamps. Work is proportional to rendered
        // batches, not the size of the accumulated profile. Preserve metadata provenance on
        // locator-only refresh while replacing the in-memory locator on every actual change.
        const signature = JSON.stringify([card.shortcode, card.href, card.mediaType, card.dateRaw, card.captionTruncated, card.likes, card.comments]);
        if (prior && prior.observationSignature === signature) continue;
        const meta = JSON.stringify([card.dateRaw, card.captionTruncated, card.likes, card.comments]);
        const next = { ...card, ...(batchCarouselIndex !== undefined ? { carouselIndex: batchCarouselIndex } : {}), ...(batchSlideCount !== undefined ? { slideCount: batchSlideCount } : {}),
          observationSignature: signature, observedAt: batch.observedAt,
          locatorObservedAt: prior?.href === card.href ? prior.locatorObservedAt : batch.observedAt,
          metadataProvenance: prior?.metadataSignature === meta ? prior.metadataProvenance : { source: 'supported-ui', category, observedAt: batch.observedAt, dateRaw: card.dateRaw || null, captionTruncated: card.captionTruncated || null }, metadataSignature: meta };
        accumulated.set(key, next); changed.set(key, next);
        if (card.shortcode) posts.add(card.shortcode);
      }
    }
    if (accumulated.size > maxObservedMedia) throw new ArchiveError('RESOURCE_BUDGET', 'discovery identity ceiling reached');
    const items = normalizeItems([...changed.values()], { category, mediaTypes: DEFAULT_MEDIA_TYPES, dedupeSlotPositions: !!resumeBySlot }).items;
    for (const item of items) if (item.stableId) { discoveredIds.add(item.stableId); for (const alias of targetAliases[item.stableId] || []) discoveredIds.add(alias); }
    // RETENTION above, EMISSION below, and they are not the same operation. Everything above is
    // in-memory observation that the final record reports honestly: a batch that really did
    // render from traffic the provider was ALREADY asked for is observed data, and discarding it
    // would under-report while the refusal is reported anyway. Handing it to onDiscoveryBatch is
    // something else entirely - a checkpoint into the durable discovery ledger, i.e. this scan
    // claiming fresh ground after the provider already said no.
    //
    // So the FINAL validation sits here, synchronous and after the last await, exactly as
    // scrapeHighlightsSection's does: a refusal latched anywhere up to this instant keeps the
    // batch inside this function. Nothing may reopen the race between validating and emitting.
    // An EMPTY terminal-evidence checkpoint is a separate concern and stays allowed; only a
    // nonempty item batch is withheld.
    const latchedNow = typeof continuationMonitor?.denial === 'function' ? continuationMonitor.denial() : null;
    if (items.length && !latchedNow) await checkpoint(items);
    if (captured.gap) throw new ArchiveError('OBSERVATION_GAP', captured.gap);
    return items.length;
  };
  try {
    await retainVisibleBatch();
    let stagnantMediaSteps = 0;
    while (steps < maxPages) {
      blocked = await detectContinuationDenial(page, continuationMonitor);
      if (blocked) { stopCause = blocked.kind || (blocked.status ? 'denied' : 'challenged'); break; }
      if (elapsedSince(started) >= maxTimeMs) { stopCause = continuationMonitor?.inFlight?.() ? 'awaiting-response' : 'deadline'; break; }
      const pending = continuationMonitor?.inFlight?.() > 0;
      const scopedTargets = [...(resumeTargets || [])].filter(id => (VALID_CATEGORIES.find(c => id.startsWith(c + '__')) || 'posts') === category);
      if (!pending && stopWhenTargetsObserved && (scopedTargets.length || targetPosts.length) && scopedTargets.every(id => discoveredIds.has(id)) && targetPosts.every(id => posts.has(id))) { stopCause = 'targets-observed'; break; }
      // Advertised coverage is useful evidence, but a production full-history scan still
      // needs explicit provider terminal UI; synthetic selected-item callers keep their gate.
      if (!pending && !requireTerminal && discoveryCoverageSatisfied({ category, reportedTotal, uniquePostCount: posts.size, resumeTargets, discoveredIds })) { stopCause = 'coverage-satisfied'; break; }
      const sectionError = typeof page.on === 'function' ? await extractSectionError(page) : null;
      if (!pending && sectionError?.status === 'UNAVAILABLE') { stopCause = 'terminal-ui'; break; }
      if (sectionError?.status === 'BLOCKED') { blocked = { reason: sectionError.reason, kind: 'denied', status: null }; stopCause = 'denied'; break; }
      const before = await getRenderedCardState(page);
      finalState = before;
      if (!before.count && !pending) {
        const terminal = typeof page.on === 'function' ? await extractSectionError(page) : null;
        stopCause = terminal?.status === 'UNAVAILABLE' ? 'terminal-ui' : 'missing-observation'; break;
      }
      if (sliceStep >= slicePages || Date.now() - sliceStarted >= sliceTimeMs) {
        stopCause = 'slice-boundary'; await checkpoint(); slice++; sliceStep = 0; sliceStarted = Date.now();
      }
      const helperBudget = Math.min(maxTimeMs, elapsedSince(started) + Math.max(1, sliceTimeMs - (Date.now() - sliceStarted)));
      activeStep = !pending;
      const mediaBeforeStep = discoveredIds.size;
      const after = await scrollLastCardCenterAndWaitForGrowth(page, before, { started, maxTimeMs: helperBudget, continuationMonitor, maxRecenters: 1, onBatchObserved: retainVisibleBatch });
      finalState = after;
      await retainVisibleBatch();
      blocked = after.blocked;
      stopCause = after.stopCause;
      if (blocked) break;
      // A bounded helper is not a controller deadline. Keep observing the SAME inflight
      // request across slices, without consuming a new page or issuing another trigger.
      if (stopCause === 'awaiting-response' || (stopCause === 'deadline' && elapsedSince(started) < maxTimeMs)) { await checkpoint(); continue; }
      activeStep = false; steps++; sliceStep++;
      await checkpoint();
      if (resumeBySlot) {
        if (discoveredIds.size === mediaBeforeStep) {
          if (++stagnantMediaSteps >= 2) { stopCause = 'no-trigger'; break; }
        } else {
          stagnantMediaSteps = 0;
        }
        if (steps < maxPages && elapsedSince(started) < maxTimeMs) {
          await page.waitForTimeout(Math.min(2500, Math.max(1, remainingTimeout(started, maxTimeMs))));
        }
      }
      if (!after.grew) {
        // An answered request may commit DOM later. Observe without scrolling for the rest
        // of the slice. Never infer exhaustion from a silent/unchanged response.
        if (stopCause === 'awaiting-render') {
          const end = Math.min(started + maxTimeMs, Date.now() + Math.min(4000, sliceTimeMs));
          let changed = false;
          while (Date.now() < end) {
            blocked = await detectContinuationDenial(page, continuationMonitor); if (blocked) break;
            if (await retainVisibleBatch()) { changed = true; break; }
            await page.waitForTimeout(Math.min(250, end - Date.now()));
          }
          if (changed && !blocked) continue;
        }
        break;
      }
    }
    if (steps >= maxPages && !blocked) stopCause = 'page-limit';
    if (!blocked) blocked = await detectContinuationDenial(page, continuationMonitor);
    if (blocked) stopCause = blocked.kind || (blocked.status ? 'denied' : 'challenged');
    if (elapsedSince(started) >= maxTimeMs && !blocked) stopCause = continuationMonitor?.inFlight?.() ? 'awaiting-response' : 'deadline';
    await checkpoint();
  } catch (err) {
    stopCause = err.code === 'OBSERVATION_GAP' ? 'observation-gap' : 'observation-error';
    // Do not swallow a failed durable write; the last acknowledged checkpoint survives.
    try { await checkpoint(); } catch {}
    err.code ||= 'OBSERVATION_ERROR'; err.details = { ...(err.details || {}), stopCause, retainedMediaCount: accumulated.size, category };
    throw err;
  }
  const norm = normalizeItems([...accumulated.values()], { category, mediaTypes, dedupeSlotPositions: !!resumeBySlot });
  const hitLimit = !['terminal-ui', 'coverage-satisfied'].includes(stopCause);
  const status = category === 'posts' && reportedTotal == null ? 'ACTION_REQUIRED' : hitLimit ? 'PARTIAL' : norm.items.length ? 'COMPLETE' : 'UNAVAILABLE';
  return makeSectionRecord({ category, status, reason: blocked ? 'provider denied continuation: ' + blocked.reason : stopCause, tabPresent: true, itemCount: norm.items.length, mediaTypeFilterApplied: mediaTypes,
    evidence: { source: '#post-container .post-card', stopCause, terminalEvidence: stopCause === 'terminal-ui' ? '#error-no-content visible' : null, slices: slice, pages: steps, generation, transport: continuationMonitor?.snapshot?.() || null, resources: discovery.resourceSnapshot(), lastRenderedCount: finalState?.count ?? null,
      scan: { rawUniquePostCount: posts.size, uniqueMediaIdentityCount: [...accumulated.values()].filter(i => providerMediaFingerprint(i.href)).length, selectedMediaIdentityCount: norm.items.filter(i => i.providerMediaFingerprint).length, matchedTargetIds: [...(resumeTargets || [])].filter(id => discoveredIds.has(id)), matchedTargetPosts: targetPosts.filter(id => posts.has(id)) }, advertised: { category, count: reportedTotal, observedAt }, blocked },
    items: norm.items, reportedTotal, noGrowth: false, hitLimit, uniquePostCount: posts.size });
}
async function scrapeHighlightsSection(page, { mediaTypes, started, maxTimeMs, onDiscoveryBatch = null, continuationMonitor = null }) {
  const tiles = page.locator('#highlights-container .highlight');
  const count = await tiles.count().catch(() => 0);
  if (!count) return makeSectionRecord({ category: 'highlights', status: 'UNAVAILABLE', reason: 'provider exposed no highlight groups', tabPresent: true, itemCount: 0, mediaTypeFilterApplied: mediaTypes, evidence: { source: '#highlights-container .highlight' }, items: [] });
  const allItems = [];
  // A refusal observed anywhere in this loop - including inside the LAST group's readiness,
  // where there is no next iteration to recover it - must leave the scan holding the blocked
  // evidence, and must not let an already-extracted batch reach the caller afterwards.
  const denied = (blocked, stopCause) => makeSectionRecord({ category: 'highlights', status: 'PARTIAL', hitLimit: true, reason: blocked.reason, tabPresent: true, itemCount: allItems.length, mediaTypeFilterApplied: mediaTypes, evidence: { blocked, stopCause, source: '#highlights-container .highlight + #post-container .post-card' }, items: allItems });
  for (let i = 0; i < count; i++) {
    if (elapsedSince(started) >= maxTimeMs) break;
    const blocked = await detectContinuationDenial(page, continuationMonitor);
    if (blocked) return denied(blocked, 'denied');
    const title = await tiles.nth(i).locator('span').first().innerText().catch(() => '') || 'highlight-' + (i + 1);
    await page.evaluate(() => { const cards = [...document.querySelectorAll('#post-container .post-card')]; window.__ffCategoryTransition = { category: 'stories', parentCategory: 'highlights', cards, hrefs: cards.map(c => c.querySelector('.content-download-btn')?.href || '') }; });
    await tiles.nth(i).click({ timeout: remainingTimeout(started, maxTimeMs) });
    const ready = await waitForSectionReady(page, 'stories', started, maxTimeMs, continuationMonitor);
    if (ready.kind === 'blocked') return denied(ready.blocked, 'denied-during-group-readiness');
    if (ready.kind !== 'cards') break;
    const deniedDuringGroup = await detectContinuationDenial(page, continuationMonitor);
    if (deniedDuringGroup) return denied(deniedDuringGroup, 'denied-during-group-readiness');
    const generationBeforeBatch = typeof continuationMonitor?.generation === 'function' ? continuationMonitor.generation() : null;
    const extracted = await extractItemsFromPage(page, { category: 'highlights', mediaTypes, highlightGroup: title });
    const deniedBeforeBatch = await detectContinuationDenial(page, continuationMonitor);
    if (deniedBeforeBatch) return denied(deniedBeforeBatch, 'denied-before-batch');
    // FINAL validation, synchronous and after the last await, so nothing can reopen the race
    // between validating and actually emitting. A refusal latched anywhere up to this instant
    // keeps the batch inside this function; the blocked evidence is still returned.
    const latchedNow = typeof continuationMonitor?.denial === 'function' ? continuationMonitor.denial() : null;
    if (latchedNow) return denied(latchedNow, 'denied-before-batch');
    // Same boundary, same question for the document: a batch extracted from a retired generation
    // is not evidence about this one and must not reach the discovery ledger.
    if (generationBeforeBatch != null && typeof continuationMonitor?.generation === 'function'
      && continuationMonitor.generation() !== generationBeforeBatch) break;
    allItems.push(...extracted.items);
    if (onDiscoveryBatch) await onDiscoveryBatch({ items: extracted.items, stopCause: 'visible-highlight-group', frontier: { category: 'highlights', pages: i + 1, elapsedMs: elapsedSince(started), lastSettled: true } });
  }
  const finalDenial = await detectContinuationDenial(page, continuationMonitor);
  if (finalDenial) return denied(finalDenial, 'denied');
  return makeSectionRecord({ category: 'highlights', status: 'PARTIAL', hitLimit: true, reason: 'visible highlight groups do not prove deep-history traversal', tabPresent: true, itemCount: allItems.length, mediaTypeFilterApplied: mediaTypes, evidence: { source: '#highlights-container .highlight + #post-container .post-card' }, items: allItems });
}
async function scrapeWithPlaywright({ handle, maxPages, maxTimeMs, browserExecutable, browserChannel, attachCdp, categories = DEFAULT_CATEGORIES, mediaTypes = DEFAULT_MEDIA_TYPES, resumeTargets = null, onDiscoveryBatch = null, slicePages = 12, sliceTimeMs = 180000, maxObservedMedia = 100000, targetAliases = {}, requireTerminal = true, consumeScan = null, stopWhenTargetsObserved = false, targetPosts = [], resumeBySlot = false }) {
  if (attachCdp) {
    const u = new URL(attachCdp);
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) throw new ArchiveError('BAD_CDP', 'CDP attach must be explicit loopback http://127.0.0.1:<port>');
  }
  const { chromium } = await require('playwright');
  let browser, page, continuationMonitor = null;
  const started = Date.now();
  try {
    if (attachCdp) { browser = await chromium.connectOverCDP(attachCdp, { timeout: remainingTimeout(started, maxTimeMs) }); page = await browser.newPage(); }
    else { browser = await chromium.launch({ headless: true, executablePath: browserExecutable, channel: browserChannel, timeout: remainingTimeout(started, maxTimeMs) }); page = await browser.newPage(); }
    page.setDefaultTimeout(remainingTimeout(started, maxTimeMs));
    // Attached before the first navigation so no continuation request can be missed.
    continuationMonitor = attachContinuationRequestMonitor(page, { pathname: null });
    let forwardedContentRequests = 0;
    await page.route(PROVIDER_ORIGIN + '/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname !== '/api/profile') {
        if (forwardedContentRequests >= maxPages) { continuationMonitor.stop('request-limit'); await route.abort('blockedbyclient'); return; }
        forwardedContentRequests++;
      }
      await route.fallback();
    });
    await page.goto(PROVIDER_PHOTO_URL, { waitUntil: 'domcontentloaded', timeout: remainingTimeout(started, maxTimeMs) });
    // Must run after navigation and before the search click: the provider only builds its
    // pagination observer once results render, so this is the last safe moment to wrap it.
    await installPaginationSentinelProbe(page);
    await discovery.installCapture(page);
    await page.fill('input#search-input', handle, { timeout: remainingTimeout(started, maxTimeMs) });
    await page.click('button#download-btn', { timeout: remainingTimeout(started, maxTimeMs) });
    const scan = await scanReadyProfilePage(page, { handle, maxPages, maxTimeMs, categories, mediaTypes, started, continuationMonitor, resumeTargets, onDiscoveryBatch, slicePages, sliceTimeMs, maxObservedMedia, targetAliases, requireTerminal, stopWhenTargetsObserved, targetPosts, resumeBySlot });
    if (!consumeScan) return scan;
    let remainingPages = Math.max(0, maxPages - scan.sections.reduce((n,s) => n + (s.evidence?.pages || 0), 0));
    return await consumeScan(scan, {
      browserVersion: browser.version(),
      refresh: async (targets, budgetMs) => {
        const denial = await detectContinuationDenial(page, continuationMonitor);
        if (denial) return { items: [], blocked: denial, stopCause: 'denied' };
        if (remainingPages <= 0 || forwardedContentRequests >= maxPages || budgetMs <= 250) return { items: [], blocked: null, stopCause: 'replay-budget' };
        const replayStarted = Date.now();
        await page.evaluate(() => { const cards = [...document.querySelectorAll('#post-container .post-card')]; window.__ffCategoryTransition = { category: 'posts', cards, hrefs: cards.map(c => c.querySelector('.content-download-btn')?.href || '') }; });
        await discovery.resetCapture(page, 'posts');
        await page.fill('input#search-input', handle, { timeout: budgetMs });
        await page.click('button#download-btn', { timeout: remainingTimeout(replayStarted, budgetMs) });
        // Search readiness must not accept old cards/profile while the new response is pending.
        await page.waitForTimeout(Math.min(250, remainingTimeout(replayStarted, budgetMs)));
        const replay = await scanReadyProfilePage(page, { handle, maxPages: remainingPages, maxTimeMs: budgetMs, categories, mediaTypes, started: replayStarted, continuationMonitor, resumeTargets: targets, onDiscoveryBatch, slicePages, sliceTimeMs, maxObservedMedia, requireTerminal: false, stopWhenTargetsObserved: true });
        remainingPages -= replay.sections.reduce((n,s) => n + (s.evidence?.pages || 0), 0);
        return { items: replay.sections.flatMap(s => s.items || []), blocked: replay.sections.find(s => s.evidence?.blocked)?.evidence.blocked || null, stopCause: replay.sections.map(s => s.evidence?.stopCause).join(',') };
      }
    });
  } finally {
    if (continuationMonitor) continuationMonitor.detach();
    await cleanupScrapeBrowser(page, browser);
  }
}
// Everything the scan does once the search has been submitted. Split out so it can be exercised
// against a page whose provider responses are controlled, which is the only way to test the
// readiness gate and the section loop together without a live provider.
async function scanReadyProfilePage(page, { handle, maxPages, maxTimeMs, categories = DEFAULT_CATEGORIES, mediaTypes = DEFAULT_MEDIA_TYPES, started = Date.now(), continuationMonitor = null, resumeTargets = null, onDiscoveryBatch = null, slicePages = 12, sliceTimeMs = 180000, maxObservedMedia = 100000, targetAliases = {}, requireTerminal = false, stopWhenTargetsObserved = false, targetPosts = [], resumeBySlot = false }) {
  {
    const readiness = await waitForProfileReady(page, handle, { started, maxTimeMs, continuationMonitor });
    // Fail closed. Until the provider has rendered the profile for the handle actually requested,
    // whatever is in the DOM is somebody else's page or a stale one, and its post total is not a
    // fact about this handle -- consuming it would let a section satisfy a foreign total from
    // visible cards and report COMPLETE. A readiness stopped by a challenge or a latched denial
    // is the same: the scan never starts, and the evidence is carried out rather than papered
    // over with an empty result.
    if (!readiness.ready) {
      const status = readiness.blocked ? 'BLOCKED' : 'ACTION_REQUIRED';
      const reason = readiness.blocked
        ? readiness.blocked.reason
        : (readiness.matched
          ? 'provider rendered the requested profile without a reported total'
          : 'provider did not render the requested profile before the bounded wait expired');
      return {
        profile: { handle, reportedPostCount: null, rawProfileText: null },
        sections: categories.map(category => makeSectionRecord({
          category,
          status,
          reason,
          tabPresent: false,
          itemCount: 0,
          mediaTypeFilterApplied: mediaTypes,
          // The WHOLE refusal, Retry-After included. A scan stopped at profile readiness is the
          // earliest place a provider refusal can be recorded, so dropping retryAt here would
          // lose the one field that says when a retry is even permitted.
          evidence: { source: 'profile readiness', matchedRequestedHandle: !!readiness.matched, reportedTotalRendered: !!readiness.hasTotal, blocked: readiness.blocked ? { reason: readiness.blocked.reason, status: readiness.blocked.status ?? null, retryAt: readiness.blocked.retryAt ?? null } : null },
          items: []
        }))
      };
    }
    const profile = await extractProfileFromPage(page, handle);
    const sections = [];
    let remainingPages = maxPages;
    for (const category of categories) {
      const deniedBeforeTab = await detectContinuationDenial(page, continuationMonitor);
      if (deniedBeforeTab) {
        for (const remaining of categories.slice(categories.indexOf(category))) sections.push(makeSectionRecord({ category: remaining, status: 'PARTIAL', hitLimit: true, reason: deniedBeforeTab.reason, evidence: { blocked: deniedBeforeTab, stopCause: 'denied-before-tab' } }));
        break;
      }
      if (elapsedSince(started) >= maxTimeMs || remainingPages <= 0) {
        sections.push(makeSectionRecord({ category, status: 'PARTIAL', reason: 'global discovery budget reached before category', hitLimit: true, evidence: { stopCause: 'unvisited-category' } }));
        continue;
      }
      const tab = await switchToCategoryTab(page, category, remainingTimeout(started, maxTimeMs), sections.length === 0 && category === 'posts');
      if (!tab.tabPresent) {
        sections.push(makeSectionRecord({ category, status: 'UNAVAILABLE', reason: 'provider did not expose a ' + category + ' tab', tabPresent: false, itemCount: 0, mediaTypeFilterApplied: mediaTypes, evidence: { selector: '#menu-wrapper .menu-item[data-id="' + category.toUpperCase() + '"]' }, items: [] }));
        continue;
      }
      const ready = await waitForSectionReady(page, category, started, maxTimeMs, continuationMonitor);
      if (ready.kind === 'blocked') {
        for (const remaining of categories.slice(categories.indexOf(category))) sections.push(makeSectionRecord({ category: remaining, status: 'PARTIAL', hitLimit: true, reason: ready.blocked.reason, evidence: { blocked: ready.blocked, stopCause: 'denied-during-tab-readiness', transport: ready.transport } }));
        break;
      }
      if (ready.kind === 'error') {
        sections.push(makeSectionRecord({ category, status: ready.status, reason: ready.reason, tabPresent: true, itemCount: 0, mediaTypeFilterApplied: mediaTypes, evidence: { source: 'provider error state', transport: ready.transport }, items: [] }));
        continue;
      }
      if (ready.kind === 'missing-observation' || ready.kind === 'awaiting-response') {
        sections.push(makeSectionRecord({ category, status: 'PARTIAL', hitLimit: true, reason: 'category readiness ' + ready.kind, tabPresent: true, itemCount: 0, mediaTypeFilterApplied: mediaTypes, evidence: { source: 'category readiness', stopCause: ready.kind, deadlineReached: !!ready.deadlineReached, transport: ready.transport }, items: [] }));
        continue;
      }
      await discovery.resetCapture(page, category);
      if (category === 'highlights') sections.push(await scrapeHighlightsSection(page, { mediaTypes, started, maxTimeMs, onDiscoveryBatch, continuationMonitor }));
      else sections.push(await scrapeCardSection(page, { category, mediaTypes, reportedTotal: category === 'posts' ? profile.reportedPostCount : null, started, maxTimeMs, maxPages: remainingPages, continuationMonitor, resumeTargets, onDiscoveryBatch, slicePages, sliceTimeMs, maxObservedMedia, targetAliases, requireTerminal, stopWhenTargetsObserved, targetPosts, resumeBySlot }));
      remainingPages -= sections.at(-1)?.evidence?.pages || 0;
      // The provider has refused. Switching tabs would trigger straight back into a provider that
      // has already denied us, so the remaining sections are recorded as not attempted instead.
      const denial = sections.at(-1)?.evidence?.blocked;
      if (denial) {
        for (const remaining of categories.slice(categories.indexOf(category) + 1)) {
          sections.push(makeSectionRecord({ category: remaining, status: 'UNAVAILABLE', reason: 'not attempted after provider denial: ' + denial.reason, tabPresent: false, itemCount: 0, mediaTypeFilterApplied: mediaTypes, evidence: { source: 'skipped after provider denial', blocked: denial }, items: [] }));
        }
        break;
      }
    }
    return { profile, sections };
  }
}
async function archiveProfile(opts = {}) {
  const handle = validateHandle(opts.handle);
  const mode = opts.mode || 'full';
  if (!['full', 'sync'].includes(mode)) throw new ArchiveError('BAD_MODE', 'mode must be full or sync');
  const categories = parseCategories(opts.categories);
  const mediaTypes = parseMediaTypes(opts.mediaTypes);
  const effective = discovery.validateOptions(opts);
  const root = await safeOutputRoot(opts.output);
  const paths = profilePaths(root, handle);
  const runId = Date.now() + '-' + crypto.randomUUID();
  const started = Date.now();
  const startedAtIso = new Date().toISOString();
  const maxTimeMs = effective.maxTimeMs;
  const checkpointEveryItems = asPositiveIntOrDefault(opts.checkpointEveryItems, DEFAULT_CHECKPOINT_EVERY_ITEMS, 'checkpointEveryItems');
  await ensureSafeDir(paths.stateDir, paths.root);
  await ensureSafeDir(paths.mediaDir, paths.root);
  await ensureSafeDir(paths.receiptDir, paths.root);
  return withLock(paths, runId, async () => {
    // The lock is the mutex; this record is the durable answer to "who is running, and where did
    // they get to". It is checked before anything is written, and it is never believed on its own:
    // a claim naming a live process on this host refuses a second writer outright, and a claim
    // naming a dead one is stale metadata to be reconciled and audited, not obeyed.
    const priorOwner = await readJson(paths.owner, null);
    const ownerState = evaluateOwnerRecord(priorOwner);
    if (ownerState.state === 'ACTIVE' && priorOwner.runId !== runId) {
      throw new ArchiveError('LOCKED_OWNER', 'profile is owned by live run ' + priorOwner.runId + ' (pid ' + priorOwner.pid + ')', { owner: { runId: priorOwner.runId, pid: priorOwner.pid ?? null, stage: priorOwner.stage ?? null } });
    }
    if (ownerState.state === 'FOREIGN') {
      throw new ArchiveError('LOCKED_OWNER', 'owner record belongs to another host; failing closed', { owner: { runId: priorOwner.runId, host: priorOwner.host ?? null } });
    }
    const ownerTakeover = ownerState.state === 'STALE'
      ? { runId: priorOwner.runId, pid: priorOwner.pid ?? null, stage: priorOwner.stage ?? null, claimedStatus: priorOwner.status ?? null, reclaimedAt: new Date().toISOString() }
      : null;

    const prior = await readJson(paths.manifest, { version: 2, handle, completed: {}, failed: {}, pending: {}, runs: [], sections: [], requestedCategories: DEFAULT_CATEGORIES, mediaTypes: DEFAULT_MEDIA_TYPES });
    if (prior.handle && prior.handle !== handle) throw new ArchiveError('IDENTITY_BINDING', 'manifest belongs to another handle');
    const completed = { ...(prior.completed || {}) };
    // Receipts that reached disk but never reached the manifest are real, verifiable progress.
    // Adopting them first stops a crash between the two from costing a re-download.
    const adoptedReceipts = await adoptOrphanReceipts(paths, completed, handle);
    // Split legacy state into real failures and work never attempted, then clear only what a
    // verified receipt actually proves. Anything unproved is retained.
    const split = partitionPriorOutcomes(prior);
    const reconciledFailed = await reconcileAgainstReceipts(paths, completed, split.failed, handle);
    const reconciledPending = await reconcileAgainstReceipts(paths, completed, split.pending, handle);
    const carriedFailed = reconciledFailed.retained;
    const carriedPending = reconciledPending.retained;
    const resolvedByReceipt = [...reconciledFailed.resolved, ...reconciledPending.resolved].sort();
    // An id the manifest called completed but whose receipt will not verify is owed, not done.
    // Leaving it in completed let the same id sit in both maps and still count toward completeness.
    const unverifiableCompleted = [...new Set([...reconciledFailed.unverifiable, ...reconciledPending.unverifiable])].sort();
    for (const id of unverifiableCompleted) delete completed[id];
    const conflicts = { ...(prior.conflicts || {}) };
    // What this run is still missing, and therefore what discovery must actually cover. Signed URLs
    // are never persisted, so an outstanding id can only be retried once a scan surfaces it again.
    // Under --resume-by-slot a carried id was minted from a fingerprint the provider has since rotated, so it can never be
    // rediscovered; treating it as a listing target keeps the scan walking until a ceiling instead of letting it finish.
    const resumeTargets = new Set(effective.resumeBySlot ? [...effective.targetIds] : [...Object.keys(carriedFailed), ...Object.keys(carriedPending), ...effective.targetIds]);

    // Opt-in (--resume-by-slot). The provider rotates a media item's fingerprint between search sessions, so a
    // stableId minted from the fingerprint never matches a prior receipt and every pass restarts from the newest
    // posts. A slot is (category, shortcode, carouselIndex); it is only trusted when the receipt and the observed
    // item agree on media type AND slide count, and the stored bytes still verify. Observed 2026-10-16: 103 of 315
    // receipts were byte-identical re-downloads of the same slot under different fingerprints.
    const slotKeyOf = (category, shortcode, index) => (category || 'posts') + '|' + shortcode + '|' + (Number.isInteger(index) ? index : 0);
    const slotReceipts = new Map();
    const slotVerified = new Map();
    const slotCovers = async (category, shortcode, index, mediaType, slideCount) => {
      const key = slotKeyOf(category, shortcode, index);
      const receipt = slotReceipts.get(key);
      if (!receipt) return false;
      if (normalizeMediaType(receipt.mediaType) !== normalizeMediaType(mediaType)) return false;
      if (Number.isInteger(slideCount) && Number.isInteger(receipt.slideCount) && slideCount !== receipt.slideCount) return false;
      if (!slotVerified.has(key)) slotVerified.set(key, await verifyReceipt(paths, receipt));
      return slotVerified.get(key);
    };
    if (effective.resumeBySlot) {
      for (const receipt of Object.values(completed)) {
        const shortcode = receiptShortcode(receipt);
        if (!shortcode) continue;
        const key = slotKeyOf(receiptCategory(receipt), shortcode, receipt.carouselIndex);
        const existing = slotReceipts.get(key);
        if (!existing || (Number.isInteger(receipt.slideCount) && Number.isInteger(existing.slideCount) && receipt.slideCount < existing.slideCount)) {
          slotReceipts.set(key, receipt);
        }
      }
      // Carried owed entries whose slot is already proved by a verified receipt are not owed.
      const slotResolved = [];
      for (const store of [carriedPending, carriedFailed]) {
        for (const [id, entry] of Object.entries(store)) {
          if (!entry.shortcode) continue;
          if (await slotCovers(entry.category, entry.shortcode, entry.carouselIndex, entry.mediaType, entry.slideCount)) { delete store[id]; slotResolved.push(id); }
        }
      }
    }

    const audit = [...(prior.audit || [])];
    const auditEntry = {};
    if (resolvedByReceipt.length) auditEntry.resolvedByReceipt = resolvedByReceipt;
    if (adoptedReceipts.length) auditEntry.adoptedReceipts = adoptedReceipts;
    if (unverifiableCompleted.length) auditEntry.unverifiableCompleted = unverifiableCompleted;
    if (ownerTakeover) auditEntry.ownerTakeover = ownerTakeover;
    if (Object.keys(auditEntry).length) audit.push({ runId, at: new Date().toISOString(), ...auditEntry });
    while (audit.length > MAX_AUDIT_ENTRIES) audit.shift();

    let stage = 'starting';
    const runtime = discovery.runtimeReceipt(effective);
    let ledger = null;
    const aliases = { ...(prior.identityAliases || {}) };
    const byteEvidence = await loadByteEvidence(paths, opts.byteEvidenceRoot, completed, handle, maxTimeMs - elapsedSince(started));
    runtime.byteEvidence = byteEvidence.receipt;
    const targetAliases = {};
    for (const [id, proof] of Object.entries(byteEvidence.aliases)) (targetAliases[id] ||= []).push(proof.canonicalId);
    for (const [legacyId, entry] of Object.entries({ ...completed, ...carriedPending, ...carriedFailed })) {
      if (!entry.providerMediaFingerprint || !entry.shortcode) continue;
      if (completed[legacyId] && (!receiptMatchesIdentity(entry, legacyId, handle) || !await verifyReceipt(paths, entry))) continue;
      const id = stableMediaId({ ...entry, category: receiptCategory(entry) });
      (targetAliases[id] ||= []).push(legacyId);
    }
    const writeOwner = async (nextStage, { status = 'RUNNING', terminal = false } = {}) => {
      stage = nextStage;
      await atomicWriteJson(paths.owner, ownerRecord({ runId, handle, stage, status, terminal, startedAt: startedAtIso, extra: { mode, requestedCategories: categories, runtime } }));
    };
    try {
    await writeOwner('discovery');
    await writeStatus(paths, { status: 'RUNNING', reason: 'scan started', runId, handle, mode, stage, requestedCategories: categories, mediaTypes, startedAt: startedAtIso, priorCompletedCount: Object.keys(completed).length, resumeTargetCount: resumeTargets.size });

    // Discovery and acquisition get separate deadlines so a slow scan can never consume the whole
    // allowance and leave acquisition with nothing, which is what starved every known-missing id.
    const discoveryBudgetMs = Math.min(effective.discoveryMaxTimeMs, Math.max(1, maxTimeMs - (elapsedSince(started))));
    async function consumeScan(scan, session = {}) {
    runtime.browserVersion = session.browserVersion || null;
    const discoveryEndedAt = Date.now();
    const observedCumulative = new Map(ledger?.observed || []);
    const scanItems = scan.sections.flatMap(s => s.items || []);
    for (const item of scanItems) if (item.stableId) observedCumulative.set(item.stableId, { rawPostId: item.shortcode, category: item.category });
    for (const receipt of Object.values({ ...completed, ...carriedPending, ...carriedFailed })) if (receipt.shortcode) observedCumulative.set(receipt.stableId, { rawPostId: receipt.shortcode, category: receiptCategory(receipt) });
    const scanMetrics = { rawUniquePostCount: scan.sections.find(s => s.category === 'posts')?.evidence?.scan?.rawUniquePostCount ?? new Set(scanItems.filter(i => i.category === 'posts' && i.shortcode).map(i => i.shortcode)).size, uniqueMediaIdentityCount: scan.sections.reduce((n,s) => n + (s.evidence?.scan?.uniqueMediaIdentityCount ?? new Set((s.items || []).map(i => i.stableId).filter(Boolean)).size), 0),
      categories: Object.fromEntries(scan.sections.map(s => [s.category, { rawUniquePostCount: s.evidence?.scan?.rawUniquePostCount ?? new Set((s.items || []).map(i => i.shortcode).filter(Boolean)).size, uniqueMediaIdentityCount: s.evidence?.scan?.uniqueMediaIdentityCount ?? new Set((s.items || []).map(i => i.stableId).filter(Boolean)).size, advertisedCount: s.reportedTotal, advertisedObservedAt: s.evidence?.advertised?.observedAt || new Date().toISOString(), stopCause: s.evidence?.stopCause || 'provided-items' }])) };
    const discoveryStopCause = scan.sections.map(s => s.evidence?.stopCause || s.reason).join(',');
    if (effective.discoveryOnly) {
      if (ledger) { await ledger.close(discoveryStopCause); ledger = null; }
      const result = { schemaVersion: 3, status: 'PARTIAL', reason: 'discovery-only; no acquisition or completeness claim', runId, handle, runtime, scan: scanMetrics, sections: scan.sections.map(statusSectionRecord), stage: 'discovery-finished', updatedAt: new Date().toISOString() };
      await writeOwner('discovery-finished', { status: result.status, terminal: true });
      return writeStatus(paths, result);
    }
    const ownCap = b => !!effective.resumeBySlot && b?.kind === 'request-limit' && !b.status;
    const discoveryDenied = scan.sections.some(s => (s.evidence?.blocked && !ownCap(s.evidence.blocked)) || s.status === 'BLOCKED');
    const acquisitionBudgetMs = discoveryDenied ? 0 : Math.min(effective.acquisitionMaxTimeMs, Math.max(0, maxTimeMs - elapsedSince(started)));
    const acquisitionDeadline = performance.now() + acquisitionBudgetMs;
    const acquisitionRemaining = () => Math.min(acquisitionDeadline - performance.now(), maxTimeMs - elapsedSince(started));

    // Sections and their item queue are settled before acquisition begins, so every persisted view
    // knows the whole of what this scan discovered rather than only what it has already reached.
    const identitiesByPost = new Map();
    for (const [id, entry] of Object.entries({ ...completed, ...carriedPending, ...carriedFailed })) {
      if (!entry.shortcode) continue;
      const key = JSON.stringify([receiptCategory(entry), entry.shortcode]);
      (identitiesByPost.get(key) || identitiesByPost.set(key, []).get(key)).push({ id, entry });
    }
    for (const section of scan.sections) for (const item of section.items || []) {
      if (!item.stableId) continue;
      const candidates = identitiesByPost.get(JSON.stringify([item.category, item.shortcode])) || [];
      const proof = byteEvidence.aliases[item.stableId];
      if (proof && proof.fingerprint === item.providerMediaFingerprint && proof.category === item.category && proof.rawPostId === item.shortcode && completed[proof.canonicalId]?.sha256 === proof.sha256) {
        const canonical = completed[proof.canonicalId];
        aliases[item.stableId] = proof;
        item.discoveryId = item.stableId; item.legacyId = proof.canonicalId; item.stableId = proof.canonicalId;
        item.byteEvidence = proof; item.displayOrder = item.carouselIndex; item.carouselIndex = canonical.carouselIndex;
        continue;
      }
      const matching = candidates.filter(({ id, entry }) => (entry.providerMediaFingerprint === item.providerMediaFingerprint || (!entry.providerMediaFingerprint && id === item.stableId && entry.identityBasis === 'provider-media-fingerprint-v1')) && (!completed[id] || receiptMatchesIdentity(entry, id, handle)));
      if (matching.length === 1) {
        const { id, entry } = matching[0];
        if (!completed[id] || await verifyReceipt(paths, entry)) {
          if (id !== item.stableId) aliases[item.stableId] = { canonicalId: id, fingerprint: item.providerMediaFingerprint, category: item.category, rawPostId: item.shortcode, handle, evidence: completed[id] ? 'fingerprint-and-byte-verified-receipt' : 'persisted-outstanding-fingerprint', observedAt: new Date().toISOString() };
          item.discoveryId = item.stableId; item.legacyId = id !== item.stableId ? id : null; item.stableId = id;
          item.displayOrder = item.carouselIndex;
          if (item.legacyId && Number.isInteger(entry.carouselIndex)) item.carouselIndex = entry.carouselIndex;
        }
      } else if (matching.length > 1 || candidates.some(({ entry }) => !entry.providerMediaFingerprint)) {
        item.identityDisposition = 'legacy-mapping-unresolved';
      }
    }
    const plannedSections = scan.sections.map(sectionInput => {
      const section = makeSectionRecord({ ...sectionInput, mediaTypeFilterApplied: mediaTypes });
      const acquirable = ['COMPLETE', 'PARTIAL'].includes(section.status) || !!(section.items && section.items.length);
      const entries = acquirable ? (section.items || []).map((item, index) => ({ item, index, key: item.stableId || fallbackFailureKey(item, index) })) : [];
      return { section, acquirable, entries };
    });
    const discoveredQueue = new Map();
    for (const planned of plannedSections) for (const entry of planned.entries) if (!discoveredQueue.has(entry.key)) discoveredQueue.set(entry.key, entry);

    // Whether a stored receipt genuinely answers for the slide now being looked at. A single-slide
    // post has an unambiguous index. A carousel does not: slide order is an artefact of how the
    // provider happened to render, so only a matching provider-media fingerprint proves the
    // mapping. Without that proof the slide is re-acquired rather than resolved by position, which
    // is what would otherwise let a reorder silently file one slide's bytes under another's id.
    // How many slides this post is known to have, from anywhere: what this scan showed, what the
    // receipt recorded, and how many slide ids are already stored. Judging on the current
    // observation alone meant a carousel seen one slide at a time looked like a single-slide post
    // and resolved by index, which is the reorder hazard all over again.
    const storedSlideCounts = new Map();
    for (const [id, receipt] of Object.entries(completed)) {
      const shortcode = receiptShortcode(receipt) || (id.includes('-') ? id.slice(0, id.lastIndexOf('-')) : null);
      if (shortcode) storedSlideCounts.set(shortcode, (storedSlideCounts.get(shortcode) || 0) + 1);
    }
    const knownSlideCount = (item, receipt) => Math.max(
      Number.isInteger(item.slideCount) ? item.slideCount : 1,
      Number.isInteger(receipt?.slideCount) ? receipt.slideCount : 1,
      item.shortcode ? (storedSlideCounts.get(item.shortcode) || 1) : 1
    );
    const receiptResolvesItem = (item, receipt) => {
      if (!receiptMatchesIdentity(receipt, item.stableId, handle)) return false;
      if (receiptCategory(receipt) !== item.category || receiptShortcode(receipt) !== item.shortcode) return false;
      const observed = item.providerMediaFingerprint || providerMediaFingerprint(item.href);
      const proof = item.byteEvidence;
      if (proof && proof.canonicalId === item.stableId && proof.fingerprint === observed && proof.sha256 === receipt.sha256 && proof.bytes === receipt.bytes && proof.category === item.category && proof.rawPostId === item.shortcode && proof.handle === handle) return true;
      if (receipt.providerMediaFingerprint && observed) return receipt.providerMediaFingerprint === observed;
      return receipt.identityBasis === 'provider-media-fingerprint-v1' && receipt.stableId === stableMediaId({ ...item, providerMediaFingerprint: observed });
    };

    const failed = {};
    const pending = {};
    const freshKeys = new Set();
    const acquiredKeys = new Set();
    const sweptResolved = [];
    const sweptDemoted = [];
    const finalSections = [];
    let downloaded = 0;
    let reused = 0;
    // Per-run outcome counts are derived from these sets rather than tallied as the loop goes, so
    // the integrity sweep removing an entry cannot leave a count describing a state that no longer
    // exists. A live run settled PARTIAL on two pending ids the sweep had already resolved.
    const runFailed = new Set();
    const runPending = new Set();
    const sectionCounters = new Map();
    const counterFor = section => {
      if (!sectionCounters.has(section)) sectionCounters.set(section, { failed: new Set(), pending: new Set() });
      return sectionCounters.get(section);
    };
    const failedCountNow = () => runFailed.size;
    const pendingCountNow = () => runPending.size;
    const forgetOutcome = id => {
      runFailed.delete(id);
      runPending.delete(id);
      for (const counter of sectionCounters.values()) { counter.failed.delete(id); counter.pending.delete(id); }
    };
    const syncSectionCounts = () => {
      for (const [section, counter] of sectionCounters) {
        section.failedCount = counter.failed.size;
        section.pendingCount = counter.pending.size;
      }
    };
    let processed = 0, acquiredBytes = 0, acquisitionAttempts = 0;

    // Prior state that this scan did not surface again. Retained rather than dropped: a real
    // failure stays a failure, and work never attempted stays pending.
    // Every persisted view carries this merge, including mid-run checkpoints: a checkpoint that
    // omitted carried state would let a crash silently drop outstanding work the next run would
    // then never know about.
    const carriedView = () => {
      const failedOut = { ...failed };
      const pendingOut = { ...pending };
      for (const [sid, entry] of Object.entries(carriedFailed)) if (!freshKeys.has(sid) && !failedOut[sid] && !pendingOut[sid]) failedOut[sid] = sanitizeFailedItem(entry, entry.error || 'unresolved download failure');
      for (const [sid, entry] of Object.entries(carriedPending)) if (!freshKeys.has(sid) && !failedOut[sid] && !pendingOut[sid]) pendingOut[sid] = sanitizeFailedItem(entry, 'awaiting rediscovery');
      // Work this scan discovered but has not reached yet is owed too. Leaving it out let a
      // checkpoint describe a queue as if it did not exist, so a crash lost it entirely.
      for (const [key, queued] of discoveredQueue) {
        if (acquiredKeys.has(key) || failedOut[key] || pendingOut[key]) continue;
        // Already recorded as completed under a matching identity, so it is not owed.
        if (completed[key] && receiptMatchesIdentity(completed[key], key, handle)) continue;
        pendingOut[key] = sanitizeFailedItem(queued.item, 'awaiting acquisition', queued.index, priorAttempts(key));
      }
      return { failedOut, pendingOut };
    };
    const mergeCarried = () => {
      const view = carriedView();
      Object.assign(failed, view.failedOut);
      Object.assign(pending, view.pendingOut);
    };
    const priorAttempts = key => {
      const prior = carriedFailed[key] || carriedPending[key];
      return Number.isInteger(prior?.attempts) ? prior.attempts : 0;
    };
    const rediscoveredCount = () => [...resumeTargets].filter(id => freshKeys.has(id)).length;
    const stillMissingIds = () => {
      const view = carriedView();
      return [...resumeTargets].filter(id => view.failedOut[id] || view.pendingOut[id]).sort();
    };
    const resumeRecord = () => ({ targeted: resumeTargets.size, rediscovered: rediscoveredCount(), stillMissing: stillMissingIds() });
    const buildManifest = (sectionList, runStatus, stageName) => {
      const view = carriedView();
      return {
      version: 3,
      runtime, scan: scanMetrics, identityAliases: aliases,
      observedCumulativePostCount: new Set([...observedCumulative.values()].filter(i => i.category === 'posts' && i.rawPostId).map(i => i.rawPostId)).size,
      acquiredPostCount: new Set(Object.values(completed).filter(i => receiptCategory(i) === 'posts' && i.shortcode).map(i => i.shortcode)).size,
      handle,
      updatedAt: new Date().toISOString(),
      requestedCategories: categories,
      mediaTypes,
      profile: publicProfile(scan.profile),
      sections: sectionList.map(statusSectionRecord),
      completed,
      failed: view.failedOut,
      pending: view.pendingOut,
      conflicts,
      audit,
      // Where this run got to, written atomically as it goes, so an interrupt leaves durable
      // progress rather than a manifest that never learned what was already on disk.
      checkpoint: { runId, stage: stageName, status: runStatus, pid: process.pid, host: os.hostname(), startedAt: startedAtIso, updatedAt: new Date().toISOString() },
      // Per-run truth and cumulative truth are different facts and are recorded as different fields.
      // completedCount is what the manifest records; verifiedThisRun is what this run actually
      // re-checked byte for byte. They are different claims and must not be conflated.
      cumulative: { completedCount: Object.keys(completed).length, verifiedThisRunCount: downloaded + reused, failedCount: Object.keys(view.failedOut).length, pendingCount: Object.keys(view.pendingOut).length },
      resume: resumeRecord(),
      // What the disjointness sweep had to settle. Resolutions are routine bookkeeping; a demotion
      // means a receipt this manifest called completed could not be proved, which is worth naming.
      integritySweep: {
        resolvedByReceiptCount: new Set(sweptResolved).size,
        demotedFromCompletedCount: new Set(sweptDemoted).size,
        demotedFromCompleted: [...new Set(sweptDemoted)].sort().slice(0, 50)
      },
      runs: [...(prior.runs || []), { schemaVersion: 3, countScope: 'run', runId, mode, status: runStatus, downloadedCount: downloaded, reusedCount: reused, failedCount: failedCountNow(), pendingCount: pendingCountNow(), completedCount: downloaded + reused }]
      };
    };
    // An id can be recorded as acquired or as owed, never both. The reuse gate can decline to
    // resolve a slide it cannot prove, and the budget or a failed retry then files that same id as
    // owed while its earlier receipt still stands -- which is exactly how the live run finished
    // with 684 ids in both maps. The sweep settles each such id by evidence: a receipt that passes
    // positive identity and byte verification means the id is acquired and stops being owed, and
    // anything that cannot be proved stops counting as completed and stays owed. No outstanding
    // work is ever discarded to satisfy the invariant.
    const sweepOutcomeOverlaps = async () => {
      const view = carriedView();
      for (const id of new Set([...Object.keys(view.failedOut), ...Object.keys(view.pendingOut)])) {
        const receipt = completed[id];
        if (!receipt) continue;
        if (receiptMatchesIdentity(receipt, id, handle) && await verifyReceipt(paths, receipt)) {
          sweptResolved.push(id);
          delete failed[id];
          delete pending[id];
          delete carriedFailed[id];
          delete carriedPending[id];
          forgetOutcome(id);
          acquiredKeys.add(id);
          continue;
        }
        sweptDemoted.push(id);
        delete completed[id];
      }
      // An id that reached both maps is still one piece of outstanding work. Keep the failure,
      // which carries the actual cause, and drop the duplicate rather than failing the run closed.
      for (const id of Object.keys(pending)) {
        if (!failed[id]) continue;
        delete pending[id];
        runPending.delete(id);
        for (const counter of sectionCounters.values()) counter.pending.delete(id);
      }
    };
    const persistManifest = async (sectionList, runStatus, stageName) => {
      await sweepOutcomeOverlaps();
      syncSectionCounts();
      const manifest = buildManifest(sectionList, runStatus, stageName);
      assertDisjointOutcomes(manifest.completed, manifest.failed, manifest.pending, stageName);
      await atomicWriteJson(paths.manifest, manifest);
      return manifest;
    };
    const checkpoint = async (sectionList, stageName) => { await persistManifest(sectionList, 'RUNNING', stageName); };

    // The whole discovered queue reaches disk before a single item is acquired. Waiting for the
    // first checkpoint meant a crash early in acquisition left no manifest at all, and everything
    // this scan had already discovered was lost with it.
    await checkpoint(plannedSections.map(planned => planned.section), 'queue-settled');
    await writeOwner('acquiring');
    for (const planned of plannedSections) {
      if (!planned.acquirable) continue;
      planned.section.downloadedCount = 0;
      planned.section.reusedCount = 0;
      planned.section.failedCount = 0;
      planned.section.pendingCount = 0;
    }
    // One queue across every requested section, not one per section drained in turn. Per-section
    // draining meant a posts backlog that fails on every run could hold the shared deadline
    // indefinitely and a reel owed far fewer attempts would never be reached at all.
    // Owed ids first, then fewest attempts; section and discovery order only break ties, so
    // per-section grouping no longer decides who gets budget.
    const owedRank = key => (resumeTargets.has(key) ? 0 : 1);
    const workQueue = [];
    plannedSections.forEach((planned, sectionOrder) => {
      if (!planned.acquirable) return;
      for (const entry of planned.entries) workQueue.push({ ...entry, section: planned.section, sectionOrder });
    });
    workQueue.sort((a, b) =>
      owedRank(a.key) - owedRank(b.key)
      || priorAttempts(a.key) - priorAttempts(b.key)
      || a.sectionOrder - b.sectionOrder
      || a.index - b.index);
    let locatorReplayAttempted = false;
    for (const entry of workQueue) {
      const section = entry.section;
      const item = entry.item;
      const i = entry.index;
      const failureKey = entry.key;
      freshKeys.add(failureKey);
      // Reuse is decided before the budget: an id with a verified receipt is already acquired,
      // and calling it owed because the clock ran out would report completed work as missing.
      const priorReceipt = item.stableId ? completed[item.stableId] : null;
      if (priorReceipt && receiptResolvesItem(item, priorReceipt) && await verifyReceipt(paths, priorReceipt)) {
        reused++;
        section.reusedCount++;
        delete failed[failureKey];
        delete failed[item.stableId];
        delete pending[failureKey];
        delete pending[item.stableId];
        acquiredKeys.add(failureKey);
        if (item.stableId) acquiredKeys.add(item.stableId);
        processed++;
        if (processed % checkpointEveryItems === 0) await checkpoint(plannedSections.map(planned => planned.section), 'acquiring');
        continue;
      }
      if (effective.resumeBySlot && item.shortcode && !priorReceipt && await slotCovers(item.category, item.shortcode, item.carouselIndex, item.mediaType, item.slideCount)) {
        reused++;
        section.reusedCount++;
        delete failed[failureKey];
        delete pending[failureKey];
        if (item.stableId) { delete failed[item.stableId]; delete pending[item.stableId]; }
        acquiredKeys.add(failureKey);
        if (item.stableId) acquiredKeys.add(item.stableId);
        processed++;
        if (processed % checkpointEveryItems === 0) await checkpoint(plannedSections.map(planned => planned.section), 'acquiring');
        continue;
      }
      // Out of acquisition budget is work not attempted. It is pending, never a download failure.
      if (acquisitionRemaining() <= 0 || acquisitionAttempts >= effective.maxAcquireItems || acquiredBytes >= effective.maxAcquireBytes) {
        runPending.add(failureKey);
        counterFor(section).pending.add(failureKey);
        pending[failureKey] = sanitizeFailedItem(item, 'acquisition budget reached', i, priorAttempts(failureKey));
        continue;
      }
      if (item.identityDisposition && item.identityDisposition !== 'bound') {
        runPending.add(failureKey); counterFor(section).pending.add(failureKey);
        pending[failureKey] = sanitizeFailedItem(item, item.identityDisposition, i, priorAttempts(failureKey));
        continue;
      }
      if (!item.href) {
        runFailed.add(failureKey);
        counterFor(section).failed.add(failureKey);
        failed[failureKey] = sanitizeFailedItem(item, 'missing media href', i, priorAttempts(failureKey) + 1);
        continue;
      }
      if (!locatorReplayAttempted && session.refresh && item.locatorObservedAt && Date.now() - Date.parse(item.locatorObservedAt) > effective.maxLocatorAgeMs && acquisitionRemaining() > 250) {
        locatorReplayAttempted = true;
        const needed = new Set(workQueue.filter(e => !acquiredKeys.has(e.key)).map(e => e.item.discoveryId || e.item.stableId).filter(Boolean));
        const refreshed = await session.refresh(needed, Math.max(1, Math.floor(acquisitionRemaining())));
        if (refreshed.blocked && !ownCap(refreshed.blocked)) throw new ArchiveError('DENIED', refreshed.blocked.reason);
        const latest = new Map(refreshed.items.map(i => [i.stableId, i]));
        for (const queued of workQueue) {
          const fresh = latest.get(queued.item.discoveryId || queued.item.stableId);
          if (fresh && fresh.providerMediaFingerprint === queued.item.providerMediaFingerprint) Object.assign(queued.item, { href: fresh.href, locatorObservedAt: fresh.locatorObservedAt, metadataProvenance: fresh.metadataProvenance });
        }
      }
      if (item.locatorObservedAt && Date.now() - Date.parse(item.locatorObservedAt) > effective.maxLocatorAgeMs) {
        runPending.add(failureKey); counterFor(section).pending.add(failureKey);
        pending[failureKey] = sanitizeFailedItem(item, 'locator re-observation required', i, priorAttempts(failureKey));
        continue;
      }
      try {
        acquisitionAttempts++;
        const result = await downloadOne(item, paths, { stopOnDenial: true, fetchImpl: opts.fetchImpl, maxBytes: Math.min(effective.maxBytes, effective.maxAcquireBytes - acquiredBytes), runId, remainingMs: Math.max(1, acquisitionRemaining()), dnsLookup: opts.dnsLookup, timeoutMs: Math.min(opts.networkTimeoutMs || DEFAULT_NETWORK_TIMEOUT_MS, Math.max(1, acquisitionRemaining())), completedMap: completed, handle });
        if (!result.fetchedButReused) acquiredBytes += result.receipt.bytes;
        completed[result.receipt.stableId] = result.receipt;
        if (effective.resumeBySlot && item.shortcode) {
          const sk = slotKeyOf(item.category, item.shortcode, item.carouselIndex);
          if (!slotReceipts.has(sk)) { slotReceipts.set(sk, result.receipt); slotVerified.set(sk, true); }
        }
        delete failed[failureKey];
        delete failed[result.receipt.stableId];
        delete pending[failureKey];
        delete pending[result.receipt.stableId];
        if (result.conflict) {
          // Held, not applied: the verified receipt stands and the conflicting observation is
          // recorded for review rather than overwriting content that still proves out.
          conflicts[result.receipt.stableId] = { ...result.conflict, stableId: result.receipt.stableId, shortcode: item.shortcode || null, carouselIndex: item.carouselIndex ?? 0, runId };
        }
        if (result.fetchedButReused) { reused++; section.reusedCount++; }
        else { downloaded++; section.downloadedCount++; }
        acquiredKeys.add(failureKey);
        acquiredKeys.add(result.receipt.stableId);
        processed++;
        if (processed % checkpointEveryItems === 0) await checkpoint(plannedSections.map(planned => planned.section), 'acquiring');
        if ((opts.delayMs ?? DEFAULT_DELAY_MS) && acquisitionRemaining() > 0) await delay(Math.min(opts.delayMs ?? DEFAULT_DELAY_MS, 5000, Math.max(1, acquisitionRemaining())));
      } catch (err) {
        if (err instanceof DeferredError || err.code === 'DENIED') {
          // The provider refused this specific item. It is fresh, so carried state no longer
          // covers it, and without filing it here the deferral would drop it entirely.
          runPending.add(failureKey);
          counterFor(section).pending.add(failureKey);
          pending[failureKey] = sanitizeFailedItem(item, 'provider deferred acquisition', i, priorAttempts(failureKey) + 1);
          mergeCarried();
          await persistManifest(plannedSections.map(planned => planned.section), 'DEFERRED', 'deferred');
          await writeOwner('deferred', { status: 'DEFERRED', terminal: true });
          await writeStatus(paths, { status: 'DEFERRED', reason: redactSignedUrls(err.message), retryAt: err.retryAt, runId, handle, mode, stage: 'deferred', requestedCategories: categories, mediaTypes, sections: plannedSections.map(planned => statusSectionRecord(planned.section)), downloadedCount: downloaded, reusedCount: reused, completedCount: Object.keys(completed).length, failedCount: failedCountNow(), pendingCount: pendingCountNow(), outstandingCount: Object.keys(failed).length + Object.keys(pending).length, resume: resumeRecord(), updatedAt: new Date().toISOString() });
          throw err;
        }
        runFailed.add(failureKey);
        counterFor(section).failed.add(failureKey);
        if (err.code === 'MEDIA_TYPE_MISMATCH' && err.details) item._mismatchDiagnostics = err.details;
        failed[failureKey] = sanitizeFailedItem(item, err.message, i, priorAttempts(failureKey) + 1, err.code);
        delete item._mismatchDiagnostics;
        processed++;
        if (processed % checkpointEveryItems === 0) await checkpoint(plannedSections.map(planned => planned.section), 'acquiring');
        if (effective.stopOnItemFailure) {
          await checkpoint(plannedSections.map(planned => planned.section), 'acquiring');
          break;
        }
      }
    }
    if (effective.resumeBySlot) {
      // A carried owed entry carries a fingerprint-minted id that rotation made unreachable. If its slot now has a
      // verified receipt (from this run or earlier), it is done; leaving it would report PARTIAL forever.
      slotReceipts.clear(); slotVerified.clear();
      for (const receipt of Object.values(completed)) {
        const shortcode = receiptShortcode(receipt);
        if (!shortcode) continue;
        const key = slotKeyOf(receiptCategory(receipt), shortcode, receipt.carouselIndex);
        if (!slotReceipts.has(key)) slotReceipts.set(key, receipt);
      }
      for (const store of [carriedPending, carriedFailed]) {
        for (const [id, entry] of Object.entries(store)) {
          if (freshKeys.has(id) || !entry.shortcode) continue;
          if (await slotCovers(entry.category, entry.shortcode, entry.carouselIndex, entry.mediaType, entry.slideCount)) delete store[id];
        }
      }
    }
    if (effective.stopOnItemFailure) {
      for (const entry of workQueue) {
        if (acquiredKeys.has(entry.key) || runFailed.has(entry.key) || runPending.has(entry.key)) continue;
        runPending.add(entry.key);
        counterFor(entry.section).pending.add(entry.key);
        pending[entry.key] = sanitizeFailedItem(entry.item, 'acquisition stopped after item failure', entry.index, priorAttempts(entry.key));
      }
    }
    // Sweep before any judgement, not after it. Accounting that ran first described a state the
    // sweep then changed, so a run could persist PARTIAL and a pending count for work it had
    // already proved was acquired.
    await sweepOutcomeOverlaps();
    syncSectionCounts();
    // Sections settle once the whole queue is drained, so each one is judged against the final
    // completed set rather than whatever happened to be done when its own turn ended.
    for (const planned of plannedSections) {
      const section = planned.section;
      if (planned.acquirable) {
        const settled = sectionOutcomeForCompleted(section, Object.values(completed), { mode });
        section.status = settled.status;
        section.reason = settled.reason;
        if (settled.uniquePostCount != null) section.uniquePostCount = settled.uniquePostCount;
      }
      finalSections.push(section);
    }
    await checkpoint(finalSections, 'sections-settled');
    mergeCarried();
    let outstandingCount = Object.keys(failed).length + Object.keys(pending).length;
    let global = finalGlobalOutcome(finalSections, failedCountNow(), pendingCountNow(), outstandingCount, Object.keys(conflicts).length);
    let verificationDeadline = false;
    if (global.status === 'COMPLETE') {
      // COMPLETE is the one claim worth paying to check. Every recorded receipt is re-verified
      // before it is made, and anything that no longer proves out becomes owed again instead of
      // being counted purely because the manifest still listed it.
      for (const [id, receipt] of Object.entries({ ...completed })) {
        if (elapsedSince(started) >= maxTimeMs) { verificationDeadline = true; break; }
        if (receiptMatchesIdentity(receipt, id, handle) && await verifyReceipt(paths, receipt)) continue;
        delete completed[id];
        pending[id] = sanitizeFailedItem({ ...receipt, stableId: id }, 'receipt no longer verifies', 0, priorAttempts(id));
      }
      outstandingCount = Object.keys(failed).length + Object.keys(pending).length;
      global = finalGlobalOutcome(finalSections, failedCountNow(), pendingCountNow(), outstandingCount, Object.keys(conflicts).length);
    }
    if (verificationDeadline) global = { status: 'PARTIAL', reason: 'global verification deadline reached; recorded receipts not all reverified' };
    const postSection = finalSections.find(section => section.category === 'posts');
    const uniquePostCount = new Set(Object.values(completed).filter(receipt => receiptCategory(receipt) === 'posts' && receiptShortcode(receipt)).map(receipt => receiptShortcode(receipt))).size;
    await persistManifest(finalSections, global.status, 'finished');
    if (ledger) { await ledger.close(discoveryStopCause + ';acquisition-finished'); ledger = null; }
    await writeOwner('finished', { status: global.status, terminal: true });
    return writeStatus(paths, {
      schemaVersion: 3, runtime, scan: scanMetrics,
      observedCumulativePostCount: new Set([...observedCumulative.values()].filter(i => i.category === 'posts' && i.rawPostId).map(i => i.rawPostId)).size,
      acquiredPostCount: uniquePostCount,
      acquisition: { runDownloaded: downloaded, runReused: reused, runPending: pendingCountNow(), runFailed: failedCountNow(), attempts: acquisitionAttempts, newBytes: acquiredBytes },
      verificationDeadline,
      cumulative: { acquiredMediaCount: Object.keys(completed).length, pendingCount: Object.keys(pending).length, failedCount: Object.keys(failed).length, conflictCount: Object.keys(conflicts).length },
      status: global.status,
      reason: global.reason,
      runId,
      handle,
      mode,
      stage: 'finished',
      requestedCategories: categories,
      mediaTypes,
      sections: finalSections.map(statusSectionRecord),
      uniquePostCount,
      reportedTotal: postSection?.reportedTotal ?? null,
      completedCount: Object.keys(completed).length,
      failedCount: failedCountNow(),
      pendingCount: pendingCountNow(),
      downloadedCount: downloaded,
      reusedCount: reused,
      // Exactly what is still missing, separated from what actually failed.
      coverage: {
        reportedTotalKnown: (postSection?.reportedTotal ?? null) != null,
        reportedTotal: postSection?.reportedTotal ?? null,
        uniquePostCount,
        missingPostCount: (postSection?.reportedTotal ?? null) != null ? Math.max(0, postSection.reportedTotal - uniquePostCount) : null,
        outstandingMediaCount: Object.keys(failed).length + Object.keys(pending).length
      },
      resume: resumeRecord(),
      conflictCount: Object.keys(conflicts).length,
      updatedAt: new Date().toISOString()
    });
    }
    let scan;
    try {
      if (!opts.items && !opts.sections) {
        const ledgerFile = path.join(paths.stateDir, "discovery.jsonl");
        await ensureNoSymlinkAncestors(ledgerFile);
        ledger = await discovery.openLedger(ledgerFile, { handle, runId, runtime, maxObservedMedia: effective.maxObservedMedia });
        discovery.replayRequirement(ledger.frontier, effective);
      }
      if (opts.sections) scan = { profile: opts.profile || null, sections: normalizeProvidedSections(opts.sections, mediaTypes) };
      else if (opts.items) scan = legacyScanFromItems({ ...opts, category: categories[0] || 'posts', mediaTypes });
      else if (opts.source === 'instagram-web') {
        if (!opts.attachCdp) throw new ArchiveError('BAD_ARGS', '--source instagram-web requires --attach-cdp');
        const sipMod = require('./sip-budget.js');
        const sipLedgerFile = path.join(paths.stateDir, 'sip-budget.json');
        const sipOverrides = {};
        if (opts.sipMaxPosts != null) sipOverrides.maxPostsPerSip = opts.sipMaxPosts;
        if (opts.sipMaxFiles != null) sipOverrides.maxFilesPerSip = opts.sipMaxFiles;
        const sipBudget = sipMod.openSipBudget(sipLedgerFile, runId, sipOverrides, { ArchiveError });
        const coveredShortcodes = new Set(Object.values(completed).map(r => r && r.shortcode).filter(Boolean));
        if (opts.sipPage) {
          const sipScan = await sipMod.sipInstagramWebProfile(opts.sipPage, { handle, categories, mediaTypes, coveredShortcodes, sipBudget, maxPages: effective.maxPages });
          scan = { profile: sipScan.profile, sections: normalizeProvidedSections(sipScan.sections, mediaTypes) };
        } else {
          const { chromium } = require('playwright');
          const browser = await chromium.connectOverCDP(opts.attachCdp);
          const ctx = browser.contexts()[0] || await browser.newContext();
          const page = await ctx.newPage();
          try {
            const sipScan = await sipMod.sipInstagramWebProfile(page, { handle, categories, mediaTypes, coveredShortcodes, sipBudget, maxPages: effective.maxPages });
            scan = { profile: sipScan.profile, sections: normalizeProvidedSections(sipScan.sections, mediaTypes) };
          } finally {
            await page.close().catch(() => {});
            await browser.close().catch(() => {});
          }
        }
      }
      else return await scrapeWithPlaywright({ consumeScan, resumeBySlot: !!effective.resumeBySlot, stopWhenTargetsObserved: effective.discoveryOnly && !!(effective.targetIds.length || effective.targetPosts.length), targetPosts: effective.targetPosts, handle, maxPages: effective.maxPages, maxTimeMs: discoveryBudgetMs, browserExecutable: opts.browserExecutable, browserChannel: opts.browserChannel, attachCdp: opts.attachCdp, categories, mediaTypes, resumeTargets, targetAliases, slicePages: effective.slicePages, sliceTimeMs: effective.sliceTimeMs, maxObservedMedia: effective.maxObservedMedia, requireTerminal: mode === 'full',
        onDiscoveryBatch: async batch => { await ledger.checkpoint(batch); await writeOwner('discovery'); } });
      return await consumeScan(scan);
    } catch (err) {
      const status = { status: err instanceof DeferredError ? 'DEFERRED' : 'ACTION_REQUIRED', reason: redactSignedUrls(err.message), retryAt: err.retryAt, runId, handle, mode, stage, requestedCategories: categories, mediaTypes, updatedAt: new Date().toISOString(), priorCompletedCount: Object.keys(completed).length };
      await writeOwner(stage, { status: status.status, terminal: true });
      await writeStatus(paths, status);
      throw err;
    }
    } catch (err) {
      if (ledger) { try { await ledger.close(err.code || 'observation-error'); } catch {} ledger = null; }
      // However this run ends, its claim ends with it. Leaving a non-terminal record naming a still
      // live process would refuse the next legitimate run as a second writer.
      try {
        await writeOwner(stage, { status: err instanceof DeferredError ? 'DEFERRED' : (err && err.code) || 'FAILED', terminal: true });
      } catch {
        // If the claim cannot even be finalized, remove it. No record at all reads as "no owner",
        // which is recoverable; a record naming this live process would refuse the next run.
        await fsp.unlink(paths.owner).catch(() => {});
      }
      throw err;
    }
  });
}
function zipReadmeText(handle, status) {
  return [
    'FrameFerry portable export for @' + handle,
    '',
    "This is a ZIP of public content exposed through InstaCognito's public UI.",
    'It is not an Instagram account export and cannot recover deleted, expired, or private stories.',
    "Code is MIT-licensed; downloaded media remains subject to its owners' rights.",
    'Packaging success is separate from archive completeness. See manifest.json and sections.json.',
    'Stories/highlights without stable provider shortcodes are re-fetched on future syncs and deduped after hashing.',
    'ZIP support is bounded to ZIP32-safe archives: max 2 GiB output and 5000 entries in this release.',
    '',
    'Archive status: ' + (status?.status || 'UNKNOWN'),
    'Archive reason: ' + (status?.reason || 'unknown')
  ].join('\n') + '\n';
}
async function prepareZipDestination(zipPath, root, overwrite) {
  if (!zipPath) throw new ArchiveError('BAD_ARGS', '--zip is required');
  const dest = path.resolve(zipPath);
  if (dest === root || dest.startsWith(root + path.sep)) throw new ArchiveError('BAD_OUTPUT', 'zip destination must be outside the archive root');
  await ensureNoSymlinkAncestors(dest, { allowMissingLeaf: true });
  const existing = await fsp.lstat(dest).catch(() => null);
  if (existing) {
    if (!overwrite) throw new ArchiveError('BAD_OUTPUT', 'zip destination already exists');
    if (!existing.isFile()) throw new ArchiveError('BAD_OUTPUT', 'zip destination must be a file path');
  }
  return dest;
}
async function exportProfile(opts = {}) {
  const handle = validateHandle(opts.handle);
  const root = await safeOutputRoot(opts.output);
  const dest = await prepareZipDestination(opts.zip, root, !!opts.overwriteZip);
  const part = dest + '.part';
  if (dest === part) throw new ArchiveError('BAD_OUTPUT', 'zip destination is invalid');
  const paths = profilePaths(root, handle);
  const manifest = await readJson(paths.manifest);
  const status = await readJson(paths.status, { status: 'ACTION_REQUIRED', reason: 'no status exists yet', handle });
  if (!manifest) throw new ArchiveError('BAD_OUTPUT', 'no manifest exists for this handle');
  const receipts = Object.values(manifest.completed || {}).sort((a, b) => String(receiptStableId(a)).localeCompare(String(receiptStableId(b))));
  const maxBytes = asPositiveIntOrDefault(opts.maxZipBytes, ZIP32_HARD_MAX_BYTES, '--max-zip-bytes');
  const maxEntries = asPositiveIntOrDefault(opts.maxZipEntries, ZIP32_HARD_MAX_ENTRIES, '--max-zip-entries');
  const maxFiles = asPositiveIntOrDefault(opts.maxZipFiles, ZIP32_HARD_MAX_FILES, '--max-zip-files');
  if (receipts.length > maxFiles) throw new ArchiveError('BAD_OUTPUT', 'zip source file count exceeds configured limit');
  const sourceFiles = [];
  let sourceBytes = 0;
  for (const receipt of receipts) {
    if (!await verifyReceipt(paths, receipt)) throw new ArchiveError('BAD_OUTPUT', 'zip source receipt verification failed for ' + (receiptStableId(receipt) || 'unknown')); 
    const sourcePath = await ensureSafeFileInsideRoot(root, receipt.path);
    const st = await fsp.stat(sourcePath);
    sourceBytes += st.size;
    if (sourceBytes > maxBytes) throw new ArchiveError('BAD_OUTPUT', 'zip source bytes exceed configured ZIP32-safe limit');
    sourceFiles.push({ receipt, sourcePath, size: st.size });
  }
  const timestamp = new Date().toISOString().replace(/[:]/g, '').replace(/\.\d+Z$/, 'Z');
  const rootEntry = 'frameferry-' + handle + '-' + timestamp;
  const sections = (status.sections || manifest.sections || []).map(statusSectionRecord);
  const index = receipts.map(receipt => ({
    id: receiptStableId(receipt),
    category: receiptCategory(receipt),
    mediaType: receipt.mediaType || 'unknown',
    shortcode: receipt.shortcode ?? null,
    carouselIndex: receipt.carouselIndex ?? 0,
    captionTruncated: receipt.captionTruncated ?? null,
    permalink: receipt.permalink ?? null,
    dateRaw: receipt.dateRaw ?? null,
    dateParsed: receipt.dateParsed ?? null,
    highlightGroup: receipt.highlightGroup ?? null,
    bytes: receipt.bytes,
    sha256: receipt.sha256,
    path: 'media/' + path.basename(receipt.path),
    identityBasis: receiptIdentityBasis(receipt)
  }));
  const zipManifest = {
    version: 1,
    toolVersion: VERSION,
    handle,
    generatedAt: new Date().toISOString(),
    provider: { origin: PROVIDER_ORIGIN, photoUrl: PROVIDER_PHOTO_URL, source: 'instacognito-public-ui' },
    requestedCategories: status.requestedCategories || manifest.requestedCategories || DEFAULT_CATEGORIES,
    mediaTypes: status.mediaTypes || manifest.mediaTypes || DEFAULT_MEDIA_TYPES,
    completeness: {
      packagingStatus: 'COMPLETE',
      archiveStatus: status.status || 'UNKNOWN',
      archiveReason: status.reason || null,
      requestedSectionCount: sections.length,
      completedSectionCount: sections.filter(section => section.status === 'COMPLETE').length
    }
  };
  const generated = new Map();
  generated.set(rootEntry + '/manifest.json', Buffer.from(jsonText(zipManifest)));
  generated.set(rootEntry + '/index.json', Buffer.from(jsonText(index)));
  generated.set(rootEntry + '/sections.json', Buffer.from(jsonText(sections)));
  generated.set(rootEntry + '/README.txt', Buffer.from(zipReadmeText(handle, status)));
  for (const receipt of receipts) {
    const publicReceipt = { ...receipt, category: receiptCategory(receipt), identityBasis: receiptIdentityBasis(receipt) };
    delete publicReceipt.href;
    generated.set(rootEntry + '/receipts/' + receiptStableId(receipt) + '.json', Buffer.from(jsonText(publicReceipt)));
  }
  const checksumLines = [];
  for (const [entryName, buf] of generated.entries()) checksumLines.push(sha256(buf) + '  ' + entryName.slice(rootEntry.length + 1));
  for (const file of sourceFiles) checksumLines.push(file.receipt.sha256 + '  media/' + path.basename(file.receipt.path));
  generated.set(rootEntry + '/checksums.txt', Buffer.from(checksumLines.join('\n') + '\n'));
  if (generated.size + sourceFiles.length > maxEntries) throw new ArchiveError('BAD_OUTPUT', 'zip entry count exceeds configured limit');
  const stalePart = await fsp.lstat(part).catch(() => null);
  if (stalePart) {
    if (!stalePart.isFile()) throw new ArchiveError('BAD_OUTPUT', 'zip temporary .part path already exists and is not a file');
    if (!opts.overwriteZip) throw new ArchiveError('BAD_OUTPUT', 'zip temporary .part already exists; rerun with --overwrite-zip after inspection');
    await fsp.rm(part, { force: true });
  }
  let writer;
  let interrupted;
  const onSignal = async (signal) => {
    interrupted = new ArchiveError('INTERRUPTED', 'zip export interrupted by ' + signal);
    await writer?.abort().catch(() => {});
    await fsp.rm(part, { force: true }).catch(() => {});
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    writer = await ZipWriter.create(part, { maxEntries, maxBytes });
    for (const [entryName, buf] of generated.entries()) await writer.addBuffer(entryName, buf);
    for (const file of sourceFiles) await writer.addFile(rootEntry + '/media/' + path.basename(file.receipt.path), file.sourcePath);
    if (interrupted) throw interrupted;
    await writer.close();
    await fsp.rename(part, dest);
  } catch (err) {
    await writer?.abort().catch(() => {});
    await fsp.rm(part, { force: true }).catch(() => {});
    throw err;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  return {
    zipPath: dest,
    sourceFileCount: sourceFiles.length,
    generatedEntryCount: generated.size,
    totalEntryCount: sourceFiles.length + generated.size,
    maxBytes,
    archiveStatus: status.status || 'UNKNOWN',
    archiveReason: status.reason || null
  };
}
async function statusProfile({ handle, output }) {
  validateHandle(handle);
  const root = await safeOutputRoot(output);
  const paths = profilePaths(root, handle);
  await ensureSafeDir(paths.stateDir, paths.root);
  const status = await readJson(paths.status, { status: 'ACTION_REQUIRED', reason: 'no status exists yet', handle });
  // A status left saying RUNNING by a process that is gone is stale metadata, not a running job.
  // Report what is actually true rather than repeating the claim.
  const owner = await readJson(paths.owner, null);
  const evaluated = evaluateOwnerRecord(owner);
  if (status.status === 'RUNNING' && evaluated.state !== 'ACTIVE') {
    return { ...status, status: 'INTERRUPTED', reason: 'run ' + (owner?.runId || status.runId || 'unknown') + ' stopped at stage ' + (owner?.stage || status.stage || 'unknown') + ' without recording an outcome', ownerState: evaluated.state, owner: owner ? { runId: owner.runId, pid: owner.pid ?? null, stage: owner.stage ?? null, updatedAt: owner.updatedAt ?? null } : null };
  }
  return { ...status, ownerState: evaluated.state };
}
async function doctor({ attachCdp } = {}) {
  const checks = { node: process.versions.node, nodeOk: Number(process.versions.node.split('.')[0]) >= 20, playwright: false, cdpOk: true, zip32ExportLimitBytes: ZIP32_HARD_MAX_BYTES };
  try { require('playwright'); checks.playwright = true; } catch (err) { checks.playwrightError = err.message; }
  if (attachCdp) {
    try { const u = new URL(attachCdp); checks.cdpOk = u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname); }
    catch { checks.cdpOk = false; }
  }
  checks.ok = checks.nodeOk && checks.playwright && checks.cdpOk;
  return checks;
}

module.exports = {
  installRenderObservationProbe, beginRenderObservationGeneration, readRenderObservation, readListingBodyObservation, observeWindowSnapshot, decodeListingResponse,

  VERSION,
  PROVIDER_ORIGIN,
  PROVIDER_PHOTO_URL,
  VALID_CATEGORIES,
  VALID_MEDIA_TYPES,
  ArchiveError,
  DeferredError,
  validateHandle,
  redactSignedUrls,
  safeOutputRoot,
  ensureSafeDir,
  profilePaths,
  atomicWriteJson,
  readJson,
  withLock,
  parseRetryAfter,
  legacyStableMediaId,
  stableMediaId,
  parseDateText,
  normalizeItems,
  parseReportedTotal,
  validateProviderMediaUrl,
  validateRedirectTarget,
  isPrivateIp,
  isPrivateHostLiteral,
  fetchWithValidatedRedirects,
  streamResponseToPart,
  sanitizeSignatureDiagnostics,
  verifyReceipt,
  // The downloader's own identity gate, shared so that every reuse path (including
  // the incremental sync window) is at least as strict as downloadOne's.
  receiptMatchesIdentity,
  receiptStableId,
  receiptCategory,
  downloadOne,
  decideOutcome,
  archiveProfile,
  exportProfile,
  getRenderedCardState,
  PAGINATION_SENTINEL_ATTR,
  installPaginationSentinelProbe,
  attachContinuationRequestMonitor,
  scrollLastCardCenterAndWaitForGrowth,
  scrapeWithPlaywright,
  extractReportedTotalFromPage,
  extractItemsFromPage,
  readRawCardsFromPage,
  extractItemsFromRawCards,
  waitForProfileReady,
  scanReadyProfilePage,
  extractProfileFromPage,
  scrapeCardSection,
  cleanupScrapeBrowser,
  statusProfile,
  doctor,
  isPendingEntry,
  partitionPriorOutcomes,
  reconcileAgainstReceipts,
  loadByteEvidence,
  evaluateOwnerRecord,
  discoveryCoverageSatisfied,
  parseCategories,
  parseMediaTypes, elapsedSince, providerMediaFingerprint, providerMediaIdentity, switchToCategoryTab, waitForSectionReady, extractSectionError, discovery,
  sipBudget: require('./sip-budget.js'),
  sanitizeFailedItem,
};
