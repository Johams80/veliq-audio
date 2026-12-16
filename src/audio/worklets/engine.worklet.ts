/**
 * VELIQ engine AudioWorkletProcessor — a thin, allocation-light wrapper around
 * EngineCore. All DSP lives in EngineCore (pure, unit-tested).
 *
 * Telemetry:
 *  - shared mode: meters + spectrum columns go into lock-free SharedArrayBuffer
 *    rings and transport state into a shared Int32Array.
 *  - fallback: meter frames are batched and posted over the MessagePort every
 *    8 render quanta (~21 ms @ 48 kHz); spectrum comes from an AnalyserNode.
 */
import { EngineCore, type TelemetrySink } from '../engine/engineCore';
import type { EngineCommand, EngineEvent } from '../engine/protocol';
import { OutputAnalysisTap, type OutputAnalysisFrame } from '../telemetry/outputAnalysis';
import { METER_STRIDE } from '../telemetry/meterBallistics';
import { RingWriter, ST } from '../telemetry/ringBuffer';

// AudioWorkletGlobalScope declarations (module-scoped; not part of lib.dom).
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: new (options?: unknown) => AudioWorkletProcessorBase): void;
declare class AudioWorkletProcessorBase {
  readonly port: MessagePort;
}
declare const AudioWorkletProcessor: typeof AudioWorkletProcessorBase;

const FALLBACK_BATCH = 8;

