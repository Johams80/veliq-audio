/**
 * Parametric equalizer: up to ten RBJ-cookbook biquads (bell, low/high shelf, low/high cut)
 * plus a pre-amp, Float64 state, transposed direct form II, minimum phase (no latency).
 * The same design as the native engine (src-tauri/core/src/eq.rs), kept identical by tests.
 *
 * Changes never click: a new setting is crossfaded in over 20 ms from the running filters
 * (starting from their state). With no effective band and a 0 dB pre-amp the stage is skipped,
 * so a flat EQ never alters a single sample.
 */
import { biquadResponseDb } from './toneControl';

export type EqBandKind = 'bell' | 'lowShelf' | 'highShelf' | 'lowCut' | 'highCut';

export interface EqBand {
  kind: EqBandKind;
  freq: number;
  gainDb: number;
  q: number;
  enabled: boolean;
}

/** Bands the user can add. */
export const EQ_MAX_BANDS = 10;
/** Bands the engine runs: the user's ten plus two for loudness compensation. */
export const EQ_ENGINE_MAX_BANDS = 12;
export const EQ_FREQ_MIN = 20;
export const EQ_FREQ_MAX = 20000;
export const EQ_GAIN_RANGE = 12;
export const EQ_Q_MIN = 0.1;
export const EQ_Q_MAX = 24;
const FADE_SEC = 0.02;

interface Coeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export function bandIsEffective(b: EqBand): boolean {
  return b.enabled && (b.kind === 'lowCut' || b.kind === 'highCut' || Math.abs(b.gainDb) > 1e-3);
}

export function eqIsFlat(bands: readonly EqBand[], preampDb: number): boolean {
  return Math.abs(preampDb) < 1e-6 && !bands.some(bandIsEffective);
}

