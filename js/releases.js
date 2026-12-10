// "New from your artists" — finds each artist's single most recent studio album on MusicBrainz
// with a full YYYY-MM-DD release date from the last 6 months through 7 days ahead
// (NEW_WINDOW_MONTHS = 6, UPCOMING_DAYS = 7) that isn't already in your library and hasn't been dismissed.
//
// - In Drive mode: syncs your canonical artist watch list (up to 500 artists with 12-month plays)
//   to the Cloudflare Worker (PUT /crate-api/auth/watch) when changed or at most once a day, and
//   fetches background results (GET /crate-api/auth/releases) when Crate opens, on visibilitychange
//   (at most hourly), and when pressing "Check for new releases" on #/new-releases. Never opens a
//   sign-in popup or refreshes tokens on its own; falls back quietly to cached device results.
// - In Local mode: checks your top ~25 artists on demand via /crate-api/mb/* using the same
//   single-album-per-artist, full-date, and 6m-back / 7d-ahead window rules.
// - Dismissals are synced across devices in state.js (dismissedReleases, LWW by t with tombstones).

import { lib, canonicalArtist } from './library.js';
import * as S from './state.js';
import { workerFetch, canUseWorker } from './worker.js';
import { artistHeat, monthsSince } from './heat.js';
import { norm, releaseTitleKey, collator, ls, emit, isOfflineMode, isLocalMode } from './util.js';
export { releaseTitleKey };

export const NEW_WINDOW_MONTHS = 6;
export const UPCOMING_DAYS = 7;
export const RECENCY_MONTHS = NEW_WINDOW_MONTHS;
export const MAX_WATCH_ARTISTS = 500;
export const TOP_ARTISTS_MAX = 25;

// Store search URL templates for new releases ("<query>" is replaced with encodeURIComponent("<artist> <title>")).
// Edit a pattern or add/remove a store with a one-line change here.
export const STORE_LINKS = [
  { name: 'Bandcamp', url: 'https://bandcamp.com/search?q=<query>&item_type=a' },
  { name: 'Amazon Music', url: 'https://www.amazon.com/s?k=<query>&i=digital-music' },
  { name: 'Qobuz', url: 'https://www.qobuz.com/us-en/search?q=<query>' },
  { name: '7digital', url: 'https://us.7digital.com/search?q=<query>' },
];

export function buildReleaseStoreLinks(release) {
  const artist = String(release?.artist || '').trim();
  const title = String(release?.title || '').trim();
  const rawQuery = [artist, title].filter(Boolean).join(' ');
  const encodedQuery = encodeURIComponent(rawQuery);
  const items = STORE_LINKS.map((store) => ({
    name: store.name,
    url: store.url.replace('<query>', encodedQuery),
    isStore: true,
  }));
  const rgid = String(release?.id || '').trim().toLowerCase();
  const mbUrl = release?.url || (rgid ? `https://musicbrainz.org/release-group/${encodeURIComponent(rgid)}` : '');
  if (mbUrl) {
    items.push({ name: 'MusicBrainz page', url: mbUrl, isStore: false });
  }
  return items;
}

const MB_API_BASE = '/crate-api/mb';
const MIN_INTERVAL_MS = 1050;              // strictly <= 1 request per second for Local mode
const REQUEST_TIMEOUT_MS = 15000;
const WORKER_TIMEOUT_MS = 10000;           // 10s non-blocking timeout for Worker calls
const WATCH_SYNC_TTL_MS = 24 * 3600 * 1000; // re-send watch list at most once per day if unchanged
const RELEASES_FETCH_TTL_MS = 60 * 60 * 1000; // fetch /releases at most once per hour automatically

const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FULL_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const SKIP_ARTISTS = new Set(['various artists', 'unknown artist']);

// Secondary types to exclude so only true studio/main albums are shown.
const EXCLUDED_SECONDARY = new Set([
  'compilation', 'live', 'remix', 'soundtrack', 'dj-mix', 'mixtape/street',
  'interview', 'spokenword', 'audiobook', 'audio drama', 'demo', 'field recording',
]);

// Session-only memory of release-group IDs whose Cover Art Archive image failed (404, etc.)
const failedReleaseCovers = new Set();

export function hasReleaseCoverFailed(rgid) {
  return failedReleaseCovers.has(String(rgid || '').trim().toLowerCase());
}

export function markReleaseCoverFailed(rgid) {
  const id = String(rgid || '').trim().toLowerCase();
  if (id) failedReleaseCovers.add(id);
}

export function releaseCoverUrl(rgid, size = 'grid') {
  const id = String(rgid || '').trim().toLowerCase();
  if (!id) return '';
  const use500 = size === 'grid' && typeof window !== 'undefined' &&
    (window.innerWidth >= 1000 || (window.innerWidth >= 760 && (window.devicePixelRatio || 1) >= 2));
  return `https://coverartarchive.org/release-group/${id}/${use500 ? 'front-500' : 'front-250'}`;
}

// Live status of an in-progress or recently finished check/refresh.
export const releaseCheck = {
  running: false,
  done: 0,
  total: 0,
  currentArtist: '',
  backoffNote: '',
  error: '',
  canceled: false,
};

let activeController = null;
let lastRequestTime = 0;
let workerSyncInFlight = null;

// ── Date & Lucene helpers (using device local date) ──
export function todayISO(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function dateWindowStartISO(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth() - NEW_WINDOW_MONTHS, now.getDate());
  return todayISO(d);
}

export function dateWindowEndISO(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + UPCOMING_DAYS);
  return todayISO(d);
}

