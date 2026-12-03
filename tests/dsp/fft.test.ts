import { describe, expect, it } from 'vitest';
import { FFT } from '../../src/audio/dsp/fft';
import { mulberry32 } from '../helpers/signals';

describe('FFT', () => {
  it('matches a naive DFT', () => {
    const n = 64;
    const r = mulberry32(7);
    const xr = Float64Array.from({ length: n }, () => r() - 0.5);
    const xi = Float64Array.from({ length: n }, () => r() - 0.5);
    const re = xr.slice();
    const im = xi.slice();
    new FFT(n).forward(re, im);
    for (let k = 0; k < n; k++) {
      let sr = 0;
      let si = 0;
      for (let t = 0; t < n; t++) {
        const a = (-2 * Math.PI * k * t) / n;
        sr += xr[t] * Math.cos(a) - xi[t] * Math.sin(a);
        si += xr[t] * Math.sin(a) + xi[t] * Math.cos(a);
      }
      expect(re[k]).toBeCloseTo(sr, 10);
      expect(im[k]).toBeCloseTo(si, 10);
    }
  });

  it('round-trips forward → inverse to machine precision', () => {
    const n = 8192;
    const r = mulberry32(3);
    const x = Float64Array.from({ length: n }, () => r() * 2 - 1);
    const re = x.slice();
    const im = new Float64Array(n);
    const f = new FFT(n);
    f.forward(re, im);
    f.inverse(re, im);
    let err = 0;
    for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(re[i] - x[i]), Math.abs(im[i]));
    expect(err).toBeLessThan(1e-12);
  });

  it('rejects non-power-of-two sizes', () => {
    expect(() => new FFT(1000)).toThrow();
  });
});
