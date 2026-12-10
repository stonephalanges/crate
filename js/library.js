import { CONFIG } from './config.js';
import * as drive from './drive.js';
import * as local from './local.js';
import { LocalDriveError } from './local.js';
import { AuthError } from './auth.js';
import { idb } from './db.js';
import {
  state,
  mergeImportedState,
  syncLocalFolderStateNow,
  localUnexportedChanges,
  saveStateLocal,
  canonicalArtist,
  exactArtistKey,
  activeTrashedAlbums,
  pruneDeletedTrashEntries,
} from './state.js';
import { readTags } from './tags.js';
import { norm, decodeEntities, collator, emit, pool, debounce, throttle, sleep, on, isOfflineMode, isLocalMode, DEFAULT_PREFIX, DEFAULT_ROOT_ID, isDefaultId, isDefaultTrack, isDefaultAlbum, includeDefaultLibrary, AUDIO_EXT, IMAGE_EXT } from './util.js';
import { buildTargetIndex, matchTracks, metadataFromLocalPath, dayOfTimestamp } from './historyimport.js';

export { AUDIO_EXT };
const extOf = (n) => (n.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
const baseOf = (n) => n.replace(/\.[a-z0-9]+$/i, '');

export const lib = {
  root: null,                 // { id, name }
  tracks: new Map(),          // id -> track record (all scanned files in folder/Drive)
  folders: new Map(),         // id -> { id, name, parent }
  images: new Map(),          // folderId -> [{ id, name, size }]
  lrc: new Map(),             // folderId/basename(lowercase) -> fileId
  m3u: new Map(),             // fileId -> { id, name, folder, mtime } playlists dropped into the Music folder
  songs: [], albums: new Map(), albumList: [], albumLinkedSearch: new Map(), artists: new Map(), artistList: [],
  trashedAlbums: new Map(),   // albumKey -> hidden album object
  trashedTrackIds: new Set(), // trackIds belonging to trashed albums
  genres: new Map(), genreList: [], folderKids: new Map(), folderTracks: new Map(),
  search: [], totalDuration: 0, lastSync: 0, lastQuickScan: 0, lastFullScan: 0, changeToken: '', busy: false, preloadBusy: false, playing: false,
  scan: { phase: '', running: false, paused: false, done: 0, total: 0, listed: null, error: '' },
  artKeys: new Set(),
};

// ── Built-in Stone Phalanges default library (Local mode only) ──
const defaultLib = {
  loaded: false,
  tracks: new Map(),
  folders: new Map(),
  images: new Map(),
  lrc: new Map(),
};

function applyManifestToDefaultLib(manifest) {
  defaultLib.tracks.clear();
  defaultLib.folders.clear();
  defaultLib.images.clear();
  defaultLib.lrc.clear();
  if (!manifest || !Array.isArray(manifest.albums)) return false;

  defaultLib.folders.set(DEFAULT_ROOT_ID, {
    id: DEFAULT_ROOT_ID,
    name: 'Stone Phalanges (Built-in)',
    parent: '',
    isDefault: true,
  });

  for (const alb of manifest.albums) {
    if (!alb || !Array.isArray(alb.tracks) || !alb.tracks.length) continue;
    const rawSlug = String(alb.slug || alb.title || 'album').trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || 'album';
    const afolder = `${DEFAULT_PREFIX}${rawSlug}`;
    const albumTitle = decodeEntities(alb.title || rawSlug);
    const albumArtist = decodeEntities(alb.artist || 'Stone Phalanges');
    const year = Number(alb.year) || 0;
    const genre = decodeEntities(alb.genre || '');

    defaultLib.folders.set(afolder, {
      id: afolder,
      name: albumTitle,
      parent: DEFAULT_ROOT_ID,
      isDefault: true,
    });

    if (alb.cover) {
      const cleanCover = String(alb.cover).replace(/^\/+/, '');
      const coverName = cleanCover.split('/').pop() || 'cover.jpg';
      defaultLib.images.set(afolder, [{
        id: `${DEFAULT_PREFIX}${cleanCover}`,
        name: coverName,
        size: 500000,
        isDefault: true,
      }]);
    }

    alb.tracks.forEach((tr, idx) => {
      if (!tr || !tr.audio) return;
      const cleanAudio = String(tr.audio).replace(/^\/+/, '');
      const id = `${DEFAULT_PREFIX}${cleanAudio}`;
      const fileName = cleanAudio.split('/').pop() || `track-${idx + 1}.mp3`;
      const ext = extOf(fileName) || 'mp3';
      const trackNo = Number(tr.track) || (idx + 1);
      const discNo = Number(tr.disc) || 1;
      const title = decodeEntities(tr.title || baseOf(fileName));
      const trackArtist = decodeEntities(tr.artist || albumArtist);
      const duration = Number(tr.duration) || 0;
      const size = Number(tr.bytes || tr.size) || 0;
      const tg = {
        title,
        artist: trackArtist,
        albumArtist,
        album: albumTitle,
        track: trackNo,
        disc: discNo,
        year,
        genre,
      };
      defaultLib.tracks.set(id, {
        id,
        name: fileName,
        folder: afolder,
        afolder,
        size,
        mtime: String(manifest.updated || 'default-v1'),
        added: 0,
        ext,
        scanned: 1,
        duration,
        isDefault: true,
        p: { title, artist: trackArtist, album: albumTitle, track: trackNo, disc: discNo, year },
        tg,
      });
      if (tr.lrc) {
        const cleanLrc = String(tr.lrc).replace(/^\/+/, '');
        defaultLib.lrc.set(`${afolder}/${baseOf(fileName).toLowerCase()}`, `${DEFAULT_PREFIX}${cleanLrc}`);
      }
    });
  }
  defaultLib.loaded = defaultLib.tracks.size > 0;
  return defaultLib.loaded;
}

function injectDefaultIntoLib() {
  for (const [id] of lib.tracks) if (isDefaultId(id)) lib.tracks.delete(id);
  for (const [fid] of lib.folders) if (isDefaultId(fid)) lib.folders.delete(fid);
  for (const [fid] of lib.images) if (isDefaultId(fid)) lib.images.delete(fid);
  for (const [k, lid] of lib.lrc) if (isDefaultId(k) || isDefaultId(lid)) lib.lrc.delete(k);

  if (!isLocalMode() || !includeDefaultLibrary() || !defaultLib.loaded) {
    if (isLocalMode() && lib.root?.id === '' && !local.getRoots().length && lib.folders.get('')?.isDefaultOnly) {
      lib.folders.delete('');
      lib.root = null;
    }
    pathCache.clear();
    return;
  }

  if (!lib.folders.has('')) {
    lib.folders.set('', { id: '', name: local.summaryRootName() || 'Music', parent: null, isDefaultOnly: !local.getRoots().length });
  }
  if (!lib.root) {
    lib.root = { id: '', name: local.summaryRootName() || 'Music' };
  }
  for (const [fid, f] of defaultLib.folders) lib.folders.set(fid, { ...f });
  for (const [fid, imgs] of defaultLib.images) lib.images.set(fid, imgs.map((x) => ({ ...x })));
  for (const [k, lid] of defaultLib.lrc) lib.lrc.set(k, lid);
  for (const [id, t] of defaultLib.tracks) lib.tracks.set(id, { ...t, p: { ...t.p }, tg: { ...t.tg } });
  pathCache.clear();
}

export async function loadDefaultLibrary({ forceFetch = false } = {}) {
  if (!isLocalMode()) return 0;
  if (!defaultLib.loaded || forceFetch) {
    let manifest = null;
    if (!forceFetch) {
      manifest = await idb.get('kv', 'defaultLibraryManifest').catch(() => null);
    }
    if (manifest) applyManifestToDefaultLib(manifest);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        const res = await fetch('default-library/manifest.json', { cache: 'no-cache', credentials: 'same-origin' });
        if (res.ok) {
          const fresh = await res.json();
          if (fresh && Array.isArray(fresh.albums)) {
            manifest = fresh;
            applyManifestToDefaultLib(fresh);
            await idb.put('kv', fresh, 'defaultLibraryManifest').catch(() => {});
          }
        }
      } catch {}
    }
  }
  injectDefaultIntoLib();
  buildIndex();
  return defaultLib.tracks.size;
}


// ── Loading & saving ──────────────────────────────────
export async function loadCached() {
  const [meta, tracks, artKeys, defManifest] = await Promise.all([
    idb.get('kv', 'meta'),
    idb.all('tracks'),
    idb.keys('art'),
    isLocalMode() ? idb.get('kv', 'defaultLibraryManifest').catch(() => null) : Promise.resolve(null),
  ]);
  if (meta) {
    lib.root = meta.root;
    lib.folders = new Map((meta.folders || []).filter(([fid]) => !isDefaultId(fid)));
    lib.images = new Map((meta.images || []).filter(([fid]) => !isDefaultId(fid)));
    lib.lrc = new Map((meta.lrc || []).filter(([k, lid]) => !isDefaultId(k) && !isDefaultId(lid)));
    lib.m3u = new Map(meta.m3u || []);
    lib.lastSync = meta.lastSync || 0;
    lib.lastQuickScan = meta.lastQuickScan || 0;
    lib.lastFullScan = meta.lastFullScan || 0;
    lib.changeToken = meta.changeToken || '';
  }
  for (const t of tracks) {
    if (isDefaultId(t.id)) continue;
    t.size = Number(t.size) || 0;
    lib.tracks.set(t.id, t);
  }
  for (const k of artKeys) lib.artKeys.add(k);
  if (isLocalMode() && defManifest) {
    applyManifestToDefaultLib(defManifest);
  }
  injectDefaultIntoLib();
  buildIndex();
  return lib.tracks.size;
}
async function saveMeta() {
  const cleanFolders = [...lib.folders].filter(([fid, f]) => !isDefaultId(fid) && !f?.isDefaultOnly);
  const cleanImages = [...lib.images].filter(([fid]) => !isDefaultId(fid));
  const cleanLrc = [...lib.lrc].filter(([k, lid]) => !isDefaultId(k) && !isDefaultId(lid));
  await idb.put('kv', {
    root: (lib.folders.get('')?.isDefaultOnly && !local.getRoots().length) ? null : lib.root,
    folders: cleanFolders,
    images: cleanImages,
    lrc: cleanLrc,
    m3u: [...lib.m3u],
    lastSync: lib.lastSync,
    lastQuickScan: lib.lastQuickScan || 0,
    lastFullScan: lib.lastFullScan || 0,
    changeToken: lib.changeToken || '',
  }, 'meta');
}
const strip = (t) => {
  const { id, name, folder, afolder, size, mtime, added, ext, p, tg, scanned, duration } = t;
  return { id, name, folder, afolder, size: Number(size) || 0, mtime, added, ext, p, tg, scanned, duration };
};

