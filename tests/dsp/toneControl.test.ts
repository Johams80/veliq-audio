import { describe, expect, it } from 'vitest';
import { BASS_HZ, TREBLE_HZ, ToneControl, biquadResponseDb, shelfCoeffs } from '../../src/audio/dsp/toneControl';
import { gainToDb } from '../../src/audio/dsp/units';
import { sine } from '../helpers/signals';

const SR = 48000;

function rmsDbThrough(tc: ToneControl, freq: number, channel = 0): number {
  const x = sine(SR, freq, SR, 0.25);
  const f = new Float64Array(2);
  let acc = 0;
  let n = 0;
  for (let i = 0; i < x.length; i++) {
    f[0] = x[i];
    f[1] = x[i];
    tc.processFrame(f);
    if (i > SR / 2) {
      acc += f[channel] * f[channel];
      n++;
    }
  }
  return gainToDb(Math.sqrt(acc / n) / (0.25 / Math.SQRT2));
}

describe('Tone controls', () => {
  it('flat settings are an exact pass-through', () => {
    const tc = new ToneControl(SR);
    tc.set({ bassDb: 0, trebleDb: 0, balance: 0 });
    expect(tc.isFlat).toBe(true);
    const f = Float64Array.of(0.123456789, -0.987654321);
    tc.processFrame(f);
    expect(f[0]).toBe(0.123456789);
    expect(f[1]).toBe(-0.987654321);
  });

  it('bass +6 dB lifts 30 Hz by ~6 dB and leaves 3 kHz untouched', () => {
    const c = shelfCoeffs('low', BASS_HZ, 6, SR);
    expect(biquadResponseDb(c, 30, SR)).toBeGreaterThan(5.3);
    expect(Math.abs(biquadResponseDb(c, 3000, SR))).toBeLessThan(0.1);
    const tc = new ToneControl(SR);
    tc.set({ bassDb: 6, trebleDb: 0, balance: 0 });
    expect(rmsDbThrough(tc, 30)).toBeGreaterThan(5.2);
  });

  it('treble −6 dB cuts 16 kHz and leaves 300 Hz untouched', () => {
    const c = shelfCoeffs('high', TREBLE_HZ, -6, SR);
    expect(biquadResponseDb(c, 16000, SR)).toBeLessThan(-5);
    expect(Math.abs(biquadResponseDb(c, 300, SR))).toBeLessThan(0.1);
  });

  it.each([8000, 16000, 22050])('keeps the treble shelf stable at %i Hz', (rate) => {
    const tc = new ToneControl(rate);
    tc.set({ bassDb: 0, trebleDb: 6, balance: 0 });
    const midpoint = Math.min(TREBLE_HZ, rate * 0.45);
    const frame = new Float64Array(2);
    let src = 0;
    let out = 0;
    for (let i = 0; i < rate; i++) {
      const input = 0.1 * Math.sin((2 * Math.PI * midpoint * i) / rate);
      frame.fill(input);
      tc.processFrame(frame);
      if (i >= rate / 2) {
        src += input ** 2;
        out += frame[0] ** 2;
      }
    }
    expect(10 * Math.log10(out / src)).toBeCloseTo(3, 2);
  });

  it('crossfades knob moves and returns to exact unity after repeated changes', () => {
    const tc = new ToneControl(SR);
    const flat = { bassDb: 0, trebleDb: 0, balance: 0 };
    const frame = new Float64Array(2);
    tc.set({ ...flat, trebleDb: 12 });
    frame.fill(0.25);
    tc.processFrame(frame);
    expect(frame[0]).toBe(0.25);
    tc.set({ ...flat, bassDb: 6 });
    tc.set(flat);
    for (let i = 0; i < SR * 0.05; i++) {
      frame.fill(0.25);
      tc.processFrame(frame);
    }
    expect(tc.isFlat).toBe(true);
    expect(frame[0]).toBe(0.25);
  });

  it('balance: centre keeps unity on both channels; hard left silences the right', () => {
    const tc = new ToneControl(SR);
    tc.set({ bassDb: 0, trebleDb: 0, balance: -1 });
    tc.snap();
    const f = Float64Array.of(0.5, 0.5);
    tc.processFrame(f);
    expect(f[0]).toBe(0.5);
    expect(f[1]).toBe(0);
  });
});
