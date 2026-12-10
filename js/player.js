import { lib, setDuration, artFor, artCached, tagsFromBlob } from './library.js';
import * as drive from './drive.js';
import * as local from './local.js';
import { LocalDriveError } from './local.js';
import { AuthError, getToken } from './auth.js';
import { idb } from './db.js';
import { offlineBlob, mimeFor, offline, setBlobSource } from './extras.js';
import { state, recordPlay, updatePlayEvent, recordPlayEvent, saveShuffle, savedShuffle, setNowPlaying, setNowPlayingPlaying, syncPausedNowPlaying, isThisDeviceActive, elsewherePlaying, pendingRequests, markRequestsApplied, ackRequest, isTrackTrashed, selectedDeck, setSelectedDeck, otherDeck, normalizeDeckId, deckName, deckNowPlaying, deckStatusInfo } from './state.js';
import { albumHistoryId, firstPlayInfo, setUpNextSource, UP_NEXT } from './pins.js';
import { emit, on, ls, isIOS, shuffled, toast, debounce, throttle, plural, isOfflineMode, isLocalMode } from './util.js';
import { buildRound, buildCoolRound, ROUND_SIZE, ROUND_LOW } from './rounds.js';

export const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_PRESETS = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  'Treble boost': [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  Vocal: [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  Loudness: [5, 4, 1, 0, -1, 0, 0, 1, 4, 5],
  Rock: [4, 3, 2, 0, -1, -1, 1, 2, 3, 4],
  Jazz: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  Classical: [4, 3, 2, 1, 0, 0, 0, 1, 2, 3],
  Electronic: [5, 4, 1, 0, -2, 1, 0, 1, 4, 5],
  'Hip-hop': [5, 4, 1, 2, -1, -1, 1, 0, 1, 2],
  'Late night': [-3, -2, 0, 1, 2, 2, 1, 0, -2, -4],
};

export const P = {
  queue: [], original: null, pos: -1, shuffle: ls.get('shuffle', false), repeat: ls.get('repeat', 'off'),
  volume: ls.get('volume', 1), muted: false, rate: 1,
  crossfade: ls.get('crossfade', 0), effects: ls.get('effects', !isIOS), preload: ls.get('preload', true),
  autoplay: ls.get('autoplay', false), endless: false, roundPool: '', roundNote: '', roundAt: -1, rounds: [],
  playing: false, loading: false, loadPct: 0, current: null, restoreAt: 0, keeping: false,
  source: 'album',      // where the queue was started from: 'album', 'p:<id>', 'r:<artist>', 'g:<genre>' or 'lib'
  picked: new Set(),    // songs added with Play next / Add to Now playing count as their own album
  sleepAt: 0, sleepEnd: false,
  eq: ls.get('eq', { on: false, preamp: 0, bands: EQ_PRESETS.Flat.slice(), preset: 'Flat' }),
};
export const canSetVolume = !isIOS;
export const isPlayingNow = () => !!P.playing;

// ── Two-Deck state & session management ──
// `activeDeck` is the deck currently loaded into `P` (and connected to els[0]/els[1]).
// When nothing is playing on this device, switching `selectedDeck()` immediately switches `activeDeck`
// so `P` is always the selected deck. If `activeDeck` is actively playing audio when you switch
// `selectedDeck()` to inspect the other deck, `activeDeck` keeps playing in the background while
// `deckSessions[selectedDeck()]` holds the other deck's queue; starting playback on the selected deck
// cleanly pauses the old `activeDeck` in place and switches `activeDeck` to `selectedDeck()`.
function emptyDeckSession() {
  return {
    queue: [],
    original: null,
    pos: -1,
    t: 0,
    shuffle: false,
    repeat: 'off',
    source: 'album',
    picked: [],
    endless: false,
    roundPool: '',
    roundNote: '',
    roundAt: -1,
    rounds: [],
    syncedNowPlayingId: null,
    syncedNowPlayingPlaying: false,
    mirroredT: 0,
  };
}
let activeDeck = isLocalMode() ? 'a' : normalizeDeckId(ls.get('playingDeck', selectedDeck()));
const deckSessions = {
  a: emptyDeckSession(),
  b: emptyDeckSession(),
};
export const playingDeck = () => (isLocalMode() ? 'a' : activeDeck);
export const isViewingOtherDeck = () => !isLocalMode() && selectedDeck() !== playingDeck();

function isIdTrashed(id, extraSet = null) {
  if (!id) return false;
  if (extraSet && extraSet.has(id)) return true;
  if (lib.trashedTrackIds?.has(id)) return true;
  const t = lib.tracks.get(id);
  if (t?.trashed) return true;
  return isTrackTrashed(id);
}

// Half a second of silence, looped while the next song loads with the screen
// off, so the phone doesn't decide the page has stopped playing and suspend it.
const SILENCE = (() => {
  const n = 4000, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) b[o + i] = t.charCodeAt(i); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  str(36, 'data'); v.setUint32(40, n, true); b.fill(128, 44);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
})();
const els = [new Audio(), new Audio()];
let A = 0;
const fadeK = [1, 1];
els.forEach((a) => { a.preload = 'auto'; a.setAttribute('playsinline', ''); });

// ── Web Audio graph (EQ + visualiser) ──
let ctx = null, gains = null, analyser = null, filters = [], preamp = null;
let engineSuspendedWhilePlaying = false, resumeTimer = 0;
export const getAnalyser = () => analyser;
function resumeEngine(why = '') {
  if (!ctx || ctx.state === 'running') return Promise.resolve(true);
  return Promise.resolve(ctx.resume?.()).then(() => {
    clearTimeout(resumeTimer);
    if (ctx.state === 'running' && engineSuspendedWhilePlaying) {
      engineSuspendedWhilePlaying = false;
      if (P.playing && !els[A].paused && !els[A].dataset.silent && !reKicking) {
        reKickAudio('audio engine resumed while playing');
      }
    }
    return ctx.state === 'running';
  }).catch((e) => {
    return false;
  });
}
function ensureGraph() {
  if (ctx || !P.effects) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    ctx = new AC();
    ctx.onstatechange = () => {
      if (ctx.state !== 'running') {
        if (P.playing || (!els[A].paused && !els[A].dataset.silent)) {
          engineSuspendedWhilePlaying = true;
          resumeEngine('stopped while music was playing');
          clearTimeout(resumeTimer);
          resumeTimer = setTimeout(() => {
            if (ctx && ctx.state !== 'running' && (P.playing || !els[A].paused)) resumeEngine('retry');
          }, 450);
        }
      } else if (engineSuspendedWhilePlaying) {
        engineSuspendedWhilePlaying = false;
        if (P.playing && !els[A].paused && !els[A].dataset.silent && !reKicking) {
          reKickAudio('audio engine running again');
        }
      }
    };
    preamp = ctx.createGain();
    filters = EQ_FREQS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0;
      return b;
    });
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.78;
    gains = els.map((el) => { const s = ctx.createMediaElementSource(el); const g = ctx.createGain(); s.connect(g); g.connect(preamp); return g; });
    let n = preamp;
    for (const f of filters) { n.connect(f); n = f; }
    n.connect(analyser);
    analyser.connect(ctx.destination);
    applyEq(); applyVolumes();
  } catch (e) { console.warn('Audio effects unavailable', e); ctx = null; gains = null; analyser = null; }
}
export function applyEq() {
  ls.set('eq', P.eq);
  if (!ctx) return;
  const on = P.eq.on;
  filters.forEach((f, i) => f.gain.setTargetAtTime(on ? P.eq.bands[i] : 0, ctx.currentTime, 0.02));
  preamp.gain.setTargetAtTime(on ? 10 ** (P.eq.preamp / 20) : 1, ctx.currentTime, 0.02);
}
export const effectsActive = () => !!ctx;

function setElVol(i, k) { fadeK[i] = k; applyVolumes(); }
function applyVolumes() {
  const master = P.muted ? 0 : P.volume;
  els.forEach((el, i) => {
    const v = Math.max(0, Math.min(1, master * fadeK[i]));
    if (gains) { el.volume = 1; gains[i].gain.value = v; } else el.volume = v;
  });
}
export function setVolume(v) { P.volume = Math.max(0, Math.min(1, v)); P.muted = false; ls.set('volume', P.volume); applyVolumes(); emit('volume', P); }
export function toggleMute() { P.muted = !P.muted; applyVolumes(); emit('volume', P); }

// ── Fetching audio (with small in-memory cache) ──
const blobs = new Map();
let fgReads = 0, bgLocalReads = 0;
const isTrackReadyLocally = (id) => offline.ids.has(id) || !!blobs.get(id)?.url;
function fetchTrack(t, fg) {
  let e = blobs.get(t.id);
  if (e) {
    blobs.delete(t.id); blobs.set(t.id, e);
    if (fg && !e.url) {
      fgReads++; lib.busy = true;
      return e.p.finally(() => { fgReads--; lib.busy = fgReads > 0; });
    }
    return e.p;
  }
  e = { ctrl: new AbortController(), url: null, blob: null };
  e.p = (async () => {
    let blob = isLocalMode() ? null : await offlineBlob(t.id);
    if (!blob) {
      const localMode = isLocalMode();
      if (fg) { fgReads++; lib.busy = true; }
      else if (localMode) { bgLocalReads++; lib.preloadBusy = true; }
      try {
        const onProg = (l, tot) => { if (P.current?.id === t.id && P.loading) { P.loadPct = tot ? l / tot : 0; emitLoading(); } };
        blob = localMode
          ? await local.readFileBlob(t.id, { signal: e.ctrl.signal, onProgress: onProg, type: mimeFor(t.ext) })
          : await drive.media(t.id, {
              signal: e.ctrl.signal, type: mimeFor(t.ext),
              onProgress: onProg,
            });
      } finally {
        if (fg) { fgReads--; lib.busy = fgReads > 0; }
        else if (localMode) { bgLocalReads--; lib.preloadBusy = bgLocalReads > 0; }
      }
    }
    e.blob = blob;
    e.url = URL.createObjectURL(blob);
    return e;
  })();
  e.p.catch(() => blobs.delete(t.id));
  blobs.set(t.id, e);
  trimCache();
  return e.p;
}
const emitLoading = throttle(() => emit('loading', P), 150);
function trimCache() {
  const keep = new Set([P.queue[P.pos], P.queue[P.pos + 1], P.queue[P.pos - 1], els[1 - A].dataset.id, els[A].dataset.id, ...ahead]);
  for (const [id, e] of blobs) {
    if (blobs.size <= 5 + ahead.size) break;
    if (keep.has(id)) continue;
    e.ctrl.abort();
    if (e.url) URL.revokeObjectURL(e.url);
    blobs.delete(id);
  }
}
export const currentBlob = () => blobs.get(P.current?.id)?.blob || null;
setBlobSource((id) => blobs.get(id)?.blob || null);

// ── Core playback ──
let seq = 0, listened = 0, counted = false, lastT = 0, errors = 0, fade = null, currentEventId = null, eventFinalized = false;
// The last track id and playing state this device told Drive about, so a plain timeupdate or
// re-seat of the same song doesn't re-sync — only an actual change of track, regaining active
// status, or resuming from pause (when playing changed from false to true) does.
let syncedNowPlayingId = null;
let syncedNowPlayingPlaying = false;
function markPausedActive(d = playingDeck()) {
  if (isThisDeviceActive(d)) {
    if (d === playingDeck()) {
      syncedNowPlayingPlaying = false;
    } else if (deckSessions[d]) {
      deckSessions[d].syncedNowPlayingPlaying = false;
    }
    setNowPlayingPlaying(false, d);
  }
}
const syncPausedQueueSoon = debounce(() => {
  const d = playingDeck();
  if (P.playing || P.loading || !isThisDeviceActive(d) || !P.current || P.pos < 0 || !P.queue.length) return;
  syncedNowPlayingId = P.current.id;
  syncedNowPlayingPlaying = false;
  syncPausedNowPlaying(P.queue, P.pos, P.source, d, { endless: !!P.endless, pool: P.roundPool || '' });
}, 1200);
const syncPausedOtherDeckSoon = debounce(() => {
  const other = otherDeck(playingDeck());
  const s = deckSessions[other];
  if (!s || !isThisDeviceActive(other) || s.pos < 0 || !s.queue?.length) return;
  s.syncedNowPlayingId = s.queue[s.pos] || null;
  s.syncedNowPlayingPlaying = false;
  syncPausedNowPlaying(s.queue, s.pos, s.source || 'album', other, { endless: !!s.endless, pool: s.roundPool || '' });
}, 1200);

