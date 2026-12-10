// Shares the work of reading your library between devices, through Crate's
// private app folder in your Drive:
//   crate-library.0, .1, …   the library index (gzip JSON, split under 4 MB)
//   crate-thumbs-0.bin … 15  small album covers, grouped by album so a new
//                            cover only re-uploads one group
// A new device loads these first and is ready in seconds, instead of reading
// every song's tags again. Every device adds what it learns.
import * as drive from './drive.js';
import { hasToken } from './auth.js';
import { idb } from './db.js';
import {
  lib, exportLibrary, importLibrary, scannedCount, thumbIndex, setThumbIndex, makeThumb,
} from './library.js';
import { emit, on, sleep, debounce, isOfflineMode } from './util.js';

const LIB = 'crate-library';
const THUMB_RE = /^crate-thumbs-(\d+)\.bin$/;
const SHARDS = 16;
const PART = 4 * 1024 * 1024;

let meta = { seen: {}, remoteScanned: 0, remoteTotal: 0, remoteLastSync: 0, updated: 0 };
export const sharedStatus = () => ({ updated: meta.updated });
const saveMeta = () => idb.put('kv', meta, 'sharedMeta').catch(() => {});

// ── gzip ──
async function gzip(text) {
  if (typeof CompressionStream === 'undefined') return new Blob([text], { type: 'application/json' });
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}
async function gunzipText(blob) {
  const h = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (h[0] === 0x1f && h[1] === 0x8b) return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return blob.text();
}
const partNo = (name) => Number(name.slice(LIB.length + 1));
// If the same file name exists more than once (two devices uploading at the
// same moment), use the newest copy.
function newestByName(files) {
  const m = new Map();
  for (const f of files) { const cur = m.get(f.name); if (!cur || f.modifiedTime > cur.modifiedTime) m.set(f.name, f); }
  return [...m.values()];
}
const isLibPart = (f) => f.name.startsWith(LIB + '.') && /^\d+$/.test(f.name.slice(LIB.length + 1));
const libParts = (files) => newestByName(files.filter(isLibPart)).sort((a, b) => partNo(a.name) - partNo(b.name));

// ── Library index ──
export async function pullLibrary() {
  if (isOfflineMode()) return false;
  const parts = libParts(await drive.appDataList());
  if (!parts.length) {
    // Nothing in the app folder (a new Google Cloud project, or it was cleared):
    // forget what we thought was there, so this device uploads its copy again.
    if (meta.seen[LIB] || meta.updated) { meta = { seen: {}, remoteScanned: 0, remoteTotal: 0, remoteLastSync: 0, updated: 0 }; saveMeta(); emit('shared'); }
    return false;
  }
  const stamp = parts.map((p) => p.modifiedTime).join(',');
  if (lib.tracks.size && meta.seen[LIB] === stamp) return false;
  const empty = !lib.tracks.size;
  if (empty) { lib.scan.phase = 'index'; emit('scan', lib.scan); }
  try {
    const blobs = [];
    for (const p of parts) blobs.push(await drive.appDataReadBlob(p.id));
    const data = JSON.parse(await gunzipText(new Blob(blobs)));
    const applied = await importLibrary(data);
    meta.seen[LIB] = stamp;
    meta.remoteScanned = data.tracks.reduce((n, r) => n + (r[6] === 1 ? 1 : 0), 0);
    meta.remoteTotal = data.tracks.length;
    meta.remoteLastSync = data.lastSync || 0;
    meta.updated = Math.max(...parts.map((p) => Date.parse(p.modifiedTime)));
    saveMeta();
    emit('shared');
    return applied;
  } finally {
    if (empty) { lib.scan.phase = ''; emit('scan', lib.scan); }
  }
}

let pushingLib = false;
export async function pushLibrary({ force = false } = {}) {
  if (pushingLib || isOfflineMode() || !lib.tracks.size || !lib.lastSync || !hasToken()) return false;
  if (!force && scannedCount() <= meta.remoteScanned && lib.tracks.size === (meta.remoteTotal || lib.tracks.size) && lib.lastSync <= meta.remoteLastSync) return false;
  pushingLib = true;
  try {
    await pullLibrary().catch(() => {}); // take in other devices' work first
    const blob = await gzip(JSON.stringify(exportLibrary()));
    const files = await drive.appDataList();
    const current = libParts(files);
    const n = Math.max(1, Math.ceil(blob.size / PART));
    const stamps = [], written = new Set();
    for (let i = 0; i < n; i++) {
      const name = `${LIB}.${i}`;
      const r = await drive.appDataWriteBlob(current.find((f) => f.name === name)?.id, name, blob.slice(i * PART, (i + 1) * PART));
      stamps.push(r.modifiedTime);
      written.add(r.id);
    }
    // remove leftover parts and any duplicate copies
    for (const f of files) if (isLibPart(f) && !written.has(f.id)) await drive.appDataDelete(f.id).catch(() => {});
    meta.seen[LIB] = stamps.join(',');
    meta.remoteScanned = scannedCount();
    meta.remoteTotal = lib.tracks.size;
    meta.remoteLastSync = lib.lastSync;
    meta.updated = Date.now();
    saveMeta();
    emit('shared');
    return true;
  } finally { pushingLib = false; }
}

