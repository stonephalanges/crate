// Crate MusicBrainz & Google-Auth Proxy + Long-Lived Sessions + Background New Releases — Cloudflare Worker
// Routes:
//   - *anwarmorse.com/crate-api/mb/*
//   - *anwarmorse.com/crate-api/auth/*
//   - *anwarmorse.com/crate-api/default-plays
// Cron Trigger:
//   - */5 * * * * (every 5 minutes)
//
// Safety rule:
// - Any request whose path does NOT start with /crate-api/ is immediately
//   passed straight through to the origin server (GoDaddy) via fetch(request),
//   so this Worker can never take down or block the rest of anwarmorse.com.
//
// Features:
// 1. /crate-api/mb/* (Public MusicBrainz proxy):
//    - Strictly allowlists GET requests to MusicBrainz /ws/2/artist, /ws/2/release-group, and /ws/2/release
//    - Attaches Crate User-Agent header and caches responses (7d artist, 24h release-group)
// 2. /crate-api/auth/* (Session & Google-authenticated endpoints):
//    - POST /crate-api/auth/session — verifies Google Bearer token once, issues 90-day sliding session
//      (stored as SHA-256 hash in CRATE_KV under session:<hash>, sets HttpOnly cookie crate_session)
//    - GET /crate-api/auth/session — returns { ok, expires, created, lastUsed, device } for current session
//    - DELETE /crate-api/auth/session — deletes current session from KV and clears cookie
//    - POST /crate-api/auth/session/revoke-all — bumps per-user epoch in KV to invalidate all sessions
//    - PUT /crate-api/auth/watch — stores artist watch list (max 500, 64 KB) + fingerprint in CRATE_KV
//    - GET /crate-api/auth/releases — returns stored single most-recent release per artist + fingerprint + summary
//    - GET/PUT /crate-api/auth/state — syncs Crate's active state via Cloudflare D1 (CRATE_DB) with optimistic concurrency (409)
//    - GET/POST/PUT /crate-api/auth/state/plays (and /crate-api/state/plays) — syncs active listening history (play_events table & play meta) via D1 while quarterly archives stay in Drive
// 3. scheduled() Cron Trigger (every 5 minutes):
//    - Checks a small batch of up to 8 artists per run (new artists first, then highest plays first,
//      then rotating through the rest via a saved cursor; re-checks each artist every ~7 days)
//    - Resolves each artist's MusicBrainz MBID once (exact norm() match, score >= 95; ambiguous = skip)
//    - Finds the single most recent studio album with a full YYYY-MM-DD date from the last
//      6 months through 7 days ahead (NEW_WINDOW_MONTHS = 6, UPCOMING_DAYS = 7)
//    - Paces MusicBrainz requests at 1 per second; stops immediately on 503 and honors Retry-After
//    - Re-reads fresh state before saving and merges only what the run produced
//    - Performs at most 1 combined KV write per run, and 0 writes if nothing changed
//    - Never logs artist names, emails, tokens, secrets, or request bodies.

const VERSION = '108';
const MAX_STATE_BODY_BYTES = 1024 * 1024;     // 1 MB max body for /state
const SESSION_DAYS = 90;                      // 90 days (sliding window)
const ABSOLUTE_DAYS = 365;                    // 365 days (hard cap from creation)
const RENEW_AFTER_HOURS = 24;                 // renew at most once per 24 hours

const SESSION_MAX_AGE_SEC = SESSION_DAYS * 24 * 60 * 60;
const SESSION_MS = SESSION_MAX_AGE_SEC * 1000;
const ABSOLUTE_MS = ABSOLUTE_DAYS * 24 * 60 * 60 * 1000;
const RENEW_AFTER_MS = RENEW_AFTER_HOURS * 60 * 60 * 1000;
const SESSION_COOKIE_NAME = 'crate_session';
const MAX_SESSION_BODY_BYTES = 1024;
const MAX_DEVICE_LABEL_LEN = 40;

const MB_BASE = 'https://musicbrainz.org/ws/2';
const GOOGLE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,permissionId)';
const USER_AGENT = `Crate/${VERSION} ( https://anwarmorse.com/crate )`;

const MAX_QUERY_LEN = 240;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;
const ARTIST_TTL = 7 * 24 * 60 * 60;          // 7 days in seconds (edge cache)
const RELEASE_GROUP_TTL = 24 * 60 * 60;       // 24 hours in seconds (edge cache)
const TOKEN_CACHE_TTL = 5 * 60;               // 5 minutes in seconds
const MAX_WATCH_BODY_BYTES = 65536;           // 64 KB max body for /watch
const MAX_WATCH_ARTISTS = 500;                // max 500 artists in watch list
const MAX_ARTIST_NAME_LEN = 200;

// Background New Releases constants
const NEW_WINDOW_MONTHS = 6;                  // 6-month lookback window
const UPCOMING_DAYS = 7;                      // up to 7 days in the future
const RULES_VERSION = 2;                      // bumped when release qualification rules change
const FULL_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const CRON_BATCH_SIZE = 8;                    // max 8 artists checked per 5-minute cron run
const RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // re-check each artist every ~7 days
const MB_PACE_MS = 1050;                      // 1 request per second to MusicBrainz
const MB_FETCH_TIMEOUT_MS = 12000;
const USERS_INDEX_KEY = 'releases:users';     // stores array of userIds for scheduled() lookup

const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_SECRET_RE = /^[A-Za-z0-9_-]{32,64}$/;
const ALLOWED_RG_TYPES = new Set(['album', 'single', 'ep', 'broadcast', 'other']);
const SKIP_ARTISTS = new Set(['various artists', 'unknown artist']);
const EXCLUDED_SECONDARY = new Set([
  'compilation', 'live', 'remix', 'soundtrack', 'dj-mix', 'mixtape/street',
  'interview', 'spokenword', 'audiobook', 'audio drama', 'demo', 'field recording',
]);

// In-memory token cache fallback for the Worker isolate
const tokenMemoryCache = new Map();

// Normalised key matching crate/js/util.js norm(): case/accents folded, leading "The" dropped.
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^the\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function isAllowedHost(hostname) {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  return h === 'anwarmorse.com' || h === 'www.anwarmorse.com' || h.endsWith('.anwarmorse.com');
}

function isOriginAllowed(request) {
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      const u = new URL(origin);
      if (!isAllowedHost(u.hostname)) return false;
    } catch {
      return false;
    }
  }

  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      const u = new URL(referer);
      if (!isAllowedHost(u.hostname)) return false;
    } catch {
      return false;
    }
  }

  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    return false;
  }

  return true;
}

// Strict Sec-Fetch-Site check for all state-changing routes (POST, PUT, DELETE)
function isSameOriginMutation(request) {
  if (!isOriginAllowed(request)) return false;
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    return false;
  }
  return true;
}

function corsHeaders(request) {
  const origin = request.headers.get('Origin');
  const headers = {};
  if (origin) {
    try {
      const u = new URL(origin);
      if (isAllowedHost(u.hostname)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Accept, Authorization, Content-Type, X-Crate-Fingerprint';
        headers['Vary'] = 'Origin';
      }
    } catch {}
  }
  return headers;
}

