use std::sync::Arc;
use veliq_core::tone::ToneSettings;
use veliq_core::{AbMode, Engine, EngineConfig, Sink, Track, METER_STRIDE};

const SR: f64 = 44100.0;
const B: usize = 128;

#[derive(Default)]
struct Rec {
    ended: usize,
    gapless: usize,
    latencies: Vec<usize>,
    columns: usize,
    min_gain: f32,
}
impl Sink for Rec {
    fn meter(&mut self, f: &[f32; METER_STRIDE]) {
        if self.min_gain == 0.0 || f[6] < self.min_gain {
            self.min_gain = f[6];
        }
    }
    fn latency(&mut self, t: usize) {
        self.latencies.push(t);
    }
    fn spectrum(&mut self, _c: &[f32]) {
        self.columns += 1;
    }
    fn transport(&mut self, _p: usize, _pl: bool) {}
    fn ended(&mut self) {
        self.ended += 1;
    }
    fn gapless_advanced(&mut self) {
        self.gapless += 1;
    }
}

fn cfg() -> EngineConfig {
    let mut c = EngineConfig::defaults(SR);
    c.analyze_spectrum = false;
    c
}

fn track(l: Vec<f32>, r: Vec<f32>) -> Arc<Track> {
    Arc::new(Track::from_f32(vec![l, r], SR as u32))
}

fn track_f64(l: Vec<f64>, r: Vec<f64>) -> Arc<Track> {
    Arc::new(Track { channels: vec![l, r], sample_rate: SR as u32 })
}

fn render(e: &mut Engine, rec: &mut Rec, blocks: usize, mut each: impl FnMut(usize, &mut Engine)) -> (Vec<f32>, Vec<f32>) {
    let (mut ol, mut or) = (Vec::new(), Vec::new());
    let (mut bl, mut br) = ([0f32; B], [0f32; B]);
    for b in 0..blocks {
        each(b, e);
        e.render(&mut bl, &mut br, rec);
        ol.extend_from_slice(&bl);
        or.extend_from_slice(&br);
    }
    (ol, or)
}

fn render_f64(e: &mut Engine, rec: &mut Rec, blocks: usize) -> (Vec<f64>, Vec<f64>) {
    let (mut ol, mut or) = (Vec::new(), Vec::new());
    let (mut bl, mut br) = ([0f64; B], [0f64; B]);
    for _ in 0..blocks {
        e.render_f64(&mut bl, &mut br, rec);
        ol.extend_from_slice(&bl);
        or.extend_from_slice(&br);
    }
    (ol, or)
}

