import { describe, expect, it } from 'vitest';
import { autoPreampDb, bandCoeffs, eqIsFlat, eqResponseDb, logFreqs, ParametricEq, type EqBand } from '../../src/audio/dsp/parametricEq';
import { EQ_PRESETS } from '../../src/audio/dsp/eqPresets';
import { biquadResponseDb } from '../../src/audio/dsp/toneControl';

const FS = 48000;
const band = (kind: EqBand['kind'], freq: number, gainDb: number, q: number): EqBand => ({ kind, freq, gainDb, q, enabled: true });

function run(eq: ParametricEq, x: Float64Array): Float64Array {
  const y = new Float64Array(x.length);
  const fr = new Float64Array(2);
  for (let i = 0; i < x.length; i++) {
    fr[0] = fr[1] = x[i];
    eq.processFrame(fr);
    y[i] = fr[0];
  }
  return y;
}
const sine = (f: number, n: number, a: number) => Float64Array.from({ length: n }, (_, i) => a * Math.sin((2 * Math.PI * f * i) / FS));
const rmsDb = (x: Float64Array) => 10 * Math.log10(x.reduce((s, v) => s + v * v, 0) / x.length);

describe('Parametric EQ (same design as the native engine)', () => {
  it('bands have the textbook responses', () => {
    expect(biquadResponseDb(bandCoeffs(band('bell', 1000, 6, 1), FS), 1000, FS)).toBeCloseTo(6, 2);
    expect(Math.abs(biquadResponseDb(bandCoeffs(band('bell', 1000, 6, 1), FS), 100, FS))).toBeLessThan(0.2);
    expect(biquadResponseDb(bandCoeffs(band('lowShelf', 100, 5, 0.707), FS), 100, FS)).toBeCloseTo(2.5, 1);
    expect(biquadResponseDb(bandCoeffs(band('lowCut', 80, 0, Math.SQRT1_2), FS), 80, FS)).toBeCloseTo(-3.01, 1);
    expect(biquadResponseDb(bandCoeffs(band('lowCut', 80, 0, Math.SQRT1_2), FS), 20, FS)).toBeLessThan(-23);
    expect(biquadResponseDb(bandCoeffs(band('highCut', 12000, 0, Math.SQRT1_2), FS), 12000, FS)).toBeCloseTo(-3.01, 1);
  });

  it('a flat EQ is skipped and bit-exact', () => {
    const eq = new ParametricEq(FS);
    const bands = [band('bell', 1000, 0, 1), { ...band('lowCut', 80, 0, 0.7), enabled: false }];
    expect(eqIsFlat(bands, 0)).toBe(true);
    eq.set(bands, 0);
    expect(eq.isBypassed).toBe(true);
    const x = sine(997, 4800, 0.7);
    expect(Array.from(run(eq, x))).toEqual(Array.from(x));
  });

  it('processing matches the designed gain, pre-amp included', () => {
    const eq = new ParametricEq(FS);
    eq.set([band('bell', 1000, 6, 1)], -2);
    eq.snap();
    const x = sine(1000, 48000, 0.25);
    const y = run(eq, x);
    expect(rmsDb(y.subarray(24000)) - rmsDb(x.subarray(24000))).toBeCloseTo(4, 1);
  });

  it('changes are click-free and it returns to bypass', () => {
    const eq = new ParametricEq(FS);
    const x = sine(1000, 48000, 0.25);
    const y = new Float64Array(x.length);
    const fr = new Float64Array(2);
    const steps: [number, number][] = [
      [9600, 12],
      [19200, -12],
      [28800, 3],
      [38400, 0],
    ];
    let k = 0;
    for (let i = 0; i < x.length; i++) {
      if (k < steps.length && i === steps[k][0]) eq.set([band('bell', 1000, steps[k++][1], 1)], 0);
      fr[0] = fr[1] = x[i];
      eq.processFrame(fr);
      y[i] = fr[0];
    }
    let maxStep = 0;
    for (let i = 1; i < y.length; i++) maxStep = Math.max(maxStep, Math.abs(y[i] - y[i - 1]));
    expect(maxStep).toBeLessThan(0.15);
    expect(eq.isBypassed).toBe(true);
    expect(Array.from(y.subarray(40000))).toEqual(Array.from(x.subarray(40000)));
  });

  it('auto pre-amp cancels the peak boost exactly, and is 0 dB for cuts only', () => {
    const bands = [band('lowShelf', 100, 6, 0.71), band('bell', 3000, 3, 1)];
    const pre = autoPreampDb(bands);
    const peak = Math.max(...eqResponseDb(bands, pre, logFreqs(480)));
    expect(Math.abs(peak)).toBeLessThan(0.15);
    expect(autoPreampDb([band('bell', 3000, -4, 1)])).toBe(-0);
  });

  it('presets are sane: within range, at most 10 bands, every bass boost protected or gentle', () => {
    for (const p of EQ_PRESETS) {
      expect(p.bands.length).toBeLessThanOrEqual(10);
      for (const b of p.bands) {
        expect(Math.abs(b.gainDb)).toBeLessThanOrEqual(12);
        expect(b.freq).toBeGreaterThanOrEqual(18);
        expect(b.freq).toBeLessThanOrEqual(20000);
      }
      const peak = Math.max(0, ...eqResponseDb(p.bands, 0, logFreqs(240)));
      expect(peak).toBeLessThanOrEqual(6.5); // tasteful shapes, not loudness wars
    }
    expect(EQ_PRESETS.find((p) => p.id === 'flat')!.bands).toEqual([]);
  });
});
