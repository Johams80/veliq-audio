//! DSD (1-bit) to PCM: DSF and DSDIFF (DFF) parsing and a two-stage linear-phase decimator.
//!
//! Output is 4× the base rate (176.4 kHz for DSD64/128/256/512, 192 kHz for the 48 kHz family),
//! flat to within ±0.0001 dB up to 30 kHz, -6 dB at 40 kHz and at least 140 dB down from
//! 50 kHz: DSD's noise-shaped ultrasonic noise is removed before it can reach the DSP, the
//! limiter or the amplifier, and nothing aliases into the audio band above the format's own
//! noise floor. Full-scale DSD (all ones) maps to PCM 1.0; group delay is compensated so the
//! PCM is time-aligned with the file (gapless between tracks, sample-exact CUE regions).
//!
//! DST-compressed DSDIFF is not supported (reported as such).

const IDLE: u8 = 0x69; // DSD silence pattern (equal ones and zeros)
const STAGE1_TAPS_PER_RATIO: usize = 32;
const STAGE1_BETA: f64 = 14.0;
const STAGE2_TAPS: usize = 221;
const STAGE2_BETA: f64 = 14.5;
/// Bytes per channel converted per block.
const CHUNK: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DsdLayout {
    /// DSF: per-channel blocks of `block` bytes, LSB or MSB first.
    Dsf { block: usize },
    /// DSDIFF: bytes interleaved by channel, MSB first.
    Dff,
}

#[derive(Debug, Clone)]
pub struct DsdInfo {
    pub layout: DsdLayout,
    pub channels: usize,
    /// 1-bit sample rate (2 822 400 for DSD64).
    pub dsd_rate: u32,
    pub lsb_first: bool,
    pub data_offset: usize,
    pub data_len: usize,
    /// 1-bit samples per channel.
    pub samples: u64,
}

impl DsdInfo {
    /// PCM output rate: 4× the base rate (176.4 or 192 kHz).
    pub fn pcm_rate(&self) -> u32 {
        4 * base_rate(self.dsd_rate)
    }

    /// PCM frames the whole file converts to.
    pub fn pcm_frames(&self) -> u64 {
        self.samples / (self.dsd_rate / self.pcm_rate()) as u64
    }

    /// "DSD64", "DSD128" …
    pub fn name(&self) -> String {
        format!("DSD{}", self.dsd_rate / base_rate(self.dsd_rate))
    }

    fn bytes_per_channel(&self) -> usize {
        match self.layout {
            DsdLayout::Dsf { .. } => self.samples.div_ceil(8) as usize,
            DsdLayout::Dff => self.data_len / self.channels.max(1),
        }
    }
}

fn base_rate(dsd_rate: u32) -> u32 {
    if dsd_rate % 44_100 == 0 {
        44_100
    } else {
        48_000
    }
}

