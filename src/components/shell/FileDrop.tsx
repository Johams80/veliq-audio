import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from 'react';
import { supportedFileExtensions } from '../../audio/io/decode';
import { filesFromDataTransfer, filesFromInput, supportsFolderInput, type IncomingFile } from '../../audio/io/folderScan';
import { useEngineStore } from '../../state/engine.store';
import { useLibraryStore, type LibraryItem } from '../../state/library.store';
import { isTauri, listen } from '../../platform/tauri';

const acceptedFiles = () => supportedFileExtensions().map((ext) => `.${ext}`).join(',');

/** Adds files to the library; loads the first new one if nothing is loaded yet. */
export async function ingestFiles(files: Iterable<IncomingFile | File>): Promise<void> {
  await afterImport(useLibraryStore.getState().addFiles(files));
}

async function afterImport(added: LibraryItem[]): Promise<void> {
  const engine = useEngineStore.getState();
  if (added[0] && engine.track === null && engine.status !== 'loading') await engine.loadItem(added[0]);
}

/**
 * Native app: pick with the system dialog. The library keeps the files' paths and reads them
 * from disk; nothing is copied. A picked folder is remembered for Rescan.
 */
export async function importNative(folder: boolean): Promise<void> {
  try {
    await afterImport(await useLibraryStore.getState().importNative(folder));
  } catch (e) {
    useEngineStore.setState({ error: `Import failed: ${e instanceof Error ? e.message : String(e)}` });
  }
}

export interface FilePickerButtonProps {
  mode?: 'files' | 'folder';
  label?: ReactNode;
  className?: string;
}

/** File or folder picker. Folder mode walks every subfolder and keeps only audio files. */
export function FilePickerButton({ mode = 'files', label, className = 'btn' }: FilePickerButtonProps) {
  const input = useRef<HTMLInputElement>(null);
  const folder = mode === 'folder';

  useEffect(() => {
    // `webkitdirectory` isn't in React's attribute typings; set it directly.
    if (folder && input.current) input.current.setAttribute('webkitdirectory', '');
  }, [folder]);

  if (isTauri()) {
    return (
      <button type="button" className={className} onClick={() => void importNative(folder)}>
        {label ?? (folder ? 'Open folder…' : 'Open files…')}
      </button>
    );
  }
  if (folder && !supportsFolderInput()) return null;
  return (
    <>
      <button type="button" className={className} onClick={() => input.current?.click()}>
        {label ?? (folder ? 'Open folder…' : 'Open files…')}
      </button>
      <input
        ref={input}
        type="file"
        accept={folder ? undefined : acceptedFiles()}
        multiple
        hidden
        data-testid={folder ? 'folder-input' : 'file-input'}
        onChange={(e) => {
          if (e.target.files) void ingestFiles(filesFromInput(e.target.files));
          e.target.value = '';
        }}
      />
    </>
  );
}

/** One Import button that offers both pickers: a browser file dialog can choose files or a folder, never both. */
export function ImportMenu({ label, className = 'btn' }: { label: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const folders = supportsFolderInput();

  useEffect(() => {
    if (folder.current) folder.current.setAttribute('webkitdirectory', '');
  }, [folders]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const native = isTauri();
  const pick = (input: HTMLInputElement | null) => {
    setOpen(false);
    if (native) void importNative(input === folder.current);
    else input?.click();
  };
  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) void ingestFiles(filesFromInput(e.target.files));
    e.target.value = '';
  };

  return (
    <span className="import-menu" ref={root}>
      <button
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (folders || native ? setOpen((o) => !o) : files.current?.click())}
      >
        {label}
      </button>
      {open && (
        <span className="import-menu__list" role="menu">
          <button type="button" role="menuitem" className="import-menu__item" onClick={() => pick(files.current)}>
            Files…
          </button>
          <button type="button" role="menuitem" className="import-menu__item" onClick={() => pick(folder.current)}>
            Folder…
          </button>
        </span>
      )}
      <input ref={files} type="file" accept={acceptedFiles()} multiple hidden data-testid="menu-file-input" onChange={onChange} />
      {folders && <input ref={folder} type="file" multiple hidden data-testid="menu-folder-input" onChange={onChange} />}
    </span>
  );
}

/** Whole-stage drag-and-drop target for files and folders (overlay only while dragging). */
export function FileDrop({ children }: { children: ReactNode }) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
  const native = isTauri();

  // Native app: the window reports dropped paths, so files are read from disk, never copied.
  useEffect(() => {
    if (!native) return;
    const off: (() => void)[] = [];
    let alive = true;
    const keep = (p: Promise<() => void>) => void p.then((u) => (alive ? off.push(u) : u()));
    keep(listen('tauri://drag-enter', () => setOver(true)));
    keep(listen('tauri://drag-leave', () => setOver(false)));
    keep(
      listen<{ paths?: string[] }>('tauri://drag-drop', (payload) => {
        setOver(false);
        const paths = payload?.paths ?? [];
        void useLibraryStore
          .getState()
          .importPaths(paths)
          .then(afterImport)
          .catch((e: unknown) => useEngineStore.setState({ error: `Import failed: ${e instanceof Error ? e.message : String(e)}` }));
      }),
    );
    return () => {
      alive = false;
      off.forEach((u) => u());
    };
  }, [native]);

  return (
    <div
      className="file-drop"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        depth.current++;
        setOver(true);
      }}
      onDragOver={(e) => hasFiles(e) && e.preventDefault()}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        if (native) return; // handled by the window's native drop event (paths on disk)
        // Grab entries synchronously; the DataTransfer is emptied after this handler.
        void filesFromDataTransfer(e.dataTransfer).then(ingestFiles);
      }}
    >
      {children}
      {over && (
        <div className="file-drop__overlay" aria-live="polite">
          Drop audio files or folders
        </div>
      )}
    </div>
  );
}
