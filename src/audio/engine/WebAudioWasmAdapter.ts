import type { LibraryFile } from '../../platform/nativeFile';
import type { CueRegion } from '../io/cue';
import type { OutputAnalysisFrame } from '../telemetry/outputAnalysis';
import type { EqBand } from '../dsp/parametricEq';
import type { CrossfeedLevel } from '../dsp/crossfeed';
import { prepareImpulse, resampleImpulse, type ImpulseResponse, type PreparedImpulse } from '../dsp/convolution';
import { APP_CONFIG } from '../../config/app.config';
import type { QuickScan } from '../dsp/loudness';
import { decodeFile, sniffMetadata } from '../io/decode';
import { applySink } from '../routing/deviceManager';
import { METER_STRIDE } from '../telemetry/meterBallistics';
import { RingReader, ST, STATE_INTS, allocateRing, type RingBuffers } from '../telemetry/ringBuffer';
import type { AnalysisRequest, AnalysisResponse } from '../workers/analysis.worker';
import type {
  AnalysisResult,
  AudioEngineAdapter,
  EngineEvents,
  LoadedTrackInfo,
  LoadOptions,
  SignalPath,
  TelemetrySource,
} from './AudioEngineAdapter';
import type { AbMode, EngineCommand, EngineEvent, LatencyBreakdown } from './protocol';
import { diagnostics } from '../diagnostics/diagnostics';
import { loadPersisted, savePersisted } from '../../state/persist';

const moduleOn = new Map<string, boolean>();
/** Which commands are worth a line in the diagnostics log (knob drags are not). */
function describeCommand(cmd: EngineCommand): [string, string] | null {
  switch (cmd.type) {
    case 'load':
      return ['track', `load #${cmd.trackId} (${cmd.channels[0]?.length ?? 0} frames)`];
    case 'queueNext':
      return ['track', `preload #${cmd.trackId} (${cmd.channels[0]?.length ?? 0} frames)`];
    case 'play':
    case 'pause':
      return ['transport', cmd.type];
    case 'seek':
      return ['transport', `seek ${cmd.sample}`];
    case 'ab':
      return ['a/b', cmd.mode];
    case 'limiter': {
      const was = moduleOn.get('limiter');
      moduleOn.set('limiter', cmd.enabled);
      return was === cmd.enabled || (was === undefined && !cmd.enabled) ? null : ['module', `limiter ${cmd.enabled ? 'on' : 'off'}`];
    }
    default:
      return null;
  }
}

const MAX_BINS = Math.max(...APP_CONFIG.audio.fftSizes) / 2 + 1;
const WAVEFORM_BUCKETS = 4096;
const QUICK_SCAN_TIMEOUT_MS = 2500;
let workletModuleUrlPromise: Promise<string> | null = null;
function getWorkletModuleUrl(): Promise<string> {
  return workletModuleUrlPromise ??= import('../worklets/engine.worklet.ts?worker&url').then((m) => m.default);
}

interface Graph {
  ctx: AudioContext;
  node: AudioWorkletNode;
  analyser: AnalyserNode | null;
  meterRing: RingBuffers;
  spectrumRing: RingBuffers | null;
  state: Int32Array;
  meterReader: RingReader;
  spectrumReader: RingReader | null;
  latency: LatencyBreakdown | null;
  /** Output buffer requested from the browser, ms (0 = 'playback' hint). */
  bufferMs: number;
}

/**
 * Browser engine: AudioWorklet (JS DSP today; a WASM kernel can be dropped in
 * behind the same worklet protocol) + Web Worker analysis.
 *
 * The name follows the Phase 5 adapter split. Capability reporting — not the
 * class name — states whether WASM is actually executing (it is not yet).
 */
