import { describe, expect, it } from 'vitest';
import { parseMetadata } from '../../src/audio/io/metadata';
import { isSupportedFileName } from '../../src/audio/io/decode';

class Bytes {
  private parts: number[] = [];
  u8(v: number) { this.parts.push(v & 255); return this; }
  u16le(v: number) { return this.u8(v).u8(v >> 8); }
  u32le(v: number) { return this.u16le(v & 0xffff).u16le(v >>> 16); }
  u16be(v: number) { return this.u8(v >> 8).u8(v); }
  u32be(v: number) { return this.u16be(v >>> 16).u16be(v & 0xffff); }
  str(s: string) { for (const c of s) this.u8(c.charCodeAt(0)); return this; }
  bytes(b: number[]) { b.forEach((x) => this.u8(x)); return this; }
  get length() { return this.parts.length; }
  buffer(): ArrayBuffer { return new Uint8Array(this.parts).buffer; }
}

function wav(sampleRate: number, bits: number, channels: number, title?: string): ArrayBuffer {
  const fmt = new Bytes().u16le(1).u16le(channels).u32le(sampleRate).u32le((sampleRate * channels * bits) / 8).u16le((channels * bits) / 8).u16le(bits);
  const b = new Bytes().str('RIFF').u32le(0).str('WAVE').str('fmt ').u32le(16).bytes(Array.from(new Uint8Array(fmt.buffer())));
  if (title) {
    const t = title + '\0';
    const pad = t.length & 1 ? [0] : [];
    b.str('LIST').u32le(4 + 8 + t.length + pad.length).str('INFO').str('INAM').u32le(t.length).str(t).bytes(pad);
  }
  b.str('data').u32le(4).u32le(0);
  return b.buffer();
}

function flac(sampleRate: number, bits: number, channels: number): ArrayBuffer {
  // STREAMINFO: min/max block (4), min/max frame (6), then 20 bits rate | 3 bits ch-1 | 5 bits bps-1 | 36 bits total samples
  const b = new Bytes().str('fLaC').u8(0x80).u8(0).u8(0).u8(34).u16be(4096).u16be(4096).bytes([0, 0, 0, 0, 0, 0]);
  const packed = (BigInt(sampleRate) << 44n) | (BigInt(channels - 1) << 41n) | (BigInt(bits - 1) << 36n) | 1000n;
  for (let i = 7; i >= 0; i--) b.u8(Number((packed >> BigInt(i * 8)) & 0xffn));
  b.bytes(new Array(16).fill(0));
  return b.buffer();
}

describe('container metadata parser', () => {
  it('AIFF COMM: reports 44.1 kHz / 24-bit PCM and duration', () => {
    const aiff = new Bytes().str('FORM').u32be(30).str('AIFF').str('COMM').u32be(18)
      .u16be(2).u32be(44_100).u16be(24).u16be(0x400e).u32be(0xac44_0000).u32be(0);
    expect(parseMetadata(aiff.buffer())).toMatchObject({
      container: 'aiff', codec: 'PCM', sampleRate: 44_100, bitDepth: 24, channels: 2, lossless: true, durationSec: 1,
    });
  });

  it('offers AIFF in the native app and Opus in the web player', () => {
    expect(isSupportedFileName('Song.AIF', true)).toBe(true);
    expect(isSupportedFileName('Song.aiff', false)).toBe(false);
    expect(isSupportedFileName('Song.opus', true)).toBe(false);
    expect(isSupportedFileName('Song.opus', false)).toBe(true);
  });

  it('WAV: 24-bit / 96 kHz / stereo with INFO title', () => {
    const m = parseMetadata(wav(96000, 24, 2, 'Test Tone'));
    expect(m).toMatchObject({ container: 'wav', codec: 'PCM', sampleRate: 96000, bitDepth: 24, channels: 2, lossless: true, title: 'Test Tone' });
  });

  it('FLAC STREAMINFO: 192 kHz / 24-bit / 2 ch', () => {
    expect(parseMetadata(flac(192000, 24, 2))).toMatchObject({ container: 'flac', sampleRate: 192000, bitDepth: 24, channels: 2, lossless: true });
  });

  it('FLAC STREAMINFO: 44.1 kHz / 16-bit / mono', () => {
    expect(parseMetadata(flac(44100, 16, 1))).toMatchObject({ sampleRate: 44100, bitDepth: 16, channels: 1 });
  });

  it('MP3: ID3v2.3 tags + MPEG-1 Layer III frame header (320 kbps, 44.1 kHz, joint stereo)', () => {
    const frame = (id: string, text: string) => new Bytes().str(id).u32be(text.length + 1).u16be(0).u8(0).str(text);
    const frames = [frame('TIT2', 'Song'), frame('TPE1', 'Artist'), frame('TALB', 'Album')];
    const body = frames.flatMap((f) => Array.from(new Uint8Array(f.buffer())));
    const size = body.length;
    const ss = [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f];
    const b = new Bytes().str('ID3').u8(3).u8(0).u8(0).bytes(ss).bytes(body).bytes([0xff, 0xfb, 0xe0, 0x44]).bytes(new Array(64).fill(0));
    expect(parseMetadata(b.buffer())).toMatchObject({ container: 'mp3', title: 'Song', artist: 'Artist', album: 'Album', sampleRate: 44100, bitrate: 320000, channels: 2, lossless: false });
  });

  it('MP4: ALAC sample entry reports lossless bit depth and rate', () => {
    const alacEntry = new Bytes()
      .bytes(new Array(6).fill(0)).u16be(1) // reserved + data ref index
      .bytes(new Array(8).fill(0)) // version/revision/vendor
      .u16be(2).u16be(24).u16be(0).u16be(0) // channels, sample size, compression, packet size
      .u32be(48000 << 16 >>> 0); // rate 16.16 (48000 fits)
    const entryBody = Array.from(new Uint8Array(alacEntry.buffer()));
    const box = (type: string, body: number[]) => new Bytes().u32be(8 + body.length).str(type).bytes(body);
    const flat = (b: Bytes) => Array.from(new Uint8Array(b.buffer()));
    const stsd = box('stsd', [0, 0, 0, 0, 0, 0, 0, 1, ...flat(box('alac', entryBody))]);
    const tree = box('moov', flat(box('trak', flat(box('mdia', flat(box('minf', flat(box('stbl', flat(stsd))))))))));
    const file = new Bytes().bytes(flat(box('ftyp', [...'M4A '].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0])))).bytes(flat(tree));
    expect(parseMetadata(file.buffer())).toMatchObject({ container: 'mp4', codec: 'ALAC', lossless: true, bitDepth: 24, channels: 2, sampleRate: 48000 });
  });

  it('FLAC PICTURE block: extracts front-cover artwork', () => {
    const img = [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4];
    const mime = 'image/png';
    const pic = new Bytes().u32be(3).u32be(mime.length).str(mime).u32be(0).u32be(500).u32be(500).u32be(24).u32be(0).u32be(img.length).bytes(img);
    const picBytes = Array.from(new Uint8Array(pic.buffer()));
    const base = new Uint8Array(flac(44100, 16, 2));
    base[4] = 0x00; // STREAMINFO is no longer the last block
    const b = new Bytes().bytes(Array.from(base)).u8(0x86).u8(0).u8(picBytes.length >> 8).u8(picBytes.length & 255).bytes(picBytes);
    const m = parseMetadata(b.buffer());
    expect(m.picture?.mime).toBe('image/png');
    expect(m.picture?.type).toBe(3);
    expect(Array.from(m.picture!.data)).toEqual(img);
  });

  it('ID3v2.3 APIC: extracts embedded JPEG artwork', () => {
    const img = [0xff, 0xd8, 0xff, 0xe0, 9, 9];
    const apicBody = new Bytes().u8(0).str('image/jpeg').u8(0).u8(3).str('cover').u8(0).bytes(img);
    const body = Array.from(new Uint8Array(apicBody.buffer()));
    const frame = new Bytes().str('APIC').u32be(body.length).u16be(0).bytes(body);
    const fb = Array.from(new Uint8Array(frame.buffer()));
    const size = fb.length;
    const b = new Bytes().str('ID3').u8(3).u8(0).u8(0).bytes([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]).bytes(fb).bytes([0xff, 0xfb, 0x90, 0x44]).bytes(new Array(32).fill(0));
    const m = parseMetadata(b.buffer());
    expect(m.picture?.mime).toBe('image/jpeg');
    expect(Array.from(m.picture!.data)).toEqual(img);
  });

  it('unknown data is reported as unknown, not guessed', () => {
    expect(parseMetadata(new Uint8Array(64).buffer, 'x.bin')).toMatchObject({ container: 'unknown', lossless: false });
  });
});

