import * as drive from './drive.js';
import * as local from './local.js';
import { idb } from './db.js';
import { lib } from './library.js';
import { isTrackTrashed } from './state.js';
import { readTags } from './tags.js';
import { emit, on, toast, debounce, sleep, ls, manualOffline, networkOnline, isOfflineMode, setManualOffline, setNetworkOnline, offlineModeReason, offlineModeLabel, isLocalMode } from './util.js';

export { manualOffline, networkOnline, isOfflineMode, setManualOffline, setNetworkOnline, offlineModeReason, offlineModeLabel };

// ── Offline downloads (Drive mode only) ───────────────
// meta[id] = { m: downloaded by hand, p: needed by a pin, s: genius downloads, q: up next in Now playing }.
// A song is removed only when none is true any more (or when its album is moved to Trash).
// queuedPin: queued automatically (not by hand). queuedOptional: automatic downloads the "Wi-Fi only"
// switch applies to (genius downloads and up next; pins and hand downloads always go ahead).
export const offline = { ids: new Set(), meta: {}, queue: [], queuedPin: new Set(), queuedOptional: new Set(), running: false, current: null, failed: 0, stopped: '' };

const isTrashed = (id) => !!(id && (lib.trashedTrackIds?.has(id) || lib.tracks.get(id)?.trashed || isTrackTrashed(id)));

// ── Automatic downloads on Wi-Fi only (this device) ──
// Chrome on Android reports the connection type; Crate only holds back when it says "cellular".
// Computers don't report one, so they always count as Wi-Fi.
export const wifiOnly = () => ls.get('autoWifiOnly', true);
export function setWifiOnly(v) { ls.set('autoWifiOnly', !!v); if (!isLocalMode() && offline.queue.length && !offline.running) runQueue(); }
export const onCellular = () => navigator.connection?.type === 'cellular';
const held = (id) => wifiOnly() && onCellular() && offline.queuedOptional.has(id);
navigator.connection?.addEventListener?.('change', () => { if (!isLocalMode() && offline.queue.length && !offline.running) runQueue(); });

export async function loadOffline() {
  if (isLocalMode()) return;
  offline.ids = new Set(await idb.keys('offline'));
  offline.meta = (await idb.get('kv', 'offlineMeta')) || {};
  for (const id of offline.ids) if (!offline.meta[id]) offline.meta[id] = { m: true, p: false };
  emit('offline');
}
const saveMeta = debounce(() => { if (!isLocalMode()) idb.put('kv', offline.meta, 'offlineMeta').catch(() => {}); }, 800);
export const isOffline = (id) => !isLocalMode() && offline.ids.has(id);
export const offlineBlob = (id) => (!isLocalMode() && offline.ids.has(id) ? idb.get('offline', id) : Promise.resolve(null));

