import { FFT } from './fft';

/** Fixed hop keeps the real-time cost predictable and makes A/B latency explicit. */
export const CONVOLUTION_PARTITION_SIZE = 128;
export const CONVOLUTION_FFT_SIZE = CONVOLUTION_PARTITION_SIZE * 2;
export const MAX_IMPULSE_FRAMES = 16_384;

export interface PreparedImpulse {
  partitions: number;
  leftReal: Float32Array;
  leftImag: Float32Array;
  rightReal: Float32Array;
  rightImag: Float32Array;
}

export interface ImpulseResponse {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
}

/** Decode PCM or IEEE float WAV impulse responses (mono/stereo only). */
export function decodeImpulseWav(buffer: ArrayBuffer): ImpulseResponse {
  const view = new DataView(buffer);
  const text = (offset: number, length: number) => String.fromCharCode(...new Uint8Array(buffer, offset, length));
  if (buffer.byteLength < 44 || text(0, 4) !== 'RIFF' || text(8, 4) !== 'WAVE') throw new Error('Choose a RIFF/WAVE impulse response.');
  let format = 0, channels = 0, sampleRate = 0, bits = 0, dataOffset = -1, dataSize = 0;
  for (let p = 12; p + 8 <= buffer.byteLength;) {
    const id = text(p, 4), size = view.getUint32(p + 4, true), start = p + 8;
    if (start + size > buffer.byteLength) throw new Error('The WAV file has a truncated chunk.');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('The WAV format chunk is incomplete.');
      format = view.getUint16(start, true); channels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true); bits = view.getUint16(start + 14, true);
      if (format === 0xfffe && size >= 40) format = view.getUint16(start + 24, true);
    } else if (id === 'data') { dataOffset = start; dataSize = size; }
    p = start + size + (size & 1);
  }
  if (channels !== 1 && channels !== 2) throw new Error('Use a mono or stereo impulse response.');
  if (sampleRate < 8000 || sampleRate > 384000) throw new Error('The impulse sample rate is outside 8–384 kHz.');
  if (dataOffset < 0 || ![1, 3].includes(format) || ![16, 24, 32].includes(bits) || (format === 3 && bits !== 32)) throw new Error('Supported WAV data is PCM 16/24/32-bit or IEEE float 32-bit.');
  const bytes = bits / 8, frames = Math.floor(dataSize / (bytes * channels));
  if (!frames) throw new Error('The impulse response contains no samples.');
  if (frames > MAX_IMPULSE_FRAMES) throw new Error(`The impulse response is longer than ${MAX_IMPULSE_FRAMES} samples.`);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) for (let ch = 0; ch < channels; ch++) {
    const at = dataOffset + (i * channels + ch) * bytes;
    let value: number;
    if (format === 3) value = view.getFloat32(at, true);
    else if (bits === 16) value = view.getInt16(at, true) / 32768;
    else if (bits === 24) { let n = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16); if (n & 0x800000) n |= 0xff000000; value = n / 8388608; }
    else value = view.getInt32(at, true) / 2147483648;
    if (!Number.isFinite(value)) throw new Error('The impulse contains a non-finite sample.');
    if (ch === 0) left[i] = value;
    if (ch === 1) right[i] = value;
  }
  if (channels === 1) right.set(left);
  return { sampleRate, left, right };
}

/** Windowed-sinc conversion for an IR; applied before spectral partitioning. */
export function resampleImpulse(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const length = Math.min(MAX_IMPULSE_FRAMES, Math.max(1, Math.round(input.length * toRate / fromRate)));
  const out = new Float32Array(length);
  const cutoff = Math.min(1, toRate / fromRate), radius = 16;
  for (let i = 0; i < length; i++) {
    const x = i * fromRate / toRate, center = Math.floor(x);
    let sum = 0, weight = 0;
    for (let j = -radius + 1; j <= radius; j++) {
      const at = center + j;
      if (at < 0 || at >= input.length) continue;
      const d = (x - at) * cutoff;
      const sinc = Math.abs(d) < 1e-9 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
      const window = 0.5 + 0.5 * Math.cos(Math.PI * (x - at) / radius);
      const w = cutoff * sinc * Math.max(0, window);
      sum += input[at]! * w; weight += w;
    }
    out[i] = weight ? sum / weight : 0;
  }
  return out;
}

