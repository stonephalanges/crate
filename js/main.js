import { CONFIG } from './config.js';
import { initAuth, authLoaded, wasSignedIn, hasToken, tokenStale, refreshing, requestToken, syncToken } from './auth.js';
import * as local from './local.js';
import { lib, loadCached, loadDefaultLibrary, sync, checkLibraryChanges, startTagScan, hasCachedTracksForGrantedFolders } from './library.js';
import { state, loadState, pull, flush, flushNow, lastSynced, localUnexportedChanges, localUnexportedPlays, hasSyncError, clearSyncError } from './state.js';
import { initPins, checkNudges } from './pins.js';
import { loadThumbs, pullLibrary, pullThumbs, startSharing } from './sharedindex.js';
import { loadOffline } from './extras.js';
import { restoreSession, persistNow, syncPlayerOnReconnect, isPlayingNow } from './player.js';
import { initViews, chooseAndScanLocalFolder, reconnectLocalFolder, allowFolderSavingNow, runLocalBackupExport, promptImportLocalBackup } from './views.js';
import { initPlayerUI } from './playerui.js';
import { $, on, toast, esc, ls, debounce, plural, isOfflineMode, manualOffline, networkOnline, setManualOffline, setNetworkOnline, isLocalMode, setAppMode, hasDirectoryPicker } from './util.js';
import { checkAccount, switchMode } from './account.js';
import { watchForUpdates, swUrl, syncNow, describeSync } from './tools.js';
import { ensureWorkerSession, canUseWorker, initDefaultPlays } from './worker.js';
import { syncWorkerReleases } from './releases.js';
import { initAccent } from './accent.js';
import { initM3U } from './m3u.js';

const SYNC_EVERY = 24 * 3600 * 1000;
const AUTH_WATCHDOG_MS = 30 * 1000;
const gate = $('#gate');
let afterAuthBusy = null;
let lastStatusKind = '';
let wasDisconnected = false;

function checkAuthStatus() {
  if (isLocalMode() || isOfflineMode()) return;
  if (wasSignedIn()) {
    if (!hasToken() && !syncToken()) {
      wasDisconnected = true;
      if (lastStatusKind !== 'auth') setStatus('auth');
    } else if (hasSyncError()) {
      wasDisconnected = true;
      if (lastStatusKind !== 'auth') setStatus('auth');
    } else if (hasToken() && lastStatusKind === 'auth') {
      setStatus('');
    }
  }
}

