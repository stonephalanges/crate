// Local mode: play music straight from one or more folders on this computer (or a flash drive)
// using the File System Access API (Chrome and Edge on a computer), with no Google
// account or network calls.
//
// Every track and folder id is its normalized path inside the chosen music folder
// (forward slashes, NFC, lowercase), so exported data matches the same songs on
// another PC regardless of drive letter or folder handle.
import { idb } from './db.js';
import { emit, ls, pool, sleep, uid, hasDirectoryPicker, isLocalMode, DEFAULT_PREFIX, isDefaultId, CRATE_FILE_EXT } from './util.js';

export const STATE_FILE = 'crate-local-state.json';
export const INDEX_FILE = 'crate-local-index.json';
export const LEGACY_FILE = 'crate-local.json';
const GENERIC_ROOT_RE = /^(music|my music|audio|songs|library|crate|mp3|flac|media)$/i;

// Slow-drive tuning constants for Local mode listing and in-memory audio buffering.
export const LIST_DIR_CONCURRENCY = 2;
export const LIST_FILE_CONCURRENCY = 3;
export const LIST_FILE_BATCH_SIZE = 6;
export const LIST_PLAYING_YIELD_MS = 20;
export const LOCAL_MEM_LIMIT = 120 * 1024 * 1024; // ~120 MB safety cap; larger files stay lazy

export class LocalDriveError extends Error {
  constructor(code = 'unplugged', message = '') {
    super(message || (code === 'permission'
      ? 'Crate needs permission to read your music folder.'
      : 'Could not read from your music folder. Check that your drive is plugged in.'));
    this.name = 'LocalDriveError';
    this.code = code; // 'unplugged' | 'permission' | 'no-handle'
  }
}

// Each entry: { key, name, prefix, handle, perm: 'granted'|'prompt'|'denied'|'missing', writePerm: 'granted'|'prompt'|'denied' }
// Note on `prefix`:
//  - Migrated v69 single folders always get `prefix: ''` so existing track IDs never change on upgrade.
//  - Each root stores its own fixed `prefix` when added, so its track IDs never flip based on how many
//    other folders currently have permission granted.
let roots = [];
let permState = 'missing'; // 'granted' (all roots granted) | 'partial' (some granted, some prompt) | 'prompt' (none granted yet) | 'missing' (no roots)
const fileHandles = new Map(); // normalized relative path id -> { handle: FileSystemFileHandle, rootKey: string }

export const normSeg = (s) => String(s || '').normalize('NFC').trim().toLowerCase();
export const normRelPath = (p) => String(p || '')
  .replace(/\\/g, '/')
  .split('/')
  .map(normSeg)
  .filter((x) => x && x !== '.' && x !== '..')
  .join('/');

function prefixForNewRoot(name, existingRoots = []) {
  const n = String(name || '').normalize('NFC').trim();
  const used = new Set(existingRoots.map((r) => r.prefix).filter(Boolean));
  // If this is the first/only folder and has a generic name like "Music", use ''
  if (!existingRoots.length && (!n || GENERIC_ROOT_RE.test(n))) return '';
  let base = (!n || GENERIC_ROOT_RE.test(n)) ? (normSeg(n) || 'music') : normSeg(n);
  if (! existingRoots.length) return base;
  let cand = base || 'folder';
  let k = 2;
  while (used.has(cand)) cand = `${base || 'folder'}-${k++}`;
  return cand;
}

export const getRoots = () => roots.map((r) => ({ key: r.key, name: r.name, prefix: r.prefix, perm: r.perm, writePerm: r.writePerm }));
export const getRootHandle = () => (roots.find((r) => r.perm === 'granted') || roots[0])?.handle || null;
export const localPermState = () => (permState === 'partial' ? 'granted' : permState);
export const allRootsGranted = () => roots.length > 0 && roots.every((r) => r.perm === 'granted');
export const ungrantedRoots = () => roots.filter((r) => r.perm !== 'granted');
export const hasFileHandles = () => fileHandles.size > 0;
export const fileHandleCount = () => fileHandles.size;

// Opt-in setting: save crate-local-state.json and crate-local-index.json inside the music folder.
export const saveInFolderOn = () => !!ls.get('localSaveInFolder', false);
export const saveFolderKey = () => {
  const k = ls.get('localSaveFolderKey', '');
  return (roots.find((r) => r.key === k) || roots[0])?.key || '';
};
export const getSaveRoot = () => {
  if (!roots.length) return null;
  const k = saveFolderKey();
  return roots.find((r) => r.key === k) || roots[0] || null;
};
// True only when folder saving is turned on AND the designated folder currently has 'readwrite' permission granted in this session.
export const canWriteToSaveFolder = () => {
  if (!saveInFolderOn()) return false;
  const r = getSaveRoot();
  return !!r && r.writePerm === 'granted';
};
export const needsWritePermission = () => saveInFolderOn() && roots.length > 0 && !canWriteToSaveFolder();