// Runs after pull() on a real reconnect so isThisDeviceActive() and elsewherePlaying()
// already reflect Drive. Re-publishes now-playing state only when this device is still
// the active player, and refreshes preloads without interrupting current playback.
export function syncPlayerOnReconnect() {
  if (isLocalMode() || isOfflineMode()) return;
  const d = playingDeck();
  if (P.current && P.pos >= 0 && P.queue.length) {
    const np = deckNowPlaying(d);
    const sameQueue = np?.queue?.length === P.queue.length && np.queue.every((id, i) => id === P.queue[i]);
    const sameEndless = !!np?.endless === !!P.endless && (np?.pool || '') === (P.roundPool || '');
    if (P.playing && (isThisDeviceActive(d) || !elsewherePlaying(d))) {
      syncedNowPlayingId = P.current.id;
      syncedNowPlayingPlaying = true;
      if (!isThisDeviceActive(d) || !sameQueue || np.pos !== P.pos || np.source !== P.source || !np.playing || !sameEndless) {
        setNowPlaying(P.queue, P.pos, P.source, true, d, { endless: !!P.endless, pool: P.roundPool || '' });
      }
    } else if (!P.playing && !P.loading && isThisDeviceActive(d)) {
      syncPausedQueueSoon.cancel?.();
      if (!sameQueue || np.pos !== P.pos || np.source !== P.source || np.playing || !sameEndless) {
        syncedNowPlayingId = P.current.id;
        syncedNowPlayingPlaying = false;
        setNowPlaying(P.queue, P.pos, P.source, false, d, { endless: !!P.endless, pool: P.roundPool || '' });
      }
    }
  }
  if (P.current && (P.playing || isThisDeviceActive(d))) {
    preloadNext();
    if (document.hidden) lookahead();
  }
}
const albumYearOf = (t) => (t ? (lib.albums.get(t.akey) || lib.trashedAlbums?.get(t.akey))?.year || t.year || 0 : 0);
function finalizeCurrentPlay() {
  if (eventFinalized || !P.current) return;
  eventFinalized = true;
  const secs = Math.round(listened);
  if (counted && currentEventId) {
    updatePlayEvent(currentEventId, secs);
  } else if (!counted && secs >= 1) {
    recordPlayEvent({
      trackId: P.current.id,
      from: playedFrom(P.current),
      listened: secs,
      counted: false,
      track: P.current,
      albumYear: albumYearOf(P.current),
    });
  }
  currentEventId = null;
}
function resetPlayTracking(at = 0) {
  listened = 0; counted = false; currentEventId = null; eventFinalized = false; lastT = at;
}

async function startAt(pos, { autoplay = true, at = 0 } = {}) {
  const id = P.queue[pos];
  const t = lib.tracks.get(id);
  const sameHandover = at > 0 && P.current?.id === id;
  if (!t || (isIdTrashed(id) && !sameHandover)) {
    if (pos + 1 < P.queue.length) return startAt(pos + 1, { autoplay });
    return;
  }
  if (isOfflineMode() && !isTrackReadyLocally(t.id)) {
    const j = autoplay ? nextPlayable(pos) : -1;
    if (j >= 0) return startAt(j, { autoplay });
    toast('This song is not downloaded for offline listening.');
    return;
  }
  if (!sameHandover) finalizeCurrentPlay();
  const my = ++seq;
  own();
  interrupted = false;
  clearTimeout(handoffTimer); handoffTimer = 0;
  clearHandoffReseat();
  clearWatchdog();
  cancelFade();
  const a = els[A];
  els[1 - A].pause();
  const ready = !!blobs.get(t.id)?.url;
  // With the screen off, never go silent between songs (even while reading from IndexedDB): hold the audio session.
  if (autoplay && document.hidden && !ready) holdSession(a);
  else if (!a.dataset.silent) a.pause();
  Object.assign(P, { pos, current: t, loading: true, loadPct: 0, restoreAt: 0 });
  const boundaryToasted = checkRoundBoundary(pos);
  maybeTopUpRounds({ notify: false, notifyExhausted: !boundaryToasted });
  if (sameHandover) lastT = at; else resetPlayTracking(at);
  emit('track', P); emit('queue', P);
  updateMediaSession();
  let e;
  const dl0 = Date.now();
  try { e = await fetchTrack(t, true); }
  catch (err) {
    if (my !== seq) return;
    releaseSession(a);
    P.loading = false; P.playing = false; emit('loading', P); emit('playstate', P);
    if (err.name === 'AbortError') return;
    if (err instanceof LocalDriveError) {
      P.restoreAt = at || 0.001;
      toast(err.message, { ms: 9000 });
      return;
    }
    if (err instanceof AuthError) {
      // Can't reach Drive (sign-in expired while the screen was off). Keep going
      // with anything in the queue that's already on this device.
      const j = autoplay ? nextPlayable(pos) : -1;
      if (j >= 0) return startAt(j);
      P.restoreAt = at || 0.001;
      toast('Reconnect to Google Drive, then press play.');
      return;
    }
    toast(`Couldn't load “${t.title}”. ${!isOfflineMode() ? '' : 'Offline mode is on.'}`);
    if (autoplay && !isOfflineMode() && ++errors < 5) setTimeout(() => next(), 800);
    else if (autoplay && isOfflineMode()) { const j = nextPlayable(pos); if (j >= 0) startAt(j); }
    return;
  }
  if (my !== seq) return;
  if (t.scanned !== 1) tagsFromBlob(t, e.blob);
  releaseSession(a, false);
  a.dataset.id = t.id;
  a.src = e.url;
  a.playbackRate = P.rate;
  fadeK[A] = 1; applyVolumes();
  if (at > 0) a.addEventListener('loadedmetadata', () => { a.currentTime = at; }, { once: true });
  P.loading = false; emit('loading', P);
  if (autoplay) {
    await doPlay();
  } else if (isThisDeviceActive()) {
    syncPausedQueueSoon();
  }
  lastLocked = lockedPos();
  persistSoon();
  setTimeout(() => { if (my === seq) { preloadNext(); lookahead(); } }, 1000);
}

function holdSession(a) {
  a.dataset.silent = '1';
  a.dataset.id = '';
  a.loop = true;
  a.src = SILENCE;
  a.play().catch(() => {});
}
function releaseSession(a, stop = true) {
  if (!a.dataset.silent) return;
  delete a.dataset.silent;
  a.loop = false;
  if (stop) a.pause();
}
// Next song in the queue that can play without reaching Drive.
function nextPlayable(from) {
  for (let i = from + 1; i < P.queue.length; i++) {
    const id = P.queue[i];
    if (!isIdTrashed(id) && isTrackReadyLocally(id)) return i;
  }
  return -1;
}

// When the screen turns off, download roughly the next 45 minutes of the queue
// while the sign-in is still fresh, so playback outlasts the one-hour token.
const AHEAD_SECONDS = 45 * 60, AHEAD_BYTES = 150e6;
const ahead = new Set();
let aheadRun = 0;
async function lookahead() {
  if (!document.hidden || !P.preload || !P.current || isOfflineMode() || isLocalMode()) return;
  const run = ++aheadRun;
  const want = [];
  let secs = 0, bytes = 0;
  for (let i = P.pos + 1; i < P.queue.length && secs < AHEAD_SECONDS; i++) {
    const id = P.queue[i];
    if (isIdTrashed(id)) continue;
    const t = lib.tracks.get(id);
    if (!t) continue;
    secs += t.duration || 240;
    if (offline.ids.has(t.id)) continue;
    if (bytes + (t.size || 0) > AHEAD_BYTES) break;
    bytes += t.size || 0;
    want.push(t);
  }
  ahead.clear();
  for (const t of want) ahead.add(t.id);
  for (const t of want) {
    if (run !== aheadRun || !document.hidden || isOfflineMode()) return;
    try { await fetchTrack(t, false); } catch (e) { if (e instanceof AuthError || e.status === 0) return; }
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) lookahead();
  else { aheadRun++; ahead.clear(); trimCache(); }
});

// ── Up next stays downloaded (see pins.js) ──
// The song playing now plus the next 25, continuing into the next time round with Repeat all. Only
// on the device that is actually the player: a device just showing another device's queue skips it.
function upNextIds() {
  if (!P.current || P.pos < 0 || elsewherePlaying(playingDeck())) return [];
  const out = P.queue.slice(P.pos, P.pos + 1 + UP_NEXT);
  if (out.length < UP_NEXT + 1 && P.repeat === 'all' && P.queue.length > 1) out.push(...loopOrder().slice(0, UP_NEXT + 1 - out.length));
  return [...new Set(out)].filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
}
setUpNextSource(upNextIds);
let upNextSig = '';
const upNextChanged = () => { const sig = upNextIds().join('|'); if (sig !== upNextSig) { upNextSig = sig; emit('upnext'); } };
on('queue', upNextChanged);
on('track', upNextChanged);
on('state', upNextChanged); // another device took over, or gave it back

// When the queue is about to start over (Repeat all), the order it will start over in. With shuffle on,
// the reshuffle is decided ahead of time and kept, so its first song can be downloaded before it's needed
// and the hidden handoff works at the restart too.
let nextLoop = null;
function loopOrder() {
  const cleanQueue = P.queue.filter((id) => !isIdTrashed(id));
  if (!(P.shuffle && cleanQueue.length > 2)) return cleanQueue;
  const key = cleanQueue.length + ':' + cleanQueue.join('|');
  if (!nextLoop || nextLoop.key !== key) {
    const cur = P.queue[P.pos], ids = shuffled(cleanQueue);
    if (ids[0] === cur) ids.push(ids.shift());
    nextLoop = { key, ids };
  }
  return nextLoop.ids;
}
function preloadNext() {
  if (!P.preload) return;
  const n = nextPos(false);
  let id = n >= 0 ? P.queue[n] : null;
  if (n < 0 && P.repeat === 'all' && P.queue.length) id = loopOrder()[0]; // the first song of the next time round
  if (isIdTrashed(id)) return;
  if (isOfflineMode() && id && !isTrackReadyLocally(id)) return;
  const t = id && lib.tracks.get(id);
  if (t && t.id !== P.current?.id) fetchTrack(t, false).catch(() => {});
}

