//! Polyphase FIR interpolator for true-peak (inter-sample) estimation, in the
//! spirit of ITU-R BS.1770-4 Annex 2 (4x oversampling, Kaiser-windowed sinc).
//! `push(x)` returns the max |value| of the sample `group_delay` samples ago
//! and the interpolated points between it and its predecessor.

pub struct TruePeakDetector {
    pub factor: usize,
    pub taps_per_phase: usize,
    pub group_delay: usize,
    phases: Vec<Vec<f64>>,
    hist: Vec<f64>,
    pos: usize,
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    for k in 1..32 {
        let t = x / (2.0 * k as f64);
        term *= t * t;
        sum += term;
    }
    sum
}

impl TruePeakDetector {
    pub fn new(factor: usize) -> Self {
        Self::with(factor, 24, 7.0)
    }

    pub fn with(factor: usize, taps_per_phase: usize, kaiser_beta: f64) -> Self {
        let total = factor * taps_per_phase;
        let center = (total / 2) as f64;
        let proto: Vec<f64> = (0..total)
            .map(|i| {
                let t = (i as f64 - center) / factor as f64;
                let sinc = if t == 0.0 {
                    1.0
                } else {
                    (std::f64::consts::PI * t).sin() / (std::f64::consts::PI * t)
                };
                let r = (i as f64 - center) / center;
                let w =
                    bessel_i0(kaiser_beta * (1.0 - r * r).max(0.0).sqrt()) / bessel_i0(kaiser_beta);
                sinc * w
            })
            .collect();
        let phases = (0..factor)
            .map(|p| {
                let mut ph: Vec<f64> = (0..taps_per_phase).map(|k| proto[k * factor + p]).collect();
                let sum: f64 = ph.iter().sum();
                ph.iter_mut().for_each(|v| *v /= sum); // unity DC gain per phase
                ph
            })
            .collect();
        TruePeakDetector {
            factor,
            taps_per_phase,
            group_delay: taps_per_phase / 2,
            phases,
            hist: vec![0.0; taps_per_phase * 2],
            pos: taps_per_phase - 1,
        }
    }

    #[inline]
    pub fn push(&mut self, x: f64) -> f64 {
        let t = self.taps_per_phase;
        self.pos = if self.pos + 1 == t { 0 } else { self.pos + 1 };
        self.hist[self.pos] = x;
        self.hist[self.pos + t] = x;
        let base = self.pos + 1;
        let w = &self.hist[base..base + t];
        let mut peak = w[self.group_delay].abs();
        for ph in self.phases.iter().skip(1) {
            let acc: f64 = ph.iter().zip(w).map(|(a, b)| a * b).sum();
            let a = acc.abs();
            if a > peak {
                peak = a;
            }
        }
        peak
    }

    pub fn reset(&mut self) {
        self.hist.iter_mut().for_each(|v| *v = 0.0);
        self.pos = self.taps_per_phase - 1;
    }
}

/// Offline true peak of a whole buffer (linear).
pub fn measure_true_peak(samples: &[f32], factor: usize) -> f64 {
    let mut det = TruePeakDetector::new(factor);
    let mut peak = 0.0f64;
    let flush = det.taps_per_phase;
    for i in 0..samples.len() + flush {
        let p = det.push(if i < samples.len() {
            samples[i] as f64
        } else {
            0.0
        });
        if p > peak {
            peak = p;
        }
    }
    peak
}

/// Offline true peak of a 64-bit float buffer (linear).
pub fn measure_true_peak_f64(samples: &[f64], factor: usize) -> f64 {
    let mut det = TruePeakDetector::new(factor);
    let mut peak = 0.0f64;
    let flush = det.taps_per_phase;
    for i in 0..samples.len() + flush {
        let p = det.push(if i < samples.len() {
            samples[i]
        } else {
            0.0
        });
        if p > peak {
            peak = p;
        }
    }
    peak
}
