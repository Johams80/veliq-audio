import { isNativeFile, type LibraryFile } from '../../platform/nativeFile';
import { withCueTags, type CueRegion } from '../io/cue';
import type { OutputAnalysisFrame } from '../telemetry/outputAnalysis';
/**
 * Native engine adapter (Tauri v2 shell). The Rust engine in src-tauri does the
 * decoding, processing and output on the OS real-time audio thread; this class
 * only sends commands and turns telemetry events back into the same shapes the
 * UI already reads from the web engine.
 *
 * macOS: CoreAudio, with exclusive (hog) mode and the device switched to each
 * track's own sample rate. Other desktop platforms get shared-mode output
 * through the same code (reported as such). There is no fallback to fake
 * playback: if the native engine fails, the error is shown.
 */
import type { EqBand } from '../dsp/parametricEq';
import type { CrossfeedLevel } from '../dsp/crossfeed';
import type { ImpulseResponse } from '../dsp/convolution';
import { CONVOLUTION_PARTITION_SIZE } from '../dsp/convolution';
import { APP_CONFIG } from '../../config/app.config';
import type { QuickScan } from '../dsp/loudness';
import type { WaveformPeaks } from '../dsp/waveformPeaks';
import { sniffMetadata } from '../io/decode';
import { diagnostics } from '../diagnostics/diagnostics';
import { invoke, isTauri, listen, nativeOutput, setNativeOutput, type NativeOutputInfo } from '../../platform/tauri';
import { useFidelityStore } from '../../state/fidelity.store';
import { FidelityMonitor } from './fidelity';
import { loadPersisted, savePersisted } from '../../state/persist';
import type { AnalysisResult, AudioEngineAdapter, EngineEvents, LoadedTrackInfo, LoadOptions, SignalPath, TelemetrySource } from './AudioEngineAdapter';
import { buildLatency } from './latency';
import type { AbMode, LatencyBreakdown } from './protocol';

const WAVEFORM_BUCKETS = 4096;

/** CUE region request headers (CUE frames, 1/75 s). */
function regionHeaders(region: CueRegion | undefined): Record<string, string> {
  if (!region) return {};
  return { 'x-region-start': String(region.start), ...(region.end !== null ? { 'x-region-end': String(region.end) } : {}) };
}

/** The load request body: the UTF-8 path of a file on disk, or a browser File's bytes. */
async function trackBody(file: LibraryFile): Promise<{ body: Uint8Array; source: Record<string, string> }> {
  if (isNativeFile(file)) return { body: new TextEncoder().encode(file.nativePath), source: { 'x-source': 'path' } };
  return { body: new Uint8Array(await file.arrayBuffer()), source: {} };
}

const isDsd = (m: { container: string }) => m.container === 'dsf' || m.container === 'dff';
const MAX_QUEUED_METERS = 64;
const MAX_QUEUED_COLUMNS = 8;

interface LoadReply {
  trackId: number;
  sampleRate: number;
  channels: number;
  frames: number;
  durationSec: number;
  bitDepth: number | null;
  codec: string;
  /** Null while the rest of the file is still decoding (it arrives with `veliq://decoded`). */
  scan: ScanReply | null;
  waveform: number[][];
  waveformBuckets: number;
  /** False when playback started before the whole file was decoded (frames/duration are the header's estimate). */
  complete: boolean;
  output: NativeOutputInfo;
}

interface ScanReply {
  truePeakDbtp: number | null;
  integratedLufs: number | null;
  samplePeakDbfs: number;
  clippedSamples: number;
  clipEvents: number;
  durationSec: number;
}

/** The rest of a progressively decoded track: exact length, pre-scan, waveform. */
interface DecodedEvent {
  trackId: number;
  frames: number;
  durationSec: number;
  scan: ScanReply;
  waveform: number[][];
  waveformBuckets: number;
  error: string | null;
}