// The actual "resume/start playback" logic. Internal continuations (startAt's own autoplay
// step, repeat-one) call this directly so they're never redirected to playHere() — only a
// fresh, externally-triggered press of Play goes through the guarded wrapper below.
async function doPlay() {
  const my = seq;
  own();
  interrupted = false;
  if (!P.current) { if (P.queue.length) return startAt(Math.max(0, P.pos)); return; }
  const a = els[A];
  if (!a.src || a.dataset.id !== P.current.id) return startAt(P.pos, { at: P.restoreAt });
  ensureGraph();
  if (ctx && ctx.state !== 'running') {
    await Promise.race([resumeEngine('doPlay'), new Promise((r) => setTimeout(r, 250))]);
  } else ctx?.resume?.();
  fadeK[A] = 1; applyVolumes();
  try {
    await a.play();
    errors = 0;
    scheduleWatchdog();
  } catch (e) {
    if (e.name === 'AbortError' && my === seq) {
      // Decoder was still resetting after swapping src or releasing the silent hold; retry once.
      await new Promise((r) => setTimeout(r, 80));
      if (my !== seq) return;
      try { await a.play(); errors = 0; scheduleWatchdog(); return; } catch (e2) { e = e2; }
    }
    if (my === seq) { P.playing = !a.paused; emit('playstate', P); setMsState(); }
  }
}
export async function play() {
  const sel = selectedDeck();
  if (sel !== playingDeck()) ensureSelectedDeckActiveForPlay();
  // Another device is already the one playing on this deck: pressing Play anywhere (the bar, the Now
  // Playing sheet, a headset or car button, "Resume" on Home) takes over there instead of
  // starting a separate, independent playback on this device.
  if (elsewherePlaying(playingDeck())) return playHere(playingDeck());
  return doPlay();
}
export async function resumePlayingDeck() {
  if (P.current) {
    if (elsewherePlaying(playingDeck())) return playHere(playingDeck());
    return doPlay();
  }
  return play();
}
export function pause() {
  own();
  interrupted = false;
  clearTimeout(handoffTimer); handoffTimer = 0;
  clearHandoffReseat();
  clearWatchdog();
  const a = els[A];
  if (a.dataset.silent) { // paused while the next song was still loading
    seq++; releaseSession(a);
    P.loading = false; P.playing = false; emit('loading', P); emit('playstate', P); setMsState();
    markPausedActive(playingDeck());
    return;
  }
  a.pause();
  if (fade) cancelFade();
  P.playing = false; emit('playstate', P); setMsState();
  markPausedActive(playingDeck());
}
export const toggle = () => {
  if (selectedDeck() !== playingDeck()) return play();
  return P.playing ? pause() : play();
};

// Rounds: each round is 21 songs (a year plus an artist, up to 8 by that artist). While endless shuffle
// is on, the next round of 21 songs is appended as soon as Now playing + Up next drops below 20 songs,
// and the round toast / saved Shuffle list updates when playback reaches the new round's first song.
const formatRoundNote = (r) => (r.year && r.artist ? `${r.year}, plus ${r.artist}` : r.year ? String(r.year) : r.artist || 'Cool Music');
function appendRound({ notifyExhausted = true } = {}) {
  const upcoming = P.pos >= 0 ? new Set(P.queue.slice(P.pos)) : null;
  const isCool = P.roundPool === 'cool';
  const r = isCool ? buildCoolRound(upcoming) : buildRound(upcoming);
  if (!r || !r.ids.length) {
    if (isCool) {
      P.endless = false;
      if (notifyExhausted) toast('No more cool albums.');
    }
    return false;
  }
  const note = formatRoundNote(r);
  const at = P.queue.length;
  P.queue = P.queue.concat(r.ids);
  if (!Array.isArray(P.rounds)) P.rounds = [];
  P.rounds.push({ at, note, ids: r.ids.slice() });
  P.roundAt = P.rounds[0].at;
  if (!P.roundNote) P.roundNote = note;
  P.source = 'shuffle';
  if (!P.shuffle) P.shuffle = true;
  return true;
}
function checkRoundBoundary(pos) {
  let toasted = false;
  if (Array.isArray(P.rounds) && P.rounds.length) {
    let hit = null;
    while (P.rounds.length && pos >= P.rounds[0].at) hit = P.rounds.shift();
    P.roundAt = P.rounds[0]?.at ?? -1;
    if (hit) {
      P.roundNote = hit.note;
      if (hit.ids?.length) saveShuffle(hit.ids, hit.note, playingDeck());
      toast(hit.note);
      toasted = true;
    }
  } else if (pos === P.roundAt && P.roundAt >= 0) {
    if (P.roundNote) { toast(P.roundNote); toasted = true; }
    P.roundAt = -1;
  }
  return toasted;
}
function maybeTopUpRounds({ notify = true, notifyExhausted = true } = {}) {
  if (!P.endless || P.repeat === 'one' || P.pos < 0 || !P.queue.length || elsewherePlaying(playingDeck())) return false;
  let added = false;
  const wasEndless = P.endless;
  const isCool = P.roundPool === 'cool';
  const availCount = isOfflineMode() ? offline.ids.size : lib.songs.length;
  while (P.queue.length - P.pos < ROUND_LOW) {
    if (!isCool && Array.isArray(P.rounds) && P.rounds.some((r) => r.at > P.pos) && availCount < ROUND_SIZE) break;
    const prevLen = P.queue.length;
    if (!appendRound({ notifyExhausted }) || P.queue.length === prevLen) break;
    added = true;
    if (P.queue.length - prevLen < ROUND_SIZE) break;
  }
  if (added || wasEndless !== P.endless) {
    if (notify) { emit('queue', P); syncPausedQueueSoon(); }
    if (P.playing && isThisDeviceActive(playingDeck())) {
      setNowPlaying(P.queue, P.pos, P.source, true, playingDeck(), { endless: !!P.endless, pool: P.roundPool || '' });
    }
    persistSoon();
  }
  return added;
}
function nextPos(wrap = true) {
  if (P.endless && P.repeat !== 'one' && P.pos >= 0 && P.queue.length - P.pos < ROUND_LOW) {
    maybeTopUpRounds();
  }
  if (isOfflineMode()) {
    const j = nextPlayable(P.pos);
    if (j >= 0) return j;
    if (P.queue.length && P.repeat !== 'one' && (P.endless || (P.autoplay && P.repeat !== 'all' && P.roundPool !== 'cool'))) {
      if (appendRound()) {
        P.endless = true;
        if (!P.roundPool) P.roundPool = 'all';
        maybeTopUpRounds({ notify: false });
        emit('queue', P); persistSoon();
        const k = nextPlayable(P.pos);
        if (k >= 0) return k;
      }
    }
    if (P.repeat === 'all' && P.queue.length && wrap) {
      const k = nextPlayable(-1);
      if (k >= 0) return k;
    }
    return -1;
  }
  for (let i = P.pos + 1; i < P.queue.length; i++) {
    if (!isIdTrashed(P.queue[i])) return i;
  }
  // Rounds: when the queue runs out, deal another year-and-artist round (Shuffle everything, or the auto-play setting).
  if (P.queue.length && P.repeat !== 'one' && (P.endless || (P.autoplay && P.repeat !== 'all' && P.roundPool !== 'cool'))) {
    if (appendRound()) {
      P.endless = true;
      if (!P.roundPool) P.roundPool = 'all';
      maybeTopUpRounds({ notify: false });
      emit('queue', P); persistSoon();
      for (let i = P.pos + 1; i < P.queue.length; i++) {
        if (!isIdTrashed(P.queue[i])) return i;
      }
    }
  }
  if (P.repeat === 'all' && P.queue.length && wrap) {
    for (let i = 0; i < P.queue.length; i++) {
      if (!isIdTrashed(P.queue[i])) return i;
    }
  }
  return -1;
}
export function next() {
  if (selectedDeck() !== playingDeck()) ensureSelectedDeckActiveForPlay();
  let n = nextPos();
  if (n === 0 && P.shuffle && P.queue.length > 2) { P.queue = loopOrder().slice(); nextLoop = null; }
  if (n < 0) {
    finalizeCurrentPlay();
    if (P.repeat !== 'one') { P.endless = false; P.roundPool = ''; P.roundNote = ''; P.roundAt = -1; P.rounds = []; }
    pause();
    els[A].currentTime = 0;
    if (isThisDeviceActive(playingDeck()) && P.current && P.pos >= 0 && P.queue.length) {
      setNowPlaying(P.queue, P.pos, P.source, false, playingDeck(), { endless: !!P.endless, pool: P.roundPool || '' });
    }
    emit('ended', P);
    return;
  }
  startAt(n);
}
// ── Queue placement: nothing ever goes ahead of the track that's lined up next ──
// "After next" is the soonest anything can be added: the up-next track is already what other
// devices have synced, so it stays put. A slot says where the next addition goes and which
// song it follows (used to keep the unshuffled order in step). With no up-next track at all
// the addition simply becomes the next one.
function afterNextSlot() {
  const hasNext = P.pos + 1 < P.queue.length;
  return { hasNext, at: hasNext ? P.pos + 2 : P.pos + 1, after: hasNext ? P.queue[P.pos + 1] : P.current?.id };
}
function placeAt(slot, ids) {
  if (Array.isArray(P.rounds)) {
    for (const r of P.rounds) if (r.at >= slot.at) r.at += ids.length;
    P.roundAt = P.rounds[0]?.at ?? -1;
  }
  P.queue.splice(slot.at, 0, ...ids);
  if (P.original) {
    const j = P.original.indexOf(slot.after);
    P.original.splice(j >= 0 ? j + 1 : P.original.length, 0, ...ids);
  }
  for (const id of ids) P.picked.add(id);
  slot.at += ids.length;
  slot.after = ids[ids.length - 1];
}
// Applies every pending request from other devices (one or more tracks each), oldest first,
// at a song-end boundary. Since 'next' requests land after the up-next track and 'end'
// requests join the tail, nothing here changes what plays next — no jumping the line, no
// skipped crossfade. The device that asked is told what became of each one (acks).
// Pending requests that contain trashed tracks are ignored.
function applyRequests(d = playingDeck()) {
  const idDeck = normalizeDeckId(d);
  const reqs = pendingRequests(idDeck);
  if (!reqs.length) return 0;
  markRequestsApplied(reqs[reqs.length - 1].t, idDeck);
  if (idDeck !== playingDeck()) {
    const s = deckSessions[idDeck];
    if (!s || !s.queue?.length) return 0;
    let total = 0;
    const hasNext = s.pos + 1 < s.queue.length;
    let insertAt = hasNext ? s.pos + 2 : s.queue.length;
    for (const req of reqs) {
      const rawIds = req.trackIds || [req.trackId];
      if (rawIds.some((id) => isIdTrashed(id))) { ackRequest(req, 'none', 0, idDeck); continue; }
      const ids = rawIds.filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
      if (!ids.length) { ackRequest(req, 'none', 0, idDeck); continue; }
      if (req.mode === 'end') {
        s.queue.push(...ids);
        if (Array.isArray(s.original)) s.original.push(...ids);
        ackRequest(req, 'end', ids.length, idDeck);
      } else {
        const where = insertAt <= s.pos + 1 ? 'only' : 'next';
        s.queue.splice(insertAt, 0, ...ids);
        insertAt += ids.length;
        ackRequest(req, where, ids.length, idDeck);
      }
      total += ids.length;
    }
    if (total > 0) {
      emit('queue', P);
      persistSoon();
      syncPausedOtherDeckSoon();
    }
    return total;
  }
  const slot = afterNextSlot();
  let total = 0, mode = 'next';
  for (const req of reqs) {
    const rawIds = req.trackIds || [req.trackId];
    if (rawIds.some((id) => isIdTrashed(id))) { ackRequest(req, 'none', 0, idDeck); continue; }
    const ids = rawIds.filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
    if (!ids.length) { ackRequest(req, 'none', 0, idDeck); continue; }
    if (req.mode === 'end') {
      P.queue.push(...ids);
      if (P.original) P.original.push(...ids);
      ackRequest(req, 'end', ids.length, idDeck);
      mode = 'end';
    } else {
      const where = slot.hasNext ? 'next' : 'only';
      placeAt(slot, ids);
      slot.hasNext = true; // whatever was placed is now the up-next song for any request after it
      ackRequest(req, where, ids.length, idDeck);
      mode = where;
    }
    total += ids.length;
  }
  if (!total) return 0;
  emit('queue', P); persistSoon(); preloadSoon();
  const who = reqs.length === 1 ? `, requested by ${reqs[0].label}` : ` from ${reqs.length} requests`;
  toast(`${plural(total, 'song')} added ${mode === 'end' ? 'to the end' : mode === 'next' ? 'after next' : 'to play next'}${who}`);
  return total;
}
export function prev() {
  if (selectedDeck() !== playingDeck()) ensureSelectedDeckActiveForPlay();
  if (els[A].currentTime > 3 || (P.pos <= 0 && P.repeat !== 'all')) { seek(0); return; }
  if (isOfflineMode()) {
    for (let i = P.pos - 1; i >= 0; i--) if (!isIdTrashed(P.queue[i]) && isTrackReadyLocally(P.queue[i])) { startAt(i); return; }
    if (P.repeat === 'all') for (let i = P.queue.length - 1; i > P.pos; i--) if (!isIdTrashed(P.queue[i]) && isTrackReadyLocally(P.queue[i])) { startAt(i); return; }
    seek(0);
    return;
  }
  for (let i = P.pos - 1; i >= 0; i--) {
    if (!isIdTrashed(P.queue[i])) { startAt(i); return; }
  }
  if (P.repeat === 'all') {
    for (let i = P.queue.length - 1; i > P.pos; i--) {
      if (!isIdTrashed(P.queue[i])) { startAt(i); return; }
    }
  }
  seek(0);
}
export function seek(s) {
  if (selectedDeck() !== playingDeck()) ensureSelectedDeckActiveForPlay();
  own();
  clearHandoffReseat();
  cancelFade();
  const a = els[A];
  if (!a.src) { P.restoreAt = s; emit('time', P); return; }
  clearTimeout(handoffTimer); handoffTimer = 0;
  if (isFinite(a.duration)) a.currentTime = Math.max(0, Math.min(a.duration - 0.2, s));
  lastT = a.currentTime;
  scheduleHandoff(a);
  const curL = lockedPos();
  if (curL !== lastLocked) {
    lastLocked = curL;
    emit('queue', P);
  }
}
export const time = () => {
  const a = els[A];
  const dur = isFinite(a.duration) && a.dataset.id === P.current?.id ? a.duration : P.current?.duration || 0;
  return { t: a.src && a.dataset.id === P.current?.id ? a.currentTime : P.restoreAt || 0, d: dur };
};
export function setRate(r) { P.rate = r; els.forEach((a) => { a.playbackRate = r; }); emit('rate', P); }

