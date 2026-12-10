import { lib, artFor, artCached, thumbFor, primaryArtist, canonicalArtist } from './library.js';
import { P, playTracks, replayShuffle, playNext, playAfterNext, addToQueue, removeAt, jumpTo, lockedPos, playingDeck, viewState } from './player.js';
import * as S from './state.js';
import { download, removeDownloads, isOffline, offline } from './extras.js';
import { isAlbumPinned, toggleAlbumPin } from './pins.js';
import { albumHeat, heatWords, todayRing, MAX_HEAT, MAX_COLD, artistHeat, artistHeatWords, artistTodayRing, MAX_TIER } from './heat.js';
import { hasReleaseCoverFailed, markReleaseCoverFailed, releaseCoverUrl, formatReleaseStatusDate, todayISO, buildReleaseStoreLinks } from './releases.js';
import { globalPlayCount, albumGlobalPlayCount } from './worker.js';
import { $, esc, h, fmtTime, on, toast, plural, norm, collator, isOfflineMode, isLocalMode, isDefaultAlbum, isDefaultTrack } from './util.js';

export const enc = (s) => encodeURIComponent(s);
export const albumHref = (key) => `#/album/${enc(key)}`;
export const artistHref = (name) => `#/artist/${enc(canonicalArtist(name) || name)}`;
export const newReleaseHref = (rgid) => `#/new-release/${enc(String(rgid || '').trim().toLowerCase())}`;
export const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;
const initials = (s) => String(s || '').replace(/^the\s+/i, '').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1) || '♪';

// ── Album art elements ──
export function artHTML(key, cls = '', label = '') {
  return `<span class="art ${cls}" data-art="${esc(key || '')}"><span class="ph">${esc(initials(label))}</span></span>`;
}
function putImg(el, url, thumb = false) {
  if (!url) return;
  const cur = el.querySelector('img');
  if (cur) { if (cur.dataset.thumb && !thumb) { cur.src = url; delete cur.dataset.thumb; } return; }
  const img = new Image();
  img.alt = '';
  img.decoding = 'async';
  if (thumb) img.dataset.thumb = '1';
  img.onload = () => { img.classList.add('in'); el.classList.add('has-img'); };
  img.src = url;
  el.append(img);
}
// Small covers (list rows, player bar, artist rows) are fine with the shared
// thumbnail. Big ones show it first, then swap in the full cover.
const SMALL = ['xs', 'sm', 'avatar'];
export function hydrateArt(root) {
  const els = root.matches?.('[data-art]') ? [root] : root.querySelectorAll('[data-art]');
  for (const el of els) {
    const key = el.dataset.art;
    const img = el.querySelector('img');
    if (!key || (img && !img.dataset.thumb)) continue;
    const c = artCached(key);
    if (c) { putImg(el, c.url); continue; }
    const th = !img && thumbFor(key);
    if (th) putImg(el, th.url, true);
    if ((th || img) && SMALL.some((x) => el.classList.contains(x))) continue;
    if (c === null) continue;
    artFor(key, () => el.isConnected).then((v) => { if (v && el.isConnected) putImg(el, v.url); });
  }
}
on('thumbs', () => hydrateArt(document));
on('art', (key) => { for (const el of document.querySelectorAll(`[data-art="${CSS.escape(key)}"]`)) hydrateArt(el); });

// ── Virtual list / grid (scrolls with #view) ──
const cssPx = (v) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(v)) || 56;
export class VList {
  constructor(scroller, parent, { count, render, height = () => cssPx('--row'), overscan = 10 }) {
    Object.assign(this, { sc: scroller, render, height, over: overscan, rows: new Map(), count: 0 });
    this.inner = h('<div class="vlist-inner"></div>');
    parent.append(this.inner);
    this.onScroll = () => this.update();
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.ro = new ResizeObserver(() => { this.rh = this.height(); this.inner.style.height = this.count * this.rh + 'px'; this.refresh(); });
    this.ro.observe(scroller);
    this.rh = this.height();
    this.setCount(count);
  }
  setCount(n) { this.count = n; this.inner.style.height = n * this.rh + 'px'; this.refresh(); }
  refresh() { for (const el of this.rows.values()) el.remove(); this.rows.clear(); this.update(); }
  update() {
    const rh = this.rh, top = this.sc.scrollTop - this.inner.offsetTop, vh = this.sc.clientHeight;
    const s = Math.max(0, Math.floor(top / rh) - this.over), e = Math.min(this.count, Math.ceil((top + vh) / rh) + this.over);
    for (const [i, el] of this.rows) if (i < s || i >= e) { el.remove(); this.rows.delete(i); }
    const frag = document.createDocumentFragment();
    for (let i = s; i < e; i++) {
      if (this.rows.has(i)) continue;
      const el = this.render(i);
      el.style.top = i * rh + 'px';
      frag.append(el);
      this.rows.set(i, el);
    }
    this.inner.append(frag);
  }
  scrollToIndex(i) { this.sc.scrollTop = this.inner.offsetTop + i * this.rh - 80; }
  indexAt(top) { return Math.floor((top + 24 - this.inner.offsetTop) / this.rh); }
  destroy() { this.sc.removeEventListener('scroll', this.onScroll); this.ro.disconnect(); }
}

export class VGrid {
  constructor(scroller, parent, { count, render, min = 168, gap = 18, textH = 52 }) {
    Object.assign(this, { sc: scroller, render, min, gap, textH, cells: new Map(), count });
    this.inner = h('<div class="vgrid"></div>');
    parent.append(this.inner);
    this.onScroll = () => this.update();
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.inner);
    this.layout();
  }
  layout() {
    const w = this.inner.clientWidth || 800;
    const min = innerWidth < 760 ? 140 : this.min, gap = innerWidth < 760 ? 14 : this.gap;
    this.cols = Math.max(2, Math.floor((w + gap) / (min + gap)));
    this.cw = (w - gap * (this.cols - 1)) / this.cols;
    this.rh = this.cw + this.textH + gap;
    this.g = gap;
    this.inner.style.height = Math.ceil(this.count / this.cols) * this.rh + 'px';
    for (const el of this.cells.values()) el.remove();
    this.cells.clear();
    this.update();
  }
  setCount(n) { this.count = n; this.layout(); }
  indexAt(top) { return Math.floor((top + 24 - this.inner.offsetTop) / this.rh) * this.cols; }
  update() {
    const top = this.sc.scrollTop - this.inner.offsetTop, vh = this.sc.clientHeight;
    const r0 = Math.max(0, Math.floor(top / this.rh) - 2), r1 = Math.ceil((top + vh) / this.rh) + 2;
    const s = r0 * this.cols, e = Math.min(this.count, r1 * this.cols);
    for (const [i, el] of this.cells) if (i < s || i >= e) { el.remove(); this.cells.delete(i); }
    const frag = document.createDocumentFragment();
    for (let i = s; i < e; i++) {
      if (this.cells.has(i)) continue;
      const el = this.render(i);
      const r = Math.floor(i / this.cols), c = i % this.cols;
      Object.assign(el.style, { top: r * this.rh + 'px', left: c * (this.cw + this.g) + 'px', width: this.cw + 'px' });
      frag.append(el);
      this.cells.set(i, el);
      hydrateArt(el);
    }
    this.inner.append(frag);
  }
  destroy() { this.sc.removeEventListener('scroll', this.onScroll); this.ro.disconnect(); }
}

