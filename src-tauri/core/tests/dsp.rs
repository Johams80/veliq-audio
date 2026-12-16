use veliq_core::fft::Fft;
use veliq_core::loudness::{analyze_loudness, quick_scan, waveform_peaks};
use veliq_core::output_analysis::{OutputAnalysisFrame, OutputAnalysisTap};
use veliq_core::oversampler::measure_true_peak;
use veliq_core::spectrum::SpectrumAnalyzer;
use veliq_core::tone::{biquad_response_db, shelf_coeffs, Shelf, ToneControl, ToneSettings};

const SR: f64 = 48000.0;
fn sine(f: f64, secs: f64, amp: f64) -> Vec<f32> {
    (0..(secs * SR) as usize).map(|i| (amp * (2.0 * std::f64::consts::PI * f * i as f64 / SR).sin()) as f32).collect()
}

#[test]
fn fft_round_trip() {
    let f = Fft::new(1024);
    let x: Vec<f64> = (0..1024).map(|i| ((i * 37 % 101) as f64 / 50.0) - 1.0).collect();
    let (mut re, mut im) = (x.clone(), vec![0.0; 1024]);
    f.forward(&mut re, &mut im);
    f.inverse(&mut re, &mut im);
    for i in 0..1024 {
        assert!((re[i] - x[i]).abs() < 1e-12);
    }
}

#[test]
fn bs1770_sine_reference_levels() {
    // A 997 Hz sine at -20 dBFS on both channels reads -20 - 3.01 + 3.01 (stereo sum) = -20.0 LUFS +/- 0.1... precisely:
    // one channel at 0 dBFS = -3.01 LUFS; two channels add 3.01 dB -> 0 dBFS sine stereo = 0.0 LUFS.
    let x = sine(997.0, 10.0, 0.1);
    let r = analyze_loudness(&[&x, &x], SR);
    assert!((r.integrated_lufs - -20.0).abs() < 0.1, "{}", r.integrated_lufs);
    let q = quick_scan(&[&x, &x], SR);
    assert!((q.integrated_lufs - r.integrated_lufs).abs() < 1e-9);
    assert!((q.sample_peak_dbfs - -20.0).abs() < 0.01);
    assert_eq!(q.clip_events, 0);
    assert!((r.crest_factor_db - 3.01).abs() < 0.05);
}

#[test]
fn true_peak_reads_inter_sample_overs() {
    // fs/4 sine with 45 deg phase: samples at 0.707 of the true peak
    let x: Vec<f32> = (0..48000).map(|i| (std::f64::consts::FRAC_PI_2 * i as f64 + std::f64::consts::FRAC_PI_4).sin() as f32).collect();
    let tp = 20.0 * measure_true_peak(&x, 4).log10();
    assert!(tp > -0.2, "true peak {tp}");
    let sp = x.iter().fold(0f32, |m, v| m.max(v.abs()));
    assert!(20.0 * (sp as f64).log10() < -2.9);
}

#[test]
fn clipped_runs_are_counted() {
    let mut x = sine(100.0, 1.0, 1.5);
    x.iter_mut().for_each(|v| *v = v.clamp(-1.0, 1.0));
    let q = quick_scan(&[&x], SR);
    assert!(q.clip_events >= 199 && q.clipped_samples > 1000);
}

#[test]
fn tone_shelves_and_flat_bypass() {
    let c = shelf_coeffs(Shelf::Low, 105.0, 6.0, SR);
    assert!((biquad_response_db(&c, 20.0, SR) - 6.0).abs() < 0.3);
    assert!(biquad_response_db(&c, 5000.0, SR).abs() < 0.1);
    let mut t = ToneControl::new(SR);
    t.set(ToneSettings { bass_db: 0.0, treble_db: 0.0, balance: 0.0 });
    assert!(t.is_flat());
    t.set(ToneSettings { bass_db: 0.0, treble_db: 0.0, balance: 0.5 });
    t.snap();
    let mut f = [1.0, 1.0];
    t.process_frame(&mut f);
    assert_eq!(f, [0.5, 1.0]);
}

#[test]
fn tone_shelf_is_stable_at_16khz_and_controls_fade_to_unity() {
    let rate = 16_000.0;
    let midpoint = 7_200.0;
    let mut tone = ToneControl::new(rate);
    let flat = ToneSettings { bass_db: 0.0, treble_db: 0.0, balance: 0.0 };
    tone.set(ToneSettings { treble_db: 6.0, ..flat });
    let mut first = [0.25; 2];
    tone.process_frame(&mut first);
    assert_eq!(first, [0.25; 2]);
    let (mut input_power, mut output_power) = (0.0f64, 0.0f64);
    for i in 0..16_000 {
        let input = 0.1 * (2.0 * std::f64::consts::PI * midpoint * i as f64 / rate).sin();
        let mut frame = [input; 2];
        tone.process_frame(&mut frame);
        if i >= 8_000 {
            input_power += input * input;
            output_power += frame[0] * frame[0];
        }
    }
    let gain = 10.0 * (output_power / input_power).log10();
    assert!((gain - 3.0).abs() < 0.01, "{gain}");
    tone.set(flat);
    for _ in 0..350 {
        let mut frame = [0.25; 2];
        tone.process_frame(&mut frame);
    }
    assert!(tone.is_flat());
    let mut frame = [0.25, -0.3];
    tone.process_frame(&mut frame);
    assert_eq!(frame, [0.25, -0.3]);
}