class VeliqEngineProcessor extends AudioWorkletProcessor {
  private core: EngineCore | null = null;
  private trackId = 0;
  private queuedTrackId: number | null = null;
  private visible = true;
  private analysisTap: OutputAnalysisTap | null = null;
  private readonly postAnalysis = (frame: OutputAnalysisFrame) =>
    this.post({ type: 'outputAnalysis', frame }, [frame.samples.buffer as ArrayBuffer]);

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<EngineCommand>) => {
      // Commands run on the audio thread too: time them, so a slow one shows up in Diagnostics.
      const t0 = this.now();
      this.onCommand(e.data);
      const dt = this.now() - t0;
      if (dt > this.dMsgMax) {
        this.dMsgMax = dt;
        this.dMsgType = e.data.type;
      }
    };
  }

  private post(ev: EngineEvent, transfer: Transferable[] = []): void {
    this.port.postMessage(ev, transfer);
  }

  private onCommand(cmd: EngineCommand): void {
    if (cmd.type === 'init') {
      const sink = cmd.shared ? this.sharedSink(cmd) : this.fallbackSink();
      this.core = new EngineCore({ ...cmd.config, sampleRate }, sink);
      this.post({ type: 'ready', latency: this.core.latency });
      return;
    }
    const core = this.core;
    if (!core) return;
    switch (cmd.type) {
      case 'load':
        this.trackId = cmd.trackId;
        this.queuedTrackId = null;
        if (cmd.crossfadeSamples && cmd.crossfadeSamples > 0) core.crossfadeTo(cmd.channels, cmd.crossfadeSamples);
        else core.load(cmd.channels);
        this.post({ type: 'loaded', trackId: this.trackId, frames: cmd.channels[0]?.length ?? 0, sourceChannels: cmd.channels.length });
        break;
      case 'play':
        core.play();
        break;
      case 'pause':
        core.pause();
        break;
      case 'seek':
        core.seek(cmd.sample);
        break;
      case 'loop':
        core.setLoop(cmd.a, cmd.b, cmd.enabled);
        break;
      case 'ab':
        core.setAb(cmd.mode);
        break;
      case 'volume':
        core.setVolumeDb(cmd.db);
        break;
      case 'limiter':
        core.setLimiter(cmd.enabled, cmd.ceilingDbtp);
        break;
      case 'outputAnalysis':
        this.analysisTap = cmd.enabled ? new OutputAnalysisTap(sampleRate) : null;
        break;
      case 'visible':
        this.visible = cmd.visible;
        core.setVisualsActive(cmd.visible);
        break;
      case 'fftSize':
        core.setFftSize(cmd.size);
        break;
      case 'crossfeed':
        core.setCrossfeed(cmd.level);
        break;
      case 'eq':
        core.setEq(cmd.bands, cmd.preampDb);
        break;
      case 'convolution':
        core.setConvolutionKernel(cmd.impulse);
        break;
      case 'convolutionState':
        core.setConvolutionState(cmd.wet, cmd.enabled);
        break;
      case 'tone':
        core.setTone({ bassDb: cmd.bassDb, trebleDb: cmd.trebleDb, balance: cmd.balance });
        break;
      case 'gain':
        core.setGainDb(cmd.db);
        break;
      case 'rawGain':
        core.setRawGainDb(cmd.db);
        break;
      case 'queueNext':
        this.queuedTrackId = cmd.trackId;
        core.queueNext(cmd.channels);
        break;
      case 'clearNext':
        this.queuedTrackId = null;
        core.clearQueued();
        break;
      case 'queuedGain':
        core.setQueuedGains(cmd.gainDb, cmd.rawGainDb);
        break;
    }
  }

  private sharedSink(cmd: Extract<EngineCommand, { type: 'init' }>): TelemetrySink {
    const meters = new RingWriter(cmd.meterRing);
    const spectrum = cmd.spectrumRing ? new RingWriter(cmd.spectrumRing) : null;
    const state = new Int32Array(cmd.state);
    Atomics.store(state, ST.sampleRate, sampleRate);
    return {
      latency: (l) => this.post({ type: 'latency', latency: l }),
      meter: (f) => meters.write(f, METER_STRIDE),
      spectrum: (c) => spectrum?.write(c, c.length),
      transport: (pos, playing) => {
        Atomics.store(state, ST.position, pos);
        Atomics.store(state, ST.playing, playing ? 1 : 0);
      },
      ended: () => {
        Atomics.add(state, ST.ended, 1);
        this.post({ type: 'ended' });
      },
      gaplessAdvanced: () => {
        const id = this.queuedTrackId;
        if (id !== null) {
          this.trackId = id;
          this.queuedTrackId = null;
          this.post({ type: 'gaplessAdvanced', trackId: id });
        }
      },
    };
  }

  private fallbackSink(): TelemetrySink {
    const batch = new Float32Array(FALLBACK_BATCH * METER_STRIDE);
    let count = 0;
    let position = 0;
    let playing = false;
    return {
      latency: (l) => this.post({ type: 'latency', latency: l }),
      meter: (f) => {
        batch.set(f, count * METER_STRIDE);
        count++;
      },
      spectrum: () => undefined,
      transport: (pos, isPlaying) => {
        position = pos;
        playing = isPlaying;
        if (count >= FALLBACK_BATCH) {
          this.post({ type: 'telemetry', meters: batch, frames: count, position, playing });
          count = 0;
        }
      },
      ended: () => this.post({ type: 'ended' }),
      gaplessAdvanced: () => {
        const id = this.queuedTrackId;
        if (id !== null) {
          this.trackId = id;
          this.queuedTrackId = null;
          this.post({ type: 'gaplessAdvanced', trackId: id });
        }
      },
    };
  }

  // --- diagnostics: time each render call (measures only) ---
  private readonly perf = (globalThis as { performance?: { now(): number } }).performance;
  private dCalls = 0;
  private dBusy = 0;
  private dMax = 0;
  private dOver = 0;
  private dFrames = 0;
  private dMsgMax = 0;
  private dMsgType = '';
  /** Longest wall-clock gap between the starts of two render calls. */
  private dGapMax = 0;
  private lastStart = -1;

  private now(): number {
    return this.perf ? this.perf.now() : Date.now();
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!this.core || !out || out.length === 0) return true;
    const frames = out[0].length;
    const t0 = this.now();
    if (this.lastStart >= 0 && t0 - this.lastStart > this.dGapMax) this.dGapMax = t0 - this.lastStart;
    this.lastStart = t0;
    this.core.render(out, frames);
    if (this.visible) this.analysisTap?.push(out[0], out[1] ?? out[0], this.postAnalysis);
    const dt = this.now() - t0;
    const budget = (1000 * frames) / sampleRate;
    this.dCalls++;
    this.dBusy += dt;
    if (dt > this.dMax) this.dMax = dt;
    if (dt > budget) this.dOver++;
    this.dFrames += frames;
    if (this.dFrames >= sampleRate / 2) {
      this.post({
        type: 'diag',
        calls: this.dCalls,
        busyMs: this.dBusy,
        maxMs: this.dMax,
        overruns: this.dOver,
        budgetMs: budget,
        clock: this.perf ? 'performance' : 'date',
        gapMaxMs: this.dGapMax,
        msgMaxMs: this.dMsgMax,
        msgType: this.dMsgType,
      });
      this.dCalls = this.dBusy = this.dMax = this.dOver = this.dFrames = this.dGapMax = this.dMsgMax = 0;
      this.dMsgType = '';
    }
    return true;
  }
}

registerProcessor('veliq-engine', VeliqEngineProcessor);
