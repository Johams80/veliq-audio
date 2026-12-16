import type { LibraryFile } from '../../platform/nativeFile';
/**
 * Collects audio files from file pickers, folder pickers and drag-and-drop
 * (including dropped folders, walked recursively).
 */
export interface IncomingFile {
  file: LibraryFile;
  /** Path relative to the picked/dropped root, e.g. "Album/01 Track.flac". */
  path: string;
}

/** Natural, case-insensitive order: "2 Track" sorts before "10 Track". */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export function folderOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i > 0 ? path.slice(0, i) : '';
}

/** From an <input type="file"> (with or without `webkitdirectory`). */
export function filesFromInput(list: FileList | File[]): IncomingFile[] {
  return Array.from(list).map((file) => ({ file, path: file.webkitRelativePath || file.name }));
}

/** True when this browser's file input can pick whole folders. */
export function supportsFolderInput(): boolean {
  return typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;
}

function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  // readEntries returns results in batches (~100 in Chromium) until an empty batch.
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    const next = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) resolve(all);
        else {
          all.push(...batch);
          next();
        }
      }, reject);
    next();
  });
}

async function walk(entry: FileSystemEntry, prefix: string, out: IncomingFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ file, path: prefix + entry.name });
  } else if (entry.isDirectory) {
    const children = await readAllEntries((entry as FileSystemDirectoryEntry).createReader());
    for (const child of children) await walk(child, `${prefix}${entry.name}/`, out);
  }
}

/**
 * From a drop event. Entries must be grabbed synchronously inside the drop
 * handler (the DataTransfer is cleared afterwards), so call this immediately.
 */
export function filesFromDataTransfer(dt: DataTransfer): Promise<IncomingFile[]> {
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry?.() : null;
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return Promise.resolve(filesFromInput(dt.files));
  return (async () => {
    const out: IncomingFile[] = [];
    for (const e of entries) await walk(e, '', out);
    return out;
  })();
}