fn u32le(b: &[u8], at: usize) -> Option<u32> {
    b.get(at..at + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}
fn u64le(b: &[u8], at: usize) -> Option<u64> {
    b.get(at..at + 8).map(|s| u64::from_le_bytes(s.try_into().unwrap_or([0; 8])))
}
fn u16be(b: &[u8], at: usize) -> Option<u16> {
    b.get(at..at + 2).map(|s| u16::from_be_bytes([s[0], s[1]]))
}
fn u32be(b: &[u8], at: usize) -> Option<u32> {
    b.get(at..at + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}
fn u64be(b: &[u8], at: usize) -> Option<u64> {
    b.get(at..at + 8).map(|s| u64::from_be_bytes(s.try_into().unwrap_or([0; 8])))
}

/// `None` when the bytes are not a DSD file; otherwise its layout or why it can't be played.
pub fn probe(bytes: &[u8]) -> Option<Result<DsdInfo, String>> {
    match bytes.get(0..4)? {
        b"DSD " => Some(probe_dsf(bytes)),
        b"FRM8" if bytes.get(12..16) == Some(&b"DSD "[..]) => Some(probe_dff(bytes)),
        _ => None,
    }
}

fn check_rate(rate: u32, channels: usize) -> Result<(), String> {
    let base = base_rate(rate);
    if rate == 0 || rate % base != 0 || rate / base < 64 || (rate / base) % 64 != 0 {
        return Err(format!("unsupported DSD sample rate {rate} Hz"));
    }
    if channels == 0 || channels > crate::engine::ENGINE_CHANNELS {
        return Err(format!("this DSD file has {channels} channels; VELIQ supports 1 to 8"));
    }
    Ok(())
}

fn probe_dsf(b: &[u8]) -> Result<DsdInfo, String> {
    let bad = || "damaged DSF header".to_string();
    let dsd_size = u64le(b, 4).ok_or_else(bad)? as usize;
    let fmt = dsd_size;
    if b.get(fmt..fmt + 4) != Some(&b"fmt "[..]) {
        return Err(bad());
    }
    let fmt_size = u64le(b, fmt + 4).ok_or_else(bad)? as usize;
    let format_id = u32le(b, fmt + 16).ok_or_else(bad)?;
    if format_id != 0 {
        return Err("unsupported DSF format (not raw DSD)".into());
    }
    let channels = u32le(b, fmt + 24).ok_or_else(bad)? as usize;
    let rate = u32le(b, fmt + 28).ok_or_else(bad)?;
    let bits = u32le(b, fmt + 32).ok_or_else(bad)?;
    let samples = u64le(b, fmt + 36).ok_or_else(bad)?;
    let block = u32le(b, fmt + 44).ok_or_else(bad)? as usize;
    check_rate(rate, channels)?;
    if block == 0 || (bits != 1 && bits != 8) {
        return Err(bad());
    }
    let data = fmt + fmt_size;
    if b.get(data..data + 4) != Some(&b"data"[..]) {
        return Err(bad());
    }
    let data_size = u64le(b, data + 4).ok_or_else(bad)? as usize;
    let data_offset = data + 12;
    let data_len = data_size.saturating_sub(12).min(b.len().saturating_sub(data_offset));
    Ok(DsdInfo {
        layout: DsdLayout::Dsf { block },
        channels,
        dsd_rate: rate,
        lsb_first: bits == 1,
        data_offset,
        data_len,
        samples,
    })
}

fn probe_dff(b: &[u8]) -> Result<DsdInfo, String> {
    let bad = || "damaged DSDIFF header".to_string();
    let end = (16 + u64be(b, 4).ok_or_else(bad)? as usize - 4).min(b.len());
    let (mut rate, mut channels, mut data) = (0u32, 0usize, None);
    let mut at = 16;
    while at + 12 <= end {
        let id = &b[at..at + 4];
        let size = u64be(b, at + 4).ok_or_else(bad)? as usize;
        let body = at + 12;
        match id {
            b"PROP" if b.get(body..body + 4) == Some(&b"SND "[..]) => {
                let mut p = body + 4;
                let prop_end = (body + size).min(b.len());
                while p + 12 <= prop_end {
                    let sid = &b[p..p + 4];
                    let ssize = u64be(b, p + 4).ok_or_else(bad)? as usize;
                    let sbody = p + 12;
                    match sid {
                        b"FS  " => rate = u32be(b, sbody).ok_or_else(bad)?,
                        b"CHNL" => channels = u16be(b, sbody).ok_or_else(bad)? as usize,
                        b"CMPR" => {
                            if b.get(sbody..sbody + 4) != Some(&b"DSD "[..]) {
                                return Err("DST-compressed DSDIFF is not supported; use an uncompressed DFF or DSF file".into());
                            }
                        }
                        _ => {}
                    }
                    p = sbody + ssize + (ssize & 1);
                }
            }
            b"DSD " => data = Some((body, size.min(b.len().saturating_sub(body)))),
            b"DST " => return Err("DST-compressed DSDIFF is not supported; use an uncompressed DFF or DSF file".into()),
            _ => {}
        }
        at = body + size + (size & 1);
    }
    let (data_offset, data_len) = data.ok_or("DSDIFF file has no sound data")?;
    check_rate(rate, channels)?;
    Ok(DsdInfo {
        layout: DsdLayout::Dff,
        channels,
        dsd_rate: rate,
        lsb_first: false,
        data_offset,
        data_len,
        samples: (data_len / channels) as u64 * 8,
    })
}

fn bessel_i0(x: f64) -> f64 {
    let (mut sum, mut term) = (1.0f64, 1.0f64);
    for k in 1..80 {
        let t = x / (2.0 * k as f64);
        term *= t * t;
        sum += term;
        if term < sum * 1e-18 {
            break;
        }
    }
    sum
}

/// Kaiser-windowed sinc low-pass, `n` taps, -6 dB at `fc` Hz, normalized to unity DC gain.
fn kaiser_lowpass(n: usize, fc: f64, fs: f64, beta: f64) -> Vec<f64> {
    let mid = (n - 1) as f64 / 2.0;
    let i0b = bessel_i0(beta);
    let mut h: Vec<f64> = (0..n)
        .map(|i| {
            let t = i as f64 - mid;
            let x = 2.0 * fc / fs * t;
            let sinc = if x == 0.0 { 1.0 } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) };
            let r = t / mid;
            sinc * bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / i0b
        })
        .collect();
    let sum: f64 = h.iter().sum();
    for v in &mut h {
        *v /= sum;
    }
    h
}

