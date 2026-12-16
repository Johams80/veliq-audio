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
    Arc::new(Track::new(vec![l, r], SR as u32))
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

// ---- streaming (progressive decode) ------------------------------------------------------

#[test]
fn streaming_track_plays_bit_exact_while_it_is_still_being_decoded() {
    let x: Vec<f64> = noise(B * 300, 0.2, 11).into_iter().map(f64::from).collect();
    let (t, mut w) = Track::streaming(2, x.len(), x.len(), SR as u32);
    // Only the first ~0.1 s is decoded when playback starts.
    let mut written = B * 30;
    w.append(&[&x[..written], &x[..written]]);
    let mut e = Engine::new(cfg());
    e.load(t);
    e.snap();
    e.play();
    let mut rec = Rec::default();
    let (mut ol, mut or) = (Vec::new(), Vec::new());
    let (mut bl, mut br) = ([0f64; B], [0f64; B]);
    for _ in 0..400 {
        // The decoder stays ahead of playback, a block at a time.
        if written < x.len() {
            let to = (written + B * 2).min(x.len());
            w.append(&[&x[written..to], &x[written..to]]);
            written = to;
        }
        e.render_f64(&mut bl, &mut br, &mut rec);
        ol.extend_from_slice(&bl);
        or.extend_from_slice(&br);
    }
    drop(w); // decoding finished
    let mut bl2 = [0f64; B];
    let mut br2 = [0f64; B];
    for _ in 0..10 {
        e.render_f64(&mut bl2, &mut br2, &mut rec);
    }
    let lat = e.latency_samples();
    let from = (0.004 * SR).round() as usize + 2;
    for i in from..x.len() - from - lat {
        assert_eq!(ol[i + lat], x[i], "L {i}");
        assert_eq!(or[i + lat], x[i], "R {i}");
    }
    assert_eq!(rec.ended, 1, "ends once, after the decoder finished");
}

#[test]
fn catching_up_with_the_decoder_holds_position_instead_of_ending() {
    let x = vec![0.25f64; B * 200];
    let (t, mut w) = Track::streaming(1, x.len(), x.len(), SR as u32);
    w.append(&[&x[..B * 20]]);
    let mut e = Engine::new(cfg());
    e.load(t);
    e.snap();
    e.play();
    let mut rec = Rec::default();
    render_f64(&mut e, &mut rec, 40);
    assert_eq!(rec.ended, 0, "not the end: the decoder is just behind");
    assert!(e.is_playing());
    assert_eq!(e.position(), B * 20, "position waits at the decoded frontier");
    w.append(&[&x[B * 20..]]);
    let (l, _) = render_f64(&mut e, &mut rec, 20);
    assert!(l.iter().any(|&v| v != 0.0), "plays again once frames arrive");
    assert!(e.position() > B * 20);
    drop(w);
    render_f64(&mut e, &mut rec, 200);
    assert_eq!(rec.ended, 1);
}

#[test]
fn seeking_past_the_decoded_part_plays_from_there_once_it_arrives() {
    let x: Vec<f64> = (0..B * 100).map(|i| i as f64 / (B * 100) as f64 * 0.5).collect();
    let (t, mut w) = Track::streaming(2, x.len(), x.len(), SR as u32);
    w.append(&[&x[..B * 10], &x[..B * 10]]);
    let mut e = Engine::new(cfg());
    e.load(t.clone());
    e.seek(B * 60);
    assert_eq!(e.position(), B * 60, "not clamped to the decoded part");
    e.snap();
    e.play();
    let mut rec = Rec::default();
    render_f64(&mut e, &mut rec, 5);
    assert_eq!(e.position(), B * 60, "waits for the decoder");
    w.append(&[&x[B * 10..], &x[B * 10..]]);
    render_f64(&mut e, &mut rec, 5);
    assert!(e.position() > B * 60);
    assert_eq!(t.expected_len(), x.len());
}

#[test]
fn a_track_longer_than_its_reservation_keeps_what_fits_and_reports_it() {
    let (t, mut w) = Track::streaming(2, 100, 80, SR as u32);
    let a = vec![0.1f64; 150];
    assert_eq!(w.append(&[&a, &a]), 100);
    assert_eq!(w.append(&[&a, &a]), 0);
    let t2 = w.finish();
    assert!(Arc::ptr_eq(&t, &t2));
    assert!(t.is_complete());
    assert_eq!(t.len(), 100);
    assert_eq!(t.expected_len(), 100);
}

#[test]
fn mono_streaming_track_feeds_both_sides() {
    let (t, mut w) = Track::streaming(1, 10, 10, SR as u32);
    let a: Vec<f64> = (0..10).map(|i| i as f64).collect();
    w.append(&[&a]);
    assert_eq!(t.channel(1).to_vec(), a);
    assert_eq!(t.channel_count(), 1);
}