// ── Album card ──
// A small badge on the cover showing how far you've gotten with the album.
// A "spin" is playing every song once:
//   partly heard    a ring that fills as you play more of the songs
//   1 spin          a tick
//   2 spins         a white outlined star
//   3 spins         a gold star (the most it shows)
// From the first spin on, a thin ring around the badge fills as you play songs
// toward the next spin. Albums you haven't played show nothing.
const STAR = 'M16 6.2l2.9 6 6.6.9-4.8 4.6 1.2 6.5-5.9-3.2-5.9 3.2 1.2-6.5-4.8-4.6 6.6-.9z';
const SPIN_WORDS = ['', 'once', 'twice', 'three times or more'];
export function spinsOf(a) {
  const total = a.tracks.length;
  if (!total || isDefaultAlbum(a)) return { total, heard: 0, spins: 0, toward: 0 };
  const counts = a.tracks.map((t) => S.playCount(t.id));
  const heard = counts.filter((c) => c > 0).length;
  const spins = Math.min(3, Math.min(...counts));
  const toward = spins >= 3 ? total : counts.filter((c) => c > spins).length;
  return { total, heard, spins, toward };
}
// ── Heat and cold (see heat.js) ──
// A gold-star album warms up as you play it through day after day (7 steps, ending in a red flaming star)
// and cools off as months pass without a play (12 steps, ending in an ice cube with the star inside).
// After 12 months with no plays, any album becomes an ice cube.
const hex2 = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => { const x = hex2(a), y = hex2(b); return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join(''); };
const ramp = (stops, t) => {
  for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) { const [p0, c0] = stops[i - 1], [p1, c1] = stops[i]; return mix(c0, c1, (t - p0) / (p1 - p0)); }
  return stops[stops.length - 1][1];
};
const clamp01 = (n) => Math.max(0, Math.min(1, n));
const f1 = (n) => Math.round(n * 10) / 10;
// The ring shows today's progress toward warming a level (6 different songs). It is the color of the next
// level, and it goes away once today's goal is reached, until tomorrow. `r` is the ring progress itself
// ({ done, need }, from todayRing or artistTodayRing) rather than the heat object, so this works for albums
// and artists alike.
function progressRing(r, level) {
  if (!r) return '';
  const color = ramp(HEAT_DISC, Math.min(MAX_HEAT, level + 1) / MAX_HEAT);
  return `<circle cx="16" cy="16" r="14.4" class="rtrack" style="stroke:${color}"/><circle cx="16" cy="16" r="14.4" class="rfill" pathLength="100" stroke-dasharray="${Math.max(6, Math.round(r.done / r.need * 100))} 100" style="stroke:${color}"/>`;
}
// The badge's central glyph: a tick for tier 1 (checkmark), an outlined star for tier 2 (white star), a
// filled star for tier 3 (gold star) — shared between albums (always tier 3) and artists (1, 2 or 3).
// `fill` is only passed to override the normal CSS-driven color, for the heat/cold states.
function tierGlyph(tier, fill) {
  if (tier === 1) return `<path d="M10.6 16.4l3.7 3.7 7.1-7.8" class="tick"${fill ? ` style="stroke:${fill}"` : ''}/>`;
  if (tier === 2) return `<path d="${STAR}" class="star-o"${fill ? ` style="stroke:${fill}"` : ''}/>`;
  return `<path d="${STAR}" class="star-s"${fill ? ` style="fill:${fill};stroke:${fill}"` : ''}/>`;
}
const polar = (deg, r) => { const t = deg * Math.PI / 180; return `${f1(16 + r * Math.sin(t))} ${f1(16 - r * Math.cos(t))}`; };

// Tongues of flame around the top of the badge: more of them, and taller, as the heat rises.
// They start under the disc, so they look attached whether or not the progress ring is showing.
function flameTongues(level, r0, lenScale, fill, widthScale = 1) {
  const angles = level <= 2 ? [0] : level <= 4 ? [-36, 0, 36] : level <= 6 ? [-64, -32, 0, 32, 64] : [-90, -60, -30, 0, 30, 60, 90];
  const grow = (level - 1) / (MAX_HEAT - 1);
  const maxLen = (3.6 + 2.9 * grow) * lenScale;
  const step = angles.length > 1 ? Math.abs(angles[1] - angles[0]) : 26;
  const half = Math.min(20, step * 0.7) * widthScale, rb = 11;
  return angles.map((deg, i) => {
    const len = maxLen * (0.5 + 0.5 * Math.cos(deg * Math.PI / 180 * 0.9));
    const lean = deg === 0 ? 5 : (i % 2 ? 9 : -9) * (deg < 0 ? 1 : -1) * -1;
    const P = (d, r) => polar(deg + d, r0 + r);
    return `<path d="M${polar(deg - half, rb)} C${P(-half * 1.15, len * 0.45)} ${P(lean * 0.2 - half * 0.25, len * 0.8)} ${P(lean, len)} C${P(lean * 0.9 + half * 0.1, len * 0.72)} ${P(half * 0.95, len * 0.38)} ${polar(deg + half, rb)}Z" fill="${fill}"/>`;
  }).join('');
}
const HEAT_DISC = [[0, '#F5C84C'], [0.55, '#F28A24'], [1, '#DD2C1C']];
function heatArt(L, r, tier = MAX_TIER) {
  const u = L / MAX_HEAT, disc = ramp(HEAT_DISC, u);
  const glyphFill = L <= 4 ? mix('#4A3500', '#5A2300', u) : '#FFF2BE';
  let flames = '';
  if (L >= 2) {
    flames = flameTongues(L, 14.2, 1, mix('#F5A02A', '#E5381E', clamp01((L - 2) / 5)));
    if (L >= 5) flames += flameTongues(L, 14.2, 0.5, '#FFD54A', 0.55);
  }
  return flames + progressRing(r, L) + `<circle cx="16" cy="16" r="11.6" class="disc" style="fill:${disc}"/>${tierGlyph(tier, glyphFill)}`;
}

const plainArt = (r, tier = MAX_TIER) => progressRing(r, 0) + `<circle cx="16" cy="16" r="11.6" class="disc"/>${tierGlyph(tier)}`;
// ── Cooling: one look for every album (and artist) ──
// The badge's own disc fades from its normal color to ice, squares off into a cube over months 7-12,
// and gathers frost sparkles every 3 months; the glyph inside (gold star, white star, tick, or the
// heard-so-far ring) turns white on the way. `c` is 1..12 (12 = frozen). `kind` is 'gold', 'wstar',
// 'tick' or 'ring'; `frac` is how much of a partly heard album's ring is filled (0 = empty ring).
const ICE = (base) => [[0, base], [0.45, mix(base, '#BFE6F7', 0.75)], [0.75, '#9ED5F0'], [1, '#5EAEDD']];
const KIND_OF_TIER = ['ring', 'tick', 'wstar', 'gold'];
function coolArt(c, kind, frac = 0) {
  const base = kind === 'gold' ? '#F5C84C' : kind === 'tick' ? '#E4B660' : '#1B2340';
  const u = c / MAX_COLD, disc = ramp(ICE(base), u), morph = clamp01((c - 6) / 6);
  const half = 11.6 - 0.8 * morph, rx = 11.6 - 7.2 * morph, x = 16 - half, W = half * 2;
  const dark = kind === 'gold' ? '#4A3500' : kind === 'tick' ? '#3A2A00' : '#FFFFFF';
  const glyph = mix(dark, '#FFFFFF', clamp01((c - 2) / 6)); // white by month 8
  const edge = mix('#000000', '#0E3350', u);                  // a faint outline keeps a white star readable on pale ice
  let g = `<rect x="${f1(x)}" y="${f1(x)}" width="${f1(W)}" height="${f1(W)}" rx="${f1(rx)}" style="fill:${disc}"/>`;
  if (morph > 0) {
    g += `<path d="M${f1(x + W - 2.6)} ${f1(x + W * 0.5)}V${f1(x + W - 2.6)}H${f1(x + W * 0.5)}Z" fill="#2F7FB5" opacity="${f1(0.38 * morph)}"/>`;
    g += `<rect x="${f1(x + 2.3)}" y="${f1(x + 2.3)}" width="${f1(W - 4.6)}" height="${f1(W - 4.6)}" rx="${f1(Math.max(1.5, rx - 2))}" fill="none" stroke="#fff" stroke-width="1" opacity="${f1(0.55 * morph)}"/>`;
    g += `<path d="M${f1(x + 3.4)} ${f1(x + 8)}L${f1(x + 8)} ${f1(x + 3.4)}" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity="${f1(0.9 * morph)}"/>`;
  }
  // frost: little sparkles on the rim, one more every 3 months
  const sp = [[24.8, 6.6], [6.2, 24.6], [26.2, 22.6], [7.4, 8.4]].slice(0, Math.min(4, Math.floor(c / 3)));
  g += sp.map(([cx, cy]) => `<path d="M${cx} ${cy - 2.2}L${cx + 0.6} ${cy - 0.6}L${cx + 2.2} ${cy}L${cx + 0.6} ${cy + 0.6}L${cx} ${cy + 2.2}L${cx - 0.6} ${cy + 0.6}L${cx - 2.2} ${cy}L${cx - 0.6} ${cy - 0.6}Z" fill="#fff" opacity=".9"/>`).join('');
  const ow = `stroke:${edge};stroke-opacity:${f1(0.55 * clamp01((c - 4) / 4))}`;
  if (kind === 'gold') g += `<path d="${STAR}" style="fill:${glyph};${ow};stroke-width:.9;stroke-linejoin:round"/>`;
  else if (kind === 'wstar') g += `<path d="${STAR}" style="fill:none;stroke:${glyph};stroke-width:1.7;stroke-linejoin:round"/>`;
  else if (kind === 'tick') g += `<path d="M10.6 16.4l3.7 3.7 7.1-7.8" style="fill:none;stroke:${glyph};stroke-width:2.8;stroke-linecap:round;stroke-linejoin:round"/>`;
  else {
    const arc = mix('#E4B660', '#FFFFFF', clamp01((c - 2) / 6));
    g += `<circle cx="16" cy="16" r="7.2" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="2.6"/>`;
    if (frac > 0) g += `<circle cx="16" cy="16" r="7.2" fill="none" stroke="${arc}" stroke-width="2.6" stroke-linecap="round" pathLength="100" stroke-dasharray="${Math.max(6, Math.round(frac * 100))} 100" transform="rotate(-90 16 16)"/>`;
  }
  return g;
}
const badge = (cls, title, inner, vb = 32) => `<span class="heard${cls}" title="${title}" role="img" aria-label="${title}"><svg viewBox="0 0 ${vb} ${vb}">${inner}</svg></span>`;

