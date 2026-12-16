//! Sample storage for decoded tracks.
//!
//! A track is stored as 32-bit float whenever every sample is exactly representable that way:
//! integer PCM up to 24 bits, every lossy codec (their decoders produce 32-bit float), 32-bit
//! float files, and DSD converted to PCM (whose own noise floor sits ~30 dB above 32-bit float
//! precision). Only 32-bit integer and 64-bit float sources keep 64-bit storage. All
//! arithmetic still runs in 64-bit float, so this halves memory without changing a sample.

/// A stored sample type (32- or 64-bit float).
pub trait Sample: Copy + Send + Sync + 'static {
    fn to_f64(self) -> f64;
    fn from_f64(v: f64) -> Self;
}

impl Sample for f32 {
    #[inline]
    fn to_f64(self) -> f64 {
        f64::from(self)
    }
    #[inline]
    fn from_f64(v: f64) -> Self {
        v as f32
    }
}

impl Sample for f64 {
    #[inline]
    fn to_f64(self) -> f64 {
        self
    }
    #[inline]
    fn from_f64(v: f64) -> Self {
        v
    }
}

/// How a track's samples are stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Storage {
    F32,
    F64,
}

impl Storage {
    pub fn bytes_per_sample(self) -> usize {
        match self {
            Storage::F32 => 4,
            Storage::F64 => 8,
        }
    }
}

/// One channel of stored samples.
#[derive(Clone, Copy, Debug)]
pub enum Pcm<'a> {
    F32(&'a [f32]),
    F64(&'a [f64]),
}

impl<'a> Pcm<'a> {
    pub fn len(&self) -> usize {
        match self {
            Pcm::F32(x) => x.len(),
            Pcm::F64(x) => x.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    #[inline]
    pub fn get(&self, i: usize) -> f64 {
        match self {
            Pcm::F32(x) => f64::from(x[i]),
            Pcm::F64(x) => x[i],
        }
    }

    /// A 64-bit copy (tests and rare offline paths only).
    pub fn to_vec(&self) -> Vec<f64> {
        match self {
            Pcm::F32(x) => x.iter().map(|&v| f64::from(v)).collect(),
            Pcm::F64(x) => x.to_vec(),
        }
    }
}
