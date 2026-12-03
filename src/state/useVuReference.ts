import { resolveVuReferenceDbfs } from '../audio/telemetry/vuReference';
import { useEngineStore } from './engine.store';
import { useUiStore } from './ui.store';

/** Effective 0 VU reference (dBFS) and whether it is following playback automatically. */
export function useVuReference(): { dbfs: number; auto: boolean } {
  const setting = useUiStore((s) => s.vuReference);
  const normalize = useEngineStore((s) => s.normalize.enabled);
  const targetLufs = useEngineStore((s) => s.normalize.targetLufs);
  const sourceLufs = useEngineStore((s) => s.staging.sourceLufs);
  return { dbfs: resolveVuReferenceDbfs(setting, { normalize, targetLufs, sourceLufs }), auto: setting === 'auto' };
}
