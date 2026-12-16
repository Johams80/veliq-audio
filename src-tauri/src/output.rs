//! Native output: one control thread owns the cpal stream (streams are not
//! Send on every platform), and the stream's real-time callback owns the engine.
//!
//! - The device runs at the track's own sample rate whenever it can (the
//!   nominal rate is switched); otherwise the track is converted once,
//!   offline, with a band-limited resampler, and that is reported.
//! - Exclusive mode (macOS hog mode) keeps every other app off the device.
//! - The callback runs on the OS's real-time audio thread, which the system
//!   does not throttle when VELIQ is in the background.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::time::Instant;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use veliq_core::crossfeed::CrossfeedLevel;
use veliq_core::dither::Dither;
use veliq_core::convolution::PreparedImpulse;
use veliq_core::eq::{BandKind, EqBand, EqSettings};
use veliq_core::output_analysis::OutputAnalysisTap;
use veliq_core::resample::resample_f64;
use veliq_core::tone::ToneSettings;
use veliq_core::units::gain_to_db;
use veliq_core::{AbMode, Engine, EngineConfig, Track};

use crate::platform::{self, DeviceInfo};
use crate::telemetry::{CallbackSink, SharedTelemetry};

/// Commands from the UI (JSON over IPC).
#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EngineCmd {
    Play,
    Pause,
    ClearNext { generation: u64, through_track_id: u64 },
    QueuedGain {
        track_id: u64,
        gain_db: f64,
        raw_gain_db: f64,
    },
    Seek {
        sample: usize,
    },
    Loop {
        a: usize,
        b: usize,
        enabled: bool,
    },
    Ab {
        mode: String,
    },
    Tone {
        bass_db: f64,
        treble_db: f64,
        balance: f64,
    },
    Gain {
        db: f64,
    },
    RawGain {
        db: f64,
    },
    Limiter {
        enabled: bool,
        ceiling_dbtp: f64,
    },
    Visible {
        visible: bool,
    },
    OutputAnalysis {
        enabled: bool,
    },
    FftSize {
        size: usize,
    },
    Eq {
        bands: Vec<EqBandDto>,
        preamp_db: f64,
    },
    Crossfeed {
        level: u8,
    },
    Convolution {
        left: Option<Vec<f32>>,
        right: Option<Vec<f32>>,
        sample_rate: u32,
        wet: f64,
        enabled: bool,
    },
    ConvolutionWet { wet: f64, enabled: bool },
}

/// One parametric EQ band as the UI sends it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqBandDto {
    pub kind: String,
    pub freq: f64,
    pub gain_db: f64,
    pub q: f64,
    pub enabled: bool,
}

fn eq_settings(bands: &[EqBandDto], preamp_db: f64) -> EqSettings {
    let conv: Vec<EqBand> = bands
        .iter()
        .take(veliq_core::eq::MAX_BANDS)
        .map(|b| EqBand {
            kind: match b.kind.as_str() {
                "lowShelf" => BandKind::LowShelf,
                "highShelf" => BandKind::HighShelf,
                "lowCut" => BandKind::LowCut,
                "highCut" => BandKind::HighCut,
                _ => BandKind::Bell,
            },
            freq: if b.freq.is_finite() { b.freq } else { 1000.0 },
            gain_db: if b.gain_db.is_finite() {
                b.gain_db
            } else {
                0.0
            },
            q: if b.q.is_finite() { b.q } else { 1.0 },
            enabled: b.enabled,
        })
        .collect();
    EqSettings::from_slice(
        &conv,
        if preamp_db.is_finite() {
            preamp_db
        } else {
            0.0
        },
    )
}

/// Commands to the audio thread (never allocate on the receiving side).
enum Cmd {
    Load(Arc<Track>),
    /// Pre-queue the next track for sample-exact gapless transition at track end.
    QueueNext(u64, Arc<Track>, (f64, f64)),
    ClearNext,
    /// Start a track now, crossfading out of the playing one over this many samples.
    Crossfade(Arc<Track>, usize),
    Engine(EngineCmd),
    Volume(f64),
    Analyzer(Option<veliq_core::spectrum::SpectrumAnalyzer>),
    /// Parametric EQ, converted on the control thread (plain data: no allocation on the audio thread).
    Eq(EqSettings),
    /// Prepared partitions are built on the control thread, then moved onto the audio thread.
    Convolution(Option<PreparedImpulse>, f64, bool),
}

