// "Shuffle everything" rounds: pick a year your library has albums from, pick an artist with an album that year,
// then deck-shuffle that artist's songs (any year, up to ARTIST_MAX) with the songs from every album of that year.
// If a year's first attempt doesn't fill ROUND_SIZE on its own (a "thin" year), discard that attempt (resetting its
// tracks and artist counts) and retry once with a combined pool of that year's tracks plus up to 25 random playable
// tracks from undated albums (a.year === 0), nominating undated candidates by track primary artist alongside the year's
// album artists. If the retry still comes up short, keep what it produced and move on to the next later year (and then
// earlier years going down from the starting year) until the round holds ROUND_SIZE songs. Then it all gets one deck
// shuffle. Every artist (except Various Artists and Unknown Artist) is capped at ARTIST_MAX songs across the whole round,
// including the year fill. Once Now playing + Up next has fewer than ROUND_LOW songs, the next round of ROUND_SIZE songs
// is added to the queue.
import { lib, primaryArtist } from './library.js';
import { isOffline } from './extras.js';
import { coolAlbums } from './pins.js';
import { norm, shuffled, ls, isOfflineMode } from './util.js';
import { canonicalArtist } from './state.js';

export const ROUND_SIZE = 21;
export const ARTIST_MAX = 8;
export const ROUND_LOW = 20;
const UNDATED_RETRY_SAMPLE = 25;
const SKIP = new Set(['various artists', 'unknown artist']);
const pick = (a) => a[(Math.random() * a.length) | 0];
const canPlay = (t) => !!t && !t.trashed && !lib.trashedTrackIds?.has(t.id) && (!isOfflineMode() || isOffline(t.id));
const artistsOfAlbum = (a) => {
  const out = [];
  const main = canonicalArtist(a.artist);
  if (main && !SKIP.has(norm(main))) out.push(main);
  if (lib.artistList) {
    for (const ar of lib.artistList) {
      if (ar.linked?.has(a.key) && !SKIP.has(ar.key) && !out.some((x) => norm(x) === ar.key)) out.push(ar.name);
    }
  }
  return out;
};
const named = (albums) => albums.flatMap((a) => artistsOfAlbum(a).map((artist) => ({ a, artist })));

// Primary artist for nominating an undated track during a thin-year retry:
// uses the same primaryArtist(t.artist) / canonicalArtist resolution as trackArtistKeys() and songsBy(),
// while keeping "Various Artists" and "Unknown Artist" excluded via SKIP.
function trackNominationArtist(t) {
  if (!t) return '';
  const a = lib.albums?.get(t.akey);
  const raw = (t.artist && !SKIP.has(norm(t.artist))) ? t.artist : (t.albumArtist || a?.artist || '');
  if (!raw) return '';
  const canonRaw = canonicalArtist(raw);
  const canonRawKey = norm(canonRaw);
  const canonAlbumKey = a?.artist ? norm(canonicalArtist(a.artist)) : '';
  if (canonRawKey && !SKIP.has(canonRawKey) && (canonRawKey === canonAlbumKey || lib.artists?.has(canonRawKey))) {
    return lib.artists?.get(canonRawKey)?.name || canonRaw;
  }
  const prim = primaryArtist(raw);
  const primKey = norm(prim);
  if (!primKey || SKIP.has(primKey)) return '';
  return lib.artists?.get(primKey)?.name || prim;
}

// Which artist(s) a song counts for toward the per-round ARTIST_MAX cap:
// its primary artist (the same rule songsBy() and the artist badges use, so guest appearances
// do not count toward another artist), plus any artist the album is explicitly linked to.
// "Various Artists" and "Unknown Artist" are exempt from the cap so compilations aren't limited.
function trackArtistKeys(id) {
  const t = lib.tracks?.get(id);
  if (!t) return [];
  const a = lib.albums?.get(t.akey);
  const raw = (t.artist && !SKIP.has(norm(t.artist))) ? t.artist : (t.albumArtist || a?.artist || '');
  const keys = [];
  const addKey = (k) => {
    if (k && !SKIP.has(k) && !keys.includes(k)) keys.push(k);
  };
  if (raw) {
    const canonRawKey = norm(canonicalArtist(raw));
    const canonAlbumKey = a?.artist ? norm(canonicalArtist(a.artist)) : '';
    if (canonRawKey && !SKIP.has(canonRawKey) && (canonRawKey === canonAlbumKey || lib.artists?.has(canonRawKey))) {
      addKey(canonRawKey);
    } else {
      addKey(norm(primaryArtist(raw)));
    }
  }
  if (a && lib.artistList) {
    for (const ar of lib.artistList) {
      if (ar.linked?.has(a.key) && !SKIP.has(ar.key)) addKey(ar.key);
    }
  }
  return keys;
}

