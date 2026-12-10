import { lib, search, chooseRoot, sync, resetScan, primaryArtist, rawPrimaryArtist, canonicalArtist, folderChain, readTagsNow, exportLibrary, importLibrary, hydrateTagsFromImport, startTagScan, remapSubfolderHistory, rematchUnmatchedHistory, loadDefaultLibrary, hasCachedTracksForGrantedFolders } from './library.js';
import { detectFormat, normalizeSource, buildTargetIndex, matchTracks, applyImport, classifyUnmatched, dryRunImport, buildUnmatchedReport, buildCurrentStateUnmatchedReport } from './historyimport.js';
import * as local from './local.js';
import { P, playTracks, startRounds, startCoolRounds, setAutoplay, setCrossfade, setPreload, setEffects, keepAwakeOn, setKeepAwake, playHere, playingDeck, viewState } from './player.js';
import * as S from './state.js';
import { offline, download, removeDownloads, storageInfo, wifiOnly, setWifiOnly } from './extras.js';
import { lastPlayed, albumHeat } from './heat.js';
import { setAccent, applyAccent, currentAccent, defaultAccent } from './accent.js';
import { listeningHistory, findAlbum, unplayedThisWeek, coolAlbums, digStats, artistProgress, artistsSummary, digThisPeriod, periodWord, DIG_GOAL, DIG_STEPS, frozenAlbums, coolingAlbums, thawedCount, geniusOn, setGeniusOn, geniusCachedSummary, geniusGB, geniusSavedGB, geniusMaxGB, computeGeniusMaxGB, refreshGeniusStorageEstimate, setGeniusGB, GENIUS_MIN_GB, GENIUS_STEP_GB, GENIUS_GB_OPTIONS, currentGenius, pinnedAlbums, pinOfAlbum, isAlbumPinned, toggleAlbumPin, isPlaylistPinned, togglePlaylistPin, playlistPinId, pinStatus, currentPlan, pinsReady, buildLikelihoodScorer, playLikelihood } from './pins.js';
import { wasSignedIn } from './auth.js';
import { account, signOutAndClear, resetDevice, resetLocalAndLeave, switchMode, canSaveEverything } from './account.js';
import { sharedStatus } from './sharedindex.js';
import { VERSION } from './version.js';
import { releaseCheck, getSavedNewReleases, topArtistsLastYear, buildArtistWatchList, artistNewRelease, allVisibleNewReleases, findReleaseById, fetchReleaseTracklist, getCachedReleaseTracklist, buildReleaseStoreLinks, todayISO, isReleaseInLibrary, runNewReleasesCheck, cancelNewReleasesCheck, syncWorkerReleases, formatReleaseStatusDate, TOP_ARTISTS_MAX } from './releases.js';
import {
  getWorkerSession,
  getWorkerLastCall,
  hasValidWorkerSession,
  isWorkerSignInNeeded,
  refreshWorkerSessionStatus,
  revokeWorkerSessionThisDevice,
  revokeAllWorkerSessions,
  workerStateSyncOn,
  setWorkerStateSyncOn,
  getWorkerStateSyncStatus,
  globalPlayCount,
  albumGlobalPlayCount,
  artistGlobalPlayCount,
} from './worker.js';
import { syncNow, syncStatus, describeSync, checkForUpdate, applyUpdate, currentVersion } from './tools.js';
import { idb } from './db.js';
import { CONFIG } from './config.js';
import { downloadM3U, downloadAll, importInfo } from './m3u.js';
import { $, $$, esc, h, fmtTime, fmtLong, fmtBytes, plural, on, emit, debounce, ls, norm, collator, toast, isIOS, shuffled, isOfflineMode, manualOffline, networkOnline, setManualOffline, setNetworkOnline, isLocalMode, hasDirectoryPicker, isDefaultId, isDefaultTrack, isDefaultAlbum, includeDefaultLibrary, setIncludeDefaultLibrary } from './util.js';
import {
  VList, VGrid, albumCard, releaseCard, artistCard, artistBadge, artHTML, hydrateArt, releaseArtHTML, hydrateReleaseArt, trackRow, registerList, bindListEvents, markNowPlaying, refreshFavs,
  icon, albumHref, artistHref, newReleaseHref, enc, trackMenu, albumMenu, artistMenu, releaseStoreMenu, trashDisabledReason, trashAlbumFlow, artistPickerModal, mergeArtistDialog, linkAlbumArtistDialog, unlinkAlbumArtistWithUndo, pinToast, prompt, openModal, confirmBox, dragReorder, swipeToRemove, removeFromPlaylistUndo, openMenu, fastScroll, staticIndexAt, setSourceResolver, requestStatusHTML, digBadge, deckSwitchHTML,
} from './ui.js';

const view = $('#view');
let cleanups = [];
let current = '';
let lastBrowse = '#/home';
let albumFilter = null;   // playlist id (or 'favorites') the Albums tab is filtered to; not saved
const trackAvail = (t) => !isOfflineMode() || offline.ids.has(t.id);
const idAvail = (id) => !isOfflineMode() || offline.ids.has(id);
const albumAvail = (a) => !isOfflineMode() || a.tracks.some((t) => offline.ids.has(t.id));
const visibleSongs = () => (isOfflineMode() ? lib.songs.filter((t) => offline.ids.has(t.id)) : lib.songs);
const visibleAlbums = () => (isOfflineMode() ? lib.albumList.filter(albumAvail) : lib.albumList);
const visibleArtists = () => (isOfflineMode() ? lib.artistList.filter((ar) => ar.albums.some(albumAvail) || ar.appears.some((a) => a.tracks.some((t) => offline.ids.has(t.id) && norm(primaryArtist(t.artist)) === ar.key))) : lib.artistList);

function playlistTracks(id) {
  if (id === 'favorites') return { name: 'Favorites', ids: S.favoriteIds().filter(idAvail) };
  if (id === 'offline') return { name: 'Downloaded', ids: lib.songs.filter((t) => offline.ids.has(t.id)).map((t) => t.id), set: true };
  if (id === 'smart' || id === 'genius') return { name: 'Genius downloads', ids: (currentGenius()?.albums || []).flatMap((a) => a.tracks.filter(trackAvail).map((t) => t.id)), set: true };
  const p = S.getPlaylist(id);
  return p ? { name: p.name, ids: p.tracks.filter((x) => !lib.trashedTrackIds?.has(x) && idAvail(x)) } : null;
}
const scrollMem = new Map();

const SMART = {
  favorites: { name: 'Favorites', icon: 'heart-fill', ids: () => S.favoriteIds().filter(idAvail) },
  recent: { albums: true, name: 'Recently played', icon: 'refresh', ids: () => S.recentIds(Infinity).filter((id) => lib.tracks.has(id) && idAvail(id)).slice(0, 500) },
  top: { albums: true, name: 'Most played', icon: 'np', ids: () => S.topIdsYear(Infinity).filter((id) => lib.tracks.has(id) && idAvail(id)).slice(0, 500), note: 'Based on the last 12 months' },
  added: { albums: true, name: 'Recently added', icon: 'plus', ids: () => [...visibleSongs()].filter((t) => !isDefaultTrack(t)).sort((a, b) => b.added - a.added).slice(0, 500).map((t) => t.id) },
  never: { albums: true, name: 'Never played', icon: 'song', ids: () => visibleSongs().filter((t) => !isDefaultTrack(t) && !S.playCount(t.id)).map((t) => t.id) },
  offline: { albums: true, defaultView: 'songs', name: 'Downloaded', icon: 'offline', ids: () => lib.songs.filter((t) => offline.ids.has(t.id)).map((t) => t.id) },
};

