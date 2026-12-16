//! Allocation-free uniform partitioned stereo FIR convolution (128-sample hop).
use std::f64::consts::PI;

pub const PARTITION: usize = 128;
const FFT: usize = PARTITION * 2;
pub const MAX_IR: usize = 16_384;
const MAX_PARTS: usize = MAX_IR / PARTITION;

#[derive(Clone, Debug)]
pub struct PreparedImpulse {
    parts: usize,
    lr: Vec<f32>, li: Vec<f32>, rr: Vec<f32>, ri: Vec<f32>,
}

fn transform(re: &mut [f64], im: &mut [f64], inverse: bool) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 { j ^= bit; bit >>= 1; }
        j ^= bit;
        if i < j { re.swap(i, j); im.swap(i, j); }
    }
    let mut len = 2;
    while len <= n {
        let half = len / 2;
        for start in (0..n).step_by(len) {
            for k in 0..half {
                let angle = 2.0 * PI * k as f64 / len as f64 * if inverse { 1.0 } else { -1.0 };
                let (s, c) = angle.sin_cos();
                let a = start + k; let b = a + half;
                let xr = re[b] * c - im[b] * s; let xi = re[b] * s + im[b] * c;
                re[b] = re[a] - xr; im[b] = im[a] - xi;
                re[a] += xr; im[a] += xi;
            }
        }
        len <<= 1;
    }
    if inverse { let scale = 1.0 / n as f64; for i in 0..n { re[i] *= scale; im[i] *= scale; } }
}

fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to { return input.to_vec(); }
    let len = ((input.len() as f64 * to as f64 / from as f64).round() as usize).clamp(1, MAX_IR);
    let cutoff = (to as f64 / from as f64).min(1.0);
    let mut out = vec![0.0; len];
    for (i, dst) in out.iter_mut().enumerate() {
        let x = i as f64 * from as f64 / to as f64;
        let center = x.floor() as isize;
        let mut sum = 0.0; let mut weight = 0.0;
        for j in -15isize..=16 {
            let at = center + j;
            if at < 0 || at >= input.len() as isize { continue; }
            let d = (x - at as f64) * cutoff;
            let sinc = if d.abs() < 1e-9 { 1.0 } else { (PI * d).sin() / (PI * d) };
            let window = 0.5 + 0.5 * (PI * (x - at as f64) / 16.0).cos();
            let w = cutoff * sinc * window.max(0.0);
            sum += input[at as usize] as f64 * w; weight += w;
        }
        *dst = if weight != 0.0 { (sum / weight) as f32 } else { 0.0 };
    }
    out
}

impl PreparedImpulse {
    pub fn new(left: &[f32], right: &[f32], source_rate: u32, target_rate: u32) -> Result<Self, String> {
        if left.is_empty() || right.is_empty() || left.len() > MAX_IR || right.len() > MAX_IR { return Err("Impulse response length is invalid".into()); }
        if !(8_000..=384_000).contains(&source_rate) || !(8_000..=384_000).contains(&target_rate) { return Err("Impulse sample rate is out of range".into()); }
        let l = resample(left, source_rate, target_rate); let r = resample(right, source_rate, target_rate);
        let parts = l.len().max(r.len()).div_ceil(PARTITION);
        if parts > MAX_PARTS { return Err("Impulse response is too long after resampling".into()); }
        let mut k = Self { parts, lr: vec![0.0; parts * FFT], li: vec![0.0; parts * FFT], rr: vec![0.0; parts * FFT], ri: vec![0.0; parts * FFT] };
        let mut re = vec![0.0; FFT]; let mut im = vec![0.0; FFT];
        for (src, kr, ki) in [(&l, &mut k.lr, &mut k.li), (&r, &mut k.rr, &mut k.ri)] {
            for p in 0..parts {
                re.fill(0.0); im.fill(0.0);
                for i in 0..PARTITION { if let Some(v) = src.get(p * PARTITION + i) { re[i] = *v as f64; } }
                transform(&mut re, &mut im, false);
                for i in 0..FFT { kr[p * FFT + i] = re[i] as f32; ki[p * FFT + i] = im[i] as f32; }
            }
        }
        Ok(k)
    }
}

pub struct Convolver {
    kernel: Option<PreparedImpulse>, parts: usize,
    in_l: [f64; PARTITION], in_r: [f64; PARTITION], out_l: [f64; PARTITION], out_r: [f64; PARTITION],
    dry_l: [f64; PARTITION], dry_r: [f64; PARTITION], overlap_l: [f64; PARTITION], overlap_r: [f64; PARTITION],
    xl_re: Vec<f32>, xl_im: Vec<f32>, xr_re: Vec<f32>, xr_im: Vec<f32>,
    work_re: [f64; FFT], work_im: [f64; FFT], history: usize, pos: usize, out_pos: usize,
    wet: f64, target: f64, wet_step: f64,
}

