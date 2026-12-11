import { APP_CONFIG } from '../../config/app.config';
import { isTauri } from '../../platform/tauri';
import { oggDurationFromTail, parseMetadata, type TrackMetadata } from './metadata';

export interface DecodedTrack {
  id: number;
  fileName: string;
  fileSize: number;
  metadata: TrackMetadata;
  /** De-interleaved float PCM at `decodedRate`. */
  channels: Float32Array[];
  decodedRate: number;
  /** True when the browser resampled during decode (decodedRate ≠ source rate). */
  resampledOnDecode: boolean;
  durationSec: number;
}

let nextId = 1;

export function supportedFileExtensions(native = isTauri()): readonly string[] {
  const audio = APP_CONFIG.audio;
  return [...audio.supportedExtensions, ...(native ? audio.nativeOnlyExtensions : audio.browserOnlyExtensions)];
}

export function isSupportedFileName(name: string, native = isTauri()): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return supportedFileExtensions(native).includes(ext);
}

/**
 * Decodes with the browser's codec (decodeAudioData always outputs float32 at
 * the given context's rate). The engine creates its AudioContext at the
 * file's native rate first, so decode resampling only happens when the
 * browser refuses that rate — and we report it.
 */
export async function decodeFile(file: File, ctx: BaseAudioContext, metadata?: TrackMetadata, shared = false): Promise<DecodedTrack> {
  const bytes = await file.arrayBuffer();
  // Parse metadata before decodeAudioData detaches `bytes`, avoiding an extra full-file copy.
  const full = parseMetadata(bytes, file.name, file.size);
  const meta = full.container === 'unknown' && metadata ? metadata : full;
  let audio: AudioBuffer;
  try {
    audio = await ctx.decodeAudioData(bytes);
  } catch (err) {
    throw new Error(`This browser cannot decode "${file.name}" (${meta.codec}). ${err instanceof Error ? err.message : ''}`.trim());
  }
  if (audio.numberOfChannels > 2) {
    throw new Error(`“${file.name}” has ${audio.numberOfChannels} channels. VELIQ requires a mono or stereo file.`);
  }
  const channels: Float32Array[] = [];
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const src = audio.getChannelData(c);
    if (shared && typeof SharedArrayBuffer !== 'undefined') {
      const dst = new Float32Array(new SharedArrayBuffer(src.length * 4));
      dst.set(src);
      channels.push(dst);
    } else {
      channels.push(src.slice());
    }
  }
  return {
    id: nextId++,
    fileName: file.name,
    fileSize: file.size,
    metadata: meta,
    channels,
    decodedRate: audio.sampleRate,
    resampledOnDecode: meta.sampleRate !== undefined && meta.sampleRate !== audio.sampleRate,
    durationSec: audio.duration,
  };
}

/** Reads just enough of the file to learn its native rate before creating a context. */
export async function sniffMetadata(file: File): Promise<TrackMetadata> {
  // 1 MiB covers headers + ID3 art in nearly all files; MP4 moov-at-end needs the whole file.
  const head = await file.slice(0, Math.min(file.size, 1 << 20)).arrayBuffer();
  let meta = parseMetadata(head, file.name, file.size);
  if (meta.container === 'mp4' && (meta.sampleRate === undefined || meta.durationSec === undefined) && file.size > head.byteLength) {
    meta = parseMetadata(await file.arrayBuffer(), file.name, file.size);
  }
  if (meta.container === 'ogg' && meta.durationSec === undefined) {
    const tail = await file.slice(Math.max(0, file.size - 65536)).arrayBuffer();
    meta.durationSec = oggDurationFromTail(tail, meta);
  }
  return meta;
}