// ── Router ──
export function initViews() {
  bindListEvents(view);
  setSourceResolver(sourceIds);
  addEventListener('hashchange', () => route());
  const redraw = debounce(() => {
    // Don't pull the page out from under an open menu or dialog.
    if (!$('#menu').hidden || !$('#modal').hidden) return redraw();
    route(true);
  }, 400);
  const redrawOnState = debounce(() => {
    if (!$('#menu').hidden || !$('#modal').hidden) return redrawOnState();
    if (/^#\/(artist|artists|album|cleanup)/.test(current)) route(true);
  }, 2000);
  on('library', redraw);
  let pinSig = pinSignature();
  let linksSig = artistLinksStateSig();
  let dismissedRelSig = dismissedReleasesStateSig();
  let trashSig = trashedAlbumsStateSig();
  on('state', () => {
    renderSidebar(); refreshFavs(view);
    const sig = pinSignature(), pinsChanged = sig !== pinSig;
    pinSig = sig;
    const lSig = artistLinksStateSig(), linksChanged = lSig !== linksSig;
    linksSig = lSig;
    const dSig = dismissedReleasesStateSig(), dismissedChanged = dSig !== dismissedRelSig;
    dismissedRelSig = dSig;
    const tSig = trashedAlbumsStateSig(), trashChanged = tSig !== trashSig;
    trashSig = tSig;
    if (linksChanged || trashChanged) invalidateSuggestionsCache();
    if (trashChanged && /^#\/(trash|albums|album|artist|artists|home|playlists|playlist|settings|picks|pinned|search|new-releases)/.test(current)) {
      route(true);
      return;
    }
    if (dismissedChanged && /^#\/(artist|new-releases|new-release)/.test(current)) {
      route(true);
      return;
    }
    if (/^#\/(playlist|playlists|home|pinned|trash)/.test(current) || ((pinsChanged || linksChanged) && /^#\/(albums|album|settings|search|cleanup|artist|artists|new-releases)/.test(current))) {
      route(true);
      return;
    }
    if (/^#\/(artist|artists|album|cleanup)/.test(current)) redrawOnState();
  });
  on('new-releases', () => {
    if (/^#\/artist\//.test(current)) route(true);
  });
  on('default-plays', () => {
    for (const el of view.querySelectorAll('[data-global-track]')) {
      el.textContent = plural(globalPlayCount(el.dataset.globalTrack), 'global play');
    }
    for (const el of view.querySelectorAll('[data-global-album]')) {
      const a = lib.albums.get(el.dataset.globalAlbum);
      if (a) el.textContent = `Global plays across all listeners: ${plural(albumGlobalPlayCount(a), 'play')}`;
    }
    if (current === '#/home' || current === '#/albums' || /^#\/(artist|artists)/.test(current)) redrawOnState();
  });
  on('pins', updatePinStatus);
  on('track', () => markNowPlaying(view));
  on('playstate', () => {
    markNowPlaying(view);
    if (current === '#/home') route(true);
  });
  on('deck', () => {
    markNowPlaying(view);
    if (current === '#/home' || current.startsWith('#/shuffle')) route(true);
  });
  on('offline', () => { if (current === '#/playlist/offline' || current === '#/settings' || current === '#/new-releases' || isOfflineMode()) route(true); });
  on('offlinemode', () => { renderScan(); redraw(); });
  on('local-perm', () => { renderScan(); if (current === '#/home' || current === '#/settings') route(true); });
  on('scan', renderScan);
  on('offline', renderScan);
  $('#backBtn').onclick = () => window.history.back();
  $('#newPlaylistSide').onclick = newPlaylist;
  const input = $('#search');
  const go = debounce(() => {
    const q = input.value.trim();
    if (q) location.replace(`#/search/${enc(q)}`);
    else if (current.startsWith('#/search')) location.replace(lastBrowse);
  }, 160);
  input.addEventListener('input', go);
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = ''; go(); input.blur(); } });
  renderSidebar();
  renderScan();
  route();
}

function route(soft = false) {
  const hash = location.hash || '#/home';
  const [, name = 'home', ...rest] = hash.split('/');
  const arg = rest.length ? decodeURIComponent(rest.join('/')) : '';
  const keep = view.scrollTop;
  if (!soft) scrollMem.set(current, view.scrollTop);
  cleanups.forEach((f) => f());
  cleanups = [];
  view.innerHTML = '';
  current = hash;
  if (name !== 'search') { lastBrowse = hash; if (document.activeElement !== $('#search')) $('#search').value = ''; }
  (VIEWS[name] || VIEWS.home)(arg);
  const navKey = { album: 'albums', artist: 'artists', cleanup: 'artists', 'new-releases': 'artists', 'new-release': 'artists', trash: 'settings', genre: 'genres', playlist: 'playlists' }[name] || name;
  for (const a of $$('[data-nav]')) a.setAttribute('aria-current', a.dataset.nav === navKey ? 'page' : 'false');
  for (const a of $$('#navPlaylists a')) a.setAttribute('aria-current', a.getAttribute('href') === hash ? 'page' : 'false');
  $('#backBtn').disabled = window.history.length <= 1;
  view.scrollTop = soft ? keep : scrollMem.get(hash) || 0;
  // Move focus to the new page for keyboard and screen reader users, but never
  // take it away from the search box while someone is typing.
  if (!soft && name !== 'search' && document.activeElement !== $('#search')) view.focus({ preventScroll: true });
}
const add = (html) => { const el = h(html); view.append(el); return el; };

function empty(title, text, actions = '') {
  add(`<div class="empty"><h2>${esc(title)}</h2><p>${esc(text)}</p>${actions}</div>`);
}
function libraryEmpty() {
  const s = lib.scan;
  if (isLocalMode()) {
    if (!hasDirectoryPicker()) {
      if (!includeDefaultLibrary()) {
        empty('Built-in Stone Phalanges library is turned off',
          'Turn the Stone Phalanges default library back on to listen in this browser, or open Crate in desktop Chrome or Edge to use a folder on your computer.',
          '<button class="btn primary" data-a="enable-default">Turn on Stone Phalanges library</button> <button class="btn ghost" data-a="switch-drive">Use Google Drive instead</button>');
        view.querySelector('[data-a="enable-default"]').onclick = () => { setIncludeDefaultLibrary(true); loadDefaultLibrary(); };
        view.querySelector('[data-a="switch-drive"]').onclick = () => switchMode('drive');
        return;
      }
      empty('Loading built-in music library…',
        'Fetching the Stone Phalanges default library from anwarmorse.com. To add your own folders on a computer, use Chrome or Microsoft Edge.',
        '<button class="btn primary" data-a="reload-default">Try again</button> <button class="btn ghost" data-a="switch-drive">Use Google Drive instead</button>');
      view.querySelector('[data-a="reload-default"]').onclick = () => loadDefaultLibrary({ forceFetch: true });
      view.querySelector('[data-a="switch-drive"]').onclick = () => switchMode('drive');
      return;
    }
    if (s.phase === 'listing') {
      const n = s.listed?.files || 0;
      empty('Reading your music folder', n ? `Found ${n.toLocaleString()} files so far…` : 'Scanning your folder…');
      return;
    }
    const handle = local.getRootHandle();
    const perm = local.localPermState();
    if (handle && perm !== 'granted') {
      empty(`Allow access to “${handle.name || 'Music'}”`,
        'Make sure your drive is plugged in, then grant permission so Crate can read your music folder.',
        '<button class="btn primary" data-a="grant">Allow access</button> <button class="btn ghost" data-a="pick">Choose a different folder</button> <button class="btn ghost" data-a="import-backup">Import backup JSON</button>');
      view.querySelector('[data-a="grant"]').onclick = () => reconnectLocalFolder();
      view.querySelector('[data-a="pick"]').onclick = () => chooseAndScanLocalFolder();
      view.querySelector('[data-a="import-backup"]').onclick = () => promptImportLocalBackup();
      return;
    }
    if (s.error) {
      empty('Your music folder could not be read', s.error,
        '<button class="btn primary" data-a="retry">Try again</button> <button class="btn ghost" data-a="pick">Choose your music folder</button>');
      view.querySelector('[data-a="retry"]').onclick = () => runLocalScan().catch((e) => toast(e.message));
      view.querySelector('[data-a="pick"]').onclick = () => chooseAndScanLocalFolder();
      return;
    }
    empty('Choose your music folder',
      'Pick the folder on this computer or flash drive where your music lives. Or import a crate-local backup file first.',
      '<button class="btn primary" data-a="pick">Choose your music folder</button> <button class="btn ghost" data-a="import-backup">Import backup JSON</button>');
    view.querySelector('[data-a="pick"]').onclick = () => chooseAndScanLocalFolder();
    view.querySelector('[data-a="import-backup"]').onclick = () => promptImportLocalBackup();
    return;
  }
  if (s.phase === 'index') {
    empty('Loading your library', 'Another of your devices already read your music. Crate is loading what it found from your Drive.');
  } else if (s.phase === 'listing') {
    const n = s.listed?.files || 0;
    empty('Reading your music folder', n ? `Found ${n.toLocaleString()} files so far. Large libraries take a minute or two.` : 'Looking through your Drive…');
  } else if (!wasSignedIn()) {
    empty('Not connected', 'Sign in with Google to load your music.', '<button class="btn primary" data-a="signin">Sign in</button>');
    view.querySelector('[data-a="signin"]').onclick = () => $('#signinBtn').click();
  } else if (s.error) {
    empty('Your library could not load', s.error, '<button class="btn primary" data-a="retry">Try again</button> <a class="btn ghost" href="#/settings">Settings</a>');
    view.querySelector('[data-a="retry"]').onclick = () => sync().catch((e) => toast(e.message));
  } else {
    empty('No music yet', `Crate didn't find any audio files in “${lib.root?.name || CONFIG.ROOT_FOLDER_NAME}”. Check the folder in Settings, or add music to it and scan again.`,
      '<button class="btn primary" data-a="retry">Scan again</button>');
    view.querySelector('[data-a="retry"]').onclick = () => sync().catch((e) => toast(e.message));
  }
}

function virtualSongs(parent, ids, opts = {}) {
  const tracks = ids.map((id) => lib.tracks.get(id)).filter(Boolean);
  const box = h('<div class="songs"></div>');
  parent.append(box);
  registerList(box, () => tracks.map((t) => t.id), opts.ctx || {});
  const vl = new VList(view, box, { count: tracks.length, render: (i) => trackRow(tracks[i], i, { num: 'none', art: true, ...opts.row }) });
  cleanups.push(() => vl.destroy());
  scrollerFor((top) => vl.indexAt(top), tracks.length, songLabeler(tracks, opts.order));
  return { tracks, vl };
}
function listHead(editable = false) {
  return `<div class="list-head${editable ? ' editable' : ''}" aria-hidden="true"><span>#</span><span>Title</span><span>Album</span><span></span><span>Time</span><span></span>${editable ? '<span></span>' : ''}</div>`;
}
function playButtons(getIds, { more, pin, source = 'album' } = {}) {
  const el = h(`<div class="actions">
    <button class="btn primary" data-a="play">${icon('play')}Play</button>
    <button class="btn ghost" data-a="shuffle">${icon('shuffle')}Shuffle</button>
    ${pin ? `<button class="btn ghost" data-a="pin" aria-pressed="${pin.on}" title="${isLocalMode() ? 'Pinned on this browser (included when you export)' : 'Pinned music downloads automatically on all your devices'}">${icon(pin.on ? 'pin-fill' : 'pin')}${pin.on ? 'Pinned' : 'Pin'}</button>` : ''}
    ${more ? `<button class="icon-btn" data-a="more" aria-label="More options">${icon('more')}</button>` : ''}</div>`);
  el.onclick = (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    if (b.dataset.a === 'pin') { pin.toggle(); return; }
    const ids = getIds();
    if (!ids.length) return toast(isOfflineMode() ? 'No downloaded songs here for offline listening' : 'Nothing to play here yet');
    if (b.dataset.a === 'play') playTracks(ids, 0, { shuffle: false, source });
    else if (b.dataset.a === 'shuffle') playTracks(ids, null, { shuffle: true, source });
    else more?.(b, ids);
  };
  return el;
}
// ── Fast scroller labels ──
const letterOf = (txt) => { const c = norm(txt).charAt(0).toUpperCase(); return /[A-Z]/.test(c) ? c : '#'; };
const monthYear = (ts) => (ts ? new Date(ts).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : '');
const albumArtistOf = (t) => lib.albums.get(t.akey)?.artist || t.artist;
const cap = (x) => (x ? x[0].toUpperCase() + x.slice(1) : x);
// Adds the scroller to the current page. indexAt(scrollTop) -> item index; labelOf(i) -> bubble text.
function scrollerFor(indexAt, count, labelOf) {
  const stop = fastScroll(view, { label: (top) => { const i = Math.min(count - 1, Math.max(0, indexAt(top))); return count ? labelOf(i) : ''; } });
  cleanups.push(stop);
}
// The bubble for a list of songs, matching how it's ordered.
function songLabeler(tracks, order) {
  switch (order) {
    case 'title': return (i) => letterOf(tracks[i].title);
    case 'added': return (i) => monthYear(tracks[i].added);
    case 'plays': return (i) => plural(S.playCount(tracks[i].id), 'play');
    case 'plays-year': return (i) => plural(S.playCountYear(tracks[i].id), 'play');
    case 'recent': return (i) => cap(ago(S.state.stats[tracks[i].id]?.l || 0));
    case 'position': return (i) => `${(i + 1).toLocaleString()} / ${tracks.length.toLocaleString()}`;
    default: return (i) => letterOf(albumArtistOf(tracks[i]));
  }
}
const idsOfAlbums = (albums) => albums.flatMap((a) => a.tracks.filter(trackAvail).map((t) => t.id));

// ── Views ──
const VIEWS = {
  home() {
    if (!lib.tracks.size) return libraryEmpty();
    const hr = new Date().getHours();
    const greet = hr < 5 ? 'Up late' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
    const off = isOfflineMode();
    const songsNow = visibleSongs();
    const albumsNow = visibleAlbums();
    const totalDur = off ? songsNow.reduce((s, t) => s + (t.duration || 0), 0) : lib.totalDuration;
    const days = totalDur / 86400;
    const selDeck = S.selectedDeck();
    const vs = viewState(selDeck);
    const elsewhereSel = !off && S.elsewherePlaying(selDeck);
    const rawElsewhereTrack = elsewhereSel && lib.tracks.get(elsewhereSel.trackId);
    const elsewhereTrack = rawElsewhereTrack && !rawElsewhereTrack.trashed ? rawElsewhereTrack : null;

    // Build status lines for both decks in Drive mode: always show both decks when active/playing,
    // plus show staleness honestly ("Last heard playing Xm ago", "may have stopped or lost sync").
    const buildHomeDecksHTML = () => {
      if (isLocalMode()) return '';
      const order = [selDeck, S.otherDeck(selDeck)];
      const lines = [];
      for (const d of order) {
        const dvs = viewState(d);
        const st = dvs.status;
        const track = dvs.current;
        if (!st.active && !track && d !== selDeck) continue;
        if (!st.active && !track) continue;
        const isSelected = d === selDeck;
        const dot = st.dotState !== 'idle' ? `<span class="deck-dot ${st.dotState}" aria-hidden="true"></span>` : '';
        let desc = '';
        if (dvs.isPlayingDeck && P.playing && !off && S.elsewherePlaying(d) && track) {
          desc = `${esc(st.summaryText)} — your list updates when this song ends`;
        } else if (track) {
          desc = `${esc(st.summaryText)}: “${esc(track.title)}”${track.artist ? ` — ${esc(track.artist)}` : ''}`;
        } else {
          desc = esc(st.summaryText);
        }
        const actionBtn = !isSelected
          ? `<button class="btn ghost sm home-deck-btn" type="button" data-deck-switch="${esc(d)}">Switch to ${esc(st.name)}</button>`
          : '';
        lines.push(`<div class="home-deck-line${isSelected ? ' is-selected' : ''}${st.staleness === 'stale' ? ' is-stale' : ''}">
          <div class="home-deck-text">${dot}<b>${esc(st.name)}:</b> <span>${desc}</span></div>
          ${actionBtn}
        </div>`);
      }
      return `<div class="home-decks">${deckSwitchHTML('home-deck-switch')}${lines.length ? `<div class="home-deck-status">${lines.join('')}</div>` : ''}</div>`;
    };

    const statLine = off
      ? `${plural(songsNow.length, 'downloaded song')} across ${plural(albumsNow.length, 'album')} ready offline (${!networkOnline() ? 'no connection' : 'offline mode on'}).`
      : `${plural(lib.songs.length, 'song')} across ${plural(lib.albums.size, 'album')}${days >= 1 ? `, about ${Math.round(days)} days of music` : ''}.`;
    const localPerm = isLocalMode() ? local.localPermState() : 'granted';
    const localRoots = isLocalMode() ? local.getRoots() : [];
    const ungrantedRoots = localRoots.filter((r) => r.perm !== 'granted');
    const needWritePerm = isLocalMode() && local.needsWritePermission();
    const hasUserTracksInLib = [...lib.tracks.values()].some((t) => !isDefaultTrack(t));
    const localBanner = isLocalMode() && (localRoots.length > 0 ? (localPerm !== 'granted' || ungrantedRoots.length > 0) : hasUserTracksInLib)
      ? `<p class="pin-status warn">${icon('folder')}<span>${localRoots.length
          ? `Folder access is needed for ${ungrantedRoots.map((r) => `“${esc(r.name)}”`).join(', ')} to play songs.`
          : 'No music folder is connected on this computer yet (showing imported library).'}</span></p>`
      : needWritePerm
        ? `<p class="pin-status warn">${icon('folder')}<span>Folder saving is on, but Crate needs permission this session to save into “${esc(local.getSaveRoot()?.name || 'your music folder')}”.</span></p>`
        : '';
    const w = add(`<section class="welcome">
      <h1 class="stat">${greet}</h1>
      <p class="stat-line">${esc(statLine)}</p>
      ${buildHomeDecksHTML()}
      ${localBanner}
      ${requestStatusHTML()}
      <div class="home-actions">
        <button class="btn primary" data-a="all">${icon('shuffle')}Shuffle everything</button>
        ${elsewhereTrack ? `<button class="btn ghost" data-a="here">${icon('play')}Play here</button>` : vs.current && !(vs.isPlayingDeck && P.playing) ? `<button class="btn ghost" data-a="resume">${icon('play')}Resume “${esc(vs.current.title)}”</button>` : ''}
        ${isLocalMode()
          ? (ungrantedRoots.length
              ? `<button class="btn ghost" data-a="local-grant">${icon('folder')}Allow access to “${esc(ungrantedRoots[0].name)}”</button><button class="btn ghost" data-a="local-add">${icon('plus')}Add folder</button>`
              : !localRoots.length
                ? (hasDirectoryPicker() ? `<button class="btn ghost" data-a="local-pick">${icon('folder')}Choose your music folder</button>` : '')
                : `${needWritePerm ? `<button class="btn ghost" data-a="local-allow-save">${icon('download')}Allow saving in folder</button>` : ''}<button class="btn ghost" data-a="local-rescan">${icon('refresh')}Rescan ${localRoots.length > 1 ? 'folders' : 'folder'}</button><button class="btn ghost" data-a="local-add">${icon('plus')}Add folder</button>`)
          : `<button class="btn ghost" data-a="offlinemode" aria-pressed="${off}">${icon('offline')}${off ? (!networkOnline() ? 'Offline — No connection' : 'Offline mode: On') : 'Offline mode'}</button>`}
      </div></section>`);
    w.onclick = (e) => {
      const ds = e.target.closest('[data-deck-switch]');
      if (ds) {
        S.setSelectedDeck(ds.dataset.deckSwitch);
        return;
      }
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'all') startRounds();
      if (a === 'resume') import('./player.js').then((m) => m.play());
      if (a === 'here') playHere();
      if (a === 'local-grant') reconnectLocalFolder();
      if (a === 'local-allow-save') allowFolderSavingNow();
      if (a === 'local-pick') chooseAndScanLocalFolder({ add: false });
      if (a === 'local-add') chooseAndScanLocalFolder({ add: true });
      if (a === 'local-rescan') runLocalScan().catch((err) => toast(err.message));
      if (a === 'offlinemode') {
        if (manualOffline()) {
          setManualOffline(false);
          toast(networkOnline() ? 'Offline mode off' : 'Manual offline mode off — waiting for a connection');
        } else if (!networkOnline()) {
          if (navigator.onLine) { setNetworkOnline(true); toast('Checking connection…'); }
          else { setManualOffline(true); toast('Offline mode kept on until you turn it off'); }
        } else {
          setManualOffline(true);
          toast('Offline mode on. Showing downloaded music only.');
        }
      }
    };
    const byKey = (keys) => keys.map((k) => lib.albums.get(k)).filter((a) => a && albumAvail(a));
    const counts = new Map();
    for (const id of Object.keys(S.state.plays || {})) {
      if (!idAvail(id)) continue;
      const t = lib.tracks.get(id);
      if (!t || t.trashed) continue;
      const n = S.playCountYear(id), k = t.akey;
      if (k && n) counts.set(k, (counts.get(k) || 0) + n);
    }
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 18).map(([k]) => k);
    const userAlbumsNow = albumsNow.filter((a) => !isDefaultAlbum(a));
    const defaultAlbumsNow = isLocalMode() ? albumsNow.filter((a) => isDefaultAlbum(a)) : [];
    const added = [...userAlbumsNow].sort((a, b) => b.added - a.added || collator.compare(a.sortArtist, b.sortArtist) || collator.compare(a.sortTitle, b.sortTitle)).slice(0, 18);
    const allSameAdded = isLocalMode() && userAlbumsNow.length > 1 && userAlbumsNow.every((a) => a.added === userAlbumsNow[0].added);
    const rediscover = coolAlbums().slice(0, 18);
    shelf('Pinned', pinnedCards(), '#/pinned');
    if (defaultAlbumsNow.length) {
      const defTotalPlays = defaultAlbumsNow.reduce((s, a) => s + albumGlobalPlayCount(a), 0);
      shelf('Stone Phalanges', defaultAlbumsNow, artistHref('Stone Phalanges'), null, `Built-in library · ${plural(defTotalPlays, 'global play')}`);
    }
    shelf('Recently played', recentEntries().slice(0, 18).map(entryCard), '#/playlist/recent');
    shelf('Recently added', added, '#/playlist/added', null, allSameAdded ? 'New folders show up at the top when you rescan' : null);
    shelf('Most played', byKey(top), '#/playlist/top', null, 'Last 12 months');
    if (userAlbumsNow.length || rediscover.length) {
      const dug = digThisPeriod();
      shelf({ html: COOL_TITLE }, rediscover.map((a) => albumCard(a, coolSub(a))), '#/picks', null, `${dug} of ${DIG_GOAL} this week · ${S.pickEvery() === 'day' ? 'new picks every day' : 'new picks every Monday'}`, digBadge(dug, DIG_STEPS, DIG_GOAL));
    }
  },

  albums() {
    if (!lib.tracks.size) return libraryEmpty();
    const off = isOfflineMode();
    const baseAlbums = visibleAlbums();
    // Playlist view: show only albums with at least one song on a playlist.
    const f = albumFilter && playlistTracks(albumFilter);
    if (albumFilter && !f) albumFilter = null; // the playlist was deleted
    const onList = new Map(); // album key -> songs from the playlist
    const firstAt = new Map(); // album key -> first position in the playlist
    if (f) f.ids.forEach((id, i) => {
      const t = lib.tracks.get(id);
      if (!t || t.trashed || !trackAvail(t)) return;
      onList.set(t.akey, (onList.get(t.akey) || 0) + 1);
      if (!firstAt.has(t.akey)) firstAt.set(t.akey, i);
    });
    let sort = ls.get('albumSort', 'artist');
    if (sort === 'playlist' && (!f || f.set)) sort = 'artist';
    const sorts = [['artist', 'Artist'], ['title', 'Title'], ['year', 'Newest first'], ['added', 'Recently added'], ['likelihood', 'Play likelihood'], ...(f && !f.set ? [['playlist', 'Playlist order']] : [])];
    const lists = [['', off ? 'All downloaded albums' : 'All albums'], ...(isLocalMode() ? [] : [['offline', 'Downloaded'], ['smart', 'Genius downloads']]), ['favorites', 'Favorites'], ...S.playlists().map((p) => [p.id, p.name])];
    const head = add(`<div><h1 class="page-title">Albums</h1>
      <p class="page-sub">${f ? `${onList.size.toLocaleString()} of ${plural(baseAlbums.length, 'album')}` : `${plural(baseAlbums.length, 'album')}${off ? ' available offline' : ''}`}</p>
      ${digMeter()}
      <div class="toolbar">
        <select class="select" data-show aria-label="Show">${lists.map(([v, l]) => `<option value="${esc(v)}" ${v === (albumFilter || '') ? 'selected' : ''}>${v ? 'Show: ' : ''}${esc(l)}</option>`).join('')}</select>
        <select class="select" data-sort aria-label="Sort albums">${sorts.map(([v, l]) => `<option value="${v}" ${v === sort ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      ${f ? `<div class="filter-chip">Showing albums from “${esc(f.name)}”<button type="button" aria-label="Show all albums">${icon('close')}</button></div>` : ''}</div>`);
    head.querySelector('[data-show]').onchange = (e) => { albumFilter = e.target.value || null; route(true); view.scrollTop = 0; };
    head.querySelector('[data-sort]').onchange = (e) => { ls.set('albumSort', e.target.value); route(true); view.scrollTop = 0; };
    head.querySelector('.filter-chip button')?.addEventListener('click', () => { albumFilter = null; route(true); view.scrollTop = 0; });
    const keep = (a) => !f || onList.has(a.key);
    const caption = (a) => {
      if (f) { const n = onList.get(a.key); return `${a.artist}, ${n} of ${plural(a.tracks.length, 'song')}`; }
      if (off) {
        const n = a.tracks.filter(trackAvail).length;
        if (n < a.tracks.length) return `${a.artist}, ${n} of ${plural(a.tracks.length, 'song')}`;
      }
      if (sort === 'likelihood') { const lk = scores.get(a.key); return lk?.rank ? `${a.artist} · #${lk.rank.toLocaleString()} of ${lk.total.toLocaleString()}` : a.artist; }
      return sort === 'year' && a.year ? `${a.artist}, ${a.year}` : a.artist;
    };
    const list = baseAlbums.filter(keep);
    const scores = new Map();
    if (sort === 'likelihood') {
      const ctx = buildLikelihoodScorer();
      for (const a of list) scores.set(a.key, playLikelihood(a, ctx));
      list.sort((a, b) => ((scores.get(a.key)?.rank || Infinity) - (scores.get(b.key)?.rank || Infinity)) || collator.compare(a.artist, b.artist));
    }
    if (sort === 'title') list.sort((a, b) => collator.compare(a.sortTitle, b.sortTitle));
    if (sort === 'year') list.sort((a, b) => (b.year || 0) - (a.year || 0));
    if (sort === 'added') list.sort((a, b) => b.added - a.added);
    if (sort === 'playlist') list.sort((a, b) => firstAt.get(a.key) - firstAt.get(b.key));
    if (f) {
      // Play and Shuffle play the full albums shown.
      const all = list;
      head.querySelector('.toolbar').prepend(playButtons(() => idsOfAlbums(all), { source: 'p:' + albumFilter }));
    }
    if (!list.length) {
      add(`<p class="page-sub">${off ? 'No downloaded albums match this view yet.' : 'No songs from this playlist are in your library yet.'}</p>`);
      return;
    }
    const g = new VGrid(view, view, { count: list.length, render: (i) => albumCard(list[i], caption(list[i])) });
    cleanups.push(() => g.destroy());
    const lab = sort === 'title' ? (i) => letterOf(list[i].title)
      : sort === 'year' ? (i) => String(list[i].year || '—')
      : sort === 'added' ? (i) => monthYear(list[i].added)
      : sort === 'likelihood' ? (i) => { const lk = scores.get(list[i].key); return lk?.rank ? `#${lk.rank.toLocaleString()} / ${lk.total.toLocaleString()}` : '—'; }
      : sort === 'playlist' ? (i) => `${(i + 1).toLocaleString()} / ${list.length.toLocaleString()}`
      : (i) => letterOf(list[i].artist);
    scrollerFor((top) => g.indexAt(top), list.length, lab);
  },

  artists() {
    if (!lib.tracks.size) return libraryEmpty();
    const off = isOfflineMode();
    const baseArtists = visibleArtists();
    let sort = ls.get('artistSort', 'name');
    const sorts = [['name', 'Name'], ['added', 'Recently added'], ['year', 'Newest release'], ['plays', 'Most played']];
    const suggCount = !off ? countPendingArtistSuggestions() : 0;
    const head = add(`<div><h1 class="page-title">Artists</h1>
      <p class="page-sub">${plural(baseArtists.length, 'artist')}${off ? ' available offline' : ''}</p>
      ${artistsSummaryMeter(baseArtists)}
      <div class="toolbar">
        <select class="select" data-sort aria-label="Sort artists">${sorts.map(([v, l]) => `<option value="${v}" ${v === sort ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <a class="btn ghost" href="#/cleanup">${icon('artist')}Artist cleanup${suggCount ? ` (${suggCount})` : ''}</a>
        <a class="btn ghost" href="#/new-releases">${icon('album')}New from your artists</a>
      </div></div>`);
    head.querySelector('[data-sort]').onchange = (e) => { ls.set('artistSort', e.target.value); route(true); view.scrollTop = 0; };
    // Compute per-artist stats once per render so sorting and captions stay fast on large libraries.
    // Primary-artist tracks + linked albums count; guest-only appearances don't count toward an artist's own totals.
    const statsMap = new Map();
    for (const ar of baseArtists) {
      const albs = off ? ar.albums.filter(albumAvail) : ar.albums;
      let songs = 0, maxAdded = 0, maxYear = 0, totalPlays = 0;
      let globalPlays = 0;
      for (const a of albs) {
        if ((a.added || 0) > maxAdded) maxAdded = a.added || 0;
        if ((a.year || 0) > maxYear) maxYear = a.year || 0;
        for (const t of a.tracks) {
          if (!trackAvail(t)) continue;
          songs++;
          if (isDefaultTrack(t)) globalPlays += globalPlayCount(t.id);
          else totalPlays += S.playCount(t.id);
        }
      }
      statsMap.set(ar.key, { albums: albs.length, songs, added: maxAdded, year: maxYear, plays: totalPlays, globalPlays });
    }
    const st = (ar) => statsMap.get(ar.key) || { albums: 0, songs: 0, added: 0, year: 0, plays: 0 };
    const list = [...baseArtists];
    if (sort === 'added') list.sort((a, b) => st(b).added - st(a).added || st(b).songs - st(a).songs);
    else if (sort === 'year') list.sort((a, b) => st(b).year - st(a).year || st(b).songs - st(a).songs);
    else if (sort === 'plays') list.sort((a, b) => st(b).plays - st(a).plays || st(b).songs - st(a).songs);
    const caption = (ar) => {
      const s = st(ar);
      return sort === 'year' ? (s.year ? String(s.year) : 'No release year')
        : sort === 'plays' ? (s.globalPlays && !s.plays ? plural(s.globalPlays, 'global play') : plural(s.plays, 'play'))
        : sort === 'added' ? (s.added ? monthYear(s.added) : 'Unknown')
        : `${plural(s.albums, 'album')}, ${plural(s.songs, 'song')}`;
    };
    const g = new VGrid(view, view, { count: list.length, render: (i) => artistCard(list[i], caption(list[i])) });
    cleanups.push(() => g.destroy());
    const lab = sort === 'added' ? (i) => monthYear(st(list[i]).added)
      : sort === 'year' ? (i) => String(st(list[i]).year || '—')
      : sort === 'plays' ? (i) => plural(st(list[i]).plays, 'play')
      : (i) => letterOf(list[i].name);
    scrollerFor((top) => g.indexAt(top), list.length, lab);
  },

  artist(name) {
    const resolved = canonicalArtist(name);
    const ar = lib.artists.get(norm(resolved)) || lib.artists.get(norm(name));
    if (!ar) return empty('Artist not found', 'This artist is no longer in your library.');
    const ownAlbums = ar.albums.filter(albumAvail);
    const guestAlbums = ar.appears.filter((a) => !ar.albums.includes(a) && a.tracks.some((t) => trackAvail(t) && norm(primaryArtist(t.artist)) === ar.key));
    const own = idsOfAlbums(ownAlbums);
    const guest = guestAlbums.flatMap((a) => a.tracks.filter((t) => trackAvail(t) && norm(primaryArtist(t.artist)) === ar.key).map((t) => t.id));
    const all = [...own, ...guest];
    const aliasesLine = ar.aliases?.length ? `<p class="also-known">Also known as: ${esc(ar.aliases.join(', '))}</p>` : '';
    const progBar = artistCatalogMeter(ar);
    const arGlobalPlays = isLocalMode() ? artistGlobalPlayCount(ar) : 0;
    const hasDefAlbum = isLocalMode() && ownAlbums.some(isDefaultAlbum);
    const heroFacts = [
      ownAlbums.length && plural(ownAlbums.length, 'album'),
      plural(all.length, 'song'),
      hasDefAlbum ? plural(arGlobalPlays, 'global play') : '',
    ].filter(Boolean).join(', ');
    const hero = add(`<header class="hero">${artHTML(ar.albums[0]?.art || ar.appears[0]?.art, 'round', ar.name).replace(/<\/span>$/, `${artistBadge(ar)}</span>`)}
      <div><h1>${esc(ar.name)}</h1>${aliasesLine}<p class="facts">${esc(heroFacts)}</p>${progBar}</div></header>`);
    hydrateArt(hero);
    hero.lastElementChild.append(playButtons(() => all, { more: (b, ids) => artistMenu(b, ar, ids), source: 'r:' + ar.key }));
    const newRel = artistNewRelease(ar);
    if (newRel) {
      const relHref = newReleaseHref(newRel.id);
      add('<h2 class="section-title">New release</h2>');
      const nrBox = add(`<div class="cleanup-list nr-artist-box">
        <div class="cleanup-card nr-card">
          <a class="nr-artist-cover-link" href="${relHref}" aria-label="View ${esc(newRel.title)}">${releaseArtHTML(newRel.id, newRel.title, 'nr-artist-art', 'artist')}</a>
          <div class="cleanup-main">
            <div class="cleanup-title"><a class="nr-artist-title-link" href="${relHref}"><b>${esc(newRel.title)}</b></a></div>
            <div class="cleanup-sub">${esc(formatReleaseStatusDate(newRel.date))}</div>
          </div>
          <div class="btn-row">
            <a class="btn ghost nr-link" href="${relHref}">View album</a>
            <button class="btn ghost nr-link" type="button" data-dismiss-rel>Dismiss</button>
          </div>
        </div>
      </div>`);
      hydrateReleaseArt(nrBox);
      nrBox.querySelector('[data-dismiss-rel]').onclick = () => {
        S.dismissRelease(ar.name, newRel.id, newRel.title);
        toast(`Dismissed “${newRel.title}”`, {
          action: 'Undo',
          ms: 6000,
          onAction: () => S.undismissRelease(ar.name, newRel.id),
        });
      };
    }
    const played = all.filter((id) => S.playCount(id)).sort((a, b) => S.playCount(b) - S.playCount(a)).slice(0, 5);
    if (played.length) {
      add('<h2 class="section-title">Your most played</h2>');
      const box = add('<div class="list-static"></div>');
      registerList(box, () => played, { source: 'r:' + ar.key });
      played.forEach((id, i) => box.append(trackRow(lib.tracks.get(id), i, { art: true })));
    }
    if (ownAlbums.length) {
      add('<h2 class="section-title">Albums</h2>');
      const g = add('<div class="grid-static"></div>');
      for (const a of ownAlbums) {
        const sub = ar.linked?.has(a.key) && norm(a.artist) !== ar.key
          ? [a.artist, a.year].filter(Boolean).join(', ')
          : (a.year || '');
        g.append(albumCard(a, sub));
      }
      hydrateArt(g);
    }
    if (guestAlbums.length) {
      add('<h2 class="section-title">Appears on</h2>');
      const g = add('<div class="grid-static"></div>');
      for (const a of guestAlbums) g.append(albumCard(a, a.artist));
      hydrateArt(g);
    }
  },

  album(key) {
    const a = lib.albums.get(key);
    if (!a) {
      // Album names can change once tags are read; find it again by its folder.
      const folder = key.split('|')[0];
      const moved = lib.albumList.find((x) => x.folder === folder);
      if (moved) { location.replace(albumHref(moved.key)); return; }
      return empty('Album not found', 'This album is no longer in your library.');
    }
    readTagsNow(a.tracks);
    const off = isOfflineMode();
    const ids = a.tracks.filter(trackAvail).map((t) => t.id);
    const va = a.artist === 'Various Artists' || a.artist === 'Unknown artist';
    const facts = [a.year, plural(a.tracks.length, 'song'), fmtLong(a.duration), a.genre].filter(Boolean).join(', ');
    const lk = playLikelihood(a);
    const linked = S.albumExtraArtists(a.key).filter((x) => x.key !== norm(a.artist));
    const linkedHTML = linked.length ? ` <span class="who-linked">· also under ${linked.map((x) => `<a href="${artistHref(x.name)}">${esc(x.name)}</a>`).join(', ')}</span>` : '';
    const isDefAlb = isDefaultAlbum(a);
    const secondFactsLine = isDefAlb
      ? `<p class="facts">Built-in Stone Phalanges album · <span data-global-album="${esc(a.key)}">Global plays across all listeners: ${esc(plural(albumGlobalPlayCount(a), 'play'))}</span></p>`
      : `<p class="facts">Play likelihood: ${lk.rank ? `#${lk.rank.toLocaleString()} of ${lk.total.toLocaleString()}` : `${lk.score} / 100`} <span title="Score ${lk.score} / 100">(Recency ${lk.recency} · Affinity ${lk.affinity} · Added ${lk.added} · Cool ${lk.cool})</span>${lk.bytes ? ` · ${fmtBytes(lk.bytes)}` : ''}</p>`;
    const hero = add(`<header class="hero">${artHTML(a.art, '', a.title)}
      <div><h1>${esc(a.title)}</h1>
      <p class="who">${va ? esc(a.artist) : `<a href="${artistHref(a.artist)}">${esc(a.artist)}</a>`}${linkedHTML}</p>
      <p class="facts">${esc(facts)}</p>
      ${secondFactsLine}</div></header>`);
    hydrateArt(hero);
    const pinned = isAlbumPinned(a);
    const actEl = playButtons(() => ids, {
      more: (b) => albumMenu(b, a),
      pin: { on: pinned, toggle: () => pinToast(toggleAlbumPin(a), a.title) },
    });

    hero.lastElementChild.append(actEl);
    if (pinned) hero.lastElementChild.append(h(`<p class="pin-status" data-pin-status="${esc(pinOfAlbum(a))}"></p>`));
    updatePinStatus();
    const f = albumFilter && playlistTracks(albumFilter);
    const marked = f ? new Set(f.ids) : null;
    if (marked && a.tracks.some((t) => marked.has(t.id))) {
      hero.lastElementChild.append(h(`<p class="pin-status">${icon('playlist')}<span>Songs on “${esc(f.name)}” are marked.</span></p>`));
    }
    const allIds = a.tracks.map((t) => t.id);
    const box = add('<div class="list-static album-list"></div>');
    registerList(box, () => allIds);
    let disc = null;
    a.tracks.forEach((t, i) => {
      if (a.discs > 1 && (t.disc || 1) !== disc) { disc = t.disc || 1; box.append(h(`<div class="disc-head">${icon('album')}Disc ${disc}</div>`)); }
      const row = trackRow(t, i, { album: false });
      if (off && !offline.ids.has(t.id)) row.classList.add('offline-unavail');
      if (marked?.has(t.id)) { row.classList.add('on-pl'); row.querySelector('.r-title').insertAdjacentHTML('afterbegin', `<svg class="pl-mark" aria-label="On ${esc(f.name)}"><use href="#i-playlist"/></svg>`); }
      box.append(row);
    });
  },

  songs() {
    if (!lib.tracks.size) return libraryEmpty();
    const off = isOfflineMode();
    const sort = ls.get('songSort', 'artist');
    let list = visibleSongs();
    const dur = off ? list.reduce((s, t) => s + (t.duration || 0), 0) : lib.totalDuration;
    const head = add(`<div><h1 class="page-title">Songs</h1><p class="page-sub">${plural(list.length, 'song')}${dur ? ', ' + fmtLong(dur) : ''}${off ? ' available offline' : ''}</p>
      ${songsMeter(list)}
      <div class="toolbar"></div></div>`);
    const tb = head.querySelector('.toolbar');
    if (sort === 'title') list = [...list].sort((a, b) => collator.compare(norm(a.title), norm(b.title)));
    if (sort === 'added') list = [...list].sort((a, b) => b.added - a.added);
    if (sort === 'plays') list = [...list].sort((a, b) => S.playCount(b.id) - S.playCount(a.id));
    const ids = list.map((t) => t.id);
    tb.append(playButtons(() => ids, { source: 'lib' }));
    tb.append(h('<span class="spacer"></span>'));
    const sel = h(`<select class="select" aria-label="Sort songs">${[['artist', 'Artist'], ['title', 'Title'], ['added', 'Recently added'], ['plays', 'Most played']].map(([v, l]) => `<option value="${v}" ${v === sort ? 'selected' : ''}>${l}</option>`).join('')}</select>`);
    sel.onchange = () => { ls.set('songSort', sel.value); route(true); view.scrollTop = 0; };
    tb.append(sel);
    if (!ids.length) {
      add('<p class="page-sub">No songs are downloaded on this device yet.</p>');
      return;
    }
    add(listHead());
    virtualSongs(view, ids, { order: sort, ctx: { source: 'lib' } });
  },

  genres() {
    if (!lib.tracks.size) return libraryEmpty();
    const off = isOfflineMode();
    const genreList = off
      ? lib.genreList.map((g) => {
          const tracks = g.tracks.filter(trackAvail);
          return { ...g, tracks, albums: new Set(tracks.map((t) => t.akey)) };
        }).filter((g) => g.tracks.length)
      : lib.genreList;
    add(`<div><h1 class="page-title">Genres</h1><p class="page-sub">${genreList.length ? `${plural(genreList.length, 'genre')}${off ? ' available offline' : ''}` : 'Genres appear as Crate reads the tags in your files.'}</p></div>`);
    const box = add('<div class="list-static"></div>');
    for (const g of genreList) {
      box.append(h(`<a class="lrow" href="#/genre/${enc(g.key)}"><span class="ic">${icon('genre')}</span>
        <div class="l-main"><div class="l-t">${esc(g.name)}</div><div class="l-s">${plural(g.tracks.length, 'song')}, ${plural(g.albums.size, 'album')}</div></div></a>`));
    }
  },

  genre(key) {
    const g = lib.genres.get(key);
    if (!g) return empty('Genre not found', 'No songs are tagged with this genre any more.');
    const tracks = g.tracks.filter(trackAvail);
    const ids = tracks.map((t) => t.id);
    const albums = new Set(tracks.map((t) => t.akey));
    const head = add(`<div><h1 class="page-title">${esc(g.name)}</h1><p class="page-sub">${plural(ids.length, 'song')}, ${plural(albums.size, 'album')}</p><div class="toolbar"></div></div>`);
    head.querySelector('.toolbar').append(playButtons(() => ids, { more: (b) => trackMenu(b, ids, { title: g.name }), source: 'g:' + key }));
    add(listHead());
    virtualSongs(view, ids, { ctx: { source: 'g:' + key } });
  },

  folders(id) {
    if (!lib.root) return libraryEmpty();
    const fid = id || lib.root.id;
    const chain = [{ id: lib.root.id, name: lib.root.name }, ...folderChain(fid)];
    const hasOfflineInFolder = (f) => {
      if ((lib.folderTracks.get(f) || []).some(trackAvail)) return true;
      for (const k of lib.folderKids.get(f) || []) if (hasOfflineInFolder(k.id)) return true;
      return false;
    };
    const kids = (lib.folderKids.get(fid) || []).filter((k) => !isOfflineMode() || hasOfflineInFolder(k.id));
    const tracks = (lib.folderTracks.get(fid) || []).filter(trackAvail);
    const collect = (f, out) => { for (const t of lib.folderTracks.get(f) || []) if (trackAvail(t)) out.push(t.id); for (const k of lib.folderKids.get(f) || []) collect(k.id, out); return out; };
    const head = add(`<div><p class="page-sub" style="margin-top:18px">${chain.slice(0, -1).map((c) => `<a href="#/folders/${enc(c.id)}">${esc(c.name)}</a>`).join(' / ')}</p>
      <h1 class="page-title" style="margin-top:4px">${esc(chain[chain.length - 1].name)}</h1>
      <p class="page-sub">${[kids.length && plural(kids.length, 'folder'), tracks.length && plural(tracks.length, 'song')].filter(Boolean).join(', ') || (isOfflineMode() ? 'No downloaded songs in this folder' : 'Empty folder')}</p><div class="toolbar"></div></div>`);
    head.querySelector('.toolbar').append(playButtons(() => collect(fid, [])));
    const box = h('<div class="folder-list"></div>');
    view.append(box);
    registerList(box, () => tracks.map((t) => t.id));
    const F = kids.length;
    const vl = new VList(view, box, {
      count: F + tracks.length,
      render: (i) => {
        if (i < F) {
          const k = kids[i];
          const n = (lib.folderKids.get(k.id) || []).filter((c) => !isOfflineMode() || hasOfflineInFolder(c.id)).length;
          const m = (lib.folderTracks.get(k.id) || []).filter(trackAvail).length;
          return h(`<a class="lrow" style="height:var(--row)" href="#/folders/${enc(k.id)}"><span class="ic">${icon('folder')}</span>
            <div class="l-main"><div class="l-t">${esc(k.name)}</div><div class="l-s">${[n && plural(n, 'folder'), m && plural(m, 'song')].filter(Boolean).join(', ')}</div></div></a>`);
        }
        return trackRow(tracks[i - F], i - F, { num: 'none', art: true });
      },
    });
    cleanups.push(() => vl.destroy());
    scrollerFor((top) => vl.indexAt(top), F + tracks.length, (i) => letterOf(i < F ? kids[i].name : tracks[i - F].name));
  },

  playlists() {
    const head = add(`<div><h1 class="page-title">Playlists</h1><div class="toolbar"><button class="btn primary">${icon('plus')}New playlist</button></div></div>`);
    head.querySelector('button').onclick = newPlaylist;
    const all = h(`<button class="btn ghost">${icon('download')}Download all as M3U</button>`);
    all.onclick = () => { const n = downloadAll(); if (n) toast(`Downloaded ${plural(n, 'playlist')} as a zip`); };
    head.querySelector('.toolbar').append(all);
    add('<h2 class="section-title">Automatic</h2>');
    const g = add('<div class="grid-static"></div>');
    const badge = (on) => (on ? `<span class="pin-badge" title="Pinned">${icon('pin-fill')}</span>` : '');
    for (const [id, s] of Object.entries(SMART)) {
      if (isLocalMode() && id === 'offline') continue;
      const n = id === 'never' ? null : s.ids().filter((x) => lib.tracks.has(x)).length;
      g.append(h(`<a class="card" href="#/playlist/${id}"><span class="art"><span class="ph" style="color:var(--accent)">${icon(s.icon).replace('<svg>', '<svg style="width:36%;height:36%">')}</span>${badge(id === 'favorites' && isPlaylistPinned('favorites'))}</span>
        <span class="card-t">${esc(s.name)}</span><span class="card-s">${n == null ? 'Songs waiting for you' : plural(n, 'song')}</span></a>`));
    }
    const mine = S.playlists();
    add('<h2 class="section-title">Yours</h2>');
    if (!mine.length) { add(`<p class="page-sub">${isLocalMode() ? 'Playlists you make appear here (saved on this browser and included when you export).' : 'Playlists you make appear here, and on every device you sign in on.'}</p>`); return; }
    const g2 = add('<div class="grid-static"></div>');
    for (const p of mine) {
      const availTracks = p.tracks.filter((id) => lib.tracks.has(id) && !lib.trashedTrackIds?.has(id) && idAvail(id));
      const first = availTracks.map((id) => lib.tracks.get(id)).find(Boolean) || p.tracks.map((id) => lib.tracks.get(id)).find((t) => t && !t.trashed) || p.tracks.map((id) => lib.tracks.get(id)).find(Boolean);
      const countText = isOfflineMode() && availTracks.length < p.tracks.length ? `${availTracks.length} of ${plural(p.tracks.length, 'song')} offline` : plural(p.tracks.length, 'song');
      g2.append(h(`<a class="card" href="#/playlist/${enc(p.id)}">${artHTML(first?.art, '', p.name).replace(/<\/span>$/, `${badge(isPlaylistPinned(p.id))}</span>`)}<span class="card-t">${esc(p.name)}</span><span class="card-s">${esc(countText)}</span></a>`));
    }
    hydrateArt(g2);
  },

  playlist(id) {
    const smart = SMART[id];
    if (smart?.albums && ls.get('smartView:' + id, smart.defaultView || 'albums') === 'albums') return id === 'recent' ? recentView(smart) : smartAlbumView(id, smart);
    const pl = smart ? null : S.getPlaylist(id);
    if (!smart && !pl) return empty('Playlist not found', 'It may have been deleted on another device.');
    const rawList = smart ? smart.ids() : pl.tracks;
    const ids = rawList.filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x));
    const displayIds = pl ? pl.tracks.filter((x) => lib.tracks.has(x) && (idAvail(x) || lib.trashedTrackIds?.has(x))) : ids;
    const m3uIds = pl ? pl.tracks.filter((x) => lib.tracks.has(x)) : ids;
    const trashedInPl = pl ? displayIds.filter((x) => lib.trashedTrackIds?.has(x)).length : 0;
    const dur = ids.reduce((s, x) => s + (lib.tracks.get(x)?.duration || 0), 0);
    const head = add(`<div><h1 class="page-title">${esc(smart ? smart.name : pl.name)}</h1>
      <p class="page-sub">${plural(ids.length, 'song')}${dur ? ', ' + fmtLong(dur) : ''}${trashedInPl ? ` · ${plural(trashedInPl, 'song')} in trash` : ''}${isOfflineMode() && pl && ids.length < pl.tracks.length - trashedInPl ? ` (${ids.length} of ${pl.tracks.length - trashedInPl} available offline)` : ''}${smart?.note ? '. ' + smart.note : ''}</p><div class="toolbar"></div></div>`);
    const pinnable = !!pl || id === 'favorites';
    const plPinned = pinnable && isPlaylistPinned(pl ? pl.id : id);
    const plName = smart ? smart.name : pl.name;
    head.querySelector('.toolbar').append(playButtons(() => ids, {
      source: 'p:' + (pl ? pl.id : id),
      pin: pinnable ? { on: plPinned, toggle: () => pinToast(togglePlaylistPin(pl ? pl.id : id), plName) } : null,
      more: (b) => trackMenu(b, ids, {
        title: smart ? smart.name : pl.name,
        extra: (pl || id === 'favorites' ? `<hr><button data-act="m3u">${icon('download')}<span>Download M3U</span></button>` : '')
          + (pl ? `<button data-act="rename">${icon('lyrics')}<span>Rename playlist</span></button><button data-act="delete" class="danger">${icon('close')}<span>Delete playlist</span></button>` : ''),
        onExtra: async (act) => {
          if (act === 'm3u') downloadM3U(plName, m3uIds);
          if (act === 'rename') { const n = await prompt('Rename playlist', pl.name); if (n) S.renamePlaylist(pl.id, n); }
          if (act === 'delete' && await confirmBox(`Delete “${pl.name}”?`, isLocalMode() ? 'This removes the playlist from this browser. Your music files are not affected.' : 'This removes the playlist on all your devices. Your music files are not affected.', 'Delete playlist', true)) {
            S.deletePlaylist(pl.id); location.hash = '#/playlists';
          }
        },
      }),
    }));
    if (smart?.albums) { const tb = head.querySelector('.toolbar'); tb.append(h('<span class="spacer"></span>')); tb.append(viewSwitch(id, 'songs')); }
    if ((pl || id === 'favorites') && ids.length) {
      const link = h(`<button class="btn ghost">${icon('album')}View albums</button>`);
      link.onclick = () => { albumFilter = pl ? pl.id : 'favorites'; location.hash = '#/albums'; };
      head.querySelector('.toolbar').append(link);
    }
    const imp = pl && importInfo(pl.id);
    if (imp) {
      const missing = imp.miss || [];
      const note = h(`<p class="pin-status${missing.length ? ' warn' : ''}">${icon('playlist')}<span>Imported from ${esc(imp.name)} in your ${isLocalMode() ? 'music folder' : 'Drive'}. ${missing.length ? `${plural(missing.length, 'song')} couldn’t be found in your library. <button type="button" class="linkish">Show</button>` : 'Every song was found.'}</span></p>`);
      note.querySelector('button')?.addEventListener('click', () => openModal(`<h2>Not found</h2><p>These entries in ${esc(imp.name)} didn’t match any song in your library.</p><div class="opt-list">${missing.map((m) => `<div style="padding:6px 0">${esc(m)}</div>`).join('')}</div><div class="row-btns"><button class="btn primary" data-x>Close</button></div>`, (m, close) => { m.querySelector('[data-x]').onclick = close; }));
      head.append(note);
    }
    if (plPinned) { head.append(h(`<p class="pin-status" data-pin-status="${esc(playlistPinId(pl ? pl.id : id))}"></p>`)); updatePinStatus(); }
    if (!displayIds.length) {
      add(`<p class="page-sub">${isOfflineMode() && id !== 'offline' ? 'No songs from this playlist are downloaded on this device.' : id === 'favorites' ? 'Tap the heart next to any song to add it here.' : id === 'offline' ? 'Downloaded songs play without an internet connection. Use “Download for offline” in any song, album or playlist menu.' : pl ? 'Add songs with “Add to playlist…” in any song menu.' : 'Nothing here yet.'}</p>`);
      return;
    }
    const editable = !!pl && !isOfflineMode() && pl.tracks.length <= 1000;
    add(listHead(editable));
    if (pl && !editable && !isOfflineMode()) head.append(h('<p class="pin-status">' + icon('playlist') + '<span>Playlists with more than 1,000 songs can’t be reordered or swiped here yet. Use “Remove from this playlist” in a song’s menu.</span></p>'));
    if (editable) {
      const box = add('<div class="list-static"></div>');
      registerList(box, () => pl.tracks, { playlist: pl.id, source: 'p:' + pl.id });
      pl.tracks.forEach((tid, i) => { const t = lib.tracks.get(tid); if (t) box.append(trackRow(t, i, { art: true, drag: true })); });
      dragReorder(box, { item: '.row', handle: '.q-handle', onMove: (f, t) => S.moveInPlaylist(pl.id, f, t) });
      swipeToRemove(box, { item: '.row', onRemove: (row) => removeFromPlaylistUndo(pl.id, +row.dataset.i, row.dataset.id) });
      const rows = [...box.querySelectorAll('.row')];
      scrollerFor(staticIndexAt(rows), rows.length, (i) => `${(i + 1).toLocaleString()} / ${rows.length.toLocaleString()}`);
    } else {
      const order = { recent: 'recent', top: 'plays-year', added: 'added', never: 'artist', offline: 'artist' }[id] || 'position';
      virtualSongs(view, displayIds, { ctx: pl ? { playlist: pl.id, source: 'p:' + pl.id } : { source: 'p:' + id }, order });
    }
  },

  pinned() { pinnedPage(); },
  picks() { picksPage(); },
  shuffle(arg = '') {
    const deckArg = arg === 'b' ? 'b' : arg === 'a' ? 'a' : (S.savedShuffle(S.selectedDeck())?.ids?.length ? S.selectedDeck() : 'a');
    const s = S.savedShuffle(deckArg);
    const ids = (s?.ids || []).filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x));
    const deckPrefix = !isLocalMode() ? `${S.deckName(deckArg)} · ` : '';
    const switcher = !isLocalMode() ? deckSwitchHTML() : '';
    if (!ids.length) {
      const emptyBox = add(`<div><h1 class="page-title">${esc(deckPrefix)}Shuffle</h1><p class="page-sub">Press Shuffle everything on Home and your latest shuffle for ${esc(isLocalMode() ? 'Crate' : S.deckName(deckArg))} will be kept here.</p>${switcher ? `<div class="toolbar">${switcher}</div>` : ''}</div>`);
      emptyBox.addEventListener('click', (e) => {
        const b = e.target.closest('[data-deck-switch]');
        if (b) { S.setSelectedDeck(b.dataset.deckSwitch); location.replace(`#/shuffle/${b.dataset.deckSwitch}`); }
      });
      return;
    }
    const dur = ids.reduce((n, x) => n + (lib.tracks.get(x).duration || 0), 0);
    const srcKey = isLocalMode() || deckArg === 'a' ? 'shuffle' : 'shuffle:b';
    const head = add(`<div><h1 class="page-title">${esc(deckPrefix)}${esc(s.label ? 'Shuffle: ' + s.label : 'Shuffle')}</h1><p class="page-sub">${plural(ids.length, 'song')}, ${fmtLong(dur)}. Your latest shuffle${!isLocalMode() ? ` on ${esc(S.deckName(deckArg))}` : ''}, in the order it was dealt.</p><div class="toolbar"></div></div>`);
    const tb = head.querySelector('.toolbar');
    tb.append(playButtons(() => { S.setSelectedDeck(deckArg); return ids; }, { source: srcKey }));
    if (switcher) {
      tb.append(h('<span class="spacer"></span>'));
      const swEl = h(switcher);
      swEl.onclick = (e) => {
        const b = e.target.closest('[data-deck-switch]');
        if (b) { S.setSelectedDeck(b.dataset.deckSwitch); location.replace(`#/shuffle/${b.dataset.deckSwitch}`); }
      };
      tb.append(swEl);
    }
    add(listHead());
    virtualSongs(view, ids, { ctx: { source: srcKey } });
  },
  frozen() { location.replace('#/picks'); },  // Frozen became part of Cool Music
  cooling() { location.replace('#/picks'); }, // Cooling off was retired; cooling shows on the covers
  dusty() { location.replace('#/picks'); },

  search(q) {
    const raw = search(q);
    if (document.activeElement !== $('#search')) $('#search').value = q;
    const off = isOfflineMode();
    const r = raw && off ? {
      songs: raw.songs.filter(trackAvail),
      albums: raw.albums.filter(albumAvail),
      artists: raw.artists.filter((ar) => ar.albums.some(albumAvail) || ar.appears.some((a) => a.tracks.some((t) => offline.ids.has(t.id) && norm(primaryArtist(t.artist)) === ar.key))),
    } : raw;
    if (!r || (!r.songs.length && !r.albums.length && !r.artists.length)) {
      return empty(`No results for “${q}”`, off ? 'No downloaded songs, albums or artists match that search while in Offline mode.' : 'Check the spelling, or try an artist, album or song title.');
    }
    add(`<h1 class="page-title" style="font-size:clamp(28px,4vw,40px)">Results for “${esc(q)}”${off ? ' <span class="page-sub" style="font:inherit;font-size:16px">(offline)</span>' : ''}</h1>`);
    if (r.artists.length) {
      add('<h2 class="section-title">Artists</h2>');
      const box = add('<div class="list-static"></div>');
      for (const ar of r.artists.slice(0, 6)) {
        box.append(h(`<a class="lrow" href="${artistHref(ar.name)}">${artHTML(ar.albums[0]?.art, 'avatar', ar.name)}<div class="l-main"><div class="l-t">${esc(ar.name)}</div><div class="l-s">${plural(ar.albums.filter(albumAvail).length || ar.albums.length, 'album')}</div></div></a>`));
      }
      hydrateArt(box);
    }
    if (r.albums.length) {
      add('<h2 class="section-title">Albums</h2>');
      const s = add('<div class="shelf"></div>');
      for (const a of r.albums) s.append(albumCard(a));
      hydrateArt(s);
    }
    if (r.songs.length) {
      add(`<h2 class="section-title">Songs <span class="page-sub" style="font:inherit;font-size:15px">${r.songs.length.toLocaleString()}</span></h2>`);
      virtualSongs(view, r.songs.map((t) => t.id));
    }
  },

  settings() {
    const theme = ls.get('theme', 'system');
    const loc = isLocalMode();
    const perm = loc ? local.localPermState() : 'granted';
    const handle = loc ? local.getRootHandle() : null;
    const roots = loc ? local.getRoots() : [];
    const saveInFolder = loc && local.saveInFolderOn();
    const primarySaveKey = loc ? local.saveFolderKey() : '';

    // Count songs per root folder in Local mode (excluding trashed tracks).
    const countForRoot = (r) => {
      if (roots.length === 1 && !r.prefix) return lib.songs.filter((t) => !isDefaultTrack(t)).length;
      const top = r.prefix || norm(r.name);
      let n = 0;
      for (const [id, t] of lib.tracks) {
        if (isDefaultTrack(t) || t?.trashed || lib.trashedTrackIds?.has(id)) continue;
        if (id === top || id.startsWith(top + '/')) n++;
      }
      return n;
    };
    const trashCount = S.activeTrashedAlbums().length;

    const localFoldersHTML = loc
      ? (roots.length
          ? `<div class="local-folders" style="flex-basis:100%;display:grid;gap:8px;margin-top:6px">
              ${roots.map((r, i) => {
                const cnt = countForRoot(r, i);
                const status = r.perm === 'granted'
                  ? `${plural(cnt, 'song')} · Connected${saveInFolder && r.key === primarySaveKey ? (r.writePerm === 'granted' ? ' · Saving history here' : ' · Needs write permission') : ''}`
                  : 'Permission needed on this session';
                return `<div class="local-folder-row" style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface)">
                  <div style="min-width:0"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.name)}</b><span style="font-size:13px;color:var(--muted)">${esc(status)}</span></div>
                  <div class="btn-row">
                    ${r.perm !== 'granted' ? `<button class="btn primary" data-a="local-grant-one" data-k="${esc(r.key)}">Allow access</button>` : (saveInFolder && r.key === primarySaveKey && r.writePerm !== 'granted' ? `<button class="btn primary" data-a="local-allow-save">Allow saving</button>` : '')}
                    <button class="btn ghost" data-a="local-replace" data-k="${esc(r.key)}">Change</button>
                    <button class="btn ghost danger" data-a="local-remove" data-k="${esc(r.key)}" data-name="${esc(r.name)}">Remove</button>
                  </div>
                </div>`;
              }).join('')}
            </div>`
          : `<p class="pin-status" style="flex-basis:100%;margin:0">${icon('folder')}<span>${lib.root?.name ? `Showing imported index from “${esc(lib.root.name)}”. Add your music folder on this computer to play songs.` : 'No folders added yet. Add one large music folder or several smaller folders.'}</span></p>`)
      : '';

    const box = add(`<div class="settings"><h1 class="page-title">Settings</h1>
      <section class="set-group"><h2>Library${loc ? ' (Local mode — this browser only)' : ''}</h2>
        ${loc ? `<div class="set-row wrap"><div class="l"><b>Music folders</b><span>Add one main music folder or several smaller folders (such as individual genres, decades, or artist folders). Song history is tied to each song’s relative path; renaming or moving a folder starts its history over, while songs missing from a rescan keep their history in case they return.</span></div>
          <div class="btn-row">
            ${roots.some((r) => r.perm !== 'granted') ? `<button class="btn primary" data-a="local-grant">Allow access to all</button>` : ''}
            <button class="btn ${roots.length ? 'ghost' : 'primary'}" data-a="local-add">${icon('plus')}${roots.length ? 'Add folder' : 'Choose your music folder'}</button>
          </div>
          ${localFoldersHTML}</div>` : `<div class="set-row"><div class="l"><b>Music folder</b><span>${esc(lib.root?.name || 'Not chosen yet')}${lib.lastSync ? `, checked ${new Date(lib.lastSync).toLocaleString()}` : ''}</span></div>
          <button class="btn ghost" data-a="folder">Change folder</button></div>`}
        ${loc ? `<div class="set-row wrap"><div class="l"><b>${roots.length > 1 ? 'Rescan folders' : 'Rescan folder'}</b><span>Looks for added and removed files. Automatically merges any crate-local database files found inside them, imports .m3u playlists, and reads tags for new tracks.</span></div>
          <div class="btn-row">
            <button class="btn ghost" data-a="syncnow">${icon('refresh')}${roots.length > 1 ? 'Rescan folders' : 'Rescan folder'}</button>
            <button class="btn ghost" data-a="syncnow-full">${icon('refresh')}Full rescan</button>
          </div>
          <span style="flex-basis:100%;font-size:12px;color:var(--muted)">Full rescan checks every file’s size and date. Slower. Use after editing or replacing files.</span>
          <p class="pin-status" data-sync-line style="flex-basis:100%;margin:0"></p></div>` : `<div class="set-row wrap"><div class="l"><b>Sync status</b><span>Playlists and state sync automatically every 90 seconds while playing or open, and on opening Now playing. Tap the Synced icon at the top to check for updates, or hold it for a full folder scan and playlist import.</span></div>
          <p class="pin-status" data-sync-line style="flex-basis:100%;margin:0"></p></div>`}
        ${loc ? `<div class="set-row"><div class="l"><b>Stone Phalanges default library</b><span>Includes the built-in Stone Phalanges albums hosted on anwarmorse.com in Local mode alongside your own folders. Plays of these songs add to a shared global tally across all listeners and never count toward your personal stats, badges, heat, or exports.</span></div>
          <label class="switch"><input type="checkbox" data-t="defaultlibrary" ${includeDefaultLibrary() ? 'checked' : ''}><i></i></label></div>` : ''}
        <div class="set-row"><div class="l"><b>Artist cleanup</b><span>Consolidate duplicate artist names (like spelling or accent variants) and list collaboration albums under both artists. Nothing is ever merged or linked automatically.</span></div>
          <a class="btn ghost" href="#/cleanup">${icon('artist')}Artist cleanup</a></div>
        ${(() => {
          const dupGroups = S.duplicateM3uGroups();
          return dupGroups.length
            ? `<div class="set-row"><div class="l"><b>Duplicate playlists</b><span>${plural(dupGroups.length, 'group')} of duplicate M3U playlists found across Drive and Local modes.</span></div>
                <a class="btn ghost" href="#/duplicate-playlists">${icon('playlist')}Review (${dupGroups.length})</a></div>`
            : '';
        })()}
        <div class="set-row"><div class="l"><b>New from your artists</b><span>${loc ? 'Checks MusicBrainz on demand for each artist’s single most recent studio album from the last 6 months (or coming out in the next 7 days) that isn’t in your library yet.' : 'Your Cloudflare Worker checks MusicBrainz in the background for each artist’s single most recent studio album from the last 6 months (or coming out in the next 7 days). Syncs across your devices and appears on each artist’s page.'}</span></div>
          <a class="btn ghost" href="#/new-releases">${icon('album')}New from your artists</a></div>
        <div class="set-row"><div class="l"><b>Trash</b><span>Albums you’ve hidden from Crate${trashCount ? ` (${plural(trashCount, 'album')})` : ''}. Their files stay untouched in ${loc ? 'your music folder' : 'your Drive'}, and you can restore them anytime.</span></div>
          <a class="btn ghost" href="#/trash">${icon('close')}Trash${trashCount ? ` (${trashCount})` : ''}</a></div>
        ${loc ? '' : `<div class="set-row wrap"><div class="l"><b>Worker state sync</b><span>Syncs your playlists, favorites, pins, decks, DJ requests, artist cleanup links and Trash through a Cloudflare D1 database on your Cloudflare Worker (/crate-api/auth/state) while keeping listening history and quarterly play archives in Google Drive. Writes to both the Worker and Drive during the transition so playback and sync keep working even if the Worker is unreachable.</span></div>
          <div class="btn-row">
            <button class="btn ghost" data-a="worker-state-sync-now" type="button" ${workerStateSyncOn() ? '' : 'disabled'}>${icon('refresh')}Sync state now</button>
            <label class="switch"><input type="checkbox" data-t="workerstatesync" ${workerStateSyncOn() ? 'checked' : ''}><i></i></label>
          </div>
          <p class="pin-status" data-worker-state-sync-line style="flex-basis:100%;margin:0"></p></div>
        <div class="set-row wrap"><div class="l"><b>Worker session</b><span>Keeps this device signed in to your Cloudflare Worker for about 90 days (renewing automatically as you use Crate) so state sync and new-release checks continue even when your 1-hour Google Drive token expires. This device only.</span></div>
          <div class="btn-row">
            <button class="btn ghost danger" data-a="worker-signout-device" type="button">Sign out this device</button>
            <button class="btn ghost danger" data-a="worker-signout-all" type="button">Sign out all devices</button>
          </div>
          <p class="pin-status" data-worker-session-line style="flex-basis:100%;margin:0"></p></div>
` }
        <div class="set-row"><div class="l"><b>Read all tags again</b><span>Use this after editing tags in your files. It reads the start of every song again.</span></div>
          <button class="btn ghost" data-a="retag">Read tags</button></div>
        <div class="set-row wrap"><div class="l"><b>Listening data</b><span>${loc
          ? 'Downloads one JSON file (crate-listening-YYYY-MM-DD.json) with every recorded play event, song details, device info and play counts from this browser, or imports listening history from a Drive or Local export.'
          : 'Downloads one JSON file with every recorded play event, song details, device info and earlier play counts (archiving plays recorded so far in your Drive), or imports listening history from a Local or Drive export.'}</span></div>
          <div class="btn-row">
            <button class="btn ghost" data-a="export-listening">${icon('download')}Export listening data</button>
            <button class="btn ghost" data-a="import-listening">Import listening history…</button>
            <button class="btn ghost" data-a="check-unmatched">Check unmatched history</button>
          </div>
          <p class="pin-status" data-export-line style="flex-basis:100%;margin:0"></p></div>
      </section>
      ${loc ? `<section class="set-group"><h2>Backup &amp; other computers</h2>
        <div class="set-row wrap"><div class="l"><b>Save my listening history in the music folder</b><span>Opt-in: asks your browser for permission to edit files in your music folder so Crate can automatically save your plays, stars, playlists and settings to <b>crate-local-state.json</b> (and the cached tag index to <b>crate-local-index.json</b> after scans). Before every save, Crate reads and merges the file on the drive first so newer plays from another computer are never overwritten.</span></div>
          <div class="btn-row">
            ${saveInFolder && local.needsWritePermission() ? `<button class="btn primary" data-a="local-allow-save">Allow saving</button>` : ''}
            <label class="switch"><input type="checkbox" data-t="saveinfolder" ${saveInFolder ? 'checked' : ''} ${roots.length ? '' : 'disabled'}><i></i></label>
          </div>
          ${saveInFolder && local.needsWritePermission() ? `<p class="pin-status warn" style="flex-basis:100%;margin:0">${icon('lock')}<span>Write permission is needed for this browser session before Crate can save changes to “${esc(local.getSaveRoot()?.name || 'your music folder')}”. Click <b>Allow saving</b> above.</span></p>` : ''}
          ${saveInFolder && roots.length > 1 ? `<div style="flex-basis:100%;display:flex;align-items:center;gap:10px;margin-top:4px"><span style="font-size:13.5px;color:var(--muted)">Save database files in:</span><select class="select" data-save-folder aria-label="Folder for database files">${roots.map((r) => `<option value="${esc(r.key)}" ${r.key === primarySaveKey ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>` : ''}</div>
        <div class="set-row wrap"><div class="l"><b>Export or import backup file</b><span>Downloads or merges a single <b>crate-local-YYYY-MM-DD.json</b> file containing your library index and all user data. Useful for read-only drives or keeping dated backups.</span></div>
          <div class="btn-row">
            <button class="btn primary" data-a="local-export">${icon('download')}Export backup</button>
            <button class="btn ghost" data-a="local-import">Import backup…</button>
          </div>
          <p class="pin-status" data-local-backup-line style="flex-basis:100%;margin:0"></p>
          <p class="pin-status" data-local-persist-line style="flex-basis:100%;margin:0"></p></div>
        <div class="set-row wrap"><div class="l"><b>Borrowed computer: export &amp; clear</b><span>Downloads your <b>crate-local-YYYY-MM-DD.json</b> backup first, then removes your library and listening history from this browser before you leave.</span></div>
          <button class="btn ghost danger" data-a="local-export-leave">Export &amp; clear this browser</button></div>
      </section>` : ''}
      <section class="set-group"><h2>Playback</h2>
        ${loc ? '' : `<div class="set-row wrap"><div class="l"><b>Decks</b><span>Two independent synced queues (for example, Dining room and Bedroom). Switch between them on Home, the player bar, or Now playing to control either deck or see what the other room is playing. Names sync across your devices.</span></div>
          <div class="deck-name-inputs">
            <label class="deck-name-field"><span>Deck A</span><input type="text" class="input deck-input" data-deck-name="a" maxlength="28" value="${esc(S.deckName('a'))}" placeholder="Deck A" aria-label="Deck A name"></label>
            <label class="deck-name-field"><span>Deck B</span><input type="text" class="input deck-input" data-deck-name="b" maxlength="28" value="${esc(S.deckName('b'))}" placeholder="Deck B" aria-label="Deck B name"></label>
            <button class="btn ghost" type="button" data-a="save-deck-names">Save names</button>
          </div></div>`}
        <div class="set-row"><div class="l"><b>Crossfade</b><span>Blend the end of one song into the next.${isIOS && !P.effects ? ' On iPhone and iPad this needs audio effects turned on.' : ''} This device only.</span></div>
          <div class="seg" data-seg="xf">${[0, 2, 4, 6, 8, 12].map((s) => `<button data-v="${s}" aria-pressed="${P.crossfade === s}">${s ? s + ' s' : 'Off'}</button>`).join('')}</div></div>
        <div class="set-row"><div class="l"><b>Load the next song early</b><span>Songs start instantly when the one before ends.${loc ? ' This device only.' : ' Uses more data.'}</span></div>
          <label class="switch"><input type="checkbox" data-t="preload" ${P.preload ? 'checked' : ''}><i></i></label></div>
        <div class="set-row"><div class="l"><b>Keep playing when the queue ends</b><span>Starts another round: a year from your library, an artist with an album that year, then their songs and that year's albums, shuffled. Off by default, on this device only.</span></div>
          <label class="switch"><input type="checkbox" data-t="autoplay" ${P.autoplay ? 'checked' : ''}><i></i></label></div>
        <div class="set-row"><div class="l"><b>Keep controls working while paused</b><span>Android: after you pause, Crate plays a sound too quiet to hear for up to 30 minutes, so Chrome doesn’t freeze it and the widget, headset and car buttons can still start the music. Stops as soon as you play again, or if another app takes the audio. Uses a little more battery. On by default.</span></div>
          <label class="switch"><input type="checkbox" data-t="keepawake" ${keepAwakeOn() ? 'checked' : ''}><i></i></label></div>
        <div class="set-row"><div class="l"><b>Audio effects</b><span>Equalizer and visualizer. ${isIOS ? 'On iPhone and iPad, music can stop when the screen locks while this is on. ' : ''}Takes effect after reloading.</span></div>
          <label class="switch"><input type="checkbox" data-t="effects" ${P.effects ? 'checked' : ''}><i></i></label></div>
      </section>
      <section class="set-group"><h2>Appearance</h2>
        <div class="set-row"><div class="l"><b>Theme</b><span>This device only.</span></div>
          <div class="seg" data-seg="theme">${[['system', 'Match device'], ['dark', 'Dark'], ['light', 'Light']].map(([v, l]) => `<button data-v="${v}" aria-pressed="${theme === v}">${l}</button>`).join('')}</div></div>
        <div class="set-row"><div class="l"><b>Accent color</b><span>The highlight color for buttons, progress and the song that is playing. ${loc ? 'Saved on this browser (and included when you export).' : 'The same on all your devices.'}</span></div>
          <div class="btn-row"><input type="color" class="color-pick" data-t="accent" value="${currentAccent() || defaultAccent()}" aria-label="Accent color"><button class="btn ghost" data-a="accent-reset">Reset</button></div></div>
      </section>
      <section class="set-group"><h2>Home</h2>
        <div class="set-row"><div class="l"><b>Cool Music</b><span>How often the order of albums on this shelf changes. ${loc ? 'Saved on this browser (and included when you export).' : 'The same on all your devices, and the top 15 picks are promoted into Play likelihood and Genius downloads.'}</span></div>
          <div class="seg" data-seg="pickevery">${[['day', 'Every day'], ['week', 'Every week']].map(([v, l]) => `<button data-v="${v}" aria-pressed="${S.pickEvery() === v}">${l}</button>`).join('')}</div></div>
      </section>
      ${loc ? '' : `<section class="set-group"><h2>Offline &amp; downloads</h2>
        <div class="set-row wrap"><div class="l"><b>Offline mode</b><span>Only show and play songs downloaded to this device, and pause Google Drive sync and downloads. Turns on automatically when your connection drops, and stays on even on Wi-Fi when switched on by you. This device only.</span></div>
          <label class="switch"><input type="checkbox" data-t="offlinemode" ${isOfflineMode() ? 'checked' : ''}><i></i></label>
          <p class="pin-status" data-offline-status style="flex-basis:100%;margin:0"></p></div>
        <div class="set-row wrap"><div class="l"><b>Offline storage &amp; Genius downloads</b><span>Pinned albums and playlists are always kept offline and count toward this device’s storage limit first; Genius downloads fills any remaining room with your highest-ranked albums from Play likelihood (including the top 15 Cool Music picks). Scales to this browser’s available storage quota (leaving 0.5 GB of headroom).</span></div>
          <label class="switch"><input type="checkbox" data-t="smart" ${geniusOn() ? 'checked' : ''}><i></i></label>
          <div class="genius-budget-box" data-genius-budget-box>
            <div class="genius-slider-row">
              <span class="genius-slider-edge">0.5 GB</span>
              <input type="range" class="range genius-range" data-genius-slider min="${GENIUS_MIN_GB}" max="${geniusMaxGB()}" step="${GENIUS_STEP_GB}" value="${geniusGB()}" aria-label="Offline storage budget in gigabytes">
              <span class="genius-slider-edge" data-genius-max-label>${geniusMaxGB().toFixed(1).replace(/\.0$/, '')} GB max</span>
            </div>
            <div class="genius-slider-meta">
              <span class="genius-slider-val" data-genius-slider-val>Budget on this device: <b>${geniusGB().toFixed(1)} GB</b></span>
              <div class="genius-presets" data-genius-presets></div>
            </div>
          </div>
          <p class="pin-status" data-smart-summary style="flex-basis:100%;margin:0"></p></div>
        <div class="set-row"><div class="l"><b>Automatic downloads on Wi-Fi only</b><span>Genius downloads, and the songs coming up next in Now playing (the next 25 are always kept on this device), wait for Wi-Fi instead of using mobile data. Pinned albums and songs you download yourself still download on any connection. This device only.</span></div>
          <label class="switch"><input type="checkbox" data-t="wifionly" ${wifiOnly() ? 'checked' : ''}><i></i></label></div>
        <div class="set-row"><div class="l"><b>Downloaded songs</b><span data-storage>${plural(offline.ids.size, 'song')}</span></div>
          <div style="display:flex;gap:8px"><a class="btn ghost" href="#/playlist/offline">View</a><button class="btn ghost danger" data-a="rmdl" ${offline.ids.size ? '' : 'disabled'}>Remove all</button></div></div>
      </section>`}
      <section class="set-group"><h2>${loc ? 'Mode &amp; browser data' : 'Account'}</h2>
        ${loc ? `
        <div class="set-row"><div class="l"><b>Local mode (no Google account)</b><span>All library data, play counts, stars, heat/cooling and playlists are stored in this browser’s local database${saveInFolder ? ' and saved into your music folder' : ''}. Your Google Drive data is untouched.</span></div>
          <button class="btn ghost" data-a="switch-drive">Switch to Google Drive mode</button></div>
        <div class="set-row"><div class="l"><b>Clear local mode data</b><span>Deletes the local-mode library, album covers, playlists and listening history stored in this browser. Export a backup first if you want to keep your history.</span></div>
          <button class="btn ghost danger" data-a="wipe">Clear local data</button></div>
        ` : `
        <div class="set-row"><div class="l"><b>${account()?.email ? `Signed in as ${esc(account().email)}` : 'Google account'}</b><span>Playlists, favorites, pins and play counts sync through a private folder in your Drive that only Crate can see. Signing out removes your library, downloads and listening history from this device.</span></div>
          <button class="btn ghost" data-a="signout">Sign out</button></div>
        <div class="set-row"><div class="l"><b>Use a folder on this computer</b><span>Switch to Local mode to play music from one or more folders or a flash drive on this computer without a Google account. Your Drive data stays untouched.</span></div>
          <button class="btn ghost" data-a="switch-local">Switch to Local mode</button></div>
        <div class="set-row"><div class="l"><b>Reset this device</b><span>Deletes the library cache, album art and downloads stored in this browser. Synced playlists are kept in Drive.</span></div>
          <button class="btn ghost danger" data-a="wipe">Reset</button></div>
        `}
      </section>
      <section class="set-group"><h2>About</h2>
        ${loc ? '' : `<div class="set-row"><div class="l"><b>Google Client ID</b><span>Ends in …${esc(CONFIG.CLIENT_ID.replace('.apps.googleusercontent.com', '').slice(-10))}. If Google says the project was deleted, this doesn't match the Client ID in your current Google Cloud project.</span></div></div>`}
        <div class="set-row"><div class="l"><b>Crate version ${esc(VERSION)}</b><span data-update-line>${loc ? 'Check your site for a newer version of Crate.' : 'Crate checks your site for a newer version each time it opens.'}</span></div>
          <button class="btn ghost" data-a="update">Check for updates</button></div>
      </section>
      <section class="set-group"><h2>Keyboard shortcuts</h2><div class="kbd-grid">
        <kbd>Space</kbd><span>Play or pause</span><kbd>→</kbd><span>Skip ahead 10 seconds (Shift for next song)</span>
        <kbd>←</kbd><span>Go back 10 seconds (Shift for previous song)</span><kbd>Shift ↑ ↓</kbd><span>Volume</span>
        <kbd>N</kbd><span>Next song</span><kbd>P</kbd><span>Previous song</span><kbd>S</kbd><span>Shuffle</span><kbd>R</kbd><span>Repeat</span>
        <kbd>L</kbd><span>Favorite the current song</span><kbd>Q</kbd><span>Up next</span><kbd>/</kbd><span>Search</span><kbd>Esc</kbd><span>Close</span>
      </div></section></div>`);
    updatePinStatus();
    for (const inp of box.querySelectorAll('[data-deck-name]')) {
      inp.addEventListener('change', () => {
        inp.value = S.setDeckName(inp.dataset.deckName, inp.value);
      });
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          inp.value = S.setDeckName(inp.dataset.deckName, inp.value);
          inp.blur();
          toast(`Renamed to “${inp.value}”`);
        }
      });
    }
    const saveFolderSel = box.querySelector('[data-save-folder]');
    if (saveFolderSel) {
      saveFolderSel.onchange = async () => {
        try {
          await local.setSaveInFolder(true, saveFolderSel.value);
          await S.syncLocalFolderStateNow();
          local.writeFolderIndex(exportLibrary()).catch(() => {});
          toast('Updated folder for saving listening history');
          route(true);
        } catch (err) {
          toast(err.message);
          route(true);
        }
      };
    }
    const offlineStatusLine = () => {
      const el = box.querySelector('[data-offline-status]');
      const sw = box.querySelector('[data-t="offlinemode"]');
      if (sw) sw.checked = isOfflineMode();
      if (!el) return;
      const n = plural(offline.ids.size, 'downloaded song');
      if (!networkOnline()) {
        el.innerHTML = `${icon('offline')}<span>Offline — No connection${manualOffline() ? ' (manual offline mode is also on)' : ''}. ${esc(n)} ready on this device.</span>`;
      } else if (manualOffline()) {
        el.innerHTML = `${icon('offline')}<span>Offline — Switched on by you. ${esc(n)} ready on this device.</span>`;
      } else {
        el.innerHTML = `${icon('check')}<span>Online — Connected. ${esc(n)} saved for offline listening.</span>`;
      }
    };
    offlineStatusLine();
    cleanups.push(on('offlinemode', offlineStatusLine));
    cleanups.push(on('offline', offlineStatusLine));
    const syncLine = () => {
      const el = box.querySelector('[data-sync-line]');
      const btn = box.querySelector('[data-a="syncnow"]');
      const fullBtn = box.querySelector('[data-a="syncnow-full"]');
      if (!el) return;
      if (btn) btn.disabled = syncStatus.running;
      if (fullBtn) fullBtn.disabled = syncStatus.running;
      if (syncStatus.running) { el.innerHTML = `${icon('refresh')}<span>${esc(syncStatus.step)}</span>`; return; }
      const when = (t) => (t ? new Date(t).toLocaleString() : 'not yet on this browser');
      if (loc) {
        const lastQuick = lib.lastQuickScan ? new Date(lib.lastQuickScan).toLocaleString() : 'never';
        const lastFull = (lib.lastFullScan || (!lib.lastQuickScan && lib.lastSync))
          ? new Date(lib.lastFullScan || lib.lastSync).toLocaleString()
          : 'not yet on this browser';
        el.innerHTML = `${icon('check')}<span>Last quick scan: ${esc(lastQuick)} · Last full scan: ${esc(lastFull)}. ${plural(lib.songs.length, 'song')} across ${plural(roots.length, 'folder')}.</span>`;
        return;
      }
      el.innerHTML = `${icon('check')}<span>Music folder last checked: ${esc(when(lib.lastSync))}. Playlists &amp; state last synced: ${esc(when(S.lastSynced()))}.</span>`;
    };
    syncLine();
    const offSync = on('syncnow', syncLine);
    cleanups.push(offSync);
    const exportLine = () => {
      const el = box.querySelector('[data-export-line]');
      if (el) {
        const exp = S.lastExported() ? new Date(S.lastExported()).toLocaleString() : 'never';
        if (loc) {
          el.innerHTML = `${icon('check')}<span>Last exported listening data: ${esc(exp)}.</span>`;
        } else {
          const arch = S.lastArchived() ? new Date(S.lastArchived()).toLocaleString() : 'not needed yet';
          el.innerHTML = `${icon('check')}<span>Last exported: ${esc(exp)}. Last archived: ${esc(arch)}.</span>`;
        }
      }
      const bEl = box.querySelector('[data-local-backup-line]');
      if (bEl) {
        const last = S.lastLocalExported() ? new Date(S.lastLocalExported()).toLocaleString() : 'never on this browser';
        const unexpPlays = S.localUnexportedPlays();
        const unexpChanges = S.localUnexportedChanges();
        const warn = unexpChanges > 0;
        bEl.classList.toggle('warn', warn);
        const detail = unexpPlays > 0
          ? ` · ${plural(unexpPlays, 'new play')} since last save/export`
          : unexpChanges > 0
            ? ` · ${plural(unexpChanges, 'unsaved change')} since last save/export`
            : local.saveInFolderOn()
              ? ' · Saved in music folder'
              : ' · Everything exported';
        bEl.innerHTML = `${icon(warn ? 'download' : 'check')}<span>Last saved/exported: ${esc(last)}${esc(detail)}.</span>`;
      }
    };
    exportLine();
    cleanups.push(on('state', exportLine));
    const fmtSessionDate = (ts) => ts ? new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
    const workerSessionLine = () => {
      const el = box.querySelector('[data-worker-session-line]');
      if (!el) return;
      const sess = getWorkerSession();
      const lastCall = getWorkerLastCall();
      const isNotSetup = sess?.state === 'not-setup';
      const isActive = hasValidWorkerSession();
      const statusText = isNotSetup
        ? 'Worker not set up'
        : isActive
          ? `Signed in until ${fmtSessionDate(sess.expires)}`
          : 'Needs sign-in';
      const ic = isActive ? 'check' : isNotSetup ? 'unplugged' : 'lock';
      el.classList.toggle('warn', !isActive);

      const lastUsedPart = sess?.lastUsed ? `Last used ${ago(sess.lastUsed)}` : 'Last used: never';
      const sincePart = sess?.created ? `Signed in on this device since ${fmtSessionDate(sess.created)}` : 'Signed in on this device since: —';
      const lastCallPart = lastCall?.t ? `Last Worker call: ${lastCall.status} ${ago(lastCall.t)}` : 'Last Worker call: none yet';
      const reconnectLink = (!isActive && !isNotSetup)
        ? ` · <a href="#" data-worker-reconnect style="color:inherit;text-decoration:underline;font-weight:700">Sign in to Google to reconnect the Worker</a>`
        : '';

      el.innerHTML = `${icon(ic)}<span><b>${esc(statusText)}</b> · ${esc(lastUsedPart)} · ${esc(sincePart)} · ${esc(lastCallPart)}${reconnectLink}</span>`;
      const rLink = el.querySelector('[data-worker-reconnect]');
      if (rLink) {
        rLink.onclick = (ev) => {
          ev.preventDefault();
          emit('worker-reconnect');
        };
      }
    };
    const workerStateSyncLine = () => {
      const el = box.querySelector('[data-worker-state-sync-line]');
      const btn = box.querySelector('[data-a="worker-state-sync-now"]');
      const sw = box.querySelector('[data-t="workerstatesync"]');
      if (sw) sw.checked = workerStateSyncOn();
      if (btn) btn.disabled = !workerStateSyncOn() || isOfflineMode();
      if (!el) return;
      if (!workerStateSyncOn()) {
        el.classList.remove('warn');
        el.innerHTML = `${icon('offline')}<span>Paused on this device — syncing state through Google Drive only.</span>`;
        return;
      }
      const st = getWorkerStateSyncStatus();
      const lastTs = Math.max(st.lastPushAt || 0, st.lastPullAt || 0, st.updatedAt || 0);
      const whenPart = lastTs ? `last synced ${ago(lastTs)} (${new Date(lastTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : 'not synced yet on this device';
      const revPart = st.rev > 0 ? `rev ${st.rev.toLocaleString()}` : 'rev 0';
      if (st.state === 'd1-not-bound' || st.state === 'do-not-bound') {
        el.classList.add('warn');
        el.innerHTML = `${icon('unplugged')}<span><b>D1 database not bound yet</b> · Create a D1 database and bind <b>CRATE_DB</b> in Cloudflare (see worker/README.md). Using Google Drive fallback.</span>`;
        return;
      }
      if (st.state === 'not-deployed') {
        el.classList.add('warn');
        el.innerHTML = `${icon('unplugged')}<span><b>Worker update needed</b> · Deploy the v100 <b>worker/worker.js</b> code in Cloudflare. Using Google Drive fallback.</span>`;
        return;
      }
      if (st.state === 'needs-signin') {
        el.classList.add('warn');
        el.innerHTML = `${icon('lock')}<span><b>Needs Worker sign-in</b> · ${esc(revPart)} · ${esc(whenPart)}.</span>`;
        return;
      }
      if (st.state === 'error' && st.error) {
        el.classList.add('warn');
        el.innerHTML = `${icon('unplugged')}<span><b>Worker state sync fallback (${esc(st.error)})</b> · ${esc(revPart)} · ${esc(whenPart)} · Google Drive backup active.</span>`;
        return;
      }
      el.classList.remove('warn');
      const statusLabel = st.state === 'ok' ? 'Active (Worker + Drive dual-write)' : 'Ready (Worker + Drive dual-write)';
      el.innerHTML = `${icon('check')}<span><b>${esc(statusLabel)}</b> · ${esc(revPart)} · ${esc(whenPart)}.</span>`;
    };
    workerStateSyncLine();
    cleanups.push(on('worker-state-sync', workerStateSyncLine));
    cleanups.push(on('state', workerStateSyncLine));

    // Wire dynamic Genius downloads storage slider
    const geniusSlider = box.querySelector('[data-genius-slider]');
    const geniusMaxLabel = box.querySelector('[data-genius-max-label]');
    const geniusValLabel = box.querySelector('[data-genius-slider-val]');
    const geniusPresetsBox = box.querySelector('[data-genius-presets]');
    const syncGeniusSliderUI = (valGB = geniusGB(), maxInfo = null) => {
      if (!geniusSlider) return;
      const maxGB = maxInfo ? maxInfo.maxGB : geniusMaxGB();
      const clampedVal = Math.max(GENIUS_MIN_GB, Math.min(maxGB, Math.round(Number(valGB) * 2) / 2));
      geniusSlider.min = String(GENIUS_MIN_GB);
      geniusSlider.max = String(maxGB);
      geniusSlider.step = String(GENIUS_STEP_GB);
      geniusSlider.value = String(clampedVal);
      const pct = maxGB > GENIUS_MIN_GB ? ((clampedVal - GENIUS_MIN_GB) / (maxGB - GENIUS_MIN_GB)) * 100 : 100;
      geniusSlider.style.setProperty('--p', `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`);
      if (geniusMaxLabel) {
        geniusMaxLabel.textContent = `${maxGB.toFixed(1).replace(/\.0$/, '')} GB max`;
      }
      if (geniusValLabel) {
        const saved = geniusSavedGB();
        const cappedNote = saved > maxGB
          ? ` (capped from ${saved.toFixed(1).replace(/\.0$/, '')} GB to fit browser quota)`
          : maxInfo?.hasQuota
            ? ` (of ${fmtBytes(maxInfo.quotaBytes)} browser quota)`
            : '';
        geniusValLabel.innerHTML = `Budget on this device: <b>${clampedVal.toFixed(1)} GB</b>${esc(cappedNote)}`;
      }
      if (geniusPresetsBox) {
        const presets = GENIUS_GB_OPTIONS.filter((n) => n < maxGB);
        if (!presets.includes(maxGB)) presets.push(maxGB);
        geniusPresetsBox.innerHTML = presets.map((n) => {
          const label = n === maxGB && !GENIUS_GB_OPTIONS.includes(n) ? `Max (${n.toFixed(1).replace(/\.0$/, '')} GB)` : `${n} GB`;
          return `<button type="button" class="genius-preset-btn" data-genius-preset="${n}" aria-pressed="${Math.abs(clampedVal - n) < 0.01}">${esc(label)}</button>`;
        }).join('');
      }
    };
    if (geniusSlider) {
      syncGeniusSliderUI();
      refreshGeniusStorageEstimate().then((info) => {
        if (!box.isConnected) return;
        syncGeniusSliderUI(geniusGB(), info);
        updatePinStatus();
      });
      geniusSlider.addEventListener('input', () => {
        const v = Number(geniusSlider.value) || GENIUS_MIN_GB;
        syncGeniusSliderUI(v);
        updatePinStatus(v);
      });
      geniusSlider.addEventListener('change', () => {
        const applied = setGeniusGB(Number(geniusSlider.value));
        syncGeniusSliderUI(applied);
        updatePinStatus(applied);
        toast(`Genius downloads budget set to ${applied.toFixed(1).replace(/\.0$/, '')} GB on this device`);
      });
    }
    if (geniusPresetsBox) {
      geniusPresetsBox.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-genius-preset]');
        if (!b) return;
        const applied = setGeniusGB(Number(b.dataset.geniusPreset));
        syncGeniusSliderUI(applied);
        updatePinStatus(applied);
        toast(`Genius downloads budget set to ${applied.toFixed(1).replace(/\.0$/, '')} GB on this device`);
      });
    }

    workerSessionLine();
    cleanups.push(on('worker-session', workerSessionLine));
    if (!loc && !isOfflineMode()) {
      refreshWorkerSessionStatus().catch(() => {});
    }

    if (loc) {
      storageInfo().then((s) => {
        const pEl = box.querySelector('[data-local-persist-line]');
        if (!pEl) return;
        const usageText = s.usage ? ` Using ${fmtBytes(s.usage)} of browser storage.` : '';
        if (s.persisted) {
          pEl.innerHTML = `${icon('check')}<span>Persistent browser storage is active.${esc(usageText)} ${local.saveInFolderOn() ? 'Your history is also saved automatically to crate-local-state.json in your music folder.' : 'Turn on folder saving above or export a backup before leaving a borrowed computer.'}</span>`;
        } else {
          pEl.classList.add('warn');
          pEl.innerHTML = `${icon('lock')}<span>This browser has not granted persistent storage (or is in a guest/private window).${esc(usageText)} ${local.saveInFolderOn() ? 'Your history is being saved to crate-local-state.json in your music folder.' : 'Turn on folder saving above or export a backup before closing the window.'}</span>`;
        }
      });
    } else {
      storageInfo().then((s) => {
        const el = box.querySelector('[data-storage]');
        if (el && s.usage) el.textContent = `${plural(offline.ids.size, 'song')}. This site uses ${fmtBytes(s.usage)} of ${fmtBytes(s.quota)} available.`;
      });
    }
    box.addEventListener('click', async (e) => {
      const seg = e.target.closest('[data-seg] button');
      if (seg) {
        const kind = seg.parentElement.dataset.seg, v = seg.dataset.v;
        for (const b of seg.parentElement.children) b.setAttribute('aria-pressed', b === seg);
        if (kind === 'xf') setCrossfade(+v);
        if (kind === 'pickevery') { S.setPickEvery(v); toast(v === 'day' ? 'New picks every day' : 'New picks every Monday'); }
        if (kind === 'smartcount') { setGeniusGB(+v); toast(`Genius downloads budget set to ${+v} GB on this device`); }
        if (kind === 'theme') { ls.set('theme', v); if (v === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v; }
        return;
      }
      const btnEl = e.target.closest('[data-a]');
      const a = btnEl?.dataset.a;
      if (a === 'local-grant') { await reconnectLocalFolder(); return; }
      if (a === 'local-grant-one') { await reconnectLocalFolder(btnEl.dataset.k); return; }
      if (a === 'local-allow-save') { await allowFolderSavingNow(); return; }
      if (a === 'local-add') { await chooseAndScanLocalFolder({ add: true }); return; }
      if (a === 'local-replace') { await chooseAndScanLocalFolder({ replaceKey: btnEl.dataset.k }); return; }
      if (a === 'local-remove') {
        const fname = btnEl.dataset.name || 'this folder';
        const ok = await confirmBox(`Remove “${fname}”?`,
          'Its songs will be removed from the library view on this browser, while your play counts, stars, playlists and pins stay safe in case you add the folder back later.',
          'Remove folder', true);
        if (!ok) return;
        const prevRoots = local.getRoots();
        const removedRoot = prevRoots.find((r) => r.key === btnEl.dataset.k);
        await local.removeRoot(btnEl.dataset.k);
        if (local.getRoots().length) {
          if (removedRoot) {
            const dropIds = [...lib.tracks.keys()].filter((id) => local.trackBelongsToRoot(id, removedRoot, prevRoots));
            for (const id of dropIds) lib.tracks.delete(id);
            if (dropIds.length) await idb.delMany('tracks', dropIds);
          }
          await runLocalScan();
        } else {
          lib.tracks.clear(); lib.folders.clear(); lib.images.clear(); lib.lrc.clear(); lib.m3u.clear();
          await idb.clear('tracks');
          lib.root = null; lib.lastSync = 0;
          await idb.put('kv', { root: null, folders: [], images: [], lrc: [], m3u: [], lastSync: 0 }, 'meta');
          await loadDefaultLibrary();
          toast(`Removed “${fname}”`);
        }
        route(true);
        return;
      }
      if (a === 'folder') {
        if (loc) { await chooseAndScanLocalFolder({ add: false }); return; }
        const link = await prompt('Choose your music folder', '', 'Use this folder', 'Paste a Google Drive folder link');
        if (!link) return;
        try { const r = await chooseRoot(link); toast(`Using “${r.name}”. Scanning…`); await sync(); } catch (err) { toast(err.message); }
      }
      if (a === 'local-export') {
        await runLocalBackupExport();
        return;
      }
      if (a === 'local-import') {
        await promptImportLocalBackup();
        return;
      }
      if (a === 'local-export-leave') {
        await exportAndLeaveBorrowedPC();
        return;
      }
      if (a === 'switch-drive') {
        if (S.localUnexportedChanges() > 0) {
          const ok = await confirmBox('Switch to Google Drive mode?',
            `You have ${plural(S.localUnexportedChanges(), 'change')} in Local mode since your last backup export. Your local data stays saved in this browser, or you can export a backup first.`,
            'Switch to Drive mode');
          if (!ok) return;
        }
        switchMode('drive');
        return;
      }
      if (a === 'switch-local') {
        switchMode('local');
        return;
      }
      if (a === 'save-deck-names') {
        const inA = box.querySelector('[data-deck-name="a"]');
        const inB = box.querySelector('[data-deck-name="b"]');
        if (inA) inA.value = S.setDeckName('a', inA.value);
        if (inB) inB.value = S.setDeckName('b', inB.value);
        toast(`Saved deck names: ${S.deckName('a')} & ${S.deckName('b')}`);
        return;
      }
      if (a === 'accent-reset') {
        setAccent(null);
        const p = box.querySelector('[data-t="accent"]'); if (p) p.value = defaultAccent();
        toast('Accent color reset');
        return;
      }
      if (a === 'syncnow' || a === 'syncnow-full') {
        try {
          if (loc) { await runLocalScan({ full: a === 'syncnow-full' }); route(true); }
          else { toast(describeSync(await syncNow())); route(true); }
        }
        catch (err) { toast(err.name === 'AuthError' ? 'Reconnect to Google Drive, then try again.' : err.message); }
        return;
      }
      if (a === 'update') {
        const line = box.querySelector('[data-update-line]');
        line.textContent = 'Checking…';
        try {
          const r = await checkForUpdate();
          if (r.newer) { line.textContent = `Version ${r.latest} is available. Updating…`; await applyUpdate(); }
          else line.textContent = `You’re up to date (version ${currentVersion()}).`;
        } catch { line.textContent = 'Couldn’t reach your site. Check your connection and try again.'; }
        return;
      }
      if (a === 'worker-signout-device') {
        if (!(await confirmBox('Sign out this device?', 'Sign out this device from your 90-day Cloudflare Worker session? Google Drive sync and playback are not affected.', 'Sign out this device', true))) return;
        const btn = box.querySelector('[data-a="worker-signout-device"]');
        if (btn) btn.disabled = true;
        try {
          await revokeWorkerSessionThisDevice();
          toast('Signed out this device from the Worker.');
        } finally {
          if (btn) btn.disabled = false;
          workerSessionLine();
        }
        return;
      }
      if (a === 'worker-signout-all') {
        if (!(await confirmBox('Sign out all devices?', 'Invalidate every Cloudflare Worker session across all of your devices? Each device will need one Google sign-in to reconnect the Worker.', 'Sign out all devices', true))) return;
        const btn = box.querySelector('[data-a="worker-signout-all"]');
        if (btn) btn.disabled = true;
        try {
          await revokeAllWorkerSessions();
          toast('Signed out all devices from the Worker.');
        } finally {
          if (btn) btn.disabled = false;
          workerSessionLine();
        }
        return;
      }
      if (a === 'worker-state-sync-now') {
        const btn = box.querySelector('[data-a="worker-state-sync-now"]');
        if (btn) btn.disabled = true;
        toast('Syncing state with Cloudflare Worker…');
        try {
          const ok = await S.syncWorkerStateNow();
          const st = getWorkerStateSyncStatus();
          if (ok && st.state === 'ok') toast(`Worker state synced (rev ${st.rev})`);
          else if (st.state === 'd1-not-bound' || st.state === 'do-not-bound') toast('Bind CRATE_DB (D1) in Cloudflare first (see worker/README.md)');
          else if (st.state === 'not-deployed') toast('Deploy the latest worker.js in Cloudflare first');
          else toast(st.error ? `Worker state sync: ${st.error}` : 'Could not sync state with Worker');
        } catch (err) {
          toast(err.message || 'Worker state sync failed');
        } finally {
          workerStateSyncLine();
        }
        return;
      }
      if (a === 'export-listening') {
        const btn = box.querySelector('[data-a="export-listening"]');
        const el = box.querySelector('[data-export-line]');
        if (btn) btn.disabled = true;
        if (el) el.innerHTML = `${icon('refresh')}<span>${loc ? 'Gathering your listening history…' : 'Archiving and gathering your listening history…'}</span>`;
        try {
          const { payload, filename, count } = await S.exportListeningData(lib, primaryArtist);
          const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
          const link = document.createElement('a');
          link.href = URL.createObjectURL(blob);
          link.download = filename;
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(link.href), 30000);
          exportLine();
          toast(`Exported ${plural(count, 'play event')} to ${filename}`);
        } catch (err) {
          exportLine();
          toast(err.name === 'AuthError' ? 'Reconnect to Google Drive, then try again.' : (err.message || 'Could not export listening data.'));
        } finally {
          if (btn) btn.disabled = false;
        }
        return;
      }
      if (a === 'import-listening') {
        await promptImportListeningHistory({ onDone: () => { exportLine(); route(true); } });
        return;
      }
      if (a === 'check-unmatched') {
        await checkCurrentUnmatchedHistory({ onDone: () => { exportLine(); route(true); } });
        return;
      }
      if (a === 'retag') { await resetScan(); toast('Reading tags again in the background'); }
      if (a === 'rmdl' && await confirmBox('Remove all downloads?', `${plural(offline.ids.size, 'song')} will be removed from this device. They stay in your Drive.`, 'Remove downloads', true)) removeDownloads([...offline.ids]);
      if (a === 'signout') {
        const saved = await canSaveEverything();
        const ok = await confirmBox('Sign out of Crate?',
          'Crate will remove your library, downloads, album covers and listening history from this device. Your playlists, favorites and pins stay safe in your Drive and come back when you sign in again.'
          + (saved ? '' : ' Some recent changes haven’t reached your Drive yet, probably because you’re offline. If you sign out now, they’ll be lost.'),
          'Sign out and clear', true);
        if (ok) { toast('Signing out…'); await signOutAndClear(); }
      }
      if (a === 'wipe') {
        if (loc) {
          const ok = await confirmBox('Clear local mode data?',
            'Crate will remove the local-mode library, album covers, playlists and listening history stored in this browser. Your music files on disk and any Google Drive data are untouched.',
            'Clear local data', true);
          if (ok) await resetDevice();
        } else if (await confirmBox('Reset this device?', 'Crate will forget the library on this browser and read your music folder again next time you sign in.', 'Reset', true)) {
          await resetDevice();
        }
      }
    });
    box.addEventListener('input', (e) => { if (e.target.dataset.t === 'accent') applyAccent(e.target.value); });
    box.addEventListener('change', async (e) => {
      const t = e.target.dataset.t;
      if (t === 'accent') { setAccent(e.target.value); return; }
      if (t === 'defaultlibrary') {
        const on = setIncludeDefaultLibrary(e.target.checked);
        await loadDefaultLibrary();
        toast(on ? 'Stone Phalanges default library included' : 'Stone Phalanges default library hidden');
        route(true);
        return;
      }
      if (t === 'saveinfolder') {
        const on = e.target.checked;
        try {
          await local.setSaveInFolder(on);
          if (on) {
            await S.syncLocalFolderStateNow();
            local.writeFolderIndex(exportLibrary()).catch(() => {});
            toast('Saving your listening history and library index in your music folder');
          } else {
            toast('Folder saving turned off. Changes stay in this browser until you export.');
          }
          route(true);
        } catch (err) {
          e.target.checked = false;
          toast(err.message || 'Could not enable folder saving.');
        }
        return;
      }
      if (t === 'offlinemode') {
        if (e.target.checked) {
          setManualOffline(true);
          toast('Offline mode on. Showing downloaded music only.');
        } else {
          setManualOffline(false);
          if (navigator.onLine) {
            setNetworkOnline(true);
            toast('Offline mode off');
          } else {
            e.target.checked = true;
            toast('Manual offline mode off — still offline until a connection is available');
          }
        }
        offlineStatusLine();
        return;
      }
      if (t === 'preload') setPreload(e.target.checked);
      if (t === 'wifionly') { setWifiOnly(e.target.checked); toast(e.target.checked ? 'Automatic downloads wait for Wi-Fi' : 'Automatic downloads use any connection'); }
      if (t === 'autoplay') setAutoplay(e.target.checked);
      if (t === 'keepawake') { setKeepAwake(e.target.checked); toast(e.target.checked ? 'Keep controls awake: on' : 'Keep controls awake: off'); }
      if (t === 'workerstatesync') {
        const onVal = setWorkerStateSyncOn(e.target.checked);
        workerStateSyncLine();
        if (onVal) {
          S.syncWorkerStateNow().catch(() => {});
          toast('Worker state sync on for this device');
        } else {
          toast('Worker state sync paused on this device (using Google Drive only)');
        }
        return;
      }
      if (t === 'smart') {
        const turningOn = e.target.checked;
        if (!turningOn) {
          const cached = geniusCachedSummary();
          if (cached.tracks > 0) {
            const ok = await confirmBox(
              'Turn off Genius downloads?',
              `${plural(cached.tracks, 'cached song')} (${fmtBytes(cached.bytes)}) downloaded only by Genius downloads will be removed from this device. Pinned and manually downloaded music will stay.`,
              'Turn off',
              true
            );
            if (!ok) {
              e.target.checked = true;
              return;
            }
          }
        }
        setGeniusOn(turningOn);
        toast(turningOn ? 'Genius downloads on for this device' : 'Genius downloads off. Their albums will be removed from this device.');
      }
      if (t === 'effects') { setEffects(e.target.checked); toast('Reload Crate to apply', { action: 'Reload', onAction: () => location.reload() }); }
    });
  },
  cleanup() { cleanupPage(); },
  'duplicate-playlists'() { duplicatePlaylistsPage(); },
  'new-releases'() { newReleasesPage(); },
  'new-release'(rgid) { newReleaseDetailPage(rgid); },
  trash() { trashPage(); },
};

