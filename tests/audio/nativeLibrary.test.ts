import { beforeEach, describe, expect, it } from 'vitest';

// A fake native runtime with an in-memory "disk" (this file runs in its own worker).
const disk = new Map<string, Uint8Array>();
const calls: { cmd: string; args: unknown }[] = [];
const fake = {
  core: {
    invoke: async (cmd: string, args?: unknown) => {
      calls.push({ cmd, args });
      const a = args as Record<string, unknown>;
      if (cmd === 'read_range') {
        const bytes = disk.get(a.path as string);
        if (!bytes) throw new Error('cannot open');
        const start = a.start as number;
        return bytes.slice(start, start + (a.len as number)).buffer;
      }
      if (cmd === 'stat_paths') return (a.paths as string[]).map((p) => (disk.has(p) ? { size: disk.get(p)!.length, modifiedMs: 0 } : null));
      if (cmd === 'scan_paths') {
        return [...disk.keys()]
          .filter((p) => (a.paths as string[]).some((root) => p.startsWith(`${root}/`)))
          .map((p) => ({ path: p, rel: p.split('/').slice(-2).join('/'), size: disk.get(p)!.length, modifiedMs: 0 }));
      }
      return null;
    },
  },
  event: { listen: async () => () => undefined },
  window: { getCurrentWindow: () => ({}) },
};
(globalThis as unknown as { window?: unknown }).window = { __TAURI__: fake };

const { NativeFile, reviveNativeFile, scanEntryFile } = await import('../../src/platform/nativeFile');
const { useLibraryStore } = await import('../../src/state/library.store');
const { readLibrary, writeLibrary } = await import('../../src/state/libraryStorage');

function memoryDb() {
  const tracks = new Map<string, unknown>();
  let catalog: unknown;
  return {
    tracks,
    db: {
      transaction() {
        const transaction = {
          oncomplete: () => undefined,
          objectStore(name: string) {
            if (name === 'tracks') {
              return {
                // like IndexedDB: a structured clone (class instances become plain objects)
                put: (item: { id: string }) => tracks.set(item.id, structuredClone(item)),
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
    } as unknown as IDBDatabase,
  };
}

describe('files on disk', () => {
  beforeEach(() => {
    disk.clear();
    calls.length = 0;
    useLibraryStore.setState({ items: [], queue: [], currentId: null, roots: [] });
  });

  it('reads byte ranges on demand, clamped to the file', async () => {
    disk.set('/Music/A/1.flac', new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
    const f = new NativeFile('/Music/A/1.flac', '1.flac', 8, 0);
    expect([...new Uint8Array(await f.slice(2, 5).arrayBuffer())]).toEqual([2, 3, 4]);
    expect([...new Uint8Array(await f.slice(6, 100).arrayBuffer())]).toEqual([6, 7]);
    expect([...new Uint8Array(await f.slice(-3).arrayBuffer())]).toEqual([5, 6, 7]);
    expect((await f.slice(5, 5).arrayBuffer()).byteLength).toBe(0);
    expect(calls.filter((c) => c.cmd === 'read_range')).toHaveLength(3); // the empty slice reads nothing
  });

  it('is saved as plain fields, never the contents, and revived on load', async () => {
    const file = new NativeFile('/Music/A/1.flac', '1.flac', 8, 42);
    const item = { id: 'A/1.flac|8', key: 'A/1.flac|8', file, name: '1.flac', path: 'A/1.flac', folder: 'A', size: 8, addedAt: 0 };
    const empty = { items: [], queue: [], currentId: null, loudness: {}, truePeaks: {} };
    const { db, tracks } = memoryDb();
    await writeLibrary(db, empty, { ...empty, items: [item] });
    const stored = tracks.get(item.id) as { file: unknown };
    expect(stored.file).toEqual({ type: '', nativePath: '/Music/A/1.flac', name: '1.flac', size: 8, lastModified: 42 });
    const back = await readLibrary(db);
    expect(back.items[0].file).toBeInstanceOf(NativeFile);
    expect(reviveNativeFile(new Blob(['x']))).toBeNull();
  });

  it('switches tracks imported as copies to the same files on disk, keeping their identity', async () => {
    const lib = useLibraryStore.getState();
    const copy = new File([new Uint8Array(8)], '1.flac');
    lib.addFiles([{ file: copy, path: 'A/1.flac' }]);
    const before = useLibraryStore.getState().items[0];
    disk.set('/Music/A/1.flac', new Uint8Array(8));
    disk.set('/Music/A/2.flac', new Uint8Array(9));
    useLibraryStore.setState({ roots: ['/Music/A'] });
    await useLibraryStore.getState().rescan();
    const items = useLibraryStore.getState().items;
    expect(items.map((i) => i.id)).toEqual(['A/1.flac|8', 'A/2.flac|9']);
    expect(items[0].id).toBe(before.id);
    expect(items[0].file).toBeInstanceOf(NativeFile);
    expect((items[0].file as InstanceType<typeof NativeFile>).nativePath).toBe('/Music/A/1.flac');
  });

  it('marks tracks whose file is gone and clears the mark when it is found again', async () => {
    disk.set('/Music/A/1.flac', new Uint8Array(8));
    useLibraryStore.getState().addFiles([scanEntryFile({ path: '/Music/A/1.flac', rel: 'A/1.flac', size: 8, modifiedMs: 0 })]);
    disk.delete('/Music/A/1.flac');
    await useLibraryStore.getState().checkFiles();
    expect(useLibraryStore.getState().items[0].missing).toBe(true);
    // moved to another folder with the same relative path: re-importing finds it again
    disk.set('/Backup/A/1.flac', new Uint8Array(8));
    await useLibraryStore.getState().importPaths(['/Backup/A']);
    const it = useLibraryStore.getState().items;
    expect(it).toHaveLength(1);
    expect(it[0].missing).toBeUndefined();
    expect((it[0].file as InstanceType<typeof NativeFile>).nativePath).toBe('/Backup/A/1.flac');
    expect(useLibraryStore.getState().roots).toEqual(['/Backup/A']);
  });
});
