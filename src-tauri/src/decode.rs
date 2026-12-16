//! File bytes -> deinterleaved 64-bit float PCM.
//!
//! - symphonia: MP3, AAC/M4A, ALAC, FLAC, WAV/AIFF, Ogg Vorbis. Gapless trimming is on, so
//!   encoder delay/padding never reaches the output.
//! - DSD: DSF and DSDIFF, converted to 176.4/192 kHz PCM by `veliq_core::dsd`.
//!
//! A *region* (a CUE sheet track) plays only frames `start..end` of the file, sample-exactly:
//! the decoder seeks close to `start` where the container allows it and trims the rest, so
//! consecutive regions of one file join without a gap or an overlap.

use symphonia::core::audio::{AudioBufferRef, SampleBuffer};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use veliq_core::dsd::{self, DsdDecoder};
use veliq_core::pcm::Storage;

pub struct Decoded {
    pub channels: Vec<Vec<f64>>,
    pub sample_rate: u32,
    /// Channels in the file, preserved in container order (mono is sent to both front outputs).
    pub source_channels: usize,
    pub bit_depth: Option<u32>,
    pub codec: String,
    /// How the decoded samples can be stored without changing any of them.
    pub storage: Storage,
}

enum Source {
    Symphonia {
        format: Box<dyn FormatReader>,
        decoder: Box<dyn symphonia::core::codecs::Decoder>,
        track_id: u32,
        /// Packet timestamps count frames (time base 1/sample rate): regions can use them.
        ts_in_frames: bool,
        sbuf: Option<SampleBuffer<f64>>,
        sbuf_frames: usize,
    },
    Dsd(Box<DsdDecoder>),
}

/// Packet-by-packet decoder, so playback can start before the whole file is decoded.
pub struct Decoder {
    source: Source,
    pub sample_rate: u32,
    /// Frame count announced by the container (FLAC/WAV/AIFF/ALAC/AAC, MP3 with a Xing/LAME
    /// header, DSD); for a region, the region's length.
    pub frames_hint: Option<u64>,
    pub bit_depth: Option<u32>,
    pub codec: String,
    /// Channels in the file; known once the first packet is decoded.
    pub source_channels: usize,
    /// False once any decoded packet carried samples a 32-bit float cannot hold exactly.
    exact_f32: bool,
    /// File frame of the next decoded frame.
    pos: u64,
    region_start: u64,
    region_end: Option<u64>,
    raw: Vec<Vec<f64>>,
}

impl Decoder {
    pub fn open(bytes: Vec<u8>, extension: Option<&str>) -> Result<Self, String> {
        if let Some(info) = dsd::probe(&bytes) {
            let info = info?;
            let frames = info.pcm_frames();
            let codec = format!("{} ({})", info.name(), if matches!(info.layout, dsd::DsdLayout::Dff) { "DFF" } else { "DSF" });
            let channels = info.channels;
            let rate = info.pcm_rate();
            return Ok(Self::with_source(Source::Dsd(Box::new(DsdDecoder::new(bytes, info))), rate, Some(frames), Some(1), codec, channels, true));
        }
        Self::open_stream(Box::new(std::io::Cursor::new(bytes)), extension)
    }

    /// Open a file on disk. PCM and compressed formats are read through a small streaming
    /// buffer (the file is never held in memory whole); DSD is read whole.
    pub fn open_path(path: &Path, extension: Option<&str>) -> Result<Self, String> {
        let mut f = std::fs::File::open(path).map_err(|e| format!("cannot open “{}”: {e}", path.display()))?;
        let mut head = [0u8; 16];
        let mut n = 0;
        while n < head.len() {
            match f.read(&mut head[n..]) {
                Ok(0) => break,
                Ok(k) => n += k,
                Err(e) => return Err(format!("cannot read “{}”: {e}", path.display())),
            }
        }
        if dsd::probe(&head[..n]).is_some() {
            let bytes = std::fs::read(path).map_err(|e| format!("cannot read “{}”: {e}", path.display()))?;
            return Self::open(bytes, extension);
        }
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        Self::open_stream(Box::new(f), extension)
    }

