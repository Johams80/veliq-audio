/** Integer-sample delay (circular buffer). Delay 0 is a pass-through. */
export class DelayLine {
  private d: number;
  private readonly buf: Float32Array;
  private pos = 0;

  /** `capacity` (≥ delay) lets the delay be changed later without allocating. */
  constructor(delaySamples: number, capacity = delaySamples) {
    if (!Number.isInteger(delaySamples) || delaySamples < 0) throw new RangeError('delay must be a non-negative integer');
    this.d = delaySamples;
    this.buf = new Float32Array(Math.max(1, capacity, delaySamples));
  }

  get delay(): number {
    return this.d;
  }

  /** Change the delay (clears the line). Must not exceed the capacity given at construction. */
  setDelay(delaySamples: number): void {
    if (!Number.isInteger(delaySamples) || delaySamples < 0 || delaySamples > this.buf.length) throw new RangeError('delay out of range');
    this.d = delaySamples;
    this.reset();
  }

  /** Push one sample, return the sample from `delay` samples ago. */
  tick(x: number): number {
    if (this.d === 0) return x;
    const y = this.buf[this.pos];
    this.buf[this.pos] = x;
    this.pos = this.pos + 1 === this.d ? 0 : this.pos + 1;
    return y;
  }

  reset(): void {
    this.buf.fill(0);
    this.pos = 0;
  }
}
