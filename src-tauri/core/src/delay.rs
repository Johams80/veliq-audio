//! Integer-sample delay (circular buffer). Delay 0 is a pass-through.

pub struct DelayLine {
    d: usize,
    /// Full 64-bit float storage so >24-bit and 32-bit integer sources stay bit-exact on Raw/Bypass.
    buf: Vec<f64>,
    pos: usize,
}

impl DelayLine {
    /// `capacity` (>= delay) lets the delay change later without allocating.
    pub fn new(delay: usize, capacity: usize) -> Self {
        DelayLine {
            d: delay,
            buf: vec![0.0f64; capacity.max(delay).max(1)],
            pos: 0,
        }
    }

    pub fn delay(&self) -> usize {
        self.d
    }

    /// Change the delay (clears the line). Must not exceed the capacity.
    pub fn set_delay(&mut self, delay: usize) {
        assert!(delay <= self.buf.len(), "delay out of range");
        self.d = delay;
        self.reset();
    }

    #[inline]
    pub fn tick(&mut self, x: f64) -> f64 {
        if self.d == 0 {
            return x;
        }
        let y = self.buf[self.pos];
        self.buf[self.pos] = x;
        self.pos = if self.pos + 1 == self.d {
            0
        } else {
            self.pos + 1
        };
        y
    }

    pub fn reset(&mut self) {
        self.buf.iter_mut().for_each(|v| *v = 0.0);
        self.pos = 0;
    }
}