// ── Local mode actions (folder picking, permission re-grant, backup export & merge import) ──
async function runLocalScan({ full = false } = {}) {
  const res = await syncNow({ full });
  if (!res) return null;
  if (res.blocked) {
    const folderLabel = res.rootName || 'this folder';
    const countsLine = (res.cachedCount && res.removedCount != null)
      ? `Removing ${res.removedCount.toLocaleString()} of ${res.cachedCount.toLocaleString()} songs from “${folderLabel}”. `
      : '';
    const ok = await confirmBox(
      'Folder looks empty or unreachable',
      `${countsLine}The folder looks empty or unreachable. Check the drive, or run Full rescan.`,
      'Remove missing songs',
      true
    );
    if (!ok) return null;
    const confirmed = await syncNow({ full, confirmRemoval: true });
    if (confirmed) toast(describeSync(confirmed), { ms: 6000 });
    return confirmed;
  }
  toast(describeSync(res), { ms: 6000 });
  return res;
}

export async function chooseAndScanLocalFolder(opts = {}) {
  try {
    const prevRoots = local.getRoots();
    const replacedRoot = opts.replaceKey ? prevRoots.find((x) => x.key === opts.replaceKey) : null;
    const r = await chooseRoot(null, opts);
    if (!r) return false;
    if (replacedRoot) {
      const dropIds = [...lib.tracks.keys()].filter((id) => local.trackBelongsToRoot(id, replacedRoot, prevRoots));
      for (const id of dropIds) lib.tracks.delete(id);
      if (dropIds.length) await idb.delMany('tracks', dropIds);
    }
    toast(`Scanning “${r.addedRoot?.name || r.name}”…`);
    await runLocalScan();
    route(true);
    return true;
  } catch (err) {
    toast(err.message || 'Could not read folder.', { ms: 7000 });
    return false;
  }
}