export class WebAudioWasmAdapter implements AudioEngineAdapter {
  readonly kind = 'web-audio' as const;
  private graph: Graph | null = null;
  private readonly shared: boolean;
  private listeners: Partial<EngineEvents>[] = [];
  private worker: Worker | null = null;
  private analysisSeq = 0;
  private loadSeq = 0;
  private spectrumActive = false;
  private preloadSeq = 0;
  private track: LoadedTrackInfo | null = null;
  private queued: LoadedTrackInfo | null = null;
  private queuedAnalysis: AnalysisResult | null = null;
  private sourceRate: number | null = null;
  private sinkId = 'default';
  private convolutionSource: ImpulseResponse | null = null;
  private convolutionRate = 0;
  private convolutionPrepared: PreparedImpulse | null = null;
  private convolutionGraph: Graph | null = null;

  // Last-known parameters, re-applied when the context is rebuilt for a new sample rate.
  private params = {
    volumeDb: APP_CONFIG.audio.volume.defaultDb as number,
    limiterEnabled: APP_CONFIG.audio.limiter.defaultEnabled as boolean,
    ceilingDbtp: APP_CONFIG.audio.limiter.defaultCeilingDbtp as number,
    ab: 'processed' as AbMode,
    fftSize: APP_CONFIG.audio.defaultFftSize as number,
    tone: { bassDb: 0, trebleDb: 0, balance: 0 },
    eq: { bands: [] as EqBand[], preampDb: 0 },
    crossfeed: 0 as CrossfeedLevel,
    convolution: { impulse: null as ImpulseResponse | null, wet: 1, enabled: false },
    gainDb: 0,
    rawGainDb: 0,
  };

  // Fallback (MessagePort) telemetry buffers.
  private outputAnalysis = false;
  private analysisFrames: OutputAnalysisFrame[] = [];
  private fallbackMeters: Float32Array[] = [];
  private fallbackPosition = 0;
  private fallbackPlaying = false;

