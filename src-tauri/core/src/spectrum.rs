//! Streaming analysis-only STFT for the spectrogram: one column of N/2+1
//! magnitudes in dBFS (a full-scale sine reads 0 dB in its bin) every `hop`
//! samples. Allocation-free after construction.

use crate::fft::Fft;
use crate::windows::{coherent_gain, make_window, Window};

pub struct SpectrumAnalyzer {
    pub fft_size: usize,
    pub hop: usize,
    pub bins: usize,
    fft: Fft,
    win: Vec<f64>,
    scale: f64,
    ring: Vec<f64>,
    write_pos: usize,
    since_last: usize,
    re: Vec<f64>,
    im: Vec<f64>,
    column: Vec<f32>,
}

impl SpectrumAnalyzer {
    pub fn new(fft_size: usize, hop: usize) -> Self {
        let win = make_window(Window::BlackmanHarris, fft_size);
        let scale = 2.0 / (fft_size as f64 * coherent_gain(&win));
        SpectrumAnalyzer {
            fft_size,
            hop: hop.max(1),
            bins: fft_size / 2 + 1,
            fft: Fft::new(fft_size),
            win,
            scale,
            ring: vec![0.0; fft_size],
            write_pos: 0,
            since_last: 0,
            re: vec![0.0; fft_size],
            im: vec![0.0; fft_size],
            column: vec![0.0; fft_size / 2 + 1],
        }
    }

    pub fn push(&mut self, samples: &[f32], on_column: &mut dyn FnMut(&[f32])) {
        let n = self.fft_size;
        for &s in samples {
            self.ring[self.write_pos] = s as f64;
            self.write_pos = (self.write_pos + 1) & (n - 1);
            self.since_last += 1;
            if self.since_last >= self.hop {
                self.since_last = 0;
                self.compute();
                on_column(&self.column);
            }
        }
    }

    pub fn push_f64(&mut self, samples: &[f64], on_column: &mut dyn FnMut(&[f32])) {
        let n = self.fft_size;
        for &s in samples {
            self.ring[self.write_pos] = s;
            self.write_pos = (self.write_pos + 1) & (n - 1);
            self.since_last += 1;
            if self.since_last >= self.hop {
                self.since_last = 0;
                self.compute();
                on_column(&self.column);
            }
        }
    }

    fn compute(&mut self) {
        let n = self.fft_size;
        for i in 0..n {
            self.re[i] = self.ring[(self.write_pos + i) & (n - 1)] * self.win[i];
            self.im[i] = 0.0;
        }
        self.fft.forward(&mut self.re, &mut self.im);
        for k in 0..self.bins {
            let mag = self.re[k].hypot(self.im[k]) * self.scale;
            self.column[k] = if mag > 1e-12 {
                (20.0 * mag.log10()) as f32
            } else {
                -240.0
            };
        }
    }
}