    fn open_stream(source: Box<dyn MediaSource>, extension: Option<&str>) -> Result<Self, String> {
        let mss = MediaSourceStream::new(source, Default::default());
        let mut hint = Hint::new();
        if let Some(ext) = extension {
            hint.with_extension(ext);
        }
        let fmt_opts = FormatOptions {
            enable_gapless: true,
            ..Default::default()
        };
        let probed = symphonia::default::get_probe()
            .format(&hint, mss, &fmt_opts, &MetadataOptions::default())
            .map_err(|e| format!("unsupported or damaged file: {e}"))?;
        let format = probed.format;
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or_else(|| "no audio track in this file".to_string())?;
        let track_id = track.id;
        let params = track.codec_params.clone();
        let sample_rate = params
            .sample_rate
            .ok_or_else(|| "unknown sample rate".to_string())?;
        let codec = symphonia::default::get_codecs()
            .get_codec(params.codec)
            .map(|d| d.short_name.to_string())
            .unwrap_or_else(|| "unknown".into());
        let decoder = symphonia::default::get_codecs()
            .make(&params, &DecoderOptions::default())
            .map_err(|e| format!("no decoder for {codec}: {e}"))?;
        let ts_in_frames = params
            .time_base
            .map_or(false, |tb| tb.numer == 1 && tb.denom == sample_rate);
        Ok(Self::with_source(
            Source::Symphonia { format, decoder, track_id, ts_in_frames, sbuf: None, sbuf_frames: 0 },
            sample_rate,
            params.n_frames.filter(|&n| n > 0),
            params.bits_per_sample,
            codec,
            params.channels.map_or(0, |c| c.count()),
            true,
        ))
    }

    fn with_source(source: Source, sample_rate: u32, frames_hint: Option<u64>, bit_depth: Option<u32>, codec: String, source_channels: usize, exact_f32: bool) -> Self {
        Self {
            source,
            sample_rate,
            frames_hint,
            bit_depth,
            codec,
            source_channels,
            exact_f32,
            pos: 0,
            region_start: 0,
            region_end: None,
            raw: Vec::new(),
        }
    }

    /// How the decoded samples can be stored exactly (known once the first block is decoded).
    pub fn storage(&self) -> Storage {
        if self.exact_f32 {
            Storage::F32
        } else {
            Storage::F64
        }
    }

    /// Play only part of the file: from `start` to `end` (exclusive; `None` = the end), both in
    /// CUE frames (1/75 s). Call before the first `next_block`.
    pub fn set_region(&mut self, start_cue: u64, end_cue: Option<u64>) {
        let sr = self.sample_rate as u64;
        let to_frames = |cue: u64| cue * sr / 75; // exact for every rate divisible by 75
        let start = to_frames(start_cue);
        let end = end_cue.map(to_frames).filter(|&e| e > start);
        self.region_start = start;
        self.region_end = end;
        self.frames_hint = match (self.frames_hint, end) {
            (Some(n), e) => Some(e.unwrap_or(n).min(n).saturating_sub(start)),
            (None, Some(e)) => Some(e - start),
            (None, None) => None,
        };
        if start == 0 {
            return;
        }
        if let Source::Symphonia { format, decoder, track_id, ts_in_frames: true, .. } = &mut self.source {
            // Jump close to the start; packets before it are trimmed by timestamp.
            if let Ok(seeked) = format.seek(SeekMode::Accurate, SeekTo::TimeStamp { ts: start, track_id: *track_id }) {
                decoder.reset();
                self.pos = seeked.actual_ts;
            }
        }
    }

    /// Decode the next packet into `out` (cleared first; one Vec per channel).
    /// Returns Ok(false) at the end of the stream (or of the region).
    pub fn next_block(&mut self, out: &mut Vec<Vec<f64>>) -> Result<bool, String> {
        loop {
            let mut raw = std::mem::take(&mut self.raw);
            let got = self.next_raw(&mut raw);
            let p0 = self.pos;
            let frames = raw.first().map_or(0, Vec::len) as u64;
            self.raw = raw;
            match got {
                Ok(true) => {}
                Ok(false) => return Ok(false),
                Err(e) => return Err(e),
            }
            self.pos = p0 + frames;
            if frames == 0 || p0 + frames <= self.region_start {
                continue; // before the region
            }
            if self.region_end.is_some_and(|e| p0 >= e) {
                return Ok(false);
            }
            let lo = self.region_start.saturating_sub(p0) as usize;
            let hi = self.region_end.map_or(frames, |e| (e - p0).min(frames)) as usize;
            out.resize_with(self.raw.len(), Vec::new);
            for (o, r) in out.iter_mut().zip(&self.raw) {
                o.clear();
                o.extend_from_slice(&r[lo..hi]);
            }
            if lo < hi {
                return Ok(true);
            }
        }
    }