function heardRing(a) {
  const { total, heard, spins, toward } = spinsOf(a);
  const hot = albumHeat(a), words = heatWords(hot);
  // Cooling, for any album: whole months since the last play (a never-played album from 3 months on).
  // The badge it would normally show fades to ice, ending as an ice cube at 12 months.
  if (hot.cold && total) {
    const kind = spins >= 3 ? 'gold' : spins === 2 ? 'wstar' : spins === 1 ? 'tick' : 'ring';
    const lead = hot.unplayed ? '' : spins >= 3 ? `Heard all ${total} songs three times or more. ` : spins ? `Heard all ${total} songs ${SPIN_WORDS[spins]}. ` : `Heard ${heard} of ${total} songs. `;
    return badge(` all cold${spins >= 3 ? ' spin3' : ''}${hot.frozen ? ' frozen' : ''}`, `${lead}${words}`, coolArt(hot.cold, kind, total ? heard / total : 0));
  }
  if (!heard || !total) return '';
  let title, cls, body;
  if (spins === 0) {
    title = `Heard ${heard} of ${total} songs`;
    cls = '';
    body = `<svg viewBox="0 0 28 28"><circle cx="14" cy="14" r="10.5" class="bg"/><circle cx="14" cy="14" r="10.5" class="fg" pathLength="100" stroke-dasharray="${Math.max(6, Math.round((heard / total) * 100))} 100"/></svg>`;
  } else {
    const next = ['', 'a second', 'a third'][spins];
    title = spins >= 3 ? `Heard all ${total} songs three times or more`
      : `Heard all ${total} songs ${SPIN_WORDS[spins]}${toward ? `. ${toward} of ${total} toward ${next} spin` : ''}`;
    cls = ` all spin${spins}`;
    const ring = `<circle cx="16" cy="16" r="14.4" class="rtrack"/>${toward ? `<circle cx="16" cy="16" r="14.4" class="rfill" pathLength="100" stroke-dasharray="${spins >= 3 ? 100 : Math.max(5, Math.round((toward / total) * 100))} 100"/>` : ''}`;
    const glyph = spins === 1 ? '<circle cx="16" cy="16" r="11" class="disc"/><path d="M10.6 16.4l3.7 3.7 7.1-7.8" class="tick"/>'
      : spins === 2 ? `<circle cx="16" cy="16" r="11" class="disc"/><path d="${STAR}" class="star-o"/>`
      : `<circle cx="16" cy="16" r="11.6" class="disc"/><path d="${STAR}" class="star-s"/>`;
    if (spins >= 3) {
      const r = todayRing(hot);
      const today = r ? ` Today: ${r.done} of ${r.need} songs.` : hot.today >= hot.need ? ' Today’s goal reached.' : '';
      const art = hot.heat ? heatArt(hot.heat, r) : plainArt(r);
      return badge(cls + (hot.heat ? ' heat' : ''), `${title}.${words ? ' ' + words + '.' : ''}${today}`, art);
    }
    body = `<svg viewBox="0 0 32 32">${ring}${glyph}</svg>`;
  }
  return `<span class="heard${cls}" title="${title}" role="img" aria-label="${title}">${body}</span>`;
}
// ── The dig badge: this week's new albums toward the goal, in 5 levels ──
// steps: the counts that earn levels 1-5 (a checkmark, a white star, a gold star, a hot gold star at the
// goal, a red flaming star past it). Below level 1 it is a ring filling toward the first step; from then
// on a thin ring fills toward the next one.
export function digBadge(n, steps, goal) {
  const L = steps.filter((s) => n >= s).length;
  const prev = L ? steps[L - 1] : 0, next = steps[L];
  const toward = next == null ? null : { done: n - prev, need: next - prev };
  const words = ['', 'a checkmark', 'a white star', 'a gold star', 'goal reached', 'past the goal'][L];
  const title = `${n} of ${goal} new albums this week${words ? ` · ${words}` : ''}${next != null ? ` · ${next - n} more for the next level` : ''}`;
  const pct = (r) => Math.max(5, Math.round((r.done / r.need) * 100));
  const ring = toward && toward.done ? `<circle cx="16" cy="16" r="14.4" class="rtrack"/><circle cx="16" cy="16" r="14.4" class="rfill" pathLength="100" stroke-dasharray="${pct(toward)} 100"/>` : `<circle cx="16" cy="16" r="14.4" class="rtrack"/>`;
  let html;
  if (L === 0) html = `<span class="heard" title="${title}" role="img" aria-label="${title}"><svg viewBox="0 0 28 28"><circle cx="14" cy="14" r="10.5" class="bg"/>${n ? `<circle cx="14" cy="14" r="10.5" class="fg" pathLength="100" stroke-dasharray="${pct(toward)} 100"/>` : ''}</svg></span>`;
  else if (L === 1) html = badge(' all spin1', title, `${ring}<circle cx="16" cy="16" r="11" class="disc"/><path d="M10.6 16.4l3.7 3.7 7.1-7.8" class="tick"/>`);
  else if (L === 2) html = badge(' all spin2', title, `${ring}<circle cx="16" cy="16" r="11" class="disc"/><path d="${STAR}" class="star-o"/>`);
  else if (L === 3) html = badge(' all spin3', title, `${ring}<circle cx="16" cy="16" r="11.6" class="disc"/><path d="${STAR}" class="star-s"/>`);
  else html = badge(' all spin3 heat', title, heatArt(L === 4 ? 3 : MAX_HEAT, L === 4 && toward?.done ? toward : null));
  return `<span class="dig-badge">${html}</span>`;
}

export function releaseArtHTML(rgid, label = '', cls = '', size = 'grid') {
  const id = String(rgid || '').trim().toLowerCase();
  return `<span class="art ${cls}" data-release-art="${esc(id)}" data-release-size="${esc(size)}"><span class="ph">${esc(initials(label))}</span></span>`;
}