// Manual "Download for offline"
export function download(ids) {
  if (isLocalMode()) return;
  ids = (ids || []).filter((id) => !isTrashed(id));
  if (!ids.length) return;
  const have = ids.filter((id) => offline.ids.has(id));
  for (const id of have) offline.meta[id] = { ...offline.meta[id], m: true };
  if (have.length) saveMeta();
  // Anything already waiting in the automatic queue now counts as yours (and ignores "Wi-Fi only").
  for (const id of ids) if (offline.queue.includes(id)) { offline.queuedPin.delete(id); offline.queuedOptional.delete(id); }
  const todo = ids.filter((id) => !offline.ids.has(id) && !offline.queue.includes(id));
  if (!todo.length) { toast('Already downloaded'); return; }
  for (const id of todo) offline.queuedPin.delete(id);
  offline.queue.push(...todo);
  navigator.storage?.persist?.().catch(() => {});
  if (isOfflineMode()) {
    toast(manualOffline()
      ? `Queued ${todo.length} ${todo.length === 1 ? 'song' : 'songs'} — downloads resume when Offline mode is turned off`
      : `Queued ${todo.length} ${todo.length === 1 ? 'song' : 'songs'} — downloads resume when back online`);
  } else {
    toast(`Downloading ${todo.length} ${todo.length === 1 ? 'song' : 'songs'} for offline listening`);
  }
  runQueue();
}
// Automatic downloads (pinned music, genius downloads, up next): queue quietly, in order.
// optional: the ids the "Wi-Fi only" switch applies to. front: these are needed soonest (up next).
export function queueAuto(ids, { optional = null, front = false } = {}) {
  if (isLocalMode()) return;
  ids = (ids || []).filter((id) => !isTrashed(id));
  const todo = ids.filter((id) => !offline.ids.has(id) && !offline.queue.includes(id));
  for (const id of ids) { if (optional?.has(id)) offline.queuedOptional.add(id); else offline.queuedOptional.delete(id); }
  for (const id of todo) offline.queuedPin.add(id);
  if (front) {
    // Right after whatever is downloading now, ahead of everything else waiting, in queue order.
    const keep = offline.running && offline.queue.length ? [offline.queue[0]] : [];
    const urgent = ids.filter((id) => !offline.ids.has(id) && id !== keep[0]);
    const want = new Set(urgent);
    offline.queue = [...keep, ...urgent, ...offline.queue.filter((id, i) => !(keep.length && i === 0) && !want.has(id))];
  } else offline.queue.push(...todo);
  if (todo.length) { navigator.storage?.persist?.().catch(() => {}); runQueue(); }
}
// Record why each saved song is here: p = a pin needs it, s = genius downloads, q = up next in Now playing.
export function setAutoFlags(pinSet, smartSet, nextSet = new Set()) {
  if (isLocalMode()) return;
  let n = 0;
  for (const id of offline.ids) {
    const m = offline.meta[id] || { m: true };
    const p = pinSet.has(id), sm = smartSet.has(id), q = nextSet.has(id);
    if (!!m.p !== p || !!m.s !== sm || !!m.q !== q) { offline.meta[id] = { ...m, p, s: sm, q }; n++; }
  }
  if (n) saveMeta();
}
// Remove automatic downloads nothing needs any more, plus any downloaded or queued trashed tracks.
export async function releaseUnneeded(want) {
  if (isLocalMode() || isOfflineMode() || !lib.tracks.size || !lib.lastSync || lib.scan.phase) return;
  const remove = [...offline.ids].filter((id) => isTrashed(id) || (!offline.meta[id]?.m && !want.has(id)));
  offline.queue = offline.queue.filter((id) => !isTrashed(id) && !(offline.queuedPin.has(id) && !want.has(id)));
  for (const id of [...offline.queuedPin]) if (isTrashed(id) || !want.has(id)) offline.queuedPin.delete(id);
  for (const id of [...offline.queuedOptional]) if (isTrashed(id) || !want.has(id)) offline.queuedOptional.delete(id);
  if (remove.length) await removeDownloads(remove, { quiet: true });
}
export async function saveBlob(id, blob, auto = false) {
  if (isLocalMode() || isTrashed(id)) return;
  if (!offline.ids.has(id)) await idb.put('offline', blob, id);
  offline.ids.add(id);
  const m = offline.meta[id] || { m: false, p: false, s: false };
  offline.meta[id] = auto ? m : { ...m, m: true };
  saveMeta();
  emit('offline');
}
// The player can hand over a song it already downloaded, so it isn't fetched twice.
let blobSource = null;
export const setBlobSource = (fn) => { blobSource = fn; };
async function runQueue() {
  if (isLocalMode() || offline.running) return;
  if (isOfflineMode()) {
    if (offline.queue.length) { offline.stopped = manualOffline() ? 'manual' : 'network'; emit('offline'); }
    return;
  }
  offline.running = true; offline.stopped = ''; offline.failed = 0;
  let manualDone = 0;
  while (offline.queue.length) {
    if (isOfflineMode()) { offline.stopped = manualOffline() ? 'manual' : 'network'; break; }
    while (lib.busy && !isOfflineMode()) await sleep(500); // a song you pressed play on comes first
    if (isOfflineMode()) { offline.stopped = manualOffline() ? 'manual' : 'network'; break; }
    // Drop any queued tracks that were moved to Trash while waiting.
    while (offline.queue.length && isTrashed(offline.queue[0])) {
      const dropped = offline.queue.shift();
      offline.queuedPin.delete(dropped);
      offline.queuedOptional.delete(dropped);
    }
    if (!offline.queue.length) break;
    // On mobile data with "Wi-Fi only" on, skip past smart and up-next downloads (they stay queued
    // and continue on Wi-Fi); stop once only those are left.
    const k = offline.queue.findIndex((x) => !held(x));
    if (k < 0) { offline.stopped = 'wifi'; break; }
    if (k > 0) offline.queue.push(...offline.queue.splice(0, k));
    const id = offline.queue[0];
    if (isTrashed(id)) {
      offline.queue.shift();
      offline.queuedPin.delete(id);
      offline.queuedOptional.delete(id);
      continue;
    }
    const pin = offline.queuedPin.has(id);
    offline.current = id;
    emit('offline');
    try {
      const t = lib.tracks.get(id);
      if (t && !isTrashed(id) && !offline.ids.has(id)) {
        const blob = blobSource?.(id) || await drive.media(id, { type: mimeFor(t.ext) });
        if (!isTrashed(id)) await saveBlob(id, blob, pin);
      }
      if (!pin && !isTrashed(id)) manualDone++;
    } catch (e) {
      if (e.name === 'AuthError') { offline.stopped = manualOffline() ? 'manual' : 'auth'; break; }
      if (e.name === 'QuotaExceededError') { offline.stopped = 'full'; toast('This device is out of storage space. Lower the pinned music limit in Settings.'); break; }
      if (e.status === 0) { offline.stopped = manualOffline() ? 'manual' : 'network'; break; }
      offline.failed++;
    }
    offline.queue.shift();
    offline.queuedPin.delete(id);
    offline.queuedOptional.delete(id);
  }
  offline.running = false; offline.current = null;
  emit('offline');
  if (manualDone && !offline.queue.length) toast(offline.failed ? `Downloads finished, ${offline.failed} failed` : 'Downloads finished');
}
// Picks up where it stopped once you're reconnected or back online.
on('auth', () => { if (!isLocalMode() && !isOfflineMode() && offline.queue.length && !offline.running) runQueue(); });
on('offlinemode', () => { if (!isLocalMode() && !isOfflineMode() && offline.queue.length && !offline.running) runQueue(); });
addEventListener('online', () => { if (!isLocalMode() && !isOfflineMode() && offline.queue.length && !offline.running) runQueue(); });