async function boot() {
  document.title = CONFIG.APP_NAME;
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register(swUrl(), { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) toast('Crate has been updated.', { action: 'Reload', onAction: () => location.reload(), ms: 12000 });
    });
  }
  await Promise.all([loadState(), loadOffline()]);
  const cached = await loadCached();
  if (!isLocalMode()) loadThumbs().catch(() => {});
  else {
    await local.loadSavedHandle();
    await loadDefaultLibrary();
    initDefaultPlays().catch(() => {});
  }
  initAccent();
  initViews();
  initPlayerUI();
  initPins();
  // Gentle nudges: a milestone in your digging progress, or your goal reached.
  const nudge = debounce(checkNudges, 700);
  on('state', nudge);
  on('library', nudge);
  // Keep the Worker watch list in sync when the library or artist merges change in Drive mode.
  const syncWatchSoon = debounce(() => {
    if (!isLocalMode() && !isOfflineMode() && canUseWorker()) {
      syncWorkerReleases().catch(() => {});
    }
  }, 5000);
  on('library', syncWatchSoon);
  initM3U();
  await restoreSession();
  watchForUpdates();

  // Warn before closing a borrowed or guest window in Local mode when plays or edits haven't been exported yet.
  addEventListener('beforeunload', (e) => {
    if (isLocalMode() && localUnexportedChanges() > 0) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  bindGateButtons();

  // ── Local mode startup: no Google or Drive calls ──
  if (isLocalMode()) {
    navigator.storage?.persist?.().catch(() => {});
    on('local-perm', () => setStatus());
    on('state', () => setStatus());
    const saveLocalSession = () => { persistNow(); flush(); };
    addEventListener('pagehide', saveLocalSession);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') saveLocalSession();
    });
    const handle = local.getRootHandle();
    if (!lib.tracks.size && !cached && !handle) {
      showGate();
      if (!hasDirectoryPicker()) {
        gateError('Local mode folders need Chrome or Edge on a computer, or tap Preview to listen to the built-in library.');
      }
      setStatus();
      return;
    }
    hideGate();
    setStatus();
    if (local.allRootsGranted()) {
      if (!hasCachedTracksForGrantedFolders()) {
        syncNow().then((r) => {
          if (r && r.added && r.added < r.total) toast(`${r.added.toLocaleString()} new ${r.added === 1 ? 'song' : 'songs'} in your library`);
        }).catch(() => startTagScan());
      } else {
        startTagScan();
      }
    }
    return;
  }

  // ── Google Drive mode startup ──
  const notice = ls.get('notice', null);
  if (notice) {
    ls.del('notice');
    $('#gateNote').textContent = notice === 'switched'
      ? 'A different Google account signed in, so Crate cleared the previous account’s music and downloads from this device. Sign in to continue.'
      : 'You’re signed out. Crate removed your library and downloads from this device. Your playlists, favorites and pins are safe in your Drive.';
  }
  const configured = !/PASTE_YOUR_CLIENT_ID/.test(CONFIG.CLIENT_ID);
  if (!cached && !wasSignedIn()) showGate();
  if (!configured) {
    showGate();
    gateError('Crate is not set up for Google Drive yet (add your Google OAuth Client ID to js/config.js), or choose “Use a folder on this computer” above.');
    $('#signinBtn').disabled = true;
    return;
  }

  const loaded = await initAuth();
  if (!loaded) {
    if (!cached) { showGate(); gateError(navigator.onLine ? 'Google sign-in could not load. Check that nothing is blocking accounts.google.com, or use a folder on this computer.' : 'You are offline. Connect to the internet or use a folder on this computer.'); }
    else setStatus('offline');
  }

  // Tokens last an hour and the popup needs a click, so refresh on interaction.
  const onGesture = (e) => {
    if (isLocalMode() || isOfflineMode() || !authLoaded() || !wasSignedIn() || refreshing() || !tokenStale()) return;
    if (e.target?.closest?.('#signinBtn, #localModeBtn, #offlineToggle, #reconnect, [data-worker-reconnect], #barTrack, #queueBtn, #lyricsBtn')) return;
    if (!hasToken()) wasDisconnected = true;
    requestToken().then(afterAuth).catch((err) => {
      setStatus('auth');
      if (/blocked/i.test(err.message)) toast(err.message);
    });
  };
  document.addEventListener('click', onGesture, true);
  document.addEventListener('keydown', onGesture, true);

  on('auth-needed', () => {
    if (isLocalMode()) return;
    if (wasSignedIn()) wasDisconnected = true;
    if (!isOfflineMode() && lastStatusKind !== 'auth') setStatus('auth');
  });
  on('sync-status', (d) => {
    if (isLocalMode() || isOfflineMode()) return;
    if (!d?.ok) {
      if (wasSignedIn()) wasDisconnected = true;
      if (lastStatusKind !== 'auth') setStatus('auth');
    } else if (hasToken()) {
      setStatus('');
    }
  });
  on('auth', (d) => {
    if (isLocalMode()) return;
    if (d?.signedIn) clearSyncError();
    setStatus('');
    if (d?.signedIn) afterAuth();
  });
  on('offlinemode', () => {
    if (isLocalMode()) return;
    if (isOfflineMode()) {
      if (wasSignedIn() && !hasToken()) wasDisconnected = true;
      setStatus('offline');
    } else {
      if (!authLoaded()) initAuth().catch(() => {});
      if (wasSignedIn()) {
        if (!hasToken()) syncToken();
        if (hasToken()) {
          setStatus('');
          afterAuth();
        } else {
          setStatus('auth');
        }
      } else {
        setStatus(cached ? 'signin' : '');
      }
    }
  });
  addEventListener('online', () => {
    if (!isLocalMode() && !isOfflineMode()) {
      if (wasSignedIn() && !hasToken()) syncToken();
      setStatus(wasSignedIn() && !hasToken() ? 'auth' : !wasSignedIn() && cached ? 'signin' : '');
    }
  });
  addEventListener('offline', () => { if (!isLocalMode()) setStatus('offline'); });
  if (wasSignedIn() && !hasToken()) wasDisconnected = true;
  if (isOfflineMode()) setStatus('offline');
  else if (wasSignedIn() && !hasToken()) setStatus('auth');
  else if (!wasSignedIn() && cached) setStatus('signin');
  else setStatus('');
  on('worker-reconnect', async () => {
    if (isLocalMode() || isOfflineMode()) return;
    if (hasToken() && !tokenStale()) {
      await afterAuth();
      return;
    }
    if (refreshing()) return;
    if (!authLoaded()) await initAuth();
    requestToken({ consent: !wasSignedIn() }).then(afterAuth).catch((e) => {
      setStatus('auth');
      toast(e.message);
    });
  });
  // A saved sign-in that's still good (reopened or reloaded within the hour): carry on without asking.
  if (!isOfflineMode() && wasSignedIn() && hasToken()) {
    afterAuth();
  } else if (!isOfflineMode() && wasSignedIn() && canUseWorker()) {
    // Google token expired, but the 90-day Worker session can still sync state and new releases in the background.
    await ensureWorkerSession().catch(() => false);
    pull().catch(() => {});
    syncWorkerReleases().catch(() => {});
  }

  // Light watchdog interval (~30 s) as a safety net so an expired token always flips the top bar to 'auth'
  // without opening any sign-in popup.
  setInterval(checkAuthStatus, AUTH_WATCHDOG_MS);

  // Keep synced state and the play position safe when the tab goes away, and check token status on return.
  const save = () => { persistNow(); flush(); };
  addEventListener('pagehide', save);
  addEventListener('focus', () => { if (!isLocalMode()) checkAuthStatus(); });
  addEventListener('pageshow', () => { if (!isLocalMode()) checkAuthStatus(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') save();
    else if (!isLocalMode()) {
      if (!manualOffline() && !networkOnline() && navigator.onLine) setNetworkOnline(true);
      checkAuthStatus();
      if (!isOfflineMode() && hasToken()) {
        if (Date.now() - lastSynced() > 60_000) pull().catch(() => {});
        if (lib.tracks.size && Date.now() - lib.lastSync <= SYNC_EVERY && !lib.scan.phase) {
          checkLibraryChanges().catch(() => {});
        }
      }
      if (!isOfflineMode() && canUseWorker()) {
        if (!hasToken() && Date.now() - lastSynced() > 60_000) pull().catch(() => {});
        syncWorkerReleases().catch(() => {});
      }
    }
  });
  // Pick up pins, playlists, favorites, and new Drive music every 90 seconds while visible or playing.
  setInterval(() => {
    if (!isLocalMode() && !isOfflineMode() && (hasToken() || canUseWorker()) && (document.visibilityState === 'visible' || isPlayingNow())) {
      if (Date.now() - lastSynced() >= 10_000) pull().catch(() => {});
      if (hasToken() && lib.tracks.size && Date.now() - lib.lastSync <= SYNC_EVERY && !lib.scan.phase) {
        checkLibraryChanges().catch(() => {});
      }
    }
  }, 90 * 1000);
  setInterval(() => { if (!isLocalMode() && !isOfflineMode() && hasToken() && Date.now() - lib.lastSync > SYNC_EVERY && !lib.scan.phase) sync().catch(() => {}); }, 10 * 60 * 1000);
}

