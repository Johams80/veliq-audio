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
    let w0 = 2.0 * std::f64::consts::PI * fc.min(0.45 * fs) / fs;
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
}

struct ToneBank {
    bass: [Biquad; 2],
    treble: [Biquad; 2],
    settings: ToneSettings,
}

impl ToneBank {
    fn new() -> Self {
        Self {
            bass: [Biquad::new(); 2],
            treble: [Biquad::new(); 2],
            settings: TONE_FLAT,
        }
    }

    fn configure(&mut self, settings: ToneSettings, sample_rate: f64, from: Option<&Self>) {
        let bass = shelf_coeffs(Shelf::Low, BASS_HZ, settings.bass_db, sample_rate);
        let treble = shelf_coeffs(Shelf::High, TREBLE_HZ, settings.treble_db, sample_rate);
        self.bass = [Biquad::new(); 2];
        self.treble = [Biquad::new(); 2];
        if let Some(bank) = from.filter(|bank| bank.settings.bass_db == settings.bass_db) {
            self.bass = bank.bass;
            if bank.settings.treble_db == settings.treble_db {
                self.treble = bank.treble;
            }
        }
        for filter in &mut self.bass {
            filter.c = bass;
        }
        for filter in &mut self.treble {
            filter.c = treble;
        }
        self.settings = settings;
    }

    #[inline]
    fn process(&mut self, [mut left, mut right]: [f64; 2]) -> [f64; 2] {
        let settings = self.settings;
        if settings.bass_db != 0.0 {
            left = self.bass[0].tick(left);
            right = self.bass[1].tick(right);
        }
        if settings.treble_db != 0.0 {
            left = self.treble[0].tick(left);
            right = self.treble[1].tick(right);
        }
        if settings.balance > 0.0 {
            left *= 1.0 - settings.balance;
        } else if settings.balance < 0.0 {
            right *= 1.0 + settings.balance;
        }
        [left, right]
    }
}

pub struct ToneControl {
    sample_rate: f64,
    current: ToneBank,
    next: ToneBank,
    requested: ToneSettings,
    remaining: usize,
    duration: usize,
}

impl ToneControl {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            sample_rate,
            current: ToneBank::new(),
            next: ToneBank::new(),
            requested: TONE_FLAT,
            remaining: 0,
            duration: (0.02 * sample_rate).round().max(1.0) as usize,
        }
    }

    pub fn set(&mut self, settings: ToneSettings) {
        let shelf_gain = |db: f64| if db.abs() > 1e-3 { db.clamp(-12.0, 12.0) } else { 0.0 };
        let normalized = ToneSettings {
            bass_db: shelf_gain(settings.bass_db),
            treble_db: shelf_gain(settings.treble_db),
            balance: settings.balance.clamp(-1.0, 1.0),
        };
        if self.requested == normalized {
            return;
        }
        self.requested = normalized;
        if self.remaining == 0 {
            self.start_transition();
        }
    }

    fn start_transition(&mut self) {
        if self.current.settings != self.requested {
            self.next.configure(self.requested, self.sample_rate, Some(&self.current));
            self.remaining = self.duration;
        }
    }

    /// Load known settings immediately when constructing an engine.
    pub fn snap(&mut self) {
        self.current.configure(self.requested, self.sample_rate, None);
        self.remaining = 0;
    }

    pub fn is_flat(&self) -> bool {
        self.remaining == 0 && self.current.settings == TONE_FLAT
    }

    #[inline]
    pub fn process_frame(&mut self, frame: &mut [f64; 2]) {
        if self.is_flat() {
            return;
        }
        let input = *frame;
        *frame = self.current.process(input);
        if self.remaining == 0 {
            return;
        }

        let next = self.next.process(input);
        let mix = (self.duration - self.remaining) as f64 / self.duration as f64;
        for (sample, target) in frame.iter_mut().zip(next) {
            *sample += (target - *sample) * mix;
        }
        self.remaining -= 1;
        if self.remaining == 0 {
            std::mem::swap(&mut self.current, &mut self.next);
            self.start_transition();
        }
    }
}