fn noise(n: usize, amp: f32, seed: u32) -> Vec<f32> {
    let mut s = seed;
    (0..n)
        .map(|_| {
            s = s.wrapping_mul(1103515245).wrapping_add(12345);
            amp * ((s >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0)
        })
        .collect()
}

#[test]
fn bit_exact_at_unity_settings_with_limiter_on() {
    let x = noise(SR as usize, 0.2, 7);
    let mut e = Engine::new(cfg());
    e.load(track(x.clone(), x.clone()));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (l, r) = render(&mut e, &mut rec, 300, |_, _| {});
    let lat = e.latency_samples();
    assert!(lat > 0);
    let from = (0.004 * SR).round() as usize + 2;
    for i in from..l.len() - lat {
        assert_eq!(l[i + lat], x[i], "L sample {i}");
        assert_eq!(r[i + lat], x[i], "R sample {i}");
    }
}

#[test]
fn render_f64_preserves_full_32bit_integer_precision_with_limiter_on() {
    // 2^-29 is finer than f32's 24-bit mantissa when added to 0.25: must survive Raw & Limiter paths.
    let fine = 1.0f64 / ((1u64 << 29) as f64);
    let x: Vec<f64> = (0..4096)
        .map(|i| 0.25 + if i % 2 == 0 { fine } else { -fine })
        .collect();
    let mut e = Engine::new(cfg());
    e.load(track_f64(x.clone(), x.clone()));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (l, r) = render_f64(&mut e, &mut rec, 24);
    let lat = e.latency_samples();
    assert!(lat > 0);
    let from = (0.004 * SR).round() as usize + 2;
    for i in from..l.len() - lat {
        assert_eq!(l[i + lat].to_bits(), x[i].to_bits(), "L f64 sample {i}");
        assert_eq!(r[i + lat].to_bits(), x[i].to_bits(), "R f64 sample {i}");
    }
    e.set_ab(AbMode::Raw);
    e.snap();
    let (rl, rr) = render_f64(&mut e, &mut rec, 6);
    for i in 0..rl.len() - lat {
        let src = x[24 * B + i];
        assert_ne!(src as f32 as f64, src, "test signal must exceed f32 precision");
        assert_eq!(rl[i + lat].to_bits(), src.to_bits(), "Raw L sample {i}");
        assert_eq!(rr[i + lat].to_bits(), src.to_bits(), "Raw R sample {i}");
    }
}

#[test]
fn matches_the_web_engine_sample_for_sample() {
    let read = |p: &str| -> Vec<f32> {
        let b = std::fs::read(format!("{}/tests/fixtures/{p}", env!("CARGO_MANIFEST_DIR"))).unwrap();
        b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
    };
    let inp = read("parity_in.f32");
    let want = read("parity_out_ts.f32");
    let n = inp.len() / 2;
    let l: Vec<f32> = (0..n).map(|i| inp[2 * i]).collect();
    let r: Vec<f32> = (0..n).map(|i| inp[2 * i + 1]).collect();
    let mut c = cfg();
    c.ceiling_dbtp = -1.0;
    let mut e = Engine::new(c);
    e.load(track(l, r));
    e.set_volume_db(-1.5);
    e.set_tone(ToneSettings { bass_db: 4.0, treble_db: -2.0, balance: 0.1 });
    e.set_gain_db(3.0);
    e.set_raw_gain_db(3.0);
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (ol, or) = render(&mut e, &mut rec, n / B, |b, e| {
        // The web fixture switches A/B right after rendering the block that starts at 4096.
        if b * B == 4096 + B {
            e.set_ab(AbMode::Raw);
        }
    });
    let mut worst = 0f32;
    for i in 0..n {
        worst = worst.max((ol[i] - want[2 * i]).abs()).max((or[i] - want[2 * i + 1]).abs());
    }
    // Same algorithm in f64; only last-bit differences from libm (pow/sin/exp) may remain.
    assert!(worst < 1e-6, "max difference vs web engine {worst}");
}

#[test]
fn track_end_fades_out_and_reports_ended_once() {
    let flat = vec![0.5f32; B * 40];
    let mut e = Engine::new(cfg());
    e.load(track(flat.clone(), flat));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (l, _) = render(&mut e, &mut rec, 60, |_, _| {});
    assert_eq!(rec.ended, 1);
    assert!(!e.is_playing());
    let declick = (0.004 * SR).round() as f32;
    let max_step = l.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0f32, f32::max);
    assert!(max_step < 0.5 / declick * 1.5, "step {max_step}");
}

#[test]
fn gapless_advance_is_bit_exact_with_zero_dropout() {
    let len_a = B * 12 + 37; // non-block-aligned boundary
    let len_b = B * 12;
    let a = vec![0.25f64; len_a];
    let b = vec![-0.25f64; len_b];
    let mut c = cfg();
    c.limiter_enabled = false;
    let mut e = Engine::new(c);
    e.load(track_f64(a.clone(), a));
    e.queue_next(track_f64(b.clone(), b), None);
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (l, _) = render_f64(&mut e, &mut rec, 20);
    assert_eq!(rec.gapless, 1);
    assert_eq!(rec.ended, 0);
    assert!(e.is_playing());
    assert!(!e.has_queued());
    assert!(e.take_retired().is_some(), "outgoing track retired for off-thread drop");

    let start = (0.004 * SR).round() as usize + 2;
    for i in start..len_a {
        assert_eq!(l[i], 0.25, "track A altered at sample {i}");
    }
    // Sample len_a is the very first sample of track B: exact continuity, zero dip.
    assert_eq!(l[len_a], -0.25, "gap or ramp at boundary");
    for i in len_a..len_a + 200 {
        assert_eq!(l[i], -0.25, "track B sample {i}");
    }
}

