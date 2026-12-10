// Bidirectional listening history importer between Google Drive mode and Local mode.
// Accepts crate-listening-YYYY-MM-DD.json, crate-local-YYYY-MM-DD.json, and crate-local-state.json.
// Pure, testable matching & normalization pipeline with actionable problem classification,
// grouped fix-list reports, dry-run preview, and post-scan re-matching.

import { decodeEntities, norm, releaseTitleKey, isLocalMode, isDefaultId } from './util.js';

export const KEEP_DAYS = 430;
const DAY_MS = 86400000;

const FEAT_RE = /\s+(?:feat\.?|ft\.?|featuring|with|vs\.?|x|&)\s+|\s*[,;/]\s*/i;
const PLACEHOLDER_TITLE_RE = /^unknown title(?:\s*\(removed track\))?$/i;
const PLACEHOLDER_ARTIST_RE = /^unknown artist$/i;
const PLACEHOLDER_ALBUM_RE = /^unknown album$/i;
const YEAR_FOLDER_RE = /^(?:((?:19|20)\d\d)|(?:19|20)\d\d\s*[-–]\s*(?:19|20)?\d\d|(?:19|20)?\d0'?s)$/i;
const DISC_RE = /^(cd|disc|disk|side)\s*[-_.]?\s*(\d+)/i;
const FORMAT_RE = /^(mp3|flac|aac|m4a|alac|ogg|opus|wav|320|256|v0|v2|lossless|hi-?res|24[- ]?bits?.*|16[- ]?bits?.*|audio|tracks|songs)$/i;

export function extractPrimaryArtist(artist) {
  const clean = decodeEntities(artist || '');
  if (!clean) return '';
  return clean.split(FEAT_RE)[0].trim();
}

function cleanTrackField(val, placeholderRe = null) {
  const s = decodeEntities(val || '').trim();
  if (!s) return '';
  if (placeholderRe && placeholderRe.test(s)) return '';
  return s;
}

export function dayOfTimestamp(ms, tzOffsetMinutes = null) {
  const offset = typeof tzOffsetMinutes === 'number' && Number.isFinite(tzOffsetMinutes)
    ? tzOffsetMinutes
    : new Date(ms).getTimezoneOffset();
  return Math.floor((ms - offset * 60000) / DAY_MS);
}

export function quarterKeyOfEvent(e) {
  const t = Number(e?.t) || 0;
  const hasTz = typeof e?.tz === 'number' && Number.isFinite(e.tz);
  const ms = hasTz ? t - e.tz * 60000 : t;
  const d = new Date(ms);
  const y = hasTz ? d.getUTCFullYear() : d.getFullYear();
  const m = hasTz ? d.getUTCMonth() : d.getMonth();
  return `${y}-Q${Math.floor(m / 3) + 1}`;
}

export function mergeEventRecords(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = {
    ...a,
    ...b,
    t: (a.t && b.t) ? Math.min(a.t, b.t) : (a.t || b.t || 0),
    listened: Math.max(Number(a.listened) || 0, Number(b.listened) || 0),
    counted: !!(a.counted || b.counted),
  };
  for (const k of ['title', 'artist', 'album', 'year', 'duration', 'from', 'device', 'deviceId']) {
    if (a[k] && !out[k]) out[k] = a[k];
  }
  return out;
}

export function mergeEventsUnion(a = [], b = []) {
  const byId = new Map();
  for (const e of a) if (e?.id) byId.set(String(e.id), e);
  for (const e of b) {
    if (!e?.id) continue;
    const id = String(e.id);
    byId.set(id, mergeEventRecords(byId.get(id), { ...e, id }));
  }
  return [...byId.values()].sort((x, y) => (x.t || 0) - (y.t || 0) || String(x.id).localeCompare(String(y.id)));
}

// Derives fallback { title, artist, album, year, folder } from a relative local path id
// (e.g. "archive/music 2026/what we must/01 - all i know is tonight.mp3").
export function metadataFromLocalPath(relPath) {
  const s = decodeEntities(String(relPath || '')).replace(/\\/g, '/').trim();
  if (!s || !s.includes('/')) return null;
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const fileName = parts[parts.length - 1];
  const dirParts = parts.slice(0, -1);
  let i = dirParts.length - 1;
  if (i >= 0 && FORMAT_RE.test(dirParts[i].trim())) i--;
  if (i >= 0 && DISC_RE.test(dirParts[i].trim())) i--;
  if (i >= 0 && FORMAT_RE.test(dirParts[i].trim())) i--;
  const folder = i >= 0 ? dirParts.slice(0, i + 1).join('/') : dirParts.join('/');
  let album = i >= 0 ? dirParts[i] : '';
  let artist = i >= 1 ? dirParts[i - 1] : '';
  let year = 0;
  let m;
  const ym = artist.match(YEAR_FOLDER_RE);
  if (ym) { if (ym[1]) year = +ym[1]; artist = ''; }
  if ((m = album.match(/^[([]?((?:19|20)\d\d)[)\]]?\s*[-–.]?\s+(.+)$/))) { year = +m[1]; album = m[2]; }
  if ((m = album.match(/^(.+?)\s*[([]((?:19|20)\d\d)[)\]]\s*$/))) { album = m[1]; year = +m[2]; }
  if (!artist && (m = album.match(/^(.+?)\s+[-–]\s+(.+)$/))) { artist = m[1]; album = m[2]; }
  let title = fileName.replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ');
  if ((m = title.match(/^(\d)[-.](\d{1,3})[\s.\-_)]+(.+)$/))) { title = m[3]; }
  else if ((m = title.match(/^(\d{1,3})[\s.\-_)]+(.+)$/))) { title = m[2]; }
  if ((m = title.match(/^(.+?)\s+[-–]\s+(.+)$/))) {
    if (!artist || norm(m[1]) === norm(artist)) { artist = artist || m[1]; title = m[2]; }
  }
  return {
    title: title.trim(),
    artist: artist.trim(),
    album: album.trim(),
    year,
    folder,
  };
}

function parseInputJson(input) {
  if (typeof input === 'string') {
    try {
      return JSON.parse(input);
    } catch {
      throw new Error(
        'This file is not valid JSON. Crate accepts crate-listening-YYYY-MM-DD.json, crate-local-YYYY-MM-DD.json, and crate-local-state.json.'
      );
    }
  }
  return input;
}

/**
 * Detects which Crate export/backup format `json` has:
 *   'crate-listening' | 'crate-local' | 'crate-local-state'
 * Throws a clear error naming the accepted formats if unrecognized or damaged.
 */
export function detectFormat(json) {
  const data = parseInputJson(json);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(
      'Unrecognized file format. Crate accepts crate-listening (listening data export), crate-local (Local mode backup), and crate-local-state (Local mode folder state).'
    );
  }
  if (data.format === 'crate-local' || data.format === 'crate-local-state') {
    if (!data.state || typeof data.state !== 'object' || Array.isArray(data.state)) {
      throw new Error(
        `This ${data.format} file is missing its listening data ("state"). Crate accepts crate-listening, crate-local, and crate-local-state.`
      );
    }
    return data.format;
  }
  if (data.format === 'crate-local-index') {
    throw new Error(
      'This file is a cached library tag index (crate-local-index) and contains no listening history. Choose a crate-listening, crate-local, or crate-local-state file.'
    );
  }
  if (data.format && data.format !== 'crate-listening') {
    throw new Error(
      `Unsupported format "${data.format}". Crate accepts crate-listening, crate-local, and crate-local-state.`
    );
  }
  const hasListeningKeys =
    Array.isArray(data.plays) ||
    (data.tracks && typeof data.tracks === 'object' && !Array.isArray(data.tracks) && (Array.isArray(data.plays) || data.legacyDailyCounts)) ||
    (data.legacyDailyCounts && typeof data.legacyDailyCounts === 'object') ||
    (data.format === 'crate-listening' && (
      (data.tracks && typeof data.tracks === 'object' && !Array.isArray(data.tracks)) ||
      Array.isArray(data.playlists) ||
      (data.favorites && typeof data.favorites === 'object') ||
      (data.pins && typeof data.pins === 'object') ||
      (data.artistLinks && typeof data.artistLinks === 'object') ||
      (data.dismissedReleases && typeof data.dismissedReleases === 'object') ||
      (data.trashedAlbums && typeof data.trashedAlbums === 'object')
    ));
  if (hasListeningKeys) {
    return 'crate-listening';
  }
  if (!data.format && data.state && typeof data.state === 'object' && !Array.isArray(data.state)) {
    return data.library ? 'crate-local' : 'crate-local-state';
  }
  throw new Error(
    'Unrecognized JSON format. Crate accepts crate-listening (crate-listening-YYYY-MM-DD.json), crate-local (crate-local-YYYY-MM-DD.json), and crate-local-state (crate-local-state.json).'
  );
}

/**
 * Converts a crate-listening, crate-local, or crate-local-state JSON object into a neutral structure:
 *   {
 *     format,
 *     exportedAt,
 *     tracks: { [srcId]: { title, artist, primaryArtist, album, year, duration, albumKey? } },
 *     albums: { [srcAlbumKey]: { title, artist } },
 *     events: [ ...internal playEvents shape ],
 *     stats: { [srcId]: { c, l } },
 *     dailyPlays: { [srcId]: { [day]: count } },
 *     playsSeed,
 *     playlists: [ { id, name, tracks, created, updated, deleted? } ],
 *     favorites: { [srcId]: timestamp },
 *     pins: { [pinKey]: timestamp },
 *     artistLinks: { merges: {}, extra: {}, dismissed: {} },
 *     dismissedReleases: { [key]: entry },
 *     firsts: { [albumPinKey]: timestamp },
 *     thawed: { [albumPinKey]: timestamp },
 *     rescued: { [albumPinKey]: timestamp },
 *     history: { [historyKey]: timestamp },
 *     trashedAlbums: { [albumKey]: entry },
 *   }
 */
