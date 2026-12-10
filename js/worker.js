// Manages the 90-day Cloudflare Worker session, provides workerFetch() for all
// authenticated Worker calls (/watch, /releases, /state, /state/plays, /session).
//
// Rules:
// - Drive mode only: skips in Local mode and Offline mode.
// - All authenticated Worker calls go through workerFetch(path, options), which
//   sends same-origin credentials (and Bearer session secret if cookie fallback is active).
// - On a 401, workerFetch tries ONCE to create a session via POST /crate-api/auth/session
//   if (and only if) a valid Google access token is already available in storage, then retries once.
// - Never opens a sign-in popup and never asks Google for a token by itself.
// - Right after creating a session, checks it with GET /crate-api/auth/session. If the
//   HttpOnly cookie did not stick, switches this device to storing the session secret
//   in localStorage and sending it as an Authorization: Bearer header.

import { hasToken, wasSignedIn } from './auth.js';
import { hasSyncError } from './state.js';
import { idb } from './db.js';
import { ls, emit, isLocalMode, isOfflineMode, isDefaultId } from './util.js';

const AUTH_BASE = '/crate-api/auth';
const SESSION_KEY = 'workerSession';
const LAST_CALL_KEY = 'workerLastCall';
const TIMEOUT_MS = 10000;
let sessionInitInFlight = null;

function getDeviceLabel() {
  if (typeof navigator === 'undefined') return 'Browser';
  const ua = navigator.userAgent || '';
  const base = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iPhone'
      : /Mac/.test(ua)
        ? 'Mac'
        : /Windows/.test(ua)
          ? 'Windows'
          : /CrOS/.test(ua)
            ? 'Chromebook'
            : 'Browser';
  return base.slice(0, 40);
}

export function getSavedGoogleToken() {
  const s = ls.get('tok', null);
  return (s && typeof s.t === 'string' && s.e > Date.now() + 60_000) ? s.t : null;
}

export function getWorkerSession() {
  const s = ls.get(SESSION_KEY, null);
  if (!s || typeof s !== 'object') return null;
  return s;
}

function setWorkerSession(next) {
  const prev = getWorkerSession() || {};
  const merged = { ...prev, ...next };
  ls.set(SESSION_KEY, merged);
  emit('worker-session', merged);
  return merged;
}

export function getWorkerLastCall() {
  const c = ls.get(LAST_CALL_KEY, null);
  if (!c || typeof c !== 'object') return null;
  return c;
}

function recordWorkerCallStatus(status) {
  const entry = { status: String(status || 'unknown'), t: Date.now() };
  ls.set(LAST_CALL_KEY, entry);
  emit('worker-session', getWorkerSession());
  return entry;
}

export function hasValidWorkerSession() {
  if (isLocalMode() || isOfflineMode()) return false;
  const s = getWorkerSession();
  if (!s || s.state !== 'active' || s.signedOut) return false;
  if (s.expires && Number(s.expires) <= Date.now()) return false;
  if (s.mode === 'bearer' && !s.token) return false;
  return true;
}

export function isWorkerSignedOut() {
  const s = getWorkerSession();
  return !!s?.signedOut;
}

// True when Worker calls can proceed (either a valid Worker session exists,
// or a valid Google token is available to create one, or we haven't checked yet).
export function canUseWorker() {
  if (isLocalMode() || isOfflineMode()) return false;
  const s = getWorkerSession();
  if (s?.signedOut) return false;
  if (hasValidWorkerSession()) return true;
  if (hasToken() && wasSignedIn() && !!getSavedGoogleToken()) return true;
  if (!s && wasSignedIn()) return true;
  return false;
}

// True when the Worker session is missing/expired/signed-out AND there is no Google token available.
export function isWorkerSignInNeeded() {
  if (isLocalMode() || isOfflineMode()) return false;
  const s = getWorkerSession();
  if (s?.state === 'not-setup') return false;
  if (s?.signedOut) return true;
  if (hasValidWorkerSession()) return false;
  if (hasToken() && wasSignedIn() && !!getSavedGoogleToken()) return false;
  return true;
}

