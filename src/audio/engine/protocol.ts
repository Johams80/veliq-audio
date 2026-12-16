import type { OutputAnalysisFrame } from '../telemetry/outputAnalysis';
import type { CrossfeedLevel } from '../dsp/crossfeed';
import type { EqBand } from '../dsp/parametricEq';
import type { PreparedImpulse } from '../dsp/convolution';
import type { RingBuffers } from '../telemetry/ringBuffer';

export type AbMode = 'processed' | 'raw';

/** Main thread → engine worklet. */
export type EngineCommand =
  | {
      type: 'init';
      shared: boolean;
      meterRing: RingBuffers;
      spectrumRing: RingBuffers | null;
      state: ArrayBufferLike;
      config: EngineCoreConfig;
    }
  | { type: 'load'; channels: Float32Array[]; trackId: number; /** > 0: start now, crossfading out of the playing track. */ crossfadeSamples?: number }
  | { type: 'queueNext'; channels: Float32Array[]; trackId: number }
  | { type: 'clearNext' }
  | { type: 'queuedGain'; gainDb: number; rawGainDb: number }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; sample: number }
  | { type: 'loop'; a: number; b: number; enabled: boolean }
  | { type: 'ab'; mode: AbMode }
  | { type: 'volume'; db: number }
  | { type: 'limiter'; enabled: boolean; ceilingDbtp: number }
  | { type: 'fftSize'; size: number }
  /** Page hidden: skip the visualizer FFT on the audio thread (nothing is drawing it). */
  | { type: 'visible'; visible: boolean }
  | { type: 'outputAnalysis'; enabled: boolean }
  | { type: 'tone'; bassDb: number; trebleDb: number; balance: number }
  | { type: 'eq'; bands: EqBand[]; preampDb: number }
  | { type: 'convolution'; impulse: PreparedImpulse | null }
  | { type: 'convolutionState'; wet: number; enabled: boolean }
  | { type: 'crossfeed'; level: CrossfeedLevel }
  /** Processed-path gain (loudness normalization), dB. */
  | { type: 'gain'; db: number }
  /** Raw-path gain for level-matched A/B, dB. */
  | { type: 'rawGain'; db: number };

/** Engine worklet → main thread. */
export type EngineEvent =
  | { type: 'ready'; latency: LatencyBreakdown }
  /** Chain latency changed (look-ahead stage switched in or out). */
  | { type: 'latency'; latency: LatencyBreakdown }
  | { type: 'loaded'; trackId: number; frames: number; sourceChannels: number }
  | { type: 'ended' }
  | { type: 'gaplessAdvanced'; trackId: number }
  | { type: 'outputAnalysis'; frame: OutputAnalysisFrame }
  /** Audio-thread render timing, about every 0.5 s (diagnostics only). */
  | { type: 'diag'; calls: number; busyMs: number; maxMs: number; overruns: number; budgetMs: number; clock: 'performance' | 'date'; gapMaxMs: number; msgMaxMs: number; msgType: string }
  /** MessagePort fallback telemetry (only when SharedArrayBuffer is unavailable). */
  | { type: 'telemetry'; meters: Float32Array; frames: number; position: number; playing: boolean };

export interface EngineCoreConfig {
  sampleRate: number;
  crossfadeMs: number;
  declickMs: number;
  fftSize: number;
  hopFraction: number;
  analyzeSpectrum: boolean;
  limiter: {
    enabled: boolean;
    ceilingDbtp: number;
    lookaheadMs: number;
    releaseMs: number;
    oversample: number;
  };
}

export interface LatencyStage {
  stage: string;
  samples: number;
}

export interface LatencyBreakdown {
  stages: LatencyStage[];
  totalSamples: number;
}
