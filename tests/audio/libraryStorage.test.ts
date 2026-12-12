import { expect, it } from 'vitest';
import { readLibrary, writeLibrary, type LibraryArchive } from '../../src/state/libraryStorage';
import type { LibraryItem } from '../../src/state/library.store';

function database() {
  const tracks = new Map<string, LibraryItem>();
  let catalog: unknown;
  return {
    transaction() {
      const transaction = {
        oncomplete: () => undefined,
        objectStore(name: string) {
          if (name === 'tracks') {
            return {
              put: (item: LibraryItem) => tracks.set(item.id, item),
              delete: (id: string) => tracks.delete(id),
              getAll: () => ({ result: [...tracks.values()] }),
            };
          }
          return {
            put: (value: unknown) => { catalog = value; },
            get: () => {
              const request = { result: catalog, onsuccess: () => undefined };
              queueMicrotask(() => request.onsuccess());
              return request;
            },
          };
        },
      };
      setTimeout(() => transaction.oncomplete(), 0);
      return transaction;
    },
  } as unknown as IDBDatabase;
}

function add(before: LibraryArchive, id: string): LibraryArchive {
  const file = new File(['x'], id + '.wav');
  const item: LibraryItem = {
    id, key: id, file, name: file.name, path: file.name, folder: '', size: file.size, addedAt: 0,
  };
  return { ...before, items: [...before.items, item], queue: [...before.queue, id] };
}

it('keeps imports and measurements made by windows with the same initial catalog', async () => {
  const db = database();
  const a = await readLibrary(db);
  const b = await readLibrary(db);
  await writeLibrary(db, a, { ...add(a, 'A'), loudness: { A: -18 }, currentId: 'A' });
  await writeLibrary(db, b, { ...add(b, 'B'), loudness: { B: -20 } });
  const result = await readLibrary(db);
  expect(result.items.map(item => item.id)).toEqual(['A', 'B']);
  expect(result.queue).toEqual(['A', 'B']);
  expect(result.currentId).toBe('A');
  expect(result.loudness).toEqual({ A: -18, B: -20 });
});

it('keeps a remote deletion and import when a stale window reorders the queue', async () => {
  const db = database();
  const empty = await readLibrary(db);
  await writeLibrary(db, empty, add(add(add(empty, 'A'), 'B'), 'C'));
  const a = await readLibrary(db);
  const b = await readLibrary(db);
  await writeLibrary(db, a, add({ ...a, items: a.items.slice(1), queue: ['B', 'C'] }, 'D'));
  await writeLibrary(db, b, { ...b, queue: ['C', 'A', 'B'] });
  const result = await readLibrary(db);
  expect(result.items.map(item => item.id)).toEqual(['B', 'C', 'D']);
  expect(result.queue).toEqual(['C', 'B', 'D']);
});
