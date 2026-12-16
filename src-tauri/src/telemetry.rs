//! Audio thread -> UI telemetry. The real-time callback never blocks: it
//! accumulates locally and merges into the shared state with `try_lock`
//! (skipping a merge if the UI happens to hold the lock). The emitter thread
//! drains it ~30 times a second.

use std::sync::{Arc, Mutex};
use veliq_core::{output_analysis::OutputAnalysisFrame, Sink, METER_STRIDE};

pub const MAX_BINS: usize = 8193;

#[derive(Clone)]
pub struct Shared {
    pub peak: [f32; 2],
    pub sq: [f64; 2],
    pub abs: [f64; 2],
    pub frames: u64,
    pub min_gain: f32,
    pub column: Vec<f32>,
    pub column_len: usize,
    pub column_fresh: bool,
    pub output_analysis: Option<OutputAnalysisFrame>,
    pub position: usize,
    pub playing: bool,
    pub ended: u32,
    pub gapless_track_id: Option<u64>,
    pub latency: Option<usize>,
    /// Callbacks that took longer than their buffer's real time (would be heard as a dropout).
    pub overruns: u32,
    pub worst_callback_ratio: f32,
    /// Frames the engine passed through as the exact samples it read from the track.
    pub exact_frames: u64,
    /// Frames some processing stage changed.
    pub processed_frames: u64,
    /// Frames requantized with TPDF dither to the hardware word length.
    pub dithered_frames: u64,
}

impl Default for Shared {
    fn default() -> Self {
        Shared {
            peak: [0.0; 2],
            sq: [0.0; 2],
            abs: [0.0; 2],
            frames: 0,
            min_gain: 1.0,
            column: vec![0.0; MAX_BINS],
            column_len: 0,
            column_fresh: false,
            output_analysis: None,
            position: 0,
            playing: false,
            ended: 0,
            gapless_track_id: None,
            latency: None,
            overruns: 0,
            worst_callback_ratio: 0.0,
            exact_frames: 0,
            processed_frames: 0,
            dithered_frames: 0,
        }
    }
}

impl Shared {
    /// Swap the accumulated meters into `spare` in O(1) without cloning `column`,
    /// keeping transport state and preserving capacity on both buffers.
    pub fn drain_into(&mut self, spare: &mut Shared) {
        let pending_analysis = self.output_analysis.take();
        let position = self.position;
        let playing = self.playing;
        let column_len = self.column_len;
        std::mem::swap(self, spare);
        self.peak = [0.0; 2];
        self.sq = [0.0; 2];
        self.abs = [0.0; 2];
        self.frames = 0;
        self.min_gain = 1.0;
        self.column_len = 0;
        self.column_fresh = false;
        self.output_analysis = None;
        self.position = position;
        self.playing = playing;
        self.ended = 0;
        self.gapless_track_id = None;
        self.latency = None;
        self.overruns = 0;
        self.worst_callback_ratio = 0.0;
        self.exact_frames = 0;
        self.processed_frames = 0;
        self.dithered_frames = 0;
        spare.output_analysis = pending_analysis;
        spare.column_len = column_len;
    }
}

pub type SharedTelemetry = Arc<Mutex<Shared>>;

/// Lives inside the audio callback.
pub struct CallbackSink {
    shared: SharedTelemetry,
    local: Shared,
    pub queued_track_id: Option<u64>,
}

impl CallbackSink {
    pub fn new(shared: SharedTelemetry) -> Self {
        CallbackSink {
            shared,
            local: Shared::default(),
            queued_track_id: None,
        }
    }

    pub fn output_analysis(&mut self, frame: OutputAnalysisFrame) {
        OutputAnalysisFrame::merge(&mut self.local.output_analysis, frame);
    }

    /// The output stage requantized `frames` frames with dither.
    pub fn dithered(&mut self, frames: usize) {
        self.local.dithered_frames += frames as u64;
    }

    pub fn note_callback_time(&mut self, ratio: f32) {
        if ratio > 1.0 {
            self.local.overruns += 1;
        }
        if ratio > self.local.worst_callback_ratio {
            self.local.worst_callback_ratio = ratio;
        }
    }

    /// Merge into the shared state without ever blocking.
    pub fn flush(&mut self) {
        if let Ok(mut s) = self.shared.try_lock() {
            let l = &mut self.local;
            for c in 0..2 {
                s.peak[c] = s.peak[c].max(l.peak[c]);
                s.sq[c] += l.sq[c];
                s.abs[c] += l.abs[c];
            }
            s.frames += l.frames;
            s.min_gain = s.min_gain.min(l.min_gain);
            if l.column_fresh {
                let n = l.column_len;
                s.column[..n].copy_from_slice(&l.column[..n]);
                s.column_len = n;
                s.column_fresh = true;
            }
            if let Some(frame) = l.output_analysis.take() {
                OutputAnalysisFrame::merge(&mut s.output_analysis, frame);
            }
            s.position = l.position;
            s.playing = l.playing;
            s.ended += l.ended;
            if let Some(track_id) = l.gapless_track_id.take() {
                s.gapless_track_id = Some(track_id);
            }
            if l.latency.is_some() {
                s.latency = l.latency;
            }
            s.overruns += l.overruns;
            s.worst_callback_ratio = s.worst_callback_ratio.max(l.worst_callback_ratio);
            s.exact_frames += l.exact_frames;
            s.processed_frames += l.processed_frames;
            s.dithered_frames += l.dithered_frames;
            let (position, playing) = (l.position, l.playing);
            l.peak = [0.0; 2];
            l.sq = [0.0; 2];
            l.abs = [0.0; 2];
            l.frames = 0;
            l.min_gain = 1.0;
            l.column_fresh = false;
            l.ended = 0;
            l.latency = None;
            l.overruns = 0;
            l.worst_callback_ratio = 0.0;
            l.exact_frames = 0;
            l.processed_frames = 0;
            l.dithered_frames = 0;
            l.position = position;
            l.playing = playing;
        }
    }
}

impl Sink for CallbackSink {
    fn meter(&mut self, f: &[f32; METER_STRIDE]) {
        let n = f[7] as f64;
        let l = &mut self.local;
        l.peak[0] = l.peak[0].max(f[0]);
        l.peak[1] = l.peak[1].max(f[1]);
        l.sq[0] += f[2] as f64 * n;
        l.sq[1] += f[3] as f64 * n;
        l.abs[0] += f[4] as f64 * n;
        l.abs[1] += f[5] as f64 * n;
        l.min_gain = l.min_gain.min(f[6]);
        l.frames += n as u64;
    }

    fn latency(&mut self, total: usize) {
        self.local.latency = Some(total);
    }

    fn spectrum(&mut self, col: &[f32]) {
        let n = col.len().min(MAX_BINS);
        self.local.column[..n].copy_from_slice(&col[..n]);
        self.local.column_len = n;
        self.local.column_fresh = true;
    }

    fn transport(&mut self, position: usize, playing: bool) {
        self.local.position = position;
        self.local.playing = playing;
    }

    fn ended(&mut self) {
        self.local.ended += 1;
    }

    fn gapless_advanced(&mut self) {
        self.local.gapless_track_id = self.queued_track_id.take();
    }

    fn fidelity(&mut self, exact: u32, processed: u32) {
        self.local.exact_frames += exact as u64;
        self.local.processed_frames += processed as u64;
    }
}