export function normalizeSource(json) {
  const data = parseInputJson(json);
  const format = detectFormat(data);
  const tracks = {};
  const albums = {};

  const upsertAlbumMeta = (rawKey, raw) => {
    const k = String(rawKey || '').trim();
    if (!k || !raw || typeof raw !== 'object') return;
    const akey = k.startsWith('a:') ? k.slice(2) : k;
    if (!akey || isDefaultId(akey)) return;
    const cur = albums[akey] || { title: '', artist: '' };
    const title = cleanTrackField(raw.title ?? raw.album, PLACEHOLDER_ALBUM_RE);
    const artist = cleanTrackField(raw.artist ?? raw.albumArtist ?? raw.rawArtist, PLACEHOLDER_ARTIST_RE);
    if (title && !cur.title) cur.title = title;
    if (artist && !cur.artist) cur.artist = artist;
    if (cur.title || cur.artist) albums[akey] = cur;
  };

  const upsertTrackMeta = (srcId, raw) => {
    const id = String(srcId || '').trim();
    if (!id || isDefaultId(id) || !raw || typeof raw !== 'object') return;
    const cur = tracks[id] || { title: '', artist: '', primaryArtist: '', album: '', year: 0, duration: 0 };
    const title = cleanTrackField(raw.title, PLACEHOLDER_TITLE_RE);
    const artist = cleanTrackField(raw.artist, PLACEHOLDER_ARTIST_RE);
    const rawPa = cleanTrackField(raw.primaryArtist, PLACEHOLDER_ARTIST_RE);
    const album = cleanTrackField(raw.album, PLACEHOLDER_ALBUM_RE);
    const year = Number(raw.albumYear ?? raw.year) || 0;
    const duration = Math.max(0, Math.round(Number(raw.duration) || 0));
    const albumKey = String(raw.albumKey ?? raw.akey ?? '').trim();

    if (title && !cur.title) cur.title = title;
    if (artist && !cur.artist) cur.artist = artist;
    if (album && !cur.album) cur.album = album;
    if (year > 0 && !cur.year) cur.year = year;
    if (duration > 0 && !cur.duration) cur.duration = duration;
    if (albumKey && !cur.albumKey) cur.albumKey = albumKey;
    const derivedPa = extractPrimaryArtist(cur.artist || artist || rawPa);
    if (derivedPa) cur.primaryArtist = derivedPa;
    else if (rawPa && !cur.primaryArtist) cur.primaryArtist = rawPa;
    tracks[id] = cur;
    if (cur.albumKey && (cur.album || cur.artist)) {
      upsertAlbumMeta(cur.albumKey, { title: cur.album, artist: cur.artist || cur.primaryArtist });
    }
  };

  let rawEvents = [];
  const stats = {};
  const dailyPlays = {};
  let playsSeed = 0;
  const playlists = [];
  const favorites = {};
  const pins = {};
  const artistLinks = { merges: {}, extra: {}, dismissed: {} };
  const dismissedReleases = {};
  const firsts = {};
  const thawed = {};
  const rescued = {};
  const history = {};
  const trashedAlbums = {};
  let shuffle = null;
  const decks = {};
  const cleanShuffle = (s) => {
    if (!s || typeof s !== 'object') return null;
    const ids = Array.isArray(s.ids) ? s.ids.map((id) => String(id || '').trim()).filter((id) => id && !isDefaultId(id)) : [];
    const t = Number(s.t) || 0;
    if (!ids.length || !(t > 0)) return null;
    return { ids, label: decodeEntities(s.label || ''), t };
  };
  const extractShuffleDomains = (src) => {
    if (!src || typeof src !== 'object') return;
    const cs = cleanShuffle(src.shuffle);
    if (cs && (!shuffle || cs.t > shuffle.t)) shuffle = cs;
    if (src.decks && typeof src.decks === 'object') {
      for (const d of ['a', 'b']) {
        const ds = cleanShuffle(src.decks[d]?.shuffle);
        if (ds && (!decks[d]?.shuffle || ds.t > decks[d].shuffle.t)) {
          decks[d] = { shuffle: ds };
        }
      }
    }
  };
  const exportedAt = data.exportedAt || data.updatedAt || null;

  const extractSharedStage1Domains = (src) => {
    if (!src || typeof src !== 'object') return;
    if (Array.isArray(src.playlists)) {
      for (const p of src.playlists) {
        if (!p || typeof p !== 'object' || !p.id) continue;
        const pid = String(p.id).trim();
        if (!pid) continue;
        const pTracks = Array.isArray(p.tracks)
          ? p.tracks.map((tid) => String(tid || '').trim()).filter(Boolean)
          : [];
        playlists.push({
          ...p,
          id: pid,
          name: decodeEntities(p.name || 'Untitled playlist').trim() || 'Untitled playlist',
          tracks: p.deleted ? [] : pTracks,
          created: Number(p.created) || 0,
          updated: Number(p.updated) || 0,
          ...(p.deleted ? { deleted: true } : {}),
        });
      }
    }
    if (src.favorites && typeof src.favorites === 'object' && !Array.isArray(src.favorites)) {
      for (const [id, ts] of Object.entries(src.favorites)) {
        const tid = String(id || '').trim();
        const n = Number(ts) || 0;
        if (tid && n !== 0 && Number.isFinite(n)) favorites[tid] = n;
      }
    }
    if (src.pins && typeof src.pins === 'object' && !Array.isArray(src.pins)) {
      for (const [k, ts] of Object.entries(src.pins)) {
        const pk = String(k || '').trim();
        const n = Number(ts) || 0;
        if (pk && n !== 0 && Number.isFinite(n)) pins[pk] = n;
      }
    }
    if (src.artistLinks && typeof src.artistLinks === 'object' && !Array.isArray(src.artistLinks)) {
      const al = src.artistLinks;
      if (al.merges && typeof al.merges === 'object' && !Array.isArray(al.merges)) {
        for (const [aliasKey, r] of Object.entries(al.merges)) {
          const ak = String(aliasKey || '').trim();
          if (!ak || !r || typeof r !== 'object') continue;
          artistLinks.merges[ak] = {
            ...r,
            to: decodeEntities(r.to || ''),
            ...(r.from ? { from: decodeEntities(r.from) } : {}),
            t: Number(r.t) || 0,
            ...(r.deleted ? { deleted: true } : {}),
          };
        }
      }
      if (al.extra && typeof al.extra === 'object' && !Array.isArray(al.extra)) {
        for (const [akey, artistsObj] of Object.entries(al.extra)) {
          const ak = String(akey || '').trim();
          if (!ak || !artistsObj || typeof artistsObj !== 'object' || Array.isArray(artistsObj)) continue;
          const destMap = (artistLinks.extra[ak] ||= {});
          for (const [artKey, r] of Object.entries(artistsObj)) {
            const rk = String(artKey || '').trim();
            if (!rk || !r || typeof r !== 'object') continue;
            destMap[rk] = {
              ...r,
              name: decodeEntities(r.name || rk),
              t: Number(r.t) || 0,
              ...(r.deleted ? { deleted: true } : {}),
            };
          }
        }
      }
      if (al.dismissed && typeof al.dismissed === 'object' && !Array.isArray(al.dismissed)) {
        for (const [id, r] of Object.entries(al.dismissed)) {
          const sid = String(id || '').trim();
          if (!sid || !r || typeof r !== 'object') continue;
          artistLinks.dismissed[sid] = {
            ...r,
            t: Number(r.t) || 0,
            ...(r.deleted ? { deleted: true } : {}),
          };
        }
      }
    }
    if (src.dismissedReleases && typeof src.dismissedReleases === 'object' && !Array.isArray(src.dismissedReleases)) {
      for (const [k, r] of Object.entries(src.dismissedReleases)) {
        const dk = String(k || '').trim();
        if (!dk || !r || typeof r !== 'object') continue;
        dismissedReleases[dk] = {
          ...r,
          ...(r.artist ? { artist: decodeEntities(r.artist) } : {}),
          ...(r.title ? { title: decodeEntities(r.title) } : {}),
          t: Number(r.t) || 0,
          ...(r.deleted ? { deleted: true } : {}),
        };
      }
    }
    if (src.firsts && typeof src.firsts === 'object') {
      for (const [k, ts] of Object.entries(src.firsts)) {
        const n = Number(ts) || 0;
        if (n > 0) firsts[k] = n;
      }
    }
    if (src.thawed && typeof src.thawed === 'object') {
      for (const [k, ts] of Object.entries(src.thawed)) {
        const n = Number(ts) || 0;
        if (n > 0) thawed[k] = n;
      }
    }
    if (src.rescued && typeof src.rescued === 'object') {
      for (const [k, ts] of Object.entries(src.rescued)) {
        const n = Number(ts) || 0;
        if (n > 0) rescued[k] = n;
      }
    }
    if (src.history && typeof src.history === 'object') {
      for (const [k, ts] of Object.entries(src.history)) {
        const n = Number(ts) || 0;
        if (n > 0) history[k] = n;
      }
    }
    if (src.trashedAlbums && typeof src.trashedAlbums === 'object' && !Array.isArray(src.trashedAlbums)) {
      for (const [k, entry] of Object.entries(src.trashedAlbums)) {
        if (!entry || typeof entry !== 'object') continue;
        const cleanEntry = {
          ...entry,
          artist: decodeEntities(entry.artist || ''),
          rawArtist: decodeEntities(entry.rawArtist || entry.artist || ''),
          title: decodeEntities(entry.title || ''),
          trackIds: Array.isArray(entry.trackIds) ? entry.trackIds.slice() : [],
        };
        trashedAlbums[k] = cleanEntry;
        upsertAlbumMeta(entry.key || k, cleanEntry);
      }
    }
  };

  if (format === 'crate-listening') {
    if (data.albums && typeof data.albums === 'object' && !Array.isArray(data.albums)) {
      for (const [akey, alb] of Object.entries(data.albums)) {
        upsertAlbumMeta(akey, alb);
      }
    }
    for (const [srcId, tr] of Object.entries(data.tracks || {})) {
      if (isDefaultId(srcId)) continue;
      upsertTrackMeta(srcId, tr);
    }
    const rawPlays = Array.isArray(data.plays) ? data.plays : [];
    for (const p of rawPlays) {
      if (!p || typeof p !== 'object') continue;
      const trackId = String(p.trackId || '').trim();
      if (isDefaultId(trackId)) continue;
      if (trackId) upsertTrackMeta(trackId, p);
      const t = Number(p.timestamp ?? p.t) || (p.date ? Date.parse(p.date) || 0 : 0);
      if (!(t > 0) && !p.id) continue;
      const tz = typeof (p.tzOffsetMinutes ?? p.tz) === 'number' && Number.isFinite(p.tzOffsetMinutes ?? p.tz)
        ? Number(p.tzOffsetMinutes ?? p.tz)
        : new Date(t || Date.now()).getTimezoneOffset();
      const tr = tracks[trackId] || {};
      const title = cleanTrackField(p.title, PLACEHOLDER_TITLE_RE) || tr.title || '';
      const artist = cleanTrackField(p.artist, PLACEHOLDER_ARTIST_RE) || tr.artist || '';
      const album = cleanTrackField(p.album, PLACEHOLDER_ALBUM_RE) || tr.album || '';
      const year = Number(p.albumYear ?? p.year ?? tr.year) || 0;
      const duration = Math.max(0, Math.round(Number(p.duration ?? tr.duration) || 0));
      const ev = {
        id: String(p.id || `${t}-${trackId}-${p.deviceId || ''}`),
        t,
        tz,
        trackId,
        deviceId: String(p.deviceId || p.device || 'unknown'),
        device: String(p.device || 'unknown'),
        listened: Math.max(0, Math.round(Number(p.listenedSeconds ?? p.listened) || 0)),
        counted: !!(p.fullPlay ?? p.counted),
        from: String(p.source ?? p.from ?? ''),
      };
      if (title) ev.title = title;
      if (artist) ev.artist = artist;
      if (album) ev.album = album;
      if (year > 0) ev.year = year;
      if (duration > 0) ev.duration = duration;
      rawEvents.push(ev);
    }

    const leg = data.legacyDailyCounts || {};
    playsSeed = Number(leg.playsSeed ?? data.playsSeed) || 0;
    for (const [id, st] of Object.entries(leg.stats || data.stats || {})) {
      if (isDefaultId(id) || !st || typeof st !== 'object') continue;
      const c = Math.max(0, Number(st.c) || 0);
      const l = Math.max(0, Number(st.l) || 0);
      if (c > 0 || l > 0) {
        stats[id] = { c, l };
        if (!tracks[id]) upsertTrackMeta(id, {});
      }
    }
    for (const [id, days] of Object.entries(leg.dailyPlays || data.dailyPlays || {})) {
      if (isDefaultId(id) || !days || typeof days !== 'object') continue;
      const cleanDays = {};
      for (const [d, n] of Object.entries(days)) {
        const cnt = Math.max(0, Number(n) || 0);
        if (cnt > 0) cleanDays[d] = cnt;
      }
      if (Object.keys(cleanDays).length) {
        dailyPlays[id] = cleanDays;
        if (!tracks[id]) upsertTrackMeta(id, {});
      }
    }
    if (data.state && typeof data.state === 'object' && !Array.isArray(data.state)) {
      extractSharedStage1Domains(data.state);
      extractShuffleDomains(data.state);
    }
    extractSharedStage1Domains(data);
    extractShuffleDomains(data);

    // Ensure any track IDs referenced by playlists, active favorites, or trashedAlbums that weren't in data.tracks are derived if local paths
    const extraTrackIds = new Set();
    for (const pl of playlists) {
      if (pl.deleted) continue;
      for (const id of pl.tracks || []) if (id && !isDefaultId(id)) extraTrackIds.add(id);
    }
    for (const [id, ts] of Object.entries(favorites)) {
      if (id && !isDefaultId(id) && ts > 0) extraTrackIds.add(id);
    }
    for (const entry of Object.values(trashedAlbums)) {
      for (const id of entry.trackIds || []) if (id && !isDefaultId(id)) extraTrackIds.add(id);
    }
    for (const id of shuffle?.ids || []) if (id && !isDefaultId(id)) extraTrackIds.add(id);
    for (const d of ['a', 'b']) {
      for (const id of decks[d]?.shuffle?.ids || []) if (id && !isDefaultId(id)) extraTrackIds.add(id);
    }
    for (const id of extraTrackIds) {
      if (!tracks[id]) {
        const fromPathMeta = metadataFromLocalPath(id);
        if (fromPathMeta) upsertTrackMeta(id, fromPathMeta);
      }
    }
  } else {
    // crate-local or crate-local-state
    const st = data.state || {};
    playsSeed = Number(st.playsSeed) || 0;
    extractSharedStage1Domains(st);
    extractShuffleDomains(st);

    // 1. Collect all non-default track IDs referenced by listening history, playlists, active favorites, or trash
    const relevantIds = new Set();
    for (const [id, s] of Object.entries(st.stats || {})) {
      if (!isDefaultId(id) && s && (Number(s.c) > 0 || Number(s.l) > 0)) relevantIds.add(id);
    }
    for (const [id, days] of Object.entries(st.plays || {})) {
      if (!isDefaultId(id) && days && typeof days === 'object' && Object.keys(days).length) relevantIds.add(id);
    }
    for (const ev of st.playEvents || []) {
      if (ev?.trackId && !isDefaultId(ev.trackId)) relevantIds.add(String(ev.trackId));
    }
    for (const id of Object.keys(st.tracksMeta || {})) {
      if (!isDefaultId(id)) relevantIds.add(id);
    }
    for (const [id, ts] of Object.entries(favorites)) {
      if (!isDefaultId(id) && ts > 0) relevantIds.add(id);
    }
    for (const pl of playlists) {
      if (pl.deleted) continue;
      for (const id of pl.tracks || []) {
        if (id && !isDefaultId(id)) relevantIds.add(id);
      }
    }
    for (const entry of Object.values(trashedAlbums)) {
      if (Array.isArray(entry?.trackIds)) {
        for (const id of entry.trackIds) if (id && !isDefaultId(id)) relevantIds.add(String(id));
      }
    }
    for (const id of shuffle?.ids || []) if (id && !isDefaultId(id)) relevantIds.add(id);
    for (const d of ['a', 'b']) {
      for (const id of decks[d]?.shuffle?.ids || []) if (id && !isDefaultId(id)) relevantIds.add(id);
    }

    // 2. Seed track metadata from state.tracksMeta
    for (const [srcId, meta] of Object.entries(st.tracksMeta || {})) {
      if (!isDefaultId(srcId)) upsertTrackMeta(srcId, meta);
    }

    // 3. Supplement from playEvents fields
    for (const p of st.playEvents || []) {
      if (!p || typeof p !== 'object') continue;
      const trackId = String(p.trackId || '').trim();
      if (isDefaultId(trackId)) continue;
      if (trackId) upsertTrackMeta(trackId, p);
      const t = Number(p.t ?? p.timestamp) || 0;
      if (!(t > 0) && !p.id) continue;
      const tz = typeof (p.tz ?? p.tzOffsetMinutes) === 'number' && Number.isFinite(p.tz ?? p.tzOffsetMinutes)
        ? Number(p.tz ?? p.tzOffsetMinutes)
        : new Date(t || Date.now()).getTimezoneOffset();
      const tr = tracks[trackId] || {};
      const title = cleanTrackField(p.title, PLACEHOLDER_TITLE_RE) || tr.title || '';
      const artist = cleanTrackField(p.artist, PLACEHOLDER_ARTIST_RE) || tr.artist || '';
      const album = cleanTrackField(p.album, PLACEHOLDER_ALBUM_RE) || tr.album || '';
      const year = Number(p.year ?? p.albumYear ?? tr.year) || 0;
      const duration = Math.max(0, Math.round(Number(p.duration ?? tr.duration) || 0));
      const ev = {
        id: String(p.id || `${t}-${trackId}-${p.deviceId || ''}`),
        t,
        tz,
        trackId,
        deviceId: String(p.deviceId || p.device || 'unknown'),
        device: String(p.device || 'unknown'),
        listened: Math.max(0, Math.round(Number(p.listened ?? p.listenedSeconds) || 0)),
        counted: !!(p.counted ?? p.fullPlay),
        from: String(p.from ?? p.source ?? ''),
      };
      if (title) ev.title = title;
      if (artist) ev.artist = artist;
      if (album) ev.album = album;
      if (year > 0) ev.year = year;
      if (duration > 0) ev.duration = duration;
      rawEvents.push(ev);
    }

    // 4. If crate-local includes a library index, enrich relevant tracks with cached tag/duration rows
    // and populate album metadata for all albums in the library index.
    if (Array.isArray(data.library?.tracks)) {
      for (const r of data.library.tracks) {
        if (!Array.isArray(r) || !r[0]) continue;
        const id = String(r[0]);
        if (isDefaultId(id)) continue;
        const folder = String(r[2] || '').trim();
        const duration = Number(r[7]) || 0;
        const title = r[8] || '';
        const artist = r[9] || r[10] || '';
        const albumArtist = r[10] || r[9] || '';
        const album = r[11] || '';
        const year = Number(r[14]) || 0;
        if (folder && album) {
          upsertAlbumMeta(`${folder}|${norm(album)}`, { title: album, artist: albumArtist || artist });
        }
        if (!relevantIds.has(id)) continue;
        const albumKey = (folder && album) ? `${folder}|${norm(album)}` : '';
        upsertTrackMeta(id, { title, artist, album, year, duration, ...(albumKey ? { albumKey } : {}) });
      }
    }

    // 5. For any relevant local track still missing title/album/artist, derive from its relative path id
    for (const id of relevantIds) {
      const cur = tracks[id];
      if (!cur || !cur.title || !cur.album || !cur.artist) {
        const fromPathMeta = metadataFromLocalPath(id);
        if (fromPathMeta) {
          const albumKey = (fromPathMeta.folder && fromPathMeta.album)
            ? `${fromPathMeta.folder}|${norm(fromPathMeta.album)}`
            : '';
          upsertTrackMeta(id, { ...fromPathMeta, ...(albumKey ? { albumKey } : {}) });
        }
      } else if (!tracks[id]) {
        upsertTrackMeta(id, {});
      }
    }

    // Ensure every relevantId is present in tracks dict (even if it has no metadata at all, for NO_DETAILS classification)
    for (const id of relevantIds) {
      if (!tracks[id]) upsertTrackMeta(id, {});
    }

    for (const ev of rawEvents) {
      const tr = tracks[ev.trackId];
      if (!tr) continue;
      if (!ev.title && tr.title) ev.title = tr.title;
      if (!ev.artist && tr.artist) ev.artist = tr.artist;
      if (!ev.album && tr.album) ev.album = tr.album;
      if (!ev.year && tr.year) ev.year = tr.year;
      if (!ev.duration && tr.duration) ev.duration = tr.duration;
    }

    for (const [id, s] of Object.entries(st.stats || {})) {
      if (isDefaultId(id) || !s || typeof s !== 'object') continue;
      const c = Math.max(0, Number(s.c) || 0);
      const l = Math.max(0, Number(s.l) || 0);
      if (c > 0 || l > 0) stats[id] = { c, l };
    }
    for (const [id, days] of Object.entries(st.plays || {})) {
      if (isDefaultId(id) || !days || typeof days !== 'object') continue;
      const cleanDays = {};
      for (const [d, n] of Object.entries(days)) {
        const cnt = Math.max(0, Number(n) || 0);
        if (cnt > 0) cleanDays[d] = cnt;
      }
      if (Object.keys(cleanDays).length) dailyPlays[id] = cleanDays;
    }
  }

  const events = mergeEventsUnion([], rawEvents);

  // Ensure stats and dailyPlays reflect at least the counted playEvents in the file
  const eventCountByTrack = new Map();
  const eventMaxTByTrack = new Map();
  const eventDaysByTrack = new Map();
  for (const ev of events) {
    if (!ev.trackId || !ev.counted || !(ev.t > 0)) continue;
    eventCountByTrack.set(ev.trackId, (eventCountByTrack.get(ev.trackId) || 0) + 1);
    if (ev.t > (eventMaxTByTrack.get(ev.trackId) || 0)) {
      eventMaxTByTrack.set(ev.trackId, ev.t);
    }
    const day = String(dayOfTimestamp(ev.t, ev.tz));
    let dm = eventDaysByTrack.get(ev.trackId);
    if (!dm) eventDaysByTrack.set(ev.trackId, (dm = {}));
    dm[day] = (dm[day] || 0) + 1;
  }
  for (const [tid, cnt] of eventCountByTrack) {
    const maxT = eventMaxTByTrack.get(tid) || 0;
    const cur = stats[tid];
    stats[tid] = cur ? { c: Math.max(cur.c, cnt), l: Math.max(cur.l, maxT) } : { c: cnt, l: maxT };
  }
  for (const [tid, dm] of eventDaysByTrack) {
    const dest = (dailyPlays[tid] ||= {});
    for (const [d, n] of Object.entries(dm)) {
      if (n > (dest[d] || 0)) dest[d] = n;
    }
  }

  const imports = (data.imports && typeof data.imports === 'object' && !Array.isArray(data.imports))
    ? JSON.parse(JSON.stringify(data.imports))
    : {};

  return {
    format,
    exportedAt,
    tracks,
    albums,
    events,
    stats,
    dailyPlays,
    playsSeed,
    playlists,
    imports,
    favorites,
    pins,
    artistLinks,
    dismissedReleases,
    firsts,
    thawed,
    rescued,
    history,
    shuffle,
    decks,
    trashedAlbums,
  };
}

