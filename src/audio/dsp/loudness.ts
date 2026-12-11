import { measureTruePeak } from './oversampler';
import { gainToDb, powerToDb } from './units';

/**
 * ITU-R BS.1770-4 loudness (integrated, gated), EBU Tech 3342 loudness range,
 * sample/true peak, RMS and crest factor. Pure + synchronous: run it in a Worker.
 */
export interface LoudnessReport {
  integratedLufs: number;
  loudnessRangeLu: number;
  samplePeakDbfs: number;
  truePeakDbtp: number;
  rmsDbfs: number;
  crestFactorDb: number;
  durationSec: number;
}

export interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * K-weighting filter coefficients for any sample rate (stage 1 high-shelf,
 * stage 2 RLB high-pass), derived by bilinear transform of the BS.1770 analog
 * prototypes. At 48 kHz these reproduce the published coefficients.
 */
export function kWeighting(fs: number): [Biquad, Biquad] {
  // Stage 1: high shelf
  const f0 = 1681.974450955533;
  const G = 3.999843853973347;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / fs);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;
  const shelf: Biquad = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  // Stage 2: RLB high-pass
  const f1 = 38.13547087602444;
  const Q1 = 0.5003270373238773;
  const K1 = Math.tan((Math.PI * f1) / fs);
  const d = 1 + K1 / Q1 + K1 * K1;
  const hp: Biquad = {
    b0: 1,
    b1: -2,
    b2: 1,
    a1: (2 * (K1 * K1 - 1)) / d,
    a2: (1 - K1 / Q1 + K1 * K1) / d,
  };
  return [shelf, hp];
}

function filterInPlace(x: Float64Array, f: Biquad): void {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const yi = f.b0 * xi + f.b1 * x1 + f.b2 * x2 - f.a1 * y1 - f.a2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = yi;
    x[i] = yi;
  }
}

/** Channel weights for ≤ 5.1 layouts (L, R, C = 1.0; Ls, Rs = 1.41; LFE excluded). */
function channelWeight(index: number, channels: number): number {
  if (channels === 6) return [1, 1, 1, 0, 1.41, 1.41][index] ?? 1;
  return 1;
}

/** Mean-square of K-weighted blocks: one entry per gating block. */
function blockPowers(weighted: Float64Array[], fs: number, blockSec: number, overlap: number, channels: number): Float64Array {
  const block = Math.round(blockSec * fs);
  const step = Math.max(1, Math.round(block * (1 - overlap)));
  const len = weighted[0]?.length ?? 0;
  if (len < block) return new Float64Array(0);
  const count = Math.floor((len - block) / step) + 1;
  const out = new Float64Array(count);
  // Prefix sums of squares per channel for O(n) block energies.
  const prefix = weighted.map((ch) => {
    const p = new Float64Array(ch.length + 1);
    for (let i = 0; i < ch.length; i++) p[i + 1] = p[i] + ch[i] * ch[i];
    return p;
  });
  for (let j = 0; j < count; j++) {
    const s = j * step;
    let z = 0;
    for (let c = 0; c < channels; c++) {
      const p = prefix[c];
      z += channelWeight(c, channels) * ((p[s + block] - p[s]) / block);
    }
    out[j] = z;
  }
  return out;
}

const lufs = (power: number) => -0.691 + 10 * Math.log10(power);

function gatedMeanPower(powers: Float64Array, relativeGateLu: number): number {
  const abs: number[] = [];
  for (let i = 0; i < powers.length; i++) if (lufs(powers[i]) > -70) abs.push(powers[i]);
  if (abs.length === 0) return 0;
  const meanAbs = abs.reduce((a, b) => a + b, 0) / abs.length;
  const relGate = lufs(meanAbs) + relativeGateLu;
  const rel = abs.filter((p) => lufs(p) > relGate);
  if (rel.length === 0) return 0;
  return rel.reduce((a, b) => a + b, 0) / rel.length;
}

