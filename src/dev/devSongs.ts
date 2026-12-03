import { ingestFiles } from '../components/shell/FileDrop';
import { diagnostics } from '../audio/diagnostics/diagnostics';
import { trackKey, useLibraryStore } from '../state/library.store';

/** True only under `npm run dev`, where the dev server serves ./songs-artifacts. */
export const DEV_SONGS_AVAILABLE = import.meta.env?.DEV === true;

export interface DevSongsResult {
  exists: boolean;
  found: number;
  added: number;
  /** Already in the library, so not downloaded again. */
  skipped: number;
}

/**
 * Imports every audio file in ./songs-artifacts (dev server only) into the
 * library, exactly as if it had been picked with Import. Files are fetched one
 * at a time to keep memory flat.
 */
export async function loadDevSongs(onProgress?: (done: number, total: number) => void): Promise<DevSongsResult> {
  if (!DEV_SONGS_AVAILABLE) return { exists: false, found: 0, added: 0, skipped: 0 };
  const res = await fetch('/__dev-songs/list');
  if (!res.ok) throw new Error(`dev songs list failed (${res.status})`);
  const { exists, files: all } = (await res.json()) as { exists: boolean; files: { path: string; size: number }[] };
  // Skip songs already imported: re-clicking must not pull hundreds of MB again.
  const known = new Set(useLibraryStore.getState().items.map((i) => i.key));
  const files = all.filter((f) => !known.has(trackKey(`songs-artifacts/${f.path}`, f.size)));
  const incoming: { file: File; path: string }[] = [];
  for (let i = 0; i < files.length; i++) {
    onProgress?.(i, files.length);
    const rel = files[i].path;
    const r = await fetch(`/__dev-songs/${rel.split('/').map(encodeURIComponent).join('/')}`);
    if (!r.ok) continue;
    const blob = await r.blob();
    const name = rel.split('/').pop() ?? rel;
    incoming.push({ file: new File([blob], name, { type: blob.type }), path: `songs-artifacts/${rel}` });
  }
  onProgress?.(files.length, files.length);
  if (incoming.length) await ingestFiles(incoming);
  const skipped = all.length - files.length;
  diagnostics.log('library', `songs-artifacts: ${incoming.length} new, ${skipped} already in the library`);
  return { exists, found: all.length, added: incoming.length, skipped };
}
