import type { LibraryFile } from '../../platform/nativeFile';
import { APP_CONFIG } from '../../config/app.config';
import { isTauri } from '../../platform/tauri';
import { withCueTags, type CueRegion } from './cue';
import { dffSoundEnd, dsfMetadataOffset, oggDurationFromTail, parseDffChunks, parseId3, parseMetadata, type TrackMetadata } from './metadata';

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
export async function decodeFile(file: LibraryFile, ctx: BaseAudioContext, metadata?: TrackMetadata, shared = false, region?: CueRegion): Promise<DecodedTrack> {
  const bytes = await file.arrayBuffer();
  // Parse metadata before decodeAudioData detaches `bytes`, avoiding an extra full-file copy.
  const full = parseMetadata(bytes, file.name, file.size);
  const meta = withCueTags(full.container === 'unknown' && metadata ? metadata : full, region);
  let audio: AudioBuffer;
  try {
    audio = await ctx.decodeAudioData(bytes);
  } catch (err) {
    throw new Error(`This browser cannot decode "${file.name}" (${meta.codec}). ${err instanceof Error ? err.message : ''}`.trim());
  }
  if (audio.numberOfChannels > 8) {
    throw new Error(`“${file.name}” has ${audio.numberOfChannels} channels. VELIQ supports up to 8 channels (7.1).`);
  }
  // A CUE track plays frames [start, end) of the file (CUE frames are 1/75 s).
  const from = region ? Math.min(audio.length, Math.floor((region.start * audio.sampleRate) / 75)) : 0;
  const to = region && region.end !== null ? Math.min(audio.length, Math.floor((region.end * audio.sampleRate) / 75)) : audio.length;
  const channels: Float32Array[] = [];
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const src = audio.getChannelData(c).subarray(from, Math.max(from, to));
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
    durationSec: Math.max(0, to - from) / audio.sampleRate,
  };
}

/** Reads just enough of the file to learn its native rate before creating a context. */
export async function sniffMetadata(file: LibraryFile): Promise<TrackMetadata> {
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
  // DSD keeps its tags after the sound data, past the first MiB.
  if (meta.container === 'dsf' && meta.title === undefined) {
    const at = dsfMetadataOffset(new DataView(head));
    if (at > head.byteLength && at < file.size) {
      const tag = await file.slice(at, Math.min(file.size, at + (4 << 20))).arrayBuffer();
      parseId3(new DataView(tag), 0, meta);
    }
  }
  if (meta.container === 'dff' && meta.title === undefined) {
    const sound = await file.slice(0, Math.min(file.size, 64 << 10)).arrayBuffer();
    const at = dffSoundEnd(new DataView(sound));
    if (at > 0 && at < file.size) {
      const tail = await file.slice(at, Math.min(file.size, at + (4 << 20))).arrayBuffer();
      const dv = new DataView(tail);
      parseDffChunks(dv, 0, dv.byteLength, meta);
    }
  }
  return meta;
}