/// One channel: 1-bit → intermediate rate (8× base) by byte tables → output rate (÷2).
struct Converter {
    /// Stage 1: per window byte, the filtered contribution of each of its 256 bit patterns.
    tables: Vec<[f64; 256]>,
    bytes_per_out: usize,
    hist: Vec<u8>,
    next_end: usize,
    /// Stage 2: half-rate FIR.
    h2: Vec<f64>,
    mid: Vec<f64>,
    mid_next: usize,
}

impl Converter {
    fn new(ratio: usize, h1: &[f64], h2: &[f64]) -> Self {
        let nbytes = h1.len() / 8;
        let tables = (0..nbytes)
            .map(|j| {
                let mut t = [0.0f64; 256];
                for (b, slot) in t.iter_mut().enumerate() {
                    *slot = (0..8)
                        .map(|k| {
                            let bit = (b >> (7 - k)) & 1; // MSB = earliest sample
                            h1[8 * j + k] * if bit == 1 { 1.0 } else { -1.0 }
                        })
                        .sum();
                }
                t
            })
            .collect();
        Converter {
            tables,
            bytes_per_out: ratio / 8,
            hist: vec![IDLE; nbytes],
            next_end: nbytes,
            h2: h2.to_vec(),
            mid: vec![0.0; h2.len()],
            // The first window ends just past the first real stage-1 sample (it includes it).
            mid_next: h2.len() + 1,
        }
    }

    /// Convert MSB-first bytes; appends output-rate samples to `out`.
    fn process(&mut self, input: &[u8], out: &mut Vec<f64>) {
        self.hist.extend_from_slice(input);
        let nb = self.tables.len();
        let mut e = self.next_end;
        while e <= self.hist.len() {
            let w = &self.hist[e - nb..e];
            let mut acc = 0.0f64;
            for (t, &b) in self.tables.iter().zip(w) {
                acc += t[b as usize];
            }
            self.mid.push(acc);
            e += self.bytes_per_out;
        }
        // keep the last window's worth of bytes
        let drop = e.saturating_sub(nb).min(self.hist.len());
        self.hist.drain(..drop);
        self.next_end = e - drop;

        let n2 = self.h2.len();
        let mut m = self.mid_next;
        while m <= self.mid.len() {
            let w = &self.mid[m - n2..m];
            let mut acc = 0.0f64;
            for (a, h) in w.iter().zip(&self.h2) {
                acc += a * h;
            }
            out.push(acc);
            m += 2;
        }
        let drop = m.saturating_sub(n2).min(self.mid.len());
        self.mid.drain(..drop);
        self.mid_next = m - drop;
    }
}

/// Streaming DSD → PCM decoder over a whole file in memory.
pub struct DsdDecoder {
    pub info: DsdInfo,
    bytes: Vec<u8>,
    next_byte: usize,
    convs: Vec<Converter>,
    /// Output samples still to discard (group delay compensation).
    skip: usize,
    emitted: u64,
    total: u64,
    rev: [u8; 256],
    flush_left: usize,
    scratch: Vec<u8>,
}

