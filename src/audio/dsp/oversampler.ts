/**
 * Polyphase FIR interpolator used for true-peak (inter-sample) estimation,
 * in the spirit of ITU-R BS.1770-4 Annex 2 (4× oversampling, windowed-sinc).
 *
 * `push(x)` returns the maximum |value| of the sample `groupDelay` samples ago
 * and the `factor − 1` interpolated points between it and its predecessor.
 * The 96-tap Kaiser prototype is flat to ~20 kHz at 48 kHz; content above the
 * passband is under-read, as with any BS.1770 4× meter.
 */
export class TruePeakDetector {
  readonly factor: number;
  readonly tapsPerPhase: number;
  readonly groupDelay: number;
  private readonly phases: Float64Array[];
  private readonly hist: Float64Array;
  private pos = 0;

  constructor(factor = 4, tapsPerPhase = 24, kaiserBeta = 7) {
    this.factor = factor;
    this.tapsPerPhase = tapsPerPhase;
    this.groupDelay = tapsPerPhase / 2;
    const total = factor * tapsPerPhase;
    // Centre on an integer tap so phase 0 is the original sample and phases
    // 1..factor−1 land exactly at k/factor between samples (BS.1770 Annex 2 style).
    const center = total / 2;
    const proto = new Float64Array(total);
    for (let i = 0; i < total; i++) {
      const t = (i - center) / factor;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      // Kaiser taper: flat passband to ~20 kHz @ 48 kHz so near-Nyquist peaks are not under-read.
      const r = (i - center) / center;
      const w = besselI0(kaiserBeta * Math.sqrt(Math.max(0, 1 - r * r))) / besselI0(kaiserBeta);
      proto[i] = sinc * w;
    }
    this.phases = [];
    for (let p = 0; p < factor; p++) {
      const ph = new Float64Array(tapsPerPhase);
      let sum = 0;
      for (let k = 0; k < tapsPerPhase; k++) {
        ph[k] = proto[k * factor + p];
        sum += ph[k];
      }
      // Normalise each phase to unity DC gain.
      for (let k = 0; k < tapsPerPhase; k++) ph[k] /= sum;
      this.phases.push(ph);
    }
    this.hist = new Float64Array(tapsPerPhase * 2);
    this.pos = tapsPerPhase - 1;
  }

  push(x: number): number {
    const T = this.tapsPerPhase;
    // Mirrored history (length 2T) gives a contiguous window without modulo in the inner loop.
    const h = this.hist;
    this.pos = this.pos + 1 === T ? 0 : this.pos + 1;
    h[this.pos] = x;
    h[this.pos + T] = x;
    const base = this.pos + 1; // oldest sample of the window
    let peak = Math.abs(h[base + this.groupDelay]);
    // Phase 0 lands at integer groupDelay, already checked via h[base + groupDelay].
    if (this.factor === 4) {
      const p1 = this.phases[1];
      const p2 = this.phases[2];
      const p3 = this.phases[3];
      let a1 = 0;
      let a2 = 0;
      let a3 = 0;
      for (let k = 0; k < T; k++) {
        const v = h[base + k];
        a1 += p1[k] * v;
        a2 += p2[k] * v;
        a3 += p3[k] * v;
      }
      if (a1 < 0) a1 = -a1;
      if (a2 < 0) a2 = -a2;
      if (a3 < 0) a3 = -a3;
      if (a1 > peak) peak = a1;
      if (a2 > peak) peak = a2;
      if (a3 > peak) peak = a3;
      return peak;
    }
    for (let p = 1; p < this.factor; p++) {
      const ph = this.phases[p];
      let acc = 0;
      for (let k = 0; k < T; k++) acc += ph[k] * h[base + k];
      const a = acc < 0 ? -acc : acc;
      if (a > peak) peak = a;
    }
    return peak;
  }

  reset(): void {
    this.hist.fill(0);
    this.pos = this.tapsPerPhase - 1;
  }
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 32; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
  }
  return sum;
}

/** Offline true-peak of a whole buffer (dBTP linear value). */
export function measureTruePeak(samples: ArrayLike<number>, factor = 4): number {
  const det = new TruePeakDetector(factor);
  let peak = 0;
  const flush = det.tapsPerPhase;
  for (let i = 0; i < samples.length + flush; i++) {
    const p = det.push(i < samples.length ? samples[i] : 0);
    if (p > peak) peak = p;
  }
  return peak;
}
