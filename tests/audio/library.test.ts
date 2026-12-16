import { beforeEach, describe, expect, it } from 'vitest';
import { folderOf, naturalCompare } from '../../src/audio/io/folderScan';
import { useLibraryStore } from '../../src/state/library.store';

const f = (path: string, size = 100) => ({ file: new File([new Uint8Array(size)], path.split('/').pop()!), path });

beforeEach(() => useLibraryStore.setState({ items: [], queue: [], currentId: null, skipped: { count: 0, examples: [] } }));

describe('folder import', () => {
  it('keeps audio files, skips artwork/dotfiles (CUE sheets are read, not skipped), and sorts naturally by path', () => {
    const added = useLibraryStore.getState().addFiles([
      f('Album/10 Ten.flac'),
      f('Album/cover.jpg'),
      f('Album/2 Two.flac'),
      f('Album/._2 Two.flac'),
      f('Album/Disc 1/1 One.mp3'),
      f('Album/album.cue'),
      f('Album/1 One.flac'),
    ]);
    expect(added.map((a) => a.path)).toEqual(['Album/1 One.flac', 'Album/2 Two.flac', 'Album/10 Ten.flac', 'Album/Disc 1/1 One.mp3']);
    expect(added[3].folder).toBe('Album/Disc 1');
    const { skipped, queue } = useLibraryStore.getState();
    expect(skipped.count).toBe(1);
    expect(queue).toHaveLength(4);
  });

  it('re-importing the same folder does not duplicate tracks', () => {
    const lib = useLibraryStore.getState();
    lib.addFiles([f('A/1.flac'), f('A/2.flac')]);
    const again = useLibraryStore.getState().addFiles([f('A/1.flac'), f('A/2.flac'), f('A/3.flac')]);
    expect(again.map((a) => a.path)).toEqual(['A/3.flac']);
    expect(useLibraryStore.getState().items).toHaveLength(3);
  });

  it('assigns a stable id and deduplicates files within a single import', () => {
    const lib = useLibraryStore.getState();
    const [first] = lib.addFiles([f('Album/Track.flac'), f('Album/Track.flac')]);
    expect(useLibraryStore.getState().queue).toEqual([first.id]);
    lib.remove(first.id);
    const [again] = lib.addFiles([f('Album/Track.flac')]);
    expect(again.id).toBe(first.id);
  });

  it('plain File objects (no folder) are accepted', () => {
    const added = useLibraryStore.getState().addFiles([new File([new Uint8Array(4)], 'loose.wav')]);
    expect(added[0]).toMatchObject({ path: 'loose.wav', folder: '' });
  });

  it('helpers', () => {
    expect(naturalCompare('Track 2', 'track 10')).toBeLessThan(0);
    expect(folderOf('a/b/c.flac')).toBe('a/b');
    expect(folderOf('c.flac')).toBe('');
  });
});