function isArtistAtCap(artist, counts) {
  const k = norm(canonicalArtist(artist));
  if (!k || SKIP.has(k)) return false;
  if ((counts.get(k) || 0) >= ARTIST_MAX) return true;
  const pk = norm(primaryArtist(artist));
  if (pk && !SKIP.has(pk) && (counts.get(pk) || 0) >= ARTIST_MAX) return true;
  return false;
}

function canAddTrack(id, counts) {
  for (const k of trackArtistKeys(id)) {
    if ((counts.get(k) || 0) >= ARTIST_MAX) return false;
  }
  return true;
}

function recordTrackCounts(id, counts) {
  for (const k of trackArtistKeys(id)) {
    counts.set(k, (counts.get(k) || 0) + 1);
  }
}

function rebuildArtistCounts(ids) {
  const counts = new Map();
  for (const id of ids) recordTrackCounts(id, counts);
  return counts;
}

// All of an artist's songs, from any year: their own albums (including linked albums), plus songs they appear on elsewhere.
// When allowedKeys is passed (Cool Music shuffle), restricts to albums in that pool so already-played albums are never drawn from.
function songsBy(name, albums, allowedKeys = null) {
  const key = norm(canonicalArtist(name));
  const ar = lib.artists?.get(key);
  const mine = new Map();
  const allowAlbum = (a) => !a?.trashed && (!allowedKeys || allowedKeys.has(a.key));
  if (ar) {
    for (const a of ar.albums || []) if (allowAlbum(a)) for (const t of a.tracks) if (canPlay(t)) mine.set(t.id, t);
    for (const a of ar.appears || []) if (allowAlbum(a)) for (const t of a.tracks) if (canPlay(t) && norm(primaryArtist(t.artist)) === key) mine.set(t.id, t);
  }
  if (!mine.size) {
    for (const a of albums) {
      if (!allowAlbum(a)) continue;
      const albumMatch = norm(canonicalArtist(a.artist)) === key;
      for (const t of a.tracks) {
        if (canPlay(t) && (albumMatch || norm(primaryArtist(t.artist)) === key)) mine.set(t.id, t);
      }
    }
  }
  return [...mine.keys()];
}

