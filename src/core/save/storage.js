// Save slots in IndexedDB (a World Map save is several megabytes: more than
// localStorage holds). Two stores: 'meta' holds each slot's summary and
// thumbnail (read to draw the slot cards), 'data' the .wsave bytes.
//
// Slots: 'auto' (autosave) and '1', '2', '3' (manual).

const DB_NAME = 'worldseed-saves';
const DB_VERSION = 1;
export const SLOTS = ['auto', '1', '2', '3'];

let _db = null;
function db() {
  if (_db) return _db;
  _db = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('This browser has no storage for saves.'));
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      return reject(err);
    }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      if (!d.objectStoreNames.contains('data')) d.createObjectStore('data');
    };
    req.onsuccess = () => {
      const d = req.result;
      d.onversionchange = () => {
        d.close();
        _db = null;
      };
      resolve(d);
    };
    req.onerror = () => reject(req.error || new Error('Saves are not available in this browser window.'));
    req.onblocked = () => reject(new Error('Saves are busy in another tab.'));
  });
  _db.catch(() => (_db = null));
  return _db;
}

function tx(stores, mode, fn) {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        const t = d.transaction(stores, mode);
        let out;
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error || new Error('The save could not be stored.'));
        t.onabort = () => reject(t.error || new Error('The save could not be stored (storage may be full).'));
        out = fn(t);
      }),
  );
}
const req = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

// { id: meta|null } for every slot
export async function listSlots() {
  const out = {};
  for (const id of SLOTS) out[id] = null;
  await tx(['meta'], 'readonly', (t) => {
    const s = t.objectStore('meta');
    for (const id of SLOTS) req(s.get(id)).then((m) => (out[id] = m || null));
  });
  return out;
}

export async function getMeta(id) {
  let m = null;
  await tx(['meta'], 'readonly', (t) => req(t.objectStore('meta').get(id)).then((v) => (m = v || null)));
  return m;
}

// file: the .wsave file (Blob or Uint8Array); meta: the summary (+ thumb)
export async function putSlot(id, meta, file) {
  const blob = file instanceof Blob ? file : new Blob([file], { type: 'application/octet-stream' });
  await tx(['meta', 'data'], 'readwrite', (t) => {
    t.objectStore('data').put(blob, id);
    t.objectStore('meta').put({ ...meta, slot: id, bytes: blob.size }, id);
  });
}

// -> Uint8Array | null
export async function getSlotBytes(id) {
  let v = null;
  await tx(['data'], 'readonly', (t) => req(t.objectStore('data').get(id)).then((b) => (v = b || null)));
  if (!v) return null;
  if (v instanceof Blob) return new Uint8Array(await v.arrayBuffer());
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return v instanceof Uint8Array ? v : null;
}

export async function deleteSlot(id) {
  await tx(['meta', 'data'], 'readwrite', (t) => {
    t.objectStore('data').delete(id);
    t.objectStore('meta').delete(id);
  });
}

// The most recently saved slot, or null.
export async function latestSlot() {
  const all = await listSlots();
  let best = null;
  for (const id of SLOTS) if (all[id] && (!best || (all[id].savedAt || 0) > (best.savedAt || 0))) best = all[id];
  return best;
}

// Add fields to a slot's summary (a picture taken just after the save),
// only while the slot still holds that save.
export async function patchMeta(id, savedAt, fields) {
  let done = false;
  await tx(['meta'], 'readwrite', (t) => {
    const s = t.objectStore('meta');
    req(s.get(id)).then((m) => {
      if (!m || m.savedAt !== savedAt) return;
      s.put({ ...m, ...fields }, id);
      done = true;
    });
  });
  return done;
}
