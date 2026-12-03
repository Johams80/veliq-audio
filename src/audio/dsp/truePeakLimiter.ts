import { TruePeakDetector } from './oversampler';
import { dbToGain } from './units';

export interface LimiterOptions {
  sampleRate: number;
  channels: number;
  ceilingDbtp: number;
  lookaheadMs: number;
  releaseMs: number;
  oversample?: number;
}

/**
 * Stereo-linked look-ahead true-peak limiter.
 *
 * 1. A 4× polyphase detector estimates the inter-sample peak of each incoming
 *    sample (all channels linked) → required gain r[n] = min(1, ceiling/peak).
 * 2. A sliding minimum over the look-ahead window L, followed by an L-tap box
 *    average, yields a gain curve that is ≤ r at every peak *and* ramps
 *    smoothly into it (no instantaneous gain steps → no added distortion).
 * 3. Release is a one-pole recovery that can only ever be slower (safer).
 * The audio is delayed by detectorDelay + L so the gain arrives on time.
 *
 * `enabled = false` keeps the identical delay but applies unity gain, so
 * toggling the limiter never changes chain latency (and therefore never
 * disturbs A/B alignment).
 */
export class TruePeakLimiter {
  readonly latencySamples: number;
  readonly channels: number;
  enabled = true;
  private ceiling: number;
  private readonly L: number;
  private readonly detectors: TruePeakDetector[];
  private readonly detectorDelay: number;
  // Audio delay lines (one per channel), length = latencySamples.
  private readonly audio: Float32Array[];
  private audioPos = 0;
  // Required-gain history for sliding min (monotonic deque over ring).
  private readonly req: Float64Array;
  private readonly dqIdx: Int32Array;
  private dqHead = 0;
  private dqTail = 0;
  private reqCount = 0;
  // Box average of the min-held curve.
  private readonly box: Float64Array;
  private boxPos = 0;
  private boxSum: number;
  private gain = 1;
  private readonly releaseCoef: number;
  /** Hold after each new reduction (≈ one 33 Hz cycle) so bass cycles aren't modulated. */
  private readonly holdSamples: number;
  private hold = 0;
  private sustain = 0;
  private readonly sustainCoef: number;
  /** Lowest gain applied since last read (for gain-reduction metering). */
  private minGainSinceRead = 1;

  constructor(opts: LimiterOptions) {
    this.channels = opts.channels;
    this.ceiling = dbToGain(opts.ceilingDbtp);
    this.L = Math.max(1, Math.round((opts.lookaheadMs / 1000) * opts.sampleRate));
    this.detectors = Array.from({ length: opts.channels }, () => new TruePeakDetector(opts.oversample ?? 4));
    this.detectorDelay = this.detectors[0].groupDelay;
    this.latencySamples = this.detectorDelay + this.L;
    this.audio = Array.from({ length: opts.channels }, () => new Float32Array(this.latencySamples));
    this.req = new Float64Array(this.L + 1).fill(1);
    this.dqIdx = new Int32Array(this.L + 2);
    this.box = new Float64Array(this.L + 1).fill(1);
    this.boxSum = this.L + 1;
    this.releaseCoef = 1 - Math.exp(-1 / ((opts.releaseMs / 1000) * opts.sampleRate));
    this.holdSamples = Math.round(0.03 * opts.sampleRate);
    this.sustainCoef = 1 - Math.exp(-1 / (0.4 * opts.sampleRate));
  }

  setCeilingDb(db: number): void {
    this.ceiling = dbToGain(db);
  }

  readGainReduction(): number {
    const g = this.minGainSinceRead;
    this.minGainSinceRead = 1;
    return g;
  }

  /**
   * Process one multichannel frame in place. `frame[c]` is the input sample for
   * channel c; on return it holds the delayed, limited output.
   */
  processFrame(frame: Float64Array): void {
    const C = this.channels;
    let peak = 0;
    for (let c = 0; c < C; c++) {
      const p = this.detectors[c].push(frame[c]);
      if (p > peak) peak = p;
    }
    const r = peak > this.ceiling ? this.ceiling / peak : 1;

    // Sliding minimum over the last L+1 required gains (monotonic deque).
    const cap = this.L + 1;
    const n = this.reqCount++;
    this.req[n % cap] = r;
    const dqCap = this.dqIdx.length;
    while (this.dqTail !== this.dqHead) {
      const lastSlot = (this.dqTail - 1 + dqCap) % dqCap;
      if (this.req[this.dqIdx[lastSlot] % cap] >= r) this.dqTail = lastSlot;
      else break;
    }
    this.dqIdx[this.dqTail] = n;
    this.dqTail = (this.dqTail + 1) % dqCap;
    while (this.dqIdx[this.dqHead] <= n - cap) this.dqHead = (this.dqHead + 1) % dqCap;
    const held = this.req[this.dqIdx[this.dqHead] % cap];

    // Box average over L+1 samples.
    this.boxSum += held - this.box[this.boxPos];
    this.box[this.boxPos] = held;
    this.boxPos = (this.boxPos + 1) % cap;
    const smooth = Math.min(1, this.boxSum / cap);

    // Release: fall instantly to the smoothed curve; then *hold* for ~one bass cycle
    // before recovering, and recover more slowly while reduction is sustained.
    // Without the hold, gain would rise and fall inside every 40–60 Hz cycle,
    // which modulates the bass and is heard as a rattle/fuzz on kicks.
    this.sustain += ((this.gain < 0.97 ? 1 : 0) - this.sustain) * this.sustainCoef;
    if (smooth <= this.gain) {
      this.gain = smooth;
      this.hold = this.holdSamples;
    } else if (this.hold > 0) this.hold--;
    else this.gain += (smooth - this.gain) * (this.releaseCoef / (1 + 2 * this.sustain));

    const g = this.enabled ? this.gain : 1;
    if (g < this.minGainSinceRead) this.minGainSinceRead = g;

    // Delay audio by detectorDelay + L and apply gain.
    const pos = this.audioPos;
    for (let c = 0; c < C; c++) {
      const line = this.audio[c];
      const delayed = line[pos];
      line[pos] = frame[c];
      frame[c] = delayed * g;
    }
    this.audioPos = pos + 1 === this.latencySamples ? 0 : pos + 1;
  }

  reset(): void {
    this.detectors.forEach((d) => d.reset());
    this.audio.forEach((a) => a.fill(0));
    this.req.fill(1);
    this.box.fill(1);
    this.boxSum = this.L + 1;
    this.dqHead = this.dqTail = 0;
    this.reqCount = 0;
    this.gain = 1;
    this.audioPos = 0;
    this.hold = 0;
    this.sustain = 0;
  }
}