const toQuickScan = (s: ScanReply): QuickScan => ({
  truePeakDbtp: s.truePeakDbtp ?? -Infinity,
  integratedLufs: s.integratedLufs ?? -Infinity,
  samplePeakDbfs: s.samplePeakDbfs,
  clippedSamples: s.clippedSamples,
  clipEvents: s.clipEvents,
  durationSec: s.durationSec,
});

interface PreloadReply {
  queued: boolean;
  track: LoadReply | null;
}

interface TelemetryEvent {
  meter: number[];
  spectrum: number[] | null;
  outputAnalysis?: (Omit<OutputAnalysisFrame, 'samples'> & { samples: number[] }) | null;
  position: number;
  playing: boolean;
  ended: number;
  gaplessTrackId: number | null;
  latencySamples: number | null;
  overruns: number;
  worstCallbackRatio: number;
  /** Bit-exactness accounting since the last event (frames). */
  exactFrames?: number;
  processedFrames?: number;
  ditheredFrames?: number;
}

interface AnalysisEvent {
  trackId: number;
  integratedLufs: number | null;
  loudnessRangeLu: number;
  samplePeakDbfs: number;
  truePeakDbtp: number;
  rmsDbfs: number;
  crestFactorDb: number;
  durationSec: number;
}

type EngineCmd =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'clearNext'; generation: number; throughTrackId: number }
  | { type: 'queuedGain'; trackId: number; gainDb: number; rawGainDb: number }
  | { type: 'seek'; sample: number }
  | { type: 'loop'; a: number; b: number; enabled: boolean }
  | { type: 'ab'; mode: AbMode }
  | { type: 'outputAnalysis'; enabled: boolean }
  | { type: 'tone'; bassDb: number; trebleDb: number; balance: number }
  | { type: 'eq'; bands: EqBand[]; preampDb: number }
  | { type: 'crossfeed'; level: CrossfeedLevel }
  | { type: 'convolution'; left: number[] | null; right: number[] | null; sampleRate: number; wet: number; enabled: boolean }
  | { type: 'convolutionWet'; wet: number; enabled: boolean }
  | { type: 'gain'; db: number }
  | { type: 'rawGain'; db: number }
  | { type: 'limiter'; enabled: boolean; ceilingDbtp: number }
  | { type: 'visible'; visible: boolean }
  | { type: 'fftSize'; size: number };

interface NativePrefs {
  /** Output device name, or null to follow the system default. */
  device: string | null;
  exclusive: boolean;
  bufferMs: number;
  /** Upsample to the highest rate the device supports. */
  upsample?: boolean;
}

/** Limiter look-ahead, computed exactly as the Rust engine does (detector group delay + look-ahead). */
function limiterLatency(sampleRate: number): number {
  const L = APP_CONFIG.audio.limiter;
  return 12 + Math.max(1, Math.round((L.lookaheadMs / 1000) * sampleRate));
}

const PREFS_KEY = 'output.native.v2';
/** v2 keeps exclusive and upsampling from v1 but not a fixed device: devices picked while
 *  route following was broken (before v2) left VELIQ stuck on the speakers. */
function loadPrefs(): NativePrefs {
  const v2 = loadPersisted<NativePrefs | null>(PREFS_KEY, null);
  if (v2) return v2;
  const v1 = loadPersisted<NativePrefs>('output.native.v1', { device: null, exclusive: false, bufferMs: 0 });
  return { ...v1, device: null };
}

interface PreparedTrack {
  info: LoadedTrackInfo;
  peaks: WaveformPeaks;
  analysis: AnalysisResult | null;
  armed: boolean;
}

export class TauriNativeAdapter implements AudioEngineAdapter {
  readonly kind = 'tauri-native' as const;

  /** The native engine is used whenever VELIQ runs inside its Tauri shell. */
  static isAvailable(): boolean {
    return isTauri();
  }

