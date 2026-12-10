// A small playback log, kept on this device only, to find out why the notification, widget or car
// controls sometimes stop working. It records event names and times (never song titles), lasts
// across restarts, and can be copied from Settings.
import { ls } from './util.js';

const KEY = 'log', MAX = 1000;
let lines = [];           // [timestamp, text]
let timer = 0;
let beat = null;          // returns a short description of the app's state, set by the player

function load() { try { const v = JSON.parse(localStorage.getItem('crate.' + KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
function flush() { timer = 0; try { localStorage.setItem('crate.' + KEY, JSON.stringify(lines.slice(-MAX))); } catch { /* storage full: skip */ } }
const later = () => { if (!timer) timer = setTimeout(flush, 800); };

export function logEv(text) {
  lines.push([Date.now(), String(text)]);
  if (lines.length > MAX + 50) lines = lines.slice(-MAX);
  later();
}
export const logClear = () => { lines = []; flush(); logEv('log cleared'); };
export const setBeat = (fn) => { beat = fn; };

const two = (n) => String(n).padStart(2, '0');
const clock = (t) => { const d = new Date(t); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };
const day = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function logText() {
  const out = [];
  let lastDay = '';
  for (const [t, s] of lines) {
    const dd = day(t);
    if (dd !== lastDay) { out.push(`— ${dd} —`); lastDay = dd; }
    out.push(`${clock(t)}  ${s}`);
  }
  return out.join('\n');
}
export const logCount = () => lines.length;

// A header that says what kind of device this is, without anything personal.
export function logHeader(extra = {}) {
  const ua = navigator.userAgent;
  const kind = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'Other';
  const chrome = (/(?:Chrome|CriOS)\/(\d+)/.exec(ua) || [])[1] || '?';
  const app = matchMedia('(display-mode: standalone)').matches ? 'installed app' : 'browser tab';
  return [`Crate playback log (${lines.length} entries)`, `${kind}, Chrome ${chrome}, ${app}`, ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`)].join('\n');
}

// ── What gets recorded automatically ──
export function startLog() {
  lines = load();
  const last = lines.length ? lines[lines.length - 1][0] : 0;
  const gap = last ? Math.round((Date.now() - last) / 60000) : 0;
  logEv(`Crate started${last ? `, ${gap < 1 ? 'less than a minute' : gap + ' min'} after the last logged event` : ''}${document.wasDiscarded ? ' (this page had been discarded by the browser)' : ''}`);
  document.addEventListener('visibilitychange', () => logEv(document.hidden ? 'app hidden (screen off or switched away)' : 'app visible again'));
  document.addEventListener('freeze', () => { logEv('page FROZEN by the browser'); flush(); });
  document.addEventListener('resume', () => logEv('page resumed after being frozen'));
  addEventListener('pagehide', (e) => { logEv(`page hidden${e.persisted ? ' (kept in memory)' : ''}`); flush(); });
  addEventListener('pageshow', (e) => { if (e.persisted) logEv('page restored from memory'); });
  addEventListener('online', () => logEv('network back'));
  addEventListener('offline', () => logEv('network lost'));
  // A heartbeat, so a gap in the log shows when the page stopped running.
  setInterval(() => logEv(`alive${beat ? ' · ' + beat() : ''}`), ls.get('logBeatMs', 2 * 60 * 1000));
}