#[test]
fn loading_while_playing_ramps_out_then_swaps() {
    let a = vec![0.5f32; SR as usize];
    let b = vec![-0.5f32; SR as usize];
    let mut e = Engine::new(cfg());
    e.load(track(a.clone(), a));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let nb = track(b.clone(), b);
    let (l, _) = render(&mut e, &mut rec, 120, |blk, e| {
        if blk == 60 {
            e.pause();
            e.load(nb.clone());
            e.play();
        }
    });
    let declick = (0.004 * SR).round() as f32;
    let max_step = l.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0f32, f32::max);
    assert!(max_step < 0.5 / declick * 1.5, "step {max_step}");
    assert!(e.is_playing());
    assert!((l[l.len() - 1] + 0.5).abs() < 1e-3);
    assert!(e.take_retired().is_some(), "old track handed back for off-thread drop");
}

#[test]
fn seek_during_swap_applies_to_the_new_track() {
    let a = vec![0.5f32; SR as usize];
    let mut e = Engine::new(cfg());
    e.load(track(a.clone(), a.clone()));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    render(&mut e, &mut rec, 10, |blk, e| {
        if blk == 5 {
            e.load(track(a.clone(), a.clone()));
            e.seek(10000);
            e.play();
        }
    });
    assert!(e.position() > 10000 && e.position() < 10000 + 6 * B, "pos {}", e.position());
}

#[test]
fn limiter_latency_only_while_on_and_switch_is_reported() {
    let x = noise(SR as usize * 2, 0.3, 3);
    let mut e = Engine::new(cfg());
    let base = e.latency_samples();
    assert!(base > 0);
    e.load(track(x.clone(), x));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (l, _) = render(&mut e, &mut rec, 400, |b, e| {
        if b == 100 {
            e.set_limiter(false, -1.0);
        }
        if b == 250 {
            e.set_limiter(true, -1.0);
        }
    });
    assert_eq!(rec.latencies, vec![0, base]);
    assert_eq!(e.latency_samples(), base);
    assert!(l.iter().all(|v| v.is_finite()));
}

#[test]
fn hot_signal_never_exceeds_the_ceiling_and_bass_is_not_modulated() {
    // 45 Hz sine 3 dB over the ceiling: output peak <= ceiling, THD low (hold works).
    let n = SR as usize * 3;
    let x: Vec<f32> = (0..n).map(|i| (1.4 * (2.0 * std::f64::consts::PI * 45.0 * i as f64 / SR).sin()) as f32).collect();
    let mut c = cfg();
    c.ceiling_dbtp = -0.3;
    let mut e = Engine::new(c);
    e.load(track(x.clone(), x));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (l, _) = render(&mut e, &mut rec, n / B, |_, _| {});
    let peak = l[SR as usize..].iter().fold(0f32, |m, v| m.max(v.abs()));
    assert!(20.0 * (peak as f64).log10() <= -0.3 + 0.05, "peak {peak}");
    assert!(rec.min_gain < 0.9, "limiter engaged");
    let amp = |f: f64| {
        let (mut re, mut im, mut ws) = (0.0, 0.0, 0.0);
        let a = SR as usize;
        for i in 0..SR as usize {
            let t = (a + i) as f64;
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / SR).cos();
            re += l[a + i] as f64 * w * (2.0 * std::f64::consts::PI * f * t / SR).cos();
            im -= l[a + i] as f64 * w * (2.0 * std::f64::consts::PI * f * t / SR).sin();
            ws += w;
        }
        2.0 * (re * re + im * im).sqrt() / ws
    };
    let h: f64 = (2..=15).map(|k| amp(45.0 * k as f64).powi(2)).sum();
    let thd = 20.0 * (h.sqrt() / amp(45.0)).log10();
    assert!(thd < -65.0, "THD {thd}");
}

#[test]
fn spectrum_columns_flow_when_visuals_are_on_and_stop_when_off() {
    let x = noise(SR as usize, 0.3, 9);
    let mut c = cfg();
    c.analyze_spectrum = true;
    let mut e = Engine::new(c);
    e.load(track(x.clone(), x));
    e.play();
    let mut rec = Rec::default();
    render(&mut e, &mut rec, 100, |_, _| {});
    let on = rec.columns;
    assert!(on > 5);
    e.set_visuals_active(false);
    render(&mut e, &mut rec, 100, |_, _| {});
    assert_eq!(rec.columns, on);
}

