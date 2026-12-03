/**
 * Loudness normalization (BS.1770 measurement + arithmetic, no ML).
 *
 * Two modes:
 *  • 'maxClean': every song is raised (or, if it is over the ceiling, lowered)
 *    until its true peak sits exactly at the ceiling: as loud as the song can
 *    play with zero limiting. Loudness differs from song to song.
 *  • 'target': every song is brought to the LUFS target. When reaching it puts
 *    peaks over the ceiling, the true-peak limiter (4× oversampled, look-ahead)
 *    shaves them, up to `maxLimitingDb`; only a song that would need more than
 *    that stops short of the target. With the limiter off, a boost stops at the
 *    song's headroom (nothing else could stop it clipping).
 *
 *   source ──► volume ──► tone ──► normalize gain ──► true-peak limiter ──► output
 *
 * Level-matched A/B gives the Original path the same gain, so A/B compares
 * only what processing changed, not loudness.
 */
export type NormalizeMode = 'maxClean' | 'target';

export interface StagingInputs {
  mode: NormalizeMode;
  sourceLufs: number | null;
  /** Measured true peak (dBTP). Null until the full analysis has run. */
  truePeakDbtp: number | null;
  /** Sample peak from the fast pre-scan (dBFS); used with a safety margin until the true peak is known. */
  samplePeakDbfs: number | null;
  normalize: boolean;
  targetLufs: number;
  ceilingDbtp: number;
  /** Largest tone-control boost (dB, ≥ 0): a shelf boost can raise peaks by up to this much.
   *  It never lowers the normalize gain (that would turn the whole song down when only the bass
   *  or treble was raised); the true-peak limiter catches any peaks the boost pushes over. */
  toneBoostDb: number;
  levelMatch: boolean;
  /** Whether the true-peak limiter is on (Target mode may then push peaks into it). */
  limiterOn?: boolean;
}

export interface StagingResult {
  /** Normalize gain applied to the processed path, dB. */
  gainDb: number;
  /** Gain on the Original path for level-matched A/B, dB. */
  rawGainDb: number;
  /** Expected output loudness, LUFS, when known (before any tone change). */
  expectedOutputLufs: number | null;
  /** Expected output true peak, dBTP, when known: an upper bound that includes any tone boost. */
  expectedPeakDbtp: number | null;
  /** The target needed more than the allowed limiting (or, limiter off, more than the headroom); it plays below target. */
  headroomLimited: boolean;
  /** How far peaks are pushed over the ceiling, i.e. the most the limiter takes off (dB, ≥ 0). */
  limitingDb: number;
}

export const STAGING_LIMITS = {
  maxBoostDb: 18,
  maxCutDb: -24,
  /** Inter-sample peaks can exceed the sample peak; assume this much until the true peak is measured. */
  samplePeakMarginDb: 1,
  /** Most the limiter may take off the peaks to reach a Target (dB). */
  maxLimitingDb: 8,
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const finite = (v: number | null): v is number => v !== null && Number.isFinite(v);

export function computeGainStaging(i: StagingInputs): StagingResult {
  const peakKnown = finite(i.truePeakDbtp) ? i.truePeakDbtp : finite(i.samplePeakDbfs) ? i.samplePeakDbfs + STAGING_LIMITS.samplePeakMarginDb : null;
  const tone = Math.max(0, i.toneBoostDb);
  if (i.normalize && i.mode === 'maxClean') {
    if (peakKnown === null) return { gainDb: 0, rawGainDb: 0, expectedOutputLufs: finite(i.sourceLufs) ? i.sourceLufs : null, expectedPeakDbtp: null, headroomLimited: false, limitingDb: 0 };
    const want = i.ceilingDbtp - peakKnown;
    const gainDb = Math.round(clamp(want, STAGING_LIMITS.maxCutDb, STAGING_LIMITS.maxBoostDb) * 100) / 100;
    const peakBefore = peakKnown + gainDb + tone;
    return {
      gainDb,
      rawGainDb: i.levelMatch ? gainDb : 0,
      expectedOutputLufs: finite(i.sourceLufs) ? i.sourceLufs + gainDb : null,
      expectedPeakDbtp: i.limiterOn === false ? peakBefore : Math.min(peakBefore, i.ceilingDbtp),
      headroomLimited: false,
      // Flat tone: zero limiting. A tone boost may push peaks over by up to its own amount.
      limitingDb: i.limiterOn === false ? 0 : Math.max(0, Math.round((peakBefore - i.ceilingDbtp) * 10) / 10),
    };
  }
  if (!finite(i.sourceLufs)) {
    // Not measured yet: play untouched rather than guess.
    return { gainDb: 0, rawGainDb: 0, expectedOutputLufs: null, expectedPeakDbtp: null, headroomLimited: false, limitingDb: 0 };
  }
  const src = i.sourceLufs;
  const wanted = i.normalize ? i.targetLufs - src : 0;
  let gainDb = clamp(wanted, STAGING_LIMITS.maxCutDb, STAGING_LIMITS.maxBoostDb);
  let headroomLimited = wanted > STAGING_LIMITS.maxBoostDb + 1e-9;
  if (gainDb > 0) {
    if (peakKnown === null) {
      // No peak measurement at all: can't tell what a boost would do.
      gainDb = 0;
      headroomLimited = true;
    } else {
      const allowedOver = i.limiterOn === false ? 0 : STAGING_LIMITS.maxLimitingDb;
      const over = peakKnown + gainDb - i.ceilingDbtp; // tone excluded: see toneBoostDb
      if (over > allowedOver + 1e-9) {
        gainDb = Math.max(0, gainDb - (over - allowedOver));
        headroomLimited = true;
      }
    }
  }
  gainDb = Math.round(gainDb * 100) / 100;
  const peakBefore = peakKnown === null ? null : peakKnown + gainDb + tone;
  const limitingDb = peakBefore === null || i.limiterOn === false ? 0 : Math.max(0, Math.round((peakBefore - i.ceilingDbtp) * 10) / 10);
  return {
    gainDb,
    rawGainDb: i.normalize && i.levelMatch ? gainDb : 0,
    expectedOutputLufs: src + gainDb,
    // After the limiter, peaks sit at the ceiling at most.
    expectedPeakDbtp: peakBefore === null ? null : i.limiterOn === false ? peakBefore : Math.min(peakBefore, i.ceilingDbtp),
    headroomLimited,
    limitingDb,
  };
}