// ── Crossfade ──
// Also doubles, while the screen is off, as a way to avoid ever letting both
// elements go fully silent between songs: Android has started dropping real
// audio output across that gap even though playback looks fine to Crate, and
// starting the next track early (inaudibly) while the current one is still
// actually sounding seems to carry the "this app has an active audio session"
// status across the handoff. HIDDEN_HANDOFF is short enough not to be heard
// as a fade — it's there for continuity, not musically.
const HIDDEN_HANDOFF = 1.2;
let handoffTimer = 0, handoffReseatTimer = 0;
function clearHandoffReseat() { clearTimeout(handoffReseatTimer); handoffReseatTimer = 0; }

let plainPending = false;

// Schedules a timer as the end of the song approaches so background timeupdate throttling
// cannot step over the handoff window without triggering maybeCrossfade().
function scheduleHandoff(a) {
  if (handoffTimer || fade || a.paused || a.dataset.silent) return;
  const span = document.hidden ? HIDDEN_HANDOFF : P.crossfade;
  if (!span || P.repeat === 'one' || P.sleepEnd || (isIOS && !ctx)) return;
  const d = a.duration;
  if (!isFinite(d) || d < span * 2 + 4) return;
  const left = (d - a.currentTime) / (P.rate || 1);
  if (left > span && left <= span + 4.5) {
    const wait = Math.max(40, Math.round((left - span + 0.05) * 1000));
    handoffTimer = setTimeout(() => {
      handoffTimer = 0;
      if (P.playing && !els[A].paused) maybeCrossfade();
    }, wait);
  }
}

// During a screen-off hidden handoff, Android Chrome occasionally starts the incoming audio
// element with currentTime advancing and the widget showing playing, but with silent audio
// output until paused and resumed. Re-seat the new element 3 seconds into the new song
// (after the 1.2 s handoff overlap and finishFade have completed) to actively recover audio
// after Android's 2–3 second drop window, without triggering the 'pause' event listener.
function scheduleHandoffReseat(b, t, my) {
  clearHandoffReseat();
  handoffReseatTimer = setTimeout(() => {
    handoffReseatTimer = 0;
    if (my !== seq || !P.playing || P.loading || reKicking) return;
    if (els[A] !== b || b.dataset.silent || b.dataset.id !== t.id) return;
    if (fade) finishFade();
    reKicking = true;
    lastReKick = Date.now();
    const at = b.currentTime;
    own();
    b.pause();
    setTimeout(async () => {
      try {
        if (my !== seq || els[A] !== b || b.dataset.id !== t.id) return;
        ensureGraph();
        if (ctx && ctx.state !== 'running') {
          await Promise.race([resumeEngine('hidden handoff re-seat'), new Promise((r) => setTimeout(r, 250))]);
        } else ctx?.resume?.();
        if (at > 0 && isFinite(b.duration) && Math.abs(b.currentTime - at) > 0.5) {
          try { b.currentTime = at; } catch {}
        }
        fadeK[A] = 1;
        applyVolumes();
        await b.play();
        errors = 0;
        scheduleWatchdog();
        scheduleHandoff(b);
      } catch (e) {
        if (my === seq) { P.playing = !b.paused; emit('playstate', P); setMsState(); }
      } finally {
        reKicking = false;
      }
    }, 75);
  }, 3000);
}

function maybeCrossfade() {
  if (elsewherePlaying(playingDeck())) return; // another device has taken over; let 'ended' stop this one cleanly
  const handoff = document.hidden;
  const span = handoff ? HIDDEN_HANDOFF : P.crossfade;
  if (!span || fade || P.repeat === 'one' || P.sleepEnd || (isIOS && !ctx)) return;
  const a = els[A];
  const d = a.duration;
  if (!isFinite(d) || d < span * 2 + 4) return;
  if (d - a.currentTime > span) return;
  if (handoffTimer) { clearTimeout(handoffTimer); handoffTimer = 0; }
  // Pending requests, applied here too — not just in the 'ended' listener below — because a
  // crossfade or the hidden handoff advances the queue on its own and never fires 'ended' for
  // that transition. They only ever land after the up-next track or at the tail, so they
  // can't change what this transition is about to play.
  applyRequests();
  const n = nextPos();
  if (n < 0) return;
  // Starting over: with shuffle, use the order already decided (and preloaded) for the next time round.
  const order = n === 0 && n <= P.pos && P.shuffle && P.queue.length > 2 ? loopOrder() : P.queue;
  const nextId = order[n];
  if (isIdTrashed(nextId)) return;
  const t = lib.tracks.get(nextId);
  const e = t && blobs.get(t.id);
  if (!e?.url) return; // not preloaded yet; falls through to the normal pause/play transition
  if (order !== P.queue) { P.queue = order.slice(); nextLoop = null; }
  const my = ++seq;
  own();
  clearHandoffReseat();
  ensureGraph();
  if (ctx && ctx.state !== 'running') resumeEngine(handoff ? 'hidden handoff' : 'crossfade');
  const B = 1 - A, b = els[B];
  b.dataset.id = t.id; b.src = e.url; b.playbackRate = P.rate;
  setElVol(B, handoff && !gains ? 1 : 0);
  const old = A;
  A = B;
  const start = Date.now(), dur = Math.max(handoff ? 450 : 500, (d - a.currentTime) * 1000);
  fade = { old, timer: setInterval(() => {
    const k = Math.min(1, (Date.now() - start) / dur);
    setElVol(old, 1 - k); setElVol(A, k);
    if (k >= 1) finishFade();
  }, 40) };
  finalizeCurrentPlay();
  const prevWasTrashed = isIdTrashed(P.current?.id);
  Object.assign(P, { pos: n, current: t });
  if (prevWasTrashed) pruneTrashedFromQueue();
  const boundaryToasted = checkRoundBoundary(P.pos);
  const refilled = maybeTopUpRounds({ notify: false, notifyExhausted: !boundaryToasted });
  resetPlayTracking(0);
  emit('track', P); emit('queue', P);
  updateMediaSession(); persistSoon();
  b.play().then(() => {
    errors = 0;
    if (handoff) scheduleHandoffReseat(b, t, my);
    else scheduleWatchdog();
  }).catch((err) => {
    clearHandoffReseat();
    cancelFade();
    startAt(P.pos);
  });
  setTimeout(() => { preloadNext(); if (refilled && document.hidden) lookahead(); }, 1000);
}
function finishFade() {
  if (!fade) return;
  clearInterval(fade.timer);
  const old = fade.old;
  els[old].pause();
  fadeK[old] = 1; setElVol(A, 1);
  fade = null;
}
function cancelFade() { clearHandoffReseat(); if (fade) finishFade(); }

// ── Automatic re-seat & playback health watchdog ──
let interrupted = false, reKicking = false, lastReKick = 0, wdTimer = 0, wdTimer2 = 0;
function clearWatchdog() { clearTimeout(wdTimer); clearTimeout(wdTimer2); wdTimer = wdTimer2 = 0; }

// Performs the automatic equivalent of pressing Pause and then Play when Android resumes
// an interrupted stream or starts a background track with a muted/wedged audio output pipe.
function reKickAudio(reason) {
  if (reKicking || !P.current || P.loading) return;
  if (Date.now() - lastReKick < 1500) return;
  const a = els[A];
  if (!a.src || a.dataset.silent || a.dataset.id !== P.current.id) return;
  reKicking = true;
  lastReKick = Date.now();
  const my = seq;
  const at = a.currentTime;
  own();
  if (fade) cancelFade();
  a.pause();
  setTimeout(async () => {
    try {
      if (my !== seq || !P.current) return;
      ensureGraph();
      if (ctx && ctx.state !== 'running') {
        await Promise.race([resumeEngine('re-seat'), new Promise((r) => setTimeout(r, 250))]);
      } else ctx?.resume?.();
      if (at > 0 && isFinite(a.duration) && Math.abs(a.currentTime - at) > 0.5) {
        try { a.currentTime = at; } catch {}
      }
      fadeK[A] = 1; applyVolumes();
      await a.play();
      errors = 0;
      P.playing = true; emit('playstate', P); setMsState(); reassertSoon();
      scheduleWatchdog();
      scheduleHandoff(a);
    } catch (e) {
      if (my === seq) { P.playing = !a.paused; emit('playstate', P); setMsState(); }
    } finally {
      reKicking = false;
    }
  }, 85);
}

function scheduleWatchdog() {
  clearWatchdog();
  const my = seq;
  const a0 = els[A];
  const t0 = a0.currentTime || 0;
  wdTimer = setTimeout(() => {
    wdTimer = 0;
    if (my !== seq || !P.playing || P.loading || reKicking) return;
    const a = els[A];
    if (a.dataset.silent) return;
    if (ctx && ctx.state !== 'running') resumeEngine('watchdog');
    if (a.paused) {
      reKickAudio('watchdog paused');
      return;
    }
    if (a.readyState >= 2 && Math.abs(a.currentTime - t0) < 0.02) {
      reKickAudio('watchdog stuck');
    }
  }, 1400);
  wdTimer2 = setTimeout(() => {
    wdTimer2 = 0;
    if (my !== seq || !P.playing || P.loading || reKicking) return;
    const a = els[A];
    if (!a.dataset.silent && a.paused) {
      P.playing = false; emit('playstate', P); setMsState();
    }
  }, 3200);
}

// ── Element events ──
const posState = throttle(() => {
  const { t, d } = time();
  try { if (d && t <= d) navigator.mediaSession?.setPositionState?.({ duration: d, position: t, playbackRate: P.rate }); } catch {}
}, 1000);

