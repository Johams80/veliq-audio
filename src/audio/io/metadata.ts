/**
 * Dependency-free container/metadata parser for WAV, AIFF, FLAC, MP3 (ID3v2 + MPEG
 * frame header), Ogg (Vorbis / Opus / FLAC-in-Ogg), MP4/M4A (AAC, ALAC) and DSD (DSF, DSDIFF).
 *
 * We parse containers ourselves because `decodeAudioData` always returns
 * float32 at the AudioContext rate — it hides the source bit depth and the
 * native sample rate, which an audiophile player must report truthfully.
 */
export interface TrackMetadata {
  container: 'wav' | 'aiff' | 'flac' | 'mp3' | 'ogg' | 'mp4' | 'dsf' | 'dff' | 'unknown';
  codec: string;
  title?: string;
  artist?: string;
  album?: string;
  sampleRate?: number;
  /** Source bit depth for PCM/lossless codecs. Lossy codecs have none. */
  bitDepth?: number;
  channels?: number;
  /** Bits per second, when the container states it (MP3 frame, WAV). */
  bitrate?: number;
  lossless: boolean;
  /** Duration from the container header, when it states one. */
  durationSec?: number;
  /** True when duration is estimated (e.g. CBR MP3 from file size). */
  durationEstimated?: boolean;
  /** Embedded cover art (front cover preferred). */
  picture?: EmbeddedPicture;
}

export interface EmbeddedPicture {
  mime: string;
  data: Uint8Array;
  /** ID3/FLAC picture type; 3 = front cover. */
  type: number;
}

/** Keep the front cover if present, otherwise the first picture seen. */
function offerPicture(meta: TrackMetadata, pic: EmbeddedPicture | null): void {
  if (!pic || pic.data.byteLength === 0) return;
  if (!meta.picture || (meta.picture.type !== 3 && pic.type === 3)) meta.picture = pic;
}

/** FLAC / Vorbis METADATA_BLOCK_PICTURE structure (big-endian). */
function parseFlacPicture(dv: DataView, off: number, end: number): EmbeddedPicture | null {
  try {
    const type = dv.getUint32(off);
    const mimeLen = dv.getUint32(off + 4);
    const mime = ascii(dv, off + 8, mimeLen);
    let p = off + 8 + mimeLen;
    const descLen = dv.getUint32(p);
    p += 4 + descLen + 16;
    const len = dv.getUint32(p);
    p += 4;
    if (p + len > end) return null;
    return { mime: mime || 'image/jpeg', type, data: new Uint8Array(dv.buffer, dv.byteOffset + p, len).slice() };
  } catch {
    return null;
  }
}

function sniffImageMime(b: Uint8Array): string {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}

