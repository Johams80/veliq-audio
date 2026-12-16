import { beforeEach, describe, expect, it } from 'vitest';
import { decodeCueText, parseCue, regionSeconds, regionsOf, stem, withCueTags } from '../../src/audio/io/cue';
import { useLibraryStore } from '../../src/state/library.store';
import { readLibrary, writeLibrary, type LibraryArchive } from '../../src/state/libraryStorage';
import type { LibraryItem } from '../../src/state/library.store';

const SHEET = `\uFEFFREM GENRE Jazz
PERFORMER "The Quartet"
TITLE "Live at Night"
FILE "Live at Night.wav" WAVE
  TRACK 01 AUDIO
    TITLE "Opening"
    INDEX 01 00:00:00
  TRACK 02 AUDIO
    TITLE "Ballad"
    PERFORMER "Guest Singer"
    INDEX 00 04:58:30
    INDEX 01 05:00:00
  TRACK 03 AUDIO
    TITLE "Closer"
    INDEX 01 09:30:74
`;

describe('CUE sheet parsing', () => {
  it('reads album and track tags and turns INDEX 01 into contiguous regions', () => {
    const sheet = parseCue(SHEET);
    expect(sheet.title).toBe('Live at Night');
    expect(sheet.performer).toBe('The Quartet');
    expect(sheet.files).toHaveLength(1);
    const regions = regionsOf(sheet, sheet.files[0]);
    expect(regions.map((r) => [r.track, r.start, r.end])).toEqual([
      [1, 0, 300 * 75],
      [2, 300 * 75, 570 * 75 + 74], // the pre-gap (INDEX 00) stays with track 1
      [3, 570 * 75 + 74, null],
    ]);
    expect(regions[1]).toMatchObject({ title: 'Ballad', performer: 'Guest Singer', album: 'Live at Night' });
    expect(regions[0].performer).toBe('The Quartet');
    expect(regionSeconds(regions[0])).toBe(300);
    expect(regionSeconds(regions[2], 600)).toBeCloseTo(600 - 570 - 74 / 75, 9);
  });

  it('skips data tracks, handles unquoted names and several files', () => {
    const sheet = parseCue(['FILE disc1.flac WAVE', 'TRACK 1 AUDIO', 'INDEX 01 00:00:00', 'TRACK 2 MODE1/2352', 'INDEX 01 01:00:00',
      'FILE "disc 2.flac" WAVE', 'TRACK 3 AUDIO', 'INDEX 01 00:00:00'].join('\r\n'));
    expect(sheet.files.map((f) => f.name)).toEqual(['disc1.flac', 'disc 2.flac']);
    expect(sheet.files[0].tracks.map((t) => t.number)).toEqual([1]);
    expect(sheet.files[0].tracks[0].end).toBeNull();
  });

  it('falls back to Windows-1252 for older non-UTF-8 sheets', () => {
    const bytes = new Uint8Array([...[...'TITLE "Caf'].map((c) => c.charCodeAt(0)), 0xe9, 0x22]);
    expect(decodeCueText(bytes.buffer)).toBe('TITLE "Café"');
  });

  it('matches image files by name without extension and overrides tags', () => {
    expect(stem('Album/Live at Night.WAV')).toBe('live at night');
    expect(withCueTags({ title: 'Image', artist: 'X' }, { track: 1, start: 0, end: null, title: 'T', performer: 'P', album: 'A' }))
      .toEqual({ title: 'T', artist: 'P', album: 'A' });
  });
});

const f = (path: string, body: BlobPart = new Uint8Array(100)) => ({ file: new File([body], path.split('/').pop()!), path });
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('CUE sheets in the library', () => {
  beforeEach(() => useLibraryStore.setState({ items: [], queue: [], currentId: null, skipped: { count: 0, examples: [] } }));

  it('splits the image into its tracks in place, even when the sheet names a .wav and the image is .flac', async () => {
    useLibraryStore.getState().addFiles([f('Jazz/Before.flac'), f('Jazz/Live at Night.flac', new Uint8Array(500)), f('Jazz/After.flac'), f('Jazz/Live at Night.cue', SHEET)]);
    await settle();
    const { items, queue } = useLibraryStore.getState();
    expect(items.map((i) => i.name)).toEqual(['After.flac', 'Before.flac', '01 Opening', '02 Ballad', '03 Closer']);
    const tracks = items.filter((i) => i.cue);
    expect(tracks.map((t) => t.key)).toEqual(['Jazz/Live at Night.flac|500#1', 'Jazz/Live at Night.flac|500#2', 'Jazz/Live at Night.flac|500#3']);
    expect(new Set(tracks.map((t) => t.file)).size).toBe(1);
    expect(queue).toEqual(items.map((i) => i.id));
    // importing the folder again adds nothing
    useLibraryStore.getState().addFiles([f('Jazz/Live at Night.flac', new Uint8Array(500)), f('Jazz/Live at Night.cue', SHEET)]);
    await settle();
    expect(useLibraryStore.getState().items.filter((i) => i.cue)).toHaveLength(3);
  });
});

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
                put: (item: { id: string }) => tracks.set(item.id, item),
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

describe('CUE tracks in the saved library', () => {
  it('stores the image file once and restores it for every track, also after removing the first track', async () => {
    const file = new File([new Uint8Array(10)], 'img.flac');
    const item = (n: number): LibraryItem => ({
      id: `img.flac|10#${n}`, key: `img.flac|10#${n}`, file, name: `${n}`, path: 'img.flac', folder: '', size: 10, addedAt: 0,
      cue: { track: n, start: n * 75, end: null },
    });
    const empty: LibraryArchive = { items: [], queue: [], currentId: null, loudness: {}, truePeaks: {} };
    const all: LibraryArchive = { ...empty, items: [item(1), item(2), item(3)] };
    const { db, tracks } = memoryDb();
    await writeLibrary(db, empty, all);
    const withFile = [...tracks.values()].filter((t) => (t as { file?: File }).file);
    expect(withFile).toHaveLength(1);
    const restored = await readLibrary(db);
    expect(restored.items.map((i) => i.id)).toEqual(all.items.map((i) => i.id));
    expect(restored.items.every((i) => i.file === file)).toBe(true);

    // drop track 1: another track must now carry the file
    const rest: LibraryArchive = { ...empty, items: [item(2), item(3)] };
    await writeLibrary(db, all, rest);
    const again = await readLibrary(db);
    expect(again.items.map((i) => i.id)).toEqual(['img.flac|10#2', 'img.flac|10#3']);
    expect(again.items.every((i) => i.file === file)).toBe(true);
  });
});
