//! Offline band-limited resampler (Kaiser-windowed sinc).
//! Used to upsample 44.1/48 kHz tracks by an integer factor (exact polyphase
//! coefficients in 64-bit float), and when the output device cannot run at a
//! track's own rate (table-driven, any ratio). The app reports either honestly.

const ZERO_CROSSINGS: usize = 32;
const PHASES: usize = 512;
const BETA: f64 = 9.0;

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    for k in 1..40 {
        let t = x / (2.0 * k as f64);
        term *= t * t;
        sum += term;
    }
    sum
}

fn kaiser_sinc(t: f64, cutoff: f64, half: f64, i0b: f64) -> f64 {
    if t.abs() >= half {
        return 0.0;
    }
    let arg = std::f64::consts::PI * t * cutoff;
    let sinc = if t == 0.0 { 1.0 } else { arg.sin() / arg };
    let r = t / half;
    cutoff * sinc * bessel_i0(BETA * (1.0 - r * r).max(0.0).sqrt()) / i0b
}

/// Polyphase coefficients for integer-factor upsampling: the same Kaiser-windowed sinc as
/// `resample_f64`, exact (no table interpolation). Returns (k, phases): output n·l + p sits at
/// input position n + p/l and uses inputs n-k+1 ..= n+k.
pub(crate) fn polyphase(l: usize) -> (usize, Vec<Vec<f64>>) {
    let cutoff = 0.97; // relative to the input Nyquist
    let half = ZERO_CROSSINGS as f64 / cutoff;
    let k = half.ceil() as usize; // taps on each side
    let i0b = bessel_i0(BETA);
    let phases = (0..l)
        .map(|p| {
            (0..2 * k)
                .map(|j| {
                    let i_off = j as f64 - (k as f64 - 1.0);
                    kaiser_sinc(p as f64 / l as f64 - i_off, cutoff, half, i0b)
                })
                .collect()
        })
        .collect();
    (k, phases)
}

/// Integer-factor upsampling of a whole channel (44.1 -> 88.2 kHz, 48 -> 96 kHz ...) in 64-bit float.
fn upsample_int_f64(x: &[f64], l: usize) -> Vec<f64> {
    let (k, phases) = polyphase(l);
    let mut padded = vec![0.0f64; x.len() + 2 * k];
    padded[k..k + x.len()].copy_from_slice(x);
    let mut out = vec![0.0f64; x.len() * l];
    // Split the work across cores (a 4-minute track takes well under a second).
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .clamp(1, 16);
    let per = x.len().div_ceil(threads).max(1);
    std::thread::scope(|scope| {
        for (chunk_idx, out_chunk) in out.chunks_mut(per * l).enumerate() {
            let padded = &padded;
            let phases = &phases;
            scope.spawn(move || {
                let n0 = chunk_idx * per;
                for (j, frame) in out_chunk.chunks_mut(l).enumerate() {
                    let n = n0 + j;
                    // inputs n-k+1 ..= n+k live at padded[n+1 ..= n+2k]
                    let win = &padded[n + 1..n + 1 + 2 * k];
                    for (o, c) in frame.iter_mut().zip(phases.iter()) {
                        let mut acc = 0.0f64;
                        for (a, b) in win.iter().zip(c) {
                            acc += a * b;
                        }
                        *o = acc;
                    }
                }
            });
        }
    });
    out
}