// Returns { ids, year, artist, years } (year and artist are the first pair, which names the round), or null
// when no album has a year (or no year has an artist we can name).
export function buildRound(exclude = null) {
  const byYear = new Map();
  const undatedAlbums = [];
  for (const a of lib.albumList || []) {
    if (a.trashed || !a.tracks?.length) continue;
    if (isOfflineMode() && !a.tracks.some((t) => canPlay(t))) continue;
    if (!(a.year > 0)) {
      undatedAlbums.push(a);
      continue;
    }
    if (!byYear.has(a.year)) byYear.set(a.year, []);
    byYear.get(a.year).push(a);
  }
  const years = [...byYear.keys()].sort((x, y) => x - y);
  let starts = years.filter((y) => named(byYear.get(y)).length);
  if (!starts.length) return null;
  const last = ls.get('roundYear', 0);
  if (starts.length > 1) starts = starts.filter((y) => y !== last);
  const first = pick(starts);
  // Order to visit: the starting year, then later years going up, then earlier years going down from the start.
  const order = [first, ...years.filter((y) => y > first), ...years.filter((y) => y < first).reverse()];

  const taken = new Set(exclude || []), ids = [], used = [];
  let counts = new Map();
  let firstArtist = '';

  const tryAdd = (id) => {
    if (ids.length >= ROUND_SIZE || taken.has(id) || !canAddTrack(id, counts)) return false;
    taken.add(id);
    ids.push(id);
    recordTrackCounts(id, counts);
    return true;
  };

  const collect = () => {
    for (const y of order) {
      if (ids.length >= ROUND_SIZE) break;
      const albums = byYear.get(y);
      const candidates = named(albums);
      if (!candidates.length) continue;
      const startLen = ids.length;
      const prevFirstArtist = firstArtist;
      const uncapped = candidates.filter((c) => !isArtistAtCap(c.artist, counts));
      let addedInYear = 0;
      if (uncapped.length) {
        const artist = pick(uncapped).artist;
        if (!firstArtist) firstArtist = artist;
        const theirs = shuffled(songsBy(artist, albums).filter((id) => !taken.has(id)));
        for (const id of theirs) {
          if (ids.length >= ROUND_SIZE) break;
          if (tryAdd(id)) addedInYear++;
        }
      }
      if (ids.length < ROUND_SIZE) {
        const pool = shuffled(albums.flatMap((a) => a.tracks.filter(canPlay).map((t) => t.id)).filter((id) => !taken.has(id)));
        for (const id of pool) {
          if (ids.length >= ROUND_SIZE) break;
          if (tryAdd(id)) addedInYear++;
        }
      }
      if (ids.length < ROUND_SIZE) {
        // Thin year: discard this year's first attempt and retry once with up to 25 random undated tracks.
        for (const id of ids.splice(startLen)) taken.delete(id);
        counts = rebuildArtistCounts(ids);
        firstArtist = prevFirstArtist;
        addedInYear = 0;

        const yearTracks = albums.flatMap((a) => a.tracks.filter((t) => canPlay(t) && !taken.has(t.id)));
        const undatedSample = shuffled(
          undatedAlbums.flatMap((a) => a.tracks.filter((t) => canPlay(t) && !taken.has(t.id)))
        ).slice(0, UNDATED_RETRY_SAMPLE);
        const undatedCandidates = [];
        for (const t of undatedSample) {
          const artist = trackNominationArtist(t);
          if (artist) undatedCandidates.push({ t, artist });
        }
        const retryUncapped = [...candidates, ...undatedCandidates].filter((c) => !isArtistAtCap(c.artist, counts));
        if (retryUncapped.length) {
          const artist = pick(retryUncapped).artist;
          if (!firstArtist) firstArtist = artist;
          const theirs = shuffled(songsBy(artist, [...albums, ...undatedAlbums]).filter((id) => !taken.has(id)));
          for (const id of theirs) {
            if (ids.length >= ROUND_SIZE) break;
            if (tryAdd(id)) addedInYear++;
          }
        }
        if (ids.length < ROUND_SIZE) {
          const combinedPool = shuffled([...yearTracks, ...undatedSample].map((t) => t.id).filter((id) => !taken.has(id)));
          for (const id of combinedPool) {
            if (ids.length >= ROUND_SIZE) break;
            if (tryAdd(id)) addedInYear++;
          }
        }
      }
      if (addedInYear > 0 && !used.includes(y)) used.push(y);
    }
  };
  collect();
  if (ids.length < ROUND_SIZE && exclude?.size) {
    taken.clear();
    for (const id of ids) taken.add(id);
    counts = rebuildArtistCounts(ids);
    collect();
  }
  if (!ids.length) return null;
  ls.set('roundYear', first);
  return { ids: shuffled(ids), year: first, artist: firstArtist, years: used };
}

