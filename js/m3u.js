// M3U playlists.
//  Import: .m3u / .m3u8 files anywhere in the Music folder become regular
//    Crate playlists at the next sync. Each file's playlist has a fixed id based
//    on the Drive or local file, so two devices importing at once agree.
//  Export: any playlist (or Favorites) downloads as an .m3u8 file, or all of
//    them as one zip. Songs are listed by their path inside the Music folder.
import * as drive from './drive.js';
import * as local from './local.js';
import { hasToken } from './auth.js';
import { lib, folderChain, pathOf } from './library.js';
import * as S from './state.js';
import { norm, on, debounce, toast, plural, isOfflineMode, isLocalMode } from './util.js';

// ── Reading M3U files ──
function decode(bytes, name) {
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } // .m3u8, and most modern .m3u
  catch { return new TextDecoder(/\.m3u8$/i.test(name) ? 'utf-8' : 'windows-1252').decode(bytes); }
}
export function parseM3U(text) {
  const entries = [];
  let info = null;
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/^#EXTINF:\s*(-?[\d.]+)[^,]*,(.*)$/);
      if (m) { const [artist, title] = m[2].includes(' - ') ? m[2].split(/ - (.+)/) : ['', m[2]]; info = { secs: +m[1], artist: artist.trim(), title: (title || '').trim() }; }
      continue;
    }
    if (line.startsWith('#')) continue;
    let path = line;
    if (/^file:/i.test(path)) { try { path = decodeURIComponent(path.replace(/^file:\/*/i, '')); } catch {} }
    entries.push({ path, info });
    info = null;
  }
  return entries;
}

// ── Matching songs ──
// Tries the end of the path against your folders (longest match first), then
// the same without the file extension, then the artist and title from #EXTINF.
const segsOf = (p) => p.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.' && x !== '..').map((x) => x.toLowerCase());
const noExt = (x) => x.replace(/\.[a-z0-9]{1,5}$/i, '');
function buildIndex() {
  const bySuffix = new Map(), bySuffixNoExt = new Map(), byTags = new Map();
  const add = (m, k, t) => { const v = m.get(k); if (!v) m.set(k, t); else if (v !== t) m.set(k, 'many'); };
  for (const t of lib.tracks.values()) {
    const segs = segsOf(pathOf(t));
    for (let k = 1; k <= Math.min(segs.length, 6); k++) {
      const tail = segs.slice(-k);
      add(bySuffix, tail.join('/'), t);
      add(bySuffixNoExt, [...tail.slice(0, -1), noExt(tail[tail.length - 1])].join('/'), t);
    }
    if (t.artist && t.title) add(byTags, `${norm(t.artist)}|${norm(t.title)}`, t);
  }
  return { bySuffix, bySuffixNoExt, byTags };
}
function matchEntry(e, ix) {
  const segs = segsOf(e.path);
  for (let k = Math.min(segs.length, 6); k >= 1; k--) {
    const hit = ix.bySuffix.get(segs.slice(-k).join('/'));
    if (hit && hit !== 'many') return hit;
    const tail = segs.slice(-k);
    const hit2 = ix.bySuffixNoExt.get([...tail.slice(0, -1), noExt(tail[tail.length - 1])].join('/'));
    if (hit2 && hit2 !== 'many') return hit2;
  }
  if (e.info?.artist && e.info?.title) {
    const hit = ix.byTags.get(`${norm(e.info.artist)}|${norm(e.info.title)}`);
    if (hit && hit !== 'many') return hit;
  }
  return null;
}
const label = (e) => (e.info?.title ? `${e.info.artist ? e.info.artist + ' - ' : ''}${e.info.title}` : segsOf(e.path).pop() || e.path);

// ── Automatic import ──
const baseName = (n) => String(n || '').replace(/\.m3u8?$/i, '');
export function normM3uPath(p) {
  return String(p || '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}
export function m3uStableKey(f, folders = lib.folders) {
  if (!f) return '';
  const chainNames = [];
  if (f.folder && folders instanceof Map) {
    let cur = folders.get(f.folder);
    let guard = 0;
    while (cur && cur.parent !== null && cur.parent !== undefined && guard++ < 64) {
      if (cur.name) chainNames.unshift(cur.name);
      cur = folders.get(cur.parent);
    }
  }
  const rel = chainNames.length ? `${chainNames.join('/')}/${f.name || ''}` : (f.name || f.id || '');
  return normM3uPath(rel);
}
function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
export function m3uPlaylistId(stableKey) {
  const k = normM3uPath(stableKey);
  if (!k) return 'm3u-playlist';
  const filePart = baseName(k.split('/').pop() || 'playlist');
  const slug = filePart.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'playlist';
  return `m3u-${slug}-${fnv1aHex(k)}`;
}
let running = false;
export async function importFromDrive() {
  const localMode = isLocalMode();
  if (running || isOfflineMode() || (!localMode && !hasToken()) || (localMode && local.localPermState() !== 'granted') || !lib.lastSync || !lib.m3u.size || !lib.tracks.size) return 0;
  running = true;
  let done = 0, ix = null;
  try {
    for (const f of lib.m3u.values()) {
      if (isOfflineMode()) break;
      const key = m3uStableKey(f);
      const canonicalId = m3uPlaylistId(key);
      const rec = S.importRecord(key, f.id);
      if (rec && rec.m === f.mtime) {
        if (key && !(S.state.imports || {})[key]) {
          S.setImportRecord(key, { ...rec, key }, { preserveT: true });
        }
        continue; // already imported this version
      }
      const existing = S.anyPlaylist(canonicalId) || (rec?.pl ? S.anyPlaylist(rec.pl) : null);
      if (rec?.adoptMtime && existing && !existing.deleted) {
        const adopted = { ...rec, m: f.mtime, key: key || rec.key };
        delete adopted.adoptMtime;
        S.setImportRecord(key || f.id, adopted, { preserveT: true });
        continue;
      }
      const blob = localMode ? await local.media(f.id) : await drive.media(f.id);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const entries = parseM3U(decode(bytes, f.name));
      ix ||= buildIndex();
      const tracks = [], miss = [];
      for (const e of entries) { const t = matchEntry(e, ix); if (t) tracks.push(t.id); else miss.push(label(e)); }
      const name = baseName(f.name);
      let id = canonicalId, title = name;
      if (existing && !existing.deleted && existing.id && existing.id !== canonicalId) {
        id = existing.id;
      }
      // Edited in Crate since it was imported: keep your version, bring the new file in alongside it.
      if (rec && existing && !existing.deleted && (existing.updated || 0) > (rec.t || 0) + 1000) {
        id = `${canonicalId}-${Date.parse(f.mtime) || Date.now()}`;
        title = `${name} (updated)`;
      }
      S.putPlaylist(id, title, tracks);
      S.setImportRecord(key || f.id, { m: f.mtime, pl: id, key, name: f.name, total: entries.length, miss: miss.slice(0, 200) });
      done++;
      toast(`Imported “${title}” (${tracks.length} of ${plural(entries.length, 'song')} found)`);
    }
  } catch (e) {
    console.warn('M3U import', e?.message || e);
  } finally { running = false; }
  return done;
}
// What an imported playlist couldn't match (for its playlist page).
export function importInfo(playlistId) {
  for (const r of Object.values(S.state.imports || {})) if (r.pl === playlistId) return r;
  return null;
}
export function initM3U() {
  const soon = debounce(() => importFromDrive(), 2500);
  on('library', soon);
  on('auth', soon);
  on('local-perm', (s) => { if (s === 'granted') soon(); });
  on('offlinemode', () => { if (!isOfflineMode()) soon(); });
}

// ── Export ──
const safeName = (n) => (n || 'Playlist').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Playlist';
export function m3uText(name, ids) {
  let out = `#EXTM3U\n#PLAYLIST:${name}\n`;
  for (const id of ids) {
    const t = lib.tracks.get(id);
    if (!t) continue;
    out += `#EXTINF:${Math.round(t.duration || -1)},${t.artist ? t.artist + ' - ' : ''}${t.title}\n${pathOf(t)}\n`;
  }
  return out;
}
function saveFile(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
export function downloadM3U(name, ids) {
  saveFile(new Blob([m3uText(name, ids)], { type: 'audio/x-mpegurl;charset=utf-8' }), `${safeName(name)}.m3u8`);
}
export function downloadAll() {
  const lists = [{ name: 'Favorites', ids: S.favoriteIds() }, ...S.playlists().map((p) => ({ name: p.name, ids: p.tracks }))]
    .filter((x) => x.ids.length);
  const used = new Set(), files = [];
  for (const x of lists) {
    let n = safeName(x.name), k = 2;
    while (used.has(n.toLowerCase())) n = `${safeName(x.name)} (${k++})`;
    used.add(n.toLowerCase());
    files.push({ name: `${n}.m3u8`, data: new TextEncoder().encode(m3uText(x.name, x.ids)) });
  }
  if (!files.length) { toast('There are no playlists with songs yet'); return 0; }
  saveFile(zip(files), 'Crate playlists.zip');
  return files.length;
}

// Minimal zip writer (stored, no compression; playlists are small).
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
export function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = new TextEncoder().encode(f.name), crc = crc32(f.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(10, dosTime, true); local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true); local.setUint32(18, f.data.length, true); local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(new Uint8Array(local.buffer), name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true);
    c.setUint32(16, crc, true); c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true);
    c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const size = central.reduce((n, x) => n + x.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}
