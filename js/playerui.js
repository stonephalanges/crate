import { lib, artFor, thumbFor } from './library.js';
import * as PL from './player.js';
import * as S from './state.js';
import { lyricsFor } from './extras.js';
import { $, $$, esc, h, fmtTime, on, toast, isLocalMode, isOfflineMode } from './util.js';
import { artHTML, hydrateArt, icon, albumHref, artistHref, trackMenu, openModal, dragReorder, closeMenu, requestStatusHTML, requestStatusSig, deckSwitchHTML } from './ui.js';

const { P } = PL;
const np = $('#np'), body = $('.np-body', np);
const desktop = () => innerWidth > 760;
const DEFAULT_TINT = '228, 182, 96';

function renderDeckSwitchers() {
  const barDecks = $('#barDecks');
  const npDeckRow = $('#npDeckRow');
  const npDecks = $('#npDecks');
  const npDeckNote = $('#npDeckNote');
  if (isLocalMode()) {
    if (barDecks) { barDecks.hidden = true; barDecks.innerHTML = ''; }
    if (npDeckRow) npDeckRow.hidden = true;
    return;
  }
  if (barDecks) {
    barDecks.hidden = false;
    barDecks.innerHTML = deckSwitchHTML('bar-deck-switch');
  }
  if (npDeckRow && npDecks) {
    npDeckRow.hidden = false;
    npDecks.innerHTML = deckSwitchHTML('np-deck-switch');
  }
  if (npDeckNote) {
    const vs = PL.viewState();
    const other = S.otherDeck(vs.deck);
    const otherVs = PL.viewState(other);
    const otherSt = otherVs.status;
    if (!vs.isPlayingDeck && P.current) {
      const pDeck = PL.playingDeck();
      const pName = S.deckName(pDeck);
      npDeckNote.innerHTML = `<span><b>${esc(pName)}</b> ${P.playing ? 'playing' : 'paused'}</span> <button type="button" class="deck-link-btn" data-deck-switch="${esc(pDeck)}">Switch</button>`;
      npDeckNote.hidden = false;
    } else if (otherSt.active && otherVs.current) {
      npDeckNote.innerHTML = `<span><b>${esc(otherSt.name)}</b> · ${esc(otherSt.playing ? 'playing' : 'paused')}</span> <button type="button" class="deck-link-btn" data-deck-switch="${esc(other)}">Switch</button>`;
      npDeckNote.hidden = false;
    } else {
      npDeckNote.innerHTML = '';
      npDeckNote.hidden = true;
    }
  }
}

