/**
 * Single-producer / single-consumer frame ring over (Shared)ArrayBuffer.
 *
 * The audio thread writes fixed-stride Float32 frames and publishes them with
 * an atomic store of the write counter; the UI thread polls in its rAF loop.
 * No locks, no allocation, no blocking on the audio thread. If the reader
 * falls more than `capacity` frames behind it skips ahead (meters only care
 * about recent data). Works on a plain ArrayBuffer too, which is how the
 * MessagePort fallback reuses the same reader API.
 */
export interface RingBuffers {
  header: ArrayBufferLike;
  data: ArrayBufferLike;
  capacity: number;
  stride: number;
}

const H_WRITE = 0;
const H_USED = 1; // floats actually used in each frame (≤ stride), e.g. spectrum bins
const HEADER_INTS = 2;

export function allocateRing(capacity: number, stride: number, shared: boolean): RingBuffers {
  const Ctor = shared ? SharedArrayBuffer : ArrayBuffer;
  return {
    header: new Ctor(HEADER_INTS * 4),
    data: new Ctor(capacity * stride * 4),
    capacity,
    stride,
  };
}

export class RingWriter {
  private readonly header: Int32Array;
  private readonly data: Float32Array;
  private readonly capacity: number;
  private readonly stride: number;

  constructor(buffers: RingBuffers) {
    this.header = new Int32Array(buffers.header);
    this.data = new Float32Array(buffers.data);
    this.capacity = buffers.capacity;
    this.stride = buffers.stride;
  }

  write(frame: ArrayLike<number>, used = frame.length): void {
    const n = Math.min(used, this.stride);
    const w = Atomics.load(this.header, H_WRITE);
    const base = (w % this.capacity) * this.stride;
    for (let i = 0; i < n; i++) this.data[base + i] = frame[i];
    Atomics.store(this.header, H_USED, n);
    Atomics.store(this.header, H_WRITE, (w + 1) | 0);
  }
}

export class RingReader {
  private readonly header: Int32Array;
  private readonly data: Float32Array;
  private readonly capacity: number;
  private readonly stride: number;
  private read = 0;

  constructor(buffers: RingBuffers) {
    this.header = new Int32Array(buffers.header);
    this.data = new Float32Array(buffers.data);
    this.capacity = buffers.capacity;
    this.stride = buffers.stride;
  }

  /** Invokes `cb` for every unread frame (oldest first). Returns frames delivered. */
  drain(cb: (frame: Float32Array, used: number) => void, maxFrames = this.capacity): number {
    const w = Atomics.load(this.header, H_WRITE);
    let pending = (w - this.read) | 0;
    if (pending < 0 || pending > this.capacity) {
      this.read = (w - Math.min(this.capacity, maxFrames)) | 0;
      pending = (w - this.read) | 0;
    }
    if (pending > maxFrames) {
      this.read = (w - maxFrames) | 0;
      pending = maxFrames;
    }
    const used = Atomics.load(this.header, H_USED);
    for (let i = 0; i < pending; i++) {
      const slot = ((this.read + i) >>> 0) % this.capacity;
      cb(this.data.subarray(slot * this.stride, slot * this.stride + this.stride), used);
    }
    this.read = w;
    return pending;
  }
}

/**
 * Shared transport state: [positionSamples (int32), playing (0/1), endedCounter].
 * Position as int32 covers > 6 h at 96 kHz.
 */
export const STATE_INTS = 4;
export const ST = { position: 0, playing: 1, ended: 2, sampleRate: 3 } as const;