export function hydrateReleaseArt(root) {
  if (!root || isOfflineMode() || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  const boxes = [];
  if (root.matches?.('[data-release-art]')) boxes.push(root);
  if (root.querySelectorAll) boxes.push(...root.querySelectorAll('[data-release-art]'));
  for (const artEl of boxes) {
    if (artEl.querySelector('img')) continue;
    const rgid = (artEl.dataset.releaseArt || '').trim().toLowerCase();
    const size = artEl.dataset.releaseSize || 'grid';
    if (!rgid || hasReleaseCoverFailed(rgid)) continue;
    const url = releaseCoverUrl(rgid, size);
    if (!url) continue;

    const img = new Image();
    img.alt = '';
    if (size === 'grid') img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    const markLoaded = () => {
      img.classList.add('in');
      artEl.classList.add('has-img');
    };
    img.onload = markLoaded;
    img.onerror = () => {
      markReleaseCoverFailed(rgid);
      artEl.classList.remove('has-img');
      img.remove();
    };
    img.src = url;
    artEl.append(img);
    if (img.complete && img.naturalWidth > 0) markLoaded();
  }
}

// Opens a store menu for a new release using Crate's standard menu component.
export function releaseStoreMenu(anchor, item) {
  if (!item) return;
  const links = buildReleaseStoreLinks(item);
  const html = `<div class="m-head"><b>${esc(item.title)}</b><span>${esc(item.artist || '')}</span></div>
    ${links.map((l, idx) => `${!l.isStore && idx > 0 ? '<hr>' : ''}<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" data-act="store" role="menuitem">${icon(l.isStore ? 'search' : 'album')}<span>${esc(l.name)}</span></a>`).join('')}`;
  openMenu(anchor, html);
}

// New release tile on #/new-releases: opens the dedicated album detail page (#/new-release/<rgid>),
// with clean cover tiles and no corner overflow or dismiss buttons.
export function releaseCard(item) {
  const artistName = item.artist || '';
  const dateText = formatReleaseStatusDate(item.date);
  const isUpcoming = String(item.date || '') > todayISO();
  return h(`<a class="card nr-tile" href="${newReleaseHref(item.id)}" aria-label="${esc(item.title)} — ${esc(artistName)} (${esc(dateText)})">
    ${releaseArtHTML(item.id, item.title, '', 'grid')}
    <span class="card-t">${esc(item.title)}</span>
    <span class="card-s">${esc(artistName)}</span>
    <span class="card-s nr-date${isUpcoming ? ' upcoming' : ''}">${esc(dateText)}</span></a>`);
}

export function albumCard(a, sub = a.artist) {
  const buttons = `<button class="card-more" aria-label="Options for ${esc(a.title)}" data-album-more="${esc(a.key)}">${icon('more')}</button>` +
    ''; // no play button on covers (it was hover-only, so invisible but tappable on touchscreens): use the "…" menu
  const badge = (isAlbumPinned(a) ? `<span class="pin-badge" title="Pinned">${icon('pin-fill')}</span>` : '') + heardRing(a);
  const displaySub = (isLocalMode() && isDefaultAlbum(a) && (!sub || sub === a.artist || sub === String(a.year || '')))
    ? `${sub || a.artist} · ${plural(albumGlobalPlayCount(a), 'global play')}`
    : (sub || '');
  return h(`<a class="card" href="${albumHref(a.key)}" data-album="${esc(a.key)}">
    ${artHTML(a.art, '', a.title).replace(/<\/span>$/, `${badge}${buttons}</span>`)}
    <span class="card-t">${esc(a.title)}</span><span class="card-s">${esc(displaySub)}</span></a>`);
}

// ── Artist card (grid) ──
// Same visual language as the album badge, but keyed off how many of the artist's own albums (not
// ones they only guest on) have been at least half played: checkmark, white star, gold star, capped
// at how many albums they actually have. Once an artist is at their own ceiling, heat/frozen behave
// exactly like album heat (see artistHeat in heat.js).
export function artistBadge(ar) {
  const hot = artistHeat(ar), words = artistHeatWords(hot);
  if (hot.frozen) return badge(` all cold frozen${hot.tier >= 3 ? ' spin3' : ''}`, words, coolArt(MAX_COLD, KIND_OF_TIER[hot.tier] || 'ring'));
  if (!hot.tier) return '';
  const cls = ` all spin${hot.tier}`;
  if (hot.tier < hot.maxTier) {
    const title = hot.tier === 1 ? 'Checkmark: half of one album played' : 'White star: half of two albums played';
    return badge(cls, title, `<circle cx="16" cy="16" r="11" class="disc"/>${tierGlyph(hot.tier)}`, 32);
  }
  const r = artistTodayRing(hot);
  const today = r ? ` Today: ${r.done} of ${r.need} songs.` : hot.today >= hot.need ? ' Today’s goal reached.' : '';
  const label = hot.tier === 1 ? 'Checkmark' : hot.tier === 2 ? 'White star' : 'Gold star';
  const art = hot.heat ? heatArt(hot.heat, r, hot.tier) : plainArt(r, hot.tier);
  return badge(cls + (hot.heat ? ' heat' : ''), `${label} artist.${words ? ' ' + words + '.' : ''}${today}`, art);
}
export function artistCard(ar, sub) {
  return h(`<a class="card" href="${artistHref(ar.name)}" data-artist="${esc(ar.key)}">
    ${artHTML(ar.albums[0]?.art, 'round', ar.name).replace(/<\/span>$/, `${artistBadge(ar)}</span>`)}
    <span class="card-t">${esc(ar.name)}</span><span class="card-s">${esc(sub || '')}</span></a>`);
}

// Searchable picker of existing artists in the library (excluding excludedKeys).
export function artistPickerModal({ title, subtitle = '', excludeKeys = [], onPick }) {
  const ex = new Set(excludeKeys.map(norm));
  const all = [...(lib.artistList || [])]
    .filter((ar) => !ex.has(ar.key) && ar.key !== 'various artists' && ar.key !== 'unknown artist')
    .sort((a, b) => collator.compare(a.key, b.key));
  openModal(`<h2>${esc(title)}</h2>
    ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
    <input class="field" type="search" placeholder="Search existing artists…" autocomplete="off" spellcheck="false" autofocus>
    <div class="opt-list artist-picker-list" role="listbox"></div>
    <div class="row-btns"><button class="btn ghost" data-x>Cancel</button></div>`, (m, close) => {
    const inp = m.querySelector('input');
    const listEl = m.querySelector('.artist-picker-list');
    const render = () => {
      const q = norm(inp.value);
      const matches = q
        ? all.filter((ar) => ar.key.includes(q) || norm(ar.name).includes(q) || (ar.aliases || []).some((al) => norm(al).includes(q)))
        : all;
      if (!matches.length) {
        listEl.innerHTML = `<div class="picker-empty">${all.length ? 'No matching artists in your library.' : 'No other artists available in your library.'}</div>`;
        return;
      }
      listEl.innerHTML = matches.slice(0, 120).map((ar) => `<button type="button" class="picker-row" data-k="${esc(ar.key)}">
        ${artHTML(ar.albums[0]?.art, 'xs round', ar.name)}
        <div class="picker-meta"><b>${esc(ar.name)}</b><span>${plural(ar.albums.length, 'album')}${ar.aliases?.length ? ` · Also: ${ar.aliases.join(', ')}` : ''}</span></div>
      </button>`).join('');
      hydrateArt(listEl);
    };
    render();
    inp.addEventListener('input', render);
    listEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-k]');
      if (!b) return;
      const picked = lib.artists.get(b.dataset.k);
      if (!picked) return;
      close();
      onPick?.(picked);
    });
    m.querySelector('[data-x]').onclick = close;
  });
}

export function mergeArtistDialog(ar) {
  if (!ar) return;
  artistPickerModal({
    title: `Merge “${ar.name}” into…`,
    subtitle: `All albums, songs, appearances, plays, heat and badges for “${ar.name}” will roll up under the artist you pick.`,
    excludeKeys: [ar.key],
    onPick: (target) => {
      const fromName = ar.name;
      const snap = S.setArtistMerge(fromName, target.name);
      if (!snap) return;
      if (location.hash === `#/artist/${enc(fromName)}` || location.hash === `#/artist/${enc(ar.key)}`) {
        location.replace(artistHref(target.name));
      }
      toast(`Merged “${fromName}” into “${target.name}”`, {
        action: 'Undo',
        ms: 7000,
        onAction: () => {
          S.restoreArtistMergeSnapshot(snap);
          toast(`Unmerged “${fromName}”`);
        },
      });
    },
  });
}

export function linkAlbumArtistDialog(a) {
  if (!a) return;
  const linked = S.albumExtraArtists(a.key);
  const exclude = [norm(a.artist), ...linked.map((x) => x.key)];
  artistPickerModal({
    title: `Also list “${a.title}” under…`,
    subtitle: `“${a.title}” stays under ${a.artist}, and will also appear on the second artist’s page and count toward their badges, heat and plays.`,
    excludeKeys: exclude,
    onPick: (target) => {
      const snap = S.addAlbumExtraArtist(a.key, target.name);
      if (!snap) return;
      toast(`Listed “${a.title}” under ${target.name}`, {
        action: 'Undo',
        ms: 7000,
        onAction: () => {
          S.restoreAlbumExtraSnapshot(snap);
          toast(`Removed “${a.title}” from ${target.name}’s page`);
        },
      });
    },
  });
}

export function unlinkAlbumArtistWithUndo(a, artistKeyOrName, displayArtistName = '') {
  if (!a) return;
  const k = norm(artistKeyOrName);
  const cKey = norm(canonicalArtist(artistKeyOrName));
  const arName = displayArtistName || lib.artists.get(cKey)?.name || lib.artists.get(k)?.name || artistKeyOrName;
  const snap = S.removeAlbumExtraArtist(a.key, k);
  if (!snap) {
    toast(`“${a.title}” is no longer listed under ${arName}`);
    return;
  }
  toast(`Removed “${a.title}” from ${arName}’s page`, {
    action: 'Undo',
    ms: 7000,
    onAction: () => {
      S.restoreAlbumExtraSnapshot(snap);
      toast(`Restored “${a.title}” on ${arName}’s page`);
    },
  });
}

// ── Trash helpers ──
export function trashDisabledReason(a) {
  if (isDefaultAlbum(a)) return 'Built-in Stone Phalanges album (turn off in Settings → Library)';
  const plays = S.albumPlayCount(a);
  if (plays >= S.TRASH_MIN_PLAYS) return '';
  return `Needs ${S.TRASH_MIN_PLAYS} plays (${plays} so far)`;
}

export async function trashAlbumFlow(a, { fromAlbumPage = false } = {}) {
  if (!a) return false;
  const reason = trashDisabledReason(a);
  if (reason) {
    toast(`Move to trash: ${reason}`);
    return false;
  }
  const ok = await confirmBox(
    `Move “${a.title}” to trash?`,
    'Hide this album from Crate? The files stay in Drive. You can restore it from Trash.',
    'Move to trash',
    true
  );
  if (!ok) return false;
  const res = S.trashAlbum(a);
  if (!res) return false;
  if (fromAlbumPage && location.hash === albumHref(a.key)) {
    location.replace('#/albums');
  }
  toast(`Moved “${a.title}” to trash`, {
    action: 'Undo',
    ms: 7000,
    onAction: () => {
      S.restoreTrashedAlbum(res.key);
      toast(`Restored “${a.title}”`);
    },
  });
  return true;
}