enum Garbage {
    Track(Arc<Track>),
    Analyzer(veliq_core::spectrum::SpectrumAnalyzer),
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputInfo {
    pub track_id: u64,
    pub platform: &'static str,
    pub device_name: String,
    pub follow_default: bool,
    pub exclusive_supported: bool,
    pub exclusive_requested: bool,
    pub exclusive_held: bool,
    /// Rate the stream (and engine) runs at.
    pub stream_rate: u32,
    /// Discrete output channels configured for this stream.
    pub stream_channels: usize,
    /// Bit depth and float/int representation of the HAL stream fed to CoreAudio/cpal.
    pub stream_bits: u32,
    pub stream_float: bool,
    /// Rate the hardware reports after we asked for `stream_rate` (macOS); 0 if unknown.
    pub device_rate: f64,
    pub buffer_frames: u32,
    /// Whether the requested fixed buffer was accepted (else the device default is used).
    pub buffer_fixed: bool,
    pub source_rate: u32,
    /// The device could not run at the file's rate, so the track was converted.
    pub converted: bool,
    /// Measured peak after app-side rate conversion, when it occurs.
    pub playback_peak_dbtp: Option<f64>,
    /// Upsampling to the highest rate the device supports is on.
    pub upsample: bool,
    /// This track plays upsampled (an integer multiple of its own rate).
    pub upsampled: bool,
    /// Rate the engine (tone, normalize, limiter, meters, positions) runs at.
    pub engine_rate: u32,
    /// Stream rate ÷ the selected base rate (1 = no optional upsampling).
    pub upsample_factor: u32,
    /// Bits per sample the hardware runs at (0 = not reported) and whether it is float.
    pub device_bits: u32,
    pub device_float: bool,
    pub error: Option<String>,
    pub devices: Vec<DeviceInfo>,
    /// The output device's own volume control, when it has one: VELIQ's knob drives it.
    pub hw_volume: Option<platform::HwVolume>,
}

pub struct LoadInfo {
    pub output: OutputInfo,
}

pub enum Ctl {
    Load {
        generation: u64,
        track_id: u64,
        track: Arc<Track>,
        /// > 0: overlap with the playing track for this long (only without a stream rebuild).
        crossfade_ms: u32,
        /// Measure the playback peak before replying (normalize needs it before the first sample).
        /// Otherwise it is measured in the background and reported with the next route event.
        peak_now: bool,
        reply: Sender<Result<LoadInfo, String>>,
    },
    /// A background measurement of the playing (upsampled) track's true peak finished.
    PlaybackPeak {
        track: std::sync::Weak<Track>,
        dbtp: Option<f64>,
    },
    PrepareNext {
        generation: u64,
        track_id: u64,
        from_track_id: u64,
        track: Arc<Track>,
        reply: Sender<Result<Option<OutputInfo>, String>>,
    },
    GaplessAdvanced(u64),
    Engine(EngineCmd),
    SetOutput {
        device: Option<String>,
        exclusive: bool,
        /// 0 = chosen automatically for the stream rate.
        buffer_ms: u32,
        upsample: bool,
        reply: Sender<Result<OutputInfo, String>>,
    },
    Info(Sender<OutputInfo>),
    /// Hardware volume in dB; `None` mutes.
    HwVolume(Option<f64>),
    /// The stream with this generation reported an error (device reset, unplugged, hog change).
    StreamError(u64),
    RouteChanged,
    Shutdown(Sender<()>),
}

#[derive(Clone)]
struct Mirror {
    volume_db: f64,
    tone: ToneSettings,
    gain_db: f64,
    raw_gain_db: f64,
    limiter_on: bool,
    ceiling: f64,
    ab: AbMode,
    visible: bool,
    output_analysis: bool,
    fft_size: usize,
    eq: EqSettings,
    crossfeed: u8,
    convolution: Option<ImpulseSource>,
    convolution_wet: f64,
    convolution_enabled: bool,
}

#[derive(Clone)]
struct ImpulseSource { left: Vec<f32>, right: Vec<f32>, sample_rate: u32 }

struct PreparedTrack {
    id: u64,
    generation: u64,
    source: Arc<Track>,
    playing: Arc<Track>,
    peak_dbtp: Option<f64>,
    gains: Option<(f64, f64)>,
}

struct Control {
    latest_load: Arc<AtomicU64>,
    current_track_id: u64,
    cleared_through: (u64, u64),
    requested_volume: Option<Option<f64>>,
    ctl_tx: Sender<Ctl>,
    telemetry: SharedTelemetry,
    on_route: Box<dyn Fn(OutputInfo) + Send>,
    /// The running output: a cpal stream, or on macOS a direct HAL stream (dropping it stops it).
    stream: Option<Box<dyn std::any::Any>>,
    audio_tx: Option<Sender<Cmd>>,
    stream_rate: u32,
    stream_channels: usize,
    stream_bits: u32,
    stream_float: bool,
    device_name: String,
    follow_default: bool,
    /// While VELIQ holds a device exclusively in "System default" mode, macOS moves the
    /// system default to some other device. The held device is pinned here so VELIQ does not
    /// chase that change (which would hand the new default exclusive too, and so on).
    pinned: Option<String>,
    /// The device the stream is on. Kept because cpal stops listing a device while this
    /// process holds it exclusively, so looking it up again by name would fail.
    current_device: Option<cpal::Device>,
    /// Output devices present at the last check, to tell a newly connected device (follow it)
    /// from a default change caused by VELIQ's own exclusive access (ignore it).
    known_devices: Vec<String>,
    /// The system default output before VELIQ took exclusive access (macOS moves the default
    /// away from a held device and never moves it back); restored when VELIQ lets go.
    default_before_hog: Option<String>,
    /// Counters from the direct output callback, traced for a few seconds after each start.
    io_stats: Option<std::sync::Arc<platform::IoStats>>,
    io_last_calls: u64,
    io_traces_left: u32,
    /// CoreAudio ID of the device VELIQ holds exclusively (to release it even once it vanished).
    held_id: Option<u32>,
    /// A device macOS refuses to start (seen after headphones are re-plugged): played around
    /// on another output, and re-tested every couple of seconds.
    unstartable: Option<(String, Instant)>,
    /// When each output was first seen. Taking exclusive access within moments of macOS creating
    /// a device (headphones just plugged in) leaves it unable to start, so a new device plays
    /// shared first and is taken exclusively once it has settled.
    first_seen: std::collections::HashMap<String, Instant>,
    exclusive_due: Option<Instant>,
    /// Last route report sent to the UI, so identical notifications are not repeated.
    last_route: String,
    /// Bumped for every stream opened, so errors from streams already replaced are ignored.
    stream_gen: u64,
    recent_errors: Vec<std::time::Instant>,
    exclusive_requested: bool,
    exclusive_held: bool,
    buffer_frames: u32,
    /// Requested buffer (0 = automatic: about 23 ms at the stream rate).
    buffer_ms: u32,
    upsample: bool,
    /// Base rate and optional integer factor. The engine renders at their product.
    engine_rate: u32,
    factor: u32,
    phys: Option<platform::PhysFormat>,
    buffer_fixed: bool,
    mirror: Mirror,
    /// The original decode and the PCM prepared at the render rate.
    source: Option<Arc<Track>>,
    playing: Option<Arc<Track>>,
    playback_peak_dbtp: Option<f64>,
    queued: Option<PreparedTrack>,
    canceled: Option<PreparedTrack>,
    error: Option<String>,
    garbage_tx: Sender<Garbage>,
}

pub fn spawn(telemetry: SharedTelemetry, latest_load: Arc<AtomicU64>, on_route: Box<dyn Fn(OutputInfo) + Send>) -> Sender<Ctl> {
    let (ctl_tx, ctl_rx) = mpsc::channel::<Ctl>();
    // Tracks and analyzers the engine let go of are freed here, never on the audio thread.
    let (garbage_tx, garbage_rx) = mpsc::channel::<Garbage>();
    std::thread::Builder::new()
        .name("veliq-free".into())
        .spawn(move || {
            for g in garbage_rx {
                drop(g)
            }
        })
        .ok();
    let tx = ctl_tx.clone();
    std::thread::Builder::new()
        .name("veliq-output".into())
        .spawn(move || {
            let mut c = Control {
                latest_load,
                current_track_id: 0,
                cleared_through: (0, 0),
                requested_volume: None,
                ctl_tx: tx,
                telemetry,
                on_route,
                stream: None,
                audio_tx: None,
                stream_rate: 0,
                stream_channels: 2,
                stream_bits: 32,
                stream_float: true,
                device_name: String::new(),
                follow_default: true,
                pinned: None,
                current_device: None,
                known_devices: Vec::new(),
                default_before_hog: None,
                io_stats: None,
                io_last_calls: 0,
                io_traces_left: 0,
                held_id: None,
                unstartable: None,
                first_seen: std::collections::HashMap::new(),
                exclusive_due: None,
                last_route: String::new(),
                stream_gen: 0,
                recent_errors: Vec::new(),
                exclusive_requested: false,
                exclusive_held: false,
                buffer_frames: 1024,
                buffer_ms: 0,
                upsample: false,
                engine_rate: 0,
                factor: 1,
                phys: None,
                buffer_fixed: false,
                mirror: Mirror {
                    volume_db: 0.0,
                    tone: veliq_core::tone::TONE_FLAT,
                    gain_db: 0.0,
                    raw_gain_db: 0.0,
                    limiter_on: true,
                    ceiling: -1.0,
                    ab: AbMode::Processed,
                    visible: true,
                    output_analysis: false,
                    fft_size: 4096,
                    eq: veliq_core::eq::EQ_FLAT,
                    crossfeed: 0,
                    convolution: None,
                    convolution_wet: 1.0,
                    convolution_enabled: false,
                },
                source: None,
                playing: None,
                playback_peak_dbtp: None,
                queued: None,
                canceled: None,
                error: None,
                garbage_tx,
            };
            c.run(ctl_rx);
        })
        .expect("spawn output thread");
    ctl_tx
}

impl Control {
    fn clear_queued_state(&mut self) {
        self.queued = None;
    }