export function setSaveFolderKey(key) {
  ls.set('localSaveFolderKey', key || '');
  emit('local-perm', permState);
}

function updateOverallPerm() {
  let next = 'missing';
  if (roots.length > 0) {
    const grantedCount = roots.filter((r) => r.perm === 'granted').length;
    if (grantedCount === roots.length) next = 'granted';
    else if (grantedCount > 0) next = 'partial';
    else next = 'prompt';
  }
  const changed = permState !== next;
  permState = next;
  emit('local-perm', permState);
  return changed;
}

async function persistRoots() {
  const serializable = roots.map((r) => ({ key: r.key, name: r.name, prefix: r.prefix, handle: r.handle }));
  await idb.put('kv', serializable, 'dirHandles').catch(() => {});
  if (roots[0]?.handle) await idb.put('kv', roots[0].handle, 'dirHandle').catch(() => {});
  else await idb.del('kv', 'dirHandle').catch(() => {});
}

// Loads saved FileSystemDirectoryHandles from crate-local IndexedDB on startup.
export async function loadSavedHandle() {
  if (!isLocalMode()) return null;
  roots = [];
  try {
    const savedList = await idb.get('kv', 'dirHandles');
    if (Array.isArray(savedList) && savedList.length) {
      for (const item of savedList) {
        if (item?.handle) {
          const name = item.name || item.handle.name || 'Music';
          roots.push({
            key: item.key || uid(),
            name,
            // Preserve the exact saved prefix ('' for legacy/v69 or generic folders) so track IDs never flip.
            prefix: typeof item.prefix === 'string' ? item.prefix : '',
            handle: item.handle,
            perm: 'prompt',
            writePerm: 'prompt',
          });
        }
      }
    } else {
      // Migrating from v69 single dirHandle: MUST keep prefix: '' so v69 track IDs, added dates,
      // cached tags, and cooling clocks remain 100% unchanged!
      const legacy = await idb.get('kv', 'dirHandle');
      if (legacy) {
        const name = legacy.name || 'Music';
        roots.push({
          key: uid(),
          name,
          prefix: '',
          handle: legacy,
          perm: 'prompt',
          writePerm: 'prompt',
        });
        await persistRoots();
      }
    }
  } catch {
    roots = [];
  }
  await checkFolderPermission();
  return getRootHandle();
}

export async function checkFolderPermission() {
  if (!roots.length) {
    updateOverallPerm();
    return 'missing';
  }
  for (const r of roots) {
    try {
      const p = await r.handle.queryPermission({ mode: 'read' });
      r.perm = p || 'prompt';
    } catch {
      r.perm = 'missing';
    }
    try {
      const wp = await r.handle.queryPermission({ mode: 'readwrite' });
      r.writePerm = wp || 'prompt';
      if (r.writePerm === 'granted') r.perm = 'granted';
    } catch {
      r.writePerm = 'prompt';
    }
  }
  updateOverallPerm();
  return permState;
}

// Must be called from a user gesture (click / key press).
// Chrome only allows one permission prompt per user gesture if a prompt dialog is actually shown.
// Also, if saveInFolderOn() is true and this folder is the designated save folder, request 'readwrite'
// right away so one click grants both reading and saving!
export async function requestFolderPermission(key = null, { write = false } = {}) {
  await checkFolderPermission();
  const saveKey = saveInFolderOn() ? saveFolderKey() : '';
  const targets = key
    ? roots.filter((r) => r.key === key)
    : roots.filter((r) => r.perm !== 'granted' || (saveKey && r.key === saveKey && r.writePerm !== 'granted'));
  if (!targets.length) {
    updateOverallPerm();
    return write ? (getSaveRoot()?.writePerm || 'granted') : permState;
  }
  // Request on the first target that needs a prompt (since Chrome consumes user activation on the first prompt).
  for (const r of targets) {
    const wantWrite = write || (saveKey && r.key === saveKey);
    const mode = wantWrite ? 'readwrite' : 'read';
    try {
      const p = await r.handle.requestPermission({ mode });
      if (p === 'granted') {
        const it = r.handle.values();
        await it.next();
        r.perm = 'granted';
        if (wantWrite) r.writePerm = 'granted';
      } else {
        if (wantWrite) r.writePerm = p || 'denied';
        else r.perm = p || 'denied';
      }
    } catch (e) {
      if (e?.name === 'NotFoundError' || e?.name === 'NotReadableError') {
        throw new LocalDriveError('unplugged', `Couldn’t read from “${r.name || 'your music folder'}”. Check that your drive is plugged in, then try again.`);
      }
      if (!wantWrite) r.perm = 'prompt';
    }
  }
  await checkFolderPermission();
  return write ? (targets[0]?.writePerm || 'prompt') : permState;
}

