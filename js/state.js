// Playlists, favorites and play counts. Saved locally at once and synced to a
// private file in your Drive's app-data folder in Drive mode, or kept solely
// in the 'crate-local' IndexedDB database in Local mode.
import * as drive from './drive.js';
import * as local from './local.js';
import { hasToken } from './auth.js';
import { pullWorkerState, pushWorkerState, pullWorkerPlays, pushWorkerPlays, pushWorkerPlayMeta, workerStateSyncOn, canUseWorker, getWorkerStateSyncStatus, recordDefaultGlobalPlay } from './worker.js';
import { idb } from './db.js';
import { debounce, emit, on, uid, ls, norm, decodeEntities, collator, isOfflineMode, isLocalMode, isDefaultId, isDefaultTrack } from './util.js';

const FILE = 'crate-state.json';
export const TRASH_MIN_PLAYS = 3;

export const state = {
  playlists: [],     // { id, name, tracks:[ids], created, updated, deleted? }
  favorites: {},     // id -> timestamp (negative = removed at that time)
  stats: {},         // id -> { c: count, l: lastPlayed }
  pins: {},          // pin id -> timestamp (negative = unpinned at that time)
  history: {},       // where you played from -> last time: 'a:<folder>|<album>', 'p:<playlist>', 'r:<artist>', 'g:<genre>', 'lib'
  imports: {},       // M3U files imported from Drive: fileId -> { m: file modified time, pl: playlist id, t: when, miss: [unmatched], name }
  pickEvery: { v: 'week', t: 0 }, // how often "Something you haven't played" changes: 'week' or 'day'
  settings: {},      // synced preferences
  firsts: {},        // album pin id -> when you first played anything from it
  rescued: {},       // (retired: kept in your Drive so nothing is lost) album pin id -> first played after 2+ years unplayed
  thawed: {},        // album pin id -> when you first played it again after it had frozen (12 months with no plays)
  shuffle: { ids: [], label: '', t: 0 }, // the latest Shuffle everything round, so its Recently played tile can open and replay it (newest wins)
  digGoal: { v: 3, t: 0 }, // new albums to try each period (0 = off)
  plays: {},         // song id -> { day number: plays that day }, for the last 12 months (powers Most played)
  playsSeed: 0,      // when plays that were counted before dated records began were carried in (0 = not yet)
  // Individual play events. In Drive mode, events older than KEEP_DAYS (430 days) are moved into
  // quarterly archive files (crate-archive-YYYY-QN.json) in Drive's appDataFolder. In Local mode,
  // all playEvents stay in IndexedDB and are folded directly into crate-local-YYYY-MM-DD.json.
  playEvents: [],
  lastExportedAt: 0, // when listening data was last exported to a JSON file
  lastArchivedAt: 0, // when playEvents were last archived to quarterly files in Drive
  // What's playing, wherever it was last started. `active` stays true across pauses and queue
  // end until another device takes over; `playing` tells whether audio is actively playing or paused.
  // Newest `t` wins, same as shuffle/digGoal below.
  nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
  // Short-lived "play this next" requests aimed at whichever device is currently playing.
  // Each entry: { id, trackId, device, label, t }. The playing device applies (and locally
  // remembers consuming) a pending request only at its own next natural song-end boundary.
  requests: [],
  // Who applied which request, and where it landed: { [requestId]: { t, label, where, n } }.
  // Written by the playing device when it applies (or can't apply) a request, so the device
  // that asked can tell "waiting" from "added". Merged by union; old entries age out.
  acks: {},
  // Two independent synced decks ('a' and 'b'), each with its own name, nowPlaying, requests, acks, and shuffle round.
  // Legacy top-level nowPlaying, requests, acks, and shuffle stay mirrored to Deck A so older builds ignore `decks` safely.
  decks: {
    a: {
      name: 'Deck A',
      nameT: 0,
      nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
      requests: [],
      acks: {},
      shuffle: { ids: [], label: '', t: 0 },
    },
    b: {
      name: 'Deck B',
      nameT: 0,
      nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
      requests: [],
      acks: {},
      shuffle: { ids: [], label: '', t: 0 },
    },
  },
  // Manual artist consolidation (merges), collaboration album links (extra), and dismissed suggestions:
  //   merges: { [normalizedAliasName]: { to: canonicalArtistName, from?: originalAliasName, t, deleted? } }
  //   extra: { [albumKey]: { [normalizedArtistName]: { name, t, deleted? } } }
  //   dismissed: { [suggestionId]: { t, deleted? } }
  artistLinks: { merges: {}, extra: {}, dismissed: {} },
  // Dismissed "New from your artists" releases, keyed by `${norm(canonicalArtist)}|${rgid}`,
  // merged by last-write-wins on `t` with tombstones (`deleted: true`):
  //   { ["<artistKey>|<rgid>"]: { t, deleted?, artist?, rgid?, title? } }
  dismissedReleases: {},
  // Synced Trash list (hides albums from Crate without modifying Drive or local files),
  // keyed by album key, merged by last-write-wins on `t` with tombstones (`deleted: true`):
  //   { [albumKey]: { key, artist, rawArtist?, title, t, trashedAt, trackCount, plays, playsAtTrash, trackIds, folderId, art, deleted? } }
  trashedAlbums: {},
  // Local mode backup tracking (kept in crate-local IndexedDB):
  lastLocalExportAt: 0,
  localUnexportedChanges: 0,
  localUnexportedPlays: 0,
  tracksMeta: {},    // trackId -> { title, artist, album, year, duration } so removed tracks keep metadata across rescans/exports
  fileId: null,
  syncedAt: 0,
  dirty: false,      // local changes not yet written to Drive
};
const SHARED = ['playlists', 'favorites', 'stats', 'pins', 'history', 'imports', 'pickEvery', 'settings', 'firsts', 'rescued', 'thawed', 'digGoal', 'shuffle', 'plays', 'playsSeed', 'playEvents', 'lastExportedAt', 'lastArchivedAt', 'nowPlaying', 'requests', 'acks', 'decks', 'artistLinks', 'dismissedReleases', 'trashedAlbums'];
const shared = () => Object.fromEntries(SHARED.map((k) => [k, state[k]]));
// State domains synced through Cloudflare D1 (CRATE_DB) via the Worker.
// Active listening history (playEvents + PLAY_META_KEYS) syncs via /state/plays (D1 `play_events`),
// while quarterly archives and legacyDailyCounts stay in Google Drive.
const WORKER_SHARED = ['playlists', 'favorites', 'pins', 'pickEvery', 'digGoal', 'settings', 'shuffle', 'nowPlaying', 'requests', 'acks', 'decks', 'imports', 'artistLinks', 'dismissedReleases', 'trashedAlbums'];
const workerShared = () => Object.fromEntries(WORKER_SHARED.map((k) => [k, state[k]]));
const PLAY_META_KEYS = ['stats', 'plays', 'playsSeed', 'history', 'firsts', 'thawed', 'rescued', 'lastExportedAt', 'lastArchivedAt'];
const PLAY_EVENTS_BATCH_SIZE = 300;
const PLAY_META_STATS_CHUNK = 2000;
const playEventSig = (e) => `${e?.trackId || ''}:${e?.listened || 0}:${e?.counted ? 1 : 0}`;
const statEntrySig = (s) => `${Number(s?.c) || 0}:${Number(s?.l) || 0}`;
const datedPlaysSig = (days) => Object.entries(days || {}).map(([d, n]) => `${d}:${n}`).sort().join(',');
function playScalarsFingerprint(x) {
  return JSON.stringify([
    Object.entries(x?.history || {}).map(([k, v]) => k + v).sort(),
    x?.playsSeed || 0,
    x?.lastExportedAt || 0,
    x?.lastArchivedAt || 0,
    Object.entries(x?.firsts || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x?.rescued || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x?.thawed || {}).map(([k, v]) => k + v).sort(),
  ]);
}

export async function loadState() {
  const [s, wps] = await Promise.all([
    idb.get('kv', 'state'),
    idb.get('kv', 'workerPlaysSync').catch(() => null),
  ]);
  if (s) Object.assign(state, s);
  hydrateWorkerPlaysSync(wps);
  state.playEvents ||= [];
  ensureDecks(state);
  ensureArtistLinks(state);
  ensureDismissedReleases(state);
  ensureTrashedAlbums(state);
  state.tracksMeta ||= {};
  state.lastLocalExportAt ||= 0;
  state.localUnexportedChanges ||= 0;
  state.localUnexportedPlays ||= 0;
  seedPlays();
  emit('state');
}
const saveLocal = () => idb.put('kv', {
  ...shared(),
  lastLocalExportAt: state.lastLocalExportAt || 0,
  localUnexportedChanges: state.localUnexportedChanges || 0,
  localUnexportedPlays: state.localUnexportedPlays || 0,
  tracksMeta: state.tracksMeta || {},
  fileId: state.fileId,
  syncedAt: state.syncedAt,
  dirty: state.dirty,
}, 'state');

// Merges two play event records with the same id, keeping the larger listened duration and counted flag.
function mergeEventItem(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = {
    ...a,
    ...b,
    t: (a.t && b.t) ? Math.min(a.t, b.t) : (a.t || b.t || 0),
    listened: Math.max(a.listened || 0, b.listened || 0),
    counted: !!(a.counted || b.counted),
  };
  for (const k of ['title', 'artist', 'album', 'year', 'duration', 'from', 'device', 'deviceId']) {
    if (a[k] && !out[k]) out[k] = a[k];
  }
  return out;
}

// Unions two arrays of play events by event id, sorted chronologically.
function mergeEventsList(a = [], b = []) {
  const byId = new Map();
  for (const e of a) if (e?.id) byId.set(e.id, e);
  for (const e of b) {
    if (!e?.id) continue;
    byId.set(e.id, mergeEventItem(byId.get(e.id), e));
  }
  return [...byId.values()].sort((x, y) => (x.t || 0) - (y.t || 0) || String(x.id).localeCompare(String(y.id)));
}

function ensureArtistLinks(t = state) {
  if (!t.artistLinks || typeof t.artistLinks !== 'object') {
    t.artistLinks = { merges: {}, extra: {}, dismissed: {} };
  }
  if (!t.artistLinks.merges || typeof t.artistLinks.merges !== 'object') t.artistLinks.merges = {};
  if (!t.artistLinks.extra || typeof t.artistLinks.extra !== 'object') t.artistLinks.extra = {};
  if (!t.artistLinks.dismissed || typeof t.artistLinks.dismissed !== 'object') t.artistLinks.dismissed = {};
  return t.artistLinks;
}

function mergeArtistLinks(mineRoot, theirRoot) {
  const mine = ensureArtistLinks(mineRoot);
  if (!theirRoot || typeof theirRoot !== 'object') return;
  for (const [aliasKey, r] of Object.entries(theirRoot.merges || {})) {
    if (!r || typeof r !== 'object') continue;
    const m = mine.merges[aliasKey];
    if (!m || (r.t || 0) > (m.t || 0)) mine.merges[aliasKey] = { ...r };
  }
  for (const [akey, artistsObj] of Object.entries(theirRoot.extra || {})) {
    if (!artistsObj || typeof artistsObj !== 'object') continue;
    const mAlb = (mine.extra[akey] ||= {});
    for (const [artKey, r] of Object.entries(artistsObj)) {
      if (!r || typeof r !== 'object') continue;
      const m = mAlb[artKey];
      if (!m || (r.t || 0) > (m.t || 0)) mAlb[artKey] = { ...r };
    }
  }
  for (const [id, r] of Object.entries(theirRoot.dismissed || {})) {
    if (!r || typeof r !== 'object') continue;
    const m = mine.dismissed[id];
    if (!m || (r.t || 0) > (m.t || 0)) mine.dismissed[id] = { ...r };
  }
}

function ensureDismissedReleases(t = state) {
  if (!t.dismissedReleases || typeof t.dismissedReleases !== 'object' || Array.isArray(t.dismissedReleases)) {
    t.dismissedReleases = {};
  }
  return t.dismissedReleases;
}

function mergeDismissedReleases(mineRoot, theirMap) {
  const mine = ensureDismissedReleases(mineRoot);
  if (!theirMap || typeof theirMap !== 'object' || Array.isArray(theirMap)) return;
  for (const [k, r] of Object.entries(theirMap)) {
    if (!r || typeof r !== 'object') continue;
    const m = mine[k];
    if (!m || (r.t || 0) > (m.t || 0)) mine[k] = { ...r };
  }
}

function ensureTrashedAlbums(t = state) {
  if (!t.trashedAlbums || typeof t.trashedAlbums !== 'object' || Array.isArray(t.trashedAlbums)) {
    t.trashedAlbums = {};
  }
  return t.trashedAlbums;
}

function mergeTrashedAlbums(mineRoot, theirMap) {
  const mine = ensureTrashedAlbums(mineRoot);
  if (!theirMap || typeof theirMap !== 'object' || Array.isArray(theirMap)) return;
  for (const [k, r] of Object.entries(theirMap)) {
    if (!r || typeof r !== 'object') continue;
    const m = mine[k];
    if (!m || (r.t || 0) > (m.t || 0)) {
      mine[k] = {
        ...r,
        ...(Array.isArray(r.trackIds) ? { trackIds: r.trackIds.slice() } : {}),
      };
    }
  }
}

