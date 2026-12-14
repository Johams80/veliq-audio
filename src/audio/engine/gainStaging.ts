/**
 * BS.1770 loudness normalization (a single gain per track).
 * - Max clean: each song as loud as its true peak allows, never limited.
 * - Target: each song at the chosen loudness; the true-peak limiter holds any peaks that gain
 *   pushes over the ceiling. With the limiter off, Target stops at the clean headroom.
 */
export type NormalizeMode = 'maxClean' | 'target';

export interface StagingInputs {
  mode: NormalizeMode;
  sourceLufs: number | null;
  truePeakDbtp: number | null;
  normalize: boolean;
  targetLufs: number;
  ceilingDbtp: number;
  toneBoostDb: number;
  levelMatch: boolean;
  limiterOn?: boolean;
}

export interface StagingResult {
  gainDb: number;
  rawGainDb: number;
  /** Estimated loudness before tone, EQ and limiting. */
  expectedOutputLufs: number | null;
  expectedPeakDbtp: number | null;
  headroomLimited: boolean;
  /** Estimated reduction from the source peak and configured gain. */
  limitingDb: number;
}

export const STAGING_LIMITS = { maxBoostDb: 18, maxCutDb: -24 };

const finite = (v: number | null): v is number => v !== null && Number.isFinite(v);

export function computeGainStaging(i: StagingInputs): StagingResult {
  const measuredPeak = finite(i.truePeakDbtp) ? i.truePeakDbtp : null;
  const source = finite(i.sourceLufs) ? i.sourceLufs : null;
  const headroom = measuredPeak === null ? null : i.ceilingDbtp - measuredPeak;
  const protecting = i.limiterOn !== false;
  const wanted = !i.normalize ? 0 : i.mode === 'maxClean'
    ? headroom ?? 0
    : source === null ? 0 : i.targetLufs - source;
  let safe: number;
  if (!i.normalize) safe = 0;
  else if (i.mode === 'target' && protecting) {
    // Target reaches the chosen loudness. Peaks the gain pushes over the ceiling are held by the
    // true-peak limiter (shown as limitingDb); Max clean is the mode that never limits.
    safe = wanted;
  } else {
    // Max clean, or Target with the limiter off (nothing would stop clipping): stay within the
    // measured true-peak headroom. A sample peak cannot establish safe positive gain; cuts are fine.
    safe = Math.min(wanted, headroom ?? 0);
  }
  const gainDb = Math.max(STAGING_LIMITS.maxCutDb, Math.min(STAGING_LIMITS.maxBoostDb, safe));
  // The Original side of A/B has no limiter: its level-matched gain never pushes peaks past 0 dBTP.
  const rawCap = measuredPeak === null ? 0 : -measuredPeak;
  const rawGainDb = i.levelMatch ? Math.min(gainDb, Math.max(rawCap, Math.min(gainDb, 0))) : 0;
  const peakBefore = measuredPeak === null ? null : measuredPeak + gainDb + Math.max(0, i.toneBoostDb);
  return {
    gainDb,
    rawGainDb,
    expectedOutputLufs: source === null ? null : source + gainDb,
    expectedPeakDbtp: peakBefore === null ? null : protecting ? Math.min(peakBefore, i.ceilingDbtp) : peakBefore,
    headroomLimited: i.normalize && (gainDb < wanted - 1e-9 || (i.mode === 'maxClean' && headroom === null)),
    limitingDb: peakBefore === null || !protecting ? 0 : Math.max(0, peakBefore - i.ceilingDbtp),
  };
}
