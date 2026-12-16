import { DelayLine } from '../dsp/delayLine';
import { SpectrumAnalyzer } from '../dsp/spectrumAnalyzer';
import { ToneControl, TONE_FLAT, type ToneSettings } from '../dsp/toneControl';
import { ParametricEq, type EqBand } from '../dsp/parametricEq';
import { Crossfeed, type CrossfeedLevel } from '../dsp/crossfeed';
import { CONVOLUTION_PARTITION_SIZE, PartitionedConvolver, type PreparedImpulse } from '../dsp/convolution';
import { TruePeakLimiter } from '../dsp/truePeakLimiter';
import { dbToGain } from '../dsp/units';
import { METER_STRIDE, MF } from '../telemetry/meterBallistics';
import { buildLatency } from './latency';
import { STAGING_LIMITS } from './gainStaging';
import type { AbMode, EngineCoreConfig, LatencyBreakdown } from './protocol';

export interface TelemetrySink {
  meter(frame: Float32Array): void;
  /** The processed path's latency changed (a look-ahead stage was switched in or out). */
  latency?(l: LatencyBreakdown): void;
  spectrum(column: Float32Array): void;
  transport(positionSamples: number, playing: boolean): void;
  ended(): void;
  gaplessAdvanced?(): void;
}

type Pending =
  | { kind: 'none' }
  | { kind: 'pause' }
  | { kind: 'jump'; to: number }
  /** Natural end of the track: fade the last few ms, then report `ended`. */
  | { kind: 'end' }
  /** A new track arrived while audio was sounding: fade out first, then swap. */
  | { kind: 'load'; channels: Float32Array[]; resume: boolean; startPos: number };

/** Worklet bus supports up to 7.1 PCM; unused channels are zeroed per block. */
export const OUTPUT_CHANNELS = 8;

/**
 * The real-time engine, as a pure class. The AudioWorklet is a thin wrapper
 * around this, and Vitest drives it directly — so the tests exercise exactly
 * the code that runs on the audio thread.
 *
 * Signal flow per sample (a deliberately short, clean path):
 *   source (sample-accurate read, start/seek ramp)
 *     ├─ processed path: volume → tone → parametric EQ (each bypassed exactly when flat) → normalize gain
 *     │    → True-Peak Limiter (safety net; normalize never pushes into it)
 *     └─ raw path: volume → level-match gain → DelayLine(limiter latency)
 *   → linear A/B crossfade → output + meters + spectrum analysis
 *
 * Track crossfade (optional, off by default): `crossfadeTo` keeps the outgoing
 * track sounding from where it was while the new one starts, mixed at the source
 * with equal-power gains (cos/sin) so loudness stays even. The outgoing track
 * keeps its own normalize gain (scaled against the stage gain, which now follows
 * the new track). Without a crossfade nothing here runs and the path is unchanged.
 *
 * With tone flat, normalize at 0 dB, volume at 0 dB and nothing over the
 * ceiling, the processed path passes every sample through unchanged.
 *
 * Because both paths always run and the raw path is delayed by exactly the
 * processed path's latency, A/B switching has no timing shift; the crossfade
 * removes the waveform discontinuity. The limiter's look-ahead only adds
 * latency while it is on; switching it re-sizes the Raw delay during a short
 * dip (fade out, swap at silence, refill, fade in): no click.
 */
export class EngineCore {
  readonly sampleRate: number;
  private source: Float32Array[] = [];
  private length = 0;
  private pos = 0;
  private playing = false;
  private loopA = 0;
  private loopB = 0;
  private loopOn = false;

  /** Integer ramp position 0..declickSamples (exact, so seeks are sample-accurate). */
  private declick = 0;
  private declickTarget = 0;
  private readonly declickSamples: number;
  private pending: Pending = { kind: 'none' };
  private visualsActive = true;

  private volume = 1;
  private volumeTarget = 1;
  private readonly volumeCoef: number;

  private mix = 1; // 1 = processed, 0 = raw
  private mixTarget = 1;
  private readonly mixStep: number;

