// The heat index: how warm or cold an album's gold star is.
//
//   Heat     A gold-star album (every song played 3 times or more) gains one level for each calendar day
//            you play 6 different songs from it (all of them, if it has fewer than 6), up to 7, and loses one
//            for each day you don't. Level 7 is the red flaming star. Today isn't held against it until the
//            day is over. The badge's ring shows today's progress toward the 6.
//   Cooling  Every album cools one level for each whole month since its last play, up to 12 — gold star
//            or not. Any single play resets it to 0 and starts the clock again. An album that has never
//            been played only starts showing it after 3 months (as an empty ring, already 3 levels cool),
//            counting from when Crate began recording plays, or when the album was added if that's later.
//   Frozen   Level 12: 12 months with no plays turns any album into an ice cube. One play thaws it
//            completely (see recordPlay in state.js).
//
// Nothing here is stored: it is worked out from the dated plays Crate already keeps (state.plays),
// so it stays right across devices and across days when the app wasn't open. Months and days follow the
// calendar on this device.
import { lib } from './library.js';
import { state, dayOf, playCount } from './state.js';
import { on, isDefaultAlbum, isDefaultTrack } from './util.js';

export const MAX_HEAT = 7;
export const MAX_COLD = 12;
export const DAILY_SONGS = 6; // different songs from an album, in one day, to warm it a level
export const COOL_NOTICE = 3; // months without a play before Crate mentions an album is cooling off

const DAY = 86400000;
const monthOfDay = (d) => { const x = new Date(d * DAY); return x.getUTCFullYear() * 12 + x.getUTCMonth(); };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// When Crate began recording dated plays. Nothing before this can be judged as "no plays".
export const trackingStart = () => state.playsSeed || Date.now();

// The newest time anything from this album was played (0 = never).
export function lastPlayed(a) {
  let l = 0;
  for (const t of a.tracks) { const x = state.stats[t.id]?.l || 0; if (x > l) l = x; }
  return l;
}
const plusYear = (ms) => { const d = new Date(ms); d.setFullYear(d.getFullYear() + 1); return d.getTime(); };
// Whole months from one time to another: a month counts once the same day of the month comes round again.
export function monthsSince(from, to = Date.now()) {
  const a = new Date(from), b = new Date(to);
  let m = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  if (b.getDate() < a.getDate()) m--;
  return Math.max(0, m);
}
export const UNPLAYED_SHOWS = 3; // months before a never-played album starts showing its cooling ring

const cache = new Map();
let cacheDay = -1;
on('state', () => cache.clear());
on('library', () => cache.clear());

// { star, need, today, heat, cold, frozen }
//   star    the album has the gold star
//   need    songs to play today to warm it a level: 6, or fewer for a short album
//   today   different songs from the album played so far today
//   heat    0 to 7, only ever above 0 for a gold-star album
//   cold    0 to 12: whole months since the last play (0 while a gold-star album has heat)
//   frozen  12 months with no plays (cold is 12)
//   unplayed  never played at all
export function albumHeat(a) {
  const today = dayOf(Date.now());
  if (today !== cacheDay) { cache.clear(); cacheDay = today; }
  let r = cache.get(a.key);
  if (!r) { r = compute(a, today); cache.set(a.key, r); }
  return r;
}