// Requires a full YYYY-MM-DD date no earlier than NEW_WINDOW_MONTHS (6m) before today
// and no later than UPCOMING_DAYS (7d) after today. Partial dates (year or year-month) are excluded.
export function isQualifyingReleaseDate(dateStr, cutoffISO = dateWindowStartISO(), maxDateISO = dateWindowEndISO()) {
  const s = String(dateStr || '').trim();
  if (!FULL_DATE_RE.test(s)) return false;
  return s >= cutoffISO && s <= maxDateISO;
}

// Formats a full YYYY-MM-DD date as "Released Sep 25, 2026" (for today or earlier)
// or "Out Nov 14" (for an upcoming date within the next 7 days).
export function formatReleaseStatusDate(dateStr) {
  const s = String(dateStr || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return s;
  const y = +m[1], mo = +m[2] - 1, day = +m[3];
  const d = new Date(y, mo, day);
  const now = new Date();
  const today = todayISO(now);
  if (s > today) {
    const sameYear = y === now.getFullYear();
    const formatted = d.toLocaleDateString(undefined, sameYear
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' });
    return `Out ${formatted}`;
  }
  const formatted = d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return `Released ${formatted}`;
}

function escapeLucenePhrase(str) {
  return String(str || '').replace(/(["\\])/g, '\\$1').trim();
}

// ── Device-only storage helpers (preserved in KEEP in account.js) ──
export function getSavedMbids() {
  const raw = ls.get('mbArtistIds', {});
  return raw && typeof raw === 'object' ? raw : {};
}

function saveMbid(artistKey, mbid, mbName) {
  if (!artistKey || !MBID_RE.test(mbid)) return;
  const map = getSavedMbids();
  map[artistKey] = { id: mbid.toLowerCase(), name: mbName || '', t: Date.now() };
  ls.set('mbArtistIds', map);
}

function getWatchSyncMeta() {
  const raw = ls.get('watchListSync', null);
  if (!raw || typeof raw !== 'object') {
    return { fp: '', lastSentAt: 0, lastFetchedAt: 0 };
  }
  return {
    fp: String(raw.fp || ''),
    lastSentAt: Number(raw.lastSentAt) || 0,
    lastFetchedAt: Number(raw.lastFetchedAt) || 0,
  };
}

function setWatchSyncMeta(patch) {
  const cur = getWatchSyncMeta();
  ls.set('watchListSync', { ...cur, ...patch });
}

export function getSavedNewReleases() {
  const saved = ls.get('newReleases', null);
  if (!saved || typeof saved !== 'object') {
    return {
      v: 2,
      source: isLocalMode() ? 'local' : 'worker',
      lastChecked: 0,
      lastRunAt: 0,
      checkedArtists: 0,
      totalArtists: 0,
      matchedArtists: 0,
      byArtist: {},
    };
  }

  // Upgrade v80 cached format if present
  const byArtist = {};
  if (saved.byArtist && typeof saved.byArtist === 'object') {
    for (const [k, rel] of Object.entries(saved.byArtist)) {
      if (rel && rel.id && rel.title && rel.date) {
        byArtist[k] = {
          id: String(rel.id).toLowerCase(),
          title: String(rel.title).trim(),
          date: String(rel.date).trim(),
          artist: rel.artist || '',
          artistKey: k,
          artistMbid: rel.artistMbid || null,
          checkedAt: Number(rel.checkedAt) || 0,
          url: rel.url || `https://musicbrainz.org/release-group/${String(rel.id).toLowerCase()}`,
        };
      }
    }
  } else if (Array.isArray(saved.items)) {
    const cutoff = dateWindowStartISO();
    const maxDate = dateWindowEndISO();
    for (const item of saved.items) {
      if (!item?.id || !item?.title || !item?.date) continue;
      if (!isQualifyingReleaseDate(item.date, cutoff, maxDate)) continue;
      const cName = canonicalArtist(item.artist || '');
      const k = norm(cName) || item.artistKey;
      if (!k) continue;
      const prev = byArtist[k];
      if (!prev || item.date.localeCompare(prev.date) > 0) {
        byArtist[k] = {
          id: String(item.id).toLowerCase(),
          title: String(item.title).trim(),
          date: String(item.date).trim(),
          artist: cName || item.artist || '',
          artistKey: k,
          artistMbid: item.artistMbid || null,
          checkedAt: Number(saved.lastChecked) || 0,
          url: item.url || `https://musicbrainz.org/release-group/${String(item.id).toLowerCase()}`,
        };
      }
    }
  }

  return {
    v: 2,
    source: saved.source || (isLocalMode() ? 'local' : 'worker'),
    lastChecked: Number(saved.lastChecked) || 0,
    lastRunAt: Number(saved.lastRunAt) || 0,
    checkedArtists: Number(saved.checkedArtists) || 0,
    totalArtists: Number(saved.totalArtists) || Number(saved.checkedArtists) || 0,
    matchedArtists: Number(saved.matchedArtists) || 0,
    byArtist,
  };
}

function saveNewReleases(data) {
  ls.set('newReleases', {
    v: 2,
    source: data.source || (isLocalMode() ? 'local' : 'worker'),
    lastChecked: data.lastChecked || Date.now(),
    lastRunAt: Number(data.lastRunAt) || 0,
    checkedArtists: Number(data.checkedArtists) || 0,
    totalArtists: Number(data.totalArtists) || 0,
    matchedArtists: Number(data.matchedArtists) || 0,
    byArtist: data.byArtist && typeof data.byArtist === 'object' ? data.byArtist : {},
  });
}

// ── Canonical Artist Watch List (all artists in library up to 500, with 12-month plays) ──
export function buildArtistWatchList(limit = MAX_WATCH_ARTISTS) {
  const byKey = new Map();

  const ensureEntry = (name) => {
    const cName = canonicalArtist(name);
    const key = norm(cName);
    if (!key || SKIP_ARTISTS.has(key)) return null;
    let entry = byKey.get(key);
    if (!entry) {
      const ar = lib.artists.get(key);
      entry = {
        key,
        name: ar?.name || cName,
        ar: ar || null,
        plays: 0,
        lastPlayed: 0,
        seenTracks: new Set(),
      };
      byKey.set(key, entry);
    }
    return entry;
  };

  for (const ar of lib.artistList || []) {
    if (!ar?.key || SKIP_ARTISTS.has(ar.key)) continue;
    const entry = ensureEntry(ar.name);
    if (!entry) continue;
    for (const a of ar.albums || []) {
      for (const t of a.tracks || []) {
        if (entry.seenTracks.has(t.id)) continue;
        entry.seenTracks.add(t.id);
        const pYear = S.playCountYear(t.id);
        const st = S.state.stats?.[t.id];
        const last = st?.l || 0;
        const recentFallback = !pYear && last > 0 && monthsSince(last) < 12 ? (st?.c || 1) : 0;
        const count = pYear || recentFallback;
        if (count > 0) {
          entry.plays += count;
          if (last > entry.lastPlayed) entry.lastPlayed = last;
        }
      }
    }
  }

  return [...byKey.values()]
    .sort((a, b) => b.plays - a.plays || b.lastPlayed - a.lastPlayed || collator.compare(a.name, b.name))
    .slice(0, limit)
    .map(({ key, name, ar, plays, lastPlayed }) => ({ key, name, ar, plays, lastPlayed }));
}

// Top ~25 artists by plays in the last 12 months (used for Local mode manual checks).
export function topArtistsLastYear(limit = TOP_ARTISTS_MAX) {
  return buildArtistWatchList(MAX_WATCH_ARTISTS)
    .filter((x) => x.plays > 0 && (!x.ar || !artistHeat(x.ar).frozen))
    .slice(0, limit);
}

// Fingerprint of the canonical artist watch list (names + 12m plays)
function watchListFingerprint(list) {
  return JSON.stringify(list.map((x) => `${x.key}:${x.name}:${x.plays}`));
}

// ── Library album matching for an artist (including linked albums, merged aliases & trashed albums) ──
/**
 * Normalizes an album title for fuzzy library-ownership comparison.
 * Compares release titles against library album titles ignoring bracketed edition tags,
 * punctuation differences, and "&" vs "and".
 *
 * Rules:
 * - Start from norm() (lowercase, accents removed, leading "The" dropped, spaces collapsed).
 * - Remove bracketed and parenthetical tags: anything inside ( ) or [ ], including brackets,
 *   e.g. "(Deluxe Edition)", "[Remastered]", "(Expanded)", "(2021 Remaster)", "(Explicit)".
 * - Treat "&" and "and" as the same, remove punctuation (periods, commas, apostrophes,
 *   colons, hyphens, quotes) and collapse spaces again.
 * - Safety rules: if removing tags leaves an empty title (whole title in brackets), keep
 *   the original normalized title text. Do not strip text that is outside brackets (do not drop
 *   words like "Deluxe" or "Remastered" when outside brackets), and do not drop trailing subtitles.
 *
 * Examples:
 * - "Gentlewoman (Deluxe Edition)" -> "gentlewoman"
 * - "Gentlewoman [Remastered]"    -> "gentlewoman"
 * - "Gentlewoman (Expanded)"       -> "gentlewoman"
 * - "Gentlewoman (2021 Remaster)"  -> "gentlewoman"
 * - "Gentlewoman [Explicit]"       -> "gentlewoman"
 * - "Vol. 2"                       -> "vol 2"
 * - "Vol 2"                        -> "vol 2"
 * - "Love & Hate"                  -> "love and hate"
 * - "Love and Hate"                -> "love and hate"
 * - "(Self-Titled)"                -> "self titled"
 * - "[Untitled]"                   -> "untitled"
 * - "The Blueprint 3"              -> "blueprint 3"
 * - "Gentlewoman: Deluxe Edition"  -> "gentlewoman deluxe edition"
 */
// releaseTitleKey is shared from ./util.js and re-exported above.

export function existingAlbumTitlesForArtist(artistKeyOrName) {
  const cName = canonicalArtist(artistKeyOrName);
  const key = norm(cName);
  const titles = new Set();
  if (!key) return titles;

  const addTitle = (title) => {
    const k = releaseTitleKey(title);
    if (k) titles.add(k);
  };

  const ar = lib.artists.get(key);
  if (ar) {
    for (const a of ar.albums || []) addTitle(a.title);
    for (const a of ar.appears || []) addTitle(a.title);
  }

  for (const a of lib.albumList || []) {
    if (norm(canonicalArtist(a.artist)) === key || norm(a.rawArtist) === key) {
      addTitle(a.title);
      continue;
    }
    if (ar?.linked?.has(a.key)) {
      addTitle(a.title);
      continue;
    }
    const extra = S.albumExtraArtists(a.key);
    if (extra.some((x) => x.key === key)) {
      addTitle(a.title);
    }
  }

  // Trashed albums still count as owned so trashing an album never makes it reappear as a new release.
  for (const tr of S.activeTrashedAlbums()) {
    if (norm(canonicalArtist(tr.artist)) === key || norm(tr.rawArtist || tr.artist) === key) {
      addTitle(tr.title);
      continue;
    }
    if (tr.key && S.albumExtraArtists(tr.key).some((x) => x.key === key)) {
      addTitle(tr.title);
    }
  }
  if (lib.trashedAlbums) {
    for (const a of lib.trashedAlbums.values()) {
      if (norm(canonicalArtist(a.artist)) === key || norm(a.rawArtist || a.artist) === key) {
        addTitle(a.title);
        continue;
      }
      if (a.key && S.albumExtraArtists(a.key).some((x) => x.key === key)) {
        addTitle(a.title);
      }
    }
  }

  return titles;
}

export function isReleaseInLibrary(release) {
  if (!release?.title) return false;
  const titles = existingAlbumTitlesForArtist(release.artist || release.artistKey);
  const k = releaseTitleKey(release.title);
  return k ? titles.has(k) : false;
}

// ── Single new release lookup per artist & roll-up across all artists ──
// Returns the single qualifying new release for `artistNameOrObj` (or null if none, already in library, or dismissed).
export function artistNewRelease(artistNameOrObj) {
  const rawName = typeof artistNameOrObj === 'string' ? artistNameOrObj : artistNameOrObj?.name;
  const cName = canonicalArtist(rawName);
  const key = norm(cName);
  if (!key || SKIP_ARTISTS.has(key)) return null;

  const saved = getSavedNewReleases();
  const byArtist = saved.byArtist || {};
  const cutoff = dateWindowStartISO();
  const maxDate = dateWindowEndISO();

  // Collect candidate(s) matching this canonical artist (handling merges that happened after a check)
  let best = null;
  const consider = (rel) => {
    if (!rel?.id || !rel?.title || !rel?.date) return;
    if (!isQualifyingReleaseDate(rel.date, cutoff, maxDate)) return;
    if (!best || rel.date.localeCompare(best.date) > 0) {
      best = rel;
    }
  };

  if (byArtist[key]) consider(byArtist[key]);
  for (const [k, rel] of Object.entries(byArtist)) {
    if (k === key || !rel) continue;
    if (norm(canonicalArtist(rel.artist || k)) === key) {
      consider(rel);
    }
  }

  if (!best) return null;

  const ar = lib.artists.get(key);
  const displayArtist = ar?.name || cName || best.artist;
  const candidate = {
    id: String(best.id).toLowerCase(),
    title: String(best.title).trim(),
    date: String(best.date).trim(),
    artist: displayArtist,
    artistKey: key,
    artistMbid: best.artistMbid || null,
    url: best.url || `https://musicbrainz.org/release-group/${String(best.id).toLowerCase()}`,
  };

  // Only counts as "new" if not already in the library and not dismissed
  if (isReleaseInLibrary(candidate)) return null;
  if (S.isReleaseDismissed(displayArtist, candidate.id)) return null;

  return candidate;
}

// Returns all visible new releases (at most 1 per canonical artist, merged to one item per album), sorted newest first.
export function allVisibleNewReleases() {
  const saved = getSavedNewReleases();
  const byArtist = saved.byArtist || {};
  const seenKeys = new Set();
  const byId = new Map();

  for (const [k, rel] of Object.entries(byArtist)) {
    const cName = canonicalArtist(rel?.artist || k);
    const key = norm(cName);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const visible = artistNewRelease(cName);
    if (!visible) continue;
    const existing = byId.get(visible.id);
    if (!existing) {
      byId.set(visible.id, {
        ...visible,
        artists: [visible.artist],
        artistKeys: [visible.artistKey],
      });
    } else if (!existing.artistKeys.includes(visible.artistKey)) {
      existing.artists.push(visible.artist);
      existing.artistKeys.push(visible.artistKey);
    }
  }

  const out = [];
  for (const item of byId.values()) {
    const pairs = item.artists.map((name, idx) => ({
      name,
      key: item.artistKeys[idx],
    }));
    pairs.sort((a, b) => collator.compare(a.name, b.name));
    item.artists = pairs.map((p) => p.name);
    item.artistKeys = pairs.map((p) => p.key);
    item.artist = item.artists.join(' & ');
    item.artistKey = item.artistKeys[0] || item.artistKey;
    out.push(item);
  }

  return out.sort(
    (a, b) => b.date.localeCompare(a.date) || collator.compare(a.artist, b.artist) || collator.compare(a.title, b.title)
  );
}

// ── Drive Mode: Background Cloudflare Worker Sync (/crate-api/auth/watch & /releases) ──
function applyWorkerPayloadToStorage(data) {
  if (!data || typeof data !== 'object') return;
  const summary = data.summary || {};
  const artistsArr = Array.isArray(data.artists) ? data.artists : [];
  const cutoff = dateWindowStartISO();
  const maxDate = dateWindowEndISO();
  const byArtist = {};

  for (const item of artistsArr) {
    const cName = canonicalArtist(item?.artist || item?.key || '');
    const key = norm(cName) || item?.key;
    if (!key) continue;
    const rel = item?.release;
    if (!rel?.id || !rel?.title || !rel?.date) continue;
    if (!isQualifyingReleaseDate(rel.date, cutoff, maxDate)) continue;

    const prev = byArtist[key];
    if (!prev || String(rel.date).localeCompare(prev.date) > 0) {
      const rgid = String(rel.id).toLowerCase();
      byArtist[key] = {
        id: rgid,
        title: String(rel.title).trim(),
        date: String(rel.date).trim(),
        artist: cName || item.artist || '',
        artistKey: key,
        artistMbid: rel.artistMbid || item.artistMbid || null,
        checkedAt: Number(item.checkedAt) || 0,
        url: `https://musicbrainz.org/release-group/${rgid}`,
      };
    }
  }

  saveNewReleases({
    source: 'worker',
    lastChecked: Date.now(),
    lastRunAt: Number(summary.lastRunAt) || 0,
    checkedArtists: Number(summary.checked) || 0,
    totalArtists: Number(summary.total) || artistsArr.length,
    matchedArtists: Number(summary.checked) || 0,
    byArtist,
  });
}

// Sends watch list when changed or at most once a day, and fetches /releases on startup,
// visibilitychange (at most hourly), or manual refresh via workerFetch (using the 90-day Worker session).
// Works even when the 1-hour Google token has expired. Never opens a sign-in popup.
export async function syncWorkerReleases({ force = false, manual = false } = {}) {
  if (isLocalMode()) return false;
  if (isOfflineMode() || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    if (manual) {
      releaseCheck.error = isOfflineMode()
        ? 'Turn off Offline mode or reconnect to the internet to refresh from the Worker.'
        : 'You are offline. Connect to the internet to refresh from the Worker.';
      emit('new-releases', releaseCheck);
    }
    return false;
  }

  // Quiet state when session is missing/expired and no Google token is available
  if (!canUseWorker()) {
    releaseCheck.error = '';
    emit('new-releases', releaseCheck);
    return false;
  }

  if (workerSyncInFlight) return workerSyncInFlight;

  workerSyncInFlight = (async () => {
    if (manual) {
      releaseCheck.running = true;
      releaseCheck.error = '';
      releaseCheck.canceled = false;
      emit('new-releases', releaseCheck);
    }

    try {
      const now = Date.now();
      const meta = getWatchSyncMeta();
      let receivedFromWatchPut = false;

      // 1. Send watch list if library is loaded and fingerprint changed or >= 24h since last sent
      if (lib.tracks.size > 0 && (lib.artistList?.length || 0) > 0) {
        const watchItems = buildArtistWatchList(MAX_WATCH_ARTISTS);
        const fp = watchListFingerprint(watchItems);
        const needWatchPut = force || fp !== meta.fp || (now - meta.lastSentAt >= WATCH_SYNC_TTL_MS);

        if (needWatchPut && watchItems.length > 0) {
          const putPayload = {
            fp,
            artists: watchItems.map(({ name, plays }) => ({ name, plays })),
          };
          const putRes = await workerFetch('/watch', {
            method: 'PUT',
            body: putPayload,
            timeoutMs: WORKER_TIMEOUT_MS,
          });

          if (putRes.status === 401) {
            releaseCheck.error = '';
            return false;
          }
          if (putRes.status === 404) {
            if (manual) {
              releaseCheck.error = 'Worker endpoint /crate-api/auth/watch returned 404. Deploy the v84 worker.js code in Cloudflare.';
            }
            return false;
          }
          if (putRes.ok) {
            const putData = await putRes.json().catch(() => null);
            if (putData?.ok) {
              applyWorkerPayloadToStorage(putData);
              setWatchSyncMeta({ fp, lastSentAt: Date.now(), lastFetchedAt: Date.now() });
              receivedFromWatchPut = true;
            }
          } else if (manual) {
            const errBody = await putRes.json().catch(() => ({}));
            releaseCheck.error = errBody.error || `Worker watch sync returned HTTP ${putRes.status}.`;
            return false;
          }
        }
      }

      // 2. Fetch GET /crate-api/auth/releases if forced, manual, or >= 1h since last fetch
      const updatedMeta = getWatchSyncMeta();
      const needReleasesGet = !receivedFromWatchPut && (
        force ||
        manual ||
        !updatedMeta.lastFetchedAt ||
        (Date.now() - updatedMeta.lastFetchedAt >= RELEASES_FETCH_TTL_MS)
      );

      if (needReleasesGet) {
        const getRes = await workerFetch('/releases', {
          method: 'GET',
          timeoutMs: WORKER_TIMEOUT_MS,
        });

        if (getRes.status === 401) {
          releaseCheck.error = '';
          return false;
        }
        if (getRes.status === 404) {
          if (manual) {
            releaseCheck.error = 'Worker endpoint /crate-api/auth/releases returned 404. Deploy the v84 worker.js code in Cloudflare.';
          }
          return false;
        }
        if (!getRes.ok) {
          if (manual) {
            const errBody = await getRes.json().catch(() => ({}));
            releaseCheck.error = errBody.error || `Worker releases check returned HTTP ${getRes.status}.`;
          }
          return false;
        }

        const getData = await getRes.json().catch(() => null);
        if (getData?.ok) {
          applyWorkerPayloadToStorage(getData);
          setWatchSyncMeta({ lastFetchedAt: Date.now() });

          // Self-heal: compare Worker's returned fingerprint with Crate's current watch list fingerprint.
          // If they differ, send the watch list again (using the valid Worker session) so an overwritten update repairs itself on next open.
          if (lib.tracks.size > 0 && (lib.artistList?.length || 0) > 0 && canUseWorker()) {
            const currentWatch = buildArtistWatchList(MAX_WATCH_ARTISTS);
            const currentFp = watchListFingerprint(currentWatch);
            const workerFp = typeof getData.fingerprint === 'string' ? getData.fingerprint : '';
            if (currentWatch.length > 0 && workerFp !== currentFp) {
              const healPayload = {
                fp: currentFp,
                artists: currentWatch.map(({ name, plays }) => ({ name, plays })),
              };
              const healRes = await workerFetch('/watch', {
                method: 'PUT',
                body: healPayload,
                timeoutMs: WORKER_TIMEOUT_MS,
              });
              if (healRes.ok) {
                const healData = await healRes.json().catch(() => null);
                if (healData?.ok) {
                  applyWorkerPayloadToStorage(healData);
                  setWatchSyncMeta({ fp: currentFp, lastSentAt: Date.now(), lastFetchedAt: Date.now() });
                }
              }
            }
          }
        }
      }

      releaseCheck.error = '';
      emit('new-releases', releaseCheck);
      return true;
    } catch {
      // Quietly fall back to cached device results
      if (manual) {
        releaseCheck.error = 'Could not reach the Cloudflare Worker right now. Showing last cached results on this device.';
      }
      return false;
    } finally {
      if (manual) {
        releaseCheck.running = false;
      }
      emit('new-releases', releaseCheck);
    }
  })().finally(() => {
    workerSyncInFlight = null;
  });

  return workerSyncInFlight;
}

// ── Local Mode: Paced 1-req/sec MusicBrainz check via /crate-api/mb/* ──
function abortError() {
  const err = new Error('Canceled');
  err.name = 'AbortError';
  return err;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchMbOnce(pathAndQuery, signal) {
  if (signal?.aborted) throw abortError();
  const now = Date.now();
  const waitMs = Math.max(0, lastRequestTime + MIN_INTERVAL_MS - now);
  if (waitMs > 0) {
    await sleepAbortable(waitMs, signal);
  }
  if (signal?.aborted) throw abortError();
  lastRequestTime = Date.now();

  const timeoutCtrl = new AbortController();
  const onOuterAbort = () => timeoutCtrl.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => timeoutCtrl.abort(), REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${MB_API_BASE}${pathAndQuery}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: timeoutCtrl.signal,
    });
  } catch {
    if (signal?.aborted) throw abortError();
    const timeoutErr = new Error('Request to MusicBrainz timed out. Check your connection and try again.');
    timeoutErr.code = 'TIMEOUT';
    throw timeoutErr;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }

  lastRequestTime = Date.now();
  return res;
}

async function fetchMbJson(pathAndQuery, signal) {
  let res = await fetchMbOnce(pathAndQuery, signal);

  if (res.status === 503 || res.status === 429) {
    const retryHeader = Number.parseInt(res.headers.get('Retry-After') || '', 10);
    const waitSecs = Number.isFinite(retryHeader) && retryHeader > 0 ? Math.min(retryHeader, 20) : 6;
    releaseCheck.backoffNote = `MusicBrainz is busy (503) — waiting ${waitSecs}s before retrying…`;
    emit('new-releases', releaseCheck);
    await sleepAbortable(waitSecs * 1000, signal);
    releaseCheck.backoffNote = '';
    emit('new-releases', releaseCheck);
    res = await fetchMbOnce(pathAndQuery, signal);
    if (res.status === 503 || res.status === 429) {
      const busyErr = new Error('MusicBrainz is busy right now (503 Service Unavailable). Please wait a minute and try again.');
      busyErr.code = 'RATE_LIMIT';
      throw busyErr;
    }
  }

  const contentType = res.headers.get('Content-Type') || '';
  if (res.status === 404 || !contentType.includes('json')) {
    const proxyErr = new Error('Couldn’t reach the MusicBrainz Worker at /crate-api/mb/. Make sure the Cloudflare Worker and route (*anwarmorse.com/crate-api/mb/*) are set up.');
    proxyErr.code = 'PROXY_MISSING';
    throw proxyErr;
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    const parseErr = new Error('Received an invalid response from the MusicBrainz proxy.');
    parseErr.code = 'BAD_JSON';
    throw parseErr;
  }

  if (!res.ok) {
    const msg = data?.error || `MusicBrainz request failed (HTTP ${res.status}).`;
    const httpErr = new Error(msg);
    httpErr.code = 'HTTP_' + res.status;
    throw httpErr;
  }

  return data;
}

async function resolveArtistMbid(ar, savedMbids, signal) {
  const cached = savedMbids[ar.key];
  if (cached && MBID_RE.test(cached.id)) {
    return cached.id;
  }

  const phrase = escapeLucenePhrase(ar.name);
  if (!phrase) return null;
  const q = `artist:"${phrase}"`;
  const data = await fetchMbJson(`/artist?query=${encodeURIComponent(q)}&limit=10&fmt=json`, signal);
  const artists = Array.isArray(data?.artists) ? data.artists : [];
  if (!artists.length) return null;

  const targetNorm = norm(ar.name);
  const matches = artists.filter((cand) => {
    const score = Number(cand.score ?? 0);
    if (score < 95) return false;
    if (norm(cand.name) === targetNorm) return true;
    if (norm(cand['sort-name']) === targetNorm) return true;
    if (Array.isArray(cand.aliases) && cand.aliases.some((al) => norm(al.name) === targetNorm)) return true;
    return false;
  });

  if (!matches.length) return null;

  const topScore = Number(matches[0].score ?? 0);
  const topExact = matches.filter((m) => Number(m.score ?? 0) === topScore && norm(m.name) === targetNorm);
  if (topExact.length > 1) {
    return null;
  }

  const chosen = topExact[0] || matches[0];
  if (!chosen?.id || !MBID_RE.test(chosen.id)) return null;

  saveMbid(ar.key, chosen.id, chosen.name);
  return chosen.id.toLowerCase();
}

// Local mode: returns the single most recent qualifying studio album from the last 6 months through 7 days ahead (or null).
async function fetchArtistMostRecentAlbum(ar, mbid, cutoffISO, maxDateISO, signal) {
  const q = `arid:${mbid} AND primarytype:album AND firstreleasedate:[${cutoffISO} TO ${maxDateISO}]`;
  const data = await fetchMbJson(`/release-group?query=${encodeURIComponent(q)}&limit=100&fmt=json`, signal);
  const groups = Array.isArray(data?.['release-groups']) ? data['release-groups'] : [];
  if (!groups.length) return null;

  const existingTitles = existingAlbumTitlesForArtist(ar.name);
  const targetNorm = norm(ar.name);
  const seenTitles = new Set();
  const candidates = [];

  for (const rg of groups) {
    if (!rg?.id || !rg?.title) continue;
    if (String(rg['primary-type'] || '').toLowerCase() !== 'album') continue;

    const sec = Array.isArray(rg['secondary-types']) ? rg['secondary-types'] : [];
    if (sec.some((s) => EXCLUDED_SECONDARY.has(String(s || '').toLowerCase()))) continue;

    // Require a full YYYY-MM-DD release date within [cutoffISO, maxDateISO] BEFORE picking the newest album
    const date = String(rg['first-release-date'] || '').trim();
    if (!isQualifyingReleaseDate(date, cutoffISO, maxDateISO)) continue;

    const credits = Array.isArray(rg['artist-credit']) ? rg['artist-credit'] : [];
    if (credits.length) {
      const credited = credits.some((c) => {
        const cid = String(c?.artist?.id || '').toLowerCase();
        const cname = norm(c?.name || c?.artist?.name || '');
        return cid === mbid || cname === targetNorm;
      });
      if (!credited) continue;
    }

    const titleKey = releaseTitleKey(rg.title);
    if (!titleKey) continue;
    if (seenTitles.has(titleKey)) continue;
    seenTitles.add(titleKey);

    // Exclude albums already in the user's library using releaseTitleKey()
    if (existingTitles.has(titleKey)) continue;

    const rgid = rg.id.toLowerCase();
    candidates.push({
      id: rgid,
      title: String(rg.title).trim(),
      date,
      artist: ar.name,
      artistKey: ar.key,
      artistMbid: mbid,
      checkedAt: Date.now(),
      url: `https://musicbrainz.org/release-group/${rgid}`,
    });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.date.localeCompare(a.date) || collator.compare(a.title, b.title));
  return candidates[0];
}

export function cancelNewReleasesCheck() {
  if (activeController) {
    releaseCheck.canceled = true;
    activeController.abort();
  }
}

export async function runNewReleasesCheck() {
  if (!isLocalMode()) {
    return syncWorkerReleases({ force: true, manual: true });
  }

  if (releaseCheck.running) return false;
  if (isOfflineMode() || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    releaseCheck.error = isOfflineMode()
      ? 'Turn off Offline mode or reconnect to the internet to check MusicBrainz.'
      : 'You are offline. Connect to the internet to check MusicBrainz.';
    emit('new-releases', releaseCheck);
    return false;
  }

  const artists = topArtistsLastYear(TOP_ARTISTS_MAX);
  if (!artists.length) {
    releaseCheck.error = 'No artists with plays in the last 12 months yet. Play some albums first, then check again.';
    emit('new-releases', releaseCheck);
    return false;
  }

  const ctrl = new AbortController();
  activeController = ctrl;
  Object.assign(releaseCheck, {
    running: true,
    done: 0,
    total: artists.length,
    currentArtist: artists[0]?.name || '',
    backoffNote: '',
    error: '',
    canceled: false,
  });
  emit('new-releases', releaseCheck);

  const cutoffISO = dateWindowStartISO();
  const maxDateISO = dateWindowEndISO();
  const savedMbids = getSavedMbids();
  const prevSaved = getSavedNewReleases();
  const byArtist = { ...(prevSaved.byArtist || {}) };
  let matchedArtists = 0;

  try {
    for (let i = 0; i < artists.length; i++) {
      if (ctrl.signal.aborted) throw abortError();
      const ar = artists[i];
      releaseCheck.done = i;
      releaseCheck.currentArtist = ar.name;
      emit('new-releases', releaseCheck);

      const mbid = await resolveArtistMbid(ar, savedMbids, ctrl.signal);
      if (ctrl.signal.aborted) throw abortError();

      if (mbid) {
        matchedArtists++;
        const latestRel = await fetchArtistMostRecentAlbum(ar, mbid, cutoffISO, maxDateISO, ctrl.signal);
        if (latestRel) {
          byArtist[ar.key] = latestRel;
        } else {
          delete byArtist[ar.key];
        }
      }

      releaseCheck.done = i + 1;
      emit('new-releases', releaseCheck);
    }

    saveNewReleases({
      source: 'local',
      lastChecked: Date.now(),
      lastRunAt: Date.now(),
      checkedArtists: artists.length,
      totalArtists: artists.length,
      matchedArtists,
      byArtist,
    });
    return true;
  } catch (err) {
    if (err?.name === 'AbortError' || releaseCheck.canceled) {
      releaseCheck.canceled = true;
      releaseCheck.error = '';
    } else {
      releaseCheck.error = err?.message || 'Could not finish checking MusicBrainz.';
    }
    return false;
  } finally {
    if (activeController === ctrl) activeController = null;
    releaseCheck.running = false;
    releaseCheck.currentArtist = '';
    releaseCheck.backoffNote = '';
    emit('new-releases', releaseCheck);
  }
}

// Looks up a stored new release by its MusicBrainz release-group ID (even if dismissed or in library,
// so opening #/new-release/<rgid> directly or after dismissing still renders the album header),
// combining all credited library artists with " & " in the same order as allVisibleNewReleases().
export function findReleaseById(rgid) {
  const targetId = String(rgid || '').trim().toLowerCase();
  if (!targetId) return null;
  const saved = getSavedNewReleases();
  const byArtist = saved.byArtist || {};
  let firstRel = null;
  const seenKeys = new Set();
  const pairs = [];
  for (const [k, rel] of Object.entries(byArtist)) {
    if (!rel?.id) continue;
    if (String(rel.id).trim().toLowerCase() === targetId) {
      if (!firstRel) firstRel = rel;
      const cName = canonicalArtist(rel.artist || k);
      const key = norm(cName) || k;
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        const ar = lib.artists.get(key);
        const displayArtist = ar?.name || cName || rel.artist || '';
        if (displayArtist) pairs.push({ name: displayArtist, key });
      }
    }
  }
  if (!firstRel) return null;
  pairs.sort((a, b) => collator.compare(a.name, b.name));
  const artists = pairs.map((p) => p.name);
  const artistKeys = pairs.map((p) => p.key);
  return {
    id: targetId,
    title: String(firstRel.title || '').trim(),
    date: String(firstRel.date || '').trim(),
    artist: artists.join(' & ') || String(firstRel.artist || '').trim(),
    artistKey: artistKeys[0] || '',
    artists,
    artistKeys,
    artistMbid: firstRel.artistMbid || null,
    url: firstRel.url || `https://musicbrainz.org/release-group/${targetId}`,
  };
}

// Session-only cache of fetched MusicBrainz tracklists keyed by release-group MBID.
const releaseTracklistCache = new Map();
const releaseTracklistInflight = new Map();

function joinArtistCredit(credits) {
  if (!Array.isArray(credits) || !credits.length) return '';
  let out = '';
  for (const c of credits) {
    if (!c) continue;
    const name = String(c.name || c.artist?.name || '').trim();
    const join = typeof c.joinphrase === 'string' ? c.joinphrase : '';
    if (name) out += name + join;
  }
  return out.trim();
}

function pickBestReleaseWithTracks(releases, preferredDate = '') {
  if (!Array.isArray(releases) || !releases.length) return null;
  const withTracks = releases.filter((r) => {
    const media = Array.isArray(r?.media) ? r.media : [];
    return media.some((m) => Array.isArray(m?.tracks) && m.tracks.length > 0);
  });
  if (!withTracks.length) return null;

  const scoreRelease = (r) => {
    let score = 0;
    const status = String(r.status || '').toLowerCase();
    if (status === 'official') score += 1000;
    const media = Array.isArray(r.media) ? r.media : [];
    const formats = media.map((m) => String(m?.format || '').toLowerCase());
    if (formats.some((f) => f.includes('digital') || f === 'cd')) score += 200;
    const country = String(r.country || '').toUpperCase();
    if (country === 'XW' || country === 'US' || country === 'GB') score += 100;
    if (preferredDate && String(r.date || '') === preferredDate) score += 80;
    const totalTracks = media.reduce((sum, m) => sum + (Array.isArray(m?.tracks) ? m.tracks.length : 0), 0);
    score += Math.min(totalTracks, 60);
    return score;
  };

  const sorted = [...withTracks].sort((a, b) => scoreRelease(b) - scoreRelease(a));
  return sorted[0];
}

export function getCachedReleaseTracklist(rgid) {
  const id = String(rgid || '').trim().toLowerCase();
  return id ? releaseTracklistCache.get(id) || null : null;
}

export async function fetchReleaseTracklist(rgid, { preferredDate = '', signal } = {}) {
  const id = String(rgid || '').trim().toLowerCase();
  if (!MBID_RE.test(id)) {
    throw new Error('Invalid MusicBrainz release-group ID.');
  }
  if (releaseTracklistCache.has(id)) {
    return releaseTracklistCache.get(id);
  }
  if (releaseTracklistInflight.has(id) && !signal) {
    return releaseTracklistInflight.get(id);
  }

  const run = (async () => {
    const data = await fetchMbJson(
      `/release?release-group=${encodeURIComponent(id)}&inc=recordings+artist-credits&limit=25&fmt=json`,
      signal
    );
    const releases = Array.isArray(data?.releases) ? data.releases : [];
    const chosen = pickBestReleaseWithTracks(releases, preferredDate);
    if (!chosen) {
      const emptyResult = { releaseId: null, mediaCount: 0, tracks: [], totalDurationSec: 0 };
      releaseTracklistCache.set(id, emptyResult);
      return emptyResult;
    }

    const mediaList = Array.isArray(chosen.media) ? chosen.media : [];
    const tracks = [];
    let totalDurationSec = 0;

    mediaList.forEach((medium, mIdx) => {
      const disc = Number(medium?.position) || (mIdx + 1);
      const rawTracks = Array.isArray(medium?.tracks) ? medium.tracks : [];
      rawTracks.forEach((tr, tIdx) => {
        const title = String(tr?.title || tr?.recording?.title || '').trim() || `Track ${tIdx + 1}`;
        const number = String(tr?.number || tr?.position || (tIdx + 1)).trim();
        const artist = joinArtistCredit(tr?.['artist-credit']) || joinArtistCredit(tr?.recording?.['artist-credit']) || '';
        const rawLen = Number(tr?.length ?? tr?.recording?.length ?? 0);
        const durationSec = Number.isFinite(rawLen) && rawLen > 0 ? Math.round(rawLen / 1000) : 0;
        if (durationSec > 0) totalDurationSec += durationSec;
        tracks.push({
          disc,
          position: Number(tr?.position) || (tIdx + 1),
          number,
          title,
          artist,
          duration: durationSec,
        });
      });
    });

    const result = {
      releaseId: String(chosen.id || '').toLowerCase() || null,
      mediaCount: mediaList.length,
      tracks,
      totalDurationSec,
    };
    releaseTracklistCache.set(id, result);
    return result;
  })();

  if (!signal) {
    releaseTracklistInflight.set(id, run);
    run.finally(() => {
      if (releaseTracklistInflight.get(id) === run) releaseTracklistInflight.delete(id);
    });
  }
  return run;
}