// ── Paths & filename-derived metadata ─────────────────
const pathCache = new Map();
export function folderChain(fid) {
  if (pathCache.has(fid)) return pathCache.get(fid);
  const chain = [];
  let f = lib.folders.get(fid), guard = 0;
  while (f && f.parent !== null && f.parent !== undefined && guard++ < 64) { chain.unshift(f); f = lib.folders.get(f.parent); }
  pathCache.set(fid, chain);
  return chain;
}
const DISC_RE = /^(cd|disc|disk|side)\s*[-_.]?\s*(\d+)/i;
const YEAR_FOLDER_RE = /^(?:((?:19|20)\d\d)|(?:19|20)\d\d\s*[-–]\s*(?:19|20)?\d\d|(?:19|20)?\d0'?s)$/i;
const FORMAT_RE = /^(mp3|flac|aac|m4a|alac|ogg|opus|wav|320|256|v0|v2|lossless|hi-?res|24[- ]?bits?.*|16[- ]?bits?.*|audio|tracks|songs)$/i;
export function fromPath(name, folderId) {
  const chain = folderChain(folderId);
  const segs = chain.map((f) => f.name);
  let i = segs.length - 1, disc = 0;
  if (i >= 0 && FORMAT_RE.test(segs[i].trim())) i--;
  if (i >= 0 && DISC_RE.test(segs[i])) { disc = +segs[i].match(DISC_RE)[2]; i--; }
  if (i >= 0 && FORMAT_RE.test(segs[i].trim())) i--;
  const afolder = i >= 0 ? chain[i].id : folderId;
  let album = i >= 0 ? segs[i] : '', artist = i >= 1 ? segs[i - 1] : '', year = 0;
  let m;
  // Year or decade folders ("2019", "1990s", "2018-2019") hold albums; they aren't artists.
  const ym = artist.match(YEAR_FOLDER_RE);
  if (ym) { if (ym[1]) year = +ym[1]; artist = ''; }
  if ((m = album.match(/^[([]?((?:19|20)\d\d)[)\]]?\s*[-–.]?\s+(.+)$/))) { year = +m[1]; album = m[2]; }
  if ((m = album.match(/^(.+?)\s*[([]((?:19|20)\d\d)[)\]]\s*$/))) { album = m[1]; year = +m[2]; }
  if (!artist && (m = album.match(/^(.+?)\s+[-–]\s+(.+)$/))) { artist = m[1]; album = m[2]; }
  let title = baseOf(name).replace(/_/g, ' '), track = 0;
  if ((m = title.match(/^(\d)[-.](\d{1,3})[\s.\-_)]+(.+)$/))) { disc = disc || +m[1]; track = +m[2]; title = m[3]; }
  else if ((m = title.match(/^(\d{1,3})[\s.\-_)]+(.+)$/))) { track = +m[1]; title = m[2]; }
  if ((m = title.match(/^(.+?)\s+[-–]\s+(.+)$/))) {
    if (!artist || norm(m[1]) === norm(artist)) { artist = artist || m[1]; title = m[2]; }
  }
  return { afolder, p: { title: decodeEntities(title).trim(), artist: decodeEntities(artist).trim(), album: decodeEntities(album).trim(), track, disc, year } };
}

// ── Index ─────────────────────────────────────────────
const FEAT = /\s+(?:feat\.?|ft\.?|featuring|with|vs\.?|x|&)\s+|\s*[,;/]\s*/i;
export const rawPrimaryArtist = (a) => decodeEntities(a || '').split(FEAT)[0].trim();
export const primaryArtist = (a) => canonicalArtist(rawPrimaryArtist(a));
export { canonicalArtist, exactArtistKey };
export const artKeyOf = (t) => (lib.multiAlbumFolders?.has(t.afolder) ? albumKey(t) : t.afolder);
export const albumKey = (t) => `${t.afolder}|${norm(t.album ?? (t.tg?.album || t.p?.album))}`;

// folderAlbum: the album name most tracks in the same folder are tagged with,
// so a few untagged files don't split an album in two.
function flatten(t, folderAlbum) {
  const g = t.tg || {}, p = t.p || {};
  if (t.tg) {
    if (g.title) g.title = decodeEntities(g.title);
    if (g.artist) g.artist = decodeEntities(g.artist);
    if (g.albumArtist) g.albumArtist = decodeEntities(g.albumArtist);
    if (g.album) g.album = decodeEntities(g.album);
    if (g.genre) g.genre = decodeEntities(g.genre);
  }
  t.title = decodeEntities(g.title || p.title || baseOf(t.name));
  t.artist = decodeEntities(g.artist || p.artist || '');
  t.albumArtist = decodeEntities(g.albumArtist || '');
  t.album = decodeEntities(g.album || folderAlbum || p.album || '');
  t.track = g.track || p.track || 0;
  t.disc = g.disc || p.disc || 0;
  t.year = g.year || p.year || 0;
  t.genre = decodeEntities(g.genre || '');
}

// Helper: checks if an album is linked (as a second artist) to a given artist record or normalized key.
export function isAlbumLinkedTo(a, arOrKey) {
  if (!a || !arOrKey) return false;
  if (typeof arOrKey === 'object') return !!arOrKey.linked?.has(a.key);
  const ar = lib.artists.get(norm(arOrKey));
  return !!ar?.linked?.has(a.key);
}