async function rawFetchWithTimeout(url, init = {}, timeoutMs = TIMEOUT_MS) {
  const ctl = new AbortController();
  const outerSignal = init.signal;
  const onOuterAbort = () => ctl.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      credentials: 'same-origin',
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

// Creates a Worker session using an existing Google access token, then immediately
// verifies it with GET /session and switches to Bearer localStorage fallback if the cookie was blocked.
async function createSessionWithGoogleToken(googleToken, signal) {
  if (!googleToken) return { ok: false, status: 401 };

  let postRes;
  try {
    postRes = await rawFetchWithTimeout(
      `${AUTH_BASE}/session`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${googleToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ device: getDeviceLabel() }),
        signal,
      },
      TIMEOUT_MS
    );
  } catch (err) {
    recordWorkerCallStatus(err?.name === 'AbortError' ? 'timeout' : 'network error');
    throw err;
  }

  if (postRes.status === 404) {
    setWorkerSession({ state: 'not-setup', signedOut: false, token: null });
    recordWorkerCallStatus('HTTP 404');
    return { ok: false, status: 404 };
  }

  if (!postRes.ok) {
    recordWorkerCallStatus(`HTTP ${postRes.status}`);
    if (postRes.status === 401) {
      setWorkerSession({ state: 'needs-signin', token: null });
    }
    return { ok: false, status: postRes.status };
  }

  const postData = await postRes.json().catch(() => ({}));
  const fallbackSecret = postRes.headers.get('X-Crate-Session') || postData?.secret || '';
  const created = Number(postData?.created) || Date.now();
  const expires = Number(postData?.expires) || (created + 90 * 86400 * 1000);

  // Immediately verify the cookie with GET /session (without Authorization header)
  try {
    const checkRes = await rawFetchWithTimeout(
      `${AUTH_BASE}/session`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      },
      TIMEOUT_MS
    );

    if (checkRes.ok) {
      const checkData = await checkRes.json().catch(() => ({}));
      setWorkerSession({
        state: 'active',
        signedOut: false,
        created: Number(checkData?.created) || created,
        expires: Number(checkData?.expires) || expires,
        lastUsed: Number(checkData?.lastUsed) || Date.now(),
        device: checkData?.device || getDeviceLabel(),
        mode: 'cookie',
        token: null,
      });
      recordWorkerCallStatus('ok');
      return { ok: true, status: 200, mode: 'cookie' };
    }

    // Cookie did not stick (e.g. browser blocked it) — switch this device to localStorage Bearer fallback
    if (checkRes.status === 401 && fallbackSecret) {
      const bearerCheckRes = await rawFetchWithTimeout(
        `${AUTH_BASE}/session`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${fallbackSecret}`,
            Accept: 'application/json',
          },
          signal,
        },
        TIMEOUT_MS
      );

      if (bearerCheckRes.ok) {
        const bData = await bearerCheckRes.json().catch(() => ({}));
        setWorkerSession({
          state: 'active',
          signedOut: false,
          created: Number(bData?.created) || created,
          expires: Number(bData?.expires) || expires,
          lastUsed: Number(bData?.lastUsed) || Date.now(),
          device: bData?.device || getDeviceLabel(),
          mode: 'bearer',
          token: fallbackSecret,
        });
        recordWorkerCallStatus('ok');
        return { ok: true, status: 200, mode: 'bearer' };
      }
    }
  } catch {
    // If the follow-up GET check had a transient error, still store the session metadata from POST
  }

  setWorkerSession({
    state: 'active',
    signedOut: false,
    created,
    expires,
    lastUsed: Date.now(),
    device: getDeviceLabel(),
    mode: fallbackSecret ? 'bearer' : 'cookie',
    token: fallbackSecret || null,
  });
  recordWorkerCallStatus('ok');
  return { ok: true, status: 200, mode: fallbackSecret ? 'bearer' : 'cookie' };
}

// Called after a successful Google sign-in or reconnect (afterAuth):
// Calls GET /session; if 401, calls POST /session with the Google token. If 404, does nothing quietly.
export async function ensureWorkerSession() {
  if (isLocalMode() || isOfflineMode()) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  if (sessionInitInFlight) return sessionInitInFlight;

  sessionInitInFlight = (async () => {
    try {
      // Clear manual signedOut flag since afterAuth() means the user just signed in or reconnected
      const prev = getWorkerSession();
      if (prev?.signedOut) {
        setWorkerSession({ signedOut: false });
      }

      const cur = getWorkerSession();
      const headers = { Accept: 'application/json' };
      if (cur?.mode === 'bearer' && cur?.token) {
        headers.Authorization = `Bearer ${cur.token}`;
      }

      const getRes = await rawFetchWithTimeout(
        `${AUTH_BASE}/session`,
        { method: 'GET', headers },
        TIMEOUT_MS
      );

      if (getRes.status === 404) {
        setWorkerSession({ state: 'not-setup', signedOut: false, token: null });
        recordWorkerCallStatus('HTTP 404');
        return false;
      }

      if (getRes.ok) {
        const data = await getRes.json().catch(() => ({}));
        setWorkerSession({
          state: 'active',
          signedOut: false,
          created: Number(data?.created) || cur?.created || Date.now(),
          expires: Number(data?.expires) || cur?.expires || 0,
          lastUsed: Number(data?.lastUsed) || Date.now(),
          device: data?.device || cur?.device || getDeviceLabel(),
          mode: cur?.mode === 'bearer' && cur?.token ? 'bearer' : 'cookie',
          token: cur?.mode === 'bearer' ? cur.token : null,
        });
        recordWorkerCallStatus('ok');
        return true;
      }

      if (getRes.status === 401) {
        const googleToken = (hasToken() && wasSignedIn()) ? getSavedGoogleToken() : null;
        if (!googleToken) {
          setWorkerSession({ state: 'needs-signin', token: null });
          recordWorkerCallStatus('HTTP 401');
          return false;
        }
        const created = await createSessionWithGoogleToken(googleToken);
        return !!created.ok;
      }

      recordWorkerCallStatus(`HTTP ${getRes.status}`);
      return false;
    } catch (err) {
      recordWorkerCallStatus(err?.name === 'AbortError' ? 'timeout' : 'network error');
      return false;
    } finally {
      sessionInitInFlight = null;
    }
  })();

  return sessionInitInFlight;
}

// Single helper that all authenticated Worker calls go through.
// Sends same-origin credentials (and Bearer session secret if cookie fallback is active).
// On a 401, tries once to create a session if (and only if) a valid Google token is already available, then retries once.
export async function workerFetch(path, { method = 'GET', body = null, headers = {}, signal, timeoutMs = TIMEOUT_MS } = {}) {
  const url = path.startsWith('/crate-api/')
    ? path
    : `${AUTH_BASE}${path.startsWith('/') ? path : '/' + path}`;

  const buildAttemptInit = (authHeaderOverride = null) => {
    const reqHeaders = {
      Accept: 'application/json',
      ...headers,
    };
    const sess = getWorkerSession();
    let methodUsed = 'session';

    if (authHeaderOverride) {
      reqHeaders.Authorization = authHeaderOverride.header;
      methodUsed = authHeaderOverride.method;
    } else if (sess?.mode === 'bearer' && sess?.token) {
      reqHeaders.Authorization = `Bearer ${sess.token}`;
      methodUsed = 'session';
    }

    let serializedBody = undefined;
    if (body !== null && body !== undefined) {
      if (typeof body === 'string') {
        serializedBody = body;
      } else {
        serializedBody = JSON.stringify(body);
        if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      }
    }

    return {
      init: {
        method,
        headers: reqHeaders,
        body: serializedBody,
        signal,
      },
      methodUsed,
    };
  };

  let res;
  let methodUsed = 'session';
  try {
    const first = buildAttemptInit();
    methodUsed = first.methodUsed;
    res = await rawFetchWithTimeout(url, first.init, timeoutMs);
  } catch (err) {
    recordWorkerCallStatus(err?.name === 'AbortError' ? 'timeout' : 'network error');
    throw err;
  }

  // On 401, try ONCE to create a session if (and only if) a valid Google token is already available, then retry once
  if (res.status === 401) {
    const sess = getWorkerSession();
    const googleToken = (!sess?.signedOut && hasToken() && wasSignedIn()) ? getSavedGoogleToken() : null;

    if (googleToken) {
      const created = await createSessionWithGoogleToken(googleToken, signal);
      if (created.ok) {
        const retry = buildAttemptInit();
        methodUsed = retry.methodUsed;
        res = await rawFetchWithTimeout(url, retry.init, timeoutMs);
      } else if (created.status === 404) {
        // Fallback if the deployed Worker does not have /session yet
        const retry = buildAttemptInit({ header: `Bearer ${googleToken}`, method: 'Google token' });
        methodUsed = retry.methodUsed;
        res = await rawFetchWithTimeout(url, retry.init, timeoutMs);
      }
    }

    if (res.status === 401) {
      setWorkerSession({ state: 'needs-signin', token: null });
      recordWorkerCallStatus('HTTP 401');
      try { res.authMethod = methodUsed; } catch {}
      return res;
    }
  }

  if (res.status === 404) {
    setWorkerSession({ state: 'not-setup', token: null });
    recordWorkerCallStatus('HTTP 404');
    try { res.authMethod = methodUsed; } catch {}
    return res;
  }

  if (res.ok) {
    const cur = getWorkerSession();
    if (methodUsed === 'session') {
      setWorkerSession({
        state: 'active',
        signedOut: false,
        created: cur?.created || Date.now(),
        expires: cur?.expires || (Date.now() + 90 * 86400 * 1000),
        lastUsed: Date.now(),
        device: cur?.device || getDeviceLabel(),
      });
    }
    recordWorkerCallStatus('ok');
  } else {
    recordWorkerCallStatus(`HTTP ${res.status}`);
  }

  try { res.authMethod = methodUsed; } catch {}
  return res;
}

// Refreshes current session metadata from GET /crate-api/auth/session (used by Settings view)
export async function refreshWorkerSessionStatus() {
  if (isLocalMode() || isOfflineMode()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  const cur = getWorkerSession();
  if (cur?.signedOut) return cur;
  if (!canUseWorker()) return cur;

  try {
    const res = await workerFetch('/session', { method: 'GET' });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data?.ok) {
        const latest = getWorkerSession();
        return setWorkerSession({
          state: 'active',
          signedOut: false,
          created: Number(data.created) || latest?.created || Date.now(),
          expires: Number(data.expires) || latest?.expires || 0,
          lastUsed: Number(data.lastUsed) || Date.now(),
          device: data.device || latest?.device || getDeviceLabel(),
        });
      }
    }
  } catch {}
  return getWorkerSession();
}

// "Sign out this device" action in Settings
export async function revokeWorkerSessionThisDevice() {
  try {
    const cur = getWorkerSession();
    const headers = { Accept: 'application/json' };
    if (cur?.mode === 'bearer' && cur?.token) {
      headers.Authorization = `Bearer ${cur.token}`;
    }
    const res = await rawFetchWithTimeout(
      `${AUTH_BASE}/session`,
      { method: 'DELETE', headers },
      TIMEOUT_MS
    );
    recordWorkerCallStatus(res.ok ? 'ok' : `HTTP ${res.status}`);
  } catch (err) {
    recordWorkerCallStatus(err?.name === 'AbortError' ? 'timeout' : 'network error');
  }

  const next = setWorkerSession({
    state: 'needs-signin',
    signedOut: true,
    created: 0,
    expires: 0,
    lastUsed: 0,
    mode: 'cookie',
    token: null,
  });
  emit('new-releases', {});
  return next;
}

// "Sign out all devices" action in Settings
export async function revokeAllWorkerSessions() {
  try {
    const res = await workerFetch('/session/revoke-all', { method: 'POST' });
    recordWorkerCallStatus(res.ok ? 'ok' : `HTTP ${res.status}`);
  } catch (err) {
    recordWorkerCallStatus(err?.name === 'AbortError' ? 'timeout' : 'network error');
  }

  const next = setWorkerSession({
    state: 'needs-signin',
    signedOut: true,
    created: 0,
    expires: 0,
    lastUsed: 0,
    mode: 'cookie',
    token: null,
  });
  emit('new-releases', {});
  return next;
}

// ── Worker State Sync (D1 HTTP state sync: /crate-api/auth/state) ──
const STATE_SYNC_ON_KEY = 'workerStateSyncOn';
const STATE_SYNC_STATUS_KEY = 'workerStateSyncStatus';

export const workerStateSyncOn = () => !isLocalMode() && ls.get(STATE_SYNC_ON_KEY, true) !== false;

export function setWorkerStateSyncOn(onVal) {
  const v = !!onVal;
  ls.set(STATE_SYNC_ON_KEY, v);
  emit('worker-state-sync', getWorkerStateSyncStatus());
  return v;
}

export function getWorkerStateSyncStatus() {
  const s = ls.get(STATE_SYNC_STATUS_KEY, null);
  if (!s || typeof s !== 'object') {
    return { state: 'idle', rev: 0, updatedAt: 0, lastPullAt: 0, lastPushAt: 0, error: '' };
  }
  return {
    state: s.state || 'idle',
    rev: Number(s.rev) || 0,
    updatedAt: Number(s.updatedAt) || 0,
    lastPullAt: Number(s.lastPullAt) || 0,
    lastPushAt: Number(s.lastPushAt) || 0,
    error: String(s.error || ''),
  };
}

function setWorkerStateSyncStatus(patch) {
  const cur = getWorkerStateSyncStatus();
  const next = { ...cur, ...patch };
  ls.set(STATE_SYNC_STATUS_KEY, next);
  emit('worker-state-sync', next);
  return next;
}

export async function pullWorkerState({ signal, ifRev } = {}) {
  if (isLocalMode() || isOfflineMode() || !workerStateSyncOn()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (!canUseWorker()) return null;

  try {
    const revParam = Number.isInteger(ifRev) && ifRev > 0 ? `?rev=${ifRev}` : '';
    const res = await workerFetch(`/state${revParam}`, { method: 'GET', signal, timeoutMs: TIMEOUT_MS });
    if (res.status === 404) {
      setWorkerStateSyncStatus({
        state: 'not-deployed',
        error: 'Worker /state route returned 404 (deploy the latest worker.js).',
      });
      return null;
    }
    if (res.status === 503) {
      const errBody = await res.json().catch(() => ({}));
      const isUnbound = errBody?.code === 'D1_NOT_BOUND' || errBody?.code === 'DO_NOT_BOUND';
      setWorkerStateSyncStatus({
        state: isUnbound ? 'd1-not-bound' : 'error',
        error: errBody?.error || 'CRATE_DB D1 binding not configured on Cloudflare.',
      });
      return null;
    }
    if (res.status === 401) {
      setWorkerStateSyncStatus({ state: 'needs-signin', error: 'Worker session needs sign-in.' });
      return null;
    }
    if (!res.ok) {
      setWorkerStateSyncStatus({ state: 'error', error: `HTTP ${res.status}` });
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) {
      setWorkerStateSyncStatus({ state: 'error', error: data?.error || 'Invalid /state response' });
      return null;
    }
    const now = Date.now();
    setWorkerStateSyncStatus({
      state: 'ok',
      rev: Number(data.rev) || 0,
      updatedAt: Number(data.updatedAt) || 0,
      lastPullAt: now,
      error: '',
    });
    return data;
  } catch (err) {
    setWorkerStateSyncStatus({
      state: 'error',
      error: err?.name === 'AbortError' ? 'timeout' : (err?.message || 'network error'),
    });
    return null;
  }
}

export async function pushWorkerState(statePayload, { signal, baseRev = null } = {}) {
  if (isLocalMode() || isOfflineMode() || !workerStateSyncOn()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (!canUseWorker()) return null;

  try {
    const body = { v: 1, clientTime: Date.now(), state: statePayload };
    if (Number.isInteger(baseRev) && baseRev >= 0) body.baseRev = baseRev;
    const res = await workerFetch('/state', {
      method: 'PUT',
      body,
      signal,
      timeoutMs: TIMEOUT_MS,
    });
    if (res.status === 404) {
      setWorkerStateSyncStatus({
        state: 'not-deployed',
        error: 'Worker /state route returned 404 (deploy the latest worker.js).',
      });
      return null;
    }
    if (res.status === 503) {
      const errBody = await res.json().catch(() => ({}));
      const isUnbound = errBody?.code === 'D1_NOT_BOUND' || errBody?.code === 'DO_NOT_BOUND';
      setWorkerStateSyncStatus({
        state: isUnbound ? 'd1-not-bound' : 'error',
        error: errBody?.error || 'CRATE_DB D1 binding not configured on Cloudflare.',
      });
      return null;
    }
    if (res.status === 401) {
      setWorkerStateSyncStatus({ state: 'needs-signin', error: 'Worker session needs sign-in.' });
      return null;
    }
    if (res.status === 409) {
      const conflictData = await res.json().catch(() => null);
      if (conflictData && conflictData.state) {
        setWorkerStateSyncStatus({
          state: 'ok',
          rev: Number(conflictData.rev) || 0,
          updatedAt: Number(conflictData.updatedAt) || 0,
          lastPullAt: Date.now(),
          error: '',
        });
        return {
          ok: false,
          conflict: true,
          rev: Number(conflictData.rev) || 0,
          updatedAt: Number(conflictData.updatedAt) || 0,
          state: conflictData.state,
        };
      }
      return null;
    }
    if (!res.ok) {
      setWorkerStateSyncStatus({ state: 'error', error: `HTTP ${res.status}` });
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) {
      setWorkerStateSyncStatus({ state: 'error', error: data?.error || 'Invalid /state response' });
      return null;
    }
    const now = Date.now();
    setWorkerStateSyncStatus({
      state: 'ok',
      rev: Number(data.rev) || 0,
      updatedAt: Number(data.updatedAt) || 0,
      lastPushAt: now,
      error: '',
    });
    return data;
  } catch (err) {
    setWorkerStateSyncStatus({
      state: 'error',
      error: err?.name === 'AbortError' ? 'timeout' : (err?.message || 'network error'),
    });
    return null;
  }
}

// ── Worker Listening History Sync (D1 play_events & play meta: /crate-api/auth/state/plays) ──
export async function pullWorkerPlays({ signal, since = 0 } = {}) {
  if (isLocalMode() || isOfflineMode() || !workerStateSyncOn()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (!canUseWorker()) return null;

  try {
    const qs = Number(since) > 0 ? `?since=${Math.floor(Number(since))}` : '';
    const res = await workerFetch(`/state/plays${qs}`, { method: 'GET', signal, timeoutMs: TIMEOUT_MS });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) return null;
    return data;
  } catch {
    return null;
  }
}

export async function pushWorkerPlays({ events = [], archivedIds = [] } = {}, { signal } = {}) {
  if (isLocalMode() || isOfflineMode() || !workerStateSyncOn()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (!canUseWorker()) return null;

  const count = Array.isArray(events) ? events.length : 0;
  const delCount = Array.isArray(archivedIds) ? archivedIds.length : 0;
  try {
    const body = {};
    if (count > 0) body.events = events;
    if (delCount > 0) body.archivedIds = archivedIds;
    const res = await workerFetch('/state/plays', {
      method: 'POST',
      body,
      signal,
      timeoutMs: TIMEOUT_MS,
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const detail = errBody?.error || `HTTP ${res.status}`;
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) {
      return null;
    }
    return data;
  } catch (err) {
    const reason = err?.name === 'AbortError' ? 'timeout' : (err?.message || 'network error');
    return null;
  }
}

export async function pushWorkerPlayMeta(meta, { signal } = {}) {
  if (isLocalMode() || isOfflineMode() || !workerStateSyncOn()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (!canUseWorker()) return null;
  if (!meta || typeof meta !== 'object') return null;

  try {
    const res = await workerFetch('/state/plays', {
      method: 'POST',
      body: { meta },
      signal,
      timeoutMs: TIMEOUT_MS,
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const detail = errBody?.error || `HTTP ${res.status}`;
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) {
      return null;
    }
    return data;
  } catch (err) {
    const reason = err?.name === 'AbortError' ? 'timeout' : (err?.message || 'network error');
    return null;
  }
}


// ── Built-in Default Library Global Play Tally (/crate-api/default-plays, Local mode only) ──
const DEFAULT_PLAYS_PATH = '/crate-api/default-plays';
const globalDefaultPlays = {
  counts: {},      // trackId -> global play count
  loaded: false,
  pending: [],     // [{ trackId, eventId, t }]
};
let flushingDefaultPlays = false;

export const globalPlayCount = (id) => Number(globalDefaultPlays.counts[id]) || 0;
export const albumGlobalPlayCount = (a) => {
  if (!a || !Array.isArray(a.tracks)) return 0;
  let sum = 0;
  for (const t of a.tracks) sum += globalPlayCount(t.id);
  return sum;
};
export const artistGlobalPlayCount = (ar) => {
  if (!ar || !Array.isArray(ar.albums)) return 0;
  let sum = 0;
  for (const a of ar.albums) if (a?.isDefault) sum += albumGlobalPlayCount(a);
  return sum;
};

async function saveGlobalDefaultCache() {
  if (!isLocalMode()) return;
  await Promise.all([
    idb.put('kv', globalDefaultPlays.counts, 'defaultPlaysCache').catch(() => {}),
    idb.put('kv', globalDefaultPlays.pending, 'defaultPlaysPending').catch(() => {}),
  ]);
}

export async function initDefaultPlays() {
  if (!isLocalMode()) return;
  const [cachedCounts, cachedPending] = await Promise.all([
    idb.get('kv', 'defaultPlaysCache').catch(() => null),
    idb.get('kv', 'defaultPlaysPending').catch(() => null),
  ]);
  if (cachedCounts && typeof cachedCounts === 'object') {
    globalDefaultPlays.counts = { ...cachedCounts };
  }
  if (Array.isArray(cachedPending)) {
    globalDefaultPlays.pending = cachedPending.filter((x) => x && isDefaultId(x.trackId) && x.eventId);
  }
  globalDefaultPlays.loaded = true;
  emit('default-plays', globalDefaultPlays.counts);
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await flushPendingDefaultPlays();
    await fetchDefaultPlays();
  }
}

export async function fetchDefaultPlays() {
  if (!isLocalMode()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  try {
    const res = await rawFetchWithTimeout(DEFAULT_PLAYS_PATH, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, TIMEOUT_MS);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || !data.ok || !data.counts || typeof data.counts !== 'object') return null;
    for (const [tid, cnt] of Object.entries(data.counts)) {
      if (!isDefaultId(tid)) continue;
      const n = Number(cnt) || 0;
      if (n >= (Number(globalDefaultPlays.counts[tid]) || 0)) {
        globalDefaultPlays.counts[tid] = n;
      }
    }
    await idb.put('kv', globalDefaultPlays.counts, 'defaultPlaysCache').catch(() => {});
    emit('default-plays', globalDefaultPlays.counts);
    return globalDefaultPlays.counts;
  } catch {
    return null;
  }
}

export async function flushPendingDefaultPlays() {
  if (!isLocalMode() || flushingDefaultPlays || !globalDefaultPlays.pending.length) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  flushingDefaultPlays = true;
  let changed = false;
  try {
    while (globalDefaultPlays.pending.length > 0) {
      const item = globalDefaultPlays.pending[0];
      const res = await rawFetchWithTimeout(DEFAULT_PLAYS_PATH, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(item),
      }, TIMEOUT_MS);
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.ok && typeof data.count === 'number') {
          globalDefaultPlays.counts[item.trackId] = Math.max(
            Number(globalDefaultPlays.counts[item.trackId]) || 0,
            Number(data.count) || 0
          );
          changed = true;
        }
        globalDefaultPlays.pending.shift();
      } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // Malformed item; drop so it doesn't block the queue
        globalDefaultPlays.pending.shift();
      } else {
        break;
      }
    }
    await saveGlobalDefaultCache();
    if (changed) emit('default-plays', globalDefaultPlays.counts);
    return changed;
  } catch {
    return false;
  } finally {
    flushingDefaultPlays = false;
  }
}

export async function recordDefaultGlobalPlay(trackId, eventId) {
  if (!isLocalMode() || !isDefaultId(trackId) || !eventId) return;
  globalDefaultPlays.counts[trackId] = (Number(globalDefaultPlays.counts[trackId]) || 0) + 1;
  globalDefaultPlays.pending.push({ trackId, eventId, t: Date.now() });
  if (globalDefaultPlays.pending.length > 200) {
    globalDefaultPlays.pending = globalDefaultPlays.pending.slice(-200);
  }
  emit('default-plays', globalDefaultPlays.counts);
  await saveGlobalDefaultCache();
  flushPendingDefaultPlays().catch(() => {});
}

if (typeof addEventListener === 'function') {
  addEventListener('online', () => {
    if (isLocalMode()) {
      flushPendingDefaultPlays().then(() => fetchDefaultPlays()).catch(() => {});
    }
  });
}