function addToMultiMap(map, key, item) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) map.set(key, (arr = []));
  if (!arr.includes(item)) arr.push(item);
}

/**
 * Indexes the current target library (`lib`) for 3-tier track matching, album-key remapping,
 * and nearest-candidate / duplicate-folder problem classification.
 */
export function buildTargetIndex(lib, { canonicalArtistFn = (x) => x } = {}) {
  const normRelPath = (p) => String(p || '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
  const normM3uBase = (n) => String(n || '').replace(/\.m3u8?$/i, '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  const m3uFnv1a = (str) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  const m3uIdForKey = (k) => {
    const nk = normRelPath(k);
    if (!nk) return '';
    const base = (nk.split('/').pop() || 'playlist').replace(/\.m3u8?$/i, '');
    const slug = base.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'playlist';
    return `m3u-${slug}-${m3uFnv1a(nk)}`;
  };
  const m3uByKey = new Map();
  const m3uByBaseName = new Map();

  const byExactRelPath = new Map();
  const byShortRelPath = new Map();
  const byTier1 = new Map();
  const byTier2 = new Map();
  const byTier3 = new Map();
  const byAlbum = new Map();
  const byArtist = new Map();
  const byId = new Map();
  const albumsByKey = new Map();
  const albumsByNormTitleArtist = new Map();
  const albumsByNormTitle = new Map();
  const albumsByNormSlug = new Map();

  let rawTracks = [];
  if (lib?.tracks instanceof Map) {
    rawTracks = [...lib.tracks.values()];
  } else if (Array.isArray(lib?.tracks)) {
    rawTracks = lib.tracks;
  } else if (lib?.tracks && typeof lib.tracks === 'object') {
    rawTracks = Object.entries(lib.tracks).map(([id, t]) => ({ id, ...t }));
  } else if (Array.isArray(lib?.songs)) {
    rawTracks = lib.songs;
  }

  const getAlbumObj = (akey) => {
    if (!akey || !lib) return null;
    if (lib.albums instanceof Map && lib.albums.has(akey)) return lib.albums.get(akey);
    if (lib.trashedAlbums instanceof Map && lib.trashedAlbums.has(akey)) return lib.trashedAlbums.get(akey);
    if (lib.albums && typeof lib.albums === 'object' && !(lib.albums instanceof Map)) return lib.albums[akey] || null;
    return null;
  };

  const folderPathCache = new Map();
  const resolveFolderPath = (fid, trackId = '') => {
    if (fid && folderPathCache.has(fid)) return folderPathCache.get(fid);
    let out = '';
    if (fid && lib?.folders instanceof Map && lib.folders.has(fid)) {
      const names = [];
      let cur = lib.folders.get(fid);
      let guard = 0;
      while (cur && cur.parent !== null && cur.parent !== undefined && guard++ < 64) {
        if (cur.name) names.unshift(cur.name);
        cur = lib.folders.get(cur.parent);
      }
      if (names.length) out = names.join('/');
    }
    if (!out && fid) out = String(fid);
    if (!out && trackId && String(trackId).includes('/')) {
      out = String(trackId).slice(0, String(trackId).lastIndexOf('/'));
    }
    if (fid) folderPathCache.set(fid, out);
    return out;
  };

  if (lib?.m3u instanceof Map) {
    for (const f of lib.m3u.values()) {
      if (!f) continue;
      const folderStr = resolveFolderPath(f.folder, f.id || '');
      const rel = normRelPath(folderStr && f.name ? `${folderStr}/${f.name}` : (f.name || f.id || ''));
      if (!rel) continue;
      const canonicalId = m3uIdForKey(rel);
      m3uByKey.set(rel, canonicalId);
      const base = normM3uBase(f.name || '');
      if (base) addToMultiMap(m3uByBaseName, base, { key: rel, canonicalId, name: f.name || '' });
    }
  }

  for (const t of rawTracks) {
    if (!t || !t.id) continue;
    const id = String(t.id);
    const g = t.tg || {};
    const p = t.p || {};
    const rawTitle = t.title || g.title || p.title || (t.name ? String(t.name).replace(/\.[a-z0-9]+$/i, '') : '');
    const title = cleanTrackField(rawTitle, PLACEHOLDER_TITLE_RE);
    const albObj = getAlbumObj(t.akey);
    const rawAlbum = t.album || g.album || albObj?.title || p.album || '';
    const album = cleanTrackField(rawAlbum, PLACEHOLDER_ALBUM_RE);
    const rawArtist = t.artist || g.artist || p.artist || t.albumArtist || g.albumArtist || albObj?.artist || '';
    const artist = cleanTrackField(rawArtist, PLACEHOLDER_ARTIST_RE);
    const rawAlbumArtist = t.albumArtist || g.albumArtist || albObj?.artist || '';
    const albumArtist = cleanTrackField(rawAlbumArtist, PLACEHOLDER_ARTIST_RE);

    const primary = extractPrimaryArtist(artist) || extractPrimaryArtist(albumArtist);
    const canonicalPrimary = canonicalArtistFn ? canonicalArtistFn(primary) : primary;
    const albumPrimary = extractPrimaryArtist(albumArtist) || primary;
    const canonicalAlbumPrimary = canonicalArtistFn ? canonicalArtistFn(albumPrimary) : albumPrimary;

    const duration = Math.max(0, Math.round(Number(t.duration ?? t.d) || 0));
    const folder = t.afolder ?? t.folder ?? albObj?.folder ?? '';
    const pathDir = t.path && String(t.path).includes('/')
      ? String(t.path).slice(0, String(t.path).lastIndexOf('/'))
      : '';
    const folderPath = t.folderPath || pathDir || resolveFolderPath(t.folder ?? folder, id);
    const albumKey = t.akey || (folder !== '' || album ? `${folder}|${norm(album)}` : '');
    const albumPinKey = albumKey ? `a:${albumKey}` : '';

    const normTitle = releaseTitleKey(title);
    const normAlbum = releaseTitleKey(album);
    const normArtist = releaseTitleKey(primary);
    const normCanonicalArtist = releaseTitleKey(canonicalPrimary);
    const normAlbumArtist = releaseTitleKey(albumPrimary);
    const normCanonicalAlbumArtist = releaseTitleKey(canonicalAlbumPrimary);
    const normFullArtist = releaseTitleKey(`${artist} ${albumArtist}`);

    const artistKeys = [...new Set([normArtist, normCanonicalArtist, normAlbumArtist, normCanonicalAlbumArtist].filter(Boolean))];

    const entry = {
      id,
      title,
      artist,
      primaryArtist: primary,
      albumArtist,
      album,
      year: Number(t.year || g.year || p.year || albObj?.year) || 0,
      duration,
      folder,
      folderPath,
      albumKey,
      albumPinKey,
      normTitle,
      normAlbum,
      normArtist,
      normCanonicalArtist,
      normAlbumArtist,
      normFullArtist,
      artistKeys,
    };

    byId.set(id, entry);

    const fileName = t.name || (id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id);
    const fullRel = normRelPath(t.path || (folderPath && fileName ? `${folderPath}/${fileName}` : id));
    if (fullRel) {
      addToMultiMap(byExactRelPath, fullRel, entry);
      const slash = fullRel.indexOf('/');
      if (slash > 0) addToMultiMap(byShortRelPath, fullRel.slice(slash + 1), entry);
    }
    const idRel = normRelPath(id);
    if (idRel && idRel !== fullRel) {
      addToMultiMap(byExactRelPath, idRel, entry);
      const slash = idRel.indexOf('/');
      if (slash > 0) addToMultiMap(byShortRelPath, idRel.slice(slash + 1), entry);
    }

    if (normAlbum) {
      addToMultiMap(byAlbum, normAlbum, entry);
    }
    for (const ak of artistKeys) {
      if (ak && ak !== 'various artists') {
        addToMultiMap(byArtist, ak, entry);
      }
    }

    if (albumKey && !albumsByKey.has(albumKey)) {
      const barIdx = albumKey.indexOf('|');
      const keySlug = barIdx >= 0 ? norm(albumKey.slice(barIdx + 1)) : '';
      const normSlug = norm(album || albObj?.title || '') || keySlug;
      const albRec = {
        key: albumKey,
        pinKey: albumPinKey,
        folder,
        folderPath,
        art: albObj?.art || folder || albumKey,
        title: album || albObj?.title || '',
        artist: albumArtist || artist || '',
        normAlbum,
        normSlug,
        normArtist: normAlbumArtist || normArtist,
      };
      albumsByKey.set(albumKey, albRec);
      if (normSlug) addToMultiMap(albumsByNormSlug, normSlug, albRec);
      if (keySlug && keySlug !== normSlug) addToMultiMap(albumsByNormSlug, keySlug, albRec);
      if (normAlbum) {
        addToMultiMap(albumsByNormTitle, normAlbum, albRec);
        for (const ak of artistKeys) {
          addToMultiMap(albumsByNormTitleArtist, `${normAlbum}|${ak}`, albRec);
        }
      }
    }

    if (!normTitle) continue;

    if (normAlbum) {
      addToMultiMap(byTier2, `${normTitle}|${normAlbum}`, entry);
      for (const ak of artistKeys) {
        if (ak && ak !== 'various artists') {
          addToMultiMap(byTier1, `${normTitle}|${normAlbum}|${ak}`, entry);
        }
      }
    }

    for (const ak of artistKeys) {
      if (ak && ak !== 'various artists') {
        addToMultiMap(byTier3, `${normTitle}|${ak}`, entry);
      }
    }
  }

  return {
    m3uByKey,
    m3uByBaseName,
    normM3uBase,
    byExactRelPath,
    byShortRelPath,
    normRelPath,
    byTier1,
    byTier2,
    byTier3,
    byAlbum,
    byArtist,
    byId,
    albumsByKey,
    albumsByNormTitleArtist,
    albumsByNormTitle,
    albumsByNormSlug,
    totalTracks: byId.size,
  };
}

function containsWholeTokens(haystack, needle) {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const hayWords = haystack.split(' ');
  const needleWords = needle.split(' ');
  if (needleWords.length > hayWords.length) return false;
  for (let i = 0; i <= hayWords.length - needleWords.length; i++) {
    let ok = true;
    for (let j = 0; j < needleWords.length; j++) {
      if (hayWords[i + j] !== needleWords[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

// Guardrail for Tier 2 (normalized title + album):
// Never match two different artists' same-named tracks (e.g. "Greatest Hits / 01 Track").
function artistsCompatibleForTier2(src, cand) {
  const srcHasArtist = !!(src.normArtist && src.normArtist !== 'various artists');
  const candHasArtist = !!(cand.artistKeys.some((k) => k && k !== 'various artists'));
  if (!srcHasArtist || !candHasArtist) return true;

  for (const sk of src.artistKeys) {
    if (!sk || sk === 'various artists') continue;
    if (cand.artistKeys.includes(sk)) return true;
    if (containsWholeTokens(cand.normFullArtist, sk)) return true;
  }
  for (const ck of cand.artistKeys) {
    if (!ck || ck === 'various artists') continue;
    if (containsWholeTokens(src.normFullArtist, ck)) return true;
  }
  return false;
}

// When a tier yields 2+ candidates, try duration as tiebreaker within maxToleranceSec,
// and if still tied, prefer the single candidate whose raw (case-sensitive, un-normalized)
// title, artist, and album strings exactly equal the source track's.
// Returns { winner: TargetTrack | null, tied: TargetTrack[] }.
function tiebreakByRawStrings(candidates, srcInfo) {
  if (!srcInfo || candidates.length < 2) return null;
  const sTitle = srcInfo.title;
  const sArtist = srcInfo.artist;
  const sAlbum = srcInfo.album;
  if (!sTitle || !sArtist || !sAlbum) return null;
  const exact = candidates.filter(
    (c) => c.title === sTitle && c.artist === sArtist && c.album === sAlbum
  );
  return exact.length === 1 ? exact[0] : null;
}

function tiebreakByDuration(candidates, srcDuration, maxToleranceSec, srcInfo = null) {
  if (candidates.length === 1) return { winner: candidates[0], tied: candidates };
  let tied = candidates;
  if (srcDuration > 0) {
    const withDur = candidates.filter((c) => c.duration > 0 && Math.abs(c.duration - srcDuration) <= maxToleranceSec);
    if (withDur.length === 1) {
      return { winner: withDur[0], tied: [withDur[0]] };
    }
    if (withDur.length >= 2) {
      const sorted = withDur.slice().sort((a, b) => Math.abs(a.duration - srcDuration) - Math.abs(b.duration - srcDuration));
      const bestDiff = Math.abs(sorted[0].duration - srcDuration);
      const secondDiff = Math.abs(sorted[1].duration - srcDuration);
      if (bestDiff < secondDiff) {
        return { winner: sorted[0], tied: [sorted[0]] };
      }
      tied = sorted.filter((c) => Math.abs(c.duration - srcDuration) === bestDiff);
    }
  }
  const rawWinner = tiebreakByRawStrings(tied, srcInfo);
  if (rawWinner) {
    return { winner: rawWinner, tied: [rawWinner] };
  }
  return { winner: null, tied };
}

function makeDualMapObject() {
  const obj = {};
  Object.defineProperties(obj, {
    get: { value(k) { return obj[k]; }, enumerable: false },
    set: { value(k, v) { obj[k] = v; return obj; }, enumerable: false },
    has: { value(k) { return Object.prototype.hasOwnProperty.call(obj, k); }, enumerable: false },
    size: { get() { return Object.keys(obj).length; }, enumerable: false },
  });
  return obj;
}

function candidateSummary(c) {
  return {
    id: c.id,
    title: c.title,
    artist: c.artist,
    album: c.album,
    duration: c.duration,
    folder: c.folder || '',
    folderPath: c.folderPath || c.folder || '',
    albumKey: c.albumKey || '',
  };
}

/**
 * Matches normalized sourceTracks against targetIndex using the 3-tier rules (most to least strict,
 * stopping at the first tier that finds candidates; uses duration as tiebreaker if 2+ candidates,
 * and marks AMBIGUOUS without guessing if still tied).
 */
export function matchTracks(sourceTracks, targetIndex, { canonicalArtistFn = (x) => x } = {}) {
  const map = makeDualMapObject();
  const unmatched = [];
  const ambiguous = [];
  const tierCounts = { 0: 0, 1: 0, 2: 0, 3: 0 };

  if (!sourceTracks || typeof sourceTracks !== 'object') {
    return { map, unmatched, ambiguous, tierCounts };
  }

  const entries = sourceTracks instanceof Map ? [...sourceTracks.entries()] : Object.entries(sourceTracks);

  for (const [rawSrcId, rawTrack] of entries) {
    const srcId = String(rawSrcId || '').trim();
    if (!srcId) continue;
    const tr = rawTrack || {};
    const title = cleanTrackField(tr.title, PLACEHOLDER_TITLE_RE);
    const artist = cleanTrackField(tr.artist, PLACEHOLDER_ARTIST_RE);
    const rawPa = cleanTrackField(tr.primaryArtist, PLACEHOLDER_ARTIST_RE);
    const primary = extractPrimaryArtist(artist || rawPa) || rawPa;
    const canonicalPrimary = canonicalArtistFn ? canonicalArtistFn(primary) : primary;
    const album = cleanTrackField(tr.album, PLACEHOLDER_ALBUM_RE);
    const duration = Math.max(0, Math.round(Number(tr.duration) || 0));

    const normTitle = releaseTitleKey(title);
    const normAlbum = releaseTitleKey(album);
    const normArtist = releaseTitleKey(primary);
    const normCanonicalArtist = releaseTitleKey(canonicalPrimary);
    const normFullArtist = releaseTitleKey(artist || primary);
    const artistKeys = [...new Set([normArtist, normCanonicalArtist].filter((k) => k && k !== 'various artists'))];

    const srcInfo = {
      srcId,
      title: title || cleanTrackField(tr.title, PLACEHOLDER_TITLE_RE) || '',
      rawTitle: String(tr.title || '').trim(),
      artist: artist || cleanTrackField(tr.artist, PLACEHOLDER_ARTIST_RE) || '',
      rawArtist: String(tr.artist || '').trim(),
      primaryArtist: primary,
      album: album || cleanTrackField(tr.album, PLACEHOLDER_ALBUM_RE) || '',
      rawAlbum: String(tr.album || '').trim(),
      year: Number(tr.year ?? tr.albumYear) || 0,
      duration,
      normTitle,
      normAlbum,
      normArtist,
      normCanonicalArtist,
      normFullArtist,
      artistKeys,
    };

    if (!normTitle || !targetIndex) {
      unmatched.push({
        srcId,
        title: srcInfo.title,
        artist: srcInfo.artist,
        primaryArtist: srcInfo.primaryArtist,
        album: srcInfo.album,
        duration: srcInfo.duration,
      });
      continue;
    }

    // ── Tier 0: relative path matching (exact full path first; shortened path only with title/duration check) ──
    if (targetIndex.byExactRelPath && targetIndex.normRelPath) {
      const rawPaths = [tr.path, srcId.includes('/') ? srcId : ''].filter(Boolean);
      const exactKeys = new Set();
      const shortKeys = new Set();
      for (const rp of rawPaths) {
        const n = targetIndex.normRelPath(rp);
        if (!n) continue;
        exactKeys.add(n);
        const slash = n.indexOf('/');
        if (slash > 0) shortKeys.add(n.slice(slash + 1));
      }
      const exactCandidates = [];
      const seenExact = new Set();
      for (const ek of exactKeys) {
        for (const c of targetIndex.byExactRelPath.get(ek) || []) {
          if (!seenExact.has(c.id)) {
            seenExact.add(c.id);
            exactCandidates.push(c);
          }
        }
      }
      if (exactCandidates.length === 1) {
        const hit = exactCandidates[0];
        map[srcId] = hit.id;
        tierCounts[0]++;
        continue;
      }
      if (exactCandidates.length === 0 && targetIndex.byShortRelPath) {
        const shortCandidates = [];
        const seenShort = new Set();
        const lookupKeys = new Set([...exactKeys, ...shortKeys]);
        for (const sk of lookupKeys) {
          for (const c of targetIndex.byShortRelPath.get(sk) || []) {
            if (!seenShort.has(c.id)) {
              seenShort.add(c.id);
              shortCandidates.push(c);
            }
          }
          for (const c of targetIndex.byExactRelPath.get(sk) || []) {
            if (!exactKeys.has(sk) && !seenShort.has(c.id)) {
              seenShort.add(c.id);
              shortCandidates.push(c);
            }
          }
        }
        if (shortCandidates.length === 1) {
          const hit = shortCandidates[0];
          const titleMatches = !!(srcInfo.normTitle && hit.normTitle && hit.normTitle === srcInfo.normTitle);
          const durationMatches = !!(srcInfo.duration > 0 && hit.duration > 0 && Math.abs(srcInfo.duration - hit.duration) <= 3);
          if (titleMatches || durationMatches) {
            map[srcId] = hit.id;
            tierCounts[0]++;
            continue;
          }
        }
      }
    }

    // ── Tier 1: normalized title + album + primary artist (+ duration within 3 s if both have it) ──
    if (normAlbum && artistKeys.length) {
      const seen = new Set();
      const rawCands = [];
      for (const ak of artistKeys) {
        const list = targetIndex.byTier1.get(`${normTitle}|${normAlbum}|${ak}`) || [];
        for (const c of list) {
          if (!seen.has(c.id)) { seen.add(c.id); rawCands.push(c); }
        }
      }
      const cands = rawCands.filter((c) => !(duration > 0 && c.duration > 0) || Math.abs(c.duration - duration) <= 3);
      if (cands.length === 1) {
        map[srcId] = cands[0].id;
        tierCounts[1]++;
        continue;
      }
      if (cands.length >= 2) {
        const { winner, tied } = tiebreakByDuration(cands, duration, 3, srcInfo);
        if (winner) {
          map[srcId] = winner.id;
          tierCounts[1]++;
        } else {
          ambiguous.push({
            srcId,
            title: srcInfo.title,
            artist: srcInfo.artist,
            primaryArtist: srcInfo.primaryArtist,
            album: srcInfo.album,
            duration: srcInfo.duration,
            tier: 1,
            candidates: tied.map(candidateSummary),
          });
        }
        continue;
      }
    }

    // ── Tier 2: normalized title + album (never matching two different artists' same-named tracks) ──
    if (normAlbum) {
      const rawCands = targetIndex.byTier2.get(`${normTitle}|${normAlbum}`) || [];
      const cands = rawCands.filter((c) => artistsCompatibleForTier2(srcInfo, c));
      if (cands.length === 1) {
        map[srcId] = cands[0].id;
        tierCounts[2]++;
        continue;
      }
      if (cands.length >= 2) {
        const { winner, tied } = tiebreakByDuration(cands, duration, 3, srcInfo);
        if (winner) {
          map[srcId] = winner.id;
          tierCounts[2]++;
        } else {
          ambiguous.push({
            srcId,
            title: srcInfo.title,
            artist: srcInfo.artist,
            primaryArtist: srcInfo.primaryArtist,
            album: srcInfo.album,
            duration: srcInfo.duration,
            tier: 2,
            candidates: tied.map(candidateSummary),
          });
        }
        continue;
      }
    }

    // ── Tier 3: normalized title + primary artist + duration within 2 s ──
    if (artistKeys.length && duration > 0) {
      const seen = new Set();
      const rawCands = [];
      for (const ak of artistKeys) {
        const list = targetIndex.byTier3.get(`${normTitle}|${ak}`) || [];
        for (const c of list) {
          if (!seen.has(c.id)) { seen.add(c.id); rawCands.push(c); }
        }
      }
      const cands = rawCands.filter((c) => c.duration > 0 && Math.abs(c.duration - duration) <= 2);
      if (cands.length === 1) {
        map[srcId] = cands[0].id;
        tierCounts[3]++;
        continue;
      }
      if (cands.length >= 2) {
        const { winner, tied } = tiebreakByDuration(cands, duration, 2, srcInfo);
        if (winner) {
          map[srcId] = winner.id;
          tierCounts[3]++;
        } else {
          ambiguous.push({
            srcId,
            title: srcInfo.title,
            artist: srcInfo.artist,
            primaryArtist: srcInfo.primaryArtist,
            album: srcInfo.album,
            duration: srcInfo.duration,
            tier: 3,
            candidates: tied.map(candidateSummary),
          });
        }
        continue;
      }
    }

    unmatched.push({
      srcId,
      title: srcInfo.title,
      artist: srcInfo.artist,
      primaryArtist: srcInfo.primaryArtist,
      album: srcInfo.album,
      duration: srcInfo.duration,
    });
  }

  return { map, unmatched, ambiguous, tierCounts };
}

function lookupMapId(map, srcId) {
  if (!map || !srcId) return null;
  if (map instanceof Map) return map.get(srcId) || null;
  return Object.prototype.hasOwnProperty.call(map, srcId) ? map[srcId] : null;
}

/**
 * Applies `map` (srcId -> targetId) to `normalized` (from normalizeSource), producing:
 * - `stateFragment`: ready to pass to `merge()` in state.js (with playEvents partitioned at the 430-day
 *   cutoff when `partitionArchives: true`, plus remapped stats, plays, firsts, history, trashedAlbums, tracksMeta).
 * - `recentEvents` & `archivedEvents` & `archivedByQuarter`: partitioned events at the 430-day cutoff.
 */
export function applyImport(
  normalized,
  map,
  targetIndex = null,
  { now = Date.now(), keepDays = KEEP_DAYS, partitionArchives = false, dropDefaultIds = null, canonicalArtistFn = (x) => x } = {}
) {
  const cutoff = now - keepDays * DAY_MS;
  const shouldDropDefault = typeof dropDefaultIds === 'boolean' ? dropDefaultIds : (partitionArchives || !isLocalMode());

  const srcAlbumPinToTargetPin = new Map();
  const srcFolderToTargetPin = new Map();
  const srcFolderToTargetFolder = new Map();
  const normAlbArtistToTargetPin = new Map();

  const resolveTrackId = (rawId, { forStats = false } = {}) => {
    const srcId = String(rawId || '').trim();
    if (!srcId) return null;
    if (isDefaultId(srcId)) {
      if (forStats || shouldDropDefault) return null;
      return srcId;
    }
    const targetId = lookupMapId(map, srcId);
    if (targetId) {
      if (isDefaultId(targetId) && (forStats || shouldDropDefault)) return null;
      return targetId;
    }
    return srcId;
  };

  const registerSourceAlbumMatch = (srcId, targetId, srcTrack = null) => {
    const targetTrack = targetIndex?.byId?.get(targetId);
    if (!targetTrack || !targetTrack.albumPinKey) return;
    const pinKey = targetTrack.albumPinKey;
    const targetFolder = targetTrack.folder || '';

    const tr = srcTrack || normalized.tracks?.[srcId];
    if (tr?.albumKey) {
      const srcPin = tr.albumKey.startsWith('a:') ? tr.albumKey : `a:${tr.albumKey}`;
      if (!srcAlbumPinToTargetPin.has(srcPin)) srcAlbumPinToTargetPin.set(srcPin, pinKey);
      const rawAkey = tr.albumKey.startsWith('a:') ? tr.albumKey.slice(2) : tr.albumKey;
      const bar = rawAkey.indexOf('|');
      if (bar > 0) {
        const sFolder = rawAkey.slice(0, bar);
        if (!srcFolderToTargetPin.has(sFolder)) srcFolderToTargetPin.set(sFolder, pinKey);
        if (targetFolder && !srcFolderToTargetFolder.has(sFolder)) srcFolderToTargetFolder.set(sFolder, targetFolder);
      }
    }

    if (srcId && srcId.includes('/')) {
      const folder = srcId.slice(0, srcId.lastIndexOf('/'));
      if (folder) {
        if (!srcFolderToTargetPin.has(folder)) srcFolderToTargetPin.set(folder, pinKey);
        if (targetFolder && !srcFolderToTargetFolder.has(folder)) srcFolderToTargetFolder.set(folder, targetFolder);
        if (tr?.album) {
          const derivedPin = `a:${folder}|${norm(tr.album)}`;
          if (!srcAlbumPinToTargetPin.has(derivedPin)) srcAlbumPinToTargetPin.set(derivedPin, pinKey);
        }
      }
      const pathMeta = metadataFromLocalPath(srcId);
      if (pathMeta?.folder) {
        if (!srcFolderToTargetPin.has(pathMeta.folder)) srcFolderToTargetPin.set(pathMeta.folder, pinKey);
        if (targetFolder && !srcFolderToTargetFolder.has(pathMeta.folder)) srcFolderToTargetFolder.set(pathMeta.folder, targetFolder);
        if (tr?.album || pathMeta.album) {
          const derivedPin = `a:${pathMeta.folder}|${norm(tr?.album || pathMeta.album)}`;
          if (!srcAlbumPinToTargetPin.has(derivedPin)) srcAlbumPinToTargetPin.set(derivedPin, pinKey);
        }
      }
    }

    if (tr) {
      const nAlb = releaseTitleKey(tr.album);
      const rawPa = extractPrimaryArtist(tr.artist || tr.primaryArtist);
      const nArt = releaseTitleKey(rawPa);
      const nCanonArt = canonicalArtistFn ? releaseTitleKey(canonicalArtistFn(rawPa)) : nArt;
      if (nAlb && nArt) {
        normAlbArtistToTargetPin.set(`${nAlb}|${nArt}`, pinKey);
      }
      if (nAlb && nCanonArt && nCanonArt !== nArt) {
        normAlbArtistToTargetPin.set(`${nAlb}|${nCanonArt}`, pinKey);
      }
    }
  };

  for (const [srcId, tr] of Object.entries(normalized.tracks || {})) {
    const targetId = lookupMapId(map, srcId);
    if (targetId) registerSourceAlbumMatch(srcId, targetId, tr);
  }

  for (const ev of normalized.events || []) {
    const targetId = lookupMapId(map, ev.trackId);
    if (!targetId) continue;
    registerSourceAlbumMatch(ev.trackId, targetId, ev);
    const targetTrack = targetIndex?.byId?.get(targetId);
    if (targetTrack?.albumPinKey && ev.from && ev.from.startsWith('a:')) {
      srcAlbumPinToTargetPin.set(ev.from, targetTrack.albumPinKey);
      const bar = ev.from.indexOf('|');
      if (bar > 2) {
        const sFolder = ev.from.slice(2, bar);
        srcFolderToTargetPin.set(sFolder, targetTrack.albumPinKey);
        if (targetTrack.folder) srcFolderToTargetFolder.set(sFolder, targetTrack.folder);
      }
    }
  }

  for (const [srcAkey, entry] of Object.entries(normalized.trashedAlbums || {})) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.trackIds)) continue;
    for (const oldTid of entry.trackIds) {
      const targetId = lookupMapId(map, oldTid);
      if (!targetId) continue;
      const targetTrack = targetIndex?.byId?.get(targetId);
      if (targetTrack?.albumPinKey) {
        const rawKey = String(entry.key || srcAkey || '').trim();
        if (rawKey) {
          const pin = rawKey.startsWith('a:') ? rawKey : `a:${rawKey}`;
          const bare = rawKey.startsWith('a:') ? rawKey.slice(2) : rawKey;
          srcAlbumPinToTargetPin.set(pin, targetTrack.albumPinKey);
          const bar = bare.indexOf('|');
          if (bar > 0) {
            srcFolderToTargetPin.set(bare.slice(0, bar), targetTrack.albumPinKey);
            if (targetTrack.folder) srcFolderToTargetFolder.set(bare.slice(0, bar), targetTrack.folder);
          }
        }
        break;
      }
    }
  }

  const resolveAlbumPinKey = (rawKey, { fallbackTitle = '', fallbackArtist = '' } = {}) => {
    const k = String(rawKey || '').trim();
    if (!k) return null;
    const withoutPrefix = k.startsWith('a:') ? k.slice(2) : k;
    const withPrefix = `a:${withoutPrefix}`;

    if (isDefaultId(withoutPrefix)) {
      return shouldDropDefault ? null : withPrefix;
    }
    if (targetIndex?.albumsByKey?.has(withoutPrefix)) {
      return withPrefix;
    }
    if (srcAlbumPinToTargetPin.has(withPrefix)) {
      return srcAlbumPinToTargetPin.get(withPrefix);
    }
    const bar = withoutPrefix.indexOf('|');
    const srcFolder = bar >= 0 ? withoutPrefix.slice(0, bar) : '';
    const rawSlug = bar >= 0 ? withoutPrefix.slice(bar + 1) : '';
    if (srcFolder && srcFolderToTargetFolder.has(srcFolder) && rawSlug) {
      const candKey = `${srcFolderToTargetFolder.get(srcFolder)}|${rawSlug}`;
      if (targetIndex?.albumsByKey?.has(candKey)) return `a:${candKey}`;
    }
    if (srcFolder && srcFolderToTargetPin.has(srcFolder)) {
      return srcFolderToTargetPin.get(srcFolder);
    }

    const albMeta = normalized.albums?.[withoutPrefix] || null;
    let titleCand = fallbackTitle || albMeta?.title || rawSlug || '';
    let artistCand = fallbackArtist || albMeta?.artist || '';
    if (!artistCand && srcFolder && srcFolder.includes('/')) {
      const pm = metadataFromLocalPath(`${srcFolder}/01.mp3`);
      if (pm?.artist) artistCand = pm.artist;
      if (!titleCand && pm?.album) titleCand = pm.album;
    }

    const nAlb = releaseTitleKey(titleCand);
    const rawPa = extractPrimaryArtist(artistCand);
    const nArt = releaseTitleKey(rawPa);
    const nCanonArt = canonicalArtistFn ? releaseTitleKey(canonicalArtistFn(rawPa)) : nArt;
    const artKeys = [...new Set([nArt, nCanonArt].filter(Boolean))];

    if (nAlb && artKeys.length) {
      for (const ak of artKeys) {
        if (normAlbArtistToTargetPin.has(`${nAlb}|${ak}`)) {
          return normAlbArtistToTargetPin.get(`${nAlb}|${ak}`);
        }
        const cands = targetIndex?.albumsByNormTitleArtist?.get(`${nAlb}|${ak}`) || [];
        if (cands.length === 1) return cands[0].pinKey;
      }
    }

    if (rawSlug) {
      const slugCands = targetIndex?.albumsByNormSlug?.get(norm(rawSlug)) || [];
      if (slugCands.length === 1) return slugCands[0].pinKey;
    }
    if (nAlb) {
      const titleCands = targetIndex?.albumsByNormTitle?.get(nAlb) || [];
      if (titleCands.length === 1) return titleCands[0].pinKey;
    }
    return null;
  };

  const resolveAlbumKey = (rawKey, opts = {}) => {
    const pin = resolveAlbumPinKey(rawKey, opts);
    if (!pin) return null;
    return pin.startsWith('a:') ? pin.slice(2) : pin;
  };

  const srcImportByPl = new Map();
  for (const [k, rec] of Object.entries(normalized.imports || {})) {
    if (rec && rec.pl) srcImportByPl.set(String(rec.pl), { ...rec, _mapKey: k });
  }
  const rekeyedPlMap = new Map();
  const rekeyedKeyMap = new Map();
  const unmatchedPlaylists = [];
  const remappedPlaylists = [];
  for (const p of normalized.playlists || []) {
    if (!p || typeof p !== 'object' || !p.id) continue;
    let destPlId = String(p.id);
    if (destPlId.startsWith('m3u-') && !p.deleted && targetIndex?.m3uByKey) {
      const srcImp = srcImportByPl.get(destPlId);
      const srcKey = srcImp?.key ? targetIndex.normRelPath(srcImp.key) : '';
      if (srcKey && targetIndex.m3uByKey.has(srcKey)) {
        const targetId = targetIndex.m3uByKey.get(srcKey);
        rekeyedPlMap.set(destPlId, targetId);
        rekeyedKeyMap.set(destPlId, srcKey);
        destPlId = targetId;
      } else if (targetIndex.m3uByBaseName && targetIndex.normM3uBase) {
        const base = targetIndex.normM3uBase(p.name || srcImp?.name || '');
        const cands = base ? (targetIndex.m3uByBaseName.get(base) || []) : [];
        if (cands.length === 1) {
          rekeyedPlMap.set(destPlId, cands[0].canonicalId);
          rekeyedKeyMap.set(destPlId, cands[0].key);
          destPlId = cands[0].canonicalId;
        } else {
          unmatchedPlaylists.push({ id: destPlId, name: String(p.name || 'Untitled playlist'), reason: cands.length > 1 ? 'multiple' : 'none' });
        }
      }
    }
    const rawTracks = Array.isArray(p.tracks) ? p.tracks : [];
    const newTracks = [];
    if (!p.deleted) {
      for (const oldTid of rawTracks) {
        const destId = resolveTrackId(oldTid);
        if (destId) newTracks.push(destId);
      }
    }
    remappedPlaylists.push({
      ...p,
      id: destPlId,
      name: String(p.name || 'Untitled playlist'),
      tracks: p.deleted ? [] : newTracks,
      created: Number(p.created) || 0,
      updated: Number(p.updated) || 0,
      ...(p.deleted ? { deleted: true } : {}),
    });
  }
  const remappedImports = {};
  for (const [k, rec] of Object.entries(normalized.imports || {})) {
    if (!rec || typeof rec !== 'object') continue;
    const oldPl = String(rec.pl || '');
    const newPl = rekeyedPlMap.get(oldPl) || oldPl;
    const newKey = rekeyedKeyMap.get(oldPl) || rec.key || k;
    remappedImports[newKey] = { ...rec, pl: newPl, key: newKey, adoptMtime: true };
  }

  const remappedEvents = [];
  const recentEvents = [];
  const archivedEvents = [];
  const archivedByQuarter = {};
  let matchedEventCount = 0;
  let unmatchedEventCount = 0;

  const earliestPlayByTargetPin = new Map();
  const latestPlayByTargetPin = new Map();

  for (const ev of normalized.events || []) {
    const srcId = ev.trackId;
    if (isDefaultId(srcId)) continue;
    const targetId = lookupMapId(map, srcId);
    if (targetId && isDefaultId(targetId)) continue;
    const destId = targetId || srcId;
    if (targetId) matchedEventCount++;
    else unmatchedEventCount++;

    let destFrom = ev.from || '';
    if (destFrom.startsWith('a:')) {
      if (destFrom.startsWith('a:default:')) {
        if (shouldDropDefault) destFrom = '';
      } else {
        const targetTrack = targetId ? targetIndex?.byId?.get(targetId) : null;
        const resolvedPin = resolveAlbumPinKey(destFrom) || targetTrack?.albumPinKey || null;
        if (resolvedPin) destFrom = resolvedPin;
      }
    } else if (destFrom.startsWith('p:')) {
      const oldPid = destFrom.slice(2);
      const newPid = rekeyedPlMap.get(oldPid);
      if (newPid) destFrom = `p:${newPid}`;
    }

    const remappedEv = {
      ...ev,
      trackId: destId,
      ...(destFrom !== (ev.from || '') ? { from: destFrom } : {}),
    };
    remappedEvents.push(remappedEv);

    if ((remappedEv.t || 0) > 0 && remappedEv.t < cutoff) {
      archivedEvents.push(remappedEv);
      const q = quarterKeyOfEvent(remappedEv);
      (archivedByQuarter[q] ||= []).push(remappedEv);
    } else {
      recentEvents.push(remappedEv);
    }

    if (targetId && remappedEv.counted && remappedEv.t > 0) {
      const targetTrack = targetIndex?.byId?.get(targetId);
      const pinKey = targetTrack?.albumPinKey;
      if (pinKey && !pinKey.startsWith('a:default:')) {
        const prevMin = earliestPlayByTargetPin.get(pinKey) || 0;
        if (!prevMin || remappedEv.t < prevMin) earliestPlayByTargetPin.set(pinKey, remappedEv.t);
        const prevMax = latestPlayByTargetPin.get(pinKey) || 0;
        if (remappedEv.t > prevMax) latestPlayByTargetPin.set(pinKey, remappedEv.t);
      }
    }
  }

  const remappedStats = {};
  for (const [srcId, st] of Object.entries(normalized.stats || {})) {
    if (!st || typeof st !== 'object' || isDefaultId(srcId)) continue;
    const c = Math.max(0, Number(st.c) || 0);
    const l = Math.max(0, Number(st.l) || 0);
    if (c === 0 && l === 0) continue;
    const targetId = lookupMapId(map, srcId);
    if (targetId && isDefaultId(targetId)) continue;
    const destId = targetId || srcId;
    const cur = remappedStats[destId];
    remappedStats[destId] = cur ? { c: Math.max(cur.c, c), l: Math.max(cur.l, l) } : { c, l };

    if (targetId && c > 0 && l > 0) {
      const targetTrack = targetIndex?.byId?.get(targetId);
      const pinKey = targetTrack?.albumPinKey;
      if (pinKey && !pinKey.startsWith('a:default:')) {
        const prevMin = earliestPlayByTargetPin.get(pinKey) || 0;
        if (!prevMin || l < prevMin) earliestPlayByTargetPin.set(pinKey, l);
        const prevMax = latestPlayByTargetPin.get(pinKey) || 0;
        if (l > prevMax) latestPlayByTargetPin.set(pinKey, l);
      }
    }
  }

  const remappedPlays = {};
  for (const [srcId, days] of Object.entries(normalized.dailyPlays || {})) {
    if (!days || typeof days !== 'object' || isDefaultId(srcId)) continue;
    const targetId = lookupMapId(map, srcId);
    if (targetId && isDefaultId(targetId)) continue;
    const destId = targetId || srcId;
    const dest = (remappedPlays[destId] ||= {});
    for (const [d, n] of Object.entries(days)) {
      const cnt = Math.max(0, Number(n) || 0);
      if (cnt > (dest[d] || 0)) dest[d] = cnt;
    }
  }

  const remappedFavorites = {};
  for (const [srcId, ts] of Object.entries(normalized.favorites || {})) {
    const n = Number(ts) || 0;
    if (!n) continue;
    const destId = resolveTrackId(srcId);
    if (!destId) continue;
    if (Math.abs(n) > Math.abs(remappedFavorites[destId] || 0)) {
      remappedFavorites[destId] = n;
    }
  }

  const remappedPins = {};
  for (const [srcPin, ts] of Object.entries(normalized.pins || {})) {
    const n = Number(ts) || 0;
    if (!n || !srcPin) continue;
    let destPin = null;
    if (srcPin.startsWith('p:')) {
      const oldPid = srcPin.slice(2);
      destPin = `p:${rekeyedPlMap.get(oldPid) || oldPid}`;
    } else if (srcPin.startsWith('a:')) {
      destPin = resolveAlbumPinKey(srcPin);
    } else if (isDefaultId(srcPin)) {
      destPin = shouldDropDefault ? null : `a:${srcPin}`;
    } else {
      destPin = resolveAlbumPinKey(`a:${srcPin}`);
    }
    if (!destPin) continue;
    if (Math.abs(n) > Math.abs(remappedPins[destPin] || 0)) {
      remappedPins[destPin] = n;
    }
  }

  const remappedArtistLinks = { merges: {}, extra: {}, dismissed: {} };
  const srcAL = normalized.artistLinks || {};
  for (const [aliasKey, r] of Object.entries(srcAL.merges || {})) {
    if (!aliasKey || !r || typeof r !== 'object') continue;
    const cur = remappedArtistLinks.merges[aliasKey];
    if (!cur || (Number(r.t) || 0) > (Number(cur.t) || 0)) {
      remappedArtistLinks.merges[aliasKey] = { ...r, t: Number(r.t) || 0 };
    }
  }
  for (const [srcAkey, artistsObj] of Object.entries(srcAL.extra || {})) {
    if (!srcAkey || !artistsObj || typeof artistsObj !== 'object') continue;
    const destAkey = resolveAlbumKey(srcAkey);
    if (!destAkey) continue;
    const destMap = (remappedArtistLinks.extra[destAkey] ||= {});
    for (const [artKey, r] of Object.entries(artistsObj)) {
      if (!artKey || !r || typeof r !== 'object') continue;
      const cur = destMap[artKey];
      if (!cur || (Number(r.t) || 0) > (Number(cur.t) || 0)) {
        destMap[artKey] = { ...r, t: Number(r.t) || 0 };
      }
    }
  }
  for (const [suggId, r] of Object.entries(srcAL.dismissed || {})) {
    if (!suggId || !r || typeof r !== 'object') continue;
    let destSuggId = suggId;
    if (suggId.startsWith('l:')) {
      const body = suggId.slice(2);
      const lastBar = body.lastIndexOf('|');
      if (lastBar <= 0) continue;
      const srcAkey = body.slice(0, lastBar);
      const targetArtistKey = body.slice(lastBar + 1);
      const destAkey = resolveAlbumKey(srcAkey, { fallbackArtist: targetArtistKey });
      if (!destAkey) continue;
      destSuggId = `l:${destAkey}|${targetArtistKey}`;
    }
    const cur = remappedArtistLinks.dismissed[destSuggId];
    if (!cur || (Number(r.t) || 0) > (Number(cur.t) || 0)) {
      remappedArtistLinks.dismissed[destSuggId] = { ...r, t: Number(r.t) || 0 };
    }
  }

  const remappedDismissedReleases = {};
  for (const [k, r] of Object.entries(normalized.dismissedReleases || {})) {
    if (!k || !r || typeof r !== 'object') continue;
    const cur = remappedDismissedReleases[k];
    if (!cur || (Number(r.t) || 0) > (Number(cur.t) || 0)) {
      remappedDismissedReleases[k] = { ...r, t: Number(r.t) || 0 };
    }
  }

  const remappedFirsts = {};
  for (const [srcKey, ts] of Object.entries(normalized.firsts || {})) {
    const n = Number(ts) || 0;
    if (!(n > 0)) continue;
    if (String(srcKey).startsWith('a:default:') || isDefaultId(srcKey)) continue;
    const targetPinKey = resolveAlbumPinKey(srcKey);
    if (!targetPinKey || targetPinKey.startsWith('a:default:')) continue;
    if (!remappedFirsts[targetPinKey] || n < remappedFirsts[targetPinKey]) {
      remappedFirsts[targetPinKey] = n;
    }
  }
  for (const [pinKey, minT] of earliestPlayByTargetPin) {
    if (minT > 0 && !pinKey.startsWith('a:default:') && (!remappedFirsts[pinKey] || minT < remappedFirsts[pinKey])) {
      remappedFirsts[pinKey] = minT;
    }
  }

  const remappedThawed = {};
  for (const [srcKey, ts] of Object.entries(normalized.thawed || {})) {
    const n = Number(ts) || 0;
    if (!(n > 0)) continue;
    if (String(srcKey).startsWith('a:default:') || isDefaultId(srcKey)) continue;
    const targetPinKey = resolveAlbumPinKey(srcKey);
    if (!targetPinKey || targetPinKey.startsWith('a:default:')) continue;
    if (!remappedThawed[targetPinKey] || n > remappedThawed[targetPinKey]) {
      remappedThawed[targetPinKey] = n;
    }
  }

  const remappedRescued = {};
  for (const [srcKey, ts] of Object.entries(normalized.rescued || {})) {
    const n = Number(ts) || 0;
    if (!(n > 0)) continue;
    if (String(srcKey).startsWith('a:default:') || isDefaultId(srcKey)) continue;
    const targetPinKey = resolveAlbumPinKey(srcKey);
    if (!targetPinKey || targetPinKey.startsWith('a:default:')) continue;
    if (!remappedRescued[targetPinKey] || n < remappedRescued[targetPinKey]) {
      remappedRescued[targetPinKey] = n;
    }
  }

  const hasSourceHistory = Object.keys(normalized.history || {}).length > 0;
  const remappedHistory = {};
  for (const [srcKey, ts] of Object.entries(normalized.history || {})) {
    const n = Number(ts) || 0;
    if (!(n > 0) || !srcKey) continue;
    if (srcKey.startsWith('a:')) {
      if (srcKey.startsWith('a:default:')) continue;
      const targetPinKey = resolveAlbumPinKey(srcKey);
      if (!targetPinKey || targetPinKey.startsWith('a:default:')) continue;
      if (!remappedHistory[targetPinKey] || n > remappedHistory[targetPinKey]) {
        remappedHistory[targetPinKey] = n;
      }
    } else if (srcKey.startsWith('p:')) {
      const oldPid = srcKey.slice(2);
      const destKey = `p:${rekeyedPlMap.get(oldPid) || oldPid}`;
      if (!remappedHistory[destKey] || n > remappedHistory[destKey]) {
        remappedHistory[destKey] = n;
      }
    } else if (!isDefaultId(srcKey)) {
      if (!remappedHistory[srcKey] || n > remappedHistory[srcKey]) {
        remappedHistory[srcKey] = n;
      }
    }
  }
  if (!hasSourceHistory) {
    for (const ev of remappedEvents) {
      if (!ev?.counted || !(ev.t > 0)) continue;
      if (ev.from && !ev.from.startsWith('a:default:') && !isDefaultId(ev.from)) {
        if (!remappedHistory[ev.from] || ev.t > remappedHistory[ev.from]) {
          remappedHistory[ev.from] = ev.t;
        }
      }
    }
    if (!Object.keys(remappedHistory).length) {
      for (const [pinKey, maxT] of latestPlayByTargetPin) {
        if (maxT > 0 && !pinKey.startsWith('a:default:') && (!remappedHistory[pinKey] || maxT > remappedHistory[pinKey])) {
          remappedHistory[pinKey] = maxT;
        }
      }
    }
  }

  const remappedTrashedAlbums = {};
  for (const [srcAkey, entry] of Object.entries(normalized.trashedAlbums || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const rawKey = String(entry.key || srcAkey || '').trim();
    const rawTids = Array.isArray(entry.trackIds) ? entry.trackIds : [];
    const hasDefaultKey = isDefaultId(rawKey) || rawKey.startsWith('a:default:') || isDefaultId(entry.folderId || '');
    const allDefaultTids = rawTids.length > 0 && rawTids.every((tid) => isDefaultId(tid));
    if (shouldDropDefault && (hasDefaultKey || allDefaultTids)) continue;

    const newTids = [];
    let matchedTargetAlbumKey = '';
    let matchedTargetFolder = '';
    let matchedTargetArt = '';
    for (const oldTid of rawTids) {
      const destId = resolveTrackId(oldTid);
      if (!destId) continue;
      if (!newTids.includes(destId)) newTids.push(destId);
      const targetId = lookupMapId(map, oldTid);
      if (targetId && !matchedTargetAlbumKey) {
        const targetTrack = targetIndex?.byId?.get(targetId);
        if (targetTrack?.albumKey) {
          matchedTargetAlbumKey = targetTrack.albumKey;
          matchedTargetFolder = targetTrack.folder || '';
          const albRec = targetIndex?.albumsByKey?.get(matchedTargetAlbumKey);
          if (albRec?.art) matchedTargetArt = albRec.art;
        }
      }
    }
    if (!matchedTargetAlbumKey) {
      const resolvedAkey = resolveAlbumKey(rawKey, {
        fallbackTitle: entry.title || '',
        fallbackArtist: entry.artist || entry.rawArtist || '',
      });
      if (resolvedAkey) {
        matchedTargetAlbumKey = resolvedAkey;
        const albRec = targetIndex?.albumsByKey?.get(matchedTargetAlbumKey);
        if (albRec?.folder) matchedTargetFolder = albRec.folder;
        if (albRec?.art) matchedTargetArt = albRec.art;
      }
    }
    const destAkey = matchedTargetAlbumKey || rawKey;
    if (!destAkey || (shouldDropDefault && isDefaultId(destAkey))) continue;
    const prev = remappedTrashedAlbums[destAkey];
    if (!prev || (Number(entry.t) || 0) > (Number(prev.t) || 0)) {
      remappedTrashedAlbums[destAkey] = {
        ...entry,
        key: destAkey,
        trackIds: newTids,
        ...(matchedTargetFolder ? { folderId: matchedTargetFolder } : {}),
        ...(matchedTargetArt ? { art: matchedTargetArt } : {}),
      };
    }
  }

  const remappedTracksMeta = {};
  for (const [srcId, tr] of Object.entries(normalized.tracks || {})) {
    if (!tr || typeof tr !== 'object' || isDefaultId(srcId)) continue;
    const targetId = lookupMapId(map, srcId);
    if (targetId && isDefaultId(targetId)) continue;
    const meta = {
      title: tr.title || (targetId ? '' : 'Unknown Title (Removed Track)'),
      artist: tr.artist || tr.primaryArtist || (targetId ? '' : 'Unknown Artist'),
      album: tr.album || (targetId ? '' : 'Unknown Album'),
      year: Number(tr.year) || 0,
      duration: Math.max(0, Math.round(Number(tr.duration) || 0)),
    };
    if (targetId) {
      if (meta.title || meta.artist || meta.album) remappedTracksMeta[targetId] = meta;
    } else {
      remappedTracksMeta[srcId] = meta;
    }
  }

  const remapShuffle = (s) => {
    if (!s || !Array.isArray(s.ids) || !(s.t > 0)) return null;
    const ids = [];
    for (const oldTid of s.ids) {
      const destId = resolveTrackId(oldTid);
      if (destId && !isDefaultId(destId)) ids.push(destId);
    }
    if (!ids.length) return null;
    return { ids, label: String(s.label || ''), t: Number(s.t) || 0 };
  };
  const remappedShuffle = remapShuffle(normalized.shuffle);
  const remappedDecks = {};
  for (const d of ['a', 'b']) {
    const rs = remapShuffle(normalized.decks?.[d]?.shuffle);
    if (rs) remappedDecks[d] = { shuffle: rs };
  }
  if (remappedShuffle && !remappedDecks.a) remappedDecks.a = { shuffle: remappedShuffle };

  const stateFragment = {
    playlists: remappedPlaylists,
    ...(Object.keys(remappedImports).length ? { imports: remappedImports } : {}),
    favorites: remappedFavorites,
    pins: remappedPins,
    stats: remappedStats,
    plays: remappedPlays,
    ...(normalized.playsSeed > 0 ? { playsSeed: normalized.playsSeed } : {}),
    playEvents: partitionArchives ? recentEvents : remappedEvents,
    firsts: remappedFirsts,
    thawed: remappedThawed,
    rescued: remappedRescued,
    history: remappedHistory,
    ...(remappedShuffle ? { shuffle: remappedShuffle } : {}),
    ...(Object.keys(remappedDecks).length ? { decks: remappedDecks } : {}),
    artistLinks: remappedArtistLinks,
    dismissedReleases: remappedDismissedReleases,
    trashedAlbums: remappedTrashedAlbums,
    tracksMeta: remappedTracksMeta,
  };

  return {
    stateFragment,
    state: stateFragment,
    unmatchedPlaylists,
    allEvents: remappedEvents,
    recentEvents,
    archivedEvents,
    archivedByQuarter,
    matchedEventCount,
    unmatchedEventCount,
  };
}

/**
 * Computes play counts per source track ID across normalized events and stats.
 */
export function countPlaysBySourceTrack(normalized) {
  const counts = new Map();
  const eventCounts = new Map();
  for (const ev of normalized?.events || []) {
    if (!ev?.trackId) continue;
    eventCounts.set(ev.trackId, (eventCounts.get(ev.trackId) || 0) + 1);
  }
  for (const [tid, n] of eventCounts) counts.set(tid, n);
  for (const [tid, st] of Object.entries(normalized?.stats || {})) {
    const c = Math.max(0, Number(st?.c) || 0);
    if (c > (counts.get(tid) || 0)) counts.set(tid, c);
  }
  for (const [tid, days] of Object.entries(normalized?.dailyPlays || {})) {
    if (!days || typeof days !== 'object') continue;
    let sum = 0;
    for (const v of Object.values(days)) sum += Math.max(0, Number(v) || 0);
    if (sum > (counts.get(tid) || 0)) counts.set(tid, sum);
  }
  return counts;
}

// ── Problem Classification, Nearest-Candidate Lookup & Actionable Grouping (v105) ──

export const REASON_CODES = [
  'DUPLICATE_IN_LIBRARY',
  'VERSION_VARIANT',
  'ARTIST_VARIANT',
  'IDENTICAL_COPIES',
  'ALBUM_NOT_IN_LIBRARY',
  'ALBUM_PARTLY_PRESENT',
  'NEAR_MISS',
  'BAD_SOURCE_TAGS',
  'NO_DETAILS',
  'OTHER',
];

const FIXABLE_REASONS = new Set([
  'DUPLICATE_IN_LIBRARY',
  'ALBUM_NOT_IN_LIBRARY',
  'ALBUM_PARTLY_PRESENT',
  'NEAR_MISS',
  'OTHER',
]);

const VERSION_TAG_RE = /\([^)]*(?:instrumental|vocal|radio\s*edit|edit|live|remaster(?:ed)?|acoustic|demo|remix|mix|clean|explicit|deluxe|expanded|reprise|intro|outro|interlude|prelude|part\s*\d+|pt\.?\s*\d+|version|mono|stereo|bonus|dub|acapella|a\s*cappella)[^)]*\)|\[[^\]]*(?:instrumental|vocal|radio\s*edit|edit|live|remaster(?:ed)?|acoustic|demo|remix|mix|clean|explicit|deluxe|expanded|reprise|intro|outro|interlude|prelude|part\s*\d+|pt\.?\s*\d+|version|mono|stereo|bonus|dub|acapella|a\s*cappella)[^\]]*\]/i;
const ANY_BRACKET_RE = /\([^)]+\)|\[[^\]]+\]/g;
const BAD_ARTIST_TAG_RE = /^(?:music[\s_-]*\d{0,4}|archive(?:[\s_-]*\d{0,4})?)$/i;
const BAD_TOKEN_TAG_RE = /-\d{3}\b|\b(?:mp3|flac|m4a|wav|ogg)\b/i;
const AUDIO_EXT_TITLE_RE = /\.(?:mp3|mp2|m4a|m4b|mp4|aac|flac|ogg|oga|opus|wav|webm|aif|aiff)$/i;

