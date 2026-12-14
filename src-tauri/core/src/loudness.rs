//! ITU-R BS.1770-4 loudness (integrated, gated), EBU Tech 3342 loudness range,
//! sample/true peak, RMS, crest factor, and the fast pre-playback scan.

use crate::oversampler::measure_true_peak_f64;
use crate::units::{gain_to_db, power_to_db};

#[derive(Clone, Copy, Debug, Default)]
pub struct LoudnessReport {
    pub integrated_lufs: f64,
    pub loudness_range_lu: f64,
    pub sample_peak_dbfs: f64,
    pub true_peak_dbtp: f64,
    pub rms_dbfs: f64,
    pub crest_factor_db: f64,
    pub duration_sec: f64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct QuickScan {
    pub true_peak_dbtp: f64,
    pub integrated_lufs: f64,
    pub sample_peak_dbfs: f64,
    /// Samples at full scale in runs of >= 3 (hard clipping in the source).
    pub clipped_samples: u64,
    pub clip_events: u64,
    pub duration_sec: f64,
}

#[derive(Clone, Copy)]
struct Bq {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

/// K-weighting for any sample rate (BS.1770 analog prototypes, bilinear).
fn k_weighting(fs: f64) -> (Bq, Bq) {
    let f0 = 1681.974450955533;
    let g = 3.999843853973347;
    let q = 0.7071752369554196;
    let k = (std::f64::consts::PI * f0 / fs).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Bq {
        b0: (vh + vb * k / q + k * k) / a0,
        b1: 2.0 * (k * k - vh) / a0,
        b2: (vh - vb * k / q + k * k) / a0,
        a1: 2.0 * (k * k - 1.0) / a0,
        a2: (1.0 - k / q + k * k) / a0,
    };
    let f1 = 38.13547087602444;
    let q1 = 0.5003270373238773;
    let k1 = (std::f64::consts::PI * f1 / fs).tan();
    let d = 1.0 + k1 / q1 + k1 * k1;
    let hp = Bq {
        b0: 1.0,
        b1: -2.0,
        b2: 1.0,
        a1: 2.0 * (k1 * k1 - 1.0) / d,
        a2: (1.0 - k1 / q1 + k1 * k1) / d,
    };
    (shelf, hp)
}

fn channel_weight(i: usize, channels: usize) -> f64 {
    if channels == 6 {
        [1.0, 1.0, 1.0, 0.0, 1.41, 1.41][i]
    } else {
        1.0
    }
}

/// Keep only the longest window of weighted frame powers, plus one value per
/// completed analysis block for gating and percentiles.
fn block_powers(channels: &[&[f64]], fs: f64, include_range: bool) -> (Vec<f64>, Vec<f64>) {
    let length = channels.first().map_or(0, |channel| channel.len());
    let integrated_frames = (0.4 * fs).round() as usize;
    if integrated_frames == 0 || length < integrated_frames {
        return (Vec::new(), Vec::new());
    }

    let range_frames = (3.0 * fs).round() as usize;
    let include_range = include_range && length >= range_frames;
    let capacity = if include_range { range_frames } else { integrated_frames };
    let integrated_step = ((integrated_frames as f64 * 0.25).round() as usize).max(1);
    let range_step = ((range_frames as f64 * (0.1 / 3.0)).round() as usize).max(1);
    let mut integrated = Vec::with_capacity((length - integrated_frames) / integrated_step + 1);
    let mut range = Vec::new();
    let mut next_integrated = integrated_frames;
    let mut next_range = range_frames;
    let mut history = vec![0.0; capacity];
    let mut filters: Vec<_> = (0..channels.len()).map(|_| KWeightingFilter::new(fs)).collect();
    let weights: Vec<_> = (0..channels.len()).map(|i| channel_weight(i, channels.len())).collect();
    let (mut short_sum, mut long_sum) = (0.0, 0.0);
    for index in 0..length {
        let power = channels.iter().zip(&mut filters).zip(&weights).map(|((channel, filter), weight)| {
            let weighted = filter.tick(channel[index]);
            weight * weighted * weighted
        }).sum::<f64>();
        let slot = index % capacity;
        if index >= integrated_frames {
            short_sum -= history[(index - integrated_frames) % capacity];
        }
        short_sum += power;
        if include_range {
            long_sum += power - history[slot];
            if index + 1 == next_range {
                range.push(long_sum.max(0.0) / range_frames as f64);
                next_range += range_step;
            }
        }
        history[slot] = power;
        if index + 1 == next_integrated {
            integrated.push(short_sum.max(0.0) / integrated_frames as f64);
            next_integrated += integrated_step;
        }
    }
    (integrated, range)
}

fn lufs(power: f64) -> f64 {
    -0.691 + 10.0 * power.log10()
}

fn gated_mean_power(powers: &[f64], relative_gate_lu: f64) -> f64 {
    let abs: Vec<f64> = powers
        .iter()
        .copied()
        .filter(|&p| lufs(p) > -70.0)
        .collect();
    if abs.is_empty() {
        return 0.0;
    }
    let mean_abs = abs.iter().sum::<f64>() / abs.len() as f64;
    let gate = lufs(mean_abs) + relative_gate_lu;
    let rel: Vec<f64> = abs.into_iter().filter(|&p| lufs(p) > gate).collect();
    if rel.is_empty() {
        0.0
    } else {
        rel.iter().sum::<f64>() / rel.len() as f64
    }
}

fn to_f64_channels(channels_in: &[&[f32]]) -> Vec<Vec<f64>> {
    channels_in
        .iter()
        .map(|ch| ch.iter().map(|&v| f64::from(v)).collect())
        .collect()
}

pub fn analyze_loudness(channels_in: &[&[f32]], fs: f64) -> LoudnessReport {
    analyze_with_peak(channels_in, fs, None)
}

pub fn analyze_with_peak(channels_in: &[&[f32]], fs: f64, measured_peak: Option<f64>) -> LoudnessReport {
    let owned = to_f64_channels(channels_in);
    let refs: Vec<&[f64]> = owned.iter().map(Vec::as_slice).collect();
    analyze_with_peak_f64(&refs, fs, measured_peak)
}

pub fn analyze_loudness_f64(channels_in: &[&[f64]], fs: f64) -> LoudnessReport {
    analyze_with_peak_f64(channels_in, fs, None)
}

pub fn analyze_with_peak_f64(channels_in: &[&[f64]], fs: f64, measured_peak: Option<f64>) -> LoudnessReport {
    let channels = channels_in.len();
    let length = channels_in.first().map_or(0, |c| c.len());
    let (integrated, p3) = block_powers(channels_in, fs, true);
    let gated = gated_mean_power(&integrated, -10.0);
    let integrated_lufs = if gated > 0.0 {
        lufs(gated)
    } else {
        f64::NEG_INFINITY
    };

    let abs_lra: Vec<f64> = p3.iter().copied().filter(|&p| lufs(p) > -70.0).collect();
    let mut loudness_range_lu = 0.0;
    if abs_lra.len() > 1 {
        let mean = abs_lra.iter().sum::<f64>() / abs_lra.len() as f64;
        let gate = lufs(mean) - 20.0;
        let mut vals: Vec<f64> = abs_lra
            .iter()
            .map(|&p| lufs(p))
            .filter(|&v| v > gate)
            .collect();
        vals.sort_by(|a, b| a.partial_cmp(b).unwrap());
        if vals.len() > 1 {
            let pct =
                |q: f64| vals[((q * (vals.len() - 1) as f64).round() as usize).min(vals.len() - 1)];
            loudness_range_lu = pct(0.95) - pct(0.1);
        }
    }

    let (mut sample_peak, mut true_peak, mut sum_sq) = (0.0f64, 0.0f64, 0.0f64);
    for ch in channels_in {
        for &v in ch.iter() {
            let a = v.abs();
            if a > sample_peak {
                sample_peak = a;
            }
            sum_sq += v * v;
        }
        if measured_peak.is_none() {
            true_peak = true_peak.max(measure_true_peak_f64(ch, 4));
        }
    }
    let rms_dbfs = power_to_db(sum_sq / (length * channels).max(1) as f64);
    let sample_peak_dbfs = gain_to_db(sample_peak);
    LoudnessReport {
        integrated_lufs,
        loudness_range_lu,
        sample_peak_dbfs,
        true_peak_dbtp: measured_peak.unwrap_or_else(|| gain_to_db(true_peak.max(sample_peak))),
        rms_dbfs,
        crest_factor_db: sample_peak_dbfs - rms_dbfs,
        duration_sec: length as f64 / fs,
    }
}

/// Fast pre-playback scan: integrated loudness, sample peak, hard-clip runs.
pub fn quick_scan(channels_in: &[&[f32]], fs: f64) -> QuickScan {
    let owned = to_f64_channels(channels_in);
    let refs: Vec<&[f64]> = owned.iter().map(Vec::as_slice).collect();
    quick_scan_f64(&refs, fs)
}

/// Fast pre-playback scan on 64-bit float PCM.
pub fn quick_scan_f64(channels_in: &[&[f64]], fs: f64) -> QuickScan {
    let length = channels_in.first().map_or(0, |c| c.len());
    // Loudness blocks run on their own thread while the (internally parallel) true-peak scans run.
    let (gated, true_peak) = std::thread::scope(|s| {
        let loud = s.spawn(|| {
            let (integrated, _) = block_powers(channels_in, fs, false);
            gated_mean_power(&integrated, -10.0)
        });
        let tp = channels_in.iter().map(|ch| measure_true_peak_f64(ch, 4)).fold(0.0f64, f64::max);
        (loud.join().unwrap_or(0.0), tp)
    });
    let (mut peak, mut clipped, mut events) = (0.0f64, 0u64, 0u64);
    const FULL: f64 = 0.9999;
    for ch in channels_in {
        let mut run = 0u64;
        for &v in ch.iter() {
            let a = v.abs();
            if a > peak {
                peak = a;
            }
            if a >= FULL {
                run += 1;
            } else {
                if run >= 3 {
                    clipped += run;
                    events += 1;
                }
                run = 0;
            }
        }
        if run >= 3 {
            clipped += run;
            events += 1;
        }
    }
    QuickScan {
        integrated_lufs: if gated > 0.0 {
            lufs(gated)
        } else {
            f64::NEG_INFINITY
        },
        sample_peak_dbfs: gain_to_db(peak),
        true_peak_dbtp: gain_to_db(true_peak.max(peak)),
        clipped_samples: clipped,
        clip_events: events,
        duration_sec: length as f64 / fs,
    }
}

/// Min/max overview per channel in `buckets` columns: [min0, max0, min1, max1, ...].
pub fn waveform_peaks(channels: &[&[f32]], buckets: usize) -> Vec<Vec<f32>> {
    let owned = to_f64_channels(channels);
    let refs: Vec<&[f64]> = owned.iter().map(Vec::as_slice).collect();
    waveform_peaks_f64(&refs, buckets)
}

/// Min/max overview per 64-bit float channel in `buckets` columns: [min0, max0, min1, max1, ...].
pub fn waveform_peaks_f64(channels: &[&[f64]], buckets: usize) -> Vec<Vec<f32>> {
    channels
        .iter()
        .map(|ch| {
            let mut out = vec![0.0f32; buckets * 2];
            let per = ch.len() as f64 / buckets as f64;
            for b in 0..buckets {
                let s = (b as f64 * per).floor() as usize;
                let e = (((b + 1) as f64 * per).floor() as usize)
                    .max(s + 1)
                    .min(ch.len());
                let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
                for &v in &ch[s.min(ch.len())..e] {
                    lo = lo.min(v);
                    hi = hi.max(v);
                }
                out[2 * b] = if lo.is_finite() { lo as f32 } else { 0.0 };
                out[2 * b + 1] = if hi.is_finite() { hi as f32 } else { 0.0 };
            }
            out
        })
        .collect()
}

/// Streaming form of the same K-weighting used for the offline source scan.
pub struct KWeightingFilter {
    filters: [Bq; 2],
    state: [(f64, f64); 2],
}

impl KWeightingFilter {
    pub fn new(sample_rate: f64) -> Self {
        let (shelf, high_pass) = k_weighting(sample_rate);
        Self { filters: [shelf, high_pass], state: [(0.0, 0.0); 2] }
    }

    #[inline]
    pub fn tick(&mut self, mut input: f64) -> f64 {
        for (filter, (s1, s2)) in self.filters.iter().zip(self.state.iter_mut()) {
            let output = filter.b0 * input + *s1;
            *s1 = filter.b1 * input - filter.a1 * output + *s2;
            *s2 = filter.b2 * input - filter.a2 * output;
            input = output;
        }
        input
    }
}