#[test]
fn spectrum_is_calibrated_to_dbfs() {
    let mut a = SpectrumAnalyzer::new(4096, 1024);
    let x = sine(1500.0, 0.5, 1.0);
    let mut best = -300f32;
    a.push(&x, &mut |col| {
        let k = (1500.0 / SR * 4096.0).round() as usize;
        best = best.max(col[k]);
    });
    assert!(best.abs() < 0.2, "full-scale sine reads {best} dB");
}

#[test]
fn waveform_overview() {
    let x = sine(10.0, 1.0, 0.8);
    let p = waveform_peaks(&[&x], 100);
    assert_eq!(p[0].len(), 200);
    assert!(p[0].iter().cloned().fold(0f32, f32::max) > 0.79);
}

#[test]
fn resampler_keeps_tones_and_rejects_aliases() {
    use veliq_core::resample::resample;
    let fs = 88200.0;
    let n = 88200;
    let tone = |f: f64, a: f64| (0..n).map(move |i| (a * (2.0 * std::f64::consts::PI * f * i as f64 / fs).sin()) as f32);
    // 1 kHz at -6 dBFS plus 30 kHz (above the new Nyquist, must be removed)
    let x: Vec<f32> = tone(1000.0, 0.5).zip(tone(30000.0, 0.5)).map(|(a, b)| a + b).collect();
    let y = resample(&x, 88200, 48000);
    assert_eq!(y.len(), 48000);
    let amp = |sig: &[f32], f: f64, sr: f64| {
        let (mut re, mut im, mut ws) = (0.0, 0.0, 0.0);
        let a = sig.len() / 4;
        let l = sig.len() / 2;
        for i in 0..l {
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / l as f64).cos();
            let t = (a + i) as f64;
            re += sig[a + i] as f64 * w * (2.0 * std::f64::consts::PI * f * t / sr).cos();
            im -= sig[a + i] as f64 * w * (2.0 * std::f64::consts::PI * f * t / sr).sin();
            ws += w;
        }
        2.0 * (re * re + im * im).sqrt() / ws
    };
    let keep = 20.0 * (amp(&y, 1000.0, 48000.0) / 0.5).log10();
    assert!(keep.abs() < 0.05, "1 kHz level change {keep} dB");
    // 30 kHz would alias to 18 kHz in a naive converter
    let alias = 20.0 * (amp(&y, 18000.0, 48000.0) / 0.5).log10();
    assert!(alias < -90.0, "alias at {alias} dB");
    // upsampling round trip
    let up = resample(&sine(1000.0, 1.0, 0.5), 48000, 96000);
    assert_eq!(up.len(), 96000);
    assert!((20.0 * (amp(&up, 1000.0, 96000.0) / 0.5).log10()).abs() < 0.05);

    // 2× upsampling (44.1 -> 88.2 kHz): flat across the audio band, no images above the old Nyquist
    let src: Vec<f32> = (0..44100)
        .map(|i| {
            let t = i as f64 / 44100.0;
            (0.25 * (2.0 * std::f64::consts::PI * 1000.0 * t).sin() + 0.25 * (2.0 * std::f64::consts::PI * 18000.0 * t).sin()) as f32
        })
        .collect();
    let up2 = resample(&src, 44100, 88200);
    assert_eq!(up2.len(), 88200);
    for f in [1000.0, 18000.0] {
        let lv = 20.0 * (amp(&up2, f, 88200.0) / 0.25).log10();
        assert!(lv.abs() < 0.05, "{f} Hz level change {lv} dB");
    }
    // images of 1 kHz and 18 kHz at 43.1 kHz and 26.1 kHz
    for f in [43100.0, 26100.0] {
        let im = 20.0 * (amp(&up2, f, 88200.0) / 0.25).log10();
        assert!(im < -90.0, "image at {f} Hz: {im} dB");
    }
}

#[test]
fn streaming_upsampler_matches_the_offline_filter() {
    use veliq_core::resample::{resample, StreamUpsampler};
    let x: Vec<f32> = (0..5000).map(|i| (i as f32 * 0.037).sin() * 0.6 + (i as f32 * 0.71).sin() * 0.2).collect();
    for l in [2usize, 4, 8] {
        let offline = resample(&x, 44100, 44100 * l as u32);
        let mut up = StreamUpsampler::new(l, 300);
        let mut stream = vec![0.0f32; x.len() * l];
        // uneven block sizes, as an audio callback delivers them
        let mut pos = 0;
        for (i, n) in [1usize, 300, 7, 128, 255].iter().cycle().enumerate() {
            if pos >= x.len() || i > 10_000 {
                break;
            }
            let n = (*n).min(x.len() - pos);
            up.process(&x[pos..pos + n], &mut stream[pos * l..(pos + n) * l]);
            pos += n;
        }
        let k = up.latency();
        let mut worst = 0.0f32;
        for i in 0..(x.len() - k) * l {
            worst = worst.max((stream[i + k * l] - offline[i]).abs());
        }
        assert!(worst < 1e-5, "{l}x: streaming differs from offline by {worst}");
    }
}