export function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const v0 = new Int32Array(t.length + 1);
  const v1 = new Int32Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) v0[j] = j;
  for (let i = 0; i < s.length; i++) {
    v1[0] = i + 1;
    const sc = s.charCodeAt(i);
    for (let j = 0; j < t.length; j++) {
      const cost = sc === t.charCodeAt(j) ? 0 : 1;
      v1[j + 1] = Math.min(v1[j] + 1, v0[j + 1] + 1, v0[j] + cost);
    }
    for (let j = 0; j <= t.length; j++) v0[j] = v1[j];
  }
  return v0[t.length];
}

// Normalized title similarity in [0, 1] combining Levenshtein similarity and normalized token overlap.
export function titleSimilarity(titleA, titleB) {
  const a = releaseTitleKey(titleA);
  const b = releaseTitleKey(titleB);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const maxLen = Math.max(a.length, b.length);
  const levSim = maxLen > 0 ? Math.max(0, 1 - levenshteinDistance(a, b) / maxLen) : 0;

  const wordsA = [...new Set(a.split(' ').filter(Boolean))];
  const wordsB = [...new Set(b.split(' ').filter(Boolean))];
  let inter = 0;
  const setB = new Set(wordsB);
  for (const w of wordsA) if (setB.has(w)) inter++;
  const diceSim = (wordsA.length + wordsB.length) > 0
    ? (2 * inter) / (wordsA.length + wordsB.length)
    : 0;

  return Math.max(levSim, diceSim);
}