els.forEach((a, i) => {
  a.addEventListener('playing', () => {
    if (i !== A || a.dataset.silent) return;
    if (reKicking) return;
    ensureGraph();
    if (ctx && ctx.state !== 'running') resumeEngine('on playing');
    const wasPlainHidden = plainPending && document.hidden;
    if (plainPending) plainPending = false;
    stopKeep('music playing again'); P.playing = true; emit('playstate', P); setMsState(); reassertSoon();
    if (P.current && (P.current.id !== syncedNowPlayingId || !isThisDeviceActive(playingDeck()) || !syncedNowPlayingPlaying)) {
      syncedNowPlayingId = P.current.id;
      syncedNowPlayingPlaying = true;
      setNowPlaying(P.queue, P.pos, P.source, true, playingDeck(), { endless: !!P.endless, pool: P.roundPool || '' });
    }
    if (!reKicking && interrupted) {
      interrupted = false;
      reKickAudio('after interruption');
      return;
    }
    interrupted = false;
    if (wasPlainHidden) {
      const my = seq;
      const curId = a.dataset.id;
      setTimeout(() => {
        if (my === seq && P.playing && !reKicking && document.hidden && els[A] === a && a.dataset.id === curId && !a.paused) {
          reKickAudio('after screen-off plain song change (3s)');
        }
      }, 3000);
    }
    scheduleWatchdog();
    scheduleHandoff(a);
  });
  a.addEventListener('pause', () => {
    if (a.dataset.silent) return;
    if (i !== A) {
      return;
    }
    if (reKicking) return;
    if (fade) cancelFade();
    clearTimeout(handoffTimer); handoffTimer = 0;
    clearHandoffReseat();
    clearWatchdog();
    if (a.ended) return;
    const byUs = Date.now() - ownAt < 1500;
    if (!byUs) interrupted = true;
    if (counted && currentEventId) updatePlayEvent(currentEventId, Math.round(listened), { sync: false });
    P.playing = false; emit('playstate', P); setMsState(); persistSoon(); markPausedActive(); maybeKeep(a);
  });
  a.addEventListener('loadedmetadata', () => { if (a.dataset.id && !a.dataset.silent) setDuration(lib.tracks.get(a.dataset.id), a.duration); });
  a.addEventListener('timeupdate', () => {
    if (i !== A || a.dataset.silent) return;
    const ct = a.currentTime, dt = ct - lastT;
    if (dt > 0 && dt < 2 && !a.paused) listened += dt / (P.rate || 1);
    lastT = ct;
    if (!a.paused && ctx && ctx.state !== 'running') resumeEngine('timeupdate');
    if (!counted && P.current && listened >= Math.min(30, (a.duration || 60) * 0.5)) {
      counted = true;
      currentEventId = recordPlay(P.current.id, playedFrom(P.current), firstPlayInfo(P.current), {
        listened: Math.round(listened), track: P.current, albumYear: albumYearOf(P.current),
      });
    }
    if (P.sleepAt && Date.now() >= P.sleepAt) sleepNow();
    if (isFinite(a.duration) && a.duration - ct < 20) preloadNext();
    const curL = lockedPos();
    if (curL !== lastLocked) {
      lastLocked = curL;
      emit('queue', P);
    }
    maybeCrossfade();
    scheduleHandoff(a);
    emit('time', P);
    posState();
  });
  a.addEventListener('ended', () => {
    if (a.dataset.silent) return;
    if (i !== A) {
      return;
    }
    finalizeCurrentPlay();
    if (P.sleepEnd) { P.sleepEnd = false; emit('sleep', P); pause(); return; }
    if (P.repeat === 'one' && !isIdTrashed(P.current?.id)) { a.currentTime = 0; resetPlayTracking(0); doPlay(); return; }
    // Someone else has taken over since this song started: stop here instead of advancing,
    // rather than fighting over which device is playing, and mirror that device's queue now.
    if (elsewherePlaying(playingDeck())) { noKeepOnce = true; pause(); maybeMirrorElsewhere(); return; }
    plainPending = true;
    // Requests from other devices, picked up only at this natural song-end boundary —
    // never mid-song — and placed after the up-next track or at the tail.
    applyRequests();
    if (isIdTrashed(P.current?.id)) pruneTrashedFromQueue(null, { forceRemoveCurrent: true });
    next();
  });
  a.addEventListener('error', () => {
    if (i !== A || !a.src || !a.error || a.dataset.silent) return;
    const t = P.current;
    const unsupported = a.error.code === 4;
    toast(unsupported ? `This browser can't play .${t?.ext} files. Skipping “${t?.title}”.` : `Playback failed for “${t?.title}”.`);
    P.playing = false; emit('playstate', P); setMsState();
    if (++errors < 6) setTimeout(next, 900);
  });
});

function playedFrom(t) {
  const src = P.picked.has(t.id) ? 'album' : P.source;
  if (src === 'shuffle' || src?.startsWith('shuffle:')) {
    return isLocalMode() || playingDeck() === 'a' ? 'shuffle' : 'shuffle:b';
  }
  return src === 'album' ? albumHistoryId(t) : src;
}

// ── Removing trashed tracks from the queue (except a track that is currently playing, which finishes normally) ──
export function pruneTrashedFromQueue(extraIds = null, { forceRemoveCurrent = false } = {}) {
  if (!P.queue.length) return;
  const extraSet = Array.isArray(extraIds) && extraIds.length ? new Set(extraIds) : null;
  if (!P.queue.some((id) => isIdTrashed(id, extraSet))) return;

  const keepCurrentPlaying = !forceRemoveCurrent && (P.playing || P.loading) && P.pos >= 0 && P.pos < P.queue.length;
  const oldNext = P.queue[P.pos + 1];
  let newPos = P.pos;
  const nextQueue = [];
  const roundShifts = new Array(P.queue.length).fill(0);
  let removedSoFar = 0;

  for (let i = 0; i < P.queue.length; i++) {
    const id = P.queue[i];
    const keep = (keepCurrentPlaying && i === P.pos) || !isIdTrashed(id, extraSet);
    if (keep) {
      nextQueue.push(id);
    } else {
      removedSoFar++;
      if (i < P.pos) newPos--;
    }
    roundShifts[i] = removedSoFar;
  }

  if (P.original) {
    const curKeepId = keepCurrentPlaying ? P.current?.id : null;
    P.original = P.original.filter((id) => (curKeepId && id === curKeepId) || !isIdTrashed(id, extraSet));
  }

  if (Array.isArray(P.rounds) && P.rounds.length) {
    for (const r of P.rounds) {
      if (Array.isArray(r.ids)) {
        r.ids = r.ids.filter((id) => !isIdTrashed(id, extraSet));
      }
      if (r.at > 0 && r.at - 1 < roundShifts.length) {
        r.at = Math.max(0, r.at - roundShifts[r.at - 1]);
      }
    }
    P.rounds = P.rounds.filter((r) => r.at < nextQueue.length && (!r.ids || r.ids.length > 0));
    P.roundAt = P.rounds[0]?.at ?? -1;
  }

  // Clean up any preloaded blobs for trashed tracks (except the currently playing song).
  for (const [id, e] of blobs) {
    if (keepCurrentPlaying && id === P.current?.id) continue;
    if (isIdTrashed(id, extraSet)) {
      e.ctrl.abort();
      if (e.url) URL.revokeObjectURL(e.url);
      blobs.delete(id);
    }
  }

  if (!keepCurrentPlaying && P.current && isIdTrashed(P.current.id, extraSet)) {
    P.queue = nextQueue;
    if (P.queue.length > 0) {
      P.pos = Math.max(0, Math.min(newPos, P.queue.length - 1));
      P.current = lib.tracks.get(P.queue[P.pos]) || null;
      P.restoreAt = 0;
    } else {
      P.pos = -1;
      P.current = null;
      P.restoreAt = 0;
    }
    emit('track', P);
    updateMediaSession();
  } else {
    P.queue = nextQueue;
    P.pos = Math.max(-1, newPos);
  }

  nextLoop = null;
  maybeTopUpRounds({ notify: false, notifyExhausted: false });
  emit('queue', P);
  persistSoon();
  syncPausedQueueSoon();
  if (P.queue[P.pos + 1] !== oldNext) preloadNext();
}

on('album-trashed', (ev) => pruneTrashedFromQueue(ev?.trackIds || null));
on('library', () => pruneTrashedFromQueue());

// ── Two-Deck session switching & queue management ──
let mirroredT = 0;

function saveCurrentToDeckSession(d = playingDeck()) {
  const id = normalizeDeckId(d);
  const { t } = time();
  deckSessions[id] = {
    queue: P.queue.slice(),
    original: Array.isArray(P.original) ? P.original.slice() : null,
    pos: P.pos,
    t: t || P.restoreAt || 0,
    shuffle: !!P.shuffle,
    repeat: P.repeat || 'off',
    source: P.source || 'album',
    picked: [...(P.picked || [])],
    endless: !!P.endless,
    roundPool: P.roundPool || '',
    roundNote: P.roundNote || '',
    roundAt: P.roundAt ?? -1,
    rounds: Array.isArray(P.rounds) ? P.rounds.map((r) => ({ ...r, ids: Array.isArray(r.ids) ? r.ids.slice() : [] })) : [],
    syncedNowPlayingId,
    syncedNowPlayingPlaying,
    mirroredT,
  };
}

function loadDeckSessionIntoP(d) {
  const id = normalizeDeckId(d);
  const s = deckSessions[id] || emptyDeckSession();
  const wantId = s.queue?.[s.pos];
  P.queue = Array.isArray(s.queue) ? s.queue.filter((tid) => !isIdTrashed(tid)) : [];
  P.original = Array.isArray(s.original) ? s.original.filter((tid) => !isIdTrashed(tid)) : null;
  P.shuffle = !!s.shuffle;
  P.repeat = s.repeat || P.repeat || 'off';
  P.source = s.source || 'album';
  P.picked = new Set(s.picked || []);
  P.endless = !!s.endless;
  P.roundPool = s.roundPool || (s.endless ? 'all' : '');
  P.roundNote = s.roundNote || '';
  P.rounds = Array.isArray(s.rounds) ? s.rounds.map((r) => ({ ...r, ids: Array.isArray(r.ids) ? r.ids.slice() : [] })) : [];
  P.roundAt = P.rounds[0]?.at ?? (typeof s.roundAt === 'number' ? s.roundAt : -1);
  syncedNowPlayingId = s.syncedNowPlayingId || null;
  syncedNowPlayingPlaying = !!s.syncedNowPlayingPlaying;
  mirroredT = s.mirroredT || 0;
  nextLoop = null;
  if (!P.queue.length) {
    P.pos = -1;
    P.current = null;
    P.restoreAt = 0;
  } else {
    const idx = wantId ? P.queue.indexOf(wantId) : -1;
    P.pos = idx >= 0 ? idx : Math.min(Math.max(0, s.pos ?? 0), P.queue.length - 1);
    P.current = lib.tracks.get(P.queue[P.pos]) || null;
    P.restoreAt = idx >= 0 ? (s.t || 0) : 0;
    if (!P.current && lib.tracks.size) {
      P.queue = [];
      P.pos = -1;
      P.restoreAt = 0;
    }
  }
}

// Mirrors an elsewhere-playing deck into `deckSessions[d]` (or into `P` if `d === playingDeck()` and idle).
function mirrorDeckFromCloud(d) {
  const id = normalizeDeckId(d);
  const el = elsewherePlaying(id);
  const np = deckNowPlaying(id);
  const srcObj = el || (np?.active && np.queue?.length ? np : null);
  if (!srcObj || !Array.isArray(srcObj.queue) || !srcObj.queue.length) return false;
  const s = deckSessions[id] || emptyDeckSession();
  if (el && s.mirroredT === el.t && s.queue.length) return false;
  if (!el && s.queue.length) return false;
  const wantId = srcObj.queue[srcObj.pos];
  const ids = srcObj.queue.filter((tid) => lib.tracks.has(tid) && !isIdTrashed(tid));
  if (!ids.length) return false;
  const posIdx = wantId ? ids.indexOf(wantId) : -1;
  const nextPosVal = posIdx >= 0 ? posIdx : Math.max(0, Math.min(srcObj.pos ?? 0, ids.length - 1));
  const endless = !!srcObj.endless;
  const pool = (srcObj.pool === 'all' || srcObj.pool === 'cool') ? srcObj.pool : (endless ? 'all' : '');
  deckSessions[id] = {
    ...emptyDeckSession(),
    queue: ids,
    pos: nextPosVal,
    t: 0,
    repeat: P.repeat || 'off',
    source: srcObj.source || 'album',
    endless,
    roundPool: pool,
    roundNote: '',
    roundAt: -1,
    rounds: [],
    mirroredT: srcObj.t || 0,
  };
  return true;
}

