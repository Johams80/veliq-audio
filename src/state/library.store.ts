import { create } from 'zustand';
import { APP_CONFIG } from '../config/app.config';
import { isSupportedFileName, sniffMetadata } from '../audio/io/decode';
import { folderOf, naturalCompare, type IncomingFile } from '../audio/io/folderScan';
import { loadPersisted, savePersisted } from './persist';
import { openLibraryStorage, readLibrary, writeLibrary, type LibraryArchive } from './libraryStorage';

export type QualityTier = 'hires' | 'lossless' | 'lossy' | 'unknown';

/** What the library knows about a file from its header (no decoding). */
export interface TrackSummary {
  title?: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  durationEstimated?: boolean;
  codec: string;
  sampleRate?: number;
  bitDepth?: number;
  bitrate?: number;
  lossless: boolean;
  tier: QualityTier;
}

export interface LibraryItem {
  id: string;
  file: File;
  name: string;
  /** Path relative to the picked/dropped root ("Album/01 Track.flac"). */
  path: string;
  /** Containing folder ('' for loose files). */
  folder: string;
  size: number;
  addedAt: number;
  /** Stable identity across sessions (favorites, playlists, loudness cache). */
  key: string;
  summary?: TrackSummary;
}

export interface Playlist {
  id: string;
  name: string;
  /** Track keys (path|size). Tracks resolve against the library as it is restored or imported. */
  keys: string[];
  createdAt: number;
}

export type RepeatMode = 'off' | 'all' | 'one';

export interface LibraryState {
  items: LibraryItem[];
  queue: string[];
  currentId: string | null;
  /** Non-audio files skipped in the last import (cover.jpg, .cue, …). */
  skipped: { count: number; examples: string[] };
  favorites: string[];
  playlists: Playlist[];
  /** Integrated loudness measured when a track was played, by key. */
  loudness: Record<string, number>;
  /** Measured true peak (dBTP) by key, so later plays use the exact headroom from the start. */
  truePeaks: Record<string, number>;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Playback history (ids) so Previous works sensibly with shuffle. */
  history: string[];
  scanning: number;
  storageStatus: 'saved' | 'saving' | 'unavailable';
  storageError: string | null;
  autoAdvance: boolean;
  setAutoAdvance(v: boolean): void;
  /** Seconds the end of one track overlaps the start of the next (0 = off). */
  crossfadeSec: number;
  setCrossfadeSec(sec: number): void;
  addFiles(files: Iterable<IncomingFile | File>): LibraryItem[];
  remove(id: string): void;
  clear(): void;
  enqueue(id: string): void;
  dequeue(id: string): void;
  moveInQueue(id: string, delta: -1 | 1): void;
  setQueue(ids: string[]): void;
  clearQueue(): void;
  setCurrent(id: string | null): void;
  next(opts?: { auto?: boolean }): LibraryItem | null;
  previous(): LibraryItem | null;
  toggleShuffle(): void;
  cycleRepeat(): void;
  setRepeat(mode: RepeatMode): void;
  toggleFavorite(key: string): void;
  isFavorite(key: string): boolean;
  createPlaylist(name: string, keys?: string[]): Playlist;
  renamePlaylist(id: string, name: string): void;
  deletePlaylist(id: string): void;
  addToPlaylist(id: string, keys: string[]): void;
  setLoudness(key: string, lufs: number): void;
  setTruePeak(key: string, dbtp: number): void;
  forgetLoudness(): void;
  itemsForKeys(keys: string[]): LibraryItem[];
}

export interface LibraryIndex {
  byId: Map<string, LibraryItem>;
  byKey: Map<string, LibraryItem>;
}

const indexCache = new WeakMap<LibraryItem[], LibraryIndex>();

/** O(1) id/key lookups memoized per `items` array reference (safe even if tests mutate state directly). */
export function getLibraryIndex(items: LibraryItem[]): LibraryIndex {
  let cached = indexCache.get(items);
  if (!cached) {
    const byId = new Map<string, LibraryItem>();
    const byKey = new Map<string, LibraryItem>();
    for (const item of items) {
      byId.set(item.id, item);
      byKey.set(item.key, item);
    }
    cached = { byId, byKey };
    indexCache.set(items, cached);
  }
  return cached;
}

let seq = 0;
export const trackKey = (path: string, size: number) => `${path}|${size}`;

export function tierOf(s: { lossless: boolean; sampleRate?: number; bitDepth?: number }): QualityTier {
  if (!s.lossless) return 'lossy';
  if ((s.sampleRate ?? 0) > 48000 || (s.bitDepth ?? 0) > 16) return 'hires';
  return 'lossless';
}

