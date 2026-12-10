export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

const ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&nbsp;': ' ',
};

// Decodes HTML/XML character entities (named, decimal, and hex) that some digital stores and
// taggers embed in ID3/Vorbis/MP4 metadata, and cleans up trailing truncated '&amp' left behind
// when an earlier semicolon-split cut '&amp;' in half (e.g. "Fresh Daily &amp" -> "Fresh Daily").
export function decodeEntities(s) {
  let out = String(s ?? '');
  if (!out.includes('&')) return out;
  for (let pass = 0; pass < 2 && out.includes('&'); pass++) {
    const next = out
      .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
      .replace(/&#(\d{1,7});/g, (m, dec) => {
        const cp = parseInt(dec, 10);
        return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
      })
      .replace(/&#x([0-9a-f]{1,6});/gi, (m, hex) => {
        const cp = parseInt(hex, 16);
        return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
      });
    if (next === out) break;
    out = next;
  }
  out = out
    .replace(/\s+&amp$/i, '')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp)(?=\s|$)/gi, (m) => ENTITIES[m.toLowerCase() + ';'] ?? m);
  return out.trim();
}

export function fmtTime(s) {
  if (!isFinite(s) || s < 0) return '';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
}
export function fmtLong(s) {
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return h ? `${h} h ${m} min` : `${m} min`;
}
export function fmtBytes(b) {
  if (!b) return '0 MB';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b < 10 && i > 1 ? 1 : 0)} ${u[i]}`;
}
export const plural = (n, w, p = w + 's') => `${n.toLocaleString()} ${n === 1 ? w : p}`;

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.flush = (...a) => { clearTimeout(t); return fn(...a); };
  d.cancel = () => { clearTimeout(t); };
  return d;
}
export function throttle(fn, ms) {
  let last = 0, t;
  return (...a) => {
    const now = Date.now();
    clearTimeout(t);
    if (now - last >= ms) { last = now; fn(...a); } else t = setTimeout(() => { last = Date.now(); fn(...a); }, ms - (now - last));
  };
}

// Normalised key for grouping/sorting: HTML entities decoded, case/accents folded, leading "The" dropped.
export function norm(s) {
  return decodeEntities(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/^the\s+/, '').replace(/\s+/g, ' ').trim();
}

/**
 * Shared v83 release/track/album/artist normalizer (used by releases.js and historyimport.js).
 * - Starts from norm() (HTML entities decoded, lowercase, accents removed, leading "The" dropped).
 * - Removes bracketed and parenthetical tags: anything inside ( ) or [ ], including brackets,
 *   e.g. "(Deluxe Edition)", "[Remastered]", "(Expanded)", "(2021 Remaster)", "[Explicit]".
 * - Safety rule: if removing tags leaves an empty string (whole title in brackets like "(Self-Titled)"),
 *   keeps the original normalized text without outer bracket characters.
 * - Treats "&" and "and" as identical, removes apostrophes/quotes, turns other punctuation into spaces,
 *   and collapses whitespace.
 */
export function releaseTitleKey(title) {
  const base = norm(title);
  if (!base) return '';
  const original = base;

  // 1. Remove bracketed and parenthetical tags: anything inside ( ) or [ ], including brackets.
  let stripped = base;
  while (/\([^)]*\)|\[[^\]]*\]/.test(stripped)) {
    stripped = stripped.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  }
  stripped = stripped.replace(/\s+/g, ' ').trim();

  // Safety rule: if removing tags leaves an empty title (e.g. "(Self-Titled)" or "[Untitled]"),
  // keep the original normalized title text (stripping outer bracket characters).
  if (!stripped) {
    stripped = original.replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').trim() || original;
  }

  // 2. Treat "&" and "and" as the same
  stripped = stripped.replace(/\s*&\s*/g, ' and ');

  // 3. Remove punctuation:
  // Apostrophes and quotes are deleted ("don't" -> "dont", 'album' -> album)
  stripped = stripped.replace(/['’‘`"“”«»]/g, '');
  // Periods, commas, colons, hyphens, exclamation marks, and other separators become spaces ("vol. 2" -> "vol 2")
  stripped = stripped.replace(/[.,:;\-‐-―/\_!?+*#$@%~^|<>()[\]{}]/g, ' ');

  // 4. Collapse spaces again
  return stripped.replace(/\s+/g, ' ').trim();
}

export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export async function pool(items, n, fn, shouldStop = () => false) {
  let i = 0;
  const worker = async () => {
    while (i < items.length && !shouldStop()) { const idx = i++; await fn(items[idx], idx); }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
}

export const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
export const on = (type, fn) => { const h = (e) => fn(e.detail); bus.addEventListener(type, h); return () => bus.removeEventListener(type, h); };

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function shuffled(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const isIOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

export const ls = {
  get(k, d) { try { const v = localStorage.getItem('crate.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('crate.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('crate.' + k); } catch {} },
};

// ── Local mode vs Google Drive mode ──
// Remembered on this device (`crate.mode` = 'local' | 'drive').
export const hasDirectoryPicker = () => typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
export const appMode = () => (ls.get('mode', 'drive') === 'local' ? 'local' : 'drive');
export const isLocalMode = () => appMode() === 'local';
export function setAppMode(mode) {
  if (mode === 'local') ls.set('mode', 'local');
  else ls.del('mode');
}

// ── Built-in Stone Phalanges default library (Local mode only) ──
export const DEFAULT_PREFIX = 'default:';
export const DEFAULT_ROOT_ID = 'default:stone-phalanges';
export const isDefaultId = (id) => typeof id === 'string' && id.startsWith(DEFAULT_PREFIX);
export const isDefaultTrack = (t) => !!(t && (t.isDefault || isDefaultId(t.id)));
export const isDefaultAlbum = (a) => !!(a && (a.isDefault || isDefaultId(a.folder) || (Array.isArray(a.tracks) && a.tracks.length > 0 && a.tracks.every(isDefaultTrack))));
export const includeDefaultLibrary = () => isLocalMode() && ls.get('includeDefaultLibrary', true) !== false;
export function setIncludeDefaultLibrary(onVal) {
  const v = !!onVal;
  ls.set('includeDefaultLibrary', v);
  emit('default-library-toggle', v);
  return v;
}


// ── Offline mode (manual toggle + automatic network detection, Drive mode only) ──
// Separate actual network reachability (networkOnline) from the user's manual toggle
// (manualOffline, persisted in localStorage) so they never overwrite each other.
let netOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
export const manualOffline = () => !isLocalMode() && !!ls.get('manualOffline', false);
export const networkOnline = () => netOnline;
export const isOfflineMode = () => !isLocalMode() && (manualOffline() || !netOnline);
export const offlineModeReason = () => (!isOfflineMode() ? '' : !netOnline ? 'network' : 'manual');
export const offlineModeLabel = () => (!isOfflineMode() ? 'Online' : !netOnline ? 'Offline — No connection' : 'Offline — Manual mode');

export function setManualOffline(v) {
  if (isLocalMode()) return;
  const next = !!v;
  const prevEff = isOfflineMode(), prevMan = manualOffline();
  ls.set('manualOffline', next);
  if (!next && typeof navigator !== 'undefined' && navigator.onLine !== false) netOnline = true;
  if (prevEff !== isOfflineMode() || prevMan !== next) {
    emit('offlinemode', { offline: isOfflineMode(), manual: next, networkOnline: netOnline });
    emit('offline');
  }
}
export function setNetworkOnline(v) {
  const next = !!v;
  if (netOnline === next) return;
  const prevEff = isOfflineMode();
  netOnline = next;
  if (!isLocalMode()) {
    emit('offlinemode', { offline: isOfflineMode(), manual: manualOffline(), networkOnline: netOnline });
    if (prevEff !== isOfflineMode()) emit('offline');
  }
}
if (typeof addEventListener === 'function') {
  addEventListener('online', () => setNetworkOnline(true));
  addEventListener('offline', () => setNetworkOnline(false));
}

let toastTimer;
export function toast(msg, { action, onAction, ms = 3800 } = {}) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
  if (action) el.querySelector('button').onclick = () => { el.classList.remove('show'); onAction?.(); };
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

export const AUDIO_EXT = new Set(['mp3', 'mp2', 'm4a', 'm4b', 'mp4', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav', 'webm', 'aif', 'aiff']);
export const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp']);
export const CRATE_FILE_EXT = new Set([...AUDIO_EXT, ...IMAGE_EXT, 'lrc', 'm3u', 'm3u8']);
