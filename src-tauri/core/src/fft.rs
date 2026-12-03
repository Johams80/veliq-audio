//! In-place iterative radix-2 complex FFT. Twiddles and the bit-reversal table
//! are precomputed; `forward`/`inverse` never allocate (safe on the audio thread).

pub struct Fft {
    pub size: usize,
    cos: Vec<f64>,
    sin: Vec<f64>,
    rev: Vec<u32>,
}

impl Fft {
    pub fn new(size: usize) -> Self {
        assert!(
            size >= 2 && size.is_power_of_two(),
            "FFT size must be a power of two >= 2"
        );
        let half = size / 2;
        let mut cos = vec![0.0; half];
        let mut sin = vec![0.0; half];
        for i in 0..half {
            let a = 2.0 * std::f64::consts::PI * i as f64 / size as f64;
            cos[i] = a.cos();
            sin[i] = a.sin();
        }
        let bits = size.trailing_zeros();
        let rev = (0..size as u32)
            .map(|i| i.reverse_bits() >> (32 - bits))
            .collect();
        Fft {
            size,
            cos,
            sin,
            rev,
        }
    }

    /// X[k] = sum x[n] e^(-j 2 pi k n / N)
    pub fn forward(&self, re: &mut [f64], im: &mut [f64]) {
        self.transform(re, im, -1.0);
    }

    /// Inverse transform including the 1/N scale.
    pub fn inverse(&self, re: &mut [f64], im: &mut [f64]) {
        self.transform(re, im, 1.0);
        let s = 1.0 / self.size as f64;
        for i in 0..self.size {
            re[i] *= s;
            im[i] *= s;
        }
    }

    fn transform(&self, re: &mut [f64], im: &mut [f64], sign: f64) {
        let n = self.size;
        for i in 0..n {
            let j = self.rev[i] as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut len = 2;
        while len <= n {
            let half = len / 2;
            let step = n / len;
            let mut start = 0;
            while start < n {
                for k in 0..half {
                    let tw = k * step;
                    let wr = self.cos[tw];
                    let wi = sign * self.sin[tw];
                    let a = start + k;
                    let b = a + half;
                    let xr = re[b] * wr - im[b] * wi;
                    let xi = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - xr;
                    im[b] = im[a] - xi;
                    re[a] += xr;
                    im[a] += xi;
                }
                start += len;
            }
            len <<= 1;
        }
    }
}
