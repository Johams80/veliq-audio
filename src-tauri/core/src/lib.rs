//! VELIQ engine core: everything that touches samples, in plain Rust with no
//! dependencies, so it can be tested anywhere and run on a real-time thread.
//! It is a faithful port of the web engine (src/audio), kept in lock-step by tests.

pub mod crossfeed;
pub mod convolution;
pub mod delay;
pub mod dsd;
pub mod dither;
pub mod engine;
pub mod eq;
pub mod fft;
pub mod limiter;
pub mod loudness;
pub mod oversampler;
pub mod output_analysis;
pub mod pcm;
pub mod resample;
pub mod spectrum;
pub mod tone;
pub mod units;
pub mod windows;

pub use engine::{AbMode, Engine, EngineConfig, Sink, Track, TrackWriter, METER_STRIDE};
