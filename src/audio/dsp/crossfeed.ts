/**
 * Headphone crossfeed (bs2b — Bauer stereophonic-to-binaural): mixes a little of each
 * channel, low-passed, into the opposite ear with a gentle high-shelf cut on the direct path,
 * matching a pair of speakers at ±30° without colouring mono material (same design as
 * src-tauri/core/src/crossfeed.rs). Off = skipped (bit-exact); level changes
 * crossfade over 20 ms.
 */
export type CrossfeedLevel = 0 | 1 | 2 | 3;

export const CROSSFEED_LEVELS: { value: CrossfeedLevel; label: string; hint: string }[] = [
  { value: 0, label: 'Off', hint: 'Each ear hears only its own channel' },
  { value: 1, label: 'Light', hint: '650 Hz, 9.5 dB (Jan Meier): subtle, keeps the stage wide' },
  { value: 2, label: 'Medium', hint: '700 Hz, 6 dB (Chu Moy): speaker-like' },
  { value: 3, label: 'Strong', hint: '700 Hz, 4.5 dB (bs2b default): for hard-panned old stereo' },
];

const PARAMS: Record<number, [number, number] | null> = { 0: null, 1: [650, 9.5], 2: [700, 6], 3: [700, 4.5] };
const FADE_SEC = 0.02;

interface Bs2b {
  a0lo: number;
  b1lo: number;
  a0hi: number;
  a1hi: number;
  b1hi: number;
  lo: [number, number];
  hi: [number, number];
  asis: [number, number];
}

function emptyBs2b(): Bs2b {
  return { a0lo: 0, b1lo: 0, a0hi: 1, a1hi: 0, b1hi: 0, lo: [0, 0], hi: [0, 0], asis: [0, 0] };
}

function designInto(out: Bs2b, fcut: number, feedDb: number, fs: number, from: Bs2b | null): void {
  const gbLo = (feedDb * -5) / 6 - 3;
  const gbHi = feedDb / 6 - 3;
  const gLo = Math.pow(10, gbLo / 20);
  const gHi = 1 - Math.pow(10, gbHi / 20);
  const fcHi = fcut * Math.pow(2, (gbLo - 20 * Math.log10(gHi)) / 12);
  const g = 1 / (1 - gHi + gLo);
  let x = Math.exp((-2 * Math.PI * fcut) / fs);
  out.b1lo = x;
  out.a0lo = gLo * (1 - x) * g;
  x = Math.exp((-2 * Math.PI * fcHi) / fs);
  out.a0hi = (1 - gHi * (1 - x)) * g;
  out.a1hi = -x * g;
  out.b1hi = x;
  if (from && from !== out) {
    out.lo[0] = from.lo[0]; out.lo[1] = from.lo[1];
    out.hi[0] = from.hi[0]; out.hi[1] = from.hi[1];
    out.asis[0] = from.asis[0]; out.asis[1] = from.asis[1];
  } else if (!from) {
    out.lo[0] = out.lo[1] = 0;
    out.hi[0] = out.hi[1] = 0;
    out.asis[0] = out.asis[1] = 0;
  }
}

function step(c: Bs2b, l: number, r: number, out: Float64Array): void {
  c.lo[0] = c.a0lo * l + c.b1lo * c.lo[0];
  c.lo[1] = c.a0lo * r + c.b1lo * c.lo[1];
  c.hi[0] = c.a0hi * l + c.a1hi * c.asis[0] + c.b1hi * c.hi[0];
  c.hi[1] = c.a0hi * r + c.a1hi * c.asis[1] + c.b1hi * c.hi[1];
  c.asis[0] = l;
  c.asis[1] = r;
  out[0] = c.hi[0] + c.lo[1];
  out[1] = c.hi[1] + c.lo[0];
}

export class Crossfeed {
  private readonly fs: number;
  private readonly slotA: Bs2b = emptyBs2b();
  private readonly slotB: Bs2b = emptyBs2b();
  private cur: Bs2b | null = null;
  private next: Bs2b | null = null;
  private fading = false;
  private t = 0;
  private readonly stepT: number;
  private level: CrossfeedLevel = 0;
  private readonly a = new Float64Array(2);
  private readonly b = new Float64Array(2);

  constructor(sampleRate: number) {
    this.fs = sampleRate;
    this.stepT = 1 / Math.max(1, FADE_SEC * sampleRate);
  }

  set(level: CrossfeedLevel): void {
    if (level === this.level) return;
    this.level = level;
    const p = PARAMS[level];
    const from = this.fading ? this.next : this.cur;
    let next: Bs2b | null = null;
    if (p) {
      next = this.cur === this.slotA ? this.slotB : this.slotA;
      designInto(next, p[0], p[1], this.fs, from);
    }
    if (!this.fading && !this.cur && !next) return;
    this.next = next;
    if (!this.fading) {
      this.fading = true;
      this.t = 0;
    }
  }

  snap(): void {
    if (this.fading) {
      this.cur = this.next;
      this.fading = false;
    }
  }

  get isBypassed(): boolean {
    return !this.cur && !this.fading;
  }

  processFrame(frame: Float64Array): void {
    const l = frame[0];
    const r = frame[1];
    if (this.cur) step(this.cur, l, r, this.a);
    else {
      this.a[0] = l;
      this.a[1] = r;
    }
    if (!this.fading) {
      frame[0] = this.a[0];
      frame[1] = this.a[1];
      return;
    }
    if (this.next) step(this.next, l, r, this.b);
    else {
      this.b[0] = l;
      this.b[1] = r;
    }
    const t = this.t;
    frame[0] = this.a[0] + (this.b[0] - this.a[0]) * t;
    frame[1] = this.a[1] + (this.b[1] - this.a[1]) * t;
    this.t += this.stepT;
    if (this.t >= 1) {
      this.cur = this.next;
      this.fading = false;
    }
  }
}