// Explicitly requests write permission for the designated save folder (for the "Allow saving" button).
export async function requestSaveFolderWritePermission() {
  const r = getSaveRoot();
  if (!r) throw new Error('Add a music folder first.');
  const wp = await requestFolderPermission(r.key, { write: true });
  return wp === 'granted';
}

// Enables or disables the opt-in "Save my listening history in the music folder" setting.
// Turning it on requests 'readwrite' permission on the designated folder from a user gesture.
export async function setSaveInFolder(on, targetKey = null) {
  if (!on) {
    ls.set('localSaveInFolder', false);
    emit('local-perm', permState);
    return false;
  }
  if (!roots.length) throw new Error('Add a music folder first.');
  const k = targetKey || saveFolderKey() || roots[0].key;
  const r = roots.find((x) => x.key === k) || roots[0];
  const wp = await requestFolderPermission(r.key, { write: true });
  if (wp !== 'granted') {
    ls.set('localSaveInFolder', false);
    emit('local-perm', permState);
    throw new Error(`Write permission was not granted for “${r.name}”.`);
  }
  ls.set('localSaveFolderKey', r.key);
  ls.set('localSaveInFolder', true);
  emit('local-perm', permState);
  return true;
}

// Opens the browser's folder picker (read-only by default).
// If replaceKey is passed, replaces that folder (preserving its prefix if it was '' and single);
// if add=true, appends to the list of folders.
export async function pickDirectory({ add = false, replaceKey = null } = {}) {
  if (!hasDirectoryPicker()) {
    throw new Error('Local mode needs Chrome or Edge on a computer.');
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: 'crate-music', mode: 'read' });
  } catch (e) {
    if (e?.name === 'AbortError') return null;
    throw new Error(e?.message || 'Could not open the folder picker.');
  }
  const name = handle.name || 'Music';
  for (const existing of roots) {
    try {
      if (await existing.handle.isSameEntry(handle)) {
        existing.handle = handle;
        existing.perm = 'granted';
        await checkFolderPermission();
        await persistRoots();
        return { id: '', name: summaryRootName(), addedRoot: existing };
      }
    } catch {}
  }
  const others = replaceKey ? roots.filter((r) => r.key !== replaceKey) : (add ? roots : []);
  const oldBeingReplaced = replaceKey ? roots.find((r) => r.key === replaceKey) : null;
  // If replacing an existing folder that had prefix: '' (single root), keep '' if still single root and generic,
  // or compute a stable prefix for the new folder.
  const prefix = (oldBeingReplaced && oldBeingReplaced.prefix === '' && !others.length && GENERIC_ROOT_RE.test(name))
    ? ''
    : prefixForNewRoot(name, others);

  const entry = {
    key: replaceKey || uid(),
    name,
    prefix,
    handle,
    perm: 'granted',
    writePerm: 'prompt',
  };
  if (replaceKey) {
    const idx = roots.findIndex((r) => r.key === replaceKey);
    if (idx >= 0) roots[idx] = entry;
    else roots.push(entry);
  } else if (add && roots.length) {
    roots.push(entry);
  } else {
    roots = [entry];
    fileHandles.clear();
  }
  if (!ls.get('localSaveFolderKey', '')) ls.set('localSaveFolderKey', roots[0].key);
  await checkFolderPermission();
  await persistRoots();
  navigator.storage?.persist?.().catch(() => {});
  return { id: '', name: summaryRootName(), addedRoot: entry };
}

export async function removeRoot(key) {
  const idx = roots.findIndex((r) => r.key === key);
  if (idx < 0) return false;
  roots.splice(idx, 1);
  for (const [id, rec] of fileHandles) {
    if (rec.rootKey === key) fileHandles.delete(id);
  }
  if (ls.get('localSaveFolderKey', '') === key) {
    ls.set('localSaveFolderKey', roots[0]?.key || '');
  }
  if (!roots.length) ls.set('localSaveInFolder', false);
  await persistRoots();
  updateOverallPerm();
  return true;
}

export async function clearSavedHandle() {
  roots = [];
  fileHandles.clear();
  ls.set('localSaveInFolder', false);
  ls.del('localSaveFolderKey');
  await idb.del('kv', 'dirHandles').catch(() => {});
  await idb.del('kv', 'dirHandle').catch(() => {});
  updateOverallPerm();
}

