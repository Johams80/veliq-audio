import { describe, expect, it } from 'vitest';
import { analyzeLoudness, kWeighting } from '../../src/audio/dsp/loudness';
import { dbToGain } from '../../src/audio/dsp/units';
import { sine } from '../helpers/signals';

describe('BS.1770-4 loudness', () => {
  it('reproduces the published 48 kHz K-weighting coefficients', () => {
    const [shelf, hp] = kWeighting(48000);
    expect(shelf.b0).toBeCloseTo(1.53512485958697, 7);
    expect(shelf.b1).toBeCloseTo(-2.69169618940638, 7);
    expect(shelf.b2).toBeCloseTo(1.19839281085285, 7);
    expect(shelf.a1).toBeCloseTo(-1.69065929318241, 7);
    expect(shelf.a2).toBeCloseTo(0.73248077421585, 7);
    expect(hp.a1).toBeCloseTo(-1.99004745483398, 7);
    expect(hp.a2).toBeCloseTo(0.99007225036621, 7);
  });

  it('a 0 dBFS 997 Hz sine in one channel of a stereo pair reads −3.01 LUFS (BS.1770 reference)', () => {
    const sr = 48000;
    const l = sine(sr * 5, 997, sr, 1);
    const r = new Float32Array(l.length);
    const rep = analyzeLoudness([l, r], sr);
    expect(rep.integratedLufs).toBeCloseTo(-3.01, 1);
  });

  it('a −20 dBFS stereo 1 kHz sine reads −20 LUFS at 44.1 kHz too', () => {
    const sr = 44100;
    const x = sine(sr * 4, 1000, sr, dbToGain(-20));
    const rep = analyzeLoudness([x, x], sr);
    expect(Math.abs(rep.integratedLufs - -20)).toBeLessThan(0.1);
    expect(rep.crestFactorDb).toBeCloseTo(3.01, 1);
    expect(rep.samplePeakDbfs).toBeCloseTo(-20, 2);
  });

  it('silence is gated out (−∞ LUFS)', () => {
    const z = new Float32Array(48000 * 3);
    expect(analyzeLoudness([z, z], 48000).integratedLufs).toBe(-Infinity);
  });

  it('loudness range reflects a 10 dB level step', () => {
    const sr = 48000;
    const a = sine(sr * 20, 1000, sr, dbToGain(-30));
    const b = sine(sr * 20, 1000, sr, dbToGain(-20));
    const x = new Float32Array(a.length + b.length);
    x.set(a);
    x.set(b, a.length);
    const lra = analyzeLoudness([x, x], sr).loudnessRangeLu;
    expect(lra).toBeGreaterThan(8);
    expect(lra).toBeLessThan(10.5);
  });
});
