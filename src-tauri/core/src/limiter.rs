//! Stereo-linked look-ahead true-peak limiter (port of truePeakLimiter.ts).
//!
//! 1. A 4x polyphase detector estimates each sample's inter-sample peak (all
//!    channels linked) -> required gain r = min(1, ceiling / peak).
//! 2. A sliding minimum over the look-ahead window, then a box average, gives a
//!    gain curve that is <= r at every peak and ramps smoothly into it.
//! 3. Release holds ~30 ms after each new reduction (no gain wobble inside a
//!    bass cycle), then recovers, more slowly while reduction is sustained.
//!
//! Audio is delayed by detector delay + look-ahead in 64-bit float so the gain
//! arrives on time without truncating >24-bit signals.

use crate::oversampler::TruePeakDetector;
use crate::units::db_to_gain;

pub struct LimiterOptions {
    pub sample_rate: f64,
    pub channels: usize,
    pub ceiling_dbtp: f64,
    pub lookahead_ms: f64,
    pub release_ms: f64,
    pub oversample: usize,
}

pub struct TruePeakLimiter {
    pub latency_samples: usize,
    pub channels: usize,
    ceiling: f64,
    l: usize,
    detectors: Vec<TruePeakDetector>,
    audio: Vec<Vec<f64>>,
    audio_pos: usize,
    req: Vec<f64>,
    dq_idx: Vec<i64>,
    dq_head: usize,
    dq_tail: usize,
    req_count: i64,
    boxv: Vec<f64>,
    box_pos: usize,
    box_sum: f64,
    gain: f64,
    release_coef: f64,
    hold_samples: usize,
    hold: usize,
    sustain: f64,
    sustain_coef: f64,
    min_gain_since_read: f64,
}

impl TruePeakLimiter {
    pub fn new(o: &LimiterOptions) -> Self {
        let l = ((o.lookahead_ms / 1000.0) * o.sample_rate).round().max(1.0) as usize;
        let detectors: Vec<TruePeakDetector> = (0..o.channels)
            .map(|_| TruePeakDetector::new(o.oversample))
            .collect();
        let latency = detectors[0].group_delay + l;
        TruePeakLimiter {
            latency_samples: latency,
            channels: o.channels,
            ceiling: db_to_gain(o.ceiling_dbtp),
            l,
            detectors,
            audio: vec![vec![0.0f64; latency]; o.channels],
            audio_pos: 0,
            req: vec![1.0; l + 1],
            dq_idx: vec![0; l + 2],
            dq_head: 0,
            dq_tail: 0,
            req_count: 0,
            boxv: vec![1.0; l + 1],
            box_pos: 0,
            box_sum: (l + 1) as f64,
            gain: 1.0,
            release_coef: 1.0 - (-1.0 / ((o.release_ms / 1000.0) * o.sample_rate)).exp(),
            hold_samples: (0.03 * o.sample_rate).round() as usize,
            hold: 0,
            sustain: 0.0,
            sustain_coef: 1.0 - (-1.0 / (0.4 * o.sample_rate)).exp(),
            min_gain_since_read: 1.0,
        }
    }

    pub fn set_ceiling_db(&mut self, db: f64) {
        self.ceiling = db_to_gain(db);
    }

    /// Lowest gain applied since the last read (1 = untouched).
    pub fn read_gain_reduction(&mut self) -> f64 {
        let g = self.min_gain_since_read;
        self.min_gain_since_read = 1.0;
        g
    }

    /// Process one frame in place: on return it holds the delayed, limited output.
    #[inline]
    pub fn process_frame(&mut self, frame: &mut [f64]) {
        let mut peak = 0.0f64;
        for (det, &x) in self.detectors.iter_mut().zip(frame.iter()) {
            let p = det.push(x);
            if p > peak {
                peak = p;
            }
        }
        let r = if peak > self.ceiling {
            self.ceiling / peak
        } else {
            1.0
        };

        // Sliding minimum over the last L+1 required gains (monotonic deque).
        let cap = self.l + 1;
        let n = self.req_count;
        self.req_count += 1;
        self.req[(n as usize) % cap] = r;
        let dq_cap = self.dq_idx.len();
        while self.dq_tail != self.dq_head {
            let last = (self.dq_tail + dq_cap - 1) % dq_cap;
            if self.req[(self.dq_idx[last] as usize) % cap] >= r {
                self.dq_tail = last;
            } else {
                break;
            }
        }
        self.dq_idx[self.dq_tail] = n;
        self.dq_tail = (self.dq_tail + 1) % dq_cap;
        while self.dq_idx[self.dq_head] <= n - cap as i64 {
            self.dq_head = (self.dq_head + 1) % dq_cap;
        }
        let held = self.req[(self.dq_idx[self.dq_head] as usize) % cap];

        // Box average over L+1 samples.
        self.box_sum += held - self.boxv[self.box_pos];
        self.boxv[self.box_pos] = held;
        self.box_pos = (self.box_pos + 1) % cap;
        let smooth = (self.box_sum / cap as f64).min(1.0);
        // Rounding in the running sum must not leave the gain a hair below unity forever
        // (that would keep every later sample from being bit-exact).
        let smooth = if smooth > 1.0 - 1e-6 { 1.0 } else { smooth };

        // Release with hold and program-dependent recovery.
        self.sustain +=
            ((if self.gain < 0.97 { 1.0 } else { 0.0 }) - self.sustain) * self.sustain_coef;
        if smooth <= self.gain {
            self.gain = smooth;
            self.hold = self.hold_samples;
        } else if self.hold > 0 {
            self.hold -= 1;
        } else {
            self.gain += (smooth - self.gain) * (self.release_coef / (1.0 + 2.0 * self.sustain));
            // The release approaches unity asymptotically: land on it exactly.
            if smooth == 1.0 && self.gain > 1.0 - 1e-6 {
                self.gain = 1.0;
            }
        }

        let g = self.gain;
        if g < self.min_gain_since_read {
            self.min_gain_since_read = g;
        }
        let pos = self.audio_pos;
        for (line, x) in self.audio.iter_mut().zip(frame.iter_mut()) {
            let delayed = line[pos];
            line[pos] = *x;
            *x = delayed * g;
        }
        self.audio_pos = if pos + 1 == self.latency_samples {
            0
        } else {
            pos + 1
        };
    }

    /// True while the limiter applies no gain at all (its output is its delayed input, exactly).
    pub fn is_unity(&self) -> bool {
        self.gain == 1.0
    }

    pub fn reset(&mut self) {
        self.detectors.iter_mut().for_each(|d| d.reset());
        self.audio
            .iter_mut()
            .for_each(|a| a.iter_mut().for_each(|v| *v = 0.0));
        self.req.iter_mut().for_each(|v| *v = 1.0);
        self.boxv.iter_mut().for_each(|v| *v = 1.0);
        self.box_sum = (self.l + 1) as f64;
        self.dq_head = 0;
        self.dq_tail = 0;
        self.req_count = 0;
        self.gain = 1.0;
        self.audio_pos = 0;
        self.hold = 0;
        self.sustain = 0.0;
    }
}
