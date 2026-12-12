//! VELIQ desktop host (Tauri): keeps the UI's IPC surface small and hands
//! decoding, analysis and audio output off to Rust threads so the real-time
//! callback and window never wait on each other.
//! - Commands: `native_info`, `engine_cmd`, `set_output`, `set_hw_volume`, `load_track`, `preload_track`
//! - Events: `veliq://telemetry` (~30 Hz meters, spectrum, position),
//!           `veliq://analysis` (background BS.1770 / LRA per track),
//!           `veliq://route`

mod decode;
mod output;
mod platform;
mod telemetry;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use veliq_core::loudness::{analyze_with_peak_f64, quick_scan_f64, waveform_peaks_f64};
use veliq_core::Track;

use output::{Ctl, EngineCmd, OutputInfo};
use telemetry::{Shared, SharedTelemetry};

struct AnalysisJob {
    gen: u64,
    track_id: u64,
    track: Arc<Track>,
    true_peak_dbtp: f64,
}

struct AnalysisQueue {
    latest_gen: AtomicU64,
    pending: Mutex<Option<AnalysisJob>>,
    cv: Condvar,
}

impl AnalysisQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            latest_gen: AtomicU64::new(0),
            pending: Mutex::new(None),
            cv: Condvar::new(),
        })
    }

    fn next_gen(&self) -> u64 {
        let g = self.latest_gen.fetch_add(1, Ordering::AcqRel) + 1;
        g
    }

    fn submit(&self, job: AnalysisJob) {
        if self.latest_gen.load(Ordering::Acquire) != job.gen {
            return;
        }
        if let Ok(mut slot) = self.pending.lock() {
            *slot = Some(job);
            self.cv.notify_one();
        }
    }
}

struct AppState {
    ctl: Mutex<Sender<Ctl>>,
    analysis: Arc<AnalysisQueue>,
    latest_load: Arc<AtomicU64>,
    decode_slot: Arc<tauri::async_runtime::Mutex<()>>,
}