// Newest change wins, per item.
function mergeStamped(mine, theirs) {
  for (const [id, ts] of Object.entries(theirs || {})) if (Math.abs(ts) > Math.abs(mine[id] || 0)) mine[id] = ts;
}
function merge(remote, t = state, { isLocalImport = false } = {}) {
  if (!remote) return;
  const pl = new Map((t.playlists || []).map((p) => [p.id, p]));
  for (const p of remote.playlists || []) {
    const mine = pl.get(p.id);
    if (!mine || (p.updated || 0) > (mine.updated || 0)) pl.set(p.id, p);
  }
  t.playlists = [...pl.values()];
  mergeStamped(t.favorites, remote.favorites);
  mergeStamped(t.pins, remote.pins);
  t.history ||= {};
  mergeStamped(t.history, remote.history);
  for (const [id, r] of Object.entries(remote.stats || {})) {
    const m = t.stats[id];
    t.stats[id] = m ? { c: Math.max(m.c, r.c), l: Math.max(m.l, r.l) } : r;
  }
  if (remote.pickEvery && (remote.pickEvery.t || 0) > (t.pickEvery?.t || 0)) t.pickEvery = remote.pickEvery;
  if (remote.digGoal && (remote.digGoal.t || 0) > (t.digGoal?.t || 0)) t.digGoal = remote.digGoal;
  ensureDecks(t);
  if (remote.shuffle && (remote.shuffle.t || 0) > (t.shuffle?.t || 0) && Array.isArray(remote.shuffle.ids) && remote.shuffle.ids.length) t.shuffle = remote.shuffle;
  if (!isLocalImport && remote.nowPlaying && (remote.nowPlaying.t || 0) > (t.nowPlaying?.t || 0)) t.nowPlaying = remote.nowPlaying;
  // Requests: union by id (each device makes its own), newest 20 kept.
  if (!isLocalImport && remote.requests?.length) {
    const byId = new Map((t.requests || []).map((r) => [r.id, r]));
    for (const r of remote.requests) if (!byId.has(r.id)) byId.set(r.id, r);
    t.requests = [...byId.values()].sort((a, b) => a.t - b.t).slice(-20);
  }
  // Request acknowledgements: union by request id (the first one recorded stands), then drop
  // the old ones so the list stays small and every device prunes the same way.
  t.acks ||= {};
  if (!isLocalImport) {
    for (const [id, a] of Object.entries(remote.acks || {})) if (!t.acks[id]) t.acks[id] = a;
    const ackCut = Date.now() - ACK_KEEP;
    for (const [id, a] of Object.entries(t.acks)) if ((a.t || 0) < ackCut) delete t.acks[id];
  }
  // Sync any legacy top-level updates from older builds into Deck A before merging remote.decks.
  if ((t.nowPlaying?.t || 0) > (t.decks.a.nowPlaying?.t || 0)) t.decks.a.nowPlaying = { ...t.nowPlaying };
  if ((t.shuffle?.t || 0) > (t.decks.a.shuffle?.t || 0)) t.decks.a.shuffle = { ...t.shuffle };
  if (!isLocalImport && t.requests?.length) {
    const byIdA = new Map((t.decks.a.requests || []).map((r) => [r.id, r]));
    for (const r of t.requests) if (r?.id && !byIdA.has(r.id)) byIdA.set(r.id, r);
    t.decks.a.requests = [...byIdA.values()].sort((a, b) => a.t - b.t).slice(-20);
  }
  if (!isLocalImport && t.acks) {
    t.decks.a.acks ||= {};
    for (const [id, a] of Object.entries(t.acks)) if (!t.decks.a.acks[id]) t.decks.a.acks[id] = a;
  }
  if (remote.decks && typeof remote.decks === 'object') {
    const ackCut = Date.now() - ACK_KEEP;
    for (const d of ['a', 'b']) {
      const rd = remote.decks[d];
      if (!rd || typeof rd !== 'object') continue;
      const td = t.decks[d];
      if (!isLocalImport && (rd.nameT || 0) > (td.nameT || 0) && typeof rd.name === 'string') {
        td.name = rd.name.trim() || (d === 'b' ? 'Deck B' : 'Deck A');
        td.nameT = rd.nameT || 0;
      }
      if (!isLocalImport && rd.nowPlaying && (rd.nowPlaying.t || 0) > (td.nowPlaying?.t || 0)) {
        td.nowPlaying = { ...rd.nowPlaying };
      }
      if (rd.shuffle && (rd.shuffle.t || 0) > (td.shuffle?.t || 0) && Array.isArray(rd.shuffle.ids) && rd.shuffle.ids.length) {
        td.shuffle = { ...rd.shuffle };
      }
      if (!isLocalImport && Array.isArray(rd.requests) && rd.requests.length) {
        const byId = new Map((td.requests || []).map((r) => [r.id, r]));
        for (const r of rd.requests) if (r?.id && !byId.has(r.id)) byId.set(r.id, r);
        td.requests = [...byId.values()].sort((a, b) => a.t - b.t).slice(-20);
      }
      if (!isLocalImport && rd.acks && typeof rd.acks === 'object') {
        td.acks ||= {};
        for (const [id, a] of Object.entries(rd.acks)) if (!td.acks[id]) td.acks[id] = a;
      }
      if (!isLocalImport && td.acks) {
        for (const [id, a] of Object.entries(td.acks)) if ((a.t || 0) < ackCut) delete td.acks[id];
      }
    }
  }
  // Keep top-level nowPlaying, shuffle, requests, and acks mirrored to Deck A for backward compatibility.
  t.nowPlaying = t.decks.a.nowPlaying;
  t.shuffle = t.decks.a.shuffle;
  t.requests = t.decks.a.requests;
  t.acks = t.decks.a.acks;
  // Dated plays: the larger count for each song on each day. The seed time is the earliest.
  t.plays ||= {};
  for (const [id, days] of Object.entries(remote.plays || {})) {
    const mine = (t.plays[id] ||= {});
    for (const [d, n] of Object.entries(days)) if (n > (mine[d] || 0)) mine[d] = n;
  }
  if (remote.playsSeed && (!t.playsSeed || remote.playsSeed < t.playsSeed)) t.playsSeed = remote.playsSeed;
  prunePlays(t);
  // Play events: union by event id. In Drive mode, if another device has archived events
  // (either automatically past KEEP_DAYS or manually on export up to remote.lastArchivedAt)
  // since this device last synced, don't re-add already-synced events that were moved out.
  // In Local mode (or when importing a crate-local JSON file), keep the full union of all events.
  const remoteEvents = remote.playEvents || [];
  if (isLocalImport || isLocalMode()) {
    t.playEvents = mergeEventsList(t.playEvents || [], remoteEvents);
  } else {
    const archivedCutoff = Math.max(Date.now() - KEEP_DAYS * DAY, remote.lastArchivedAt || 0);
    const remoteIds = new Set(remoteEvents.map((e) => e?.id).filter(Boolean));
    const remotelyArchived = (remote.lastArchivedAt || 0) > (t.lastArchivedAt || 0) && t.syncedAt && (remote.lastArchivedAt || 0) >= t.syncedAt;
    const localEvents = (t.playEvents || []).filter((e) => {
      if (!e?.id) return false;
      const alreadyUploaded = !!uploadedPlayEvents[e.id];
      if (e.t <= archivedCutoff && !remoteIds.has(e.id) && alreadyUploaded) {
        if (e.t < Date.now() - KEEP_DAYS * DAY && t.syncedAt && e.t <= t.syncedAt) return false;
        if (remotelyArchived && e.t <= t.syncedAt) return false;
      }
      return true;
    });
    t.playEvents = mergeEventsList(localEvents, remoteEvents);
  }
  if ((remote.lastExportedAt || 0) > (t.lastExportedAt || 0)) t.lastExportedAt = remote.lastExportedAt;
  if ((remote.lastArchivedAt || 0) > (t.lastArchivedAt || 0)) t.lastArchivedAt = remote.lastArchivedAt;
  if (remote.tracksMeta && typeof remote.tracksMeta === 'object') {
    t.tracksMeta ||= {};
    for (const [id, m] of Object.entries(remote.tracksMeta)) {
      if (m && typeof m === 'object') t.tracksMeta[id] = { ...(t.tracksMeta[id] || {}), ...m };
    }
  }
  // The earliest first-play wins.
  for (const k of ['firsts', 'rescued']) {
    t[k] ||= {};
    for (const [id, ts] of Object.entries(remote[k] || {})) if (ts > 0 && (!t[k][id] || ts < t[k][id])) t[k][id] = ts;
  }
  // Thaws: the latest one wins, so a second thaw counts toward that week's dig goal.
  t.thawed ||= {};
  for (const [id, ts] of Object.entries(remote.thawed || {})) if (ts > 0 && (!t.thawed[id] || ts > t.thawed[id])) t.thawed[id] = ts;
  t.imports ||= {};
  const livePlIds = new Set((t.playlists || []).filter((p) => p && !p.deleted && p.id).map((p) => p.id));
  for (const [id, r] of Object.entries(remote.imports || {})) {
    if (!r || typeof r !== 'object') continue;
    const mine = t.imports[id];
    if (!mine) {
      t.imports[id] = (isLocalImport && !r.adoptMtime) ? { ...r, adoptMtime: true } : { ...r };
      continue;
    }
    if (isLocalImport || r.adoptMtime) {
      if (!livePlIds.has(mine.pl) && r.pl && livePlIds.has(r.pl)) {
        t.imports[id] = { ...mine, pl: r.pl };
      }
      continue;
    }
    if ((r.t || 0) > (mine.t || 0)) t.imports[id] = r;
  }
  mergeArtistLinks(t, remote.artistLinks);
  mergeDismissedReleases(t, remote.dismissedReleases);
  mergeTrashedAlbums(t, remote.trashedAlbums);
  const mineAccent = t.settings?.accent;
  t.settings = { ...(remote.settings || {}), ...t.settings };
  // The accent color is the one setting where the most recent choice wins, whichever device made it.
  const theirAccent = remote.settings?.accent;
  if (theirAccent && (theirAccent.t || 0) > (mineAccent?.t || 0)) t.settings.accent = theirAccent;
}
// A fingerprint of the synced data, to tell whether Drive already has everything this device has.
function fingerprint(x) {
  return JSON.stringify([
    (x.playlists || []).map((p) => `${p.id}:${p.updated}:${p.deleted ? 1 : 0}`).sort(),
    Object.entries(x.favorites || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.pins || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.history || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.stats || {}).map(([k, v]) => `${k}${v.c}:${v.l}`).sort(),
    x.pickEvery?.t || 0,
    x.digGoal?.t || 0,
    x.shuffle?.t || 0,
    x.nowPlaying?.t || 0,
    x.nowPlaying?.endless ? 1 : 0,
    x.nowPlaying?.pool || '',
    (x.requests || []).map((r) => r.id).join(','),
    Object.keys(x.acks || {}).sort().join(','),
    ['a', 'b'].map((d) => [
      x.decks?.[d]?.name || '',
      x.decks?.[d]?.nameT || 0,
      x.decks?.[d]?.nowPlaying?.t || 0,
      x.decks?.[d]?.nowPlaying?.endless ? 1 : 0,
      x.decks?.[d]?.nowPlaying?.pool || '',
      x.decks?.[d]?.shuffle?.t || 0,
      (x.decks?.[d]?.requests || []).map((r) => r.id).join(','),
      Object.keys(x.decks?.[d]?.acks || {}).sort().join(','),
    ].join('|')).join('||'),
    x.settings?.accent?.t || 0,
    x.playsSeed || 0,
    Object.entries(x.plays || {}).map(([k, v]) => k + ':' + Object.entries(v).map(([d, n]) => d + n).sort().join(',')).sort(),
    x.lastExportedAt || 0,
    x.lastArchivedAt || 0,
    (x.playEvents || []).map((e) => `${e.id}:${e.listened || 0}:${e.counted ? 1 : 0}`).sort(),
    Object.entries(x.firsts || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.rescued || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.thawed || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.imports || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.m || ''}:${v?.pl || ''}:${v?.adoptMtime ? 1 : 0}`).sort(),
    Object.entries(x.artistLinks?.merges || {}).map(([k, v]) => `${k}:${v?.to || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(x.artistLinks?.extra || {}).flatMap(([ak, m]) => Object.entries(m || {}).map(([ar, v]) => `${ak}|${ar}:${v?.name || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`)).sort(),
    Object.entries(x.artistLinks?.dismissed || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(x.dismissedReleases || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(x.trashedAlbums || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
  ]);
}
function workerFingerprint(x) {
  return JSON.stringify([
    (x.playlists || []).map((p) => `${p.id}:${p.updated}:${p.deleted ? 1 : 0}`).sort(),
    Object.entries(x.favorites || {}).map(([k, v]) => k + v).sort(),
    Object.entries(x.pins || {}).map(([k, v]) => k + v).sort(),
    x.pickEvery?.t || 0,
    x.digGoal?.t || 0,
    x.shuffle?.t || 0,
    x.nowPlaying?.t || 0,
    x.nowPlaying?.endless ? 1 : 0,
    x.nowPlaying?.pool || '',
    (x.requests || []).map((r) => r.id).join(','),
    Object.keys(x.acks || {}).sort().join(','),
    ['a', 'b'].map((d) => [
      x.decks?.[d]?.name || '',
      x.decks?.[d]?.nameT || 0,
      x.decks?.[d]?.nowPlaying?.t || 0,
      x.decks?.[d]?.nowPlaying?.endless ? 1 : 0,
      x.decks?.[d]?.nowPlaying?.pool || '',
      x.decks?.[d]?.shuffle?.t || 0,
      (x.decks?.[d]?.requests || []).map((r) => r.id).join(','),
      Object.keys(x.decks?.[d]?.acks || {}).sort().join(','),
    ].join('|')).join('||'),
    x.settings?.accent?.t || 0,
    Object.entries(x.imports || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.m || ''}:${v?.pl || ''}:${v?.adoptMtime ? 1 : 0}`).sort(),
    Object.entries(x.artistLinks?.merges || {}).map(([k, v]) => `${k}:${v?.to || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(x.artistLinks?.extra || {}).flatMap(([ak, m]) => Object.entries(m || {}).map(([ar, v]) => `${ak}|${ar}:${v?.name || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`)).sort(),
    Object.entries(x.artistLinks?.dismissed || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(x.dismissedReleases || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(x.trashedAlbums || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
  ]);
}

// ── Local mode export & merge helpers ──
export function exportStateSnapshot(lib = null) {
  if (lib?.tracks) {
    state.tracksMeta ||= {};
    const refIds = new Set();
    for (const id of Object.keys(state.stats || {})) if (!isDefaultId(id)) refIds.add(id);
    for (const id of Object.keys(state.plays || {})) if (!isDefaultId(id)) refIds.add(id);
    for (const [id, ts] of Object.entries(state.favorites || {})) if (!isDefaultId(id) && ts) refIds.add(id);
    for (const pl of state.playlists || []) {
      if (Array.isArray(pl?.tracks)) {
        for (const id of pl.tracks) if (id && !isDefaultId(id)) refIds.add(id);
      }
    }
    for (const entry of Object.values(state.trashedAlbums || {})) {
      if (Array.isArray(entry?.trackIds)) {
        for (const id of entry.trackIds) if (id && !isDefaultId(id)) refIds.add(id);
      }
    }
    for (const t of lib.tracks.values()) {
      if (!isDefaultTrack(t) && refIds.has(t.id)) {
        state.tracksMeta[t.id] = {
          title: t.title || t.name || '',
          artist: t.artist || '',
          album: t.album || '',
          year: t.year || 0,
          duration: t.duration ? Math.round(t.duration) : 0,
        };
      }
    }
  }
  return {
    ...shared(),
    tracksMeta: state.tracksMeta || {},
    lastLocalExportAt: state.lastLocalExportAt || 0,
  };
}
export async function mergeImportedState(remoteState, { hadPriorUnexported = false } = {}) {
  merge(remoteState, state, { isLocalImport: true });
  if (!hadPriorUnexported) {
    state.localUnexportedChanges = 0;
    state.localUnexportedPlays = 0;
  }
  if ((remoteState?.lastLocalExportAt || 0) > (state.lastLocalExportAt || 0)) {
    state.lastLocalExportAt = remoteState.lastLocalExportAt;
  }
  await saveLocal();
  emit('state');
}
export const saveStateLocal = () => saveLocal();
export async function markLocalExported(ts = Date.now()) {
  state.lastLocalExportAt = ts;
  state.lastExportedAt = ts;
  state.localUnexportedChanges = 0;
  state.localUnexportedPlays = 0;
  await saveLocal();
  emit('state');
}
export const lastLocalExported = () => state.lastLocalExportAt || 0;
export const localUnexportedChanges = () => state.localUnexportedChanges || 0;
export const localUnexportedPlays = () => state.localUnexportedPlays || 0;

// ── Quarterly archiving of play events (Drive mode only: automatic past 430 days, or all events on manual export) ──
const ARCHIVE_RE = /^crate-archive-(\d{4}-Q[1-4])\.json$/;
const archiveFileName = (qKey) => `crate-archive-${qKey}.json`;
function quarterKeyOf(e) {
  const ms = typeof e.tz === 'number' ? e.t - e.tz * 60000 : e.t;
  const d = new Date(ms);
  const y = typeof e.tz === 'number' ? d.getUTCFullYear() : d.getFullYear();
  const m = typeof e.tz === 'number' ? d.getUTCMonth() : d.getMonth();
  return `${y}-Q${Math.floor(m / 3) + 1}`;
}

function emptyRemoteState() {
  return {
    playlists: [], favorites: {}, stats: {}, pins: {}, history: {},
    imports: {}, pickEvery: { v: 'week', t: 0 },
    settings: {}, firsts: {}, rescued: {}, thawed: {}, digGoal: { v: 3, t: 0 },
    shuffle: { ids: [], label: '', t: 0 }, plays: {}, playsSeed: 0,
    playEvents: [], lastExportedAt: 0, lastArchivedAt: 0,
    nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
    requests: [], acks: {},
    decks: {
      a: { name: 'Deck A', nameT: 0, nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 }, requests: [], acks: {}, shuffle: { ids: [], label: '', t: 0 } },
      b: { name: 'Deck B', nameT: 0, nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 }, requests: [], acks: {}, shuffle: { ids: [], label: '', t: 0 } },
    },
    artistLinks: { merges: {}, extra: {}, dismissed: {} },
    dismissedReleases: {}, trashedAlbums: {},
  };
}

// Moves any playEvents older than KEEP_DAYS (430 days) into quarterly archive files in
// Drive's appDataFolder (e.g. crate-archive-2026-Q4.json), merging by union on event.id.
// Only removes events from state.playEvents after all archive reads and writes succeed.
// Never runs in Local mode.
async function archiveOldEvents() {
  if (isLocalMode()) return false;
  const events = state.playEvents || [];
  if (!events.length) return false;
  const cutoff = Date.now() - KEEP_DAYS * DAY;
  const old = [], keep = [];
  for (const e of events) {
    if ((e?.t || 0) > 0 && e.t < cutoff) old.push(e);
    else keep.push(e);
  }
  if (!old.length) return false;
  try {
    const byQuarter = new Map();
    for (const e of old) {
      const q = quarterKeyOf(e);
      let list = byQuarter.get(q);
      if (!list) byQuarter.set(q, (list = []));
      list.push(e);
    }
    const allFiles = await drive.appDataList();
    const localCache = (await idb.get('kv', 'playArchives').catch(() => null)) || {};
    for (const [q, evs] of byQuarter) {
      const fname = archiveFileName(q);
      const copies = allFiles.filter((f) => f.name === fname)
        .sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
      let merged = evs.slice();
      if (Array.isArray(localCache[q])) merged = mergeEventsList(merged, localCache[q]);
      for (const c of copies) {
        const data = await drive.appDataRead(c.id);
        if (Array.isArray(data?.events)) merged = mergeEventsList(merged, data.events);
      }
      const primaryId = copies[0]?.id || null;
      await drive.appDataWrite(primaryId, fname, { v: 1, quarter: q, updated: Date.now(), events: merged });
      for (const dup of copies.slice(1)) await drive.appDataDelete(dup.id).catch(() => {});
      localCache[q] = merged;
    }
    await idb.put('kv', localCache, 'playArchives').catch(() => {});
    for (const e of old) if (e?.id) pendingArchivedIds.push(e.id);
    state.playEvents = keep;
    state.lastArchivedAt = Date.now();
    return true;
  } catch (e) {
    console.warn('Archiving old play events deferred:', e?.message || e);
    return false;
  }
}

// Reads the synced file and merges it in. Writes back only if this device has
// changes the file doesn't. Emits 'state' only if something actually changed.
let busy = null;
let syncError = false;
export const hasSyncError = () => syncError;
export function clearSyncError() {
  if (!syncError) return;
  syncError = false;
  emit('sync-status', { ok: true });
}
function markSyncOk() {
  syncError = false;
  emit('sync-status', { ok: true });
}
function markSyncError(e) {
  if (isLocalMode() || isOfflineMode()) return;
  syncError = true;
  emit('sync-status', { ok: false, error: e });
}
// Reads every copy of the sync file and merges them all. Two devices can each
// create one if they connect to an empty app folder at the same moment; the
// oldest copy is kept and the others are deleted after the next write.
let extraCopies = [];
let workerNeedsPush = false;
let workerPlaysSyncLoaded = false;
let workerPlaysSince = 0;
let uploadedPlayEvents = {};
let uploadedPlayStats = {};
let uploadedDatedPlays = {};
let uploadedScalarsFp = '';
let pendingArchivedIds = [];

function hydrateWorkerPlaysSync(wps) {
  workerPlaysSyncLoaded = true;
  if (!wps || typeof wps !== 'object') return;
  workerPlaysSince = Number(wps.since) || 0;
  uploadedPlayEvents = (wps.uploadedEvents && typeof wps.uploadedEvents === 'object') ? { ...wps.uploadedEvents } : {};
  uploadedPlayStats = (wps.uploadedStats && typeof wps.uploadedStats === 'object') ? { ...wps.uploadedStats } : {};
  uploadedDatedPlays = (wps.uploadedPlays && typeof wps.uploadedPlays === 'object') ? { ...wps.uploadedPlays } : {};
  uploadedScalarsFp = typeof wps.scalarsFp === 'string' ? wps.scalarsFp : '';
  if (Array.isArray(wps.pendingArchivedIds) && wps.pendingArchivedIds.length) {
    const mergedIds = new Set([...pendingArchivedIds, ...wps.pendingArchivedIds.filter(Boolean).map(String)]);
    pendingArchivedIds = [...mergedIds];
  }
}

async function ensureWorkerPlaysSyncLoaded() {
  if (workerPlaysSyncLoaded) return;
  const wps = await idb.get('kv', 'workerPlaysSync').catch(() => null);
  hydrateWorkerPlaysSync(wps);
}

function saveWorkerPlaysSync() {
  const activeEventIds = new Set((state.playEvents || []).map((e) => e?.id).filter(Boolean));
  const prunedEvents = {};
  for (const [id, sig] of Object.entries(uploadedPlayEvents)) {
    if (activeEventIds.has(id)) prunedEvents[id] = sig;
  }
  uploadedPlayEvents = prunedEvents;
  return idb.put('kv', {
    since: workerPlaysSince || 0,
    uploadedEvents: uploadedPlayEvents,
    uploadedStats: uploadedPlayStats,
    uploadedPlays: uploadedDatedPlays,
    scalarsFp: uploadedScalarsFp || '',
    pendingArchivedIds: pendingArchivedIds.slice(),
  }, 'workerPlaysSync').catch(() => {});
}

function applyPulledWorkerPlaysTracking(pRes) {
  if (!pRes || !pRes.ok) return;
  if (pRes.empty) {
    workerPlaysSince = 0;
    uploadedPlayEvents = {};
    uploadedPlayStats = {};
    uploadedDatedPlays = {};
    uploadedScalarsFp = '';
  }
  if (Number(pRes.maxUpdatedAt) > workerPlaysSince) {
    workerPlaysSince = Number(pRes.maxUpdatedAt);
  }
  if (Array.isArray(pRes.events)) {
    for (const ev of pRes.events) {
      if (ev && ev.id) uploadedPlayEvents[ev.id] = playEventSig(ev);
    }
  }
  if (pRes.meta && typeof pRes.meta === 'object') {
    for (const [id, s] of Object.entries(pRes.meta.stats || {})) {
      if (s && typeof s === 'object') uploadedPlayStats[id] = statEntrySig(s);
    }
    for (const [id, days] of Object.entries(pRes.meta.plays || {})) {
      if (days && typeof days === 'object') uploadedDatedPlays[id] = datedPlaysSig(days);
    }
    if (!pRes.empty) {
      uploadedScalarsFp = playScalarsFingerprint(pRes.meta);
    }
  }
}

function hasUnuploadedWorkerPlays() {
  if (pendingArchivedIds.length > 0) return true;
  for (const e of state.playEvents || []) {
    if (e?.id && uploadedPlayEvents[e.id] !== playEventSig(e)) return true;
  }
  for (const [id, s] of Object.entries(state.stats || {})) {
    if (s && uploadedPlayStats[id] !== statEntrySig(s)) return true;
  }
  for (const [id, days] of Object.entries(state.plays || {})) {
    if (days && uploadedDatedPlays[id] !== datedPlaysSig(days)) return true;
  }
  if (playScalarsFingerprint(state) !== uploadedScalarsFp) return true;
  return false;
}

// Uploads un-uploaded playEvents in batches of 300 first, then sends changed per-song stats
// and play metadata in a separate request (chunked if a first-time upload has >2,000 tracks).
async function syncWorkerPlaysAndMeta() {
  await ensureWorkerPlaysSyncLoaded();
  let wroteAny = false;

  // 1. Send only playEvents that haven't been uploaded yet (or whose listened/counted changed), in batches of 300.
  const pendingEvents = (state.playEvents || []).filter(
    (e) => e && e.id && uploadedPlayEvents[e.id] !== playEventSig(e)
  );
  let evIndex = 0;
  while (evIndex < pendingEvents.length || pendingArchivedIds.length > 0) {
    const batch = pendingEvents.slice(evIndex, evIndex + PLAY_EVENTS_BATCH_SIZE);
    const delBatch = pendingArchivedIds.splice(0, PLAY_EVENTS_BATCH_SIZE);
    const pWrite = await pushWorkerPlays({
      events: batch,
      archivedIds: delBatch,
    }).catch(() => null);
    if (!pWrite?.ok) {
      if (delBatch.length) pendingArchivedIds.unshift(...delBatch);
      break;
    }
    for (const ev of batch) {
      uploadedPlayEvents[ev.id] = playEventSig(ev);
    }
    if (Number(pWrite.maxUpdatedAt) > workerPlaysSince) {
      workerPlaysSince = Number(pWrite.maxUpdatedAt);
    }
    evIndex += batch.length;
    wroteAny = true;
    await saveWorkerPlaysSync();
  }

  // 2. Send per-song stats and play metadata separately from the play events.
  const changedStatsEntries = Object.entries(state.stats || {}).filter(
    ([id, s]) => s && typeof s === 'object' && uploadedPlayStats[id] !== statEntrySig(s)
  );
  const changedPlaysEntries = Object.entries(state.plays || {}).filter(
    ([id, days]) => days && typeof days === 'object' && uploadedDatedPlays[id] !== datedPlaysSig(days)
  );
  const curScalarsFp = playScalarsFingerprint(state);
  const scalarsChanged = curScalarsFp !== uploadedScalarsFp;

  if (changedStatsEntries.length > 0 || changedPlaysEntries.length > 0 || scalarsChanged) {
    const totalChunks = Math.max(
      1,
      Math.ceil(changedStatsEntries.length / PLAY_META_STATS_CHUNK),
      Math.ceil(changedPlaysEntries.length / PLAY_META_STATS_CHUNK)
    );
    let allMetaOk = true;
    for (let c = 0; c < totalChunks; c++) {
      const statsSlice = changedStatsEntries.slice(c * PLAY_META_STATS_CHUNK, (c + 1) * PLAY_META_STATS_CHUNK);
      const playsSlice = changedPlaysEntries.slice(c * PLAY_META_STATS_CHUNK, (c + 1) * PLAY_META_STATS_CHUNK);
      const metaPayload = {
        playsSeed: state.playsSeed || 0,
        history: state.history || {},
        firsts: state.firsts || {},
        thawed: state.thawed || {},
        rescued: state.rescued || {},
        lastExportedAt: state.lastExportedAt || 0,
        lastArchivedAt: state.lastArchivedAt || 0,
      };
      if (statsSlice.length) metaPayload.stats = Object.fromEntries(statsSlice);
      if (playsSlice.length) metaPayload.plays = Object.fromEntries(playsSlice);

      const mWrite = await pushWorkerPlayMeta(metaPayload).catch(() => null);
      if (!mWrite?.ok) {
        allMetaOk = false;
        break;
      }
      for (const [id, s] of statsSlice) {
        uploadedPlayStats[id] = statEntrySig(s);
      }
      for (const [id, days] of playsSlice) {
        uploadedDatedPlays[id] = datedPlaysSig(days);
      }
      if (Number(mWrite.maxUpdatedAt) > workerPlaysSince) {
        workerPlaysSince = Number(mWrite.maxUpdatedAt);
      }
      wroteAny = true;
    }
    if (allMetaOk) {
      uploadedScalarsFp = playScalarsFingerprint(state);
    }
  }

  await saveWorkerPlaysSync();
  return wroteAny;
}

async function readMerge() {
  if (isLocalMode()) return false;
  await ensureWorkerPlaysSyncLoaded();
  workerNeedsPush = false;
  let readAny = false;
  const remote = emptyRemoteState();

  // 1. Pull from Cloudflare Worker D1 (works with 90-day Worker session even if 1h Drive token expired).
  let workerState = null;
  let workerEmpty = false;
  let workerUnchanged = false;
  let workerPlaysPulled = null;
  if (workerStateSyncOn() && canUseWorker()) {
    const curRev = getWorkerStateSyncStatus().rev;
    const ifRev = curRev > 0 ? curRev : null;
    const [wRes, pRes] = await Promise.all([
      pullWorkerState({ ifRev }).catch(() => null),
      pullWorkerPlays({ since: workerPlaysSince }).catch(() => null),
    ]);
    if (wRes?.ok && wRes.unchanged) {
      workerUnchanged = true;
      readAny = true;
    } else if (wRes?.ok && wRes.state && typeof wRes.state === 'object') {
      workerState = wRes.state;
      workerEmpty = !!wRes.empty;
      merge(workerState, remote);
      readAny = true;
    }
    if (pRes?.ok) {
      workerPlaysPulled = pRes;
      applyPulledWorkerPlaysTracking(pRes);
      const playsRemote = { ...(pRes.meta || {}), playEvents: Array.isArray(pRes.events) ? pRes.events : [] };
      merge(playsRemote, remote);
      readAny = true;
    }
  }

  // 2. Pull from Google Drive (crate-state.json) when a Drive token is active (dual-read transition + play history).
  let driveRead = 0;
  let driveErr = null;
  const driveRemote = emptyRemoteState();
  if (hasToken()) {
    try {
      const copies = (await drive.appDataList()).filter((f) => f.name === FILE)
        .sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
      if (!copies.length) {
        state.fileId = null;
      } else {
        for (const c of copies) {
          try {
            const dData = await drive.appDataRead(c.id);
            merge(dData, driveRemote);
            merge(dData, remote);
            driveRead++;
          } catch (e) {
            driveErr = e;
          }
        }
        if (driveRead > 0) {
          state.fileId = copies[0].id;
          extraCopies = copies.slice(1).map((f) => f.id);
          readAny = true;
        }
      }
    } catch (e) {
      driveErr = e;
    }
  }

  if (!readAny) {
    if (driveErr && (driveErr?.name === 'AuthError' || driveErr instanceof drive.DriveError)) throw driveErr;
    return false;
  }

  merge(remote);
  if (workerPlaysPulled) await saveWorkerPlaysSync();

  // Determine if Worker needs a push (e.g. first migration seeding from local/Drive, or local/Drive has newer state).
  if (workerUnchanged) {
    if (state.dirty) workerNeedsPush = true;
  } else if (workerState && (workerEmpty || workerFingerprint(state) !== workerFingerprint(workerState))) {
    workerNeedsPush = true;
  }
  if (workerPlaysPulled && hasUnuploadedWorkerPlays()) {
    workerNeedsPush = true;
  }

  // Determine if Drive needs a write (extra copies, archivable events, or state differs from Drive).
  if (hasToken()) {
    const hasArchivable = (state.playEvents || []).some((e) => (e?.t || 0) > 0 && e.t < Date.now() - KEEP_DAYS * DAY);
    if (!driveRead || extraCopies.length || hasArchivable || fingerprint(state) !== fingerprint(driveRemote)) {
      state.dirty = true;
    }
  }
  return true;
}
export async function pull() {
  if (isLocalMode() || isOfflineMode()) return false;
  pushSoon.cancel?.();
  if (busy) await busy.catch(() => {});
  busy = (async () => {
    try {
      const before = JSON.stringify(shared());
      const found = await readMerge();
      if (state.dirty || workerNeedsPush || (!found && hasToken())) await write();
      else await saveLocal();
      state.syncedAt = Date.now();
      if (hasToken()) markSyncOk();
      if (JSON.stringify(shared()) !== before) emit('state');
      return true;
    } catch (e) {
      markSyncError(e);
      throw e;
    }
  })().finally(() => { busy = null; });
  return busy;
}
async function write() {
  if (isLocalMode()) { await saveLocal(); return; }
  let driveErr = null;
  let wroteWorker = false;

  // 1. Archive old events to Drive first when a Drive token is available so pendingArchivedIds are ready for Worker cleanup.
  if (hasToken()) {
    await archiveOldEvents();
  }

  // 2. Write synced state and active listening history to Cloudflare Worker D1 (with 409 merge + retry, batched plays, and separate stats).
  if (workerStateSyncOn() && canUseWorker()) {
    let baseRev = getWorkerStateSyncStatus().rev;
    for (let attempt = 0; attempt < 3; attempt++) {
      const wRes = await pushWorkerState(workerShared(), { baseRev }).catch(() => null);
      if (wRes?.ok && wRes.state && typeof wRes.state === 'object') {
        merge(wRes.state);
        wroteWorker = true;
        workerNeedsPush = false;
        break;
      }
      if (wRes?.conflict && wRes.state && typeof wRes.state === 'object') {
        merge(wRes.state);
        baseRev = Number(wRes.rev) || 0;
        continue;
      }
      break;
    }
    if (hasUnuploadedWorkerPlays()) {
      const playsWrote = await syncWorkerPlaysAndMeta();
      if (playsWrote) wroteWorker = true;
    }
  }

  // 3. Write full state + play history to Google Drive when a Drive token is available (dual-write backup + listening data).
  if (hasToken()) {
    try {
      const writtenFp = fingerprint(state);
      state.fileId = await drive.appDataWrite(state.fileId, FILE, { v: 2, updated: Date.now(), ...shared() });
      for (const id of extraCopies.splice(0)) await drive.appDataDelete(id).catch(() => {});
      state.dirty = fingerprint(state) !== writtenFp;
      state.syncedAt = Date.now();
      markSyncOk();
    } catch (e) {
      driveErr = e;
      markSyncError(e);
    }
  } else if (wroteWorker) {
    state.syncedAt = Date.now();
  }

  await saveLocal();
  if (driveErr && !wroteWorker) throw driveErr;
}
async function push() {
  if (isLocalMode() || isOfflineMode()) return false;
  pushSoon.cancel?.();
  if (busy) await busy.catch(() => {});
  busy = (async () => {
    try {
      const before = JSON.stringify(shared());
      await readMerge();
      await write();
      if (hasToken()) markSyncOk();
      if (JSON.stringify(shared()) !== before) emit('state');
    } catch (e) {
      markSyncError(e);
      throw e;
    }
  })().finally(() => { busy = null; });
  return busy;
}
// Manual / background Worker-only state sync helper (can run even when the 1-hour Google Drive token has expired).
export async function syncWorkerStateNow() {
  if (isLocalMode() || isOfflineMode() || !workerStateSyncOn() || !canUseWorker()) return false;
  if (busy) await busy.catch(() => {});
  busy = (async () => {
    await ensureWorkerPlaysSyncLoaded();
    const before = JSON.stringify(shared());
    const [pulled, pulledPlays] = await Promise.all([
      pullWorkerState().catch(() => null),
      pullWorkerPlays({ since: workerPlaysSince }).catch(() => null),
    ]);
    if (pulled?.ok && pulled.state && typeof pulled.state === 'object') {
      merge(pulled.state);
    }
    if (pulledPlays?.ok) {
      applyPulledWorkerPlaysTracking(pulledPlays);
      merge({ ...(pulledPlays.meta || {}), playEvents: Array.isArray(pulledPlays.events) ? pulledPlays.events : [] });
    }
    let pushed = null;
    let baseRev = getWorkerStateSyncStatus().rev;
    for (let attempt = 0; attempt < 3; attempt++) {
      pushed = await pushWorkerState(workerShared(), { baseRev }).catch(() => null);
      if (pushed?.ok && pushed.state && typeof pushed.state === 'object') {
        merge(pushed.state);
        break;
      }
      if (pushed?.conflict && pushed.state && typeof pushed.state === 'object') {
        merge(pushed.state);
        baseRev = Number(pushed.rev) || 0;
        continue;
      }
      break;
    }
    let playsWrote = false;
    if (hasUnuploadedWorkerPlays()) {
      playsWrote = await syncWorkerPlaysAndMeta();
    } else if (pulledPlays?.ok) {
      await saveWorkerPlaysSync();
    }
    await saveLocal();
    if (JSON.stringify(shared()) !== before) emit('state');
    return !!(pulled?.ok || pushed?.ok || playsWrote);
  })().finally(() => { busy = null; });
  return busy;
}
// When opt-in folder saving is on in Local mode, write crate-local-state.json to the chosen
// music folder after a short debounce, always reading and merging the drive's copy first.
export async function syncLocalFolderStateNow() {
  if (!isLocalMode() || !local.saveInFolderOn()) return false;
  const savedAt = await local.writeFolderState({
    mergeAndGetState: async (diskState) => {
      if (diskState && typeof diskState === 'object') {
        merge(diskState, state, { isLocalImport: true });
      }
      return exportStateSnapshot();
    },
  });
  if (savedAt) {
    state.lastLocalExportAt = savedAt;
    state.localUnexportedChanges = 0;
    state.localUnexportedPlays = 0;
    await saveLocal();
    emit('state');
    return true;
  }
  return false;
}
const pushLocalFolderSoon = debounce(() => {
  if (isLocalMode() && local.saveInFolderOn()) syncLocalFolderStateNow().catch(() => false);
}, 4000);
const pushSoon = debounce(() => { if (!isLocalMode() && !isOfflineMode()) push().catch(() => false); }, 4000);
on('offlinemode', () => { if (!isLocalMode() && !isOfflineMode() && state.dirty) pushSoon(); });
function changed({ userChange = false, playChange = false } = {}) {
  if (isLocalMode()) {
    if (userChange || playChange) state.localUnexportedChanges = (state.localUnexportedChanges || 0) + 1;
    if (playChange) state.localUnexportedPlays = (state.localUnexportedPlays || 0) + 1;
    saveLocal();
    if (local.saveInFolderOn()) pushLocalFolderSoon();
    emit('state');
    return;
  }
  state.dirty = true;
  saveLocal();
  if (!isOfflineMode()) pushSoon();
  emit('state');
}
export const flush = () => {
  if (isLocalMode()) { if (local.saveInFolderOn()) pushLocalFolderSoon.flush(); return; }
  if (!isOfflineMode()) pushSoon.flush();
};
// Saves unsynced changes now; resolves true if Drive has everything (or immediately in Local mode).
export async function flushNow() {
  if (isLocalMode()) { await saveLocal(); return true; }
  if (!state.dirty) return true;
  if (isOfflineMode()) return false;
  try { await push(); return !state.dirty; } catch { return false; }
}
export const lastSynced = () => state.syncedAt;
export const lastExported = () => state.lastExportedAt || 0;
export const lastArchived = () => state.lastArchivedAt || 0;

// ── Now playing, shown on other devices (Drive mode only) ──
// A stable per-device id (not tied to the Google account, since the same account can be
// signed into several devices) so a device can tell its own last play apart from another's.
let deviceId = ls.get('deviceId', null);
if (!deviceId) { deviceId = uid(); ls.set('deviceId', deviceId); }
const deviceLabel = () => {
  const ua = navigator.userAgent;
  return /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : 'another device';
};
// ── Two-Deck state helpers (Deck A & Deck B: separate playable queues, switcher, naming, requests/acks & staleness) ──
export const DECK_IDS = ['a', 'b'];
export const normalizeDeckId = (d) => (d === 'b' ? 'b' : 'a');

function defaultDeckObj(d) {
  return {
    name: d === 'b' ? 'Deck B' : 'Deck A',
    nameT: 0,
    nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
    requests: [],
    acks: {},
    shuffle: { ids: [], label: '', t: 0 },
  };
}

export function ensureDecks(target = state) {
  if (!target.decks || typeof target.decks !== 'object') {
    target.decks = { a: defaultDeckObj('a'), b: defaultDeckObj('b') };
  }
  for (const d of DECK_IDS) {
    const def = defaultDeckObj(d);
    const cur = target.decks[d];
    if (!cur || typeof cur !== 'object') {
      target.decks[d] = def;
      continue;
    }
    cur.name = (typeof cur.name === 'string' && cur.name.trim()) ? cur.name.trim() : def.name;
    cur.nameT = Number(cur.nameT) || 0;
    if (!cur.nowPlaying || typeof cur.nowPlaying !== 'object') cur.nowPlaying = def.nowPlaying;
    else {
      const poolRaw = cur.nowPlaying.pool;
      cur.nowPlaying = {
        device: cur.nowPlaying.device || '',
        label: cur.nowPlaying.label || '',
        queue: Array.isArray(cur.nowPlaying.queue) ? cur.nowPlaying.queue : [],
        pos: typeof cur.nowPlaying.pos === 'number' ? cur.nowPlaying.pos : -1,
        source: cur.nowPlaying.source || '',
        endless: !!cur.nowPlaying.endless,
        pool: (poolRaw === 'all' || poolRaw === 'cool') ? poolRaw : '',
        active: !!cur.nowPlaying.active,
        playing: !!cur.nowPlaying.playing,
        t: Number(cur.nowPlaying.t) || 0,
      };
    }
    if (!Array.isArray(cur.requests)) cur.requests = [];
    if (!cur.acks || typeof cur.acks !== 'object') cur.acks = {};
    if (!cur.shuffle || typeof cur.shuffle !== 'object') cur.shuffle = def.shuffle;
    else cur.shuffle = { ids: Array.isArray(cur.shuffle.ids) ? cur.shuffle.ids : [], label: cur.shuffle.label || '', t: Number(cur.shuffle.t) || 0 };
  }
  // Upgrade migration from single-queue state -> Deck A
  if ((target.nowPlaying?.t || 0) > (target.decks.a.nowPlaying?.t || 0)) {
    const npPool = target.nowPlaying.pool;
    target.decks.a.nowPlaying = {
      ...target.nowPlaying,
      queue: Array.isArray(target.nowPlaying.queue) ? target.nowPlaying.queue.slice() : [],
      endless: !!target.nowPlaying.endless,
      pool: (npPool === 'all' || npPool === 'cool') ? npPool : '',
    };
  }
  if ((target.shuffle?.t || 0) > (target.decks.a.shuffle?.t || 0)) {
    target.decks.a.shuffle = { ids: Array.isArray(target.shuffle.ids) ? target.shuffle.ids.slice() : [], label: target.shuffle.label || '', t: target.shuffle.t || 0 };
  }
  if (Array.isArray(target.requests) && target.requests.length && !target.decks.a.requests.length) {
    target.decks.a.requests = target.requests.slice(-20);
  }
  if (target.acks && typeof target.acks === 'object' && !Object.keys(target.decks.a.acks).length) {
    target.decks.a.acks = { ...target.acks };
  }
  // Mirror Deck A to top-level legacy fields so older builds ignore `decks` safely.
  target.nowPlaying = target.decks.a.nowPlaying;
  target.shuffle = target.decks.a.shuffle;
  target.requests = target.decks.a.requests;
  target.acks = target.decks.a.acks;
  return target.decks;
}

export const selectedDeck = () => (isLocalMode() ? 'a' : normalizeDeckId(ls.get('selectedDeck', 'a')));
export function setSelectedDeck(d) {
  const next = isLocalMode() ? 'a' : normalizeDeckId(d);
  const prev = selectedDeck();
  ls.set('selectedDeck', next);
  if (next !== prev) emit('deck', next);
  return next;
}
export const otherDeck = (d = selectedDeck()) => (normalizeDeckId(d) === 'a' ? 'b' : 'a');

export function deckName(d = selectedDeck()) {
  const id = normalizeDeckId(d);
  ensureDecks();
  const n = state.decks[id]?.name;
  return (typeof n === 'string' && n.trim()) ? n.trim() : (id === 'b' ? 'Deck B' : 'Deck A');
}

export function setDeckName(d, name) {
  const id = normalizeDeckId(d);
  ensureDecks();
  const clean = String(name || '').trim().slice(0, 28) || (id === 'b' ? 'Deck B' : 'Deck A');
  if (state.decks[id].name === clean && state.decks[id].nameT > 0) return clean;
  state.decks[id].name = clean;
  state.decks[id].nameT = Date.now();
  changed({ userChange: true });
  emit('deck', selectedDeck());
  return clean;
}

export function deckNowPlaying(d = selectedDeck()) {
  ensureDecks();
  return state.decks[normalizeDeckId(d)]?.nowPlaying || state.nowPlaying;
}

export const isThisDeviceActive = (d = selectedDeck()) => {
  if (isLocalMode()) return false;
  const np = deckNowPlaying(d);
  return !!np?.active && np.device === deviceId;
};

// Called once per song when a track starts playing (or when a paused active device syncs a queue edit).
export function setNowPlaying(queue, pos, source, playing = true, d = selectedDeck(), { endless = false, pool = '' } = {}) {
  if (isLocalMode()) return;
  const id = normalizeDeckId(d);
  ensureDecks();
  const cleanPool = (pool === 'all' || pool === 'cool') ? pool : '';
  const nextNp = { device: deviceId, label: deviceLabel(), queue: queue.slice(), pos, source, endless: !!endless, pool: cleanPool, active: true, playing: !!playing, t: Date.now() };
  state.decks[id].nowPlaying = nextNp;
  if (id === 'a') state.nowPlaying = nextNp;
  changed();
}
// Updates the playing flag on this device's own active now-playing entry (e.g. on pause or resume).
// A no-op if this device is not the active device, so a stray pause on a non-active device never claims the role.
export function setNowPlayingPlaying(playing, d = selectedDeck()) {
  if (isLocalMode()) return;
  const id = normalizeDeckId(d);
  ensureDecks();
  const np = state.decks[id].nowPlaying;
  if (np.device !== deviceId || !np.active) return;
  if (!!np.playing === !!playing) return;
  const nextNp = { ...np, playing: !!playing, t: Date.now() };
  state.decks[id].nowPlaying = nextNp;
  if (id === 'a') state.nowPlaying = nextNp;
  changed();
}
// Before a paused active device writes a queue edit, pull and merge from Drive first and write
// only if this device is still the active device (so a stale paused device never steals the role
// back after another device pressed "Play here").
export async function syncPausedNowPlaying(queue, pos, source, d = selectedDeck(), { endless = false, pool = '' } = {}) {
  const id = normalizeDeckId(d);
  const cleanPool = (pool === 'all' || pool === 'cool') ? pool : '';
  if (isLocalMode() || !isThisDeviceActive(id)) return false;
  if (isOfflineMode()) {
    if (!isThisDeviceActive(id)) return false;
    ensureDecks();
    const nextNp = { device: deviceId, label: deviceLabel(), queue: queue.slice(), pos, source, endless: !!endless, pool: cleanPool, active: true, playing: false, t: Date.now() };
    state.decks[id].nowPlaying = nextNp;
    if (id === 'a') state.nowPlaying = nextNp;
    changed();
    return true;
  }
  if (busy) await busy.catch(() => {});
  let wrote = false;
  busy = (async () => {
    const before = JSON.stringify(shared());
    try { await readMerge(); } catch (e) { markSyncError(e); }
    ensureDecks();
    const curNp = state.decks[id].nowPlaying;
    if (curNp.device === deviceId && curNp.active) {
      const nextNp = {
        device: deviceId,
        label: deviceLabel(),
        queue: queue.slice(),
        pos,
        source,
        endless: !!endless,
        pool: cleanPool,
        active: true,
        playing: false,
        t: Math.max(Date.now(), (curNp.t || 0) + 1),
      };
      state.decks[id].nowPlaying = nextNp;
      if (id === 'a') state.nowPlaying = nextNp;
      state.dirty = true;
      try { await write(); } catch { await saveLocal(); }
      wrote = true;
    } else {
      await saveLocal();
    }
    if (JSON.stringify(shared()) !== before) emit('state');
  })().finally(() => { busy = null; });
  await busy.catch(() => {});
  return wrote;
}
// Legacy helper: marks this device's own now-playing entry inactive if explicitly stopped.
export function setNowPlayingStopped(d = selectedDeck()) {
  if (isLocalMode()) return;
  const id = normalizeDeckId(d);
  ensureDecks();
  const np = state.decks[id].nowPlaying;
  if (np.device !== deviceId || !np.active) return;
  const nextNp = { ...np, active: false, playing: false, t: Date.now() };
  state.decks[id].nowPlaying = nextNp;
  if (id === 'a') state.nowPlaying = nextNp;
  changed();
}
// What to show for "Playing on …" or "Paused on …": null on this device's own active session
// or once nothing's synced yet. Carries the queue/pos/source/playing state so another device
// can mirror it and take over with "Play here". Always null in Local mode.
export function elsewherePlaying(d = selectedDeck()) {
  if (isLocalMode()) return null;
  const id = normalizeDeckId(d);
  const np = deckNowPlaying(id);
  if (!np?.t || !np.active || np.device === deviceId || !np.queue?.length) return null;
  const trackId = np.queue[np.pos];
  return trackId ? { deck: id, deckName: deckName(id), label: np.label, trackId, queue: np.queue, pos: np.pos, source: np.source, endless: !!np.endless, pool: (np.pool === 'all' || np.pool === 'cool') ? np.pool : '', playing: np.playing !== false, t: np.t } : null;
}

const fmtRelMinutes = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(s / 3600);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
};

// Honest status & staleness descriptor for Deck A or Deck B.
// Sync only writes at song starts (or paused queue edits), and a device whose 1-hour Google
// token expires stops reporting. Marks playing entries >6m old as "Last heard playing Xm ago"
// and entries >=15m old as "Last active Xm ago (may have stopped or lost sync)".
export function deckStatusInfo(d = selectedDeck(), { durationSec = 0, localPlaying = null, localHasTrack = null } = {}) {
  const id = normalizeDeckId(d);
  const name = deckName(id);
  const np = deckNowPlaying(id);
  if (localHasTrack) {
    const playingNow = !!localPlaying;
    return {
      deck: id, name, active: true, isHere: true, device: deviceId, label: 'this device',
      trackId: localHasTrack.id, queue: [], pos: 0, source: '', playing: playingNow, t: Date.now(), ageMs: 0, ageText: 'just now',
      staleness: playingNow ? 'fresh' : 'paused',
      dotState: playingNow ? 'playing' : 'paused',
      shortLabel: playingNow ? 'Playing on this device' : 'Paused on this device',
      summaryText: playingNow ? 'Playing on this device' : 'Paused on this device',
      queueNote: `${name} · ${playingNow ? 'Playing on this device' : 'Paused on this device'}.`,
    };
  }
  if (!np?.t || !np.active || !np.queue?.length || !np.queue[np.pos]) {
    return {
      deck: id, name, active: false, isHere: false, device: '', label: '',
      trackId: null, queue: [], pos: -1, source: '', playing: false, t: 0, ageMs: 0, ageText: '',
      staleness: 'idle', dotState: 'idle', shortLabel: '', summaryText: 'Nothing playing',
      queueNote: `Nothing is playing on ${name} right now.`,
    };
  }
  const isHere = np.device === deviceId;
  const playing = isHere && typeof localPlaying === 'boolean' ? localPlaying : np.playing !== false;
  const ageMs = Math.max(0, Date.now() - (np.t || 0));
  const ageText = fmtRelMinutes(ageMs);
  const freshWindowMs = Math.max(6 * 60 * 1000, ((durationSec || 240) + 90) * 1000);
  const staleWindowMs = 15 * 60 * 1000;
  const who = isHere ? 'this device' : (np.label || 'another device');

  let staleness = 'fresh';
  let dotState = 'playing';
  let shortLabel = '';
  let summaryText = '';

  if (!playing) {
    staleness = 'paused';
    dotState = 'paused';
    shortLabel = `Paused on ${who}`;
    summaryText = !isHere && ageMs >= 60_000 ? `Paused on ${who} (${ageText})` : `Paused on ${who}`;
  } else if (isHere || ageMs < freshWindowMs) {
    staleness = 'fresh';
    dotState = 'playing';
    shortLabel = `Playing on ${who}`;
    summaryText = `Playing on ${who}`;
  } else if (ageMs < staleWindowMs) {
    staleness = 'recent';
    dotState = 'playing';
    shortLabel = `Last heard on ${who} ${ageText}`;
    summaryText = `Last heard playing on ${who} ${ageText}`;
  } else {
    staleness = 'stale';
    dotState = 'stale';
    shortLabel = `Last active on ${who} ${ageText}`;
    summaryText = `Last active on ${who} ${ageText} (may have stopped or lost sync)`;
  }

  return {
    deck: id,
    name,
    active: true,
    isHere,
    device: np.device,
    label: np.label || 'another device',
    trackId: np.queue[np.pos] || null,
    queue: np.queue,
    pos: np.pos,
    source: np.source || 'album',
    playing,
    t: np.t,
    ageMs,
    ageText,
    staleness,
    dotState,
    shortLabel,
    summaryText,
    queueNote: `${name} · ${summaryText}.`,
  };
}

// ── "DJ requests": ask the currently-playing device to add one or more tracks ──
// (Scoped per deck in v91; defaults to selectedDeck().)
const REQUEST_TTL = 60 * 60 * 1000;   // a request nobody picked up within an hour is stale: it's not applied, and shows as not added
const ACK_KEEP = 3 * 24 * 60 * 60 * 1000;
let lastAppliedRequestT = ls.get('lastAppliedRequestT', null);
if (lastAppliedRequestT == null) { lastAppliedRequestT = Date.now(); ls.set('lastAppliedRequestT', lastAppliedRequestT); }
let lastAppliedRequestTByDeck = ls.get('lastAppliedRequestTByDeck', null);
if (!lastAppliedRequestTByDeck || typeof lastAppliedRequestTByDeck !== 'object') {
  lastAppliedRequestTByDeck = { a: lastAppliedRequestT, b: Date.now() };
  ls.set('lastAppliedRequestTByDeck', lastAppliedRequestTByDeck);
}
export function requestTracks(trackIds, mode = 'next', d = selectedDeck()) {
  if (isLocalMode()) return null;
  const idDeck = normalizeDeckId(d);
  ensureDecks();
  const id = uid();
  const entry = { id, deck: idDeck, trackIds: trackIds.slice(), mode, device: deviceId, label: deviceLabel(), t: Date.now() };
  state.decks[idDeck].requests = [...(state.decks[idDeck].requests || []), entry].slice(-20);
  if (idDeck === 'a') state.requests = state.decks.a.requests;
  changed();
  return id;
}
// Requests from other devices this device hasn't applied yet on deck `d`, oldest first, ignoring stale ones.
// All of them are applied together at one boundary, in the order they were made.
export function pendingRequests(d = selectedDeck()) {
  if (isLocalMode()) return [];
  const idDeck = normalizeDeckId(d);
  ensureDecks();
  const fresh = Date.now() - REQUEST_TTL;
  const since = lastAppliedRequestTByDeck[idDeck] ?? (idDeck === 'a' ? lastAppliedRequestT : 0);
  return (state.decks[idDeck].requests || []).filter((r) => (!r.deck || r.deck === idDeck) && r.t > since && r.t > fresh && r.device !== deviceId);
}
export function markRequestsApplied(uptoT, d = selectedDeck()) {
  const idDeck = normalizeDeckId(d);
  lastAppliedRequestTByDeck[idDeck] = Math.max(lastAppliedRequestTByDeck[idDeck] || 0, uptoT);
  ls.set('lastAppliedRequestTByDeck', lastAppliedRequestTByDeck);
  if (idDeck === 'a') {
    lastAppliedRequestT = Math.max(lastAppliedRequestT, uptoT);
    ls.set('lastAppliedRequestT', lastAppliedRequestT);
  }
}
// Records, for the device that asked, what became of a request.
export function ackRequest(req, where, n, d = selectedDeck()) {
  if (isLocalMode()) return;
  const idDeck = normalizeDeckId(req?.deck || d);
  ensureDecks();
  const ack = { t: Date.now(), label: deviceLabel(), deck: idDeck, deckName: deckName(idDeck), where, n };
  (state.decks[idDeck].acks ||= {})[req.id] = ack;
  if (idDeck === 'a') (state.acks ||= {})[req.id] = ack;
  changed();
}
// This device's own recent requests and how each is doing.
export function myRequests(d = null) {
  if (isLocalMode()) return [];
  ensureDecks();
  const now = Date.now();
  const decksToCheck = d ? [normalizeDeckId(d)] : DECK_IDS;
  const seen = new Set();
  const out = [];
  for (const dk of decksToCheck) {
    const reqList = state.decks[dk]?.requests || [];
    const ackMap = state.decks[dk]?.acks || {};
    for (const r of reqList) {
      if (!r?.id || seen.has(r.id) || r.device !== deviceId) continue;
      seen.add(r.id);
      const a = ackMap[r.id] || state.acks?.[r.id];
      let status = 'waiting', t = r.t;
      if (a) { status = a.where === 'none' ? 'none' : 'added'; t = a.t; }
      else if (now - r.t > REQUEST_TTL) status = 'expired';
      if (now - t > (status === 'waiting' ? REQUEST_TTL : status === 'expired' ? 2 * REQUEST_TTL : 10 * 60 * 1000)) continue;
      out.push({ ...r, deck: r.deck || dk, deckName: deckName(r.deck || dk), status, ack: a || null });
    }
  }
  return out.sort((x, y) => y.t - x.t);
}

// ── Pins ──
export const isPinned = (id) => (state.pins[id] || 0) > 0;
export function setPinned(id, value) { state.pins[id] = value ? Date.now() : -Date.now(); changed({ userChange: true }); }
export const pinnedIds = () => Object.entries(state.pins).filter(([, t]) => t > 0).sort((a, b) => b[1] - a[1]).map(([id]) => id);
export const legacyPinLimitGB = () => state.pinLimit?.gb;

// ── Favorites (excludes trashed tracks from automatic playlist views while keeping the favorite record) ──
export const isFav = (id) => (state.favorites[id] || 0) > 0;
export function toggleFav(id, value = !isFav(id)) {
  state.favorites[id] = value ? Date.now() : -Date.now();
  changed({ userChange: true });
  return value;
}
export const favoriteIds = () => Object.entries(state.favorites)
  .filter(([id, t]) => t > 0 && !isTrackTrashed(id))
  .sort((a, b) => b[1] - a[1])
  .map(([id]) => id);

// ── Play stats ──
// Plays are also kept by day for the last 12 months, so "Most played" can mean
// the last year. A song's total (stats) never expires.
const DAY = 86400000, WINDOW_DAYS = 365;
// Dated plays are kept a little over a year, so the last 12 full calendar months are always complete (see heat.js).
const KEEP_DAYS = 430;
// Day numbers follow the calendar on this device: a new day starts at local midnight, not UTC midnight.
export const dayOf = (ms) => Math.floor((ms - new Date(ms).getTimezoneOffset() * 60000) / DAY);
// Drops days older than the window. With a number, only does so now and then (cheap enough to call on every play).
function prunePlays(t, every = 0) {
  if (every && Math.random() * every > 1) return;
  const oldest = dayOf(Date.now()) - KEEP_DAYS;
  for (const [id, days] of Object.entries(t.plays || {})) {
    for (const d of Object.keys(days)) if (+d < oldest) delete days[d];
    if (!Object.keys(days).length) delete t.plays[id];
  }
}
// Plays from before dated records began are counted on the day each song was last
// played, if that was within the last year. Done once, then synced, so every device agrees.
function seedPlays() {
  if (state.playsSeed) return;
  const from = Date.now() - WINDOW_DAYS * DAY;
  state.plays ||= {};
  for (const [id, s] of Object.entries(state.stats || {})) {
    if (s.l >= from && s.c > 0 && !state.plays[id]) state.plays[id] = { [dayOf(s.l)]: s.c };
  }
  state.playsSeed = Date.now();
  if (Object.keys(state.stats || {}).length || state.dirty !== undefined) {
    saveLocal();
    if (!isLocalMode()) state.dirty = true;
  }
}
// Plays in the last 12 months.
export function playCountYear(id) {
  if (isDefaultId(id)) return 0;
  const days = state.plays?.[id];
  if (!days) return 0;
  const oldest = dayOf(Date.now()) - WINDOW_DAYS;
  let n = 0;
  for (const [d, c] of Object.entries(days)) if (+d >= oldest) n += c;
  return n;
}
// Songs ranked by plays in the last 12 months (ties: played most recently first), excluding trashed tracks.
export const topIdsYear = (n = 200) => Object.keys(state.plays || {})
  .filter((id) => !isDefaultId(id) && !isTrackTrashed(id))
  .map((id) => [id, playCountYear(id)]).filter(([, c]) => c > 0)
  .sort((a, b) => b[1] - a[1] || (state.stats[b[0]]?.l || 0) - (state.stats[a[0]]?.l || 0))
  .slice(0, n).map(([id]) => id);

// Helper to build a play event record with a snapshot of track metadata.
function makePlayEvent({ trackId, t = Date.now(), from = '', listened = 0, counted = true, track = null, albumYear = 0 }) {
  const ev = {
    id: uid(),
    t,
    tz: new Date(t).getTimezoneOffset(),
    trackId,
    deviceId,
    device: deviceLabel(),
    listened: Math.max(0, Math.round(listened || 0)),
    counted: !!counted,
    from: from || '',
  };
  if (track) {
    if (track.title) ev.title = track.title;
    if (track.artist) ev.artist = track.artist;
    if (track.album) ev.album = track.album;
    const yr = albumYear || track.year || 0;
    if (yr) ev.year = yr;
    if (track.duration) ev.duration = Math.round(track.duration);
    if (trackId) {
      state.tracksMeta ||= {};
      state.tracksMeta[trackId] = {
        title: track.title || track.name || '',
        artist: track.artist || '',
        album: track.album || '',
        year: yr || 0,
        duration: track.duration ? Math.round(track.duration) : 0,
      };
    }
  }
  return ev;
}

// Counts a play at the 30s / 50% threshold, notes where it was played from, and immediately
// creates a persisted play event. Returns the new event id so player.js can update its
// listenedSeconds later when the song finishes or is skipped.
export function recordPlay(id, from, first, meta = null) {
  if (isDefaultId(id)) {
    const evId = 'def-' + uid();
    recordDefaultGlobalPlay(id, evId).catch(() => {});
    return null;
  }
  const s = state.stats[id] || { c: 0, l: 0 };
  s.c++; s.l = Date.now();
  state.stats[id] = s;
  const day = dayOf(s.l), dp = ((state.plays ||= {})[id] ||= {});
  dp[day] = (dp[day] || 0) + 1;
  prunePlays(state, 25);
  // `first` says what this play means for its album: the first play ever (first.first), and/or
  // a play of an album that had frozen (first.frozen), which thaws it.
  if (first?.first && !(state.firsts ||= {})[first.id]) state.firsts[first.id] = s.l;
  if (first?.frozen) (state.thawed ||= {})[first.id] = s.l; // the latest thaw (an album can freeze and thaw again)
  if (from) { state.history ||= {}; state.history[from] = Date.now(); pruneHistory(); }
  const ev = makePlayEvent({
    trackId: id,
    t: s.l,
    from,
    listened: meta?.listened ?? 30,
    counted: true,
    track: meta?.track || null,
    albumYear: meta?.albumYear || 0,
  });
  (state.playEvents ||= []).push(ev);
  changed({ playChange: true });
  return ev.id;
}

// Updates the listened seconds on an already-created play event (e.g. on pause, skip, or song end).
export function updatePlayEvent(eventId, listenedSeconds, { sync = true } = {}) {
  if (!eventId || !state.playEvents?.length) return;
  const secs = Math.max(0, Math.round(listenedSeconds || 0));
  const ev = state.playEvents.find((e) => e.id === eventId);
  if (!ev || secs <= (ev.listened || 0)) return;
  ev.listened = secs;
  if (sync) changed();
  else {
    if (!isLocalMode()) state.dirty = true;
    saveLocal();
  }
}

// Best-effort recording for sub-threshold skips (songs skipped before reaching the 30s / 50% threshold).
export function recordPlayEvent({ trackId, from = '', listened = 0, counted = false, track = null, albumYear = 0 }) {
  if (!trackId || isDefaultId(trackId)) return null;
  const ev = makePlayEvent({ trackId, t: Date.now(), from, listened, counted, track, albumYear });
  (state.playEvents ||= []).push(ev);
  changed();
  return ev.id;
}

// In Drive mode: syncs with Drive, archives all currently recorded events in state.playEvents into their
// quarterly archive files (crate-archive-YYYY-QN.json) in Drive's appDataFolder, reads all
// quarterly archives, and builds the self-contained listening data export JSON.
// In Local mode: builds the self-contained listening data export JSON directly from local state.playEvents
// without touching Google Drive.
export async function exportListeningData(lib, primaryArtist = (a) => a || '') {
  if (busy) await busy.catch(() => {});
  let allRaw = [];
  let exportTime = 0;

  if (isLocalMode()) {
    exportTime = Date.now();
    state.lastExportedAt = exportTime;
    await saveLocal();
    emit('state');
    allRaw = mergeEventsList([], (state.playEvents || []).filter((e) => !isDefaultId(e?.trackId)));
  } else {
    busy = (async () => {
      const allFiles = await drive.appDataList();
      // 1. Merge latest crate-state.json from Drive so any plays from other devices are included.
      const stateCopies = allFiles.filter((f) => f.name === FILE)
        .sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
      if (stateCopies.length) {
        const remote = emptyRemoteState();
        for (const c of stateCopies) {
          merge(await drive.appDataRead(c.id), remote);
        }
        merge(remote);
        state.fileId = stateCopies[0].id;
        extraCopies = stateCopies.slice(1).map((f) => f.id);
      }

      // 2. Group all current playEvents by quarter so they are archived immediately on export.
      const toArchive = (state.playEvents || []).filter((e) => (e?.t || 0) > 0);
      const toArchiveByQuarter = new Map();
      for (const e of toArchive) {
        const q = quarterKeyOf(e);
        let list = toArchiveByQuarter.get(q);
        if (!list) toArchiveByQuarter.set(q, (list = []));
        list.push(e);
      }

      // 3. Group all existing quarterly archive files in Drive's appDataFolder.
      const archiveFilesByQuarter = new Map();
      for (const f of allFiles) {
        const m = f.name?.match(ARCHIVE_RE);
        if (!m) continue;
        const q = m[1];
        let list = archiveFilesByQuarter.get(q);
        if (!list) archiveFilesByQuarter.set(q, (list = []));
        list.push(f);
      }
      for (const list of archiveFilesByQuarter.values()) {
        list.sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
      }

      const localCache = (await idb.get('kv', 'playArchives').catch(() => null)) || {};
      const quarters = new Set([
        ...Object.keys(localCache),
        ...archiveFilesByQuarter.keys(),
        ...toArchiveByQuarter.keys(),
      ]);

      let archivedEvents = [];
      for (const q of [...quarters].sort()) {
        const copies = archiveFilesByQuarter.get(q) || [];
        const newEvs = toArchiveByQuarter.get(q) || [];
        let merged = Array.isArray(localCache[q]) ? localCache[q].slice() : [];
        for (const c of copies) {
          const data = await drive.appDataRead(c.id);
          if (Array.isArray(data?.events)) merged = mergeEventsList(merged, data.events);
        }
        if (newEvs.length) merged = mergeEventsList(merged, newEvs);
        if (newEvs.length || copies.length > 1 || (!copies.length && merged.length)) {
          const primaryId = copies[0]?.id || null;
          await drive.appDataWrite(primaryId, archiveFileName(q), { v: 1, quarter: q, updated: Date.now(), events: merged });
          for (const dup of copies.slice(1)) await drive.appDataDelete(dup.id).catch(() => {});
        }
        if (merged.length) {
          localCache[q] = merged;
          archivedEvents = mergeEventsList(archivedEvents, merged);
        }
      }
      await idb.put('kv', localCache, 'playArchives').catch(() => {});

      // 4. Clear archived events from state.playEvents, record timestamps, and write crate-state.json.
      const archivedIds = new Set(toArchive.map((e) => e.id));
      for (const id of archivedIds) pendingArchivedIds.push(id);
      state.playEvents = (state.playEvents || []).filter((e) => !archivedIds.has(e.id));
      exportTime = Date.now();
      state.lastArchivedAt = exportTime;
      state.lastExportedAt = exportTime;
      state.fileId = await drive.appDataWrite(state.fileId, FILE, { v: 2, updated: exportTime, ...shared() });
      for (const id of extraCopies.splice(0)) await drive.appDataDelete(id).catch(() => {});
      state.dirty = false;
      state.syncedAt = exportTime;
      if (workerStateSyncOn() && canUseWorker()) {
        await syncWorkerPlaysAndMeta().catch(() => {});
      } else {
        await saveWorkerPlaysSync();
      }
      await saveLocal();
      emit('state');

      allRaw = mergeEventsList(archivedEvents, (state.playEvents || []).filter((e) => !isDefaultId(e?.trackId))).filter((e) => !isDefaultId(e?.trackId));
    })().finally(() => { busy = null; });

    await busy;
  }

  const tracksDict = {};
  const resolveTrack = (trackId, fallback = null) => {
    if (!trackId || isDefaultId(trackId)) {
      return { title: '', artist: '', primaryArtist: '', album: '', albumYear: null, duration: null, trackInLibrary: false };
    }
    const live = lib?.tracks?.get(trackId) || null;
    const savedMeta = state.tracksMeta?.[trackId] || null;
    const alb = live ? (lib?.albums?.get(live.akey) || lib?.trashedAlbums?.get(live.akey)) : null;
    const title = decodeEntities(live?.title || fallback?.title || savedMeta?.title || 'Unknown Title (Removed Track)');
    const artist = decodeEntities(live?.artist || alb?.artist || fallback?.artist || savedMeta?.artist || 'Unknown Artist');
    const pa = (live || fallback?.artist || savedMeta?.artist) ? decodeEntities(primaryArtist(artist) || artist) : 'Unknown Artist';
    const album = decodeEntities(live?.album || alb?.title || fallback?.album || savedMeta?.album || 'Unknown Album');
    const albumYear = (alb?.year || live?.year || fallback?.year || savedMeta?.year || 0) || null;
    const duration = (live?.duration ? Math.round(live.duration) : fallback?.duration || savedMeta?.duration || 0) || null;
    const trackInLibrary = !!live;
    const albumKey = live?.akey || undefined;
    const folderPath = live && lib?.folders instanceof Map
      ? (() => {
          const names = [];
          let cur = lib.folders.get(live.folder);
          let guard = 0;
          while (cur && cur.parent !== null && cur.parent !== undefined && guard++ < 64) {
            if (cur.name) names.unshift(cur.name);
            cur = lib.folders.get(cur.parent);
          }
          return names.length ? `${names.join('/')}/${live.name || ''}` : (live.name || '');
        })()
      : (savedMeta?.path || '');
    if (trackId && (!tracksDict[trackId] || (!tracksDict[trackId].trackInLibrary && trackInLibrary) || (tracksDict[trackId].title === 'Unknown Title (Removed Track)' && title !== 'Unknown Title (Removed Track)'))) {
      tracksDict[trackId] = {
        title,
        artist,
        primaryArtist: pa,
        album,
        albumYear,
        duration,
        trackInLibrary,
        ...(folderPath ? { path: folderPath } : {}),
        ...(albumKey ? { albumKey } : {}),
      };
    }
    return { title, artist, primaryArtist: pa, album, albumYear, duration, trackInLibrary };
  };

  const devices = {};
  const uniqueTrackSet = new Set();
  const uniqueAlbumSet = new Set();
  const uniqueArtistSet = new Set();
  let fullPlays = 0, subThresholdSkips = 0, totalListenedSeconds = 0;

  const plays = allRaw.map((e) => {
    const meta = resolveTrack(e.trackId, e);
    const devId = e.deviceId || e.device || 'unknown';
    const devLabel = e.device || 'unknown';
    const secs = typeof e.listened === 'number' ? Math.round(e.listened) : null;
    const full = !!e.counted;
    if (full) fullPlays++; else subThresholdSkips++;
    if (secs) totalListenedSeconds += secs;
    if (e.trackId) uniqueTrackSet.add(e.trackId);
    if (meta.album && meta.album !== 'Unknown Album') uniqueAlbumSet.add(`${meta.primaryArtist}|${meta.album}`);
    if (meta.primaryArtist && meta.primaryArtist !== 'Unknown Artist') uniqueArtistSet.add(meta.primaryArtist);
    const dRec = (devices[devId] ||= { label: devLabel, playCount: 0, fullPlayCount: 0, listenedSeconds: 0 });
    dRec.label = devLabel || dRec.label;
    dRec.playCount++;
    if (full) dRec.fullPlayCount++;
    if (secs) dRec.listenedSeconds += secs;
    return {
      id: e.id,
      timestamp: e.t,
      date: new Date(e.t).toISOString(),
      tzOffsetMinutes: typeof e.tz === 'number' ? e.tz : new Date(e.t).getTimezoneOffset(),
      trackId: e.trackId,
      title: meta.title,
      artist: meta.artist,
      primaryArtist: meta.primaryArtist,
      album: meta.album,
      albumYear: meta.albumYear,
      duration: meta.duration,
      deviceId: devId,
      device: devLabel,
      listenedSeconds: secs,
      fullPlay: full,
      source: e.from || '',
      trackInLibrary: meta.trackInLibrary,
    };
  });

  // Include track metadata for all tracks referenced in legacyDailyCounts, playlists, favorites, and trashedAlbums.
  for (const id of Object.keys(state.stats || {})) if (!isDefaultId(id)) resolveTrack(id);
  for (const id of Object.keys(state.plays || {})) if (!isDefaultId(id)) resolveTrack(id);
  for (const [id, ts] of Object.entries(state.favorites || {})) {
    if (!isDefaultId(id) && (ts > 0 || lib?.tracks?.has(id) || state.tracksMeta?.[id])) resolveTrack(id);
  }
  for (const pl of state.playlists || []) {
    if (pl?.deleted || !Array.isArray(pl?.tracks)) continue;
    for (const id of pl.tracks) if (id && !isDefaultId(id)) resolveTrack(id);
  }
  for (const entry of Object.values(state.trashedAlbums || {})) {
    if (!Array.isArray(entry?.trackIds)) continue;
    for (const id of entry.trackIds) if (id && !isDefaultId(id)) resolveTrack(id);
  }
  for (const id of state.shuffle?.ids || []) if (id && !isDefaultId(id)) resolveTrack(id);
  for (const d of ['a', 'b']) {
    for (const id of state.decks?.[d]?.shuffle?.ids || []) if (id && !isDefaultId(id)) resolveTrack(id);
  }

  // Record album title/artist metadata for all album keys referenced across pins, firsts, thawed,
  // rescued, history, artistLinks, and trashedAlbums so even unplayed albums remap across modes.
  const albumsDict = {};
  const noteAlbumKey = (rawKey) => {
    const k = String(rawKey || '').trim();
    if (!k) return;
    const akey = k.startsWith('a:') ? k.slice(2) : k;
    if (!akey || isDefaultId(akey) || albumsDict[akey]) return;
    const alb = lib?.albums?.get(akey) || lib?.trashedAlbums?.get(akey) || null;
    if (alb) {
      albumsDict[akey] = {
        title: decodeEntities(alb.title || ''),
        artist: decodeEntities(alb.artist || alb.rawArtist || ''),
      };
    }
  };
  for (const k of Object.keys(state.pins || {})) if (k.startsWith('a:')) noteAlbumKey(k);
  for (const k of Object.keys(state.firsts || {})) noteAlbumKey(k);
  for (const k of Object.keys(state.thawed || {})) noteAlbumKey(k);
  for (const k of Object.keys(state.rescued || {})) noteAlbumKey(k);
  for (const k of Object.keys(state.history || {})) if (k.startsWith('a:')) noteAlbumKey(k);
  for (const k of Object.keys(state.artistLinks?.extra || {})) noteAlbumKey(k);
  for (const suggId of Object.keys(state.artistLinks?.dismissed || {})) {
    if (suggId.startsWith('l:')) {
      const body = suggId.slice(2);
      const lastBar = body.lastIndexOf('|');
      if (lastBar > 0) noteAlbumKey(body.slice(0, lastBar));
    }
  }
  for (const [k, entry] of Object.entries(state.trashedAlbums || {})) {
    noteAlbumKey(entry?.key || k);
    const akey = String(entry?.key || k || '').trim();
    if (akey && !isDefaultId(akey) && !albumsDict[akey] && (entry?.title || entry?.artist)) {
      albumsDict[akey] = {
        title: decodeEntities(entry.title || ''),
        artist: decodeEntities(entry.artist || entry.rawArtist || ''),
      };
    }
  }

  const cleanStats = Object.fromEntries(Object.entries(state.stats || {}).filter(([id]) => !isDefaultId(id)));
  const cleanDailyPlays = Object.fromEntries(Object.entries(state.plays || {}).filter(([id]) => !isDefaultId(id)));

  const d = new Date(exportTime);
  const pad = (n) => String(n).padStart(2, '0');
  const filename = `crate-listening-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`;

  const payload = {
    format: 'crate-listening',
    version: 1,
    exportedAt: d.toISOString(),
    summary: {
      totalPlays: plays.length,
      fullPlays,
      subThresholdSkips,
      totalListenedSeconds,
      dateRange: {
        from: plays.length ? plays[0].date : null,
        to: plays.length ? plays[plays.length - 1].date : null,
      },
      deviceCount: Object.keys(devices).length,
      devices,
      uniqueTracks: uniqueTrackSet.size,
      uniqueAlbums: uniqueAlbumSet.size,
      uniqueArtists: uniqueArtistSet.size,
    },
    tracks: tracksDict,
    albums: albumsDict,
    plays,
    legacyDailyCounts: {
      playsSeed: state.playsSeed || 0,
      playsSeedDate: state.playsSeed ? new Date(state.playsSeed).toISOString() : null,
      stats: JSON.parse(JSON.stringify(cleanStats)),
      dailyPlays: JSON.parse(JSON.stringify(cleanDailyPlays)),
    },
    playlists: JSON.parse(JSON.stringify(state.playlists || [])),
    imports: JSON.parse(JSON.stringify(state.imports || {})),
    favorites: JSON.parse(JSON.stringify(state.favorites || {})),
    pins: JSON.parse(JSON.stringify(state.pins || {})),
    artistLinks: JSON.parse(JSON.stringify(state.artistLinks || { merges: {}, extra: {}, dismissed: {} })),
    dismissedReleases: JSON.parse(JSON.stringify(state.dismissedReleases || {})),
    firsts: JSON.parse(JSON.stringify(state.firsts || {})),
    thawed: JSON.parse(JSON.stringify(state.thawed || {})),
    rescued: JSON.parse(JSON.stringify(state.rescued || {})),
    history: JSON.parse(JSON.stringify(state.history || {})),
    shuffle: JSON.parse(JSON.stringify(state.shuffle || { ids: [], label: '', t: 0 })),
    decks: {
      a: { shuffle: JSON.parse(JSON.stringify(state.decks?.a?.shuffle || state.shuffle || { ids: [], label: '', t: 0 })) },
      b: { shuffle: JSON.parse(JSON.stringify(state.decks?.b?.shuffle || { ids: [], label: '', t: 0 })) },
    },
    trashedAlbums: JSON.parse(JSON.stringify(state.trashedAlbums || {})),
  };

  return { payload, filename, usedRemoteArchives: !isLocalMode(), count: plays.length };
}

const HISTORY_MAX = 300;
function pruneHistory() {
  const e = Object.entries(state.history);
  if (e.length <= HISTORY_MAX) return;
  e.sort((a, b) => b[1] - a[1]);
  state.history = Object.fromEntries(e.slice(0, HISTORY_MAX));
}
// Newest first: [[from, time], …]
export const historyList = () => Object.entries(state.history || {}).filter(([, t]) => t > 0).sort((a, b) => b[1] - a[1]);
// First run: turn earlier plays (which didn't record a source) into album entries.
export function seedHistory(entries) {
  if (Object.keys(state.history || {}).length || !entries.length) return false;
  state.history = Object.fromEntries(entries);
  pruneHistory();
  changed();
  return true;
}
export const playCount = (id) => (isDefaultId(id) ? 0 : (state.stats[id]?.c || 0));
export const recentIds = (n = 200) => Object.entries(state.stats)
  .filter(([id]) => !isDefaultId(id) && !isTrackTrashed(id))
  .sort((a, b) => b[1].l - a[1].l)
  .slice(0, n)
  .map(([id]) => id);
export const topIds = (n = 200) => Object.entries(state.stats)
  .filter(([id]) => !isDefaultId(id) && !isTrackTrashed(id))
  .sort((a, b) => b[1].c - a[1].c || b[1].l - a[1].l)
  .slice(0, n)
  .map(([id]) => id);

// ── Playlists ──
export const playlists = () => state.playlists.filter((p) => !p.deleted).sort((a, b) => a.name.localeCompare(b.name));
export const getPlaylist = (id) => state.playlists.find((p) => p.id === id && !p.deleted);
export function createPlaylist(name, tracks = []) {
  const p = { id: uid(), name: name.trim() || 'Untitled playlist', tracks: [...tracks], created: Date.now(), updated: Date.now() };
  state.playlists.push(p);
  changed({ userChange: true });
  return p;
}
function touch(p) { p.updated = Date.now(); changed({ userChange: true }); }
export function addToPlaylist(pid, ids) { const p = getPlaylist(pid); if (!p) return; p.tracks.push(...ids); touch(p); }
export function removeFromPlaylist(pid, index) { const p = getPlaylist(pid); if (!p) return; p.tracks.splice(index, 1); touch(p); }
export function insertInPlaylist(pid, index, id) { const p = getPlaylist(pid); if (!p) return; p.tracks.splice(Math.min(Math.max(0, index), p.tracks.length), 0, id); touch(p); }
export function moveInPlaylist(pid, from, to) {
  const p = getPlaylist(pid); if (!p) return;
  const [x] = p.tracks.splice(from, 1); p.tracks.splice(to, 0, x); touch(p);
}
export function renamePlaylist(pid, name) { const p = getPlaylist(pid); if (!p) return; p.name = name.trim() || p.name; touch(p); }
export function deletePlaylist(pid) {
  const p = getPlaylist(pid); if (!p) return;
  p.deleted = true; p.tracks = []; touch(p);
}

export function setSetting(k, v) { state.settings[k] = v; changed({ userChange: true }); }

// ── "Something you haven't played": new picks every 'day' or 'week' (synced) ──
export const pickEvery = () => (state.pickEvery?.v === 'day' ? 'day' : 'week');
export function setPickEvery(v) { state.pickEvery = { v, t: Date.now() }; changed({ userChange: true }); }
// ── Dig goal: new albums to try each period (the same period as the picks) ──
// ── The latest shuffle round (see rounds.js) ──
export const savedShuffle = (d = selectedDeck()) => {
  ensureDecks();
  const id = normalizeDeckId(d);
  const ds = state.decks?.[id]?.shuffle;
  if (ds?.ids?.length) return ds;
  if (id === 'a' && state.shuffle?.ids?.length) return state.shuffle;
  return null;
};
export function saveShuffle(ids, label, d = selectedDeck()) {
  ensureDecks();
  const id = normalizeDeckId(d);
  const next = { ids: ids.slice(), label: label || '', t: Date.now() };
  state.decks[id].shuffle = next;
  if (id === 'a') state.shuffle = next;
  changed();
}
export const digGoal = () => state.digGoal?.v ?? 3;
export function setDigGoal(v) { state.digGoal = { v, t: Date.now() }; changed({ userChange: true }); }

// ── M3U imports ──
export function importRecord(keyOrFileId, legacyFileId = null) {
  const imps = state.imports || {};
  if (keyOrFileId && imps[keyOrFileId]) return imps[keyOrFileId];
  if (legacyFileId && imps[legacyFileId]) return imps[legacyFileId];
  if (keyOrFileId) {
    for (const r of Object.values(imps)) {
      if (r && r.key === keyOrFileId) return r;
    }
  }
  return null;
}
export function setImportRecord(key, rec, { preserveT = false } = {}) {
  state.imports ||= {};
  const t = (preserveT && typeof rec?.t === 'number') ? rec.t : Date.now();
  state.imports[key] = { ...rec, key: rec?.key || key, t };
  changed();
}
const CANONICAL_M3U_RE = /^m3u-[a-z0-9-]+-[0-9a-f]{8}$/;
export function duplicateM3uGroups() {
  const byName = new Map();
  for (const p of state.playlists || []) {
    if (!p || p.deleted || !p.id) continue;
    const name = String(p.name || '').trim();
    if (/\s+\(updated\)$/i.test(name)) continue;
    const key = norm(name);
    if (!key) continue;
    let arr = byName.get(key);
    if (!arr) byName.set(key, (arr = []));
    arr.push(p);
  }
  const groups = [];
  for (const [normName, list] of byName) {
    if (list.length < 2) continue;
    if (!list.some((p) => String(p.id).startsWith('m3u-'))) continue;
    const firstTracks = list[0].tracks || [];
    const identical = list.every((p) => {
      const tr = p.tracks || [];
      return tr.length === firstTracks.length && tr.every((tid, idx) => tid === firstTracks[idx]);
    });
    const sorted = [...list].sort((a, b) => {
      const ac = CANONICAL_M3U_RE.test(a.id) ? 1 : 0;
      const bc = CANONICAL_M3U_RE.test(b.id) ? 1 : 0;
      if (ac !== bc) return bc - ac;
      return (b.updated || 0) - (a.updated || 0);
    });
    groups.push({ normName, name: sorted[0].name, identical, playlists: sorted });
  }
  return groups;
}
export function mergeDuplicatePlaylists(groupPlaylists, keepId, { combine = false } = {}) {
  const survivor = (state.playlists || []).find((p) => p.id === keepId && !p.deleted);
  if (!survivor) return null;
  const snapPlaylists = JSON.parse(JSON.stringify(state.playlists || []));
  const snapImports = JSON.parse(JSON.stringify(state.imports || {}));
  const now = Date.now();
  const dropIds = new Set();
  if (combine) {
    const merged = [...(survivor.tracks || [])];
    const seen = new Set(merged);
    for (const gp of groupPlaylists) {
      if (!gp || gp.id === keepId) continue;
      for (const tid of gp.tracks || []) {
        if (!seen.has(tid)) {
          seen.add(tid);
          merged.push(tid);
        }
      }
    }
    survivor.tracks = merged;
  }
  survivor.updated = now;
  for (const gp of groupPlaylists) {
    if (!gp || gp.id === keepId) continue;
    dropIds.add(gp.id);
    const target = (state.playlists || []).find((p) => p.id === gp.id);
    if (target) {
      target.tracks = [];
      target.deleted = true;
      target.updated = now;
    }
  }
  state.imports ||= {};
  for (const [k, rec] of Object.entries(state.imports)) {
    if (rec && dropIds.has(rec.pl)) {
      state.imports[k] = { ...rec, pl: survivor.id, t: now };
    }
  }
  changed({ userChange: true });
  return {
    survivorId: survivor.id,
    droppedCount: dropIds.size,
    restore() {
      state.playlists = snapPlaylists;
      state.imports = snapImports;
      changed({ userChange: true });
    },
  };
}
// Creates or replaces a playlist with a fixed id (so two devices importing the same file agree).
export function putPlaylist(id, name, tracks) {
  const now = Date.now();
  const i = state.playlists.findIndex((p) => p.id === id);
  const p = { id, name, tracks: [...tracks], created: i >= 0 ? state.playlists[i].created || now : now, updated: now };
  if (i >= 0) state.playlists[i] = p; else state.playlists.push(p);
  changed({ userChange: true });
  return p;
}
export const anyPlaylist = (id) => state.playlists.find((p) => p.id === id); // includes deleted ones

// ── Artist consolidation (merges), second-artist album links (extra), and dismissed suggestions ──
// Exact key (case-folded + NFC, preserving accents, punctuation, leading "The", and "&" vs "and")
// so spelling/accent/The variants like "Beyonce" vs "Beyoncé" stay distinct until merged.
export const exactArtistKey = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

export function canonicalArtist(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const merges = state.artistLinks?.merges;
  if (!merges) return raw;
  let curName = raw;
  let curNorm = norm(curName);
  let curExact = exactArtistKey(curName);
  const visited = new Set([curExact, curNorm]);
  let hop = 0;
  while (hop++ < 16) {
    const entry = merges[curNorm] || merges[curExact];
    if (!entry || entry.deleted || !entry.to) break;
    const nextName = String(entry.to).trim();
    const nextNorm = norm(nextName);
    const nextExact = exactArtistKey(nextName);
    if (!nextNorm) break;
    // Same-norm preferred spelling override (e.g. "Beyonce" -> "Beyoncé"): apply once and stop.
    if (nextNorm === curNorm) {
      curName = nextName;
      break;
    }
    if (visited.has(nextNorm) || visited.has(nextExact)) break;
    visited.add(nextNorm);
    visited.add(nextExact);
    curName = nextName;
    curNorm = nextNorm;
    curExact = nextExact;
  }
  return curName;
}

export function setArtistMerge(fromName, toName) {
  const fromRaw = String(fromName || '').trim();
  const toRaw = String(toName || '').trim();
  const toCanonical = norm(fromRaw) === norm(toRaw) ? toRaw : canonicalArtist(toRaw);
  const fromKey = norm(fromRaw);
  const toKey = norm(toCanonical);
  if (!fromKey || !toKey) return false;
  if (fromKey === toKey && fromRaw === toCanonical) return false;
  const al = ensureArtistLinks(state);
  const now = Date.now();
  const prev = al.merges[fromKey] ? { ...al.merges[fromKey] } : null;
  al.merges[fromKey] = { to: toCanonical, from: fromRaw, t: now };
  // Also re-point any existing aliases that pointed to fromKey so chains stay flat and cycle-free.
  const repointed = [];
  if (fromKey !== toKey) {
    for (const [k, m] of Object.entries(al.merges)) {
      if (k === fromKey || !m || m.deleted) continue;
      if (norm(m.to) === fromKey) {
        repointed.push([k, { ...m }]);
        if (k === toKey) {
          al.merges[k] = { ...m, deleted: true, t: now };
        } else {
          al.merges[k] = { ...m, to: toCanonical, t: now };
        }
      }
    }
  }
  changed({ userChange: true });
  return { fromKey, prev, repointed };
}

export function removeArtistMerge(fromKeyOrName) {
  const fromKey = norm(fromKeyOrName);
  const al = ensureArtistLinks(state);
  const cur = al.merges[fromKey];
  if (!cur || cur.deleted) return false;
  const prev = { ...cur };
  al.merges[fromKey] = { to: cur.to || '', from: cur.from || '', t: Date.now(), deleted: true };
  changed({ userChange: true });
  return { fromKey, prev };
}

export function restoreArtistMergeSnapshot(snap) {
  if (!snap || !snap.fromKey) return;
  const al = ensureArtistLinks(state);
  const now = Date.now();
  if (snap.prev) {
    al.merges[snap.fromKey] = { ...snap.prev, t: now };
  } else {
    al.merges[snap.fromKey] = { to: '', t: now, deleted: true };
  }
  if (Array.isArray(snap.repointed)) {
    for (const [k, oldVal] of snap.repointed) {
      al.merges[k] = { ...oldVal, t: now };
    }
  }
  changed({ userChange: true });
}

export function activeArtistMerges() {
  const al = ensureArtistLinks(state);
  const out = [];
  for (const [aliasKey, m] of Object.entries(al.merges || {})) {
    if (!m || m.deleted || !m.to) continue;
    const targetName = canonicalArtist(m.to);
    const targetKey = norm(targetName);
    if (!targetKey) continue;
    const fromDisplay = m.from || aliasKey;
    if (targetKey === aliasKey && fromDisplay === targetName) continue;
    out.push({ aliasKey, from: fromDisplay, to: targetName, toKey: targetKey, t: m.t || 0 });
  }
  return out.sort((a, b) => a.from.localeCompare(b.from));
}

export function addAlbumExtraArtist(akey, artistName) {
  const name = canonicalArtist(artistName);
  const k = norm(name);
  if (!akey || !k) return false;
  const al = ensureArtistLinks(state);
  const m = (al.extra[akey] ||= {});
  const prev = m[k] ? { ...m[k] } : null;
  m[k] = { name, t: Date.now() };
  changed({ userChange: true });
  return { akey, artistKey: k, prev };
}

export function removeAlbumExtraArtist(akey, artistKeyOrName) {
  const k = norm(artistKeyOrName);
  if (!akey || !k) return false;
  const al = ensureArtistLinks(state);
  const m = al.extra[akey];
  if (!m || typeof m !== 'object') return false;
  const cTarget = norm(canonicalArtist(artistKeyOrName));
  const now = Date.now();
  const entries = [];
  // Match direct rawKey first; also match any active entry whose canonical artist resolves to the same artist
  // (e.g. if the linked artist was merged into another artist after the link was created).
  for (const [rk, cur] of Object.entries(m)) {
    if (!cur || cur.deleted) continue;
    if (rk === k || norm(canonicalArtist(cur.name || rk)) === cTarget) {
      entries.push([rk, { ...cur }]);
      m[rk] = { name: cur.name || '', t: now, deleted: true };
    }
  }
  if (!entries.length) return false;
  changed({ userChange: true });
  return { akey, artistKey: entries[0][0], prev: entries[0][1], entries };
}

export function restoreAlbumExtraSnapshot(snap) {
  if (!snap || !snap.akey) return;
  const al = ensureArtistLinks(state);
  const m = (al.extra[snap.akey] ||= {});
  const now = Date.now();
  if (Array.isArray(snap.entries) && snap.entries.length) {
    for (const [rk, oldVal] of snap.entries) {
      m[rk] = { ...oldVal, t: now };
    }
  } else if (snap.artistKey) {
    if (snap.prev) {
      m[snap.artistKey] = { ...snap.prev, t: now };
    } else {
      m[snap.artistKey] = { name: '', t: now, deleted: true };
    }
  } else {
    return;
  }
  changed({ userChange: true });
}

export function albumExtraArtists(akey) {
  const al = ensureArtistLinks(state);
  const m = al.extra?.[akey];
  if (!m) return [];
  const seen = new Set();
  const out = [];
  for (const [rawKey, entry] of Object.entries(m)) {
    if (!entry || entry.deleted) continue;
    const cName = canonicalArtist(entry.name || rawKey);
    const cKey = norm(cName);
    if (!cKey || seen.has(cKey)) continue;
    seen.add(cKey);
    out.push({ key: cKey, rawKey, name: cName, t: entry.t || 0 });
  }
  return out;
}

export function activeAlbumLinks() {
  const al = ensureArtistLinks(state);
  const out = [];
  for (const [akey, m] of Object.entries(al.extra || {})) {
    if (!m || typeof m !== 'object') continue;
    for (const [rawKey, entry] of Object.entries(m)) {
      if (!entry || entry.deleted) continue;
      const cName = canonicalArtist(entry.name || rawKey);
      const cKey = norm(cName);
      if (!cKey) continue;
      out.push({ akey, rawKey, artistKey: cKey, artistName: cName, t: entry.t || 0 });
    }
  }
  return out;
}

export function isSuggestionDismissed(id) {
  const d = state.artistLinks?.dismissed?.[id];
  return !!(d && !d.deleted);
}

export function dismissSuggestion(id) {
  if (!id) return false;
  const al = ensureArtistLinks(state);
  const prev = al.dismissed[id] ? { ...al.dismissed[id] } : null;
  al.dismissed[id] = { t: Date.now() };
  changed({ userChange: true });
  return { id, prev };
}

export function undismissSuggestion(id) {
  if (!id) return false;
  const al = ensureArtistLinks(state);
  al.dismissed[id] = { t: Date.now(), deleted: true };
  changed({ userChange: true });
  return true;
}

// ── Dismissed "New from your artists" releases (synced across devices, LWW by t with tombstones) ──
export function releaseDismissKey(artistName, rgid) {
  const aKey = norm(canonicalArtist(artistName));
  const id = String(rgid || '').trim().toLowerCase();
  if (!aKey || !id) return '';
  return `${aKey}|${id}`;
}

export function isReleaseDismissed(artistName, rgid) {
  const id = String(rgid || '').trim().toLowerCase();
  if (!id) return false;
  const map = state.dismissedReleases;
  if (!map || typeof map !== 'object') return false;
  for (const [k, entry] of Object.entries(map)) {
    if (!entry || entry.deleted) continue;
    const entryRgid = String(entry.rgid || k.split('|')[1] || '').trim().toLowerCase();
    if (entryRgid === id) return true;
  }
  return false;
}

export function dismissRelease(artistName, rgid, title = '') {
  const cName = canonicalArtist(artistName);
  const aKey = norm(cName);
  const id = String(rgid || '').trim().toLowerCase();
  if (!aKey || !id) return false;
  const k = `${aKey}|${id}`;
  const map = ensureDismissedReleases(state);
  const prev = map[k] ? { ...map[k] } : null;
  map[k] = {
    t: Date.now(),
    artist: cName,
    rgid: id,
    ...(title ? { title: String(title).trim() } : {}),
  };
  changed({ userChange: true });
  return { key: k, prev };
}

export function undismissRelease(artistName, rgid) {
  const cName = canonicalArtist(artistName);
  const aKey = norm(cName);
  const id = String(rgid || '').trim().toLowerCase();
  if (!id) return false;
  const map = ensureDismissedReleases(state);
  const now = Date.now();
  let matched = false;
  for (const [otherKey, entry] of Object.entries(map)) {
    if (!entry) continue;
    const entryRgid = String(entry.rgid || otherKey.split('|')[1] || '').trim().toLowerCase();
    if (entryRgid === id) {
      map[otherKey] = { ...entry, rgid: id, t: now, deleted: true };
      matched = true;
    }
  }
  if (!matched && aKey) {
    const k = `${aKey}|${id}`;
    map[k] = {
      artist: cName,
      rgid: id,
      t: now,
      deleted: true,
    };
  }
  changed({ userChange: true });
  return true;
}

// ── Synced Trash list (hides albums from Crate without modifying Drive or local files) ──
// Total synced plays across all tracks of an album (counting repeats of the same song).
export function albumPlayCount(a) {
  if (!a || !Array.isArray(a.tracks)) return 0;
  let sum = 0;
  for (const t of a.tracks) {
    if (t?.id) sum += playCount(t.id);
  }
  return sum;
}

export function isAlbumTrashable(a) {
  return albumPlayCount(a) >= TRASH_MIN_PLAYS;
}

export function activeTrashedAlbums() {
  const map = ensureTrashedAlbums(state);
  const out = [];
  for (const [k, entry] of Object.entries(map)) {
    if (!entry || entry.deleted) continue;
    const key = entry.key || k;
    out.push({
      ...entry,
      key,
      artist: entry.artist || '',
      title: entry.title || '',
      t: Number(entry.t || entry.trashedAt) || 0,
      trashedAt: Number(entry.trashedAt || entry.t) || 0,
      trackCount: Number(entry.trackCount) || (Array.isArray(entry.trackIds) ? entry.trackIds.length : 0),
      plays: Number(entry.plays ?? entry.playsAtTrash) || 0,
      playsAtTrash: Number(entry.playsAtTrash ?? entry.plays) || 0,
      trackIds: Array.isArray(entry.trackIds) ? entry.trackIds : [],
      folderId: entry.folderId || '',
      art: entry.art || '',
    });
  }
  return out.sort(
    (a, b) => (b.t - a.t) || collator.compare(a.artist, b.artist) || collator.compare(a.title, b.title)
  );
}

export function isTrackTrashed(trackId) {
  if (!trackId) return false;
  const map = state.trashedAlbums;
  if (!map || typeof map !== 'object') return false;
  for (const entry of Object.values(map)) {
    if (!entry || entry.deleted) continue;
    if (Array.isArray(entry.trackIds) && entry.trackIds.includes(trackId)) return true;
  }
  return false;
}

export function matchTrashEntryForAlbum(albumKey, trackIds = []) {
  const map = state.trashedAlbums;
  if (!map || typeof map !== 'object') return null;
  // 1. Prefer matching by track file IDs so renaming or moving a folder in Drive doesn't bring the album back.
  if (Array.isArray(trackIds) && trackIds.length) {
    const idSet = new Set(trackIds);
    for (const [k, entry] of Object.entries(map)) {
      if (!entry || entry.deleted) continue;
      if (Array.isArray(entry.trackIds) && entry.trackIds.some((id) => idSet.has(id))) {
        return { ...entry, key: entry.key || k };
      }
    }
  }
  // 2. Fall back to matching by album key.
  if (albumKey) {
    const direct = map[albumKey];
    if (direct && !direct.deleted) return { ...direct, key: direct.key || albumKey };
    for (const [k, entry] of Object.entries(map)) {
      if (!entry || entry.deleted) continue;
      if (entry.key === albumKey) return { ...entry, key: entry.key || k };
    }
  }
  return null;
}

export function isAlbumTrashed(albumKey, trackIds = []) {
  return !!matchTrashEntryForAlbum(albumKey, trackIds);
}

export function trashAlbum(a) {
  if (!a || !a.key) return null;
  const map = ensureTrashedAlbums(state);
  const now = Date.now();
  const trackIds = Array.isArray(a.tracks) ? a.tracks.map((t) => t.id).filter(Boolean) : [];
  const plays = albumPlayCount(a);
  const prev = map[a.key] ? { ...map[a.key] } : null;
  const entry = {
    key: a.key,
    artist: a.artist || 'Unknown artist',
    rawArtist: a.rawArtist || a.artist || '',
    title: a.title || 'Unknown album',
    t: now,
    trashedAt: now,
    trackCount: trackIds.length,
    plays,
    playsAtTrash: plays,
    trackIds,
    folderId: a.folder || '',
    art: a.art || '',
  };
  map[a.key] = entry;
  changed({ userChange: true });
  emit('album-trashed', { key: a.key, entry, trackIds });
  return { key: a.key, prev, entry };
}

export function restoreTrashedAlbum(key) {
  if (!key) return false;
  const map = ensureTrashedAlbums(state);
  const now = Date.now();
  let restored = false;
  const cur = map[key];
  if (cur && !cur.deleted) {
    map[key] = {
      ...cur,
      key,
      t: now,
      deleted: true,
    };
    restored = true;
  }
  for (const [k, entry] of Object.entries(map)) {
    if (k === key || !entry || entry.deleted) continue;
    if (entry.key === key) {
      map[k] = { ...entry, t: now, deleted: true };
      restored = true;
    }
  }
  if (!restored) return false;
  changed({ userChange: true });
  emit('album-restored', { key });
  return true;
}

// Auto-removes trash entries whose trackIds are all gone after a complete, verified scan.
// Never call on partial, failed, canceled, offline, or ungranted scans.
export function pruneDeletedTrashEntries(presentTrackIds, { canPruneEntry = null } = {}) {
  if (!(presentTrackIds instanceof Set) || presentTrackIds.size === 0) return 0;
  const map = ensureTrashedAlbums(state);
  const now = Date.now();
  let pruned = 0;
  for (const [k, entry] of Object.entries(map)) {
    if (!entry || entry.deleted) continue;
    const tids = Array.isArray(entry.trackIds) ? entry.trackIds.filter(Boolean) : [];
    if (!tids.length) continue;
    if (typeof canPruneEntry === 'function' && !canPruneEntry(entry)) continue;
    const anyStillPresent = tids.some((id) => presentTrackIds.has(id));
    if (!anyStillPresent) {
      map[k] = {
        ...entry,
        t: now,
        deleted: true,
      };
      pruned++;
    }
  }
  if (pruned > 0) {
    changed();
  }
  return pruned;
}

// Writes imported play events older than the 430-day cutoff directly into quarterly archive files
// (crate-archive-YYYY-Qn.json) in Drive's appDataFolder (merging by union on event.id via mergeEventsList),
// bypassing state.playEvents and the Cloudflare Worker/D1 path completely.
export async function writeImportedArchivedEvents(archivedByQuarter) {
  if (isLocalMode() || !archivedByQuarter || typeof archivedByQuarter !== 'object') return 0;
  const quarterEntries = Object.entries(archivedByQuarter)
    .filter(([, evs]) => Array.isArray(evs) && evs.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!quarterEntries.length) return 0;
  if (!hasToken()) {
    throw new Error('Reconnect to Google Drive first so plays older than 430 days can be written to your Drive archive.');
  }
  const allFiles = await drive.appDataList();
  const localCache = (await idb.get('kv', 'playArchives').catch(() => null)) || {};
  let writtenEvents = 0;
  for (const [q, evs] of quarterEntries) {
    const fname = archiveFileName(q);
    const copies = allFiles.filter((f) => f.name === fname)
      .sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
    let merged = evs.slice();
    if (Array.isArray(localCache[q])) merged = mergeEventsList(merged, localCache[q]);
    for (const c of copies) {
      const data = await drive.appDataRead(c.id);
      if (Array.isArray(data?.events)) merged = mergeEventsList(merged, data.events);
    }
    const primaryId = copies[0]?.id || null;
    await drive.appDataWrite(primaryId, fname, { v: 1, quarter: q, updated: Date.now(), events: merged });
    for (const dup of copies.slice(1)) await drive.appDataDelete(dup.id).catch(() => {});
    localCache[q] = merged;
    writtenEvents += evs.length;
  }
  await idb.put('kv', localCache, 'playArchives').catch(() => {});
  state.lastArchivedAt = Date.now();
  return writtenEvents;
}

// Commits a remapped history import fragment (from applyImport in historyimport.js) into state.
// - In Drive mode: writes >430-day events directly to crate-archive-YYYY-Qn.json in Drive's appDataFolder,
//   merges recent events and remapped stats/plays/firsts/history/trashedAlbums/tracksMeta into state,
//   and runs normal sync (which uploads active playEvents in 300-event batches to Worker/D1).
// - In Local mode: merges all events and remapped stats/plays/firsts/history/trashedAlbums/tracksMeta
//   into local state and writes to folder state if opt-in folder saving is active.
export async function commitImportedHistory({ stateFragment, archivedByQuarter = null } = {}) {
  if (!stateFragment || typeof stateFragment !== 'object') return { archivedWritten: 0, synced: false };
  let archivedWritten = 0;
  if (!isLocalMode()) {
    const hasOld = archivedByQuarter && Object.values(archivedByQuarter).some((evs) => Array.isArray(evs) && evs.length > 0);
    if (hasOld) {
      if (busy) await busy.catch(() => {});
      archivedWritten = await writeImportedArchivedEvents(archivedByQuarter);
    }
    merge(stateFragment, state, { isLocalImport: true });
    pruneHistory();
    prunePlays(state);
    state.dirty = true;
    await saveLocal();
    emit('state');
    let synced = false;
    if (!isOfflineMode()) {
      try {
        await push();
        synced = !state.dirty;
      } catch {
        synced = false;
      }
    }
    return { archivedWritten, synced };
  }

  merge(stateFragment, state, { isLocalImport: true });
  pruneHistory();
  prunePlays(state);
  state.localUnexportedChanges = (state.localUnexportedChanges || 0) + 1;
  state.localUnexportedPlays = (state.localUnexportedPlays || 0) + 1;
  await saveLocal();
  emit('state');
  if (local.saveInFolderOn()) {
    syncLocalFolderStateNow().catch(() => {});
  }
  return { archivedWritten: 0, synced: true };
}