// ── Thumbnails ──
const shardOf = (key) => { let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0; return Math.abs(h) % SHARDS; };
function buildShard(entries) {
  const index = {};
  let off = 0;
  for (const [key, bytes, color] of entries) { index[key] = [off, bytes.length, color || '']; off += bytes.length; }
  const json = new TextEncoder().encode(JSON.stringify(index));
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, json.length);
  return new Blob([head, json, ...entries.map((e) => e[1])], { type: 'application/octet-stream' });
}
async function readShard(blob) {
  const len = new DataView(await blob.slice(0, 4).arrayBuffer()).getUint32(0);
  return { index: JSON.parse(await blob.slice(4, 4 + len).text()), start: 4 + len };
}
export async function loadThumbs() {
  const m = new Map();
  for (let k = 0; k < SHARDS; k++) {
    const blob = await idb.get('kv', 'thumbShard:' + k).catch(() => null);
    if (!blob) continue;
    try {
      const { index, start } = await readShard(blob);
      for (const [key, [off, len, color]] of Object.entries(index)) m.set(key, { blob, start: start + off, len, color });
    } catch { /* damaged group: ignore */ }
  }
  setThumbIndex(m);
}
export async function pullThumbs() {
  if (isOfflineMode()) return false;
  let changed = false;
  for (const f of newestByName(await drive.appDataList())) {
    const k = f.name.match(THUMB_RE)?.[1];
    if (k == null || meta.seen[f.name] === f.modifiedTime) continue;
    await idb.put('kv', await drive.appDataReadBlob(f.id), 'thumbShard:' + k);
    meta.seen[f.name] = f.modifiedTime;
    changed = true;
  }
  if (changed) { saveMeta(); await loadThumbs(); }
  return changed;
}

let pushingThumbs = false;
export async function pushThumbs() {
  if (pushingThumbs || isOfflineMode() || !lib.albums.size || !hasToken()) return false;
  pushingThumbs = true;
  try {
    await pullThumbs().catch(() => {});
    const have = thumbIndex();
    const live = new Set(lib.albumList.map((a) => a.art));
    const files = await drive.appDataList();
    // Groups this device has but the app folder doesn't (e.g. a new Google Cloud project): upload them again.
    const remote = new Set(files.map((f) => f.name));
    const lost = new Set();
    for (const key of have.keys()) { const k = shardOf(key); if (!remote.has(`crate-thumbs-${k}.bin`)) lost.add(k); }
    const missing = [...lib.artKeys].filter((k) => live.has(k) && !have.has(k));
    if (!missing.length && !lost.size) return false;
    const fresh = new Map();
    for (const key of missing) {
      const rec = await idb.get('art', key).catch(() => null);
      if (!rec?.blob) continue;
      try { fresh.set(key, { bytes: new Uint8Array(await (await makeThumb(rec.blob)).arrayBuffer()), color: rec.color }); } catch { /* skip */ }
      if (fresh.size % 25 === 0) await sleep(0); // stay responsive
    }
    if (!fresh.size && !lost.size) return false;
    for (const k of new Set([...[...fresh.keys()].map(shardOf), ...lost])) {
      const entries = [];
      for (const [key, e] of have) {
        if (shardOf(key) !== k || !live.has(key) || fresh.has(key)) continue;
        entries.push([key, new Uint8Array(await e.blob.slice(e.start, e.start + e.len).arrayBuffer()), e.color]);
      }
      for (const [key, v] of fresh) if (shardOf(key) === k) entries.push([key, v.bytes, v.color]);
      if (!entries.length) continue;
      const name = `crate-thumbs-${k}.bin`;
      const blob = buildShard(entries);
      const same = files.filter((f) => f.name === name).sort((a, b) => (b.modifiedTime > a.modifiedTime ? 1 : -1));
      const r = await drive.appDataWriteBlob(same[0]?.id, name, blob);
      for (const f of same.slice(1)) await drive.appDataDelete(f.id).catch(() => {});
      await idb.put('kv', blob, 'thumbShard:' + k);
      meta.seen[name] = r.modifiedTime;
    }
    saveMeta();
    await loadThumbs();
    return true;
  } finally { pushingThumbs = false; }
}

// ── When to share ──
let started = false;
export function startSharing() {
  if (started) return;
  started = true;
  const quiet = (p) => p.catch((e) => console.warn('Library sharing', e?.message || e));
  let lastLib = 0, lastThumbs = 0;
  const libSoon = debounce(() => { if (!isOfflineMode() && Date.now() - lastLib > 10 * 60e3) { lastLib = Date.now(); quiet(pushLibrary()); } else if (!isOfflineMode()) libSoon(); }, 90e3);
  const thumbsSoon = debounce(() => { if (!isOfflineMode() && Date.now() - lastThumbs > 15 * 60e3) { lastThumbs = Date.now(); quiet(pushThumbs()); } else if (!isOfflineMode()) thumbsSoon(); }, 120e3);
  let wasRunning = lib.scan.running;
  on('scan', (s) => {
    // Finished reading tags: share right away.
    if (wasRunning && !s.running && s.done > 0 && !isOfflineMode()) { lastLib = Date.now(); quiet(pushLibrary().then(() => pushThumbs())); }
    wasRunning = s.running;
  });
  on('library', libSoon);
  on('art', thumbsSoon);
  on('auth', (d) => { if (d?.signedIn && !isOfflineMode()) { libSoon(); thumbsSoon(); } });
  libSoon(); thumbsSoon();
  // Pick up other devices' work while this one is open.
  setInterval(() => {
    if (isOfflineMode() || !hasToken() || document.visibilityState !== 'visible') return;
    quiet(pullLibrary()); quiet(pullThumbs());
  }, 10 * 60e3);
}