  constructor() {
    const g = globalThis as typeof globalThis & { crossOriginIsolated?: boolean };
    this.shared = typeof SharedArrayBuffer !== 'undefined' && g.crossOriginIsolated === true;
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

  private visibilityHooked = false;
  private outputBufferMs = loadPersisted('output.v1', { bufferMs: 0 }).bufferMs;

  get outputBuffer(): number {
    return this.outputBufferMs;
  }

  /** Output buffer to request from the browser (0 = 'playback'). Takes effect when the audio graph is next built. */
  setOutputBuffer(ms: number): void {
    this.outputBufferMs = Math.max(0, Math.min(500, Math.round(ms)));
    savePersisted('output.v1', { bufferMs: this.outputBufferMs });
  }

  private clearQueuedState(): void {
    if (this.queued?.artworkUrl) URL.revokeObjectURL(this.queued.artworkUrl);
    this.queued = null;
    this.queuedAnalysis = null;
  }

  private syncVisibility(): void {
    const pageVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    this.send({ type: 'visible', visible: pageVisible && (this.spectrumActive || this.outputAnalysis) });
  }

  /**
   * Copy of a channel for the audio thread. With cross-origin isolation it lives
   * in a SharedArrayBuffer: posting it hands over a reference, so the audio thread
   * never copies or deserializes megabytes of samples (a song is ~80 MB of float).
   * WebKit can otherwise spend tens of ms on the audio thread taking in a track,
   * which is heard as a gap between songs.
   */
  private toEngineBuffer(c: Float32Array): Float32Array {
    if (this.shared && typeof SharedArrayBuffer !== 'undefined' && c.buffer instanceof SharedArrayBuffer) return c;
    return c.slice();
  }

  private sendAudio(cmd: EngineCommand, channels: Float32Array[]): void {
    this.send(cmd, this.shared ? [] : channels.map((c) => c.buffer as ArrayBuffer));
  }

  private send(cmd: EngineCommand, transfer: Transferable[] = []): void {
    const note = describeCommand(cmd);
    if (note) diagnostics.log(note[0], note[1]);
    this.graph?.node.port.postMessage(cmd, transfer);
  }

  /** Builds (or rebuilds) the AudioContext at `rate` when the browser allows it. */
  private async ensureGraph(rate: number | null): Promise<Graph> {
    if (this.graph && (rate === null || this.graph.ctx.sampleRate === rate) && this.graph.bufferMs === this.outputBufferMs) return this.graph;
    const bufferMs = this.outputBufferMs;
    // A numeric hint asks for that much output buffering; browsers may round or ignore it (Diagnostics shows what you got).
    const latencyHint: AudioContextLatencyCategory | number = bufferMs > 0 ? bufferMs / 1000 : 'playback';
    if (this.graph) {
      await this.graph.ctx.close().catch(() => undefined);
      this.graph = null;
    }
    let ctx: AudioContext;
    try {
      ctx = rate ? new AudioContext({ sampleRate: rate, latencyHint }) : new AudioContext({ latencyHint });
    } catch {
      // Browser refused the requested rate (outside its supported range): use its default and report decode resampling.
      ctx = new AudioContext({ latencyHint });
    }
    // Loaded lazily so the module graph stays importable in non-browser contexts (tests, SSR).
    const engineWorkletUrl = await getWorkletModuleUrl();
    await ctx.audioWorklet.addModule(engineWorkletUrl);
    const node = new AudioWorkletNode(ctx, 'veliq-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [8] });

    const meterRing = allocateRing(1024, METER_STRIDE, this.shared);
    const spectrumRing = this.shared ? allocateRing(96, MAX_BINS, true) : null;
    const stateBuf = this.shared ? new SharedArrayBuffer(STATE_INTS * 4) : new ArrayBuffer(STATE_INTS * 4);

    let analyser: AnalyserNode | null = null;
    if (this.shared) {
      node.connect(ctx.destination);
    } else {
      analyser = ctx.createAnalyser();
      analyser.fftSize = this.params.fftSize;
      analyser.smoothingTimeConstant = 0;
      analyser.minDecibels = APP_CONFIG.spectrogram.floorDb;
      analyser.maxDecibels = APP_CONFIG.spectrogram.ceilDb;
      node.connect(analyser);
      analyser.connect(ctx.destination);
    }

    const graph: Graph = {
      bufferMs,
      ctx,
      node,
      analyser,
      meterRing,
      spectrumRing,
      state: new Int32Array(stateBuf),
      meterReader: new RingReader(meterRing),
      spectrumReader: spectrumRing ? new RingReader(spectrumRing) : null,
      latency: null,
    };
    this.graph = graph;

    const ready = new Promise<void>((resolve) => {
      node.port.onmessage = (e: MessageEvent<EngineEvent>) => {
        const ev = e.data;
        if (ev.type === 'ready') {
          graph.latency = ev.latency;
          resolve();
        } else if (ev.type === 'latency') {
          graph.latency = ev.latency;
          this.emit('latency');
        } else if (ev.type === 'ended') {
          diagnostics.log('track', 'ended');
          this.emit('ended');
        } else if (ev.type === 'gaplessAdvanced') {
          if (this.queued && this.queued.id === ev.trackId) {
            const next = this.queued;
            this.queued = null;
            const pendingAnalysis = this.queuedAnalysis?.trackId === next.id ? this.queuedAnalysis : null;
            this.queuedAnalysis = null;
            if (this.track?.artworkUrl) URL.revokeObjectURL(this.track.artworkUrl);
            this.track = next;
            this.sourceRate = next.metadata.sampleRate ?? next.decodedRate;
            this.fallbackPosition = 0;
            diagnostics.log('track', `gapless → #${next.id} (${next.fileName})`);
            this.emit('gaplessAdvanced', { track: next });
            if (pendingAnalysis) this.emit('analysis', pendingAnalysis);
          }
        } else if (ev.type === 'diag') {
          diagnostics.onWorklet(ev);
        } else if (ev.type === 'outputAnalysis' && this.outputAnalysis && this.graph === graph) {
          this.analysisFrames.push(ev.frame);
          if (this.analysisFrames.length > 16) this.analysisFrames.shift();
        } else if (ev.type === 'telemetry') {
          for (let i = 0; i < ev.frames; i++) this.fallbackMeters.push(ev.meters.subarray(i * METER_STRIDE, (i + 1) * METER_STRIDE));
          if (this.fallbackMeters.length > 512) this.fallbackMeters.splice(0, this.fallbackMeters.length - 512);
          this.fallbackPosition = ev.position;
          this.fallbackPlaying = ev.playing;
        }
      };
    });
    const L = APP_CONFIG.audio.limiter;
    this.send({
      type: 'init',
      shared: this.shared,
      meterRing,
      spectrumRing,
      state: stateBuf,
      config: {
        sampleRate: ctx.sampleRate,
        crossfadeMs: APP_CONFIG.audio.abCrossfadeMs,
        declickMs: APP_CONFIG.audio.declickMs,
        fftSize: this.params.fftSize,
        hopFraction: APP_CONFIG.audio.analysisHopFraction,
        analyzeSpectrum: this.shared,
        limiter: {
          enabled: this.params.limiterEnabled,
          ceilingDbtp: this.params.ceilingDbtp,
          lookaheadMs: L.lookaheadMs,
          releaseMs: L.releaseMs,
          oversample: L.oversample,
        },
      },
    });
    await ready;
    diagnostics.attach(ctx, bufferMs > 0 ? `${bufferMs} ms` : 'playback');
    // A hidden page gets less CPU from the OS; drop work nobody can see.
    if (typeof document !== 'undefined') {
      if (!this.visibilityHooked) {
        this.visibilityHooked = true;
        document.addEventListener('visibilitychange', () => this.syncVisibility());
      }
      this.syncVisibility();
    }
    this.analysisFrames = [];
    if (this.outputAnalysis) this.send({ type: 'outputAnalysis', enabled: true });
    this.send({ type: 'volume', db: this.params.volumeDb });
    this.send({ type: 'ab', mode: this.params.ab });
    this.send({ type: 'tone', ...this.params.tone });
    this.send({ type: 'eq', ...this.params.eq });
    this.send({ type: 'crossfeed', level: this.params.crossfeed });
    this.sendConvolution();
    this.send({ type: 'gain', db: this.params.gainDb });
    this.send({ type: 'rawGain', db: this.params.rawGainDb });
    if (this.sinkId !== 'default') await applySink(ctx, this.sinkId).catch(() => undefined);
    return graph;
  }

  async load(file: LibraryFile, opts: LoadOptions = {}): Promise<LoadedTrackInfo> {
    const seq = ++this.loadSeq;
    this.preloadSeq++;
    this.clearQueuedState();
    const meta = await sniffMetadata(file);
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    const crossfade = (opts.crossfadeSec ?? 0) > 0 && this.graph !== null;
    // A crossfade keeps the current graph (rebuilding it would stop the playing track).
    const graph = crossfade && this.graph ? this.graph : await this.ensureGraph(meta.sampleRate ?? null);
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    const decoded = await decodeFile(file, graph.ctx, meta, this.shared, opts.region);
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    this.sourceRate = meta.sampleRate ?? decoded.decodedRate;
    const frames = decoded.channels[0]?.length ?? 0;
    // SharedArrayBuffer channels are shared read-only with both the worklet and analysis worker.
    const engineCopies = decoded.channels.map((c) => this.toEngineBuffer(c));
    const sendToEngine = () =>
      this.sendAudio(
        { type: 'load', channels: engineCopies, trackId: decoded.id, ...(crossfade ? { crossfadeSamples: Math.round((opts.crossfadeSec ?? 0) * graph.ctx.sampleRate) } : {}) },
        engineCopies,
      );
    // Plain load: hand the track over now (the old one fades out while the scan runs).
    // Crossfade: the old track keeps playing until the scan is done, then both overlap.
    if (!crossfade) sendToEngine();
    this.fallbackPosition = 0;
    if (this.track?.artworkUrl) URL.revokeObjectURL(this.track.artworkUrl);
    const { picture, ...metadata } = decoded.metadata;
    const artworkUrl = picture ? URL.createObjectURL(new Blob([picture.data as BlobPart], { type: picture.mime })) : null;
    this.track = {
      id: decoded.id,
      fileName: decoded.fileName,
      fileSize: decoded.fileSize,
      metadata,
      artworkUrl,
      decodedRate: decoded.decodedRate,
      contextRate: graph.ctx.sampleRate,
      resampledOnDecode: decoded.resampledOnDecode,
      durationSec: decoded.durationSec,
      frames,
      sourceChannels: decoded.channels.length,
      scan: null,
    };
    // Wait for the fast scan (normally a fraction of a second) so gain staging is
    // in place before the first sample plays; the full analysis continues afterwards.
    const scan = await this.runAnalysis(decoded.id, decoded.channels, decoded.decodedRate).catch((e: unknown) => {
      this.emit('error', `Analysis failed: ${String(e)}`);
      return null;
    });
    if (seq !== this.loadSeq) throw new DOMException('Load superseded', 'AbortError');
    if (crossfade) sendToEngine();
    this.track = { ...this.track, scan };
    return this.track;
  }

  async preloadNext(file: LibraryFile, opts: { region?: CueRegion } = {}): Promise<LoadedTrackInfo | null> {
    const graph = this.graph;
    if (!graph) return null;
    const pSeq = ++this.preloadSeq;
    const lSeq = this.loadSeq;
    const meta = await sniffMetadata(file);
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq || this.graph !== graph) return null;
    if (meta.sampleRate && meta.sampleRate !== graph.ctx.sampleRate) return null;
    const decoded = await decodeFile(file, graph.ctx, meta, this.shared, opts.region);
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq || this.graph !== graph) return null;
    const frames = decoded.channels[0]?.length ?? 0;
    const engineCopies = decoded.channels.map((c) => this.toEngineBuffer(c));
    const { picture, ...metadata } = decoded.metadata;
    const artworkUrl = picture ? URL.createObjectURL(new Blob([picture.data as BlobPart], { type: picture.mime })) : null;
    this.clearQueuedState();
    const info: LoadedTrackInfo = {
      id: decoded.id,
      fileName: file.name,
      fileSize: file.size,
      metadata,
      artworkUrl,
      decodedRate: decoded.decodedRate,
      contextRate: graph.ctx.sampleRate,
      resampledOnDecode: decoded.resampledOnDecode,
      durationSec: decoded.durationSec,
      frames,
      sourceChannels: decoded.channels.length,
      scan: null,
    };
    this.queued = info;
    const scan = await this.runAnalysis(decoded.id, decoded.channels, decoded.decodedRate).catch((e: unknown) => {
      this.emit('error', `Analysis failed: ${String(e)}`);
      return null;
    });
    if (pSeq !== this.preloadSeq || lSeq !== this.loadSeq || this.graph !== graph || this.queued?.id !== info.id) {
      if (this.queued?.id === info.id) this.clearQueuedState();
      else if (artworkUrl) URL.revokeObjectURL(artworkUrl);
      return null;
    }
    info.scan = scan;
    this.sendAudio({ type: 'queueNext', channels: engineCopies, trackId: decoded.id }, engineCopies);
    return info;
  }