export async function reconnectLocalFolder(key = null) {
  try {
    await local.requestFolderPermission(key);
    const remaining = local.ungrantedRoots();
    if (remaining.length > 0) {
      toast(`Allowed! Click again to allow access to “${remaining[0].name}” (${remaining.length} remaining).`, { ms: 6000 });
      route(true);
      return false;
    }
    if (!local.allRootsGranted()) {
      toast('Permission was not granted. Click Allow access or choose your music folder.');
      return false;
    }
    if (!hasCachedTracksForGrantedFolders()) {
      await runLocalScan();
    }
    if (local.saveInFolderOn() && local.canWriteToSaveFolder()) {
      await S.syncLocalFolderStateNow().catch(() => {});
    }
    route(true);
    return true;
  } catch (err) {
    toast(err.message || 'Could not access folder.', { ms: 7000 });
    return false;
  }
}

export async function allowFolderSavingNow() {
  try {
    const ok = await local.requestSaveFolderWritePermission();
    if (!ok) {
      toast('Write permission was not granted.');
      route(true);
      return false;
    }
    await S.syncLocalFolderStateNow();
    local.writeFolderIndex(exportLibrary()).catch(() => {});
    toast(`Saving listening history in “${local.getSaveRoot()?.name || 'Music'}”`);
    route(true);
    return true;
  } catch (err) {
    toast(err.message || 'Could not enable folder saving.');
    return false;
  }
}

