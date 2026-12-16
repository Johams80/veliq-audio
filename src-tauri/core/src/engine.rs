//! The real-time playback engine (port of src/audio/engine/engineCore.ts).
//!
//! Signal flow per sample (deliberately short and clean):
//!   source (64-bit float, sample-accurate read, start/seek ramp, optional gapless pre-queue)
//!     |- processed: volume -> tone -> parametric EQ -> crossfeed (each skipped when off) -> normalize gain -> true-peak limiter
//!     '- raw:       volume -> level-match gain -> delay (limiter latency)
//!   -> A/B crossfade -> output + meters + spectrum
//!
//! Track crossfade (optional, off by default): `crossfade_to` keeps the outgoing track
//! sounding from where it was while the new one starts, mixed at the source with
//! equal-power gains (cos/sin). The outgoing track keeps its own normalize gain.
//!
//! With tone flat, normalize 0 dB, volume 0 dB and nothing over the ceiling,
//! every output sample equals the source sample in full 64-bit float (tested bit-exact).
//! Nothing here allocates while rendering.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::crossfeed::{Crossfeed, CrossfeedLevel};
use crate::convolution::{Convolver, PreparedImpulse, PARTITION as CONVOLUTION_PARTITION};
use crate::delay::DelayLine;
use crate::eq::{EqSettings, ParametricEq};
use crate::limiter::{LimiterOptions, TruePeakLimiter};
use crate::spectrum::SpectrumAnalyzer;
use crate::tone::{ToneControl, ToneSettings, TONE_FLAT};
use crate::pcm::{Pcm, Sample, Storage};
use crate::units::db_to_gain;

/// Meter frame written once per render call, same layout as the web engine:
/// [peakL, peakR, meanSqL, meanSqR, absMeanL, absMeanR, limiterGain, frames].
pub const METER_STRIDE: usize = 8;
/// Maximum discrete PCM channels accepted by the real-time renderer (7.1).
pub const ENGINE_CHANNELS: usize = 8;

/// Decoded PCM in 64-bit float, one buffer per channel (mono is played on both sides).
///
/// A track is either complete (built from finished buffers) or *streaming*: the decoder
/// appends through its [`TrackWriter`] while the engine already plays the frames published so
/// far. Frames below [`Track::len`] are never written again, so readers may hold slices of
/// them; the writer only touches reserved capacity beyond that mark (single writer).
pub struct Track {
    bufs: Vec<PcmBuf>,
    /// Sample type of `bufs` (see [`crate::pcm`]).
    storage: Storage,
    /// Frames published to readers (Release by the writer, Acquire by readers).
    filled: AtomicUsize,
    complete: AtomicBool,
    /// Expected total frames while streaming (from the file header); equals `len()` once complete.
    expected: AtomicUsize,
    done: (Mutex<bool>, Condvar),
    /// Set for an upsampled view of another track (see [`Track::upsampled`]); the buffers above are then empty.
    up: Option<Box<UpView>>,
    pub sample_rate: u32,
}

/// Band-limited integer-factor upsampling of a decoded track, computed sample by sample on demand:
/// output `n·l + p` is the dot product of phase `p`'s taps with inputs `n-k+1 ..= n+k` (zero outside),
/// in the same order as the offline converter, so every value is bit-identical to `resample_f64`.
/// Stateless, so seeking, loops, crossfades and gapless hand-offs are exact, and it can play a
/// source that is still being decoded (it needs only `k` input samples of look-ahead).
struct UpView {
    src: Arc<Track>,
    l: usize,
    k: usize,
    /// `l` phases × `2k` taps, flattened.
    taps: Vec<f64>,
}

impl UpView {
    fn len(&self) -> usize {
        // Complete first: then the source length is final.
        if self.src.is_complete() {
            self.src.len() * self.l
        } else {
            self.src.len().saturating_sub(self.k) * self.l
        }
    }

    #[inline]
    fn sample(&self, c: usize, i: usize) -> f64 {
        match self.src.channel(c) {
            Pcm::F32(x) => self.dot(x, i),
            Pcm::F64(x) => self.dot(x, i),
        }
    }

    #[inline]
    fn dot<T: Sample>(&self, x: &[T], i: usize) -> f64 {
        let (n, p) = (i / self.l, i % self.l);
        let k2 = 2 * self.k;
        let h = &self.taps[p * k2..(p + 1) * k2];
        let mut acc = 0.0f64;
        if n + 1 >= self.k && n + self.k < x.len() {
            let win = &x[n + 1 - self.k..n + 1 + self.k];
            for (a, b) in win.iter().zip(h) {
                acc += a.to_f64() * b;
            }
        } else {
            // Track edges: samples outside the track are zero, exactly as the offline padding.
            for (j, b) in h.iter().enumerate() {
                let idx = (n + 1 + j) as isize - self.k as isize;
                let a = if idx >= 0 && (idx as usize) < x.len() { x[idx as usize].to_f64() } else { 0.0 };
                acc += a * b;
            }
        }
        acc
    }
}

/// One channel's sample buffer (f32 or f64, per the track's [`Storage`]); `cap` is in samples.
struct PcmBuf {
    ptr: *mut u8,
    cap: usize,
}

// SAFETY: the buffers are only written by the unique `TrackWriter`, beyond the published
// length; everything below it is immutable and may be read from any thread.
unsafe impl Send for Track {}
unsafe impl Sync for Track {}

impl Track {
    /// A complete track from finished channel buffers (equal lengths expected; extra samples are ignored).
    pub fn new(channels: Vec<Vec<f64>>, sample_rate: u32) -> Self {
        let frames = channels.iter().map(Vec::len).min().unwrap_or(0);
        let bufs = channels.into_iter().map(PcmBuf::from_vec).collect();
        Self::complete(bufs, Storage::F64, frames, sample_rate)
    }

    /// A complete track stored as 32-bit float (exact for sources that fit, see [`crate::pcm`]).
    pub fn new_f32(channels: Vec<Vec<f32>>, sample_rate: u32) -> Self {
        let frames = channels.iter().map(Vec::len).min().unwrap_or(0);
        let bufs = channels.into_iter().map(PcmBuf::from_vec).collect();
        Self::complete(bufs, Storage::F32, frames, sample_rate)
    }