  setQueuedNormalizeGains(gainDb: number, rawGainDb: number): void {
    if (this.queued) this.send({ type: 'queuedGain', gainDb, rawGainDb });
  }

  clearQueued(): void {
    this.preloadSeq++;
    this.clearQueuedState();
    this.send({ type: 'clearNext' });
  }

  /** Resolves with the quick scan (or null after a timeout); emits 'analysis' when the full report arrives. */
  private async runAnalysis(trackId: number, channels: Float32Array[], sampleRate: number): Promise<QuickScan | null> {
    if (typeof Worker === 'undefined') return null;
    if (!this.worker) {
      const { default: AnalysisWorker } = await import('../workers/analysis.worker.ts?worker');
      this.worker = new AnalysisWorker();
    }
    const id = ++this.analysisSeq;
    const w = this.worker;
    return new Promise<QuickScan | null>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        resolve(null); // very long file: play at unity and keep late measurements for the next start
      }, QUICK_SCAN_TIMEOUT_MS);
      const onMsg = (e: MessageEvent<AnalysisResponse>) => {
        const msg = e.data;
        if (msg.id !== id) return;
        if (msg.kind === 'quick') {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            resolve(msg.scan);
          } else if (this.queued?.id === trackId) {
            this.queued.scan = msg.scan;
          } else {
            this.emit('scan', { trackId, scan: msg.scan });
          }
          return;
        }
        w.removeEventListener('message', onMsg);
        const result: AnalysisResult = { trackId, loudness: msg.loudness, peaks: msg.peaks };
        if (this.queued?.id === trackId) this.queuedAnalysis = result;
        else this.emit('analysis', result);
      };
      w.addEventListener('message', onMsg);
      const req: AnalysisRequest = { id, channels, sampleRate, buckets: WAVEFORM_BUCKETS };
      const transfer = channels.map((c) => c.buffer).filter((b): b is ArrayBuffer => b instanceof ArrayBuffer);
      w.postMessage(req, transfer);
    });
  }

  async play(): Promise<void> {
    const g = this.graph;
    if (!g) return;
    if (g.ctx.state !== 'running') await g.ctx.resume();
    this.send({ type: 'play' });
  }

  pause(): void {
    this.send({ type: 'pause' });
  }

  seek(seconds: number): void {
    const rate = this.graph?.ctx.sampleRate ?? 48000;
    this.send({ type: 'seek', sample: Math.round(seconds * rate) });
  }

  setLoop(aSec: number, bSec: number, enabled: boolean): void {
    const rate = this.graph?.ctx.sampleRate ?? 48000;
    this.send({ type: 'loop', a: Math.round(aSec * rate), b: Math.round(bSec * rate), enabled });
  }

  setAb(mode: AbMode): void {
    this.params.ab = mode;
    this.send({ type: 'ab', mode });
  }

  setVolumeDb(db: number): void {
    this.params.volumeDb = db;
    this.send({ type: 'volume', db });
  }

  setLimiter(enabled: boolean, ceilingDbtp: number): void {
    this.params.limiterEnabled = enabled;
    this.params.ceilingDbtp = ceilingDbtp;
    this.send({ type: 'limiter', enabled, ceilingDbtp });
  }

  setFftSize(size: number): void {
    this.params.fftSize = size;
    this.send({ type: 'fftSize', size });
    if (this.graph?.analyser) this.graph.analyser.fftSize = size;
  }

  setCrossfeed(level: CrossfeedLevel): void {
    this.params.crossfeed = level;
    this.send({ type: 'crossfeed', level });
  }

  setConvolution(impulse: ImpulseResponse | null, wet: number, enabled: boolean): void {
    this.params.convolution = { impulse, wet: Math.max(0, Math.min(1, wet)), enabled: enabled && impulse !== null };
    if (this.graph) this.sendConvolution();
  }

  private sendConvolution(): void {
    const graph = this.graph;
    if (!graph) return;
    const { impulse, wet, enabled } = this.params.convolution;
    let kernelNeedsSend = false;
    if (impulse && (this.convolutionSource !== impulse || this.convolutionRate !== graph.ctx.sampleRate)) {
      this.convolutionPrepared = prepareImpulse(resampleImpulse(impulse.left, impulse.sampleRate, graph.ctx.sampleRate), resampleImpulse(impulse.right, impulse.sampleRate, graph.ctx.sampleRate));
      this.convolutionSource = impulse;
      this.convolutionRate = graph.ctx.sampleRate;
      kernelNeedsSend = true;
    }
    if (!impulse) {
      kernelNeedsSend = this.convolutionSource !== null || this.convolutionPrepared !== null;
      this.convolutionSource = null;
      this.convolutionRate = 0;
      this.convolutionPrepared = null;
    }
    if (this.convolutionGraph !== graph || kernelNeedsSend) {
      this.send({ type: 'convolution', impulse: this.convolutionPrepared });
      this.convolutionGraph = graph;
    }
    this.send({ type: 'convolutionState', wet, enabled });
  }

  setEq(bands: EqBand[], preampDb: number): void {
    this.params.eq = { bands, preampDb };
    this.send({ type: 'eq', bands, preampDb });
  }

  setTone(bassDb: number, trebleDb: number, balance: number): void {
    this.params.tone = { bassDb, trebleDb, balance };
    this.send({ type: 'tone', bassDb, trebleDb, balance });
  }

  setNormalizeGainDb(db: number): void {
    this.params.gainDb = db;
    this.send({ type: 'gain', db });
  }

  setRawGainDb(db: number): void {
    this.params.rawGainDb = db;
    this.send({ type: 'rawGain', db });
  }

  async setSink(deviceId: string): Promise<void> {
    this.sinkId = deviceId;
    if (this.graph) await applySink(this.graph.ctx, deviceId);
  }

  analyser(): AnalyserNode | null {
    return this.graph?.analyser ?? null;
  }

  setOutputAnalysis(enabled: boolean): void {
    if (this.outputAnalysis === enabled) return;
    this.outputAnalysis = enabled;
    this.analysisFrames = [];
    this.send({ type: 'outputAnalysis', enabled });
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
        const g = this.graph;
        if (!g) return 0;
        if (this.shared) return g.meterReader.drain(cb);
        const frames = this.fallbackMeters;
        this.fallbackMeters = [];
        frames.forEach(cb);
        return frames.length;
      },
      drainSpectrum: (cb) => this.graph?.spectrumReader?.drain(cb, 32) ?? 0,
      drainOutputAnalysis: (cb) => {
        const frames = this.analysisFrames;
        this.analysisFrames = [];
        frames.forEach(cb);
      },
      positionSamples: () => {
        const g = this.graph;
        if (!g) return 0;
        return this.shared ? Atomics.load(g.state, ST.position) : this.fallbackPosition;
      },
      sampleRate: () => this.graph?.ctx.sampleRate ?? 48000,
      isPlaying: () => {
        const g = this.graph;
        if (!g) return false;
        return this.shared ? Atomics.load(g.state, ST.playing) === 1 : this.fallbackPlaying;
      },
    };
  }

  signalPath(): SignalPath {
    const g = this.graph;
    const ctx = g?.ctx as (AudioContext & { outputLatency?: number }) | undefined;
    return {
      sourceRate: this.sourceRate,
      contextRate: ctx?.sampleRate ?? null,
      deviceRate: null,
      osMixer: 'shared',
      baseLatencySec: ctx?.baseLatency ?? null,
      outputLatencySec: typeof ctx?.outputLatency === 'number' ? ctx.outputLatency : null,
      chain: g?.latency ?? null,
      telemetry: this.shared ? 'shared-memory' : 'message-port',
      spectrumSource: this.shared ? 'worklet-stft' : 'analyser-node',
    };
  }

  async dispose(): Promise<void> {
    if (this.track?.artworkUrl) URL.revokeObjectURL(this.track.artworkUrl);
    this.clearQueuedState();
    this.worker?.terminate();
    this.worker = null;
    await this.graph?.ctx.close().catch(() => undefined);
    this.graph = null;
  }
}
