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
/** Maximum PCM channels the shared EQ state can process (7.1). */
export const EQ_MAX_CHANNELS = 8;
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

function writeBandCoeffs(b: EqBand, fs: number, out: Coeffs): Coeffs {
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
      b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
      break;
    case 'lowShelf': {
      const sq = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 - (A - 1) * cos + sq); b1 = 2 * A * (A - 1 - (A + 1) * cos); b2 = A * (A + 1 - (A - 1) * cos - sq);
      a0 = A + 1 + (A - 1) * cos + sq; a1 = -2 * (A - 1 + (A + 1) * cos); a2 = A + 1 + (A - 1) * cos - sq;
      break;
    }
    case 'highShelf': {
      const sq = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 + (A - 1) * cos + sq); b1 = -2 * A * (A - 1 + (A + 1) * cos); b2 = A * (A + 1 + (A - 1) * cos - sq);
      a0 = A + 1 - (A - 1) * cos + sq; a1 = 2 * (A - 1 - (A + 1) * cos); a2 = A + 1 - (A - 1) * cos - sq;
      break;
    }
    case 'lowCut':
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    default:
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  }
  out.b0 = b0 / a0;
  out.b1 = b1 / a0;
  out.b2 = b2 / a0;
  out.a1 = a1 / a0;
  out.a2 = a2 / a0;
  return out;
}

/** RBJ cookbook coefficients for one band. */
export function bandCoeffs(b: EqBand, fs: number): Coeffs {
  return writeBandCoeffs(b, fs, { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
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
  count: number;
  st: Float64Array; // [band][ch][s1,s2] flattened
  gain: number;
}

function makeCascade(): Cascade {
  return {
    c: Array.from({ length: EQ_ENGINE_MAX_BANDS }, () => ({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 })),
    count: 0,
    st: new Float64Array(EQ_ENGINE_MAX_BANDS * EQ_MAX_CHANNELS * 2),
    gain: 1,
  };
}

function resetCascade(k: Cascade): void {
  k.count = 0;
  k.gain = 1;
  k.st.fill(0);
}

function updateCascade(k: Cascade, bands: readonly EqBand[], preampDb: number, fs: number): void {
  let count = 0;
  for (let i = 0; i < bands.length && count < EQ_ENGINE_MAX_BANDS; i++) {
    const b = bands[i];
    if (bandIsEffective(b)) writeBandCoeffs(b, fs, k.c[count++]);
  }
  k.count = count;
  k.gain = Math.pow(10, preampDb / 20);
}

function runCascade(k: Cascade, frame: Float64Array, out: Float64Array): void {
  const st = k.st;
  if (frame.length > EQ_MAX_CHANNELS) throw new RangeError(`EQ supports up to ${EQ_MAX_CHANNELS} channels`);
  for (let ch = 0; ch < frame.length; ch++) {
    let x = frame[ch] * k.gain;
    for (let i = 0; i < k.count; i++) {
      const { b0, b1, b2, a1, a2 } = k.c[i];
      const o = (i * EQ_MAX_CHANNELS + ch) * 2;
      const y = b0 * x + st[o];
      st[o] = b1 * x - a1 * y + st[o + 1];
      st[o + 1] = b2 * x - a2 * y;
      x = y;
    }
    out[ch] = x;
  }
}

export class ParametricEq {
  private readonly fs: number;
  private a: Cascade = makeCascade();
  private b: Cascade = makeCascade();
  private fading = false;
  private t = 0;
  private readonly step: number;
  private active = false;
  private targetFlat = true;
  private readonly oa = new Float64Array(EQ_MAX_CHANNELS);
  private readonly ob = new Float64Array(EQ_MAX_CHANNELS);

  constructor(sampleRate: number) {
    this.fs = sampleRate;
    this.step = 1 / Math.max(1, FADE_SEC * sampleRate);
  }

  set(bands: readonly EqBand[], preampDb: number): void {
    const flat = eqIsFlat(bands, preampDb);
    if (!this.active && flat) return;
    if (!this.active) {
      resetCascade(this.a);
      this.active = true;
    }
    updateCascade(this.b, bands, Math.min(Math.max(preampDb, -24), 12), this.fs);
    const activeFloats = this.b.count * EQ_MAX_CHANNELS * 2;
    // Start from the running filters' state: seamless while a band is dragged.
    if (!this.fading) {
      for (let i = 0; i < activeFloats; i++) this.b.st[i] = this.a.st[i];
      this.fading = true;
      this.t = 0;
    }
    this.b.st.fill(0, activeFloats);
    this.targetFlat = flat;
  }

  snap(): void {
    if (!this.fading) return;
    const prev = this.a;
    this.a = this.b;
    this.b = prev;
    this.fading = false;
    if (this.targetFlat) {
      this.active = false;
      resetCascade(this.a);
    }
  }

  get isBypassed(): boolean {
    return !this.active;
  }

  processFrame(frame: Float64Array): void {
    if (!this.active) return;
    runCascade(this.a, frame, this.oa);
    if (!this.fading) {
      for (let ch = 0; ch < frame.length; ch++) frame[ch] = this.oa[ch];
      return;
    }
    runCascade(this.b, frame, this.ob);
    const t = this.t;
    for (let ch = 0; ch < frame.length; ch++) frame[ch] = this.oa[ch] + (this.ob[ch] - this.oa[ch]) * t;
    this.t += this.step;
    if (this.t >= 1) {
      const prev = this.a;
      this.a = this.b;
      this.b = prev;
      this.fading = false;
      if (this.targetFlat) {
        this.active = false;
        resetCascade(this.a);
      }
    }
  }
}