    /// A complete track from 64-bit buffers, stored as `storage` (converted channel by channel,
    /// so at most one extra channel exists at a time).
    pub fn compact(channels: Vec<Vec<f64>>, sample_rate: u32, storage: Storage) -> Self {
        match storage {
            Storage::F64 => Self::new(channels, sample_rate),
            Storage::F32 => Self::new_f32(
                channels
                    .into_iter()
                    .map(|ch| ch.iter().map(|&v| v as f32).collect())
                    .collect(),
                sample_rate,
            ),
        }
    }

    fn complete(bufs: Vec<PcmBuf>, storage: Storage, frames: usize, sample_rate: u32) -> Self {
        Self {
            bufs,
            storage,
            filled: AtomicUsize::new(frames),
            complete: AtomicBool::new(true),
            expected: AtomicUsize::new(frames),
            done: (Mutex::new(true), Condvar::new()),
            up: None,
            sample_rate,
        }
    }

    /// `source` upsampled by the integer factor `l` (2..=8), computed on demand while it plays.
    /// Values are bit-identical to `resample::resample_f64(.., rate, rate·l)`. Works on a source that
    /// is still decoding. A view has no sample buffers: `channel()` is empty; use [`Track::sample_at`].
    pub fn upsampled(source: Arc<Track>, l: usize) -> Track {
        let l = l.clamp(1, 8);
        let (k, phases) = crate::resample::polyphase(l);
        let sample_rate = source.sample_rate * l as u32;
        Track {
            bufs: Vec::new(),
            storage: Storage::F64,
            filled: AtomicUsize::new(0),
            complete: AtomicBool::new(true),
            expected: AtomicUsize::new(0),
            done: (Mutex::new(true), Condvar::new()),
            up: Some(Box::new(UpView { src: source, l, k, taps: phases.concat() })),
            sample_rate,
        }
    }

    /// The decoded track an upsampled view reads from.
    pub fn upsample_source(&self) -> Option<(&Arc<Track>, usize)> {
        self.up.as_deref().map(|u| (&u.src, u.l))
    }

    /// One sample, bounds-checked (0.0 outside the published frames). Works for views too.
    pub fn sample_at(&self, c: usize, i: usize) -> f64 {
        if i >= self.len() {
            return 0.0;
        }
        self.sample(c, i)
    }

    /// True peak (linear, 4× oversampled, BS.1770) of everything published, across CPU cores.
    pub fn true_peak(&self) -> f64 {
        let n = self.len();
        (0..self.channel_count())
            .map(|c| match &self.up {
                Some(u) => crate::oversampler::measure_true_peak_with(n, 4, &|i| u.sample(c, i)),
                None => match self.channel(c) {
                    Pcm::F32(x) => crate::oversampler::measure_true_peak_f64(x, 4),
                    Pcm::F64(x) => crate::oversampler::measure_true_peak_f64(x, 4),
                },
            })
            .fold(0.0, f64::max)
    }

    /// A complete track from 32-bit float buffers (stored as they are: exact).
    pub fn from_f32(channels: Vec<Vec<f32>>, sample_rate: u32) -> Self {
        Self::new_f32(channels, sample_rate)
    }

    /// How the samples are stored.
    pub fn storage(&self) -> Storage {
        match &self.up {
            Some(u) => u.src.storage(),
            None => self.storage,
        }
    }

    /// Bytes of sample memory this track holds (an upsampled view holds none of its own).
    pub fn memory_bytes(&self) -> usize {
        self.bufs.iter().map(|b| b.cap).sum::<usize>() * self.storage.bytes_per_sample()
    }

    /// Pre-playback scan (loudness, peaks, clipping) of everything published.
    pub fn quick_scan(&self) -> crate::loudness::QuickScan {
        let fs = self.sample_rate as f64;
        match self.storage {
            Storage::F32 => crate::loudness::quick_scan_f64(&self.views_f32(), fs),
            Storage::F64 => crate::loudness::quick_scan_f64(&self.views_f64(), fs),
        }
    }

    /// Min/max overview, as `loudness::waveform_peaks_f64`.
    pub fn waveform(&self, buckets: usize) -> Vec<Vec<f32>> {
        match self.storage {
            Storage::F32 => crate::loudness::waveform_peaks_f64(&self.views_f32(), buckets),
            Storage::F64 => crate::loudness::waveform_peaks_f64(&self.views_f64(), buckets),
        }
    }

    /// Full loudness analysis, as `loudness::analyze_with_peak_f64`.
    pub fn analyze(&self, measured_peak: Option<f64>) -> crate::loudness::LoudnessReport {
        let fs = self.sample_rate as f64;
        match self.storage {
            Storage::F32 => crate::loudness::analyze_with_peak_f64(&self.views_f32(), fs, measured_peak),
            Storage::F64 => crate::loudness::analyze_with_peak_f64(&self.views_f64(), fs, measured_peak),
        }
    }

    fn views_f32(&self) -> Vec<&[f32]> {
        self.channels()
            .into_iter()
            .filter_map(|c| match c {
                Pcm::F32(x) => Some(x),
                Pcm::F64(_) => None,
            })
            .collect()
    }

    fn views_f64(&self) -> Vec<&[f64]> {
        self.channels()
            .into_iter()
            .filter_map(|c| match c {
                Pcm::F64(x) => Some(x),
                Pcm::F32(_) => None,
            })
            .collect()
    }

    /// A streaming track: `capacity` frames are reserved per channel up front (no zero fill, so
    /// the memory is only touched as it is decoded); `expected` is the header's frame count.
    pub fn streaming(channels: usize, capacity: usize, expected: usize, sample_rate: u32) -> (Arc<Track>, TrackWriter) {
        Self::streaming_as(Storage::F64, channels, capacity, expected, sample_rate)
    }

    /// As [`Track::streaming`], stored as `storage`.
    pub fn streaming_as(storage: Storage, channels: usize, capacity: usize, expected: usize, sample_rate: u32) -> (Arc<Track>, TrackWriter) {
        let bufs = (0..channels.max(1))
            .map(|_| match storage {
                Storage::F32 => PcmBuf::from_vec(Vec::<f32>::with_capacity(capacity)),
                Storage::F64 => PcmBuf::from_vec(Vec::<f64>::with_capacity(capacity)),
            })
            .collect();
        let track = Arc::new(Self {
            bufs,
            storage,
            filled: AtomicUsize::new(0),
            complete: AtomicBool::new(false),
            expected: AtomicUsize::new(expected),
            done: (Mutex::new(false), Condvar::new()),
            up: None,
            sample_rate,
        });
        let writer = TrackWriter { track: track.clone(), finished: false };
        (track, writer)
    }

