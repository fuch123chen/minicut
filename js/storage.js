// IndexedDB 自動儲存：專案 JSON + 素材檔案 Blob
const DB_NAME = 'minicut';
let dbPromise;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('media', { keyPath: 'id' });
        d.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(storeName, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(storeName, mode);
    const s = t.objectStore(storeName);
    let result;
    const r = fn(s);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const saveProject = p => tx('kv', 'readwrite', s => s.put(p, 'project'));
export const loadProject = () => tx('kv', 'readonly', s => s.get('project'));
export const saveMedia = (meta, blob) => tx('media', 'readwrite', s => s.put({ id: meta.id, meta, blob }));
export const deleteMedia = id => tx('media', 'readwrite', s => s.delete(id));
export const loadAllMedia = () => tx('media', 'readonly', s => s.getAll());
export const clearAll = async () => {
  await tx('media', 'readwrite', s => s.clear());
  await tx('kv', 'readwrite', s => s.clear());
};