export function initPlayerUI() {
  const onDeckClick = (e) => {
    const b = e.target.closest('[data-deck-switch]');
    if (!b) return;
    e.stopPropagation();
    S.setSelectedDeck(b.dataset.deckSwitch);
  };
  $('#barDecks')?.addEventListener('click', onDeckClick);
  $('#npDeckRow')?.addEventListener('click', onDeckClick);

  // Bar
  $('#playBtn').onclick = PL.toggle;
  $('#miniPlay').onclick = PL.toggle;
  $('#npPlay').onclick = PL.toggle;
  $('#prevBtn').onclick = $('#npPrev').onclick = PL.prev;
  $('#nextBtn').onclick = $('#npNext').onclick = PL.next;
  $('#shuffleBtn').onclick = $('#npShuffle').onclick = PL.toggleShuffle;
  $('#repeatBtn').onclick = $('#npRepeat').onclick = PL.cycleRepeat;
  $('#barFav').onclick = $('#npFav').onclick = () => { const t = PL.viewState().current; if (t) S.toggleFav(t.id); };
  $('#barTrack').onclick = () => { if (PL.viewState().current || P.current || !isLocalMode()) openNP(desktop() ? 'queue' : 'art'); };
  $('#queueBtn').onclick = () => (np.hidden ? openNP('queue') : body.dataset.show === 'queue' ? closeNP() : setTab('queue'));
  $('#lyricsBtn').onclick = () => (np.hidden ? openNP('lyrics') : body.dataset.show === 'lyrics' ? closeNP() : setTab('lyrics'));
  $('#eqBtn').onclick = $('#npEq').onclick = openEq;
  $('#npClose').onclick = () => closeNP();
  $('#npSleep').onclick = openSleep;
  $('#npRate').onclick = () => {
    const rates = [0.75, 1, 1.25, 1.5];
    PL.setRate(rates[(rates.indexOf(P.rate) + 1) % rates.length]);
  };
  $('#npMore').onclick = (e) => {
    const t = PL.viewState().current;
    if (t) trackMenu(e.currentTarget, [t.id], { title: t.title, sub: t.artist });
  };
  for (const b of $$('[data-np]', np)) b.onclick = () => setTab(b.dataset.np);
  addEventListener('popstate', () => { if (!np.hidden) closeNP(true); });
  np.addEventListener('click', (e) => { if (e.target.closest('a[href^="#/"]')) closeNP(); });

  // Seek bars
  for (const [id, cur] of [['#seek', '#curTime'], ['#npSeek', '#npCur']]) {
    const r = $(id);
    r.addEventListener('input', () => {
      scrubbing = true;
      const { d } = PL.time();
      $(cur).textContent = fmtTime((r.value / 1000) * d);
      setP(r, r.value / 10);
    });
    r.addEventListener('change', () => { scrubbing = false; const { d } = PL.time(); if (d) PL.seek((r.value / 1000) * d); });
  }
  // Volume
  if (!PL.canSetVolume) $('#volWrap').hidden = true;
  $('#vol').addEventListener('input', (e) => PL.setVolume(e.target.value / 100));
  $('#muteBtn').onclick = PL.toggleMute;
  onVolume();

  on('track', onTrack);
  on('playstate', onPlaystate);
  on('loading', onLoading);
  on('time', onTime);
  on('mode', onMode);
  on('volume', onVolume);
  on('queue', () => { queueDirty = true; if (!np.hidden) renderQueueSoon(); });
  let reqSig = requestStatusSig();
  let lastControlledBy = '';
  const checkQueueControl = () => {
    renderDeckSwitchers();
    const vs = PL.viewState();
    const ctrl = `${vs.deck}:${vs.readOnly ? vs.controlledBy : ''}:${vs.status.t || 0}:${vs.status.playing ? 1 : 0}`;
    if (ctrl !== lastControlledBy) {
      lastControlledBy = ctrl;
      if (!vs.isPlayingDeck) onTrack();
      queueDirty = true;
      if (!np.hidden) renderQueueSoon();
    }
  };
  on('playstate', checkQueueControl);
  on('state', () => {
    renderDeckSwitchers();
    updateFav(); onPlaystate(); checkQueueControl();
    const sig = requestStatusSig();
    if (sig !== reqSig) { reqSig = sig; queueDirty = true; if (!np.hidden) renderQueueSoon(); }
  });
  on('deck', () => {
    renderDeckSwitchers();
    onMode();
    onTrack();
    onPlaystate();
    queueDirty = true;
    if (!np.hidden) {
      renderQueueSoon();
      if (body.dataset.show === 'lyrics') loadLyrics();
    }
  });
  setInterval(() => {
    if (!isLocalMode() && document.visibilityState === 'visible') {
      renderDeckSwitchers();
      if (PL.isViewingOtherDeck()) {
        refreshText();
        if (!np.hidden) renderQueueSoon();
      }
    }
  }, 60_000);
  on('sleep', updateSleep);
  on('rate', () => { $('#npRate span').textContent = `${P.rate}×`; $('#npRate').setAttribute('aria-pressed', P.rate !== 1); });
  on('art', (key) => { if (PL.viewState().current?.art === key) onTrack(); });
  on('library', () => { renderDeckSwitchers(); refreshText(); if (PL.isViewingOtherDeck()) onTrack(); });

  dragReorder($('#npQueue'), { item: '.q-row.up:not(.locked):not(.readonly)', handle: '.q-handle', onMove: PL.moveItem });
  $('#npQueue').addEventListener('click', (e) => {
    const vs = PL.viewState();
    if (vs.readOnly) return;
    const row = e.target.closest('.q-row');
    if (e.target.closest('[data-clear]')) { PL.clearUpcoming(); return; }
    if (!row || e.target.closest('.q-handle')) return;
    const i = +row.dataset.i;
    if (e.target.closest('[data-rm]')) { PL.removeAt(i); return; }
    if (i !== vs.pos || !vs.isPlayingDeck) PL.jumpTo(i);
  });
  $('#npLyrics').addEventListener('click', (e) => {
    const p = e.target.closest('p[data-t]');
    if (p) { PL.seek(+p.dataset.t); if (!P.playing) PL.play(); }
  });
  $('#npLyrics').addEventListener('wheel', () => { userScrolledAt = Date.now(); }, { passive: true });
  for (const ev of ['wheel', 'touchmove']) $('#npQueue').addEventListener(ev, () => { queueScrolledAt = Date.now(); }, { passive: true });
  $('#npLyrics').addEventListener('touchmove', () => { userScrolledAt = Date.now(); }, { passive: true });

  initPullToClose();
  initKeys();
  renderDeckSwitchers();
  onMode(); onTrack(); onPlaystate();
}

