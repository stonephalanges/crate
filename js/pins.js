// Pinned albums and playlists download automatically on every device in Drive mode, within
// one storage limit that syncs too. In Local mode, pins organize your favorite albums and
// playlists on Home and the Pinned page (saved on this browser and included in your backup).
// Pin ids:
//   a:<album folder id>|<album name>   an album (folder ids are the same on every device)
//   p:<playlist id>  or  p:favorites   a playlist
import { lib, albumKey } from './library.js';
import * as S from './state.js';
import { offline, queueAuto, setAutoFlags, releaseUnneeded, storageInfo } from './extras.js';
import { norm, emit, on, debounce, ls, toast, isOfflineMode, isLocalMode, isDefaultAlbum, isDefaultTrack, isDefaultId } from './util.js';
import { albumHeat, COOL_NOTICE, lastPlayed as albumLastPlayed } from './heat.js';

export const albumPinId = (a) => `a:${a.folder}|${norm(a.title)}`;
export const playlistPinId = (id) => `p:${id}`;

const trackSize = (t) => Number(t?.size) || 0;

// Album names can change as tags are read, so find a pinned album by its folder
// first, and only use the name when one folder holds several albums.
// Since `lib.albumList` excludes trashed albums, a trashed pinned album returns null here
// (hiding it from Pinned and stopping downloads while keeping its pin record in `state.pins` so Restore brings it back).
export function findAlbum(pin) {
  const body = pin.slice(2), bar = body.indexOf('|');
  const folder = body.slice(0, bar), name = body.slice(bar + 1);
  const inFolder = lib.albumList.filter((a) => a.folder === folder);
  if (inFolder.length <= 1) return inFolder[0] || null;
  return inFolder.find((a) => norm(a.title) === name) || null;
}
function resolve(pin) {
  if (pin.startsWith('a:')) {
    const a = findAlbum(pin);
    return a ? { pin, kind: 'album', album: a, title: a.title, tracks: a.tracks } : null;
  }
  if (pin.startsWith('p:')) {
    const id = pin.slice(2);
    const ids = id === 'favorites' ? S.favoriteIds() : S.getPlaylist(id)?.tracks;
    if (!ids) return null;
    const tracks = ids
      .map((x) => lib.tracks.get(x))
      .filter((t) => t && !t.trashed && !lib.trashedTrackIds?.has(t.id));
    return { pin, kind: 'playlist', title: id === 'favorites' ? 'Favorites' : S.getPlaylist(id).name, tracks };
  }
  return null;
}

export function pinOfAlbum(a) {
  if (!a) return null;
  for (const pin of S.pinnedIds()) if (pin.startsWith(`a:${a.folder}|`) && findAlbum(pin) === a) return pin;
  return null;
}
export const isAlbumPinned = (a) => !!pinOfAlbum(a);
export const isPlaylistPinned = (id) => S.isPinned(playlistPinId(id));

export function toggleAlbumPin(a) {
  const pin = pinOfAlbum(a);
  if (pin) S.setPinned(pin, false); else S.setPinned(albumPinId(a), true);
  return !pin;
}
export function togglePlaylistPin(id) {
  const pin = playlistPinId(id), on = !S.isPinned(pin);
  S.setPinned(pin, on);
  return on;
}

// What this device should hold for pins. Pinned albums and playlists are always kept
// offline and count against the single combined offline storage budget; Genius fills the rest.
let plan = { items: [], want: new Set(), bytes: 0, limit: Infinity };
export const currentPlan = () => plan;
export function makePlan() {
  const limit = isLocalMode() ? Infinity : geniusGB() * 1024 ** 3;
  const want = new Set();
  let bytes = 0;
  const items = [];
  for (const pin of S.pinnedIds()) {
    const r = resolve(pin);
    if (!r) continue;
    const fresh = r.tracks.filter((t) => !want.has(t.id));
    const size = fresh.reduce((s, t) => s + trackSize(t), 0);
    r.size = r.tracks.reduce((s, t) => s + trackSize(t), 0);
    r.fits = true;
    for (const t of fresh) want.add(t.id);
    bytes += size;
    items.push(r);
  }
  return { items, want, bytes, limit };
}

// How a pinned album or playlist is doing on this device.
export function pinStatus(pin) {
  if (isLocalMode()) return null;
  const r = plan.items.find((x) => x.pin === pin);
  if (!r) return null;
  const have = r.tracks.filter((t) => offline.ids.has(t.id)).length;
  return { fits: r.fits, have, total: r.tracks.length, size: r.size, done: have === r.tracks.length };
}

let ready = false;
// ── Genius downloads (Drive mode only; replaces Smart downloads) ──
// Ranks every eligible album with buildLikelihoodScorer() (including the top 15 Cool Music
// picks interleaved into every 3rd spot #3..#45), then walks down the list adding albums
// until the GB budget is full.
//  - Budget counts ONLY music that Genius alone is holding (pinned, hand-downloaded, and
//    Up Next songs don't count twice).
//  - Hysteresis prevents churn as scores shift: already-held Genius albums stay unless they
//    fall well below the cutoff (outside the 1.2× budget window), and new additions after
//    initial fill are capped per pass.
//  - An album that doesn't fit is skipped, and the walk continues to smaller albums up to a
//    skip limit (GENIUS_MAX_SKIPS).
export const GENIUS_MIN_GB = 0.5;
export const GENIUS_STEP_GB = 0.5;
export const GENIUS_FALLBACK_MAX_GB = 100;
export const GENIUS_HEADROOM_BYTES = 0.5 * 1024 ** 3;
export const GENIUS_GB_OPTIONS = [5, 10, 25, 50, 100];
const GENIUS_HYSTERESIS = 1.2;
const GENIUS_MAX_SKIPS = 10;
const GENIUS_MAX_CHURN_ALBUMS = 3;
const GENIUS_MAX_CHURN_FRAC = 0.15;