export async function runLocalBackupExport() {
  try {
    if (local.saveInFolderOn()) {
      await S.syncLocalFolderStateNow().catch(() => {});
    }
    const libData = exportLibrary();
    const stateData = S.exportStateSnapshot(lib);
    const { filename, exportedAt } = local.exportLocalBackup({ libData, stateData });
    await S.markLocalExported(exportedAt);
    toast(`Exported backup to ${filename}`);
    return true;
  } catch (err) {
    toast(err.message || 'Could not export backup.');
    return false;
  }
}

export async function exportAndLeaveBorrowedPC() {
  const ok = await confirmBox('Export backup & clear this browser?',
    'Crate will download your crate-local-YYYY-MM-DD.json backup file first, then clear your library and listening history from this browser.',
    'Export & clear', true);
  if (!ok) return;
  const exported = await runLocalBackupExport();
  if (!exported) return;
  setTimeout(() => { resetLocalAndLeave(); }, 600);
}

export function promptImportLocalBackup({ onDone } = {}) {
  return new Promise((res) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) { res(false); return; }
      let rawJson = null;
      let detected = null;
      let text = '';
      try {
        text = await file.text();
        rawJson = JSON.parse(text);
        detected = detectFormat(rawJson);
      } catch {}
      if (detected === 'crate-listening') {
        const ok = await runListeningHistoryImportFlow(rawJson, file.name, { onDone });
        res(ok);
        return;
      }
      let parsed;
      try {
        parsed = local.parseLocalBackup(text);
      } catch (err) {
        toast(err.message || 'Invalid backup file.', { ms: 8000 });
        res(false);
        return;
      }
      const { data, summary } = parsed;
      const when = summary.exportedAt ? new Date(summary.exportedAt).toLocaleString() : 'unknown date';
      const details = [
        summary.trackCount ? plural(summary.trackCount, 'indexed song') : null,
        summary.songsPlayed ? `${plural(summary.songsPlayed, 'played song')} (${plural(summary.totalPlays, 'total play')})` : null,
        summary.eventCount ? plural(summary.eventCount, 'play event') : null,
        summary.playlistCount ? plural(summary.playlistCount, 'playlist') : null,
        summary.favCount ? plural(summary.favCount, 'favorite') : null,
        summary.pinCount ? plural(summary.pinCount, 'pin') : null,
        summary.trashCount ? plural(summary.trashCount, 'trashed album') : null,
      ].filter(Boolean).join(', ') || 'settings and empty library';
      const ok = await confirmBox(`Import backup from ${file.name}?`,
        `Exported ${when} (${summary.folderName}): ${details}. Crate will merge this into your local library (keeping the larger play counts, combining play events and playlists, and never overwriting newer plays).`,
        'Merge backup');
      if (!ok) { res(false); return; }
      try {
        const hadPrior = S.localUnexportedChanges() > 0;
        if (data.prefs) local.applyImportedPrefs(data.prefs);
        if (data.state) await S.mergeImportedState(data.state, { hadPriorUnexported: hadPrior });
        if (data.library) await importLibrary(data.library, { allowRootMismatch: true });
        await remapSubfolderHistory({ persistTracks: true });
        await rematchUnmatchedHistory();
        if (data.state?.settings?.accent?.v) applyAccent(data.state.settings.accent.v);
        navigator.storage?.persist?.().catch(() => {});
        if (local.saveInFolderOn()) S.syncLocalFolderStateNow().catch(() => {});
        const needFolder = !local.getRootHandle() || local.localPermState() !== 'granted';
        if (needFolder) {
          toast(`Backup merged (${details}). Choose your music folder to play songs.`, {
            action: 'Choose folder',
            onAction: () => chooseAndScanLocalFolder(),
            ms: 10000,
          });
        } else {
          let notFound = 0;
          const historyIds = new Set([
            ...Object.keys(S.state.stats || {}).filter((id) => (S.state.stats[id]?.c || 0) > 0),
            ...Object.keys(S.state.favorites || {}).filter((id) => (S.state.favorites[id] || 0) > 0),
          ]);
          for (const id of historyIds) if (!lib.tracks.has(id)) notFound++;
          toast(notFound
            ? `Backup merged. ${plural(notFound, 'song')} from your history weren’t found in the current folders.`
            : `Backup merged (${details}).`);
        }
        route(true);
        onDone?.();
        res(true);
      } catch (err) {
        toast(err.message || 'Import failed.', { ms: 8000 });
        res(false);
      }
    };
    inp.click();
  });
}


function triggerBlobDownload(content, filename, mime = 'application/json;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function checkLibraryReadyForHistoryImport() {
  if (isLocalMode()) {
    const roots = local.getRoots();
    if (!roots.length || local.localPermState() !== 'granted') {
      toast('Choose and grant access to your music folder first so Crate can match imported songs to your library.', { ms: 7500 });
      return false;
    }
    if (!lib.tracks.size) {
      toast('Scan your music folder first so Crate has a library to match your listening history against.', { ms: 7500 });
      return false;
    }
    return true;
  }
  if (!lib.tracks.size) {
    toast('Wait for your Google Drive music library to finish loading before importing listening history.', { ms: 7500 });
    return false;
  }
  return true;
}

function renderReportGroupsSectionHTML(report) {
  if (!report || !report.groups?.length) {
    return `<div class="hist-fix-section"><p class="hist-fix-headline">${esc(report?.headline || 'Nothing unmatched.')}</p></div>`;
  }
  const top3HTML = report.topSummaries?.length
    ? `<div class="hist-top3-box">
        <b>Top items to check (${report.groups.length.toLocaleString()} ${report.groups.length === 1 ? 'group' : 'groups'} total)</b>
        <ol class="hist-top3-list">
          ${report.topSummaries.map((line) => `<li>${esc(line)}</li>`).join('')}
        </ol>
      </div>`
    : '';

  const groupsHTML = report.groups.map((g) => {
    const prioClass = g.priority === 'HIGH' ? 'p-high' : g.priority === 'MEDIUM' ? 'p-medium' : 'p-low';
    const foldersLine = g.folders?.length
      ? `<p class="hist-group-folders"><b>Folder${g.folders.length > 1 ? 's' : ''}:</b> ${esc(g.folders.join(' · '))}</p>`
      : '';
    return `<div class="hist-group-card">
      <div class="hist-group-head">
        <div class="hist-group-title"><span class="hist-prio ${prioClass}">${esc(g.priority)}</span><span>${esc(g.label)}</span></div>
        <span class="hist-group-counts">${plural(g.songCount, 'song')} · ${plural(g.plays, 'play')}</span>
      </div>
      <p class="hist-group-reason">${esc(g.plainReason)}</p>
      <p class="hist-group-fix"><b>How to fix:</b> ${esc(g.suggestedFix)}</p>
      ${foldersLine}
    </div>`;
  }).join('');

  return `<div class="hist-fix-section">
    <p class="hist-fix-headline">${esc(report.headline)}</p>
    ${top3HTML}
    <div class="hist-group-scroll" role="region" aria-label="Grouped unmatched and ambiguous songs">
      ${groupsHTML}
    </div>
    <div class="btn-row">
      <button type="button" class="btn ghost" data-dl-report="txt">${icon('download')}Download fix list (.txt)</button>
      <button type="button" class="btn ghost" data-dl-report="csv">${icon('download')}Download detailed CSV</button>
      <button type="button" class="btn ghost" data-dl-report="json">${icon('download')}Download JSON</button>
    </div>
  </div>`;
}

function bindReportDownloadButtons(container, report, stem) {
  container.querySelectorAll('[data-dl-report]').forEach((btn) => {
    btn.onclick = () => {
      const kind = btn.dataset.dlReport;
      if (kind === 'txt') {
        triggerBlobDownload(report.toText(), `${stem}-fix-list.txt`, 'text/plain;charset=utf-8');
        toast(`Downloaded fix list (${plural(report.groups.length, 'group')})`);
      } else if (kind === 'csv') {
        triggerBlobDownload(report.toCSV(), `${stem}-unmatched-report.csv`, 'text/csv;charset=utf-8');
        toast(`Downloaded detailed CSV (${plural(report.rows.length, 'song')})`);
      } else {
        triggerBlobDownload(report.toJSON(), `${stem}-unmatched-report.json`, 'application/json;charset=utf-8');
        toast(`Downloaded JSON report (${plural(report.rows.length, 'song')})`);
      }
    };
  });
}

