// Keeps each Google account's data to itself on a shared device.
//  - Signing out saves unsynced changes to Drive, then removes everything tied
//    to the account from this device.
//  - If a different account signs in without signing out first, the previous
//    account's data is cleared before anything is synced.
//  - Local mode data lives in a separate IndexedDB database ('crate-local') and
//    is never touched by Drive sign-out or account switching.
import * as drive from './drive.js';
import { clearSavedHandle } from './local.js';
import { signOut } from './auth.js';
import { idb } from './db.js';
import { flushNow } from './state.js';
import { pause } from './player.js';
import { ls, isOfflineMode, isLocalMode, setAppMode } from './util.js';

// Device preferences that aren't personal; everything else under "crate." goes.
// 'mode' is preserved so local mode and Drive mode never trample each other.
const KEEP = ['theme', 'volume', 'crossfade', 'effects', 'preload', 'eq', 'geniusDownloads', 'geniusGB', 'smartDownloads', 'smartCount', 'albumSort', 'artistSort', 'songSort', 'shuffle', 'repeat', 'deviceId', 'selectedDeck', 'playingDeck', 'lastAppliedRequestTByDeck', 'manualOffline', 'mode', 'mbArtistIds', 'newReleases', 'watchListSync', 'workerSession', 'workerLastCall', 'workerStateSyncOn', 'workerStateSyncStatus', 'includeDefaultLibrary'];
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('crate') : null;
channel?.addEventListener('message', (e) => { if (e.data === 'cleared') location.reload(); });

export const account = () => ls.get('account', null);

async function clearDriveDevice() {
  try { pause(); } catch {}
  channel?.postMessage('cleared'); // other Crate tabs reload and release the database
  await idb.wipe(); // only deletes 'crate', never 'crate-local'
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k?.startsWith('crate.') && !KEEP.includes(k.slice(6))) localStorage.removeItem(k);
  }
}

async function clearLocalDevice({ leaveLocalMode = false } = {}) {
  try { pause(); } catch {}
  channel?.postMessage('cleared');
  await clearSavedHandle();
  await idb.wipeLocal(); // only deletes 'crate-local', never 'crate'
  if (leaveLocalMode) setAppMode('drive');
}

function reloadHome() { location.hash = '#/home'; location.reload(); }

// Returns false if some changes couldn't be saved to Drive first (e.g. offline).
export async function canSaveEverything() { return !isLocalMode() && !isOfflineMode() && navigator.onLine ? flushNow() : false; }

export async function signOutAndClear() {
  if (isLocalMode()) return;
  await flushNow();
  signOut();
  await clearDriveDevice();
  ls.set('notice', 'signedout');
  reloadHome();
}

export async function resetDevice() {
  if (isLocalMode()) {
    await clearLocalDevice({ leaveLocalMode: false });
    reloadHome();
    return;
  }
  await flushNow();
  const signedIn = ls.get('signedIn', false), who = account();
  await clearDriveDevice();
  if (signedIn) ls.set('signedIn', true);
  if (who) ls.set('account', who);
  reloadHome();
}

export async function resetLocalAndLeave() {
  await clearLocalDevice({ leaveLocalMode: true });
  reloadHome();
}

export function switchMode(nextMode) {
  try { pause(); } catch {}
  setAppMode(nextMode === 'local' ? 'local' : 'drive');
  reloadHome();
}

// Call right after getting a token, before syncing anything.
export async function checkAccount() {
  if (isLocalMode()) return true;
  const me = await drive.whoAmI();
  if (!me.id) return true;
  const saved = account();
  if (saved && saved.id !== me.id) {
    await clearDriveDevice();
    ls.set('notice', 'switched');
    reloadHome();
    return false;
  }
  ls.set('account', me);
  return true;
}
