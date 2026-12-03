//! Headphone crossfeed (Bauer stereophonic-to-binaural, the bs2b design): each ear also hears
//! the other channel, low-passed and slightly delayed (by the filter's phase), the way it would
//! from speakers; the direct channel gets a matching high shelf so the tonal balance stays put.
//! Off = skipped entirely (bit-exact). Level changes crossfade over 20 ms.

const FADE_SEC: f64 = 0.02;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CrossfeedLevel {
    Off,
    /// Jan Meier: 650 Hz, 9.5 dB
    Light,
    /// Chu Moy: 700 Hz, 6 dB
    Medium,
    /// bs2b default: 700 Hz, 4.5 dB
    Strong,
}

impl CrossfeedLevel {
    pub fn from_index(i: u8) -> Self {
        match i {
            1 => CrossfeedLevel::Light,
            2 => CrossfeedLevel::Medium,
            3 => CrossfeedLevel::Strong,
            _ => CrossfeedLevel::Off,
        }
    }
    /// (cut frequency Hz, feed level dB)
    fn params(self) -> Option<(f64, f64)> {
        match self {
            CrossfeedLevel::Off => None,
            CrossfeedLevel::Light => Some((650.0, 9.5)),
            CrossfeedLevel::Medium => Some((700.0, 6.0)),
            CrossfeedLevel::Strong => Some((700.0, 4.5)),
        }
    }
}

#[derive(Clone, Copy)]
struct Bs2b {
    a0_lo: f64,
    b1_lo: f64,
    a0_hi: f64,
    a1_hi: f64,
    b1_hi: f64,
    lo: [f64; 2],
    hi: [f64; 2],
    asis: [f64; 2],
}

impl Bs2b {
    fn new(fcut: f64, feed_db: f64, fs: f64) -> Self {
        let gb_lo = feed_db * -5.0 / 6.0 - 3.0;
        let gb_hi = feed_db / 6.0 - 3.0;
        let g_lo = 10f64.powf(gb_lo / 20.0);
        let g_hi = 1.0 - 10f64.powf(gb_hi / 20.0);
        let fc_hi = fcut * 2f64.powf((gb_lo - 20.0 * g_hi.log10()) / 12.0);
        let g = 1.0 / (1.0 - g_hi + g_lo);
        let x = (-2.0 * std::f64::consts::PI * fcut / fs).exp();
        let (b1_lo, a0_lo) = (x, g_lo * (1.0 - x) * g);
        let x = (-2.0 * std::f64::consts::PI * fc_hi / fs).exp();
        Bs2b {
            a0_lo,
            b1_lo,
            a0_hi: (1.0 - g_hi * (1.0 - x)) * g,
            a1_hi: -x * g,
            b1_hi: x,
            lo: [0.0; 2],
            hi: [0.0; 2],
            asis: [0.0; 2],
        }
    }

    #[inline]
    fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        self.lo[0] = self.a0_lo * l + self.b1_lo * self.lo[0];
        self.lo[1] = self.a0_lo * r + self.b1_lo * self.lo[1];
        self.hi[0] = self.a0_hi * l + self.a1_hi * self.asis[0] + self.b1_hi * self.hi[0];
        self.hi[1] = self.a0_hi * r + self.a1_hi * self.asis[1] + self.b1_hi * self.hi[1];
        self.asis = [l, r];
        (self.hi[0] + self.lo[1], self.hi[1] + self.lo[0])
    }
}

pub struct Crossfeed {
    fs: f64,
    cur: Option<Bs2b>,
    next: Option<Bs2b>,
    fading: bool,
    t: f64,
    step: f64,
    level: CrossfeedLevel,
}

impl Crossfeed {
    pub fn new(sample_rate: f64) -> Self {
        Crossfeed {
            fs: sample_rate,
            cur: None,
            next: None,
            fading: false,
            t: 0.0,
            step: 1.0 / (FADE_SEC * sample_rate).max(1.0),
            level: CrossfeedLevel::Off,
        }
    }

    pub fn set(&mut self, level: CrossfeedLevel) {
        if level == self.level {
            return;
        }
        self.level = level;
        let mut next = level.params().map(|(f, d)| Bs2b::new(f, d, self.fs));
        // Carry the filter memory over so the new level starts in step with the music.
        if let (Some(n), Some(from)) = (
            next.as_mut(),
            if self.fading { self.next } else { self.cur },
        ) {
            n.lo = from.lo;
            n.hi = from.hi;
            n.asis = from.asis;
        }
        if !self.fading && self.cur.is_none() && next.is_none() {
            return;
        }
        self.next = next;
        if !self.fading {
            self.fading = true;
            self.t = 0.0;
        }
    }

    pub fn snap(&mut self) {
        if self.fading {
            self.cur = self.next;
            self.fading = false;
        }
    }

    pub fn is_bypassed(&self) -> bool {
        self.cur.is_none() && !self.fading
    }

    #[inline]
    pub fn process_frame(&mut self, frame: &mut [f64; 2]) {
        let (l, r) = (frame[0], frame[1]);
        let a = match self.cur.as_mut() {
            Some(c) => c.process(l, r),
            None => (l, r),
        };
        if !self.fading {
            frame[0] = a.0;
            frame[1] = a.1;
            return;
        }
        let b = match self.next.as_mut() {
            Some(c) => c.process(l, r),
            None => (l, r),
        };
        let t = self.t;
        frame[0] = a.0 + (b.0 - a.0) * t;
        frame[1] = a.1 + (b.1 - a.1) * t;
        self.t += self.step;
        if self.t >= 1.0 {
            self.cur = self.next;
            self.fading = false;
        }
    }
}