// ---- real-time upsampling (on-demand view) ---------------------------------------------------

fn noise64(n: usize, seed: u32) -> Vec<f64> {
    noise(n, 0.5, seed).into_iter().map(f64::from).collect()
}

#[test]
fn upsampled_view_is_bit_identical_to_the_offline_converter() {
    use veliq_core::resample::resample_f64;
    for l in [2usize, 4, 8] {
        let x = noise64(5_000, 7 + l as u32);
        let y = noise64(5_000, 99 + l as u32);
        let src = Arc::new(Track::new(vec![x.clone(), y.clone()], 44_100));
        let view = Track::upsampled(src, l);
        let ox = resample_f64(&x, 44_100, 44_100 * l as u32);
        let oy = resample_f64(&y, 44_100, 44_100 * l as u32);
        assert_eq!(view.len(), ox.len());
        assert_eq!(view.sample_rate, 44_100 * l as u32);
        for i in 0..ox.len() {
            assert_eq!(view.sample_at(0, i).to_bits(), ox[i].to_bits(), "x{l} L {i}");
            assert_eq!(view.sample_at(1, i).to_bits(), oy[i].to_bits(), "x{l} R {i}");
        }
        assert_eq!(view.true_peak(), Track::new(vec![ox, oy], 44_100 * l as u32).true_peak(), "x{l} true peak");
    }
}

#[test]
fn upsampled_view_of_a_decoding_track_only_exposes_finished_samples() {
    use veliq_core::resample::resample_f64;
    let x = noise64(4_000, 5);
    let full = resample_f64(&x, 44_100, 88_200);
    let (src, mut w) = Track::streaming(1, x.len(), x.len(), 44_100);
    let view = Track::upsampled(src, 2);
    w.append(&[&x[..1_000]]);
    let n = view.len();
    assert!(n > 0 && n < 2_000, "holds back the filter's look-ahead: {n}");
    for i in 0..n {
        assert_eq!(view.sample_at(0, i).to_bits(), full[i].to_bits(), "{i}");
    }
    assert!(!view.is_complete());
    assert_eq!(view.expected_len(), 8_000);
    w.append(&[&x[1_000..]]);
    drop(w);
    assert!(view.is_complete());
    assert_eq!(view.len(), full.len());
    for i in 0..full.len() {
        assert_eq!(view.sample_at(0, i).to_bits(), full[i].to_bits(), "{i}");
    }
}

#[test]
fn engine_plays_the_view_exactly_like_a_pre_converted_track_including_seeks() {
    use veliq_core::resample::resample_f64;
    let x = noise64(B * 120, 21);
    let y = noise64(B * 120, 22);
    let converted = Arc::new(Track::new(vec![resample_f64(&x, 44_100, 88_200), resample_f64(&y, 44_100, 88_200)], 88_200));
    let view = Arc::new(Track::upsampled(Arc::new(Track::new(vec![x, y], 44_100)), 2));
    let run = |t: Arc<Track>| {
        let mut c = cfg();
        c.sample_rate = 88_200.0;
        let mut e = Engine::new(c);
        e.set_tone(ToneSettings { bass_db: 3.0, treble_db: -2.0, balance: 0.1 });
        e.load(t);
        e.snap();
        e.play();
        let mut rec = Rec::default();
        let (mut l1, mut r1) = render_f64(&mut e, &mut rec, 60);
        e.seek(B * 150);
        let (l2, r2) = render_f64(&mut e, &mut rec, 40);
        l1.extend(l2);
        r1.extend(r2);
        (l1, r1)
    };
    let (al, ar) = run(converted);
    let (bl, br) = run(view);
    for i in 0..al.len() {
        assert_eq!(al[i].to_bits(), bl[i].to_bits(), "L {i}");
        assert_eq!(ar[i].to_bits(), br[i].to_bits(), "R {i}");
    }
}

// ---- bit-exactness accounting (drives the app's bit-perfect indicator) ----------------------

#[derive(Default)]
struct Fid {
    exact: u64,
    processed: u64,
}

impl Sink for Fid {
    fn meter(&mut self, _f: &[f32; METER_STRIDE]) {}
    fn latency(&mut self, _t: usize) {}
    fn spectrum(&mut self, _c: &[f32]) {}
    fn transport(&mut self, _p: usize, _pl: bool) {}
    fn ended(&mut self) {}
    fn fidelity(&mut self, exact: u32, processed: u32) {
        self.exact += exact as u64;
        self.processed += processed as u64;
    }
}

fn run_fid(e: &mut Engine, blocks: usize) -> (Fid, Vec<f64>) {
    let mut f = Fid::default();
    let mut out = Vec::new();
    let (mut bl, mut br) = ([0f64; B], [0f64; B]);
    for _ in 0..blocks {
        e.render_f64(&mut bl, &mut br, &mut f);
        out.extend_from_slice(&bl);
    }
    (f, out)
}