// Latest browser storage estimate for dynamic Genius downloads slider scaling:
// caps the slider and effective budget to browser quota minus non-Genius usage and 0.5 GB safety headroom.
let _geniusStorageEst = { usage: 0, quota: 0 };

function roundHalfGB(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 10;
  return Math.max(GENIUS_MIN_GB, Math.round(n * 2) / 2);
}

// Bytes currently stored on this device for the combined Pinned + Genius pool.
export function combinedPoolOnDeviceBytes() {
  let bytes = 0;
  for (const id of offline.ids) {
    const m = offline.meta[id];
    if (m?.p || (m?.s && !m?.m && !m?.q)) {
      bytes += trackSize(lib.tracks.get(id));
    }
  }
  return bytes;
}

export function computeGeniusMaxGB(est = _geniusStorageEst) {
  const quota = Number(est?.quota) || 0;
  const usage = Number(est?.usage) || 0;
  if (!(quota > 0)) {
    return {
      maxGB: GENIUS_FALLBACK_MAX_GB,
      hasQuota: false,
      quotaBytes: 0,
      usageBytes: usage,
      otherUsedBytes: 0,
      availBytes: Infinity,
    };
  }
  const poolBytes = combinedPoolOnDeviceBytes();
  const otherUsedBytes = Math.max(0, usage - poolBytes);
  const availBytes = Math.max(0, quota - otherUsedBytes - GENIUS_HEADROOM_BYTES);
  const rawMaxGB = Math.floor((availBytes / 1024 ** 3) * 2) / 2;
  const maxGB = Math.max(GENIUS_MIN_GB, Math.min(GENIUS_FALLBACK_MAX_GB, rawMaxGB));
  return {
    maxGB,
    hasQuota: true,
    quotaBytes: quota,
    usageBytes: usage,
    otherUsedBytes,
    availBytes,
  };
}

export const geniusMaxGB = () => computeGeniusMaxGB(_geniusStorageEst).maxGB;

export async function refreshGeniusStorageEstimate() {
  const st = await storageInfo().catch(() => ({ usage: 0, quota: 0, persisted: false }));
  _geniusStorageEst = { usage: Number(st?.usage) || 0, quota: Number(st?.quota) || 0 };
  return computeGeniusMaxGB(_geniusStorageEst);
}

// Migrate legacy smartDownloads (boolean) and smartCount (5/10/15 -> 5/10/25 GB) once per device.
function migrateLegacySmartSettings() {
  if (ls.get('geniusDownloads', null) === null) {
    const oldOn = ls.get('smartDownloads', null);
    ls.set('geniusDownloads', oldOn === null ? true : !!oldOn);
  }
  if (ls.get('geniusGB', null) === null) {
    const oldCount = Number(ls.get('smartCount', null));
    const mappedGB = oldCount >= 15 ? 25 : oldCount >= 10 ? 10 : oldCount >= 5 ? 5 : 10;
    ls.set('geniusGB', mappedGB);
  }
}
migrateLegacySmartSettings();

export function geniusCachedSummary() {
  let tracks = 0;
  let bytes = 0;
  for (const id of offline.ids) {
    const m = offline.meta[id];
    if (m?.s && !m.m && !m.p && !m.q) {
      tracks++;
      bytes += trackSize(lib.tracks.get(id)) || Number(m.size) || 0;
    }
  }
  return { tracks, bytes };
}

export const geniusOn = () => !isLocalMode() && !!ls.get('geniusDownloads', true);
export function setGeniusOn(v) {
  const onVal = !!v;
  ls.set('geniusDownloads', onVal);
  ls.set('smartDownloads', onVal);
  if (!onVal) {
    geniusHeldKeys.clear();
    geniusSeeded = false;
    ls.del('geniusAlbums');
  }
  reconcile();
}
// Saved target budget (in 0.5 GB increments, clamped to [0.5, geniusMaxGB()]).
export const geniusSavedGB = () => {
  const raw = Number(ls.get('geniusGB', 10));
  return Math.min(GENIUS_FALLBACK_MAX_GB, roundHalfGB(Number.isFinite(raw) && raw > 0 ? raw : 10));
};
export const geniusGB = () => Math.min(geniusSavedGB(), geniusMaxGB());
export function setGeniusGB(gb, { reconcileNow: doReconcile = true } = {}) {
  const max = geniusMaxGB();
  const next = Math.min(max, roundHalfGB(gb));
  ls.set('geniusGB', next);
  if (doReconcile) reconcile();
  return next;
}

let geniusHeldKeys = new Set(Array.isArray(ls.get('geniusAlbums', null)) ? ls.get('geniusAlbums', []) : []);
let geniusSeeded = geniusHeldKeys.size > 0;
let lastGeniusBudgetBytes = 0;

function persistGeniusHeldKeys() {
  try { ls.set('geniusAlbums', [...geniusHeldKeys]); } catch {}
}

let smart = { albums: [], want: new Set(), bytes: 0, downloadedBytes: 0, downloadedAlbums: 0, limit: 0, totalLimit: 0, pinnedBytes: 0, pinsExceedLimit: false, gb: 10, recent: [], added: [], fresh: [] };
export const currentGenius = () => smart;

// Cost of an album to the Genius budget: only songs NOT already held by pins (p), hand downloads (m), or Up Next (q).
function albumGeniusBytes(a, otherHeldSet) {
  let sum = 0;
  for (const t of a.tracks) {
    if (!t || t.trashed || lib.trashedTrackIds?.has(t.id)) continue;
    if (otherHeldSet.has(t.id) || offline.meta[t.id]?.m) continue;
    sum += trackSize(t);
  }
  return sum;
}