    /// One decoded packet, whole, into `out`; sets `self.pos` to the packet's first frame when
    /// the container tells it.
    fn next_raw(&mut self, out: &mut Vec<Vec<f64>>) -> Result<bool, String> {
        match &mut self.source {
            Source::Dsd(d) => Ok(d.next_block(out)),
            Source::Symphonia { format, decoder, track_id, ts_in_frames, sbuf, sbuf_frames } => loop {
                let packet = match format.next_packet() {
                    Ok(p) => p,
                    Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(false),
                    Err(Error::ResetRequired) => return Ok(false),
                    Err(e) => return Err(format!("read error: {e}")),
                };
                if packet.track_id() != *track_id {
                    continue;
                }
                let ts = packet.ts();
                let audio = match decoder.decode(&packet) {
                    Ok(a) => a,
                    // A damaged frame is skipped (players do the same); everything else is fatal.
                    Err(Error::DecodeError(_)) => continue,
                    Err(e) => return Err(format!("decode error: {e}")),
                };
                if matches!(audio, AudioBufferRef::F64(_) | AudioBufferRef::S32(_) | AudioBufferRef::U32(_)) {
                    self.exact_f32 = false;
                }
                let spec = *audio.spec();
                let nch = spec.channels.count().max(1);
                if nch > veliq_core::engine::ENGINE_CHANNELS {
                    return Err(format!("This file has {nch} channels. VELIQ supports up to 8 channels (7.1)."));
                }
                self.source_channels = nch;
                let cap = audio.capacity();
                if sbuf.is_none() || cap > *sbuf_frames {
                    *sbuf = Some(SampleBuffer::<f64>::new(cap as u64, spec));
                    *sbuf_frames = cap;
                }
                let buf = sbuf.as_mut().expect("sample buffer");
                buf.copy_interleaved_ref(audio);
                let s = buf.samples();
                let frames = s.len() / nch;
                out.resize_with(nch, Vec::new);
                for (c, ch) in out.iter_mut().enumerate() {
                    ch.clear();
                    ch.extend((0..frames).map(|f| s[f * nch + c]));
                }
                if frames == 0 {
                    continue;
                }
                if *ts_in_frames && (self.region_start > 0 || self.region_end.is_some()) {
                    self.pos = ts;
                }
                return Ok(true);
            },
        }
    }
}

/// Decode a whole file (used when the length is unknown).
pub fn decode(bytes: Vec<u8>, extension: Option<&str>) -> Result<Decoded, String> {
    let mut dec = Decoder::open(bytes, extension)?;
    decode_rest(&mut dec, Vec::new())
}

/// Finish decoding into whole-track buffers, starting from `channels` (already decoded frames).
pub fn decode_rest(dec: &mut Decoder, mut channels: Vec<Vec<f64>>) -> Result<Decoded, String> {
    let reserve = dec.frames_hint.unwrap_or(0) as usize;
    let mut block = Vec::new();
    while dec.next_block(&mut block)? {
        if channels.is_empty() {
            channels = block.iter().map(|_| Vec::with_capacity(reserve)).collect();
        }
        for (ch, b) in channels.iter_mut().zip(&block) {
            ch.extend_from_slice(b);
        }
    }
    if channels.first().map_or(true, |c| c.is_empty()) {
        return Err("the file contains no decodable audio".into());
    }
    Ok(Decoded {
        channels,
        sample_rate: dec.sample_rate,
        source_channels: dec.source_channels,
        bit_depth: dec.bit_depth,
        codec: dec.codec.clone(),
        storage: dec.storage(),
    })
}

#[cfg(test)]
mod tests {
    use super::{decode, Decoder};

    #[test]
    fn decodes_aiff_pcm() {
        let mut aiff = Vec::new();
        aiff.extend(b"FORM");
        aiff.extend(50u32.to_be_bytes());
        aiff.extend(b"AIFFCOMM");
        aiff.extend(18u32.to_be_bytes());
        aiff.extend(2u16.to_be_bytes());
        aiff.extend(1u32.to_be_bytes());
        aiff.extend(16u16.to_be_bytes());
        aiff.extend(0x400eu16.to_be_bytes());
        aiff.extend(0xac44_0000_0000_0000u64.to_be_bytes());
        aiff.extend(b"SSND");
        aiff.extend(12u32.to_be_bytes());
        aiff.extend(0u64.to_be_bytes());
        aiff.extend([0x40, 0, 0xc0, 0]);
        let track = decode(aiff, Some("aiff")).expect("AIFF decode");
        assert_eq!(track.sample_rate, 44_100);
        assert_eq!(track.channels, vec![vec![0.5f64], vec![-0.5f64]]);
    }