function formatCandidateDisplay(c) {
  if (!c) return '';
  const parts = [c.artist, c.album, c.title].map((x) => String(x || '').trim()).filter(Boolean);
  return parts.join(' — ');
}

function candidateFolderDisplay(c) {
  if (!c) return '';
  return String(c.folderPath || c.folder || (c.id && String(c.id).includes('/') ? String(c.id).slice(0, String(c.id).lastIndexOf('/')) : '') || '').trim();
}

function detectBadSourceTagDetail(item) {
  const rawTitle = decodeEntities(item.title || '').trim();
  const rawArtist = decodeEntities(item.artist || item.primaryArtist || '').trim();
  const rawAlbum = decodeEntities(item.album || '').trim();

  if (rawArtist && (BAD_ARTIST_TAG_RE.test(rawArtist) || BAD_TOKEN_TAG_RE.test(rawArtist))) {
    return `artist: '${rawArtist}'`;
  }
  if (rawTitle && AUDIO_EXT_TITLE_RE.test(rawTitle)) {
    return `title: '${rawTitle}'`;
  }
  if (rawAlbum && (BAD_ARTIST_TAG_RE.test(rawAlbum) || /-\d{3}\b/.test(rawAlbum))) {
    return `album: '${rawAlbum}'`;
  }
  return '';
}

