/** Deterministic test signals (seeded PRNG so failures are reproducible). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function whiteNoise(n: number, amp = 0.5, seed = 1): Float32Array {
  const r = mulberry32(seed);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = (r() * 2 - 1) * amp;
  return x;
}

export function sine(n: number, freq: number, sr: number, amp = 1, phase = 0): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr + phase);
  return x;
}

/** Reconstruction error in dB relative to the reference RMS. */
export function errorDb(ref: ArrayLike<number>, test: ArrayLike<number>, from = 0, to = ref.length): number {
  let e = 0;
  let s = 0;
  for (let i = from; i < to; i++) {
    const d = test[i] - ref[i];
    e += d * d;
    s += ref[i] * ref[i];
  }
  if (e === 0) return -Infinity;
  return 10 * Math.log10(e / s);
}

/** Reference true-peak via dense band-limited (windowed-sinc) reconstruction. */
export function denseTruePeak(x: ArrayLike<number>, factor = 16, halfTaps = 64): number {
  let peak = 0;
  for (let i = halfTaps; i < x.length - halfTaps; i++) {
    for (let p = 0; p < factor; p++) {
      const t = i + p / factor;
      let acc = 0;
      for (let k = i - halfTaps + 1; k <= i + halfTaps; k++) {
        const d = t - k;
        const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
        const w = 0.5 + 0.5 * Math.cos((Math.PI * d) / (halfTaps + 1));
        acc += x[k] * sinc * w;
      }
      const a = Math.abs(acc);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

/** Windowed-sinc (Blackman) FIR low-pass, for band-limited test material. */
export function lowpass(x: Float32Array, cutoffHz: number, sr = 48000, taps = 127): Float32Array {
  const h = new Float64Array(taps);
  const c = (taps - 1) / 2;
  const w0 = cutoffHz / sr;
  for (let i = 0; i < taps; i++) {
    const t = i - c;
    const sinc = t === 0 ? 2 * w0 : Math.sin(2 * Math.PI * w0 * t) / (Math.PI * t);
    h[i] = sinc * (0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1)));
  }
  const y = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    let a = 0;
    for (let k = 0; k < taps && k <= n; k++) a += h[k] * x[n - k];
    y[n] = a;
  }
  return y;
}
