import { KWeightingFilter } from '../dsp/loudness';

export interface OutputAnalysisFrame {
  sampleRate: number;
  frames: number;
  /** Mean K-weighted power summed across both output channels. */
  weightedPower: number;
  leftPower: number;
  rightPower: number;
  crossPower: number;
  peak: number;
  /** A contiguous window of actual interleaved output samples. */
  samples: Float32Array;
}

const SNAPSHOT_FRAMES = 512;

/** Render-thread tap. No sample buffers are allocated until a bounded packet is emitted. */
export class OutputAnalysisTap {
  private readonly leftFilter: KWeightingFilter;
  private readonly rightFilter: KWeightingFilter;
  private readonly packetFrames: number;
  private readonly samples = new Float32Array(SNAPSHOT_FRAMES * 2);
  private frames = 0;
  private weighted = 0;
  private left = 0;
  private right = 0;
  private cross = 0;
  private peak = 0;

  constructor(readonly sampleRate: number) {
    this.leftFilter = new KWeightingFilter(sampleRate);
    this.rightFilter = new KWeightingFilter(sampleRate);
    this.packetFrames = Math.max(1, Math.round(sampleRate / 30));
  }

  push(left: Float32Array, right: Float32Array, publish: (frame: OutputAnalysisFrame) => void): void {
    for (let i = 0; i < left.length; i++) {
      const l = left[i];
      const r = right[i];
      const a = this.leftFilter.tick(l);
      const b = this.rightFilter.tick(r);
      this.weighted += a * a + b * b;
      this.left += l * l;
      this.right += r * r;
      this.cross += l * r;
      this.peak = Math.max(this.peak, Math.abs(l), Math.abs(r));
      if (this.frames < SNAPSHOT_FRAMES) {
        const offset = this.frames * 2;
        this.samples[offset] = l;
        this.samples[offset + 1] = r;
      }
      if (++this.frames === this.packetFrames) {
        const frames = this.frames;
        publish({
          sampleRate: this.sampleRate,
          frames,
          weightedPower: this.weighted / frames,
          leftPower: this.left / frames,
          rightPower: this.right / frames,
          crossPower: this.cross / frames,
          peak: this.peak,
          samples: this.samples.slice(0, Math.min(frames, SNAPSHOT_FRAMES) * 2),
        });
        this.frames = this.weighted = this.left = this.right = this.cross = this.peak = 0;
      }
    }
  }
}
