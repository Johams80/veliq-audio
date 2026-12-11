import { describe, expect, it } from 'vitest';
import { analyzeLoudness } from '../../src/audio/dsp/loudness';
import { loudnessFromPower, MOMENTARY_SECONDS, OutputPowerHistory, SHORT_TERM_SECONDS, stereoReadout } from '../../src/audio/telemetry/analysisReadouts';
import { OutputAnalysisTap, type OutputAnalysisFrame } from '../../src/audio/telemetry/outputAnalysis';

describe('output analysis', () => {
  const sampleRate = 48000;

  it('measures output samples as rendered and agrees with offline loudness for a steady signal', () => {
    const left = Float32Array.from({ length: 3 * sampleRate }, (_, i) => 0.25 * Math.sin(2 * Math.PI * 1000 * i / sampleRate));
    const right = left.map((sample) => -sample * 0.5);
    const tap = new OutputAnalysisTap(sampleRate);
    const history = new OutputPowerHistory();
    const frames: OutputAnalysisFrame[] = [];
    for (let offset = 0; offset < left.length; offset += 128) {
      tap.push(left.subarray(offset, offset + 128), right.subarray(offset, offset + 128), (frame) => {
        history.push(frame);
        frames.push(frame);
      });
    }
    expect(frames).toHaveLength(90);
    expect(frames[0].peak).toBe(0.25);
    expect(frames[0].samples[24]).toBe(left[12]);
    expect(frames[0].samples[25]).toBe(right[12]);
    const moments = history.average(MOMENTARY_SECONDS)!;
    const shortTerm = history.average(SHORT_TERM_SECONDS)!;
    expect(stereoReadout(moments).correlation).toBeCloseTo(-1, 8);
    expect(stereoReadout(moments).balanceDb).toBeCloseTo(-6.02, 2);
    expect(stereoReadout(moments).sideToMidDb).toBeCloseTo(9.54, 2);
    const offline = analyzeLoudness([left, right], sampleRate);
    expect(loudnessFromPower(moments.weightedPower)).toBeCloseTo(offline.integratedLufs, 1);
    expect(loudnessFromPower(shortTerm.weightedPower)).toBeCloseTo(offline.integratedLufs, 1);
  });

  it('weights fractional packets, clears the window on rate changes, and leaves silence undefined', () => {
    const history = new OutputPowerHistory();
    const packet = { sampleRate: 1000, frames: 150, weightedPower: 0, leftPower: 0, rightPower: 0, crossPower: 0, peak: 0, samples: new Float32Array() };
    history.push(packet);
    expect(history.average(MOMENTARY_SECONDS)).toBeNull();
    history.push({ ...packet, weightedPower: 3 });
    history.push({ ...packet, weightedPower: 1 });
    expect(history.average(MOMENTARY_SECONDS)?.weightedPower).toBe(1.5);
    expect(history.average(SHORT_TERM_SECONDS)).toBeNull();
    history.push({ ...packet, sampleRate: 2000 });
    expect(history.average(MOMENTARY_SECONDS)).toBeNull();
    expect(stereoReadout(packet).correlation).toBeNull();
    expect(loudnessFromPower(0)).toBeNull();
  });
});