impl Convolver {
    pub fn new(sample_rate: f64) -> Self {
        Self { kernel: None, parts: 0, in_l: [0.0; PARTITION], in_r: [0.0; PARTITION], out_l: [0.0; PARTITION], out_r: [0.0; PARTITION], dry_l: [0.0; PARTITION], dry_r: [0.0; PARTITION], overlap_l: [0.0; PARTITION], overlap_r: [0.0; PARTITION], xl_re: vec![0.0; MAX_PARTS * FFT], xl_im: vec![0.0; MAX_PARTS * FFT], xr_re: vec![0.0; MAX_PARTS * FFT], xr_im: vec![0.0; MAX_PARTS * FFT], work_re: [0.0; FFT], work_im: [0.0; FFT], history: 0, pos: 0, out_pos: 0, wet: 1.0, target: 1.0, wet_step: 1.0 / (sample_rate * 0.02).round().max(1.0) }
    }
    pub fn set_kernel(&mut self, kernel: Option<PreparedImpulse>, wet: f64) {
        self.kernel = kernel; self.parts = self.kernel.as_ref().map_or(0, |k| k.parts); self.target = wet.clamp(0.0, 1.0); self.wet = 0.0; self.reset();
    }
    pub fn set_wet(&mut self, wet: f64) { self.target = wet.clamp(0.0, 1.0); }
    pub fn reset(&mut self) {
        self.in_l.fill(0.0); self.in_r.fill(0.0); self.out_l.fill(0.0); self.out_r.fill(0.0); self.dry_l.fill(0.0); self.dry_r.fill(0.0); self.overlap_l.fill(0.0); self.overlap_r.fill(0.0);
        self.xl_re.fill(0.0); self.xl_im.fill(0.0); self.xr_re.fill(0.0); self.xr_im.fill(0.0); self.history = 0; self.pos = 0; self.out_pos = 0;
    }
    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        let i = self.pos; let o = self.out_pos;
        let dl = self.dry_l[o]; let dr = self.dry_r[o]; let wl = self.out_l[o]; let wr = self.out_r[o];
        self.dry_l[i] = l; self.dry_r[i] = r; self.in_l[i] = l; self.in_r[i] = r;
        self.out_pos = (o + 1) % PARTITION; self.pos = (i + 1) % PARTITION;
        if self.pos == 0 && self.kernel.is_some() { self.process_block(); }
        if self.wet < self.target { self.wet = (self.wet + self.wet_step).min(self.target); } else if self.wet > self.target { self.wet = (self.wet - self.wet_step).max(self.target); }
        (dl * (1.0 - self.wet) + wl * self.wet, dr * (1.0 - self.wet) + wr * self.wet)
    }
    fn channel(work_re: &mut [f64; FFT], work_im: &mut [f64; FFT], history: usize, parts: usize, input: &[f64; PARTITION], xr: &mut [f32], xi: &mut [f32], hr: &[f32], hi: &[f32], overlap: &mut [f64; PARTITION], output: &mut [f64; PARTITION]) {
        work_re.fill(0.0); work_im.fill(0.0);
        work_re[..PARTITION].copy_from_slice(input); transform(work_re, work_im, false);
        let n = history * FFT;
        for k in 0..FFT { xr[n + k] = work_re[k] as f32; xi[n + k] = work_im[k] as f32; }
        work_re.fill(0.0); work_im.fill(0.0);
        for p in 0..parts {
            let xo = ((history + MAX_PARTS - p) % MAX_PARTS) * FFT; let ho = p * FFT;
            for k in 0..FFT {
                let a = xr[xo + k] as f64; let b = xi[xo + k] as f64; let c = hr[ho + k] as f64; let d = hi[ho + k] as f64;
                work_re[k] += a * c - b * d; work_im[k] += a * d + b * c;
            }
        }
        transform(work_re, work_im, true);
        for i in 0..PARTITION { output[i] = work_re[i] + overlap[i]; overlap[i] = work_re[i + PARTITION]; }
    }
    fn process_block(&mut self) {
        let kernel = self.kernel.as_ref().unwrap();
        // Split borrows for the two independent channel engines.
        let (xlr, xli, xrr, xri) = (&mut self.xl_re, &mut self.xl_im, &mut self.xr_re, &mut self.xr_im);
        let (ol, or) = (&mut self.overlap_l, &mut self.overlap_r);
        let (outl, outr) = (&mut self.out_l, &mut self.out_r);
        let (inl, inr) = (&self.in_l, &self.in_r);
        let (klr, kli, krr, kri) = (&kernel.lr, &kernel.li, &kernel.rr, &kernel.ri);
        Self::channel(&mut self.work_re, &mut self.work_im, self.history, self.parts, inl, xlr, xli, klr, kli, ol, outl);
        Self::channel(&mut self.work_re, &mut self.work_im, self.history, self.parts, inr, xrr, xri, krr, kri, or, outr);
        self.history = (self.history + 1) % MAX_PARTS;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_impulse_is_delayed_by_one_hop() {
        let kernel = PreparedImpulse::new(&[1.0], &[1.0], 48_000, 48_000).unwrap();
        let mut c = Convolver::new(48_000.0);
        c.set_kernel(Some(kernel), 1.0);
        for i in 0..1600 {
            let x = if i == 1200 { 1.0 } else { 0.0 };
            let at = c.process(x, x);
            if i == 1200 + PARTITION - 1 {
                assert!(at.0.abs() < 1e-6);
            }
            if i == 1200 + PARTITION {
                assert!((at.0 - 1.0).abs() < 1e-4);
            }
        }
    }

    #[test]
    fn partitions_and_stereo_channels_remain_independent() {
        let mut l = vec![0.0; PARTITION + 1]; let mut r = l.clone();
        l[0] = 1.0; l[PARTITION] = 0.5; r[0] = 0.25; r[PARTITION] = -0.5;
        let kernel = PreparedImpulse::new(&l, &r, 48_000, 48_000).unwrap();
        let mut c = Convolver::new(48_000.0);
        c.set_kernel(Some(kernel), 1.0);
        let mut first = (0.0, 0.0); let mut second = (0.0, 0.0);
        for i in 0..1600 {
            let x = if i == 1200 { 1.0 } else { 0.0 };
            let y = c.process(x, x);
            if i == 1200 + PARTITION { first = y; }
            if i == 1200 + PARTITION * 2 { second = y; }
        }
        assert!((first.0 - 1.0).abs() < 1e-4);
        assert!((first.1 - 0.25).abs() < 1e-4);
        assert!((second.0 - 0.5).abs() < 1e-4);
        assert!((second.1 + 0.5).abs() < 1e-4);
    }
}
