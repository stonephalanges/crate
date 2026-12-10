// Google Identity Services, token model. No server required.
// Access tokens last one hour. Browsers only allow the sign-in popup during a
// click or key press, so Crate refreshes the token on your next interaction
// once it is about 40 minutes old (see main.js).
//
// To keep sign-ins rare:
//  - the token is saved on this device until it expires, so reopening or
//    reloading Crate within the hour doesn't ask again;
//  - the account's email is passed to Google as a hint, so it skips the
//    "choose an account" screen and the popup closes by itself.
import { CONFIG } from './config.js';
import { emit, ls, manualOffline, setNetworkOnline, isLocalMode, isOfflineMode } from './util.js';

let client = null, token = null, expiry = 0, pending = null, readyP = null, expiryTimer = 0;

function clearExpiryTimer() {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = 0;
  }
}

function scheduleExpiry() {
  clearExpiryTimer();
  if (!token || !expiry || isLocalMode()) return;
  const wait = Math.min(2147483647, Math.max(0, expiry - 60_000 - Date.now() + 50));
  expiryTimer = setTimeout(() => {
    expiryTimer = 0;
    syncToken();
  }, wait);
}

// ── Keeping the token across restarts ──
// It can only read your Drive, and only for the rest of the hour. Signing out,
// switching accounts and resetting the device all remove it.
const saved = () => { const s = ls.get('tok', null); return s && typeof s.t === 'string' && s.e > Date.now() + 60_000 ? s : null; };
function restore() {
  const s = saved();
  if (s && ls.get('signedIn', false)) {
    token = s.t;
    expiry = s.e;
    scheduleExpiry();
    return true;
  }
  token = null;
  expiry = 0;
  clearExpiryTimer();
  if (ls.get('tok', null)) ls.del('tok');
  return false;
}
restore();

// Checks whether a valid token is in memory or localStorage. When expired while
// signed in to Drive mode, clears the dead token and notifies the UI ('auth-needed').
export function syncToken() {
  if (isLocalMode()) return false;
  if (hasToken()) {
    if (!expiryTimer) scheduleExpiry();
    return true;
  }
  if (restore()) {
    emit('auth', { signedIn: true });
    return true;
  }
  if (wasSignedIn() && !isOfflineMode()) emit('auth-needed');
  return false;
}

// Another Crate window (the installed app and a browser tab, say) signed in or changed the token.
if (typeof addEventListener === 'function') {
  addEventListener('storage', (e) => {
    if (isLocalMode()) return;
    if (e.key && e.key !== 'crate.tok' && e.key !== 'crate.signedIn') return;
    const had = hasToken();
    if (restore()) {
      if (!had) emit('auth', { signedIn: true });
    } else if (!wasSignedIn()) {
      emit('auth', { signedIn: false });
    } else if (!isOfflineMode()) {
      emit('auth-needed');
    }
  });
}

export class AuthError extends Error {
  constructor(msg = 'Reconnect to Google Drive to continue.') { super(msg); this.name = 'AuthError'; }
}

export function initAuth(timeout = 10000) {
  if (readyP) return readyP;
  readyP = new Promise((res) => {
    const t0 = Date.now();
    const tick = () => {
      if (window.google?.accounts?.oauth2) {
        client = google.accounts.oauth2.initTokenClient({
          client_id: CONFIG.CLIENT_ID, scope: CONFIG.SCOPES, callback: () => {}, error_callback: () => {},
        });
        res(true);
      } else if (!navigator.onLine || manualOffline()) {
        if (!navigator.onLine) setNetworkOnline(false);
        readyP = null;
        res(false);
      } else if (Date.now() - t0 > timeout) {
        if (!navigator.onLine) setNetworkOnline(false);
        readyP = null;
        res(false);
      } else setTimeout(tick, 60);
    };
    tick();
  });
  return readyP;
}

export const authLoaded = () => !!client;
export const wasSignedIn = () => ls.get('signedIn', false);
export const hasToken = () => !!token && Date.now() < expiry - 60_000;
export const tokenStale = () => !token || Date.now() > expiry - 20 * 60_000;
export const refreshing = () => !!pending;
export function invalidate() {
  token = null;
  expiry = 0;
  clearExpiryTimer();
  ls.del('tok');
  if (wasSignedIn() && !isLocalMode() && !isOfflineMode()) emit('auth-needed');
}

// Must be called from a user gesture (click / key press).
export function requestToken({ consent = false } = {}) {
  if (!client) return Promise.reject(new Error('Google sign-in could not load. Check your connection and reload.'));
  if (pending) return pending;
  pending = new Promise((res, rej) => {
    client.callback = (r) => {
      pending = null;
      if (r.error) {
        if (!navigator.onLine) setNetworkOnline(false);
        return rej(new Error(r.error_description || r.error));
      }
      const scopes = CONFIG.SCOPES.split(' ');
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, ...scopes)) {
        return rej(new Error('Crate needs permission to read your Google Drive. Sign in again and tick both boxes.'));
      }
      token = r.access_token;
      expiry = Date.now() + (Number(r.expires_in) || 3600) * 1000;
      ls.set('tok', { t: token, e: expiry });
      ls.set('signedIn', true);
      scheduleExpiry();
      setNetworkOnline(true);
      emit('auth', { signedIn: true });
      res(token);
    };
    client.error_callback = (e) => {
      pending = null;
      if (!navigator.onLine) setNetworkOnline(false);
      rej(new Error(
        e?.type === 'popup_failed_to_open' ? 'Your browser blocked the Google sign-in window. Allow pop-ups for this site.' :
        e?.type === 'popup_closed' ? 'The sign-in window was closed before finishing.' : 'Sign-in failed.'));
    };
    // Tell Google which account to use, so it doesn't ask. Not on a first or
    // forced sign-in, where you may want to pick a different account.
    const hint = consent ? '' : ls.get('account', null)?.email || '';
    client.requestAccessToken({ prompt: consent ? 'consent' : '', ...(hint ? { hint } : {}) });
  });
  return pending;
}

export async function getToken() {
  if (manualOffline()) throw new AuthError('Offline mode is on.');
  if (hasToken()) return token;
  if (pending) { try { return await pending; } catch { /* fall through */ } }
  if (hasToken()) return token;
  emit('auth-needed');
  throw new AuthError();
}

export function signOut() {
  if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token, () => {});
  clearExpiryTimer();
  token = null;
  expiry = 0;
  ls.del('tok');
  ls.del('signedIn');
  emit('auth', { signedIn: false });
}