/** Prepare one mono or stereo impulse response outside the audio render loop. */
export function prepareImpulse(left: Float32Array, right?: Float32Array): PreparedImpulse {
  if (!left.length) throw new RangeError('Impulse response is empty');
  if (left.length > MAX_IMPULSE_FRAMES || (right && right.length > MAX_IMPULSE_FRAMES)) throw new RangeError(`Impulse response exceeds ${MAX_IMPULSE_FRAMES} samples`);
  const n = CONVOLUTION_FFT_SIZE;
  const fft = new FFT(n);
  const partitions = Math.ceil(Math.max(left.length, right?.length ?? 0) / CONVOLUTION_PARTITION_SIZE);
  const lre = new Float32Array(partitions * n);
  const lim = new Float32Array(partitions * n);
  const rre = new Float32Array(partitions * n);
  const rim = new Float32Array(partitions * n);
  const workRe = new Float64Array(n);
  const workIm = new Float64Array(n);
  const channels = [left, right ?? left];
  const outRe = [lre, rre];
  const outIm = [lim, rim];
  for (let ch = 0; ch < 2; ch++) {
    const ir = channels[ch]!;
    for (let p = 0; p < partitions; p++) {
      workRe.fill(0);
      workIm.fill(0);
      const start = p * CONVOLUTION_PARTITION_SIZE;
      for (let i = 0; i < CONVOLUTION_PARTITION_SIZE && start + i < ir.length; i++) workRe[i] = ir[start + i]!;
      fft.forward(workRe, workIm);
      outRe[ch]!.set(workRe, p * n);
      outIm[ch]!.set(workIm, p * n);
    }
  }
  return { partitions, leftReal: lre, leftImag: lim, rightReal: rre, rightImag: rim };
}

/** Uniform partitioned overlap-add FIR. One hop of latency, no render-time allocation. */
export class PartitionedConvolver {
  private readonly fft = new FFT(CONVOLUTION_FFT_SIZE);
  private readonly inputL = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly inputR = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly outputL = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly outputR = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly dryL = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly dryR = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly overlapL = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly overlapR = new Float64Array(CONVOLUTION_PARTITION_SIZE);
  private readonly xRealL = new Float32Array(MAX_PARTITIONS * CONVOLUTION_FFT_SIZE);
  private readonly xImagL = new Float32Array(MAX_PARTITIONS * CONVOLUTION_FFT_SIZE);
  private readonly xRealR = new Float32Array(MAX_PARTITIONS * CONVOLUTION_FFT_SIZE);
  private readonly xImagR = new Float32Array(MAX_PARTITIONS * CONVOLUTION_FFT_SIZE);
  private readonly workReal = new Float64Array(CONVOLUTION_FFT_SIZE);
  private readonly workImag = new Float64Array(CONVOLUTION_FFT_SIZE);
  private kernel: PreparedImpulse | null = null;
  private partitions = 0;
  private historyPos = 0;
  private inputPos = 0;
  private outputPos = 0;
  private wet = 1;
  private wetTarget = 1;
  private readonly wetStep: number;

  constructor(sampleRate = 48000) {
    this.wetStep = 1 / Math.max(1, Math.round(sampleRate * 0.02));
  }

  setImpulse(kernel: PreparedImpulse | null): void {
    if (kernel && (kernel.partitions < 1 || kernel.partitions > MAX_PARTITIONS)) throw new RangeError('Invalid impulse partition count');
    const changed = kernel !== this.kernel;
    if (changed) this.wet = 0;
    this.kernel = kernel;
    this.partitions = kernel?.partitions ?? 0;
    if (changed) this.reset();
  }