// When the user starts playback or a transport action on `selectedDeck()` while another deck was
// active/playing on this device, cleanly pause the old deck in place (preserving its queue and
// seek position both locally and in Drive) and switch `activeDeck` to `selectedDeck()`.
function ensureSelectedDeckActiveForPlay() {
  if (isLocalMode()) return 'a';
  const target = selectedDeck();
  if (target === activeDeck) return activeDeck;
  syncPausedQueueSoon.cancel?.();
  finalizeCurrentPlay();
  const curT = els[A]?.currentTime || P.restoreAt || 0;
  own();
  interrupted = false;
  clearTimeout(handoffTimer); handoffTimer = 0;
  clearHandoffReseat();
  clearWatchdog();
  if (fade) cancelFade();
  const a = els[A];
  if (a.dataset.silent) releaseSession(a);
  else a.pause();
  a.removeAttribute('src');
  delete a.dataset.id;
  P.loading = false;
  P.playing = false;
  P.restoreAt = curT;
  if (P.current && P.pos >= 0 && P.queue.length && (isThisDeviceActive(activeDeck) || !elsewherePlaying(activeDeck))) {
    syncedNowPlayingId = P.current.id;
    syncedNowPlayingPlaying = false;
    setNowPlaying(P.queue, P.pos, P.source, false, activeDeck, { endless: !!P.endless, pool: P.roundPool || '' });
  }
  saveCurrentToDeckSession(activeDeck);
  activeDeck = target;
  ls.set('playingDeck', activeDeck);
  mirrorDeckFromCloud(activeDeck);
  loadDeckSessionIntoP(activeDeck);
  return activeDeck;
}

// When nothing is playing on this device, switching `selectedDeck()` immediately switches `activeDeck`
// so `P` always reflects the selected deck.
on('deck', (nextDeck) => {
  if (isLocalMode()) return;
  const target = normalizeDeckId(nextDeck);
  if (!P.playing && !P.loading && target !== activeDeck) {
    syncPausedQueueSoon.cancel?.();
    saveCurrentToDeckSession(activeDeck);
    activeDeck = target;
    ls.set('playingDeck', activeDeck);
    mirrorDeckFromCloud(activeDeck);
    loadDeckSessionIntoP(activeDeck);
    maybeMirrorElsewhere();
    emit('track', P);
    emit('queue', P);
    emit('mode', P);
    emit('time', P);
    emit('playstate', P);
    updateMediaSession();
    persistSoon();
  } else if (target !== activeDeck) {
    mirrorDeckFromCloud(target);
  }
});

export function viewState(d = selectedDeck()) {
  const id = isLocalMode() ? 'a' : normalizeDeckId(d);
  if (id === playingDeck()) {
    const el = elsewherePlaying(id);
    const readOnly = !P.playing && !!el;
    const st = deckStatusInfo(id, {
      durationSec: P.current?.duration || 0,
      localPlaying: P.playing,
      localHasTrack: !el ? P.current : null,
    });
    return {
      deck: id,
      name: deckName(id),
      isPlayingDeck: true,
      readOnly,
      controlledBy: readOnly ? (el.label || 'another device') : '',
      queue: P.queue,
      pos: P.pos,
      current: P.current,
      playing: P.playing,
      remotePlaying: !!el?.playing,
      loading: P.loading,
      loadPct: P.loadPct,
      shuffle: P.shuffle,
      repeat: P.repeat,
      endless: P.endless,
      source: P.source,
      restoreAt: P.restoreAt || 0,
      status: st,
    };
  }
  mirrorDeckFromCloud(id);
  const el = elsewherePlaying(id);
  const s = deckSessions[id] || emptyDeckSession();
  const rawQueue = el ? el.queue : (s.queue?.length ? s.queue : (deckNowPlaying(id)?.queue || []));
  const rawPos = el ? el.pos : (s.queue?.length ? s.pos : (deckNowPlaying(id)?.pos ?? -1));
  const wantId = rawQueue?.[rawPos];
  const queue = (rawQueue || []).filter((tid) => lib.tracks.has(tid) && !isIdTrashed(tid));
  let pos = -1;
  if (queue.length) {
    const idx = wantId ? queue.indexOf(wantId) : -1;
    pos = idx >= 0 ? idx : Math.max(0, Math.min(rawPos >= 0 ? rawPos : 0, queue.length - 1));
  }
  const current = pos >= 0 ? (lib.tracks.get(queue[pos]) || null) : null;
  const st = deckStatusInfo(id, {
    durationSec: current?.duration || 0,
    localPlaying: false,
    localHasTrack: !el && current ? current : null,
  });
  return {
    deck: id,
    name: deckName(id),
    isPlayingDeck: false,
    readOnly: !!el,
    controlledBy: el ? (el.label || 'another device') : '',
    queue,
    pos,
    current,
    playing: false,
    remotePlaying: !!(el && el.playing && st.staleness !== 'stale'),
    loading: false,
    loadPct: 0,
    shuffle: !!s.shuffle,
    repeat: s.repeat || P.repeat,
    endless: !!(el ? el.endless : s.endless),
    source: (el ? el.source : s.source) || 'album',
    restoreAt: !el ? (s.t || 0) : 0,
    status: st,
  };
}

export function playTracks(ids, start = null, { shuffle = P.shuffle, source = 'album' } = {}) {
  ensureSelectedDeckActiveForPlay();
  const wantStartId = start != null ? ids[start] : null;
  ids = ids.filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
  if (!ids.length) return;
  if (wantStartId != null) {
    const idx = ids.indexOf(wantStartId);
    start = idx >= 0 ? idx : 0;
  }
  if (isOfflineMode()) {
    const wantOffStartId = start != null ? ids[start] : null;
    const offIds = ids.filter(isTrackReadyLocally);
    if (!offIds.length) { toast('None of these songs are downloaded for offline listening.'); return; }
    ids = offIds;
    if (wantOffStartId != null) {
      const idx = ids.indexOf(wantOffStartId);
      start = idx >= 0 ? idx : 0;
    }
  }
  P.source = source;
  P.endless = false; P.roundPool = ''; P.roundNote = ''; P.roundAt = -1; P.rounds = [];
  P.picked = new Set();
  P.shuffle = shuffle; ls.set('shuffle', shuffle);
  syncedNowPlayingId = null; syncedNowPlayingPlaying = false;
  if (shuffle) {
    const first = start == null ? (Math.random() * ids.length) | 0 : start;
    P.original = ids.slice();
    const rest = ids.slice(); const [f] = rest.splice(first, 1);
    P.queue = [f, ...shuffled(rest)];
    startAt(0);
  } else {
    P.original = null;
    P.queue = ids.slice();
    startAt(start ?? 0);
  }
  errors = 0;
  saveCurrentToDeckSession(playingDeck());
  emit('mode', P);
}
// Takes over whatever's playing on another device (or switches this device to playing the selected deck):
// loads its queue and position here and starts playing, immediately claiming "now playing" for this device
// on that deck. The device that was playing notices (at its own next song-end) and stops itself.
export function playHere(d = selectedDeck()) {
  const targetDeck = isLocalMode() ? 'a' : normalizeDeckId(d);
  if (selectedDeck() !== targetDeck) setSelectedDeck(targetDeck);
  ensureSelectedDeckActiveForPlay();
  const el = elsewherePlaying(targetDeck);
  if (!el) {
    if (P.queue.length) return doPlay();
    return;
  }
  const wantId = el.queue[el.pos];
  const ids = el.queue.filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
  if (!ids.length) return;
  const endless = !!el.endless;
  const pool = (el.pool === 'all' || el.pool === 'cool') ? el.pool : (endless ? 'all' : '');
  P.source = el.source || 'album';
  P.endless = endless; P.roundPool = pool; P.roundNote = ''; P.roundAt = -1; P.rounds = [];
  P.picked = new Set();
  P.shuffle = false; ls.set('shuffle', false);
  P.original = null;
  P.queue = ids;
  errors = 0;
  syncedNowPlayingId = null; syncedNowPlayingPlaying = false; // force a fresh claim once playback starts
  const startIdx = wantId ? P.queue.indexOf(wantId) : -1;
  startAt(startIdx >= 0 ? startIdx : Math.max(0, Math.min(el.pos, P.queue.length - 1)));
  saveCurrentToDeckSession(playingDeck());
  emit('mode', P);
}
// Keeps a device that isn't playing anything of its own showing the selected deck's real queue — without
// starting any audio. Runs whenever this device learns something new (a pull, coming back to
// the foreground, or the next song boundary elsewhere) or goes quiet (playback stops, loading
// finishes). Never touches a device that's actually playing or mid-load.
export function maybeMirrorElsewhere() {
  mirrorDeckFromCloud(otherDeck(playingDeck()));
  if (P.playing || P.loading) return;
  const d = playingDeck();
  const el = elsewherePlaying(d);
  if (!el || el.t === mirroredT) return;
  const wantId = el.queue[el.pos];
  const ids = el.queue.filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
  if (!ids.length) return;
  mirroredT = el.t;
  syncedNowPlayingId = null;
  syncedNowPlayingPlaying = false;
  const endless = !!el.endless;
  const pool = (el.pool === 'all' || el.pool === 'cool') ? el.pool : (endless ? 'all' : '');
  P.source = el.source || 'album';
  P.endless = endless; P.roundPool = pool; P.roundNote = ''; P.roundAt = -1; P.rounds = [];
  P.picked = new Set(); P.shuffle = false; P.original = null;
  P.queue = ids;
  const posIdx = wantId ? P.queue.indexOf(wantId) : -1;
  P.pos = posIdx >= 0 ? posIdx : Math.max(0, Math.min(el.pos, P.queue.length - 1));
  P.current = lib.tracks.get(P.queue[P.pos]) || null;
  P.restoreAt = 0;
  saveCurrentToDeckSession(d);
  emit('track', P); emit('queue', P); emit('mode', P);
  updateMediaSession();
}
on('state', () => {
  pruneTrashedFromQueue();
  maybeMirrorElsewhere();
  const d = playingDeck();
  if (!P.playing && !P.loading && isThisDeviceActive(d)) {
    if (applyRequests(d) > 0) syncPausedQueueSoon();
  }
  const other = otherDeck(d);
  if (!isLocalMode() && isThisDeviceActive(other)) {
    applyRequests(other);
  }
});
on('playstate', () => { if (!P.playing) maybeMirrorElsewhere(); });
on('loading', () => { if (!P.loading) maybeMirrorElsewhere(); });
on('library', maybeMirrorElsewhere);
// Shuffle everything: year-and-artist rounds, one after another. Falls back to a plain shuffle with no years.
export function startRounds() {
  ensureSelectedDeckActiveForPlay();
  const d = playingDeck();
  const r = buildRound();
  const all = lib.songs.filter((t) => !isOfflineMode() || isTrackReadyLocally(t.id)).map((t) => t.id);
  if (!r || !r.ids.length) {
    if (!all.length) { toast(isOfflineMode() ? 'No downloaded songs to shuffle offline.' : 'No songs in your library yet.'); return; }
    return playTracks(all, null, { shuffle: true, source: 'lib' });
  }
  const note = `${r.year}, plus ${r.artist}`;
  saveShuffle(r.ids, note, d);
  playTracks(r.ids, 0, { shuffle: false, source: isLocalMode() || d === 'a' ? 'shuffle' : 'shuffle:b' });
  P.original = null; P.shuffle = true; ls.set('shuffle', true);
  P.endless = true; P.roundPool = 'all'; P.roundNote = note; P.roundAt = -1; P.rounds = [];
  maybeTopUpRounds({ notify: false });
  saveCurrentToDeckSession(d);
  toast(P.roundNote);
  emit('mode', P); emit('queue', P); persistSoon();
}
// Cool Music shuffle: year-and-artist rounds restricted to albums currently on the Cool Music page.
export function startCoolRounds() {
  ensureSelectedDeckActiveForPlay();
  const d = playingDeck();
  const r = buildCoolRound();
  if (!r || !r.ids.length) {
    toast('No more cool albums.');
    return;
  }
  const note = formatRoundNote(r);
  saveShuffle(r.ids, note, d);
  playTracks(r.ids, 0, { shuffle: false, source: isLocalMode() || d === 'a' ? 'shuffle' : 'shuffle:b' });
  P.original = null; P.shuffle = true; ls.set('shuffle', true);
  P.endless = true; P.roundPool = 'cool'; P.roundNote = note; P.roundAt = -1; P.rounds = [];
  if (r.ids.length >= ROUND_SIZE) maybeTopUpRounds({ notify: false, notifyExhausted: false });
  saveCurrentToDeckSession(d);
  toast(P.roundNote);
  emit('mode', P); emit('queue', P); persistSoon();
}
// The Recently played shuffle tile: the latest round again, in the same order.
export function replayShuffle(d = selectedDeck()) {
  const targetDeck = isLocalMode() ? 'a' : normalizeDeckId(d);
  if (selectedDeck() !== targetDeck) setSelectedDeck(targetDeck);
  ensureSelectedDeckActiveForPlay();
  const s = savedShuffle(targetDeck);
  const ids = s ? s.ids.filter((id) => lib.tracks.has(id) && !isIdTrashed(id) && (!isOfflineMode() || isTrackReadyLocally(id))) : [];
  if (!ids.length) return startRounds();
  playTracks(ids, 0, { shuffle: false, source: isLocalMode() || targetDeck === 'a' ? 'shuffle' : 'shuffle:b' });
  P.roundNote = s.label || '';
  saveCurrentToDeckSession(targetDeck);
}
// A slot for "Play next" on the active playing device: if the up-next song is unlocked
// (or none exists), insert immediately after the current song (P.pos + 1). If the next song
// is locked (final 20 seconds, loading, handoff), insert behind the locked song.
function playNextSlot() {
  const L = lockedPos();
  if (L >= 0) {
    return { locked: true, at: L + 1, after: P.queue[L] };
  }
  return { locked: false, at: P.pos + 1, after: P.current?.id };
}

