//! Band-limited resampler (Kaiser-windowed sinc, 64-bit float), designed to a high-end target:
//!
//! - passband flat to within ±0.00001 dB up to 90.7 % of the (lower) Nyquist frequency
//!   (20 kHz for 44.1 kHz material, 21.8 kHz for 48 kHz);
//! - at least 150 dB of attenuation from Nyquist itself upwards (measured: about 163 dB), so
//!   there are no images or aliases above the noise floor of a 24-bit signal;
//! - linear phase.
//!
//! Integer-factor upsampling (44.1 -> 88.2/176.4/352.8 kHz ...) uses exact polyphase
//! coefficients (256 taps per phase, each phase normalized to unity DC gain). Other ratios
//! (only when the output device cannot run a track's rate) use the same kernel from a dense
//! table with 4-point Lagrange interpolation. The app reports either honestly.

/// Passband edge as a fraction of the lower Nyquist frequency (20 kHz at 44.1 kHz).
pub const PASS_EDGE: f64 = 20_000.0 / 22_050.0;
/// Stopband edge as a fraction of the lower Nyquist frequency: fully attenuated from Nyquist on.
pub const STOP_EDGE: f64 = 1.0;
/// -6 dB point of the kernel, halfway through the transition band.
const CUTOFF: f64 = 0.5 * (PASS_EDGE + STOP_EDGE);
/// Filter half-length in input samples (integer upsampling: 2 × this many taps per phase).
pub const HALF_TAPS: usize = 128;
/// Kaiser window shape: about 163 dB of stopband attenuation with the length above.
const BETA: f64 = 17.0;
/// Kernel table resolution for arbitrary ratios, in points per zero crossing.
const TABLE_RES: usize = 1024;

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    for k in 1..60 {
        let t = x / (2.0 * k as f64);
        term *= t * t;
        sum += term;
        if term < sum * 1e-18 {
            break;
        }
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

/// Polyphase coefficients for integer-factor upsampling, exact (no table interpolation).
/// Returns (k, phases): output n·l + p sits at input position n + p/l and uses inputs
/// n-k+1 ..= n+k. Every phase is normalized to unity gain at DC, so no phase-dependent gain
/// error can create images at multiples of the input rate.
pub(crate) fn polyphase(l: usize) -> (usize, Vec<Vec<f64>>) {
    let k = HALF_TAPS;
    let half = k as f64;
    let i0b = bessel_i0(BETA);
    let phases = (0..l)
        .map(|p| {
            let mut h: Vec<f64> = (0..2 * k)
                .map(|j| {
                    let i_off = j as f64 - (k as f64 - 1.0);
                    kaiser_sinc(p as f64 / l as f64 - i_off, CUTOFF, half, i0b)
                })
                .collect();
            let sum: f64 = h.iter().sum();
            if sum != 0.0 {
                for v in &mut h {
                    *v /= sum;
                }
            }
            h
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

/// The kernel `sinc(π u)·kaiser(u / zc)` sampled at `TABLE_RES` points per zero crossing, `u ≥ 0`.
fn kernel_table(zc: f64) -> Vec<f64> {
    let i0b = bessel_i0(BETA);
    let n = (zc * TABLE_RES as f64).ceil() as usize + 4;
    (0..n)
        .map(|j| {
            let u = j as f64 / TABLE_RES as f64;
            if u >= zc {
                return 0.0;
            }
            let arg = std::f64::consts::PI * u;
            let sinc = if u == 0.0 { 1.0 } else { arg.sin() / arg };
            let r = u / zc;
            sinc * bessel_i0(BETA * (1.0 - r * r).max(0.0).sqrt()) / i0b
        })
        .collect()
}

/// Kernel value at `u` zero crossings from the centre: 4-point Lagrange interpolation in the
/// table (interpolation error far below the filter's own stopband).
#[inline]
fn table_kernel(table: &[f64], u: f64) -> f64 {
    let p = u.abs() * TABLE_RES as f64;
    let i = p as usize;
    if i + 2 >= table.len() {
        return 0.0;
    }
    let f = p - i as f64;
    let ym1 = if i == 0 { table[1] } else { table[i - 1] }; // the kernel is even
    let (y0, y1, y2) = (table[i], table[i + 1], table[i + 2]);
    let c0 = -f * (f - 1.0) * (f - 2.0) / 6.0;
    let c1 = (f + 1.0) * (f - 1.0) * (f - 2.0) / 2.0;
    let c2 = -(f + 1.0) * f * (f - 2.0) / 2.0;
    let c3 = (f + 1.0) * f * (f - 1.0) / 6.0;
    ym1 * c0 + y0 * c1 + y1 * c2 + y2 * c3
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
    // The filter is designed at the lower Nyquist, so downsampling cannot alias either.
    let scale = ratio.min(1.0);
    let cutoff = CUTOFF * scale; // relative to the input Nyquist
    let half = HALF_TAPS as f64 / scale; // filter half-width in input samples
    let zc = HALF_TAPS as f64 * CUTOFF; // zero crossings on each side
    let taps = (2.0 * half).ceil() as usize + 2;
    let table = kernel_table(zc);
    let out_len = (x.len() as f64 * ratio).round() as usize;
    let n = x.len() as i64;
    let mut out = vec![0.0f64; out_len];
    let threads = std::thread::available_parallelism()
        .map_or(1, |t| t.get())
        .clamp(1, 16);
    let per = out_len.div_ceil(threads).max(1);
    std::thread::scope(|scope| {
        for (chunk_idx, chunk) in out.chunks_mut(per).enumerate() {
            let table = &table;
            scope.spawn(move || {
                for (j, o) in chunk.iter_mut().enumerate() {
                    let k = chunk_idx * per + j;
                    let center = k as f64 / ratio; // position in input samples
                    let first = (center - half).ceil() as i64;
                    let mut acc = 0.0f64;
                    for i in first.max(0)..(first + taps as i64).min(n) {
                        acc += x[i as usize] * table_kernel(table, (center - i as f64) * cutoff);
                    }
                    *o = acc * cutoff;
                }
            });
        }
    });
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