    /// Frames ready to play.
    #[inline]
    pub fn len(&self) -> usize {
        match &self.up {
            Some(u) => u.len(),
            None => self.filled.load(Ordering::Acquire),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// True once every frame has been decoded.
    #[inline]
    pub fn is_complete(&self) -> bool {
        match &self.up {
            Some(u) => u.src.is_complete(),
            None => self.complete.load(Ordering::Acquire),
        }
    }

    /// Final length once complete, otherwise the length the file header announced.
    pub fn expected_len(&self) -> usize {
        if let Some(u) = &self.up {
            return u.src.expected_len() * u.l;
        }
        if self.is_complete() {
            self.len()
        } else {
            self.expected.load(Ordering::Relaxed).max(self.len())
        }
    }

    pub fn channel_count(&self) -> usize {
        match &self.up {
            Some(u) => u.src.channel_count(),
            None => self.bufs.len(),
        }
    }

    /// The published frames of channel `c` (a missing channel reads as the first: mono plays on both sides).
    pub fn channel(&self, c: usize) -> Pcm<'_> {
        let n = self.len();
        let Some(b) = self.bufs.get(c).or_else(|| self.bufs.first()) else {
            return Pcm::F64(&[]);
        };
        // SAFETY: frames below the published length are initialised and never written again;
        // the buffer holds samples of the track's storage type.
        unsafe {
            match self.storage {
                Storage::F32 => Pcm::F32(std::slice::from_raw_parts(b.ptr as *const f32, n)),
                Storage::F64 => Pcm::F64(std::slice::from_raw_parts(b.ptr as *const f64, n)),
            }
        }
    }

    /// All channels' published frames.
    pub fn channels(&self) -> Vec<Pcm<'_>> {
        (0..self.bufs.len()).map(|c| self.channel(c)).collect()
    }

    /// One sample, for the audio thread. The caller must pass `i` below a `len()` it has observed.
    #[inline]
    fn sample(&self, c: usize, i: usize) -> f64 {
        if let Some(u) = &self.up {
            return u.sample(c, i);
        }
        let b = if c < self.bufs.len() { &self.bufs[c] } else { &self.bufs[0] };
        debug_assert!(i < self.filled.load(Ordering::Relaxed));
        // SAFETY: see above; `i` is below the published length.
        unsafe {
            match self.storage {
                Storage::F32 => f64::from(*(b.ptr as *const f32).add(i)),
                Storage::F64 => *(b.ptr as *const f64).add(i),
            }
        }
    }

    /// Block until decoding finished, or `timeout` passed. Returns whether it is complete.
    pub fn wait_complete(&self, timeout: Duration) -> bool {
        if let Some(u) = &self.up {
            return u.src.wait_complete(timeout);
        }
        if self.is_complete() {
            return true;
        }
        let (lock, cv) = &self.done;
        let Ok(guard) = lock.lock() else {
            return self.is_complete();
        };
        let _ = cv.wait_timeout_while(guard, timeout, |done| !*done);
        self.is_complete()
    }
}

impl PcmBuf {
    fn from_vec<T: Sample>(v: Vec<T>) -> Self {
        let mut v = std::mem::ManuallyDrop::new(v);
        PcmBuf { ptr: v.as_mut_ptr() as *mut u8, cap: v.capacity() }
    }
}

impl Drop for Track {
    fn drop(&mut self) {
        let n = *self.filled.get_mut();
        let storage = self.storage;
        for b in &self.bufs {
            // SAFETY: each buffer came from a Vec of the storage type with this capacity;
            // `n` frames are initialised.
            unsafe {
                match storage {
                    Storage::F32 => drop(Vec::from_raw_parts(b.ptr as *mut f32, n.min(b.cap), b.cap)),
                    Storage::F64 => drop(Vec::from_raw_parts(b.ptr as *mut f64, n.min(b.cap), b.cap)),
                }
            }
        }
    }
}

/// The unique writer of a streaming [`Track`]. Dropping it marks the track complete.
pub struct TrackWriter {
    track: Arc<Track>,
    finished: bool,
}

impl TrackWriter {
    /// Append frames (one slice per decoded channel; a mono block fills every stored channel).
    /// Returns how many frames fit: fewer than offered only when the reserved capacity ran out.
    pub fn append(&mut self, block: &[&[f64]]) -> usize {
        let t = &*self.track;
        let Some(first) = block.first() else { return 0 };
        let frames = block.iter().map(|c| c.len()).min().unwrap_or(0);
        let at = t.filled.load(Ordering::Relaxed);
        let room = t.bufs.iter().map(|b| b.cap).min().unwrap_or(0).saturating_sub(at);
        let n = frames.min(room);
        for (c, b) in t.bufs.iter().enumerate() {
            let src = block.get(c).unwrap_or(first);
            // SAFETY: [at, at + n) is reserved capacity no reader can see yet; only this writer exists.
            unsafe {
                match t.storage {
                    Storage::F64 => std::ptr::copy_nonoverlapping(src.as_ptr(), (b.ptr as *mut f64).add(at), n),
                    Storage::F32 => {
                        let dst = (b.ptr as *mut f32).add(at);
                        for (j, &v) in src[..n].iter().enumerate() {
                            *dst.add(j) = v as f32;
                        }
                    }
                }
            }
        }
        t.filled.store(at + n, Ordering::Release);
        n
    }