#[test]
fn output_analysis_merges_rendered_audio_without_losing_channel_power() {
    let left = sine(997.0, 0.1, 0.25);
    let right: Vec<f32> = left.iter().map(|&sample| -0.5 * sample).collect();
    let mut tap = OutputAnalysisTap::new(SR);
    let mut pending = None;
    for (l, r) in left.chunks(256).zip(right.chunks(256)) {
        tap.push(l, r, |frame| OutputAnalysisFrame::merge(&mut pending, frame));
    }
    let captured = pending.expect("three complete packets");
    assert_eq!(captured.frames, 4800);
    assert_eq!(captured.sample_count, 1024);
    assert_eq!(captured.samples[0], left[3200]);
    assert_eq!(captured.samples[1], right[3200]);
    assert!(captured.weighted > 0.0);
    assert!((captured.peak - 0.25).abs() < 0.0001);
    assert!((captured.cross / (captured.left * captured.right).sqrt() + 1.0).abs() < 1e-9);
}

#[test]
fn parallel_true_peak_equals_the_serial_scan_exactly() {
    use veliq_core::oversampler::{measure_true_peak_f64, measure_true_peak_f64_serial};
    let mut s: u64 = 99;
    // Long enough to split across cores; an inter-sample over sits right on a segment boundary region.
    let n = (1usize << 22) + 12_345;
    let x: Vec<f64> = (0..n)
        .map(|i| {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            let noise = (s as f64 / u64::MAX as f64 - 0.5) * 0.4;
            let tone = if (n / 2 - 64..n / 2 + 64).contains(&i) { (i as f64 * 1.9).sin() * 0.97 } else { 0.0 };
            noise + tone
        })
        .collect();
    assert_eq!(measure_true_peak_f64(&x, 4), measure_true_peak_f64_serial(&x, 4));
}

/// The upsampling filter's high-end target: flat to within 0.001 dB up to 20 kHz (44.1 kHz
/// material) and every image of the audio band below -150 dB.
#[test]
fn upsampling_filter_meets_the_high_end_spec() {
    use veliq_core::resample::resample_f64;
    use std::f64::consts::PI;
    let fs = 44_100.0;
    let n = 44_100;
    let tone = |f: f64| -> Vec<f64> { (0..n).map(|i| 0.25 * (2.0 * PI * f * i as f64 / fs).sin()).collect() };
    // Level at exactly `f` (Hann-windowed correlation over the middle half, away from the edges).
    let amp = |sig: &[f64], f: f64, sr: f64| {
        let (mut re, mut im, mut ws) = (0.0, 0.0, 0.0);
        let a = sig.len() / 4;
        let l = sig.len() / 2;
        for i in 0..l {
            let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / l as f64).cos();
            let t = (a + i) as f64;
            re += sig[a + i] * w * (2.0 * PI * f * t / sr).cos();
            im -= sig[a + i] * w * (2.0 * PI * f * t / sr).sin();
            ws += w;
        }
        2.0 * (re * re + im * im).sqrt() / ws
    };
    for l in [2u32, 8] {
        let sr = fs * l as f64;
        for f in [1_000.0, 10_000.0, 20_000.0] {
            let up = resample_f64(&tone(f), 44_100, 44_100 * l);
            let lv = 20.0 * (amp(&up, f, sr) / 0.25).log10();
            assert!(lv.abs() < 0.001, "x{l}: {f} Hz level {lv} dB");
        }
        // A 21 kHz tone images at 44.1 - 21 = 23.1 kHz (and 65.1 kHz ...).
        let up = resample_f64(&tone(21_000.0), 44_100, 44_100 * l);
        for image in [23_100.0, 65_100.0] {
            if image < sr / 2.0 {
                let lv = 20.0 * (amp(&up, image, sr) / 0.25).log10();
                assert!(lv < -150.0, "x{l}: image at {image} Hz is {lv} dB");
            }
        }
    }
    // Arbitrary ratio (device cannot run the file's rate): 96 -> 44.1 kHz, a 30 kHz tone must
    // not alias to 14.1 kHz, and 20 kHz stays flat.
    let fs = 96_000.0;
    let x: Vec<f64> = (0..96_000)
        .map(|i| {
            let t = i as f64 / fs;
            0.25 * (2.0 * PI * 20_000.0 * t).sin() + 0.25 * (2.0 * PI * 30_000.0 * t).sin()
        })
        .collect();
    let y = resample_f64(&x, 96_000, 44_100);
    let flat = 20.0 * (amp(&y, 20_000.0, 44_100.0) / 0.25).log10();
    assert!(flat.abs() < 0.001, "20 kHz after 96 -> 44.1 kHz: {flat} dB");
    let alias = 20.0 * (amp(&y, 14_100.0, 44_100.0) / 0.25).log10();
    assert!(alias < -150.0, "alias at {alias} dB");
}
