import { describe, expect, it } from 'vitest';
import { PeakHoldMeter, VuBallistics, solveVuDynamics } from '../../src/audio/telemetry/meterBallistics';
import { resolveVuReferenceDbfs } from '../../src/audio/telemetry/vuReference';
import { ChannelMeterModel } from '../../src/audio/telemetry/meterModel';
import { dbToGain } from '../../src/audio/dsp/units';

const SR = 48000;
const BLOCK = 128;

/** Feed a sine's per-block rectified mean (as the engine computes it) into the VU. */
function feedSine(vu: VuBallistics, peakDbfs: number, seconds: number): number[] {
  const a = dbToGain(peakDbfs);
  const trace: number[] = [];
  let phase = 0;
  const w = (2 * Math.PI * 1000) / SR;
  for (let b = 0; b < (seconds * SR) / BLOCK; b++) {
    let s = 0;
    for (let i = 0; i < BLOCK; i++) s += Math.abs(a * Math.sin(phase + w * i));
    phase += w * BLOCK;
    vu.advance(s / BLOCK, BLOCK / SR);
    trace.push(vu.position);
  }
  return trace;
}

describe('Analog VU ballistics', () => {
  it('a sine with −18 dBFS peak reads 0 VU (calibration)', () => {
    const vu = new VuBallistics();
    feedSine(vu, -18, 2);
    expect(Math.abs(vu.vu)).toBeLessThan(0.05);
  });

  it('a −24 dBFS sine reads −6 VU', () => {
    const vu = new VuBallistics();
    feedSine(vu, -24, 2);
    expect(vu.vu).toBeCloseTo(-6, 1);
  });

  it('reaches 99 % of the reference deflection in 300 ms (±10 ms) with ~1.5 % overshoot', () => {
    const vu = new VuBallistics();
    const dt = 0.0005;
    let t = 0;
    let t99 = -1;
    let peak = 0;
    while (t < 1.5) {
      vu.advance(vu.reference, dt);
      t += dt;
      const frac = vu.position / vu.reference;
      if (t99 < 0 && frac >= 0.99) t99 = t;
      peak = Math.max(peak, frac);
    }
    expect(t99).toBeGreaterThan(0.29);
    expect(t99).toBeLessThan(0.31);
    expect(peak - 1).toBeGreaterThan(0.01);
    expect(peak - 1).toBeLessThan(0.02);
  });

  it('solveVuDynamics damping matches the requested overshoot', () => {
    const { zeta } = solveVuDynamics(0.3, 0.015);
    const os = Math.exp((-zeta * Math.PI) / Math.sqrt(1 - zeta * zeta));
    expect(os).toBeCloseTo(0.015, 6);
  });
});

describe('Peak meter', () => {
  it('holds the peak for the hold time, then decays', () => {
    const m = new PeakHoldMeter(1.5, 24, -60);
    m.update(-6, 0.01);
    for (let i = 0; i < 140; i++) m.update(-40, 0.01); // 1.4 s
    expect(m.value).toBe(-6);
    for (let i = 0; i < 50; i++) m.update(-40, 0.01); // 0.5 s more: 0.1 s hold + 0.4 s decay
    expect(m.value).toBeLessThan(-6);
    expect(m.value).toBeGreaterThan(-6 - 24 * 0.5);
  });

  it('latches the clip LED at 0 dBFS until reset', () => {
    const ch = new ChannelMeterModel();
    ch.consume(0.5, 0.1, 0.3, 0.003);
    expect(ch.clipped).toBe(false);
    ch.consume(1.0, 0.4, 0.6, 0.003);
    ch.consume(0.1, 0.01, 0.05, 0.003);
    expect(ch.clipped).toBe(true);
    ch.resetClip();
    expect(ch.clipped).toBe(false);
  });

  it('RMS of a steady full-scale sine settles at −3.01 dBFS', () => {
    const ch = new ChannelMeterModel();
    for (let i = 0; i < 1000; i++) ch.consume(1, 0.5, 2 / Math.PI, BLOCK / SR);
    expect(ch.rmsDb).toBeCloseTo(-3.01, 1);
  });
});

describe('VU reference', () => {
  it('re-calibrates without changing needle physics', () => {
    const vu = new VuBallistics();
    vu.setReferenceDbfs(-10);
    feedSine(vu, -10, 2);
    expect(Math.abs(vu.vu)).toBeLessThan(0.05);
    vu.setReferenceDbfs(-18); // same needle position, rescaled
    expect(vu.vu).toBeCloseTo(8, 1);
  });

  it('auto leaves 3 dB above the estimated playback level', () => {
    expect(resolveVuReferenceDbfs('auto', -10)).toBe(-7);
    expect(resolveVuReferenceDbfs('auto', -7.6)).toBe(-5);
    expect(resolveVuReferenceDbfs('auto', -4)).toBe(-1);
  });

  it('moves a hot signal out of the red with a higher reference', () => {
    const vu = new VuBallistics();
    vu.setReferenceDbfs(-10);
    feedSine(vu, -7, 2);
    expect(vu.vu).toBeCloseTo(3, 1);
    vu.setReferenceDbfs(-6);
    expect(vu.vu).toBeCloseTo(-1, 1);
  });

  it('bounds auto reference and applies fixed settings directly', () => {
    expect(resolveVuReferenceDbfs('auto', null)).toBe(-18);
    expect(resolveVuReferenceDbfs('auto', -40)).toBe(-24);
    expect(resolveVuReferenceDbfs('auto', -1)).toBe(0);
    expect(resolveVuReferenceDbfs(-18, -7.6)).toBe(-18);
    expect(resolveVuReferenceDbfs(0, -7.6)).toBe(0);
  });
});