// Options menu for an artist, from an artist card or artist page.
export function artistMenu(anchor, ar, ids = null) {
  if (!ar) return;
  const trackAvail = (t) => !isOfflineMode() || offline.ids.has(t.id);
  const allIds = ids || [
    ...ar.albums.flatMap((a) => a.tracks.filter(trackAvail).map((t) => t.id)),
    ...ar.appears.flatMap((a) => a.tracks.filter((t) => trackAvail(t) && norm(primaryArtist(t.artist)) === ar.key).map((t) => t.id)),
  ];
  const canMerge = ar.key !== 'various artists' && ar.key !== 'unknown artist';
  trackMenu(anchor, allIds, {
    title: ar.name,
    sub: `${plural(ar.albums.length, 'album')}, ${plural(allIds.length, 'song')}`,
    top: `${mi('playartist', 'play', 'Play artist')}${mi('shuffleartist', 'shuffle', 'Shuffle artist')}`,
    extra: canMerge ? `<hr>${mi('mergeartist', 'artist', 'Merge into another artist…')}` : '',
    onExtra: (act) => {
      if (act === 'playartist') playTracks(allIds, 0, { shuffle: false, source: 'r:' + ar.key });
      if (act === 'shuffleartist') playTracks(allIds, null, { shuffle: true, source: 'r:' + ar.key });
      if (act === 'mergeartist') setTimeout(() => mergeArtistDialog(ar), 0);
    },
  });
}

// The same options menu for an album, from its cover or its page.
export function albumMenu(anchor, a, { artistContext = null } = {}) {
  const ids = a.tracks.map((t) => t.id);
  const va = a.artist === 'Various Artists' || a.artist === 'Unknown artist';
  const linkedList = S.albumExtraArtists(a.key);
  const ctxKey = artistContext ? norm(canonicalArtist(artistContext)) : '';
  // If opened from a linked artist's page, show "Remove from [artist]'s page" first; also list any linked artists.
  const orderedLinks = ctxKey
    ? [...linkedList.filter((x) => x.key === ctxKey || x.rawKey === ctxKey), ...linkedList.filter((x) => x.key !== ctxKey && x.rawKey !== ctxKey)]
    : linkedList;
  const removeItems = orderedLinks.map((x) => mi(`unlink:${x.rawKey}`, 'close', `Remove from ${x.name}’s page`)).join('');
  const goToLinkedItems = orderedLinks
    .filter((x) => x.key !== ctxKey)
    .map((x) => `<a href="${artistHref(x.name)}" data-act="go" role="menuitem">${icon('artist')}<span>Go to ${esc(x.name)}</span></a>`)
    .join('');
  const disabledWhy = trashDisabledReason(a);
  const trashMenuItem = disabledWhy
    ? `<button type="button" class="menu-disabled" disabled aria-disabled="true" role="menuitem">${icon('close')}<span class="m-stack"><span>Move to trash</span><small>${esc(disabledWhy)}</small></span></button>`
    : mi('trash', 'close', 'Move to trash', 'danger');
  const onAlbumPage = location.hash === albumHref(a.key);
  trackMenu(anchor, ids, {
    title: a.title, sub: a.artist,
    pin: { on: isAlbumPinned(a), label: 'album', toggle: () => pinToast(toggleAlbumPin(a), a.title) },
    top: mi('playalbum', 'play', 'Play album'),
    extra: `<hr>${mi('shuffle', 'shuffle', 'Shuffle album')}
      ${va ? '' : `<a href="${artistHref(a.artist)}" data-act="go" role="menuitem">${icon('artist')}<span>Go to ${ linkedList.length ? esc(a.artist) : 'artist' }</span></a>`}
      ${goToLinkedItems}
      <a href="#/folders/${enc(a.folder)}" data-act="go" role="menuitem">${icon('folder')}<span>Show in folder</span></a>
      <hr>${mi('linkartist', 'artist', 'Also list under another artist…')}
      ${removeItems}
      <hr>${trashMenuItem}`,
    onExtra: (act) => {
      if (act === 'shuffle') playTracks(ids, null, { shuffle: true });
      else if (act === 'playalbum') playTracks(ids, 0, { shuffle: false });
      else if (act === 'linkartist') setTimeout(() => linkAlbumArtistDialog(a), 0);
      else if (act === 'trash') setTimeout(() => trashAlbumFlow(a, { fromAlbumPage: onAlbumPage }), 0);
      else if (act?.startsWith('unlink:')) {
        const rk = act.slice(7);
        const found = linkedList.find((x) => x.rawKey === rk || x.key === rk);
        unlinkAlbumArtistWithUndo(a, found?.rawKey || rk, found?.name || '');
      }
    },
  });
}
export function pinToast(on, title) {
  if (isLocalMode()) {
    toast(on ? `Pinned “${title}” on this browser (included when you export).` : `Unpinned “${title}”`);
    return;
  }
  toast(on ? `Pinned “${title}”. It will download on all your devices.` : `Unpinned “${title}”`, on ? { action: 'Settings', onAction: () => { location.hash = '#/settings'; } } : {});
}

// ── Track rows ──
// Lists register a context so clicks know which songs to queue.
const lists = new WeakMap();
export function registerList(el, getIds, extra = {}) { el.dataset.list = '1'; lists.set(el, { getIds, ...extra }); }
const listOf = (row) => { const el = row.closest('[data-list]'); return el ? lists.get(el) : null; };

// Renders the two-pill Deck A / Deck B switcher with live status dots (Drive mode only).
export function deckSwitchHTML(extraClass = '') {
  if (isLocalMode()) return '';
  const sel = S.selectedDeck();
  const pDeck = playingDeck();
  return `<div class="deck-switch${extraClass ? ' ' + extraClass : ''}" role="group" aria-label="Deck">${S.DECK_IDS.map((d) => {
    const vs = viewState(d);
    const st = vs.status;
    const dot = st.dotState !== 'idle' ? `<span class="deck-dot ${st.dotState}" aria-hidden="true"></span>` : '';
    const title = st.summaryText ? `${S.deckName(d)} — ${st.summaryText}` : S.deckName(d);
    return `<button type="button" class="deck-pill${d === pDeck && P.playing ? ' is-playing-here' : ''}" data-deck-switch="${d}" aria-pressed="${sel === d}" title="${esc(title)}">${dot}<span class="deck-pill-name">${esc(S.deckName(d))}</span></button>`;
  }).join('')}</div>`;
}

export function trackRow(t, i, { num = 'track', art = false, album = true, drag = false } = {}) {
  const vs = viewState();
  const now = vs.current?.id === t.id;
  const nowPlaying = vs.isPlayingDeck ? P.playing : vs.remotePlaying;
  const isTrashed = !!(t.trashed || lib.trashedTrackIds?.has(t.id));
  const n = num === 'index' ? i + 1 : num === 'none' ? '' : t.track || '';
  const numHTML = art ? artHTML(t.art, 'xs', t.album || t.title) : `<span class="n">${n}</span>`;
  const al = lib.albums.get(t.akey) || lib.trashedAlbums?.get(t.akey);
  const trashBadge = isTrashed ? `<span class="trash-pill" title="Album is in Trash">In trash</span>` : '';
  const albumCell = album
    ? `<div class="r-album">${isTrashed ? `<span>${esc(t.album || al?.title || '')}</span>` : `<a href="${albumHref(t.akey)}">${esc(t.album || al?.title || '')}</a>`}</div>`
    : '';
  const el = h(`<div class="row${drag ? ' editable' : ''}${now ? ' now' : ''}${now && !nowPlaying ? ' paused' : ''}${isTrashed ? ' trashed-row' : ''}" data-id="${esc(t.id)}" data-i="${i}">
    <div class="r-num">${numHTML}<span class="eqbars" aria-hidden="true"><i></i><i></i><i></i></span>${isTrashed ? '' : `<button class="r-play" aria-label="Play ${esc(t.title)}">${icon('play')}</button>`}</div>
    <div class="r-main"><div class="r-title">${!isTrashed && isOffline(t.id) ? `<svg aria-label="Downloaded"><use href="#i-offline"/></svg>` : ''}<span>${esc(t.title)}</span>${trashBadge}</div>
      <div class="r-sub">${t.artist && !isTrashed ? `<a href="${artistHref(t.artist)}">${esc(t.artist)}</a>` : esc(t.artist || al?.artist || '')}${isLocalMode() && isDefaultTrack(t) ? ` · <span class="global-plays" data-global-track="${esc(t.id)}">${esc(plural(globalPlayCount(t.id), 'global play'))}</span>` : ''}</div></div>
    ${albumCell}
    <button class="icon-btn fav-btn" aria-label="Favorite" aria-pressed="${S.isFav(t.id)}">${icon(S.isFav(t.id) ? 'heart-fill' : 'heart')}</button>
    <div class="r-dur">${fmtTime(t.duration)}</div>
    <button class="icon-btn r-more" aria-label="More options">${icon('more')}</button>
    ${drag ? `<div class="r-edit"><button class="icon-btn r-rm" aria-label="Remove ${esc(t.title)} from this playlist" title="Remove from this playlist">${icon('close')}</button><span class="q-handle" title="Drag to reorder" aria-label="Drag to reorder">${icon('drag')}</span></div>` : ''}
  </div>`);
  if (art) hydrateArt(el);
  return el;
}
export function markNowPlaying(root = document) {
  const vs = viewState();
  const id = vs.current?.id;
  const nowPlaying = vs.isPlayingDeck ? P.playing : vs.remotePlaying;
  for (const r of root.querySelectorAll('.row.now')) if (r.dataset.id !== id) r.classList.remove('now', 'paused');
  if (!id) return;
  for (const r of root.querySelectorAll(`.row[data-id="${CSS.escape(id)}"]`)) { r.classList.add('now'); r.classList.toggle('paused', !nowPlaying); }
}
export function refreshFavs(root = document) {
  for (const b of root.querySelectorAll('.row .fav-btn')) {
    const id = b.closest('.row').dataset.id, f = S.isFav(id);
    b.setAttribute('aria-pressed', f);
    b.innerHTML = icon(f ? 'heart-fill' : 'heart');
  }
}