function compute(a, today) {
  const n = a.tracks.length;
  const need = Math.min(DAILY_SONGS, n);
  const none = { star: false, need, today: 0, heat: 0, cold: 0, frozen: false, unplayed: false };
  if (!n || isDefaultAlbum(a)) return none;
  // Gold star = every song played at least 3 times (the same rule as the badge itself).
  let star = true;
  for (const t of a.tracks) if (playCount(t.id) < 3) { star = false; break; }

  if (!star) {
    // Not gold: months since the last play. Never-played albums count from when Crate began recording
    // (or when the album was added, if that is later; the Drive "added" date alone can't be trusted), and
    // only show it from 3 months on.
    const l = lastPlayed(a);
    if (l) { const m = Math.min(MAX_COLD, monthsSince(l)); return { ...none, cold: m, frozen: m >= MAX_COLD }; }
    const m = Math.min(MAX_COLD, monthsSince(Math.max(trackingStart(), a.added || 0)));
    return { ...none, unplayed: true, cold: m >= UNPLAYED_SHOWS ? m : 0, frozen: m >= MAX_COLD };
  }

  // Which days was each song played, and how many songs were played on each day?
  const perDay = new Map();         // day -> number of different songs played that day
  const events = [];                // [day, track index, plays]
  const base = new Array(n).fill(0); // plays from before the dated records
  a.tracks.forEach((t, i) => {
    const days = state.plays?.[t.id];
    let sum = 0;
    if (days) for (const [d, c] of Object.entries(days)) { if (c > 0) { sum += c; events.push([+d, i, c]); perDay.set(+d, (perDay.get(+d) || 0) + 1); } }
    base[i] = Math.max(0, playCount(t.id) - sum);
  });
  events.sort((x, y) => x[0] - y[0]);
  const firstDay = events.length ? events[0][0] : today;

  // The day the album earned its star, or null if it already had it before dated records began.
  let goldDay = null;
  const cum = base.slice();
  if (Math.min(...cum) < 3) {
    for (const [d, i, c] of events) {
      cum[i] += c;
      if (Math.min(...cum) >= 3) { goldDay = d; break; }
    }
  }

  // Heat: +1 for each day with enough different songs played, -1 for each day without. Today only counts once it's reached.
  const today_n = perDay.get(today) || 0;
  let heat = 0;
  for (let d = goldDay ?? firstDay; d <= today; d++) {
    const full = (perDay.get(d) || 0) >= need;
    if (full) heat = Math.min(MAX_HEAT, heat + 1);
    else if (d < today) heat = Math.max(0, heat - 1);
  }
  if (heat > 0) return { star: true, need, today: today_n, heat, cold: 0, frozen: false };

  // Cooling: whole months since the last play; any play resets it.
  const lp = lastPlayed(a);
  const cold = lp ? Math.min(MAX_COLD, monthsSince(lp)) : 0;
  return { star: true, need, today: today_n, heat: 0, cold, frozen: cold >= MAX_COLD };
}

// Short plain-language description, used for tooltips and screen readers.
export function heatWords(h) {
  if (h.frozen) return h.star ? 'Frozen: no plays in 12 months' : 'Frozen: not played in 12 months';
  if (h.heat) return h.heat >= MAX_HEAT ? 'On fire: 7 days running' : `Heating up: ${h.heat} of 7`;
  if (h.cold) return h.unplayed ? `Not played yet: ${h.cold} of 12 months` : `Cooling off: ${h.cold} of 12 months without a play`;
  return '';
}

// Today's progress, for the badge's ring: null when there is nothing to show (a non-gold album, nothing played
// yet today, or today's goal already reached).
export function todayRing(h) {
  if (!h.star || !h.today || h.today >= h.need) return null;
  return { done: h.today, need: h.need };
}

// ── Artist badges and heat ──
//
//   Badge    One tier for each of the artist's own albums (not ones they only guest on) that you've at
//            least half played (half the tracks, each played at least once): checkmark (1), white star (2),
//            gold star (3) — capped at how many albums they actually have, since not every artist has three.
//   Heat     Once an artist is at their own highest tier, the same day-by-day mechanic as album heat applies
//            (DAILY_SONGS different songs played in a day warms a level, up to MAX_HEAT; a day without loses
//            one), but counting songs across all of that artist's albums together.
//   Frozen   12 months with no plays of anything by this artist turns them into an ice cube, at any tier,
//            same as an album. The next play thaws it.
//
// Nothing here is stored either; it is worked out the same way album heat is.
export const MAX_TIER = 3;

