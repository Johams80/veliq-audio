//! Parametric equalizer: up to ten RBJ-cookbook biquads (bell, low/high shelf, low/high cut)
//! plus a pre-amp, f64 state, transposed direct form II, minimum phase (no added latency).
//!
//! Changes never click: a new setting is crossfaded in over 20 ms from the running filters
//! (the new cascade starts from the old one's state, so dragging a band is seamless). With no
//! effective band and a 0 dB pre-amp the stage is skipped entirely, so a flat EQ never alters
//! a single sample.

use crate::tone::Coeffs;

/// Ten bands for the user plus two for loudness compensation.
pub const MAX_BANDS: usize = 12;
/// Maximum PCM channels supported by one EQ cascade (7.1).
pub const MAX_CHANNELS: usize = 8;
const FADE_SEC: f64 = 0.02;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BandKind {
    Bell,
    LowShelf,
    HighShelf,
    LowCut,
    HighCut,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EqBand {
    pub kind: BandKind,
    pub freq: f64,
    pub gain_db: f64,
    pub q: f64,
    pub enabled: bool,
}

pub const BAND_OFF: EqBand = EqBand {
    kind: BandKind::Bell,
    freq: 1000.0,
    gain_db: 0.0,
    q: 1.0,
    enabled: false,
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EqSettings {
    pub bands: [EqBand; MAX_BANDS],
    pub count: usize,
    pub preamp_db: f64,
}

pub const EQ_FLAT: EqSettings = EqSettings {
    bands: [BAND_OFF; MAX_BANDS],
    count: 0,
    preamp_db: 0.0,
};

impl EqBand {
    /// Does this band change the signal at all?
    pub fn is_effective(&self) -> bool {
        self.enabled
            && match self.kind {
                BandKind::LowCut | BandKind::HighCut => true,
                _ => self.gain_db.abs() > 1e-3,
            }
    }
}

impl EqSettings {
    pub fn from_slice(bands: &[EqBand], preamp_db: f64) -> Self {
        let mut s = EQ_FLAT;
        s.count = bands.len().min(MAX_BANDS);
        s.bands[..s.count].copy_from_slice(&bands[..s.count]);
        s.preamp_db = preamp_db.clamp(-24.0, 12.0);
        s
    }
    pub fn is_flat(&self) -> bool {
        self.preamp_db.abs() < 1e-6 && !self.bands[..self.count].iter().any(|b| b.is_effective())
    }
}

/// RBJ cookbook coefficients for one band at sample rate `fs`.
pub fn band_coeffs(b: &EqBand, fs: f64) -> Coeffs {
    let f = b.freq.clamp(10.0, 0.45 * fs);
    let q = b.q.clamp(0.1, 24.0);
    let w0 = 2.0 * std::f64::consts::PI * f / fs;
    let (sin, cos) = w0.sin_cos();
    let alpha = sin / (2.0 * q);
    let a = 10f64.powf(b.gain_db.clamp(-24.0, 24.0) / 40.0);
    let (b0, b1, b2, a0, a1, a2) = match b.kind {
        BandKind::Bell => (
            1.0 + alpha * a,
            -2.0 * cos,
            1.0 - alpha * a,
            1.0 + alpha / a,
            -2.0 * cos,
            1.0 - alpha / a,
        ),
        BandKind::LowShelf => {
            let sq = 2.0 * a.sqrt() * alpha;
            (
                a * (a + 1.0 - (a - 1.0) * cos + sq),
                2.0 * a * (a - 1.0 - (a + 1.0) * cos),
                a * (a + 1.0 - (a - 1.0) * cos - sq),
                a + 1.0 + (a - 1.0) * cos + sq,
                -2.0 * (a - 1.0 + (a + 1.0) * cos),
                a + 1.0 + (a - 1.0) * cos - sq,
            )
        }
        BandKind::HighShelf => {
            let sq = 2.0 * a.sqrt() * alpha;
            (
                a * (a + 1.0 + (a - 1.0) * cos + sq),
                -2.0 * a * (a - 1.0 + (a + 1.0) * cos),
                a * (a + 1.0 + (a - 1.0) * cos - sq),
                a + 1.0 - (a - 1.0) * cos + sq,
                2.0 * (a - 1.0 - (a + 1.0) * cos),
                a + 1.0 - (a - 1.0) * cos - sq,
            )
        }
        BandKind::LowCut => (
            (1.0 + cos) / 2.0,
            -(1.0 + cos),
            (1.0 + cos) / 2.0,
            1.0 + alpha,
            -2.0 * cos,
            1.0 - alpha,
        ),
        BandKind::HighCut => (
            (1.0 - cos) / 2.0,
            1.0 - cos,
            (1.0 - cos) / 2.0,
            1.0 + alpha,
            -2.0 * cos,
            1.0 - alpha,
        ),
    };
    Coeffs {
        b0: b0 / a0,
        b1: b1 / a0,
        b2: b2 / a0,
        a1: a1 / a0,
        a2: a2 / a0,
    }
}

#[derive(Clone, Copy)]
struct Cascade {
    c: [Coeffs; MAX_BANDS],
    n: usize,
    /// [band][channel] = (s1, s2)
    st: [[(f64, f64); MAX_CHANNELS]; MAX_BANDS],
    gain: f64,
}

const UNITY_C: Coeffs = Coeffs {
    b0: 1.0,
    b1: 0.0,
    b2: 0.0,
    a1: 0.0,
    a2: 0.0,
};

impl Cascade {
    const UNITY: Cascade = Cascade {
        c: [UNITY_C; MAX_BANDS],
        n: 0,
        st: [[(0.0, 0.0); MAX_CHANNELS]; MAX_BANDS],
        gain: 1.0,
    };

    fn build(s: &EqSettings, fs: f64) -> Cascade {
        let mut k = Cascade::UNITY;
        for b in s.bands[..s.count].iter().filter(|b| b.is_effective()) {
            k.c[k.n] = band_coeffs(b, fs);
            k.n += 1;
        }
        k.gain = 10f64.powf(s.preamp_db / 20.0);
        k
    }

    #[inline]
    fn process(&mut self, frame: &mut [f64]) {
        for value in frame.iter_mut() {
            *value *= self.gain;
        }
        for i in 0..self.n {
            let c = self.c[i];
            for (ch, v) in frame.iter_mut().enumerate() {
                let (s1, s2) = self.st[i][ch];
                let y = c.b0 * *v + s1;
                self.st[i][ch] = (c.b1 * *v - c.a1 * y + s2, c.b2 * *v - c.a2 * y);
                *v = y;
            }
        }
    }
}

pub struct ParametricEq {
    fs: f64,
    a: Cascade,
    b: Cascade,
    fading: bool,
    t: f64,
    step: f64,
    active: bool,
    target_flat: bool,
}

impl ParametricEq {
    pub fn new(sample_rate: f64) -> Self {
        ParametricEq {
            fs: sample_rate,
            a: Cascade::UNITY,
            b: Cascade::UNITY,
            fading: false,
            t: 0.0,
            step: 1.0 / (FADE_SEC * sample_rate).max(1.0),
            active: false,
            target_flat: true,
        }
    }

    /// Apply new settings (crossfaded in; allocation-free, safe on the audio thread).
    pub fn set(&mut self, s: &EqSettings) {
        let flat = s.is_flat();
        if !self.active && flat {
            return;
        }
        let mut next = Cascade::build(s, self.fs);
        // Start the new filters from the running ones' state: seamless while dragging.
        let from = if self.fading { &self.b } else { &self.a };
        next.st = from.st;
        for i in next.n..MAX_BANDS {
            next.st[i] = [(0.0, 0.0); MAX_CHANNELS];
        }
        if !self.active {
            self.a = Cascade::UNITY;
            self.active = true;
        }
        self.b = next;
        if !self.fading {
            self.fading = true;
            self.t = 0.0;
        }
        self.target_flat = flat;
    }

    /// Jump straight to the target (no fade): used when an engine is (re)built.
    pub fn snap(&mut self) {
        if self.fading {
            self.a = self.b;
            self.fading = false;
            if self.target_flat {
                self.active = false;
                self.a = Cascade::UNITY;
            }
        }
    }

    /// True when the stage is skipped (flat): the signal passes untouched.
    pub fn is_bypassed(&self) -> bool {
        !self.active
    }

    #[inline]
    pub fn process_frame(&mut self, frame: &mut [f64]) {
        if !self.active {
            return;
        }
        if frame.len() > MAX_CHANNELS {
            return;
        }
        let mut a = [0.0; MAX_CHANNELS];
        a[..frame.len()].copy_from_slice(frame);
        self.a.process(&mut a);
        if !self.fading {
            frame.copy_from_slice(&a[..frame.len()]);
            return;
        }
        let mut b = [0.0; MAX_CHANNELS];
        b[..frame.len()].copy_from_slice(frame);
        self.b.process(&mut b);
        // Equal-gain crossfade (the two cascades are highly correlated).
        let t = self.t;
        for i in 0..frame.len() {
            frame[i] = a[i] + (b[i] - a[i]) * t;
        }
        self.t += self.step;
        if self.t >= 1.0 {
            self.a = self.b;
            self.fading = false;
            if self.target_flat {
                self.active = false;
                self.a = Cascade::UNITY;
            }
        }
    }
}