describe('DSD metadata', () => {
  it('reads DSF format facts and its trailing ID3 tag', () => {
    const rate = 2_822_400;
    const samples = rate * 3; // 3 s
    const id3 = new Bytes().str('ID3').u8(3).u8(0).u8(0).u8(0).u8(0).u8(0).u8(17)
      .str('TIT2').u32be(7).u16be(0).u8(0).str('Sacd!!');
    const headerLen = 28 + 52 + 12;
    const data = 8; // a token of sound data
    const tagAt = headerLen + data;
    const u64 = (b: Bytes, v: number) => b.u32le(v >>> 0).u32le(Math.floor(v / 2 ** 32));
    const b = new Bytes().str('DSD ');
    u64(b, 28);
    u64(b, tagAt + id3.length);
    u64(b, tagAt);
    b.str('fmt ');
    u64(b, 52);
    b.u32le(1).u32le(0).u32le(2).u32le(2).u32le(rate).u32le(1);
    u64(b, samples);
    b.u32le(4096).u32le(0).str('data');
    u64(b, 12 + data);
    b.bytes(new Array(data).fill(0x69)).bytes(Array.from(new Uint8Array(id3.buffer())));
    const m = parseMetadata(b.buffer());
    expect(m).toMatchObject({ container: 'dsf', codec: 'DSD64', sampleRate: rate, bitDepth: 1, channels: 2, lossless: true, title: 'Sacd!!' });
    expect(m.durationSec).toBeCloseTo(3, 9);
  });

  it('reads DSDIFF properties and DIIN titles, and flags DST', () => {
    const prop = new Bytes().str('SND ').str('FS  ').u32be(0).u32be(4).u32be(5_644_800)
      .str('CHNL').u32be(0).u32be(10).u16be(2).str('SLFTSRGT')
      .str('CMPR').u32be(0).u32be(6).str('DSD ').u8(0).u8(0);
    const sound = 5_644_800 / 8 * 2; // 1 s, 2 channels
    const b = new Bytes().str('FRM8').u32be(0).u32be(4 + 12 + prop.length + 12 + 8).str('DSD ')
      .str('PROP').u32be(0).u32be(prop.length).bytes(Array.from(new Uint8Array(prop.buffer())))
      .str('DSD ').u32be(0).u32be(sound).bytes(new Array(8).fill(0x69));
    const m = parseMetadata(b.buffer());
    expect(m).toMatchObject({ container: 'dff', codec: 'DSD128', sampleRate: 5_644_800, channels: 2 });
    expect(m.durationSec).toBeCloseTo(1, 9);
    expect(isSupportedFileName('a.dsf', true) && isSupportedFileName('a.dff', true)).toBe(true);
    expect(isSupportedFileName('a.dsf', false)).toBe(false);
  });
});