impl AppState {
    fn send(&self, msg: Ctl) -> Result<(), String> {
        self.ctl
            .lock()
            .map_err(|_| "engine unavailable".to_string())?
            .send(msg)
            .map_err(|_| "engine stopped".to_string())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanOut {
    true_peak_dbtp: Option<f64>,
    integrated_lufs: Option<f64>,
    sample_peak_dbfs: f64,
    clipped_samples: u64,
    clip_events: u64,
    duration_sec: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoadReply {
    track_id: u64,
    sample_rate: u32,
    channels: usize,
    frames: usize,
    duration_sec: f64,
    bit_depth: Option<u32>,
    codec: String,
    scan: ScanOut,
    /// Min/max overview per channel: [min0, max0, min1, max1, ...].
    waveform: Vec<Vec<f32>>,
    waveform_buckets: usize,
    output: OutputInfo,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreloadReply {
    queued: bool,
    track: Option<LoadReply>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AnalysisEvent {
    track_id: u64,
    integrated_lufs: Option<f64>,
    loudness_range_lu: f64,
    sample_peak_dbfs: f64,
    true_peak_dbtp: f64,
    rms_dbfs: f64,
    crest_factor_db: f64,
    duration_sec: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputAnalysisEvent {
    sample_rate: f64,
    frames: usize,
    weighted_power: f64,
    left_power: f64,
    right_power: f64,
    cross_power: f64,
    peak: f32,
    samples: Vec<f32>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TelemetryEvent {
    /// [peakL, peakR, meanSqL, meanSqR, absMeanL, absMeanR, limiterGain, frames], same as the web engine.
    meter: [f32; 8],
    /// Latest spectrum column in tenths of a dB (null if none since the last event).
    spectrum: Option<Vec<i16>>,
    output_analysis: Option<OutputAnalysisEvent>,
    position: usize,
    playing: bool,
    ended: u32,
    gapless_track_id: Option<u64>,
    latency_samples: Option<usize>,
    overruns: u32,
    worst_callback_ratio: f32,
}

fn finite(v: f64) -> Option<f64> {
    v.is_finite().then_some(v)
}

fn header<'a>(req: &'a tauri::ipc::Request<'_>, name: &str) -> Option<&'a str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

// Async so waiting on the output thread never blocks the window's main thread.
#[tauri::command]
async fn native_info(state: State<'_, AppState>) -> Result<OutputInfo, String> {
    let (tx, rx) = mpsc::channel();
    state.send(Ctl::Info(tx))?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(5)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "engine did not answer".to_string())
}

#[tauri::command]
fn engine_cmd(cmd: EngineCmd, state: State<'_, AppState>) -> Result<(), String> {
    state.send(Ctl::Engine(cmd))
}

/// The output device's hardware volume, in dB; `null` mutes.
#[tauri::command]
fn set_hw_volume(db: Option<f64>, state: State<'_, AppState>) -> Result<(), String> {
    state.send(Ctl::HwVolume(db.filter(|v| v.is_finite())))
}

#[tauri::command]
async fn set_output(
    device: Option<String>,
    exclusive: bool,
    buffer_ms: u32,
    upsample: Option<bool>,
    state: State<'_, AppState>,
) -> Result<OutputInfo, String> {
    let (tx, rx) = mpsc::channel();
    state.send(Ctl::SetOutput {
        device,
        exclusive,
        buffer_ms,
        upsample: upsample.unwrap_or(false),
        reply: tx,
    })?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(20)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "output did not answer".to_string())?
}

/// Invalidate previous loads before reading the new file in the webview.
#[tauri::command]
fn begin_load(state: State<'_, AppState>) -> u64 {
    state.latest_load.fetch_add(1, Ordering::AcqRel) + 1
}

/// Body: the raw file bytes. Headers: x-track-id, x-ext (file extension hint), x-buckets, x-crossfade-ms.
#[tauri::command]
async fn load_track(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<LoadReply, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("load_track expects the file bytes as a raw body".into());
    };
    let bytes = bytes.clone();
    let track_id: u64 = header(&request, "x-track-id")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let ext = header(&request, "x-ext").map(|s| s.to_ascii_lowercase());
    let buckets: usize = header(&request, "x-buckets")
        .and_then(|s| s.parse().ok())
        .unwrap_or(2000)
        .clamp(100, 10_000);
    let generation: u64 = header(&request, "x-load-generation")
        .and_then(|s| s.parse().ok())
        .ok_or("missing load generation")?;
    let latest_load = state.latest_load.clone();
    if generation != latest_load.load(Ordering::Acquire) {
        return Err("load superseded".into());
    }
    let crossfade_ms: u32 = header(&request, "x-crossfade-ms")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
        .min(15_000);
    let ctl = state.ctl.lock().map_err(|_| "engine unavailable")?.clone();
    let analysis = state.analysis.clone();
    let gen = analysis.next_gen();
    let decode_slot = state.decode_slot.clone().lock_owned().await;
    tauri::async_runtime::spawn_blocking(move || -> Result<LoadReply, String> {
        let _decode_slot = decode_slot;
        if generation != latest_load.load(Ordering::Acquire) {
            return Err("load superseded".into());
        }
        let d = decode::decode(bytes, ext.as_deref())?;
        let fs = d.sample_rate as f64;
        let frames = d.channels[0].len();
        let (scan, waveform) = {
            let views: Vec<&[f64]> = d.channels.iter().map(|c| c.as_slice()).collect();
            (quick_scan_f64(&views, fs), waveform_peaks_f64(&views, buckets))
        };
        let track = Arc::new(Track {
            channels: d.channels,
            sample_rate: d.sample_rate,
        });
        let (tx, rx) = mpsc::channel();
        ctl.send(Ctl::Load {
            generation,
            track_id,
            track: track.clone(),
            crossfade_ms,
            reply: tx,
        })
        .map_err(|_| "engine stopped")?;
        let loaded = rx
            .recv_timeout(Duration::from_secs(60))
            .map_err(|_| "output did not answer")??;

        // Full analysis (true peak, LRA) on a single background worker; skipped if a newer track started loading.
        analysis.submit(AnalysisJob {
            gen,
            track_id,
            track,
            true_peak_dbtp: scan.true_peak_dbtp,
        });

        Ok(LoadReply {
            track_id,
            sample_rate: d.sample_rate,
            channels: d.source_channels,
            frames,
            duration_sec: frames as f64 / fs,
            bit_depth: d.bit_depth,
            codec: d.codec,
            scan: ScanOut {
                true_peak_dbtp: finite(scan.true_peak_dbtp),
                integrated_lufs: finite(scan.integrated_lufs),
                sample_peak_dbfs: scan.sample_peak_dbfs,
                clipped_samples: scan.clipped_samples,
                clip_events: scan.clip_events,
                duration_sec: scan.duration_sec,
            },
            waveform,
            waveform_buckets: buckets,
            output: loaded.output,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Prepare the next track. The webview arms it with its normalization gains after receiving metadata.
#[tauri::command]
async fn preload_track(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<PreloadReply, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("preload_track expects the file bytes as a raw body".into());
    };
    let bytes = bytes.clone();
    let track_id: u64 = header(&request, "x-track-id")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let ext = header(&request, "x-ext").map(|s| s.to_ascii_lowercase());
    let buckets: usize = header(&request, "x-buckets")
        .and_then(|s| s.parse().ok())
        .unwrap_or(2000)
        .clamp(100, 10_000);
    let from_track_id = header(&request, "x-from-track-id")
        .and_then(|s| s.parse().ok())
        .ok_or("missing current track ID")?;
    let ctl = state.ctl.lock().map_err(|_| "engine unavailable")?.clone();
    let analysis = state.analysis.clone();
    let latest_load = state.latest_load.clone();
    let generation = latest_load.load(Ordering::Acquire);
    // Preloading is opportunistic. Give a foreground load the decode slot if it is already busy.
    let Ok(decode_slot) = state.decode_slot.clone().try_lock_owned() else {
        return Ok(PreloadReply { queued: false, track: None });
    };
    tauri::async_runtime::spawn_blocking(move || -> Result<PreloadReply, String> {
        let _decode_slot = decode_slot;
        if generation != latest_load.load(Ordering::Acquire) {
            return Ok(PreloadReply { queued: false, track: None });
        }
        let d = decode::decode(bytes, ext.as_deref())?;
        let fs = d.sample_rate as f64;
        let frames = d.channels[0].len();
        let (scan, waveform) = {
            let views: Vec<&[f64]> = d.channels.iter().map(|c| c.as_slice()).collect();
            (quick_scan_f64(&views, fs), waveform_peaks_f64(&views, buckets))
        };
        let track = Arc::new(Track {
            channels: d.channels,
            sample_rate: d.sample_rate,
        });
        let (tx, rx) = mpsc::channel();
        ctl.send(Ctl::PrepareNext {
            generation,
            track_id,
            from_track_id,
            track: track.clone(),
            reply: tx,
        })
        .map_err(|_| "engine stopped")?;
        let Some(output) = rx
            .recv_timeout(Duration::from_secs(60))
            .map_err(|_| "output did not answer")??
        else {
            return Ok(PreloadReply { queued: false, track: None });
        };

        analysis.submit(AnalysisJob {
            gen: analysis.latest_gen.load(Ordering::Acquire),
            track_id,
            track,
            true_peak_dbtp: scan.true_peak_dbtp,
        });

        Ok(PreloadReply {
            queued: true,
            track: Some(LoadReply {
                track_id,
                sample_rate: d.sample_rate,
                channels: d.source_channels,
                frames,
                duration_sec: frames as f64 / fs,
                bit_depth: d.bit_depth,
                codec: d.codec,
                scan: ScanOut {
                    true_peak_dbtp: finite(scan.true_peak_dbtp),
                    integrated_lufs: finite(scan.integrated_lufs),
                    sample_peak_dbfs: scan.sample_peak_dbfs,
                    clipped_samples: scan.clipped_samples,
                    clip_events: scan.clip_events,
                    duration_sec: scan.duration_sec,
                },
                waveform,
                waveform_buckets: buckets,
                output,
            }),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn start_analysis_worker(app: AppHandle, queue: Arc<AnalysisQueue>) {
    std::thread::Builder::new()
        .name("veliq-analysis".into())
        .spawn(move || loop {
            let job = {
                let Ok(mut guard) = queue.pending.lock() else {
                    break;
                };
                loop {
                    if let Some(j) = guard.take() {
                        break j;
                    }
                    let Ok(next) = queue.cv.wait(guard) else {
                        return;
                    };
                    guard = next;
                }
            };
            if queue.latest_gen.load(Ordering::Acquire) != job.gen {
                continue;
            }
            let views: Vec<&[f64]> = job.track.channels.iter().map(|c| c.as_slice()).collect();
            let r = analyze_with_peak_f64(&views, job.track.sample_rate as f64, Some(job.true_peak_dbtp));
            if queue.latest_gen.load(Ordering::Acquire) != job.gen {
                continue;
            }
            let _ = app.emit(
                "veliq://analysis",
                AnalysisEvent {
                    track_id: job.track_id,
                    integrated_lufs: finite(r.integrated_lufs),
                    loudness_range_lu: r.loudness_range_lu,
                    sample_peak_dbfs: r.sample_peak_dbfs,
                    true_peak_dbtp: r.true_peak_dbtp,
                    rms_dbfs: r.rms_dbfs,
                    crest_factor_db: r.crest_factor_db,
                    duration_sec: r.duration_sec,
                },
            );
        })
        .expect("spawn analysis worker");
}

fn start_telemetry(app: AppHandle, shared: SharedTelemetry, ctl: Sender<Ctl>) {
    std::thread::Builder::new()
        .name("veliq-telemetry".into())
        .spawn(move || {
            let mut t = Shared::default();
            loop {
                std::thread::sleep(Duration::from_millis(33));
                match shared.lock() {
                    Ok(mut s) => s.drain_into(&mut t),
                    Err(_) => continue,
                }
                if let Some(track_id) = t.gapless_track_id {
                    let _ = ctl.send(Ctl::GaplessAdvanced(track_id));
                }
                let n = t.frames.max(1) as f64;
                let ev = TelemetryEvent {
                    meter: [
                        t.peak[0],
                        t.peak[1],
                        (t.sq[0] / n) as f32,
                        (t.sq[1] / n) as f32,
                        (t.abs[0] / n) as f32,
                        (t.abs[1] / n) as f32,
                        t.min_gain,
                        t.frames as f32,
                    ],
                    spectrum: t.column_fresh.then(|| {
                        t.column[..t.column_len]
                            .iter()
                            .map(|v| (v.clamp(-300.0, 50.0) * 10.0).round() as i16)
                            .collect()
                    }),
                    output_analysis: t.output_analysis.take().map(|f| {
                        let n = f.frames as f64;
                        OutputAnalysisEvent {
                            sample_rate: f.sample_rate,
                            frames: f.frames,
                            weighted_power: f.weighted / n,
                            left_power: f.left / n,
                            right_power: f.right / n,
                            cross_power: f.cross / n,
                            peak: f.peak,
                            samples: f.samples[..f.sample_count].to_vec(),
                        }
                    }),
                    position: t.position,
                    playing: t.playing,
                    ended: t.ended,
                    gapless_track_id: t.gapless_track_id,
                    latency_samples: t.latency,
                    overruns: t.overruns,
                    worst_callback_ratio: t.worst_callback_ratio,
                };
                if app.emit("veliq://telemetry", ev).is_err() {
                    break;
                }
            }
        })
        .expect("spawn telemetry thread");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let shared: SharedTelemetry = Arc::new(Mutex::new(Shared::default()));
            let handle = app.handle().clone();
            let route_handle = handle.clone();
            let latest_load = Arc::new(AtomicU64::new(0));
            let ctl = output::spawn(
                shared.clone(),
                latest_load.clone(),
                Box::new(move |info: OutputInfo| {
                    let _ = route_handle.emit("veliq://route", info);
                }),
            );
            let route_ctl = Mutex::new(ctl.clone());
            platform::start_route_listener(Box::new(move || {
                if let Ok(tx) = route_ctl.lock() {
                    let _ = tx.send(Ctl::RouteChanged);
                }
            }));
            let analysis = AnalysisQueue::new();
            start_analysis_worker(handle.clone(), analysis.clone());
            start_telemetry(handle, shared, ctl.clone());
            app.manage(AppState {
                ctl: Mutex::new(ctl),
                analysis,
                latest_load,
                decode_slot: Arc::new(tauri::async_runtime::Mutex::new(())),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            native_info,
            engine_cmd,
            set_output,
            set_hw_volume,
            begin_load,
            load_track,
            preload_track
        ])
        .build(tauri::generate_context!())
        .expect("error while building VELIQ")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Give exclusive access back to the system before quitting.
                if let Some(state) = app.try_state::<AppState>() {
                    let (done, released) = mpsc::channel();
                    if state.send(Ctl::Shutdown(done)).is_ok() {
                        let _ = released.recv_timeout(Duration::from_secs(2));
                    }
                }
            }
        });
}
