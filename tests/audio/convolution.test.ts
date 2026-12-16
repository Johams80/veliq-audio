import { describe, expect, it } from 'vitest';
import { CONVOLUTION_PARTITION_SIZE, PartitionedConvolver, prepareImpulse } from '../../src/audio/dsp/convolution';

describe('partitioned FIR convolution', () => {
  it('reproduces a one-tap identity impulse after the declared hop latency', () => {
    const c = new PartitionedConvolver(48_000);
    c.setImpulse(prepareImpulse(Float32Array.of(1)));
    c.setWet(1);
    const left: number[] = [];
    for (let i = 0; i < 1600; i++) {
      const frame = Float64Array.of(i === 1200 ? 1 : 0, 0);
      c.process(frame); left.push(frame[0]!);
    }
    expect(left[1200 + CONVOLUTION_PARTITION_SIZE]).toBeCloseTo(1, 5);
    const active = left.filter((x) => Math.abs(x) > 1e-5);
    expect(active).toHaveLength(1);
    expect(active[0]).toBeCloseTo(1, 5);
  });

  it('convolves delayed taps and independent stereo responses', () => {
    const irL = new Float32Array(CONVOLUTION_PARTITION_SIZE + 1);
    const irR = new Float32Array(CONVOLUTION_PARTITION_SIZE + 1);
    irL[0] = 1; irL[CONVOLUTION_PARTITION_SIZE] = 0.5;
    irR[0] = 0.25; irR[CONVOLUTION_PARTITION_SIZE] = -0.5;
    const c = new PartitionedConvolver(48_000);
    c.setImpulse(prepareImpulse(irL, irR));
    c.setWet(1);
    const left: number[] = [], right: number[] = [];
    for (let i = 0; i < 1600; i++) {
      const frame = Float64Array.of(i === 1200 ? 1 : 0, i === 1200 ? 1 : 0);
      c.process(frame);
      left.push(frame[0]!); right.push(frame[1]!);
    }
    expect(left[1200 + 128]).toBeCloseTo(1, 5);
    expect(left[1200 + 256]).toBeCloseTo(0.5, 5);
    expect(right[1200 + 128]).toBeCloseTo(0.25, 5);
    expect(right[1200 + 256]).toBeCloseTo(-0.5, 5);
  });

  it('wet zero returns delayed dry samples', () => {
    const c = new PartitionedConvolver(48_000);
    c.setImpulse(prepareImpulse(Float32Array.of(2)));
    const samples: number[] = [];
    c.setWet(0);
    for (let i = 0; i < CONVOLUTION_PARTITION_SIZE * 11; i++) {
      const frame = Float64Array.of(i === 1200 ? 0.5 : 0, 0);
      c.process(frame); samples.push(frame[0]!);
    }
    expect(samples[1200 + CONVOLUTION_PARTITION_SIZE]).toBeCloseTo(0.5, 5);
  });
});
