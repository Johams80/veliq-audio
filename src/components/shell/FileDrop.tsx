import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { APP_CONFIG } from '../../config/app.config';
import { filesFromDataTransfer, filesFromInput, supportsFolderInput, type IncomingFile } from '../../audio/io/folderScan';
import { useEngineStore } from '../../state/engine.store';
import { useLibraryStore } from '../../state/library.store';

export const ACCEPT = APP_CONFIG.audio.supportedExtensions.map((e) => `.${e}`).join(',') + ',audio/*';

/** Adds files to the library; loads the first new one if nothing is loaded yet. */
export async function ingestFiles(files: Iterable<IncomingFile | File>): Promise<void> {
  const added = useLibraryStore.getState().addFiles(files);
  const engine = useEngineStore.getState();
  if (added[0] && engine.track === null && engine.status !== 'loading') await engine.loadItem(added[0]);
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

  if (folder && !supportsFolderInput()) return null;
  return (
    <>
      <button type="button" className={className} onClick={() => input.current?.click()}>
        {label ?? (folder ? 'Open folder…' : 'Open files…')}
      </button>
      <input
        ref={input}
        type="file"
        accept={folder ? undefined : ACCEPT}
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

/** Whole-stage drag-and-drop target for files and folders (overlay only while dragging). */
export function FileDrop({ children }: { children: ReactNode }) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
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