function classifyAmbiguousItem(item) {
  const cands = Array.isArray(item.candidates) ? item.candidates : [];
  const srcTitle = decodeEntities(item.title || '').trim();
  const srcArtist = decodeEntities(item.artist || item.primaryArtist || '').trim();

  const folders = [...new Set(cands.map(candidateFolderDisplay).filter(Boolean))];
  const rawTitles = [...new Set(cands.map((c) => decodeEntities(c.title || '').trim()).filter(Boolean))];
  const rawArtists = [...new Set(cands.map((c) => decodeEntities(c.artist || '').trim()).filter(Boolean))];

  // Check if candidates differ by a bracketed version tag (e.g. Instrumental, Radio Edit, Live, Remastered)
  const bracketSignature = (s) => (String(s || '').match(ANY_BRACKET_RE) || []).map((x) => x.toLowerCase()).join('|');
  const candBracketSigs = new Set(cands.map((c) => bracketSignature(c.title)));
  const anyVersionTag = VERSION_TAG_RE.test(srcTitle) || cands.some((c) => VERSION_TAG_RE.test(c.title || ''));
  if (rawTitles.length >= 2 && (anyVersionTag || candBracketSigs.size >= 2)) {
    return {
      reason: 'VERSION_VARIANT',
      plainReason: 'Multiple versions of this song (such as vocal and instrumental or edit variants) share the same base title and length.',
      suggestedFix: "Crate can't tell the vocal and instrumental versions apart. Pending an update to the matcher, nothing needs doing on your side.",
      closestCandidate: formatCandidateDisplay(cands[0]),
      closestCandidateFolder: folders.join(' | '),
      folders,
    };
  }

  // Check if candidates differ only by featured-artist / collaboration credit text
  if (rawArtists.length >= 2 && (rawTitles.length <= 1 || folders.length <= 1 || rawArtists.some((a) => a !== srcArtist))) {
    const sameBaseTitle = new Set(cands.map((c) => releaseTitleKey(c.title))).size <= 1;
    if (sameBaseTitle && folders.length <= 1) {
      return {
        reason: 'ARTIST_VARIANT',
        plainReason: `Multiple tracks match with different artist or collaboration text (${rawArtists.slice(0, 3).map((a) => `'${a}'`).join(' vs. ')}).`,
        suggestedFix: "Crate can't tell these featured-artist or collaboration credit variants apart. Pending an update to the matcher, nothing needs doing on your side.",
        closestCandidate: formatCandidateDisplay(cands[0]),
        closestCandidateFolder: folders.join(' | '),
        folders,
      };
    }
    // Even across different folders (e.g. a single vs collaboration album), if raw artists differ like "Blanca" vs "Blanca and Yandel"
    const normPrimarySet = new Set(cands.map((c) => norm(c.artist)));
    if (normPrimarySet.size >= 2) {
      return {
        reason: 'ARTIST_VARIANT',
        plainReason: `Multiple tracks match with different artist or collaboration text (${rawArtists.slice(0, 3).map((a) => `'${a}'`).join(' vs. ')}).`,
        suggestedFix: "Crate can't tell these featured-artist or collaboration credit variants apart. Pending an update to the matcher, nothing needs doing on your side.",
        closestCandidate: formatCandidateDisplay(cands[0]),
        closestCandidateFolder: folders.join(' | '),
        folders,
      };
    }
  }

  // Check if candidates live in different folders (duplicate album/song copies in library)
  if (folders.length >= 2 && (cands.length === folders.length || cands.length === 2)) {
    const folderList = folders.join(' and ');
    return {
      reason: 'DUPLICATE_IN_LIBRARY',
      plainReason: `This album or song exists twice in your library (${folderList}).`,
      suggestedFix: `This album/song exists twice in your library (${folderList}). Delete or move one copy, then rescan. Crate will re-match automatically.`,
      closestCandidate: formatCandidateDisplay(cands[0]),
      closestCandidateFolder: folders.join(' | '),
      folders,
    };
  }

  // 3+ candidates with the same title, album, and duration (or 2+ identical copies in the same folder)
  if (cands.length >= 3 || folders.length <= 1) {
    return {
      reason: 'IDENTICAL_COPIES',
      plainReason: `${cands.length} identical-length copies of this track exist on the same album.`,
      suggestedFix: "These can't be told apart; safe to ignore.",
      closestCandidate: formatCandidateDisplay(cands[0]),
      closestCandidateFolder: folders.join(' | '),
      folders,
    };
  }

  const folderList = folders.join(' and ');
  return {
    reason: 'DUPLICATE_IN_LIBRARY',
    plainReason: `This album or song exists in multiple folders in your library (${folderList}).`,
    suggestedFix: `This album/song exists twice in your library (${folderList}). Delete or move one copy, then rescan. Crate will re-match automatically.`,
    closestCandidate: formatCandidateDisplay(cands[0]),
    closestCandidateFolder: folders.join(' | '),
    folders,
  };
}

function findClosestInAlbum(src, albumTracks, matchedTargetIds) {
  if (!Array.isArray(albumTracks) || !albumTracks.length) return null;
  const srcDur = Number(src.duration) || 0;
  let best = null;
  let bestScore = -1;

  for (const cand of albumTracks) {
    const sim = titleSimilarity(src.title, cand.title);
    const unmatchedBonus = matchedTargetIds && !matchedTargetIds.has(cand.id) ? 0.08 : 0;
    const durBonus = (srcDur > 0 && cand.duration > 0)
      ? Math.max(0, 0.25 * (1 - Math.min(30, Math.abs(srcDur - cand.duration)) / 30))
      : 0;
    const score = sim + unmatchedBonus + durBonus;
    if (score > bestScore) {
      bestScore = score;
      best = { cand, sim };
    }
  }
  return best;
}

function findBestNearMiss(src, targetIndex) {
  if (!targetIndex || !src.title) return null;
  const normAlbum = releaseTitleKey(src.album);
  const primary = extractPrimaryArtist(src.artist || src.primaryArtist);
  const normArtist = releaseTitleKey(primary);

  const pool = [];
  const seen = new Set();
  if (normAlbum && targetIndex.byAlbum?.has(normAlbum)) {
    for (const c of targetIndex.byAlbum.get(normAlbum)) {
      if (!seen.has(c.id)) { seen.add(c.id); pool.push(c); }
    }
  }
  if (normArtist && targetIndex.byArtist?.has(normArtist)) {
    for (const c of targetIndex.byArtist.get(normArtist)) {
      if (!seen.has(c.id)) { seen.add(c.id); pool.push(c); }
    }
  }

  let best = null;
  let bestSim = 0;
  const srcDur = Number(src.duration) || 0;

  for (const cand of pool) {
    const sim = titleSimilarity(src.title, cand.title);
    if (sim < 0.8) continue;
    const durTie = (srcDur > 0 && cand.duration > 0)
      ? Math.max(0, 0.02 * (1 - Math.min(30, Math.abs(srcDur - cand.duration)) / 30))
      : 0;
    const score = sim + durTie;
    if (score > bestSim) {
      bestSim = score;
      best = { cand, sim };
    }
  }
  return best;
}

function computePriority(reason, plays) {
  if (!FIXABLE_REASONS.has(reason)) return 'LOW';
  if (plays >= 5) return 'HIGH';
  return 'MEDIUM';
}

const PRIORITY_RANK = { HIGH: 0, MEDIUM: 1, LOW: 2 };

/**
 * Pure classification and grouping engine for unmatched and ambiguous songs.
 * Gives every unmatched/ambiguous song exactly one reason code, finds the nearest candidate
 * and folder path where applicable, groups songs by (reason, album), assigns HIGH / MEDIUM / LOW
 * priority, and sorts groups HIGH first, then by plays descending.
 */