function bindGateButtons() {
  const signinBtn = $('#signinBtn');
  const localBtn = $('#localModeBtn');
  const previewBtn = $('#previewBtn');
  const importBtn = $('#localImportGateBtn');
  if (previewBtn) {
    previewBtn.onclick = async () => {
      $('#gateNote').classList.remove('err');
      ls.set('includeDefaultLibrary', true);
      if (!isLocalMode()) {
        setAppMode('local');
        location.hash = '#/home';
        location.reload();
        return;
      }
      await loadDefaultLibrary({ forceFetch: true });
      initDefaultPlays().catch(() => {});
      hideGate();
      setStatus();
      location.hash = '#/home';
    };
  }
  if (signinBtn) {
    signinBtn.onclick = async () => {
      $('#gateNote').classList.remove('err');
      if (isLocalMode()) {
        switchMode('drive');
        return;
      }
      if (manualOffline()) setManualOffline(false);
      if (!authLoaded()) await initAuth();
      try {
        await requestToken({ consent: !wasSignedIn() });
        hideGate();
        afterAuth();
      } catch (e) { gateError(e.message); }
    };
  }
  if (localBtn) {
    localBtn.onclick = async () => {
      $('#gateNote').classList.remove('err');
      if (!hasDirectoryPicker()) {
        gateError('Local mode needs Chrome or Edge on a computer.');
        return;
      }
      if (!isLocalMode()) {
        // Switch to the local database first, then pick the directory right away if still in this gesture,
        // or reload into local mode.
        setAppMode('local');
        try {
          await local.pickDirectory();
          location.hash = '#/home';
          location.reload();
          return;
        } catch (e) {
          gateError(e.message);
          return;
        }
      }
      const ok = await chooseAndScanLocalFolder();
      if (ok) {
        hideGate();
        setStatus();
      }
    };
  }
  if (importBtn) {
    importBtn.onclick = async () => {
      $('#gateNote').classList.remove('err');
      if (!hasDirectoryPicker()) {
        gateError('Local mode needs Chrome or Edge on a computer.');
        return;
      }
      if (!isLocalMode()) {
        setAppMode('local');
        location.hash = '#/home';
        location.reload();
        return;
      }
      await promptImportLocalBackup({
        onDone: () => {
          hideGate();
          setStatus();
        },
      });
    };
  }
  if (isLocalMode() && importBtn) importBtn.hidden = false;
}