/** RBJ cookbook coefficients for one band. */
export function bandCoeffs(b: EqBand, fs: number): Coeffs {
  const f = Math.min(Math.max(b.freq, 10), 0.45 * fs);
  const q = Math.min(Math.max(b.q, EQ_Q_MIN), EQ_Q_MAX);
  const w0 = (2 * Math.PI * f) / fs;
  const sin = Math.sin(w0);
  const cos = Math.cos(w0);
  const alpha = sin / (2 * q);
  const A = Math.pow(10, Math.min(Math.max(b.gainDb, -24), 24) / 40);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (b.kind) {
    case 'bell':
      [b0, b1, b2, a0, a1, a2] = [1 + alpha * A, -2 * cos, 1 - alpha * A, 1 + alpha / A, -2 * cos, 1 - alpha / A];
      break;
    case 'lowShelf': {
      const sq = 2 * Math.sqrt(A) * alpha;
      [b0, b1, b2] = [A * (A + 1 - (A - 1) * cos + sq), 2 * A * (A - 1 - (A + 1) * cos), A * (A + 1 - (A - 1) * cos - sq)];
      [a0, a1, a2] = [A + 1 + (A - 1) * cos + sq, -2 * (A - 1 + (A + 1) * cos), A + 1 + (A - 1) * cos - sq];
      break;
    }
    case 'highShelf': {
      const sq = 2 * Math.sqrt(A) * alpha;
      [b0, b1, b2] = [A * (A + 1 + (A - 1) * cos + sq), -2 * A * (A - 1 + (A + 1) * cos), A * (A + 1 + (A - 1) * cos - sq)];
      [a0, a1, a2] = [A + 1 - (A - 1) * cos + sq, 2 * (A - 1 - (A + 1) * cos), A + 1 - (A - 1) * cos - sq];
      break;
    }
    case 'lowCut':
      [b0, b1, b2, a0, a1, a2] = [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
      break;
    default:
      [b0, b1, b2, a0, a1, a2] = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Response of one band in dB at each frequency (for the UI curve). */
export function bandResponseDb(b: EqBand, freqs: readonly number[], fs = 96000): number[] {
  const c = bandCoeffs(b, fs);
  return freqs.map((f) => biquadResponseDb(c, f, fs));
}

/** Combined response of all effective bands plus the pre-amp, in dB. */
export function eqResponseDb(bands: readonly EqBand[], preampDb: number, freqs: readonly number[], fs = 96000): number[] {
  const out = freqs.map(() => preampDb);
  for (const b of bands) {
    if (!bandIsEffective(b)) continue;
    const r = bandResponseDb(b, freqs, fs);
    for (let i = 0; i < out.length; i++) out[i] += r[i];
  }
  return out;
}

/** Log-spaced frequency grid. */
export function logFreqs(n: number, lo = EQ_FREQ_MIN, hi = EQ_FREQ_MAX): number[] {
  return Array.from({ length: n }, (_, i) => lo * Math.pow(hi / lo, i / (n - 1)));
}

/**
 * Auto pre-amp: just enough cut that the EQ's peak boost does not raise the level anywhere
 * (so it adds no clipping and no limiting by itself). 0 dB when the EQ only cuts.
 */
export function autoPreampDb(bands: readonly EqBand[]): number {
  const peak = Math.max(0, ...eqResponseDb(bands, 0, logFreqs(240)));
  return -Math.round(peak * 10) / 10;
}

interface Cascade {
  c: Coeffs[];
  st: Float64Array; // [band][ch][s1,s2] flattened
  gain: number;
}

function buildCascade(bands: readonly EqBand[], preampDb: number, fs: number): Cascade {
  const c = bands.filter(bandIsEffective).slice(0, EQ_ENGINE_MAX_BANDS).map((b) => bandCoeffs(b, fs));
  return { c, st: new Float64Array(EQ_ENGINE_MAX_BANDS * 4), gain: Math.pow(10, preampDb / 20) };
}

const UNITY = (): Cascade => ({ c: [], st: new Float64Array(EQ_ENGINE_MAX_BANDS * 4), gain: 1 });

function runCascade(k: Cascade, frame: Float64Array, out: Float64Array): void {
  let l = frame[0] * k.gain;
  let r = frame[1] * k.gain;
  const st = k.st;
  for (let i = 0; i < k.c.length; i++) {
    const { b0, b1, b2, a1, a2 } = k.c[i];
    const o = i * 4;
    let y = b0 * l + st[o];
    st[o] = b1 * l - a1 * y + st[o + 1];
    st[o + 1] = b2 * l - a2 * y;
    l = y;
    y = b0 * r + st[o + 2];
    st[o + 2] = b1 * r - a1 * y + st[o + 3];
    st[o + 3] = b2 * r - a2 * y;
    r = y;
  }
  out[0] = l;
  out[1] = r;
}

export class ParametricEq {
  private readonly fs: number;
  private a: Cascade = UNITY();
  private b: Cascade = UNITY();
  private fading = false;
  private t = 0;
  private readonly step: number;
  private active = false;
  private targetFlat = true;
  private readonly oa = new Float64Array(2);
  private readonly ob = new Float64Array(2);

  constructor(sampleRate: number) {
    this.fs = sampleRate;
    this.step = 1 / Math.max(1, FADE_SEC * sampleRate);
  }

  set(bands: readonly EqBand[], preampDb: number): void {
    const flat = eqIsFlat(bands, preampDb);
    if (!this.active && flat) return;
    const next = buildCascade(bands, Math.min(Math.max(preampDb, -24), 12), this.fs);
    // Start from the running filters' state: seamless while a band is dragged.
    const from = this.fading ? this.b : this.a;
    next.st.set(from.st.subarray(0, next.c.length * 4));
    if (!this.active) {
      this.a = UNITY();
      this.active = true;
    }
    this.b = next;
    if (!this.fading) {
      this.fading = true;
      this.t = 0;
    }
    this.targetFlat = flat;
  }

  snap(): void {
    if (!this.fading) return;
    this.a = this.b;
    this.fading = false;
    if (this.targetFlat) {
      this.active = false;
      this.a = UNITY();
    }
  }

  get isBypassed(): boolean {
    return !this.active;
  }

  processFrame(frame: Float64Array): void {
    if (!this.active) return;
    runCascade(this.a, frame, this.oa);
    if (!this.fading) {
      frame[0] = this.oa[0];
      frame[1] = this.oa[1];
      return;
    }
    runCascade(this.b, frame, this.ob);
    const t = this.t;
    frame[0] = this.oa[0] + (this.ob[0] - this.oa[0]) * t;
    frame[1] = this.oa[1] + (this.ob[1] - this.oa[1]) * t;
    this.t += this.step;
    if (this.t >= 1) {
      this.a = this.b;
      this.fading = false;
      if (this.targetFlat) {
        this.active = false;
        this.a = UNITY();
      }
    }
  }
}
