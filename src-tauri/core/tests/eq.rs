use veliq_core::eq::{band_coeffs, BandKind, EqBand, EqSettings, ParametricEq, EQ_FLAT};
use veliq_core::tone::biquad_response_db;

const FS: f64 = 48_000.0;

fn band(kind: BandKind, freq: f64, gain_db: f64, q: f64) -> EqBand {
    EqBand {
        kind,
        freq,
        gain_db,
        q,
        enabled: true,
    }
}

fn sine(f: f64, n: usize, amp: f64) -> Vec<f64> {
    (0..n)
        .map(|i| amp * (2.0 * std::f64::consts::PI * f * i as f64 / FS).sin())
        .collect()
}

/// Run a mono signal (both channels) through an EQ and return the left channel.
fn run(eq: &mut ParametricEq, x: &[f64]) -> Vec<f64> {
    x.iter()
        .map(|&v| {
            let mut fr = [v, v];
            eq.process_frame(&mut fr);
            fr[0]
        })
        .collect()
}

fn rms_db(x: &[f64]) -> f64 {
    10.0 * (x.iter().map(|v| v * v).sum::<f64>() / x.len() as f64).log10()
}

#[test]
fn flat_eq_is_skipped_and_bit_exact() {
    let mut eq = ParametricEq::new(FS);
    // a band at 0 dB and a disabled band are both "flat"
    let s = EqSettings::from_slice(
        &[
            band(BandKind::Bell, 1000.0, 0.0, 1.0),
            EqBand {
                enabled: false,
                ..band(BandKind::LowCut, 80.0, 0.0, 0.7)
            },
        ],
        0.0,
    );
    assert!(s.is_flat());
    eq.set(&s);
    assert!(eq.is_bypassed());
    let x = sine(997.0, 4800, 0.7);
    assert_eq!(run(&mut eq, &x), x);
}

#[test]
fn bands_have_the_textbook_responses() {
    let bell = band_coeffs(&band(BandKind::Bell, 1000.0, 6.0, 1.0), FS);
    assert!((biquad_response_db(&bell, 1000.0, FS) - 6.0).abs() < 0.01);
    assert!(biquad_response_db(&bell, 100.0, FS).abs() < 0.2);
    assert!(biquad_response_db(&bell, 10_000.0, FS).abs() < 0.2);

    let lo = band_coeffs(&band(BandKind::LowShelf, 100.0, 5.0, 0.707), FS);
    assert!((biquad_response_db(&lo, 20.0, FS) - 5.0).abs() < 0.2);
    assert!((biquad_response_db(&lo, 100.0, FS) - 2.5).abs() < 0.1); // half gain at the corner
    assert!(biquad_response_db(&lo, 5000.0, FS).abs() < 0.05);

    let hi = band_coeffs(&band(BandKind::HighShelf, 8000.0, -3.0, 0.707), FS);
    assert!((biquad_response_db(&hi, 20_000.0, FS) + 3.0).abs() < 0.3);
    assert!(biquad_response_db(&hi, 500.0, FS).abs() < 0.05);

    let hp = band_coeffs(
        &band(BandKind::LowCut, 80.0, 0.0, std::f64::consts::FRAC_1_SQRT_2),
        FS,
    );
    assert!((biquad_response_db(&hp, 80.0, FS) + 3.01).abs() < 0.05); // Butterworth −3 dB corner
    assert!(biquad_response_db(&hp, 20.0, FS) < -23.0); // 12 dB/oct
    assert!(biquad_response_db(&hp, 1000.0, FS).abs() < 0.05);

    let lp = band_coeffs(
        &band(
            BandKind::HighCut,
            12_000.0,
            0.0,
            std::f64::consts::FRAC_1_SQRT_2,
        ),
        FS,
    );
    assert!((biquad_response_db(&lp, 12_000.0, FS) + 3.01).abs() < 0.05);
    assert!(biquad_response_db(&lp, 1000.0, FS).abs() < 0.05);
}

#[test]
fn processing_matches_the_designed_gain() {
    let mut eq = ParametricEq::new(FS);
    eq.set(&EqSettings::from_slice(
        &[band(BandKind::Bell, 1000.0, 6.0, 1.0)],
        -2.0,
    ));
    eq.snap();
    let x = sine(1000.0, 48_000, 0.25);
    let y = run(&mut eq, &x);
    let gain = rms_db(&y[24_000..]) - rms_db(&x[24_000..]);
    assert!(
        (gain - 4.0).abs() < 0.02,
        "bell +6 dB with −2 dB pre-amp gave {gain}"
    );
}

#[test]
fn changes_are_click_free_and_return_to_bypass() {
    let mut eq = ParametricEq::new(FS);
    let x = sine(1000.0, 48_000, 0.25);
    let mut y = Vec::with_capacity(x.len());
    let steps: [(usize, f64); 4] = [(9_600, 12.0), (19_200, -12.0), (28_800, 3.0), (38_400, 0.0)];
    let mut next = 0;
    for (i, &v) in x.iter().enumerate() {
        if next < steps.len() && i == steps[next].0 {
            eq.set(&EqSettings::from_slice(
                &[band(BandKind::Bell, 1000.0, steps[next].1, 1.0)],
                0.0,
            ));
            next += 1;
        }
        let mut fr = [v, v];
        eq.process_frame(&mut fr);
        y.push(fr[0]);
    }
    // A click is a sample-to-sample jump far larger than the loudest steady state can make:
    // a 1 kHz sine at +12 dB moves at most 0.25·4·2π·1000/48000 ≈ 0.131 per sample.
    let max_step = y
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f64::max);
    assert!(max_step < 0.15, "largest sample step {max_step}");
    assert!(eq.is_bypassed(), "flat again after the last fade");
    // and once bypassed it is bit-exact again
    assert_eq!(&y[40_000..], &x[40_000..]);
}

#[test]
fn ten_bands_and_cuts_together_stay_stable() {
    let mut eq = ParametricEq::new(FS);
    let bands = [
        band(BandKind::LowCut, 20.0, 0.0, 0.707),
        band(BandKind::LowShelf, 90.0, 4.0, 0.707),
        band(BandKind::Bell, 250.0, -2.0, 1.2),
        band(BandKind::Bell, 1000.0, 1.0, 0.8),
        band(BandKind::Bell, 3000.0, -3.0, 2.0),
        band(BandKind::Bell, 6000.0, 2.0, 4.0),
        band(BandKind::Bell, 8000.0, -6.0, 8.0),
        band(BandKind::HighShelf, 10_000.0, 2.0, 0.707),
        band(BandKind::HighCut, 19_000.0, 0.0, 0.707),
        band(BandKind::Bell, 40.0, 3.0, 1.0),
    ];
    eq.set(&EqSettings::from_slice(&bands, -4.0));
    eq.snap();
    // white-ish noise for 2 s: output stays finite and bounded
    let mut seed = 1u64;
    let x: Vec<f64> = (0..96_000)
        .map(|_| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((seed >> 33) as f64 / (1u64 << 31) as f64 - 0.5) * 0.5
        })
        .collect();
    let y = run(&mut eq, &x);
    assert!(y.iter().all(|v| v.is_finite() && v.abs() < 2.0));
    assert_eq!(EQ_FLAT.count, 0);
}
