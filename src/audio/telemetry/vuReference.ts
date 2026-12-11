import { APP_CONFIG } from '../../config/app.config';

export type VuReferenceSetting = 'auto' | number;

/**
 * Choose the sine peak level that reads 0 VU. Auto uses estimated programme
 * loudness as a reference point and leaves room for normal movement above it.
 */
export function resolveVuReferenceDbfs(setting: VuReferenceSetting, playbackLufs: number | null): number {
  if (setting !== 'auto') return setting;
  const { vuReferenceDbfs, vuAutoHeadroomDb } = APP_CONFIG.meter;
  if (playbackLufs === null || !Number.isFinite(playbackLufs)) return vuReferenceDbfs;
  return Math.min(0, Math.max(-24, Math.round(playbackLufs + vuAutoHeadroomDb)));
}