  private readonly tone: ToneControl;
  private readonly eq: ParametricEq;
  private readonly crossfeed: Crossfeed;
  private readonly convolver: PartitionedConvolver;
  private gain = 1;
  private gainTarget = 1;
  private rawGain = 1;
  private rawGainTarget = 1;
  private readonly limiter: TruePeakLimiter;
  private readonly rawDelay: DelayLine[];
  private readonly convolutionDelay: DelayLine[];
  private analyzer: SpectrumAnalyzer | null;
  private readonly hopFraction: number;
  private readonly frame = new Float64Array(OUTPUT_CHANNELS);
  private readonly outgoingFrame = new Float64Array(OUTPUT_CHANNELS);
  private readonly rawFrame = new Float64Array(OUTPUT_CHANNELS);
  private readonly meterFrame = new Float32Array(METER_STRIDE);
  private mono = new Float32Array(128);
  latency: LatencyBreakdown;
  /** Look-ahead stages currently in the path, and the layout the settings ask for. */
  private layout = { limiter: true, convolution: false };
  private wanted = { limiter: true, convolution: false };
  /** Layout-change dip: 0 = idle, −1 = fading out, +1 = fading in; position in samples. */
  private xfDir = 0;
  private xfPos = 0;
  private readonly xfLen: number;
  /** Track crossfade: the outgoing track, its read position, its normalize gain, and fade progress. */
  private fadeSource: Float32Array[] = [];
  private fadeLength = 0;
  private fadePos = 0;
  private fadeGain = 1;
  private fadeRawGain = 1;
  private fadeIndex = 0;
  private fadeSamples = 0;
  /** Pre-queued next track for sample-exact gapless transition at the active track's end. */
  private queued: Float32Array[] | null = null;
  private queuedLength = 0;
  private queuedGains: { gainDb: number; rawGainDb: number } | null = null;

  constructor(cfg: EngineCoreConfig, private readonly sink: TelemetrySink) {
    this.sampleRate = cfg.sampleRate;
    this.declickSamples = Math.max(1, Math.round((cfg.declickMs / 1000) * cfg.sampleRate));
    this.mixStep = 1 / Math.max(1, Math.round((cfg.crossfadeMs / 1000) * cfg.sampleRate));
    this.volumeCoef = 1 - Math.exp(-1 / (0.01 * cfg.sampleRate));
    this.limiter = new TruePeakLimiter({
      sampleRate: cfg.sampleRate,
      channels: OUTPUT_CHANNELS,
      ceilingDbtp: cfg.limiter.ceilingDbtp,
      lookaheadMs: cfg.limiter.lookaheadMs,
      releaseMs: cfg.limiter.releaseMs,
      oversample: cfg.limiter.oversample,
    });
    this.limiter.enabled = true; // in the path only while switched on (see layout)
    this.layout.limiter = this.wanted.limiter = cfg.limiter.enabled;
    this.xfLen = Math.max(1, Math.round(0.006 * cfg.sampleRate));
    this.tone = new ToneControl(cfg.sampleRate);
    this.eq = new ParametricEq(cfg.sampleRate);
    this.crossfeed = new Crossfeed(cfg.sampleRate);
    this.convolver = new PartitionedConvolver(cfg.sampleRate);
    this.tone.set(TONE_FLAT);
    this.latency = this.computeLatency();
    const maxDelay = this.limiter.latencySamples + CONVOLUTION_PARTITION_SIZE;
    this.rawDelay = Array.from({ length: OUTPUT_CHANNELS }, () => new DelayLine(this.latency.totalSamples, maxDelay));
    this.convolutionDelay = Array.from({ length: OUTPUT_CHANNELS }, () => new DelayLine(0, CONVOLUTION_PARTITION_SIZE));
    this.hopFraction = cfg.hopFraction;
    this.analyzer = cfg.analyzeSpectrum ? new SpectrumAnalyzer(cfg.fftSize, Math.round(cfg.fftSize * cfg.hopFraction)) : null;
  }

  // ---- commands -----------------------------------------------------------

  load(channels: Float32Array[]): void {
    this.convolver.reset();
    this.clearQueued();
    // Swapping the buffer under a sounding output is a hard step (a pop or a
    // burst of rattle between songs). Ramp down first, swap at silence.
    if (this.playing && this.declick > 0) {
      this.pending = { kind: 'load', channels, resume: false, startPos: 0 };
      this.declickTarget = 0;
      return;
    }
    this.swapSource(channels);
  }

