import { APP_CONFIG } from '../../config/app.config';

export type VuReferenceSetting = 'auto' | number;

/**
 * Which dBFS level reads 0 VU.
 *
 * A stereo sine whose peaks sit at X dBFS measures ≈ X LUFS (BS.1770), so using
 * the expected playback loudness as the reference makes typical programme swing
 * around 0 VU:
 *   • normalize on  → the target (e.g. −10 LUFS → 0 VU = −10 dBFS)
 *   • normalize off → the track's own measured loudness
 *   • unknown       → the studio standard, −18 dBFS
 * Rounded to whole dB so the scale doesn't wander; clamped to a sane range.
 */
export function resolveVuReferenceDbfs(
  setting: VuReferenceSetting,
  ctx: { normalize: boolean; targetLufs: number; sourceLufs: number | null },
): number {
  if (setting !== 'auto') return setting;
  const fallback = APP_CONFIG.meter.vuReferenceDbfs;
  const level = ctx.normalize ? ctx.targetLufs : ctx.sourceLufs;
  if (level === null || !Number.isFinite(level)) return fallback;
  return Math.min(-6, Math.max(-24, Math.round(level)));
}