/// Resample one 64-bit float channel from `from` Hz to `to` Hz.
pub fn resample_f64(x: &[f64], from: u32, to: u32) -> Vec<f64> {
    if from == to || x.is_empty() {
        return x.to_vec();
    }
    if to > from && to % from == 0 && to / from <= 8 {
        return upsample_int_f64(x, (to / from) as usize);
    }
    let ratio = to as f64 / from as f64;
    // Cutoff at the lower Nyquist (with a little guard band) so downsampling cannot alias.
    let cutoff = ratio.min(1.0) * 0.97;
    let half = ZERO_CROSSINGS as f64 / cutoff; // filter half-width in input samples
    let taps = (2.0 * half).ceil() as usize + 2;
    // Table of the continuous kernel at PHASES points per input sample, over [0, half].
    let table_len = (half * PHASES as f64).ceil() as usize + 2;
    let i0b = bessel_i0(BETA);
    let table: Vec<f64> = (0..table_len)
        .map(|j| {
            let t = j as f64 / PHASES as f64; // distance in input samples
            if t >= half {
                return 0.0;
            }
            let arg = std::f64::consts::PI * t * cutoff;
            let sinc = if t == 0.0 { 1.0 } else { arg.sin() / arg };
            let r = t / half;
            cutoff * sinc * bessel_i0(BETA * (1.0 - r * r).max(0.0).sqrt()) / i0b
        })
        .collect();
    let kernel = |d: f64| -> f64 {
        let p = d.abs() * PHASES as f64;
        let i = p as usize;
        if i + 1 >= table_len {
            return 0.0;
        }
        let f = p - i as f64;
        table[i] + (table[i + 1] - table[i]) * f
    };
    let out_len = (x.len() as f64 * ratio).round() as usize;
    let n = x.len() as i64;
    let mut out = vec![0.0f64; out_len];
    for (k, o) in out.iter_mut().enumerate() {
        let center = k as f64 / ratio; // position in input samples
        let first = (center - half).ceil() as i64;
        let mut acc = 0.0f64;
        for i in first..first + taps as i64 {
            if i < 0 || i >= n {
                continue;
            }
            acc += x[i as usize] * kernel(center - i as f64);
        }
        *o = acc;
    }
    out
}

/// Resample one 32-bit float channel from `from` Hz to `to` Hz.
pub fn resample(x: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || x.is_empty() {
        return x.to_vec();
    }
    let src: Vec<f64> = x.iter().map(|&v| f64::from(v)).collect();
    resample_f64(&src, from, to).into_iter().map(|v| v as f32).collect()
}

/// Real-time integer-factor upsampler for the output stream (44.1 kHz -> 88.2/176.4/352.8 kHz ...).
/// Same filter as the offline path; delays the signal by `latency()` input samples. Never
/// allocates after construction, and accumulates in 64-bit float.
pub struct StreamUpsampler {
    l: usize,
    k: usize,
    phases: Vec<f64>,
    buf: Vec<f64>,
    max_in: usize,
}

impl StreamUpsampler {
    pub fn new(l: usize, max_in: usize) -> Self {
        let l = l.max(1);
        let (k, phases) = polyphase(l);
        StreamUpsampler { l, k, phases: phases.concat(), buf: vec![0.0; 2 * k + max_in], max_in }
    }

    pub fn factor(&self) -> usize {
        self.l
    }

    /// Input samples of delay added by the filter.
    pub fn latency(&self) -> usize {
        self.k
    }

    #[inline]
    fn process_buf(&mut self, m: usize, mut write: impl FnMut(usize, f64)) {
        let k2 = 2 * self.k;
        for i in 0..m {
            // window ends at the newest sample, buf[k2 + i]: centred on input i - k
            let win = &self.buf[i + 1..i + 1 + k2];
            for p in 0..self.l {
                let c = &self.phases[p * k2..(p + 1) * k2];
                let mut acc = 0.0f64;
                for (a, b) in win.iter().zip(c) {
                    acc += a * b;
                }
                write(i * self.l + p, acc);
            }
        }
        self.buf.copy_within(m..m + k2, 0);
    }

    /// Upsample 64-bit float `input` (at most `max_in` samples) into `out`, which must hold
    /// `input.len() * factor()`.
    pub fn process_f64(&mut self, input: &[f64], out: &mut [f64]) {
        let m = input.len().min(self.max_in);
        let k2 = 2 * self.k;
        self.buf[k2..k2 + m].copy_from_slice(&input[..m]);
        self.process_buf(m, |idx, v| out[idx] = v);
    }

    /// Upsample 32-bit float `input` (at most `max_in` samples) into `out`, which must hold
    /// `input.len() * factor()`.
    pub fn process(&mut self, input: &[f32], out: &mut [f32]) {
        let m = input.len().min(self.max_in);
        let k2 = 2 * self.k;
        for (dst, &src) in self.buf[k2..k2 + m].iter_mut().zip(&input[..m]) {
            *dst = f64::from(src);
        }
        self.process_buf(m, |idx, v| out[idx] = v as f32);
    }
}