function jsonResponse(status, data, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function jsonError(status, message, extraHeaders = {}) {
  return jsonResponse(status, { error: message }, extraHeaders);
}

function clampInt(val, min, max, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number.parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function generateSessionSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function buildSessionCookie(secret, maxAgeSec = SESSION_MAX_AGE_SEC) {
  return `${SESSION_COOKIE_NAME}=${secret}; HttpOnly; Secure; SameSite=Strict; Path=/crate-api/; Max-Age=${maxAgeSec}`;
}

function buildClearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/crate-api/; Max-Age=0`;
}

function getCookieSecret(request) {
  const cookieHeader = request.headers.get('Cookie') || '';
  if (!cookieHeader) return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === SESSION_COOKIE_NAME) {
      return part.slice(idx + 1).trim();
    }
  }
  return '';
}

function getBearerToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+([A-Za-z0-9._~+/-]+)/i);
  return match ? match[1].trim() : '';
}

function isLikelySessionSecret(token) {
  if (!token || typeof token !== 'string') return false;
  if (token.startsWith('ya29.') || token.includes('.')) return false;
  return SESSION_SECRET_RE.test(token);
}

async function getUserEpoch(env, userId) {
  if (!userId) return 0;
  try {
    const raw = await env.CRATE_KV.get(`epoch:${userId}`);
    if (!raw) return 0;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function resolveDefaultUserId(env) {
  try {
    const raw = await env.CRATE_KV.get(USERS_INDEX_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0]) {
        return parsed[0];
      }
    }
  } catch {}
  return '';
}

// ── Session Verification & Sliding Renewal ──
async function verifySessionSecret(secret, fromCookie, env) {
  if (!env?.CRATE_KV) {
    return { ok: false, status: 503, error: 'CRATE_KV binding is not configured in Cloudflare.' };
  }
  if (!isLikelySessionSecret(secret)) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: malformed session secret.',
      clearCookie: fromCookie,
    };
  }

  const hash = await sha256Hex(secret);
  const kvKey = `session:${hash}`;
  const raw = await env.CRATE_KV.get(kvKey);
  if (!raw) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: session expired or not found.',
      clearCookie: fromCookie,
    };
  }

  let session;
  try {
    session = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: corrupted session record.',
      clearCookie: fromCookie,
    };
  }

  const now = Date.now();
  const created = Number(session?.created) || 0;
  const expires = Number(session?.expires) || 0;
  const lastUsed = Number(session?.lastUsed) || created;
  const absoluteMax = created + ABSOLUTE_MS;

  if (!created || !expires || now >= expires || now >= absoluteMax) {
    try { await env.CRATE_KV.delete(kvKey); } catch {}
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: session has expired.',
      clearCookie: fromCookie,
    };
  }

  const userId = String(session.userId || '').trim() || (await resolveDefaultUserId(env));
  if (!userId) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: session has no associated user.',
      clearCookie: fromCookie,
    };
  }

  const allowedEmail = String(env?.ALLOWED_EMAIL || '').trim().toLowerCase();
  const sessionEmail = String(session.email || '').trim().toLowerCase();
  if (allowedEmail && sessionEmail && sessionEmail !== allowedEmail) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: session account is not authorized.',
      clearCookie: fromCookie,
    };
  }

  const currentEpoch = await getUserEpoch(env, userId);
  const sessionEpoch = Number(session.epoch) || 0;
  if (sessionEpoch !== currentEpoch) {
    try { await env.CRATE_KV.delete(kvKey); } catch {}
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: session has been revoked.',
      clearCookie: fromCookie,
    };
  }

  // Sliding renewal: at most once per RENEW_AFTER_HOURS (24h), never past ABSOLUTE_DAYS (365d) from created
  let refreshedCookie = null;
  if (now - lastUsed >= RENEW_AFTER_MS) {
    const renewedExpires = Math.min(now + SESSION_MS, absoluteMax);
    const maxAgeSec = Math.max(60, Math.floor((renewedExpires - now) / 1000));
    session.lastUsed = now;
    session.expires = renewedExpires;
    try {
      await env.CRATE_KV.put(kvKey, JSON.stringify(session), {
        expirationTtl: maxAgeSec,
      });
      if (fromCookie) {
        refreshedCookie = buildSessionCookie(secret, maxAgeSec);
      }
    } catch {}
  }

  return {
    ok: true,
    method: 'session',
    id: userId,
    email: sessionEmail || allowedEmail || '',
    name: String(session.name || ''),
    session,
    sessionHash: hash,
    refreshedCookie,
  };
}

// ── Google Token Verification (Drive about?fields=user) ──
async function verifyGoogleToken(token, env) {
  if (!token || typeof token !== 'string') {
    return { ok: false, status: 401, error: 'Missing or invalid Authorization header.' };
  }

  const tokenHash = await sha256Hex(token);
  const now = Date.now();

  // Check in-memory isolate cache
  const inMem = tokenMemoryCache.get(tokenHash);
  if (inMem && inMem.exp > now) {
    return inMem.val;
  }

  // Check edge Cache API
  const cacheKey = new Request(`https://token-cache.local/${tokenHash}`, { method: 'GET' });
  const cache = caches.default;
  try {
    const cachedRes = await cache.match(cacheKey);
    if (cachedRes) {
      const cachedData = await cachedRes.json();
      tokenMemoryCache.set(tokenHash, { val: cachedData, exp: now + TOKEN_CACHE_TTL * 1000 });
      return cachedData;
    }
  } catch {}

  let gRes;
  try {
    gRes = await fetch(GOOGLE_ABOUT_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
  } catch {
    return { ok: false, status: 502, error: 'Could not contact Google to verify token.' };
  }

  if (gRes.status === 401) {
    return { ok: false, status: 401, error: 'Google access token is invalid or expired.' };
  }
  if (!gRes.ok) {
    return { ok: false, status: gRes.status, error: `Google verification returned HTTP ${gRes.status}.` };
  }

  let body;
  try {
    body = await gRes.json();
  } catch {
    return { ok: false, status: 502, error: 'Invalid response from Google identity service.' };
  }

  const user = body?.user;
  const email = String(user?.emailAddress || '').trim().toLowerCase();
  const id = String(user?.permissionId || '').trim();
  const name = String(user?.displayName || '').trim();

  if (!email || !id) {
    return { ok: false, status: 401, error: 'Google did not return user account details.' };
  }

  const allowedEmail = String(env?.ALLOWED_EMAIL || '').trim().toLowerCase();
  if (allowedEmail && email !== allowedEmail) {
    return { ok: false, status: 403, error: 'Forbidden: Google account is not authorized.' };
  }

  const result = { ok: true, id, email, name };

  // Cache successful verification for 5 minutes
  tokenMemoryCache.set(tokenHash, { val: result, exp: now + TOKEN_CACHE_TTL * 1000 });
  const toCacheRes = new Response(JSON.stringify(result), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${TOKEN_CACHE_TTL}`,
    },
  });
  try {
    cache.put(cacheKey, toCacheRes).catch(() => {});
  } catch {}

  return result;
}

// Checks session first (cookie or Bearer session secret), and falls back to Google token
// ONLY if no session is present. A session that is present but invalid returns 401 and does not fall back.
async function authenticateRequest(request, env, { requireSessionOnly = false } = {}) {
  const cookieSecret = getCookieSecret(request);
  const bearerToken = getBearerToken(request);

  if (cookieSecret) {
    return verifySessionSecret(cookieSecret, true, env);
  }

  if (requireSessionOnly) {
    if (bearerToken) {
      return verifySessionSecret(bearerToken, false, env);
    }
    return { ok: false, status: 401, error: 'Unauthorized: no active Worker session.' };
  }

  if (bearerToken && isLikelySessionSecret(bearerToken)) {
    return verifySessionSecret(bearerToken, false, env);
  }

  if (!bearerToken) {
    return { ok: false, status: 401, error: 'Unauthorized: missing session or Bearer token.' };
  }

  const googleAuth = await verifyGoogleToken(bearerToken, env);
  if (!googleAuth.ok) {
    return googleAuth;
  }
  return {
    ...googleAuth,
    method: 'google',
    refreshedCookie: null,
  };
}

// ── New Releases State & Summary Helpers ──
function emptyReleasesState() {
  return {
    v: 1,
    rulesVersion: RULES_VERSION,
    ownerIndexed: false,
    updatedAt: 0,
    lastRunAt: 0,
    retryNotBefore: 0,
    cursor: 0,
    fingerprint: '',
    watch: [],      // [{ key, name, plays }]
    artists: {},    // { [key]: { name, plays, mbid, mbidResolved, checkedAt, release } }
  };
}

async function loadUserReleasesState(env, userId) {
  const raw = await env.CRATE_KV.get(`releases:${userId}`);
  if (!raw) return emptyReleasesState();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyReleasesState();
    return {
      v: 1,
      rulesVersion: Number(parsed.rulesVersion) || 1,
      ownerIndexed: !!parsed.ownerIndexed,
      updatedAt: Number(parsed.updatedAt) || 0,
      lastRunAt: Number(parsed.lastRunAt) || 0,
      retryNotBefore: Number(parsed.retryNotBefore) || 0,
      cursor: Number(parsed.cursor) || 0,
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : (typeof parsed.fp === 'string' ? parsed.fp : ''),
      watch: Array.isArray(parsed.watch) ? parsed.watch : [],
      artists: parsed.artists && typeof parsed.artists === 'object' ? parsed.artists : {},
    };
  } catch {
    return emptyReleasesState();
  }
}

// When stored RULES_VERSION differs from RULES_VERSION, mark every artist as due for re-checking
// without clearing the watch list or stored results.
function ensureRulesVersionCurrent(state) {
  if (state.rulesVersion === RULES_VERSION) return false;
  state.rulesVersion = RULES_VERSION;
  state.cursor = 0;
  for (const entry of Object.values(state.artists || {})) {
    if (entry && typeof entry === 'object' && Number(entry.checkedAt) > 1) {
      entry.checkedAt = 1;
    }
  }
  return true;
}

async function ensureUserIndexed(env, userId) {
  try {
    const raw = await env.CRATE_KV.get(USERS_INDEX_KEY);
    let list = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list = parsed.filter((x) => typeof x === 'string' && x);
      } catch {}
    }
    if (!list.includes(userId)) {
      list.push(userId);
      await env.CRATE_KV.put(USERS_INDEX_KEY, JSON.stringify(list));
    }
  } catch {}
}

function buildReleasesResponsePayload(state) {
  const watch = Array.isArray(state.watch) ? state.watch : [];
  const artistsMap = state.artists || {};
  let checked = 0;
  const artists = [];

  for (const w of watch) {
    const entry = artistsMap[w.key];
    const checkedAt = Number(entry?.checkedAt) || 0;
    if (checkedAt > 0) checked++;
    const rel = entry?.release && entry.release.id && entry.release.title && entry.release.date
      ? {
          id: entry.release.id,
          title: entry.release.title,
          date: entry.release.date,
          artistMbid: entry.release.artistMbid || entry.mbid || null,
          artist: w.name,
        }
      : null;
    artists.push({
      key: w.key,
      artist: w.name,
      artistMbid: entry?.mbid || null,
      checkedAt,
      release: rel,
    });
  }

  return {
    ok: true,
    summary: {
      checked,
      total: watch.length,
      lastRunAt: Number(state.lastRunAt) || 0,
    },
    fingerprint: state.fingerprint || '',
    artists,
  };
}

function validateAndNormalizeWatchList(parsed) {
  const rawList = Array.isArray(parsed)
    ? parsed
    : (parsed && Array.isArray(parsed.artists) ? parsed.artists : null);

  if (!rawList) {
    return { ok: false, error: 'Malformed body: expected a JSON array of { name, plays }.' };
  }
  if (rawList.length > MAX_WATCH_ARTISTS) {
    return { ok: false, error: `Watch list exceeds maximum length of ${MAX_WATCH_ARTISTS} artists.` };
  }

  const byKey = new Map();
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Malformed artist entry at index ${i}.` };
    }
    if (typeof item.name !== 'string') {
      return { ok: false, error: `Missing or non-string artist name at index ${i}.` };
    }
    const name = item.name.trim();
    if (!name || name.length > MAX_ARTIST_NAME_LEN) {
      return { ok: false, error: `Invalid artist name length at index ${i}.` };
    }
    const plays = Number(item.plays);
    if (typeof item.plays !== 'number' || !Number.isFinite(plays) || plays < 0) {
      return { ok: false, error: `Invalid plays count at index ${i}: must be a non-negative number.` };
    }
    const key = norm(name);
    if (!key || SKIP_ARTISTS.has(key)) continue;

    const existing = byKey.get(key);
    const cleanPlays = Math.round(plays);
    if (!existing) {
      byKey.set(key, { key, name, plays: cleanPlays });
    } else if (cleanPlays > existing.plays) {
      existing.plays = cleanPlays;
      existing.name = name;
    }
  }

  return { ok: true, watch: [...byKey.values()] };
}

