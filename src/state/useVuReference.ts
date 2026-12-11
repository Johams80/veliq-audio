import { resolveVuReferenceDbfs } from '../audio/telemetry/vuReference';
import { useEngineStore } from './engine.store';
import { useUiStore } from './ui.store';

/** Effective 0 VU reference (dBFS) and whether it is following playback automatically. */
export function useVuReference(): { dbfs: number; auto: boolean } {
  const setting = useUiStore((s) => s.vuReference);
  const playbackLufs = useEngineStore((s) => {
    if (s.ab === 'processed') return s.staging.expectedLufs;
    const source = s.staging.sourceLufs;
    return source === null ? null : source + s.staging.rawGainDb;
  });
  return { dbfs: resolveVuReferenceDbfs(setting, playbackLufs), auto: setting === 'auto' };
}
