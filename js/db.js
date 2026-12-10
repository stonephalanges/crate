// Tiny IndexedDB wrapper.
// Drive mode uses database 'crate'; Local mode uses 'crate-local' so the two modes never touch
// each other's library index, album art, session, or listening history.
// Stores: tracks (keyPath id), art (album key -> {blob,color,t}), kv (misc), offline (track id -> Blob)
import { isLocalMode } from './util.js';

const DRIVE_DB = 'crate', LOCAL_DB = 'crate-local', VERSION = 1;
const conns = { [DRIVE_DB]: null, [LOCAL_DB]: null };
const closedForGood = { [DRIVE_DB]: false, [LOCAL_DB]: false }; // after a wipe, nothing may recreate that database before reload

const activeName = () => (isLocalMode() ? LOCAL_DB : DRIVE_DB);

function open(name = activeName()) {
  if (closedForGood[name]) return new Promise(() => {}); // park any late writes until the reload
  if (!conns[name]) {
    conns[name] = new Promise((res, rej) => {
      const r = indexedDB.open(name, VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });
        for (const s of ['art', 'kv', 'offline']) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
      };
      r.onsuccess = () => {
        const d = r.result;
        // Another tab is deleting the database: let go of it.
        d.onversionchange = () => { d.close(); conns[name] = null; };
        res(d);
      };
      r.onerror = () => rej(r.error);
    });
  }
  return conns[name];
}

async function run(store, mode, fn, name = activeName()) {
  const d = await open(name);
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => res(req && 'result' in req ? req.result : undefined);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

async function wipeDb(name) {
  closedForGood[name] = true;
  const d = await conns[name]?.catch(() => null);
  d?.close();
  conns[name] = null;
  await new Promise((res) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = r.onerror = () => res();
    r.onblocked = () => setTimeout(res, 1500); // other tabs are closing their connections
  });
}

export const idb = {
  get: (s, k) => run(s, 'readonly', (o) => o.get(k)),
  put: (s, v, k) => run(s, 'readwrite', (o) => (k === undefined ? o.put(v) : o.put(v, k))),
  del: (s, k) => run(s, 'readwrite', (o) => o.delete(k)),
  all: (s) => run(s, 'readonly', (o) => o.getAll()),
  keys: (s) => run(s, 'readonly', (o) => o.getAllKeys()),
  clear: (s) => run(s, 'readwrite', (o) => o.clear()),
  putMany: (s, arr) => run(s, 'readwrite', (o) => { for (const v of arr) o.put(v); }),
  delMany: (s, keys) => run(s, 'readwrite', (o) => { for (const k of keys) o.delete(k); }),
  // Drive sign-out and account switch only ever wipe the Drive database ('crate'), never 'crate-local'.
  wipe: () => wipeDb(DRIVE_DB),
  // Explicit local-mode reset only ever wipes 'crate-local', never 'crate'.
  wipeLocal: () => wipeDb(LOCAL_DB),
};