impl DsdDecoder {
    pub fn new(bytes: Vec<u8>, info: DsdInfo) -> Self {
        let pcm = info.pcm_rate();
        let mid_rate = 2 * pcm;
        let ratio = (info.dsd_rate / mid_rate) as usize;
        let n1 = STAGE1_TAPS_PER_RATIO * ratio;
        let fc1 = (30_000.0 + (mid_rate as f64 - 50_000.0)) / 2.0;
        let h1 = kaiser_lowpass(n1, fc1, info.dsd_rate as f64, STAGE1_BETA);
        let h2 = kaiser_lowpass(STAGE2_TAPS, 40_000.0 * mid_rate as f64 / 352_800.0, mid_rate as f64, STAGE2_BETA);
        // Group delay in output samples. Stage 1's window ends at its newest byte: its centre lies
        // (n1+1)/2 bits back. Stage 2's window ends one mid sample after its newest input (see
        // `mid_next`): its centre lies (n2+1)/2 - 1 mid samples back. With the default lengths
        // this is 63.03 output samples, so rounding leaves the PCM within 0.03 of a sample of the DSD.
        let delay_out = ((STAGE2_TAPS + 1) as f64 / 2.0 - 1.0) / 2.0 + (n1 + 1) as f64 / (4.0 * ratio as f64);
        let skip = delay_out.round() as usize;
        let convs = (0..info.channels).map(|_| Converter::new(ratio, &h1, &h2)).collect();
        let mut rev = [0u8; 256];
        for (i, r) in rev.iter_mut().enumerate() {
            *r = (i as u8).reverse_bits();
        }
        // Idle bytes fed after the data so the delayed tail comes out (with margin).
        let flush_left = (skip + 4) * 2 * ratio / 8 + n1 / 8 + 8;
        let total = info.pcm_frames();
        DsdDecoder { info, bytes, next_byte: 0, convs, skip, emitted: 0, total, rev, flush_left, scratch: Vec::new() }
    }

    fn byte(&self, c: usize, i: usize) -> u8 {
        let info = &self.info;
        let at = match info.layout {
            DsdLayout::Dsf { block } => info.data_offset + (i / block) * block * info.channels + c * block + i % block,
            DsdLayout::Dff => info.data_offset + i * info.channels + c,
        };
        if at >= info.data_offset + info.data_len {
            return IDLE;
        }
        let b = self.bytes.get(at).copied().unwrap_or(IDLE);
        if info.lsb_first { self.rev[b as usize] } else { b }
    }