export function makeSmart(pinWant = plan.want, nextWant = new Set(upNextSource()), pinBytes = plan.bytes) {
  const gb = geniusGB();
  const totalLimit = gb * 1024 ** 3;
  const pinnedBytes = Number(pinBytes) || 0;
  const limit = Math.max(0, totalLimit - pinnedBytes);
  if (!geniusOn() || !lib.albumList.length) {
    return { albums: [], want: new Set(), bytes: 0, downloadedBytes: 0, downloadedAlbums: 0, limit, totalLimit, pinnedBytes, pinsExceedLimit: false, gb, recent: [], added: [], fresh: [] };
  }
  if (limit <= 0) {
    geniusHeldKeys.clear();
    geniusSeeded = true;
    persistGeniusHeldKeys();
    return { albums: [], want: new Set(), bytes: 0, downloadedBytes: 0, downloadedAlbums: 0, limit: 0, totalLimit, pinnedBytes, pinsExceedLimit: true, gb, recent: [], added: [], fresh: [] };
  }

  const otherHeld = new Set([...pinWant, ...nextWant]);

  // Seed geniusHeldKeys on first upgrade from any albums currently on disk with meta.s === true
  if (!geniusSeeded && offline.ids.size > 0) {
    for (const a of lib.albumList) {
      if (a.trashed) continue;
      const hasSmartTrack = a.tracks.some((t) => offline.ids.has(t.id) && offline.meta[t.id]?.s && !otherHeld.has(t.id) && !offline.meta[t.id]?.m);
      if (hasSmartTrack) geniusHeldKeys.add(a.key);
    }
    geniusSeeded = true;
  }

  // Prune any trashed or missing albums from geniusHeldKeys immediately
  for (const k of [...geniusHeldKeys]) {
    const a = lib.albums.get(k);
    if (!a || a.trashed) geniusHeldKeys.delete(k);
  }

  const scorer = buildLikelihoodScorer();
  const ranked = scorer.ordered || [...lib.albumList]
    .filter((a) => !a.trashed && a.tracks?.length)
    .sort((x, y) => ((scorer.results.get(x.key)?.rank || Infinity) - (scorer.results.get(y.key)?.rank || Infinity)));

  const costMap = new Map();
  for (const a of ranked) costMap.set(a.key, albumGeniusBytes(a, otherHeld));

  // Build the hysteresis survival window: walk ranked albums up to limit * GENIUS_HYSTERESIS (1.2× budget).
  // Any previously-held Genius album inside this window stays eligible for retention unless the budget shrank.
  const hysteresisLimit = limit * GENIUS_HYSTERESIS;
  const inHysteresisWindow = new Set();
  let winBytes = 0;
  let winSkips = 0;
  for (const a of ranked) {
    const cost = costMap.get(a.key) || 0;
    if (cost === 0) {
      // Already covered by a pin, hand download, or Up Next: never counts against the Genius budget
      continue;
    }
    if (winBytes + cost <= hysteresisLimit) {
      inHysteresisWindow.add(a.key);
      winBytes += cost;
    } else if (++winSkips >= GENIUS_MAX_SKIPS) {
      break;
    }
  }

  // Pass 1: Keep already-held Genius albums (in rank order) that are still inside the 1.2× window and fit in `limit`.
  const chosen = [];
  const chosenKeys = new Set();
  let usedBytes = 0;
  const hadPriorSet = geniusHeldKeys.size > 0;
  const budgetRaised = lastGeniusBudgetBytes > 0 && limit > lastGeniusBudgetBytes;

  for (const a of ranked) {
    if (!geniusHeldKeys.has(a.key) || !inHysteresisWindow.has(a.key)) continue;
    const cost = costMap.get(a.key) || 0;
    if (cost === 0) continue; // now covered by a pin/manual/up-next, so Genius doesn't need to hold it
    const isDownloaded = a.tracks.some((t) => offline.ids.has(t.id));
    if (!isDownloaded && !offline.queue.some((id) => a.tracks.some((t) => t.id === id))) continue;
    if (usedBytes + cost <= limit) {
      chosen.push(a);
      chosenKeys.add(a.key);
      usedBytes += cost;
    }
  }

  // Pass 2: Walk down the ranked list to fill remaining budget, skipping albums that don't fit (up to GENIUS_MAX_SKIPS).
  // To prevent churn when scores shift during normal listening, if we already have a populated Genius set (>=70% full)
  // and the user didn't just raise the GB setting, cap how much newly-added music gets queued in a single pass.
  const steadyState = hadPriorSet && !budgetRaised && usedBytes >= limit * 0.7;
  const maxNewBytes = steadyState ? Math.max(350 * 1024 * 1024, limit * GENIUS_MAX_CHURN_FRAC) : Infinity;
  const maxNewAlbums = steadyState ? GENIUS_MAX_CHURN_ALBUMS : Infinity;

  let skips = 0;
  let newBytes = 0;
  let newAlbums = 0;

  for (const a of ranked) {
    if (chosenKeys.has(a.key)) continue;
    const cost = costMap.get(a.key) || 0;
    if (cost === 0) continue; // Pinned, hand-downloaded, or Up Next: skip without counting as a size skip
    if (usedBytes + cost <= limit) {
      if (newAlbums >= maxNewAlbums || (newAlbums > 0 && newBytes + cost > maxNewBytes)) break;
      chosen.push(a);
      chosenKeys.add(a.key);
      usedBytes += cost;
      newBytes += cost;
      newAlbums++;
    } else {
      skips++;
      if (skips >= GENIUS_MAX_SKIPS) break;
    }
  }

  // Keep `chosen` in Play likelihood rank order so the highest-ranked albums download first.
  const rankOf = (a) => scorer.results.get(a.key)?.rank || Infinity;
  chosen.sort((x, y) => rankOf(x) - rankOf(y));

  geniusHeldKeys = new Set(chosen.map((a) => a.key));
  geniusSeeded = true;
  lastGeniusBudgetBytes = limit;
  persistGeniusHeldKeys();

  // Only include tracks that aren't already held by a pin, hand download, or Up Next.
  const want = new Set();
  let downloadedBytes = 0;
  let downloadedAlbums = 0;
  for (const a of chosen) {
    let anyTrackOnDevice = false;
    for (const t of a.tracks) {
      if (!t || t.trashed || lib.trashedTrackIds?.has(t.id)) continue;
      if (otherHeld.has(t.id) || offline.meta[t.id]?.m) continue;
      want.add(t.id);
      if (offline.ids.has(t.id)) {
        downloadedBytes += trackSize(t);
        anyTrackOnDevice = true;
      }
    }
    if (anyTrackOnDevice) downloadedAlbums++;
  }

  return {
    albums: chosen,
    want,
    bytes: usedBytes,
    downloadedBytes,
    downloadedAlbums,
    limit,
    totalLimit,
    pinnedBytes,
    pinsExceedLimit: false,
    gb,
    recent: [],
    added: [],
    fresh: [],
  };
}

