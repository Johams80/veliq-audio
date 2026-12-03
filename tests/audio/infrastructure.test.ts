import { describe, expect, it } from 'vitest';
import { SIGNAL_CHAIN, buildLatency } from '../../src/audio/engine/latency';
import { RingReader, RingWriter, allocateRing } from '../../src/audio/telemetry/ringBuffer';
import { DelayLine } from '../../src/audio/dsp/delayLine';

describe('latency registry', () => {
  it('orders stages canonically with the True-Peak Limiter last', () => {
    expect(SIGNAL_CHAIN[SIGNAL_CHAIN.length - 1].id).toBe('truePeakLimiter');
    expect(SIGNAL_CHAIN.findIndex((s) => s.id === 'normalize')).toBeLessThan(SIGNAL_CHAIN.findIndex((s) => s.id === 'truePeakLimiter'));
    const b = buildLatency([
      { id: 'truePeakLimiter', samples: 78 },
      { id: 'tone', samples: 0 },
    ]);
    expect(b.stages.map((s) => s.samples)).toEqual([0, 78]);
    expect(b.totalSamples).toBe(78);
  });

  it('inactive stages contribute nothing', () => {
    expect(buildLatency([{ id: 'truePeakLimiter', samples: 78 }]).totalSamples).toBe(78);
  });
});

describe('SPSC telemetry ring', () => {
  for (const shared of [false, true]) {
    it(`delivers frames in order (${shared ? 'SharedArrayBuffer' : 'ArrayBuffer'})`, () => {
      const bufs = allocateRing(8, 4, shared && typeof SharedArrayBuffer !== 'undefined');
      const w = new RingWriter(bufs);
      const r = new RingReader(bufs);
      for (let i = 0; i < 5; i++) w.write([i, i, i, i]);
      const got: number[] = [];
      r.drain((f) => got.push(f[0]));
      expect(got).toEqual([0, 1, 2, 3, 4]);
      expect(r.drain(() => undefined)).toBe(0);
    });
  }

  it('skips ahead instead of blocking when the reader falls behind', () => {
    const bufs = allocateRing(4, 1, false);
    const w = new RingWriter(bufs);
    const r = new RingReader(bufs);
    for (let i = 0; i < 10; i++) w.write([i]);
    const got: number[] = [];
    r.drain((f) => got.push(f[0]));
    expect(got).toEqual([6, 7, 8, 9]);
  });
});

describe('DelayLine', () => {
  it('delays by exactly N samples; 0 is a pass-through', () => {
    const d = new DelayLine(3);
    expect([1, 2, 3, 4, 5].map((x) => d.tick(x))).toEqual([0, 0, 0, 1, 2]);
    expect(new DelayLine(0).tick(7)).toBe(7);
  });
});
