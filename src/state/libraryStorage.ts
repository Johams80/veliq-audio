import { reviveNativeFile } from '../platform/nativeFile';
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

/**
 * CUE sheet tracks of one image share its File. Only the first track of each image stores it;
 * the others store `fileOf` (that track's id), so an album image is never saved once per track.
 */
type StoredItem = LibraryItem & { fileOf?: string };

/** The image a CUE track belongs to (its key without "#track"), or null. */
function imageOf(item: LibraryItem): string | null {
  if (!item.cue) return null;
  const i = item.key.lastIndexOf('#');
  return i > 0 ? item.key.slice(0, i) : null;
}

function carriersOf(items: LibraryItem[]): Map<string, string> {
  const carriers = new Map<string, string>();
  for (const item of items) {
    const image = imageOf(item);
    if (image && !carriers.has(image)) carriers.set(image, item.id);
  }
  return carriers;
}

function storable(item: LibraryItem, carriers: Map<string, string>): StoredItem {
  const image = imageOf(item);
  const carrier = image ? carriers.get(image) : undefined;
  if (!carrier || carrier === item.id) return item;
  const { file: _file, ...rest } = item;
  return { ...rest, fileOf: carrier } as StoredItem;
}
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
  // Files on disk are saved as their plain fields; make them NativeFile objects again.
  const stored = (tracks.result as StoredItem[]).map((item) => {
    const disk = reviveNativeFile(item.file);
    return disk ? { ...item, file: disk } : item;
  });
  const files = new Map(stored.filter((item) => item.file).map((item) => [item.id, item.file]));
  const byId = new Map(
    stored.flatMap((item): [string, LibraryItem][] => {
      if (!item.fileOf) return [[item.id, item]];
      const file = files.get(item.fileOf);
      if (!file) return []; // its image is gone
      const { fileOf: _fileOf, ...rest } = item;
      return [[item.id, { ...rest, file }]];
    }),
  );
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

/** Apply local edits while keeping entries added by another window. */
function mergeOrder(current: string[], previous: string[], next: string[], allowed: Set<string>): string[] {
  const before = new Set(previous);
  const local = new Set(next);
  const unaffected = current.filter((id) => allowed.has(id) && (!before.has(id) || local.has(id)));
  const present = new Set(unaffected);
  const desired = next.filter((id) => allowed.has(id) && (present.has(id) || !before.has(id)));
  if (previous.length === next.length && previous.every((id, index) => id === next[index])) return unaffected;

  // Keep the positions of remote-only entries as the locally visible entries are reordered.
  let index = 0;
  const merged = unaffected.map((id) => local.has(id) ? desired[index++] : id);
  return merged.concat(desired.slice(index));
}

function mergeMeasurements(
  current: Record<string, number>, previous: Record<string, number>, next: Record<string, number>,
): Record<string, number> {
  const merged = { ...current };
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(next, key)) delete merged[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (previous[key] !== value) merged[key] = value;
  }
  return merged;
}

/** Rebase local edits on the latest catalog inside the same read/write transaction. */
export async function writeLibrary(database: IDBDatabase, previous: LibraryArchive, snapshot: LibraryArchive): Promise<void> {
  const before = new Map(previous.items.map((item) => [item.id, item]));
  const nextOrder = snapshot.items.map((item) => item.id);
  const transaction = database.transaction([TRACKS, CATALOG], 'readwrite');
  const done = transactionDone(transaction);
  const catalog = transaction.objectStore(CATALOG);
  const request = catalog.get(STATE_KEY);
  let writeError: unknown;
  request.onsuccess = () => {
    try {
      const current = request.result as CatalogState | undefined;
      const order = current?.order ?? [];
      const allowed = new Set(order);
      const tracks = transaction.objectStore(TRACKS);
      const carriers = carriersOf(snapshot.items);
      // Images with a changed, added or removed track: their tracks are re-stored so exactly one carries the file.
      const touched = new Set<string>();
      for (const item of snapshot.items) {
        const previousItem = before.get(item.id);
        const image = imageOf(item);
        if (!previousItem && !allowed.has(item.id)) {
          tracks.put(storable(item, carriers));
          allowed.add(item.id);
          if (image) touched.add(image);
        } else if (previousItem && previousItem !== item && allowed.has(item.id)) {
          tracks.put(storable(item, carriers));
          if (image) touched.add(image);
        }
        before.delete(item.id);
      }
      for (const [id, item] of before) {
        tracks.delete(id);
        allowed.delete(id);
        const image = imageOf(item);
        if (image) touched.add(image);
      }
      if (touched.size > 0) {
        for (const item of snapshot.items) {
          const image = imageOf(item);
          if (image && touched.has(image) && allowed.has(item.id)) tracks.put(storable(item, carriers));
        }
      }

      const selected = snapshot.currentId === previous.currentId ? current?.current : snapshot.currentId;
      catalog.put({
        order: mergeOrder(order, previous.items.map((item) => item.id), nextOrder, allowed),
        queue: mergeOrder(current?.queue ?? [], previous.queue, snapshot.queue, allowed),
        current: selected && allowed.has(selected) ? selected : null,
        loudness: mergeMeasurements(current?.loudness ?? {}, previous.loudness, snapshot.loudness),
        truePeaks: mergeMeasurements(current?.truePeaks ?? {}, previous.truePeaks, snapshot.truePeaks),
      } satisfies CatalogState, STATE_KEY);
    } catch (error) {
      writeError = error;
      transaction.abort();
    }
  };
  await done.catch((error: unknown) => { throw writeError ?? error; });
}