export async function runListeningHistoryImportFlow(rawJson, fileName = 'listening-history.json', { onDone } = {}) {
  if (!checkLibraryReadyForHistoryImport()) return false;
  let dry;
  try {
    dry = dryRunImport(rawJson, lib, {
      canonicalArtistFn: canonicalArtist,
      partitionArchives: !isLocalMode(),
    });
  } catch (err) {
    toast(err.message || 'Could not read listening history file.', { ms: 8000 });
    return false;
  }

  const loc = isLocalMode();
  const c = dry.counts;
  const exportDateStr = dry.exportedAt
    ? new Date(dry.exportedAt).toLocaleString()
    : 'Not recorded';
  const fmtDateShort = (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const dateRangeStr = (dry.dateRange.fromMs && dry.dateRange.toMs)
    ? `${fmtDateShort(dry.dateRange.fromMs)} – ${fmtDateShort(dry.dateRange.toMs)}`
    : 'No dated play events';

  const matchedSummary = `${c.matchedTracks.toLocaleString()} of ${c.totalSourceTracks.toLocaleString()} songs matched (${plural(c.matchedPlays, 'play')})`;
  const ambUnmSummary = `${c.ambiguousTracks.toLocaleString()} ambiguous (${plural(c.ambiguousPlays, 'play')}), ${c.unmatchedTracks.toLocaleString()} unmatched (${plural(c.unmatchedPlays, 'play')})`;
  const ageSplitSummary = `${plural(c.recentEvents, 'recent event')} (within 430 days) · ${plural(c.archivedEvents, 'older event')} (>430 days)`;
  const libraryItemsSummary = [
    plural(c.playlists || 0, 'playlist'),
    ...(c.unmatchedPlaylists ? [`${plural(c.unmatchedPlaylists, 'playlist')} couldn’t be matched to a playlist file`] : []),
    plural(c.favorites || 0, 'favorite'),
    plural(c.pins || 0, 'pin'),
  ].join(' · ');
  const artistItemsSummary = [
    plural(c.artistMerges || 0, 'artist merge'),
    plural(c.artistExtraLinks || 0, 'album link'),
    plural(c.artistDismissed || 0, 'dismissed suggestion'),
    plural(c.dismissedReleases || 0, 'dismissed release'),
  ].join(' · ');
  const albumStateSummary = [
    plural(c.firsts || 0, 'first play'),
    plural(c.thawed || 0, 'thawed album'),
    plural(c.rescued || 0, 'rescued album'),
    plural(c.trashedAlbums || 0, 'trashed album'),
  ].join(' · ');
  const stem = String(fileName || 'history').replace(/\.json$/i, '');

  return new Promise((res) => {
    let finished = false;
    const modalEl = $('#modal');
    modalEl?.classList.add('hist-import-modal');
    const html = `<h2>Import listening history &amp; library state?</h2>
      <div class="hist-import-box">
        <div class="hist-import-row"><span class="k">File</span><span class="v">${esc(fileName)} (${esc(dry.format)})</span></div>
        <div class="hist-import-row"><span class="k">Export date</span><span class="v">${esc(exportDateStr)}</span></div>
        <div class="hist-import-row"><span class="k">Date range</span><span class="v">${esc(dateRangeStr)}</span></div>
        <div class="hist-import-row"><span class="k">Matched songs</span><span class="v">${esc(matchedSummary)}</span></div>
        <div class="hist-import-row"><span class="k">Ambiguous / unmatched</span><span class="v">${esc(ambUnmSummary)}</span></div>
        <div class="hist-import-row"><span class="k">Play events (${c.totalEvents.toLocaleString()})</span><span class="v">${esc(ageSplitSummary)}</span></div>
        <div class="hist-import-row"><span class="k">Playlists, favorites &amp; pins</span><span class="v">${esc(libraryItemsSummary)}</span></div>
        <div class="hist-import-row"><span class="k">Artist links &amp; releases</span><span class="v">${esc(artistItemsSummary)}</span></div>
        <div class="hist-import-row"><span class="k">Album milestones &amp; Trash</span><span class="v">${esc(albumStateSummary)}</span></div>
      </div>
      <p class="hist-import-note">${loc
        ? `Merges into this browser’s Local mode library (keeping larger play counts and unioning play events by ID). Unmatched songs keep their play events and metadata in history for future exports and automatic re-matching after folder scans, without affecting badges, heat or progress.`
        : `This import goes through normal sync and will propagate to all your devices (uploading recent events in 300-play batches).${c.archivedEvents > 0 ? ` The ${plural(c.archivedEvents, 'event')} older than 430 days go directly to your Drive archive (${esc(c.archiveQuarters.map((q) => `crate-archive-${q}.json`).join(', '))}).` : ' Older events (>430 days) go to your Drive archive.'} Unmatched songs stay in your history for exports and re-matching without affecting badges, heat or progress.`}</p>
      <div class="hist-import-tools">
        <div class="btn-row">
          <button type="button" class="btn ghost" data-backup-first>${icon('download')}Download a backup of my current history first</button>
        </div>
        ${renderReportGroupsSectionHTML(dry.report)}
      </div>
      <div class="row-btns">
        <button type="button" class="btn ghost" data-x>Cancel</button>
        <button type="button" class="btn primary" data-ok>Import</button>
      </div>`;

    openModal(html, (m, close) => {
      const cleanupClose = (val) => {
        if (finished) return;
        finished = true;
        modalEl?.classList.remove('hist-import-modal');
        close();
        res(val);
      };
      $('#scrim').onclick = () => cleanupClose(false);
      m.querySelector('[data-x]').onclick = () => cleanupClose(false);

      bindReportDownloadButtons(m, dry.report, stem);

      const backupBtn = m.querySelector('[data-backup-first]');
      if (backupBtn) {
        backupBtn.onclick = async () => {
          backupBtn.disabled = true;
          const origHTML = backupBtn.innerHTML;
          backupBtn.textContent = 'Preparing current history backup…';
          try {
            const { payload, filename, count } = await S.exportListeningData(lib, primaryArtist);
            triggerBlobDownload(JSON.stringify(payload, null, 2), filename);
            backupBtn.textContent = `Downloaded ${filename} (${plural(count, 'play')}) ✓`;
          } catch (err) {
            backupBtn.disabled = false;
            backupBtn.innerHTML = origHTML;
            toast(err.name === 'AuthError' ? 'Reconnect to Google Drive to export your current history first.' : (err.message || 'Could not export current history.'));
          }
        };
      }

      const okBtn = m.querySelector('[data-ok]');
      okBtn.onclick = async () => {
        okBtn.disabled = true;
        const cancelBtn = m.querySelector('[data-x]');
        if (cancelBtn) cancelBtn.disabled = true;
        okBtn.textContent = loc ? 'Importing…' : (c.archivedEvents > 0 ? 'Archiving & importing…' : 'Importing & syncing…');
        try {
          const { archivedWritten } = await S.commitImportedHistory({
            stateFragment: dry.applied.stateFragment,
            archivedByQuarter: dry.applied.archivedByQuarter,
          });
          if (loc) {
            await hydrateTagsFromImport(dry.normalized, dry.map).catch(() => 0);
          }
          cleanupClose(true);
          const parts = [
            `${c.matchedTracks.toLocaleString()} of ${c.totalSourceTracks.toLocaleString()} songs matched (${plural(c.matchedPlays, 'play')})`,
          ];
          if (c.playlists) parts.push(plural(c.playlists, 'playlist'));
          if (c.favorites) parts.push(plural(c.favorites, 'favorite'));
          if (c.pins) parts.push(plural(c.pins, 'pin'));
          if ((c.artistMerges || 0) + (c.artistExtraLinks || 0) > 0) {
            parts.push(plural((c.artistMerges || 0) + (c.artistExtraLinks || 0), 'artist link'));
          }
          if (c.trashedAlbums) parts.push(plural(c.trashedAlbums, 'trashed album'));
          if (c.ambiguousTracks) parts.push(`${c.ambiguousTracks.toLocaleString()} ambiguous`);
          if (c.unmatchedTracks) parts.push(`${c.unmatchedTracks.toLocaleString()} unmatched kept in history`);
          if (archivedWritten > 0) parts.push(`${plural(archivedWritten, 'older event')} archived to Drive`);
          toast(`Imported: ${parts.join(' · ')}`, { ms: 7500 });
          route(true);
          onDone?.();
        } catch (err) {
          okBtn.disabled = false;
          if (cancelBtn) cancelBtn.disabled = false;
          okBtn.textContent = 'Import';
          toast(err.message || 'Import failed.', { ms: 8000 });
        }
      };
    });
  });
}

export function promptImportListeningHistory({ onDone } = {}) {
  if (!checkLibraryReadyForHistoryImport()) return Promise.resolve(false);
  return new Promise((res) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) { res(false); return; }
      let rawJson;
      try {
        const text = await file.text();
        rawJson = JSON.parse(text);
        detectFormat(rawJson);
      } catch (err) {
        toast(err.message || 'Invalid JSON file. Choose a crate-listening, crate-local, or crate-local-state file.', { ms: 8000 });
        res(false);
        return;
      }
      const ok = await runListeningHistoryImportFlow(rawJson, file.name, { onDone });
      res(ok);
    };
    inp.click();
  });
}

export async function checkCurrentUnmatchedHistory({ onDone } = {}) {
  if (!checkLibraryReadyForHistoryImport()) return false;
  if (isLocalMode()) {
    await remapSubfolderHistory({ persistTracks: true }).catch(() => {});
  }
  const rematchedCount = (await rematchUnmatchedHistory()) || 0;
  const report = buildCurrentStateUnmatchedReport(S.state, lib, { canonicalArtistFn: canonicalArtist });

  if (!report.groups.length) {
    toast(
      rematchedCount > 0
        ? `Re-matched ${plural(rematchedCount, 'song')} to your library — nothing unmatched!`
        : 'Nothing unmatched — every song in your listening history matches your library.',
      { ms: 6000 }
    );
    onDone?.();
    return true;
  }

  const today = new Date().toISOString().slice(0, 10);
  const stem = `crate-unmatched-${today}`;

  return new Promise((res) => {
    let finished = false;
    const modalEl = $('#modal');
    modalEl?.classList.add('hist-import-modal');
    const rematchBanner = rematchedCount > 0
      ? `<p class="pin-status" style="margin:0 0 10px">${icon('check')}<span>Just re-matched <b>${plural(rematchedCount, 'song')}</b> to your library. Here is what remains unmatched:</span></p>`
      : '';

    const html = `<h2>Unmatched listening history</h2>
      ${rematchBanner}
      <div class="hist-import-box">
        <div class="hist-import-row"><span class="k">Problem groups</span><span class="v">${plural(report.summary.totalGroups, 'group')} (${plural(report.summary.fixableGroups, 'fixable group')})</span></div>
        <div class="hist-import-row"><span class="k">Unmatched / ambiguous songs</span><span class="v">${plural(report.summary.totalSongs, 'song')} (${plural(report.summary.totalUnmatchedPlays, 'play')})</span></div>
        <div class="hist-import-row"><span class="k">Recoverable by fixing library/tags</span><span class="v">${plural(report.summary.recoverablePlays, 'play')}</span></div>
      </div>
      ${renderReportGroupsSectionHTML(report)}
      <div class="row-btns">
        <button type="button" class="btn primary" data-ok>Done</button>
      </div>`;

    openModal(html, (m, close) => {
      const cleanupClose = () => {
        if (finished) return;
        finished = true;
        modalEl?.classList.remove('hist-import-modal');
        close();
        onDone?.();
        res(true);
      };
      $('#scrim').onclick = cleanupClose;
      m.querySelector('[data-ok]').onclick = cleanupClose;
      bindReportDownloadButtons(m, report, stem);
    });
  });
}

if (typeof window !== 'undefined') {
  window.crateHistoryImport = {
    detectFormat,
    normalizeSource,
    buildTargetIndex: (customLib = lib) => buildTargetIndex(customLib, { canonicalArtistFn: canonicalArtist }),
    matchTracks: (sourceTracks, targetIdx = buildTargetIndex(lib, { canonicalArtistFn: canonicalArtist })) =>
      matchTracks(sourceTracks, targetIdx, { canonicalArtistFn: canonicalArtist }),
    applyImport,
    classifyUnmatched,
    buildUnmatchedReport,
    checkCurrentState: (customState = S.state, customLib = lib) =>
      buildCurrentStateUnmatchedReport(customState, customLib, { canonicalArtistFn: canonicalArtist }),
    dryRun: (sourceJson, customLib = lib) =>
      dryRunImport(sourceJson, customLib, { canonicalArtistFn: canonicalArtist, partitionArchives: !isLocalMode() }),
  };
}

// ── Smart lists as albums ──
// An album is included if any of its songs qualifies.
const DAY = 864e5;
function ago(ts) {
  const d = Math.floor((Date.now() - ts) / DAY);
  if (Date.now() - ts < 3600e3) return 'just now';
  if (d < 1) return 'today';
  if (d < 2) return 'yesterday';
  if (d < 30) return `${d} days ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d > 300 ? 'numeric' : undefined });
}
// Why an album is on this device, for the Downloaded page's sections: the first reason that applies
// to any of its downloaded songs, in this order (m: you downloaded it, p: a pin, s: genius downloads,
// q: up next in Now playing). Songs from before reasons were recorded count as yours.
const WHY = [['m', 'Downloaded by you'], ['p', 'Pinned'], ['s', 'Genius downloads'], ['q', 'Up next']];
function whyDownloaded(a) {
  const metas = a.tracks.filter((t) => offline.ids.has(t.id)).map((t) => offline.meta[t.id] || { m: true });
  for (const [k] of WHY) if (metas.some((m) => m[k])) return k;
  return 'm';
}
function smartAlbums(id) {
  const byAlbum = (fn) => {
    const m = new Map();
    for (const [tid, st] of Object.entries(S.state.stats)) {
      if (!idAvail(tid)) continue;
      const t = lib.tracks.get(tid);
      if (t && !t.trashed) m.set(t.akey, fn(m.get(t.akey), st));
    }
    return m;
  };
  if (id === 'recent') {
    const m = byAlbum((cur, st) => Math.max(cur || 0, st.l));
    return [...m].sort((a, b) => b[1] - a[1]).slice(0, 300)
      .map(([k, l]) => ({ a: lib.albums.get(k), sub: ago(l) })).filter((x) => x.a && albumAvail(x.a));
  }
  if (id === 'top') {
    // Plays in the last 12 months, added up for each album.
    const m = new Map();
    for (const tid of Object.keys(S.state.plays || {})) {
      if (!idAvail(tid)) continue;
      const t = lib.tracks.get(tid), n = S.playCountYear(tid);
      if (!t || t.trashed || !n) continue;
      const cur = m.get(t.akey) || { c: 0, l: 0 };
      m.set(t.akey, { c: cur.c + n, l: Math.max(cur.l, S.state.stats[tid]?.l || 0) });
    }
    return [...m].sort((a, b) => b[1].c - a[1].c || b[1].l - a[1].l).slice(0, 300)
      .map(([k, v]) => ({ a: lib.albums.get(k), sub: plural(v.c, 'play') })).filter((x) => x.a && albumAvail(x.a));
  }
  if (id === 'added') {
    const all = visibleAlbums().filter((a) => !isDefaultAlbum(a));
    const sameBase = isLocalMode() && all.length > 1 && all.every((a) => a.added === all[0].added);
    return [...all].sort((a, b) => b.added - a.added || collator.compare(a.sortArtist, b.sortArtist) || collator.compare(a.sortTitle, b.sortTitle)).slice(0, 300)
      .map((a) => ({ a, sub: sameBase ? 'initial folder scan' : `added ${new Date(a.added).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: Date.now() - a.added > 300 * DAY ? 'numeric' : undefined })}` }));
  }
  if (id === 'never') {
    return visibleAlbums().filter((a) => !isDefaultAlbum(a) && a.tracks.every((t) => !S.playCount(t.id))).map((a) => ({ a, sub: '' }));
  }
  if (id === 'offline') {
    // Every album with at least one song on this device, by artist; how much of it is here.
    return lib.albumList.map((a) => [a, a.tracks.filter((t) => offline.ids.has(t.id)).length]).filter(([, n]) => n)
      .sort((x, y) => collator.compare(x[0].artist || '', y[0].artist || '') || collator.compare(x[0].title || '', y[0].title || ''))
      .map(([a, n]) => ({ a, sub: n === a.tracks.length ? `all ${plural(n, 'song')}` : `${n} of ${plural(a.tracks.length, 'song')}`, only: true, why: whyDownloaded(a) }));
  }
  return [];
}
function viewSwitch(id, mode) {
  const el = h(`<div class="seg" role="group" aria-label="Show as">
    <button data-v="albums" aria-pressed="${mode === 'albums'}">${icon('album')}Albums</button>
    <button data-v="songs" aria-pressed="${mode === 'songs'}">${icon('song')}Songs</button></div>`);
  el.onclick = (e) => {
    const b = e.target.closest('[data-v]');
    if (!b || b.dataset.v === mode) return;
    ls.set('smartView:' + id, b.dataset.v);
    route(true); view.scrollTop = 0;
  };
  return el;
}
function smartAlbumView(id, smart) {
  const list = smartAlbums(id);
  // On Downloaded (or in Offline mode), play buttons use only the songs that are actually on this device.
  const ids = () => list.flatMap((x) => x.a.tracks.filter((t) => (!x.only && !isOfflineMode()) || offline.ids.has(t.id)).map((t) => t.id));
  const head = add(`<div><h1 class="page-title">${esc(smart.name)}</h1>
    <p class="page-sub">${plural(list.length, 'album')}${smart.note ? '. ' + smart.note : ''}</p><div class="toolbar"></div></div>`);
  const tb = head.querySelector('.toolbar');
  tb.append(playButtons(ids, { more: (b, all) => trackMenu(b, all, { title: smart.name }), source: 'p:' + id }));
  tb.append(h('<span class="spacer"></span>'));
  tb.append(viewSwitch(id, 'albums'));
  if (!list.length) {
    add(`<p class="page-sub">${id === 'never' ? 'You’ve played something from every album. Impressive.' : id === 'offline' || isOfflineMode() ? 'Nothing is downloaded on this device yet.' : 'Albums show up here as you listen.'}</p>`);
    return;
  }
  if (id === 'offline') {
    // Sections by why the album is here; each album once, in the first section that applies.
    for (const [k, title] of WHY) {
      const part = list.filter((x) => x.why === k);
      if (!part.length) continue;
      add(`<h2 class="section-title">${esc(title)}<span class="note">${plural(part.length, 'album')}</span></h2>`);
      const grid = add('<div class="grid-static"></div>');
      for (const x of part) grid.append(albumCard(x.a, `${x.a.artist}, ${x.sub}`));
      hydrateArt(grid);
    }
    return;
  }
  const g = new VGrid(view, view, {
    count: list.length,
    render: (i) => { const x = list[i]; return albumCard(x.a, x.sub ? `${x.a.artist}, ${x.sub}` : x.a.artist); },
  });
  cleanups.push(() => g.destroy());
  const lab = id === 'never' || id === 'offline' ? (i) => letterOf(list[i].a.artist) : id === 'added' ? (i) => monthYear(list[i].a.added) : (i) => cap(list[i].sub);
  scrollerFor((top) => g.indexAt(top), list.length, lab);
}

// ── Pinned albums and playlists for Home ──
function pinnedCards() {
  const out = [];
  for (const pin of S.pinnedIds()) {
    if (pin.startsWith('a:')) { const a = findAlbum(pin); if (a && albumAvail(a)) out.push(albumCard(a)); continue; }
    const id = pin.slice(2), pl = id === 'favorites' ? null : S.getPlaylist(id);
    if (id !== 'favorites' && !pl) continue;
    const ids = (id === 'favorites' ? S.favoriteIds() : pl.tracks).filter(idAvail);
    if (isOfflineMode() && !ids.length) continue;
    const first = lib.tracks.get(ids.find((x) => lib.tracks.has(x)));
    out.push(entryCard({ from: 'p:' + id, kind: 'playlist', title: pl ? pl.name : 'Favorites', art: first?.art, href: `#/playlist/${enc(id)}`, pinnedCount: ids.length }));
  }
  return out;
}

// ── Pinned music page ──
// Portrait: a pyramid. One big tile, then 2, then 3 and so on, each row a bit
// smaller, until tiles reach the smallest size; after that every row has the
// same number of tiles. Landscape: the same idea turned on its side. One big
// tile, then a column of 2, then a column of 3 (all the same total height),
// and the rest in an ordinary grid underneath at the smallest size.
const PIN_GAP = 10;
export function pinLayout(n, W, H) {
  const landscape = W > H * 1.05;
  if (!landscape) {
    const MIN = 96;
    const per = Math.max(1, Math.floor((W + PIN_GAP) / (MIN + PIN_GAP)));
    const size = (c) => (W - PIN_GAP * (c - 1)) / c;
    const rows = [];
    for (let k = 1, left = n; left > 0; k++) {
      const c = Math.min(k, per);
      let sz = size(c);
      if (k === 1) sz = per >= 2 ? Math.min(W, size(2) * 1.6) : Math.min(W, 280);
      rows.push({ count: Math.min(c, left), size: Math.floor(sz) });
      left -= c;
    }
    return { mode: 'portrait', rows };
  }
  const MIN = 100, TEXT = 44;
  const Hb = Math.min(480, Math.max(300, H - 110));
  const cols = [];
  let used = 0;
  for (let k = 1; k <= 6; k++) {
    let sz = (Hb - PIN_GAP * (k - 1)) / k - TEXT;
    if (k === 1) sz = Math.min(sz, W);
    else if (sz < MIN || used + PIN_GAP + sz > W) break;
    cols.push({ cap: k, size: Math.floor(sz) });
    used += (k > 1 ? PIN_GAP : 0) + sz;
  }
  let left = n;
  for (const c of cols) { c.count = Math.min(c.cap, left); left -= c.count; }
  return { mode: 'landscape', cols: cols.filter((c) => c.count > 0), rest: { count: left, size: cols[cols.length - 1].size } };
}

function pinnedPage() {
  const cards = pinnedCards();
  const albums = cards.filter((c) => c.dataset.album).length, lists = cards.length - albums;
  const sub = !cards.length ? 'Nothing pinned yet'
    : [albums && plural(albums, 'album'), lists && plural(lists, 'playlist')].filter(Boolean).join(' and ');
  add(`<div><h1 class="page-title">Pinned music</h1><p class="page-sub">${sub}</p></div>`);
  if (!cards.length) {
    const tile = add(`<div class="pin-empty">${icon('pin')}<b>No pinned albums yet</b><span>Choose Pin in the menu of any album or playlist and it shows up here.</span></div>`);
    const fit = () => tile.classList.toggle('left', view.clientWidth > view.clientHeight * 1.05);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(view);
    cleanups.push(() => ro.disconnect());
    return;
  }
  const wall = add('<div class="pin-wall"></div>');
  let key = '';
  const lay = () => {
    const W = wall.clientWidth, H = view.clientHeight;
    if (!W) return;
    const k = `${Math.round(W)}x${Math.round(H)}`;
    if (k === key) return;
    key = k;
    const L = pinLayout(cards.length, W, H);
    wall.className = 'pin-wall ' + L.mode;
    wall.textContent = '';
    const row = (cls, size, items) => {
      const el = h(`<div class="${cls}" style="--s:${size}px"></div>`);
      el.append(...items);
      return el;
    };
    let i = 0;
    const take = (n) => cards.slice(i, (i += n));
    if (L.mode === 'portrait') {
      for (const r of L.rows) wall.append(row('pin-row', r.size, take(r.count)));
    } else {
      const band = h('<div class="pin-band"></div>');
      for (const c of L.cols) band.append(row('pin-col', c.size, take(c.count)));
      wall.append(band);
      if (L.rest.count) wall.append(row('pin-rest', L.rest.size, take(L.rest.count)));
    }
    hydrateArt(wall);
  };
  lay();
  const ro = new ResizeObserver(lay);
  ro.observe(view);
  cleanups.push(() => ro.disconnect());
}

// ── Progress bars (shared 3-layer bar for Home, Artist pages, and the Artists page summary) ──
const bar = (frac, label) => `<div class="dig-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(frac * 100)}" aria-label="${esc(label)}"><i style="width:${Math.max(0, Math.min(1, frac)) * 100}%"></i></div>`;

// Shared 3-layer progress bar renderer:
//   d: { total, played, full, gold }
//   leadHTML, fullHTML, goldHTML: formatted segments with indicator dots
//   ariaLabel: accessible plain-language summary
//   cls: optional extra class on the .dig wrapper
export function threeLayerBar(d, { leadHTML, fullHTML, goldHTML, ariaLabel, cls = '' }) {
  if (!d || !d.total) return '';
  // Three overlapping layers from the left: played (within 12 months / not frozen),
  // heard all the way through (all time), and gold star (all time). Shorter layers sit on top of longer ones,
  // with a minimum width and step between active layers so every non-zero count stays clearly visible.
  const MIN_STEP = 0.016;
  const active = [
    { cls: 'dig-gold', n: d.gold, rank: 0 },
    { cls: 'dig-full', n: d.full, rank: 1 },
    { cls: 'dig-played', n: d.played, rank: 2 },
  ].filter((x) => x.n > 0).sort((a, b) => a.n - b.n || a.rank - b.rank);
  let prev = 0;
  for (const x of active) {
    x.p = Math.min(1, Math.max(x.n / d.total, prev + MIN_STEP));
    prev = x.p;
  }
  for (let i = active.length - 2; i >= 0; i--) {
    if (active[i].p > active[i + 1].p - MIN_STEP) active[i].p = Math.max(MIN_STEP, active[i + 1].p - MIN_STEP);
  }
  const layers = active.slice().reverse().map((x) => `<i class="${x.cls}" style="width:${(x.p * 100).toFixed(2)}%"></i>`).join('');
  return `<div class="dig${cls ? ' ' + cls : ''}"><div class="dig-t"><i class="dot dot-played"></i>${leadHTML} · <span><i class="dot dot-full"></i>${fullHTML}</span> · <span><i class="dot dot-gold"></i>${goldHTML}</span></div>
    <div class="dig-bar dig-two" role="img" aria-label="${esc(ariaLabel)}">${layers}</div></div>`;
}

function digMeter() {
  const d = digStats();
  if (!d.total) return '';
  const text = d.played >= d.total ? 'You’ve played something from every album'
    : `Played something from <b>${d.played.toLocaleString()}</b> of <b>${d.total.toLocaleString()}</b> albums in the last 12 months`;
  const goldWord = d.gold === 1 ? 'gold star' : 'gold stars';
  const label = `${d.played} of ${d.total} albums played in the last 12 months, ${d.full} heard all the way through, ${d.gold} ${goldWord}`;
  return threeLayerBar(d, {
    leadHTML: text,
    fullHTML: `<b>${d.full.toLocaleString()}</b> heard all the way through`,
    goldHTML: `<b>${d.gold.toLocaleString()}</b> ${goldWord}`,
    ariaLabel: label,
  });
}

function songsMeter(list) {
  const personalList = Array.isArray(list) ? list.filter((t) => !isDefaultTrack(t)) : [];
  const total = personalList.length;
  if (!total) return '';
  let played = 0;
  for (const t of personalList) {
    if (S.playCount(t.id) > 0) played++;
  }
  const text = played >= total
    ? "You've played every song"
    : `Played <b>${played.toLocaleString()}</b> of <b>${total.toLocaleString()}</b> songs`;
  const label = played >= total
    ? `You've played every song (${played} of ${total} songs played)`
    : `Played ${played} of ${total} songs`;
  return `<div class="dig"><div class="dig-t">${text}</div>${bar(played / total, label)}</div>`;
}

// Per-artist 3-layer progress bar (shown on each artist's own page in the hero, under the name; hidden for 1-album artists).
function artistCatalogMeter(ar) {
  const d = artistProgress(ar);
  if (d.total <= 1) return '';
  const goldWord = d.gold === 1 ? 'gold star' : 'gold stars';
  const label = `Catalog progress: ${d.played} of ${d.total} albums played, ${d.full} heard through, ${d.gold} ${goldWord}`;
  return threeLayerBar(d, {
    leadHTML: `<b>${d.played.toLocaleString()}</b> of <b>${d.total.toLocaleString()}</b> albums played`,
    fullHTML: `<b>${d.full.toLocaleString()}</b> heard through`,
    goldHTML: `<b>${d.gold.toLocaleString()}</b> ${goldWord}`,
    ariaLabel: label,
    cls: 'dig-artist',
  });
}

// Summary 3-layer progress bar at the top of the Artists page, counting visible artists.
function artistsSummaryMeter(list) {
  const d = artistsSummary(list);
  if (!d.total) return '';
  const label = `${d.played} of ${d.total} artists played, ${d.full} heard all the way through, ${d.gold} all gold`;
  return threeLayerBar(d, {
    leadHTML: `<b>${d.played.toLocaleString()}</b> of <b>${d.total.toLocaleString()}</b> ${d.total === 1 ? 'artist' : 'artists'} played`,
    fullHTML: `<b>${d.full.toLocaleString()}</b> heard all the way through`,
    goldHTML: `<b>${d.gold.toLocaleString()}</b> all gold`,
    ariaLabel: label,
    cls: 'dig-artists-summary',
  });
}

// ── Artist cleanup suggestions (merges & collaboration links) ──
// Merge key: folds case, accents, punctuation, leading "The ", and "&" vs "and".
export function mergeSuggestionKey(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^the\s+/i, '')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\bthe\b/g, (m, idx) => (idx === 0 ? '' : m))
    .replace(/[^\p{L}\p{N}]/gu, '');
}

