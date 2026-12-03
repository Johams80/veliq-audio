/**
 * Listening tone controls: low shelf (bass), high shelf (treble) and balance.
 * RBJ cookbook shelving biquads, transposed direct form II, Float64 state.
 * At 0 dB / centre the stage is an exact pass-through (no filtering at all),
 * so a flat setting never alters the signal.
 */
export interface ToneSettings {
  bassDb: number;
  trebleDb: number;
  /** −1 = full left … 0 = centre … +1 = full right */
  balance: number;
}

export const TONE_FLAT: ToneSettings = { bassDb: 0, trebleDb: 0, balance: 0 };
export const BASS_HZ = 105;
export const TREBLE_HZ = 9000;

interface Coeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/** RBJ shelf with shelf slope S = 0.7 (gentle, musical). */
export function shelfCoeffs(kind: 'low' | 'high', fc: number, gainDb: number, fs: number, slope = 0.7): Coeffs {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * fc) / fs;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = (sin / 2) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
  const sq = 2 * Math.sqrt(A) * alpha;
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (kind === 'low') {
    b0 = A * (A + 1 - (A - 1) * cos + sq);
    b1 = 2 * A * (A - 1 - (A + 1) * cos);
    b2 = A * (A + 1 - (A - 1) * cos - sq);
    a0 = A + 1 + (A - 1) * cos + sq;
    a1 = -2 * (A - 1 + (A + 1) * cos);
    a2 = A + 1 + (A - 1) * cos - sq;
  } else {
    b0 = A * (A + 1 + (A - 1) * cos + sq);
    b1 = -2 * A * (A - 1 + (A + 1) * cos);
    b2 = A * (A + 1 + (A - 1) * cos - sq);
    a0 = A + 1 - (A - 1) * cos + sq;
    a1 = 2 * (A - 1 - (A + 1) * cos);
    a2 = A + 1 - (A - 1) * cos - sq;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Magnitude response (dB) of a biquad at frequency f — used by tests and UI curves. */
export function biquadResponseDb(c: Coeffs, f: number, fs: number): number {
  const w = (2 * Math.PI * f) / fs;
  const cr = Math.cos(w);
  const ci = -Math.sin(w);
  const c2r = Math.cos(2 * w);
  const c2i = -Math.sin(2 * w);
  const nr = c.b0 + c.b1 * cr + c.b2 * c2r;
  const ni = c.b1 * ci + c.b2 * c2i;
  const dr = 1 + c.a1 * cr + c.a2 * c2r;
  const di = c.a1 * ci + c.a2 * c2i;
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

class Biquad {
  c: Coeffs = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  private s1 = 0;
  private s2 = 0;
  tick(x: number): number {
    const { b0, b1, b2, a1, a2 } = this.c;
    const y = b0 * x + this.s1;
    this.s1 = b1 * x - a1 * y + this.s2;
    this.s2 = b2 * x - a2 * y;
    return y;
  }
  reset(): void {
    this.s1 = this.s2 = 0;
  }
}

export class ToneControl {
  private readonly fs: number;
  private readonly bass = [new Biquad(), new Biquad()];
  private readonly treble = [new Biquad(), new Biquad()];
  private bassOn = false;
  private trebleOn = false;
  private gL = 1;
  private gR = 1;

  constructor(sampleRate: number) {
    this.fs = sampleRate;
  }

  set(t: ToneSettings): void {
    const bass = Math.max(-12, Math.min(12, t.bassDb));
    const treble = Math.max(-12, Math.min(12, t.trebleDb));
    const bal = Math.max(-1, Math.min(1, t.balance));
    const wasBass = this.bassOn;
    const wasTreble = this.trebleOn;
    this.bassOn = Math.abs(bass) > 1e-3;
    this.trebleOn = Math.abs(treble) > 1e-3;
    const bc = shelfCoeffs('low', BASS_HZ, bass, this.fs);
    const tc = shelfCoeffs('high', TREBLE_HZ, treble, this.fs);
    for (const b of this.bass) {
      b.c = bc;
      if (!wasBass && this.bassOn) b.reset();
    }
    for (const b of this.treble) {
      b.c = tc;
      if (!wasTreble && this.trebleOn) b.reset();
    }
    // Linear balance law: centre keeps both channels at unity (no level drop).
    this.gL = bal > 0 ? 1 - bal : 1;
    this.gR = bal < 0 ? 1 + bal : 1;
  }

  get isFlat(): boolean {
    return !this.bassOn && !this.trebleOn && this.gL === 1 && this.gR === 1;
  }

  /** In-place stereo frame processing. */
  processFrame(frame: Float64Array): void {
    let l = frame[0];
    let r = frame[1];
    if (this.bassOn) {
      l = this.bass[0].tick(l);
      r = this.bass[1].tick(r);
    }
    if (this.trebleOn) {
      l = this.treble[0].tick(l);
      r = this.treble[1].tick(r);
    }
    frame[0] = l * this.gL;
    frame[1] = r * this.gR;
  }
}