// Read-only offline reconstruction of `smart` from already-downloaded device state.
// Uses `geniusHeldKeys` (falling back to albums with songs on the device flagged `meta.s` and not `m`/`p`/`q`
// if the set is empty), skips trashed albums, and fills `want`, `bytes`, `downloadedBytes`, `downloadedAlbums`,
// `limit`, `totalLimit`, `pinnedBytes`, and `gb` the same way `makeSmart()` does without modifying
// `geniusHeldKeys`, persisting keys, or triggering any downloads or deletions.
export function rebuildSmartFromDevice(pinWant = plan.want, nextWant = new Set(upNextSource()), pinBytes = plan.bytes) {
  const gb = geniusGB();
  const totalLimit = gb * 1024 ** 3;
  const pinnedBytes = Number(pinBytes) || 0;
  const limit = Math.max(0, totalLimit - pinnedBytes);
  const pinsExceedLimit = limit <= 0 && totalLimit > 0 && pinnedBytes >= totalLimit;
  if (!geniusOn() || !lib.albumList.length) {
    return { albums: [], want: new Set(), bytes: 0, downloadedBytes: 0, downloadedAlbums: 0, limit, totalLimit, pinnedBytes, pinsExceedLimit: false, gb, recent: [], added: [], fresh: [] };
  }

  const otherHeld = new Set([...pinWant, ...nextWant]);
  const candidateMap = new Map();

  for (const k of geniusHeldKeys) {
    const a = lib.albums.get(k);
    if (!a || a.trashed || isDefaultAlbum(a) || !a.tracks?.length) continue;
    candidateMap.set(a.key, a);
  }

  if (!candidateMap.size && offline.ids.size > 0) {
    for (const a of lib.albumList) {
      if (!a || a.trashed || isDefaultAlbum(a) || !a.tracks?.length) continue;
      const hasGeniusOnlyOnDevice = a.tracks.some((t) => {
        if (!t || t.trashed || lib.trashedTrackIds?.has(t.id) || !offline.ids.has(t.id)) return false;
        if (otherHeld.has(t.id)) return false;
        const m = offline.meta[t.id];
        return !!(m?.s && !m.m && !m.p && !m.q);
      });
      if (hasGeniusOnlyOnDevice) candidateMap.set(a.key, a);
    }
  }

  const scorer = buildLikelihoodScorer();
  const rankOf = (a) => scorer.results.get(a.key)?.rank || Infinity;
  const chosen = [...candidateMap.values()].sort((x, y) => rankOf(x) - rankOf(y));

  const want = new Set();
  let usedBytes = 0;
  let downloadedBytes = 0;
  let downloadedAlbums = 0;

  for (const a of chosen) {
    let anyTrackOnDevice = false;
    for (const t of a.tracks) {
      if (!t || t.trashed || lib.trashedTrackIds?.has(t.id)) continue;
      if (otherHeld.has(t.id) || offline.meta[t.id]?.m) continue;
      const sz = trackSize(t);
      usedBytes += sz;
      want.add(t.id);
      if (offline.ids.has(t.id)) {
        downloadedBytes += sz;
        anyTrackOnDevice = true;
      }
    }
    if (anyTrackOnDevice) downloadedAlbums++;
  }

  return {
    albums: chosen,
    want,
    bytes: usedBytes,
    downloadedBytes,
    downloadedAlbums,
    limit,
    totalLimit,
    pinnedBytes,
    pinsExceedLimit,
    gb,
    recent: [],
    added: [],
    fresh: [],
  };
}