  private listeners: Partial<EngineEvents>[] = [];
  private unlisten: (() => void)[] = [];
  private prefs: NativePrefs = loadPrefs();
  private info: NativeOutputInfo | null = null;
  private outputAnalysis = false;
  private spectrumActive = false;
  private loadSeq = 0;
  private generation = 0;
  private analysisFrames: OutputAnalysisFrame[] = [];
  private meters: Float32Array[] = [];
  private columns: Float32Array[] = [];
  private pos = 0;
  private playing = false;
  /** Measured bit-perfect verdict, published to the UI only when it changes. */
  private fidelity = new FidelityMonitor((fidelity, dithered) => useFidelityStore.setState({ fidelity, dithered }));
  private seq = 0;
  private current: { id: number; peaks: WaveformPeaks; sourceRate: number; dsd?: boolean } | null = null;
  private convolutionSource: ImpulseResponse | null = null;
  private convolutionEnabled = false;
  private preloadSeq = 0;
  private queued: PreparedTrack | null = null;
  private canceled: PreparedTrack | null = null;
  private preparing: { id: number; analysis: AnalysisEvent | null } | null = null;
  /** `veliq://decoded` events that arrived before their load reply (short files decode that fast). */
  private earlyDecoded = new Map<number, DecodedEvent>();
  private artworkUrl: string | null = null;
  private limiterOn: boolean = APP_CONFIG.audio.limiter.defaultEnabled;
  private latencySamples: number | null = null;
  private ready: Promise<void>;

  constructor() {
    this.ready = this.init();
  }