export function summaryRootName() {
  if (!roots.length) return 'Music';
  if (roots.length === 1) return roots[0].name || 'Music';
  return `${roots.map((r) => r.name).join(', ')}`;
}

// Checks whether a track or folder ID belongs to a root that currently does NOT have permission granted,
// so sync() can leave those tracks and folders untouched instead of deleting them!
export function belongsToUngrantedRoot(id, trackRootKey = null) {
  const ungranted = roots.filter((r) => r.perm !== 'granted');
  if (!ungranted.length) return false;
  if (trackRootKey && ungranted.some((r) => r.key === trackRootKey)) return true;
  const grantedPrefixes = roots.filter((r) => r.perm === 'granted' && r.prefix).map((r) => r.prefix);
  for (const r of ungranted) {
    if (r.prefix) {
      if (id === r.prefix || id.startsWith(r.prefix + '/')) return true;
    } else {
      // An ungranted root with prefix === '' owns any path that doesn't start with a granted root's prefix.
      if (!grantedPrefixes.some((p) => id === p || id.startsWith(p + '/'))) return true;
    }
  }
  return false;
}

// Walks all granted directory trees recursively, populating fileHandles and returning { folders, files, root }
// in the exact shape library.js expects. Each root uses its own stored `r.prefix` (never dependent on
// how many other folders are currently granted), so track IDs never flip during partial permission grants.
export function trackBelongsToRoot(trackId, root, allRoots = roots) {
  if (!trackId || isDefaultId(trackId) || !root) return false;
  if (root.prefix) return trackId.startsWith(`${root.prefix}/`);
  return !allRoots.some((other) => other && other.key !== root.key && other.prefix && trackId.startsWith(`${other.prefix}/`));
}

export function applyStagedHandles(stagedHandles, grantedKeys) {
  if (!stagedHandles || !grantedKeys) return;
  for (const [id, rec] of fileHandles) {
    if (grantedKeys.has(rec.rootKey)) fileHandles.delete(id);
  }
  for (const [id, rec] of stagedHandles) {
    fileHandles.set(id, rec);
  }
}

