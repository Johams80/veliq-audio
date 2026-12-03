import type { NormalizeMode } from '../../audio/engine/gainStaging';
import { APP_CONFIG } from '../../config/app.config';
import type { PresetOption } from './PresetSelector';

export const CEILING_PRESETS: readonly PresetOption<number>[] = APP_CONFIG.audio.limiter.ceilingOptions.map((v) => ({
  value: v,
  label: `${v.toFixed(1)} dBTP`,
}));

export const TARGET_PRESETS: readonly PresetOption<number>[] = APP_CONFIG.audio.normalize.targetOptions.map((o) => ({
  value: o.lufs,
  label: `${o.lufs}`,
  hint: o.hint,
}));

export const MODE_PRESETS: readonly PresetOption<NormalizeMode>[] = [
  { value: 'maxClean', label: 'Max clean', hint: 'Loudest, no limiting' },
  { value: 'target', label: 'Target', hint: 'Songs match' },
];
