// IndexedDB: ночи (sessions), метаданные клипов (clips) и сами WAV (clipData).
// Аудио храним как ArrayBuffer + mimeType, а не Blob: на iOS Safari это работает стабильно
// во всех версиях, а Blob собираем при чтении.
// Важно для WebKit: внутри одной транзакции не используем await между запросами,
// а связываем шаги через onsuccess, чтобы не ловить TransactionInactiveError.

const DB_NAME = 'sleep-recorder';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('clips')) {
        const s = db.createObjectStore('clips', { keyPath: 'id', autoIncrement: true });
        s.createIndex('sessionId', 'sessionId');
      }
      if (!db.objectStoreNames.contains('clipData')) {
        db.createObjectStore('clipData', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      // Safari может закрывать соединение, если вкладка долго пролежала в фоне.
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
    req.onblocked = () => { dbPromise = null; reject(new Error('IndexedDB blocked')); };
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      return await navigator.storage.persist();
    }
  } catch {
    // ignore
  }
  return false;
}

export async function putSession(session) {
  const db = await open();
  const tx = db.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').put(session);
  await txDone(tx);
}

export async function getSession(id) {
  const db = await open();
  return reqP(db.transaction('sessions').objectStore('sessions').get(id));
}

export async function listSessions() {
  const db = await open();
  const all = await reqP(db.transaction('sessions').objectStore('sessions').getAll());
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

// Клип и его WAV-буфер пишем одной транзакцией вместе с обновлённой ночью.
export async function addClip(meta, wavBuffer, session) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['clips', 'clipData', 'sessions'], 'readwrite');
    let clipId;
    const addReq = tx.objectStore('clips').add(meta);
    addReq.onsuccess = () => {
      clipId = addReq.result;
      tx.objectStore('clipData').put({ id: clipId, data: wavBuffer, mimeType: 'audio/wav' });
      if (session) tx.objectStore('sessions').put(session);
    };
    tx.oncomplete = () => resolve(clipId);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export async function listClips(sessionId) {
  const db = await open();
  const idx = db.transaction('clips').objectStore('clips').index('sessionId');
  const all = await reqP(idx.getAll(sessionId));
  return all.sort((a, b) => a.startedAt - b.startedAt);
}

export async function getClipRecord(id) {
  const db = await open();
  return reqP(db.transaction('clipData').objectStore('clipData').get(id));
}

export async function getClipBlob(id) {
  const rec = await getClipRecord(id);
  if (!rec || !rec.data) return null;
  const type = rec.mimeType || 'audio/wav';
  if (rec.data instanceof Blob) return rec.data;
  return new Blob([rec.data], { type });
}

export async function updateClipTag(id, tag) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('clips', 'readwrite');
    const store = tx.objectStore('clips');
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const meta = getReq.result;
      if (meta) {
        meta.tag = tag || null;
        store.put(meta);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export async function deleteClip(id, sessionId) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['clips', 'clipData', 'sessions'], 'readwrite');
    const clipsStore = tx.objectStore('clips');
    const getReq = clipsStore.get(id);
    getReq.onsuccess = () => {
      const meta = getReq.result;
      clipsStore.delete(id);
      tx.objectStore('clipData').delete(id);
      if (meta && sessionId != null) {
        const sessionsStore = tx.objectStore('sessions');
        const sessReq = sessionsStore.get(sessionId);
        sessReq.onsuccess = () => {
          const s = sessReq.result;
          if (s) {
            s.clipCount = Math.max(0, (s.clipCount || 0) - 1);
            s.totalBytes = Math.max(0, (s.totalBytes || 0) - (meta.bytes || 0));
            sessionsStore.put(s);
          }
        };
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export async function deleteSession(id) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['clips', 'clipData', 'sessions'], 'readwrite');
    const clipsStore = tx.objectStore('clips');
    const keysReq = clipsStore.index('sessionId').getAllKeys(id);
    keysReq.onsuccess = () => {
      const keys = keysReq.result || [];
      const dataStore = tx.objectStore('clipData');
      for (const k of keys) {
        clipsStore.delete(k);
        dataStore.delete(k);
      }
      tx.objectStore('sessions').delete(id);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export async function totals() {
  const sessions = await listSessions();
  let bytes = 0;
  let clips = 0;
  for (const s of sessions) {
    bytes += s.totalBytes || 0;
    clips += s.clipCount || 0;
  }
  return { bytes, clips, nights: sessions.length };
}