// ── Pull down to close ──
// Swipe down (touch) or click and drag down (mouse) on the parts of Now playing
// that do nothing, including the album art, and the page follows your finger and
// closes. Buttons, sliders, links and the Up next and lyrics lists are left
// alone, and tapping empty space still does nothing. The down arrow still works.
function initPullToClose() {
  const BUSY = 'button, a, input, select, textarea, label, [role="tab"], .np-tabs, .np-deck-row, .np-panel, .scrub, .controls, .np-extras';
  const stage = $('.np-stage', np);
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  let g = null, suppressUntil = 0;
  let touchStart = null;
  const reset = () => { np.style.transition = ''; np.style.transform = ''; np.style.opacity = ''; np.classList.remove('pulling'); };
  const canPullTarget = (target) => {
    if (target.closest(BUSY)) return false;
    if (stage && target.closest('.np-stage') && stage.scrollTop > 2) return false;
    return true;
  };
  const isAnimatingIn = () => np.classList.contains('open') && !!np.getAnimations?.().some((a) => a.playState === 'running');

  np.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { touchStart = null; return; }
    if (!canPullTarget(e.target) || isAnimatingIn()) { touchStart = null; return; }
    const t = e.touches[0];
    touchStart = { x: t.clientX, y: t.clientY, stageTop: stage ? stage.scrollTop : 0 };
  }, { passive: true });

  // Prevent Android Chrome from hijacking a downward swipe on .np-stage (which has overflow-y: auto)
  // and firing pointercancel before pointermove can track the pull-to-close gesture.
  np.addEventListener('touchmove', (e) => {
    if (!touchStart || e.touches.length !== 1) return;
    if (g?.pulling) { e.preventDefault(); return; }
    const t = e.touches[0];
    const dx = t.clientX - touchStart.x, dy = t.clientY - touchStart.y;
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    if (dy > 0 && dy >= Math.abs(dx) * 1.2 && (!stage || stage.scrollTop <= 2)) {
      e.preventDefault();
    } else {
      touchStart = null;
    }
  }, { passive: false });

  np.addEventListener('touchend', () => { touchStart = null; }, { passive: true });
  np.addEventListener('touchcancel', () => { touchStart = null; }, { passive: true });

  np.addEventListener('pointerdown', (e) => {
    if (g || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (!canPullTarget(e.target)) return;
    if (isAnimatingIn()) return; // still sliding in
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), pulling: false, dy: 0 };
  });

  np.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.pulling) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      // Must head downward, and be clearly more down than sideways.
      if (dy <= 0 || dy < Math.abs(dx) * 1.2) { g = null; return; }
      if (stage && e.target?.closest?.('.np-stage') && stage.scrollTop > 2) { g = null; return; }
      g.pulling = true;
      try { np.setPointerCapture(e.pointerId); } catch {}
      np.classList.add('pulling');
      window.getSelection?.()?.removeAllRanges();
      np.style.transition = 'none';
    }
    g.dy = Math.max(0, dy);
    np.style.transform = `translateY(${g.dy}px)`;
    np.style.opacity = String(Math.max(0.5, 1 - g.dy / (innerHeight * 2)));
  });

  const finish = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const { pulling, dy, t } = g;
    g = null;
    if (!pulling) return;
    suppressUntil = performance.now() + 400; // letting go isn't a click
    const fast = performance.now() - t < 300 && dy > 60;
    if (e.type !== 'pointercancel' && (dy > Math.min(140, innerHeight * 0.2) || fast)) {
      if (calm()) { closeNP(); reset(); return; }
      np.style.transition = 'transform .2s ease-in, opacity .2s';
      np.style.transform = `translateY(${innerHeight}px)`;
      np.style.opacity = '0';
      setTimeout(() => { closeNP(); reset(); }, 210);
    } else if (calm()) reset();
    else {
      np.style.transition = 'transform .2s ease, opacity .2s';
      np.style.transform = ''; np.style.opacity = '';
      setTimeout(reset, 220);
    }
  };
  np.addEventListener('pointerup', finish);
  np.addEventListener('pointercancel', finish);
  np.addEventListener('click', (e) => { if (performance.now() < suppressUntil) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// ── Now playing basics ──
function setP(r, pct) { r.style.setProperty('--p', `${pct}%`); }
let scrubbing = false;

function setArt(el, t) {
  el.dataset.art = t?.art || '';
  el.classList.remove('has-img');
  el.innerHTML = `<span class="ph">${esc((t?.album || t?.title || '♪').replace(/^the\s+/i, '').slice(0, 1))}</span>`;
  if (t) hydrateArt(el);
}
function setTint(color) {
  let c = color || DEFAULT_TINT;
  const [r, g, b] = c.split(',').map(Number);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (lum < 70) { const k = (70 - lum) / 255 + 0.15; c = [r, g, b].map((x) => Math.round(x + (255 - x) * k)).join(','); }
  document.documentElement.style.setProperty('--tint', c);
}

function formatBarSub(vs, t, album) {
  const meta = t ? [t.artist || album?.artist, t.album].filter(Boolean).join(', ') : '';
  if (isLocalMode()) return meta;
  if (!vs.isPlayingDeck) {
    const prefix = `${vs.name}${vs.status.shortLabel ? ' · ' + vs.status.shortLabel : ''}`;
    if (meta) return `${prefix} — ${meta}`;
    if (P.current) return `${prefix} · ${S.deckName(PL.playingDeck())} has “${P.current.title}”`;
    return prefix;
  }
  const other = S.otherDeck(vs.deck);
  const otherVs = PL.viewState(other);
  if ((otherVs.status.active || otherVs.current) && meta) return `${vs.name} · ${meta}`;
  return meta;
}

function onTrack() {
  renderDeckSwitchers();
  const vs = PL.viewState();
  const t = vs.current;
  const album = t && lib.albums.get(t.akey);
  $('#barTitle').textContent = t ? t.title : (!isLocalMode() ? `Nothing playing on ${vs.name}` : 'Nothing playing');
  $('#barSub').textContent = formatBarSub(vs, t, album);
  setArt($('#barArt'), t);
  setArt($('#npArt'), t);
  $('#npTitle').textContent = t ? t.title : (!isLocalMode() ? `Nothing playing on ${vs.name}` : '');
  $('#npSub').innerHTML = t
    ? `${t.artist ? `<a href="${artistHref(t.artist)}">${esc(t.artist)}</a>` : ''}${t.artist && t.album ? ', ' : ''}${t.album ? `<a href="${albumHref(t.akey)}">${esc(t.album)}</a>` : ''}`
    : (!isLocalMode() ? esc(vs.status.summaryText) : '');
  const titleTrack = P.current || t;
  const titleAlbum = titleTrack && lib.albums.get(titleTrack.akey);
  document.title = titleTrack ? `${titleTrack.title}, ${titleTrack.artist || titleAlbum?.artist || ''} · Crate` : 'Crate';
  $('#bar').classList.toggle('no-track', !t); // not 'empty': that's the page empty-state style, which shrank the bar to 460px
  if (!isLocalMode() && !t) $('#bar').classList.remove('no-track');
  updateFav();
  if (t) {
    const th = thumbFor(t.art);
    if (th?.color) setTint(th.color);
    artFor(t.art).then((a) => { if (PL.viewState().current === t && (a?.color || !th)) setTint(a?.color); });
  }
  else setTint();
  onTime();
  if (!np.hidden) { renderQueueSoon(); if (body.dataset.show === 'lyrics') loadLyrics(); }
}
function refreshText() {
  const vs = PL.viewState();
  const t = vs.current;
  if (!t) {
    if (!isLocalMode()) {
      $('#barTitle').textContent = `Nothing playing on ${vs.name}`;
      $('#barSub').textContent = formatBarSub(vs, null, null);
    }
    return;
  }
  const album = lib.albums.get(t.akey);
  $('#barTitle').textContent = t.title;
  $('#barSub').textContent = formatBarSub(vs, t, album);
  $('#npTitle').textContent = t.title;
  $('#npSub').innerHTML = `${t.artist ? `<a href="${artistHref(t.artist)}">${esc(t.artist)}</a>` : ''}${t.artist && t.album ? ', ' : ''}${t.album ? `<a href="${albumHref(t.akey)}">${esc(t.album)}</a>` : ''}`;
  const titleTrack = P.current || t;
  const titleAlbum = titleTrack && lib.albums.get(titleTrack.akey);
  document.title = `${titleTrack.title}, ${titleTrack.artist || titleAlbum?.artist || ''} · Crate`;
  if (!np.hidden) renderQueueSoon();
}
function updateFav() {
  const t = PL.viewState().current;
  const f = t && S.isFav(t.id);
  for (const b of [$('#barFav'), $('#npFav')]) {
    b.setAttribute('aria-pressed', !!f);
    b.innerHTML = icon(f ? 'heart-fill' : 'heart');
    b.disabled = !t;
  }
}
function onPlaystate() {
  renderDeckSwitchers();
  const vs = PL.viewState();
  const isPlayingHere = vs.isPlayingDeck && P.playing;
  const here = !isPlayingHere && S.elsewherePlaying(vs.deck);
  const i = icon(isPlayingHere ? 'pause' : 'play');
  const label = isPlayingHere ? 'Pause' : here ? `Play ${vs.name} here` : `Play ${!isLocalMode() ? vs.name : ''}`.trim();
  for (const b of [$('#playBtn'), $('#npPlay'), $('#miniPlay')]) {
    b.innerHTML = i;
    b.setAttribute('aria-label', label);
    b.classList.toggle('play-here', !!here);
  }
  if (P.playing) startViz();
}
function onLoading() {
  const vs = PL.viewState();
  const busy = vs.isPlayingDeck && P.loading;
  for (const b of [$('#playBtn'), $('#npPlay'), $('#miniPlay')]) b.classList.toggle('busy', busy);
  $('#barLoad').style.width = busy ? `${Math.round(P.loadPct * 100)}%` : '0';
  if (!P.loading && !np.hidden && body.dataset.show === 'lyrics' && lyrFor !== vs.current?.id + ':b') loadLyrics();
}
function onTime() {
  const vs = PL.viewState();
  if (!vs.isPlayingDeck) {
    const t = vs.restoreAt || 0;
    const d = vs.current?.duration || 0;
    const v = d ? Math.round((t / d) * 1000) : 0;
    for (const [r, c, du] of [['#seek', '#curTime', '#durTime'], ['#npSeek', '#npCur', '#npDur']]) {
      const el = $(r);
      el.value = v;
      el.disabled = !!vs.readOnly || !vs.current;
      setP(el, v / 10);
      $(c).textContent = fmtTime(t) || '0:00';
      $(du).textContent = fmtTime(d) || '0:00';
    }
    return;
  }
  for (const r of ['#seek', '#npSeek']) $(r).disabled = false;
  const { t, d } = PL.time();
  if (!scrubbing) {
    const v = d ? Math.round((t / d) * 1000) : 0;
    for (const [r, c, du] of [['#seek', '#curTime', '#durTime'], ['#npSeek', '#npCur', '#npDur']]) {
      $(r).value = v; setP($(r), v / 10);
      $(c).textContent = fmtTime(t) || '0:00';
      $(du).textContent = fmtTime(d) || '0:00';
    }
  }
  syncLyrics(t);
}
function onMode() {
  const vs = PL.viewState();
  for (const id of ['#shuffleBtn', '#npShuffle']) $(id).setAttribute('aria-pressed', vs.shuffle);
  for (const id of ['#repeatBtn', '#npRepeat']) {
    const b = $(id);
    b.setAttribute('aria-pressed', vs.repeat !== 'off');
    b.innerHTML = icon(vs.repeat === 'one' ? 'repeat1' : 'repeat');
    b.setAttribute('aria-label', { off: 'Repeat is off', all: 'Repeating all', one: 'Repeating this song' }[vs.repeat]);
  }
}
function onVolume() {
  const v = P.muted ? 0 : Math.round(P.volume * 100);
  $('#vol').value = v; setP($('#vol'), v);
  $('#muteBtn').innerHTML = icon(P.muted || P.volume === 0 ? 'mute' : 'volume');
}

// ── Now playing sheet ──
let npSyncAt = 0;
function syncOnOpenNP() {
  if (isLocalMode() || isOfflineMode() || P.playing || P.loading) return;
  if (PL.isThisDeviceActive(PL.playingDeck()) && !S.elsewherePlaying(PL.playingDeck())) return;
  const now = Date.now();
  if (now - npSyncAt < 5000 || now - S.lastSynced() < 5000) return;
  npSyncAt = now;
  S.pull().then(() => PL.maybeMirrorElsewhere()).catch(() => {});
}
function openNP(tab) {
  closeMenu();
  if (np.hidden) {
    np.hidden = false;
    np.classList.remove('open'); void np.offsetWidth; np.classList.add('open');
    window.history.pushState({ np: 1 }, '');
  }
  syncOnOpenNP();
  queueScrolledAt = 0;
  setTab(tab);
  startViz();
}
function closeNP(fromPop = false) {
  if (np.hidden) return;
  np.hidden = true;
  stopViz();
  $('#queueBtn').setAttribute('aria-pressed', 'false');
  $('#lyricsBtn').setAttribute('aria-pressed', 'false');
  if (!fromPop && window.history.state?.np) window.history.back();
}
function setTab(tab) {
  if (desktop() && tab === 'art') tab = 'queue';
  body.dataset.show = tab;
  for (const b of $$('[data-np]', np)) b.setAttribute('aria-selected', b.dataset.np === tab);
  $('#queueBtn').setAttribute('aria-pressed', tab === 'queue');
  $('#lyricsBtn').setAttribute('aria-pressed', tab === 'lyrics');
  if (tab === 'queue' || desktop()) renderQueue();
  if (tab === 'lyrics') loadLyrics();
}

// ── Up next ──
let queueDirty = true, qTimer;
const renderQueueSoon = () => { clearTimeout(qTimer); qTimer = setTimeout(renderQueue, 60); };
function qRow(t, i, cls) {
  return `<div class="q-row ${cls}" data-i="${i}">${artHTML(t.art, 'xs', t.album || t.title)}
    <div style="min-width:0"><div class="q-t">${esc(t.title)}</div><div class="q-s">${esc(t.artist || lib.albums.get(t.akey)?.artist || '')}</div></div>
    ${cls === 'up locked' ? `<span class="q-lock" title="Locked: plays next" aria-label="Locked, plays next">${icon('lock')}</span><span></span>`
      : cls === 'up' ? `<button class="icon-btn" data-rm aria-label="Remove ${esc(t.title)}">${icon('close')}</button><span class="q-handle" aria-label="Drag to reorder">${icon('drag')}</span>` : '<span></span><span></span>'}</div>`;
}
// Played songs stay above "Now playing", greyed out; the panel keeps the
// current song at the top unless you're scrolling it yourself.
const PLAYED_MAX = 100;
let queueScrolledAt = 0;
function renderQueue() {
  queueDirty = false;
  const el = $('#npQueue');
  const vs = PL.viewState();
  const cur = vs.current;
  if (!cur) {
    el.innerHTML = `<p class="lyrics-empty">Nothing is playing${!isLocalMode() ? ` on ${esc(vs.name)}` : ''}. Pick an album or press Shuffle everything on Home.</p>`;
    return;
  }
  const readOnly = vs.readOnly;
  const from = Math.max(0, vs.pos - PLAYED_MAX);
  const played = [];
  for (let i = from; i < vs.pos; i++) { const t = lib.tracks.get(vs.queue[i]); if (t) played.push(qRow(t, i, 'played')); }
  let html = '';
  if (played.length) {
    html += '<h3><span>Played</span></h3>';
    if (from > 0) html += `<p class="lyrics-empty">and ${from.toLocaleString()} earlier</p>`;
    html += played.join('');
  }
  html += `<h3 data-now>Now playing${!isLocalMode() ? ` · ${esc(vs.name)}` : ''}</h3>${qRow(cur, vs.pos, 'cur')}`;
  const upto = Math.min(vs.queue.length, vs.pos + 1 + 200);
  const up = [];
  const lockIdx = PL.lockedPos(vs.deck);
  for (let i = vs.pos + 1; i < upto; i++) {
    const t = lib.tracks.get(vs.queue[i]);
    if (t) up.push(qRow(t, i, readOnly ? 'up readonly' : i === lockIdx ? 'up locked' : 'up'));
  }
  const rest = vs.queue.length - upto;
  html += `<h3><span>Up next${vs.shuffle ? ', shuffled' : ''}${vs.endless ? ' · keeps going' : ''}</span>${up.length && !readOnly ? '<button data-clear>Clear</button>' : ''}</h3>`;
  if (readOnly && vs.controlledBy) {
    html += `<p class="lyrics-empty">${esc(vs.status.summaryText)} · Controlled by ${esc(vs.controlledBy)}. Press Play here to take over ${esc(vs.name)} on this device.</p>`;
  } else if (!vs.isPlayingDeck) {
    html += `<p class="lyrics-empty">Paused on ${esc(vs.name)}. Press Play or tap any song to play ${esc(vs.name)} on this device.</p>`;
  }
  html += requestStatusHTML();
  html += up.length ? up.join('') : `<p class="lyrics-empty">${vs.repeat === 'all' ? 'The queue starts over after this song.' : 'Nothing else is queued. Use “Play next” or “Add to Now playing” in any song or album menu.'}</p>`;
  if (rest > 0) html += `<p class="lyrics-empty">and ${rest.toLocaleString()} more</p>`;
  const keep = el.scrollTop;
  el.innerHTML = html;
  hydrateArt(el);
  // Keep "Now playing" at the top, unless you scrolled in the last few seconds.
  if (Date.now() - queueScrolledAt > 4000) el.scrollTop = el.querySelector('[data-now]').offsetTop - 4;
  else el.scrollTop = keep;
}
// ── Lyrics ──
let lyr = null, lyrFor = null, lineEls = [], activeLine = -1, userScrolledAt = 0;
async function loadLyrics() {
  const vs = PL.viewState();
  const t = vs.current, el = $('#npLyrics');
  if (!t) { el.innerHTML = ''; lyr = null; return; }
  const blob = vs.isPlayingDeck && P.current === t ? PL.currentBlob() : null;
  const tag = t.id + (blob ? ':b' : '');
  if (lyrFor === tag) return;
  lyrFor = tag;
  if (!lyr || lyr._id !== t.id) el.innerHTML = '<p class="lyrics-empty">Looking for lyrics…</p>';
  const res = await lyricsFor(t, blob);
  if (PL.viewState().current !== t) return;
  lyr = res ? { ...res, _id: t.id } : null;
  activeLine = -1;
  if (!res || !res.lines.some((l) => l.text)) {
    el.innerHTML = `<p class="lyrics-empty">${blob || !P.loading ? 'No lyrics for this song. To add some, put a .lrc file with the same name next to the song in your music folder.' : 'Looking for lyrics…'}</p>`;
    lineEls = [];
    return;
  }
  el.innerHTML = `<div class="lyrics${res.timed ? '' : ' plain'}">${res.lines.map((l) => `<p${l.t != null ? ` data-t="${l.t}"` : ''}>${esc(l.text) || '&nbsp;'}</p>`).join('')}</div>`;
  lineEls = $$('p', el);
  syncLyrics(PL.time().t);
}
function syncLyrics(t) {
  if (!lyr?.timed || !lineEls.length || np.hidden) return;
  let i = -1;
  for (let k = 0; k < lyr.lines.length; k++) { if (lyr.lines[k].t <= t + 0.2) i = k; else break; }
  if (i === activeLine) return;
  lineEls[activeLine]?.classList.remove('on');
  activeLine = i;
  const el = lineEls[i];
  if (!el) return;
  el.classList.add('on');
  if (Date.now() - userScrolledAt > 4000) {
    const box = $('#npLyrics');
    box.scrollTo({ top: el.offsetTop - box.clientHeight * 0.35, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
}

// ── Visualizer ──
let raf = 0;
function startViz() {
  const c = $('#npViz');
  if (!PL.effectsActive() && !PL.P.effects) { c.hidden = true; return; }
  c.hidden = false;
  if (raf || np.hidden) return;
  const ctx = c.getContext('2d');
  if (!ctx) { c.hidden = true; return; }
  let data = null;
  const draw = () => {
    if (np.hidden) { raf = 0; return; }
    raf = requestAnimationFrame(draw);
    const an = PL.getAnalyser();
    const dpr = devicePixelRatio || 1;
    const w = c.clientWidth, hgt = c.clientHeight;
    if (c.width !== w * dpr) { c.width = w * dpr; c.height = hgt * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    if (!an) return;
    if (!data) data = new Uint8Array(an.frequencyBinCount);
    an.getByteFrequencyData(data);
    const bars = Math.max(24, Math.min(72, Math.floor(w / 8)));
    const gap = 2, bw = (w - gap * (bars - 1)) / bars;
    const tint = getComputedStyle(document.documentElement).getPropertyValue('--tint').trim() || DEFAULT_TINT;
    ctx.fillStyle = `rgba(${tint}, .85)`;
    const n = data.length;
    for (let b = 0; b < bars; b++) {
      const lo = Math.floor(2 * (n / 2) ** (b / bars)), hi = Math.max(lo + 1, Math.floor(2 * (n / 2) ** ((b + 1) / bars)));
      let v = 0;
      for (let k = lo; k < hi && k < n; k++) v = Math.max(v, data[k]);
      const bh = Math.max(2, (v / 255) ** 1.4 * hgt);
      ctx.fillRect(b * (bw + gap), hgt - bh, bw, bh);
    }
  };
  raf = requestAnimationFrame(draw);
}
function stopViz() { cancelAnimationFrame(raf); raf = 0; }

// ── Equalizer ──
function openEq() {
  if (!P.effects) {
    openModal(`<h2>Equalizer</h2><p>The equalizer needs audio effects. Turn them on in Settings, then reload Crate.</p>
      <div class="row-btns"><button class="btn ghost" data-x>Close</button><a class="btn primary" href="#/settings" data-x>Open Settings</a></div>`,
    (m, close) => { for (const b of $$('[data-x]', m)) b.addEventListener('click', () => { close(); closeNP(); }); });
    return;
  }
  const labels = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  const eq = P.eq;
  openModal(`<h2>Equalizer</h2>
    <div class="set-row"><div class="l"><b>Equalizer</b><span>Shapes the sound on this device.</span></div><label class="switch"><input type="checkbox" data-on ${eq.on ? 'checked' : ''}><i></i></label></div>
    <select class="select" data-preset aria-label="Preset">${Object.keys(PL.EQ_PRESETS).map((k) => `<option ${k === eq.preset ? 'selected' : ''}>${k}</option>`).join('')}<option value="Custom" ${eq.preset === 'Custom' ? 'selected' : ''}>Custom</option></select>
    <div class="eq-wrap">
      <div class="eq-band pre"><input type="range" min="-12" max="12" step="0.5" value="${eq.preamp}" data-pre aria-label="Preamp"><span>Pre</span></div>
      ${labels.map((l, i) => `<div class="eq-band"><input type="range" min="-12" max="12" step="0.5" value="${eq.bands[i]}" data-b="${i}" aria-label="${l} hertz"><span>${l}</span></div>`).join('')}
    </div>
    <div class="row-btns"><button class="btn ghost" data-reset>Reset</button><button class="btn primary" data-x>Done</button></div>`, (m, close) => {
    const sync = () => { for (const r of $$('[data-b]', m)) r.value = eq.bands[+r.dataset.b]; $('[data-pre]', m).value = eq.preamp; };
    m.addEventListener('input', (e) => {
      const r = e.target;
      if (r.dataset.b != null) { eq.bands[+r.dataset.b] = +r.value; eq.preset = 'Custom'; $('[data-preset]', m).value = 'Custom'; eq.on = true; $('[data-on]', m).checked = true; }
      if (r.dataset.pre != null) { eq.preamp = +r.value; }
      if (r.dataset.on != null) eq.on = r.checked;
      PL.applyEq();
    });
    $('[data-preset]', m).onchange = (e) => {
      const p = PL.EQ_PRESETS[e.target.value];
      if (!p) return;
      eq.bands = p.slice(); eq.preset = e.target.value; eq.on = true; $('[data-on]', m).checked = true;
      sync(); PL.applyEq();
    };
    $('[data-reset]', m).onclick = () => { eq.bands = PL.EQ_PRESETS.Flat.slice(); eq.preamp = 0; eq.preset = 'Flat'; sync(); $('[data-preset]', m).value = 'Flat'; PL.applyEq(); };
    $('[data-x]', m).onclick = close;
  });
}

// ── Sleep timer ──
function openSleep() {
  const opts = [[15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], [90, '1 hour 30 minutes'], ['end', 'When this song ends'], [0, 'Turn off']];
  openModal(`<h2>Sleep timer</h2><p>Music fades out and stops.</p><div class="opt-list">${opts.map(([v, l]) => `<button data-v="${v}">${l}</button>`).join('')}</div>`, (m, close) => {
    m.querySelector('.opt-list').onclick = (e) => {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      const v = b.dataset.v === 'end' ? 'end' : +b.dataset.v;
      PL.setSleep(v);
      toast(v === 0 ? 'Sleep timer off' : v === 'end' ? 'Stopping after this song' : `Stopping in ${b.textContent}`);
      close();
    };
  });
}
let sleepTick;
function updateSleep() {
  clearInterval(sleepTick);
  const chip = $('#npSleep'), label = $('span', chip);
  const set = () => {
    if (P.sleepEnd) label.textContent = 'Stops after this song';
    else if (P.sleepAt) label.textContent = `Stops in ${Math.max(1, Math.ceil((P.sleepAt - Date.now()) / 60000))} min`;
    else label.textContent = 'Sleep timer';
    chip.setAttribute('aria-pressed', !!(P.sleepEnd || P.sleepAt));
  };
  set();
  if (P.sleepAt) sleepTick = setInterval(set, 20000);
}

// ── Keyboard ──
function initKeys() {
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const typing = e.target.closest?.('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable]');
    if (e.key === 'Escape') {
      if (!$('#modal').hidden || !$('#menu').hidden) return;
      if (!np.hidden) { closeNP(); e.preventDefault(); }
      return;
    }
    if (typing) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const onControl = e.target.closest?.('button, a, input');
    switch (k) {
      case ' ': if (onControl) return; e.preventDefault(); PL.toggle(); break;
      case 'ArrowRight': if (e.target.closest?.('input[type=range]')) return; e.preventDefault(); e.shiftKey ? PL.next() : PL.seek(PL.time().t + 10); break;
      case 'ArrowLeft': if (e.target.closest?.('input[type=range]')) return; e.preventDefault(); e.shiftKey ? PL.prev() : PL.seek(Math.max(0, PL.time().t - 10)); break;
      case 'ArrowUp': if (!e.shiftKey) return; e.preventDefault(); PL.setVolume(P.volume + 0.05); break;
      case 'ArrowDown': if (!e.shiftKey) return; e.preventDefault(); PL.setVolume(P.volume - 0.05); break;
      case 'n': PL.next(); break;
      case 'p': PL.prev(); break;
      case 's': PL.toggleShuffle(); toast(P.shuffle ? 'Shuffle on' : 'Shuffle off', { ms: 1400 }); break;
      case 'r': PL.cycleRepeat(); toast({ off: 'Repeat off', all: 'Repeating all', one: 'Repeating this song' }[P.repeat], { ms: 1400 }); break;
      case 'l': if (P.current) { const f = S.toggleFav(P.current.id); toast(f ? 'Added to favorites' : 'Removed from favorites', { ms: 1400 }); } break;
      case 'q': np.hidden ? openNP('queue') : closeNP(); break;
      case '/': e.preventDefault(); closeNP(); $('#search').focus(); break;
      default: return;
    }
  });
}