    fn run(&mut self, rx: Receiver<Ctl>) {
        loop {
            // Also look at the device list once a second: CoreAudio does not always notify while
            // this process holds a device exclusively (e.g. headphones plugged in meanwhile).
            let msg = match rx.recv_timeout(std::time::Duration::from_secs(1)) {
                Ok(m) => m,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.trace_io();
                    self.retest_unstartable();
                    if self.exclusive_due.is_some_and(|t| Instant::now() >= t)
                        && self.stream.is_some()
                    {
                        self.exclusive_due = None;
                        if self.exclusive_requested && !self.exclusive_held {
                            platform::trace(format!(
                                "“{}” has settled; taking exclusive access now",
                                self.device_name
                            ));
                            self.route_changed(true);
                        }
                    }
                    if self.stream.is_some() && Self::device_names() != self.known_devices {
                        platform::trace("device list changed without a notification");
                        self.route_changed(false);
                    }
                    continue;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            };
            match msg {
                Ctl::Load { generation, track_id, track, crossfade_ms, peak_now, reply } => {
                    let result = if generation == self.latest_load.load(Ordering::Acquire) {
                        self.load(track, crossfade_ms, generation, track_id, peak_now)
                    } else {
                        Err("load superseded".into())
                    };
                    let _ = reply.send(result);
                }
                Ctl::PrepareNext { generation, track_id, from_track_id, track, reply } => {
                    let current = generation == self.latest_load.load(Ordering::Acquire)
                        && from_track_id == self.current_track_id
                        && (generation != self.cleared_through.0 || track_id > self.cleared_through.1)
                        && self.queued.as_ref().is_none_or(|queued| queued.id < track_id && queued.gains.is_none());
                    let prepared = current && self.prepare_next(track_id, generation, track);
                    let _ = reply.send(Ok(prepared.then(|| {
                        let mut info = self.info();
                        info.playback_peak_dbtp = self.queued.as_ref().and_then(|queued| queued.peak_dbtp);
                        info
                    })));
                }
                Ctl::GaplessAdvanced(track_id) => self.promote_queued(track_id),
                Ctl::PlaybackPeak { track, dbtp } => {
                    let current = track
                        .upgrade()
                        .is_some_and(|t| self.playing.as_ref().is_some_and(|p| Arc::ptr_eq(p, &t)));
                    if current {
                        self.playback_peak_dbtp = dbtp;
                        self.emit_route(false);
                    }
                }
                Ctl::Engine(cmd) => self.engine(cmd),
                Ctl::SetOutput {
                    device,
                    exclusive,
                    buffer_ms,
                    upsample,
                    reply,
                } => {
                    self.upsample = upsample;
                    self.follow_default = device.is_none();
                    self.pinned = None;
                    if let Some(d) = device {
                        self.device_name = d;
                    }
                    self.exclusive_requested = exclusive && platform::EXCLUSIVE_SUPPORTED;
                    self.buffer_ms = buffer_ms.min(500);
                    let r = self.rebuild_keep_position().map(|_| self.info());
                    let _ = reply.send(r);
                }
                Ctl::Info(reply) => {
                    let _ = reply.send(self.info());
                }
                Ctl::RouteChanged => self.route_changed(false),
                Ctl::StreamError(gen) => {
                    platform::trace(format!(
                        "stream error (stream #{gen}, current #{})",
                        self.stream_gen
                    ));
                    if gen == self.stream_gen && self.stream.is_some() {
                        let now = std::time::Instant::now();
                        self.recent_errors
                            .retain(|t| now.duration_since(*t).as_secs_f64() < 5.0);
                        self.recent_errors.push(now);
                        if self.recent_errors.len() > 6 {
                            self.error = Some(format!(
                                "“{}” keeps failing; choose another output or reconnect it",
                                self.device_name
                            ));
                            self.emit_route(true);
                        } else {
                            // The stream died (CoreAudio resets a device when exclusive access changes): reopen it.
                            self.route_changed(true);
                        }
                    }
                }
                Ctl::HwVolume(db) => {
                    self.requested_volume = Some(db);
                    self.apply_volume(db);
                }
                Ctl::Shutdown(done) => {
                    self.release();
                    let _ = done.send(());
                    return;
                }
            }
        }
        self.release();
    }

    /// Is the output callback running, and is it writing sound? (Traced after each start, and
    /// whenever the callback stops.)
    fn promote_queued(&mut self, track_id: u64) {
        let next = self.queued.take_if(|queued| queued.id == track_id)
            .or_else(|| self.canceled.take_if(|queued| queued.id == track_id));
        if let Some(queued) = next {
            self.current_track_id = track_id;
            self.source = Some(queued.source);
            self.playing = Some(queued.playing);
            self.playback_peak_dbtp = queued.peak_dbtp;
            if let Some((gain, raw_gain)) = queued.gains {
                self.mirror.gain_db = gain;
                self.mirror.raw_gain_db = raw_gain;
            }
            self.emit_route(false);
        }
    }

    fn apply_volume(&mut self, requested: Option<f64>) {
        let hardware = platform::hw_volume(&self.device_name);
        let digital_db = if let Some(db) = requested {
            if let Some(hardware) = hardware {
                if platform::set_hw_volume(&self.device_name, Some(db)) {
                    // A device can have a finite minimum and leave some attenuation to the engine.
                    (db - hardware.min_db).min(0.0)
                } else {
                    platform::trace(format!("could not set volume on “{}”; applying digital attenuation", self.device_name));
                    let current = platform::hw_volume(&self.device_name).unwrap_or(hardware);
                    (db - current.db).min(0.0)
                }
            } else {
                db
            }
        } else {
            // Software mute guarantees silence with or without a writable CoreAudio mute.
            if hardware.is_some() {
                let _ = platform::set_hw_volume(&self.device_name, None);
            }
            -1000.0
        };
        self.mirror.volume_db = digital_db;
        self.send(Cmd::Volume(digital_db));
    }

    fn trace_io(&mut self) {
        use std::sync::atomic::Ordering::Relaxed;
        let Some(st) = &self.io_stats else { return };
        if self.stream.is_none() {
            return;
        }
        let calls = st.calls.load(Relaxed);
        let peak = f32::from_bits(st.peak.swap(0, Relaxed));
        let layout = st.layout.load(Relaxed);
        let delta = calls - self.io_last_calls;
        self.io_last_calls = calls;
        let playing = self
            .telemetry
            .lock()
            .map(|t| (t.playing, t.position))
            .unwrap_or((false, 0));
        if self.io_traces_left > 0 || delta == 0 {
            if self.io_traces_left > 0 {
                self.io_traces_left -= 1;
            }
            platform::trace(format!(
                "output callback on “{}”: {delta} calls in the last second, peak {:.1} dBFS, {} buffer(s) × {} ch × {} frames · engine playing {} at sample {}",
                self.device_name,
                if peak > 0.0 { 20.0 * peak.log10() } else { -999.0 },
                layout >> 48,
                (layout >> 32) & 0xffff,
                layout & 0xffff_ffff,
                playing.0,
                playing.1
            ));
        }
    }

    fn device_names() -> Vec<String> {
        if cfg!(target_os = "macos") {
            return platform::list_output_devices()
                .into_iter()
                .map(|d| d.name)
                .collect();
        }
        cpal::default_host()
            .output_devices()
            .map(|it| it.filter_map(|d| d.name().ok()).collect())
            .unwrap_or_default()
    }

    fn route_changed(&mut self, force_rebuild: bool) {
        platform::watch_devices();
        let before = self.device_name.clone();
        // A device was just connected (headphones plugged back in, a DAC switched on): in
        // "System default" mode follow macOS to it instead of staying pinned where we were.
        let names = Self::device_names();
        let now_t = Instant::now();
        for n in &names {
            if !self.known_devices.is_empty() && !self.known_devices.contains(n) {
                self.first_seen.insert(n.clone(), now_t);
            }
        }
        self.first_seen.retain(|n, _| names.contains(n));
        if names != self.known_devices {
            let list: Vec<String> = platform::list_output_devices()
                .into_iter()
                .map(|d| {
                    format!(
                        "{} [{}{}{}]",
                        d.name,
                        d.transport,
                        if d.is_default { ", default" } else { "" },
                        if d.hog_pid >= 0 { ", held" } else { "" }
                    )
                })
                .collect();
            platform::trace(format!("outputs now: {}", list.join(" · ")));
        }
        if !self.known_devices.is_empty() {
            let added: Vec<String> = names
                .iter()
                .filter(|n| !self.known_devices.contains(n))
                .cloned()
                .collect();
            if !added.is_empty() {
                // Go straight to the new physical output (macOS's default may briefly point
                // at a virtual device while VELIQ holds the old one).
                let physical = platform::list_output_devices()
                    .into_iter()
                    .find(|d| {
                        added.contains(&d.name)
                            && !matches!(d.transport.as_str(), "virtual" | "aggregate")
                    })
                    .map(|d| d.name);
                platform::trace(format!(
                    "device connected: {added:?}; switching to {physical:?}"
                ));
                // Plugging something in is a choice: play there, and drop any device fixed in Settings.
                // A freshly connected device gets a fresh chance even if its predecessor would not start.
                self.unstartable = None;
                if physical.is_some() {
                    self.follow_default = true;
                    self.pinned = physical;
                }
            }
        }
        self.known_devices = names;
        // A chosen or pinned device that was unplugged: go back to the system default.
        if let Some(want) = self.wanted_name() {
            if !Self::device_exists(&want) {
                self.pinned = None;
                self.follow_default = true;
            }
        }
        let now = self.resolve().map(|t| t.name);
        if self.stream.is_some() && (force_rebuild || now.as_deref() != Some(before.as_str())) {
            platform::trace(format!(
                "rebuild ({}) on “{}”",
                if force_rebuild {
                    "stream error"
                } else {
                    "route change"
                },
                now.as_deref().unwrap_or("none")
            ));
            if let Err(e) = self.rebuild_keep_position() {
                platform::trace(format!("rebuild failed: {e}"));
                self.error = Some(e);
            }
        }
        self.emit_route(false);
    }