// Delegated handling for rows and album cards inside the main view.
export function bindListEvents(root) {
  root.addEventListener('click', (e) => {
    const playSrc = e.target.closest('[data-play-source]');
    if (playSrc) { e.preventDefault(); e.stopPropagation(); playSource(playSrc.dataset.playSource); return; }
    const albumMore = e.target.closest('[data-album-more]');
    if (albumMore) {
      e.preventDefault(); e.stopPropagation();
      const a = lib.albums.get(albumMore.dataset.albumMore);
      const artistCtx = location.hash.startsWith('#/artist/') ? decodeURIComponent(location.hash.slice(9)) : null;
      if (a) albumMenu(albumMore, a, { artistContext: artistCtx });
      return;
    }
    const playAlbum = e.target.closest('[data-play-album]');
    if (playAlbum) { e.preventDefault(); e.stopPropagation(); const a = lib.albums.get(playAlbum.dataset.playAlbum); if (a) playTracks(a.tracks.map((t) => t.id), 0, { shuffle: false }); return; }
    const row = e.target.closest('.row');
    if (!row) return;
    const ctx = listOf(row);
    if (e.target.closest('.fav-btn')) { S.toggleFav(row.dataset.id); return; }
    if (e.target.closest('.r-more')) { openTrackMenu(e.target.closest('.r-more'), row, ctx); return; }
    if (e.target.closest('.r-rm')) { if (ctx?.playlist) removeFromPlaylistUndo(ctx.playlist, +row.dataset.i, row.dataset.id); return; }
    if (e.target.closest('a, .q-handle, .r-edit')) return;
    if (row.classList.contains('trashed-row') || lib.trashedTrackIds?.has(row.dataset.id)) {
      toast('This song is in Trash — restore its album from Trash to play it.');
      return;
    }
    if (!ctx) return;
    if (ctx.queue) { if (+row.dataset.i !== viewState().pos || !viewState().isPlayingDeck) jumpTo(+row.dataset.i); return; }
    const ids = ctx.getIds();
    playTracks(ids, +row.dataset.i, { source: ctx.source || 'album' });
  });
  root.addEventListener('contextmenu', (e) => {
    const acard = e.target.closest('.card[data-artist]');
    if (acard) { const ar = lib.artists.get(acard.dataset.artist); if (ar) { e.preventDefault(); artistMenu({ x: e.clientX, y: e.clientY }, ar); } return; }
    const card = e.target.closest('.card[data-album]');
    if (card) {
      const a = lib.albums.get(card.dataset.album);
      const artistCtx = location.hash.startsWith('#/artist/') ? decodeURIComponent(location.hash.slice(9)) : null;
      if (a) { e.preventDefault(); albumMenu({ x: e.clientX, y: e.clientY }, a, { artistContext: artistCtx }); }
      return;
    }
    const row = e.target.closest('.row');
    if (!row) return;
    e.preventDefault();
    openTrackMenu({ x: e.clientX, y: e.clientY }, row, listOf(row));
  });
}

// ── Menus ──
let menuClose = null;
export function openMenu(anchor, html, bind) {
  closeMenu();
  const menu = $('#menu'), scrim = $('#scrim');
  menu.innerHTML = html;
  menu.hidden = false; scrim.hidden = false;
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let x = r.right - mw, y = r.bottom + 6;
  if (anchor.x != null) x = r.left;
  if (x < 8) x = 8;
  if (x + mw > innerWidth - 8) x = innerWidth - mw - 8;
  if (y + mh > innerHeight - 8) y = Math.max(8, r.top - mh - 6);
  menu.style.left = x + 'px'; menu.style.top = y + 'px';
  scrim.style.background = innerWidth <= 760 ? '' : 'transparent';
  const onKey = (e) => { if (e.key === 'Escape') closeMenu(); };
  scrim.onclick = closeMenu;
  document.addEventListener('keydown', onKey);
  menuClose = () => { document.removeEventListener('keydown', onKey); };
  menu.onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const keep = bind?.(b.dataset.act, b);
    if (keep !== true) closeMenu();
  };
  menu.querySelector('button:not([disabled]), a')?.focus({ preventScroll: true });
}
export function closeMenu() {
  $('#menu').hidden = true; $('#scrim').hidden = true;
  menuClose?.(); menuClose = null;
}
const mi = (act, ic, label, cls = '') => `<button data-act="${act}" class="${cls}" role="menuitem">${icon(ic)}<span>${esc(label)}</span></button>`;

export function openTrackMenu(anchor, row, ctx) {
  const t = lib.tracks.get(row.dataset.id);
  if (!t) return;
  const i = +row.dataset.i;
  trackMenu(anchor, [t.id], { title: t.title, sub: t.artist, ctx, index: i });
}

// ── Request status: is a request from this device still waiting, or has it been added? ──
// The playing device records what it did with each request (state.acks); the status lines
// below are read from that, on Home and on the Up Next sheet.
const reqWhat = (r) => {
  const titles = (r.trackIds || [r.trackId]).map((id) => lib.tracks.get(id)?.title).filter(Boolean);
  if (!titles.length) return plural((r.trackIds || [r.trackId]).length, 'song');
  return titles.length > 1 ? `“${titles[0]}” + ${titles.length - 1} more` : `“${titles[0]}”`;
};
const reqWhere = (r, where) => (where === 'end' || (!where && r.mode === 'end')) ? 'to the end' : where === 'only' ? 'to play next' : 'after next';
function reqState(r) {
  const reqDeck = r.deck || S.selectedDeck();
  const el = S.elsewherePlaying(reqDeck);
  const deckTag = !isLocalMode() ? ` (${r.ack?.deckName || r.deckName || S.deckName(reqDeck)})` : '';
  const who = (r.ack?.label || el?.label || 'the active device') + deckTag;
  if (r.status === 'added') return `Added ${reqWhere(r, r.ack.where)} on ${who}`;
  if (r.status === 'none') return `Not added — ${who} doesn’t have ${(r.trackIds || []).length > 1 ? 'these songs' : 'this song'}`;
  if (r.status === 'expired') return 'Not added — nothing picked it up within an hour';
  return el && !el.playing ? `Waiting for ${who} to sync, then ${reqWhere(r)}` : `Waiting for ${who} to finish its song, then ${reqWhere(r)}`;
}
export function requestStatusHTML() {
  const rs = S.myRequests().slice(0, 4);
  if (!rs.length) return '';
  return `<div class="req-status" role="status">${rs.map((r) => `<div class="req ${r.status}">
    <span class="req-ic">${r.status === 'waiting' ? '<span class="req-dot"></span>' : icon(r.status === 'added' ? 'check' : 'close')}</span>
    <div><b>${esc(reqWhat(r))}</b><span>${esc(reqState(r))}</span></div></div>`).join('')}</div>`;
}
// A string that changes whenever any status line would, so a screen only redraws when it needs to.
export const requestStatusSig = () => S.myRequests().map((r) => r.id + r.status).join(',');
// Tells you when a request you just made has been added (or couldn't be).
const watching = new Set();
export function watchRequest(id) { if (id) watching.add(id); }
on('state', () => {
  for (const id of [...watching]) {
    const r = S.myRequests().find((x) => x.id === id);
    if (!r || r.status === 'waiting') { if (!r) watching.delete(id); continue; }
    watching.delete(id);
    toast(r.status === 'added' ? `${reqWhat(r)} ${(r.trackIds || []).length > 1 ? 'were' : 'was'} added ${reqWhere(r, r.ack.where)} on ${r.ack.label}` : reqState(r));
  }
});