// Collaboration splitter: only used to propose collaboration links on the Artist cleanup page.
// Never auto-splits names anywhere else in the app.
const COLLAB_PATTERNS = [
  /^(.+?)\s+(?:feat\.?|ft\.?|featuring|with|vs\.?)\s+(.+)$/i,
  /^(.+?)\s+[x×]\s+(.+)$/i,
  /^(.+?)\s+(?:&|and)\s+(.+)$/i,
  /^(.+?)\s*,\s*(.+)$/,
];

export function computeArtistCleanupSuggestions() {
  const skip = new Set(['various artists', 'unknown artist']);
  // 1. Merge suggestions: existing artists in the library whose mergeSuggestionKey is identical.
  // Collect all distinct artists (both album owners and guest primary artists).
  const byMergeKey = new Map();
  for (const ar of lib.artists.values()) {
    if (!ar.name || skip.has(ar.key)) continue;
    const mk = mergeSuggestionKey(ar.name);
    if (!mk) continue;
    let group = byMergeKey.get(mk);
    if (!group) byMergeKey.set(mk, (group = []));
    group.push(ar);
  }
  const hasDiacritics = (s) => s !== s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const mergeSuggestions = [];
  for (const [mk, group] of byMergeKey) {
    if (group.length < 2) continue;
    // Pick the best canonical candidate: prefer the one with accents/diacritics or more albums/tracks.
    const sorted = [...group].sort((a, b) =>
      (b.albums.length - a.albums.length) ||
      (Number(hasDiacritics(b.name)) - Number(hasDiacritics(a.name))) ||
      (b.tracks - a.tracks) ||
      collator.compare(a.name, b.name)
    );
    const target = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const alias = sorted[i];
      const pairKeys = [target.key, alias.key].sort();
      const id = `m:${pairKeys[0]}|${pairKeys[1]}`;
      if (S.isSuggestionDismissed(id)) continue;
      mergeSuggestions.push({
        id,
        from: alias,
        to: target,
      });
    }
  }
  // Also check raw spelling/accent/leading-"The" variants that share the same norm() key when no merge is set yet
  if (lib.rawNamesByNorm) {
    for (const [nKey, rawSet] of lib.rawNamesByNorm) {
      if (rawSet.size < 2 || skip.has(nKey)) continue;
      const existingMerge = S.state.artistLinks?.merges?.[nKey];
      if (existingMerge && !existingMerge.deleted && existingMerge.to) continue;
      const ar = lib.artists.get(nKey);
      if (!ar) continue;
      const variants = [...rawSet].sort((a, b) =>
        (Number(hasDiacritics(b)) - Number(hasDiacritics(a))) ||
        (b.length - a.length) ||
        a.localeCompare(b)
      );
      const best = variants[0];
      for (let i = 1; i < variants.length; i++) {
        const v = variants[i];
        const pair = [best, v].sort();
        const id = `mv:${nKey}:${pair[0]}|${pair[1]}`;
        if (S.isSuggestionDismissed(id)) continue;
        mergeSuggestions.push({
          id,
          from: { key: nKey, name: v, albums: ar.albums, tracks: ar.tracks },
          to: { key: nKey, name: best, albums: ar.albums, tracks: ar.tracks },
        });
      }
    }
  }

  // 2. Link suggestions: an album whose Album Artist (or dominant track artist) looks like
  // "A & B", "A and B", "A, B", "A x B", "A feat. B" where BOTH A and B already exist as artists in the library.
  // We consider an artist as "already existing in the library" if they have their own album (other than this collaboration album)
  // or appear on another album in the library.
  const existingArtists = new Map(); // normKey -> ar
  for (const ar of lib.artists.values()) {
    if (skip.has(ar.key)) continue;
    existingArtists.set(ar.key, ar);
  }

  const linkSuggestions = [];
  for (const a of lib.albumList) {
    const rawStr = (a.rawArtist || a.artist || '').trim();
    if (!rawStr || skip.has(norm(rawStr))) continue;
    let matchedPair = null;
    for (const re of COLLAB_PATTERNS) {
      const m = rawStr.match(re);
      if (!m) continue;
      const nameA = canonicalArtist(m[1].trim());
      const nameB = canonicalArtist(m[2].trim());
      const keyA = norm(nameA), keyB = norm(nameB);
      if (!keyA || !keyB || keyA === keyB) continue;
      const arA = existingArtists.get(keyA);
      const arB = existingArtists.get(keyB);
      if (!arA || !arB) continue;
      // Make sure both A and B exist in the library outside of just being auto-created by this single collaboration album:
      const existsElsewhere = (ar) =>
        ar.albums.some((alb) => alb.key !== a.key) ||
        ar.appears.some((alb) => alb.key !== a.key);
      if (!existsElsewhere(arA) || !existsElsewhere(arB)) continue;
      matchedPair = [arA, arB];
      break;
    }
    if (!matchedPair) continue;
    const [arA, arB] = matchedPair;
    const ownerKey = norm(a.artist);
    // Propose linking the album to whichever of A or B doesn't already own or link this album.
    const targets = [arA, arB].filter((ar) => ar.key !== ownerKey && !ar.linked?.has(a.key));
    if (!targets.length) continue;
    for (const targetAr of targets) {
      const id = `l:${a.key}|${targetAr.key}`;
      if (S.isSuggestionDismissed(id)) continue;
      linkSuggestions.push({
        id,
        album: a,
        rawArtist: rawStr,
        ownerName: a.artist,
        targetArtist: targetAr,
        coArtists: [arA, arB],
      });
    }
  }

  return { merges: mergeSuggestions, links: linkSuggestions };
}

function artistLinksStateSig() {
  const al = S.state.artistLinks;
  if (!al) return '';
  return JSON.stringify([
    Object.entries(al.merges || {}).map(([k, v]) => `${k}:${v?.to || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
    Object.entries(al.extra || {}).flatMap(([ak, m]) => Object.entries(m || {}).map(([ar, v]) => `${ak}|${ar}:${v?.name || ''}:${v?.t || 0}:${v?.deleted ? 1 : 0}`)).sort(),
    Object.entries(al.dismissed || {}).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort(),
  ]);
}

function dismissedReleasesStateSig() {
  const dr = S.state.dismissedReleases;
  if (!dr || typeof dr !== 'object') return '';
  return JSON.stringify(
    Object.entries(dr).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort()
  );
}

function trashedAlbumsStateSig() {
  const tr = S.state.trashedAlbums;
  if (!tr || typeof tr !== 'object') return '';
  return JSON.stringify(
    Object.entries(tr).map(([k, v]) => `${k}:${v?.t || 0}:${v?.deleted ? 1 : 0}`).sort()
  );
}

let cachedSuggestions = null;
let cachedSuggestionsSig = '';
function invalidateSuggestionsCache() {
  cachedSuggestions = null;
  cachedSuggestionsSig = '';
}
on('library', invalidateSuggestionsCache);

function getArtistCleanupSuggestions() {
  if (!lib.tracks.size) return { merges: [], links: [] };
  const sig = `${lib.tracks.size}:${lib.albumList.length}:${lib.artistList.length}:${artistLinksStateSig()}`;
  if (cachedSuggestions && cachedSuggestionsSig === sig) return cachedSuggestions;
  cachedSuggestions = computeArtistCleanupSuggestions();
  cachedSuggestionsSig = sig;
  return cachedSuggestions;
}

function countPendingArtistSuggestions() {
  if (!lib.tracks.size) return 0;
  const { merges, links } = getArtistCleanupSuggestions();
  return merges.length + links.length;
}

function duplicatePlaylistsPage() {
  const skipped = new Set();
  const render = () => {
    view.innerHTML = '';
    const groups = S.duplicateM3uGroups().filter((g) => !skipped.has(g.normName));
    add(`<div class="cleanup-page">
      <h1 class="page-title">Duplicate playlists</h1>
      <p class="page-sub">Review duplicate M3U playlists created across Google Drive and Local modes. Identical copies can be merged automatically; differing copies let you choose what to keep.</p>
      <div class="toolbar"><a class="btn ghost" href="#/settings">Back to Settings</a></div>
    </div>`);
    if (!groups.length) {
      add(`<p class="page-sub">No duplicate M3U playlists to review right now.</p>`);
      return;
    }
    const g = groups[0];
    const safeTag = g.identical ? 'Identical track lists' : 'Track lists differ';
    const card = h(`<div class="cleanup-card">
      <div class="cleanup-main">
        <span class="cleanup-tag">${safeTag} · ${plural(groups.length, 'group')} left</span>
        <div class="cleanup-title"><b>“${esc(g.name)}”</b> (${g.playlists.length} copies)</div>
        <div class="cleanup-list" style="margin-top:8px">
          ${g.playlists.map((p, idx) => `<div style="padding:6px 0;border-top:1px solid var(--border)">
            <b>Copy ${idx + 1}:</b> ${plural((p.tracks || []).length, 'song')} <span style="opacity:.65;font-size:12px">(${esc(p.id)})</span>
          </div>`).join('')}
        </div>
        <div class="btn-row" style="margin-top:10px;flex-wrap:wrap">
          ${g.identical
            ? `<button class="btn primary" data-a="merge-safe">Merge identical</button>`
            : `${g.playlists.map((p, idx) => `<button class="btn ghost" data-a="keep-one" data-id="${esc(p.id)}">Keep copy ${idx + 1}</button>`).join('')}
               <button class="btn primary" data-a="combine">Combine (keep order of copy 1, add missing songs)</button>`}
          <button class="btn ghost" data-a="keep-both">Keep both</button>
        </div>
      </div>
    </div>`);
    const doMerge = (keepId, combine = false, label = 'Merged duplicate playlists') => {
      const res = S.mergeDuplicatePlaylists(g.playlists, keepId, { combine });
      if (!res) return;
      toast(label, {
        action: 'Undo',
        ms: 7000,
        onAction: () => { res.restore(); render(); },
      });
      render();
    };
    const safeBtn = card.querySelector('[data-a="merge-safe"]');
    if (safeBtn) safeBtn.onclick = () => doMerge(g.playlists[0].id, false, `Merged identical copies of “${g.name}”`);
    for (const btn of card.querySelectorAll('[data-a="keep-one"]')) {
      btn.onclick = () => doMerge(btn.dataset.id, false, `Kept selected copy of “${g.name}”`);
    }
    const combBtn = card.querySelector('[data-a="combine"]');
    if (combBtn) combBtn.onclick = () => doMerge(g.playlists[0].id, true, `Combined “${g.name}”`);
    card.querySelector('[data-a="keep-both"]').onclick = () => { skipped.add(g.normName); render(); };
    view.append(card);
  };
  render();
}

function cleanupPage() {
  if (!lib.tracks.size) return libraryEmpty();
  const { merges: suggMerges, links: suggLinks } = getArtistCleanupSuggestions();
  const activeMerges = S.activeArtistMerges();
  const activeLinks = S.activeAlbumLinks()
    .map((x) => ({ ...x, album: lib.albums.get(x.akey) }))
    .filter((x) => x.album);

  const head = add(`<div class="cleanup-page">
    <h1 class="page-title">Artist cleanup</h1>
    <p class="page-sub">Consolidate artist spelling variants and list collaboration albums under each collaborating artist. Nothing is ever merged or linked automatically.</p>
    <div class="toolbar">
      <button class="btn ghost" data-a="manual-merge">${icon('artist')}Merge an artist…</button>
      <a class="btn ghost" href="#/artists">Back to Artists</a>
    </div>
  </div>`);

  head.querySelector('[data-a="manual-merge"]').onclick = () => {
    artistPickerModal({
      title: 'Choose artist to merge from…',
      subtitle: 'Pick the duplicate or alternate artist name you want to fold into another artist.',
      onPick: (fromAr) => {
        setTimeout(() => mergeArtistDialog(fromAr), 0);
      },
    });
  };

  // Section 1: Suggestions to approve
  add(`<h2 class="section-title">Suggestions to review<span class="note">${plural(suggMerges.length + suggLinks.length, 'suggestion')}</span></h2>`);
  if (!suggMerges.length && !suggLinks.length) {
    add(`<p class="page-sub">No new merge or collaboration link suggestions right now.</p>`);
  } else {
    const sBox = add('<div class="cleanup-list"></div>');
    for (const s of suggMerges) {
      const row = h(`<div class="cleanup-card">
        <div class="cleanup-main">
          <span class="cleanup-tag">Merge artists</span>
          <div class="cleanup-title">Merge <b>“${esc(s.from.name)}”</b> into <a href="${artistHref(s.to.name)}"><b>“${esc(s.to.name)}”</b></a></div>
          <div class="cleanup-sub">${plural(s.from.albums.length, 'album')} (${plural(s.from.tracks, 'song')}) + ${plural(s.to.albums.length, 'album')} (${plural(s.to.tracks, 'song')})</div>
        </div>
        <div class="btn-row">
          <button class="btn ghost" data-swap title="Merge “${esc(s.to.name)}” into “${esc(s.from.name)}” instead">Flip direction</button>
          <button class="btn primary" data-approve>Approve</button>
          <button class="btn ghost" data-dismiss>Not these</button>
        </div>
      </div>`);
      row.querySelector('[data-approve]').onclick = () => {
        const snap = S.setArtistMerge(s.from.name, s.to.name);
        toast(`Merged “${s.from.name}” into “${s.to.name}”`, {
          action: 'Undo',
          ms: 7000,
          onAction: () => S.restoreArtistMergeSnapshot(snap),
        });
      };
      row.querySelector('[data-swap]').onclick = () => {
        const snap = S.setArtistMerge(s.to.name, s.from.name);
        toast(`Merged “${s.to.name}” into “${s.from.name}”`, {
          action: 'Undo',
          ms: 7000,
          onAction: () => S.restoreArtistMergeSnapshot(snap),
        });
      };
      row.querySelector('[data-dismiss]').onclick = () => {
        S.dismissSuggestion(s.id);
        toast('Dismissed suggestion', {
          action: 'Undo',
          ms: 6000,
          onAction: () => S.undismissSuggestion(s.id),
        });
      };
      sBox.append(row);
    }

    for (const s of suggLinks) {
      const row = h(`<div class="cleanup-card">
        ${artHTML(s.album.art, 'sm', s.album.title)}
        <div class="cleanup-main">
          <span class="cleanup-tag">Collaboration album</span>
          <div class="cleanup-title">Also list <a href="${albumHref(s.album.key)}"><b>“${esc(s.album.title)}”</b></a> under <a href="${artistHref(s.targetArtist.name)}"><b>${esc(s.targetArtist.name)}</b></a></div>
          <div class="cleanup-sub">Tagged “${esc(s.rawArtist)}” · Currently under ${esc(s.ownerName)}</div>
        </div>
        <div class="btn-row">
          <button class="btn primary" data-approve>Approve</button>
          <button class="btn ghost" data-dismiss>Not these</button>
        </div>
      </div>`);
      hydrateArt(row);
      row.querySelector('[data-approve]').onclick = () => {
        const snap = S.addAlbumExtraArtist(s.album.key, s.targetArtist.name);
        toast(`Listed “${s.album.title}” under ${s.targetArtist.name}`, {
          action: 'Undo',
          ms: 7000,
          onAction: () => S.restoreAlbumExtraSnapshot(snap),
        });
      };
      row.querySelector('[data-dismiss]').onclick = () => {
        S.dismissSuggestion(s.id);
        toast('Dismissed suggestion', {
          action: 'Undo',
          ms: 6000,
          onAction: () => S.undismissSuggestion(s.id),
        });
      };
      sBox.append(row);
    }
  }

  // Section 2: Existing merged artists
  add(`<h2 class="section-title">Merged artists<span class="note">${plural(activeMerges.length, 'merge')}</span></h2>`);
  if (!activeMerges.length) {
    add(`<p class="page-sub">No merged artists yet. Use “Merge into another artist…” in any artist’s menu or approve a suggestion above.</p>`);
  } else {
    const mBox = add('<div class="cleanup-list"></div>');
    for (const m of activeMerges) {
      const row = h(`<div class="cleanup-card">
        <div class="cleanup-main">
          <div class="cleanup-title"><b>“${esc(m.from)}”</b> → <a href="${artistHref(m.to)}"><b>“${esc(m.to)}”</b></a></div>
          <div class="cleanup-sub">Shows under ${esc(m.to)}</div>
        </div>
        <div class="btn-row">
          <button class="btn ghost danger" data-rm>Remove</button>
        </div>
      </div>`);
      row.querySelector('[data-rm]').onclick = () => {
        const snap = S.removeArtistMerge(m.aliasKey);
        if (!snap) { toast(`“${m.from}” is already unmerged`); return; }
        toast(`Unmerged “${m.from}”`, {
          action: 'Undo',
          ms: 7000,
          onAction: () => S.restoreArtistMergeSnapshot(snap),
        });
      };
      mBox.append(row);
    }
  }

  // Section 3: Existing linked collaboration albums
  add(`<h2 class="section-title">Albums listed under a second artist<span class="note">${plural(activeLinks.length, 'link')}</span></h2>`);
  if (!activeLinks.length) {
    add(`<p class="page-sub">No linked albums yet. Use “Also list under another artist…” in any album’s menu or approve a suggestion above.</p>`);
  } else {
    const lBox = add('<div class="cleanup-list"></div>');
    for (const l of activeLinks) {
      const row = h(`<div class="cleanup-card">
        ${artHTML(l.album.art, 'sm', l.album.title)}
        <div class="cleanup-main">
          <div class="cleanup-title"><a href="${albumHref(l.album.key)}"><b>“${esc(l.album.title)}”</b></a> → also under <a href="${artistHref(l.artistName)}"><b>${esc(l.artistName)}</b></a></div>
          <div class="cleanup-sub">Main artist: ${esc(l.album.artist)}</div>
        </div>
        <div class="btn-row">
          <button class="btn ghost danger" data-rm>Remove</button>
        </div>
      </div>`);
      hydrateArt(row);
      row.querySelector('[data-rm]').onclick = () => {
        unlinkAlbumArtistWithUndo(l.album, l.rawKey || l.artistKey, l.artistName);
      };
      lBox.append(row);
    }
  }
}
function formatReleaseDate(dateStr) {
  const s = String(dateStr || '').trim();
  const m = s.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/);
  if (!m) return s || 'Unknown date';
  const y = +m[1];
  if (!m[2]) return String(y);
  const mo = +m[2] - 1;
  if (!m[3]) {
    return new Date(y, mo, 1).toLocaleDateString(undefined, { year: 'numeric', month: 'short' });
  }
  const day = +m[3];
  return new Date(y, mo, day).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function newReleasesPage() {
  if (!lib.tracks.size) return libraryEmpty();
  const wrap = add('<div class="new-releases-page"></div>');

  if (!isLocalMode() && !isOfflineMode()) {
    syncWorkerReleases().catch(() => {});
  }

  const render = () => {
    const loc = isLocalMode();
    const off = isOfflineMode() || (typeof navigator !== 'undefined' && navigator.onLine === false);
    const saved = getSavedNewReleases();
    const visibleItems = allVisibleNewReleases();
    const topCandidates = loc ? topArtistsLastYear(TOP_ARTISTS_MAX) : buildArtistWatchList();
    const running = releaseCheck.running;
    const pct = running && releaseCheck.total ? Math.round((releaseCheck.done / releaseCheck.total) * 100) : 0;

    const needsWorkerSignIn = !loc && !off && isWorkerSignInNeeded();
    let statusLine = '';
    if (loc) {
      statusLine = saved.lastChecked
        ? `Last checked ${ago(saved.lastChecked)} (${new Date(saved.lastChecked).toLocaleString()})${saved.checkedArtists ? ` · ${plural(saved.checkedArtists, 'artist')} checked` : ''}.`
        : `Checks your top ${topCandidates.length ? topCandidates.length : TOP_ARTISTS_MAX} artists by plays in the last 12 months (1 request per second).`;
    } else if (needsWorkerSignIn) {
      statusLine = 'Sign in to Google to reconnect the Worker';
    } else {
      const totalArtists = saved.totalArtists || topCandidates.length;
      const checkedArtists = saved.checkedArtists || 0;
      if (saved.lastRunAt > 0) {
        statusLine = `Worker last checked ${checkedArtists.toLocaleString()} of ${plural(totalArtists, 'artist')} · updated ${ago(saved.lastRunAt)}`;
      } else if (saved.lastChecked > 0) {
        statusLine = `Worker last checked ${checkedArtists.toLocaleString()} of ${plural(totalArtists, 'artist')} · synced ${ago(saved.lastChecked)}`;
      } else {
        statusLine = `Worker checks ${plural(totalArtists, 'artist')} in the background (8 artists every 5 minutes).`;
      }
    }

    const subText = loc
      ? 'Each artist’s single most recent studio album from the last 6 months (or coming out in the next 7 days) on MusicBrainz that isn’t in your library yet.'
      : 'Each artist’s single most recent studio album from the last 6 months (or coming out in the next 7 days) on MusicBrainz that isn’t in your library yet. Checked in the background by your Cloudflare Worker and synced across your devices.';

    wrap.innerHTML = `
      <h1 class="page-title">New from your artists</h1>
      <p class="page-sub">${esc(subText)}</p>
      <div class="toolbar">
        ${running
          ? (loc
              ? `<button class="btn primary" type="button" disabled>${icon('refresh')}Checking ${releaseCheck.done} of ${releaseCheck.total}…</button>
                 <button class="btn ghost danger" type="button" data-a="cancel">${icon('close')}Cancel</button>`
              : `<button class="btn primary" type="button" disabled>${icon('refresh')}Refreshing from Worker…</button>`)
          : `<button class="btn primary" type="button" data-a="check" ${off || (loc && !topCandidates.length) ? 'disabled' : ''}>${icon('refresh')}Check for new releases</button>`}
        <a class="btn ghost" href="#/artists">Back to Artists</a>
      </div>
      ${off
        ? `<p class="pin-status warn">${icon('offline')}<span>${isOfflineMode() ? 'Showing cached results while in Offline mode.' : 'You are offline. Showing cached results on this device.'}</span></p>`
        : ''}
      ${running && loc
        ? `<div class="nr-progress" role="status" aria-live="polite">
             <div class="nr-progress-text">Checking ${releaseCheck.done} of ${releaseCheck.total}…${releaseCheck.currentArtist ? ` <b>${esc(releaseCheck.currentArtist)}</b>` : ''}</div>
             <div class="dig-bar"><i style="width:${pct}%"></i></div>
             ${releaseCheck.backoffNote ? `<p class="pin-status warn" style="margin-top:8px">${icon('timer')}<span>${esc(releaseCheck.backoffNote)}</span></p>` : ''}
           </div>`
        : ''}
      ${!running && releaseCheck.error
        ? `<p class="pin-status warn" role="alert">${icon('unplugged')}<span>${esc(releaseCheck.error)}</span></p>`
        : ''}
      ${!running && releaseCheck.canceled
        ? `<p class="pin-status">${icon('close')}<span>Check canceled.</span></p>`
        : ''}
      ${needsWorkerSignIn
        ? `<p class="pin-status" data-worker-reconnect role="button" tabindex="0" style="margin-top:8px;cursor:pointer">${icon('lock')}<span style="text-decoration:underline">${esc(statusLine)}</span></p>`
        : `<p class="pin-status" style="margin-top:8px">${icon('check')}<span>${esc(statusLine)}</span></p>`}
      <div data-nr-results></div>
    `;

    const checkBtn = wrap.querySelector('[data-a="check"]');
    if (checkBtn) {
      checkBtn.onclick = () => {
        if (!loc && !off && isWorkerSignInNeeded()) {
          emit('worker-reconnect');
          return;
        }
        runNewReleasesCheck();
      };
    }
    const reconnectEl = wrap.querySelector('[data-worker-reconnect]');
    if (reconnectEl) {
      reconnectEl.onclick = () => emit('worker-reconnect');
      reconnectEl.onkeydown = (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          emit('worker-reconnect');
        }
      };
    }
    const cancelBtn = wrap.querySelector('[data-a="cancel"]');
    if (cancelBtn) cancelBtn.onclick = () => cancelNewReleasesCheck();

    const resBox = wrap.querySelector('[data-nr-results]');
    if (!saved.lastChecked && !running) {
      if (loc && !topCandidates.length) {
        resBox.innerHTML = `<div class="nr-empty"><b>No artists with plays in the last 12 months</b><span>Play some music first so Crate knows which artists to check.</span></div>`;
      } else {
        resBox.innerHTML = `<div class="nr-empty"><b>${loc ? 'Not checked on this device yet' : 'Waiting for first Worker sync'}</b><span>${loc ? `Press “Check for new releases” above to check ${plural(topCandidates.length, 'artist')} on MusicBrainz.` : 'Press “Check for new releases” above to sync your artist watch list and fetch the latest results from your Cloudflare Worker.'}</span></div>`;
      }
      return;
    }

    if (saved.lastChecked && !visibleItems.length) {
      if (!loc && saved.checkedArtists === 0 && (saved.totalArtists || topCandidates.length) > 0) {
        resBox.innerHTML = `<div class="nr-empty"><b>Watch list sent to your Worker</b><span>Your Worker has ${plural(saved.totalArtists || topCandidates.length, 'artist')} queued and checks 8 artists every 5 minutes. Check back shortly!</span></div>`;
      } else {
        resBox.innerHTML = `<div class="nr-empty"><b>No new albums found</b><span>None of the ${plural(saved.checkedArtists || topCandidates.length, 'artist')} checked so far have a studio album from the last 6 months (or coming out in the next 7 days) on MusicBrainz that isn’t already in your library (or dismissed).</span></div>`;
      }
      return;
    }

    if (visibleItems.length) {
      const head = h(`<h2 class="section-title">Releases from the last 6 months<span class="note">${plural(visibleItems.length, 'album')}</span></h2>`);
      const grid = h('<div class="grid-static nr-grid"></div>');
      for (const item of visibleItems) {
        const artistName = item.artists?.length > 1
          ? item.artist
          : (lib.artists.get(item.artistKey || norm(item.artist))?.name || item.artist);
        grid.append(releaseCard({ ...item, artist: artistName }));
      }
      resBox.append(head, grid);
      hydrateReleaseArt(grid);
    }
  };

  render();
  cleanups.push(on('new-releases', render));
  cleanups.push(on('worker-session', render));
  cleanups.push(on('offlinemode', render));
}


function newReleaseDetailPage(rgid) {
  const id = String(rgid || '').trim().toLowerCase();
  const rel = findReleaseById(id);
  if (!rel) {
    return empty(
      'Release not found',
      'This new release wasn’t found in your cached list.',
      '<a class="btn primary" href="#/new-releases">Back to New from your artists</a>'
    );
  }

  const creditedArtists = Array.isArray(rel.artists) && rel.artists.length
    ? rel.artists
    : [lib.artists.get(rel.artistKey || norm(rel.artist))?.name || rel.artist || 'Unknown artist'];
  const artistName = creditedArtists.join(' & ');
  const whoHTML = creditedArtists
    .map((name) => (lib.artists.has(norm(name)) ? `<a href="${artistHref(name)}">${esc(name)}</a>` : esc(name)))
    .join(' &amp; ');
  const dismissArtist = creditedArtists[0] || artistName;
  const dateText = formatReleaseStatusDate(rel.date);
  const isUpcoming = String(rel.date || '') > todayISO();
  const dismissed = S.isReleaseDismissed(dismissArtist, rel.id);
  const storeLinks = buildReleaseStoreLinks({ ...rel, artist: artistName });

  const hero = add(`<header class="hero nr-detail-hero">
    ${releaseArtHTML(rel.id, rel.title, '', 'grid')}
    <div>
      <h1>${esc(rel.title)}</h1>
      <p class="who">${whoHTML}</p>
      <p class="facts nr-detail-facts"><span class="nr-date${isUpcoming ? ' upcoming' : ''}">${esc(dateText)}</span><span data-nr-meta-summary></span></p>
      <div class="actions nr-store-actions">
        ${storeLinks.map((l) => `<a class="btn ${l.isStore ? 'primary' : 'ghost'} nr-store-btn" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${icon(l.isStore ? 'search' : 'album')}<span>${esc(l.name)} ↗</span></a>`).join('')}
        ${dismissed ? '' : `<button class="btn ghost danger" type="button" data-nr-dismiss>${icon('close')}<span>Dismiss</span></button>`}
      </div>
    </div>
  </header>`);
  hydrateReleaseArt(hero);

  const dismissBtn = hero.querySelector('[data-nr-dismiss]');
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      S.dismissRelease(dismissArtist, rel.id, rel.title);
      toast(`Dismissed “${rel.title}”`, {
        action: 'Undo',
        ms: 6000,
        onAction: () => S.undismissRelease(dismissArtist, rel.id),
      });
      location.hash = '#/new-releases';
    };
  }

  add('<h2 class="section-title">Tracklist</h2>');
  const tracklistWrap = add('<div class="nr-tracklist-wrap"></div>');
  const metaSummaryEl = hero.querySelector('[data-nr-meta-summary]');

  const renderTracklist = (data) => {
    if (!data || !Array.isArray(data.tracks) || !data.tracks.length) {
      tracklistWrap.innerHTML = `<p class="page-sub">Tracklist isn’t available on MusicBrainz for this album yet. Use the links above to view it on Bandcamp, Qobuz, Amazon Music, 7digital, or MusicBrainz.</p>`;
      return;
    }
    const summaryParts = [
      plural(data.tracks.length, 'song'),
      data.totalDurationSec > 0 ? fmtLong(data.totalDurationSec) : '',
    ].filter(Boolean);
    if (metaSummaryEl && summaryParts.length) {
      metaSummaryEl.textContent = ` · ${summaryParts.join(', ')}`;
    }

    const box = h('<div class="list-static album-list nr-tracklist"></div>');
    const albumArtistNorm = norm(artistName);
    let curDisc = null;
    for (const tr of data.tracks) {
      if ((data.mediaCount || 1) > 1 && tr.disc !== curDisc) {
        curDisc = tr.disc;
        box.append(h(`<div class="disc-head">${icon('album')}Disc ${curDisc}</div>`));
      }
      const trArtist = String(tr.artist || '').trim();
      const showTrackArtist = trArtist && norm(trArtist) !== albumArtistNorm;
      const durStr = tr.duration > 0 ? fmtTime(tr.duration) : '—';
      const row = h(`<div class="row nr-track-row">
        <div class="r-num"><span class="n">${esc(tr.number || tr.position)}</span></div>
        <div class="r-main">
          <div class="r-title"><span>${esc(tr.title)}</span></div>
          ${showTrackArtist ? `<div class="r-sub">${esc(trArtist)}</div>` : ''}
        </div>
        <div class="r-dur">${esc(durStr)}</div>
      </div>`);
      box.append(row);
    }
    tracklistWrap.innerHTML = '';
    tracklistWrap.append(box);
  };

  const cached = getCachedReleaseTracklist(rel.id);
  if (cached) {
    renderTracklist(cached);
    return;
  }

  if (isOfflineMode() || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    tracklistWrap.innerHTML = `<p class="page-sub">Connect to the internet to load the tracklist from MusicBrainz.</p>`;
    return;
  }

  tracklistWrap.innerHTML = `<p class="pin-status">${icon('refresh')}<span>Loading tracklist from MusicBrainz…</span></p>`;
  const ctrl = new AbortController();
  cleanups.push(() => ctrl.abort());

  fetchReleaseTracklist(rel.id, { preferredDate: rel.date, signal: ctrl.signal })
    .then((data) => {
      if (ctrl.signal.aborted) return;
      renderTracklist(data);
    })
    .catch((err) => {
      if (ctrl.signal.aborted || err?.name === 'AbortError') return;
      tracklistWrap.innerHTML = `<p class="pin-status warn">${icon('unplugged')}<span>${esc(err?.message || 'Could not load tracklist from MusicBrainz.')}</span></p>`;
    });
}

function trashPage() {
  const loc = isLocalMode();
  const list = S.activeTrashedAlbums();
  const subText = loc
    ? 'Albums hidden from Crate. Their files stay untouched in your music folder. Restore an album anytime, or delete its files in your folder and rescan to remove it from this list.'
    : 'Albums hidden from Crate. Their files stay untouched in Google Drive. Restore an album anytime, or open its folder in Drive if you want to delete the files yourself.';

  const head = add(`<div class="cleanup-page trash-page">
    <h1 class="page-title">Trash</h1>
    <p class="page-sub">${esc(subText)}</p>
    <div class="toolbar">
      <button class="btn primary" type="button" data-a="copy" ${list.length ? '' : 'disabled'}>${icon('lyrics')}Copy list</button>
      <a class="btn ghost" href="#/settings">Back to Settings</a>
    </div>
  </div>`);

  const copyBtn = head.querySelector('[data-a="copy"]');
  if (copyBtn) {
    copyBtn.onclick = async () => {
      if (!list.length) return;
      const lines = list.map((e) => `${e.artist || 'Unknown artist'} — ${e.title || 'Unknown album'}`).join('\n');
      try {
        await navigator.clipboard.writeText(lines);
        toast(`Copied ${plural(list.length, 'album')} to clipboard`);
      } catch {
        openModal(`<h2>Trashed albums</h2><p class="muted">Select all and copy.</p><textarea class="log-box" readonly rows="12" spellcheck="false">${esc(lines)}</textarea><div class="m-actions"><button class="btn primary" data-v="close">Done</button></div>`, (m, close) => {
          m.querySelector('[data-v="close"]').onclick = close;
          const ta = m.querySelector('textarea'); ta.focus(); ta.select();
        });
      }
    };
  }

  add(`<h2 class="section-title">Trashed albums<span class="note">${plural(list.length, 'album')}</span></h2>`);
  if (!list.length) {
    add(`<p class="page-sub">Trash is empty. Once you’ve played an album at least ${S.TRASH_MIN_PLAYS} times, you can choose “Move to trash” in its “…” menu to hide it from Crate.</p>`);
    return;
  }

  const box = add('<div class="cleanup-list trash-list"></div>');
  for (const entry of list) {
    const matchedAlb = lib.trashedAlbums?.get(entry.key);
    const artKey = entry.art || matchedAlb?.art || entry.folderId || (entry.key?.includes('|') ? entry.key.split('|')[0] : '');
    const folderId = entry.folderId || matchedAlb?.folder || (entry.key?.includes('|') ? entry.key.split('|')[0] : '');
    const dateStr = entry.t
      ? new Date(entry.t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
      : 'Unknown date';
    const trackCount = entry.trackCount || matchedAlb?.tracks?.length || 0;
    const playsAtTrash = entry.plays ?? entry.playsAtTrash ?? 0;
    const driveHref = !loc && folderId
      ? `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`
      : '';

    const row = h(`<div class="cleanup-card trash-card">
      ${artHTML(artKey, 'sm', entry.title)}
      <div class="cleanup-main">
        <div class="cleanup-title"><b>${esc(entry.title || 'Unknown album')}</b></div>
        <div class="cleanup-sub">${esc(entry.artist || 'Unknown artist')} · Trashed ${esc(dateStr)} · ${plural(trackCount, 'song')} · ${plural(playsAtTrash, 'play')}</div>
      </div>
      <div class="btn-row">
        ${driveHref ? `<a class="btn ghost" href="${esc(driveHref)}" target="_blank" rel="noopener noreferrer">Open in Drive ↗</a>` : ''}
        <button class="btn primary" type="button" data-restore>Restore</button>
      </div>
    </div>`);
    hydrateArt(row);
    row.querySelector('[data-restore]').onclick = () => {
      S.restoreTrashedAlbum(entry.key);
      toast(`Restored “${entry.title}”`, {
        action: 'Undo',
        ms: 6000,
        onAction: () => {
          const restoredAlb = lib.albums.get(entry.key);
          if (restoredAlb) S.trashAlbum(restoredAlb);
        },
      });
    };
    box.append(row);
  }
}

function digGoalBar() {
  const goal = DIG_GOAL;
  const n = digThisPeriod(), done = n >= goal;
  const text = n > goal ? `${n} albums dug up this week (goal ${goal}) ✓` : `${n} of ${goal} albums dug up this week${done ? ' ✓' : ''}`;
  return `<div class="dig dig-goal"><div class="dig-t">${text}</div>${bar(n / goal, text)}</div>`;
}

// ── Cool Music: albums you've never played, plus frozen ones (12 months without a play) ──
// "Cool" is lettered like frost: white to ice blue, a cold glow and a sparkle (see .cool in app.css).
const COOL_TITLE = '<span class="cool">Cool<svg class="cool-spark" viewBox="0 0 10 10" aria-hidden="true"><path d="M5 0L5.9 4.1 10 5 5.9 5.9 5 10 4.1 5.9 0 5 4.1 4.1Z"/></svg></span> Music';
const coolSub = (a) => { if (!albumHeat(a).frozen) return a.artist; const l = lastPlayed(a); return l ? `Last played ${monthYear(l)}` : a.artist; };
function picksPage() {
  const list = coolAlbums(), thawed = thawedCount();
  const frozen = list.filter((a) => lastPlayed(a)).length;
  const head = add(`<div><h1 class="page-title">${COOL_TITLE}${digBadge(digThisPeriod(), DIG_STEPS, DIG_GOAL)}</h1>
    <p class="page-sub">${list.length ? `${plural(list.length - frozen, 'album')} you haven’t played yet${frozen ? `, and ${plural(frozen, 'album')} with no plays in 12 months` : ''}. Play anything from one to take it off the list.` : (isOfflineMode() ? 'No downloaded albums on Cool Music right now.' : 'Nothing here: you’ve played something from every album in the last 12 months.')} ${S.pickEvery() === 'day' ? 'New order every day' : 'New order every Monday'}.${thawed ? ` Thawed so far: ${thawed}.` : ''}</p>${digGoalBar()}<div class="toolbar"><button class="btn primary" type="button" data-cool-shuffle>${icon('shuffle')}Shuffle</button></div></div>`);
  head.querySelector('[data-cool-shuffle]').onclick = () => startCoolRounds();
  if (!list.length) return;
  const g = new VGrid(view, view, { count: list.length, render: (i) => albumCard(list[i], coolSub(list[i])) });
  cleanups.push(() => g.destroy());
  scrollerFor((top) => g.indexAt(top), list.length, (i) => `${(i + 1).toLocaleString()} / ${list.length.toLocaleString()}`);
}

// ── Recently played, by where you played from ──
function recentEntries() {
  const out = [], seen = new Set();
  for (const [from, ts] of listeningHistory()) {
    if (from.startsWith('a:')) {
      const a = findAlbum(from);
      if (a && albumAvail(a) && !seen.has(a)) { seen.add(a); out.push({ from, ts, kind: 'album', a, title: a.title }); }
    } else if (from === 'shuffle' || from === 'shuffle:a') {
      if (!seen.has('shuffle:a') && S.savedShuffle('a')?.ids?.some(idAvail)) {
        seen.add('shuffle:a');
        out.push({ from: 'shuffle:a', ts, kind: 'library', title: isLocalMode() ? '\u00A0' : S.deckName('a'), href: isLocalMode() ? '#/shuffle' : '#/shuffle/a' });
      }
    } else if (from === 'shuffle:b') {
      if (!isLocalMode() && !seen.has('shuffle:b') && S.savedShuffle('b')?.ids?.some(idAvail)) {
        seen.add('shuffle:b');
        out.push({ from: 'shuffle:b', ts, kind: 'library', title: S.deckName('b'), href: '#/shuffle/b' });
      }
    } else if (from === 'lib') {
      if (!isOfflineMode() || offline.ids.size) out.push({ from, ts, kind: 'library', title: 'Your whole library', href: '#/songs' });
    } else if (from.startsWith('p:')) {
      const id = from.slice(2), sm = SMART[id], pl = sm ? null : S.getPlaylist(id);
      if (!sm && !pl) continue;
      const availIds = (sm ? sm.ids() : pl.tracks).filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x));
      if (isOfflineMode() && !availIds.length) continue;
      const first = lib.tracks.get(availIds[0]);
      out.push({ from, ts, kind: sm && id !== 'favorites' ? 'smart' : 'playlist', title: sm ? sm.name : pl.name, art: first?.art, href: `#/playlist/${enc(id)}` });
    } else if (from.startsWith('r:')) {
      const ar = lib.artists.get(norm(canonicalArtist(from.slice(2)))) || lib.artists.get(from.slice(2));
      if (ar && !seen.has('r:' + ar.key) && (!isOfflineMode() || ar.albums.some(albumAvail) || ar.appears.some(albumAvail))) {
        seen.add('r:' + ar.key);
        out.push({ from: 'r:' + ar.key, ts, kind: 'artist', title: ar.name, art: ar.albums[0]?.art || ar.appears[0]?.art, href: artistHref(ar.name) });
      }
    } else if (from.startsWith('g:')) {
      const g = lib.genres.get(from.slice(2));
      if (g && (!isOfflineMode() || g.tracks.some(trackAvail))) out.push({ from, ts, kind: 'genre', title: g.name, href: `#/genre/${enc(g.key)}` });
    }
  }
  return out;
}
const KIND = { playlist: ['Playlist', 'playlist'], smart: ['Automatic list', 'playlist'], artist: ['Artist', 'artist'], genre: ['Genre', 'genre'], library: ['Shuffled', 'shuffle'] };
function entryCard(e) {
  const when = e.ts ? ago(e.ts) : '';
  if (e.kind === 'album') return albumCard(e.a, `${e.a.artist}, ${when}`);
  const [label, ic] = KIND[e.kind];
  const sub = e.pinnedCount != null ? `${label}, ${plural(e.pinnedCount, 'song')}` : e.kind === 'library' ? `Shuffled ${when}` : `${label}, ${when}`;
  const extras = `<span class="kind-badge" title="${label}">${icon(ic)}</span>`; // no play button on tiles: tap to open
  const art = e.art ? artHTML(e.art, e.kind === 'artist' ? 'round' : '', e.title)
    : `<span class="art"><span class="ph" style="color:var(--accent)">${icon(ic).replace('<svg>', '<svg style="width:36%;height:36%">')}</span></span>`;
  return h(`<a class="card" href="${e.href}" data-source="${esc(e.from)}">${art.replace(/<\/span>$/, `${extras}</span>`)}<span class="card-t">${esc(e.title)}</span><span class="card-s">${esc(sub)}</span></a>`);
}
// The songs behind a history entry, for its play button.
function sourceIds(src) {
  if (src === 'lib') return visibleSongs().map((t) => t.id);
  if (src === 'shuffle' || src === 'shuffle:a') return (S.savedShuffle('a')?.ids || []).filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x));
  if (src === 'shuffle:b') return (S.savedShuffle('b')?.ids || []).filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x));
  if (src === 'p:smart' || src === 'p:genius') return playlistTracks('smart').ids.filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x));
  if (src.startsWith('p:')) { const id = src.slice(2); return (SMART[id] ? SMART[id].ids() : S.getPlaylist(id)?.tracks || []).filter((x) => lib.tracks.has(x) && !lib.trashedTrackIds?.has(x) && idAvail(x)); }
  if (src.startsWith('r:')) {
    const ar = lib.artists.get(norm(canonicalArtist(src.slice(2)))) || lib.artists.get(src.slice(2));
    return ar ? [...idsOfAlbums(ar.albums), ...ar.appears.flatMap((a) => a.tracks.filter((t) => trackAvail(t) && norm(primaryArtist(t.artist)) === ar.key).map((t) => t.id))] : [];
  }
  if (src.startsWith('g:')) return lib.genres.get(src.slice(2))?.tracks.filter(trackAvail).map((t) => t.id) || [];
  return [];
}
function recentView(smart) {
  const list = recentEntries();
  const ids = () => list.flatMap((e) => (e.kind === 'album' ? e.a.tracks.filter(trackAvail).map((t) => t.id) : sourceIds(e.from)));
  const head = add(`<div><h1 class="page-title">${esc(smart.name)}</h1>
    <p class="page-sub">${plural(list.length, 'item')}: albums, playlists and shuffles you’ve played</p><div class="toolbar"></div></div>`);
  const tb = head.querySelector('.toolbar');
  tb.append(playButtons(ids, { more: (b, all) => trackMenu(b, all, { title: smart.name }), source: 'p:recent' }));
  tb.append(h('<span class="spacer"></span>'));
  tb.append(viewSwitch('recent', 'albums'));
  if (!list.length) { add('<p class="page-sub">Albums and playlists show up here as you listen.</p>'); return; }
  const g = new VGrid(view, view, { count: list.length, render: (i) => entryCard(list[i]) });
  cleanups.push(() => g.destroy());
  scrollerFor((top) => g.indexAt(top), list.length, (i) => cap(ago(list[i].ts)));
}

