// Sync now, and checking for (and installing) updates to Crate itself.
import { pull } from './state.js';
import { importFromDrive } from './m3u.js';
import { lib, sync } from './library.js';
import { pullLibrary, pullThumbs, pushLibrary, pushThumbs } from './sharedindex.js';
import { VERSION } from './version.js';
import { emit, ls, sleep, toast, plural, isOfflineMode, manualOffline, setNetworkOnline, isLocalMode } from './util.js';

// ── Sync now (Drive mode) & Rescan folder (Local mode) ──
// One button for everything: playlists and pins both ways, other devices'
// shared library and covers, a scan of the Music folder, tags for new songs,
// then sharing the results.
export const syncStatus = { running: false, step: '', last: ls.get('lastFullSync', 0) };
const step = (text) => { syncStatus.step = text; emit('syncnow', syncStatus); };

export async function syncNow({ full = false, confirmRemoval = false } = {}) {
  if (isLocalMode()) {
    if (syncStatus.running) return null;
    syncStatus.running = true;
    try {
      step(full ? 'Running full folder rescan (checking sizes and dates)…' : 'Quick scanning your music folder for added or removed songs…');
      const r = await sync({ full, confirmRemoval });
      if (r?.blocked) return r;
      step('Importing M3U playlists from your music folder…');
      await importFromDrive();
      return r;
    } finally {
      syncStatus.running = false;
      step('');
    }
  }
  if (manualOffline()) throw new Error('Turn off Offline mode in Settings first to sync with Google Drive.');
  if (!navigator.onLine) throw new Error('You are offline. Connect to the internet to sync.');
  setNetworkOnline(true);
  if (syncStatus.running) return null;
  syncStatus.running = true;
  try {
    step('Syncing playlists, favorites and pins…');
    await pull();
    step('Getting updates from your other devices…');
    await pullLibrary().catch(() => {});
    await pullThumbs().catch(() => {});
    step('Checking your Music folder for changes…');
    const r = await sync();
    await sleep(200);
    if (lib.scan.running) {
      step('Reading the details of new songs…');
      while (lib.scan.running || lib.scan.phase) await sleep(500);
    }
    step('Importing playlists from your Music folder…');
    await importFromDrive();
    step('Sharing with your other devices…');
    await pushLibrary().catch(() => {});
    await pushThumbs().catch(() => {});
    syncStatus.last = Date.now();
    ls.set('lastFullSync', syncStatus.last);
    return r;
  } finally {
    syncStatus.running = false;
    step('');
  }
}

export function describeSync(r) {
  if (!r) return isLocalMode() ? 'Folder scan finished' : 'Sync finished';
  if (r.blocked) return 'The folder looks empty or unreachable. Check the drive, or run Full rescan.';
  if (isLocalMode()) {
    const added = (r.added || 0).toLocaleString();
    const removed = (r.removed || 0).toLocaleString();
    const unchanged = (r.unchanged || 0).toLocaleString();
    const extra = r.historyNotFound ? ` (${plural(r.historyNotFound, 'song')} from your history not found)` : '';
    if (r.mode === 'full') {
      const changed = (r.changed || 0).toLocaleString();
      return `Full rescan: ${added} new, ${changed} changed, ${removed} removed, ${unchanged} unchanged.${extra}`;
    }
    return `Quick scan: ${added} new, ${removed} removed, ${unchanged} unchanged.${extra}`;
  }
  const parts = [];
  if (r.added) parts.push(`${plural(r.added, 'new song')} added`);
  if (r.removed) parts.push(`${plural(r.removed, 'song')} removed`);
  return parts.length ? `Synced: ${parts.join(', ')}` : `All ${plural(r.total, 'song')} up to date`;
}

// ── Updates ──
const FILES = ['./', 'index.html', 'sw.js', 'manifest.webmanifest', 'css/app.css',
  ...['util', 'db', 'local', 'auth', 'drive', 'tags', 'historyimport', 'library', 'state', 'extras', 'pins', 'sharedindex', 'account', 'm3u', 'accent', 'heat', 'rounds', 'releases', 'worker', 'player', 'ui', 'views', 'playerui', 'main', 'version', 'tools'].map((m) => `js/${m}.js`)];
export const currentVersion = () => parseInt(VERSION, 10);
// The service worker is registered at an address that carries the version number
// (sw.js?v=28), so every version's service worker is a brand-new address to a CDN
// like Cloudflare, which can't hand out an older copy.
export const swUrl = (v = currentVersion()) => `sw.js?v=${v}`;

// Asks your site which version it's serving, skipping every cache.
export async function latestVersion() {
  const html = await (await fetch('index.html', { cache: 'no-store' })).text();
  const v = html.match(/name="crate-version" content="([^"]+)"/)?.[1];
  return v ? parseInt(v, 10) : null;
}
export async function checkForUpdate() {
  const latest = await latestVersion();
  return { current: currentVersion(), latest, newer: !!latest && latest > currentVersion() };
}
// Same as the update helper page: refresh Crate's saved copy and the browser's
// cached files, then reload. Library, downloads, pins and playlists stay.
export async function applyUpdate() {
  toast('Updating Crate…', { ms: 10000 });
  // Register the new version's service worker address (the page itself still knows the old number, so ask the site).
  const latest = await latestVersion().catch(() => null);
  const v = latest || currentVersion();
  try {
    if (navigator.serviceWorker && location.protocol === 'https:') {
      const reg = await navigator.serviceWorker.register(swUrl(v), { updateViaCache: 'none' });
      await reg.update();
    }
  } catch {}
  try { for (const k of await caches.keys()) if (k.startsWith('crate-shell')) await caches.delete(k); } catch {}
  await Promise.all(FILES.flatMap((f) => {
    const reqs = [fetch(f, { cache: 'reload' }).catch(() => {})];
    if (v && /\.(js|css)$/.test(f) && f !== 'sw.js') reqs.push(fetch(`${f}?v=${v}`, { cache: 'reload' }).catch(() => {}));
    return reqs;
  }));
  location.reload();
}

// Checks quietly when Crate opens (and every few hours), and offers the update.
let offered = 0;
export function watchForUpdates() {
  if (isLocalMode()) return;
  const check = async () => {
    if (isLocalMode() || isOfflineMode() || !navigator.onLine) return;
    try {
      const r = await checkForUpdate();
      emit('update-check', r);
      if (r.newer && r.latest !== offered) {
        offered = r.latest;
        toast(`A new version of Crate (${r.latest}) is available.`, { action: 'Update', onAction: applyUpdate, ms: 30000 });
      }
    } catch { /* offline or site unreachable: try later */ }
  };
  setTimeout(check, 4000);
  setInterval(check, 4 * 3600 * 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
}