export function trackMenu(anchor, ids, { title, sub, ctx, index, extra = '', top = '', onExtra, pin } = {}) {
  const single = ids.length === 1 ? lib.tracks.get(ids[0]) : null;
  const isSingleTrashed = !!(single && (single.trashed || lib.trashedTrackIds?.has(single.id)));
  const allOffline = ids.every(isOffline);
  const keptByPin = ids.every((id) => offline.meta[id]?.p || offline.meta[id]?.s);
  const offlineItem = isSingleTrashed
    ? ''
    : pin
      ? mi('pin', pin.on ? 'pin-fill' : 'pin', pin.on ? `Unpin ${pin.label}` : `Pin ${pin.label}`)
      : isLocalMode() || keptByPin ? '' : allOffline ? mi('undl', 'close', 'Remove download') : mi('dl', 'download', 'Download for offline');
  // While another device is the one actually playing on the selected deck, offer a request
  // to that device on that deck; otherwise "Play next" and "Add to Now playing" apply directly
  // to the selected deck's queue on this device.
  const selDeck = S.selectedDeck();
  const vs = viewState(selDeck);
  const elsewhere = !(selDeck === playingDeck() && P.playing) ? S.elsewherePlaying(selDeck) : null;
  const deckSuffix = !isLocalMode() ? ` (${S.deckName(selDeck)})` : '';
  const queueActions = isSingleTrashed
    ? ''
    : elsewhere
      ? `${mi('reqnext', 'queue', `Play after next on ${elsewhere.label}${deckSuffix}`)}${mi('reqend', 'plus', `Add to end on ${elsewhere.label}${deckSuffix}`)}`
      : `${mi('next', 'queue', 'Play next')}${mi('queue', 'plus', 'Add to Now playing')}`;
  const html = `<div class="m-head"><b>${esc(title)}</b><span>${esc(sub || (isSingleTrashed ? 'In trash' : plural(ids.length, 'song')))}</span></div>${top}
    ${queueActions}
    ${isSingleTrashed ? '' : mi('pl', 'playlist', 'Add to playlist…')}
    ${ctx?.playlist ? mi('plrm', 'close', 'Remove from this playlist') : ''}
    ${ctx?.queue && !vs.readOnly && index !== vs.pos && index !== lockedPos(selDeck) ? mi('qrm', 'close', 'Remove from Up next') : ''}
    <hr>
    ${single ? mi('fav', S.isFav(single.id) ? 'heart-fill' : 'heart', S.isFav(single.id) ? 'Remove from favorites' : 'Add to favorites') : ''}
    ${single && !isSingleTrashed ? `<a href="${albumHref(single.akey)}" data-act="go" role="menuitem">${icon('album')}<span>Go to album</span></a>` : ''}
    ${single?.artist && !isSingleTrashed ? `<a href="${artistHref(single.artist)}" data-act="go" role="menuitem">${icon('artist')}<span>Go to artist</span></a>` : ''}
    ${single && !isSingleTrashed ? `<a href="#/folders/${enc(single.folder)}" data-act="go" role="menuitem">${icon('folder')}<span>Show in folder</span></a>` : ''}
    ${ isSingleTrashed ? `<a href="#/trash" data-act="go" role="menuitem">${icon('close')}<span>View in Trash</span></a>` : '' }
    ${offlineItem}
    ${extra}`;
  openMenu(anchor, html, (act) => {
    if (act === 'next') {
      const r = playNext(ids);
      const what = ids.length > 1 ? `${plural(ids.length, 'song')} will play` : 'Plays';
      const onDeck = !isLocalMode() ? ` on ${S.deckName(selDeck)}` : '';
      toast(r === 'after' ? `${what} after next${onDeck}` : r === 'next' ? `${what} next${onDeck}` : `Playing${onDeck}`);
    }
    else if (act === 'reqnext' || act === 'reqend') {
      watchRequest(S.requestTracks(ids, act === 'reqnext' ? 'next' : 'end', selDeck));
      toast(`Requested on ${S.deckName(selDeck)} — waiting for ${elsewhere.label} to ${elsewhere.playing ? 'finish its song' : 'sync'}`);
    }
    else if (act === 'queue') {
      addToQueue(ids);
      toast(`Added ${plural(ids.length, 'song')} to ${!isLocalMode() ? S.deckName(selDeck) : 'Now playing'}`);
    }
    else if (act === 'pl') { setTimeout(() => playlistPicker(anchor, ids), 0); }
    else if (act === 'plrm') { removeFromPlaylistUndo(ctx.playlist, index, single?.id); }
    else if (act === 'qrm') { removeAt(index); }
    else if (act === 'fav') { S.toggleFav(single.id); }
    else if (act === 'pin') pin.toggle();
    else if (act === 'dl') download(ids);
    else if (act === 'undl') removeDownloads(ids);
    else onExtra?.(act);
  });
}

export function playlistPicker(anchor, ids) {
  const pls = S.playlists();
  const html = `<div class="m-head"><b>Add to playlist</b><span>${plural(ids.length, 'song')}</span></div>
    ${mi('new', 'plus', 'New playlist…')}${pls.length ? '<hr>' : ''}
    ${pls.map((p) => `<button data-act="add" data-pl="${esc(p.id)}" role="menuitem">${icon('playlist')}<span>${esc(p.name)}</span></button>`).join('')}`;
  openMenu(anchor, html, async (act, b) => {
    if (act === 'new') {
      closeMenu();
      const name = await prompt('New playlist', '', 'Create playlist');
      if (name) { const p = S.createPlaylist(name, ids); toast(`Created “${p.name}”`, { action: 'View', onAction: () => { location.hash = `#/playlist/${p.id}`; } }); }
      return;
    }
    if (act === 'add') { const p = S.getPlaylist(b.dataset.pl); S.addToPlaylist(p.id, ids); toast(`Added to “${p.name}”`); }
  });
}

