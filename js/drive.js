import { getToken, invalidate, AuthError } from './auth.js';
import { sleep, pool, manualOffline, setNetworkOnline } from './util.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';

export class DriveError extends Error {
  constructor(status, message) { super(message || `Google Drive error ${status}`); this.status = status; }
}

function errMsg(body) {
  try { return JSON.parse(body).error.message; } catch { return body?.slice(0, 200); }
}

async function call(url, opts = {}, attempt = 0) {
  if (manualOffline()) throw new DriveError(0, 'Offline mode is on.');
  const t = await getToken();
  let r;
  try {
    r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${t}` } });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    if (!navigator.onLine || manualOffline()) {
      if (!navigator.onLine) setNetworkOnline(false);
      throw new DriveError(0, manualOffline() ? 'Offline mode is on.' : 'You are offline.');
    }
    if (attempt < 3) { await sleep(1000 * (attempt + 1)); return call(url, opts, attempt + 1); }
    setNetworkOnline(false);
    throw new DriveError(0, navigator.onLine ? 'Could not reach Google Drive.' : 'You are offline.');
  }
  setNetworkOnline(true);
  if (r.ok) return r;
  if (r.status === 401) {
    invalidate();
    if (attempt < 1) return call(url, opts, attempt + 1); // getToken will throw AuthError if no fresh token
    throw new AuthError();
  }
  const body = await r.text().catch(() => '');
  const retryable = r.status === 429 || r.status >= 500 || (r.status === 403 && /rate|quota|limit/i.test(body));
  if (retryable && attempt < 6) {
    await sleep(Math.min(30000, 700 * 2 ** attempt) + Math.random() * 500);
    return call(url, opts, attempt + 1);
  }
  throw new DriveError(r.status, errMsg(body));
}

const u = (path, params = {}) => {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  return url;
};
const qs = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export async function findFolders(name) {
  const fields = 'files(id,name,parents,modifiedTime)';
  const top = await (await call(u('/files', {
    q: `name='${qs(name)}' and mimeType='${FOLDER}' and 'root' in parents and trashed=false`, fields, pageSize: 10,
  }))).json();
  if (top.files.length) return top.files;
  const any = await (await call(u('/files', {
    q: `name='${qs(name)}' and mimeType='${FOLDER}' and trashed=false`, fields, pageSize: 10,
  }))).json();
  return any.files;
}

export async function getFile(id, fields = 'id,name,mimeType') {
  return (await call(u(`/files/${encodeURIComponent(id)}`, { fields }))).json();
}

// Walks the whole folder tree breadth-first. Children of up to 40 folders are
// requested per query, so a library of ~2,500 album folders takes ~100 requests.
export async function listTree(rootId, onProgress = () => {}) {
  const folders = new Map([[rootId, { id: rootId, name: '', parent: null }]]);
  const files = [];
  let frontier = [rootId];
  const fields = 'nextPageToken,files(id,name,mimeType,parents,size,modifiedTime)';
  while (frontier.length) {
    const next = [];
    const chunks = [];
    for (let i = 0; i < frontier.length; i += 40) chunks.push(frontier.slice(i, i + 40));
    await pool(chunks, 4, async (chunk) => {
      const set = new Set(chunk);
      const q = `(${chunk.map((id) => `'${id}' in parents`).join(' or ')}) and trashed=false`;
      let pageToken;
      do {
        const j = await (await call(u('/files', { q, fields, pageSize: 1000, pageToken }))).json();
        for (const f of j.files || []) {
          const parent = (f.parents || []).find((p) => set.has(p)) || f.parents?.[0];
          if (f.mimeType === FOLDER) {
            if (!folders.has(f.id)) { folders.set(f.id, { id: f.id, name: f.name, parent }); next.push(f.id); }
          } else if (f.mimeType !== 'application/vnd.google-apps.shortcut') {
            files.push({ id: f.id, name: f.name, mime: f.mimeType, folder: parent, size: Number(f.size) || 0, mtime: f.modifiedTime });
          }
        }
        pageToken = j.nextPageToken;
        onProgress({ folders: folders.size, files: files.length });
      } while (pageToken);
    });
    frontier = next;
  }
  return { folders, files };
}

// Reads a byte range [start, end] (inclusive). Stops early if the server ignores Range.
export async function range(id, start, end, signal) {
  const r = await call(u(`/files/${encodeURIComponent(id)}`, { alt: 'media' }), {
    headers: { Range: `bytes=${start}-${end}` }, signal,
  });
  const max = end - start + 1;
  if (r.status === 206 || !r.body) return new Uint8Array(await r.arrayBuffer()).subarray(0, max);
  // Server sent the whole file: read only what we need, then cancel.
  const reader = r.body.getReader();
  const out = new Uint8Array(max);
  let n = 0, skipped = 0;
  while (n < max) {
    const { done, value } = await reader.read();
    if (done) break;
    let v = value;
    if (skipped < start) {
      const s = Math.min(start - skipped, v.length);
      skipped += s; v = v.subarray(s);
    }
    const take = Math.min(v.length, max - n);
    out.set(v.subarray(0, take), n); n += take;
  }
  reader.cancel().catch(() => {});
  return out.subarray(0, n);
}

// Downloads a whole file as a Blob, reporting progress.
export async function media(id, { signal, onProgress, type } = {}) {
  const r = await call(u(`/files/${encodeURIComponent(id)}`, { alt: 'media' }), { signal });
  const total = Number(r.headers.get('content-length')) || 0;
  const ct = type || r.headers.get('content-type') || 'application/octet-stream';
  if (!r.body) return new Blob([await r.arrayBuffer()], { type: ct });
  const reader = r.body.getReader();
  const parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); loaded += value.length;
    onProgress?.(loaded, total);
  }
  return new Blob(parts, { type: ct });
}

// ── App data folder (private, per-app) for synced state ──
export async function appDataFind(name) {
  const j = await (await call(u('/files', {
    spaces: 'appDataFolder', q: `name='${qs(name)}' and trashed=false`, fields: 'files(id,modifiedTime)', pageSize: 5,
  }))).json();
  return j.files?.[0] || null;
}
export async function appDataRead(id) {
  return (await call(u(`/files/${encodeURIComponent(id)}`, { alt: 'media' }), { cache: 'no-store' })).json();
}
export async function appDataWrite(id, name, obj) {
  const body = JSON.stringify(obj);
  if (id) {
    const r = await call(`${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=media&fields=id`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
    });
    return (await r.json()).id;
  }
  const boundary = 'crate' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' });
  const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  const r = await call(`${UPLOAD}/files?uploadType=multipart&fields=id`, {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart,
  });
  return (await r.json()).id;
}

// ── Binary files in the app data folder (shared library index, thumbnails) ──
export async function appDataList() {
  const out = [];
  let pageToken;
  do {
    const j = await (await call(u('/files', {
      spaces: 'appDataFolder', fields: 'nextPageToken,files(id,name,createdTime,modifiedTime,size)', pageSize: 1000, pageToken,
    }), { cache: 'no-store' })).json();
    out.push(...(j.files || []));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}
export async function appDataReadBlob(id) {
  return (await call(u(`/files/${encodeURIComponent(id)}`, { alt: 'media' }), { cache: 'no-store' })).blob();
}
// Files must stay under Google's 5 MB simple-upload limit; callers split larger data.
export async function appDataWriteBlob(id, name, blob) {
  if (id) {
    const r = await call(`${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=media&fields=id,modifiedTime`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream' }, body: blob,
    });
    return r.json();
  }
  const boundary = 'crate' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/octet-stream' });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    blob, `\r\n--${boundary}--`,
  ]);
  const r = await call(`${UPLOAD}/files?uploadType=multipart&fields=id,modifiedTime`, {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
  });
  return r.json();
}
export async function appDataDelete(id) {
  await call(u(`/files/${encodeURIComponent(id)}`), { method: 'DELETE' });
}

// ── Drive changes feed (incremental library updates) ──
export async function getChangesStartToken() {
  const j = await (await call(u('/changes/startPageToken', { fields: 'startPageToken' }), { cache: 'no-store' })).json();
  return j.startPageToken || '';
}

export async function listChanges(pageToken, { maxPages = 10, maxChanges = 2000 } = {}) {
  const changes = [];
  let token = pageToken;
  let pages = 0;
  const fields = 'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,parents,size,modifiedTime,trashed))';
  while (token) {
    if (++pages > maxPages) return { changes, newStartPageToken: '', tooMany: true };
    const j = await (await call(u('/changes', {
      pageToken: token,
      pageSize: 1000,
      spaces: 'drive',
      includeRemoved: 'true',
      fields,
    }), { cache: 'no-store' })).json();
    for (const c of j.changes || []) changes.push(c);
    if (changes.length > maxChanges && j.nextPageToken) {
      return { changes, newStartPageToken: '', tooMany: true };
    }
    if (j.newStartPageToken) {
      return { changes, newStartPageToken: j.newStartPageToken, tooMany: false };
    }
    token = j.nextPageToken || '';
  }
  return { changes, newStartPageToken: '', tooMany: true };
}

// Which Google account is signed in (allowed by the Drive read-only permission).
export async function whoAmI() {
  const j = await (await call(u('/about', { fields: 'user(displayName,emailAddress,permissionId)' }))).json();
  return { id: j.user?.permissionId, email: j.user?.emailAddress, name: j.user?.displayName };
}