export async function listTree(onProgress = () => {}, opts = {}) {
  const waitIdle = typeof opts.waitIdle === 'function' ? opts.waitIdle : null;
  const isPlaying = typeof opts.isPlaying === 'function' ? opts.isPlaying : null;
  const forceFull = !!opts.full;
  const knownIds = opts.knownIds instanceof Set ? opts.knownIds : null;
  const cachedRootKeys = opts.cachedRootKeys instanceof Set ? opts.cachedRootKeys : null;
  const stageHandles = !!opts.stageHandles;
  if (!roots.length) throw new LocalDriveError('no-handle', 'Choose your music folder to continue.');
  await checkFolderPermission();
  let grantedRoots = roots.filter((r) => r.perm === 'granted');
  if (!grantedRoots.length) {
    await requestFolderPermission().catch((e) => { throw e; });
    grantedRoots = roots.filter((r) => r.perm === 'granted');
  }
  if (!grantedRoots.length) throw new LocalDriveError('permission', 'Grant permission to read your music folder.');

  const rootTitle = summaryRootName();
  const folders = new Map([['', { id: '', name: rootTitle, parent: null }]]);
  const files = [];
  const rootModes = new Map();
  const grantedKeys = new Set(grantedRoots.map((r) => r.key));
  const stagedHandles = stageHandles ? new Map() : fileHandles;
  if (!stageHandles) {
    // Only clear fileHandles for the roots we are about to scan.
    for (const [id, rec] of fileHandles) {
      if (grantedKeys.has(rec.rootKey)) fileHandles.delete(id);
    }
  }

  for (const r of grantedRoots) {
    const topId = r.prefix || '';
    if (topId) {
      folders.set(topId, { id: topId, name: r.name, parent: '' });
    }
  }

  try {
    for (const r of grantedRoots) {
      const rootIsFull = forceFull || !cachedRootKeys || !cachedRootKeys.has(r.key);
      rootModes.set(r.key, rootIsFull ? 'full' : 'quick');
      const topId = r.prefix || '';
      let frontier = [{ id: topId, handle: r.handle }];
      while (frontier.length) {
        const next = [];
        await pool(frontier, LIST_DIR_CONCURRENCY, async (dir) => {
          if (waitIdle) await waitIdle();
          const fileEntries = [];
          for await (const [rawName, entry] of dir.handle.entries()) {
            if (!rawName || rawName.startsWith('.')) continue;
            if (rawName === STATE_FILE || rawName === INDEX_FILE || rawName === LEGACY_FILE || /^crate-local-\d{4}-\d{2}-\d{2}\.json$/i.test(rawName)) continue;
            const name = String(rawName).normalize('NFC');
            const seg = normSeg(name);
            if (!seg) continue;
            const id = dir.id ? `${dir.id}/${seg}` : seg;
            if (entry.kind === 'directory') {
              if (/^(\$recycle\.bin|system volume information|trashes|fseventsd)$/i.test(name)) continue;
              if (!folders.has(id)) {
                folders.set(id, { id, name, parent: dir.id });
                next.push({ id, handle: entry });
              }
            } else if (entry.kind === 'file') {
              if (!rootIsFull && !(knownIds && knownIds.has(id))) {
                const extMatch = name.match(/\.([a-z0-9]+)$/i);
                if (extMatch && !CRATE_FILE_EXT.has(extMatch[1].toLowerCase())) continue;
              }
              stagedHandles.set(id, { handle: entry, rootKey: r.key });
              if (!rootIsFull && knownIds && knownIds.has(id)) {
                files.push({
                  id,
                  name,
                  folder: dir.id,
                  rootKey: r.key,
                  quickKnown: true,
                });
              } else {
                fileEntries.push({ id, name, folder: dir.id, entry });
              }
            }
          }
          for (let i = 0; i < fileEntries.length; i += LIST_FILE_BATCH_SIZE) {
            if (waitIdle) await waitIdle();
            const batch = fileEntries.slice(i, i + LIST_FILE_BATCH_SIZE);
            await pool(batch, LIST_FILE_CONCURRENCY, async (item) => {
              try {
                const f = await item.entry.getFile();
                files.push({
                  id: item.id,
                  name: item.name,
                  mime: f.type || '',
                  folder: item.folder,
                  size: Number(f.size) || 0,
                  mtime: String(f.lastModified || 0),
                  rootKey: r.key,
                });
              } catch (e) {
                if (e?.name === 'NotFoundError' || e?.name === 'NotReadableError') throw e;
              }
            });
            if (isPlaying?.() && i + LIST_FILE_BATCH_SIZE < fileEntries.length) {
              await sleep(LIST_PLAYING_YIELD_MS);
            }
          }
          onProgress({ folders: folders.size, files: files.length });
          if (isPlaying?.()) await sleep(LIST_PLAYING_YIELD_MS);
        });
        frontier = next;
      }
    }
  } catch (e) {
    if (e instanceof LocalDriveError) throw e;
    if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
      await checkFolderPermission();
      throw new LocalDriveError('permission', 'Crate needs permission to read your music folder.');
    }
    throw new LocalDriveError('unplugged', `Couldn’t read from “${rootTitle}”. Check that your drive is plugged in.`);
  }
  return { folders, files, root: { id: '', name: rootTitle }, partial: grantedRoots.length < roots.length, rootModes, grantedKeys, stagedHandles: stageHandles ? stagedHandles : null };
}

// Resolves a FileSystemFileHandle by its relative path id.
async function resolveHandle(id) {
  const clean = normRelPath(id);
  if (!clean) throw new LocalDriveError('no-handle');
  const cached = fileHandles.get(clean);
  if (cached?.handle) return cached.handle;
  if (!roots.length) throw new LocalDriveError('no-handle', 'Choose your music folder to play.');
  const grantedRoots = roots.filter((r) => r.perm === 'granted');
  if (!grantedRoots.length) {
    await checkFolderPermission();
    if (!roots.some((r) => r.perm === 'granted')) {
      throw new LocalDriveError('permission', 'Allow Crate to read your music folder, then press play.');
    }
  }
  const parts = clean.split('/');
  for (const r of roots.filter((x) => x.perm === 'granted')) {
    const candidates = [];
    if (r.prefix && parts[0] === r.prefix && parts.length > 1) {
      candidates.push(parts.slice(1));
    }
    const rSeg = normSeg(r.name);
    if (!r.prefix && rSeg && parts[0] === rSeg && parts.length > 1) {
      candidates.push(parts.slice(1));
    }
    candidates.push(parts);
    for (const relParts of candidates) {
      try {
        let dir = r.handle;
        let ok = true;
        for (let i = 0; i < relParts.length - 1; i++) {
          dir = await findChild(dir, relParts[i], 'directory');
          if (!dir) { ok = false; break; }
        }
        if (!ok) continue;
        const fh = await findChild(dir, relParts[relParts.length - 1], 'file');
        if (fh) {
          fileHandles.set(clean, { handle: fh, rootKey: r.key });
          return fh;
        }
      } catch (e) {
        if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
          await checkFolderPermission();
          throw new LocalDriveError('permission');
        }
      }
    }
  }
  if (ungrantedRoots().length > 0) {
    throw new LocalDriveError('permission', 'Allow access to your music folders, then press play.');
  }
  throw new LocalDriveError('unplugged');
}

