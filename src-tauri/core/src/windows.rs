//! Periodic (DFT-even) analysis windows.

#[derive(Clone, Copy)]
pub enum Window {
    Hann,
    BlackmanHarris,
}

pub fn make_window(kind: Window, size: usize) -> Vec<f64> {
    let k = 2.0 * std::f64::consts::PI / size as f64;
    (0..size)
        .map(|n| {
            let x = k * n as f64;
            match kind {
                Window::Hann => 0.5 - 0.5 * x.cos(),
                Window::BlackmanHarris => {
                    0.35875 - 0.48829 * x.cos() + 0.14128 * (2.0 * x).cos()
                        - 0.01168 * (3.0 * x).cos()
                }
            }
        })
        .collect()
}

/// Coherent gain sum(w)/N, used to calibrate spectrum magnitudes to dBFS.
pub fn coherent_gain(w: &[f64]) -> f64 {
    w.iter().sum::<f64>() / w.len() as f64
}