async function afterAuth() {
  if (isLocalMode() || isOfflineMode() || !hasToken()) return;
  setStatus('');
  if (afterAuthBusy) return afterAuthBusy;
  const reconnected = wasDisconnected;
  wasDisconnected = false;
  afterAuthBusy = (async () => {
    // Make sure this is the same Google account as before, before syncing anything.
    if (!(await checkAccount().catch(() => true))) return;
    if (!hasToken() || isOfflineMode()) {
      if (!hasToken()) wasDisconnected = true;
      if (!isOfflineMode()) setStatus('auth');
      return;
    }
    let pullOk = true;
    await pull().catch((e) => {
      pullOk = false;
      console.warn('State sync failed', e);
    });
    if (!hasToken() || isOfflineMode()) {
      wasDisconnected = true;
      if (!isOfflineMode()) setStatus('auth');
      return;
    }
    if (!pullOk) {
      wasDisconnected = true;
      setStatus('auth');
    } else {
      if (reconnected) syncPlayerOnReconnect();
      if (state.dirty) await flushNow().catch(() => {});
      setStatus(hasToken() && !hasSyncError() ? '' : 'auth');
    }
    // Load what your other devices already worked out before scanning anything.
    try { await pullLibrary(); } catch (e) { console.warn('Shared library', e?.message || e); }
    pullThumbs().catch(() => {});
    startSharing();
    const stale = !lib.tracks.size || Date.now() - lib.lastSync > SYNC_EVERY;
    if (stale) {
      if (!lib.scan.phase) {
        try {
          const r = await sync();
          if (r && lib.lastSync && r.added && r.added < r.total) toast(`${r.added.toLocaleString()} new ${r.added === 1 ? 'song' : 'songs'} in your library`);
        } catch (e) {
          if (e.name !== 'AuthError') toast(e.message, { ms: 8000 });
        }
      }
    } else {
      startTagScan();
      checkLibraryChanges({ force: reconnected }).catch(() => {});
    }
    syncWorkerReleases().catch(() => {});
  })().finally(() => { afterAuthBusy = null; });
  return afterAuthBusy;
}