  /**
   * Start `channels` now, crossfading out of the playing track over `samples` (capped by what is
   * left of it). When nothing is sounding (paused, mid-ramp, looping), this is a plain load + play.
   */
  crossfadeTo(channels: Float32Array[], samples: number): void {
    this.clearQueued();
    const n = Math.min(Math.round(samples), this.length - this.pos);
    const sounding = this.playing && this.pending.kind === 'none' && this.declick === this.declickSamples && !this.loopOn;
    if (!sounding || n < this.declickSamples * 4 || !channels[0]?.length) {
      this.load(channels);
      this.play();
      return;
    }
    this.fadeSource = this.source;
    this.fadeLength = this.length;
    this.fadePos = this.pos;
    this.fadeGain = this.gain;
    this.fadeRawGain = this.rawGain;
    this.fadeIndex = 0;
    this.fadeSamples = n;
    this.source = channels;
    this.length = channels[0].length;
    this.pos = 0;
    this.loopOn = false;
  }

  /** True while two tracks are sounding together. */
  get crossfading(): boolean {
    return this.fadeSamples > 0;
  }

  private endCrossfade(): void {
    this.fadeSource = [];
    this.fadeLength = 0;
    this.fadePos = 0;
    this.fadeIndex = 0;
    this.fadeSamples = 0;
  }

  queueNext(channels: Float32Array[], gains?: { gainDb: number; rawGainDb: number }): void {
    if (!channels[0]?.length) {
      this.clearQueued();
      return;
    }
    this.queued = channels;
    this.queuedLength = channels[0].length;
    this.queuedGains = gains ?? null;
    if (this.pending.kind === 'end') {
      this.pending = { kind: 'none' };
      if (this.playing) this.declickTarget = this.declickSamples;
    }
  }

  setQueuedGains(gainDb: number, rawGainDb: number): void {
    if (this.queued) this.queuedGains = { gainDb, rawGainDb };
  }

  clearQueued(): void {
    this.queued = null;
    this.queuedLength = 0;
    this.queuedGains = null;
  }

  get hasQueued(): boolean {
    return this.queued !== null;
  }

  private swapSource(channels: Float32Array[]): void {
    this.clearQueued();
    this.endCrossfade();
    this.source = channels;
    this.length = channels[0]?.length ?? 0;
    this.pos = 0;
    this.playing = false;
    this.declick = 0;
    this.declickTarget = 0;
    this.pending = { kind: 'none' };
    this.loopOn = false;
  }

  play(): void {
    if (this.pending.kind === 'load') {
      this.pending.resume = true;
      return;
    }
    if (this.length === 0) return;
    if (this.pos >= this.length) this.pos = this.loopOn ? this.loopA : 0;
    this.playing = true;
    this.pending = { kind: 'none' };
    this.declickTarget = this.declickSamples;
  }

  pause(): void {
    if (this.pending.kind === 'load') {
      this.pending.resume = false;
      return;
    }
    if (!this.playing) return;
    this.pending = { kind: 'pause' };
    this.declickTarget = 0;
  }

  seek(sample: number): void {
    this.convolver.reset();
    if (this.pending.kind === 'load') {
      this.pending.startPos = Math.max(0, Math.round(sample));
      return;
    }
    const to = Math.max(0, Math.min(this.length, Math.round(sample)));
    if (this.playing && this.declick > 0) {
      this.pending = { kind: 'jump', to };
      this.declickTarget = 0;
    } else {
      this.pos = to;
    }
  }

  setLoop(a: number, b: number, enabled: boolean): void {
    this.loopA = Math.max(0, Math.min(this.length, Math.round(Math.min(a, b))));
    this.loopB = Math.max(0, Math.min(this.length, Math.round(Math.max(a, b))));
    this.loopOn = enabled && this.loopB - this.loopA > this.declickSamples * 4;
  }

  setAb(mode: AbMode): void {
    this.mixTarget = mode === 'processed' ? 1 : 0;
  }

  setVolumeDb(db: number): void {
    this.volumeTarget = dbToGain(db);
  }

  setLimiter(enabled: boolean, ceilingDbtp: number): void {
    this.limiter.setCeilingDb(ceilingDbtp);
    this.want({ limiter: enabled });
  }

  private computeLatency(): LatencyBreakdown {
    const L = this.layout;
    return buildLatency([
      { id: 'tone', samples: 0 },
      { id: 'eq', samples: 0 },
      ...(L.convolution ? [{ id: 'convolution' as const, samples: CONVOLUTION_PARTITION_SIZE }] : []),
      { id: 'normalize', samples: 0 },
      ...(L.limiter ? [{ id: 'truePeakLimiter' as const, samples: this.limiter.latencySamples }] : []),
    ]);
  }