export async function removeDownloads(ids, { quiet = false } = {}) {
  if (isLocalMode()) return;
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!list.length) return;
  await idb.delMany('offline', list);
  for (const id of list) { offline.ids.delete(id); delete offline.meta[id]; }
  const drop = new Set(list);
  offline.queue = offline.queue.filter((id) => !drop.has(id));
  for (const id of list) { offline.queuedPin.delete(id); offline.queuedOptional.delete(id); }
  saveMeta();
  emit('offline');
  if (!quiet) emit('offline-removed', list);
}

// Immediately cancel queued downloads and remove already-downloaded files when an album is moved to Trash
// (or when a library/state sync marks downloaded tracks as trashed).
function purgeTrashedOffline(explicitIds = null) {
  if (isLocalMode()) return;
  const dropSet = new Set(Array.isArray(explicitIds) ? explicitIds : []);
  for (const id of offline.queue) if (isTrashed(id)) dropSet.add(id);
  for (const id of offline.ids) if (isTrashed(id)) dropSet.add(id);
  if (!dropSet.size) return;
  const toRemove = [...dropSet];
  offline.queue = offline.queue.filter((id) => !dropSet.has(id));
  for (const id of toRemove) {
    offline.queuedPin.delete(id);
    offline.queuedOptional.delete(id);
  }
  const downloadedToRemove = toRemove.filter((id) => offline.ids.has(id));
  if (downloadedToRemove.length) {
    removeDownloads(downloadedToRemove, { quiet: true }).catch(() => {});
  } else {
    emit('offline');
  }
}
on('album-trashed', (ev) => purgeTrashedOffline(ev?.trackIds || []));
on('library', () => purgeTrashedOffline());

export async function storageInfo() {
  const est = await navigator.storage?.estimate?.().catch(() => null);
  return { usage: est?.usage || 0, quota: est?.quota || 0, persisted: await navigator.storage?.persisted?.().catch(() => false) };
}

export function mimeFor(ext) {
  return {
    mp3: 'audio/mpeg', mp2: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
    ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm', aif: 'audio/aiff', aiff: 'audio/aiff',
  }[ext] || 'application/octet-stream';
}

// ── Lyrics (.lrc next to the song, or embedded) ───────
const lyricCache = new Map();
export async function lyricsFor(t, blob) {
  if (!t) return null;
  if (lyricCache.has(t.id)) return lyricCache.get(t.id);
  let text = null;
  const lrcId = lib.lrc.get(`${t.folder}/${t.name.replace(/\.[a-z0-9]+$/i, '').toLowerCase()}`);
  if (lrcId) {
    const cached = await idb.get('kv', 'lrc:' + lrcId);
    if (cached) text = cached;
    else if (isLocalMode()) {
      try { text = await (await local.media(lrcId)).text(); await idb.put('kv', text, 'lrc:' + lrcId); } catch { /* ignore */ }
    } else if (!isOfflineMode()) {
      try { text = await (await drive.media(lrcId)).text(); await idb.put('kv', text, 'lrc:' + lrcId); } catch { /* ignore */ }
    }
  }
  if (!text && blob) {
    try {
      const head = new Uint8Array(await blob.slice(0, 2 * 1024 * 1024).arrayBuffer());
      const tg = await readTags({ head, size: blob.size, ext: t.ext, wantLyrics: true, get: async (s, e) => new Uint8Array(await blob.slice(s, e + 1).arrayBuffer()) });
      text = tg.lyrics || null;
    } catch { /* ignore */ }
  }
  const parsed = text ? parseLrc(text) : null;
  if (parsed || blob) lyricCache.set(t.id, parsed); // without the audio yet, try again later
  return parsed;
}

export function parseLrc(text) {
  let offset = 0;
  const lines = [];
  let timed = false;
  for (const raw of text.split(/\r?\n/)) {
    const off = raw.match(/^\[offset:\s*([+-]?\d+)\]/i);
    if (off) { offset = +off[1] / 1000; continue; }
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    const words = raw.replace(/\[[^\]]*\]/g, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
    if (stamps.length) {
      timed = true;
      for (const s of stamps) lines.push({ t: +s[1] * 60 + parseFloat(s[2].replace(':', '.')), text: words });
    } else if (!/^\[[a-z]+:/i.test(raw)) lines.push({ t: null, text: words });
  }
  if (timed) {
    const out = lines.filter((l) => l.t !== null).map((l) => ({ t: Math.max(0, l.t - offset), text: l.text }));
    out.sort((a, b) => a.t - b.t);
    return { timed: true, lines: out };
  }
  return { timed: false, lines: lines.map((l) => ({ t: null, text: l.text })) };
}