export function classifyUnmatched(unmatched = [], ambiguous = [], targetIndex = null, normalized = null) {
  const playsByTrack = countPlaysBySourceTrack(normalized);

  // Determine which source albums had at least one matched track, and which target track IDs were matched
  const unmSet = new Set((unmatched || []).map((u) => u?.srcId).filter(Boolean));
  const ambSet = new Set((ambiguous || []).map((a) => a?.srcId).filter(Boolean));
  const matchedSourceAlbums = new Set();
  const matchedTargetIds = new Set();

  for (const [srcId, tr] of Object.entries(normalized?.tracks || {})) {
    if (unmSet.has(srcId) || ambSet.has(srcId)) continue;
    const nAlb = releaseTitleKey(tr?.album);
    if (nAlb) matchedSourceAlbums.add(nAlb);
  }

  const classifiedItems = [];

  // 1. Classify ambiguous tracks
  for (const item of ambiguous || []) {
    if (!item) continue;
    const plays = playsByTrack.get(item.srcId) || 0;
    const info = classifyAmbiguousItem(item);
    const albumLabel = cleanTrackField(item.album, PLACEHOLDER_ALBUM_RE) || 'Unknown album';
    const artistLabel = cleanTrackField(item.artist || item.primaryArtist, PLACEHOLDER_ARTIST_RE) || 'Unknown artist';
    const groupAlbumKey = releaseTitleKey(albumLabel) || releaseTitleKey(artistLabel) || 'unknown';

    classifiedItems.push({
      status: 'ambiguous',
      srcId: item.srcId,
      title: cleanTrackField(item.title, PLACEHOLDER_TITLE_RE) || item.title || '',
      artist: artistLabel,
      album: albumLabel,
      plays,
      duration: Number(item.duration) || 0,
      tier: item.tier || null,
      reason: info.reason,
      plainReason: info.plainReason,
      suggestedFix: info.suggestedFix,
      closestCandidate: info.closestCandidate || '',
      closestCandidateFolder: info.closestCandidateFolder || '',
      folders: info.folders || [],
      candidates: (item.candidates || []).map((c) => `${c.artist} — ${c.album} — ${c.title} (${c.duration || 0}s) [${c.folderPath || c.folder || c.id}]`),
      groupAlbumKey,
    });
  }

  // 2. Classify unmatched tracks
  for (const item of unmatched || []) {
    if (!item) continue;
    const plays = playsByTrack.get(item.srcId) || 0;
    const cleanTitle = cleanTrackField(item.title, PLACEHOLDER_TITLE_RE);
    const cleanArtist = cleanTrackField(item.artist || item.primaryArtist, PLACEHOLDER_ARTIST_RE);
    const cleanAlbum = cleanTrackField(item.album, PLACEHOLDER_ALBUM_RE);
    const duration = Number(item.duration) || 0;
    const normAlbum = releaseTitleKey(cleanAlbum);
    const normArtist = releaseTitleKey(extractPrimaryArtist(cleanArtist));

    // (a) NO_DETAILS: no title, artist or album and duration 0
    if (!cleanTitle && !cleanArtist && !cleanAlbum && duration === 0) {
      classifiedItems.push({
        status: 'unmatched',
        srcId: item.srcId,
        title: '',
        artist: '',
        album: '',
        plays,
        duration: 0,
        tier: null,
        reason: 'NO_DETAILS',
        plainReason: 'Old play counts from before song details and individual plays were recorded.',
        suggestedFix: "Old play counts with no song details. They can't be matched and are harmless; safe to ignore.",
        closestCandidate: '',
        closestCandidateFolder: '',
        folders: [],
        candidates: [],
        groupAlbumKey: 'no-details',
      });
      continue;
    }

    // (b) BAD_SOURCE_TAGS: artist looks like a folder name (music 2015, -001, mp3) or title ends in extension
    const badDetail = detectBadSourceTagDetail({ title: cleanTitle, artist: cleanArtist, album: cleanAlbum });
    if (badDetail) {
      classifiedItems.push({
        status: 'unmatched',
        srcId: item.srcId,
        title: cleanTitle,
        artist: cleanArtist,
        album: cleanAlbum,
        plays,
        duration,
        tier: null,
        reason: 'BAD_SOURCE_TAGS',
        plainReason: `The original file's tags look wrong (${badDetail}).`,
        suggestedFix: `The original file's tags look wrong (${badDetail}). Low value; fix the tags if you care.`,
        closestCandidate: '',
        closestCandidateFolder: '',
        folders: [],
        candidates: [],
        groupAlbumKey: normAlbum || normArtist || 'bad-source-tags',
      });
      continue;
    }

    // Check if the album exists in the target library
    const rawTargetAlbumTracks = (normAlbum && targetIndex?.byAlbum?.get(normAlbum)) || [];
    const compatibleAlbumTracks = rawTargetAlbumTracks.filter((c) => {
      if (!normArtist || normArtist === 'various artists') return true;
      return c.artistKeys.includes(normArtist) || containsWholeTokens(c.normFullArtist, normArtist);
    });
    const albumSomeMatched = normAlbum && matchedSourceAlbums.has(normAlbum);

    // (c) ALBUM_PARTLY_PRESENT: the album exists in the target library and some of its songs matched (or album is present for this artist)
    if (normAlbum && compatibleAlbumTracks.length > 0 && (albumSomeMatched || compatibleAlbumTracks.length > 0)) {
      // Wait: if NO song from this album matched AND there's a near-miss >= 0.8 on another album vs partly present:
      // Requirement 1:
      // - ALBUM_NOT_IN_LIBRARY (unmatched; no song at all from this album matched, and no album with this normalized title exists in the target library)
      // - ALBUM_PARTLY_PRESENT (unmatched; the album exists in the target library and some of its songs matched, but these didn't)
      // Notice that if an album with this normalized title DOES exist in the target library (for this artist, or with some songs matched),
      // it is ALBUM_PARTLY_PRESENT (unless 0 songs matched and the target album is by a completely different artist, which compatibleAlbumTracks already excludes!).
      const closest = findClosestInAlbum({ title: cleanTitle, duration }, compatibleAlbumTracks, matchedTargetIds);
      const closestCand = closest?.cand || compatibleAlbumTracks[0];
      const closestDisplay = formatCandidateDisplay(closestCand);
      const closestFolder = candidateFolderDisplay(closestCand);

      // If no song from this album matched, check if similarity is < 0.8 and if Near Miss applies first
      if (!albumSomeMatched && closest && closest.sim >= 0.8) {
        classifiedItems.push({
          status: 'unmatched',
          srcId: item.srcId,
          title: cleanTitle,
          artist: cleanArtist,
          album: cleanAlbum,
          plays,
          duration,
          tier: null,
          reason: 'NEAR_MISS',
          plainReason: `A very close match was found in your library (${closestDisplay}).`,
          suggestedFix: `Closest match: ${closestDisplay}${closestFolder ? ` (${closestFolder})` : ''}. If that is the same song, fix its tags to match, then rescan.`,
          closestCandidate: closestDisplay,
          closestCandidateFolder: closestFolder,
          folders: closestFolder ? [closestFolder] : [],
          candidates: [],
          groupAlbumKey: normAlbum || normArtist || 'near-miss',
        });
        continue;
      }

      classifiedItems.push({
        status: 'unmatched',
        srcId: item.srcId,
        title: cleanTitle,
        artist: cleanArtist,
        album: cleanAlbum,
        plays,
        duration,
        tier: null,
        reason: 'ALBUM_PARTLY_PRESENT',
        plainReason: 'This album is in your library, but this song has different tags or a different title.',
        suggestedFix: `Closest song in that album: ${closestDisplay}${closestFolder ? ` (${closestFolder})` : ''}. Looks like the same song with different tags/title; fix the tags or rename the file, then rescan.`,
        closestCandidate: closestDisplay,
        closestCandidateFolder: closestFolder,
        folders: closestFolder ? [closestFolder] : [],
        candidates: [],
        groupAlbumKey: normAlbum,
      });
      continue;
    }

    // (d) NEAR_MISS: same artist or album and title similarity >= 0.8
    const nearMiss = findBestNearMiss({ title: cleanTitle, artist: cleanArtist, album: cleanAlbum, duration }, targetIndex);
    if (nearMiss) {
      const closestDisplay = formatCandidateDisplay(nearMiss.cand);
      const closestFolder = candidateFolderDisplay(nearMiss.cand);
      classifiedItems.push({
        status: 'unmatched',
        srcId: item.srcId,
        title: cleanTitle,
        artist: cleanArtist,
        album: cleanAlbum,
        plays,
        duration,
        tier: null,
        reason: 'NEAR_MISS',
        plainReason: `A close match by the same artist or album exists in your library (${closestDisplay}).`,
        suggestedFix: `Closest match: ${closestDisplay}${closestFolder ? ` (${closestFolder})` : ''}. If that is the same song, fix its tags to match, then rescan.`,
        closestCandidate: closestDisplay,
        closestCandidateFolder: closestFolder,
        folders: closestFolder ? [closestFolder] : [],
        candidates: [],
        groupAlbumKey: normAlbum || normArtist || releaseTitleKey(cleanTitle) || 'near-miss',
      });
      continue;
    }

    // (e) ALBUM_NOT_IN_LIBRARY: no song at all from this album matched, and no album with this normalized title exists in the target library
    if (normAlbum && !matchedSourceAlbums.has(normAlbum)) {
      classifiedItems.push({
        status: 'unmatched',
        srcId: item.srcId,
        title: cleanTitle,
        artist: cleanArtist,
        album: cleanAlbum,
        plays,
        duration,
        tier: null,
        reason: 'ALBUM_NOT_IN_LIBRARY',
        plainReason: 'None of the songs from this album matched, and the album was not found in your library.',
        suggestedFix: "This album doesn't seem to be in your library. Copy it to your music folder and rescan; Crate will pick up the plays automatically.",
        closestCandidate: '',
        closestCandidateFolder: '',
        folders: [],
        candidates: [],
        groupAlbumKey: normAlbum,
      });
      continue;
    }

    // (f) OTHER: anything left
    classifiedItems.push({
      status: 'unmatched',
      srcId: item.srcId,
      title: cleanTitle,
      artist: cleanArtist,
      album: cleanAlbum,
      plays,
      duration,
      tier: null,
      reason: 'OTHER',
      plainReason: 'This song was not found in your current music library.',
      suggestedFix: 'Check that this song is in your music folder and its title, artist and album tags match, then rescan.',
      closestCandidate: '',
      closestCandidateFolder: '',
      folders: [],
      candidates: [],
      groupAlbumKey: normAlbum || normArtist || releaseTitleKey(cleanTitle) || 'other',
    });
  }

  // 3. Group songs by (reason, album)
  const groupsMap = new Map();
  for (const item of classifiedItems) {
    const gKey = `${item.reason}|${item.groupAlbumKey}`;
    let g = groupsMap.get(gKey);
    if (!g) {
      const displayAlbum = item.reason === 'NO_DETAILS'
        ? 'Old play counts (no song details)'
        : (item.album || 'Unknown album');
      const displayArtist = item.reason === 'NO_DETAILS'
        ? ''
        : (item.artist || 'Unknown artist');
      const label = item.reason === 'NO_DETAILS'
        ? 'Old play counts (no song details)'
        : (displayArtist && displayAlbum ? `${displayArtist} – ${displayAlbum}` : (displayAlbum || displayArtist));

      g = {
        key: gKey,
        reason: item.reason,
        artist: displayArtist,
        album: displayAlbum,
        label,
        plays: 0,
        songs: [],
        folders: new Set(),
        closestCandidates: [],
      };
      groupsMap.set(gKey, g);
    }
    g.plays += item.plays;
    g.songs.push(item);
    for (const f of item.folders || []) if (f) g.folders.add(f);
    if (item.closestCandidateFolder && (!item.folders || !item.folders.length)) g.folders.add(item.closestCandidateFolder);
    if (item.closestCandidate) {
      g.closestCandidates.push({
        songTitle: item.title,
        candidate: item.closestCandidate,
        folder: item.closestCandidateFolder,
        closestCandidate: item.closestCandidate,
        closestCandidateFolder: item.closestCandidateFolder,
      });
    }
  }

  const groups = [];
  for (const g of groupsMap.values()) {
    g.songs.sort((a, b) => b.plays - a.plays || String(a.title).localeCompare(String(b.title)));
    const folderList = [...g.folders];
    const priority = computePriority(g.reason, g.plays);
    const fixable = FIXABLE_REASONS.has(g.reason);

    let plainReason = g.songs[0]?.plainReason || '';
    let suggestedFix = g.songs[0]?.suggestedFix || '';
    let shortSummaryReason = '';

    switch (g.reason) {
      case 'DUPLICATE_IN_LIBRARY': {
        const fStr = folderList.length ? folderList.join(' and ') : 'multiple folders';
        plainReason = `This album or song exists twice in your library (${fStr}).`;
        suggestedFix = `This album/song exists twice in your library (${fStr}). Delete or move one copy, then rescan. Crate will re-match automatically.`;
        shortSummaryReason = 'duplicate in your library';
        break;
      }
      case 'VERSION_VARIANT':
        plainReason = 'Vocal and instrumental (or edit/live) versions share the same base title and length.';
        suggestedFix = "Crate can't tell the vocal and instrumental versions apart. Pending an update to the matcher, nothing needs doing on your side.";
        shortSummaryReason = 'vocal vs. instrumental/version variant';
        break;
      case 'ARTIST_VARIANT':
        plainReason = 'Multiple tracks match and differ only by featured-artist or collaboration text.';
        suggestedFix = "Crate can't tell these featured-artist or collaboration credit variants apart. Pending an update to the matcher, nothing needs doing on your side.";
        shortSummaryReason = 'featured-artist variant';
        break;
      case 'IDENTICAL_COPIES':
        plainReason = '3 or more candidates share the exact same title, album and duration.';
        suggestedFix = "These can't be told apart; safe to ignore.";
        shortSummaryReason = 'identical copies (safe to ignore)';
        break;
      case 'ALBUM_NOT_IN_LIBRARY':
        plainReason = "No song from this album matched, and the album wasn't found in your library.";
        suggestedFix = "This album doesn't seem to be in your library. Copy it to your music folder and rescan; Crate will pick up the plays automatically.";
        shortSummaryReason = 'album not in your library';
        break;
      case 'ALBUM_PARTLY_PRESENT': {
        const firstHit = g.closestCandidates[0];
        const candDesc = firstHit
          ? `${firstHit.closestCandidate}${firstHit.closestCandidateFolder ? ` (${firstHit.closestCandidateFolder})` : ''}`
          : 'see song details below';
        plainReason = `This album is in your library and other songs matched, but ${g.songs.length === 1 ? 'this song' : `these ${g.songs.length} songs`} had different tags or titles.`;
        suggestedFix = `Closest song in that album: ${candDesc}. Looks like the same song with different tags/title; fix the tags or rename the file, then rescan.`;
        shortSummaryReason = 'album partly matched (different song title/tags)';
        break;
      }
      case 'NEAR_MISS': {
        const firstHit = g.closestCandidates[0];
        const candDesc = firstHit
          ? `${firstHit.closestCandidate}${firstHit.closestCandidateFolder ? ` (${firstHit.closestCandidateFolder})` : ''}`
          : 'see song details below';
        plainReason = 'A very similar song by the same artist or album is in your library.';
        suggestedFix = `Closest match: ${candDesc}. If that is the same song, fix its tags to match, then rescan.`;
        shortSummaryReason = 'close title match in your library';
        break;
      }
      case 'BAD_SOURCE_TAGS':
        shortSummaryReason = 'wrong tags on original file';
        break;
      case 'NO_DETAILS':
        plainReason = 'Old play counts from before song titles, artists and individual plays were recorded.';
        suggestedFix = "Old play counts with no song details. They can't be matched and are harmless; safe to ignore.";
        shortSummaryReason = 'old play counts with no song details';
        break;
      default:
        shortSummaryReason = 'not found in your library';
        break;
    }

    for (const s of g.songs) {
      s.group = g.label;
      s.priority = priority;
    }

    groups.push({
      key: g.key,
      reason: g.reason,
      priority,
      fixable,
      artist: g.artist,
      album: g.album,
      label: g.label,
      songCount: g.songs.length,
      plays: g.plays,
      plainReason,
      suggestedFix,
      shortSummary: `${g.label}: ${shortSummaryReason} (${g.plays.toLocaleString()} ${g.plays === 1 ? 'play' : 'plays'})`,
      folders: folderList,
      closestCandidates: g.closestCandidates,
      songs: g.songs,
    });
  }

  groups.sort((a, b) =>
    (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) ||
    (b.plays - a.plays) ||
    (b.songCount - a.songCount) ||
    a.label.localeCompare(b.label)
  );

  // Flatten items in group-sorted order so CSV and JSON rows follow the exact priority grouping
  const rows = [];
  for (const g of groups) {
    for (const s of g.songs) rows.push(s);
  }

  const fixableGroups = groups.filter((g) => g.fixable && g.plays > 0);
  const fixableGroupCount = fixableGroups.length;
  const recoverablePlays = fixableGroups.reduce((sum, g) => sum + g.plays, 0);
  const totalUnmatchedPlays = groups.reduce((sum, g) => sum + g.plays, 0);

  const headline = groups.length === 0
    ? 'Nothing unmatched — every song in your listening history matches your library.'
    : fixableGroupCount > 0
      ? `Fixing these ${fixableGroupCount.toLocaleString()} ${fixableGroupCount === 1 ? 'thing' : 'things'} would recover about ${recoverablePlays.toLocaleString()} of the ${totalUnmatchedPlays.toLocaleString()} unmatched ${totalUnmatchedPlays === 1 ? 'play' : 'plays'}.`
      : `All ${totalUnmatchedPlays.toLocaleString()} unmatched ${totalUnmatchedPlays === 1 ? 'play is' : 'plays are'} low-priority items that are safe to ignore (nothing needs fixing on your side).`;

  const topSummaries = groups.slice(0, 3).map((g) => g.shortSummary);

  return {
    headline,
    topSummaries,
    summary: {
      totalGroups: groups.length,
      fixableGroups: fixableGroupCount,
      fixableGroupCount,
      recoverablePlays,
      totalUnmatchedPlays,
      totalSongs: rows.length,
      ambiguousSongs: (ambiguous || []).length,
      unmatchedSongs: (unmatched || []).length,
    },
    groups,
    rows,
  };
}