// ── Up next: the song playing and the next 25 in Now playing stay downloaded (Drive mode only) ──
export const UP_NEXT = 25;
let upNextSource = () => [];
export const setUpNextSource = (fn) => { upNextSource = fn; };
export function reconcile() { return reconcileNow(); }
async function reconcileNow() {
  // Never act on an empty or half-loaded/scanning library, and never delete anything in Local or Offline mode.
  if (!lib.tracks.size || !lib.lastSync || lib.scan.phase) return;
  if (isLocalMode()) {
    plan = makePlan();
    ready = true;
    emit('pins', plan);
    return;
  }
  if (isOfflineMode()) {
    plan = makePlan();
    const next = new Set(upNextSource());
    smart = rebuildSmartFromDevice(plan.want, next, plan.bytes);
    ready = true;
    emit('pins', plan);
    return;
  }
  await refreshGeniusStorageEstimate();
  plan = makePlan();
  const next = new Set(upNextSource());
  smart = makeSmart(plan.want, next, plan.bytes);
  ready = true;
  const want = new Set([...plan.want, ...smart.want, ...next]);
  setAutoFlags(plan.want, smart.want, next);
  await releaseUnneeded(want);
  // Refresh downloaded tallies after releasing any unneeded tracks so the UI line is exact.
  let dlBytes = 0, dlAlbums = 0;
  for (const a of smart.albums) {
    let anyOnDevice = false;
    for (const t of a.tracks) {
      if (smart.want.has(t.id) && offline.ids.has(t.id)) {
        dlBytes += trackSize(t);
        anyOnDevice = true;
      }
    }
    if (anyOnDevice) dlAlbums++;
  }
  smart.downloadedBytes = dlBytes;
  smart.downloadedAlbums = dlAlbums;
  // Up next first: those are needed soonest. "Wi-Fi only" applies to them and to Genius downloads.
  const optionalNext = new Set([...next].filter((id) => !plan.want.has(id)));
  queueAuto([...next].filter((id) => !offline.ids.has(id)), { optional: optionalNext, front: true });
  // Pinned music first, then Genius downloads in rank order.
  const order = [
    ...plan.items.filter((r) => r.fits).flatMap((r) => r.tracks.map((t) => t.id)),
    ...smart.albums.flatMap((a) => a.tracks.map((t) => t.id)).filter((id) => smart.want.has(id)),
  ];
  const optionalSmart = new Set([...smart.want].filter((id) => !plan.want.has(id)));
  queueAuto([...new Set(order)].filter((id) => want.has(id) && !offline.ids.has(id)), { optional: optionalSmart });
  emit('pins', plan);
}
export const pinsReady = () => ready;

function migratePinLimitToCombinedBudget() {
  if (ls.get('pinLimitMigratedV103', false)) return;
  const oldPinGB = S.legacyPinLimitGB?.();
  if (typeof oldPinGB === 'number' && Number.isFinite(oldPinGB)) {
    const maxGB = geniusMaxGB();
    if (oldPinGB === 0) {
      if (maxGB > geniusSavedGB()) setGeniusGB(maxGB, { reconcileNow: false });
    } else if (oldPinGB > geniusSavedGB()) {
      setGeniusGB(Math.min(maxGB, oldPinGB), { reconcileNow: false });
    }
  }
  ls.set('pinLimitMigratedV103', true);
}

export function initPins() {
  migratePinLimitToCombinedBudget();
  const soon = debounce(() => reconcile().catch((e) => console.warn('Pinned music', e)), 1500);
  on('state', soon);
  on('library', soon);
  on('album-trashed', () => { _lkCache = null; reconcile().catch(() => {}); });
  on('album-restored', () => { _lkCache = null; reconcile().catch(() => {}); });
  if (!isLocalMode()) {
    on('auth', soon);
    on('upnext', soon); // the player: a new song, or the queue changed
    on('offline', debounce(() => {
      if (!smart.albums.length && lib.tracks.size && lib.lastSync && !lib.scan.phase) {
        plan = makePlan();
        const next = new Set(upNextSource());
        smart = rebuildSmartFromDevice(plan.want, next, plan.bytes);
      } else if (smart.albums.length) {
        let dlBytes = 0, dlAlbums = 0;
        for (const a of smart.albums) {
          let anyOnDevice = false;
          for (const t of a.tracks) {
            if (smart.want.has(t.id) && offline.ids.has(t.id)) {
              dlBytes += trackSize(t);
              anyOnDevice = true;
            }
          }
          if (anyOnDevice) dlAlbums++;
        }
        smart.downloadedBytes = dlBytes;
        smart.downloadedAlbums = dlAlbums;
      }
      emit('pins', plan);
    }, 400));
    addEventListener('online', soon);
  }
  setInterval(soon, 3600e3); // a new week's picks arrive even if Crate stays open
  soon();
}

// Pinned albums in pin order (most recent first), for showing at the top of lists.
export function pinnedAlbums() {
  const out = [];
  for (const pin of S.pinnedIds()) if (pin.startsWith('a:')) { const a = findAlbum(pin); if (a && !out.includes(a)) out.push(a); }
  return out;
}

// ── Listening history ──
// Same stable album ids as pins ('a:<folder>|<album>').
export const albumHistoryId = (t) => { const a = t && lib.albums.get(t.akey); return a ? albumPinId(a) : null; };
// Newest first, after turning older plays into album entries the first time.
export function listeningHistory() {
  if (!Object.keys(S.state.history || {}).length && lib.tracks.size) {
    const last = new Map();
    for (const [tid, st] of Object.entries(S.state.stats)) {
      const k = albumHistoryId(lib.tracks.get(tid));
      if (k && (last.get(k) || 0) < st.l) last.set(k, st.l);
    }
    S.seedHistory([...last]);
  }
  return S.historyList();
}