const persisted = loadPersisted('library', {
  favorites: [] as string[],
  playlists: [] as Playlist[],
  loudness: {} as Record<string, number>,
  truePeaks: {} as Record<string, number>,
  shuffle: false,
  repeat: 'off' as RepeatMode,
  autoAdvance: true,
  crossfadeSec: 0,
});

const SCAN_BATCH_SIZE = 24;
const SCAN_FLUSH_MS = 150;
const IDB_DEBOUNCE_MS = 300;

export const useLibraryStore = create<LibraryState>()((set, get) => {
  const save = () => {
    const { favorites, playlists, shuffle, repeat, autoAdvance, crossfadeSec } = get();
    savePersisted('library', { favorites, playlists, shuffle, repeat, autoAdvance, crossfadeSec });
  };

  /** Reads headers in the background (4 at a time) and flushes updates in batches. */
  const scan = async (items: LibraryItem[]) => {
    set((s) => ({ scanning: s.scanning + items.length }));
    let i = 0;
    const pendingSummaries = new Map<string, TrackSummary>();
    let completed = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushBatch = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingSummaries.size === 0 && completed === 0) return;
      const batch = new Map(pendingSummaries);
      const doneCount = completed;
      pendingSummaries.clear();
      completed = 0;
      set((s) => ({
        items: batch.size === 0
          ? s.items
          : s.items.map((x) => {
              const summary = batch.get(x.id);
              return summary ? { ...x, summary } : x;
            }),
        scanning: Math.max(0, s.scanning - doneCount),
      }));
    };

    const scheduleFlush = () => {
      if (pendingSummaries.size >= SCAN_BATCH_SIZE || completed >= SCAN_BATCH_SIZE) {
        flushBatch();
      } else if (flushTimer === null) {
        flushTimer = setTimeout(flushBatch, SCAN_FLUSH_MS);
      }
    };

    const worker = async () => {
      while (i < items.length) {
        const it = items[i++];
        try {
          const m = await sniffMetadata(it.file);
          pendingSummaries.set(it.id, {
            title: m.title,
            artist: m.artist,
            album: m.album,
            durationSec: m.durationSec,
            durationEstimated: m.durationEstimated,
            codec: m.codec,
            sampleRate: m.sampleRate,
            bitDepth: m.lossless ? m.bitDepth : undefined,
            bitrate: m.bitrate,
            lossless: m.lossless,
            tier: m.container === 'unknown' ? 'unknown' : tierOf(m),
          });
        } catch {
          /* unreadable header: the row keeps its file name */
        } finally {
          completed++;
          scheduleFlush();
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    flushBatch();
  };

  return {
    items: [],
    queue: [],
    currentId: null,
    skipped: { count: 0, examples: [] },
    favorites: persisted.favorites,
    playlists: persisted.playlists,
    loudness: persisted.loudness,
    truePeaks: persisted.truePeaks,
    shuffle: persisted.shuffle,
    repeat: persisted.repeat === 'all' || persisted.repeat === 'one' ? persisted.repeat : 'off',
    history: [],
    scanning: 0,
    storageStatus: 'saved',
    storageError: null,
    autoAdvance: persisted.autoAdvance !== false,
    setAutoAdvance: (v) => {
      set({ autoAdvance: v });
      save();
    },
    crossfadeSec: Number.isFinite(persisted.crossfadeSec) ? Math.max(0, Math.min(APP_CONFIG.audio.trackCrossfadeMaxSec, persisted.crossfadeSec)) : 0,
    setCrossfadeSec: (sec) => {
      set({ crossfadeSec: Number.isFinite(sec) ? Math.max(0, Math.min(APP_CONFIG.audio.trackCrossfadeMaxSec, sec)) : 0 });
      save();
    },

    addFiles: (files) => {
      const incoming: IncomingFile[] = Array.from(files, (f) => (f instanceof File ? { file: f, path: f.webkitRelativePath || f.name } : f));
      const skippedNames: string[] = [];
      const known = new Set(getLibraryIndex(get().items).byKey.keys());
      const accepted = incoming
        .filter(({ file, path }) => {
          if (file.name.startsWith('.')) return false; // macOS ._ resource forks, .DS_Store
          if (!isSupportedFileName(file.name)) {
            skippedNames.push(path);
            return false;
          }
          const key = trackKey(path, file.size);
          if (known.has(key)) return false;
          known.add(key);
          return true;
        })
        .sort((a, b) => naturalCompare(a.path, b.path));
      const now = Date.now();
      const added: LibraryItem[] = accepted.map(({ file, path }) => ({
        id: trackKey(path, file.size),
        file,
        name: file.name,
        path,
        folder: folderOf(path),
        size: file.size,
        addedAt: now,
        key: trackKey(path, file.size),
      }));
      set((s) => ({
        items: [...s.items, ...added],
        queue: [...s.queue, ...added.map((a) => a.id)],
        skipped: { count: skippedNames.length, examples: skippedNames.slice(0, 3) },
      }));
      if (added.length && typeof Blob !== 'undefined') void scan(added);
      return added;
    },

    remove: (id) =>
      set((s) => ({
        items: s.items.filter((i) => i.id !== id),
        queue: s.queue.filter((q) => q !== id),
        history: s.history.filter((h) => h !== id),
        currentId: s.currentId === id ? null : s.currentId,
      })),
    clear: () => set({ items: [], queue: [], currentId: null, history: [] }),
    enqueue: (id) => set((s) => (s.queue.includes(id) ? s : { queue: [...s.queue, id] })),
    dequeue: (id) => set((s) => ({ queue: s.queue.filter((q) => q !== id) })),
    moveInQueue: (id, delta) =>
      set((s) => {
        const q = [...s.queue];
        const i = q.indexOf(id);
        const j = i + delta;
        if (i < 0 || j < 0 || j >= q.length) return s;
        [q[i], q[j]] = [q[j], q[i]];
        return { queue: q };
      }),
    setQueue: (ids) => set({ queue: [...new Set(ids)] }),
    clearQueue: () => set((s) => ({ queue: s.currentId ? [s.currentId] : [] })),
    setCurrent: (id) =>
      set((s) => ({
        currentId: id,
        history: id && s.history[s.history.length - 1] !== id ? [...s.history, id].slice(-200) : s.history,
      })),
    next: (opts) => {
      const { queue, currentId, items, shuffle, repeat } = get();
      const { byId } = getLibraryIndex(items);
      const find = (id: string | undefined) => (id ? byId.get(id) ?? null : null);
      if (queue.length === 0) return null;
      if (opts?.auto && repeat === 'one' && currentId) return find(currentId);
      if (shuffle) {
        const pool = queue.filter((q) => q !== currentId);
        if (pool.length === 0) return repeat !== 'off' ? find(currentId ?? undefined) : null;
        return find(pool[Math.floor(Math.random() * pool.length)]);
      }
      const i = currentId ? queue.indexOf(currentId) : -1;
      if (i + 1 < queue.length) return find(queue[i + 1]);
      return repeat === 'all' ? find(queue[0]) : null;
    },
    previous: () => {
      const { queue, currentId, items, history, shuffle } = get();
      const { byId } = getLibraryIndex(items);
      const find = (id: string | undefined) => (id ? byId.get(id) ?? null : null);
      if (shuffle && history.length > 1) {
        const prev = history[history.length - 2];
        set({ history: history.slice(0, -2) });
        return find(prev);
      }
      const i = currentId ? queue.indexOf(currentId) : -1;
      return i > 0 ? find(queue[i - 1]) : null;
    },
    toggleShuffle: () => {
      set((s) => ({ shuffle: !s.shuffle }));
      save();
    },
    cycleRepeat: () => {
      set((s) => ({ repeat: s.repeat === 'off' ? 'all' : s.repeat === 'all' ? 'one' : 'off' }));
      save();
    },
    setRepeat: (mode) => {
      set({ repeat: mode });
      save();
    },
    toggleFavorite: (key) => {
      set((s) => ({ favorites: s.favorites.includes(key) ? s.favorites.filter((k) => k !== key) : [...s.favorites, key] }));
      save();
    },
    isFavorite: (key) => get().favorites.includes(key),
    createPlaylist: (name, keys = []) => {
      const p: Playlist = { id: `pl-${Date.now().toString(36)}-${++seq}`, name: name.trim() || 'Untitled playlist', keys: [...new Set(keys)], createdAt: Date.now() };
      set((s) => ({ playlists: [...s.playlists, p] }));
      save();
      return p;
    },
    renamePlaylist: (id, name) => {
      set((s) => ({ playlists: s.playlists.map((p) => (p.id === id ? { ...p, name: name.trim() || p.name } : p)) }));
      save();
    },
    deletePlaylist: (id) => {
      set((s) => ({ playlists: s.playlists.filter((p) => p.id !== id) }));
      save();
    },
    addToPlaylist: (id, keys) => {
      set((s) => ({ playlists: s.playlists.map((p) => (p.id === id ? { ...p, keys: [...new Set([...p.keys, ...keys])] } : p)) }));
      save();
    },
    setLoudness: (key, lufs) => {
      if (!Number.isFinite(lufs)) return;
      set((s) => ({ loudness: { ...s.loudness, [key]: lufs } }));
    },
    setTruePeak: (key, dbtp) => {
      if (!Number.isFinite(dbtp)) return;
      set((s) => ({ truePeaks: { ...s.truePeaks, [key]: dbtp } }));
    },
    forgetLoudness: () => {
      set({ loudness: {}, truePeaks: {} });
    },
    itemsForKeys: (keys) => {
      const { byKey } = getLibraryIndex(get().items);
      return keys.map((k) => byKey.get(k)).filter((i): i is LibraryItem => i !== undefined);
    },
  };
});

let initialization: Promise<void> | undefined;

export function initializeLibrary(): Promise<void> {
  return initialization ??= restoreAndSaveLibrary();
}

async function restoreAndSaveLibrary(): Promise<void> {
  let database: IDBDatabase | undefined;
  const reportError = (error: unknown) => useLibraryStore.setState({
    storageStatus: 'unavailable',
    storageError: error instanceof Error || error instanceof DOMException ? error.message : 'Local storage is unavailable.',
  });
  try {
    database = await openLibraryStorage();
    let saved = await readLibrary(database);
    let hasLegacyCache = Object.keys(persisted.loudness).length > 0 || Object.keys(persisted.truePeaks).length > 0;
    const mergedLoudness = { ...persisted.loudness, ...saved.loudness };
    const mergedPeaks = { ...persisted.truePeaks, ...saved.truePeaks };
    useLibraryStore.setState({
      items: saved.items,
      queue: saved.queue,
      currentId: saved.currentId,
      loudness: mergedLoudness,
      truePeaks: mergedPeaks,
    });
    let pending: LibraryArchive | undefined;
    if (hasLegacyCache) {
      // One-time migration: move loudness/truePeaks into IndexedDB and prune localStorage.
      pending = {
        items: saved.items,
        queue: saved.queue,
        currentId: saved.currentId,
        loudness: mergedLoudness,
        truePeaks: mergedPeaks,
      };
    }
    let saving = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const db = database;
    const channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel('veliq-library')
      : null;
    let refreshRequested = false;
    let refreshing = false;
    let applyingArchive = false;

    const refresh = async () => {
      if (!refreshRequested || refreshing || saving || pending) return;
      refreshing = true;
      refreshRequested = false;
      try {
        const archive = await readLibrary(db);
        // Keep local edits made during the read, and leave the playing track alone.
        if (saving || pending || refreshRequested) {
          refreshRequested = true;
          return;
        }
        const currentId = useLibraryStore.getState().currentId;
        saved = {
          ...archive,
          currentId: currentId && archive.items.some((item) => item.id === currentId) ? currentId : null,
        };
        applyingArchive = true;
        useLibraryStore.setState(saved);
      } catch (error) {
        reportError(error);
      } finally {
        applyingArchive = false;
        refreshing = false;
        if (refreshRequested && !saving && !pending) void refresh();
      }
    };
    if (channel) {
      channel.onmessage = () => {
        refreshRequested = true;
        void refresh();
      };
    }

    const flush = async () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (saving || !pending) return;
      saving = true;
      useLibraryStore.setState({ storageStatus: 'saving', storageError: null });
      while (pending) {
        const snapshot = pending;
        pending = undefined;
        try {
          await writeLibrary(db, saved, snapshot);
          saved = snapshot;
          if (hasLegacyCache) {
            hasLegacyCache = false;
            const { favorites, playlists, shuffle, repeat, autoAdvance, crossfadeSec } = useLibraryStore.getState();
            savePersisted('library', { favorites, playlists, shuffle, repeat, autoAdvance, crossfadeSec });
          }
          channel?.postMessage('saved');
          useLibraryStore.setState({ storageStatus: pending ? 'saving' : 'saved', storageError: null });
        } catch (error) {
          pending ??= snapshot;
          reportError(error);
          break;
        }
      }
      saving = false;
      void refresh();
    };

    const scheduleFlush = () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => void flush(), IDB_DEBOUNCE_MS);
    };

    useLibraryStore.subscribe((state, previous) => {
      if (applyingArchive) return;
      if (
        state.items === previous.items &&
        state.queue === previous.queue &&
        state.currentId === previous.currentId &&
        state.loudness === previous.loudness &&
        state.truePeaks === previous.truePeaks
      ) return;
      pending = {
        items: state.items,
        queue: state.queue,
        currentId: state.currentId,
        loudness: state.loudness,
        truePeaks: state.truePeaks,
      };
      useLibraryStore.setState({ storageStatus: 'saving', storageError: null });
      scheduleFlush();
    });

    if (pending) scheduleFlush();

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => void flush());
      window.addEventListener('focus', () => {
        refreshRequested = true;
        void refresh();
      });
    }
  } catch (error) {
    database?.close();
    reportError(error);
  }
}