  setWet(wet: number): void {
    this.wetTarget = Math.max(0, Math.min(1, Number.isFinite(wet) ? wet : 1));
  }

  /** Replaces a channel frame in place; fixed 128-sample wet/dry delay. */
  process(frame: Float64Array): void {
    const left = frame[0]!, right = frame[1]!;
    const i = this.inputPos;
    const o = this.outputPos;
    const dryL = this.dryL[o]!;
    const dryR = this.dryR[o]!;
    const wetL = this.outputL[o]!;
    const wetR = this.outputR[o]!;
    this.dryL[i] = left;
    this.dryR[i] = right;
    this.inputL[i] = left;
    this.inputR[i] = right;
    this.outputPos = (o + 1) % CONVOLUTION_PARTITION_SIZE;
    this.inputPos = (i + 1) % CONVOLUTION_PARTITION_SIZE;
    if (this.inputPos === 0 && this.kernel) this.processBlock();
    if (this.wet < this.wetTarget) this.wet = Math.min(this.wetTarget, this.wet + this.wetStep);
    else if (this.wet > this.wetTarget) this.wet = Math.max(this.wetTarget, this.wet - this.wetStep);
    const w = this.wet;
    frame[0] = dryL * (1 - w) + wetL * w;
    frame[1] = dryR * (1 - w) + wetR * w;
  }

  reset(): void {
    this.inputL.fill(0); this.inputR.fill(0);
    this.outputL.fill(0); this.outputR.fill(0);
    this.dryL.fill(0); this.dryR.fill(0);
    this.overlapL.fill(0); this.overlapR.fill(0);
    this.xRealL.fill(0); this.xImagL.fill(0); this.xRealR.fill(0); this.xImagR.fill(0);
    this.historyPos = 0; this.inputPos = 0; this.outputPos = 0;
  }

  private processChannel(input: Float64Array, xRe: Float32Array, xIm: Float32Array, hRe: Float32Array, hIm: Float32Array, overlap: Float64Array, output: Float64Array): void {
    const n = CONVOLUTION_FFT_SIZE;
    const psize = CONVOLUTION_PARTITION_SIZE;
    this.workReal.fill(0); this.workImag.fill(0);
    for (let i = 0; i < psize; i++) this.workReal[i] = input[i]!;
    this.fft.forward(this.workReal, this.workImag);
    const offset = this.historyPos * n;
    for (let i = 0; i < n; i++) { xRe[offset + i] = this.workReal[i]!; xIm[offset + i] = this.workImag[i]!; }
    this.workReal.fill(0); this.workImag.fill(0);
    for (let p = 0; p < this.partitions; p++) {
      const xOffset = ((this.historyPos - p + MAX_PARTITIONS) % MAX_PARTITIONS) * n;
      const hOffset = p * n;
      const xr = xRe, xi = xIm;
      const hr = hRe, hi = hIm;
      for (let k = 0; k < n; k++) {
        const a = xr[xOffset + k]!; const b = xi[xOffset + k]!;
        const c = hr[hOffset + k]!; const d = hi[hOffset + k]!;
        this.workReal[k] += a * c - b * d;
        this.workImag[k] += a * d + b * c;
      }
    }
    this.fft.inverse(this.workReal, this.workImag);
    for (let i = 0; i < psize; i++) {
      output[i] = this.workReal[i]! + overlap[i]!;
      overlap[i] = this.workReal[i + psize]!;
    }
  }

  private processBlock(): void {
    const k = this.kernel!;
    this.processChannel(this.inputL, this.xRealL, this.xImagL, k.leftReal, k.leftImag, this.overlapL, this.outputL);
    this.processChannel(this.inputR, this.xRealR, this.xImagR, k.rightReal, k.rightImag, this.overlapR, this.outputR);
    this.historyPos = (this.historyPos + 1) % MAX_PARTITIONS;
  }
}

const MAX_PARTITIONS = Math.ceil(MAX_IMPULSE_FRAMES / CONVOLUTION_PARTITION_SIZE);