    #[test]
    fn decodes_multichannel_pcm_without_discarding_channels() {
        let mut wav = Vec::new();
        wav.extend(b"RIFF");
        wav.extend(42u32.to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16u32.to_le_bytes());
        wav.extend(1u16.to_le_bytes()); // PCM
        wav.extend(3u16.to_le_bytes());
        wav.extend(48_000u32.to_le_bytes());
        wav.extend(288_000u32.to_le_bytes());
        wav.extend(6u16.to_le_bytes());
        wav.extend(16u16.to_le_bytes());
        wav.extend(b"data");
        wav.extend(6u32.to_le_bytes());
        wav.extend([0, 0, 0, 0, 0xff, 0x7f]);
        let track = decode(wav, Some("wav")).expect("multichannel decode");
        assert_eq!(track.channels.len(), 3);
        assert_eq!(track.channels[2], vec![32767.0 / 32768.0]);
    }

    fn wav16(rate: u32, samples: &[i16]) -> Vec<u8> {
        let data: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        let mut wav = Vec::new();
        wav.extend(b"RIFF");
        wav.extend(((36 + data.len()) as u32).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16u32.to_le_bytes());
        wav.extend(1u16.to_le_bytes());
        wav.extend(1u16.to_le_bytes());
        wav.extend(rate.to_le_bytes());
        wav.extend((rate * 2).to_le_bytes());
        wav.extend(2u16.to_le_bytes());
        wav.extend(16u16.to_le_bytes());
        wav.extend(b"data");
        wav.extend((data.len() as u32).to_le_bytes());
        wav.extend(data);
        wav
    }

    #[test]
    fn decodes_from_a_path_like_from_bytes() {
        let samples: Vec<i16> = (0..10_000).map(|i| (i * 3) as i16).collect();
        let wav = wav16(48_000, &samples);
        let path = std::env::temp_dir().join(format!("veliq-path-{}.wav", std::process::id()));
        std::fs::write(&path, &wav).unwrap();
        let mut d = Decoder::open_path(&path, Some("wav")).unwrap();
        d.set_region(75, Some(150)); // 1 s .. 2 s is past the end: only 0.2 s of audio exists
        let from_path = super::decode_rest(&mut Decoder::open_path(&path, Some("wav")).unwrap(), Vec::new()).unwrap();
        let from_bytes = decode(wav, Some("wav")).unwrap();
        assert_eq!(from_path.channels, from_bytes.channels);
        assert!(super::decode_rest(&mut d, Vec::new()).is_err(), "a region beyond the file has no audio");
        assert!(Decoder::open_path(&path.with_extension("missing"), None).is_err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn regions_are_sample_exact_and_join_without_gaps() {
        // 3 s of a ramp at 44.1 kHz: every sample is its own index, so positions are checkable.
        let n = 44_100 * 3;
        let samples: Vec<i16> = (0..n).map(|i| (i % 30_000) as i16).collect();
        let wav = wav16(44_100, &samples);
        let mut parts = Vec::new();
        // CUE frames: 0..75 (1 s), 75..150, 150..end
        for (a, b) in [(0u64, Some(75u64)), (75, Some(150)), (150, None)] {
            let mut d = Decoder::open(wav.clone(), Some("wav")).unwrap();
            d.set_region(a, b);
            let hint = d.frames_hint;
            let r = super::decode_rest(&mut d, Vec::new()).unwrap();
            assert_eq!(hint, Some(r.channels[0].len() as u64), "length announced for {a}..{b:?}");
            parts.extend(r.channels[0].clone());
        }
        let whole = decode(wav, Some("wav")).unwrap();
        assert_eq!(parts.len(), n);
        assert_eq!(parts, whole.channels[0], "the regions concatenate to the file exactly");
        assert_eq!(whole.storage, veliq_core::pcm::Storage::F32, "16-bit PCM is stored as f32");
    }
}

