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

/** Leave room for the shelf above its midpoint at low render rates. */
export function shelfMidpoint(frequency: number, sampleRate: number): number {
  return Math.min(frequency, 0.45 * sampleRate);
}

/** RBJ shelf with shelf slope S = 0.7 (gentle, musical). */
export function shelfCoeffs(kind: 'low' | 'high', fc: number, gainDb: number, fs: number, slope = 0.7): Coeffs {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * shelfMidpoint(fc, fs)) / fs;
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
  seed(from?: Biquad): void {
    this.s1 = from?.s1 ?? 0;
    this.s2 = from?.s2 ?? 0;
  }
}

function sameTone(a: ToneSettings, b: ToneSettings): boolean {
  return a.bassDb === b.bassDb && a.trebleDb === b.trebleDb && a.balance === b.balance;
}

class ToneBank {
  private readonly bass = [new Biquad(), new Biquad()];
  private readonly treble = [new Biquad(), new Biquad()];
  settings = TONE_FLAT;
  flat = true;

  configure(settings: ToneSettings, sampleRate: number, from?: ToneBank): void {
    const bass = shelfCoeffs('low', BASS_HZ, settings.bassDb, sampleRate);
    const treble = shelfCoeffs('high', TREBLE_HZ, settings.trebleDb, sampleRate);
    const sameBass = from?.settings.bassDb === settings.bassDb;
    const sameTreble = sameBass && from?.settings.trebleDb === settings.trebleDb;
    for (let channel = 0; channel < 2; channel++) {
      this.bass[channel].c = bass;
      this.bass[channel].seed(sameBass ? from?.bass[channel] : undefined);
      this.treble[channel].c = treble;
      this.treble[channel].seed(sameTreble ? from?.treble[channel] : undefined);
    }
    this.settings = settings;
    this.flat = sameTone(settings, TONE_FLAT);
  }

  process(left: number, right: number, out: Float64Array): void {
    const { bassDb, trebleDb, balance } = this.settings;
    if (bassDb !== 0) {
      left = this.bass[0].tick(left);
      right = this.bass[1].tick(right);
    }
    if (trebleDb !== 0) {
      left = this.treble[0].tick(left);
      right = this.treble[1].tick(right);
    }
    out[0] = balance > 0 ? left * (1 - balance) : left;
    out[1] = balance < 0 ? right * (1 + balance) : right;
  }
}

export class ToneControl {
  private current = new ToneBank();
  private next = new ToneBank();
  private requested = TONE_FLAT;
  private remaining = 0;
  private readonly duration: number;
  private readonly scratch = new Float64Array(2);

  constructor(private readonly sampleRate: number) {
    this.duration = Math.max(1, Math.round(0.02 * sampleRate));
  }

  set(settings: ToneSettings): void {
    const normalized = {
      bassDb: Math.abs(settings.bassDb) > 1e-3 ? Math.max(-12, Math.min(12, settings.bassDb)) : 0,
      trebleDb: Math.abs(settings.trebleDb) > 1e-3 ? Math.max(-12, Math.min(12, settings.trebleDb)) : 0,
      balance: Math.max(-1, Math.min(1, settings.balance)),
    };
    if (sameTone(this.requested, normalized)) return;
    this.requested = normalized;
    if (this.remaining === 0) this.startTransition();
  }

  private startTransition(): void {
    if (sameTone(this.current.settings, this.requested)) return;
    this.next.configure(this.requested, this.sampleRate, this.current);
    this.remaining = this.duration;
  }

  /** Load known settings immediately when constructing an engine. */
  snap(): void {
    this.current.configure(this.requested, this.sampleRate);
    this.remaining = 0;
  }

  get isFlat(): boolean {
    return this.remaining === 0 && this.current.flat;
  }

  processFrame(frame: Float64Array): void {
    if (this.isFlat) return;
    const left = frame[0];
    const right = frame[1];
    this.current.process(left, right, frame);
    if (this.remaining === 0) return;

    this.next.process(left, right, this.scratch);
    const mix = (this.duration - this.remaining) / this.duration;
    frame[0] += (this.scratch[0] - frame[0]) * mix;
    frame[1] += (this.scratch[1] - frame[1]) * mix;
    if (--this.remaining === 0) {
      const previous = this.current;
      this.current = this.next;
      this.next = previous;
      this.startTransition();
    }
  }
}