    /// Next block of PCM (one Vec per channel, cleared first). Returns false at the end.
    pub fn next_block(&mut self, out: &mut Vec<Vec<f64>>) -> bool {
        out.resize_with(self.info.channels, Vec::new);
        for ch in out.iter_mut() {
            ch.clear();
        }
        let per_channel = self.info.bytes_per_channel();
        while out[0].is_empty() {
            if self.emitted >= self.total {
                return false;
            }
            let from = self.next_byte;
            let (n, flushing) = if from < per_channel {
                (CHUNK.min(per_channel - from), false)
            } else if self.flush_left > 0 {
                (CHUNK.min(self.flush_left), true)
            } else {
                return false;
            };
            for c in 0..self.info.channels {
                self.scratch.clear();
                if flushing {
                    self.scratch.resize(n, IDLE);
                } else {
                    for i in from..from + n {
                        let b = self.byte(c, i);
                        self.scratch.push(b);
                    }
                }
                let scratch = std::mem::take(&mut self.scratch);
                self.convs[c].process(&scratch, &mut out[c]);
                self.scratch = scratch;
            }
            if flushing {
                self.flush_left -= n;
            } else {
                self.next_byte += n;
            }
            // group delay: drop the first `skip` samples
            if self.skip > 0 {
                let d = self.skip.min(out[0].len());
                for ch in out.iter_mut() {
                    ch.drain(..d);
                }
                self.skip -= d;
            }
            let left = (self.total - self.emitted) as usize;
            if out[0].len() > left {
                for ch in out.iter_mut() {
                    ch.truncate(left);
                }
            }
            self.emitted += out[0].len() as u64;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Second-order sigma-delta modulator: `x` (|x| < 0.5) at the DSD rate → MSB-first bytes.
    fn modulate(x: impl Iterator<Item = f64>) -> Vec<u8> {
        let (mut i1, mut i2, mut y) = (0.0f64, 0.0f64, 0.0f64);
        let mut out = Vec::new();
        let (mut byte, mut nbits) = (0u8, 0);
        for v in x {
            i1 += v - y;
            i2 += i1 - y;
            let bit = i2 >= 0.0;
            y = if bit { 1.0 } else { -1.0 };
            byte = (byte << 1) | bit as u8;
            nbits += 1;
            if nbits == 8 {
                out.push(byte);
                byte = 0;
                nbits = 0;
            }
        }
        out
    }

    fn dsf(channels: &[Vec<u8>], rate: u32) -> Vec<u8> {
        let block = 4096;
        let n = channels[0].len();
        let blocks = n.div_ceil(block);
        let mut data = Vec::new();
        for g in 0..blocks {
            for ch in channels {
                for k in 0..block {
                    let b = ch.get(g * block + k).copied().unwrap_or(0);
                    data.push(b.reverse_bits()); // DSF 1-bit: LSB first
                }
            }
        }
        let mut f = Vec::new();
        f.extend_from_slice(b"DSD ");
        f.extend_from_slice(&28u64.to_le_bytes());
        f.extend_from_slice(&((28 + 52 + 12 + data.len()) as u64).to_le_bytes());
        f.extend_from_slice(&0u64.to_le_bytes());
        f.extend_from_slice(b"fmt ");
        f.extend_from_slice(&52u64.to_le_bytes());
        for v in [1u32, 0, 2, channels.len() as u32, rate, 1] {
            f.extend_from_slice(&v.to_le_bytes());
        }
        f.extend_from_slice(&((n * 8) as u64).to_le_bytes());
        f.extend_from_slice(&(block as u32).to_le_bytes());
        f.extend_from_slice(&0u32.to_le_bytes());
        f.extend_from_slice(b"data");
        f.extend_from_slice(&((12 + data.len()) as u64).to_le_bytes());
        f.extend_from_slice(&data);
        f
    }

    fn dff(channels: &[Vec<u8>], rate: u32) -> Vec<u8> {
        let n = channels[0].len();
        let mut snd = Vec::new();
        for i in 0..n {
            for ch in channels {
                snd.push(ch[i]);
            }
        }
        let mut prop = Vec::new();
        prop.extend_from_slice(b"SND ");
        prop.extend_from_slice(b"FS  ");
        prop.extend_from_slice(&4u64.to_be_bytes());
        prop.extend_from_slice(&rate.to_be_bytes());
        prop.extend_from_slice(b"CHNL");
        prop.extend_from_slice(&((2 + 4 * channels.len()) as u64).to_be_bytes());
        prop.extend_from_slice(&(channels.len() as u16).to_be_bytes());
        for _ in channels {
            prop.extend_from_slice(b"SLFT");
        }
        prop.extend_from_slice(b"CMPR");
        prop.extend_from_slice(&5u64.to_be_bytes());
        prop.extend_from_slice(b"DSD \0");
        prop.push(0); // pad to even
        let mut body = Vec::new();
        body.extend_from_slice(b"DSD ");
        body.extend_from_slice(b"FVER");
        body.extend_from_slice(&4u64.to_be_bytes());
        body.extend_from_slice(&0x0105_0000u32.to_be_bytes());
        body.extend_from_slice(b"PROP");
        body.extend_from_slice(&(prop.len() as u64).to_be_bytes());
        body.extend_from_slice(&prop);
        body.extend_from_slice(b"DSD ");
        body.extend_from_slice(&(snd.len() as u64).to_be_bytes());
        body.extend_from_slice(&snd);
        let mut f = Vec::new();
        f.extend_from_slice(b"FRM8");
        f.extend_from_slice(&(body.len() as u64).to_be_bytes());
        f.extend_from_slice(&body);
        f
    }

    fn decode_all(bytes: Vec<u8>) -> (DsdInfo, Vec<Vec<f64>>) {
        let info = probe(&bytes).expect("dsd").expect("valid");
        let mut d = DsdDecoder::new(bytes, info.clone());
        let mut all: Vec<Vec<f64>> = vec![Vec::new(); info.channels];
        let mut block = Vec::new();
        while d.next_block(&mut block) {
            for (a, b) in all.iter_mut().zip(&block) {
                a.extend_from_slice(b);
            }
        }
        (info, all)
    }

    fn level(x: &[f64], f: f64, fs: f64) -> f64 {
        let a = x.len() / 4;
        let l = x.len() / 2;
        let (mut re, mut im, mut ws) = (0.0, 0.0, 0.0);
        for i in 0..l {
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / l as f64).cos();
            let t = (a + i) as f64;
            re += x[a + i] * w * (2.0 * std::f64::consts::PI * f * t / fs).cos();
            im -= x[a + i] * w * (2.0 * std::f64::consts::PI * f * t / fs).sin();
            ws += w;
        }
        2.0 * (re * re + im * im).sqrt() / ws
    }

    #[test]
    fn dsf_and_dff_decode_to_the_same_accurate_pcm() {
        let rate = 2_822_400u32;
        let secs = 0.5;
        let n = (rate as f64 * secs) as usize;
        let sine = |f: f64, a: f64| (0..n).map(move |i| a * (2.0 * std::f64::consts::PI * f * i as f64 / rate as f64).sin());
        let left = modulate(sine(1000.0, 0.4));
        let right = modulate(sine(5000.0, 0.25));
        let (info, a) = decode_all(dsf(&[left.clone(), right.clone()], rate));
        assert_eq!(info.pcm_rate(), 176_400);
        assert_eq!(info.name(), "DSD64");
        assert_eq!(a[0].len() as u64, info.pcm_frames());
        assert_eq!(a[0].len(), n / 16);
        let (_, b) = decode_all(dff(&[left, right], rate));
        assert_eq!(a, b, "DSF and DFF carry the same bits");
        let fs = 176_400.0;
        let l1 = 20.0 * (level(&a[0], 1000.0, fs) / 0.4).log10();
        let l2 = 20.0 * (level(&a[1], 5000.0, fs) / 0.25).log10();
        assert!(l1.abs() < 0.05, "1 kHz level {l1} dB");
        assert!(l2.abs() < 0.05, "5 kHz level {l2} dB");
        // channel separation: no 1 kHz in the right channel
        assert!(20.0 * (level(&a[1], 1000.0, fs) / 0.4).log10() < -80.0);
    }

    #[test]
    fn output_is_time_aligned_with_the_dsd_stream() {
        // A step from silence to +0.3 at a known point: the PCM crosses half-way at that point.
        let rate = 2_822_400u32;
        let n = rate as usize / 10;
        let at = n / 2;
        let bits = modulate((0..n).map(|i| if i < at { 0.0 } else { 0.3 }));
        let (_, a) = decode_all(dsf(&[bits.clone(), bits], rate));
        let t = at / 16; // output sample of the step
        let before = a[0][t - 40];
        let after = a[0][t + 40];
        assert!(before.abs() < 0.01 && (after - 0.3).abs() < 0.01, "{before} {after}");
        assert!((a[0][t] - 0.15).abs() < 0.05, "step centred at its own time: {}", a[0][t]);
    }

    #[test]
    fn rejects_dst_and_odd_rates() {
        let mut f = dff(&[vec![IDLE; 64]], 2_822_400);
        let i = f.windows(5).position(|w| w == b"DSD \0").unwrap();
        f[i..i + 4].copy_from_slice(b"DST ");
        assert!(probe(&f).unwrap().unwrap_err().contains("DST"));
        assert!(probe(&dsf(&[vec![IDLE; 64]], 1_000_000)).unwrap().is_err());
        assert!(probe(b"RIFF....WAVE").is_none());
    }
}