async function findChild(dirHandle, targetNormSeg, kind) {
  for await (const [rawName, entry] of dirHandle.entries()) {
    if (entry.kind !== kind) continue;
    if (normSeg(rawName) === targetNormSeg) return entry;
  }
  return null;
}


// Encodes each path segment of a default-library relative path so spaces or special characters fetch cleanly over HTTP.
export function defaultAssetUrl(idOrPath) {
  const raw = String(idOrPath || '').startsWith(DEFAULT_PREFIX)
    ? String(idOrPath).slice(DEFAULT_PREFIX.length)
    : String(idOrPath || '');
  const clean = raw.replace(/^\/+/, '');
  const encoded = clean.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/');
  return `default-library/${encoded}`;
}

async function fetchDefaultBlob(id, { signal, onProgress } = {}) {
  const url = defaultAssetUrl(id);
  let r;
  try {
    r = await fetch(url, { signal, credentials: 'same-origin' });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(navigator.onLine === false ? 'You are offline.' : 'Could not load built-in track.');
  }
  if (!r.ok) {
    throw new Error(`Built-in file not found (${r.status}): ${url}`);
  }
  const total = Number(r.headers.get('content-length')) || 0;
  const ct = r.headers.get('content-type') || 'application/octet-stream';
  if (!r.body || !onProgress) return new Blob([await r.arrayBuffer()], { type: ct });
  const reader = r.body.getReader();
  const parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    onProgress(loaded, total);
  }
  return new Blob(parts, { type: ct });
}

async function fetchDefaultRange(id, start, end, signal) {
  const url = defaultAssetUrl(id);
  const s = Math.max(0, start);
  const e = Math.max(s, end);
  const max = e - s + 1;
  const r = await fetch(url, {
    headers: { Range: `bytes=${s}-${e}` },
    credentials: 'same-origin',
    signal,
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if (r.status === 206 || !r.body) return new Uint8Array(await r.arrayBuffer()).subarray(0, max);
  const reader = r.body.getReader();
  const out = new Uint8Array(max);
  let n = 0, skipped = 0;
  while (n < max) {
    const { done, value } = await reader.read();
    if (done) break;
    let v = value;
    if (skipped < s) {
      const sk = Math.min(s - skipped, v.length);
      skipped += sk;
      v = v.subarray(sk);
    }
    const take = Math.min(v.length, max - n);
    out.set(v.subarray(0, take), n);
    n += take;
  }
  reader.cancel().catch(() => {});
  return out.subarray(0, n);
}

// Lazily obtains a File object from the file handle without reading the file into memory.
export async function getFile(id, opts = {}) {
  if (isDefaultId(id)) return fetchDefaultBlob(id, opts);
  const h = await resolveHandle(id);
  try {
    return await h.getFile();
  } catch (e) {
    fileHandles.delete(normRelPath(id));
    if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
      await checkFolderPermission();
      throw new LocalDriveError('permission', 'Allow Crate to read your music folder, then press play.');
    }
    let anyRootOk = false;
    for (const r of roots.filter((x) => x.perm === 'granted')) {
      try { const it = r.handle.values(); await it.next(); anyRootOk = true; break; } catch {}
    }
    if (!anyRootOk) {
      throw new LocalDriveError('unplugged', `Couldn’t read from “${summaryRootName()}”. Check that your drive is plugged in, then press play.`);
    }
    const err = new Error(`File not found in folder: ${id}`);
    err.code = 'file-missing';
    throw err;
  }
}

// Reads an entire local audio file into an in-memory Blob via file.stream() so playback
// never touches the drive after loading. Files larger than maxBytes (~120 MB) fall back
// to the lazy File handle so memory stays bounded on low-RAM devices.
export async function readFileBlob(id, opts = {}) {
  if (isDefaultId(id)) return fetchDefaultBlob(id, opts);
  const { signal, onProgress, maxBytes = LOCAL_MEM_LIMIT, type } = opts;
  const file = await getFile(id, opts);
  const total = Number(file.size) || 0;
  if (total > maxBytes || typeof file.stream !== 'function') return file;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const reader = file.stream().getReader();
  const onAbort = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const parts = [];
  let loaded = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (done) break;
      if (value?.byteLength) {
        parts.push(value);
        loaded += value.byteLength;
        onProgress?.(loaded, total);
      }
    }
    return new Blob(parts, { type: file.type || type || 'application/octet-stream' });
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError') throw e;
    if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
      await checkFolderPermission();
      throw new LocalDriveError('permission', 'Allow Crate to read your music folder, then press play.');
    }
    throw new LocalDriveError('unplugged', `Couldn’t read from “${summaryRootName()}”. Check that your drive is plugged in, then press play.`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
  }
}

