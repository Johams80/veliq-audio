//! File bytes -> deinterleaved 64-bit float PCM (symphonia: MP3, AAC/M4A, ALAC, FLAC, WAV/AIFF, Ogg Vorbis).
//! Gapless trimming is on, so encoder delay/padding never reaches the output.

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error;
use symphonia::core::formats::{FormatOptions, FormatReader};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub struct Decoded {
    pub channels: Vec<Vec<f64>>,
    pub sample_rate: u32,
    /// Channels in the file (VELIQ plays the first two; mono is sent to both sides).
    pub source_channels: usize,
    pub bit_depth: Option<u32>,
    pub codec: String,
}

/// Packet-by-packet decoder, so playback can start before the whole file is decoded.
pub struct Decoder {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn symphonia::core::codecs::Decoder>,
    track_id: u32,
    pub sample_rate: u32,
    /// Frame count announced by the container (FLAC/WAV/AIFF/ALAC/AAC, MP3 with a Xing/LAME header).
    pub frames_hint: Option<u64>,
    pub bit_depth: Option<u32>,
    pub codec: String,
    /// Channels in the file; known once the first packet is decoded.
    pub source_channels: usize,
    sbuf: Option<SampleBuffer<f64>>,
    sbuf_frames: usize,
}

impl Decoder {
    pub fn open(bytes: Vec<u8>, extension: Option<&str>) -> Result<Self, String> {
        let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes)), Default::default());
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
        Ok(Self {
            format,
            decoder,
            track_id,
            sample_rate,
            frames_hint: params.n_frames.filter(|&n| n > 0),
            bit_depth: params.bits_per_sample,
            codec,
            source_channels: params.channels.map_or(0, |c| c.count()),
            sbuf: None,
            sbuf_frames: 0,
        })
    }

    /// Decode the next packet into `out` (cleared first; one Vec per channel).
    /// Returns Ok(false) at the end of the stream.
    pub fn next_block(&mut self, out: &mut Vec<Vec<f64>>) -> Result<bool, String> {
        loop {
            let packet = match self.format.next_packet() {
                Ok(p) => p,
                Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(false),
                Err(Error::ResetRequired) => return Ok(false),
                Err(e) => return Err(format!("read error: {e}")),
            };
            if packet.track_id() != self.track_id {
                continue;
            }
            let audio = match self.decoder.decode(&packet) {
                Ok(a) => a,
                // A damaged frame is skipped (players do the same); everything else is fatal.
                Err(Error::DecodeError(_)) => continue,
                Err(e) => return Err(format!("decode error: {e}")),
            };
            let spec = *audio.spec();
            let nch = spec.channels.count().max(1);
            if nch > 2 {
                return Err(format!("This file has {nch} channels. VELIQ requires a mono or stereo file."));
            }
            self.source_channels = nch;
            let cap = audio.capacity();
            if self.sbuf.is_none() || cap > self.sbuf_frames {
                self.sbuf = Some(SampleBuffer::<f64>::new(cap as u64, spec));
                self.sbuf_frames = cap;
            }
            let buf = self.sbuf.as_mut().expect("sample buffer");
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
            return Ok(true);
        }
    }
}

/// Decode a whole file (used for preloading the next track and when the length is unknown).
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
    })
}

#[cfg(test)]
mod tests {
    use super::decode;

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
    fn rejects_multichannel_pcm_instead_of_discarding_channels() {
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
        let error = decode(wav, Some("wav")).err().expect("multichannel decode");
        assert!(error.contains("requires a mono or stereo file"), "{error}");
    }
}
