import type { OutputAnalysisFrame } from './outputAnalysis';

export const MOMENTARY_SECONDS = 0.4;
export const SHORT_TERM_SECONDS = 3;

type Powers = Pick<OutputAnalysisFrame, 'weightedPower' | 'leftPower' | 'rightPower' | 'crossPower' | 'frames'>;

/** Maintains a short PCM-power history. Edge blocks are weighted by their overlap. */
export class OutputPowerHistory {
  private blocks: Powers[] = [];
  private sampleRate = 0;
  private totalFrames = 0;

  push(frame: OutputAnalysisFrame): void {
    if (this.sampleRate !== frame.sampleRate) {
      this.reset();
      this.sampleRate = frame.sampleRate;
    }
    const { frames, weightedPower, leftPower, rightPower, crossPower } = frame;
    this.blocks.push({ frames, weightedPower, leftPower, rightPower, crossPower });
    this.totalFrames += frames;
    while (this.totalFrames - this.blocks[0].frames >= SHORT_TERM_SECONDS * this.sampleRate) {
      this.totalFrames -= this.blocks.shift()!.frames;
    }
  }

  reset(): void {
    this.blocks = [];
    this.sampleRate = 0;
    this.totalFrames = 0;
  }

  average(seconds: number): Powers | null {
    const size = Math.round(seconds * this.sampleRate);
    // Audio packets are sized in integer samples. Allow rounding across a full window.
    if (!size || this.totalFrames + Math.ceil(seconds * 30) < size) return null;
    let remaining = Math.min(size, this.totalFrames);
    const sum = { frames: remaining, weightedPower: 0, leftPower: 0, rightPower: 0, crossPower: 0 };
    for (let i = this.blocks.length - 1; i >= 0 && remaining > 0; i--) {
      const block = this.blocks[i];
      const count = Math.min(remaining, block.frames);
      const weight = count / sum.frames;
      sum.weightedPower += block.weightedPower * weight;
      sum.leftPower += block.leftPower * weight;
      sum.rightPower += block.rightPower * weight;
      sum.crossPower += block.crossPower * weight;
      remaining -= count;
    }
    return sum;
  }
}

export function loudnessFromPower(power: number | undefined): number | null {
  return power && power > 0 ? -0.691 + 10 * Math.log10(power) : null;
}

export function stereoReadout(powers: Pick<Powers, 'leftPower' | 'rightPower' | 'crossPower'>) {
  const { leftPower: l, rightPower: r, crossPower: cross } = powers;
  const total = l + r;
  if (total < 1e-12) return { correlation: null, balanceDb: null, sideToMidDb: null };
  const denom = Math.sqrt(l * r);
  const correlation = denom > 1e-12 ? Math.max(-1, Math.min(1, cross / denom)) : null;
  const eps = 1e-12;
  return {
    correlation,
    balanceDb: 10 * Math.log10((r + eps) / (l + eps)),
    sideToMidDb: 10 * Math.log10((Math.max(0, total - 2 * cross) + eps) / (Math.max(0, total + 2 * cross) + eps)),
  };
}
