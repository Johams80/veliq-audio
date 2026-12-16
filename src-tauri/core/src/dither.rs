//! Final requantization to the hardware's integer word length, with TPDF dither.
//!
//! When every sample of a buffer is already a value of the target word length (an untouched
//! source at that depth or lower, or digital silence) the buffer passes through unchanged, so
//! bit-perfect playback stays bit-perfect. As soon as anything has changed the signal (volume,
//! tone, EQ, normalize, upsampling, a source deeper than the hardware), the whole buffer is
//! rounded to the target depth with triangular (TPDF) dither of ±1 LSB: the rounding error then
//! becomes a constant, signal-independent noise floor instead of distortion.
//!
//! Signals far below one LSB (a muted or faded-out output) become exact digital silence rather
//! than dither noise.

/// A buffer whose peak stays below this fraction of one LSB is written as digital silence.
const SILENCE_LSB: f64 = 0.25;

pub struct Dither {
    bits: u32,
    scale: f64,
    inv: f64,
    min: f64,
    max: f64,
    state: u64,
}

impl Dither {
    /// Dither for an integer word length of `bits` (8..=32).
    pub fn new(bits: u32) -> Self {
        let bits = bits.clamp(8, 32);
        let scale = (1u64 << (bits - 1)) as f64;
        Dither {
            bits,
            scale,
            inv: 1.0 / scale,
            min: -scale,
            max: scale - 1.0,
            state: 0x9E37_79B9_7F4A_7C15,
        }
    }

    pub fn bits(&self) -> u32 {
        self.bits
    }

    /// Uniform in [0, 1) (xorshift64*; real-time safe, no allocation, no locks).
    #[inline]
    fn uniform(&mut self) -> f64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        (x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 * (1.0 / (1u64 << 53) as f64)
    }

    /// True when every sample is exactly representable at the target word length.
    pub fn is_exact(&self, buf: &[f64]) -> bool {
        buf.iter().all(|&x| {
            let v = x * self.scale; // power of two: exact
            v == v.round() && v >= self.min && v <= self.max
        })
    }

    /// Requantize `buf` in place. Returns true when dither was applied, false when the buffer
    /// was already exact (left untouched) or below the silence threshold (zeroed).
    pub fn process(&mut self, buf: &mut [f64]) -> bool {
        if self.is_exact(buf) {
            return false;
        }
        let peak = buf.iter().fold(0.0f64, |m, &x| m.max(x.abs()));
        if peak * self.scale < SILENCE_LSB {
            buf.fill(0.0);
            return false;
        }
        for x in buf.iter_mut() {
            let tpdf = self.uniform() - self.uniform(); // triangular on (-1, 1) LSB
            let q = (*x * self.scale + tpdf).round().clamp(self.min, self.max);
            *x = q * self.inv;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_buffers_pass_through_untouched() {
        let mut d = Dither::new(24);
        // 16-bit and 24-bit sample values, full scale included
        let mut buf: Vec<f64> = (0..4096).map(|i| ((i as i64 * 7919) % 65_536 - 32_768) as f64 / 32_768.0).collect();
        buf.push(-1.0);
        buf.push(8_388_607.0 / 8_388_608.0);
        let before = buf.clone();
        assert!(!d.process(&mut buf));
        assert_eq!(buf, before);
        let mut silence = vec![0.0; 512];
        assert!(!d.process(&mut silence));
        assert!(silence.iter().all(|&v| v == 0.0));
    }

    #[test]
    fn processed_buffers_land_on_the_grid_with_tpdf_statistics() {
        let mut d = Dither::new(16);
        let n = 200_000;
        let src: Vec<f64> = (0..n).map(|i| 0.3 * (i as f64 * 0.001_234).sin()).collect();
        let mut buf = src.clone();
        assert!(d.process(&mut buf));
        let lsb = 1.0 / 32_768.0;
        let (mut sum, mut sq) = (0.0, 0.0);
        for (y, x) in buf.iter().zip(&src) {
            let v = y / lsb;
            assert_eq!(v, v.round(), "on the 16-bit grid");
            let e = (y - x) / lsb;
            assert!(e.abs() <= 1.5, "error {e} LSB");
            sum += e;
            sq += e * e;
        }
        let mean = sum / n as f64;
        let var = sq / n as f64;
        assert!(mean.abs() < 0.01, "mean error {mean} LSB");
        // rounding (1/12) + TPDF (1/6) = 1/4 LSB²
        assert!((var - 0.25).abs() < 0.01, "error power {var} LSB²");
    }

    #[test]
    fn far_below_one_lsb_becomes_digital_silence() {
        let mut d = Dither::new(24);
        let mut buf = vec![1e-12; 256];
        assert!(!d.process(&mut buf));
        assert!(buf.iter().all(|&v| v == 0.0));
    }

    #[test]
    fn deeper_sources_are_dithered_down() {
        let mut d = Dither::new(16);
        let mut buf = vec![0.5 + 1.0 / 8_388_608.0; 64]; // a 24-bit value, not a 16-bit one
        assert!(d.process(&mut buf));
        assert!(buf.iter().all(|&v| (v * 32_768.0).fract() == 0.0));
    }
}