  /** Request a layout change; applied immediately when silent, otherwise via a short dip. */
  private want(p: Partial<EngineCore['wanted']>): void {
    this.wanted = { ...this.wanted, ...p };
    if (this.layoutMatches()) return;
    if (!this.playing || this.declick === 0) this.applyLayout();
    else if (this.xfDir === 0) {
      this.xfDir = -1;
      this.xfPos = this.xfLen;
    }
  }

  private layoutMatches(): boolean {
    const w = this.wanted;
    const l = this.layout;
    return (Object.keys(w) as (keyof typeof w)[]).every((k) => w[k] === l[k]);
  }

  private applyLayout(): void {
    const w = this.wanted;
    const l = this.layout;
    if (w.limiter && !l.limiter) this.limiter.reset();
    if (w.convolution !== l.convolution) this.convolver.reset();
    this.layout = { ...w };
    this.latency = this.computeLatency();
    for (const d of this.rawDelay) d.setDelay(this.latency.totalSamples);
    for (let ch = 2; ch < this.convolutionDelay.length; ch++) this.convolutionDelay[ch].setDelay(this.layout.convolution ? CONVOLUTION_PARTITION_SIZE : 0);
    this.sink.latency?.(this.latency);
  }

  /** Headphone crossfeed (crossfaded in). */
  setCrossfeed(level: CrossfeedLevel): void {
    this.crossfeed.set(level);
  }

  /** Parametric EQ (crossfaded in; minimum phase, no latency). */
  setEq(bands: readonly EqBand[], preampDb: number): void {
    this.eq.set(bands, preampDb);
  }

  /** Prepared FIR room/device correction, activated only on the Processed route. */
  setConvolutionKernel(impulse: PreparedImpulse | null): void {
    this.convolver.setImpulse(impulse);
  }

  setConvolutionState(wet: number, enabled: boolean): void {
    this.convolver.setWet(wet);
    this.want({ convolution: enabled });
  }

  setTone(t: ToneSettings): void {
    this.tone.set(t);
  }

  /** Processed-path gain in dB (loudness normalization); smoothed like volume. */
  setGainDb(db: number): void {
    this.gainTarget = dbToGain(Math.max(STAGING_LIMITS.maxCutDb, Math.min(STAGING_LIMITS.maxBoostDb, db)));
  }

  /** Raw-path gain for level-matched A/B. */
  setRawGainDb(db: number): void {
    this.rawGainTarget = dbToGain(Math.max(-30, Math.min(STAGING_LIMITS.maxBoostDb, db)));
  }

  /** Visualizer analysis only — never changes what you hear. */
  setVisualsActive(on: boolean): void {
    this.visualsActive = on;
  }

  setFftSize(size: number): void {
    if (this.analyzer) this.analyzer = new SpectrumAnalyzer(size, Math.round(size * this.hopFraction));
  }

  /** Test hook: jump volume smoothing to target. */
  snapVolume(): void {
    this.tone.snap();
    this.volume = this.volumeTarget;
    this.gain = this.gainTarget;
    this.rawGain = this.rawGainTarget;
  }

