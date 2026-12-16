import { invoke, isTauri } from './tauri';

/**
 * A library file on disk (native app only). It behaves like the slice of the File API the
 * library and engines use (name, size, slice().arrayBuffer(), arrayBuffer()), but holds only
 * the path: bytes are read from disk on demand, and the native engine decodes straight from
 * the path. Saved in the library database as these plain fields (never the file's contents).
 */
export class NativeFile {
  readonly type = '';
  constructor(
    readonly nativePath: string,
    readonly name: string,
    readonly size: number,
    readonly lastModified: number,
  ) {}

  /** Bytes [start, end) of the file. */
  slice(start = 0, end = this.size): { arrayBuffer(): Promise<ArrayBuffer> } {
    const from = Math.max(0, Math.min(this.size, start < 0 ? this.size + start : start));
    const to = Math.max(from, Math.min(this.size, end < 0 ? this.size + end : end));
    return { arrayBuffer: () => readRange(this.nativePath, from, to - from) };
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return readRange(this.nativePath, 0, this.size);
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(await this.arrayBuffer());
  }
}

/** What the library holds for a track's audio: a browser File, or a file on disk. */
export type LibraryFile = File | NativeFile;

export function isNativeFile(f: unknown): f is NativeFile {
  return f instanceof NativeFile;
}

/** A NativeFile from its saved fields (the database keeps plain objects), or null. */
export function reviveNativeFile(stored: unknown): NativeFile | null {
  if (!stored || typeof stored !== 'object' || stored instanceof Blob) return null;
  const s = stored as Partial<NativeFile>;
  if (typeof s.nativePath !== 'string' || typeof s.name !== 'string' || typeof s.size !== 'number') return null;
  return new NativeFile(s.nativePath, s.name, s.size, typeof s.lastModified === 'number' ? s.lastModified : 0);
}

async function readRange(path: string, start: number, len: number): Promise<ArrayBuffer> {
  if (len <= 0) return new ArrayBuffer(0);
  const r = await invoke<ArrayBuffer | number[]>('read_range', { path, start, len });
  return r instanceof ArrayBuffer ? r : new Uint8Array(r).buffer;
}

/** One file found by a native scan (mirrors ScanEntry in src-tauri/src/library.rs). */
export interface ScanEntry {
  path: string;
  /** "Album/Disc 1/01 Track.flac": relative to the scanned folder's parent, like a browser folder pick. */
  rel: string;
  size: number;
  modifiedMs: number;
}

export function scanEntryFile(e: ScanEntry): { file: NativeFile; path: string } {
  return { file: new NativeFile(e.path, e.rel.split('/').pop() ?? e.rel, e.size, e.modifiedMs), path: e.rel };
}

/** Native picker: a folder or several files. Resolves to absolute paths ([] when cancelled). */
export function pickNative(folder: boolean, exts: readonly string[]): Promise<string[]> {
  return invoke<string[]>('pick_library', { folder, exts });
}

/** Audio files (and CUE sheets) under these paths, folders walked recursively. */
export function scanNative(paths: string[], exts: readonly string[]): Promise<ScanEntry[]> {
  return invoke<ScanEntry[]>('scan_paths', { paths, exts });
}

/** Size and modification time of each path (null = missing). */
export function statNative(paths: string[]): Promise<({ size: number; modifiedMs: number } | null)[]> {
  return invoke('stat_paths', { paths });
}

export const nativeLibrary = (): boolean => isTauri();
