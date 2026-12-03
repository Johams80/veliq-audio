export type WindowType = 'hann' | 'blackman-harris';

/**
 * Periodic (DFT-even) windows. The periodic form is what makes overlap-add
 * sums flat; the symmetric form used for filter design is not.
 */
export function makeWindow(type: WindowType, size: number): Float64Array {
  const w = new Float64Array(size);
  const k = (2 * Math.PI) / size;
  for (let n = 0; n < size; n++) {
    if (type === 'hann') {
      w[n] = 0.5 - 0.5 * Math.cos(k * n);
    } else {
      // 4-term Blackman-Harris (−92 dB sidelobes)
      w[n] = 0.35875 - 0.48829 * Math.cos(k * n) + 0.14128 * Math.cos(2 * k * n) - 0.01168 * Math.cos(3 * k * n);
    }
  }
  return w;
}

/** Coherent gain Σw/N — used to calibrate spectrum magnitudes to dBFS. */
export function coherentGain(w: Float64Array): number {
  let s = 0;
  for (let i = 0; i < w.length; i++) s += w[i];
  return s / w.length;
}