// ── Handler for /crate-api/auth/* ──
async function handleAuth(path, request, env) {
  const baseHeaders = corsHeaders(request);

  // Enforce Sec-Fetch-Site same-origin check on every state-changing route
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
    if (!isSameOriginMutation(request)) {
      return jsonError(403, 'Forbidden: state-changing request failed same-origin check.', baseHeaders);
    }
  }

  // ── Session Routes (/crate-api/auth/session & /crate-api/auth/session/revoke-all) ──
  if (path === '/crate-api/auth/session') {
    if (!env?.CRATE_KV) {
      return jsonError(503, 'CRATE_KV binding is not configured in Cloudflare.', baseHeaders);
    }

    if (request.method === 'POST') {
      const bearerToken = getBearerToken(request);
      if (!bearerToken) {
        return jsonError(401, 'Unauthorized: missing Google Bearer token.', baseHeaders);
      }

      const googleAuth = await verifyGoogleToken(bearerToken, env);
      if (!googleAuth.ok) {
        return jsonError(googleAuth.status, googleAuth.error, baseHeaders);
      }

      const contentLength = Number.parseInt(request.headers.get('Content-Length') || '0', 10);
      if (contentLength > MAX_SESSION_BODY_BYTES) {
        return jsonError(413, 'Payload too large.', baseHeaders);
      }

      let rawText = '';
      try {
        rawText = await request.text();
      } catch {
        return jsonError(400, 'Could not read request body.', baseHeaders);
      }
      if (new TextEncoder().encode(rawText).byteLength > MAX_SESSION_BODY_BYTES) {
        return jsonError(413, 'Payload too large.', baseHeaders);
      }

      let device = '';
      if (rawText.trim()) {
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return jsonError(400, 'Malformed JSON in request body.', baseHeaders);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonError(400, 'Malformed body: expected a JSON object.', baseHeaders);
        }
        if (parsed.device !== undefined) {
          if (typeof parsed.device !== 'string') {
            return jsonError(400, 'Invalid device label: must be a string.', baseHeaders);
          }
          device = parsed.device.trim().slice(0, MAX_DEVICE_LABEL_LEN);
        }
      }

      const { id: userId, email, name } = googleAuth;
      const epoch = await getUserEpoch(env, userId);
      const secret = generateSessionSecret();
      const hash = await sha256Hex(secret);
      const now = Date.now();
      const created = now;
      const lastUsed = now;
      const expires = now + SESSION_MS;

      // Store ONLY the SHA-256 hash in CRATE_KV under session:<hash>, never the secret itself
      const sessionRecord = {
        created,
        lastUsed,
        expires,
        device,
        epoch,
        userId,
        email,
        name,
      };

      await env.CRATE_KV.put(`session:${hash}`, JSON.stringify(sessionRecord), {
        expirationTtl: SESSION_MAX_AGE_SEC,
      });
      await ensureUserIndexed(env, userId);

      return jsonResponse(
        200,
        { ok: true, expires, created },
        {
          ...baseHeaders,
          'Set-Cookie': buildSessionCookie(secret, SESSION_MAX_AGE_SEC),
          'X-Crate-Session': secret,
        }
      );
    }

    if (request.method === 'GET') {
      const authResult = await authenticateRequest(request, env, { requireSessionOnly: true });
      if (!authResult.ok) {
        const errHeaders = { ...baseHeaders };
        if (authResult.clearCookie) errHeaders['Set-Cookie'] = buildClearSessionCookie();
        return jsonError(authResult.status, authResult.error, errHeaders);
      }

      const respHeaders = { ...baseHeaders };
      if (authResult.refreshedCookie) {
        respHeaders['Set-Cookie'] = authResult.refreshedCookie;
      }

      const s = authResult.session;
      return jsonResponse(
        200,
        {
          ok: true,
          expires: s.expires,
          created: s.created,
          lastUsed: s.lastUsed,
          device: s.device || '',
        },
        respHeaders
      );
    }

    if (request.method === 'DELETE') {
      const cookieSecret = getCookieSecret(request);
      const bearerToken = getBearerToken(request);
      const secret = cookieSecret || (isLikelySessionSecret(bearerToken) ? bearerToken : '');

      if (secret && isLikelySessionSecret(secret)) {
        const hash = await sha256Hex(secret);
        try {
          await env.CRATE_KV.delete(`session:${hash}`);
        } catch {}
      }

      return jsonResponse(
        200,
        { ok: true },
        {
          ...baseHeaders,
          'Set-Cookie': buildClearSessionCookie(),
        }
      );
    }

    return jsonError(405, 'Method not allowed on /session.', baseHeaders);
  }

  if (path === '/crate-api/auth/session/revoke-all') {
    if (!env?.CRATE_KV) {
      return jsonError(503, 'CRATE_KV binding is not configured in Cloudflare.', baseHeaders);
    }
    if (request.method !== 'POST') {
      return jsonError(405, 'Method not allowed: only POST is supported on /session/revoke-all.', baseHeaders);
    }

    const authResult = await authenticateRequest(request, env);
    if (!authResult.ok) {
      const errHeaders = { ...baseHeaders };
      if (authResult.clearCookie) errHeaders['Set-Cookie'] = buildClearSessionCookie();
      return jsonError(authResult.status, authResult.error, errHeaders);
    }

    const currentEpoch = await getUserEpoch(env, authResult.id);
    const nextEpoch = currentEpoch + 1;
    await env.CRATE_KV.put(`epoch:${authResult.id}`, String(nextEpoch));

    if (authResult.sessionHash) {
      try {
        await env.CRATE_KV.delete(`session:${authResult.sessionHash}`);
      } catch {}
    }

    return jsonResponse(
      200,
      { ok: true },
      {
        ...baseHeaders,
        'Set-Cookie': buildClearSessionCookie(),
      }
    );
  }

  // ── Authenticate all existing /crate-api/auth/* routes (session first, Google fallback if no session) ──
  const authResult = await authenticateRequest(request, env);
  if (!authResult.ok) {
    const errHeaders = { ...baseHeaders };
    if (authResult.clearCookie) errHeaders['Set-Cookie'] = buildClearSessionCookie();
    return jsonError(authResult.status, authResult.error, errHeaders);
  }

  const respHeaders = { ...baseHeaders };
  if (authResult.refreshedCookie) {
    respHeaders['Set-Cookie'] = authResult.refreshedCookie;
  }

  const { id: userId, email, name, method: authMethod } = authResult;

  if (path === '/crate-api/auth/watch') {
    if (!env?.CRATE_KV) {
      return jsonError(503, 'CRATE_KV binding is not configured in Cloudflare.', respHeaders);
    }
    if (request.method !== 'PUT') {
      return jsonError(405, 'Method not allowed: only PUT is supported on /watch.', respHeaders);
    }

    const contentLength = Number.parseInt(request.headers.get('Content-Length') || '0', 10);
    if (contentLength > MAX_WATCH_BODY_BYTES) {
      return jsonError(413, 'Payload too large: max 64 KB.', respHeaders);
    }

    let rawText = '';
    try {
      rawText = await request.text();
    } catch {
      return jsonError(400, 'Could not read request body.', respHeaders);
    }
    if (new TextEncoder().encode(rawText).byteLength > MAX_WATCH_BODY_BYTES) {
      return jsonError(413, 'Payload too large: max 64 KB.', respHeaders);
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonError(400, 'Malformed JSON in request body.', respHeaders);
    }

    let clientFp = '';
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.fp === 'string') clientFp = parsed.fp;
      else if (typeof parsed.fingerprint === 'string') clientFp = parsed.fingerprint;
    }
    if (!clientFp) {
      clientFp = request.headers.get('X-Crate-Fingerprint') || '';
    }

    const validated = validateAndNormalizeWatchList(parsed);
    if (!validated.ok) {
      return jsonError(400, validated.error, respHeaders);
    }

    const newWatch = validated.watch;
    // Careful read-then-write: re-read the fresh state from KV right before writing
    // so a cron run that finished just before is not clobbered
    const state = await loadUserReleasesState(env, userId);
    ensureRulesVersionCurrent(state);
    const nextArtists = {};

    // Preserve state for artists still on the watch list; prune removed artists; initialize new ones
    for (const item of newWatch) {
      const prev = state.artists[item.key];
      if (prev && typeof prev === 'object') {
        nextArtists[item.key] = {
          name: item.name,
          plays: item.plays,
          mbid: prev.mbid || null,
          mbidResolved: !!prev.mbidResolved,
          checkedAt: Number(prev.checkedAt) || 0,
          release: prev.release ? { ...prev.release, artist: item.name } : null,
        };
      } else {
        nextArtists[item.key] = {
          name: item.name,
          plays: item.plays,
          mbid: null,
          mbidResolved: false,
          checkedAt: 0,
          release: null,
        };
      }
    }

    state.watch = newWatch;
    state.artists = nextArtists;
    state.fingerprint = clientFp;
    state.updatedAt = Date.now();
    if (state.cursor >= newWatch.length) state.cursor = 0;

    if (!state.ownerIndexed) {
      await ensureUserIndexed(env, userId);
      state.ownerIndexed = true;
    }

    await env.CRATE_KV.put(`releases:${userId}`, JSON.stringify(state));
    return jsonResponse(200, buildReleasesResponsePayload(state), respHeaders);
  }

  if (path === '/crate-api/auth/releases') {
    if (!env?.CRATE_KV) {
      return jsonError(503, 'CRATE_KV binding is not configured in Cloudflare.', respHeaders);
    }
    if (request.method !== 'GET') {
      return jsonError(405, 'Method not allowed: only GET is supported on /releases.', respHeaders);
    }

    const state = await loadUserReleasesState(env, userId);
    return jsonResponse(200, buildReleasesResponsePayload(state), respHeaders);
  }

  if (path === '/crate-api/auth/state/plays' || path === '/crate-api/state/plays') {
    if (!env?.CRATE_DB) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'D1_NOT_BOUND',
          error: 'CRATE_DB D1 database binding is not configured in Cloudflare yet. See worker/README.md.',
        },
        respHeaders
      );
    }

    if (request.method === 'GET') {
      const sinceRaw = new URL(request.url).searchParams.get('since');
      const since = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : 0;
      const loaded = await loadD1Plays(env, userId, Number.isFinite(since) && since > 0 ? since : 0);
      return jsonResponse(
        200,
        {
          ok: true,
          events: loaded.events,
          meta: loaded.meta,
          maxUpdatedAt: loaded.maxUpdatedAt,
          empty: loaded.empty,
          serverTime: Date.now(),
          authMethod,
        },
        respHeaders
      );
    }

    if (request.method === 'POST' || request.method === 'PUT') {
      const contentLength = Number.parseInt(request.headers.get('Content-Length') || '0', 10);
      if (contentLength > MAX_STATE_BODY_BYTES) {
        return jsonError(413, 'Plays payload too large (max 1 MB).', respHeaders);
      }
      let rawText = '';
      try {
        rawText = await request.text();
      } catch {
        return jsonError(400, 'Could not read plays request body.', respHeaders);
      }
      if (new TextEncoder().encode(rawText).byteLength > MAX_STATE_BODY_BYTES) {
        return jsonError(413, 'Plays payload too large (max 1 MB).', respHeaders);
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return jsonError(400, 'Malformed JSON in plays request body.', respHeaders);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonError(400, 'Malformed plays body: expected a JSON object.', respHeaders);
      }
      const saved = await saveD1Plays(env, userId, parsed);
      return jsonResponse(
        200,
        {
          ok: true,
          upserted: saved.upserted,
          deleted: saved.deleted,
          metaUpdated: saved.metaUpdated,
          maxUpdatedAt: saved.maxUpdatedAt,
          serverTime: Date.now(),
          authMethod,
        },
        respHeaders
      );
    }

    return jsonError(405, 'Method not allowed: only GET, POST, and PUT are supported on /state/plays.', respHeaders);
  }

  if (path === '/crate-api/auth/state') {
    if (!env?.CRATE_DB) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'D1_NOT_BOUND',
          error: 'CRATE_DB D1 database binding is not configured in Cloudflare yet. See worker/README.md.',
        },
        respHeaders
      );
    }

    if (request.method === 'GET') {
      const reqRevRaw = new URL(request.url).searchParams.get('rev');
      const reqRev = reqRevRaw !== null ? Number.parseInt(reqRevRaw, 10) : NaN;
      const loaded = await loadD1State(env, userId);
      if (Number.isInteger(reqRev) && reqRev > 0 && loaded.rev === reqRev) {
        return jsonResponse(
          200,
          { ok: true, unchanged: true, rev: loaded.rev, updatedAt: loaded.updatedAt, authMethod },
          { ...respHeaders, ETag: `"v${loaded.rev}"` }
        );
      }
      return jsonResponse(
        200,
        {
          ok: true,
          rev: loaded.rev,
          updatedAt: loaded.updatedAt,
          empty: loaded.empty,
          state: loaded.state,
          authMethod,
        },
        { ...respHeaders, ETag: `"v${loaded.rev}"` }
      );
    }

    if (request.method === 'PUT') {
      const contentLength = Number.parseInt(request.headers.get('Content-Length') || '0', 10);
      if (contentLength > MAX_STATE_BODY_BYTES) {
        return jsonError(413, 'State payload too large (max 1 MB).', respHeaders);
      }
      let rawText = '';
      try {
        rawText = await request.text();
      } catch {
        return jsonError(400, 'Could not read state request body.', respHeaders);
      }
      if (new TextEncoder().encode(rawText).byteLength > MAX_STATE_BODY_BYTES) {
        return jsonError(413, 'State payload too large (max 1 MB).', respHeaders);
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return jsonError(400, 'Malformed JSON in state request body.', respHeaders);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonError(400, 'Malformed state body: expected a JSON object.', respHeaders);
      }

      const baseRev = Number.isInteger(parsed.baseRev) ? parsed.baseRev : null;
      const result = await saveD1State(env, userId, parsed, baseRev);
      if (result.conflict) {
        return jsonResponse(
          409,
          {
            ok: false,
            code: 'VERSION_CONFLICT',
            rev: result.rev,
            updatedAt: result.updatedAt,
            state: result.state,
            authMethod,
          },
          respHeaders
        );
      }
      return jsonResponse(
        200,
        {
          ok: true,
          rev: result.rev,
          updatedAt: result.updatedAt,
          state: result.state,
          authMethod,
        },
        { ...respHeaders, ETag: `"v${result.rev}"` }
      );
    }

    return jsonError(405, 'Method not allowed: only GET and PUT are supported on /state.', respHeaders);
  }

  return jsonError(404, 'Not found.', respHeaders);
}

// ── Background Cron Trigger: MusicBrainz Artist & Release Check ──
function formatDateISO(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getDateWindowISO(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const todayISO = formatDateISO(now);
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - NEW_WINDOW_MONTHS, now.getUTCDate()));
  const maxDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + UPCOMING_DAYS));
  return {
    cutoffISO: formatDateISO(cutoff),
    todayISO,
    maxDateISO: formatDateISO(maxDate),
  };
}

// Requires a full YYYY-MM-DD calendar date within [cutoffISO, maxDateISO] (6 months back to 7 days ahead).
function isQualifyingReleaseDate(dateStr, cutoffISO, maxDateISO) {
  const s = String(dateStr || '').trim();
  if (!FULL_DATE_RE.test(s)) return false;
  return s >= cutoffISO && s <= maxDateISO;
}

function escapeLucenePhrase(str) {
  return String(str || '').replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1');
}