// Cool Music shuffle round: same 21-song year + artist structure, restricted to albums currently on the Cool Music page
// (re-evaluated each time a round is built). If the remaining unqueued pool is smaller than ROUND_SIZE, builds a shorter
// round from what is left and returns null when nothing is left.
export function buildCoolRound(exclude = null) {
  const poolAlbums = coolAlbums().filter((a) => !a.trashed);
  if (!poolAlbums.length) return null;
  const taken = new Set(exclude || []);
  const availAlbums = poolAlbums.filter((a) => a.tracks?.some((t) => canPlay(t) && !taken.has(t.id)));
  if (!availAlbums.length) return null;
  const allowedKeys = new Set(poolAlbums.map((a) => a.key));
  const byYear = new Map();
  const undatedAlbums = [];
  for (const a of availAlbums) {
    if (!a.tracks?.length) continue;
    if (!(a.year > 0)) {
      undatedAlbums.push(a);
      continue;
    }
    if (!byYear.has(a.year)) byYear.set(a.year, []);
    byYear.get(a.year).push(a);
  }
  const ids = [], used = [];
  let counts = new Map();
  const tryAdd = (id) => {
    if (ids.length >= ROUND_SIZE || taken.has(id) || !canAddTrack(id, counts)) return false;
    taken.add(id);
    ids.push(id);
    recordTrackCounts(id, counts);
    return true;
  };

  const years = [...byYear.keys()].sort((x, y) => x - y);
  let starts = years.filter((y) => named(byYear.get(y)).length);
  if (!starts.length) {
    const rest = shuffled(availAlbums.flatMap((a) => a.tracks.filter(canPlay).map((t) => t.id)).filter((id) => !taken.has(id)));
    for (const id of rest) {
      if (ids.length >= ROUND_SIZE) break;
      tryAdd(id);
    }
    if (!ids.length) return null;
    const firstCand = named(availAlbums)[0];
    const fallbackYear = availAlbums.find((a) => a.year > 0)?.year || 0;
    return { ids: shuffled(ids), year: fallbackYear, artist: firstCand?.artist || '', years: fallbackYear ? [fallbackYear] : [] };
  }
  const last = ls.get('coolRoundYear', 0);
  if (starts.length > 1) starts = starts.filter((y) => y !== last);
  const first = pick(starts);
  const order = [first, ...years.filter((y) => y > first), ...years.filter((y) => y < first).reverse()];

  let firstArtist = '';
  for (const y of order) {
    if (ids.length >= ROUND_SIZE) break;
    const albums = byYear.get(y);
    const candidates = named(albums);
    if (!candidates.length) continue;
    const startLen = ids.length;
    const prevFirstArtist = firstArtist;
    const uncapped = candidates.filter((c) => !isArtistAtCap(c.artist, counts));
    let addedInYear = 0;
    if (uncapped.length) {
      const artist = pick(uncapped).artist;
      if (!firstArtist) firstArtist = artist;
      const theirs = shuffled(songsBy(artist, albums, allowedKeys).filter((id) => !taken.has(id)));
      for (const id of theirs) {
        if (ids.length >= ROUND_SIZE) break;
        if (tryAdd(id)) addedInYear++;
      }
    }
    if (ids.length < ROUND_SIZE) {
      const pool = shuffled(albums.flatMap((a) => a.tracks.filter(canPlay).map((t) => t.id)).filter((id) => !taken.has(id)));
      for (const id of pool) {
        if (ids.length >= ROUND_SIZE) break;
        if (tryAdd(id)) addedInYear++;
      }
    }
    if (ids.length < ROUND_SIZE) {
      // Thin year: discard this year's first attempt and retry once with up to 25 random undated tracks from the Cool Music pool.
      for (const id of ids.splice(startLen)) taken.delete(id);
      counts = rebuildArtistCounts(ids);
      firstArtist = prevFirstArtist;
      addedInYear = 0;

      const yearTracks = albums.flatMap((a) => a.tracks.filter((t) => canPlay(t) && !taken.has(t.id)));
      const undatedSample = shuffled(
        undatedAlbums.flatMap((a) => a.tracks.filter((t) => canPlay(t) && !taken.has(t.id)))
      ).slice(0, UNDATED_RETRY_SAMPLE);
      const undatedCandidates = [];
      for (const t of undatedSample) {
        const artist = trackNominationArtist(t);
        if (artist) undatedCandidates.push({ t, artist });
      }
      const retryUncapped = [...candidates, ...undatedCandidates].filter((c) => !isArtistAtCap(c.artist, counts));
      if (retryUncapped.length) {
        const artist = pick(retryUncapped).artist;
        if (!firstArtist) firstArtist = artist;
        const theirs = shuffled(songsBy(artist, [...albums, ...undatedAlbums], allowedKeys).filter((id) => !taken.has(id)));
        for (const id of theirs) {
          if (ids.length >= ROUND_SIZE) break;
          if (tryAdd(id)) addedInYear++;
        }
      }
      if (ids.length < ROUND_SIZE) {
        const combinedPool = shuffled([...yearTracks, ...undatedSample].map((t) => t.id).filter((id) => !taken.has(id)));
        for (const id of combinedPool) {
          if (ids.length >= ROUND_SIZE) break;
          if (tryAdd(id)) addedInYear++;
        }
      }
    }
    if (addedInYear > 0 && !used.includes(y)) used.push(y);
  }
  if (ids.length < ROUND_SIZE) {
    const extra = shuffled(availAlbums.flatMap((a) => a.tracks.filter(canPlay).map((t) => t.id)).filter((id) => !taken.has(id)));
    for (const id of extra) {
      if (ids.length >= ROUND_SIZE) break;
      tryAdd(id);
    }
  }
  if (!ids.length) return null;
  ls.set('coolRoundYear', first);
  return { ids: shuffled(ids), year: first, artist: firstArtist, years: used };
}