    /// Tell the UI about the output, skipping reports identical to the last one.
    fn emit_route(&mut self, always: bool) {
        let info = self.info();
        let key = format!(
            "{}|{}|{}|{}|{}|{}|{:?}|{:?}|{}",
            info.device_name,
            info.exclusive_held,
            info.stream_rate,
            info.stream_bits,
            info.stream_float,
            info.source_rate,
            info.hw_volume.map(|v| ((v.db * 10.0).round(), v.muted)),
            (&info.error, info.playback_peak_dbtp, info.device_rate, info.device_bits),
            info.devices
                .iter()
                .map(|d| d.name.as_str())
                .collect::<Vec<_>>()
                .join(",")
        );
        if always || key != self.last_route {
            self.last_route = key;
            (self.on_route)(info);
        }
    }

    fn engine(&mut self, cmd: EngineCmd) {
        let m = &mut self.mirror;
        match &cmd {
            EngineCmd::Tone {
                bass_db,
                treble_db,
                balance,
            } => {
                m.tone = ToneSettings {
                    bass_db: *bass_db,
                    treble_db: *treble_db,
                    balance: *balance,
                }
            }
            EngineCmd::Gain { db } => m.gain_db = *db,
            EngineCmd::RawGain { db } => m.raw_gain_db = *db,
            EngineCmd::QueuedGain { track_id, gain_db, raw_gain_db } => {
                let gains = (*gain_db, *raw_gain_db);
                let Some(queued) = self.queued.as_mut().filter(|queued| {
                    queued.id == *track_id && queued.generation == self.latest_load.load(Ordering::Acquire)
                }) else {
                    return;
                };
                if queued.gains.replace(gains).is_none() {
                    let track = queued.playing.clone();
                    self.send(Cmd::QueueNext(*track_id, track, gains));
                    return;
                }
            }
            EngineCmd::ClearNext { generation, through_track_id } => {
                if *generation == self.latest_load.load(Ordering::Acquire) {
                    self.cleared_through = self.cleared_through.max((*generation, *through_track_id));
                }
                if self.queued.as_ref().is_some_and(|queued| {
                    queued.generation == *generation && queued.id <= *through_track_id
                }) {
                    if let Some(queued) = self.queued.take().filter(|queued| queued.gains.is_some()) {
                        self.canceled = Some(queued);
                    }
                    self.send(Cmd::ClearNext);
                }
                return;
            }
            EngineCmd::Limiter {
                enabled,
                ceiling_dbtp,
            } => {
                m.limiter_on = *enabled;
                m.ceiling = *ceiling_dbtp;
            }
            EngineCmd::Ab { mode } => {
                m.ab = if mode == "raw" {
                    AbMode::Raw
                } else {
                    AbMode::Processed
                }
            }
            EngineCmd::Visible { visible } => m.visible = *visible,
            EngineCmd::OutputAnalysis { enabled } => m.output_analysis = *enabled,
            EngineCmd::Crossfeed { level } => m.crossfeed = *level,
            EngineCmd::Convolution { left, right, sample_rate, wet, enabled } => {
                let source = match (left, right) {
                    (Some(left), Some(right)) if !left.is_empty() && !right.is_empty() => Some(ImpulseSource { left: left.clone(), right: right.clone(), sample_rate: *sample_rate }),
                    _ => None,
                };
                let prepared = if let Some(ir) = &source {
                    match PreparedImpulse::new(&ir.left, &ir.right, ir.sample_rate, self.stream_rate.max(8_000)) {
                        Ok(p) => Some(p),
                        Err(e) => { platform::trace(format!("convolution rejected: {e}")); return; }
                    }
                } else { None };
                m.convolution = source;
                m.convolution_wet = wet.clamp(0.0, 1.0);
                m.convolution_enabled = *enabled && m.convolution.is_some();
                if let Some(tx) = &self.audio_tx {
                    let _ = tx.send(Cmd::Convolution(prepared, m.convolution_wet, m.convolution_enabled));
                }
                return;
            }
            EngineCmd::ConvolutionWet { wet, enabled } => {
                m.convolution_wet = wet.clamp(0.0, 1.0);
                m.convolution_enabled = *enabled && m.convolution.is_some();
                if let Some(tx) = &self.audio_tx {
                    let _ = tx.send(Cmd::Engine(EngineCmd::ConvolutionWet { wet: m.convolution_wet, enabled: m.convolution_enabled }));
                }
                return;
            }
            EngineCmd::Eq { bands, preamp_db } => {
                let s = eq_settings(bands, *preamp_db);
                m.eq = s;
                self.send(Cmd::Eq(s));
                return;
            }
            EngineCmd::FftSize { size } => {
                if size.is_power_of_two() && (512..=16384).contains(size) {
                    m.fft_size = *size;
                    if self.stream_rate > 0 {
                        // Allocate here, swap on the audio thread.
                        let a = veliq_core::spectrum::SpectrumAnalyzer::new(*size, *size / 4);
                        self.send(Cmd::Analyzer(Some(a)));
                    }
                }
                return;
            }
            _ => {}
        }
        // Seeks arrive in the file's sample frames; convert if the device runs at another rate.
        let cmd = match cmd {
            EngineCmd::Seek { sample } => EngineCmd::Seek {
                sample: self.to_play_rate(sample),
            },
            EngineCmd::Loop { a, b, enabled } => EngineCmd::Loop {
                a: self.to_play_rate(a),
                b: self.to_play_rate(b),
                enabled,
            },
            c => c,
        };
        self.send(Cmd::Engine(cmd));
    }

    fn to_play_rate(&self, sample: usize) -> usize {
        match (&self.source, &self.playing) {
            (Some(s), Some(p)) if s.sample_rate != p.sample_rate => {
                (sample as f64 * p.sample_rate as f64 / s.sample_rate as f64).round() as usize
            }
            _ => sample,
        }
    }

    fn send(&self, cmd: Cmd) {
        if let Some(tx) = &self.audio_tx {
            let _ = tx.send(cmd);
        }
    }

    /// The device VELIQ should be on regardless of the system default, if any.
    fn wanted_name(&self) -> Option<String> {
        if !self.follow_default {
            Some(self.device_name.clone())
        } else {
            self.pinned.clone()
        }
    }

    fn device_exists(name: &str) -> bool {
        if cfg!(target_os = "macos") {
            // Ask CoreAudio: cpal hides devices held exclusively.
            return platform::device_present(name);
        }
        cpal::default_host()
            .output_devices()
            .map(|mut it| it.any(|d| d.name().ok().as_deref() == Some(name)))
            .unwrap_or(false)
    }

    /// The output "System default" mode should use: macOS's default, except that plugged-in
    /// headphones win over the built-in speakers (as macOS itself does when they are plugged in).
    fn preferred_default() -> Option<String> {
        let devs = platform::list_output_devices();
        let physical = |d: &&DeviceInfo| !matches!(d.transport.as_str(), "virtual" | "aggregate");
        let def = devs.iter().find(|d| d.is_default);
        // A physical default other than the built-in speakers (a DAC, HDMI, headphones) wins.
        if let Some(d) = def.filter(physical) {
            if !(d.transport == "builtin" && !d.headphones) {
                return Some(d.name.clone());
            }
        }
        // Plugged-in headphones beat the built-in speakers, as macOS itself does on plug-in.
        if let Some(jack) = devs.iter().find(|d| d.headphones) {
            return Some(jack.name.clone());
        }
        // Never a virtual device (recorders, loopbacks) unless chosen in Settings: macOS can leave
        // the default on one after another app held the real output.
        def.filter(physical)
            .or_else(|| devs.iter().find(physical))
            .or(def)
            .map(|d| d.name.clone())
    }

    /// cpal device lookup (non-macOS): the cached device, else by name, else the default.
    fn target_device(&self) -> Option<cpal::Device> {
        let host = cpal::default_host();
        if let Some(name) = self.wanted_name() {
            if name == self.device_name {
                if let Some(d) = &self.current_device {
                    return Some(d.clone());
                }
            }
            if let Ok(mut it) = host.output_devices() {
                if let Some(d) = it.find(|d| d.name().ok().as_deref() == Some(name.as_str())) {
                    return Some(d);
                }
            }
        }
        host.default_output_device()
    }