function parseRetryAfterSeconds(headerVal) {
  const n = Number.parseInt(String(headerVal || '').trim(), 10);
  if (Number.isFinite(n) && n > 0) return Math.min(Math.max(n, 5), 3600);
  return 60;
}

function selectBatchForCron(state, now) {
  const watch = state.watch;
  const total = watch.length;
  if (!total) return { batch: [], nextCursor: 0 };

  const artistsMap = state.artists || {};
  const batch = [];
  const chosenKeys = new Set();

  // Priority 1: Never-checked artists (checkedAt === 0), in watch-list priority order (highest plays first)
  for (let i = 0; i < total && batch.length < CRON_BATCH_SIZE; i++) {
    const item = watch[i];
    const entry = artistsMap[item.key];
    const checkedAt = Number(entry?.checkedAt) || 0;
    if (checkedAt === 0) {
      batch.push(item);
      chosenKeys.add(item.key);
    }
  }

  // Priority 2: Due for 7-day re-check, starting from saved cursor and wrapping around
  let cursor = Number(state.cursor) || 0;
  if (cursor < 0 || cursor >= total) cursor = 0;
  let nextCursor = cursor;

  if (batch.length < CRON_BATCH_SIZE) {
    for (let step = 0; step < total && batch.length < CRON_BATCH_SIZE; step++) {
      const idx = (cursor + step) % total;
      const item = watch[idx];
      nextCursor = (idx + 1) % total;
      if (chosenKeys.has(item.key)) continue;
      const entry = artistsMap[item.key];
      const checkedAt = Number(entry?.checkedAt) || 0;
      if (now - checkedAt >= RECHECK_INTERVAL_MS) {
        batch.push(item);
        chosenKeys.add(item.key);
      }
    }
  }

  return { batch, nextCursor };
}