const ascii = (dv: DataView, off: number, len: number) => {
  let s = '';
  for (let i = 0; i < len && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
  return s;
};

const utf8 = new TextDecoder('utf-8');
const latin1 = new TextDecoder('latin1');

export function parseMetadata(buf: ArrayBuffer, fileName = '', fileSize = buf.byteLength): TrackMetadata {
  const dv = new DataView(buf);
  if (dv.byteLength < 12) return { container: 'unknown', codec: 'unknown', lossless: false };
  const magic4 = ascii(dv, 0, 4);
  if (magic4 === 'RIFF' && ascii(dv, 8, 4) === 'WAVE') return parseWav(dv);
  const form = ascii(dv, 8, 4);
  if (magic4 === 'FORM' && (form === 'AIFF' || form === 'AIFC')) return parseAiff(dv, form === 'AIFC');
  if (magic4 === 'fLaC') return parseFlac(dv, 4);
  if (magic4 === 'DSD ') return parseDsf(dv);
  if (magic4 === 'FRM8' && ascii(dv, 12, 4) === 'DSD ') return parseDff(dv);
  if (magic4 === 'OggS') return parseOgg(dv);
  if (ascii(dv, 4, 4) === 'ftyp') return parseMp4(dv);
  if (ascii(dv, 0, 3) === 'ID3' || (dv.getUint8(0) === 0xff && (dv.getUint8(1) & 0xe0) === 0xe0)) return parseMp3(dv, fileSize);
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return { container: 'unknown', codec: ext || 'unknown', lossless: false };
}

function parseAiff(dv: DataView, compressed: boolean): TrackMetadata {
  const meta: TrackMetadata = { container: 'aiff', codec: compressed ? 'AIFF-C' : 'PCM', lossless: !compressed };
  for (let off = 12; off + 8 <= dv.byteLength;) {
    const size = dv.getUint32(off + 4);
    const body = off + 8;
    if (ascii(dv, off, 4) === 'COMM' && size >= (compressed ? 22 : 18) && body + size <= dv.byteLength) {
      const format = compressed ? ascii(dv, body + 18, 4) : 'NONE';
      const isPcm = ['NONE', 'twos', 'sowt', 'in24', 'in32', 'fl32', 'FL32', 'fl64', 'FL64'].includes(format);
      const exponent = dv.getUint16(body + 8);
      const mantissa = dv.getUint32(body + 10) * 2 ** -31 + dv.getUint32(body + 14) * 2 ** -63;
      const rate = exponent > 0 && exponent < 0x7fff ? mantissa * 2 ** (exponent - 16383) : 0;
      meta.channels = dv.getUint16(body);
      meta.lossless = isPcm;
      meta.codec = isPcm ? 'PCM' : `AIFF-C (${format})`;
      meta.bitDepth = isPcm ? dv.getUint16(body + 6) : undefined;
      if (Number.isFinite(rate) && rate > 0) {
        meta.sampleRate = rate;
        meta.durationSec = dv.getUint32(body + 2) / rate;
      }
      break;
    }
    off = body + size + (size % 2);
  }
  return meta;
}

// ---------------------------------------------------------------- WAV
function parseWav(dv: DataView): TrackMetadata {
  const meta: TrackMetadata = { container: 'wav', codec: 'PCM', lossless: true };
  let off = 12;
  while (off + 8 <= dv.byteLength) {
    const id = ascii(dv, off, 4);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ') {
      let format = dv.getUint16(body, true);
      meta.channels = dv.getUint16(body + 2, true);
      meta.sampleRate = dv.getUint32(body + 4, true);
      meta.bitrate = dv.getUint32(body + 8, true) * 8;
      meta.bitDepth = dv.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 40) {
        meta.bitDepth = dv.getUint16(body + 18, true) || meta.bitDepth; // valid bits per sample
        format = dv.getUint16(body + 24, true); // sub-format GUID first 2 bytes
      }
      meta.codec = format === 3 ? 'IEEE float' : format === 1 ? 'PCM' : `WAVE format 0x${format.toString(16)}`;
      meta.lossless = format === 1 || format === 3;
    } else if (id === 'data' && meta.bitrate) {
      meta.durationSec = (size * 8) / meta.bitrate;
    } else if (id === 'LIST' && ascii(dv, body, 4) === 'INFO') {
      let p = body + 4;
      while (p + 8 <= body + size) {
        const sid = ascii(dv, p, 4);
        const ssize = dv.getUint32(p + 4, true);
        const text = latin1.decode(new Uint8Array(dv.buffer, dv.byteOffset + p + 8, Math.min(ssize, dv.byteLength - p - 8))).replace(/\0+$/, '');
        if (sid === 'INAM') meta.title = text;
        else if (sid === 'IART') meta.artist = text;
        else if (sid === 'IPRD') meta.album = text;
        p += 8 + ssize + (ssize & 1);
      }
    }
    off = body + size + (size & 1);
  }
  return meta;
}