/**
 * Builds the actionable unmatched & ambiguous report in readable text (.txt/.md),
 * detailed per-song CSV, and JSON formats.
 */
export function buildUnmatchedReport(arg1 = {}, arg2 = null, arg3 = null) {
  let unmatched = [];
  let ambiguous = [];
  let targetIndex = null;
  let normalized = null;
  let playsByTrack = null;
  if (arg2 !== null || arg3 !== null) {
    unmatched = arg1?.unmatched || [];
    ambiguous = arg1?.ambiguous || [];
    normalized = arg2;
    targetIndex = arg3;
  } else {
    ({
      unmatched = [],
      ambiguous = [],
      targetIndex = null,
      normalized = null,
      playsByTrack = null,
    } = arg1 || {});
  }
  const synthNormalized = normalized || (playsByTrack instanceof Map
    ? {
        tracks: {},
        events: [],
        stats: Object.fromEntries([...playsByTrack.entries()].map(([id, c]) => [id, { c, l: 0 }])),
      }
    : { tracks: {}, events: [], stats: {} });

  const classified = classifyUnmatched(unmatched, ambiguous, targetIndex, synthNormalized);
  const { headline, topSummaries, summary, groups, rows } = classified;

  const toText = () => {
    if (!groups.length) return `${headline}\n`;
    const lines = [
      'CRATE — UNMATCHED & AMBIGUOUS LISTENING HISTORY REPORT',
      '======================================================',
      '',
      headline,
      '',
    ];
    groups.forEach((g, idx) => {
      const songWord = g.songCount === 1 ? '1 song' : `${g.songCount.toLocaleString()} songs`;
      const playWord = g.plays === 1 ? '1 play' : `${g.plays.toLocaleString()} plays`;
      lines.push(`${idx + 1}. [${g.priority}] ${g.label} — ${songWord}, ${playWord} (${g.reason})`);
      lines.push(`   Why: ${g.plainReason}`);
      lines.push(`   How to fix: ${g.suggestedFix}`);
      if (g.folders.length) {
        lines.push(`   Folders: ${g.folders.join(' | ')}`);
      }
      if (g.reason !== 'NO_DETAILS') {
        for (const s of g.songs) {
          const sp = s.plays === 1 ? '1 play' : `${s.plays} plays`;
          const closestInfo = s.closestCandidate
            ? ` -> closest: ${s.closestCandidate}${s.closestCandidateFolder ? ` (${s.closestCandidateFolder})` : ''}`
            : '';
          lines.push(`     - ${s.title || '(Untitled)'} (${sp})${closestInfo}`);
        }
      }
      lines.push('');
    });
    return lines.join('\n');
  };

  const csvEscape = (v) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const toCSV = () => {
    const header = [
      'status',
      'group',
      'reason',
      'priority',
      'title',
      'artist',
      'album',
      'plays',
      'duration',
      'suggested_fix',
      'closest_candidate',
      'closest_candidate_folder',
      'srcId',
      'candidates',
    ].join(',');
    const lines = rows.map((r) => [
      csvEscape(r.status),
      csvEscape(r.group),
      csvEscape(r.reason),
      csvEscape(r.priority),
      csvEscape(r.title),
      csvEscape(r.artist),
      csvEscape(r.album),
      csvEscape(r.plays),
      csvEscape(r.duration),
      csvEscape(r.suggestedFix),
      csvEscape(r.closestCandidate),
      csvEscape(r.closestCandidateFolder),
      csvEscape(r.srcId),
      csvEscape((r.candidates || []).join(' | ')),
    ].join(','));
    return [header, ...lines].join('\n');
  };

  const toJSON = () => JSON.stringify({
    generatedAt: new Date().toISOString(),
    headline,
    topSummaries,
    summary,
    groups: groups.map((g) => ({
      reason: g.reason,
      priority: g.priority,
      fixable: g.fixable,
      label: g.label,
      artist: g.artist,
      album: g.album,
      songCount: g.songCount,
      plays: g.plays,
      plainReason: g.plainReason,
      suggestedFix: g.suggestedFix,
      folders: g.folders,
    })),
    items: rows,
    rows,
  }, null, 2);

  return {
    headline,
    topSummaries,
    summary,
    groups,
    rows,
    toText,
    toCSV,
    toJSON,
  };
}

/**
 * Inspects the CURRENT state (`state.stats`, `state.plays`, `state.playEvents`, `state.tracksMeta`)
 * for any track IDs not in `lib.tracks`, runs the 3-tier matcher against `lib` to find any
 * ambiguous collisions vs. unmatched tracks, and builds the actionable report.
 */
export function buildCurrentStateUnmatchedReport(state, lib, { canonicalArtistFn = (x) => x } = {}) {
  const hasTrack = (id) => {
    if (!id || !lib) return false;
    if (lib.tracks instanceof Map) return lib.tracks.has(id);
    if (Array.isArray(lib.tracks)) return lib.tracks.some((t) => t?.id === id);
    if (lib.tracks && typeof lib.tracks === 'object') return Object.prototype.hasOwnProperty.call(lib.tracks, id);
    return false;
  };

  const unmatchedIds = new Set();
  for (const id of Object.keys(state?.tracksMeta || {})) {
    if (id && !isDefaultId(id) && !hasTrack(id)) unmatchedIds.add(id);
  }
  for (const [id, st] of Object.entries(state?.stats || {})) {
    if (id && !isDefaultId(id) && !hasTrack(id) && (Number(st?.c) > 0 || Number(st?.l) > 0)) unmatchedIds.add(id);
  }
  for (const [id, days] of Object.entries(state?.plays || {})) {
    if (id && !isDefaultId(id) && !hasTrack(id) && days && Object.keys(days).length) unmatchedIds.add(id);
  }
  for (const ev of state?.playEvents || []) {
    if (ev?.trackId && !isDefaultId(ev.trackId) && !hasTrack(ev.trackId)) unmatchedIds.add(ev.trackId);
  }

  const tracks = {};
  const stats = {};
  const dailyPlays = {};
  const events = [];

  // Also include already-matched library tracks in `tracks` so `classifyUnmatched` knows which albums are partly present!
  const libTrackEntries = lib?.tracks instanceof Map
    ? [...lib.tracks.entries()]
    : Array.isArray(lib?.tracks)
      ? lib.tracks.filter((t) => t?.id).map((t) => [t.id, t])
      : (lib?.tracks && typeof lib.tracks === 'object')
        ? Object.entries(lib.tracks)
        : [];
  for (const [id, t] of libTrackEntries) {
    if ((state?.stats?.[id]?.c || 0) > 0 || (state?.plays?.[id] && Object.keys(state.plays[id]).length)) {
      tracks[id] = {
        title: t.title || '',
        artist: t.artist || '',
        primaryArtist: extractPrimaryArtist(t.artist || ''),
        album: t.album || '',
        year: Number(t.year) || 0,
        duration: Number(t.duration ?? t.d) || 0,
      };
    }
  }

  const unmatchedSourceTracks = {};
  for (const id of unmatchedIds) {
    const m = state?.tracksMeta?.[id] || {};
    const rec = {
      title: cleanTrackField(m.title, PLACEHOLDER_TITLE_RE),
      artist: cleanTrackField(m.artist, PLACEHOLDER_ARTIST_RE),
      primaryArtist: '',
      album: cleanTrackField(m.album, PLACEHOLDER_ALBUM_RE),
      year: Number(m.year) || 0,
      duration: Math.max(0, Math.round(Number(m.duration) || 0)),
    };
    unmatchedSourceTracks[id] = rec;
    if (state?.stats?.[id]) stats[id] = { c: Number(state.stats[id].c) || 0, l: Number(state.stats[id].l) || 0 };
    if (state?.plays?.[id]) dailyPlays[id] = { ...state.plays[id] };
  }

  for (const ev of state?.playEvents || []) {
    const id = ev?.trackId;
    if (!id || !unmatchedIds.has(id)) continue;
    events.push(ev);
    const cur = unmatchedSourceTracks[id];
    const tTitle = cleanTrackField(ev.title, PLACEHOLDER_TITLE_RE);
    const tArtist = cleanTrackField(ev.artist, PLACEHOLDER_ARTIST_RE);
    const tAlbum = cleanTrackField(ev.album, PLACEHOLDER_ALBUM_RE);
    if (!cur.title && tTitle) cur.title = tTitle;
    if (!cur.artist && tArtist) cur.artist = tArtist;
    if (!cur.album && tAlbum) cur.album = tAlbum;
    if (!cur.year && ev.year) cur.year = Number(ev.year) || 0;
    if (!cur.duration && ev.duration) cur.duration = Math.max(0, Math.round(Number(ev.duration) || 0));
  }

  for (const id of unmatchedIds) {
    const cur = unmatchedSourceTracks[id];
    if (!cur.title || !cur.album || !cur.artist) {
      const pathMeta = metadataFromLocalPath(id);
      if (pathMeta) {
        if (!cur.title && pathMeta.title) cur.title = pathMeta.title;
        if (!cur.artist && pathMeta.artist) cur.artist = pathMeta.artist;
        if (!cur.album && pathMeta.album) cur.album = pathMeta.album;
        if (!cur.year && pathMeta.year) cur.year = pathMeta.year;
      }
    }
    cur.primaryArtist = extractPrimaryArtist(cur.artist);
    tracks[id] = cur;
  }

  // Ensure stats reflect event counts for unmatched IDs without a stats entry
  const evCounts = new Map();
  for (const ev of events) {
    if (ev?.trackId && ev.counted) evCounts.set(ev.trackId, (evCounts.get(ev.trackId) || 0) + 1);
  }
  for (const [id, cnt] of evCounts) {
    if (!stats[id] || cnt > stats[id].c) stats[id] = { c: cnt, l: stats[id]?.l || 0 };
  }

  const targetIndex = buildTargetIndex(lib, { canonicalArtistFn });
  const matchResult = matchTracks(unmatchedSourceTracks, targetIndex, { canonicalArtistFn });
  const normalized = { tracks, events, stats, dailyPlays };

  return buildUnmatchedReport({
    unmatched: matchResult.unmatched,
    ambiguous: matchResult.ambiguous,
    targetIndex,
    normalized,
  });
}

/**
 * Pure dry-run helper: runs detectFormat -> normalizeSource -> buildTargetIndex -> matchTracks -> applyImport
 * and classifies all unmatched/ambiguous tracks without mutating state, IndexedDB, Drive, or the Worker.
 */
export function dryRunImport(
  sourceJson,
  lib,
  { canonicalArtistFn = (x) => x, now = Date.now(), keepDays = KEEP_DAYS, partitionArchives = false, dropDefaultIds = null } = {}
) {
  const format = detectFormat(sourceJson);
  const normalized = normalizeSource(sourceJson);
  const targetIndex = buildTargetIndex(lib, { canonicalArtistFn });
  const matchResult = matchTracks(normalized.tracks, targetIndex, { canonicalArtistFn });
  const applied = applyImport(normalized, matchResult.map, targetIndex, {
    now,
    keepDays,
    partitionArchives,
    dropDefaultIds,
    canonicalArtistFn,
  });

  const playsByTrack = countPlaysBySourceTrack(normalized);
  const totalSourceTracks = Object.keys(normalized.tracks || {}).length;
  const matchedTrackIds = Object.keys(matchResult.map);
  const matchedTrackCount = matchedTrackIds.length;
  const ambiguousTrackCount = matchResult.ambiguous.length;
  const unmatchedTrackCount = matchResult.unmatched.length;

  let matchedPlays = 0;
  let ambiguousPlays = 0;
  let unmatchedPlays = 0;
  for (const srcId of matchedTrackIds) matchedPlays += playsByTrack.get(srcId) || 0;
  for (const item of matchResult.ambiguous) ambiguousPlays += playsByTrack.get(item.srcId) || 0;
  for (const item of matchResult.unmatched) unmatchedPlays += playsByTrack.get(item.srcId) || 0;

  let minT = 0;
  let maxT = 0;
  for (const ev of normalized.events) {
    if (ev.t > 0) {
      if (!minT || ev.t < minT) minT = ev.t;
      if (ev.t > maxT) maxT = ev.t;
    }
  }
  if (!minT) {
    for (const st of Object.values(normalized.stats || {})) {
      if (st?.l > 0) {
        if (!minT || st.l < minT) minT = st.l;
        if (st.l > maxT) maxT = st.l;
      }
    }
  }

  const report = buildUnmatchedReport({
    unmatched: matchResult.unmatched,
    ambiguous: matchResult.ambiguous,
    targetIndex,
    normalized,
    playsByTrack,
  });

  return {
    format,
    exportedAt: normalized.exportedAt,
    dateRange: {
      from: minT ? new Date(minT).toISOString() : null,
      to: maxT ? new Date(maxT).toISOString() : null,
      fromMs: minT,
      toMs: maxT,
    },
    counts: {
      totalSourceTracks,
      matchedTracks: matchedTrackCount,
      ambiguousTracks: ambiguousTrackCount,
      unmatchedTracks: unmatchedTrackCount,
      totalEvents: normalized.events.length,
      recentEvents: applied.recentEvents.length,
      archivedEvents: applied.archivedEvents.length,
      archiveQuarters: Object.keys(applied.archivedByQuarter).sort(),
      matchedPlays,
      ambiguousPlays,
      unmatchedPlays,
      tierCounts: matchResult.tierCounts,
      playlists: (applied.stateFragment.playlists || []).filter((p) => p && !p.deleted).length,
      unmatchedPlaylists: (applied.unmatchedPlaylists || []).length,
      deletedPlaylists: (applied.stateFragment.playlists || []).filter((p) => p?.deleted).length,
      favorites: Object.values(applied.stateFragment.favorites || {}).filter((ts) => ts > 0).length,
      pins: Object.values(applied.stateFragment.pins || {}).filter((ts) => ts > 0).length,
      albumPins: Object.entries(applied.stateFragment.pins || {}).filter(([k, ts]) => ts > 0 && k.startsWith('a:')).length,
      playlistPins: Object.entries(applied.stateFragment.pins || {}).filter(([k, ts]) => ts > 0 && k.startsWith('p:')).length,
      artistMerges: Object.values(applied.stateFragment.artistLinks?.merges || {}).filter((r) => r && !r.deleted && r.to).length,
      artistExtraLinks: Object.values(applied.stateFragment.artistLinks?.extra || {}).reduce(
        (sum, m) => sum + Object.values(m || {}).filter((r) => r && !r.deleted).length,
        0
      ),
      artistDismissed: Object.values(applied.stateFragment.artistLinks?.dismissed || {}).filter((r) => r && !r.deleted).length,
      dismissedReleases: Object.values(applied.stateFragment.dismissedReleases || {}).filter((r) => r && !r.deleted).length,
      firsts: Object.keys(applied.stateFragment.firsts || {}).length,
      thawed: Object.keys(applied.stateFragment.thawed || {}).length,
      rescued: Object.keys(applied.stateFragment.rescued || {}).length,
      trashedAlbums: Object.values(applied.stateFragment.trashedAlbums || {}).filter((r) => r && !r.deleted).length,
    },
    normalized,
    targetIndex,
    matchResult,
    applied,
    report,
  };
}