#[test]
fn track_crossfade_is_equal_power_and_keeps_the_outgoing_gain() {
    let n = SR as usize;
    let fade = 4410; // 100 ms
    let mut c = cfg();
    c.limiter_enabled = false;
    let mut e = Engine::new(c);
    e.load(track(vec![0.5; n], vec![0.5; n]));
    e.snap();
    e.play();
    let mut rec = Rec::default();
    render(&mut e, &mut rec, 20, |_, _| {});
    e.crossfade_to(track(vec![0.5; n], vec![0.5; n]), fade);
    assert!(e.crossfading());
    let (l, _) = render(&mut e, &mut rec, fade / B + 4, |_, _| {});
    for i in (0..fade).step_by(97) {
        let t = (i as f64 + 0.5) / fade as f64;
        let want = 0.5 * ((t * std::f64::consts::FRAC_PI_2).sin() + (t * std::f64::consts::FRAC_PI_2).cos());
        assert!((l[i] as f64 - want).abs() < 1e-5, "sample {i}: {} vs {want}", l[i]);
    }
    assert!((l[fade + 10] - 0.5).abs() < 1e-6);
    assert!(!e.crossfading());
    assert_eq!(rec.ended, 0);

    // The outgoing track stays at its own normalize gain after the new track's gain arrives.
    let mut c = cfg();
    c.limiter_enabled = false;
    let mut e = Engine::new(c);
    e.load(track(vec![0.5; n], vec![0.5; n]));
    e.set_gain_db(-6.0);
    e.snap();
    e.play();
    render(&mut e, &mut rec, 20, |_, _| {});
    e.crossfade_to(track(vec![0.0; n], vec![0.0; n]), fade);
    e.set_gain_db(0.0);
    e.snap();
    let (l, _) = render(&mut e, &mut rec, 8, |_, _| {});
    let i = 500;
    let t = (i as f64 + 0.5) / fade as f64;
    let want = 0.5 * 10f64.powf(-6.0 / 20.0) * (t * std::f64::consts::FRAC_PI_2).cos();
    assert!((l[i] as f64 - want).abs() < 1e-5, "{} vs {want}", l[i]);
}

#[test]
fn crossfade_when_paused_is_a_plain_start() {
    let n = SR as usize;
    let mut c = cfg();
    c.limiter_enabled = false;
    let mut e = Engine::new(c);
    e.load(track(vec![0.5; n], vec![0.5; n]));
    e.crossfade_to(track(vec![0.25; n], vec![0.25; n]), 4410);
    assert!(!e.crossfading());
    let mut rec = Rec::default();
    let (l, _) = render(&mut e, &mut rec, 20, |_, _| {});
    assert!((l[20 * B - 1] - 0.25).abs() < 1e-6);
}

#[test]
fn source_direct_crossfade_keeps_unity_gain() {
    let n = SR as usize;
    let fade = 4410;
    let mut c = cfg();
    c.limiter_enabled = false;
    let mut e = Engine::new(c);
    e.load(track(vec![0.5; n], vec![0.5; n]));
    e.set_ab(AbMode::Raw);
    e.set_raw_gain_db(0.0);
    e.set_gain_db(-6.0);
    e.snap();
    e.play();
    let mut rec = Rec::default();
    render_f64(&mut e, &mut rec, 20);
    e.crossfade_to(track(vec![0.0; n], vec![0.0; n]), fade);
    e.set_gain_db(0.0);
    e.snap();
    let (out, _) = render_f64(&mut e, &mut rec, 8);
    let expected = 0.5 * (500.5 * std::f64::consts::FRAC_PI_2 / fade as f64).cos();
    assert!((out[500] - expected).abs() < 1e-5, "{} vs {expected}", out[500]);
}

#[test]
fn digital_mute_reaches_exact_silence_without_a_hardware_control() {
    let n = SR as usize;
    let mut c = cfg();
    c.limiter_enabled = false;
    let mut e = Engine::new(c);
    e.load(track_f64(vec![0.5; n], vec![-0.5; n]));
    e.play();
    let mut rec = Rec::default();
    render_f64(&mut e, &mut rec, 20);
    e.set_volume_db(-1000.0);
    let (left, right) = render_f64(&mut e, &mut rec, 150);
    assert_eq!(left[left.len() - 1], 0.0);
    assert_eq!(right[right.len() - 1], 0.0);
}