// "Play next": on the active playing device, inserts the song(s) right after the current
// song (P.pos + 1) while unlocked, or behind the locked track if locked in the final 20 seconds.
// Returns 'next' (plays next), 'after' (placed behind the locked track), or 'now' (started immediately).
export function playNext(ids) {
  ids = (ids || []).filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
  if (!ids.length) return 'none';
  if (isOfflineMode()) {
    ids = ids.filter(isTrackReadyLocally);
    if (!ids.length) { toast('None of these songs are downloaded for offline listening.'); return 'none'; }
  }
  const sel = selectedDeck();
  if (sel !== playingDeck()) {
    const s = deckSessions[sel];
    if (!s || s.pos < 0 || !s.queue?.length) {
      playTracks(ids, 0, { shuffle: false });
      return 'now';
    }
    const at = Math.min(s.pos + 1, s.queue.length);
    s.queue.splice(at, 0, ...ids);
    if (Array.isArray(s.original)) s.original.push(...ids);
    s.picked = [...new Set([...(s.picked || []), ...ids])];
    emit('queue', P);
    persistSoon();
    syncPausedOtherDeckSoon();
    return 'next';
  }
  if (P.pos < 0 || !P.current) { playTracks(ids, 0, { shuffle: false }); return 'now'; }
  const slot = playNextSlot();
  placeAt(slot, ids);
  saveCurrentToDeckSession(playingDeck());
  emit('queue', P); persistSoon(); syncPausedQueueSoon();
  if (!slot.locked) preloadNext();
  else preloadSoon();
  return slot.locked ? 'after' : 'next';
}
export const playAfterNext = playNext;
export function addToQueue(ids) {
  ids = (ids || []).filter((id) => lib.tracks.has(id) && !isIdTrashed(id));
  if (!ids.length) return;
  if (isOfflineMode()) {
    ids = ids.filter(isTrackReadyLocally);
    if (!ids.length) { toast('None of these songs are downloaded for offline listening.'); return; }
  }
  const sel = selectedDeck();
  if (sel !== playingDeck()) {
    const s = deckSessions[sel];
    if (!s || s.pos < 0 || !s.queue?.length) return playTracks(ids, 0, { shuffle: false });
    s.queue.push(...ids);
    if (Array.isArray(s.original)) s.original.push(...ids);
    s.picked = [...new Set([...(s.picked || []), ...ids])];
    emit('queue', P);
    persistSoon();
    syncPausedOtherDeckSoon();
    return;
  }
  if (P.pos < 0 || !P.current) return playTracks(ids, 0, { shuffle: false });
  for (const id of ids) P.picked.add(id);
  P.queue.push(...ids);
  P.original?.push(...ids);
  saveCurrentToDeckSession(playingDeck());
  emit('queue', P); persistSoon(); syncPausedQueueSoon();
}
// The song lined up next is locked on mirroring devices or during the final 20 seconds
// of playback on the active device (plus while loading or during handoff). While more
// than 20 seconds remain (or while paused on the active device), the up-next song can be moved, removed, or replaced.
export const UNLOCK_UNTIL = 20;
let lastLocked = -1;
export const lockedPos = (d = selectedDeck()) => {
  const id = isLocalMode() ? 'a' : normalizeDeckId(d);
  if (id !== playingDeck()) {
    const vs = viewState(id);
    if (!vs.current || vs.pos < 0 || vs.pos + 1 >= vs.queue.length) return -1;
    if (elsewherePlaying(id)) return vs.pos + 1;
    return -1;
  }
  if (!P.current || P.pos < 0 || P.pos + 1 >= P.queue.length) return -1;
  if (elsewherePlaying(id)) return P.pos + 1;
  if (P.loading || fade) return P.pos + 1;
  if (!P.playing) return -1;
  const { t, d: dur } = time();
  const rem = dur - t;
  if (dur <= 0 || !isFinite(rem) || rem <= UNLOCK_UNTIL) return P.pos + 1;
  return -1;
};
const lockedToast = () => toast('The next song is locked. Skip to it to change what comes after.');
export function removeAt(i) {
  const sel = selectedDeck();
  if (sel !== playingDeck()) {
    if (elsewherePlaying(sel)) return;
    const s = deckSessions[sel];
    if (!s || !s.queue?.length || i < 0 || i >= s.queue.length) return;
    const [id] = s.queue.splice(i, 1);
    if (i < s.pos) s.pos--;
    else if (i === s.pos && s.pos >= s.queue.length) s.pos = s.queue.length - 1;
    if (Array.isArray(s.original)) { const j = s.original.indexOf(id); if (j >= 0) s.original.splice(j, 1); }
    emit('queue', P); persistSoon(); syncPausedOtherDeckSoon();
    return;
  }
  if (!P.playing && elsewherePlaying(sel)) return;
  const L = lockedPos(sel);
  if (L >= 0 && i === L) { lockedToast(); return; }
  const oldNext = P.queue[P.pos + 1];
  if (Array.isArray(P.rounds)) {
    for (const r of P.rounds) if (i < r.at) r.at--;
  }
  if (i === P.pos) {
    P.queue.splice(i, 1);
    if (Array.isArray(P.rounds)) { P.rounds = P.rounds.filter((r) => r.at < P.queue.length); P.roundAt = P.rounds[0]?.at ?? -1; }
    if (P.queue.length > i) startAt(i, { autoplay: P.playing }); else { pause(); P.pos = P.queue.length - 1; }
  } else {
    const [id] = P.queue.splice(i, 1);
    if (i < P.pos) P.pos--;
    if (P.original) { const j = P.original.indexOf(id); if (j >= 0) P.original.splice(j, 1); }
    if (Array.isArray(P.rounds)) { P.rounds = P.rounds.filter((r) => r.at < P.queue.length); P.roundAt = P.rounds[0]?.at ?? -1; }
    maybeTopUpRounds({ notify: false });
  }
  saveCurrentToDeckSession(sel);
  emit('queue', P); persistSoon(); syncPausedQueueSoon();
  if (L === -1 && P.queue[P.pos + 1] !== oldNext) preloadNext();
  else preloadSoon();
}
export function moveItem(from, to) {
  const sel = selectedDeck();
  if (sel !== playingDeck()) {
    if (elsewherePlaying(sel)) return;
    const s = deckSessions[sel];
    if (!s || !s.queue?.length || from === to) return;
    const [x] = s.queue.splice(from, 1);
    s.queue.splice(to, 0, x);
    if (from === s.pos) s.pos = to;
    else if (from < s.pos && to >= s.pos) s.pos--;
    else if (from > s.pos && to <= s.pos) s.pos++;
    emit('queue', P); persistSoon(); syncPausedOtherDeckSoon();
    return;
  }
  if (!P.playing && elsewherePlaying(sel)) return;
  const L = lockedPos(sel);
  if (L >= 0 && from === L) { lockedToast(); return; }
  if (L >= 0 && from > L && to <= L) to = L + 1; // nothing goes ahead of the locked song
  if (from === to) return;
  const oldNext = P.queue[P.pos + 1];
  if (Array.isArray(P.rounds)) {
    for (const r of P.rounds) {
      if (from < r.at && to >= r.at) r.at--;
      else if (from >= r.at && to < r.at) r.at++;
    }
    P.roundAt = P.rounds[0]?.at ?? -1;
  }
  const [x] = P.queue.splice(from, 1);
  P.queue.splice(to, 0, x);
  if (from === P.pos) P.pos = to;
  else if (from < P.pos && to >= P.pos) P.pos--;
  else if (from > P.pos && to <= P.pos) P.pos++;
  saveCurrentToDeckSession(sel);
  emit('queue', P); persistSoon(); syncPausedQueueSoon();
  if (L === -1 && P.queue[P.pos + 1] !== oldNext) preloadNext();
  else preloadSoon();
}
export function clearUpcoming() {
  const sel = selectedDeck();
  if (sel !== playingDeck()) {
    if (elsewherePlaying(sel)) return;
    const s = deckSessions[sel];
    if (!s || !s.queue?.length) return;
    s.queue = s.queue.slice(0, s.pos + 1);
    s.original = null; s.endless = false; s.roundPool = ''; s.roundNote = ''; s.roundAt = -1; s.rounds = [];
    emit('queue', P); persistSoon(); syncPausedOtherDeckSoon();
    return;
  }
  if (!P.playing && elsewherePlaying(sel)) return;
  const L = lockedPos(sel);
  P.queue = P.queue.slice(0, L >= 0 ? L + 1 : P.pos + 1);
  P.original = null; P.endless = false; P.roundPool = ''; P.roundNote = ''; P.roundAt = -1; P.rounds = [];
  saveCurrentToDeckSession(sel);
  emit('queue', P); persistSoon(); syncPausedQueueSoon();
  if (P.playing && isThisDeviceActive(sel)) {
    setNowPlaying(P.queue, P.pos, P.source, true, sel, { endless: !!P.endless, pool: P.roundPool || '' });
  }
}
export function jumpTo(i) {
  if (selectedDeck() !== playingDeck()) ensureSelectedDeckActiveForPlay();
  startAt(i);
}
const preloadSoon = debounce(preloadNext, 1500);

