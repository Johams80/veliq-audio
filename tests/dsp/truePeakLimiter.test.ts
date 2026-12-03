import { describe, expect, it } from 'vitest';
import { measureTruePeak } from '../../src/audio/dsp/oversampler';
import { TruePeakLimiter } from '../../src/audio/dsp/truePeakLimiter';
import { dbToGain, gainToDb } from '../../src/audio/dsp/units';
import { denseTruePeak, errorDb, lowpass, sine, whiteNoise } from '../helpers/signals';

const SR = 48000;

function runLimiter(l: TruePeakLimiter, left: Float32Array, right: Float32Array = left) {
  const outL = new Float32Array(left.length);
  const outR = new Float32Array(left.length);
  const frame = new Float64Array(2);
  for (let i = 0; i < left.length; i++) {
    frame[0] = left[i];
    frame[1] = right[i];
    l.processFrame(frame);
    outL[i] = frame[0];
    outR[i] = frame[1];
  }
  return { outL, outR };
}

const make = (ceilingDbtp = -1, enabled = true) => {
  const l = new TruePeakLimiter({ sampleRate: SR, channels: 2, ceilingDbtp, lookaheadMs: 1.5, releaseMs: 80, oversample: 4 });
  l.enabled = enabled;
  return l;
};

/**
 * Classic inter-sample over: a sine at fs/4 with 45° phase has every sample at
 * ±A/√2, so sample peaks read −3 dB below the true (reconstructed) peak A.
 */
function interSampleOverSignal(n: number, truePeakDb: number): Float32Array {
  return sine(n, SR / 4, SR, dbToGain(truePeakDb), Math.PI / 4);
}

describe('True-Peak Limiter', () => {
  it('test signal really contains inter-sample overs (sample peak < 0 dBFS, true peak > 0 dBTP)', () => {
    const x = interSampleOverSignal(4800, +2);
    let sp = 0;
    for (const v of x) sp = Math.max(sp, Math.abs(v));
    expect(gainToDb(sp)).toBeLessThan(0);
    expect(gainToDb(denseTruePeak(x))).toBeGreaterThan(1.9);
  });

  for (const ceiling of [-1, -0.3, -3]) {
    it(`holds a ${ceiling} dBTP ceiling against inter-sample overs`, () => {
      const l = make(ceiling);
      const x = interSampleOverSignal(9600, +2);
      const { outL } = runLimiter(l, x);
      // Skip the initial look-ahead fill; measure the remainder with an independent 16× reconstruction.
      const tp = denseTruePeak(outL.subarray(l.latencySamples + 64));
      expect(gainToDb(tp)).toBeLessThanOrEqual(ceiling + 0.1);
    });
  }

  it('holds the ceiling on hot band-limited noise (content to 20 kHz, +3…+10 dBTP input)', () => {
    for (const hot of [3, 10]) {
      const raw = lowpass(whiteNoise(19200, 1, 42), 20000);
      const g = dbToGain(hot) / denseTruePeak(raw.subarray(200));
      const x = raw.map((v) => v * g);
      const { outL } = runLimiter(make(-1), x);
      expect(gainToDb(denseTruePeak(outL.subarray(400)))).toBeLessThanOrEqual(-1 + 0.2);
    }
  });

  it('pathological full-band clipped noise: no digital overs (sample peaks stay under the ceiling)', () => {
    // Energy above the BS.1770 4× detector passband (~20 kHz @ 48 kHz) cannot be fully seen by any
    // 4× meter; we assert the digital guarantee here and document the analog limit in capabilities.
    const x = whiteNoise(9600, 1.4, 42).map((v) => Math.max(-1, Math.min(1, v)));
    const { outL } = runLimiter(make(-1), x);
    let sp = 0;
    for (const v of outL) sp = Math.max(sp, Math.abs(v));
    expect(gainToDb(sp)).toBeLessThan(-1);
  });

  it('registers its look-ahead latency and is transparent below the ceiling', () => {
    const l = make(-1);
    expect(l.latencySamples).toBe(Math.round(0.0015 * SR) + 12); // look-ahead + detector group delay
    const x = sine(9600, 440, SR, dbToGain(-12));
    const { outL } = runLimiter(l, x);
    expect(errorDb(x.subarray(0, x.length - l.latencySamples), outL.subarray(l.latencySamples))).toBeLessThan(-120);
  });

  it('disabled = unity gain with identical latency (A/B alignment unaffected)', () => {
    const on = make(-1, true);
    const off = make(-1, false);
    expect(off.latencySamples).toBe(on.latencySamples);
    const x = interSampleOverSignal(4800, +2);
    const { outL } = runLimiter(off, x);
    expect(errorDb(x.subarray(0, x.length - off.latencySamples), outL.subarray(off.latencySamples))).toBe(-Infinity);
  });

  it('reports gain reduction for metering', () => {
    const l = make(-1);
    runLimiter(l, interSampleOverSignal(4800, +2));
    expect(gainToDb(l.readGainReduction())).toBeLessThan(-2.5);
  });

  it('measureTruePeak (4×) agrees with a dense 16× reference within 0.5 dB', () => {
    const x = interSampleOverSignal(4800, 0);
    expect(Math.abs(gainToDb(measureTruePeak(x)) - gainToDb(denseTruePeak(x)))).toBeLessThan(0.5);
  });
});

describe('True-peak limiter — no bass rattle', () => {
  it('holds gain through each bass cycle (low distortion on a 45 Hz sine 3 dB over the ceiling)', () => {
    const SR = 44100;
    const n = SR * 3;
    const f0 = 45;
    const lim = new TruePeakLimiter({ sampleRate: SR, channels: 2, ceilingDbtp: -0.3, lookaheadMs: 1.5, releaseMs: 80, oversample: 4 });
    const y = new Float32Array(n);
    const fr = new Float64Array(2);
    for (let i = 0; i < n; i++) {
      fr[0] = fr[1] = 1.4 * Math.sin((2 * Math.PI * f0 * i) / SR);
      lim.processFrame(fr);
      y[i] = fr[0];
    }
    const amp = (f: number) => {
      let re = 0;
      let im = 0;
      let ws = 0;
      for (let i = 0; i < SR; i++) {
        const t = SR + i;
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SR);
        re += y[t] * w * Math.cos((2 * Math.PI * f * t) / SR);
        im -= y[t] * w * Math.sin((2 * Math.PI * f * t) / SR);
        ws += w;
      }
      return (2 * Math.hypot(re, im)) / ws;
    };
    let h = 0;
    for (let k = 2; k <= 15; k++) h += amp(f0 * k) ** 2;
    const thdDb = 20 * Math.log10(Math.sqrt(h) / amp(f0));
    expect(thdDb).toBeLessThan(-65);
  });
});
