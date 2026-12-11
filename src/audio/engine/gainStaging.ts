/** BS.1770 gain-only normalization. The limiter remains a safety stage. */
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
  const wanted = !i.normalize ? 0 : i.mode === 'maxClean'
    ? headroom ?? 0
    : source === null ? 0 : i.targetLufs - source;
  const protecting = i.limiterOn !== false;
  // A sample peak cannot establish safe positive gain. Attenuation remains available.
  let safe = i.normalize ? Math.min(wanted, headroom ?? 0) : 0;
  // Target mode never moves a track away from the target: a quieter track whose own peaks are already
  // over the ceiling stays at 0 dB and the limiter (the safety net) holds those overs. With the limiter
  // off nothing else prevents clipping, so the overs are still cut.
  if (i.normalize && i.mode === 'target' && wanted > 0 && protecting) safe = Math.max(0, safe);
  const gainDb = Math.max(STAGING_LIMITS.maxCutDb, Math.min(STAGING_LIMITS.maxBoostDb, safe));
  const peakBefore = measuredPeak === null ? null : measuredPeak + gainDb + Math.max(0, i.toneBoostDb);
  return {
    gainDb,
    rawGainDb: i.levelMatch ? gainDb : 0,
    expectedOutputLufs: source === null ? null : source + gainDb,
    expectedPeakDbtp: peakBefore === null ? null : protecting ? Math.min(peakBefore, i.ceilingDbtp) : peakBefore,
    headroomLimited: i.normalize && (gainDb < wanted - 1e-9 || (i.mode === 'maxClean' && headroom === null)),
    limitingDb: peakBefore === null || !protecting ? 0 : Math.max(0, peakBefore - i.ceilingDbtp),
  };
}