export function analyzeLoudness(channelsIn: Float32Array[], sampleRate: number, measuredPeakDbtp?: number): LoudnessReport {
  const channels = channelsIn.length;
  const length = channelsIn[0]?.length ?? 0;
  const [shelf, hp] = kWeighting(sampleRate);
  const weighted = channelsIn.map((ch) => {
    const x = Float64Array.from(ch);
    filterInPlace(x, shelf);
    filterInPlace(x, hp);
    return x;
  });

  // Integrated: 400 ms blocks, 75 % overlap, −70 LUFS absolute, −10 LU relative gate.
  const p400 = blockPowers(weighted, sampleRate, 0.4, 0.75, channels);
  const gated = gatedMeanPower(p400, -10);
  const integratedLufs = gated > 0 ? lufs(gated) : -Infinity;

  // LRA (EBU Tech 3342): 3 s short-term blocks, 10 Hz rate, −20 LU relative gate, 10th–95th percentile.
  const p3 = blockPowers(weighted, sampleRate, 3, 1 - 0.1 / 3, channels);
  const absLra: number[] = [];
  for (let i = 0; i < p3.length; i++) if (lufs(p3[i]) > -70) absLra.push(p3[i]);
  let loudnessRangeLu = 0;
  if (absLra.length > 1) {
    const mean = absLra.reduce((a, b) => a + b, 0) / absLra.length;
    const gate = lufs(mean) - 20;
    const vals = absLra.map(lufs).filter((v) => v > gate).sort((a, b) => a - b);
    if (vals.length > 1) {
      const pct = (q: number) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(q * (vals.length - 1))))];
      loudnessRangeLu = pct(0.95) - pct(0.1);
    }
  }

  let samplePeak = 0;
  let truePeak = 0;
  let sumSq = 0;
  for (const ch of channelsIn) {
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > samplePeak) samplePeak = a;
      sumSq += ch[i] * ch[i];
    }
    if (measuredPeakDbtp === undefined) truePeak = Math.max(truePeak, measureTruePeak(ch));
  }
  const rmsDbfs = powerToDb(sumSq / Math.max(1, length * channels));
  const samplePeakDbfs = gainToDb(samplePeak);
  // Crest factor = sample peak over RMS (a pure sine measures 3.01 dB).
  const crestFactorDb = samplePeakDbfs - rmsDbfs;

  return {
    integratedLufs,
    loudnessRangeLu,
    samplePeakDbfs,
    truePeakDbtp: measuredPeakDbtp ?? gainToDb(Math.max(truePeak, samplePeak)),
    rmsDbfs,
    crestFactorDb,
    durationSec: length / sampleRate,
  };
}

export interface QuickScan {
  truePeakDbtp: number;
  integratedLufs: number;
  samplePeakDbfs: number;
  /** Samples sitting at full scale in runs of ≥ 3 (likely hard clipping in the source). */
  clippedSamples: number;
  /** Number of distinct clipped runs. */
  clipEvents: number;
  durationSec: number;
}

/**
 * Fast pre-playback scan: gated integrated loudness (BS.1770-4), sample peak
 * and hard-clip detection, with oversampled true peak for safe gain staging.
 */
export function quickScan(channelsIn: Float32Array[], sampleRate: number): QuickScan {
  const channels = channelsIn.length;
  const length = channelsIn[0]?.length ?? 0;
  const [shelf, hp] = kWeighting(sampleRate);
  const weighted = channelsIn.map((ch) => {
    const x = Float64Array.from(ch);
    filterInPlace(x, shelf);
    filterInPlace(x, hp);
    return x;
  });
  const gated = gatedMeanPower(blockPowers(weighted, sampleRate, 0.4, 0.75, channels), -10);

  let peak = 0;
  let truePeak = 0;
  let clipped = 0;
  let events = 0;
  const FULL = 0.9999; // decoded float: clipped masters sit at (or a hair under) ±1.0
  for (const ch of channelsIn) {
    truePeak = Math.max(truePeak, measureTruePeak(ch));
    let run = 0;
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
      if (a >= FULL) run++;
      else {
        if (run >= 3) {
          clipped += run;
          events++;
        }
        run = 0;
      }
    }
    if (run >= 3) {
      clipped += run;
      events++;
    }
  }
  return {
    integratedLufs: gated > 0 ? lufs(gated) : -Infinity,
    samplePeakDbfs: gainToDb(peak),
    truePeakDbtp: gainToDb(Math.max(peak, truePeak)),
    clippedSamples: clipped,
    clipEvents: events,
    durationSec: length / sampleRate,
  };
}

/** Streaming K-weighting filter (one channel) for real-time loudness measurement. */
export class KWeightingFilter {
  private readonly f: [Biquad, Biquad];
  private s = new Float64Array(4);
  constructor(sampleRate: number) {
    this.f = kWeighting(sampleRate);
  }
  tick(x: number): number {
    const s = this.s;
    const [a, b] = this.f;
    const y1 = a.b0 * x + s[0];
    s[0] = a.b1 * x - a.a1 * y1 + s[1];
    s[1] = a.b2 * x - a.a2 * y1;
    const y2 = b.b0 * y1 + s[2];
    s[2] = b.b1 * y1 - b.a1 * y2 + s[3];
    s[3] = b.b2 * y1 - b.a2 * y2;
    return y2;
  }
}