  get positionSamples(): number {
    return this.pos;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get abMix(): number {
    return this.mix;
  }

  // ---- render -------------------------------------------------------------

  render(out: Float32Array[], frames: number): void {
    const outL = out[0];
    const outR = out[1] ?? out[0];
    let src0 = this.source[0];
    let src1 = this.source[1] ?? src0;
    const frame = this.frame;
    let peakL = 0;
    let peakR = 0;
    let sqL = 0;
    let sqR = 0;
    let absL = 0;
    let absR = 0;
    if (this.mono.length < frames) this.mono = new Float32Array(frames);

    for (let i = 0; i < frames; i++) {
      frame.fill(0);
      this.outgoingFrame.fill(0);
      // --- source with declick ramp
      let l = 0;
      let r = 0;
      let outgoingL = 0;
      let outgoingR = 0;
      let trackCrossfade = false;
      let outgoingGain = 1;
      let outgoingRawGain = 1;
      let pendingSwapGains: { gainDb: number; rawGainDb: number } | null = null;
      if (this.playing) {
        if (this.declick < this.declickTarget) this.declick++;
        else if (this.declick > this.declickTarget) this.declick--;

        const g = this.declick / this.declickSamples;
        if (this.pos < this.length) {
          const samplePos = this.pos;
          l = src0[this.pos] * g;
          r = src1[this.pos] * g;
          for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) frame[ch] = (this.source[ch]?.[samplePos] ?? 0) * g;
          this.pos++;
        }
        if (this.fadeSamples > 0) {
          trackCrossfade = true;
          // Equal-power track crossfade; the outgoing track keeps its own normalize gain.
          const t = (this.fadeIndex + 0.5) / this.fadeSamples;
          const gIn = Math.sin(t * Math.PI * 0.5);
          l *= gIn;
          r *= gIn;
          for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) frame[ch] *= gIn;
          if (this.fadePos < this.fadeLength) {
            const o0 = this.fadeSource[0];
            const o1 = this.fadeSource[1] ?? o0;
            const gOut = Math.cos(t * Math.PI * 0.5) * g;
            outgoingL = o0[this.fadePos] * gOut;
            outgoingR = o1[this.fadePos] * gOut;
            for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) this.outgoingFrame[ch] = (this.fadeSource[ch]?.[this.fadePos] ?? 0) * gOut;
            outgoingGain = this.fadeGain;
            outgoingRawGain = this.fadeRawGain;
            this.fadePos++;
          }
          if (++this.fadeIndex >= this.fadeSamples) this.endCrossfade();
        }

        if (this.declick === 0 && this.declickTarget === 0) {
          this.applyPending();
          // A deferred load may have swapped the buffers mid-block.
          src0 = this.source[0];
          src1 = this.source[1] ?? src0;
        }
        else if (this.loopOn && this.pending.kind === 'none' && this.pos >= this.loopB - this.declickSamples) {
          this.pending = { kind: 'jump', to: this.loopA };
          this.declickTarget = 0;
        } else if (!this.loopOn && this.pending.kind === 'none' && !this.queued && this.pos >= this.length - this.declickSamples) {
          // Fade the final few ms instead of stepping from the last sample to 0.
          this.pending = { kind: 'end' };
          this.declickTarget = 0;
        } else if (this.pos >= this.length && !this.loopOn && this.pending.kind === 'none') {
          if (this.queued) {
            pendingSwapGains = this.queuedGains;
            this.source = this.queued;
            this.length = this.queuedLength;
            this.pos = 0;
            this.queued = null;
            this.queuedLength = 0;
            this.queuedGains = null;
            this.endCrossfade();
            src0 = this.source[0];
            src1 = this.source[1] ?? src0;
            this.sink.gaplessAdvanced?.();
          } else {
            this.playing = false;
            this.declick = 0;
            this.declickTarget = 0;
            this.sink.ended();
          }
        }
      }

      // --- master volume (one-pole smoothing, zipper-free)
      this.volume += (this.volumeTarget - this.volume) * this.volumeCoef;
      l *= this.volume;
      r *= this.volume;

