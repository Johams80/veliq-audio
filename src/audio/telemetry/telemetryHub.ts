import type { OutputAnalysisFrame } from './outputAnalysis';
import { peekEngine } from '../engine/engineInstance';

export type MeterListener = (frame: Float32Array, sampleRate: number) => void;
export type SpectrumListener = (column: Float32Array, bins: number, sampleRate: number) => void;
export type FrameListener = (dtSec: number) => void;

/**
 * One requestAnimationFrame pump per page. Each display frame it drains the
 * engine's telemetry exactly once and fans frames out to every canvas, then
 * lets each canvas draw. Nothing here touches React state.
 */
class TelemetryHub {
  private meters = new Set<MeterListener>();
  private spectra = new Set<SpectrumListener>();
  private outputAnalysis = new Set<(frame: OutputAnalysisFrame) => void>();
  private analysisEngine: ReturnType<typeof peekEngine> = null;
  private spectrumEngine: ReturnType<typeof peekEngine> = null;
  private frames = new Set<FrameListener>();
  private raf = 0;
  private last = 0;
  private analyserBuf: Float32Array<ArrayBuffer> | null = null;

  onMeter(l: MeterListener): () => void {
    this.meters.add(l);
    this.ensure();
    return () => this.meters.delete(l);
  }

  onSpectrum(l: SpectrumListener): () => void {
    this.spectra.add(l);
    this.ensure();
    return () => {
      this.spectra.delete(l);
      if (this.spectra.size === 0) {
        this.spectrumEngine?.setSpectrumActive?.(false);
        this.spectrumEngine = null;
      }
    };
  }

  onOutputAnalysis(listener: (frame: OutputAnalysisFrame) => void): () => void {
    this.outputAnalysis.add(listener);
    this.ensure();
    return () => {
      this.outputAnalysis.delete(listener);
      if (this.outputAnalysis.size === 0) {
        this.analysisEngine?.setOutputAnalysis?.(false);
        this.analysisEngine = null;
      }
    };
  }

  onFrame(l: FrameListener): () => void {
    this.frames.add(l);
    this.ensure();
    return () => this.frames.delete(l);
  }

  private ensure(): void {
    if (this.raf || typeof requestAnimationFrame !== 'function') return;
    this.last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - this.last) / 1000);
      this.last = now;
      this.pump(dt);
      if (this.meters.size + this.spectra.size + this.outputAnalysis.size + this.frames.size > 0) this.raf = requestAnimationFrame(tick);
      else this.raf = 0;
    };
    this.raf = requestAnimationFrame(tick);
  }

  private pump(dt: number): void {
    const engine = peekEngine();
    if (this.outputAnalysis.size && engine !== this.analysisEngine) {
      this.analysisEngine?.setOutputAnalysis?.(false);
      this.analysisEngine = engine;
      engine?.setOutputAnalysis?.(true);
    }
    if (this.spectra.size && engine !== this.spectrumEngine) {
      this.spectrumEngine?.setSpectrumActive?.(false);
      this.spectrumEngine = engine;
      engine?.setSpectrumActive?.(true);
    }
    if (engine) {
      const t = engine.telemetry();
      const sr = t.sampleRate();
      if (this.meters.size) t.drainMeters((f) => this.meters.forEach((l) => l(f, sr)));
      if (this.outputAnalysis.size) t.drainOutputAnalysis?.((f) => this.outputAnalysis.forEach((listener) => listener(f)));
      if (this.spectra.size) {
        const delivered = t.drainSpectrum((col, bins) => this.spectra.forEach((l) => l(col, bins, sr)));
        const analyser = delivered === 0 ? engine.analyser() : null;
        if (analyser && engine.telemetry().isPlaying()) {
          const bins = analyser.frequencyBinCount;
          if (!this.analyserBuf || this.analyserBuf.length !== bins) this.analyserBuf = new Float32Array(bins);
          analyser.getFloatFrequencyData(this.analyserBuf);
          // AnalyserNode omits the Nyquist bin; consumers accept `bins` explicitly.
          this.spectra.forEach((l) => l(this.analyserBuf!, bins, sr));
        }
      }
    }
    this.frames.forEach((l) => l(dt));
  }
}

export const telemetryHub = new TelemetryHub();