function shelf(title, albums, href, action, note, badgeHTML = '') {
  if (!albums.length) return;
  const head = add(`<h2 class="section-title">${title?.html ? `<span>${title.html}</span>` : esc(title)}${badgeHTML}${href ? `<a href="${href}">See all</a>` : ''}${action ? `<button type="button">${icon('shuffle')}${esc(action.label)}</button>` : ''}${note ? `<span class="note">${esc(note)}</span>` : ''}</h2>`);
  if (action) head.querySelector('button').onclick = action.run;
  const s = add('<div class="shelf"></div>');
  for (const a of albums) s.append(a.nodeType ? a : albumCard(a));
  hydrateArt(s);
}

async function newPlaylist() {
  const name = await prompt('New playlist', '', 'Create playlist', 'Name');
  if (!name) return;
  const p = S.createPlaylist(name);
  location.hash = `#/playlist/${enc(p.id)}`;
}

function renderSidebar() {
  const nav = $('#navPlaylists');
  const pls = S.playlists();
  nav.innerHTML = `<a href="#/playlist/favorites">${icon(isPlaylistPinned('favorites') ? 'pin-fill' : 'heart')}<span>Favorites</span></a>` +
    pls.map((p) => `<a href="#/playlist/${enc(p.id)}">${icon(isPlaylistPinned(p.id) ? 'pin-fill' : 'playlist')}<span>${esc(p.name)}</span></a>`).join('');
  for (const a of $$('a', nav)) a.setAttribute('aria-current', a.getAttribute('href') === current ? 'page' : 'false');
}

function renderScan() {
  const s = lib.scan, el = $('#scanStatus');
  let html = '';
  if (s.phase === 'index') {
    html = 'Loading your library from Drive…<div class="meter"><i style="width:30%;animation:pulse 1.2s infinite"></i></div>';
    if (current === '#/home') route(true);
  } else if (s.phase === 'listing') {
    html = `Reading your music folder… ${s.listed?.files ? s.listed.files.toLocaleString() + ' files' : ''}<div class="meter"><i style="width:30%;animation:pulse 1.2s infinite"></i></div>`;
    if (!lib.tracks.size && current === '#/home') route(true);
  } else if (s.running) {
    const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
    html = `${s.paused ? 'Paused reading' : 'Reading'} song details, ${s.done.toLocaleString()} of ${s.total.toLocaleString()}
      <div class="meter"><i style="width:${pct}%"></i></div><button data-p>${s.paused ? 'Resume' : 'Pause'}</button>`;
  } else if (s.error) {
    html = `${esc(s.error)} <button data-r>Try again</button>`;
  }
  const q = offline.queue.length;
  if (q && (offline.running || offline.stopped)) {
    const why = offline.stopped === 'manual' || manualOffline() ? ', paused while Offline mode is on' : offline.stopped === 'auth' ? ', waiting for you to reconnect' : offline.stopped === 'network' || !networkOnline() ? ', waiting for a connection' : offline.stopped === 'full' ? ', device storage is full' : '';
    html += `<div style="margin-top:${html ? 10 : 0}px">Saving songs for offline, ${q.toLocaleString()} to go${why}</div>`;
  }
  el.innerHTML = html;
  const p = el.querySelector('[data-p]');
  if (p) p.onclick = () => { s.paused = !s.paused; renderScan(); };
  const r = el.querySelector('[data-r]');
  if (r) r.onclick = () => sync().catch((e) => toast(e.message));
}

function pinSignature() { return S.pinnedIds().join(',') + '|' + geniusGB(); }

function pinStatusText(pin) {
  if (isLocalMode()) return { text: 'Pinned on this browser (included when you export).' };
  const st = pinStatus(pin);
  if (!st) return { text: pinsReady() ? 'Pinned. This device will download it shortly.' : 'Pinned. Downloads start once your library has loaded.' };

  if (st.done) return { text: `Pinned. All ${plural(st.total, 'song')} are on this device.` };
  const why = manualOffline() ? ' Continues when Offline mode is turned off.' : offline.stopped === 'auth' ? ' Reconnect to Drive to continue.' : !networkOnline() ? ' Continues when you’re online.' : '';
  return { text: `Pinned. ${st.have} of ${plural(st.total, 'song')} on this device so far.${why}` };
}
function updatePinStatus(previewGB = null) {
  for (const el of view.querySelectorAll('[data-pin-status]')) {
    const r = pinStatusText(el.dataset.pinStatus);
    el.classList.toggle('warn', !!r.warn);
    el.innerHTML = `${icon('pin-fill')}<span>${esc(r.text)}</span>`;
  }
  const sm = view.querySelector('[data-smart-summary]');
  if (sm) {
    const x = currentGenius();
    const plan = currentPlan();
    const pinCount = S.pinnedIds().length;
    const pinnedPlannedBytes = plan.bytes || 0;
    const gb = typeof previewGB === 'number' && Number.isFinite(previewGB) ? previewGB : geniusGB();
    const budgetBytes = gb * 1024 ** 3;
    const fmtGB = (bytes) => (bytes / 1024 ** 3).toFixed(1);
    if (!lib.tracks.size) {
      sm.classList.remove('warn');
      sm.textContent = 'Albums appear here once your library has loaded.';
    } else if (geniusOn() && pinnedPlannedBytes >= budgetBytes) {
      sm.classList.add('warn');
      sm.innerHTML = `${icon('pin-fill')}<span>${esc(`${plural(pinCount, 'pin')} use ${fmtGB(pinnedPlannedBytes)} GB, which fills your ${gb.toFixed(1)} GB limit — Genius downloads has no room left. Raise the limit to add Genius albums.`)}</span>`;
    } else if (!geniusOn()) {
      sm.classList.remove('warn');
      const pinNote = pinCount ? `${plural(pinCount, 'pin')} (${fmtGB(pinnedPlannedBytes)} GB) kept offline · ` : '';
      sm.textContent = `${pinNote}Genius downloads off on this device.`;
    } else {
      const targetAlbums = x.albums.length;
      const targetTracks = [...x.want];
      const haveTracks = targetTracks.filter((id) => offline.ids.has(id));
      const geniusOnDeviceBytes = haveTracks.reduce((n, id) => n + (Number(lib.tracks.get(id)?.size) || 0), 0);
      const geniusPlannedBytes = x.bytes || 0;
      const geniusUsedBytes = haveTracks.length === targetTracks.length ? geniusPlannedBytes : geniusOnDeviceBytes;
      const combinedUsedBytes = pinnedPlannedBytes + geniusUsedBytes;
      const pinPart = pinCount ? `${fmtGB(pinnedPlannedBytes)} GB pinned + ` : '';
      const baseLine = `Using ${fmtGB(combinedUsedBytes)} of ${gb.toFixed(1)} GB (${pinPart}${fmtGB(geniusUsedBytes)} GB Genius · ${plural(targetAlbums, 'album')})`;
      const progressNote = haveTracks.length < targetTracks.length
        ? ` (${haveTracks.length.toLocaleString()} of ${plural(targetTracks.length, 'song')} downloaded so far · ${fmtGB(pinnedPlannedBytes + geniusPlannedBytes)} GB planned)`
        : '';
      sm.classList.remove('warn');
      sm.innerHTML = `${icon('download')}<span>${esc(baseLine + progressNote)}</span>`;
      storageInfo().then((st) => {
        if (!sm.isConnected || !geniusOn()) return;
        const maxInfo = computeGeniusMaxGB(st);
        const quotaNote = maxInfo.hasQuota
          ? ` · Browser ceiling: ${maxInfo.maxGB.toFixed(1)} GB (${fmtBytes(st.quota)} total quota, ${fmtBytes(maxInfo.otherUsedBytes)} used by app/other)`
          : '';
        if (st.quota > 0 && budgetBytes > maxInfo.availBytes + 0.5 * 1024 ** 3) {
          sm.classList.add('warn');
          const warnMsg = ` · Warning: ${gb.toFixed(1)} GB exceeds this browser’s available storage (${fmtBytes(maxInfo.availBytes)} free of ${fmtBytes(st.quota)} quota).`;
          sm.innerHTML = `${icon('download')}<span>${esc(baseLine + progressNote + warnMsg)}</span>`;
        } else if (quotaNote) {
          sm.innerHTML = `${icon('download')}<span>${esc(baseLine + progressNote + quotaNote)}</span>`;
        }
      });
    }
  }
}
