import type { LibraryItem } from './library.store';

export interface LibraryArchive {
  items: LibraryItem[];
  queue: string[];
  /** Track that was loaded when the app last closed, restored paused on launch. */
  currentId: string | null;
  loudness: Record<string, number>;
  truePeaks: Record<string, number>;
}

interface CatalogState {
  order: string[];
  queue: string[];
  current?: string | null;
  loudness?: Record<string, number>;
  truePeaks?: Record<string, number>;
}

const TRACKS = 'tracks';
const CATALOG = 'catalog';
const STATE_KEY = 'state';

export function openLibraryStorage(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('veliq-library', 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      request.result.createObjectStore(TRACKS, { keyPath: 'id' });
      request.result.createObjectStore(CATALOG);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('The library database is busy in another window.'));
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('The library storage transaction was interrupted.'));
  });
}

export async function readLibrary(database: IDBDatabase): Promise<LibraryArchive> {
  const transaction = database.transaction([TRACKS, CATALOG]);
  const tracks = transaction.objectStore(TRACKS).getAll();
  const catalog = transaction.objectStore(CATALOG).get(STATE_KEY);
  await transactionDone(transaction);
  const byId = new Map((tracks.result as LibraryItem[]).map((item) => [item.id, item]));
  const state = catalog.result as CatalogState | undefined;
  const items = (state?.order ?? [...byId.keys()]).flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
  const current = state?.current ?? null;
  return {
    items,
    queue: (state?.queue ?? []).filter((id) => byId.has(id)),
    currentId: current && byId.has(current) ? current : null,
    loudness: state?.loudness ?? {},
    truePeaks: state?.truePeaks ?? {},
  };
}

/** Write changed records and their order atomically. Unchanged audio is kept in place. */
export async function writeLibrary(database: IDBDatabase, previous: LibraryArchive, snapshot: LibraryArchive): Promise<void> {
  const before = new Map(previous.items.map((item) => [item.id, item]));
  const transaction = database.transaction([TRACKS, CATALOG], 'readwrite');
  const done = transactionDone(transaction);
  try {
    const tracks = transaction.objectStore(TRACKS);
    for (const item of snapshot.items) {
      if (before.get(item.id) !== item) tracks.put(item);
      before.delete(item.id);
    }
    for (const id of before.keys()) tracks.delete(id);
    const catalog: CatalogState = {
      order: snapshot.items.map((item) => item.id),
      queue: snapshot.queue,
      current: snapshot.currentId,
      loudness: snapshot.loudness,
      truePeaks: snapshot.truePeaks,
    };
    transaction.objectStore(CATALOG).put(catalog, STATE_KEY);
  } catch (error) {
    transaction.abort();
    await done.catch(() => undefined);
    throw error;
  }
  await done;
}