// ── "Something you haven't played": this week's picks ──
// Albums with no plays, in an order that changes every day or every Monday (a
// synced setting) and is the same on every device (seeded by the date and each
// album's stable id, not random).
const seedHash = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
export function weekKey(d = new Date()) {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
  return `${monday.getFullYear()}-${monday.getMonth() + 1}-${monday.getDate()}`;
}
// The current pick period: today, or this week's Monday.
export function periodKey(d = new Date()) {
  if (S.pickEvery() === 'day') return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  return weekKey(d);
}
// Cool Music: albums you've never played, plus frozen ones (no plays in 12 months), in an order that
// changes with the picks. Any play takes an album off it. (Was "Something you haven't played" + Frozen.)
export function unplayedThisWeek() {
  const played = new Set();
  for (const [tid, st] of Object.entries(S.state.stats)) {
    if (st.c > 0) {
      const t = lib.tracks.get(tid);
      if (t && !t.trashed) played.add(t.akey);
    }
  }
  const wk = periodKey();
  return lib.albumList.filter((a) => !isDefaultAlbum(a) && (!played.has(a.key) || albumHeat(a).frozen))
    .map((a) => [seedHash(wk + albumPinId(a)), a]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
}

// ── Digging progress, goals, and the freezer (see heat.js) ──
const nPlayed = (a) => a.tracks.reduce((n, t) => n + (S.playCount(t.id) > 0 ? 1 : 0), 0);
// How much of the library you've dug into.
// "Played something from": albums with a play in the last 12 months (frozen ones drop out until thawed).
// "Heard all the way through" and "gold star" (every song played 3+ times) stay all-time.
const isAlbumAvail = (a) => !isOfflineMode() || a.tracks.some((t) => offline.ids.has(t.id));
let coolFilterFn = null;
export const setCoolFilter = (fn) => { coolFilterFn = typeof fn === 'function' ? fn : null; };
// Shared Cool Music album list (never-played + frozen), respecting Offline mode and any active Cool Music filter.
export function coolAlbums() {
  const list = unplayedThisWeek().filter(isAlbumAvail);
  return coolFilterFn ? list.filter(coolFilterFn) : list;
}

export function digStats() {
  let played = 0, full = 0, gold = 0, total = 0;
  for (const a of lib.albumList) {
    if (isDefaultAlbum(a)) continue;
    total++;
    const n = nPlayed(a);
    if (n) {
      const h = albumHeat(a);
      if (!h.frozen) played++;
      if (n === a.tracks.length) full++;
      if (h.star) gold++;
    }
  }
  return { total, played, full, gold, pct: total ? played / total : 0 };
}

// Per-artist 3-layer catalog progress across that artist's own & linked albums (ar.albums, excluding "appears on" guest albums).
// In Offline mode, counts only offline-available albums (albumAvail), matching the page's visible albums.
export function artistProgress(ar) {
  const albums = (isOfflineMode() ? (ar?.albums || []).filter(isAlbumAvail) : (ar?.albums || [])).filter((a) => !isDefaultAlbum(a));
  let played = 0, full = 0, gold = 0;
  for (const a of albums) {
    if (!a.tracks.length) continue;
    const n = nPlayed(a);
    const h = albumHeat(a);
    if (n > 0 && !h.frozen) played++;
    if (n === a.tracks.length) full++;
    if (h.star) gold++;
  }
  const total = albums.length;
  return { total, played, full, gold, pct: total ? played / total : 0 };
}

// Summary 3-layer progress across a list of artists (counting each artist with >=1 visible album once):
//   played: artists with at least one album played and not frozen
//   full:   artists whose every album is heard all the way through
//   gold:   artists whose every album is gold star
export function artistsSummary(list = lib.artistList) {
  let total = 0, played = 0, full = 0, gold = 0;
  for (const ar of list || []) {
    const p = artistProgress(ar);
    if (!p.total) continue;
    total++;
    if (p.played > 0) played++;
    if (p.full === p.total) full++;
    if (p.gold === p.total) gold++;
  }
  return { total, played, full, gold, pct: total ? played / total : 0 };
}
// Songs of this album you've played at least once: [played, total].
export const heardOf = (a) => [nPlayed(a), a.tracks.length];
// When the current goal period began: this Monday, or today if picks change daily.
export function periodStart(d = new Date()) {
  if (S.pickEvery() === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime();
}
export const periodWord = () => (S.pickEvery() === 'day' ? 'today' : 'this week');
// The dig goal: new albums (first play of anything from them) each week, Monday to Sunday, whatever
// the picks setting. Fixed; no longer a setting.
export const DIG_GOAL = 60;
export function weekStart(d = new Date()) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime(); }
// The dig badge: 5 levels. 1-4 at a quarter, half, three quarters and all of the goal; 5 past it.
export const DIG_STEPS = [15, 30, 45, 60, 61];
export function digLevel(n = digThisPeriod()) { let L = 0; for (const s of DIG_STEPS) if (n >= s) L++; return L; }
// Albums you played for the first time this week.
// Albums taken off Cool Music this week: first plays and thaws (an album counts once).
export function digThisPeriod() {
  const from = weekStart(), ids = new Set();
  for (const k of ['firsts', 'thawed']) for (const [id, t] of Object.entries(S.state[k] || {})) if (t >= from) ids.add(id);
  return ids.size;
}
// Passed to recordPlay: what this play means for its album. `first` when it is the first play from
// the album, `frozen` when the album had frozen (so this play thaws it). null for an ordinary play.
export function firstPlayInfo(t) {
  if (!t || isDefaultTrack(t)) return null;
  const a = lib.albums.get(t.akey);
  if (!a || isDefaultAlbum(a)) return null;
  const first = !nPlayed(a), frozen = albumHeat(a).frozen;
  return first || frozen ? { id: albumPinId(a), first, frozen } : null;
}
// Albums with no plays for 12 months, in an order that changes with the picks.
export function frozenAlbums() {
  const wk = periodKey() + 'frozen';
  return lib.albumList.filter((a) => !isDefaultAlbum(a) && albumHeat(a).frozen)
    .map((a) => [seedHash(wk + albumPinId(a)), a]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
}
// Every album that has gone at least 3 months without a play (never-played ones included), coldest
// first; frozen ones have their own page.
export function coolingAlbums() {
  return lib.albumList.filter((a) => !isDefaultAlbum(a)).map((a) => [albumHeat(a), a]).filter(([h]) => !h.frozen && h.cold >= COOL_NOTICE)
    .sort((x, y) => y[0].cold - x[0].cold).map((x) => x[1]);
}
// Just the gold-star ones, for the occasional "starting to cool off" note (the whole library would be too many).
export const thawedCount = () => Object.keys(S.state.thawed || {}).length;

// A quiet message when you pass 25, 50, 75 or 100 percent, or reach your goal.
// The first check only notes where things stand, so opening Crate never announces old news.
const MILESTONES = { 25: 'A quarter of your albums played. Nice digging.', 50: 'Halfway: you’ve played something from half your albums.', 75: 'Three quarters of your albums played.', 100: 'You’ve played something from every album.' };
const THAW_MILESTONES = { 1: 'First thaw: you brought an album back from the freezer.', 5: 'Five albums thawed. The freezer is getting emptier.', 10: 'Ten albums thawed out.', 25: '25 albums brought back from the freezer.', 50: 'Fifty albums thawed. Nothing stays frozen for long.', 100: 'A hundred albums thawed.' };
let nudgePrimed = false;
export function checkNudges() {
  if (!lib.albumList.length) return;
  const { pct } = digStats();
  const level = pct >= 1 ? 100 : pct >= 0.75 ? 75 : pct >= 0.5 ? 50 : pct >= 0.25 ? 25 : 0;
  const mark = ls.get('digMark', null), key = weekKey();
  const goal = DIG_GOAL, done = digThisPeriod() >= goal;
  const quiet = !nudgePrimed || mark === null;
  nudgePrimed = true;
  if (mark === null || level > mark) ls.set('digMark', level);
  // Thaw milestones, on the same quiet footing: the first check only notes where things stand.
  const thawed = thawedCount(), thawMark = ls.get('thawMark', null);
  const thawLevel = [100, 50, 25, 10, 5, 1].find((m) => thawed >= m) || 0;
  if (thawMark === null || thawLevel > thawMark) ls.set('thawMark', thawLevel);
  if (quiet) { if (done) ls.set('digToldFor', key); return; }
  if (level > mark) { toast(MILESTONES[level]); return; }
  if (thawMark !== null && thawLevel > thawMark) { toast(THAW_MILESTONES[thawLevel]); return; }
  if (done && ls.get('digToldFor', '') !== key) {
    ls.set('digToldFor', key);
    toast(`Dig goal reached: ${goal} new albums this week.`);
  }
}

// ── Play likelihood scorer (numbered rank + 0–100 score, read-only & used by Genius downloads) ──
// Prioritizes played albums & played artists while guaranteeing every 3rd spot in the Top 45
// (#3, #6, #9 … #45) for the first 15 Cool Music discovery picks:
// Recency & in-progress (0–45), Played Album + Played Artist Affinity/Momentum (0–35),
// Recently added (0–10), and First 15 Cool Music picks (12–15 pts + interleaved into every 3rd spot).
let _lkCache = null;
let _lkCacheAt = 0;
let _lkCacheOff = false;
on('state', () => { _lkCache = null; });
on('library', () => { _lkCache = null; });

const SHUFFLE_PLAY_WEIGHT = 0.3;

export function buildLikelihoodScorer(now = Date.now()) {
  const directLastPlayed = new Map();
  for (const [from, ts] of listeningHistory()) {
    if (!from.startsWith('a:')) continue;
    const a = findAlbum(from);
    if (a && ts > (directLastPlayed.get(a.key) || 0)) directLastPlayed.set(a.key, ts);
  }
  for (const ev of S.state.playEvents || []) {
    if (!ev || ev.counted === false || !(ev.t > 0) || !ev.trackId) continue;
    if (ev.from === 'shuffle' || ev.from?.startsWith('shuffle:') || ev.from === 'lib') continue;
    const t = lib.tracks.get(ev.trackId);
    const a = t ? lib.albums.get(albumKey(t)) : (ev.from?.startsWith('a:') ? findAlbum(ev.from) : null);
    if (a && ev.t > (directLastPlayed.get(a.key) || 0)) directLastPlayed.set(a.key, ev.t);
  }
  const anyLastPlayed = new Map();
  for (const a of lib.albumList) {
    const tLast = albumLastPlayed(a);
    const dLast = directLastPlayed.get(a.key) || 0;
    const best = Math.max(tLast, dLast);
    if (best > 0) anyLastPlayed.set(a.key, best);
  }
  const favs = new Set(S.favoriteIds());
  const coolTop15 = new Map();
  const cool = coolAlbums().slice(0, 15);
  for (let i = 0; i < cool.length; i++) coolTop15.set(cool[i].key, i);
  const off = isOfflineMode();

  // Per-artist catalog totals and recent album timestamps for Artist Affinity & Momentum
  const artistStats = new Map();
  for (const ar of lib.artistList) {
    let plays = 0, artistFavs = 0;
    for (const al of ar.albums) {
      for (const t of al.tracks) {
        plays += S.playCount(t.id);
        if (favs.has(t.id)) artistFavs++;
      }
    }
    const albumTimes = new Map();
    for (const al of ar.albums) {
      const direct = directLastPlayed.get(al.key) || 0;
      const any = anyLastPlayed.get(al.key) || 0;
      if (any > 0 || direct > 0) albumTimes.set(al.key, { direct, any });
    }
    artistStats.set(ar.key, { plays, favs: artistFavs, albumTimes });
  }

  const scoreOne = (a) => {
    const bytes = a.tracks.reduce((s, t) => s + trackSize(t), 0);
    if (off && !isAlbumAvail(a)) return { score: 0, recency: 0, affinity: 0, added: 0, cool: 0, bytes, lp: 0, coolIdx: undefined };

    // 1. Recency (14-day smooth decay) & 21-day partly-heard bonus (0–45)
    // Individually selected / intentional plays get 100% weight; shuffle-only plays get 30% weight.
    const directLp = directLastPlayed.get(a.key) || 0;
    const anyLp = anyLastPlayed.get(a.key) || 0;
    const lp = anyLp;
    const heard = nPlayed(a);
    const recencyForTs = (ts) => {
      if (!(ts > 0)) return 0;
      const daysSince = Math.max(0, (now - ts) / 86400e3);
      let r = 38 * Math.exp(-daysSince / 14);
      if (heard > 0 && heard < a.tracks.length && daysSince <= 21) {
        r += 7 * Math.exp(-daysSince / 14);
      }
      return Math.min(45, r);
    };
    const recency = Math.min(45, Math.round(Math.max(recencyForTs(directLp), recencyForTs(anyLp) * SHUFFLE_PLAY_WEIGHT)));

    // 2. Played Album Affinity (0–20) + Played Artist Affinity & Momentum (0–15)
    let totalPlays = 0, favCount = 0;
    for (const t of a.tracks) {
      totalPlays += S.playCount(t.id);
      if (favs.has(t.id)) favCount++;
    }
    const avgPlays = totalPlays / a.tracks.length;
    const favRatio = favCount / a.tracks.length;
    const h = albumHeat(a);
    const playedBase = totalPlays > 0 ? 4 : 0;
    const heatPts = totalPlays === 0 || h.frozen ? 0 : h.star ? 3 : h.cold < 0.25 ? 2 : 1;
    const albumAffinity = Math.min(20, Math.round(
      playedBase + 10 * Math.min(1, Math.log1p(avgPlays) / Math.log1p(6)) + favRatio * 3 + heatPts
    ));

    const artistKeys = [norm(a.artist), ...S.albumExtraArtists(a.key).map((x) => x.key)];
    let artistAffinity = 0;
    for (const ak of artistKeys) {
      const arInfo = artistStats.get(ak);
      if (!arInfo || (arInfo.plays === 0 && arInfo.favs === 0)) continue;
      const artBase = (arInfo.plays > 0 ? 3 : 0) + 6 * Math.min(1, Math.log1p(arInfo.plays + arInfo.favs * 3) / Math.log1p(80));
      let otherDirectLp = 0, otherAnyLp = 0;
      for (const [albKey, times] of arInfo.albumTimes) {
        if (albKey === a.key) continue;
        if (times.direct > otherDirectLp) otherDirectLp = times.direct;
        if (times.any > otherAnyLp) otherAnyLp = times.any;
      }
      const momForTs = (ts) => {
        if (!(ts > 0)) return 0;
        const minGap = Math.max(0, (now - ts) / 86400e3);
        return minGap <= 21 ? 6 * Math.exp(-minGap / 4) : 0;
      };
      const artMom = Math.max(momForTs(otherDirectLp), momForTs(otherAnyLp) * SHUFFLE_PLAY_WEIGHT);
      const cand = Math.min(15, Math.round(artBase + artMom));
      if (cand > artistAffinity) artistAffinity = cand;
    }
    const affinity = albumAffinity + artistAffinity;

    // 3. Recently added (0–10, 30-day window)
    let added = 0;
    if (a.added > 0) {
      const daysAdded = Math.max(0, (now - a.added) / 86400e3);
      if (daysAdded <= 30) added = Math.round(10 * (1 - daysAdded / 30));
    }

    // 4. First 15 Cool Music discovery picks only (12–15 pts; 0 for all other unplayed/frozen albums)
    const coolIdx = coolTop15.get(a.key);
    const coolPts = coolIdx !== undefined ? Math.round(15 - (coolIdx / 15) * 3) : 0;

    const score = Math.min(100, Math.round(recency + affinity + added + coolPts));
    return { score, recency, affinity, added, cool: coolPts, bytes, lp, coolIdx };
  };

  const pool = (off ? lib.albumList.filter(isAlbumAvail) : lib.albumList).filter((a) => !a.trashed && !isDefaultAlbum(a) && a.tracks?.length);
  const allEntries = pool.map((a) => ({ a, res: scoreOne(a) }));

  // Separate the first 15 Cool Music picks from the rest of the library so they can be interleaved
  // into every 3rd rank (#3, #6, #9 … #45) while two-thirds of the Top 45 remain top played/affinity albums.
  const coolEntries = [];
  const mainEntries = [];
  for (const e of allEntries) {
    if (e.res.coolIdx !== undefined) coolEntries.push(e);
    else mainEntries.push(e);
  }
  mainEntries.sort((x, y) => (y.res.score - x.res.score) || (y.res.lp - x.res.lp) || x.a.title.localeCompare(y.a.title));
  coolEntries.sort((x, y) => (y.res.score - x.res.score) || ((x.res.coolIdx ?? 99) - (y.res.coolIdx ?? 99)) || x.a.title.localeCompare(y.a.title));

  const entries = [];
  let mIdx = 0, cIdx = 0;
  while (mIdx < mainEntries.length || cIdx < coolEntries.length) {
    const nextRank = entries.length + 1;
    if (cIdx < coolEntries.length && (nextRank % 3 === 0 || mIdx >= mainEntries.length)) {
      entries.push(coolEntries[cIdx++]);
    } else if (mIdx < mainEntries.length) {
      entries.push(mainEntries[mIdx++]);
    }
  }

  const results = new Map();
  const ordered = [];
  const total = entries.length;
  for (let i = 0; i < total; i++) {
    const { score, recency, affinity, added, cool: coolPts, bytes } = entries[i].res;
    ordered.push(entries[i].a);
    results.set(entries[i].a.key, { rank: i + 1, total, score, recency, affinity, added, cool: coolPts, bytes });
  }
  return { now, total, ordered, results };
}

export function playLikelihood(a, ctx = null) {
  if (!a || !a.tracks?.length) return { rank: 0, total: 0, score: 0, recency: 0, affinity: 0, added: 0, cool: 0, bytes: 0 };
  let c = ctx;
  if (!c) {
    const now = Date.now(), off = isOfflineMode();
    if (!_lkCache || off !== _lkCacheOff || (now - _lkCacheAt) > 60e3) {
      _lkCache = buildLikelihoodScorer(now);
      _lkCacheAt = now;
      _lkCacheOff = off;
    }
    c = _lkCache;
  }
  return c.results.get(a.key) || { rank: 0, total: c.total, score: 0, recency: 0, affinity: 0, added: 0, cool: 0, bytes: a.tracks.reduce((s, t) => s + trackSize(t), 0) };
}
