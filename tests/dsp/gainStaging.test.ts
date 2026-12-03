import { describe, expect, it } from 'vitest';
import { computeGainStaging, STAGING_LIMITS, type StagingInputs } from '../../src/audio/engine/gainStaging';

const base: StagingInputs = {
  mode: 'target',
  sourceLufs: -20,
  truePeakDbtp: -6,
  samplePeakDbfs: -6.5,
  normalize: true,
  targetLufs: -14,
  ceilingDbtp: -1,
  toneBoostDb: 0,
  levelMatch: true,
};

describe('Target mode (reaches the target; the limiter shaves the peaks)', () => {
  it('unmeasured track plays untouched', () => {
    const r = computeGainStaging({ ...base, sourceLufs: null });
    expect(r.gainDb).toBe(0);
    expect(r.rawGainDb).toBe(0);
    expect(r.expectedOutputLufs).toBeNull();
  });

  it('reaches the target with no limiting when the song has the headroom', () => {
    const r = computeGainStaging({ ...base, truePeakDbtp: -9 });
    expect(r.gainDb).toBe(6);
    expect(r.headroomLimited).toBe(false);
    expect(r.limitingDb).toBe(0);
    expect(r.expectedOutputLufs).toBe(-14);
    expect(r.expectedPeakDbtp).toBe(-3);
  });

  it('reaches the target past the headroom, the limiter taking the overs', () => {
    // the screenshot case: −15.6 LUFS, peaks near full scale, target −10
    const r = computeGainStaging({ ...base, sourceLufs: -15.6, truePeakDbtp: -0.5, targetLufs: -10, ceilingDbtp: -0.3 });
    expect(r.gainDb).toBe(5.6);
    expect(r.expectedOutputLufs).toBeCloseTo(-10, 9);
    expect(r.headroomLimited).toBe(false);
    expect(r.limitingDb).toBe(5.4);
    expect(r.expectedPeakDbtp).toBe(-0.3); // output peaks held at the ceiling
  });

  it('stops short only when the target would need more than the allowed limiting', () => {
    const r = computeGainStaging({ ...base, sourceLufs: -24, truePeakDbtp: -1, targetLufs: -8 }); // wants +16
    expect(r.gainDb).toBe(STAGING_LIMITS.maxLimitingDb); // −1 + 8 − (−1) = 8 dB of limiting
    expect(r.limitingDb).toBe(STAGING_LIMITS.maxLimitingDb);
    expect(r.headroomLimited).toBe(true);
  });

  it('with the limiter off, a boost stops at the headroom (nothing else prevents clipping)', () => {
    const r = computeGainStaging({ ...base, limiterOn: false, ceilingDbtp: 0, targetLufs: -8 });
    expect(r.gainDb).toBe(6); // −6 dBTP + 6 = 0
    expect(r.limitingDb).toBe(0);
    expect(r.headroomLimited).toBe(true);
  });

  it('turning down is always allowed', () => {
    const r = computeGainStaging({ ...base, sourceLufs: -7, truePeakDbtp: 0.8 });
    expect(r.gainDb).toBe(-7);
    expect(r.limitingDb).toBe(0);
  });

  it('a tone boost never lowers the gain; it shows as (at most) extra limiting', () => {
    const r = computeGainStaging({ ...base, truePeakDbtp: -9, toneBoostDb: 4 });
    expect(r.gainDb).toBe(6);
    expect(r.limitingDb).toBe(2); // −9 + 6 + 4 − (−1)
  });

  it('before the true peak is measured, uses the sample peak plus a margin', () => {
    const r = computeGainStaging({ ...base, sourceLufs: -24, targetLufs: -8, truePeakDbtp: null, samplePeakDbfs: -2 });
    // −2 + 1 margin → −1; allowed 8 dB over −1 → gain 8
    expect(r.gainDb).toBe(8);
  });

  it('with no peak measurement at all, does not boost', () => {
    const r = computeGainStaging({ ...base, truePeakDbtp: null, samplePeakDbfs: null });
    expect(r.gainDb).toBe(0);
    expect(r.headroomLimited).toBe(true);
  });

  it('normalize off: 0 dB on both paths', () => {
    const r = computeGainStaging({ ...base, normalize: false });
    expect(r.gainDb).toBe(0);
    expect(r.rawGainDb).toBe(0);
    expect(r.expectedOutputLufs).toBe(-20);
  });

  it('level-matched A/B gives the Original the same gain', () => {
    expect(computeGainStaging({ ...base, truePeakDbtp: -9 }).rawGainDb).toBe(6);
    expect(computeGainStaging({ ...base, truePeakDbtp: -9, levelMatch: false }).rawGainDb).toBe(0);
  });

  it('cuts are limited to the configured range', () => {
    expect(computeGainStaging({ ...base, sourceLufs: 20, truePeakDbtp: 0 }).gainDb).toBe(STAGING_LIMITS.maxCutDb);
  });
});

describe('Max clean (as loud as possible with zero limiting)', () => {
  const mc: StagingInputs = { ...base, mode: 'maxClean', ceilingDbtp: -0.3 };

  it('raises every song until its true peak sits exactly at the ceiling', () => {
    const r = computeGainStaging({ ...mc, truePeakDbtp: -6 });
    expect(r.gainDb).toBe(5.7);
    expect(r.expectedPeakDbtp).toBeCloseTo(-0.3, 9);
    expect(r.expectedOutputLufs).toBeCloseTo(-14.3, 9);
  });

  it('ignores the LUFS target: a hot master already near the ceiling is not turned down', () => {
    const r = computeGainStaging({ ...mc, sourceLufs: -6, truePeakDbtp: -0.5, targetLufs: -14 });
    expect(r.gainDb).toBe(0.2);
  });

  it('only turns a song down when its peaks are over the ceiling', () => {
    expect(computeGainStaging({ ...mc, truePeakDbtp: 1.5 }).gainDb).toBe(-1.8);
  });

  it('a tone boost does not turn the song down; the limiter takes any overs it causes', () => {
    const r = computeGainStaging({ ...mc, truePeakDbtp: -6, toneBoostDb: 3 });
    expect(r.gainDb).toBe(5.7); // same as with flat tone
    expect(r.limitingDb).toBe(3); // at most the boost
    expect(r.expectedPeakDbtp).toBeCloseTo(-0.3, 9); // held at the ceiling
    const off = computeGainStaging({ ...mc, truePeakDbtp: -6, toneBoostDb: 3, limiterOn: false });
    expect(off.limitingDb).toBe(0);
  });

  it('uses the sample peak plus a margin until the true peak is known', () => {
    const r = computeGainStaging({ ...mc, truePeakDbtp: null, samplePeakDbfs: -6 });
    expect(r.gainDb).toBeCloseTo(5.7 - STAGING_LIMITS.samplePeakMarginDb, 9);
  });

  it('does nothing without any peak measurement, or with normalize off', () => {
    expect(computeGainStaging({ ...mc, truePeakDbtp: null, samplePeakDbfs: null }).gainDb).toBe(0);
    expect(computeGainStaging({ ...mc, normalize: false }).gainDb).toBe(0);
  });

  it('works before the loudness is measured (only the peak is needed)', () => {
    expect(computeGainStaging({ ...mc, sourceLufs: null, truePeakDbtp: -3 }).gainDb).toBe(2.7);
  });

  it('level-matched A/B gives the Original the same gain', () => {
    expect(computeGainStaging({ ...mc, truePeakDbtp: -6 }).rawGainDb).toBe(5.7);
  });
});