#[test]
fn fidelity_accounting_tracks_every_change_and_returns_to_exact() {
    let x = noise(SR as usize * 4, 0.2, 31);
    let mut e = Engine::new(cfg());
    e.load(track(x.clone(), x.clone()));
    e.snap();
    e.play();
    let (start, _) = run_fid(&mut e, 4); // de-click ramp in
    assert!(start.processed > 0);
    let (f, _) = run_fid(&mut e, 100);
    assert_eq!((f.exact, f.processed), (100 * B as u64, 0), "unity settings are exact");

    e.set_volume_db(-6.0);
    let (f, _) = run_fid(&mut e, 50);
    assert_eq!((f.exact, f.processed), (0, 50 * B as u64), "volume changes every sample");

    // Back to 0 dB: the smoothed gain must land on exactly 1.0 again.
    e.set_volume_db(0.0);
    let _ = run_fid(&mut e, 200);
    let (f, _) = run_fid(&mut e, 50);
    assert_eq!((f.exact, f.processed), (50 * B as u64, 0), "exact again after a volume move");

    e.set_tone(ToneSettings { bass_db: 2.0, treble_db: 0.0, balance: 0.0 });
    let (f, _) = run_fid(&mut e, 50);
    assert_eq!(f.exact, 0, "tone is processing");
}

#[test]
fn limiter_settles_back_to_exact_unity_after_reducing() {
    let n = SR as usize * 10;
    let mut x = noise(n, 0.2, 41);
    for v in &mut x[..SR as usize / 2] {
        *v *= 5.0; // well over the ceiling for half a second
    }
    let mut e = Engine::new(cfg());
    e.load(track(x.clone(), x.clone()));
    e.snap();
    e.play();
    let total = n / B - 4;
    let tail = (2.0 * SR) as usize / B;
    let (head, _) = run_fid(&mut e, total - tail);
    assert!(head.processed > SR as u64 / 4, "the limiter worked on the loud part");
    let (f, out) = run_fid(&mut e, tail);
    assert_eq!((f.exact, f.processed), (tail as u64 * B as u64, 0), "unity again, exactly");
    // and the samples really are the source's, delayed by the limiter's look-ahead
    let lat = e.latency_samples();
    let first = (total - tail) * B;
    for (i, &y) in out.iter().enumerate() {
        assert_eq!(y, x[first + i - lat] as f64, "sample {}", first + i);
    }
}

// ---- compact storage (f32 where exact) ------------------------------------------------------

#[test]
fn compact_storage_is_exact_and_halves_memory() {
    use veliq_core::pcm::{Pcm, Storage};
    // 24-bit sample values: every one fits a 32-bit float exactly
    let x: Vec<f64> = (0..10_000usize)
        .map(|i| ((i * 7919) % 16_777_216) as f64 / 8_388_608.0 - 1.0)
        .collect();
    let a = Track::compact(vec![x.clone(), x.clone()], 96_000, Storage::F32);
    let b = Track::new(vec![x.clone(), x.clone()], 96_000);
    assert_eq!(a.storage(), Storage::F32);
    assert_eq!(b.storage(), Storage::F64);
    assert_eq!(a.memory_bytes() * 2, b.memory_bytes());
    assert!(matches!(a.channel(0), Pcm::F32(_)));
    for (i, v) in x.iter().enumerate() {
        assert_eq!(a.sample_at(0, i).to_bits(), v.to_bits(), "sample {i}");
    }
    assert_eq!(a.quick_scan().true_peak_dbtp, b.quick_scan().true_peak_dbtp);
    assert_eq!(a.true_peak(), b.true_peak());
    assert_eq!(a.waveform(64), b.waveform(64));
    // an upsampled view reads a compact track exactly like a 64-bit one
    let ua = Track::upsampled(Arc::new(a), 2);
    let ub = Track::upsampled(Arc::new(b), 2);
    for i in 0..4_000 {
        assert_eq!(ua.sample_at(1, i).to_bits(), ub.sample_at(1, i).to_bits(), "upsampled {i}");
    }
}

#[test]
fn streaming_f32_track_stores_decoded_blocks_exactly() {
    use veliq_core::pcm::Storage;
    let (t, mut w) = Track::streaming_as(Storage::F32, 2, 100, 100, 44_100);
    let a: Vec<f64> = (0..50).map(|i| (i as f64 - 25.0) / 32_768.0).collect();
    assert_eq!(w.append(&[&a, &a]), 50);
    let _ = w.finish();
    assert_eq!(t.channel(1).to_vec(), a);
    assert!(t.is_complete());
}