    /// Frames written so far.
    pub fn len(&self) -> usize {
        self.track.filled.load(Ordering::Relaxed)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn track(&self) -> &Arc<Track> {
        &self.track
    }

    /// Mark the track complete (also happens on drop, e.g. when decoding stops early).
    pub fn finish(mut self) -> Arc<Track> {
        self.close();
        self.track.clone()
    }

    fn close(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;
        let t = &*self.track;
        t.expected.store(t.len(), Ordering::Relaxed);
        t.complete.store(true, Ordering::Release);
        let (lock, cv) = &t.done;
        if let Ok(mut done) = lock.lock() {
            *done = true;
        }
        cv.notify_all();
    }
}

impl Drop for TrackWriter {
    fn drop(&mut self) {
        self.close();
    }
}

pub trait Sink {
    fn meter(&mut self, frame: &[f32; METER_STRIDE]);
    /// The processed path's latency changed (the limiter was switched in or out).
    fn latency(&mut self, total_samples: usize);
    fn spectrum(&mut self, column: &[f32]);
    fn transport(&mut self, position: usize, playing: bool);
    fn ended(&mut self);
    /// The queued next track became active seamlessly at the exact boundary of the previous track.
    fn gapless_advanced(&mut self) {}
    /// Per render call: frames that left the engine as the exact samples read from the track
    /// (every stage at unity or bypassed), and frames that some stage changed.
    fn fidelity(&mut self, _exact: u32, _processed: u32) {}
}

#[derive(Clone, Copy, Debug)]
pub struct EngineConfig {
    pub sample_rate: f64,
    pub crossfade_ms: f64,
    pub declick_ms: f64,
    pub fft_size: usize,
    pub hop_fraction: f64,
    pub analyze_spectrum: bool,
    pub limiter_enabled: bool,
    pub ceiling_dbtp: f64,
    pub lookahead_ms: f64,
    pub release_ms: f64,
    pub oversample: usize,
}

impl EngineConfig {
    /// Same defaults as APP_CONFIG.audio in the web app.
    pub fn defaults(sample_rate: f64) -> Self {
        EngineConfig {
            sample_rate,
            crossfade_ms: 10.0,
            declick_ms: 4.0,
            fft_size: 4096,
            hop_fraction: 0.25,
            analyze_spectrum: true,
            limiter_enabled: true,
            ceiling_dbtp: -1.0,
            lookahead_ms: 1.5,
            release_ms: 80.0,
            oversample: 4,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AbMode {
    Processed,
    Raw,
}

enum Pending {
    None,
    Pause,
    Jump(usize),
    /// Natural end of the track: fade the last few ms, then report `ended`.
    End,
    /// A new track arrived while audio was sounding: fade out first, then swap.
    Load {
        track: Arc<Track>,
        resume: bool,
        start: usize,
    },
}

pub struct Engine {
    pub sample_rate: f64,
    source: Option<Arc<Track>>,
    retired: [Option<Arc<Track>>; 4],
    queued: Option<Arc<Track>>,
    queued_gains: Option<(f64, f64)>,
    /// Track crossfade: the outgoing track, its read position, its normalize gain, fade progress.
    fade_source: Option<Arc<Track>>,
    fade_length: usize,
    fade_pos: usize,
    fade_gain: f64,
    fade_raw_gain: f64,
    fade_index: usize,
    fade_samples: usize,
    length: usize,
    /// The playing track has been fully decoded (streaming tracks grow while they play).
    src_complete: bool,
    pos: usize,
    playing: bool,
    loop_a: usize,
    loop_b: usize,
    loop_on: bool,
    declick: usize,
    declick_target: usize,
    declick_samples: usize,
    pending: Pending,
    visuals_active: bool,
    volume: f64,
    volume_target: f64,
    volume_coef: f64,
    mix: f64,
    mix_target: f64,
    mix_step: f64,
    tone: ToneControl,
    eq: ParametricEq,
    crossfeed: Crossfeed,
    convolver: Convolver,
    gain: f64,
    gain_target: f64,
    raw_gain: f64,
    raw_gain_target: f64,
    limiter: TruePeakLimiter,
    raw_delay: Vec<DelayLine>,
    /// Delay added to surround channels while the stereo-only convolver adds its fixed hop.
    convolution_delay: Vec<DelayLine>,
    analyzer: Option<SpectrumAnalyzer>,
    hop_fraction: f64,
    meter_frame: [f32; METER_STRIDE],
    mono: Vec<f64>,
    latency_total: usize,
    layout_limiter: bool,
    wanted_limiter: bool,
    layout_convolution: bool,
    wanted_convolution: bool,
    xf_dir: i32,
    xf_pos: i64,
    xf_len: i64,
    /// Set when the layout changed outside render(); reported at the next render.
    latency_changed: bool,
}

impl Engine {
    pub fn new(cfg: EngineConfig) -> Self {
        let limiter = TruePeakLimiter::new(&LimiterOptions {
            sample_rate: cfg.sample_rate,
            channels: ENGINE_CHANNELS,
            ceiling_dbtp: cfg.ceiling_dbtp,
            lookahead_ms: cfg.lookahead_ms,
            release_ms: cfg.release_ms,
            oversample: cfg.oversample,
        });
        let max_delay = limiter.latency_samples + CONVOLUTION_PARTITION;
        let latency_total = if cfg.limiter_enabled {
            limiter.latency_samples
        } else {
            0
        };
        let mut tone = ToneControl::new(cfg.sample_rate);
        tone.set(TONE_FLAT);
        Engine {
            sample_rate: cfg.sample_rate,
            source: None,
            retired: [None, None, None, None],
            queued: None,
            queued_gains: None,
            fade_source: None,
            fade_length: 0,
            fade_pos: 0,
            fade_gain: 1.0,
            fade_raw_gain: 1.0,
            fade_index: 0,
            fade_samples: 0,
            length: 0,
            src_complete: true,
            pos: 0,
            playing: false,
            loop_a: 0,
            loop_b: 0,
            loop_on: false,
            declick: 0,
            declick_target: 0,
            declick_samples: ((cfg.declick_ms / 1000.0) * cfg.sample_rate)
                .round()
                .max(1.0) as usize,
            pending: Pending::None,
            visuals_active: true,
            volume: 1.0,
            volume_target: 1.0,
            volume_coef: 1.0 - (-1.0 / (0.01 * cfg.sample_rate)).exp(),
            mix: 1.0,
            mix_target: 1.0,
            mix_step: 1.0
                / ((cfg.crossfade_ms / 1000.0) * cfg.sample_rate)
                    .round()
                    .max(1.0),
            tone,
            eq: ParametricEq::new(cfg.sample_rate),
            crossfeed: Crossfeed::new(cfg.sample_rate),
            convolver: Convolver::new(cfg.sample_rate),
            gain: 1.0,
            gain_target: 1.0,
            raw_gain: 1.0,
            raw_gain_target: 1.0,
            limiter,
            raw_delay: (0..ENGINE_CHANNELS).map(|_| DelayLine::new(latency_total, max_delay)).collect(),
            convolution_delay: (0..ENGINE_CHANNELS).map(|_| DelayLine::new(0, CONVOLUTION_PARTITION)).collect(),
            analyzer: if cfg.analyze_spectrum {
                Some(SpectrumAnalyzer::new(
                    cfg.fft_size,
                    (cfg.fft_size as f64 * cfg.hop_fraction).round() as usize,
                ))
            } else {
                None
            },
            hop_fraction: cfg.hop_fraction,
            meter_frame: [0.0; METER_STRIDE],
            mono: vec![0.0; 16384],
            latency_total,
            layout_limiter: cfg.limiter_enabled,
            wanted_limiter: cfg.limiter_enabled,
            layout_convolution: false,
            wanted_convolution: false,
            xf_dir: 0,
            xf_pos: 0,
            xf_len: (0.006 * cfg.sample_rate).round().max(1.0) as i64,
            latency_changed: false,
        }
    }

    fn retire(&mut self, track: Arc<Track>) {
        for slot in &mut self.retired {
            if slot.is_none() {
                *slot = Some(track);
                return;
            }
        }
        self.retired[0] = Some(track);
    }

    fn retired_full(&self) -> bool {
        self.retired.iter().all(Option::is_some)
    }

    // ---- commands ------------------------------------------------------------

    pub fn load(&mut self, track: Arc<Track>) {
        self.clear_queued();
        // Swapping the buffer under a sounding output is a hard step: ramp down first.
        if self.playing && self.declick > 0 {
            self.pending = Pending::Load {
                track,
                resume: false,
                start: 0,
            };
            self.declick_target = 0;
            return;
        }
        self.swap_source(track);
    }

    /// Pre-queue `track` for sample-exact gapless transition when the active track ends.
    pub fn queue_next(&mut self, track: Arc<Track>, gains: Option<(f64, f64)>) {
        if track.is_empty() {
            self.clear_queued();
            return;
        }
        if let Some(old) = self.queued.replace(track) {
            self.retire(old);
        }
        self.queued_gains = gains;
        if matches!(self.pending, Pending::End) {
            self.pending = Pending::None;
            if self.playing {
                self.declick_target = self.declick_samples;
            }
        }
    }

    pub fn set_queued_gains(&mut self, gain_db: f64, raw_gain_db: f64) {
        if self.queued.is_some() {
            self.queued_gains = Some((gain_db, raw_gain_db));
        }
    }

    pub fn clear_queued(&mut self) {
        if let Some(old) = self.queued.take() {
            self.retire(old);
        }
        self.queued_gains = None;
    }

    pub fn has_queued(&self) -> bool {
        self.queued.is_some()
    }

    /// Start `track` now, crossfading out of the playing one over `samples` (capped by what is left
    /// of it). When nothing is sounding (paused, mid-ramp, looping) this is a plain load + play.
    pub fn crossfade_to(&mut self, track: Arc<Track>, samples: usize) {
        let n = samples.min(self.length.saturating_sub(self.pos));
        let sounding = self.playing
            && matches!(self.pending, Pending::None)
            && self.declick == self.declick_samples
            && !self.loop_on;
        if !sounding || n < self.declick_samples * 4 || track.is_empty() || self.retired_full() {
            self.load(track);
            self.play();
            return;
        }
        self.clear_queued();
        self.end_crossfade();
        self.fade_source = self.source.replace(track);
        self.fade_length = self.length;
        self.fade_pos = self.pos;
        self.fade_gain = self.gain;
        self.fade_raw_gain = self.raw_gain;
        self.fade_index = 0;
        self.fade_samples = n;
        self.length = self.source.as_ref().map_or(0, |t| t.len());
        self.src_complete = self.source.as_ref().is_none_or(|t| t.is_complete());
        self.pos = 0;
        self.loop_on = false;
    }

    /// True while two tracks are sounding together.
    pub fn crossfading(&self) -> bool {
        self.fade_samples > 0
    }

    fn end_crossfade(&mut self) {
        if let Some(old) = self.fade_source.take() {
            // Freed by the host, off the audio thread.
            self.retire(old);
        }
        self.fade_length = 0;
        self.fade_pos = 0;
        self.fade_index = 0;
        self.fade_samples = 0;
    }

    fn swap_source(&mut self, track: Arc<Track>) {
        self.convolver.reset();
        self.clear_queued();
        self.end_crossfade();
        self.length = track.len();
        self.src_complete = track.is_complete();
        if let Some(old) = self.source.replace(track) {
            // Freeing ~80 MB of samples must not happen on the audio thread: the host collects it.
            self.retire(old);
        }
        self.pos = 0;
        self.playing = false;
        self.declick = 0;
        self.declick_target = 0;
        self.pending = Pending::None;
        self.loop_on = false;
    }

    /// A track the engine no longer uses, for the host to drop off the audio thread.
    pub fn take_retired(&mut self) -> Option<Arc<Track>> {
        for slot in &mut self.retired {
            if slot.is_some() {
                return slot.take();
            }
        }
        None
    }

    pub fn play(&mut self) {
        if let Pending::Load { resume, .. } = &mut self.pending {
            *resume = true;
            return;
        }
        if self.length == 0 {
            return;
        }
        if self.pos >= self.extent() {
            self.pos = if self.loop_on { self.loop_a } else { 0 };
        }
        self.playing = true;
        self.pending = Pending::None;
        self.declick_target = self.declick_samples;
    }

    pub fn pause(&mut self) {
        if let Pending::Load { resume, .. } = &mut self.pending {
            *resume = false;
            return;
        }
        if !self.playing {
            return;
        }
        self.pending = Pending::Pause;
        self.declick_target = 0;
    }

    pub fn seek(&mut self, sample: usize) {
        self.convolver.reset();
        if let Pending::Load { start, .. } = &mut self.pending {
            *start = sample;
            return;
        }
        // A streaming track can be sought past what is decoded so far; it plays once the decoder gets there.
        let to = sample.min(self.extent());
        if self.playing && self.declick > 0 {
            self.pending = Pending::Jump(to);
            self.declick_target = 0;
        } else {
            self.pos = to;
        }
    }

    pub fn set_loop(&mut self, a: usize, b: usize, enabled: bool) {
        let extent = self.extent();
        self.loop_a = a.min(b).min(extent);
        self.loop_b = a.max(b).min(extent);
        self.loop_on =
            enabled && self.loop_b.saturating_sub(self.loop_a) > self.declick_samples * 4;
    }

    /// Playable length: the decoded length, or the announced length while a track is still streaming.
    fn extent(&self) -> usize {
        match self.source.as_deref() {
            Some(t) if !self.src_complete || !t.is_complete() => t.expected_len().max(self.length),
            _ => self.length,
        }
    }

    pub fn set_ab(&mut self, mode: AbMode) {
        self.mix_target = if mode == AbMode::Processed { 1.0 } else { 0.0 };
    }

    pub fn set_volume_db(&mut self, db: f64) {
        self.volume_target = db_to_gain(db);
    }

    /// Headphone crossfeed (crossfaded in).
    pub fn set_crossfeed(&mut self, level: CrossfeedLevel) {
        self.crossfeed.set(level);
    }

    pub fn set_convolution(&mut self, impulse: Option<PreparedImpulse>, wet: f64, enabled: bool) {
        self.convolver.set_kernel(impulse, wet);
        self.set_convolution_state(wet, enabled);
    }

    pub fn set_convolution_state(&mut self, wet: f64, enabled: bool) {
        self.convolver.set_wet(wet);
        self.wanted_convolution = enabled;
        if self.wanted_convolution != self.layout_convolution {
            if !self.playing || self.declick == 0 { self.apply_layout(None); }
            else if self.xf_dir == 0 { self.xf_dir = -1; self.xf_pos = self.xf_len; }
        }
    }

    pub fn set_convolution_wet(&mut self, wet: f64) { self.convolver.set_wet(wet); }

    /// Parametric EQ (crossfaded in, allocation-free).
    pub fn set_eq(&mut self, s: &EqSettings) {
        self.eq.set(s);
    }

    pub fn set_tone(&mut self, t: ToneSettings) {
        self.tone.set(t);
    }

    /// Processed-path gain (loudness normalization), smoothed like volume.
    pub fn set_gain_db(&mut self, db: f64) {
        self.gain_target = db_to_gain(db.clamp(-24.0, 18.0));
    }

    /// Raw-path gain for level-matched A/B.
    pub fn set_raw_gain_db(&mut self, db: f64) {
        self.raw_gain_target = db_to_gain(db.clamp(-30.0, 18.0));
    }

    pub fn set_limiter(&mut self, enabled: bool, ceiling_dbtp: f64) {
        self.limiter.set_ceiling_db(ceiling_dbtp);
        self.wanted_limiter = enabled;
        if self.wanted_limiter == self.layout_limiter {
            return;
        }
        if !self.playing || self.declick == 0 {
            self.apply_layout(None);
        } else if self.xf_dir == 0 {
            self.xf_dir = -1;
            self.xf_pos = self.xf_len;
        }
    }

    /// Visualizer analysis only; never changes what you hear.
    pub fn set_visuals_active(&mut self, on: bool) {
        self.visuals_active = on;
    }

    /// Allocates: call from the control thread only (the host swaps engines' analyzers via a command).
    pub fn make_analyzer(&self, size: usize) -> SpectrumAnalyzer {
        SpectrumAnalyzer::new(size, (size as f64 * self.hop_fraction).round() as usize)
    }

    pub fn set_analyzer(&mut self, a: Option<SpectrumAnalyzer>) -> Option<SpectrumAnalyzer> {
        std::mem::replace(&mut self.analyzer, a)
    }

    /// Test hook: jump all smoothing to its target.
    pub fn snap(&mut self) {
        self.tone.snap();
        self.eq.snap();
        self.crossfeed.snap();
        self.volume = self.volume_target;
        self.gain = self.gain_target;
        self.raw_gain = self.raw_gain_target;
    }

    pub fn position(&self) -> usize {
        self.pos
    }
    pub fn is_playing(&self) -> bool {
        self.playing
    }
    pub fn latency_samples(&self) -> usize {
        self.latency_total
    }
    pub fn limiter_latency(&self) -> usize {
        self.limiter.latency_samples
    }

    fn apply_layout(&mut self, sink: Option<&mut dyn Sink>) {
        if self.wanted_limiter && !self.layout_limiter {
            self.limiter.reset();
        }
        if self.wanted_convolution != self.layout_convolution { self.convolver.reset(); }
        self.layout_limiter = self.wanted_limiter;
        self.layout_convolution = self.wanted_convolution;
        for delay in self.convolution_delay.iter_mut().skip(2) {
            delay.set_delay(if self.layout_convolution { CONVOLUTION_PARTITION } else { 0 });
        }
        self.latency_total = (if self.layout_limiter { self.limiter.latency_samples } else { 0 })
            + if self.layout_convolution { CONVOLUTION_PARTITION } else { 0 };
        for d in self.raw_delay.iter_mut() {
            d.set_delay(self.latency_total);
        }
        if let Some(s) = sink {
            s.latency(self.latency_total);
        } else {
            self.latency_changed = true;
        }
    }

    // ---- render --------------------------------------------------------------

    pub fn render(&mut self, out_l: &mut [f32], out_r: &mut [f32], sink: &mut dyn Sink) {
        let frames = out_l.len().min(out_r.len());
        self.render_with(frames, sink, |i, l, r| {
            out_l[i] = l as f32;
            out_r[i] = r as f32;
        });
    }

    pub fn render_f64(&mut self, out_l: &mut [f64], out_r: &mut [f64], sink: &mut dyn Sink) {
        let frames = out_l.len().min(out_r.len());
        self.render_with(frames, sink, |i, l, r| {
            out_l[i] = l;
            out_r[i] = r;
        });
    }

    /// Render discrete interleaved channel buffers without folding surround channels into L/R.
    pub fn render_f64_channels(&mut self, out: &mut [Vec<f64>], sink: &mut dyn Sink) {
        if out.len() < 2 || out.len() > ENGINE_CHANNELS { return; }
        let frames = out.iter().map(Vec::len).min().unwrap_or(0);
        self.render_with_channels(frames, sink, |i, frame| {
            for (ch, buffer) in out.iter_mut().enumerate() { buffer[i] = frame[ch]; }
        });
    }

    fn render_with(&mut self, frames: usize, sink: &mut dyn Sink, mut write: impl FnMut(usize, f64, f64)) {
        self.render_with_channels(frames, sink, |i, frame| write(i, frame[0], frame[1]));
    }

    fn render_with_channels(&mut self, frames: usize, sink: &mut dyn Sink, mut write: impl FnMut(usize, [f64; ENGINE_CHANNELS])) {
        if self.latency_changed {
            self.latency_changed = false;
            sink.latency(self.latency_total);
        }
        if self.mono.len() < frames {
            // Hosts render in fixed blocks; this only triggers if a host asks for a bigger block than 16384.
            self.mono.resize(frames, 0.0);
        }
        // Streaming tracks grow while they play: pick up newly decoded frames once per block.
        if !self.src_complete {
            if let Some(t) = self.source.as_deref() {
                self.src_complete = t.is_complete(); // read before len(): complete => len is final
                self.length = t.len();
            }
        }
        if let Some(o) = self.fade_source.as_deref() {
            self.fade_length = o.len();
        }
        let mut src = self.source.clone();
        let (mut peak_l, mut peak_r, mut sq_l, mut sq_r, mut abs_l, mut abs_r) =
            (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
        let mut frame = [0.0f64; ENGINE_CHANNELS];
        let mut outgoing_frame = [0.0f64; ENGINE_CHANNELS];
        let (mut exact_frames, mut processed_frames) = (0u32, 0u32);

        for i in 0..frames {
            frame.fill(0.0);
            outgoing_frame.fill(0.0);
            // --- source with declick ramp
            let (mut l, mut r) = (0.0f64, 0.0f64);
            let (mut outgoing_l, mut outgoing_r) = (0.0, 0.0);
            let mut track_crossfade = false;
            let mut pending_swap_gains: Option<(f64, f64)> = None;
            let mut read = false;
            let mut declick_full = false;
            if self.playing {
                if self.declick < self.declick_target {
                    self.declick += 1;
                } else if self.declick > self.declick_target {
                    self.declick -= 1;
                }
                let g = self.declick as f64 / self.declick_samples as f64;
                declick_full = g == 1.0;
                if self.pos < self.length {
                    if let Some(t) = src.as_deref() {
                        read = true;
                        l = t.sample(0, self.pos) * g;
                        r = t.sample(1, self.pos) * g;
                        for ch in 2..ENGINE_CHANNELS {
                            if ch < t.channel_count() { frame[ch] = t.sample(ch, self.pos) * g; }
                        }
                    }
                    self.pos += 1;
                }
                // Past the decoded frames of a streaming track: hold position (silence) until they arrive.
                if self.fade_samples > 0 {
                    track_crossfade = true;
                    // Equal-power track crossfade; the outgoing track keeps its own normalize gain.
                    let t = (self.fade_index as f64 + 0.5) / self.fade_samples as f64;
                    let g_in = (t * std::f64::consts::FRAC_PI_2).sin();
                    l *= g_in;
                    r *= g_in;
                    for ch in 2..ENGINE_CHANNELS { frame[ch] *= g_in; }
                    if self.fade_pos < self.fade_length {
                        if let Some(o) = self.fade_source.as_deref() {
                            let g_out = (t * std::f64::consts::FRAC_PI_2).cos() * g;
                            outgoing_l = o.sample(0, self.fade_pos) * g_out;
                            outgoing_r = o.sample(1, self.fade_pos) * g_out;
                            for ch in 2..ENGINE_CHANNELS {
                                if ch < o.channel_count() { outgoing_frame[ch] = o.sample(ch, self.fade_pos) * g_out; }
                            }
                        }
                        self.fade_pos += 1;
                    }
                    self.fade_index += 1;
                    if self.fade_index >= self.fade_samples {
                        self.end_crossfade();
                    }
                }
                let pending_none = matches!(self.pending, Pending::None);
                if self.declick == 0 && self.declick_target == 0 {
                    self.apply_pending(sink);
                    // A deferred load may have swapped the buffers mid-block.
                    src = self.source.clone();
                } else if self.loop_on
                    && pending_none
                    && self.pos + self.declick_samples >= self.loop_b
                {
                    self.pending = Pending::Jump(self.loop_a);
                    self.declick_target = 0;
                } else if !self.loop_on
                    && pending_none
                    && self.src_complete
                    && self.queued.is_none()
                    && self.pos + self.declick_samples >= self.length
                {
                    // Fade the final few ms instead of stepping from the last sample to 0.
                    self.pending = Pending::End;
                    self.declick_target = 0;
                } else if self.pos >= self.length && self.src_complete && !self.loop_on && pending_none {
                    if let Some(next) = self.queued.take() {
                        pending_swap_gains = self.queued_gains.take();
                        self.length = next.len();
                        self.src_complete = next.is_complete();
                        if let Some(old) = self.source.replace(next) {
                            self.retire(old);
                        }
                        self.pos = 0;
                        src = self.source.clone();
                        sink.gapless_advanced();
                    } else {
                        self.playing = false;
                        self.declick = 0;
                        self.declick_target = 0;
                        sink.ended();
                    }
                }
            }

            // --- master volume (one-pole smoothing)
            self.volume += (self.volume_target - self.volume) * self.volume_coef;
            if self.volume_target == 0.0 && self.volume < 1e-9 {
                self.volume = 0.0;
            }
            // The smoothing approaches its target asymptotically: land on it exactly, so 0 dB is
            // a gain of exactly 1 again after any volume move.
            if (self.volume_target - self.volume).abs() < 1e-9 {
                self.volume = self.volume_target;
            }
            l *= self.volume;
            r *= self.volume;
            for ch in 2..ENGINE_CHANNELS { frame[ch] *= self.volume; }

            // --- raw path (latency-compensated; optional level-match gain)
            self.raw_gain += (self.raw_gain_target - self.raw_gain) * self.volume_coef;
            if (self.raw_gain_target - self.raw_gain).abs() < 1e-9 {
                self.raw_gain = self.raw_gain_target;
            }
            let mut raw_l = l * self.raw_gain;
            let mut raw_r = r * self.raw_gain;
            let overlap = track_crossfade;
            if overlap {
                let scale = self.volume * self.fade_raw_gain;
                raw_l += outgoing_l * scale;
                raw_r += outgoing_r * scale;
            }
            let raw_l = self.raw_delay[0].tick(raw_l);
            let raw_r = self.raw_delay[1].tick(raw_r);
            let mut raw_frame = [0.0f64; ENGINE_CHANNELS];
            raw_frame[0] = raw_l;
            raw_frame[1] = raw_r;
            for ch in 2..ENGINE_CHANNELS {
                raw_frame[ch] = self.raw_delay[ch].tick(frame[ch] * self.raw_gain + outgoing_frame[ch] * self.volume * self.fade_raw_gain);
            }

            // --- processed path: tone -> EQ -> normalize gain -> true-peak limiter
            self.gain += (self.gain_target - self.gain) * self.volume_coef;
            if (self.gain_target - self.gain).abs() < 1e-9 {
                self.gain = self.gain_target;
            }
            frame[0] = l;
            frame[1] = r;
            if overlap {
                let scale = self.volume * self.fade_gain / self.gain.max(1e-6);
                frame[0] += outgoing_l * scale;
                frame[1] += outgoing_r * scale;
                for ch in 2..ENGINE_CHANNELS { frame[ch] += outgoing_frame[ch] * scale; }
            }
            let mut stereo = [frame[0], frame[1]];
            self.tone.process_frame(&mut stereo);
            frame[0] = stereo[0];
            frame[1] = stereo[1];
            if !self.eq.is_bypassed() {
                self.eq.process_frame(&mut frame);
            }
            if !self.crossfeed.is_bypassed() {
                let mut stereo = [frame[0], frame[1]];
                self.crossfeed.process_frame(&mut stereo);
                frame[0] = stereo[0];
                frame[1] = stereo[1];
            }
            if self.layout_convolution {
                let (l, r) = self.convolver.process(frame[0], frame[1]);
                frame[0] = l; frame[1] = r;
                for ch in 2..ENGINE_CHANNELS { frame[ch] = self.convolution_delay[ch].tick(frame[ch]); }
            }
            if self.gain != 1.0 {
                for channel in &mut frame { *channel *= self.gain; }
            }
            if self.layout_limiter {
                self.limiter.process_frame(&mut frame);
            }
            if let Some((gain_db, raw_gain_db)) = pending_swap_gains {
                self.set_gain_db(gain_db);
                self.set_raw_gain_db(raw_gain_db);
                self.gain = self.gain_target;
                self.raw_gain = self.raw_gain_target;
            }

            // --- A/B crossfade (settled: pass that path through exactly)
            if self.mix < self.mix_target {
                self.mix = (self.mix + self.mix_step).min(self.mix_target);
            } else if self.mix > self.mix_target {
                self.mix = (self.mix - self.mix_step).max(self.mix_target);
            }
            let m = self.mix;
            let mut y_l = if m == 1.0 {
                frame[0]
            } else if m == 0.0 {
                raw_l
            } else {
                raw_l + (frame[0] - raw_l) * m
            };
            let mut y_r = if m == 1.0 {
                frame[1]
            } else if m == 0.0 {
                raw_r
            } else {
                raw_r + (frame[1] - raw_r) * m
            };
            for ch in 2..ENGINE_CHANNELS {
                frame[ch] = if m == 1.0 { frame[ch] } else if m == 0.0 { raw_frame[ch] } else { raw_frame[ch] + (frame[ch] - raw_frame[ch]) * m };
            }

            // --- layout-change dip (limiter switched in/out)
            if self.xf_dir != 0 {
                let g = if self.xf_pos <= 0 {
                    0.0
                } else {
                    self.xf_pos as f64 / self.xf_len as f64
                };
                y_l *= g;
                y_r *= g;
                for ch in 2..ENGINE_CHANNELS { frame[ch] *= g; }
                if self.xf_dir < 0 {
                    self.xf_pos -= 1;
                    if self.xf_pos <= 0 {
                        self.apply_layout(Some(&mut *sink));
                        self.xf_dir = 1;
                        // silent until the re-sized delays refill, then fade in
                        self.xf_pos = -(self.latency_total as i64);
                    }
                } else {
                    self.xf_pos += 1;
                    if self.xf_pos >= self.xf_len {
                        self.xf_dir = 0;
                        if self.wanted_limiter != self.layout_limiter || self.wanted_convolution != self.layout_convolution {
                            self.xf_dir = -1;
                            self.xf_pos = self.xf_len;
                        }
                    }
                }
            }

            // --- bit-exactness accounting: did this frame leave exactly as it was read?
            if read {
                let path_exact = if m == 1.0 {
                    self.tone.is_flat()
                        && self.eq.is_bypassed()
                        && self.crossfeed.is_bypassed()
                        && !self.layout_convolution
                        && self.gain == 1.0
                        && (!self.layout_limiter || self.limiter.is_unity())
                } else if m == 0.0 {
                    self.raw_gain == 1.0
                } else {
                    false
                };
                if path_exact && declick_full && !track_crossfade && self.volume == 1.0 && self.xf_dir == 0 {
                    exact_frames += 1;
                } else {
                    processed_frames += 1;
                }
            }

            frame[0] = y_l;
            frame[1] = y_r;
            write(i, frame);

            // --- metering in full 64-bit precision
            let (a_l, a_r) = (y_l.abs(), y_r.abs());
            peak_l = peak_l.max(a_l);
            peak_r = peak_r.max(a_r);
            sq_l += y_l * y_l;
            sq_r += y_r * y_r;
            abs_l += a_l;
            abs_r += a_r;
            self.mono[i] = 0.5 * (y_l + y_r);
        }

        let n = frames.max(1) as f64;
        self.meter_frame = [
            peak_l as f32,
            peak_r as f32,
            (sq_l / n) as f32,
            (sq_r / n) as f32,
            (abs_l / n) as f32,
            (abs_r / n) as f32,
            if self.layout_limiter {
                self.limiter.read_gain_reduction() as f32
            } else {
                1.0
            },
            frames as f32,
        ];
        sink.meter(&self.meter_frame);
        sink.fidelity(exact_frames, processed_frames);
        if self.visuals_active {
            if let Some(a) = self.analyzer.as_mut() {
                let mono = &self.mono[..frames];
                a.push_f64(mono, &mut |col| sink.spectrum(col));
            }
        }
        sink.transport(self.pos, self.playing);
    }

    fn apply_pending(&mut self, sink: &mut dyn Sink) {
        match std::mem::replace(&mut self.pending, Pending::None) {
            Pending::Pause => self.playing = false,
            Pending::Jump(to) => {
                self.convolver.reset();
                self.end_crossfade(); // a seek lands in the new track only
                self.pos = to;
                self.declick_target = self.declick_samples;
            }
            Pending::End => {
                self.playing = false;
                self.pos = self.length;
                sink.ended();
            }
            Pending::Load {
                track,
                resume,
                start,
            } => {
                self.convolver.reset();
                self.swap_source(track);
                self.pos = start.min(self.extent());
                if resume && self.length > 0 {
                    self.playing = true;
                    self.declick_target = self.declick_samples;
                }
            }
            Pending::None => self.playing = false,
        }
    }
}