// Reads a byte range [start, end] (inclusive) from a local file using Blob.slice().
export async function range(id, start, end, signal) {
  if (isDefaultId(id)) return fetchDefaultRange(id, start, end, signal);
  const f = await getFile(id);
  const s = Math.max(0, start);
  const e = Math.min(f.size, end + 1);
  if (s >= e) return new Uint8Array(0);
  try {
    return new Uint8Array(await f.slice(s, e).arrayBuffer());
  } catch {
    throw new LocalDriveError('unplugged', `Couldn’t read from “${summaryRootName()}”. Check that your drive is plugged in.`);
  }
}

// Returns the File (which is a Blob) for cover images, .lrc files, or .m3u files.
export async function media(id, opts = {}) {
  if (isDefaultId(id)) return fetchDefaultBlob(id, opts);
  return getFile(id, opts);
}

// ── Folder-backed database files (crate-local-state.json & crate-local-index.json) ──
const PREF_KEYS = ['theme', 'volume', 'crossfade', 'effects', 'preload', 'autoplay', 'keepPaused', 'eq', 'albumSort', 'artistSort', 'songSort', 'shuffle', 'repeat', 'accent', 'includeDefaultLibrary'];

export function currentPrefsSnapshot() {
  const prefs = {};
  for (const k of PREF_KEYS) {
    const v = k === 'accent' ? localStorage.getItem('crate.accent') : ls.get(k, undefined);
    if (v !== undefined && v !== null) prefs[k] = v;
  }
  return prefs;
}

