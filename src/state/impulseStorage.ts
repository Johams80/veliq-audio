import type { ImpulseResponse } from '../audio/dsp/convolution';

const DB = 'veliq-audio-corrections';
const STORE = 'impulse-responses';
let memory: ImpulseResponse | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

export async function saveImpulseResponse(impulse: ImpulseResponse | null): Promise<void> {
  memory = impulse;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    if (impulse) tx.objectStore(STORE).put(impulse, 'active');
    else tx.objectStore(STORE).delete('active');
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  db.close();
}

export async function loadImpulseResponse(): Promise<ImpulseResponse | null> {
  const db = await openDb();
  if (!db) return memory;
  const result = await new Promise<ImpulseResponse | null>((resolve) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).get('active');
    request.onsuccess = () => resolve((request.result as ImpulseResponse | undefined) ?? memory);
    request.onerror = () => resolve(memory);
  });
  db.close();
  memory = result;
  return result;
}
