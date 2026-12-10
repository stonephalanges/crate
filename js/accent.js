// The accent color: the highlight color used for buttons, progress and the song that is playing.
// Chosen in Settings, saved on this device, and synced through your Drive as
// state.settings.accent = { v: '#RRGGBB' or null (back to the default), t: when it was chosen }.
// When two devices disagree, the most recent choice wins (see mergeInto in state.js).
import { state, setSetting } from './state.js';
import { on } from './util.js';

const KEY = 'crate.accent'; // read before the page paints (see index.html)
const HEX = /^#[0-9a-f]{6}$/i;

const cached = () => { try { const a = localStorage.getItem(KEY); return HEX.test(a) ? a : null; } catch { return null; } };
const remember = (hex) => { try { if (hex) localStorage.setItem(KEY, hex); else localStorage.removeItem(KEY); } catch {} };

// Text on top of the accent is light or dark depending on how bright the color is.
export function applyAccent(hex) {
  if (!HEX.test(hex)) return;
  const rgb = parseInt(hex.slice(1), 16);
  const luma = 0.2126 * ((rgb >> 16) & 0xff) + 0.7152 * ((rgb >> 8) & 0xff) + 0.0722 * (rgb & 0xff);
  const st = document.documentElement.style;
  st.setProperty('--accent', hex);
  st.setProperty('--accent-ink', luma < 128 ? '#FFF8EA' : '#1B1405');
}
function clearAccent() {
  const st = document.documentElement.style;
  st.removeProperty('--accent');
  st.removeProperty('--accent-ink');
}

// The built-in color for the current theme, shown in the picker when nothing is chosen.
export function defaultAccent() {
  const t = document.documentElement.dataset.theme;
  const light = t === 'light' || (!t && matchMedia('(prefers-color-scheme: light)').matches);
  return light ? '#94620C' : '#E4B660';
}

// The chosen color, or null if none.
export function currentAccent() {
  const a = state.settings?.accent;
  if (a && typeof a === 'object' && 'v' in a) return HEX.test(a.v) ? a.v : null;
  return cached();
}

// Choose a color (a '#RRGGBB' string), or pass null to go back to the default.
export function setAccent(hex) {
  const v = HEX.test(hex) ? hex : null;
  if (v) applyAccent(v); else clearAccent();
  remember(v);
  setSetting('accent', { v, t: Date.now() });
}

// Apply what's saved now, and again whenever another device's choice arrives.
function paint() {
  const a = state.settings?.accent;
  if (!a || typeof a !== 'object' || !('v' in a)) return; // never chosen on any device; the early paint covers this device's cache
  if (HEX.test(a.v)) { applyAccent(a.v); remember(a.v); } else { clearAccent(); remember(null); }
  const picker = document.querySelector('[data-t="accent"]');
  if (picker) picker.value = currentAccent() || defaultAccent();
}
export function initAccent() {
  paint();
  on('state', paint);
}
