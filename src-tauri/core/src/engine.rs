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

use std::sync::Arc;

use crate::crossfeed::{Crossfeed, CrossfeedLevel};
use crate::delay::DelayLine;
use crate::eq::{EqSettings, ParametricEq};
use crate::limiter::{LimiterOptions, TruePeakLimiter};
use crate::spectrum::SpectrumAnalyzer;
use crate::tone::{ToneControl, ToneSettings, TONE_FLAT};
use crate::units::db_to_gain;

/// Meter frame written once per render call, same layout as the web engine:
/// [peakL, peakR, meanSqL, meanSqR, absMeanL, absMeanR, limiterGain, frames].
pub const METER_STRIDE: usize = 8;

/// Decoded PCM in 64-bit float, one Vec per channel (mono is played on both sides).
pub struct Track {
    pub channels: Vec<Vec<f64>>,
    pub sample_rate: u32,
}

impl Track {
    pub fn from_f32(channels: Vec<Vec<f32>>, sample_rate: u32) -> Self {
        Self {
            channels: channels
                .into_iter()
                .map(|ch| ch.into_iter().map(f64::from).collect())
                .collect(),
            sample_rate,
        }
    }

    pub fn len(&self) -> usize {
        self.channels.first().map_or(0, |c| c.len())
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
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
    gain: f64,
    gain_target: f64,
    raw_gain: f64,
    raw_gain_target: f64,
    limiter: TruePeakLimiter,
    raw_delay: [DelayLine; 2],
    analyzer: Option<SpectrumAnalyzer>,
    hop_fraction: f64,
    meter_frame: [f32; METER_STRIDE],
    mono: Vec<f64>,
    latency_total: usize,
    layout_limiter: bool,
    wanted_limiter: bool,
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
            channels: 2,
            ceiling_dbtp: cfg.ceiling_dbtp,
            lookahead_ms: cfg.lookahead_ms,
            release_ms: cfg.release_ms,
            oversample: cfg.oversample,
        });
        let max_delay = limiter.latency_samples;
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
            gain: 1.0,
            gain_target: 1.0,
            raw_gain: 1.0,
            raw_gain_target: 1.0,
            limiter,
            raw_delay: [
                DelayLine::new(latency_total, max_delay),
                DelayLine::new(latency_total, max_delay),
            ],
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
        self.clear_queued();
        self.end_crossfade();
        self.length = track.len();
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
        if self.pos >= self.length {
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
        if let Pending::Load { start, .. } = &mut self.pending {
            *start = sample;
            return;
        }
        let to = sample.min(self.length);
        if self.playing && self.declick > 0 {
            self.pending = Pending::Jump(to);
            self.declick_target = 0;
        } else {
            self.pos = to;
        }
    }

    pub fn set_loop(&mut self, a: usize, b: usize, enabled: bool) {
        self.loop_a = a.min(b).min(self.length);
        self.loop_b = a.max(b).min(self.length);
        self.loop_on =
            enabled && self.loop_b.saturating_sub(self.loop_a) > self.declick_samples * 4;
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
        self.layout_limiter = self.wanted_limiter;
        self.latency_total = if self.layout_limiter {
            self.limiter.latency_samples
        } else {
            0
        };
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

    fn render_with(&mut self, frames: usize, sink: &mut dyn Sink, mut write: impl FnMut(usize, f64, f64)) {
        if self.latency_changed {
            self.latency_changed = false;
            sink.latency(self.latency_total);
        }
        if self.mono.len() < frames {
            // Hosts render in fixed blocks; this only triggers if a host asks for a bigger block than 16384.
            self.mono.resize(frames, 0.0);
        }
        let mut src = self.source.clone();
        let (mut peak_l, mut peak_r, mut sq_l, mut sq_r, mut abs_l, mut abs_r) =
            (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
        let mut frame = [0.0f64; 2];

        for i in 0..frames {
            // --- source with declick ramp
            let (mut l, mut r) = (0.0f64, 0.0f64);
            let (mut outgoing_l, mut outgoing_r) = (0.0, 0.0);
            let mut pending_swap_gains: Option<(f64, f64)> = None;
            if self.playing {
                if self.declick < self.declick_target {
                    self.declick += 1;
                } else if self.declick > self.declick_target {
                    self.declick -= 1;
                }
                let g = self.declick as f64 / self.declick_samples as f64;
                if self.pos < self.length {
                    if let Some(t) = src.as_deref() {
                        let c0 = &t.channels[0];
                        let c1 = t.channels.get(1).unwrap_or(c0);
                        l = c0[self.pos] * g;
                        r = c1[self.pos] * g;
                    }
                    self.pos += 1;
                }
                if self.fade_samples > 0 {
                    // Equal-power track crossfade; the outgoing track keeps its own normalize gain.
                    let t = (self.fade_index as f64 + 0.5) / self.fade_samples as f64;
                    let g_in = (t * std::f64::consts::FRAC_PI_2).sin();
                    l *= g_in;
                    r *= g_in;
                    if self.fade_pos < self.fade_length {
                        if let Some(o) = self.fade_source.as_deref() {
                            let o0 = &o.channels[0];
                            let o1 = o.channels.get(1).unwrap_or(o0);
                            let g_out = (t * std::f64::consts::FRAC_PI_2).cos() * g;
                            outgoing_l = o0[self.fade_pos] * g_out;
                            outgoing_r = o1[self.fade_pos] * g_out;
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
                    && self.queued.is_none()
                    && self.pos + self.declick_samples >= self.length
                {
                    // Fade the final few ms instead of stepping from the last sample to 0.
                    self.pending = Pending::End;
                    self.declick_target = 0;
                } else if self.pos >= self.length && !self.loop_on && pending_none {
                    if let Some(next) = self.queued.take() {
                        pending_swap_gains = self.queued_gains.take();
                        self.length = next.len();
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
            l *= self.volume;
            r *= self.volume;

            // --- raw path (latency-compensated; optional level-match gain)
            self.raw_gain += (self.raw_gain_target - self.raw_gain) * self.volume_coef;
            if (self.raw_gain_target - self.raw_gain).abs() < 1e-9 {
                self.raw_gain = self.raw_gain_target;
            }
            let mut raw_l = l * self.raw_gain;
            let mut raw_r = r * self.raw_gain;
            let overlap = outgoing_l != 0.0 || outgoing_r != 0.0;
            if overlap {
                let scale = self.volume * self.fade_raw_gain;
                raw_l += outgoing_l * scale;
                raw_r += outgoing_r * scale;
            }
            let raw_l = self.raw_delay[0].tick(raw_l);
            let raw_r = self.raw_delay[1].tick(raw_r);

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
            }
            self.tone.process_frame(&mut frame);
            if !self.eq.is_bypassed() {
                self.eq.process_frame(&mut frame);
            }
            if !self.crossfeed.is_bypassed() {
                self.crossfeed.process_frame(&mut frame);
            }
            if self.gain != 1.0 {
                frame[0] *= self.gain;
                frame[1] *= self.gain;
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

            // --- layout-change dip (limiter switched in/out)
            if self.xf_dir != 0 {
                let g = if self.xf_pos <= 0 {
                    0.0
                } else {
                    self.xf_pos as f64 / self.xf_len as f64
                };
                y_l *= g;
                y_r *= g;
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
                        if self.wanted_limiter != self.layout_limiter {
                            self.xf_dir = -1;
                            self.xf_pos = self.xf_len;
                        }
                    }
                }
            }

            write(i, y_l, y_r);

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
                self.swap_source(track);
                self.pos = start.min(self.length);
                if resume && self.length > 0 {
                    self.playing = true;
                    self.declick_target = self.declick_samples;
                }
            }
            Pending::None => self.playing = false,
        }
    }
}