// ── Modals ──
export function openModal(html, bind) {
  const m = $('#modal'), scrim = $('#scrim');
  m.innerHTML = html; m.hidden = false; scrim.hidden = false; scrim.style.background = '';
  const close = () => { m.hidden = true; scrim.hidden = true; document.removeEventListener('keydown', key); };
  const key = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', key);
  scrim.onclick = close;
  bind?.(m, close);
  (m.querySelector('[autofocus]') || m.querySelector('button'))?.focus();
  return close;
}
export function prompt(title, value = '', okLabel = 'Save', placeholder = '') {
  return new Promise((res) => {
    let done = false;
    openModal(`<h2>${esc(title)}</h2><input class="field" autofocus value="${esc(value)}" placeholder="${esc(placeholder)}">
      <div class="row-btns"><button class="btn ghost" data-x>Cancel</button><button class="btn primary" data-ok>${esc(okLabel)}</button></div>`, (m, close) => {
      const input = m.querySelector('input');
      input.select();
      const finish = (v) => { if (done) return; done = true; close(); res(v); };
      m.querySelector('[data-ok]').onclick = () => finish(input.value.trim() || null);
      m.querySelector('[data-x]').onclick = () => finish(null);
      input.onkeydown = (e) => { if (e.key === 'Enter') finish(input.value.trim() || null); };
      $('#scrim').onclick = () => finish(null);
    });
  });
}
export function confirmBox(title, text, okLabel = 'Continue', danger = false) {
  return new Promise((res) => {
    openModal(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="row-btns"><button class="btn ghost" data-x>Cancel</button><button class="btn ${danger ? 'danger ghost' : 'primary'}" data-ok>${esc(okLabel)}</button></div>`, (m, close) => {
      m.querySelector('[data-ok]').onclick = () => { close(); res(true); };
      m.querySelector('[data-x]').onclick = () => { close(); res(false); };
    });
  });
}

// ── Pointer drag-to-reorder (queue, playlists) ──
// Grab the handle and the row follows your finger or mouse; a line shows where
// it will land, and the list scrolls itself near the top and bottom edge.
export function dragReorder(container, { item, handle, onMove }) {
  container.addEventListener('pointerdown', (e) => {
    const hd = e.target.closest(handle);
    if (!hd || !container.contains(hd)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const row = hd.closest(item);
    const rows = [...container.querySelectorAll(item)];
    const from = rows.indexOf(row);
    if (from < 0) return;
    e.preventDefault();
    hd.setPointerCapture(e.pointerId);
    const scroller = container.closest('.np-queue, .view') || container;
    // Where every row sits before anything moves, so the dragged row's own
    // movement can't confuse the drop position.
    const home = rows.map((r) => { const b = r.getBoundingClientRect(); return { top: b.top, mid: b.top + b.height / 2 }; });
    const startY = e.clientY, startScroll = scroller.scrollTop;
    let to = from, lastY = e.clientY, scrollTimer = null;
    row.classList.add('dragging');
    navigator.vibrate?.(8);
    const mark = () => {
      rows.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      if (to === from || to === from + 1) return; // dropping here wouldn't move it
      if (to < rows.length) rows[to].classList.add('drop-before'); else rows[rows.length - 1].classList.add('drop-after');
    };
    let done = false;
    const place = () => {
      if (!row.isConnected) { clearInterval(scrollTimer); return; }
      const shift = scroller.scrollTop - startScroll;
      row.style.transform = `translateY(${lastY - startY + shift}px)`;
      let next = rows.length;
      for (let i = 0; i < rows.length; i++) {
        if (i !== from && lastY < home[i].mid - shift) { next = i; break; }
      }
      if (next !== to) { to = next; navigator.vibrate?.(4); }
      mark();
    };
    const move = (ev) => {
      lastY = ev.clientY;
      place();
      const sb = scroller.getBoundingClientRect();
      clearInterval(scrollTimer);
      scrollTimer = null;
      const step = ev.clientY < sb.top + 56 ? -12 : ev.clientY > sb.bottom - 56 ? 12 : 0;
      if (step) scrollTimer = setInterval(() => { scroller.scrollTop += step; place(); }, 16);
    };
    const up = (ev) => {
      if (done) return;
      done = true;
      clearInterval(scrollTimer);
      hd.removeEventListener('pointermove', move);
      hd.removeEventListener('pointerup', up);
      hd.removeEventListener('pointercancel', up);
      hd.removeEventListener('lostpointercapture', up);
      rows.forEach((r) => r.classList.remove('drop-before', 'drop-after', 'dragging'));
      row.style.transform = '';
      // "to" counts the dragged row itself, so moving down lands one slot earlier.
      const dest = to > from ? to - 1 : to;
      if (ev.type === 'pointerup' && dest !== from) onMove(+rows[from].dataset.i, +rows[dest].dataset.i);
    };
    hd.addEventListener('pointermove', move);
    hd.addEventListener('pointerup', up);
    hd.addEventListener('pointercancel', up);
    hd.addEventListener('lostpointercapture', up);
  });
}

// ── Remove from a playlist, with Undo ──
export function removeFromPlaylistUndo(pid, index, id) {
  const p = S.getPlaylist(pid);
  if (!p) return;
  // If the playlist changed since the row was drawn (another device, say), find the song again.
  if (id == null) id = p.tracks[index];
  if (p.tracks[index] !== id) { index = p.tracks.indexOf(id); if (index < 0) return; }
  const t = lib.tracks.get(id);
  const name = t?.title ? (t.title.length > 34 ? t.title.slice(0, 33) + '…' : t.title) : 'song';
  S.removeFromPlaylist(pid, index);
  toast(`Removed “${name}”`, { action: 'Undo', ms: 6000, onAction: () => S.insertInPlaylist(pid, index, id) });
}

// ── Swipe a row sideways to remove it (touch screens) ──
// Only a mostly-sideways swipe counts, so scrolling up and down never removes
// anything. Drag far enough (or flick) and let go to remove; otherwise the row
// slides back. On a mouse, use the remove button or the row menu instead.
export function swipeToRemove(container, { item = '.row', onRemove }) {
  let g = null, suppressUntil = 0;
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const tidy = () => { if (!g) return; g.under?.remove(); g.row.classList.remove('swiping'); g.row.style.cssText = g.saved; g = null; };

  container.addEventListener('pointerdown', (e) => {
    if (g || e.pointerType === 'mouse' || !e.isPrimary) return;
    if (e.target.closest('.q-handle, .r-rm')) return;
    const row = e.target.closest(item);
    if (!row || !container.contains(row)) return;
    g = { row, id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), mode: null, dx: 0, ready: false, saved: row.style.cssText, under: null };
  });

  container.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id || g.done) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.mode) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      // Must be at least twice as sideways as it is up or down.
      if (Math.abs(dx) < Math.abs(dy) * 2) { g = null; return; }
      g.mode = 'swipe';
      try { g.row.setPointerCapture(e.pointerId); } catch {}
      g.row.classList.add('swiping');
      g.under = h('<div class="sw-under" aria-hidden="true"><span>' + icon('close') + 'Remove</span></div>');
      Object.assign(g.under.style, { top: g.row.offsetTop + 'px', left: g.row.offsetLeft + 'px', width: g.row.offsetWidth + 'px', height: g.row.offsetHeight + 'px' });
      container.insertBefore(g.under, g.row);
      window.getSelection?.()?.removeAllRanges();
    }
    g.dx = dx;
    g.under.dataset.side = dx > 0 ? 'l' : 'r';
    const w = g.row.offsetWidth, ready = Math.abs(dx) > w * 0.4;
    if (ready !== g.ready) { g.ready = ready; g.under.classList.toggle('ready', ready); navigator.vibrate?.(8); }
    g.row.style.transform = `translateX(${dx}px)`;
  });

  const finish = (e) => {
    if (!g || e.pointerId !== g.id) return;
    if (g.mode !== 'swipe') { g = null; return; }
    suppressUntil = performance.now() + 400; // a swipe is not a tap
    const { row, dx } = g, w = row.offsetWidth, dt = performance.now() - g.t;
    const remove = e.type !== 'pointercancel' && (Math.abs(dx) > w * 0.4 || (dt < 280 && Math.abs(dx) > 70));
    g.done = true;
    if (!remove) {
      row.style.transition = calm() ? 'none' : 'transform .2s ease';
      row.style.transform = '';
      setTimeout(tidy, calm() ? 0 : 220);
      return;
    }
    if (calm()) { onRemove(row); tidy(); return; }
    row.style.transition = 'transform .16s ease-in, opacity .16s';
    row.style.transform = `translateX(${dx > 0 ? w : -w}px)`;
    row.style.opacity = '0';
    setTimeout(() => {
      g?.under?.remove();
      // Close the gap, then take the song out of the playlist.
      row.style.transition = 'height .14s ease, padding .14s ease';
      row.style.overflow = 'hidden';
      row.style.height = '0px'; row.style.paddingTop = '0'; row.style.paddingBottom = '0';
      setTimeout(() => { onRemove(row); tidy(); }, 150);
    }, 165);
  };
  container.addEventListener('pointerup', finish);
  container.addEventListener('pointercancel', finish);
  // The tap that can follow a swipe must not play the song.
  container.addEventListener('click', (e) => { if (performance.now() < suppressUntil) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// For lists drawn in full (not virtual): which row is at the top of the screen.
export function staticIndexAt(rows) {
  return (top) => {
    let lo = 0, hi = rows.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (rows[mid].offsetTop <= top + 24) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };
}

// ── Fast scroller ──
// A thumb-sized handle on the right edge of long lists. Drag it (or tap the
// edge) to move through the list; a bubble shows where you are, using a label
// that matches the sort order (a letter, a year, a month…).
export function fastScroll(scroller, { label, minScreens = 4 }) {
  const host = scroller.parentElement;
  const rail = h(`<div class="fs-rail" aria-hidden="true"><div class="fs-thumb"><span></span></div><div class="fs-bubble"></div></div>`);
  host.append(rail);
  const thumb = rail.querySelector('.fs-thumb'), bubble = rail.querySelector('.fs-bubble');
  let hideTimer = 0, dragging = false, lastLabel = '';
  const range = () => scroller.scrollHeight - scroller.clientHeight;
  const long = () => scroller.scrollHeight > scroller.clientHeight * minScreens;
  const place = () => {
    rail.style.top = scroller.offsetTop + 'px';
    rail.style.height = scroller.clientHeight + 'px';
    const travel = scroller.clientHeight - thumb.offsetHeight;
    const f = range() > 0 ? scroller.scrollTop / range() : 0;
    thumb.style.transform = `translateY(${Math.round(f * travel)}px)`;
    bubble.style.transform = `translateY(${Math.round(f * travel + thumb.offsetHeight / 2 - 32)}px)`;
  };
  const showLabel = () => {
    const t = String(label(scroller.scrollTop) ?? '');
    if (t !== lastLabel) {
      if (dragging && lastLabel && t) navigator.vibrate?.(6);
      lastLabel = t;
      bubble.textContent = t;
      bubble.classList.toggle('wide', t.length > 2);
    }
  };
  const show = () => {
    if (!long()) { rail.classList.remove('on'); return; }
    rail.classList.add('on');
    place();
    clearTimeout(hideTimer);
    if (!dragging) hideTimer = setTimeout(() => rail.classList.remove('on'), 1500);
  };
  const onScroll = () => { show(); if (dragging) showLabel(); };
  scroller.addEventListener('scroll', onScroll, { passive: true });
  const seek = (clientY) => {
    const r = rail.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (clientY - r.top - thumb.offsetHeight / 2) / (r.height - thumb.offsetHeight)));
    scroller.scrollTop = f * range();
    place(); showLabel();
  };
  rail.addEventListener('pointerdown', (e) => {
    if (!long()) return;
    e.preventDefault();
    dragging = true;
    rail.classList.add('on', 'drag');
    rail.setPointerCapture(e.pointerId);
    clearTimeout(hideTimer);
    lastLabel = '';
    seek(e.clientY);
  });
  rail.addEventListener('pointermove', (e) => { if (dragging) seek(e.clientY); });
  const end = () => { if (!dragging) return; dragging = false; rail.classList.remove('drag'); show(); };
  rail.addEventListener('pointerup', end);
  rail.addEventListener('pointercancel', end);
  return () => { scroller.removeEventListener('scroll', onScroll); clearTimeout(hideTimer); rail.remove(); };
}

// Replays a source from the listening history ('p:<id>', 'r:<artist>', 'g:<genre>', 'lib').
// views.js supplies the songs for each, since it knows the automatic lists.
let sourceSongs = () => [];
export const setSourceResolver = (fn) => { sourceSongs = fn; };
export function playSource(src) {
  const ids = sourceSongs(src);
  if (!ids.length) { toast('Nothing to play there any more'); return; }
  if (src === 'shuffle') return replayShuffle();
  playTracks(ids, null, { shuffle: src === 'lib' ? true : P.shuffle, source: src });
}
