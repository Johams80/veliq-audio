import { describe, expect, it } from 'vitest';
import { FidelityMonitor, windowVerdict, type Fidelity } from '../../src/audio/engine/fidelity';

const win = (exactFrames: number, processedFrames = 0, ditheredFrames = 0) => ({ exactFrames, processedFrames, ditheredFrames });
const plain = { upsampled: false, converted: false };

describe('bit-perfect verification', () => {
  it('judges one telemetry window from the engine counters and the route', () => {
    expect(windowVerdict(win(0), plain)).toBe('idle');
    expect(windowVerdict(win(1470), plain)).toBe('bit-perfect');
    expect(windowVerdict(win(1400, 70), plain)).toBe('processed');
    expect(windowVerdict(win(1470, 0, 1470), plain)).toBe('processed');
    // an upsampled or converted track is never the file's own samples
    expect(windowVerdict(win(1470), { upsampled: true, converted: false })).toBe('processed');
    expect(windowVerdict(win(1470), { upsampled: false, converted: true })).toBe('processed');
  });

  it('claims bit-perfect only after it held for ~0.33 s and ignores silent windows', () => {
    const seen: [Fidelity, boolean][] = [];
    const m = new FidelityMonitor((f, d) => seen.push([f, d]));
    for (let i = 0; i < 9; i++) m.push(win(1470), plain);
    expect(seen).toEqual([]);
    m.push(win(1470), plain);
    expect(seen).toEqual([['bit-perfect', false]]);
    // pausing keeps the verdict
    for (let i = 0; i < 50; i++) m.push(win(0), plain);
    expect(seen).toHaveLength(1);
    // two processed windows (a seek ramp) do not flip it, three do
    m.push(win(0, 1470), plain);
    m.push(win(0, 1470), plain);
    m.push(win(1470), plain);
    expect(seen).toHaveLength(1);
    for (let i = 0; i < 3; i++) m.push(win(0, 1470, 1470), plain);
    expect(seen.at(-1)).toEqual(['processed', true]);
    m.reset();
    expect(seen.at(-1)).toEqual(['idle', false]);
  });
});