      // --- raw path (latency-compensated; optional level-match gain)
      this.rawGain += (this.rawGainTarget - this.rawGain) * this.volumeCoef;
      if (Math.abs(this.rawGainTarget - this.rawGain) < 1e-9) this.rawGain = this.rawGainTarget;
      let rawL = l * this.rawGain;
      let rawR = r * this.rawGain;
      if (outgoingL !== 0 || outgoingR !== 0) {
        const scale = this.volume * outgoingRawGain;
        rawL += outgoingL * scale;
        rawR += outgoingR * scale;
      }
      rawL = this.rawDelay[0].tick(rawL);
      rawR = this.rawDelay[1].tick(rawR);
      for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) {
        const dry = frame[ch] * this.volume;
        this.rawFrame[ch] = this.rawDelay[ch].tick(dry * this.rawGain + this.outgoingFrame[ch] * this.volume * outgoingRawGain);
      }

      // --- processed path: (volume, applied above) → tone/balance → normalize gain → True-Peak Limiter (last)
      this.gain += (this.gainTarget - this.gain) * this.volumeCoef;
      if (Math.abs(this.gainTarget - this.gain) < 1e-9) this.gain = this.gainTarget;
      frame[0] = l;
      frame[1] = r;
      if (outgoingL !== 0 || outgoingR !== 0) {
        const scale = this.volume * outgoingGain / Math.max(1e-6, this.gain);
        frame[0] += outgoingL * scale;
        frame[1] += outgoingR * scale;
      }
      if (trackCrossfade) {
        const scale = this.volume * outgoingGain / Math.max(1e-6, this.gain);
        for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) frame[ch] = frame[ch] * this.volume + this.outgoingFrame[ch] * scale;
      }
      this.tone.processFrame(frame);
      if (!this.eq.isBypassed) this.eq.processFrame(frame);
      if (!this.crossfeed.isBypassed) this.crossfeed.processFrame(frame);
      if (this.layout.convolution) {
        this.convolver.process(frame);
        for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) frame[ch] = this.convolutionDelay[ch].tick(frame[ch]);
      }
      if (this.gain !== 1) {
        for (let ch = 0; ch < OUTPUT_CHANNELS; ch++) frame[ch] *= this.gain;
      }
      if (this.layout.limiter) this.limiter.processFrame(frame);
      if (pendingSwapGains) {
        this.setGainDb(pendingSwapGains.gainDb);
        this.setRawGainDb(pendingSwapGains.rawGainDb);
        this.gain = this.gainTarget;
        this.rawGain = this.rawGainTarget;
      }

      // --- A/B crossfade
      if (this.mix < this.mixTarget) this.mix = Math.min(this.mixTarget, this.mix + this.mixStep);
      else if (this.mix > this.mixTarget) this.mix = Math.max(this.mixTarget, this.mix - this.mixStep);
      // Settled on one side, pass that path's samples through exactly (a + (b − a)·1 is not always b in float).
      const m = this.mix;
      let yL = m === 1 ? frame[0] : m === 0 ? rawL : rawL + (frame[0] - rawL) * m;
      let yR = m === 1 ? frame[1] : m === 0 ? rawR : rawR + (frame[1] - rawR) * m;
      for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) {
        frame[ch] = m === 1 ? frame[ch] : m === 0 ? this.rawFrame[ch] : this.rawFrame[ch] + (frame[ch] - this.rawFrame[ch]) * m;
      }

      // --- layout-change dip (look-ahead stage switched in/out)
      if (this.xfDir !== 0) {
        const g = this.xfPos <= 0 ? 0 : this.xfPos / this.xfLen;
        yL *= g;
        yR *= g;
        for (let ch = 2; ch < OUTPUT_CHANNELS; ch++) frame[ch] *= g;
        if (this.xfDir < 0) {
          if (--this.xfPos <= 0) {
            this.applyLayout();
            this.xfDir = 1;
            // stay silent until the re-sized delays are refilled with audio, then fade in
            this.xfPos = -this.latency.totalSamples;
          }
        } else if (++this.xfPos >= this.xfLen) {
          this.xfDir = 0;
          // a change requested during this dip's fade-in gets its own dip now
          if (!this.layoutMatches()) {
            this.xfDir = -1;
            this.xfPos = this.xfLen;
          }
        }
      }
      outL[i] = yL;
      if (outR !== outL) outR[i] = yR;
      for (let ch = 2; ch < out.length; ch++) out[ch][i] = ch < OUTPUT_CHANNELS ? frame[ch] : 0;

      // --- metering
      const aL = Math.abs(yL);
      const aR = Math.abs(yR);
      if (aL > peakL) peakL = aL;
      if (aR > peakR) peakR = aR;
      sqL += yL * yL;
      sqR += yR * yR;
      absL += aL;
      absR += aR;
      this.mono[i] = 0.5 * (yL + yR);
    }

    const mf = this.meterFrame;
    mf[MF.peakL] = peakL;
    mf[MF.peakR] = peakR;
    mf[MF.msL] = sqL / frames;
    mf[MF.msR] = sqR / frames;
    mf[MF.absL] = absL / frames;
    mf[MF.absR] = absR / frames;
    mf[MF.gain] = this.layout.limiter ? this.limiter.readGainReduction() : 1;
    mf[MF.frames] = frames;
    this.sink.meter(mf);
    if (this.analyzer && this.visualsActive) this.analyzer.push(this.mono.subarray(0, frames), (col) => this.sink.spectrum(col));
    this.sink.transport(this.pos, this.playing);
  }

  private applyPending(): void {
    const p = this.pending;
    this.pending = { kind: 'none' };
    if (p.kind === 'pause') {
      this.playing = false;
    } else if (p.kind === 'jump') {
      this.endCrossfade(); // a seek lands in the new track only
      this.pos = p.to;
      this.declickTarget = this.declickSamples;
    } else if (p.kind === 'end') {
      this.playing = false;
      this.pos = this.length;
      this.sink.ended();
    } else if (p.kind === 'load') {
      this.swapSource(p.channels);
      this.pos = Math.min(this.length, p.startPos);
      if (p.resume && this.length > 0) {
        this.playing = true;
        this.declickTarget = this.declickSamples;
      }
    } else {
      this.playing = false;
    }
  }
}