// ---------------------------------------------------------------- FLAC
function applyVorbisComments(meta: TrackMetadata, dv: DataView, off: number, end: number): void {
  try {
    const vendorLen = dv.getUint32(off, true);
    let p = off + 4 + vendorLen;
    const count = dv.getUint32(p, true);
    p += 4;
    for (let i = 0; i < count && p + 4 <= end; i++) {
      const len = dv.getUint32(p, true);
      const s = utf8.decode(new Uint8Array(dv.buffer, dv.byteOffset + p + 4, Math.min(len, end - p - 4)));
      p += 4 + len;
      const eq = s.indexOf('=');
      if (eq < 0) continue;
      const key = s.slice(0, eq).toUpperCase();
      const val = s.slice(eq + 1);
      if (key === 'TITLE') meta.title = val;
      else if (key === 'ARTIST') meta.artist = val;
      else if (key === 'ALBUM') meta.album = val;
      else if (key === 'METADATA_BLOCK_PICTURE' && typeof atob === 'function') {
        const bin = atob(val.replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        offerPicture(meta, parseFlacPicture(new DataView(bytes.buffer), 0, bytes.length));
      }
    }
  } catch {
    /* truncated comment block: keep what we have */
  }
}

function parseStreamInfo(meta: TrackMetadata, dv: DataView, off: number): void {
  // STREAMINFO: 20-bit sample rate, 3-bit channels−1, 5-bit bps−1 starting at byte 10.
  const b10 = dv.getUint8(off + 10);
  const b11 = dv.getUint8(off + 11);
  const b12 = dv.getUint8(off + 12);
  const b13 = dv.getUint8(off + 13);
  meta.sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
  meta.channels = ((b12 >> 1) & 0x07) + 1;
  meta.bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
  const total = (b13 & 0x0f) * 4294967296 + dv.getUint32(off + 14);
  if (total > 0 && meta.sampleRate) meta.durationSec = total / meta.sampleRate;
}

function parseFlac(dv: DataView, start: number): TrackMetadata {
  const meta: TrackMetadata = { container: 'flac', codec: 'FLAC', lossless: true };
  let off = start;
  for (;;) {
    if (off + 4 > dv.byteLength) break;
    const hdr = dv.getUint8(off);
    const last = (hdr & 0x80) !== 0;
    const type = hdr & 0x7f;
    const len = (dv.getUint8(off + 1) << 16) | (dv.getUint8(off + 2) << 8) | dv.getUint8(off + 3);
    const body = off + 4;
    if (type === 0) parseStreamInfo(meta, dv, body);
    else if (type === 4) applyVorbisComments(meta, dv, body, Math.min(dv.byteLength, body + len));
    else if (type === 6) offerPicture(meta, parseFlacPicture(dv, body, Math.min(dv.byteLength, body + len)));
    off = body + len;
    if (last) break;
  }
  return meta;
}

// ---------------------------------------------------------------- Ogg
function parseOgg(dv: DataView): TrackMetadata {
  const meta: TrackMetadata = { container: 'ogg', codec: 'Ogg', lossless: false };
  // Walk the first few pages and inspect packet payloads.
  let off = 0;
  let pages = 0;
  while (off + 27 <= dv.byteLength && pages < 8 && ascii(dv, off, 4) === 'OggS') {
    const segs = dv.getUint8(off + 26);
    let size = 0;
    for (let i = 0; i < segs; i++) size += dv.getUint8(off + 27 + i);
    const body = off + 27 + segs;
    const end = Math.min(dv.byteLength, body + size);
    if (dv.getUint8(body) === 1 && ascii(dv, body + 1, 6) === 'vorbis') {
      meta.codec = 'Vorbis';
      meta.channels = dv.getUint8(body + 11);
      meta.sampleRate = dv.getUint32(body + 12, true);
      const nominal = dv.getInt32(body + 20, true);
      if (nominal > 0) meta.bitrate = nominal;
    } else if (dv.getUint8(body) === 3 && ascii(dv, body + 1, 6) === 'vorbis') {
      applyVorbisComments(meta, dv, body + 7, end);
    } else if (ascii(dv, body, 8) === 'OpusHead') {
      meta.codec = 'Opus';
      meta.channels = dv.getUint8(body + 9);
      // Opus always decodes at 48 kHz; the header's rate is the original input rate.
      meta.sampleRate = 48000;
    } else if (ascii(dv, body, 8) === 'OpusTags') {
      applyVorbisComments(meta, dv, body + 8, end);
    } else if (dv.getUint8(body) === 0x7f && ascii(dv, body + 1, 4) === 'FLAC') {
      meta.codec = 'FLAC (Ogg)';
      meta.lossless = true;
      parseStreamInfo(meta, dv, body + 13 + 4);
    }
    off = end;
    pages++;
  }
  return meta;
}

// ---------------------------------------------------------------- MP3
const MPEG_BITRATES: Record<string, number[]> = {
  'v1l3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  'v2l3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MPEG_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function id3Text(dv: DataView, off: number, len: number): string {
  if (len <= 1) return '';
  const enc = dv.getUint8(off);
  const bytes = new Uint8Array(dv.buffer, dv.byteOffset + off + 1, len - 1);
  const dec = enc === 1 || enc === 2 ? new TextDecoder(enc === 2 ? 'utf-16be' : 'utf-16') : enc === 3 ? utf8 : latin1;
  return dec.decode(bytes).replace(/\0+$/, '');
}

function parseApic(dv: DataView, off: number, len: number): EmbeddedPicture | null {
  const end = off + len;
  const enc = dv.getUint8(off);
  let p = off + 1;
  let mime = '';
  while (p < end && dv.getUint8(p) !== 0) mime += String.fromCharCode(dv.getUint8(p++));
  p++;
  const type = dv.getUint8(p++);
  // Description is terminated by 0x00 (latin1/utf-8) or 0x00 0x00 (utf-16).
  if (enc === 1 || enc === 2) {
    while (p + 1 < end && !(dv.getUint8(p) === 0 && dv.getUint8(p + 1) === 0)) p += 2;
    p += 2;
  } else {
    while (p < end && dv.getUint8(p) !== 0) p++;
    p++;
  }
  if (p >= end) return null;
  const data = new Uint8Array(dv.buffer, dv.byteOffset + p, end - p).slice();
  return { mime: mime.includes('/') ? mime : sniffImageMime(data), type, data };
}

/** ID3v2.3/2.4 tag at `at`: title, artist, album, cover. Returns the offset just past the tag. */
export function parseId3(dv: DataView, at: number, meta: TrackMetadata): number {
  if (at + 10 > dv.byteLength || ascii(dv, at, 3) !== 'ID3') return at;
  const ver = dv.getUint8(at + 3);
  const size = ((dv.getUint8(at + 6) & 0x7f) << 21) | ((dv.getUint8(at + 7) & 0x7f) << 14) | ((dv.getUint8(at + 8) & 0x7f) << 7) | (dv.getUint8(at + 9) & 0x7f);
  let p = at + 10;
  const end = Math.min(dv.byteLength, at + 10 + size);
  while (p + 10 <= end && ver >= 3) {
    const id = ascii(dv, p, 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize =
      ver === 4
        ? ((dv.getUint8(p + 4) & 0x7f) << 21) | ((dv.getUint8(p + 5) & 0x7f) << 14) | ((dv.getUint8(p + 6) & 0x7f) << 7) | (dv.getUint8(p + 7) & 0x7f)
        : dv.getUint32(p + 4);
    const body = p + 10;
    if (body + fsize > dv.byteLength) break;
    if (id === 'TIT2') meta.title = id3Text(dv, body, fsize);
    else if (id === 'TPE1') meta.artist = id3Text(dv, body, fsize);
    else if (id === 'TALB') meta.album = id3Text(dv, body, fsize);
    else if (id === 'APIC') offerPicture(meta, parseApic(dv, body, fsize));
    p = body + fsize;
  }
  return at + 10 + size;
}

// ---------------------------------------------------------------- DSD (DSF, DSDIFF)

const u64le = (dv: DataView, at: number) => dv.getUint32(at, true) + dv.getUint32(at + 4, true) * 2 ** 32;
const u64be = (dv: DataView, at: number) => dv.getUint32(at) * 2 ** 32 + dv.getUint32(at + 4);

/** "DSD64", "DSD128" … from the 1-bit rate. */
export function dsdName(rate: number): string {
  const base = rate % 44100 === 0 ? 44100 : 48000;
  return `DSD${Math.round(rate / base)}`;
}

/** Where a DSF file keeps its ID3 tag (an offset from the start; 0 = none). */
export function dsfMetadataOffset(dv: DataView): number {
  return dv.byteLength >= 28 && ascii(dv, 0, 4) === 'DSD ' ? u64le(dv, 20) : 0;
}

function parseDsf(dv: DataView): TrackMetadata {
  const meta: TrackMetadata = { container: 'dsf', codec: 'DSD', lossless: true, bitDepth: 1 };
  const fmt = u64le(dv, 4);
  if (fmt + 52 > dv.byteLength || ascii(dv, fmt, 4) !== 'fmt ') return meta;
  meta.channels = dv.getUint32(fmt + 24, true);
  meta.sampleRate = dv.getUint32(fmt + 28, true);
  const samples = u64le(dv, fmt + 36);
  if (meta.sampleRate > 0) {
    meta.codec = dsdName(meta.sampleRate);
    meta.durationSec = samples / meta.sampleRate;
    meta.bitrate = meta.sampleRate * (meta.channels ?? 2);
  }
  const tag = dsfMetadataOffset(dv);
  if (tag > 0) parseId3(dv, tag, meta);
  return meta;
}

/** DSDIFF chunks from `at` to `end`: properties, sound data length, DIIN titles and ID3. */
export function parseDffChunks(dv: DataView, at: number, end: number, meta: TrackMetadata): void {
  const text = (p: number) => {
    const n = dv.getUint32(p);
    return new TextDecoder().decode(new Uint8Array(dv.buffer, dv.byteOffset + p + 4, Math.min(n, dv.byteLength - p - 4))).trim();
  };
  while (at + 12 <= end) {
    const id = ascii(dv, at, 4);
    const size = u64be(dv, at + 4);
    const body = at + 12;
    if (id === 'PROP' && ascii(dv, body, 4) === 'SND ') {
      parseDffChunks(dv, body + 4, Math.min(body + size, dv.byteLength), meta);
    } else if (id === 'FS  ' && body + 4 <= dv.byteLength) {
      meta.sampleRate = dv.getUint32(body);
      meta.codec = dsdName(meta.sampleRate);
    } else if (id === 'CHNL' && body + 2 <= dv.byteLength) {
      meta.channels = dv.getUint16(body);
    } else if (id === 'CMPR' && body + 4 <= dv.byteLength && ascii(dv, body, 4) === 'DST ') {
      meta.codec = `${meta.codec} (DST, not supported)`;
      meta.lossless = false;
    } else if (id === 'DSD ' && meta.sampleRate && meta.channels) {
      meta.durationSec = (size * 8) / meta.channels / meta.sampleRate;
      meta.bitrate = meta.sampleRate * meta.channels;
    } else if (id === 'DIIN') {
      parseDffChunks(dv, body, Math.min(body + size, dv.byteLength), meta);
    } else if (id === 'DITI' && body + 4 <= dv.byteLength) {
      meta.title = text(body);
    } else if (id === 'DIAR' && body + 4 <= dv.byteLength) {
      meta.artist = text(body);
    } else if (id === 'ID3 ' && body + 10 <= dv.byteLength) {
      parseId3(dv, body, meta);
    }
    at = body + size + (size % 2);
  }
}

/** Offset just past a DSDIFF file's sound data (where trailing DIIN/ID3 chunks start), or 0. */
export function dffSoundEnd(dv: DataView): number {
  let at = 16;
  while (at + 12 <= dv.byteLength) {
    const size = u64be(dv, at + 4);
    if (ascii(dv, at, 4) === 'DSD ') return at + 12 + size + (size % 2);
    at = at + 12 + size + (size % 2);
  }
  return 0;
}

function parseDff(dv: DataView): TrackMetadata {
  const meta: TrackMetadata = { container: 'dff', codec: 'DSD', lossless: true, bitDepth: 1 };
  parseDffChunks(dv, 16, Math.min(dv.byteLength, 12 + u64be(dv, 4)), meta);
  return meta;
}

function parseMp3(dv: DataView, fileSize: number): TrackMetadata {
  const meta: TrackMetadata = { container: 'mp3', codec: 'MP3', lossless: false };
  let off = 0;
  if (ascii(dv, 0, 3) === 'ID3') off = parseId3(dv, 0, meta);
  // Find the first MPEG audio frame sync.
  for (let i = off; i + 4 <= dv.byteLength && i < off + 65536; i++) {
    if (dv.getUint8(i) !== 0xff || (dv.getUint8(i + 1) & 0xe0) !== 0xe0) continue;
    const b1 = dv.getUint8(i + 1);
    const b2 = dv.getUint8(i + 2);
    const b3 = dv.getUint8(i + 3);
    const version = (b1 >> 3) & 0x03; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (b1 >> 1) & 0x03; // 1 = Layer III
    const brIdx = b2 >> 4;
    const srIdx = (b2 >> 2) & 0x03;
    if (version === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    meta.sampleRate = MPEG_RATES[version][srIdx];
    meta.bitrate = (MPEG_BITRATES[version === 3 ? 'v1l3' : 'v2l3'][brIdx] ?? 0) * 1000;
    meta.channels = (b3 >> 6) === 3 ? 1 : 2;
    // Duration: Xing/Info or VBRI frame count if present, else CBR estimate from file size.
    const spf = version === 3 ? 1152 : 576;
    const side = version === 3 ? (meta.channels === 1 ? 17 : 32) : meta.channels === 1 ? 9 : 17;
    const x = i + 4 + side;
    const tag = ascii(dv, x, 4);
    if ((tag === 'Xing' || tag === 'Info') && x + 12 <= dv.byteLength && dv.getUint32(x + 4) & 1) {
      meta.durationSec = (dv.getUint32(x + 8) * spf) / meta.sampleRate;
    } else if (ascii(dv, i + 36, 4) === 'VBRI' && i + 54 <= dv.byteLength) {
      meta.durationSec = (dv.getUint32(i + 36 + 14) * spf) / meta.sampleRate;
    } else if (meta.bitrate) {
      meta.durationSec = ((fileSize - i) * 8) / meta.bitrate;
      meta.durationEstimated = true;
    }
    break;
  }
  return meta;
}

// ---------------------------------------------------------------- MP4 / M4A
function parseMp4(dv: DataView): TrackMetadata {
  const meta: TrackMetadata = { container: 'mp4', codec: 'MP4 audio', lossless: false };
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'ilst']);
  const walk = (start: number, end: number, parent: string) => {
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      const type = ascii(dv, p + 4, 4);
      let header = 8;
      if (size === 1 && p + 16 <= end) {
        size = Number(dv.getBigUint64(p + 8));
        header = 16;
      } else if (size === 0) size = end - p;
      if (size < header) break;
      const body = p + header;
      const boxEnd = Math.min(end, p + size);
      if (type === 'mvhd' && body + 32 <= boxEnd) {
        const v = dv.getUint8(body);
        const scale = v === 1 ? dv.getUint32(body + 20) : dv.getUint32(body + 12);
        const dur = v === 1 ? Number(dv.getBigUint64(body + 24)) : dv.getUint32(body + 16);
        if (scale > 0) meta.durationSec = dur / scale;
      }
      if (type === 'meta') walk(body + 4, boxEnd, type);
      else if (containers.has(type)) walk(body, boxEnd, type);
      else if (type === 'stsd') walk(body + 8, boxEnd, type);
      else if (parent === 'stsd' && (type === 'mp4a' || type === 'alac' || type === 'fLaC' || type === 'Opus')) {
        meta.codec = type === 'mp4a' ? 'AAC' : type === 'alac' ? 'ALAC' : type === 'fLaC' ? 'FLAC (MP4)' : 'Opus (MP4)';
        meta.lossless = type === 'alac' || type === 'fLaC';
        meta.channels = dv.getUint16(body + 16);
        meta.bitDepth = meta.lossless ? dv.getUint16(body + 18) : undefined;
        meta.sampleRate = dv.getUint32(body + 24) >>> 16;
        if (type === 'alac') {
          // ALAC magic cookie carries the authoritative values (handles > 65535 Hz).
          const cookie = body + 28;
          if (cookie + 36 <= boxEnd && ascii(dv, cookie + 4, 4) === 'alac') {
            meta.bitDepth = dv.getUint8(cookie + 12 + 5);
            meta.channels = dv.getUint8(cookie + 12 + 9);
            meta.sampleRate = dv.getUint32(cookie + 12 + 20);
          }
        }
      } else if (parent === 'ilst' && type === 'covr' && ascii(dv, body + 4, 4) === 'data') {
        const dsize = dv.getUint32(body);
        const kind = dv.getUint32(body + 8) & 0xffffff;
        const len = Math.max(0, Math.min(dsize - 16, boxEnd - body - 16));
        const data = new Uint8Array(dv.buffer, dv.byteOffset + body + 16, len).slice();
        offerPicture(meta, { mime: kind === 14 ? 'image/png' : kind === 13 ? 'image/jpeg' : sniffImageMime(data), type: 3, data });
      } else if (parent === 'ilst' && (type === '©nam' || type === '©ART' || type === '©alb')) {
        // child 'data' box: size(4) 'data'(4) type(4) locale(4) payload
        if (ascii(dv, body + 4, 4) === 'data') {
          const dsize = dv.getUint32(body);
          const text = utf8.decode(new Uint8Array(dv.buffer, dv.byteOffset + body + 16, Math.max(0, Math.min(dsize - 16, boxEnd - body - 16))));
          if (type === '©nam') meta.title = text;
          else if (type === '©ART') meta.artist = text;
          else meta.album = text;
        }
      }
      p += size;
    }
  };
  walk(0, dv.byteLength, '');
  return meta;
}

/**
 * Ogg duration needs the final page's granule position (end of file).
 * Pass the file's last ~64 KiB; returns seconds or undefined.
 */
export function oggDurationFromTail(tail: ArrayBuffer, meta: TrackMetadata): number | undefined {
  const dv = new DataView(tail);
  for (let i = dv.byteLength - 27; i >= 0; i--) {
    if (dv.getUint8(i) === 0x4f && ascii(dv, i, 4) === 'OggS') {
      const granule = Number(dv.getBigInt64(i + 6, true));
      const rate = meta.codec === 'Opus' ? 48000 : meta.sampleRate;
      return granule > 0 && rate ? granule / rate : undefined;
    }
  }
  return undefined;
}