    /// The output to play on. On macOS this is resolved by CoreAudio name and opened directly
    /// (cpal misses some devices there and its default-output streams follow the system default).
    fn resolve(&self) -> Option<Target> {
        if cfg!(target_os = "macos") {
            let mut name = self
                .wanted_name()
                .filter(|n| platform::device_present(n))
                .or_else(Self::preferred_default)
                .or_else(platform::default_output_name)?;
            if let Some((bad, _)) = &self.unstartable {
                if &name == bad {
                    // Play on another real output meanwhile (the built-in speakers first).
                    let devs = platform::list_output_devices();
                    let mut alts: Vec<&DeviceInfo> = devs
                        .iter()
                        .filter(|d| {
                            &d.name != bad
                                && !matches!(d.transport.as_str(), "virtual" | "aggregate")
                        })
                        .collect();
                    alts.sort_by_key(|d| d.transport != "builtin");
                    if let Some(d) = alts.first() {
                        name = d.name.clone();
                    }
                }
            }
            return Some(Target { name, cpal: None });
        }
        let d = self.target_device()?;
        Some(Target {
            name: d.name().unwrap_or_else(|_| "Output".into()),
            cpal: Some(d),
        })
    }

    /// Sample-rate ranges the device can run at (CoreAudio on macOS, which also works while the
    /// device is held exclusively; cpal elsewhere).
    fn rate_ranges(t: &Target) -> Vec<(u32, u32)> {
        let mac: Vec<(u32, u32)> = platform::device_rates(&t.name)
            .into_iter()
            .map(|(lo, hi)| (lo.round() as u32, hi.round() as u32))
            .collect();
        if !mac.is_empty() {
            return mac;
        }
        let Some(device) = &t.cpal else {
            return Vec::new();
        };
        device
            .supported_output_configs()
            .map(|it| {
                it.map(|c| (c.min_sample_rate().0, c.max_sample_rate().0))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// (engine rate, upsampling factor) for a track: the engine runs at the track's own rate when
    /// the device supports it, and the output is upsampled by the largest integer factor whose
    /// rate the device runs (up to 384 kHz). A rate the device cannot run is converted once.
    fn plan(&self, t: &Target, rate: u32) -> (u32, u32) {
        let ranges = Self::rate_ranges(t);
        let supports = |r: u32| ranges.iter().any(|&(lo, hi)| r >= lo && r <= hi);
        let engine = if ranges.is_empty() || supports(rate) {
            rate
        } else if let Some(r) = [2, 4].iter().map(|m| rate * m).find(|&r| supports(r)) {
            r
        } else if let Some(r) = [2, 4]
            .iter()
            .filter(|&&d| rate % d == 0)
            .map(|d| rate / d)
            .find(|&r| supports(r))
        {
            r
        } else {
            ranges
                .iter()
                .map(|&(_, hi)| hi.min(192_000))
                .max()
                .unwrap_or(rate)
        };
        let factor = if self.upsample {
            [8u32, 4, 2]
                .into_iter()
                .find(|&l| engine * l <= 384_000 && supports(engine * l))
                .unwrap_or(1)
        } else {
            1
        };
        (engine, factor)
    }

    fn load(&mut self, track: Arc<Track>, crossfade_ms: u32, generation: u64, track_id: u64, peak_now: bool) -> Result<LoadInfo, String> {
        self.clear_queued_state();
        let channels = track.channel_count();
        if !(1..=veliq_core::engine::ENGINE_CHANNELS).contains(&channels) {
            return Err(format!("This file has {channels} channels. VELIQ supports up to 8 channels (7.1)."));
        }
        let target = self.resolve().ok_or("no audio output device")?;
        let (rate, factor) = self.plan(&target, track.sample_rate);
        let output_channels = stream_channels(&target, channels)?;
        let rebuild = self.stream.is_none() || self.engine_rate != rate || self.factor != factor || self.stream_channels != output_channels;
        if rebuild {
            // A new stream rate (bit-perfect switching) can't overlap two tracks: plain transition.
            self.engine_rate = rate;
            self.factor = factor;
            self.stream_channels = output_channels;
            self.build_with_fallback(rate, factor, output_channels)?;
        }
        let crossfade_ms = if rebuild { 0 } else { crossfade_ms };
        self.set_playing_track(track, crossfade_ms, Some(generation), peak_now)?;
        self.current_track_id = track_id;
        self.canceled = None;
        Ok(LoadInfo {
            output: self.info(),
        })
    }

    /// Prepare PCM at the running stream rate. Arming waits for the UI's track-specific gain.
    fn prepare_next(&mut self, id: u64, generation: u64, source: Arc<Track>) -> bool {
        if self.stream.is_none() || self.audio_tx.is_none() || self.stream_rate == 0 {
            return false;
        }
        let Some(target) = self.resolve() else {
            return false;
        };
        let Ok(channels) = stream_channels(&target, source.channel_count()) else { return false; };
        let (rate, factor) = self.plan(&target, source.sample_rate);
        if rate != self.engine_rate || factor != self.factor || channels != self.stream_channels {
            return false;
        }
        // Preloading runs ahead of time: measure its peak now so its normalize gain is ready.
        let (playing, peak_dbtp) = prepare_track(&source, self.stream_rate, true);
        if generation != self.latest_load.load(Ordering::Acquire) {
            return false;
        }
        self.queued = Some(PreparedTrack { id, generation, source, playing, peak_dbtp, gains: None });
        true
    }

    fn rebuild_keep_position(&mut self) -> Result<(), String> {
        self.clear_queued_state();
        let target = self.resolve().ok_or("no audio output device")?;
        let (pos, was_playing) = self
            .telemetry
            .lock()
            .map(|t| (t.position, t.playing))
            .unwrap_or((0, false));
        let Some(src) = self.source.clone() else {
            // Nothing loaded yet: just (re)open the device at its current/default rate.
            let rate = if self.stream_rate > 0 {
                self.stream_rate
            } else {
                44_100
            };
            self.factor = 1;
            self.engine_rate = rate;
            self.stream_channels = stream_channels(&target, 2)?;
            return self.build(rate, self.stream_channels);
        };
        let old_rate = self
            .playing
            .as_ref()
            .map_or(src.sample_rate, |p| p.sample_rate);
        let (rate, factor) = self.plan(&target, src.sample_rate);
        self.engine_rate = rate;
        self.factor = factor;
        self.stream_channels = stream_channels(&target, src.channel_count())?;
        self.build_with_fallback(rate, factor, self.stream_channels)?;
        self.set_playing_track(src, 0, None, false)?;
        let pos = (pos as f64 * self.stream_rate as f64 / old_rate as f64).round() as usize;
        self.send(Cmd::Engine(EngineCmd::Seek { sample: pos }));
        if was_playing {
            self.send(Cmd::Engine(EngineCmd::Play));
        }
        Ok(())
    }

    /// Convert before DSP so the limiter and meters see the same samples sent to the OS.
    fn set_playing_track(&mut self, source: Arc<Track>, crossfade_ms: u32, generation: Option<u64>, peak_now: bool) -> Result<(), String> {
        let (playing, peak) = if let Some(prepared) = self.playing.as_ref().filter(|track| {
            track.sample_rate == self.stream_rate
                && self.source.as_ref().is_some_and(|previous| Arc::ptr_eq(previous, &source))
        }) {
            (prepared.clone(), self.playback_peak_dbtp)
        } else {
            prepare_track(&source, self.stream_rate, peak_now)
        };
        if generation.is_some_and(|generation| generation != self.latest_load.load(Ordering::Acquire)) {
            return Err("load superseded".into());
        }
        self.playback_peak_dbtp = peak;
        // An upsampled view whose peak was not measured up front: measure it in the background
        // (after decoding finishes) and report it, without holding up playback.
        if peak.is_none() && playing.upsample_source().is_some() {
            let weak = Arc::downgrade(&playing);
            let tx = self.ctl_tx.clone();
            std::thread::Builder::new()
                .name("veliq-peak".into())
                .spawn(move || {
                    let Some(t) = weak.upgrade() else { return };
                    t.wait_complete(std::time::Duration::from_secs(600));
                    let dbtp = Some(gain_to_db(t.true_peak())).filter(|db| db.is_finite());
                    drop(t);
                    let _ = tx.send(Ctl::PlaybackPeak { track: weak, dbtp });
                })
                .ok();
        }
        self.source = Some(source);
        self.playing = Some(playing.clone());
        if crossfade_ms > 0 && self.stream_rate > 0 {
            let samples = (crossfade_ms as u64 * self.stream_rate as u64 / 1000) as usize;
            self.send(Cmd::Crossfade(playing, samples));
        } else {
            self.send(Cmd::Load(playing));
        }
        Ok(())
    }

    fn release(&mut self) {
        self.release_stream(false);
    }

    /// Close the stream; give exclusive access back unless `keep_hog` (reopening the same device).
    fn release_stream(&mut self, keep_hog: bool) {
        // Dropping the stream stops it (cpal and the HAL stream both stop synchronously).
        drop(self.stream.take());
        self.audio_tx = None;
        if self.exclusive_held && !keep_hog {
            let _ = platform::set_exclusive(&self.device_name, false);
            if let Some(id) = self.held_id.take() {
                if platform::release_hog_id(id) {
                    platform::trace(format!("exclusive access released by ID {id}"));
                }
            }
            self.exclusive_held = false;
            // Give the user's system default back (macOS moved it off the held device).
            if let Some(prev) = self.default_before_hog.take() {
                if platform::device_present(&prev) {
                    let ok = platform::set_default_output(&prev);
                    platform::trace(format!("system default restored to “{prev}”: {ok}"));
                }
            }
        }
    }

    /// Open at the upsampled rate; if the device will not start there, play at the file's own rate.
    fn build_with_fallback(&mut self, rate: u32, factor: u32, channels: usize) -> Result<(), String> {
        let first = match self.build(rate * factor, channels) {
            Err(e) if factor > 1 => {
                platform::trace(format!(
                    "{e}; playing at {rate} Hz without upsampling instead"
                ));
                self.factor = 1;
                self.build(rate, channels)
            }
            r => r,
        };
        match first {
            Err(e) if cfg!(target_os = "macos") && self.unstartable.is_none() => {
                // macOS will not start this device at all: play on another output meanwhile and
                // keep re-testing it in the background.
                platform::trace(format!(
                    "{e}; playing on another output until “{}” starts again",
                    self.device_name
                ));
                self.unstartable = Some((self.device_name.clone(), Instant::now()));
                self.factor = 1;
                let r = self.build(rate, channels);
                if r.is_ok() {
                    self.error = Some(format!(
                        "macOS would not start “{}”; playing on “{}” and retrying",
                        self.unstartable.as_ref().map_or("", |u| u.0.as_str()),
                        self.device_name
                    ));
                }
                r
            }
            r => r,
        }
    }

    /// Every couple of seconds, check (without touching what is playing) whether the device macOS
    /// refused can start now; if so, move back to it.
    fn retest_unstartable(&mut self) {
        let Some((name, since)) = self.unstartable.clone() else {
            return;
        };
        if since.elapsed().as_secs_f64() < 2.0 {
            return;
        }
        if !platform::device_present(&name) {
            self.unstartable = None;
            return;
        }
        let rate = platform::nominal_rate(&name).unwrap_or(44_100.0);
        if platform::can_start(&name, rate) {
            platform::trace(format!("“{name}” starts again; moving back to it"));
            self.unstartable = None;
            self.error = None;
            self.route_changed(true);
        } else {
            self.unstartable = Some((name, Instant::now()));
        }
    }

    fn build(&mut self, rate: u32, channels: usize) -> Result<(), String> {
        let target = self.resolve().ok_or("no audio output device")?;
        let name = target.name.clone();
        // Re-taking exclusive access makes CoreAudio reset the device (which kills the stream
        // again), so keep it while reopening the same device.
        let keep_hog = self.exclusive_held && self.exclusive_requested && name == self.device_name;
        self.release_stream(keep_hog);
        self.error = None;
        self.device_name = name;
        self.current_device = target.cpal.clone();
        self.known_devices = Self::device_names();
        platform::trace(format!(
            "outputs at open: {}",
            platform::list_output_devices()
                .iter()
                .map(|d| format!(
                    "{} [{}{}{}{}]",
                    d.name,
                    d.transport,
                    if d.headphones { ", jack" } else { "" },
                    if d.is_default { ", default" } else { "" },
                    if d.hog_pid >= 0 { ", held" } else { "" }
                ))
                .collect::<Vec<_>>()
                .join(" · ")
        ));
        self.stream_gen += 1;
        platform::trace(format!(
            "open #{} “{}” at {rate} Hz, exclusive requested {} (kept {keep_hog}) · chosen in Settings: {:?} · pinned {:?} · preferred default {:?}",
            self.stream_gen,
            self.device_name,
            self.exclusive_requested,
            (!self.follow_default).then_some(&self.device_name),
            self.pinned,
            Self::preferred_default()
        ));
        let builtin_speakers = platform::list_output_devices()
            .iter()
            .any(|d| d.name == self.device_name && d.transport == "builtin" && !d.headphones);
        if self.exclusive_requested && !keep_hog && builtin_speakers {
            // The speakers share the built-in audio chip with the headphone jack; holding them
            // exclusively while headphones are plugged in leaves the new headphone device unable
            // to start. They play shared.
            platform::trace("built-in speakers: playing shared (exclusive is for headphones and external devices)");
        }
        const SETTLE_SECS: f64 = 4.0;
        let age = self
            .first_seen
            .get(&self.device_name)
            .map(|t| t.elapsed().as_secs_f64());
        let fresh = age.is_some_and(|a| a < SETTLE_SECS);
        if self.exclusive_requested && !keep_hog && !builtin_speakers && fresh {
            let wait = SETTLE_SECS - age.unwrap_or(0.0);
            platform::trace(format!(
                "“{}” appeared {:.1} s ago: playing shared now, exclusive in {wait:.1} s",
                self.device_name,
                age.unwrap_or(0.0)
            ));
            self.exclusive_due = Some(Instant::now() + std::time::Duration::from_secs_f64(wait));
        }
        if self.exclusive_requested && !keep_hog && !builtin_speakers && !fresh {
            if self.default_before_hog.is_none() {
                self.default_before_hog = platform::list_output_devices()
                    .into_iter()
                    .find(|d| d.is_default)
                    .map(|d| d.name);
            }
            match platform::set_exclusive(&self.device_name, true) {
                Ok(held) => {
                    self.exclusive_held = held;
                    self.held_id = if held {
                        platform::device_id(&self.device_name)
                    } else {
                        None
                    };
                    platform::trace(format!("exclusive held: {held}"));
                    if held && self.follow_default {
                        self.pinned = Some(self.device_name.clone());
                        // macOS moves the system default to another output while VELIQ holds
                        // this one; the pin keeps VELIQ on this device instead of following it.
                    }
                }
                Err(e) => {
                    platform::trace(format!("exclusive failed: {e}"));
                    self.error = Some(e);
                }
            }
        }
        let actual = platform::set_nominal_rate(&self.device_name, rate as f64);
        self.phys = platform::best_physical_format(&self.device_name, rate as f64);
        platform::trace(format!(
            "base {} Hz × {} = engine and stream {rate} Hz · hardware format {:?}",
            self.engine_rate, self.factor, self.phys
        ));
        platform::trace(format!(
            "device rate {actual:?} · {}",
            platform::probe(&self.device_name)
        ));
        // About 23 ms at the stream rate (1024 frames at 44.1/48 kHz, 2048 at 88.2/96 kHz):
        // ample for the real-time thread, short enough that controls feel immediate.
        self.buffer_frames = if self.buffer_ms == 0 {
            ((rate as f64 * 0.023).round() as u32)
                .next_power_of_two()
                .clamp(256, 8192)
        } else {
            ((rate as f64 * self.buffer_ms as f64 / 1000.0).round() as u32).clamp(64, 8192)
        };

        let audio_tx = if cfg!(target_os = "macos") {
            let (render, audio_tx) = self.make_renderer(rate as f64, channels);
            let started = platform::HalStream::start_channels(
                &self.device_name,
                rate as f64,
                self.buffer_frames,
                channels as u16,
                render,
            );
            let (hal, fixed, audio_tx) = match started {
                Ok((hal, fixed)) => (hal, fixed, audio_tx),
                Err(e) if self.exclusive_held => {
                    // Find out whether exclusive access is what blocks it, and play anyway.
                    platform::trace(format!("{e}; retrying without exclusive access"));
                    let _ = platform::set_exclusive(&self.device_name, false);
                    self.exclusive_held = false;
                    let (render, audio_tx) = self.make_renderer(rate as f64, channels);
                    let (hal, fixed) = platform::HalStream::start_channels(
                        &self.device_name,
                        rate as f64,
                        self.buffer_frames,
                        channels as u16,
                        render,
                    )
                    .map_err(|e2| {
                        format!("could not open “{}” at {rate} Hz: {e2}", self.device_name)
                    })?;
                    platform::trace("started without exclusive access");
                    self.error = Some(format!(
                        "Exclusive access to “{}” failed ({e}); playing shared",
                        self.device_name
                    ));
                    (hal, fixed, audio_tx)
                }
                Err(e) => {
                    return Err(format!(
                        "could not open “{}” at {rate} Hz: {e}",
                        self.device_name
                    ))
                }
            };
            self.buffer_fixed = fixed;
            let fmt = hal.stream_format();
            self.stream_bits = fmt.bits();
            self.stream_float = fmt.is_float();
            self.io_stats = Some(hal.stats());
            self.io_last_calls = 0;
            self.io_traces_left = 4;
            self.stream = Some(Box::new(hal));
            audio_tx
        } else {
            let device = target.cpal.clone().ok_or("no audio output device")?;
            let fixed = cpal::StreamConfig {
                channels: channels as u16,
                sample_rate: cpal::SampleRate(rate),
                buffer_size: cpal::BufferSize::Fixed(self.buffer_frames),
            };
            let (stream, audio_tx) = match self.open(&device, &fixed) {
                Ok(ok) => {
                    self.buffer_fixed = true;
                    ok
                }
                Err(first) => {
                    // The device refused that buffer size: fall back to its default.
                    self.buffer_fixed = false;
                    let flexible = cpal::StreamConfig {
                        buffer_size: cpal::BufferSize::Default,
                        ..fixed
                    };
                    self.open(&device, &flexible).map_err(|e| {
                        format!(
                            "could not open “{}” at {rate} Hz: {e} (with a fixed buffer: {first})",
                            self.device_name
                        )
                    })?
                }
            };
            self.stream_bits = 32;
            self.stream_float = true;
            stream
                .play()
                .map_err(|e| format!("could not start output: {e}"))?;
            self.stream = Some(Box::new(stream));
            audio_tx
        };
        self.audio_tx = Some(audio_tx);
        self.stream_rate = rate;
        if let Some(db) = self.requested_volume {
            self.apply_volume(db);
        }
        if let Ok(mut t) = self.telemetry.lock() {
            t.latency = None;
        }
        Ok(())
    }

    fn make_engine(&self, rate: f64) -> Engine {
        let mut cfg = EngineConfig::defaults(rate);
        cfg.fft_size = self.mirror.fft_size;
        cfg.limiter_enabled = self.mirror.limiter_on;
        cfg.ceiling_dbtp = self.mirror.ceiling;
        let mut e = Engine::new(cfg);
        let m = &self.mirror;
        e.set_volume_db(m.volume_db);
        e.set_tone(m.tone);
        e.set_eq(&m.eq);
        e.set_crossfeed(CrossfeedLevel::from_index(m.crossfeed));
        let impulse = m.convolution.as_ref().and_then(|ir| PreparedImpulse::new(&ir.left, &ir.right, ir.sample_rate, rate.round() as u32).ok());
        e.set_convolution(impulse, m.convolution_wet, m.convolution_enabled);
        e.set_gain_db(m.gain_db);
        e.set_raw_gain_db(m.raw_gain_db);
        e.set_ab(m.ab);
        e.set_visuals_active(m.visible);
        e.snap();
        e
    }

    /// Render interleaved discrete PCM channels in full 64-bit float at the stream rate.
    fn make_renderer(&self, rate: f64, channels: usize) -> (Box<dyn FnMut(&mut [f64]) + Send>, Sender<Cmd>) {
        let mut engine = self.make_engine(rate);
        let mut analysis = self.mirror.output_analysis.then(|| OutputAnalysisTap::new(rate));
        let mut analysis_visible = self.mirror.visible;
        const BLOCK: usize = 256;
        let (tx, rx) = mpsc::channel::<Cmd>();
        let mut sink = CallbackSink::new(self.telemetry.clone());
        let garbage = self.garbage_tx.clone();
        // Final requantization to the hardware's integer word length (TPDF dither, only when the
        // signal is no longer exactly representable at that depth). Float hardware and 32-bit
        // integer hardware need none: their resolution is far below any analog noise floor.
        let mut dither = self
            .phys
            .filter(|p| !p.float && (8..=24).contains(&p.bits))
            .map(|p| Dither::new(p.bits));
        // Scratch blocks allocated up front: the callback itself never allocates.
        let mut channel_bufs: Vec<Vec<f64>> = (0..channels).map(|_| vec![0f64; BLOCK]).collect();
        let render = move |out: &mut [f64]| {
            let t0 = Instant::now();
            while let Ok(cmd) = rx.try_recv() {
                match cmd {
                    Cmd::Load(t) => {
                        sink.queued_track_id = None;
                        engine.load(t);
                    }
                    Cmd::QueueNext(id, t, gains) => {
                        engine.queue_next(t, Some(gains));
                        sink.queued_track_id = Some(id);
                    }
                    Cmd::ClearNext => {
                        sink.queued_track_id = None;
                        engine.clear_queued();
                    }
                    Cmd::Crossfade(t, n) => {
                        sink.queued_track_id = None;
                        engine.crossfade_to(t, n);
                    }
                    Cmd::Engine(EngineCmd::QueuedGain { track_id, gain_db, raw_gain_db }) => {
                        if sink.queued_track_id == Some(track_id) {
                            engine.set_queued_gains(gain_db, raw_gain_db);
                        }
                    }
                    Cmd::Analyzer(a) => {
                        if let Some(old) = engine.set_analyzer(a) {
                            let _ = garbage.send(Garbage::Analyzer(old));
                        }
                    }
                    Cmd::Engine(EngineCmd::OutputAnalysis { enabled }) => {
                        analysis = enabled.then(|| OutputAnalysisTap::new(rate));
                    }
                    Cmd::Engine(EngineCmd::Visible { visible }) => {
                        analysis_visible = visible;
                        engine.set_visuals_active(visible);
                    }
                    Cmd::Engine(c) => apply(&mut engine, c),
                    Cmd::Volume(db) => engine.set_volume_db(db),
                    Cmd::Eq(s) => engine.set_eq(&s),
                    Cmd::Convolution(kernel, wet, enabled) => engine.set_convolution(kernel, wet, enabled),
                }
            }
            let frames_total = out.len() / channels;
            for block in out.chunks_mut(BLOCK * channels) {
                let frames = block.len() / channels;
                for channel in &mut channel_bufs { channel[..frames].fill(0.0); }
                engine.render_f64_channels(&mut channel_bufs, &mut sink);
                if analysis_visible {
                    if let Some(tap) = &mut analysis {
                        tap.push_f64(&channel_bufs[0][..frames], &channel_bufs[1][..frames], |frame| {
                            sink.output_analysis(frame)
                        });
                    }
                }
                for (i, interleaved) in block.chunks_exact_mut(channels).enumerate() {
                    for ch in 0..channels { interleaved[ch] = channel_bufs[ch][i]; }
                }
            }
            if let Some(d) = dither.as_mut() {
                if d.process(out) {
                    sink.dithered(frames_total);
                }
            }
            while let Some(t) = engine.take_retired() {
                let _ = garbage.send(Garbage::Track(t));
            }
            let budget = frames_total as f64 / rate;
            sink.note_callback_time((t0.elapsed().as_secs_f64() / budget.max(1e-9)) as f32);
            sink.flush();
        };
        (Box::new(render), tx)
    }

    /// cpal stream (non-macOS) around a fresh renderer.
    fn open(
        &self,
        device: &cpal::Device,
        config: &cpal::StreamConfig,
    ) -> Result<(cpal::Stream, Sender<Cmd>), String> {
        let (mut render, tx) = self.make_renderer(config.sample_rate.0 as f64, config.channels as usize);
        let err_tx = self.ctl_tx.clone();
        let gen = self.stream_gen;
        let mut buf64 = Vec::<f64>::new();
        let data = move |out: &mut [f32], _: &cpal::OutputCallbackInfo| {
            if buf64.len() < out.len() {
                buf64.resize(out.len(), 0.0);
            }
            let slice = &mut buf64[..out.len()];
            render(slice);
            for (d, &s) in out.iter_mut().zip(slice.iter()) {
                *d = s as f32;
            }
        };
        let err = move |e: cpal::StreamError| {
            eprintln!("VELIQ output error: {e}");
            let _ = err_tx.send(Ctl::StreamError(gen));
        };
        let stream = device
            .build_output_stream(config, data, err, None)
            .map_err(|e| e.to_string())?;
        Ok((stream, tx))
    }

    fn info(&self) -> OutputInfo {
        let devices = if cfg!(target_os = "macos") {
            platform::list_output_devices()
        } else {
            let host = cpal::default_host();
            let default = host.default_output_device().and_then(|d| d.name().ok());
            host.output_devices()
                .map(|it| {
                    it.filter_map(|d| d.name().ok())
                        .map(|name| DeviceInfo {
                            is_default: Some(&name) == default.as_ref(),
                            name,
                            transport: "other".into(),
                            headphones: false,
                            nominal_rate: 0.0,
                            rates: Vec::new(),
                            hog_pid: -1,
                        })
                        .collect()
                })
                .unwrap_or_default()
        };
        OutputInfo {
            track_id: self.current_track_id,
            platform: std::env::consts::OS,
            device_name: self.device_name.clone(),
            follow_default: self.follow_default,
            exclusive_supported: platform::EXCLUSIVE_SUPPORTED,
            exclusive_requested: self.exclusive_requested,
            exclusive_held: self.exclusive_held,
            stream_rate: self.stream_rate,
            stream_channels: self.stream_channels,
            stream_bits: self.stream_bits,
            stream_float: self.stream_float,
            device_rate: platform::nominal_rate(&self.device_name).unwrap_or(0.0),
            buffer_frames: if self.buffer_fixed {
                self.buffer_frames
            } else {
                platform::actual_buffer_frames(&self.device_name).unwrap_or(0)
            },
            buffer_fixed: self.buffer_fixed,
            source_rate: self.source.as_ref().map_or(0, |s| s.sample_rate),
            converted: self.source.as_ref().is_some_and(|s| s.sample_rate != self.engine_rate),
            playback_peak_dbtp: self.playback_peak_dbtp,
            upsample: self.upsample,
            engine_rate: self.stream_rate,
            upsample_factor: self.factor.max(1),
            device_bits: self.phys.map_or(0, |f| f.bits),
            device_float: self.phys.is_some_and(|f| f.float),
            upsampled: self.factor > 1,
            error: self.error.clone(),
            devices,
            hw_volume: platform::hw_volume(&self.device_name),
        }
    }
}

fn apply(engine: &mut Engine, c: EngineCmd) {
    match c {
        EngineCmd::Play => engine.play(),
        EngineCmd::Pause => engine.pause(),
        EngineCmd::ClearNext { .. } | EngineCmd::QueuedGain { .. } => {},
        EngineCmd::Seek { sample } => engine.seek(sample),
        EngineCmd::Loop { a, b, enabled } => engine.set_loop(a, b, enabled),
        EngineCmd::Ab { mode } => engine.set_ab(if mode == "raw" {
            AbMode::Raw
        } else {
            AbMode::Processed
        }),
        EngineCmd::Tone {
            bass_db,
            treble_db,
            balance,
        } => engine.set_tone(ToneSettings {
            bass_db,
            treble_db,
            balance,
        }),
        EngineCmd::Gain { db } => engine.set_gain_db(db),
        EngineCmd::RawGain { db } => engine.set_raw_gain_db(db),
        EngineCmd::Limiter {
            enabled,
            ceiling_dbtp,
        } => engine.set_limiter(enabled, ceiling_dbtp),
        EngineCmd::Visible { visible } => engine.set_visuals_active(visible),
        EngineCmd::Crossfeed { level } => engine.set_crossfeed(CrossfeedLevel::from_index(level)),
        EngineCmd::ConvolutionWet { wet, enabled } => engine.set_convolution_state(wet, enabled),
        EngineCmd::FftSize { .. } | EngineCmd::Eq { .. } | EngineCmd::Convolution { .. } | EngineCmd::OutputAnalysis { .. } => {}
    }
}

/// The track as the engine will play it at `rate`, and its playback true peak when known.
///
/// - Same rate: the decoded track itself (bit-perfect path; no peak needed).
/// - An integer multiple (optional upsampling, ×2…×8): an on-demand upsampled view, bit-identical
///   to converting the whole track but available at once and without a second copy in memory.
///   The DSP, limiter and meters run on exactly these samples. Its peak is measured now when
///   `peak_now` (waiting for the decode to finish), otherwise in the background by the caller.
/// - Any other ratio (the device cannot run the track's rate): converted offline, as before.
fn prepare_track(source: &Arc<Track>, rate: u32, peak_now: bool) -> (Arc<Track>, Option<f64>) {
    if source.sample_rate == rate {
        return (source.clone(), None);
    }
    let measure = |t: &Track| Some(gain_to_db(t.true_peak())).filter(|db| db.is_finite());
    if rate > source.sample_rate && rate % source.sample_rate == 0 && rate / source.sample_rate <= 8 {
        let view = Arc::new(Track::upsampled(source.clone(), (rate / source.sample_rate) as usize));
        if !peak_now {
            return (view, None);
        }
        view.wait_complete(std::time::Duration::from_secs(300));
        let peak = measure(&view);
        return (view, peak);
    }
    // Rate conversion to a non-multiple is offline and needs every sample: wait for the decoder.
    source.wait_complete(std::time::Duration::from_secs(300));
    let track = convert(source, rate);
    let peak = measure(&track);
    (Arc::new(track), peak)
}

/// Offline conversion to the device rate (channels in parallel).
fn convert(t: &Track, rate: u32) -> Track {
    let channels = std::thread::scope(|s| {
        let handles: Vec<_> = t
            .channels()
            .into_iter()
            .map(|ch| s.spawn(move || resample_f64(&ch.to_vec(), t.sample_rate, rate)))
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });
    Track::new(channels, rate)
}

/// An output device to open: its name, and the cpal handle where cpal is used (not macOS).
struct Target {
    name: String,
    cpal: Option<cpal::Device>,
}

/// Pick a device stream layout which preserves every source channel. Mono/stereo can use a
/// device's larger discrete bus with the remaining channels silent; surround must match exactly.
fn stream_channels(target: &Target, source_channels: usize) -> Result<usize, String> {
    let wanted = source_channels.max(2);
    if let Some(device) = &target.cpal {
        let supported = device.supported_output_configs().map_err(|e| format!("could not inspect output channel layouts: {e}"))?
            .map(|config| config.channels() as usize).filter(|&n| (2..=veliq_core::engine::ENGINE_CHANNELS).contains(&n)).collect::<Vec<_>>();
        if source_channels > 2 {
            return supported.into_iter().find(|&n| n == wanted).ok_or_else(|| format!("This track has {source_channels} channels, but “{}” has no matching multichannel output layout.", target.name));
        }
        if supported.contains(&2) { return Ok(2); }
        return supported.into_iter().max().ok_or_else(|| format!("“{}” does not expose a supported PCM output layout.", target.name));
    }
    let available = platform::device_channels(&target.name);
    if source_channels > 2 && available < wanted {
        return Err(format!("This track has {source_channels} channels, but “{}” exposes only {available} output channels. Select a matching multichannel output.", target.name));
    }
    if available == 0 { return Err(format!("Could not determine output channel layout for “{}”.", target.name)); }
    Ok(if source_channels > 2 { wanted } else if available >= 2 { 2 } else { available })
}
