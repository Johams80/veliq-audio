//! Listening tone controls: low shelf (bass), high shelf (treble) and balance.
//! RBJ shelving biquads, transposed direct form II, f64 state. At 0 dB and
//! centre the stage is skipped entirely, so a flat setting never alters the signal.

pub const BASS_HZ: f64 = 105.0;
pub const TREBLE_HZ: f64 = 9000.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ToneSettings {
    pub bass_db: f64,
    pub treble_db: f64,
    /// -1 = full left, 0 = centre, +1 = full right
    pub balance: f64,
}

pub const TONE_FLAT: ToneSettings = ToneSettings {
    bass_db: 0.0,
    treble_db: 0.0,
    balance: 0.0,
};

#[derive(Clone, Copy, Debug)]
pub struct Coeffs {
    pub b0: f64,
    pub b1: f64,
    pub b2: f64,
    pub a1: f64,
    pub a2: f64,
}

const UNITY: Coeffs = Coeffs {
    b0: 1.0,
    b1: 0.0,
    b2: 0.0,
    a1: 0.0,
    a2: 0.0,
};

#[derive(Clone, Copy)]
pub enum Shelf {
    Low,
    High,
}

/// RBJ shelf with shelf slope S = 0.7.
pub fn shelf_coeffs(kind: Shelf, fc: f64, gain_db: f64, fs: f64) -> Coeffs {
    let slope = 0.7;
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * std::f64::consts::PI * fc / fs;
    let (sin, cos) = w0.sin_cos();
    let alpha = (sin / 2.0) * ((a + 1.0 / a) * (1.0 / slope - 1.0) + 2.0).sqrt();
    let sq = 2.0 * a.sqrt() * alpha;
    let (b0, b1, b2, a0, a1, a2) = match kind {
        Shelf::Low => (
            a * (a + 1.0 - (a - 1.0) * cos + sq),
            2.0 * a * (a - 1.0 - (a + 1.0) * cos),
            a * (a + 1.0 - (a - 1.0) * cos - sq),
            a + 1.0 + (a - 1.0) * cos + sq,
            -2.0 * (a - 1.0 + (a + 1.0) * cos),
            a + 1.0 + (a - 1.0) * cos - sq,
        ),
        Shelf::High => (
            a * (a + 1.0 + (a - 1.0) * cos + sq),
            -2.0 * a * (a - 1.0 + (a + 1.0) * cos),
            a * (a + 1.0 + (a - 1.0) * cos - sq),
            a + 1.0 - (a - 1.0) * cos + sq,
            2.0 * (a - 1.0 - (a + 1.0) * cos),
            a + 1.0 - (a - 1.0) * cos - sq,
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

/// Magnitude response (dB) of a biquad at frequency f.
pub fn biquad_response_db(c: &Coeffs, f: f64, fs: f64) -> f64 {
    let w = 2.0 * std::f64::consts::PI * f / fs;
    let (cr, ci) = (w.cos(), -w.sin());
    let (c2r, c2i) = ((2.0 * w).cos(), -(2.0 * w).sin());
    let nr = c.b0 + c.b1 * cr + c.b2 * c2r;
    let ni = c.b1 * ci + c.b2 * c2i;
    let dr = 1.0 + c.a1 * cr + c.a2 * c2r;
    let di = c.a1 * ci + c.a2 * c2i;
    10.0 * ((nr * nr + ni * ni) / (dr * dr + di * di)).log10()
}

#[derive(Clone, Copy)]
struct Biquad {
    c: Coeffs,
    s1: f64,
    s2: f64,
}

impl Biquad {
    const fn new() -> Self {
        Biquad {
            c: UNITY,
            s1: 0.0,
            s2: 0.0,
        }
    }
    #[inline]
    fn tick(&mut self, x: f64) -> f64 {
        let c = self.c;
        let y = c.b0 * x + self.s1;
        self.s1 = c.b1 * x - c.a1 * y + self.s2;
        self.s2 = c.b2 * x - c.a2 * y;
        y
    }
    fn reset(&mut self) {
        self.s1 = 0.0;
        self.s2 = 0.0;
    }
}

pub struct ToneControl {
    fs: f64,
    bass: [Biquad; 2],
    treble: [Biquad; 2],
    bass_on: bool,
    treble_on: bool,
    g_l: f64,
    g_r: f64,
}

impl ToneControl {
    pub fn new(sample_rate: f64) -> Self {
        ToneControl {
            fs: sample_rate,
            bass: [Biquad::new(); 2],
            treble: [Biquad::new(); 2],
            bass_on: false,
            treble_on: false,
            g_l: 1.0,
            g_r: 1.0,
        }
    }

    pub fn set(&mut self, t: ToneSettings) {
        let bass = t.bass_db.clamp(-12.0, 12.0);
        let treble = t.treble_db.clamp(-12.0, 12.0);
        let bal = t.balance.clamp(-1.0, 1.0);
        let (was_bass, was_treble) = (self.bass_on, self.treble_on);
        self.bass_on = bass.abs() > 1e-3;
        self.treble_on = treble.abs() > 1e-3;
        let bc = shelf_coeffs(Shelf::Low, BASS_HZ, bass, self.fs);
        let tc = shelf_coeffs(Shelf::High, TREBLE_HZ, treble, self.fs);
        for b in self.bass.iter_mut() {
            b.c = bc;
            if !was_bass && self.bass_on {
                b.reset();
            }
        }
        for b in self.treble.iter_mut() {
            b.c = tc;
            if !was_treble && self.treble_on {
                b.reset();
            }
        }
        // Linear balance law: centre keeps both channels at unity.
        self.g_l = if bal > 0.0 { 1.0 - bal } else { 1.0 };
        self.g_r = if bal < 0.0 { 1.0 + bal } else { 1.0 };
    }

    pub fn is_flat(&self) -> bool {
        !self.bass_on && !self.treble_on && self.g_l == 1.0 && self.g_r == 1.0
    }

    #[inline]
    pub fn process_frame(&mut self, frame: &mut [f64; 2]) {
        let (mut l, mut r) = (frame[0], frame[1]);
        if self.bass_on {
            l = self.bass[0].tick(l);
            r = self.bass[1].tick(r);
        }
        if self.treble_on {
            l = self.treble[0].tick(l);
            r = self.treble[1].tick(r);
        }
        frame[0] = l * self.g_l;
        frame[1] = r * self.g_r;
    }
}