let lastIndexStateSig = '';
function indexStateSig() {
  const al = state.artistLinks;
  const tr = state.trashedAlbums;
  return JSON.stringify([
    al ? Object.entries(al.merges || {}).map(([k, v]) => `${k}:${v?.to || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort() : [],
    al ? Object.entries(al.extra || {}).flatMap(([ak, m]) => Object.entries(m || {}).map(([ar, v]) => `${ak}|${ar}:${v?.name || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`)).sort() : [],
    tr ? Object.entries(tr).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort() : [],
  ]);
}
on('default-library-toggle', () => { buildIndex(); });
on('state', () => {
  const sig = indexStateSig();
  if (sig !== lastIndexStateSig) {
    lastIndexStateSig = sig;
    if (lib.tracks.size) buildIndex();
  }
});

export function buildIndex() {
  injectDefaultIntoLib();
  lastIndexStateSig = indexStateSig();
  const allAlbums = new Map();
  const tagged = new Map();
  const rawNamesByNorm = new Map(); // norm(rawName) -> Set of raw display names seen in tags/paths
  const noteRawName = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return;
    const k = norm(s);
    if (!k) return;
    let set = rawNamesByNorm.get(k);
    if (!set) rawNamesByNorm.set(k, (set = new Set()));
    set.add(s);
  };
  for (const t of lib.tracks.values()) {
    const al = t.tg?.album;
    if (!al) continue;
    let m = tagged.get(t.afolder);
    if (!m) tagged.set(t.afolder, (m = new Map()));
    m.set(al, (m.get(al) || 0) + 1);
  }
  const topAlbum = new Map([...tagged].map(([f, m]) => [f, [...m].sort((a, b) => b[1] - a[1])[0][0]]));
  for (const t of lib.tracks.values()) {
    flatten(t, topAlbum.get(t.afolder));
    const key = albumKey(t);
    t.akey = key;
    let a = allAlbums.get(key);
    if (!a) {
      a = {
        key,
        title: t.album || lib.folders.get(t.afolder)?.name || 'Unknown album',
        tracks: [],
        year: 0,
        added: 0,
        folder: t.afolder,
        duration: 0,
        isDefault: !!t.isDefault,
        _aa: new Map(),
        _pa: new Map(),
        _rawAa: new Map(),
        _rawPa: new Map(),
        genre: '',
      };
      allAlbums.set(key, a);
    }
    a.tracks.push(t);
    a.year = Math.max(a.year, t.year || 0);
    a.added = Math.max(a.added, t.added || 0);
    a.duration += t.duration || 0;
    if (t.albumArtist) {
      a._rawAa.set(t.albumArtist, (a._rawAa.get(t.albumArtist) || 0) + 1);
      const cAa = canonicalArtist(t.albumArtist);
      a._aa.set(cAa, (a._aa.get(cAa) || 0) + 1);
    }
    if (t.artist) a._rawPa.set(t.artist, (a._rawPa.get(t.artist) || 0) + 1);
    const pa = primaryArtist(t.artist);
    if (pa) a._pa.set(pa, (a._pa.get(pa) || 0) + 1);
    if (!a.genre && t.genre) a.genre = t.genre;
  }

  // Covers are filed by folder (stable while tags are read), or by album when
  // one folder holds several albums.
  const perFolder = new Map();
  for (const a of allAlbums.values()) perFolder.set(a.folder, (perFolder.get(a.folder) || 0) + 1);
  lib.multiAlbumFolders = new Set([...perFolder].filter(([, n]) => n > 1).map(([f]) => f));

  // Build lookup sets for active trash entries: match by track file IDs first (so folder renames/moves
  // in Drive stay hidden), or failing that by album key.
  const activeTrash = activeTrashedAlbums();
  const trashedByTrackId = new Map();
  const trashedByKey = new Map();
  for (const entry of activeTrash) {
    if (entry.key) trashedByKey.set(entry.key, entry);
    if (Array.isArray(entry.trackIds)) {
      for (const tid of entry.trackIds) {
        if (tid) trashedByTrackId.set(tid, entry);
      }
    }
  }

  const top = (m) => [...m].sort((x, y) => y[1] - x[1])[0];
  const albums = new Map();
  const trashedAlbums = new Map();
  const trashedTrackIds = new Set();
  for (const tid of trashedByTrackId.keys()) trashedTrackIds.add(tid);

  const artists = new Map();
  const addArtist = (name) => {
    const cName = canonicalArtist(name);
    const k = norm(cName);
    let ar = artists.get(k);
    if (!ar) { ar = { key: k, name: cName, albums: [], appears: new Set(), linked: new Set(), aliases: [], tracks: 0 }; artists.set(k, ar); }
    else if (cName && ar.name === ar.key && cName !== ar.key) ar.name = cName;
    return ar;
  };

  let total = 0;
  for (const a of allAlbums.values()) {
    const aa = top(a._aa), pa = top(a._pa);
    const rawAa = top(a._rawAa), rawPa = top(a._rawPa);
    a.rawArtist = rawAa ? rawAa[0] : rawPa ? rawPa[0] : '';
    const resolvedArtist = aa ? aa[0] : !pa ? 'Unknown artist' : a._pa.size === 1 || pa[1] / a.tracks.length >= 0.6 ? pa[0] : 'Various Artists';
    a.artist = canonicalArtist(resolvedArtist);
    delete a._aa; delete a._pa; delete a._rawAa; delete a._rawPa;
    a.tracks.sort((x, y) => (x.disc || 1) - (y.disc || 1) || (x.track || 999) - (y.track || 999) || collator.compare(x.name, y.name));
    a.discs = new Set(a.tracks.map((t) => t.disc || 1)).size;
    a.art = artKeyOf(a.tracks[0]);
    for (const t of a.tracks) t.art = a.art;
    a.sortArtist = norm(a.artist);
    a.sortTitle = norm(a.title);

    // Check if this album matches a trash entry by track file IDs (preferred) or by album key.
    let matchedTrash = null;
    for (const t of a.tracks) {
      const hit = trashedByTrackId.get(t.id);
      if (hit) { matchedTrash = hit; break; }
    }
    if (!matchedTrash && trashedByKey.has(a.key)) {
      matchedTrash = trashedByKey.get(a.key);
    }

    if (matchedTrash) {
      a.trashed = true;
      a.trashEntryKey = matchedTrash.key || a.key;
      trashedAlbums.set(a.key, a);
      if (matchedTrash.key && matchedTrash.key !== a.key) {
        trashedAlbums.set(matchedTrash.key, a);
      }
      for (const t of a.tracks) {
        t.trashed = true;
        trashedTrackIds.add(t.id);
      }
      continue;
    }

    a.trashed = false;
    albums.set(a.key, a);
    for (const t of a.tracks) {
      t.trashed = false;
      total += t.duration || 0;
      if (t.albumArtist) noteRawName(t.albumArtist);
      const rPa = rawPrimaryArtist(t.artist);
      if (rPa) noteRawName(rPa);
    }
    const ar = addArtist(a.artist);
    ar.albums.push(a);
    ar.tracks += a.tracks.length;
    for (const t of a.tracks) {
      const p = primaryArtist(t.artist);
      if (p && norm(p) !== ar.key) { const o = addArtist(p); o.appears.add(a); o.tracks++; }
    }
  }

  // Apply extra artist links (list a collaboration album under a second artist without altering a.artist or lib.albumList).
  // Since `albums` only contains non-trashed albums, trashed collaboration albums are excluded automatically.
  const extraLinks = state.artistLinks?.extra || {};
  for (const [akey, extraMap] of Object.entries(extraLinks)) {
    const a = albums.get(akey);
    if (!a || !extraMap || typeof extraMap !== 'object') continue;
    for (const [rawKey, entry] of Object.entries(extraMap)) {
      if (!entry || entry.deleted) continue;
      const targetName = canonicalArtist(entry.name || rawKey);
      const targetKey = norm(targetName);
      if (!targetKey || targetKey === norm(a.artist)) continue;
      const ar = addArtist(targetName);
      if (!ar.albums.includes(a)) {
        // Count how many tracks from this album were already counted as guest appearances on ar.
        let guestTracks = 0;
        if (ar.appears.has(a)) {
          for (const t of a.tracks) if (norm(primaryArtist(t.artist)) === ar.key) guestTracks++;
          ar.appears.delete(a);
        }
        ar.albums.push(a);
        ar.linked.add(a.key);
        ar.tracks += a.tracks.length - guestTracks;
      }
    }
  }
  // Attach merged alias names to their canonical artist so the artist page can show "Also known as: ..."
  // and search can match old names too.
  const merges = state.artistLinks?.merges || {};
  for (const [aliasKey, m] of Object.entries(merges)) {
    if (!m || m.deleted || !m.to) continue;
    const cName = canonicalArtist(m.to);
    const cKey = norm(cName);
    if (!cKey) continue;
    const ar = artists.get(cKey);
    if (!ar) continue;
    const seen = rawNamesByNorm.get(aliasKey);
    if (seen && seen.size) {
      for (const s of seen) if (s !== ar.name && !ar.aliases.includes(s)) ar.aliases.push(s);
    }
    const fallback = m.from || (cKey !== aliasKey ? aliasKey : '');
    if (fallback && fallback !== ar.name && !ar.aliases.includes(fallback)) ar.aliases.push(fallback);
  }
  lib.rawNamesByNorm = rawNamesByNorm;
  for (const ar of artists.values()) {
    ar.aliases.sort((x, y) => collator.compare(x, y));
    ar.albums.sort((x, y) => (x.year || 9999) - (y.year || 9999) || collator.compare(x.title, y.title));
    ar.appears = [...ar.appears].filter((a) => !ar.albums.includes(a)).sort((x, y) => (x.year || 9999) - (y.year || 9999));
  }
  const albumList = [...albums.values()].sort((x, y) =>
    collator.compare(x.sortArtist, y.sortArtist) || (x.year || 0) - (y.year || 0) || collator.compare(x.sortTitle, y.sortTitle));
  const songs = [];
  for (const a of albumList) for (const t of a.tracks) songs.push(t);

  const genres = new Map();
  for (const t of songs) {
    if (!t.genre) continue;
    const k = norm(t.genre);
    let g = genres.get(k);
    if (!g) { g = { key: k, name: t.genre, tracks: [], albums: new Set() }; genres.set(k, g); }
    g.tracks.push(t); g.albums.add(t.akey);
  }
  const folderKids = new Map(), folderTracks = new Map();
  for (const f of lib.folders.values()) {
    if (f.parent === null || f.parent === undefined) continue;
    if (!folderKids.has(f.parent)) folderKids.set(f.parent, []);
    folderKids.get(f.parent).push(f);
  }
  for (const list of folderKids.values()) list.sort((x, y) => collator.compare(x.name, y.name));
  // Only include non-trashed songs in folder views.
  for (const t of songs) {
    if (!folderTracks.has(t.folder)) folderTracks.set(t.folder, []);
    folderTracks.get(t.folder).push(t);
  }
  for (const list of folderTracks.values()) list.sort((x, y) => collator.compare(x.name, y.name));

  // Build search index including canonical artists, linked artists, and aliases.
  const albumLinkedNames = new Map();
  for (const ar of artists.values()) {
    for (const akey of ar.linked) {
      let arr = albumLinkedNames.get(akey);
      if (!arr) albumLinkedNames.set(akey, (arr = []));
      arr.push(ar.name, ...(ar.aliases || []));
    }
  }
  const albumLinkedSearch = new Map();
  for (const [akey, arr] of albumLinkedNames) {
    albumLinkedSearch.set(akey, norm(arr.join(' ')));
  }
  Object.assign(lib, {
    albums, albumList, albumLinkedSearch, songs, trashedAlbums, trashedTrackIds,
    genres, folderKids, folderTracks, totalDuration: total,
    artists, artistList: [...artists.values()].filter((a) => a.albums.length).sort((x, y) => collator.compare(x.key, y.key)),
    genreList: [...genres.values()].sort((x, y) => y.tracks.length - x.tracks.length),
    search: songs.map((t) => {
      const cArt = canonicalArtist(t.artist);
      const cAa = canonicalArtist(t.albumArtist);
      const extraNames = albumLinkedSearch.get(t.akey) || '';
      return [t, norm(`${t.title} ${t.artist} ${cArt} ${t.album} ${t.albumArtist} ${cAa} ${extraNames} ${t.genre}`)];
    }),
  });
  emit('library');
}

export function search(q) {
  const words = norm(q).split(' ').filter(Boolean);
  if (!words.length) return null;
  const match = (s) => words.every((w) => s.includes(w));
  const songs = [];
  for (const [t, hay] of lib.search) if (match(hay)) songs.push(t);
  const artists = lib.artistList.filter((a) => match(`${a.key} ${(a.aliases || []).map(norm).join(' ')}`)).slice(0, 12);
  const albums = lib.albumList.filter((a) => {
    const linked = lib.albumLinkedSearch?.get(a.key) || '';
    return match(`${a.sortTitle} ${a.sortArtist} ${linked} ${a.year || ''}`);
  }).slice(0, 24);
  return { songs, artists, albums };
}

// ── Choosing the music folder ─────────────────────────
export async function chooseRoot(idOrUrl, opts = {}) {
  if (isLocalMode()) {
    const root = await local.pickDirectory(opts);
    if (!root) return null;
    lib.root = root;
    await saveMeta();
    return root;
  }
  let root;
  if (idOrUrl) {
    const id = String(idOrUrl).match(/folders\/([\w-]{10,})/)?.[1] || String(idOrUrl).match(/[?&]id=([\w-]{10,})/)?.[1] || idOrUrl.trim();
    const f = await drive.getFile(id, 'id,name,mimeType');
    if (f.mimeType !== 'application/vnd.google-apps.folder') throw new Error('That link is not a folder.');
    root = { id: f.id, name: f.name };
  } else {
    const found = await drive.findFolders(CONFIG.ROOT_FOLDER_NAME);
    if (!found.length) throw new Error(`No folder named “${CONFIG.ROOT_FOLDER_NAME}” was found in your Drive. Open Settings and paste the link to your music folder.`);
    root = { id: found[0].id, name: found[0].name };
  }
  if (lib.root?.id !== root.id) {
    lib.tracks.clear(); lib.folders.clear(); lib.images.clear(); lib.lrc.clear(); lib.m3u.clear(); lib.changeToken = ''; pathCache.clear();
    await idb.clear('tracks');
  }
  lib.root = root;
  await saveMeta();
  return root;
}

// ── Sync: list the folder tree and diff against the cache ──
const emitScan = () => emit('scan', lib.scan);
const emitScanSoon = throttle(emitScan, 400);

export async function sync({ full = false, confirmRemoval = false } = {}) {
  if (lib.scan.phase === 'listing') return null;
  lib.scan.phase = 'listing'; lib.scan.error = ''; lib.scan.listed = { folders: 0, files: 0 }; emitScan();
  try {
    const localMode = isLocalMode();
    const prevTrackCount = lib.tracks.size;
    let folders, files;
    const prevFolders = new Map(lib.folders);
    const prevImages = new Map(lib.images);
    const prevLrc = new Map(lib.lrc);
    const prevM3u = new Map(lib.m3u);
    let partialScan = false;
    let startToken = '';
    let localRes = null;
    const cachedCountByRoot = new Map();
    const cachedRootKeys = new Set();
    const allLocalRoots = localMode ? local.getRoots() : [];
    if (localMode && !allLocalRoots.length) {
      await loadDefaultLibrary({ forceFetch: true });
      lib.scan.phase = '';
      emitScan();
      return { mode: 'full', added: 0, changed: 0, removed: 0, unchanged: lib.songs.length, matched: lib.songs.length, historyNotFound: 0, total: lib.songs.length };
    }
    if (localMode) {
      const knownIds = new Set();
      for (const id of lib.tracks.keys()) if (!isDefaultId(id)) knownIds.add(id);
      for (const list of prevImages.values()) for (const img of list || []) if (img?.id && !isDefaultId(img.id)) knownIds.add(img.id);
      for (const lid of prevLrc.values()) if (lid && !isDefaultId(lid)) knownIds.add(lid);
      for (const mid of prevM3u.keys()) if (mid) knownIds.add(mid);
      for (const r of allLocalRoots) cachedCountByRoot.set(r.key, 0);
      for (const id of lib.tracks.keys()) {
        if (isDefaultId(id)) continue;
        for (const r of allLocalRoots) {
          if (local.trackBelongsToRoot(id, r, allLocalRoots)) {
            cachedCountByRoot.set(r.key, (cachedCountByRoot.get(r.key) || 0) + 1);
            cachedRootKeys.add(r.key);
            break;
          }
        }
      }
      localRes = await local.listTree((p) => { lib.scan.listed = p; emitScanSoon(); }, {
        waitIdle: () => waitUntilIdle(),
        isPlaying: () => !!lib.playing,
        full,
        knownIds,
        cachedRootKeys,
        stageHandles: true,
      });
      folders = localRes.folders;
      files = localRes.files;
      partialScan = !!localRes.partial;
      // If some roots do not have permission granted yet, preserve their cached folders so their
      // tracks' folder chains and added/tag records stay intact until all folders are granted.
      if (partialScan) {
        for (const [fid, fObj] of prevFolders) {
          if (fid && !folders.has(fid) && local.belongsToUngrantedRoot(fid)) {
            folders.set(fid, fObj);
          }
        }
      }
    } else {
      if (!lib.root) await chooseRoot();
      startToken = await drive.getChangesStartToken().catch(() => '');
      const res = await drive.listTree(lib.root.id, (p) => { lib.scan.listed = p; emitScanSoon(); });
      folders = res.folders;
      files = res.files;
      if (!startToken) startToken = await drive.getChangesStartToken().catch(() => '');
    }
    const images = new Map(), lrc = new Map(), m3u = new Map(), seen = new Set(), changed = [], nextTracks = [];
    if (localMode && partialScan) {
      for (const [fid, list] of prevImages) if (local.belongsToUngrantedRoot(fid)) images.set(fid, list);
      for (const [k, v] of prevLrc) if (local.belongsToUngrantedRoot(k)) lrc.set(k, v);
      for (const [k, v] of prevM3u) if (local.belongsToUngrantedRoot(k)) m3u.set(k, v);
    }
    // In Local mode, file.lastModified on a flash drive is often a bulk copy date or arbitrary.
    // Tracks seen on the initial scan get the baseline timestamp (state.playsSeed || scanTime),
    // and tracks first discovered on a later rescan (when lib.lastSync > 0) get the rescan time.
    const scanTime = Date.now();
    const isInitialLocalScan = localMode && !lib.lastSync && !lib.tracks.size;
    const localBaselineAdded = isInitialLocalScan ? (state.playsSeed || scanTime) : scanTime;
    let added = 0, updatedCount = 0, unchanged = 0, matched = 0;
    for (const f of files) {
      const ext = extOf(f.name);
      if (IMAGE_EXT.has(ext)) {
        if (f.quickKnown) {
          const cachedImg = (prevImages.get(f.folder) || []).find((x) => x.id === f.id);
          if (!images.has(f.folder)) images.set(f.folder, []);
          images.get(f.folder).push(cachedImg || { id: f.id, name: f.name, size: 0 });
          continue;
        }
        if (!images.has(f.folder)) images.set(f.folder, []);
        images.get(f.folder).push({ id: f.id, name: f.name, size: f.size });
        continue;
      }
      if (ext === 'lrc') { lrc.set(`${f.folder}/${baseOf(f.name).toLowerCase()}`, f.id); continue; }
      if (ext === 'm3u' || ext === 'm3u8') {
        if (f.quickKnown) {
          const cachedM3u = prevM3u.get(f.id);
          m3u.set(f.id, cachedM3u || { id: f.id, name: f.name, folder: f.folder, mtime: '0' });
        } else {
          m3u.set(f.id, { id: f.id, name: f.name, folder: f.folder, mtime: f.mtime });
        }
        continue;
      }
      if (!f.quickKnown && !AUDIO_EXT.has(ext) && !(f.mime || '').startsWith('audio/')) continue;
      if (f.quickKnown && !AUDIO_EXT.has(ext) && !lib.tracks.has(f.id)) continue;
      seen.add(f.id);
      const old = lib.tracks.get(f.id);
      if (old) matched++;
      if (f.quickKnown && old) {
        unchanged++;
        continue;
      }
      const derived = fromPath(f.name, f.folder);
      if (old && (old.mtime === f.mtime || (localMode && (old.scanned === 1 || old.scanned === 3))) && old.size === f.size) {
        if (old.folder !== f.folder || old.name !== f.name || old.afolder !== derived.afolder || JSON.stringify(old.p) !== JSON.stringify(derived.p) || (localMode && old.mtime !== f.mtime)) {
          Object.assign(old, { folder: f.folder, name: f.name, mtime: f.mtime }, derived);
          changed.push(old);
          updatedCount++;
        } else {
          unchanged++;
        }
        continue;
      }
      if (!old) added++;
      else updatedCount++;
      const addedTs = old?.added || (localMode ? localBaselineAdded : (Date.parse(f.mtime) || scanTime));
      const t = { id: f.id, name: f.name, folder: f.folder, size: Number(f.size) || 0, mtime: f.mtime, ext, added: addedTs, scanned: 0, tg: null, duration: old?.duration || 0, ...derived };
      nextTracks.push(t);
      changed.push(t);
    }
    const allFull = !localMode || (localRes && [...localRes.rootModes.values()].every((m) => m === 'full'));
    const anyQuick = localMode && localRes && [...localRes.rootModes.values()].some((m) => m === 'quick');
    // Safety against an unplugged or partly unreadable drive before mutating the library or handles.
    if (localMode && !confirmRemoval) {
      for (const r of allLocalRoots) {
        if (!localRes?.grantedKeys?.has(r.key)) continue;
        const cachedForRoot = cachedCountByRoot.get(r.key) || 0;
        if (!cachedForRoot) continue;
        let seenForRoot = 0;
        for (const id of seen) {
          if (local.trackBelongsToRoot(id, r, allLocalRoots)) seenForRoot++;
        }
        let removedForRoot = 0;
        for (const id of lib.tracks.keys()) {
          if (local.trackBelongsToRoot(id, r, allLocalRoots) && !seen.has(id)) removedForRoot++;
        }
        if (seenForRoot === 0 || removedForRoot > cachedForRoot * 0.5) {
          lib.scan.phase = '';
          emitScan();
          return {
            blocked: true,
            reason: 'suspicious-drop',
            mode: allFull ? 'full' : 'quick',
            rootName: r.name,
            cachedCount: cachedForRoot,
            removedCount: removedForRoot,
          };
        }
      }
    }
    if (localMode && localRes) {
      lib.root = localRes.root;
      local.applyStagedHandles(localRes.stagedHandles, localRes.grantedKeys);
      // Read any crate-local-state.json / crate-local-index.json / crate-local.json sitting in the
      // connected folders (works even in read-only mode) so cached tags and history merge in automatically.
      const folderDbs = await local.readFolderDatabases().catch(() => null);
      if (folderDbs) {
        for (const st of folderDbs.states || []) {
          await mergeImportedState(st, { hadPriorUnexported: localUnexportedChanges() > 0 });
        }
        for (const ix of folderDbs.libraries || []) {
          await importLibrary(ix, { allowRootMismatch: true }).catch(() => {});
        }
      }
    }
    lib.folders = folders; pathCache.clear();
    for (const t of nextTracks) lib.tracks.set(t.id, t);
    // Never delete tracks belonging to a root folder whose permission hasn't been granted yet!
    const removed = [...lib.tracks.keys()].filter((id) => !isDefaultId(id) && !seen.has(id) && !(localMode && partialScan && local.belongsToUngrantedRoot(id)));
    for (const id of removed) lib.tracks.delete(id);
    // Count how many songs with play history or favorites in state were not found in the folder.
    let historyNotFound = 0;
    if (localMode) {
      const historyIds = new Set([
        ...Object.keys(state.stats || {}).filter((id) => (state.stats[id]?.c || 0) > 0),
        ...Object.keys(state.favorites || {}).filter((id) => (state.favorites[id] || 0) > 0),
      ]);
      for (const id of historyIds) if (!seen.has(id)) historyNotFound++;
    }
    lib.images = images; lib.lrc = lrc; lib.m3u = m3u; lib.lastSync = scanTime;
    if (localMode) {
      if (allFull) lib.lastFullScan = scanTime;
      if (anyQuick) lib.lastQuickScan = scanTime;
    }
    if (!localMode && startToken) lib.changeToken = startToken;
    for (let i = 0; i < changed.length; i += 2000) await idb.putMany('tracks', changed.slice(i, i + 2000).map(strip));
    if (removed.length) await idb.delMany('tracks', removed);
    await saveMeta();
    if (localMode) {
      await remapSubfolderHistory({ persistTracks: true });
    }
    // Auto-remove trash entries whose files are all gone after a complete, verified scan.
    // Safety rules: never auto-remove on partial, offline, empty, or suspiciously small scans,
    // and in Local mode only when all configured folders are connected and granted.
    const suspiciousDrop = prevTrackCount >= 10 && seen.size < prevTrackCount * 0.5;
    if (!isOfflineMode() && seen.size > 0 && !suspiciousDrop && (!localMode || (!partialScan && local.allRootsGranted()))) {
      pruneDeletedTrashEntries(seen, {
        canPruneEntry: (entry) => {
          if (localMode) {
            return !(entry.trackIds || []).some((id) => local.belongsToUngrantedRoot(id));
          }
          return true;
        },
      });
    }
    buildIndex();
    await rematchUnmatchedHistory();
    if (localMode) {
      historyNotFound = 0;
      const historyIds = new Set([
        ...Object.keys(state.stats || {}).filter((id) => (state.stats[id]?.c || 0) > 0),
        ...Object.keys(state.favorites || {}).filter((id) => (state.favorites[id] || 0) > 0),
      ]);
      for (const id of historyIds) if (!lib.tracks.has(id)) historyNotFound++;
    }
    lib.scan.phase = '';
    emitScan();
    if (localMode && local.saveInFolderOn() && !partialScan) {
      syncLocalFolderStateNow().catch(() => {});
      if (![...lib.tracks.values()].some((t) => !t.scanned)) {
        local.writeFolderIndex(exportLibrary()).catch(() => {});
      }
    }
    startTagScan();
    return { mode: allFull ? 'full' : 'quick', added, changed: updatedCount, removed: removed.length, unchanged, matched, historyNotFound, total: lib.songs.length };
  } catch (e) {
    lib.scan.phase = '';
    lib.scan.error = e instanceof AuthError ? '' : e.message;
    emitScan();
    throw e;
  }
}

// ── Incremental library check via the Google Drive changes feed ──
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const CHECK_COOLDOWN_MS = 60 * 1000;
let checkingChanges = null;
let lastChangesCheckAt = 0;

export async function checkLibraryChanges({ force = false } = {}) {
  if (isLocalMode() || isOfflineMode() || lib.scan.phase) return null;
  if (!force && Date.now() - lastChangesCheckAt < CHECK_COOLDOWN_MS) return null;
  if (checkingChanges) return checkingChanges;
  if (!lib.root?.id || !lib.tracks.size || !lib.changeToken) {
    return sync();
  }
  checkingChanges = (async () => {
    lastChangesCheckAt = Date.now();
    const prevTrackCount = lib.tracks.size;
    let res;
    try {
      res = await drive.listChanges(lib.changeToken);
    } catch (e) {
      if (e instanceof AuthError || (e instanceof drive.DriveError && e.status === 0)) throw e;
      return sync();
    }
    if (!res || res.tooMany || !res.newStartPageToken) {
      return sync();
    }
    if (!res.changes?.length) {
      if (res.newStartPageToken !== lib.changeToken) {
        lib.changeToken = res.newStartPageToken;
        await saveMeta();
      }
      return { added: 0, removed: 0, updated: 0, changed: false, total: lib.songs.length, incremental: true };
    }

    try {
      const rootId = lib.root.id;
      const changesById = new Map();
      for (const c of res.changes) {
        if (c?.fileId) changesById.set(c.fileId, c);
      }
      // If the Music root folder itself was removed or trashed, fall back to a full sync.
      const rootChange = changesById.get(rootId);
      if (rootChange && (rootChange.removed || rootChange.file?.trashed)) {
        return sync();
      }

      // Work on staged copies until all parent lookups complete so an error never leaves lib half-updated.
      const nextFolders = new Map();
      for (const [fid, f] of lib.folders) nextFolders.set(fid, { ...f });
      const fetchedFolders = new Map();
      const outsideIds = new Set();
      const insideIds = new Set([rootId]);

      const getFolderNode = async (fid) => {
        if (fid === rootId) return { id: rootId, name: '', parent: null };
        if (changesById.has(fid)) {
          const c = changesById.get(fid);
          if (c.removed || c.file?.trashed || !c.file || c.file.mimeType !== FOLDER_MIME) return null;
          return { id: fid, name: c.file.name, parent: c.file.parents?.[0] || null };
        }
        if (nextFolders.has(fid)) return nextFolders.get(fid);
        if (fetchedFolders.has(fid)) return fetchedFolders.get(fid);
        try {
          const f = await drive.getFile(fid, 'id,name,mimeType,parents,trashed');
          if (!f || f.trashed || f.mimeType !== FOLDER_MIME) {
            fetchedFolders.set(fid, null);
            return null;
          }
          const node = { id: f.id, name: f.name, parent: f.parents?.[0] || null };
          fetchedFolders.set(fid, node);
          return node;
        } catch (e) {
          if (e instanceof AuthError || (e instanceof drive.DriveError && e.status === 0)) throw e;
          if (e instanceof drive.DriveError && e.status === 404) {
            fetchedFolders.set(fid, null);
            return null;
          }
          throw e;
        }
      };

      const resolveInRoot = async (fid) => {
        if (!fid) return false;
        if (insideIds.has(fid)) return true;
        if (outsideIds.has(fid)) return false;
        const chain = [];
        const seen = new Set();
        let cur = fid;
        while (cur) {
          if (insideIds.has(cur)) {
            for (const node of chain) {
              insideIds.add(node.id);
              nextFolders.set(node.id, node);
            }
            return true;
          }
          if (outsideIds.has(cur) || seen.has(cur) || chain.length >= 64) {
            for (const node of chain) outsideIds.add(node.id);
            return false;
          }
          seen.add(cur);
          const node = await getFolderNode(cur);
          if (!node) {
            outsideIds.add(cur);
            for (const n of chain) outsideIds.add(n.id);
            return false;
          }
          chain.push(node);
          cur = node.parent;
        }
        for (const node of chain) outsideIds.add(node.id);
        return false;
      };

      // Pass 1: Resolve folder changes and verify existing folders still lead to rootId.
      const dirtyFolderIds = new Set();
      const removedFolderIds = new Set();
      let structuralChange = false;

      for (const [id, c] of changesById) {
        const isKnownFolder = lib.folders.has(id);
        const isFolderChange = c.file?.mimeType === FOLDER_MIME || isKnownFolder;
        if (!isFolderChange) continue;
        if (c.removed || c.file?.trashed || (c.file && c.file.mimeType !== FOLDER_MIME)) {
          if (isKnownFolder) {
            removedFolderIds.add(id);
            outsideIds.add(id);
            nextFolders.delete(id);
            structuralChange = true;
          }
          continue;
        }
        const ok = await resolveInRoot(id);
        if (ok) {
          const prev = lib.folders.get(id);
          const cur = nextFolders.get(id);
          if (!prev || prev.name !== cur.name || prev.parent !== cur.parent) {
            dirtyFolderIds.add(id);
            structuralChange = true;
          }
        } else if (isKnownFolder) {
          removedFolderIds.add(id);
          nextFolders.delete(id);
          structuralChange = true;
        }
      }

      // If any known folder changed or was removed, verify all remaining folders in nextFolders still trace to rootId.
      if (removedFolderIds.size || dirtyFolderIds.size) {
        for (const fid of [...nextFolders.keys()]) {
          if (fid === rootId) continue;
          const ok = await resolveInRoot(fid);
          if (!ok) {
            removedFolderIds.add(fid);
            nextFolders.delete(fid);
            structuralChange = true;
          }
        }
      }

      // Resolve parents of all non-folder file changes before mutating lib.
      const fileActions = [];
      for (const [id, c] of changesById) {
        if (c.file?.mimeType === FOLDER_MIME || lib.folders.has(id) || nextFolders.has(id)) continue;
        if (c.removed || c.file?.trashed || !c.file || c.file.mimeType === SHORTCUT_MIME) {
          fileActions.push({ kind: 'remove', id });
          continue;
        }
        const f = c.file;
        const parent = (f.parents || []).find((p) => nextFolders.has(p)) || f.parents?.[0] || null;
        const ok = await resolveInRoot(parent);
        if (!ok) {
          fileActions.push({ kind: 'remove', id });
          continue;
        }
        fileActions.push({ kind: 'upsert', id, f, parent });
      }

      // Pass 2: All network lookups succeeded; apply changes to lib in memory.
      const nextImages = new Map();
      for (const [fid, list] of lib.images) {
        if (nextFolders.has(fid)) nextImages.set(fid, list.map((x) => ({ ...x })));
        else structuralChange = true;
      }
      const nextLrc = new Map();
      for (const [k, fid] of lib.lrc) {
        const folderId = k.slice(0, k.indexOf('/'));
        if (nextFolders.has(folderId)) nextLrc.set(k, fid);
        else structuralChange = true;
      }
      const nextM3u = new Map();
      for (const [mid, m] of lib.m3u) {
        if (nextFolders.has(m.folder)) nextM3u.set(mid, { ...m });
        else structuralChange = true;
      }

      lib.folders = nextFolders;
      pathCache.clear();

      const removedTrackIds = new Set();
      const stagedTracks = new Map();
      let addedCount = 0;

      // Remove tracks whose folder was removed or moved outside the Music root.
      if (removedFolderIds.size) {
        for (const [tid, t] of lib.tracks) {
          if (!nextFolders.has(t.folder)) {
            removedTrackIds.add(tid);
            structuralChange = true;
          }
        }
      }

      const removeAuxFile = (fileId) => {
        for (const [fid, arr] of nextImages) {
          const idx = arr.findIndex((x) => x.id === fileId);
          if (idx >= 0) {
            arr.splice(idx, 1);
            if (!arr.length) nextImages.delete(fid);
            artMem.delete(fid);
            lib.artKeys.delete(fid);
            idb.del('art', fid).catch(() => {});
            structuralChange = true;
          }
        }
        for (const [k, lid] of nextLrc) {
          if (lid === fileId) {
            nextLrc.delete(k);
            structuralChange = true;
          }
        }
        if (nextM3u.delete(fileId)) structuralChange = true;
      };

      const scanTime = Date.now();
      for (const act of fileActions) {
        if (act.kind === 'remove') {
          if (lib.tracks.has(act.id)) {
            removedTrackIds.add(act.id);
            stagedTracks.delete(act.id);
            structuralChange = true;
          }
          removeAuxFile(act.id);
          continue;
        }
        const { f, parent } = act;
        const ext = extOf(f.name);
        const size = Number(f.size) || 0;
        const mtime = f.modifiedTime;

        if (IMAGE_EXT.has(ext)) {
          removeAuxFile(f.id);
          if (!nextImages.has(parent)) nextImages.set(parent, []);
          nextImages.get(parent).push({ id: f.id, name: f.name, size });
          artMem.delete(parent);
          lib.artKeys.delete(parent);
          idb.del('art', parent).catch(() => {});
          structuralChange = true;
          continue;
        }
        if (ext === 'lrc') {
          removeAuxFile(f.id);
          nextLrc.set(`${parent}/${baseOf(f.name).toLowerCase()}`, f.id);
          structuralChange = true;
          continue;
        }
        if (ext === 'm3u' || ext === 'm3u8') {
          nextM3u.set(f.id, { id: f.id, name: f.name, folder: parent, mtime });
          structuralChange = true;
          continue;
        }
        if (!AUDIO_EXT.has(ext) && !(f.mimeType || '').startsWith('audio/')) continue;

        removedTrackIds.delete(f.id);
        const old = lib.tracks.get(f.id);
        const derived = fromPath(f.name, parent);
        if (old && old.mtime === mtime && old.size === size) {
          if (old.folder !== parent || old.name !== f.name || old.afolder !== derived.afolder || JSON.stringify(old.p) !== JSON.stringify(derived.p)) {
            Object.assign(old, { folder: parent, name: f.name, mtime }, derived);
            stagedTracks.set(old.id, old);
            structuralChange = true;
          }
          continue;
        }
        if (!old) addedCount++;
        const addedTs = old?.added || Date.parse(mtime) || scanTime;
        const t = { id: f.id, name: f.name, folder: parent, size, mtime, ext, added: addedTs, scanned: 0, tg: null, duration: old?.duration || 0, ...derived };
        stagedTracks.set(t.id, t);
        structuralChange = true;
      }

      // Re-derive path info for all tracks inside renamed or moved folders (including album subfolders).
      if (dirtyFolderIds.size) {
        for (const [tid, t] of lib.tracks) {
          if (removedTrackIds.has(tid) || stagedTracks.has(tid)) continue;
          const chain = folderChain(t.folder);
          if (chain.some((fo) => dirtyFolderIds.has(fo.id))) {
            const derived = fromPath(t.name, t.folder);
            if (t.afolder !== derived.afolder || JSON.stringify(t.p) !== JSON.stringify(derived.p)) {
              Object.assign(t, derived);
              stagedTracks.set(tid, t);
            }
            structuralChange = true;
          }
        }
      }

      for (const tid of removedTrackIds) lib.tracks.delete(tid);
      for (const [tid, t] of stagedTracks) lib.tracks.set(tid, t);
      lib.images = nextImages;
      lib.lrc = nextLrc;
      lib.m3u = nextM3u;
      lib.changeToken = res.newStartPageToken;

      const changedList = [...stagedTracks.values()];
      for (let i = 0; i < changedList.length; i += 2000) {
        await idb.putMany('tracks', changedList.slice(i, i + 2000).map(strip));
      }
      if (removedTrackIds.size) {
        await idb.delMany('tracks', [...removedTrackIds]);
      }
      await saveMeta();

      // If files or folders were removed, auto-remove any trash entry whose files are now all gone from Drive.
      if (removedTrackIds.size > 0 || removedFolderIds.size > 0) {
        const suspiciousDrop = prevTrackCount >= 10 && lib.tracks.size < prevTrackCount * 0.5;
        if (!isOfflineMode() && lib.tracks.size > 0 && !suspiciousDrop) {
          const present = new Set(lib.tracks.keys());
          if (pruneDeletedTrashEntries(present) > 0) {
            structuralChange = true;
          }
        }
      }

      if (structuralChange) {
        buildIndex();
        await rematchUnmatchedHistory();
        startTagScan();
      }
      return {
        added: addedCount,
        removed: removedTrackIds.size,
        updated: Math.max(0, stagedTracks.size - addedCount),
        changed: structuralChange,
        total: lib.songs.length,
        incremental: true,
      };
    } catch (e) {
      if (e instanceof AuthError || (e instanceof drive.DriveError && e.status === 0)) throw e;
      return sync();
    }
  })().finally(() => {
    checkingChanges = null;
  });
  return checkingChanges;
}

// ── Background tag reading ────────────────────────────

on('playstate', (p) => { lib.playing = !!p?.playing; });

// Shared idle gate: yields to active song loads and Local mode preload reads (and optional scan pause).
export async function waitUntilIdle({ respectPause = false, shouldStop = null } = {}) {
  while ((lib.busy || lib.preloadBusy || (respectPause && lib.scan.paused)) && !isOfflineMode() && !shouldStop?.()) {
    await sleep(250);
  }
}

export function hasCachedTracksForGrantedFolders() {
  const granted = local.getRoots().filter((r) => r.perm === 'granted');
  if (!granted.length) return false;
  const userIds = [];
  for (const [id, t] of lib.tracks) {
    if (!isDefaultTrack(t)) userIds.push(id);
  }
  if (!userIds.length) return false;
  const nonEmptyPrefixes = local.getRoots().filter((r) => r.prefix).map((r) => r.prefix);
  return granted.every((r) => {
    if (r.prefix) return userIds.some((id) => id.startsWith(r.prefix + '/'));
    return userIds.some((id) => !nonEmptyPrefixes.some((p) => id === p || id.startsWith(p + '/')));
  });
}

// Reads one file's tags from Drive, a local file, or an already-downloaded blob.
async function scanOne(t, blob = null) {
  const localMode = isLocalMode();
  const localRangeYielding = async (a, b) => {
    await waitUntilIdle();
    return local.range(t.id, a, b);
  };
  const get = blob
    ? async (a, b) => new Uint8Array(await blob.slice(a, b + 1).arrayBuffer())
    : localMode
      ? localRangeYielding
      : (a, b) => drive.range(t.id, a, b);
  const headSize = blob ? 262144 : localMode ? 65535 : 32767;
  const head = blob
    ? new Uint8Array(await blob.slice(0, headSize).arrayBuffer())
    : localMode
      ? await localRangeYielding(0, Math.min(headSize, Math.max(0, t.size - 1)))
      : await drive.range(t.id, 0, Math.min(headSize, Math.max(0, t.size - 1)));
  const tg = await readTags({ head, size: blob ? blob.size : t.size, ext: t.ext, wantPicture: !!blob, get });
  applyTags(t, tg);
  t.scanned = 1;
  flatten(t);
  if (tg.pic) {
    const key = artKeyOf(t);
    if (!lib.artKeys.has(key) && !lib.images.get(t.afolder)?.length) {
      lib.artKeys.add(key);
      storeArt(key, new Blob([tg.pic.data], { type: tg.pic.mime })).catch(() => lib.artKeys.delete(key));
    }
  }
}
const rebuildSoon = debounce(buildIndex, 1200);
const reading = new Set();

// Reads tags right away for songs you're looking at (an album page), instead of
// waiting for the background scan to reach them.
export async function readTagsNow(tracks) {
  if (isOfflineMode()) return false;
  if (isLocalMode() && local.localPermState() !== 'granted') return false;
  const todo = tracks.filter((t) => !t.scanned && !reading.has(t.id));
  if (!todo.length) return false;
  for (const t of todo) reading.add(t.id);
  await pool(todo, isLocalMode() ? 2 : 4, async (t) => {
    try { await scanOne(t); } catch (e) {
      if (!(e instanceof AuthError) && !(e instanceof LocalDriveError) && !(e instanceof drive.DriveError && e.status === 0)) t.scanned = 2;
    }
    finally { reading.delete(t.id); }
  });
  const done = todo.filter((t) => t.scanned);
  if (done.length) { await idb.putMany('tracks', done.map(strip)); rebuildSoon(); }
  return done.length > 0;
}

// When a song is played, the whole file is already downloaded: read its tags for free.
export async function tagsFromBlob(t, blob) {
  if (!t || t.scanned === 1 || reading.has(t.id)) return;
  reading.add(t.id);
  try { await scanOne(t, blob); await idb.put('tracks', strip(t)); rebuildSoon(); }
  catch { /* keep what we have */ }
  finally { reading.delete(t.id); }
}
let resumeOnAuth = null;
let tagScanStarting = false;
on('offlinemode', () => { if (!isOfflineMode() && !lib.scan.running) startTagScan(); });
on('local-perm', (s) => {
  if (!isLocalMode() || s !== 'granted' || lib.scan.running || tagScanStarting) return;
  if (![...lib.tracks.values()].some((t) => !t.scanned)) return;
  waitUntilIdle().then(() => {
    if (isLocalMode() && local.localPermState() === 'granted' && !lib.scan.running && !tagScanStarting && !isOfflineMode()) {
      startTagScan();
    }
  });
});
export async function hydrateTagsFromImport(normalized, map) {
  if (!isLocalMode() || !normalized?.tracks || !map) return 0;
  const entries = map instanceof Map ? [...map.entries()] : Object.entries(map);
  if (!entries.length) return 0;
  const hydrated = [];
  for (const [srcId, targetId] of entries) {
    const t = lib.tracks.get(targetId);
    if (!t || t.scanned || isDefaultId(t.id)) continue;
    const src = normalized.tracks[srcId];
    if (!src || !src.title || src.title === 'Unknown Title (Removed Track)') continue;
    t.tg = {
      title: src.title,
      artist: src.artist || '',
      album: src.album || '',
      year: Number(src.albumYear || src.year) || 0,
    };
    if (src.duration && !t.duration) t.duration = Math.round(Number(src.duration) || 0);
    t.scanned = 3;
    hydrated.push(t);
  }
  if (!hydrated.length) return 0;
  for (let i = 0; i < hydrated.length; i += 2000) {
    await idb.putMany('tracks', hydrated.slice(i, i + 2000).map(strip));
  }
  buildIndex();
  return hydrated.length;
}

export async function startTagScan() {
  if (lib.scan.running || tagScanStarting || isOfflineMode()) return;
  if (isLocalMode() && local.localPermState() !== 'granted') return;
  const pathKey = new Map();
  const keyOf = (t) => {
    let k = pathKey.get(t.folder);
    if (k == null) { k = folderChain(t.folder).map((f) => f.name.toLowerCase()).join('/'); pathKey.set(t.folder, k); }
    return k;
  };
  const unscanned = [...lib.tracks.values()].filter((t) => !t.scanned)
    .map((t) => [keyOf(t), t]).sort((a, b) => collator.compare(a[0], b[0])).map((x) => x[1]);
  const hydrated = [...lib.tracks.values()].filter((t) => t.scanned === 3)
    .map((t) => [keyOf(t), t]).sort((a, b) => collator.compare(a[0], b[0])).map((x) => x[1]);
  const todo = [...unscanned, ...hydrated];
  if (!todo.length) return;
  tagScanStarting = true;
  try {
    await waitUntilIdle({ respectPause: true });
  } finally {
    tagScanStarting = false;
  }
  if (lib.scan.running || isOfflineMode()) return;
  if (isLocalMode() && local.localPermState() !== 'granted') return;
  Object.assign(lib.scan, { running: true, total: todo.length, done: 0, error: '' });
  emitScan();
  const dirty = [];
  const flush = async () => { if (dirty.length) await idb.putMany('tracks', dirty.splice(0).map(strip)); };
  const rebuild = debounce(buildIndex, 6000);
  let stop = '';
  // Slow USB flash drives seek poorly when many files are read concurrently; use 2 workers in Local mode.
  const concurrency = isLocalMode() ? 2 : CONFIG.SCAN_CONCURRENCY;
  await pool(todo, concurrency, async (t) => {
    await waitUntilIdle({ respectPause: true, shouldStop: () => !!stop || lib.scan.cancel });
    if (isOfflineMode()) { stop = 'offline'; return; }
    if (stop || !lib.tracks.has(t.id) || t.scanned === 1 || t.scanned === 2) return;
    try {
      await scanOne(t);
    } catch (e) {
      if (e instanceof LocalDriveError) {
        stop = 'local-drive';
        lib.scan.error = e.message;
        return;
      }
      if (e instanceof AuthError) { stop = isOfflineMode() ? 'offline' : 'auth'; return; }
      if (e instanceof drive.DriveError && (e.status === 0 || e.status === 429 || e.status >= 500)) { stop = 'network'; return; }
      if (t.scanned !== 3) t.scanned = 2; // unreadable; keep filename-based or hydrated info
    }
    dirty.push(t);
    lib.scan.done++;
    emitScanSoon();
    if (dirty.length >= 60) await flush();
    rebuild();
  }, () => !!stop || lib.scan.cancel || isOfflineMode());
  await flush();
  rebuild.flush();
  await rematchUnmatchedHistory();
  lib.scan.running = false; lib.scan.cancel = false;
  emitScan();
  if (isLocalMode() && !stop && local.saveInFolderOn()) {
    local.writeFolderIndex(exportLibrary()).catch(() => {});
  }
  if (stop === 'auth' && !resumeOnAuth) {
    resumeOnAuth = on('auth', () => { resumeOnAuth?.(); resumeOnAuth = null; startTagScan(); });
  } else if (stop === 'network') {
    setTimeout(startTagScan, 60_000);
  }
}
export function applyTags(t, tg) {
  t.tg = {
    title: tg.title || '', artist: tg.artist || '', albumArtist: tg.albumArtist || '', album: tg.album || '',
    track: tg.track || 0, disc: tg.disc || 0, year: tg.year || 0, genre: tg.genre || '',
  };
  if (tg.duration > 0) t.duration = tg.duration;
}
export async function setDuration(t, d) {
  if (!t || !(d > 0) || Math.abs((t.duration || 0) - d) < 1) return;
  t.duration = d;
  if (!isDefaultTrack(t)) await idb.put('tracks', strip(t));
}
export function resetScan() {
  const userTracks = [...lib.tracks.values()].filter((t) => !isDefaultTrack(t));
  for (const t of userTracks) t.scanned = 0;
  return idb.putMany('tracks', userTracks.map(strip)).then(startTagScan);
}

// ── Album art ─────────────────────────────────────────
const artMem = new Map(), artInflight = new Map();
let artActive = 0;
const artWaiters = [];
// Newest request first, so art for what is on screen now wins over art scrolled past.
const artSlot = async () => { while (artActive >= 6) await new Promise((r) => artWaiters.push(r)); artActive++; };
const artDone = () => { artActive--; artWaiters.pop()?.(); };

// undefined = not looked up yet, null = this album has no art, object = ready.
export function artCached(key) { return artMem.has(key) ? artMem.get(key) : undefined; }
export function artFor(key, want) {
  if (!key) return Promise.resolve(null);
  if (artMem.has(key)) return Promise.resolve(artMem.get(key));
  const always = () => true;
  const inflight = artInflight.get(key);
  if (inflight) { inflight.wants.push(want || always); return inflight.p; }
  const entry = { wants: [want || always] };
  // Pages re-render while tags are read, replacing the elements that asked for
  // art. Only give up if none of the elements that asked are still on screen.
  const wanted = () => entry.wants.some((f) => f());
  entry.p = (async () => {
    let rec = await idb.get('art', key);
    const stale = rec?.none && Date.now() - rec.t > 7 * 864e5;
    const isDefArt = isDefaultId(key);
    const canFetch = !isOfflineMode() && (!isLocalMode() || isDefArt || local.localPermState() === 'granted');
    if ((!rec || stale) && canFetch) {
      await artSlot();
      if (!wanted() || isOfflineMode() || (isLocalMode() && !isDefArt && local.localPermState() !== 'granted')) { artDone(); return undefined; }
      try { rec = await fetchArt(key); }
      catch (e) { rec = null; if (e instanceof AuthError || e instanceof LocalDriveError) return null; }
      finally { artDone(); }
    }
    if (!rec || rec.none) { if (rec?.none) artMem.set(key, null); return null; }
    const v = { url: URL.createObjectURL(rec.blob), color: rec.color };
    artMem.set(key, v);
    return v;
  })();
  artInflight.set(key, entry);
  entry.p.finally(() => { if (artInflight.get(key) === entry) artInflight.delete(key); });
  return entry.p;
}

const COVER_NAMES = [/^(cover|folder|front)\b/i, /album|art|cd|scan/i];
async function fetchArt(key) {
  const a = lib.albums.get(key)
    || lib.albumList.find((x) => x.art === key)
    || lib.trashedAlbums?.get(key)
    || [...(lib.trashedAlbums?.values() || [])].find((x) => x.art === key);
  if (!a) return null;
  const localMode = isLocalMode();
  const folders = [a.folder, ...new Set(a.tracks.map((t) => t.folder))];
  let imgs = [];
  for (const f of folders) { imgs = lib.images.get(f) || []; if (imgs.length) break; }
  if (imgs.length) {
    const score = (i) => (COVER_NAMES[0].test(i.name) ? 0 : COVER_NAMES[1].test(i.name) ? 1 : 2) + (/back|inlay|disc|cd\d/i.test(i.name) ? 3 : 0);
    const img = [...imgs].sort((x, y) => score(x) - score(y) || y.size - x.size).find((i) => i.size < 25e6);
    if (img) {
      try {
        const blob = localMode ? await local.media(img.id) : await drive.media(img.id);
        return await storeArt(key, blob);
      } catch (e) { if (e instanceof AuthError || e instanceof LocalDriveError) throw e; }
    }
  }
  for (const t of a.tracks.slice(0, 2)) {
    try {
      const head = localMode
        ? await local.range(t.id, 0, Math.min(262143, t.size - 1))
        : await drive.range(t.id, 0, Math.min(262143, t.size - 1));
      const get = localMode ? (s, e) => local.range(t.id, s, e) : (s, e) => drive.range(t.id, s, e);
      const tg = await readTags({ head, size: t.size, ext: t.ext, wantPicture: true, get });
      if (tg.pic) return await storeArt(key, new Blob([tg.pic.data], { type: tg.pic.mime }));
    } catch (e) { if (e instanceof AuthError || e instanceof LocalDriveError) throw e; }
  }
  const none = { none: true, t: Date.now() };
  await idb.put('art', none, key);
  return none;
}

export async function storeArt(key, blob) {
  const rec = await shrink(blob);
  await idb.put('art', rec, key);
  lib.artKeys.add(key);
  if (artMem.has(key) && artMem.get(key) === null) artMem.delete(key);
  emit('art', key);
  return rec;
}
async function shrink(blob) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, 520 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d');
  x.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const color = dominant(c);
  const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  return { blob: out, color, t: Date.now() };
}
function dominant(src) {
  const c = document.createElement('canvas');
  c.width = c.height = 24;
  const x = c.getContext('2d');
  x.drawImage(src, 0, 0, 24, 24);
  const d = x.getImageData(0, 0, 24, 24).data;
  let r = 0, g = 0, b = 0, wsum = 0;
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i], G = d[i + 1], B = d[i + 2];
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    const sat = mx ? (mx - mn) / mx : 0, lum = (mx + mn) / 510;
    const w = 0.05 + sat * sat * (1 - Math.abs(lum - 0.5) * 1.4);
    r += R * w; g += G * w; b += B * w; wsum += w;
  }
  return [r / wsum, g / wsum, b / wsum].map(Math.round).join(',');
}

// ── Shared library index (see sharedindex.js) & Local backup library index ──
// Compact rows; anything that can be worked out from folder names is left out.
export function exportLibrary() {
  return {
    v: 1, root: lib.root, lastSync: lib.lastSync, changeToken: lib.changeToken || '',
    folders: [...lib.folders.values()].filter((f) => !isDefaultId(f.id) && !f.isDefaultOnly).map((f) => [f.id, f.name, f.parent]),
    images: [...lib.images].filter(([fid]) => !isDefaultId(fid)),
    lrc: [...lib.lrc].filter(([k, lid]) => !isDefaultId(k) && !isDefaultId(lid)),
    tracks: [...lib.tracks.values()].filter((t) => !isDefaultTrack(t)).map((t) => {
      const g = (t.scanned === 1 || t.scanned === 3) && t.tg ? t.tg : {};
      return [t.id, t.name, t.folder, t.size, t.mtime, t.added, t.scanned || 0, t.duration ? Math.round(t.duration * 10) / 10 : 0,
        g.title || '', g.artist || '', g.albumArtist || '', g.album || '', g.track || 0, g.disc || 0, g.year || 0, g.genre || ''];
    }),
  };
}
const rowTags = (r) => ({ title: r[8], artist: r[9], albumArtist: r[10], album: r[11], track: r[12], disc: r[13], year: r[14], genre: r[15] });

// On an empty device: take the whole library. Otherwise: only fill in tags, durations,
// and earlier added dates this device hasn't got yet.
export async function importLibrary(data, { allowRootMismatch = false } = {}) {
  if (!data || data.v !== 1 || !data.root || !Array.isArray(data.tracks)) return false;
  if (!allowRootMismatch && lib.root && lib.root.id !== data.root.id) return false;
  const changed = [];
  const hasUserTracks = [...lib.tracks.values()].some((t) => !isDefaultTrack(t));
  if (!hasUserTracks) {
    lib.root = data.root;
    lib.folders = new Map(data.folders.map(([id, name, parent]) => [id, { id, name, parent }]));
    lib.images = new Map(data.images || []);
    lib.lrc = new Map(data.lrc || []);
    lib.lastSync = data.lastSync || 0;
    if (data.changeToken) lib.changeToken = data.changeToken;
    pathCache.clear();
    for (const r of data.tracks) {
      const [id, name, folder, size, mtime, added, scanned, duration] = r;
      const t = { id, name, folder, size: Number(size) || 0, mtime, added, ext: extOf(name), scanned, duration, tg: (scanned === 1 || scanned === 3) ? rowTags(r) : null, ...fromPath(name, folder) };
      lib.tracks.set(id, t);
      changed.push(t);
    }
    await saveMeta();
  } else {
    for (const r of data.tracks) {
      const t = lib.tracks.get(r[0]);
      if (!t) continue;
      let dirty = false;
      // Preserve the earliest added date so cooling rings and Recently Added stay consistent across PCs.
      if (r[5] > 0 && (!t.added || r[5] < t.added)) { t.added = r[5]; dirty = true; }
      if (t.size === r[3] && (t.mtime === r[4] || isLocalMode())) {
        if (t.scanned !== 1 && (r[6] === 1 || (t.scanned !== 3 && r[6] === 3))) { t.tg = rowTags(r); t.scanned = r[6]; if (r[7]) t.duration = r[7]; dirty = true; }
        else if (!t.duration && r[7]) { t.duration = r[7]; dirty = true; }
      }
      if (dirty) changed.push(t);
    }
    if (data.lastSync && (!lib.lastSync || data.lastSync > lib.lastSync)) {
      lib.lastSync = data.lastSync;
      await saveMeta();
    }
  }
  if (!changed.length) return false;
  for (let i = 0; i < changed.length; i += 2000) await idb.putMany('tracks', changed.slice(i, i + 2000).map(strip));
  buildIndex();
  await rematchUnmatchedHistory();
  return changed.length;
}
export const scannedCount = () => { let n = 0; for (const t of lib.tracks.values()) if (t.scanned === 1 || t.scanned === 3) n++; return n; };

// ── Thumbnails shared between devices ──
let thumbIdx = new Map();
const thumbUrls = new Map();
export const thumbIndex = () => thumbIdx;
export function setThumbIndex(m) {
  for (const u of thumbUrls.values()) URL.revokeObjectURL(u);
  thumbUrls.clear();
  thumbIdx = m;
  emit('thumbs');
}
export function thumbFor(key) {
  const e = key && thumbIdx.get(key);
  if (!e) return null;
  let url = thumbUrls.get(key);
  if (!url) { url = URL.createObjectURL(e.blob.slice(e.start, e.start + e.len, 'image/jpeg')); thumbUrls.set(key, url); }
  return { url, color: e.color };
}
export async function makeThumb(blob) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, 120 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * s)); c.height = Math.max(1, Math.round(bmp.height * s));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.72));
}

// A song's path inside the Music folder, like "Nas/Illmatic/01 Genesis.mp3".
export const pathOf = (t) => [...folderChain(t.folder).map((f) => f.name), t.name].join('/');

// Safe path remapper for multi-folder vs single-folder setups:
// Only matches when one path is a direct root-prefix addition or removal of the other
// (e.g. "miles davis/kind of blue/01.mp3" <-> "jazz/miles davis/kind of blue/01.mp3", where
// "jazz" is one of the configured root folder prefixes or a single top-level wrapper folder)
// AND the album folder name + filename match (or track metadata in state.tracksMeta confirms the
// same artist/album). Never matches two different artists' "greatest hits/01 track.mp3".
// Also persists updated state to IndexedDB immediately so remapped history is never lost.
export async function remapSubfolderHistory({ persistTracks = false } = {}) {
  if (!lib.tracks.size) return 0;
  const knownPrefixes = new Set(local.getRoots().map((r) => r.prefix || local.normSeg(r.name)).filter(Boolean));
  const byUnprefixed = new Map();
  for (const [id, t] of lib.tracks) {
    const segs = id.split('/');
    if (segs.length >= 2 && knownPrefixes.has(segs[0])) {
      const bare = segs.slice(1).join('/');
      if (!byUnprefixed.has(bare)) byUnprefixed.set(bare, t);
      else byUnprefixed.set(bare, 'many');
    }
  }

  const resolveId = (oldId) => {
    if (!oldId || lib.tracks.has(oldId)) return null;
    // Case 1: oldId was unprefixed ("miles davis/kind of blue/01.mp3") and now lives under a root prefix ("jazz/miles davis/kind of blue/01.mp3")
    const hit1 = byUnprefixed.get(oldId);
    if (hit1 && hit1 !== 'many') return hit1.id;
    // Case 2: oldId had a single wrapper prefix ("jazz/miles davis/kind of blue/01.mp3") and now is unprefixed ("miles davis/kind of blue/01.mp3")
    const segs = String(oldId).split('/');
    if (segs.length >= 3) {
      const stripped = segs.slice(1).join('/');
      const hit2 = lib.tracks.get(stripped);
      if (hit2) {
        const meta = state.tracksMeta?.[oldId];
        if (!meta || !meta.artist || !hit2.artist || norm(meta.artist) === norm(hit2.artist)) {
          return hit2.id;
        }
      }
    }
    return null;
  };

  let stateChanged = false;
  const tracksChanged = [];

  for (const [oldId, st] of Object.entries(state.stats || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      const cur = state.stats[newId];
      state.stats[newId] = cur ? { c: Math.max(cur.c, st.c), l: Math.max(cur.l, st.l) } : { ...st };
      delete state.stats[oldId];
      stateChanged = true;
    }
  }
  for (const [oldId, days] of Object.entries(state.plays || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      const dest = (state.plays[newId] ||= {});
      for (const [d, n] of Object.entries(days || {})) {
        if (n > (dest[d] || 0)) dest[d] = n;
      }
      delete state.plays[oldId];
      stateChanged = true;
    }
  }
  for (const ev of state.playEvents || []) {
    if (ev?.trackId) {
      const newId = resolveId(ev.trackId);
      if (newId && newId !== ev.trackId) { ev.trackId = newId; stateChanged = true; }
    }
  }
  for (const [oldId, ts] of Object.entries(state.favorites || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      if (Math.abs(ts) > Math.abs(state.favorites[newId] || 0)) state.favorites[newId] = ts;
      delete state.favorites[oldId];
      stateChanged = true;
    }
  }
  for (const [oldId, m] of Object.entries(state.tracksMeta || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      state.tracksMeta[newId] = { ...(state.tracksMeta[newId] || {}), ...m };
      delete state.tracksMeta[oldId];
      stateChanged = true;
    }
  }
  for (const pl of state.playlists || []) {
    if (!Array.isArray(pl.tracks)) continue;
    for (let i = 0; i < pl.tracks.length; i++) {
      const newId = resolveId(pl.tracks[i]);
      if (newId && newId !== pl.tracks[i]) { pl.tracks[i] = newId; stateChanged = true; }
    }
  }
  for (const entry of Object.values(state.trashedAlbums || {})) {
    if (!entry || !Array.isArray(entry.trackIds)) continue;
    for (let i = 0; i < entry.trackIds.length; i++) {
      const newId = resolveId(entry.trackIds[i]);
      if (newId && newId !== entry.trackIds[i]) { entry.trackIds[i] = newId; stateChanged = true; }
    }
  }
  if (stateChanged) await saveStateLocal();
  if (persistTracks && tracksChanged.length) {
    for (let i = 0; i < tracksChanged.length; i += 2000) {
      await idb.putMany('tracks', tracksChanged.slice(i, i + 2000).map(strip));
    }
  }
  return stateChanged || tracksChanged.length > 0;
}

// Retries matching any unmatched track IDs in state (from a cross-mode listening history import
// or earlier folder layout) against the current indexed library using the 3-tier history matcher.
// Runs automatically after library scans and tag-scan completions in both Local and Drive modes.
export async function rematchUnmatchedHistory() {
  if (!lib.tracks.size) return false;
  const unmatchedIds = new Set();
  for (const id of Object.keys(state.tracksMeta || {})) {
    if (id && !isDefaultId(id) && !lib.tracks.has(id)) unmatchedIds.add(id);
  }
  for (const [id, st] of Object.entries(state.stats || {})) {
    if (id && !isDefaultId(id) && !lib.tracks.has(id) && (st?.c > 0 || st?.l > 0)) unmatchedIds.add(id);
  }
  for (const id of Object.keys(state.plays || {})) {
    if (id && !isDefaultId(id) && !lib.tracks.has(id)) unmatchedIds.add(id);
  }
  for (const ev of state.playEvents || []) {
    if (ev?.trackId && !isDefaultId(ev.trackId) && !lib.tracks.has(ev.trackId)) unmatchedIds.add(ev.trackId);
  }
  for (const [id, ts] of Object.entries(state.favorites || {})) {
    if (id && !isDefaultId(id) && ts > 0 && !lib.tracks.has(id)) unmatchedIds.add(id);
  }
  for (const pl of state.playlists || []) {
    if (pl?.deleted || !Array.isArray(pl?.tracks)) continue;
    for (const id of pl.tracks) {
      if (id && !isDefaultId(id) && !lib.tracks.has(id)) unmatchedIds.add(id);
    }
  }
  for (const entry of Object.values(state.trashedAlbums || {})) {
    if (entry?.deleted || !Array.isArray(entry?.trackIds)) continue;
    for (const id of entry.trackIds) {
      if (id && !isDefaultId(id) && !lib.tracks.has(id)) unmatchedIds.add(id);
    }
  }
  if (!unmatchedIds.size) return 0;

  const sourceTracks = {};
  for (const id of unmatchedIds) {
    const m = state.tracksMeta?.[id] || {};
    sourceTracks[id] = {
      title: m.title || '',
      artist: m.artist || '',
      album: m.album || '',
      year: Number(m.year) || 0,
      duration: Number(m.duration) || 0,
    };
  }
  for (const ev of state.playEvents || []) {
    const id = ev?.trackId;
    if (!id || !unmatchedIds.has(id)) continue;
    const cur = sourceTracks[id];
    if (!cur.title && ev.title) cur.title = ev.title;
    if (!cur.artist && ev.artist) cur.artist = ev.artist;
    if (!cur.album && ev.album) cur.album = ev.album;
    if (!cur.year && ev.year) cur.year = Number(ev.year) || 0;
    if (!cur.duration && ev.duration) cur.duration = Number(ev.duration) || 0;
  }
  for (const id of unmatchedIds) {
    const cur = sourceTracks[id];
    if (!cur.title || !cur.album || !cur.artist) {
      const pathMeta = metadataFromLocalPath(id);
      if (pathMeta) {
        if (!cur.title && pathMeta.title) cur.title = pathMeta.title;
        if (!cur.artist && pathMeta.artist) cur.artist = pathMeta.artist;
        if (!cur.album && pathMeta.album) cur.album = pathMeta.album;
        if (!cur.year && pathMeta.year) cur.year = pathMeta.year;
      }
    }
  }

  const targetIndex = buildTargetIndex(lib, { canonicalArtistFn: canonicalArtist });
  const { map } = matchTracks(sourceTracks, targetIndex, { canonicalArtistFn: canonicalArtist });
  const matchedIds = Object.keys(map);
  if (!matchedIds.length) return 0;

  const resolveId = (oldId) => (oldId && !lib.tracks.has(oldId) ? (map[oldId] || null) : null);
  let stateChanged = false;
  let trashChanged = false;

  for (const [oldId, st] of Object.entries(state.stats || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      const cur = state.stats[newId];
      state.stats[newId] = cur ? { c: Math.max(cur.c || 0, st.c || 0), l: Math.max(cur.l || 0, st.l || 0) } : { ...st };
      delete state.stats[oldId];
      stateChanged = true;
    }
  }
  for (const [oldId, days] of Object.entries(state.plays || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      const dest = ((state.plays ||= {})[newId] ||= {});
      for (const [d, n] of Object.entries(days || {})) {
        if (n > (dest[d] || 0)) dest[d] = n;
      }
      delete state.plays[oldId];
      stateChanged = true;
    }
  }

  const remappedEventCounts = new Map();
  const remappedEventMaxT = new Map();
  const remappedEventDays = new Map();
  for (const ev of state.playEvents || []) {
    if (!ev?.trackId) continue;
    const newId = resolveId(ev.trackId);
    if (newId && newId !== ev.trackId) {
      ev.trackId = newId;
      stateChanged = true;
      if (ev.counted && ev.t > 0) {
        remappedEventCounts.set(newId, (remappedEventCounts.get(newId) || 0) + 1);
        if (ev.t > (remappedEventMaxT.get(newId) || 0)) remappedEventMaxT.set(newId, ev.t);
        const day = String(dayOfTimestamp(ev.t, ev.tz));
        let dm = remappedEventDays.get(newId);
        if (!dm) remappedEventDays.set(newId, (dm = {}));
        dm[day] = (dm[day] || 0) + 1;
      }
    }
  }
  for (const [newId, cnt] of remappedEventCounts) {
    const maxT = remappedEventMaxT.get(newId) || 0;
    const cur = state.stats[newId];
    state.stats[newId] = cur ? { c: Math.max(cur.c || 0, cnt), l: Math.max(cur.l || 0, maxT) } : { c: cnt, l: maxT };
  }
  for (const [newId, dm] of remappedEventDays) {
    const dest = ((state.plays ||= {})[newId] ||= {});
    for (const [d, n] of Object.entries(dm)) {
      if (n > (dest[d] || 0)) dest[d] = n;
    }
  }

  // Update firsts and history for albums whose tracks just re-matched
  for (const oldId of matchedIds) {
    const newId = map[oldId];
    const targetTrack = lib.tracks.get(newId);
    const st = state.stats?.[newId];
    if (targetTrack?.akey && st?.c > 0 && st?.l > 0) {
      const pinKey = `a:${targetTrack.akey}`;
      state.firsts ||= {};
      if (!state.firsts[pinKey] || st.l < state.firsts[pinKey]) state.firsts[pinKey] = st.l;
      state.history ||= {};
      if (!state.history[pinKey] || st.l > state.history[pinKey]) state.history[pinKey] = st.l;
    }
  }

  for (const [oldId, ts] of Object.entries(state.favorites || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      if (Math.abs(ts) > Math.abs(state.favorites[newId] || 0)) state.favorites[newId] = ts;
      delete state.favorites[oldId];
      stateChanged = true;
    }
  }
  for (const [oldId, m] of Object.entries(state.tracksMeta || {})) {
    const newId = resolveId(oldId);
    if (newId && newId !== oldId) {
      state.tracksMeta[newId] = { ...(state.tracksMeta[newId] || {}), ...m };
      delete state.tracksMeta[oldId];
      stateChanged = true;
    }
  }
  for (const pl of state.playlists || []) {
    if (!Array.isArray(pl.tracks)) continue;
    for (let i = 0; i < pl.tracks.length; i++) {
      const newId = resolveId(pl.tracks[i]);
      if (newId && newId !== pl.tracks[i]) { pl.tracks[i] = newId; stateChanged = true; }
    }
  }
  for (const entry of Object.values(state.trashedAlbums || {})) {
    if (!entry || !Array.isArray(entry.trackIds)) continue;
    for (let i = 0; i < entry.trackIds.length; i++) {
      const newId = resolveId(entry.trackIds[i]);
      if (newId && newId !== entry.trackIds[i]) {
        entry.trackIds[i] = newId;
        stateChanged = true;
        trashChanged = true;
      }
    }
  }

  if (stateChanged) {
    if (!isLocalMode()) state.dirty = true;
    await saveStateLocal();
    if (trashChanged) buildIndex();
    emit('state');
  }
  return stateChanged ? matchedIds.length : 0;
}