function setStatus(kind = lastStatusKind) {
  lastStatusKind = kind;
  const el = $('#topStatus');
  if (!el) return;
  if (isLocalMode()) {
    const perm = local.localPermState();
    const roots = local.getRoots();
    const ungranted = roots.filter((r) => r.perm !== 'granted');
    const needWrite = local.needsWritePermission();
    const unexpPlays = localUnexportedPlays();
    const unexpChanges = localUnexportedChanges();
    el.classList.toggle('has-offline', ungranted.length > 0 || needWrite || !roots.length || unexpChanges > 0);
    let html = '';
    if (!roots.length && hasDirectoryPicker()) {
      html += `<button class="btn primary" id="localPickTop" type="button">Choose your music folder</button>`;
    } else if (ungranted.length > 0) {
      const label = `Allow access to “${ungranted[0].name}”${ungranted.length > 1 ? ` (${ungranted.length})` : ''}`;
      html += `<button class="btn primary" id="localGrantTop" type="button">${esc(label)}</button>`;
    } else if (needWrite) {
      html += `<button class="btn primary" id="localAllowSaveTop" type="button" title="Grant permission to save your listening history in ${esc(local.getSaveRoot()?.name || 'your music folder')}">Allow saving</button>`;
    }
    if (unexpChanges > 0) {
      const label = unexpPlays > 0 ? `Export backup (${plural(unexpPlays, 'new play')})` : 'Export backup';
      html += `<button class="chip offline-chip" id="localExportTop" type="button" title="Download crate-local-YYYY-MM-DD.json with your latest plays and playlists"><svg><use href="#i-download"/></svg><span>${esc(label)}</span></button>`;
    } else if (perm === 'granted' && roots.length && !needWrite) {
      const folderChip = roots.length === 1 ? roots[0].name : `${roots.length} folders`;
      html += `<a class="chip offline-chip" href="#/settings" title="Local mode folders: ${esc(local.summaryRootName())}"><svg><use href="#i-folder"/></svg><span>${esc(folderChip)}</span></a>`;
    }
    el.innerHTML = html;
    const grantBtn = $('#localGrantTop');
    if (grantBtn) grantBtn.onclick = () => reconnectLocalFolder();
    const saveBtn = $('#localAllowSaveTop');
    if (saveBtn) saveBtn.onclick = () => allowFolderSavingNow();
    const pickBtn = $('#localPickTop');
    if (pickBtn) pickBtn.onclick = () => chooseAndScanLocalFolder();
    const expBtn = $('#localExportTop');
    if (expBtn) expBtn.onclick = () => runLocalBackupExport();
    return;
  }
  const off = isOfflineMode();
  const net = networkOnline();
  const man = manualOffline();
  const showAuth = !off && wasSignedIn() && (kind === 'auth' || !hasToken() || hasSyncError());
  if (showAuth) {
    lastStatusKind = 'auth';
    wasDisconnected = true;
  }
  const showSync = !off && wasSignedIn() && !showAuth;
  const showSignin = !off && !wasSignedIn() && kind === 'signin';
  el.classList.toggle('has-offline', off || showAuth || showSync || showSignin);
  const chipLabel = !net ? 'Offline — No connection' : man ? 'Offline mode' : 'Offline';
  const chipTitle = !net
    ? 'Offline — No connection. Tap to retry or manage offline mode.'
    : man
      ? 'Offline mode is on (switched on by you). Tap to go back online.'
      : 'Turn on offline mode (only show and play downloaded music)';
  const chipHTML = `<button class="chip offline-chip" id="offlineToggle" type="button" aria-pressed="${off}" title="${esc(chipTitle)}"><svg><use href="#i-offline"/></svg><span>${esc(chipLabel)}</span></button>`;
  const authTitle = 'Sync paused. Tap to reconnect to Google Drive.';
  const authChipHTML = `<button class="chip offline-chip sync-off-chip" id="reconnect" type="button" title="${esc(authTitle)}" aria-label="${esc(authTitle)}"><svg><use href="#i-unplugged"/></svg><span>Sync off</span></button>`;
  const syncOkTitle = 'Synced with Google Drive. Tap to check for updates, hold for a full sync.';
  const syncOkChipHTML = `<button class="chip offline-chip sync-ok-chip" id="reconnect" type="button" title="${esc(syncOkTitle)}" aria-label="${esc(syncOkTitle)}"><svg><use href="#i-plugged"/></svg><span>Synced</span></button>`;
  if (off) {
    el.innerHTML = chipHTML;
  } else if (showAuth) {
    el.innerHTML = `${chipHTML}${authChipHTML}`;
    $('#reconnect').onclick = async () => {
      if (!authLoaded()) await initAuth();
      if (!hasToken() || tokenStale()) {
        requestToken().then(afterAuth).catch((e) => {
          setStatus('auth');
          toast(e.message);
        });
      } else {
        clearSyncError();
        afterAuth();
      }
    };
  } else if (showSync) {
    el.innerHTML = `${chipHTML}${syncOkChipHTML}`;
    const runConnectedSyncTap = async () => {
      const stale = !lib.tracks.size || Date.now() - lib.lastSync > SYNC_EVERY;
      const libTask = stale
        ? (!lib.scan.phase ? sync() : Promise.resolve(null))
        : checkLibraryChanges({ force: true });
      const [, r] = await Promise.all([
        pull().then(() => { if (state.dirty) return flushNow(); }),
        libTask.catch(() => null),
      ]);
      pullLibrary().catch(() => {});
      if (!hasSyncError()) {
        if (r && r.added > 0) toast(`Found ${plural(r.added, 'new song')}`);
        else toast('Library up to date');
      }
    };
    const recBtn = $('#reconnect');
    let lpTimer = 0, lpFired = false;
    const clearLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; } };
    recBtn.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      lpFired = false;
      clearLp();
      lpTimer = setTimeout(() => {
        lpTimer = 0;
        lpFired = true;
        toast('Running full sync…');
        syncNow().then((r) => toast(describeSync(r))).catch((err) => toast(err?.name === 'AuthError' ? 'Reconnect to Google Drive, then try again.' : (err?.message || 'Sync failed')));
      }, 600);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) recBtn.addEventListener(ev, clearLp);
    recBtn.oncontextmenu = (e) => e.preventDefault();
    recBtn.onclick = async () => {
      if (lpFired) { lpFired = false; return; }
      if (!authLoaded()) await initAuth();
      if (!hasToken() || tokenStale()) {
        requestToken().then(async () => {
          await afterAuth();
          await runConnectedSyncTap();
        }).catch((e) => {
          setStatus('auth');
          toast(e.message);
        });
      } else {
        runConnectedSyncTap().catch(() => {
          setStatus('auth');
        });
      }
    };
  } else if (showSignin) {
    el.innerHTML = `${chipHTML}<button class="btn primary" id="reconnect">Sign in with Google</button>`;
    $('#reconnect').onclick = async () => {
      if (!authLoaded()) await initAuth();
      requestToken({ consent: true }).then(afterAuth).catch((e) => toast(e.message));
    };
  } else {
    el.innerHTML = chipHTML;
  }
  const toggleBtn = $('#offlineToggle');
  if (toggleBtn) {
    toggleBtn.onclick = () => {
      if (manualOffline()) {
        setManualOffline(false);
        toast(networkOnline() ? 'Offline mode off' : 'Manual offline mode off — waiting for a connection');
      } else if (!networkOnline()) {
        if (navigator.onLine) {
          setNetworkOnline(true);
          toast('Checking connection…');
        } else {
          setManualOffline(true);
          toast('Offline mode kept on until you turn it off');
        }
      } else {
        setManualOffline(true);
        toast('Offline mode on. Showing downloaded music only.');
      }
    };
  }
}

function showGate() { gate.hidden = false; }
function hideGate() { gate.hidden = true; }
function gateError(msg) { const n = $('#gateNote'); n.textContent = msg; n.classList.add('err'); }

boot().catch((e) => {
  console.error(e);
  document.body.insertAdjacentHTML('beforeend', `<div class="gate"><div class="gate-inner"><h1 class="gate-logo">Crate</h1><p class="gate-note err">Crate could not start: ${esc(e.message)}</p></div></div>`);
});
