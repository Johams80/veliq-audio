import { describe, expect, it } from 'vitest';
import { diagnostics } from '../../src/audio/diagnostics/diagnostics';

describe('Diagnostics (measures only)', () => {
  it('turns worklet timing into load %, worst-call % and overrun counts', () => {
    diagnostics.reset();
    diagnostics.onWorklet({ calls: 100, busyMs: 145, maxMs: 3.2, overruns: 2, budgetMs: 2.9, clock: 'performance', gapMaxMs: 40, msgMaxMs: 30, msgType: 'load' });
    expect(diagnostics.snapshot().stalls).toBe(1);
    expect(diagnostics.snapshot().slowestCommand?.type).toBe('load');
    const s = diagnostics.snapshot();
    expect(s.loadPct).toBeCloseTo(50, 0);
    expect(s.worstCallPct).toBeCloseTo(110, 0);
    expect(s.overruns).toBe(2);
    expect(s.events.some((e) => e.kind === 'overrun')).toBe(true);
  });

  it('counts a dropout when the output clock falls behind real time, not on normal jitter', () => {
    let ctxTime = 0;
    let perfTime = 1000;
    const ctx = { state: 'running', sampleRate: 48000, baseLatency: 0.01, getOutputTimestamp: () => ({ contextTime: ctxTime, performanceTime: perfTime }) } as unknown as AudioContext;
    diagnostics.attach(ctx);
    diagnostics.reset();
    // 1 s of clean playback with ±3 ms jitter
    for (let i = 0; i < 4; i++) {
      ctxTime += 0.25;
      perfTime += 250 + (i % 2 ? 3 : -3);
      diagnostics.poll();
    }
    expect(diagnostics.snapshot().dropouts).toBe(0);
    // the device runs dry for 40 ms
    ctxTime += 0.25;
    perfTime += 290;
    diagnostics.poll();
    const s = diagnostics.snapshot();
    expect(s.dropouts).toBe(1);
    expect(s.lostMs).toBeGreaterThan(35);
    expect(s.lostMs).toBeLessThan(45);
    expect(diagnostics.report().includes('dropout')).toBe(true);
  });
});