async function readJsonFromHandle(dirHandle, filename) {
  try {
    const fh = await dirHandle.getFileHandle(filename, { create: false });
    const file = await fh.getFile();
    const text = await file.text();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function writeJsonToHandle(dirHandle, filename, obj) {
  const fh = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fh.createWritable();
  await writable.write(JSON.stringify(obj, null, 2));
  await writable.close();
}

// Reads crate-local-state.json, crate-local-index.json, or crate-local.json from all granted roots
// (works even with read-only permission). Note: does NOT apply device-specific prefs on scan so
// a drive file never overwrites this computer's volume, theme, or EQ settings.
export async function readFolderDatabases() {
  const states = [], libraries = [];
  for (const r of roots) {
    if (r.perm !== 'granted') continue;
    const stFile = await readJsonFromHandle(r.handle, STATE_FILE);
    if (stFile && stFile.state && typeof stFile.state === 'object') {
      states.push(stFile.state);
    }
    const ixFile = await readJsonFromHandle(r.handle, INDEX_FILE);
    if (ixFile && ixFile.library && Array.isArray(ixFile.library.tracks)) {
      libraries.push(ixFile.library);
    }
    const legFile = await readJsonFromHandle(r.handle, LEGACY_FILE);
    if (legFile && typeof legFile === 'object') {
      if (legFile.state && typeof legFile.state === 'object') states.push(legFile.state);
      if (legFile.library && Array.isArray(legFile.library.tracks)) libraries.push(legFile.library);
    }
  }
  return { states, libraries };
}

// Writes crate-local-state.json to the designated primary folder AFTER reading and merging any
// existing crate-local-state.json on that drive first (so a stale browser never overwrites newer plays).
let writingFolderState = false;
export async function writeFolderState({ mergeAndGetState }) {
  if (!isLocalMode() || !saveInFolderOn() || writingFolderState || !roots.length) return false;
  const target = getSaveRoot();
  if (!target) return false;
  try {
    const wp = await target.handle.queryPermission({ mode: 'readwrite' });
    const changed = target.writePerm !== (wp || 'prompt');
    target.writePerm = wp || 'prompt';
    if (changed) emit('local-perm', permState);
    if (wp !== 'granted') return false;
  } catch {
    return false;
  }
  writingFolderState = true;
  try {
    const onDisk = await readJsonFromHandle(target.handle, STATE_FILE);
    const stateToSave = await mergeAndGetState(onDisk?.state || null);
    const now = Date.now();
    await writeJsonToHandle(target.handle, STATE_FILE, {
      format: 'crate-local-state',
      version: 1,
      updatedAt: new Date(now).toISOString(),
      folderName: target.name,
      state: stateToSave,
      prefs: currentPrefsSnapshot(),
    });
    return now;
  } catch (e) {
    console.warn('Folder state write deferred:', e?.message || e);
    return false;
  } finally {
    writingFolderState = false;
  }
}

// Writes crate-local-index.json (the cached library tag/duration index) only after a folder scan
// or tag-scan run finishes, so USB flash drives aren't hit with large writes on every song play.
let writingFolderIndex = false;
export async function writeFolderIndex(libData) {
  if (!isLocalMode() || !saveInFolderOn() || writingFolderIndex || !roots.length || !libData?.tracks?.length) return false;
  const target = getSaveRoot();
  if (!target) return false;
  try {
    const wp = await target.handle.queryPermission({ mode: 'readwrite' });
    target.writePerm = wp || 'prompt';
    if (wp !== 'granted') return false;
  } catch {
    return false;
  }
  writingFolderIndex = true;
  try {
    await writeJsonToHandle(target.handle, INDEX_FILE, {
      format: 'crate-local-index',
      version: 1,
      updatedAt: new Date().toISOString(),
      folderName: target.name,
      library: libData,
    });
    return true;
  } catch (e) {
    console.warn('Folder index write deferred:', e?.message || e);
    return false;
  } finally {
    writingFolderIndex = false;
  }
}

// ── Export & Import of crate-local-YYYY-MM-DD.json ──
export function exportLocalBackup({ libData, stateData }) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const filename = `crate-local-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
  const payload = {
    format: 'crate-local',
    version: 1,
    exportedAt: now.toISOString(),
    folderName: summaryRootName() || libData?.root?.name || 'Music',
    library: libData,
    state: stateData,
    prefs: currentPrefsSnapshot(),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return { filename, exportedAt: now.getTime() };
}

// Parses and validates a crate-local-YYYY-MM-DD.json (or crate-local-state.json / crate-local-index.json) file.
export function parseLocalBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This file is not valid JSON. Choose a crate-local-YYYY-MM-DD.json backup file.');
  }
  if (!data || typeof data !== 'object') {
    throw new Error('This backup file is empty or unreadable.');
  }
  const validFormats = new Set(['crate-local', 'crate-local-state', 'crate-local-index']);
  if (data.format && !validFormats.has(data.format)) {
    throw new Error('This JSON file is not a Crate local backup.');
  }
  if (typeof data.version !== 'number' || data.version < 1) {
    throw new Error('This JSON file is missing a valid format version field.');
  }
  if (data.version > 1) {
    throw new Error(`This backup was made by a newer version of Crate (format version ${data.version}). Update Crate first.`);
  }
  if (data.format !== 'crate-local-index' && (!data.state || typeof data.state !== 'object' || Array.isArray(data.state))) {
    throw new Error('This backup file is missing its listening and playlist data ("state").');
  }
  if (data.library != null) {
    if (typeof data.library !== 'object' || !Array.isArray(data.library.tracks) || !Array.isArray(data.library.folders)) {
      throw new Error('This backup file has a damaged library index.');
    }
  }
  const trackCount = Array.isArray(data.library?.tracks) ? data.library.tracks.length : 0;
  const statsEntries = Object.values(data.state?.stats || {});
  const songsPlayed = statsEntries.filter((s) => (s?.c || 0) > 0).length;
  const totalPlays = statsEntries.reduce((n, s) => n + (Number(s?.c) || 0), 0);
  const eventCount = Array.isArray(data.state?.playEvents) ? data.state.playEvents.length : 0;
  const playlistCount = (data.state?.playlists || []).filter((p) => p && !p.deleted).length;
  const favCount = Object.values(data.state?.favorites || {}).filter((t) => t > 0).length;
  const pinCount = Object.values(data.state?.pins || {}).filter((t) => t > 0).length;
  const trashCount = Object.values(data.state?.trashedAlbums || {}).filter((x) => x && !x.deleted).length;
  return {
    data,
    summary: {
      exportedAt: data.exportedAt || data.updatedAt || null,
      folderName: data.folderName || data.library?.root?.name || 'Music',
      trackCount,
      songsPlayed,
      totalPlays,
      eventCount,
      playlistCount,
      favCount,
      pinCount,
      trashCount,
    },
  };
}

export function applyImportedPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  for (const k of PREF_KEYS) {
    if (!(k in prefs)) continue;
    if (k === 'accent') {
      try { if (prefs.accent) localStorage.setItem('crate.accent', prefs.accent); } catch {}
    } else {
      ls.set(k, prefs[k]);
    }
  }
  if (prefs.theme) {
    if (prefs.theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = prefs.theme;
  }
}