function artistTracks(ar) { return ar.albums.flatMap((a) => a.tracks); }

function albumHalfPlayed(a) {
  const n = a.tracks.length;
  if (!n) return false;
  let played = 0;
  for (const t of a.tracks) if (playCount(t.id) > 0) played++;
  return played >= Math.ceil(n / 2);
}

const artistCache = new Map();
let artistCacheDay = -1;
on('state', () => artistCache.clear());
on('library', () => artistCache.clear());

// { tier, maxTier, need, today, heat, frozen }
//   tier     0 to 3: the badge currently earned
//   maxTier  the most this artist could ever show (min(3, albums they have))
//   heat     0 to 7, only ever above 0 once tier has reached maxTier
//   frozen   12 months with no plays of anything by this artist
export function artistHeat(ar) {
  const today = dayOf(Date.now());
  if (today !== artistCacheDay) { artistCache.clear(); artistCacheDay = today; }
  let r = artistCache.get(ar.key);
  if (!r) { r = computeArtist(ar, today); artistCache.set(ar.key, r); }
  return r;
}

function computeArtist(ar, today) {
  const ownAlbums = (ar.albums || []).filter((a) => !isDefaultAlbum(a));
  if (!ownAlbums.length) return { tier: 0, maxTier: 0, need: 0, today: 0, heat: 0, frozen: false };
  const tracks = ownAlbums.flatMap((a) => a.tracks).filter((t) => !isDefaultTrack(t));
  const n = tracks.length;
  const maxTier = Math.min(MAX_TIER, ownAlbums.length);
  const tier = Math.min(MAX_TIER, ownAlbums.filter(albumHalfPlayed).length);
  const need = Math.min(DAILY_SONGS, n);
  const none = { tier, maxTier, need, today: 0, heat: 0, frozen: false };
  if (!n) return none;

  // Frozen: 12 months since the last play of anything by this artist. Never played
  // counts from when Crate began tracking, or the earliest of their albums' added
  // dates, if that's later.
  let l = 0;
  for (const t of tracks) { const x = state.stats[t.id]?.l || 0; if (x > l) l = x; }
  const earliestAdded = Math.min(...ownAlbums.map((a) => a.added || Infinity));
  const since = l || Math.max(trackingStart(), isFinite(earliestAdded) ? earliestAdded : 0);
  const frozen = Date.now() >= plusYear(since);

  if (tier < maxTier) return { ...none, frozen };

  // At their own ceiling: heat warms a level for each day with `need` different songs
  // played, cools a level for each day without, same as album heat.
  const perDay = new Map();
  for (const t of tracks) {
    const days = state.plays?.[t.id];
    if (days) for (const [d, c] of Object.entries(days)) if (c > 0) perDay.set(+d, (perDay.get(+d) || 0) + 1);
  }
  const firstDay = perDay.size ? Math.min(...perDay.keys()) : today;
  const today_n = perDay.get(today) || 0;
  let heat = 0;
  for (let d = firstDay; d <= today; d++) {
    const full = (perDay.get(d) || 0) >= need;
    if (full) heat = Math.min(MAX_HEAT, heat + 1);
    else if (d < today) heat = Math.max(0, heat - 1);
  }
  return { tier, maxTier, need, today: today_n, heat, frozen };
}

export function artistHeatWords(h) {
  if (h.frozen) return h.tier ? 'Frozen: no plays in 12 months' : 'Frozen: not played in 12 months';
  if (h.heat) return h.heat >= MAX_HEAT ? 'On fire: 7 days running' : `Heating up: ${h.heat} of 7`;
  return '';
}
// null once an artist isn't at their own ceiling, or nothing is left to show today.
export function artistTodayRing(h) {
  if (!h.tier || h.tier < h.maxTier || !h.today || h.today >= h.need) return null;
  return { done: h.today, need: h.need };
}