  private async init(): Promise<void> {
    this.unlisten.push(await listen<TelemetryEvent>('veliq://telemetry', (t) => this.onTelemetry(t)));
    this.unlisten.push(await listen<AnalysisEvent>('veliq://analysis', (a) => this.onAnalysis(a)));
    this.unlisten.push(await listen<DecodedEvent>('veliq://decoded', (d) => this.onDecoded(d)));
    this.unlisten.push(
      await listen<NativeOutputInfo>('veliq://route', (info) => {
        const prev = this.info;
        this.setInfo(info);
        // Volume-key changes also arrive here; only log real route changes.
        if (!prev || prev.deviceName !== info.deviceName || prev.exclusiveHeld !== info.exclusiveHeld || prev.error !== info.error) {
          diagnostics.log('route', `output now “${info.deviceName}”${info.exclusiveHeld ? ' (exclusive)' : ''}${info.error ? ` · ${info.error}` : ''}`);
        }
        this.emit('latency');
      }),
    );
    try {
      this.setInfo(await invoke<NativeOutputInfo>('set_output', this.outputArgs()));
    } catch (e) {
      this.emit('error', `Native output: ${String(e)}`);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => this.syncVisibility());
    }
    this.syncVisibility();
  }

  private setInfo(info: NativeOutputInfo): void {
    // The engine went back to the system default (the chosen device was unplugged, or a new one
    // was plugged in): forget the saved choice so the next launch does the same.
    if (info.followDefault && this.prefs.device !== null) {
      this.prefs = { ...this.prefs, device: null };
      savePersisted(PREFS_KEY, this.prefs);
    }
    this.info = info;
    setNativeOutput(info);
    diagnostics.attachNative(info);
  }

  /** The buffer is chosen by the engine for each stream rate (about 23 ms); upsampling is opt-in. */
  private outputArgs() {
    return { device: this.prefs.device, exclusive: this.prefs.exclusive, bufferMs: this.prefs.bufferMs, upsample: this.prefs.upsample ?? false };
  }

  async setUpsample(on: boolean): Promise<void> {
    this.prefs = { ...this.prefs, upsample: on };
    savePersisted(PREFS_KEY, this.prefs);
    await this.applyOutput();
  }

  on(events: Partial<EngineEvents>): () => void {
    this.listeners.push(events);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== events);
    };
  }

  private emit<K extends keyof EngineEvents>(k: K, ...args: Parameters<EngineEvents[K]>): void {
    for (const l of this.listeners) (l[k] as ((...a: Parameters<EngineEvents[K]>) => void) | undefined)?.(...args);
  }

  private cmd(cmd: EngineCmd): Promise<void> {
    for (const [k, v] of Object.entries(cmd)) {
      if (typeof v === 'number' && !Number.isFinite(v)) return Promise.resolve(this.emit('error', `Native engine: ${cmd.type}.${k} is not a number`));
    }
    return invoke<void>('engine_cmd', { cmd }).catch((e: unknown) => this.emit('error', `Native engine: ${String(e)}`));
  }

  private onTelemetry(t: TelemetryEvent): void {
    if (t.meter[7] > 0) {
      this.meters.push(Float32Array.from(t.meter));
      if (this.meters.length > MAX_QUEUED_METERS) this.meters.shift();
    }
    if (t.spectrum) {
      const col = new Float32Array(t.spectrum.length);
      for (let i = 0; i < col.length; i++) col[i] = t.spectrum[i] / 10;
      this.columns.push(col);
      if (this.columns.length > MAX_QUEUED_COLUMNS) this.columns.shift();
    }
    if (this.outputAnalysis && t.outputAnalysis) {
      this.analysisFrames.push({ ...t.outputAnalysis, samples: Float32Array.from(t.outputAnalysis.samples) });
      if (this.analysisFrames.length > 16) this.analysisFrames.shift();
    }
    this.pos = t.position;
    this.playing = t.playing;
    if (t.latencySamples !== null) {
      this.latencySamples = t.latencySamples;
      this.emit('latency');
    }
    if (t.overruns > 0 || t.worstCallbackRatio > 0) diagnostics.onNative(t.overruns, t.worstCallbackRatio);
    const route = nativeOutput();
    this.fidelity.push(
      { exactFrames: t.exactFrames ?? 0, processedFrames: t.processedFrames ?? 0, ditheredFrames: t.ditheredFrames ?? 0 },
      route ? { upsampled: route.upsampled, converted: route.converted, dsd: this.current?.dsd ?? false } : null,
    );
    if (t.gaplessTrackId != null) {
      const queued = this.queued?.info.id === t.gaplessTrackId ? this.queued : null;
      const canceled = this.canceled?.info.id === t.gaplessTrackId ? this.canceled : null;
      const prepared = queued ?? canceled;
      if (prepared?.armed) {
        if (queued) this.queued = null;
        if (canceled) this.canceled = null;
        if (this.artworkUrl) URL.revokeObjectURL(this.artworkUrl);
        this.artworkUrl = prepared.info.artworkUrl;
        this.current = { id: prepared.info.id, sourceRate: prepared.info.decodedRate, peaks: prepared.peaks, dsd: isDsd(prepared.info.metadata) };
        diagnostics.log('track', `gapless → #${prepared.info.id} (${prepared.info.fileName})`);
        this.emit('gaplessAdvanced', { track: prepared.info });
        if (prepared.analysis) this.emit('analysis', prepared.analysis);
      }
    }
    for (let i = 0; i < t.ended; i++) {
      diagnostics.log('track', 'ended');
      this.emit('ended');
    }
  }

  private onDecoded(d: DecodedEvent): void {
    if (d.error) diagnostics.log('track', `decode stopped early: ${d.error}`);
    if (!this.current || this.current.id !== d.trackId) {
      // The load reply is still on its way: apply it there.
      this.earlyDecoded.set(d.trackId, d);
      while (this.earlyDecoded.size > 4) this.earlyDecoded.delete(this.earlyDecoded.keys().next().value as number);
      return;
    }
    this.current.peaks = { buckets: d.waveformBuckets, channels: d.waveform.map((w) => Float32Array.from(w)) };
    diagnostics.log('track', `load #${d.trackId} fully decoded (${d.durationSec.toFixed(1)} s)`);
    this.emit('scan', { trackId: d.trackId, scan: toQuickScan(d.scan), durationSec: d.durationSec, frames: d.frames });
  }

  private onAnalysis(a: AnalysisEvent): void {
    const loudness = {
      integratedLufs: a.integratedLufs ?? -Infinity,
      loudnessRangeLu: a.loudnessRangeLu,
      samplePeakDbfs: a.samplePeakDbfs,
      truePeakDbtp: a.truePeakDbtp,
      rmsDbfs: a.rmsDbfs,
      crestFactorDb: a.crestFactorDb,
      durationSec: a.durationSec,
    };
    if (this.current && a.trackId === this.current.id) {
      this.emit('analysis', { trackId: a.trackId, loudness, peaks: this.current.peaks });
    } else if (this.queued && a.trackId === this.queued.info.id) {
      this.queued.analysis = { trackId: a.trackId, loudness, peaks: this.queued.peaks };
    } else if (this.preparing?.id === a.trackId) {
      this.preparing.analysis = a;
    }
  }

  private syncVisibility(): void {
    const pageVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    void this.ready.then(() => {
      void this.cmd({ type: 'visible', visible: pageVisible && (this.spectrumActive || this.outputAnalysis) });
    });
  }

  async load(file: LibraryFile, opts: LoadOptions = {}): Promise<LoadedTrackInfo> {
    const seq = ++this.loadSeq;
    this.clearQueued();
    if (this.canceled?.info.artworkUrl) URL.revokeObjectURL(this.canceled.info.artworkUrl);
    this.canceled = null;
    await this.ready;
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    const generation = await invoke<number>('begin_load');
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    this.generation = generation;
    const meta = withCueTags(await sniffMetadata(file), opts.region);
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    if (/opus/i.test(meta.codec)) throw new Error('The native decoder cannot play Opus. Use the web player in a browser with Opus support.');
    if (/DST/.test(meta.codec)) throw new Error('This DSDIFF file is DST-compressed, which VELIQ cannot decode. Use an uncompressed DFF or DSF file.');
    // A file on disk is decoded straight from its path; a browser File is sent as bytes.
    const { body, source } = await trackBody(file);
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    const id = ++this.seq;
    const ext = file.name.includes('.') ? (file.name.split('.').pop() ?? '') : '';
    diagnostics.log('track', `load #${id} (native decode${opts.fullDecode ? ', whole file first' : ''})`);
    const r = await invoke<LoadReply>('load_track', body, {
      headers: {
        ...source,
        'x-track-id': String(id),
        'x-load-generation': String(generation),
        'x-ext': ext,
        'x-full-decode': opts.fullDecode ? '1' : '0',
        'x-buckets': String(WAVEFORM_BUCKETS),
        // The output overlaps the tracks only when it can stay at the same stream rate.
        'x-crossfade-ms': String(Math.max(0, Math.round((opts.crossfadeSec ?? 0) * 1000))),
        ...regionHeaders(opts.region),
      },
    });
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    this.setInfo(r.output);
    // A short file can finish decoding before this reply arrives.
    const early = r.complete ? undefined : this.earlyDecoded.get(id);
    this.earlyDecoded.clear();
    const waveform = early ? early.waveform : r.waveform;
    this.current = { id, sourceRate: r.sampleRate, peaks: { buckets: r.waveformBuckets, channels: waveform.map((w) => Float32Array.from(w)) }, dsd: isDsd(meta) };
    this.pos = 0;
    this.latencySamples = null;
    if (this.artworkUrl) URL.revokeObjectURL(this.artworkUrl);
    const { picture, ...metadata } = meta;
    this.artworkUrl = picture ? URL.createObjectURL(new Blob([picture.data as BlobPart], { type: picture.mime })) : null;
    const scanReply = early ? early.scan : r.scan;
    const scan: QuickScan | null = scanReply ? toQuickScan(scanReply) : null;
    const durationSec = early ? early.durationSec : r.durationSec;
    const frames = early ? early.frames : r.frames;
    return {
      id,
      fileName: file.name,
      fileSize: file.size,
      metadata: { ...metadata, sampleRate: metadata.sampleRate ?? r.sampleRate, bitDepth: metadata.bitDepth ?? r.bitDepth ?? undefined },
      artworkUrl: this.artworkUrl,
      decodedRate: r.sampleRate,
      contextRate: r.output.streamRate,
      resampledOnDecode: false,
      durationSec,
      frames,
      sourceChannels: r.channels,
      scan,
    };
  }

  async preloadNext(file: LibraryFile, opts: { region?: CueRegion } = {}): Promise<LoadedTrackInfo | null> {
    const fromTrackId = this.current?.id;
    const generation = this.generation;
    if (!fromTrackId) return null;
    const pSeq = ++this.preloadSeq;
    const lSeq = this.loadSeq;
    await this.ready;
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq) return null;
    const meta = withCueTags(await sniffMetadata(file), opts.region);
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq) return null;
    if (/opus|DST/i.test(meta.codec)) return null;
    const { body, source } = await trackBody(file);
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq) return null;
    const id = ++this.seq;
    const ext = file.name.includes('.') ? (file.name.split('.').pop() ?? '') : '';
    diagnostics.log('track', `preload #${id} (native decode)`);
    const preparing: { id: number; analysis: AnalysisEvent | null } = { id, analysis: null };
    this.preparing = preparing;
    let reply: PreloadReply;
    try {
      reply = await invoke<PreloadReply>('preload_track', body, {
        headers: {
          ...source,
          'x-track-id': String(id),
          'x-from-track-id': String(fromTrackId),
          'x-ext': ext,
          'x-buckets': String(WAVEFORM_BUCKETS),
          ...regionHeaders(opts.region),
        },
      });
    } finally {
      if (this.preparing === preparing) this.preparing = null;
    }
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq || this.current?.id !== fromTrackId) {
      if (reply.queued) void this.cmd({ type: 'clearNext', generation, throughTrackId: id });
      return null;
    }
    if (!reply.queued || !reply.track) return null;
    const r = reply.track;
    if (this.queued?.info.artworkUrl) URL.revokeObjectURL(this.queued.info.artworkUrl);
    const { picture, ...metadata } = meta;
    const artworkUrl = picture ? URL.createObjectURL(new Blob([picture.data as BlobPart], { type: picture.mime })) : null;
    // Preloaded tracks are always decoded whole, so the scan is there.
    const scan: QuickScan | null = r.scan ? toQuickScan(r.scan) : null;
    const peaks: WaveformPeaks = { buckets: r.waveformBuckets, channels: r.waveform.map((w) => Float32Array.from(w)) };
    const info: LoadedTrackInfo = {
      id,
      fileName: file.name,
      fileSize: file.size,
      metadata: { ...metadata, sampleRate: metadata.sampleRate ?? r.sampleRate, bitDepth: metadata.bitDepth ?? r.bitDepth ?? undefined },
      artworkUrl,
      decodedRate: r.sampleRate,
      contextRate: r.output.streamRate,
      resampledOnDecode: false,
      durationSec: r.durationSec,
      frames: r.frames,
      sourceChannels: r.channels,
      scan,
    };
    info.playbackPeakDbtp = r.output.playbackPeakDbtp;
    this.queued = { info, peaks, analysis: null, armed: false };
    if (preparing.analysis) this.onAnalysis(preparing.analysis);
    return info;
  }

  setQueuedNormalizeGains(gainDb: number, rawGainDb: number): void {
    if (!this.queued) return;
    this.queued.armed = true;
    void this.cmd({ type: 'queuedGain', trackId: this.queued.info.id, gainDb, rawGainDb });
  }

  clearQueued(): void {
    this.preloadSeq++;
    const queued = this.queued;
    if (queued?.armed) {
      if (this.canceled?.info.artworkUrl) URL.revokeObjectURL(this.canceled.info.artworkUrl);
      this.canceled = queued;
    } else if (queued?.info.artworkUrl) {
      URL.revokeObjectURL(queued.info.artworkUrl);
    }
    this.queued = null;
    void this.cmd({ type: 'clearNext', generation: this.generation, throughTrackId: this.seq });
  }

  async play(): Promise<void> {
    await this.cmd({ type: 'play' });
  }

  pause(): void {
    void this.cmd({ type: 'pause' });
  }

  private toSourceSamples(seconds: number): number {
    return Math.max(0, Math.round(seconds * (this.current?.sourceRate ?? 44100)));
  }

  seek(seconds: number): void {
    void this.cmd({ type: 'seek', sample: this.toSourceSamples(seconds) });
  }

  setLoop(aSec: number, bSec: number, enabled: boolean): void {
    void this.cmd({ type: 'loop', a: this.toSourceSamples(aSec), b: this.toSourceSamples(bSec), enabled });
  }

  setAb(mode: AbMode): void {
    void this.cmd({ type: 'ab', mode });
  }

  setVolumeDb(db: number): void {
    // Native output owns the hardware write and the digital fallback on the same route.
    void invoke<void>('set_hw_volume', { db: Number.isFinite(db) ? db : null }).catch((e: unknown) => this.emit('error', `Native volume: ${String(e)}`));
  }

  setLimiter(enabled: boolean, ceilingDbtp: number): void {
    this.limiterOn = enabled;
    void this.cmd({ type: 'limiter', enabled, ceilingDbtp });
  }

  get outputBuffer(): number {
    return this.prefs.bufferMs;
  }

  setOutputBuffer(ms: number): void {
    this.prefs = { ...this.prefs, bufferMs: Math.max(0, Math.min(500, Math.round(ms))) };
    savePersisted(PREFS_KEY, this.prefs);
    void this.applyOutput();
  }

  /** macOS: take or release exclusive (hog) access to the output device. */
  async setExclusive(on: boolean): Promise<void> {
    this.prefs = { ...this.prefs, exclusive: on };
    savePersisted(PREFS_KEY, this.prefs);
    await this.applyOutput();
  }

  get exclusiveRequested(): boolean {
    return this.prefs.exclusive;
  }

  private async applyOutput(): Promise<void> {
    try {
      const info = await invoke<NativeOutputInfo>('set_output', this.outputArgs());
      this.setInfo(info);
      diagnostics.log('output', `native: “${info.deviceName}” · ${info.streamRate} Hz${info.upsampled ? ` (upsampled ${info.upsampleFactor}× from ${info.streamRate / info.upsampleFactor} Hz)` : ''}${info.deviceBits ? ` · ${info.deviceBits}-bit` : ''} · ${info.exclusiveHeld ? 'exclusive' : 'shared'} · buffer ${info.bufferFrames} frames`);
      if (info.error) this.emit('error', info.error);
      this.emit('latency');
    } catch (e) {
      this.emit('error', `Native output: ${String(e)}`);
    }
  }

  setFftSize(size: number): void {
    void this.cmd({ type: 'fftSize', size });
  }

  setCrossfeed(level: CrossfeedLevel): void {
    void this.cmd({ type: 'crossfeed', level });
  }

  setConvolution(impulse: ImpulseResponse | null, wet: number, enabled: boolean): void {
    const active = enabled && impulse !== null;
    this.convolutionEnabled = active;
    if (impulse === this.convolutionSource) {
      void this.cmd({ type: 'convolutionWet', wet, enabled: active });
      return;
    }
    this.convolutionSource = impulse;
    void this.cmd({ type: 'convolution', left: impulse ? Array.from(impulse.left) : null, right: impulse ? Array.from(impulse.right) : null, sampleRate: impulse?.sampleRate ?? 48000, wet, enabled: active });
  }

  setEq(bands: EqBand[], preampDb: number): void {
    void this.cmd({ type: 'eq', bands, preampDb: Number.isFinite(preampDb) ? preampDb : 0 });
  }

  setTone(bassDb: number, trebleDb: number, balance: number): void {
    void this.cmd({ type: 'tone', bassDb, trebleDb, balance });
  }

  setNormalizeGainDb(db: number): void {
    void this.cmd({ type: 'gain', db });
  }

  setRawGainDb(db: number): void {
    void this.cmd({ type: 'rawGain', db });
  }

  async setSink(deviceId: string): Promise<void> {
    this.prefs = { ...this.prefs, device: deviceId === 'default' || deviceId === '' ? null : deviceId };
    savePersisted(PREFS_KEY, this.prefs);
    await this.applyOutput();
  }

  setOutputAnalysis(enabled: boolean): void {
    if (this.outputAnalysis === enabled) return;
    this.outputAnalysis = enabled;
    this.analysisFrames = [];
    void this.ready.then(() => {
      if (this.outputAnalysis === enabled) void this.cmd({ type: 'outputAnalysis', enabled });
    });
    this.syncVisibility();
  }

  setSpectrumActive(enabled: boolean): void {
    if (this.spectrumActive === enabled) return;
    this.spectrumActive = enabled;
    this.syncVisibility();
  }

  telemetry(): TelemetrySource {
    return {
      drainMeters: (cb) => {
        const m = this.meters;
        this.meters = [];
        m.forEach(cb);
        return m.length;
      },
      drainSpectrum: (cb) => {
        const c = this.columns;
        this.columns = [];
        c.forEach((col) => cb(col, col.length));
        return c.length;
      },
      drainOutputAnalysis: (cb) => {
        const frames = this.analysisFrames;
        this.analysisFrames = [];
        frames.forEach(cb);
      },
      positionSamples: () => this.pos,
      // Meter frames and positions are in the engine's render rate.
      sampleRate: () => this.info?.engineRate || this.info?.streamRate || 44100,
      isPlaying: () => this.playing,
    };
  }

  private chain(): LatencyBreakdown | null {
    const rate = this.info?.engineRate || this.info?.streamRate;
    if (!rate) return null;
    const conv = this.convolutionEnabled ? CONVOLUTION_PARTITION_SIZE : 0;
    const total = this.latencySamples ?? ((this.limiterOn ? limiterLatency(rate) : 0) + conv);
    const lim = Math.max(0, total - conv);
    return buildLatency([{ id: 'tone', samples: 0 }, { id: 'eq', samples: 0 }, ...(conv > 0 ? [{ id: 'convolution' as const, samples: conv }] : []), { id: 'normalize', samples: 0 }, ...(lim > 0 ? [{ id: 'truePeakLimiter' as const, samples: lim }] : [])]);
  }

  signalPath(): SignalPath {
    const i = this.info;
    return {
      sourceRate: this.current?.sourceRate ?? null,
      contextRate: i?.streamRate || null,
      deviceRate: i && i.deviceRate > 0 ? i.deviceRate : null,
      osMixer: i ? (i.exclusiveHeld ? 'exclusive' : 'shared') : 'unknown',
      baseLatencySec: i?.streamRate && i.bufferFrames > 0 ? i.bufferFrames / i.streamRate : null,
      outputLatencySec: null,
      chain: this.chain(),
      telemetry: 'native-ipc',
      spectrumSource: 'native-stft',
    };
  }

  analyser(): AnalyserNode | null {
    return null;
  }

  async dispose(): Promise<void> {
    this.unlisten.forEach((u) => u());
    this.unlisten = [];
    if (this.artworkUrl) URL.revokeObjectURL(this.artworkUrl);
    if (this.queued?.info.artworkUrl) URL.revokeObjectURL(this.queued.info.artworkUrl);
    if (this.canceled?.info.artworkUrl) URL.revokeObjectURL(this.canceled.info.artworkUrl);
  }
}