async function runScheduledForUser(env, userId) {
  const state = await loadUserReleasesState(env, userId);
  if (!state.watch.length) return;

  const rulesMigrated = ensureRulesVersionCurrent(state);

  const now = Date.now();
  if (state.retryNotBefore && now < state.retryNotBefore) {
    // Honor Retry-After from a previous 503 with zero KV writes
    return;
  }

  const { batch, nextCursor } = selectBatchForCron(state, now);
  if (!batch.length && !rulesMigrated) {
    // Nothing needs checking right now — perform zero KV writes
    return;
  }

  let lastMbCallAt = 0;
  let dirty = rulesMigrated;
  let producedLastRunAt = state.lastRunAt || 0;
  let producedRetryNotBefore = state.retryNotBefore || 0;
  let producedCursor = nextCursor !== state.cursor ? nextCursor : state.cursor;
  if (nextCursor !== state.cursor) {
    dirty = true;
  }
  if (state.retryNotBefore) {
    producedRetryNotBefore = 0;
    dirty = true;
  }

  // Track the exact artist updates produced during this run
  const producedUpdates = {};

  const mbFetch = async (endpointAndParams) => {
    const elapsed = Date.now() - lastMbCallAt;
    if (lastMbCallAt > 0 && elapsed < MB_PACE_MS) {
      await sleep(MB_PACE_MS - elapsed);
    }
    lastMbCallAt = Date.now();

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), MB_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${MB_BASE}${endpointAndParams}`, {
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'application/json',
        },
        signal: ctl.signal,
      });
      lastMbCallAt = Date.now();
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  const { cutoffISO, maxDateISO } = getDateWindowISO(now);

  for (const item of batch) {
    const entry = {
      name: item.name,
      plays: item.plays,
      mbid: state.artists[item.key]?.mbid || null,
      mbidResolved: !!state.artists[item.key]?.mbidResolved,
      checkedAt: Number(state.artists[item.key]?.checkedAt) || 0,
      release: state.artists[item.key]?.release || null,
    };

    // 1. Resolve artist MBID once and store it
    if (!entry.mbidResolved) {
      const q = `artist:"${escapeLucenePhrase(item.name)}"`;
      let res;
      try {
        res = await mbFetch(`/artist?query=${encodeURIComponent(q)}&limit=10&fmt=json`);
      } catch {
        break;
      }

      if (res.status === 503 || res.status === 429) {
        const retrySecs = parseRetryAfterSeconds(res.headers.get('Retry-After'));
        producedRetryNotBefore = Date.now() + retrySecs * 1000;
        dirty = true;
        break;
      }

      if (!res.ok) {
        continue;
      }

      let data;
      try {
        data = await res.json();
      } catch {
        continue;
      }

      const artists = Array.isArray(data?.artists) ? data.artists : [];
      const matches = artists.filter((a) => {
        if (!a?.id || !MBID_RE.test(a.id) || !a?.name) return false;
        const score = Number(a.score ?? 0);
        return score >= 95 && norm(a.name) === item.key;
      });

      entry.mbidResolved = true;
      entry.mbid = matches.length === 1 ? matches[0].id.toLowerCase() : null;
      dirty = true;
    }

    // If artist is ambiguous or not found on MusicBrainz, mark checkedAt so we don't re-query every 5m
    if (!entry.mbid || !MBID_RE.test(entry.mbid)) {
      entry.checkedAt = Date.now();
      entry.release = null;
      producedLastRunAt = entry.checkedAt;
      producedUpdates[item.key] = entry;
      dirty = true;
      continue;
    }

    // 2. Fetch release-groups for this artist MBID
    const mbid = entry.mbid;
    const searchQuery = `arid:${mbid} AND primarytype:album AND firstreleasedate:[${cutoffISO} TO ${maxDateISO}]`;
    let rgRes;
    try {
      rgRes = await mbFetch(`/release-group?query=${encodeURIComponent(searchQuery)}&limit=100&fmt=json`);
    } catch {
      break;
    }

    if (rgRes.status === 503 || rgRes.status === 429) {
      const retrySecs = parseRetryAfterSeconds(rgRes.headers.get('Retry-After'));
      producedRetryNotBefore = Date.now() + retrySecs * 1000;
      dirty = true;
      break;
    }

    let releaseGroups = null;
    if (rgRes.ok) {
      try {
        const rgData = await rgRes.json();
        if (Array.isArray(rgData?.['release-groups'])) {
          releaseGroups = rgData['release-groups'];
        }
      } catch {}
    }

    // Fallback to browse if Lucene search failed with non-503 status
    if (!releaseGroups) {
      let browseRes;
      try {
        browseRes = await mbFetch(`/release-group?artist=${encodeURIComponent(mbid)}&type=album&limit=100&fmt=json`);
      } catch {
        break;
      }

      if (browseRes.status === 503 || browseRes.status === 429) {
        const retrySecs = parseRetryAfterSeconds(browseRes.headers.get('Retry-After'));
        producedRetryNotBefore = Date.now() + retrySecs * 1000;
        dirty = true;
        break;
      }

      if (!browseRes.ok) {
        continue;
      }

      try {
        const browseData = await browseRes.json();
        if (Array.isArray(browseData?.['release-groups'])) {
          releaseGroups = browseData['release-groups'];
        }
      } catch {
        continue;
      }
    }

    // Filter to qualifying studio albums BEFORE choosing the most recent album:
    // primary-type: album, no secondary types, full YYYY-MM-DD date within [cutoffISO, maxDateISO]
    const qualifying = [];
    for (const rg of releaseGroups || []) {
      if (!rg?.id || !rg?.title) continue;
      const primary = String(rg['primary-type'] || '').trim().toLowerCase();
      if (primary !== 'album') continue;

      const secondary = Array.isArray(rg['secondary-types']) ? rg['secondary-types'] : [];
      if (secondary.length > 0 || secondary.some((s) => EXCLUDED_SECONDARY.has(String(s || '').toLowerCase()))) {
        continue;
      }

      const relDate = String(rg['first-release-date'] || '').trim();
      if (!isQualifyingReleaseDate(relDate, cutoffISO, maxDateISO)) continue;

      const credits = Array.isArray(rg['artist-credit']) ? rg['artist-credit'] : [];
      if (credits.length) {
        const creditNames = credits.map((c) => norm(c?.artist?.name || c?.name || '')).filter(Boolean);
        if (creditNames.includes('various artists')) continue;
        const matchesArtist = credits.some(
          (c) => c?.artist?.id?.toLowerCase() === mbid || norm(c?.artist?.name || c?.name || '') === item.key
        );
        if (!matchesArtist) continue;
      }

      qualifying.push({
        id: String(rg.id).toLowerCase(),
        title: String(rg.title).trim(),
        date: relDate,
        artistMbid: mbid,
        artist: item.name,
      });
    }

    // Pick ONLY the single most recent album per artist
    qualifying.sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));
    entry.release = qualifying[0] || null;
    entry.checkedAt = Date.now();
    producedLastRunAt = entry.checkedAt;
    producedUpdates[item.key] = entry;
    dirty = true;
  }

  // Before the cron job saves, re-read the fresh state from CRATE_KV and merge only what
  // the job produced into that fresh copy (mbid/checkedAt/release for checked artists,
  // plus lastRunAt, cursor, retryNotBefore). Do not overwrite the fresh watch list or old artist records.
  if (dirty) {
    const fresh = await loadUserReleasesState(env, userId);
    ensureRulesVersionCurrent(fresh);
    const freshWatchKeys = new Set((fresh.watch || []).map((w) => w.key));
    const mergedArtists = {};

    // 1. Keep artists that are on the fresh watch list
    for (const [key, artistEntry] of Object.entries(fresh.artists || {})) {
      if (freshWatchKeys.has(key)) {
        mergedArtists[key] = artistEntry;
      }
    }

    // 2. Merge only what the job produced for the artists it checked, dropping any artist no longer in fresh watch
    for (const [key, update] of Object.entries(producedUpdates)) {
      if (freshWatchKeys.has(key)) {
        const existing = mergedArtists[key] || {};
        mergedArtists[key] = {
          name: update.name || existing.name || '',
          plays: update.plays !== undefined ? update.plays : (existing.plays || 0),
          mbid: update.mbid !== undefined ? update.mbid : (existing.mbid || null),
          mbidResolved: update.mbidResolved !== undefined ? update.mbidResolved : !!existing.mbidResolved,
          checkedAt: update.checkedAt || existing.checkedAt || 0,
          release: update.release !== undefined ? update.release : (existing.release || null),
        };
      }
    }

    fresh.artists = mergedArtists;
    // Keep the fresh watch list and fingerprint untouched
    if (producedLastRunAt > 0) {
      fresh.lastRunAt = Math.max(Number(fresh.lastRunAt) || 0, producedLastRunAt);
    }
    if (fresh.watch.length > 0) {
      fresh.cursor = producedCursor % fresh.watch.length;
    } else {
      fresh.cursor = 0;
    }
    fresh.retryNotBefore = producedRetryNotBefore;
    fresh.updatedAt = Date.now();

    await env.CRATE_KV.put(`releases:${userId}`, JSON.stringify(fresh));
  }
}

async function handleScheduled(env) {
  if (!env?.CRATE_KV) return;
  let userIds = [];
  try {
    const raw = await env.CRATE_KV.get(USERS_INDEX_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        userIds = parsed.filter((x) => typeof x === 'string' && x);
      }
    }
  } catch {
    return;
  }

  for (const userId of userIds.slice(0, 1)) {
    await runScheduledForUser(env, userId);
  }
}

const ALLOWED_RELEASE_INC = new Set(['recordings', 'artist-credits', 'media', 'discids', 'labels']);

// ── Handler for /crate-api/mb/* ──
async function handleMusicBrainz(path, url, request, env, ctx) {
  if (request.method !== 'GET') {
    return jsonError(403, 'Forbidden: only GET requests are allowed.', corsHeaders(request));
  }

  let endpoint = '';
  if (path === '/crate-api/mb/artist' || path === '/crate-api/mb/ws/2/artist') {
    endpoint = 'artist';
  } else if (path === '/crate-api/mb/release-group' || path === '/crate-api/mb/ws/2/release-group') {
    endpoint = 'release-group';
  } else if (path === '/crate-api/mb/release' || path === '/crate-api/mb/ws/2/release') {
    endpoint = 'release';
  } else {
    return jsonError(404, 'Not found.', corsHeaders(request));
  }

  const allowedParams = endpoint === 'artist'
    ? new Set(['query', 'limit', 'offset', 'dismax', 'fmt'])
    : endpoint === 'release-group'
      ? new Set(['query', 'artist', 'type', 'limit', 'offset', 'dismax', 'fmt'])
      : new Set(['release-group', 'inc', 'status', 'limit', 'offset', 'fmt']);
  for (const key of url.searchParams.keys()) {
    if (!allowedParams.has(key)) {
      return jsonError(403, `Forbidden: parameter "${key}" is not allowed.`, corsHeaders(request));
    }
  }

  const upstreamParams = new URLSearchParams();
  const limit = clampInt(url.searchParams.get('limit'), 1, MAX_LIMIT, DEFAULT_LIMIT);
  const offset = clampInt(url.searchParams.get('offset'), 0, 1000, 0);

  if (endpoint === 'artist') {
    const q = (url.searchParams.get('query') || '').trim();
    if (!q || q.length > MAX_QUERY_LEN) {
      return jsonError(403, 'Forbidden: missing or oversized query parameter.', corsHeaders(request));
    }
    upstreamParams.set('query', q);
    if (url.searchParams.get('dismax') === 'true') upstreamParams.set('dismax', 'true');
  } else if (endpoint === 'release-group') {
    const q = (url.searchParams.get('query') || '').trim();
    const artistMbid = (url.searchParams.get('artist') || '').trim();
    if (q && artistMbid) {
      return jsonError(403, 'Forbidden: specify either query or artist, not both.', corsHeaders(request));
    }
    if (q) {
      if (q.length > MAX_QUERY_LEN) {
        return jsonError(403, 'Forbidden: query parameter is too long.', corsHeaders(request));
      }
      upstreamParams.set('query', q);
      if (url.searchParams.get('dismax') === 'true') upstreamParams.set('dismax', 'true');
    } else if (artistMbid) {
      if (!MBID_RE.test(artistMbid)) {
        return jsonError(403, 'Forbidden: invalid artist MBID.', corsHeaders(request));
      }
      upstreamParams.set('artist', artistMbid.toLowerCase());
      const rgType = (url.searchParams.get('type') || 'album').trim().toLowerCase();
      if (!ALLOWED_RG_TYPES.has(rgType)) {
        return jsonError(403, 'Forbidden: invalid release-group type.', corsHeaders(request));
      }
      upstreamParams.set('type', rgType);
    } else {
      return jsonError(403, 'Forbidden: missing query or artist parameter.', corsHeaders(request));
    }
  } else if (endpoint === 'release') {
    const rgid = (url.searchParams.get('release-group') || '').trim().toLowerCase();
    if (!MBID_RE.test(rgid)) {
      return jsonError(403, 'Forbidden: missing or invalid release-group MBID.', corsHeaders(request));
    }
    upstreamParams.set('release-group', rgid);
    const incRaw = (url.searchParams.get('inc') || 'recordings+artist-credits').trim().toLowerCase();
    const incParts = incRaw.split(/[+\s,]+/).filter(Boolean);
    if (!incParts.length || incParts.some((p) => !ALLOWED_RELEASE_INC.has(p))) {
      return jsonError(403, 'Forbidden: invalid inc parameter.', corsHeaders(request));
    }
    upstreamParams.set('inc', incParts.join(' '));
    const statusParam = (url.searchParams.get('status') || '').trim().toLowerCase();
    if (statusParam) {
      if (statusParam !== 'official') {
        return jsonError(403, 'Forbidden: invalid status parameter.', corsHeaders(request));
      }
      upstreamParams.set('status', 'official');
    }
  }

  upstreamParams.set('limit', String(limit));
  if (offset > 0) upstreamParams.set('offset', String(offset));
  upstreamParams.set('fmt', 'json');

  const upstreamUrl = `${MB_BASE}/${endpoint}?${upstreamParams.toString()}`;
  const cacheKey = new Request(upstreamUrl, { method: 'GET' });
  const cache = caches.default;

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('X-Crate-Cache', 'HIT');
      for (const [k, v] of Object.entries(corsHeaders(request))) {
        headers.set(k, v);
      }
      return new Response(cached.body, { status: cached.status, headers });
    }
  } catch {}

  let mbRes;
  try {
    mbRes = await fetch(upstreamUrl, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json',
      },
    });
  } catch {
    console.error('MusicBrainz upstream fetch error');
    return jsonError(502, 'Could not reach MusicBrainz.', corsHeaders(request));
  }

  if (mbRes.status === 503 || mbRes.status === 429) {
    const rawRetry = Number.parseInt(mbRes.headers.get('Retry-After') || '', 10);
    const retrySecs = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.min(rawRetry, 60) : 5;
    return jsonError(
      503,
      'MusicBrainz is busy right now. Please wait a moment and try again.',
      { 'Retry-After': String(retrySecs), ...corsHeaders(request) }
    );
  }

  if (!mbRes.ok) {
    return jsonError(mbRes.status, `MusicBrainz returned HTTP ${mbRes.status}.`, corsHeaders(request));
  }

  const bodyText = await mbRes.text();
  const ttl = endpoint === 'artist' ? ARTIST_TTL : RELEASE_GROUP_TTL;
  const responseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': `public, max-age=${ttl}, s-maxage=${ttl}`,
    'X-Content-Type-Options': 'nosniff',
    'X-Crate-Cache': 'MISS',
    ...corsHeaders(request),
  };

  const response = new Response(bodyText, { status: 200, headers: responseHeaders });
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
  }
  return response;
}

export default {
  async fetch(request, env, ctx) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return fetch(request);
    }

    const path = url.pathname.replace(/\/+$/, '');

    // SAFETY PASS-THROUGH: Never intercept anything outside /crate-api/!
    // Even if a Cloudflare route is broader than intended, normal site pages
    // (/crate/, /, /games/, assets, etc.) pass straight through to GoDaddy.
    if (path !== '/crate-api' && !path.startsWith('/crate-api/')) {
      return fetch(request);
    }

    if (request.method === 'OPTIONS') {
      if (!isOriginAllowed(request)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request),
      });
    }

    if (!isOriginAllowed(request)) {
      return jsonError(403, 'Forbidden: invalid origin or referer.', corsHeaders(request));
    }

    if (path === '/crate-api/default-plays') {
      return handleDefaultPlays(path, request, env);
    }

    if (path.startsWith('/crate-api/auth') || path.startsWith('/crate-api/state')) {
      return handleAuth(path, request, env);
    }

    if (path.startsWith('/crate-api/mb')) {
      return handleMusicBrainz(path, url, request, env, ctx);
    }

    return jsonError(404, 'Not found.', corsHeaders(request));
  },

  async scheduled(event, env, ctx) {
    const work = handleScheduled(env);
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(work);
    } else {
      await work;
    }
  },
};

// ── Cloudflare D1 (CRATE_DB) State & Listening History Sync Helpers ──
// Stores Crate's active synced state in D1 (`crate_state`) and active listening history in
// `play_events` (batched incremental play events) + `crate_play_meta` (per-song stats,
// dated plays, history, firsts, thawed, rescued, playsSeed, lastExportedAt, lastArchivedAt).
// Quarterly archive files (`crate-archive-YYYY-QN.json`), `legacyDailyCounts`, and full state
// backups (`crate-state.json`) stay in Google Drive.
const STATE_PART_KEYS = [
  'playlists',
  'favorites',
  'pins',
  'pickEvery',
  'digGoal',
  'settings',
  'shuffle',
  'nowPlaying',
  'requests',
  'acks',
  'decks',
  'imports',
  'artistLinks',
  'dismissedReleases',
  'trashedAlbums',
];

const DO_ACK_KEEP_MS = 3 * 24 * 60 * 60 * 1000;

function defaultDoDeck(d) {
  return {
    name: d === 'b' ? 'Deck B' : 'Deck A',
    nameT: 0,
    nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
    requests: [],
    acks: {},
    shuffle: { ids: [], label: '', t: 0 },
  };
}

function emptyDoSyncedState() {
  return {
    playlists: [],
    favorites: {},
    pins: {},
    pickEvery: { v: 'week', t: 0 },
    digGoal: { v: 3, t: 0 },
    settings: {},
    shuffle: { ids: [], label: '', t: 0 },
    nowPlaying: { device: '', label: '', queue: [], pos: -1, source: '', endless: false, pool: '', active: false, playing: false, t: 0 },
    requests: [],
    acks: {},
    decks: {
      a: defaultDoDeck('a'),
      b: defaultDoDeck('b'),
    },
    imports: {},
    artistLinks: { merges: {}, extra: {}, dismissed: {} },
    dismissedReleases: {},
    trashedAlbums: {},
  };
}

function ensureDoDecks(t) {
  if (!t.decks || typeof t.decks !== 'object') {
    t.decks = { a: defaultDoDeck('a'), b: defaultDoDeck('b') };
  }
  for (const d of ['a', 'b']) {
    const def = defaultDoDeck(d);
    const cur = t.decks[d];
    if (!cur || typeof cur !== 'object') {
      t.decks[d] = def;
      continue;
    }
    cur.name = (typeof cur.name === 'string' && cur.name.trim()) ? cur.name.trim().slice(0, 28) : def.name;
    cur.nameT = Number(cur.nameT) || 0;
    if (!cur.nowPlaying || typeof cur.nowPlaying !== 'object') cur.nowPlaying = def.nowPlaying;
    else {
      const poolRaw = cur.nowPlaying.pool;
      cur.nowPlaying = {
        device: String(cur.nowPlaying.device || ''),
        label: String(cur.nowPlaying.label || ''),
        queue: Array.isArray(cur.nowPlaying.queue) ? cur.nowPlaying.queue : [],
        pos: typeof cur.nowPlaying.pos === 'number' ? cur.nowPlaying.pos : -1,
        source: String(cur.nowPlaying.source || ''),
        endless: !!cur.nowPlaying.endless,
        pool: (poolRaw === 'all' || poolRaw === 'cool') ? poolRaw : '',
        active: !!cur.nowPlaying.active,
        playing: !!cur.nowPlaying.playing,
        t: Number(cur.nowPlaying.t) || 0,
      };
    }
    if (!Array.isArray(cur.requests)) cur.requests = [];
    if (!cur.acks || typeof cur.acks !== 'object') cur.acks = {};
    if (!cur.shuffle || typeof cur.shuffle !== 'object') cur.shuffle = def.shuffle;
    else {
      cur.shuffle = {
        ids: Array.isArray(cur.shuffle.ids) ? cur.shuffle.ids : [],
        label: String(cur.shuffle.label || ''),
        t: Number(cur.shuffle.t) || 0,
      };
    }
  }
  if ((t.nowPlaying?.t || 0) > (t.decks.a.nowPlaying?.t || 0)) {
    const npPool = t.nowPlaying.pool;
    t.decks.a.nowPlaying = {
      ...t.nowPlaying,
      queue: Array.isArray(t.nowPlaying.queue) ? t.nowPlaying.queue.slice() : [],
      endless: !!t.nowPlaying.endless,
      pool: (npPool === 'all' || npPool === 'cool') ? npPool : '',
    };
  }
  if ((t.shuffle?.t || 0) > (t.decks.a.shuffle?.t || 0)) {
    t.decks.a.shuffle = { ids: Array.isArray(t.shuffle.ids) ? t.shuffle.ids.slice() : [], label: t.shuffle.label || '', t: t.shuffle.t || 0 };
  }
  t.nowPlaying = t.decks.a.nowPlaying;
  t.shuffle = t.decks.a.shuffle;
  t.requests = t.decks.a.requests;
  t.acks = t.decks.a.acks;
}

function mergeDoStamped(mine, theirs) {
  if (!theirs || typeof theirs !== 'object') return;
  for (const [id, ts] of Object.entries(theirs)) {
    const n = Number(ts);
    if (!Number.isFinite(n)) continue;
    if (Math.abs(n) > Math.abs(Number(mine[id]) || 0)) mine[id] = n;
  }
}

function mergeDoSyncedState(target, incoming) {
  if (!incoming || typeof incoming !== 'object') return target;
  const src = incoming.state && typeof incoming.state === 'object' ? incoming.state : incoming;

  // 1. Playlists (by id, newest updated wins)
  const pl = new Map((target.playlists || []).filter((p) => p?.id).map((p) => [p.id, p]));
  if (Array.isArray(src.playlists)) {
    for (const p of src.playlists) {
      if (!p || typeof p !== 'object' || !p.id) continue;
      const mine = pl.get(p.id);
      if (!mine || (Number(p.updated) || 0) > (Number(mine.updated) || 0)) {
        pl.set(p.id, {
          id: String(p.id),
          name: String(p.name || 'Untitled playlist'),
          tracks: Array.isArray(p.tracks) ? p.tracks : [],
          created: Number(p.created) || 0,
          updated: Number(p.updated) || 0,
          ...(p.deleted ? { deleted: true } : {}),
        });
      }
    }
  }
  target.playlists = [...pl.values()];

  // 2. Favorites & Pins (stamped LWW, negative = removed)
  target.favorites ||= {};
  mergeDoStamped(target.favorites, src.favorites);
  target.pins ||= {};
  mergeDoStamped(target.pins, src.pins);

  // 3. Timestamped scalar settings
  if (src.pickEvery && typeof src.pickEvery === 'object' && (Number(src.pickEvery.t) || 0) > (Number(target.pickEvery?.t) || 0)) {
    target.pickEvery = { v: src.pickEvery.v === 'day' ? 'day' : 'week', t: Number(src.pickEvery.t) || 0 };
  }
  if (src.digGoal && typeof src.digGoal === 'object' && (Number(src.digGoal.t) || 0) > (Number(target.digGoal?.t) || 0)) {
    target.digGoal = { v: Number(src.digGoal.v) || 0, t: Number(src.digGoal.t) || 0 };
  }

  // 4. Decks, NowPlaying, Shuffle, Requests & Acks
  ensureDoDecks(target);
  if (src.shuffle && typeof src.shuffle === 'object' && (Number(src.shuffle.t) || 0) > (Number(target.shuffle?.t) || 0)) {
    target.shuffle = {
      ids: Array.isArray(src.shuffle.ids) ? src.shuffle.ids : [],
      label: String(src.shuffle.label || ''),
      t: Number(src.shuffle.t) || 0,
    };
  }
  if (src.nowPlaying && typeof src.nowPlaying === 'object' && (Number(src.nowPlaying.t) || 0) > (Number(target.nowPlaying?.t) || 0)) {
    target.nowPlaying = { ...src.nowPlaying };
  }
  if (Array.isArray(src.requests) && src.requests.length) {
    const byId = new Map((target.requests || []).filter((r) => r?.id).map((r) => [r.id, r]));
    for (const r of src.requests) if (r?.id && !byId.has(r.id)) byId.set(r.id, r);
    target.requests = [...byId.values()].sort((a, b) => (a.t || 0) - (b.t || 0)).slice(-20);
  }
  target.acks ||= {};
  if (src.acks && typeof src.acks === 'object') {
    for (const [id, a] of Object.entries(src.acks)) if (a && !target.acks[id]) target.acks[id] = a;
  }
  const ackCut = Date.now() - DO_ACK_KEEP_MS;
  for (const [id, a] of Object.entries(target.acks)) if ((a?.t || 0) < ackCut) delete target.acks[id];

  if ((target.nowPlaying?.t || 0) > (target.decks.a.nowPlaying?.t || 0)) target.decks.a.nowPlaying = { ...target.nowPlaying };
  if ((target.shuffle?.t || 0) > (target.decks.a.shuffle?.t || 0)) target.decks.a.shuffle = { ...target.shuffle };
  if (target.requests?.length) {
    const byIdA = new Map((target.decks.a.requests || []).filter((r) => r?.id).map((r) => [r.id, r]));
    for (const r of target.requests) if (r?.id && !byIdA.has(r.id)) byIdA.set(r.id, r);
    target.decks.a.requests = [...byIdA.values()].sort((a, b) => (a.t || 0) - (b.t || 0)).slice(-20);
  }
  if (target.acks) {
    target.decks.a.acks ||= {};
    for (const [id, a] of Object.entries(target.acks)) if (!target.decks.a.acks[id]) target.decks.a.acks[id] = a;
  }

  if (src.decks && typeof src.decks === 'object') {
    for (const d of ['a', 'b']) {
      const rd = src.decks[d];
      if (!rd || typeof rd !== 'object') continue;
      const td = target.decks[d];
      if ((Number(rd.nameT) || 0) > (Number(td.nameT) || 0) && typeof rd.name === 'string') {
        td.name = rd.name.trim().slice(0, 28) || (d === 'b' ? 'Deck B' : 'Deck A');
        td.nameT = Number(rd.nameT) || 0;
      }
      if (rd.nowPlaying && typeof rd.nowPlaying === 'object' && (Number(rd.nowPlaying.t) || 0) > (Number(td.nowPlaying?.t) || 0)) {
        td.nowPlaying = { ...rd.nowPlaying };
      }
      if (rd.shuffle && typeof rd.shuffle === 'object' && (Number(rd.shuffle.t) || 0) > (Number(td.shuffle?.t) || 0)) {
        td.shuffle = { ...rd.shuffle };
      }
      if (Array.isArray(rd.requests) && rd.requests.length) {
        const byId = new Map((td.requests || []).filter((r) => r?.id).map((r) => [r.id, r]));
        for (const r of rd.requests) if (r?.id && !byId.has(r.id)) byId.set(r.id, r);
        td.requests = [...byId.values()].sort((a, b) => (a.t || 0) - (b.t || 0)).slice(-20);
      }
      if (rd.acks && typeof rd.acks === 'object') {
        td.acks ||= {};
        for (const [id, a] of Object.entries(rd.acks)) if (a && !td.acks[id]) td.acks[id] = a;
      }
      if (td.acks) {
        for (const [id, a] of Object.entries(td.acks)) if ((a?.t || 0) < ackCut) delete td.acks[id];
      }
    }
  }
  target.nowPlaying = target.decks.a.nowPlaying;
  target.shuffle = target.decks.a.shuffle;
  target.requests = target.decks.a.requests;
  target.acks = target.decks.a.acks;

  // 5. M3U import records
  target.imports ||= {};
  if (src.imports && typeof src.imports === 'object') {
    for (const [id, r] of Object.entries(src.imports)) {
      if (r && typeof r === 'object' && (!target.imports[id] || (Number(r.t) || 0) > (Number(target.imports[id].t) || 0))) {
        target.imports[id] = { ...r };
      }
    }
  }

  // 6. Artist links (merges, extra, dismissed)
  target.artistLinks ||= { merges: {}, extra: {}, dismissed: {} };
  target.artistLinks.merges ||= {};
  target.artistLinks.extra ||= {};
  target.artistLinks.dismissed ||= {};
  if (src.artistLinks && typeof src.artistLinks === 'object') {
    for (const [aliasKey, r] of Object.entries(src.artistLinks.merges || {})) {
      if (!r || typeof r !== 'object') continue;
      const m = target.artistLinks.merges[aliasKey];
      if (!m || (Number(r.t) || 0) > (Number(m.t) || 0)) target.artistLinks.merges[aliasKey] = { ...r };
    }
    for (const [akey, artistsObj] of Object.entries(src.artistLinks.extra || {})) {
      if (!artistsObj || typeof artistsObj !== 'object') continue;
      const mAlb = (target.artistLinks.extra[akey] ||= {});
      for (const [artKey, r] of Object.entries(artistsObj)) {
        if (!r || typeof r !== 'object') continue;
        const m = mAlb[artKey];
        if (!m || (Number(r.t) || 0) > (Number(m.t) || 0)) mAlb[artKey] = { ...r };
      }
    }
    for (const [id, r] of Object.entries(src.artistLinks.dismissed || {})) {
      if (!r || typeof r !== 'object') continue;
      const m = target.artistLinks.dismissed[id];
      if (!m || (Number(r.t) || 0) > (Number(m.t) || 0)) target.artistLinks.dismissed[id] = { ...r };
    }
  }

  // 7. Dismissed releases
  target.dismissedReleases ||= {};
  if (src.dismissedReleases && typeof src.dismissedReleases === 'object' && !Array.isArray(src.dismissedReleases)) {
    for (const [k, r] of Object.entries(src.dismissedReleases)) {
      if (!r || typeof r !== 'object') continue;
      const m = target.dismissedReleases[k];
      if (!m || (Number(r.t) || 0) > (Number(m.t) || 0)) target.dismissedReleases[k] = { ...r };
    }
  }

  // 8. Trashed albums
  target.trashedAlbums ||= {};
  if (src.trashedAlbums && typeof src.trashedAlbums === 'object' && !Array.isArray(src.trashedAlbums)) {
    for (const [k, r] of Object.entries(src.trashedAlbums)) {
      if (!r || typeof r !== 'object') continue;
      const m = target.trashedAlbums[k];
      if (!m || (Number(r.t) || 0) > (Number(m.t) || 0)) {
        target.trashedAlbums[k] = {
          ...r,
          ...(Array.isArray(r.trackIds) ? { trackIds: r.trackIds.slice() } : {}),
        };
      }
    }
  }

  // 9. Settings (accent color LWW by t)
  const mineAccent = target.settings?.accent;
  target.settings = { ...(src.settings || {}), ...(target.settings || {}) };
  const theirAccent = src.settings?.accent;
  if (theirAccent && (Number(theirAccent.t) || 0) > (Number(mineAccent?.t) || 0)) {
    target.settings.accent = theirAccent;
  }

  return target;
}

let d1SchemaReady = false;

async function ensureD1StateTable(env) {
  if (d1SchemaReady) return;
  await env.CRATE_DB.prepare(
    'CREATE TABLE IF NOT EXISTS crate_state (user_id TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, state_json TEXT NOT NULL)'
  ).run();
  d1SchemaReady = true;
}

async function loadD1State(env, userId) {
  await ensureD1StateTable(env);
  const row = await env.CRATE_DB.prepare(
    'SELECT rev, updated_at, state_json FROM crate_state WHERE user_id = ?'
  ).bind(userId).first();
  if (!row) {
    const emptyState = emptyDoSyncedState();
    ensureDoDecks(emptyState);
    return { state: emptyState, rev: 0, updatedAt: 0, empty: true };
  }
  const state = emptyDoSyncedState();
  try {
    const parsed = JSON.parse(row.state_json);
    if (parsed && typeof parsed === 'object') {
      mergeDoSyncedState(state, parsed);
    }
  } catch {}
  ensureDoDecks(state);
  return {
    state,
    rev: Number(row.rev) || 0,
    updatedAt: Number(row.updated_at) || 0,
    empty: false,
  };
}

async function saveD1State(env, userId, incoming, baseRev = null) {
  await ensureD1StateTable(env);
  const current = await loadD1State(env, userId);

  if (baseRev !== null && current.rev > 0 && baseRev !== current.rev) {
    return {
      conflict: true,
      rev: current.rev,
      updatedAt: current.updatedAt,
      state: current.state,
    };
  }

  const merged = emptyDoSyncedState();
  mergeDoSyncedState(merged, current.state);
  const beforeSnap = JSON.stringify(merged);
  mergeDoSyncedState(merged, incoming);
  const afterSnap = JSON.stringify(merged);

  if (current.rev > 0 && beforeSnap === afterSnap) {
    return {
      conflict: false,
      rev: current.rev,
      updatedAt: current.updatedAt,
      state: merged,
    };
  }

  const now = Math.max(Date.now(), current.updatedAt + 1);
  const nextRev = current.rev + 1;
  const jsonStr = JSON.stringify(merged);

  if (current.rev === 0) {
    const res = await env.CRATE_DB.prepare(
      'INSERT INTO crate_state (user_id, rev, updated_at, state_json) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING'
    ).bind(userId, nextRev, now, jsonStr).run();
    if (!res?.meta?.changes) {
      const latest = await loadD1State(env, userId);
      return {
        conflict: true,
        rev: latest.rev,
        updatedAt: latest.updatedAt,
        state: latest.state,
      };
    }
  } else {
    const res = await env.CRATE_DB.prepare(
      'UPDATE crate_state SET rev = ?, updated_at = ?, state_json = ? WHERE user_id = ? AND rev = ?'
    ).bind(nextRev, now, jsonStr, userId, current.rev).run();
    if (!res?.meta?.changes) {
      const latest = await loadD1State(env, userId);
      return {
        conflict: true,
        rev: latest.rev,
        updatedAt: latest.updatedAt,
        state: latest.state,
      };
    }
  }

  return {
    conflict: false,
    rev: nextRev,
    updatedAt: now,
    state: merged,
  };
}

let d1PlaysSchemaReady = false;

async function ensureD1PlaysTables(env) {
  if (d1PlaysSchemaReady) return;
  await env.CRATE_DB.batch([
    env.CRATE_DB.prepare(
      'CREATE TABLE IF NOT EXISTS play_events (user_id TEXT NOT NULL, event_id TEXT NOT NULL, t INTEGER NOT NULL, track_id TEXT NOT NULL, counted INTEGER NOT NULL DEFAULT 0, listened INTEGER NOT NULL DEFAULT 0, from_src TEXT NOT NULL DEFAULT \'\', event_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, event_id))'
    ),
    env.CRATE_DB.prepare(
      'CREATE INDEX IF NOT EXISTS idx_play_events_user_t ON play_events (user_id, t)'
    ),
    env.CRATE_DB.prepare(
      'CREATE INDEX IF NOT EXISTS idx_play_events_user_upd ON play_events (user_id, updated_at)'
    ),
    env.CRATE_DB.prepare(
      'CREATE TABLE IF NOT EXISTS crate_play_meta (user_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL DEFAULT 0, meta_json TEXT NOT NULL)'
    ),
  ]);
  d1PlaysSchemaReady = true;
}

function emptyPlayMeta() {
  return {
    stats: {},
    plays: {},
    playsSeed: 0,
    history: {},
    firsts: {},
    thawed: {},
    rescued: {},
    lastExportedAt: 0,
    lastArchivedAt: 0,
  };
}

function mergePlayMeta(target, incoming) {
  if (!incoming || typeof incoming !== 'object') return target;
  if (incoming.stats && typeof incoming.stats === 'object') {
    target.stats ||= {};
    for (const [id, r] of Object.entries(incoming.stats)) {
      if (!r || typeof r !== 'object') continue;
      const m = target.stats[id];
      const rc = Number(r.c) || 0;
      const rl = Number(r.l) || 0;
      target.stats[id] = m ? { c: Math.max(Number(m.c) || 0, rc), l: Math.max(Number(m.l) || 0, rl) } : { c: rc, l: rl };
    }
  }
  if (incoming.plays && typeof incoming.plays === 'object') {
    target.plays ||= {};
    for (const [id, days] of Object.entries(incoming.plays)) {
      if (!days || typeof days !== 'object') continue;
      const mine = (target.plays[id] ||= {});
      for (const [d, n] of Object.entries(days)) {
        const val = Number(n) || 0;
        if (val > (Number(mine[d]) || 0)) mine[d] = val;
      }
    }
    const oldestDay = Math.floor(Date.now() / 86400000) - 435;
    for (const [id, days] of Object.entries(target.plays)) {
      for (const d of Object.keys(days)) {
        if (+d < oldestDay) delete days[d];
      }
      if (!Object.keys(days).length) delete target.plays[id];
    }
  }
  const incSeed = Number(incoming.playsSeed) || 0;
  if (incSeed > 0 && (!target.playsSeed || incSeed < target.playsSeed)) target.playsSeed = incSeed;
  if (incoming.history && typeof incoming.history === 'object') {
    target.history ||= {};
    mergeDoStamped(target.history, incoming.history);
  }
  for (const k of ['firsts', 'rescued']) {
    if (incoming[k] && typeof incoming[k] === 'object') {
      target[k] ||= {};
      for (const [id, ts] of Object.entries(incoming[k])) {
        const n = Number(ts) || 0;
        if (n > 0 && (!target[k][id] || n < target[k][id])) target[k][id] = n;
      }
    }
  }
  if (incoming.thawed && typeof incoming.thawed === 'object') {
    target.thawed ||= {};
    for (const [id, ts] of Object.entries(incoming.thawed)) {
      const n = Number(ts) || 0;
      if (n > 0 && (!target.thawed[id] || n > target.thawed[id])) target.thawed[id] = n;
    }
  }
  const exp = Number(incoming.lastExportedAt) || 0;
  if (exp > (target.lastExportedAt || 0)) target.lastExportedAt = exp;
  const arch = Number(incoming.lastArchivedAt) || 0;
  if (arch > (target.lastArchivedAt || 0)) target.lastArchivedAt = arch;
  return target;
}

function mergePlayEventRecord(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = {
    ...a,
    ...b,
    t: (a.t && b.t) ? Math.min(a.t, b.t) : (a.t || b.t || 0),
    listened: Math.max(Number(a.listened) || 0, Number(b.listened) || 0),
    counted: !!(a.counted || b.counted),
  };
  for (const k of ['title', 'artist', 'album', 'year', 'duration', 'from', 'device', 'deviceId']) {
    if (a[k] && !out[k]) out[k] = a[k];
  }
  return out;
}

async function loadD1Plays(env, userId, since = 0) {
  await ensureD1PlaysTables(env);
  const metaRow = await env.CRATE_DB.prepare(
    'SELECT updated_at, meta_json FROM crate_play_meta WHERE user_id = ?'
  ).bind(userId).first();

  const meta = emptyPlayMeta();
  let maxUpdatedAt = Number(metaRow?.updated_at) || 0;
  if (metaRow?.meta_json) {
    try {
      mergePlayMeta(meta, JSON.parse(metaRow.meta_json));
    } catch {}
  }

  const rowsRes = since > 0
    ? await env.CRATE_DB.prepare(
        'SELECT event_json, updated_at FROM play_events WHERE user_id = ? AND updated_at > ? ORDER BY t ASC'
      ).bind(userId, since).all()
    : await env.CRATE_DB.prepare(
        'SELECT event_json, updated_at FROM play_events WHERE user_id = ? ORDER BY t ASC'
      ).bind(userId).all();

  const events = [];
  for (const r of rowsRes?.results || []) {
    const upd = Number(r.updated_at) || 0;
    if (upd > maxUpdatedAt) maxUpdatedAt = upd;
    try {
      const ev = JSON.parse(r.event_json);
      if (ev && typeof ev === 'object' && ev.id) events.push(ev);
    } catch {}
  }

  let empty = !metaRow && events.length === 0;
  if (empty && since > 0) {
    const anyRow = await env.CRATE_DB.prepare(
      'SELECT 1 AS has_row FROM play_events WHERE user_id = ? LIMIT 1'
    ).bind(userId).first();
    if (anyRow) empty = false;
  }

  return { events, meta, maxUpdatedAt, empty };
}

async function saveD1Plays(env, userId, payload) {
  await ensureD1PlaysTables(env);
  const now = Date.now();
  let upserted = 0;
  let deleted = 0;
  let maxUpdatedAt = 0;

  // 1. Upsert incoming play events in batches, reading only matching existing event_ids in chunks of 80
  const rawEvents = Array.isArray(payload.events) ? payload.events.filter((e) => e && typeof e === 'object' && e.id) : [];
  if (rawEvents.length) {
    const incomingById = new Map();
    for (const ev of rawEvents) {
      const id = String(ev.id).slice(0, 120);
      if (!id) continue;
      incomingById.set(id, mergePlayEventRecord(incomingById.get(id), { ...ev, id }));
    }

    const incomingIds = [...incomingById.keys()];
    const existingById = new Map();
    for (let i = 0; i < incomingIds.length; i += 80) {
      const chunkIds = incomingIds.slice(i, i + 80);
      const placeholders = chunkIds.map(() => '?').join(', ');
      const existingRows = await env.CRATE_DB.prepare(
        `SELECT event_id, event_json FROM play_events WHERE user_id = ? AND event_id IN (${placeholders})`
      ).bind(userId, ...chunkIds).all();
      for (const r of existingRows?.results || []) {
        try { existingById.set(r.event_id, JSON.parse(r.event_json)); } catch {}
      }
    }

    const stmts = [];
    for (const [id, ev] of incomingById.entries()) {
      const prev = existingById.get(id);
      const merged = mergePlayEventRecord(prev, ev);
      if (prev && JSON.stringify(prev) === JSON.stringify(merged)) continue;
      stmts.push(
        env.CRATE_DB.prepare(
          'INSERT INTO play_events (user_id, event_id, t, track_id, counted, listened, from_src, event_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, event_id) DO UPDATE SET t = excluded.t, track_id = excluded.track_id, counted = excluded.counted, listened = excluded.listened, from_src = excluded.from_src, event_json = excluded.event_json, updated_at = excluded.updated_at'
        ).bind(
          userId,
          id,
          Number(merged.t) || 0,
          String(merged.trackId || ''),
          merged.counted ? 1 : 0,
          Number(merged.listened) || 0,
          String(merged.from || ''),
          JSON.stringify(merged),
          now
        )
      );
      upserted++;
    }
    for (let i = 0; i < stmts.length; i += 50) {
      await env.CRATE_DB.batch(stmts.slice(i, i + 50));
    }
    if (upserted > 0) maxUpdatedAt = now;
  }

  // 2. Remove archived events if requested (archived events live in Drive quarterly files)
  const archivedIds = Array.isArray(payload.archivedIds)
    ? [...new Set(payload.archivedIds.filter(Boolean).map((id) => String(id).slice(0, 120)))]
    : [];
  if (archivedIds.length) {
    for (let i = 0; i < archivedIds.length; i += 80) {
      const chunkIds = archivedIds.slice(i, i + 80);
      const placeholders = chunkIds.map(() => '?').join(', ');
      await env.CRATE_DB.prepare(
        `DELETE FROM play_events WHERE user_id = ? AND event_id IN (${placeholders})`
      ).bind(userId, ...chunkIds).run();
    }
    deleted = archivedIds.length;
  }

  // 3. Merge and save active play meta (stats, plays, history, firsts, thawed, rescued, playsSeed, lastExportedAt, lastArchivedAt)
  // Only touches crate_play_meta when payload.meta is sent (per-song stats are synced separately from play events).
  let metaUpdated = false;
  if (payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)) {
    const metaRow = await env.CRATE_DB.prepare(
      'SELECT updated_at, meta_json FROM crate_play_meta WHERE user_id = ?'
    ).bind(userId).first();
    const meta = emptyPlayMeta();
    if (metaRow?.meta_json) {
      try { mergePlayMeta(meta, JSON.parse(metaRow.meta_json)); } catch {}
    }
    const beforeMeta = JSON.stringify(meta);
    mergePlayMeta(meta, payload.meta);
    const afterMeta = JSON.stringify(meta);
    maxUpdatedAt = Math.max(Number(metaRow?.updated_at) || 0, maxUpdatedAt);
    if (beforeMeta !== afterMeta || !metaRow) {
      maxUpdatedAt = Math.max(now, maxUpdatedAt);
      await env.CRATE_DB.prepare(
        'INSERT INTO crate_play_meta (user_id, updated_at, meta_json) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET updated_at = excluded.updated_at, meta_json = excluded.meta_json'
      ).bind(userId, maxUpdatedAt, afterMeta).run();
      metaUpdated = true;
    }
  }

  return { upserted, deleted, metaUpdated, maxUpdatedAt };
}


// ── Built-in Stone Phalanges Default Library Global Play Tally (/crate-api/default-plays) ──
let d1DefaultPlaysReady = false;
const DEFAULT_PLAY_COOLDOWN_SEC = 180;
const DEFAULT_MANIFEST_URL = 'https://anwarmorse.com/crate/default-library/manifest.json';
const DEFAULT_MANIFEST_CACHE_MS = 10 * 60 * 1000;

// Built-in baseline allowlist from default-library/manifest.json (50 tracks across 4 albums),
// refreshed dynamically from origin when an unknown default:* ID is checked so adding tracks
// to manifest.json on origin works without redeploying the Worker.
const BUILTIN_DEFAULT_TRACK_IDS = new Set([
  "default:Humans Are Not Equal To Automatons - Soundtrack/01-Main-Theme.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/02-Get-Home-With-Rayguns.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/03-Stef-Theme.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/04-We-Got-You.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/05-What-Have-They-Done.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/06-Kid-Human-Theme.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/07-Some-Action.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/08-Lazy-Look.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/09-Charlie-Theme.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/10-Goin-Crazy.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/11-Danger-Space-Robot.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/12-Sad-Theme.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/13-CapAthena-Theme.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/14-Podunk.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/15-CapAthena-Think.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/16-Just A-Normal-Day.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/17-A-Song-For-Commodore.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/18-Another-Level.mp3",
  "default:Humans Are Not Equal To Automatons - Soundtrack/19-hopefully-The-Former.mp3",
  "default:I-Should-Be-Drawing/01-Pretty-Bad.mp3",
  "default:I-Should-Be-Drawing/02-the-kiiing.mp3",
  "default:I-Should-Be-Drawing/03-Automaton-Barrier.mp3",
  "default:I-Should-Be-Drawing/04-No-performance.mp3",
  "default:I-Should-Be-Drawing/05-tout-en-tout-est-loop.mp3",
  "default:I-Should-Be-Drawing/06-I-Can-Take-Your-Pain-Away.mp3",
  "default:I-Should-Be-Drawing/07-I-Should-Be-Drawing.mp3",
  "default:I-Should-Be-Drawing/08-You-Can-Store-it-Forever.mp3",
  "default:Investments In Interstellar Rail/awaiting-remarks-from-king-phalanges-0723.mp3",
  "default:Investments In Interstellar Rail/Address-Regarding-Investments-In-Interstellar-Rail-0723.mp3",
  "default:Investments In Interstellar Rail/Episode-274-0723.mp3",
  "default:Powers That Physically Manifest Things/small/01-In-Your-Hands_1.mp3",
  "default:Powers That Physically Manifest Things/small/02-Kicking-Rocks-On-The-Moon_1.mp3",
  "default:Powers That Physically Manifest Things/small/03-They-Can_t-Rap_1.mp3",
  "default:Powers That Physically Manifest Things/small/04-Cheese-On-The-Moon_1.mp3",
  "default:Powers That Physically Manifest Things/small/05-Megatons-Of-Dynamite_1.mp3",
  "default:Powers That Physically Manifest Things/small/06-Castle_1.mp3",
  "default:Powers That Physically Manifest Things/small/07-Ma-Crew_1.mp3",
  "default:Powers That Physically Manifest Things/small/08-Moon-Steppers_1.mp3",
  "default:Powers That Physically Manifest Things/small/09-Cheese-On-The-Moon-2_1.mp3",
  "default:Powers That Physically Manifest Things/small/10-Castle-2_1.mp3",
  "default:Powers That Physically Manifest Things/small/11-Gangster-Craters_1.mp3",
  "default:Powers That Physically Manifest Things/small/12-Never-Back-Down_1.mp3",
  "default:Powers That Physically Manifest Things/small/13-Plan-9_1.mp3",
  "default:Powers That Physically Manifest Things/small/14-Automaton-Barriers_1.mp3",
  "default:Powers That Physically Manifest Things/small/15-Moon-Nation_1.mp3",
  "default:Powers That Physically Manifest Things/small/16-No-Performance_1.mp3",
  "default:Powers That Physically Manifest Things/small/17-Stone_1.mp3",
  "default:Powers That Physically Manifest Things/small/18-KROTM-2_1.mp3",
  "default:Powers That Physically Manifest Things/small/19-Let-Me-Rephrase(COTM3)_1.mp3",
  "default:Powers That Physically Manifest Things/small/20-Armada_1.mp3"
]);

let cachedManifestTrackIds = null;
let cachedManifestFetchedAt = 0;

function extractTrackIdsFromManifest(manifest) {
  if (!manifest || !Array.isArray(manifest.albums)) return null;
  const ids = new Set();
  for (const alb of manifest.albums) {
    if (!alb || !Array.isArray(alb.tracks)) continue;
    for (const tr of alb.tracks) {
      const clean = String(tr?.audio || '').replace(/^\/+/, '').trim();
      if (clean) ids.add(`default:${clean}`);
    }
  }
  return ids.size > 0 ? ids : null;
}

async function isValidDefaultTrackId(trackId) {
  if (!trackId || !trackId.startsWith('default:') || trackId.length > 240) return false;
  if (BUILTIN_DEFAULT_TRACK_IDS.has(trackId)) return true;
  const now = Date.now();
  if (cachedManifestTrackIds && now - cachedManifestFetchedAt < DEFAULT_MANIFEST_CACHE_MS) {
    return cachedManifestTrackIds.has(trackId);
  }
  try {
    const res = await fetch(DEFAULT_MANIFEST_URL, {
      cf: { cacheTtl: 600, cacheEverything: true },
      headers: { 'User-Agent': USER_AGENT },
    });
    if (res.ok) {
      const data = await res.json();
      const parsedIds = extractTrackIdsFromManifest(data);
      if (parsedIds) {
        cachedManifestTrackIds = parsedIds;
        cachedManifestFetchedAt = now;
        return parsedIds.has(trackId);
      }
    }
  } catch {}
  cachedManifestFetchedAt = now;
  return false;
}

async function ensureD1DefaultPlaysTable(env) {
  if (d1DefaultPlaysReady) return;
  await env.CRATE_DB.batch([
    env.CRATE_DB.prepare(
      'CREATE TABLE IF NOT EXISTS default_library_plays (track_id TEXT PRIMARY KEY, play_count INTEGER NOT NULL DEFAULT 0, last_played_at INTEGER NOT NULL DEFAULT 0)'
    ),
    env.CRATE_DB.prepare(
      'CREATE TABLE IF NOT EXISTS default_library_play_events (event_id TEXT PRIMARY KEY, track_id TEXT NOT NULL, created_at INTEGER NOT NULL)'
    ),
  ]);
  d1DefaultPlaysReady = true;
}

async function handleDefaultPlays(path, request, env) {
  const baseHeaders = corsHeaders(request);
  if (!env?.CRATE_DB) {
    return jsonError(503, 'CRATE_DB D1 binding is not configured in Cloudflare.', baseHeaders);
  }

  if (request.method === 'GET') {
    try {
      await ensureD1DefaultPlaysTable(env);
      const rows = await env.CRATE_DB.prepare(
        'SELECT track_id, play_count FROM default_library_plays'
      ).all();
      const counts = {};
      for (const r of rows?.results || []) {
        if (r?.track_id) counts[String(r.track_id)] = Number(r.play_count) || 0;
      }
      return jsonResponse(200, { ok: true, counts }, baseHeaders);
    } catch {
      return jsonError(500, 'Could not read default library play counts.', baseHeaders);
    }
  }

  if (request.method === 'POST') {
    if (!isSameOriginMutation(request)) {
      return jsonError(403, 'Forbidden: state-changing request failed same-origin check.', baseHeaders);
    }
    let rawText = '';
    try {
      rawText = await request.text();
    } catch {
      return jsonError(400, 'Could not read request body.', baseHeaders);
    }
    if (rawText.length > 4096) {
      return jsonError(413, 'Payload too large.', baseHeaders);
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonError(400, 'Malformed JSON.', baseHeaders);
    }
    const trackId = String(parsed?.trackId || '').trim();
    const eventId = String(parsed?.eventId || '').trim().slice(0, 120);
    if (!trackId.startsWith('default:') || trackId.length > 240 || !eventId) {
      return jsonError(400, 'Invalid default library trackId or eventId.', baseHeaders);
    }
    if (!(await isValidDefaultTrackId(trackId))) {
      return jsonError(400, 'Unknown default library trackId.', baseHeaders);
    }

    try {
      await ensureD1DefaultPlaysTable(env);
      const now = Date.now();

      // 1. Deduplicate retries by eventId
      const existingEv = await env.CRATE_DB.prepare(
        'SELECT 1 AS hit FROM default_library_play_events WHERE event_id = ?'
      ).bind(eventId).first();
      if (existingEv) {
        const curRow = await env.CRATE_DB.prepare(
          'SELECT play_count FROM default_library_plays WHERE track_id = ?'
        ).bind(trackId).first();
        return jsonResponse(200, { ok: true, deduplicated: true, count: Number(curRow?.play_count) || 0 }, baseHeaders);
      }

      // 2. Check per-IP + per-track cooldown (180s) via CRATE_KV before writing to D1
      const clientIp = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
      let rlKey = '';
      if (env?.CRATE_KV) {
        const ipTrackHash = await sha256Hex(`defplay:${clientIp}:${trackId}`);
        rlKey = `defrl:${ipTrackHash}`;
        const hit = await env.CRATE_KV.get(rlKey);
        if (hit) {
          const curRow = await env.CRATE_DB.prepare(
            'SELECT play_count FROM default_library_plays WHERE track_id = ?'
          ).bind(trackId).first();
          return jsonResponse(200, { ok: true, cooldown: true, count: Number(curRow?.play_count) || 0 }, baseHeaders);
        }
      }

      // 3. Record eventId and increment play_count atomically in D1
      await env.CRATE_DB.batch([
        env.CRATE_DB.prepare(
          'INSERT INTO default_library_play_events (event_id, track_id, created_at) VALUES (?, ?, ?) ON CONFLICT(event_id) DO NOTHING'
        ).bind(eventId, trackId, now),
        env.CRATE_DB.prepare(
          'INSERT INTO default_library_plays (track_id, play_count, last_played_at) VALUES (?, 1, ?) ON CONFLICT(track_id) DO UPDATE SET play_count = play_count + 1, last_played_at = excluded.last_played_at'
        ).bind(trackId, now),
      ]);

      // 4. Record the 180s KV cooldown ONLY after the D1 batch write succeeds
      if (rlKey && env?.CRATE_KV) {
        await env.CRATE_KV.put(rlKey, '1', { expirationTtl: DEFAULT_PLAY_COOLDOWN_SEC }).catch(() => {});
      }

      // Prune old deduplication events occasionally (> 14 days old)
      if (Math.random() < 0.05) {
        await env.CRATE_DB.prepare(
          'DELETE FROM default_library_play_events WHERE created_at < ?'
        ).bind(now - 14 * 86400 * 1000).run().catch(() => {});
      }

      const row = await env.CRATE_DB.prepare(
        'SELECT play_count FROM default_library_plays WHERE track_id = ?'
      ).bind(trackId).first();
      return jsonResponse(200, { ok: true, count: Number(row?.play_count) || 1 }, baseHeaders);
    } catch {
      return jsonError(500, 'Could not record default library play.', baseHeaders);
    }
  }

  return jsonError(405, 'Method not allowed.', baseHeaders);
}
