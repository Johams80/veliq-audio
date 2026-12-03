import { FFT } from './fft';
import { coherentGain, makeWindow, type WindowType } from './windows';

export type ColumnCallback = (magnitudesDb: Float32Array) => void;

/**
 * Streaming analysis-only STFT for the spectrogram. Emits one column of
 * N/2 + 1 magnitudes in dBFS (sine-calibrated: a full-scale sine reads 0 dB in
 * its bin) every `hop` samples. Allocation-free after construction.
 */
export class SpectrumAnalyzer {
  readonly fftSize: number;
  readonly hop: number;
  readonly bins: number;
  private readonly fft: FFT;
  private readonly win: Float64Array;
  private readonly scale: number;
  private readonly ring: Float64Array;
  private writePos = 0;
  private sinceLast = 0;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private readonly column: Float32Array;

  constructor(fftSize: number, hop: number, window: WindowType = 'blackman-harris') {
    this.fftSize = fftSize;
    this.hop = hop;
    this.bins = fftSize / 2 + 1;
    this.fft = new FFT(fftSize);
    this.win = makeWindow(window, fftSize);
    this.scale = 2 / (fftSize * coherentGain(this.win));
    this.ring = new Float64Array(fftSize);
    this.re = new Float64Array(fftSize);
    this.im = new Float64Array(fftSize);
    this.column = new Float32Array(this.bins);
  }

  push(samples: ArrayLike<number>, onColumn: ColumnCallback): void {
    const n = this.fftSize;
    for (let i = 0; i < samples.length; i++) {
      this.ring[this.writePos] = samples[i];
      this.writePos = (this.writePos + 1) & (n - 1);
      if (++this.sinceLast >= this.hop) {
        this.sinceLast = 0;
        this.compute();
        onColumn(this.column);
      }
    }
  }

  private compute(): void {
    const n = this.fftSize;
    for (let i = 0; i < n; i++) {
      this.re[i] = this.ring[(this.writePos + i) & (n - 1)] * this.win[i];
      this.im[i] = 0;
    }
    this.fft.forward(this.re, this.im);
    for (let k = 0; k < this.bins; k++) {
      const mag = Math.hypot(this.re[k], this.im[k]) * this.scale;
      this.column[k] = mag > 1e-12 ? 20 * Math.log10(mag) : -240;
    }
  }
}