// Makes sure the given song is the one right after the current one (moving it there if a
// reorder put something else in that spot).
function holdNext(id) {
  if (id == null || P.queue[P.pos + 1] === id) return;
  let j = P.queue.indexOf(id, P.pos + 1);
  if (j < 0) j = P.queue.indexOf(id);
  if (j < 0 || j === P.pos) return;
  P.queue.splice(j, 1);
  if (j < P.pos) P.pos--;
  P.queue.splice(P.pos + 1, 0, id);
}
export function toggleShuffle() {
  const sel = selectedDeck();
  if (sel !== playingDeck()) {
    if (elsewherePlaying(sel)) return;
    const s = deckSessions[sel];
    if (!s) return;
    if (s.shuffle) { s.endless = false; s.roundPool = ''; s.roundNote = ''; s.roundAt = -1; s.rounds = []; }
    if (!s.queue?.length || s.pos < 0) { s.shuffle = !s.shuffle; emit('mode', P); persistSoon(); return; }
    const cur = s.queue[s.pos];
    if (!s.shuffle) {
      s.original = s.queue.slice();
      const rest = s.queue.slice(); rest.splice(s.pos, 1);
      s.queue = [cur, ...shuffled(rest)];
      s.pos = 0;
    } else if (Array.isArray(s.original) && s.original.length) {
      s.queue = s.original; s.original = null;
      s.pos = Math.max(0, s.queue.indexOf(cur));
    }
    s.shuffle = !s.shuffle;
    emit('mode', P); emit('queue', P); persistSoon(); syncPausedOtherDeckSoon();
    return;
  }
  if (!P.playing && elsewherePlaying(sel)) return;
  if (P.shuffle) { P.endless = false; P.roundPool = ''; P.roundNote = ''; P.roundAt = -1; P.rounds = []; }
  if (!P.current) { P.shuffle = !P.shuffle; ls.set('shuffle', P.shuffle); saveCurrentToDeckSession(sel); emit('mode', P); return; }
  const cur = P.current.id;
  const oldNext = P.queue[P.pos + 1];
  const lock = lockedPos(sel) >= 0 ? P.queue[lockedPos(sel)] : null;
  if (!P.shuffle) {
    P.original = P.queue.slice();
    const rest = P.queue.slice(); rest.splice(P.pos, 1);
    const keep = lock != null ? rest.splice(P.pos, 1) : [];
    P.queue = [cur, ...keep, ...shuffled(rest)];
    P.pos = 0;
  } else if (P.original) {
    P.queue = P.original; P.original = null;
    P.pos = Math.max(0, P.queue.indexOf(cur));
    if (lock != null) holdNext(lock);
  }
  P.shuffle = !P.shuffle; ls.set('shuffle', P.shuffle);
  saveCurrentToDeckSession(sel);
  emit('mode', P); emit('queue', P); persistSoon(); syncPausedQueueSoon();
  if (P.playing && isThisDeviceActive(sel)) {
    setNowPlaying(P.queue, P.pos, P.source, true, sel, { endless: !!P.endless, pool: P.roundPool || '' });
  }
  if (lockedPos(sel) === -1 && P.queue[P.pos + 1] !== oldNext) preloadNext();
  else preloadSoon();
}
export function cycleRepeat() {
  P.repeat = { off: 'all', all: 'one', one: 'off' }[P.repeat];
  ls.set('repeat', P.repeat);
  if (deckSessions[selectedDeck()]) deckSessions[selectedDeck()].repeat = P.repeat;
  emit('mode', P);
}

// ── Settings ──
export function setCrossfade(s) { P.crossfade = s; ls.set('crossfade', s); }
export function setPreload(v) { P.preload = v; ls.set('preload', v); }
export function setAutoplay(v) { P.autoplay = v; ls.set('autoplay', v); }
export function setEffects(v) { P.effects = v; ls.set('effects', v); }

// ── Sleep timer ──
let sleepTimer = null;
export function setSleep(min) {
  clearInterval(sleepTimer);
  P.sleepEnd = min === 'end';
  P.sleepAt = typeof min === 'number' && min > 0 ? Date.now() + min * 60000 : 0;
  if (P.sleepAt) sleepTimer = setInterval(() => { if (P.sleepAt && Date.now() >= P.sleepAt) sleepNow(); }, 1000);
  emit('sleep', P);
}
function sleepNow() {
  P.sleepAt = 0; clearInterval(sleepTimer);
  const start = Date.now();
  const t = setInterval(() => {
    const k = Math.min(1, (Date.now() - start) / 8000);
    setElVol(A, 1 - k);
    if (k >= 1) { clearInterval(t); noKeepOnce = true; pause(); setElVol(A, 1); }
  }, 80);
  emit('sleep', P);
}

// ── Keep Crate awake while paused (Android) ──
// Chrome freezes a background page that has gone quiet, usually a minute or two after the music stops,
// and a frozen page can't hear the widget, notification, headset or car buttons: they queue up until
// you open the app (the playback log showed exactly that). So after you pause, Crate keeps playing a
// sound too quiet to hear but not quite silent (Chrome ignores true silence) for up to 30 minutes.
// It stops as soon as music plays again, when the time is up, or if another app takes the audio.
// Only after a pause you (or Crate) made: an interruption by another app is left alone, so Crate never
// grabs the audio back from a call, a podcast or another music app.
export const keepAwakeOn = () => ls.get('keepPaused', true);
export function setKeepAwake(on) { ls.set('keepPaused', !!on); if (!on) stopKeep('turned off in Settings'); }
const isAndroid = /Android/.test(navigator.userAgent);
let keepTimer = 0, ownAt = 0, noKeepOnce = false, keepSrc = null, keepGain = null, keepCtx = null, keepOn = null;
const KEEP_MS = () => ls.get('keepPausedMs', 30 * 60 * 1000);
// v55: the quiet sound goes through Crate's audio engine (Web Audio), not a second <audio> player.
// In v54 a separate short looping player made Android drop the music widget the moment you paused;
// the audio engine isn't a media player, so the widget should stay with your paused song, while Chrome
// should still count its output as sound. Uses the equalizer's engine when audio effects are on,
// or a small engine of its own otherwise.
function keepContext() {
  ensureGraph();
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  return (keepCtx ||= new AC());
}
// Every pause, play, skip or seek that Crate itself makes counts as "you".
function own() { ownAt = Date.now(); stopKeep('playback changed'); }
function startKeep() {
  if (P.keeping) return;
  const c = keepContext();
  if (!c) return;
  try {
    if (c.state !== 'running') c.resume?.()?.catch?.(() => {});
    // Two seconds of noise at about -60 dBFS, looped: far below hearing, above Chrome's cut-off for "silent".
    const n = Math.round(c.sampleRate * 2), buf = c.createBuffer(1, n, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * 0.0015;
    keepSrc = c.createBufferSource(); keepSrc.buffer = buf; keepSrc.loop = true;
    keepGain = c.createGain(); keepGain.gain.value = 1;
    keepSrc.connect(keepGain); keepGain.connect(c.destination);
    keepSrc.start();
    // If the engine gets suspended or interrupted (a call, another app), let it go rather than fight.
    keepOn = { c, f: () => { if (P.keeping && c.state !== 'running') stopKeep(`audio engine ${c.state} (another app or a call took the audio?)`); } };
    c.addEventListener('statechange', keepOn.f);
    P.keeping = true; emit('keep', P);
    clearTimeout(keepTimer);
    keepTimer = setTimeout(() => stopKeep(`${Math.round(KEEP_MS() / 60000)} minutes passed`), KEEP_MS());
  } catch {}
}
function stopKeep(why = 'stopped') {
  clearTimeout(keepTimer);
  if (!P.keeping) return;
  P.keeping = false; emit('keep', P);
  try { keepSrc?.stop(); } catch {}
  try { keepSrc?.disconnect(); keepGain?.disconnect(); } catch {}
  if (keepOn) { keepOn.c.removeEventListener('statechange', keepOn.f); keepOn = null; }
  keepSrc = keepGain = null;
}
export const keepActive = () => !!(P.keeping && keepSrc);
// The music element's own 'pause' event: start the keep-alive if this was a pause you (or Crate) made.
function maybeKeep(a) {
  const skip = noKeepOnce; noKeepOnce = false;
  if (skip || !isAndroid || !keepAwakeOn() || a.ended || !P.current || P.loading) return;
  if (Date.now() - ownAt >= 1500) return; // an interruption by another app: leave the audio to it
  startKeep();
}

// ── Media Session (lock screen, headphones, keyboard media keys) ──
function setMsState() { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = P.playing ? 'playing' : 'paused'; }
on('playstate', setMsState);
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !P.current) return;
  const t = P.current;
  const album = lib.albums.get(t.akey);
  const art = artCached(t.art);
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.artist || album?.artist || '', album: t.album || '',
      artwork: art?.url ? [{ src: art.url, sizes: '512x512', type: 'image/jpeg' }] : [],
    });
  } catch {}
  if (!art) artFor(t.art).then((a) => { if (a && P.current === t) updateMediaSession(); });
}
function registerSessionHandlers() {
  if (!('mediaSession' in navigator)) return;
  const set = (k, f) => { try { navigator.mediaSession.setActionHandler(k, f); } catch {} };
  const via = (_name, fn) => (d) => fn(d);
  set('play', via('play', resumePlayingDeck)); set('pause', via('pause', pause)); set('stop', via('stop', pause));
  set('previoustrack', via('previous', prev)); set('nexttrack', via('next', next));
  set('seekto', via('seek', (d) => seek(d.seekTime)));
  set('seekbackward', via('seek back', (d) => seek(time().t - (d.seekOffset || 10))));
  set('seekforward', via('seek forward', (d) => seek(time().t + (d.seekOffset || 10))));
}
registerSessionHandlers();
// After a call or another app interrupts the music, Android can drop Crate's notification (which is what the
// widget and the car talk to). Telling it everything again when the music resumes, or when you come back to
// the app, lets it rebuild that notification.
export let sessionReasserts = 0;
function reassertSession() {
  if (!('mediaSession' in navigator) || !P.current) return;
  sessionReasserts++;
  registerSessionHandlers();
  updateMediaSession();
  setMsState();
  posState();
}
const reassertSoon = debounce(reassertSession, 400);
document.addEventListener('visibilitychange', () => { if (!document.hidden) reassertSoon(); });
addEventListener('pageshow', reassertSoon);
addEventListener('focus', reassertSoon);

// ── Session persistence (per-deck local sessions in 'session', compatible with legacy single-session shape) ──
const persist = () => {
  saveCurrentToDeckSession(playingDeck());
  const cur = deckSessions[playingDeck()] || emptyDeckSession();
  idb.put('kv', {
    ...cur,
    playingDeck: playingDeck(),
    decks: {
      a: deckSessions.a,
      b: deckSessions.b,
    },
  }, 'session').catch(() => {});
};
const persistSoon = debounce(persist, 2500);
export const persistNow = () => persistSoon.flush();
setInterval(() => { if (P.playing) persist(); }, 15000);

export async function restoreSession() {
  const s = await idb.get('kv', 'session');
  if (s) {
    if (s.decks && typeof s.decks === 'object') {
      if (s.decks.a && typeof s.decks.a === 'object') deckSessions.a = { ...emptyDeckSession(), ...s.decks.a };
      if (s.decks.b && typeof s.decks.b === 'object') deckSessions.b = { ...emptyDeckSession(), ...s.decks.b };
    } else if (Array.isArray(s.queue) && s.queue.length) {
      deckSessions.a = { ...emptyDeckSession(), ...s };
    }
  }
  // If a deck has no local session yet, seed from synced deckNowPlaying if available.
  for (const d of ['a', 'b']) {
    if (!deckSessions[d].queue?.length) {
      const np = deckNowPlaying(d);
      if (np?.active && Array.isArray(np.queue) && np.queue.length) {
        const endless = !!np.endless;
        const pool = (np.pool === 'all' || np.pool === 'cool') ? np.pool : (endless ? 'all' : '');
        deckSessions[d] = {
          ...emptyDeckSession(),
          queue: np.queue.slice(),
          pos: typeof np.pos === 'number' ? np.pos : 0,
          source: np.source || 'album',
          endless,
          roundPool: pool,
          roundNote: '',
          roundAt: -1,
          rounds: [],
        };
      }
    }
  }
  activeDeck = isLocalMode() ? 'a' : selectedDeck();
  ls.set('playingDeck', activeDeck);
  mirrorDeckFromCloud(otherDeck(activeDeck));
  // Something else is already the active device on this deck (learned from the state load that already ran):
  // mirror that queue instead of reviving this device's own, possibly stale, last session.
  if (elsewherePlaying(activeDeck)) {
    maybeMirrorElsewhere();
    return;
  }
  loadDeckSessionIntoP(activeDeck);
  if (!P.current) return;
  maybeTopUpRounds({ notify: false, notifyExhausted: false });
  saveCurrentToDeckSession(activeDeck);
  emit('track', P); emit('queue', P); emit('time', P);
  updateMediaSession();
}
