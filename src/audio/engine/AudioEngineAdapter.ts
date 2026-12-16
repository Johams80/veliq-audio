import type { LibraryFile } from '../../platform/nativeFile';
import type { CueRegion } from '../io/cue';
import type { OutputAnalysisFrame } from '../telemetry/outputAnalysis';
import type { LoudnessReport, QuickScan } from '../dsp/loudness';
import type { WaveformPeaks } from '../dsp/waveformPeaks';
import type { TrackMetadata } from '../io/metadata';
import type { EqBand } from '../dsp/parametricEq';
import type { CrossfeedLevel } from '../dsp/crossfeed';
import type { ImpulseResponse } from '../dsp/convolution';
import type { AbMode, LatencyBreakdown } from './protocol';

export interface LoadedTrackInfo {
  id: number;
  fileName: string;
  fileSize: number;
  /** Tags and format facts (embedded picture bytes are stripped; see artworkUrl). */
  metadata: Omit<TrackMetadata, 'picture'>;
  /** Object URL of embedded cover art, or null. */
  artworkUrl: string | null;
  decodedRate: number;
  contextRate: number;
  resampledOnDecode: boolean;
  durationSec: number;
  frames: number;
  sourceChannels: number;
  /** Pre-playback scan (loudness, sample peak, clipping); null if it could not run in time. */
  scan: QuickScan | null;
  /** Measured peak of resampled PCM when a native gapless transition needs rate conversion. */
  playbackPeakDbtp?: number | null;
}

export interface AnalysisResult {
  trackId: number;
  loudness: LoudnessReport;
  peaks: WaveformPeaks;
}

/** Signal-path facts for Diagnostics. `null` means "not observable here". */
export interface SignalPath {
  sourceRate: number | null;
  contextRate: number | null;
  deviceRate: number | null;
  osMixer: 'shared' | 'exclusive' | 'unknown';
  baseLatencySec: number | null;
  outputLatencySec: number | null;
  chain: LatencyBreakdown | null;
  telemetry: 'shared-memory' | 'message-port' | 'native-ipc';
  spectrumSource: 'worklet-stft' | 'analyser-node' | 'native-stft';
}

/** Read side of the engine's high-rate telemetry (polled from rAF, never React state). */
export interface TelemetrySource {
  /** Delivers every unread meter frame (METER_STRIDE floats). */
  drainMeters(cb: (frame: Float32Array) => void): number;
  /** Delivers unread spectrum columns in dBFS. Returns columns delivered. */
  drainSpectrum(cb: (column: Float32Array, bins: number) => void): number;
  drainOutputAnalysis?(cb: (frame: OutputAnalysisFrame) => void): void;
  positionSamples(): number;
  sampleRate(): number;
  isPlaying(): boolean;
}

export interface GaplessAdvanceEvent {
  track: LoadedTrackInfo;
}

export interface EngineEvents {
  ended(): void;
  gaplessAdvanced(ev: GaplessAdvanceEvent): void;
  analysis(result: AnalysisResult): void;
  /**
   * Late quick scan: when playback started before the whole file was decoded (or the scan missed
   * the pre-playback timeout). `durationSec`/`frames` then give the exact length.
   */
  scan(result: { trackId: number; scan: QuickScan; durationSec?: number; frames?: number }): void;
  error(message: string): void;
  /** Processed-path latency changed; re-read signalPath(). */
  latency(): void;
}

export interface LoadOptions {
  /**
   * > 0: start the new track as soon as it is ready, crossfading out of the playing one over this many
   * seconds. The engine falls back to a plain load when nothing is sounding or the transition can't overlap.
   */
  crossfadeSec?: number;
  /**
   * Decode the whole file before playback starts. Needed only when the normalize gain must be known
   * from the first sample and no cached measurement exists; otherwise playback starts after the
   * first fraction of a second is decoded and the scan follows as a `scan` event.
   */
  fullDecode?: boolean;
  /** Play only this CUE sheet track of the file (sample-exact), with its own tags. */
  region?: CueRegion;
}

export interface AudioEngineAdapter {
  readonly kind: 'web-audio' | 'tauri-native';
  load(file: LibraryFile, opts?: LoadOptions): Promise<LoadedTrackInfo>;
  /** Pre-decode and queue the next track for sample-exact gapless playback; returns null when the stream must reopen. */
  preloadNext?(file: LibraryFile, opts?: { region?: CueRegion }): Promise<LoadedTrackInfo | null>;
  /** Set the next track’s normalization gains and arm its handoff if required by the adapter. */
  setQueuedNormalizeGains?(gainDb: number, rawGainDb: number): void;
  /** Drop any pre-queued next track. */
  clearQueued?(): void;
  play(): Promise<void>;
  pause(): void;
  seek(seconds: number): void;
  setLoop(aSec: number, bSec: number, enabled: boolean): void;
  setAb(mode: AbMode): void;
  setVolumeDb(db: number): void;
  setLimiter(enabled: boolean, ceilingDbtp: number): void;
  /** Output buffer requested from the browser, ms (0 = its 'playback' default). */
  readonly outputBuffer: number;
  /** Applies when the audio graph is next built (the store reloads the current track to apply it now). */
  setOutputBuffer(ms: number): void;
  setFftSize(size: number): void;
  setOutputAnalysis?(enabled: boolean): void;
  setSpectrumActive?(enabled: boolean): void;
  setTone(bassDb: number, trebleDb: number, balance: number): void;
  /** Parametric EQ: bands and pre-amp (an empty list with 0 dB = bypassed, bit-exact). */
  setEq(bands: EqBand[], preampDb: number): void;
  /** Headphone crossfeed: 0 off, 1 light, 2 medium, 3 strong. */
  setCrossfeed(level: CrossfeedLevel): void;
  /** FIR correction IR; null clears it. */
  setConvolution(impulse: ImpulseResponse | null, wet: number, enabled: boolean): void;
  /** Processed-path gain for loudness normalization, dB. */
  setNormalizeGainDb(db: number): void;
  /** Original-path gain for level-matched A/B, dB. */
  setRawGainDb(db: number): void;
  setSink(deviceId: string): Promise<void>;
  /** Native app only (macOS): exclusive (hog) access to the output device. */
  setExclusive?(on: boolean): Promise<void>;
  /** Native: upsample to the highest rate the output device supports. */
  setUpsample?(on: boolean): Promise<void>;
  /** Native app only: whether exclusive output is currently requested. */
  readonly exclusiveRequested?: boolean;
  telemetry(): TelemetrySource;
  signalPath(): SignalPath;
  /** Fallback spectrum source when shared telemetry is unavailable. */
  analyser(): AnalyserNode | null;
  on(events: Partial<EngineEvents>): () => void;
  dispose(): Promise<void>;
}
