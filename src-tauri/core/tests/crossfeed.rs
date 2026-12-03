use veliq_core::crossfeed::{Crossfeed, CrossfeedLevel};

const FS: f64 = 48_000.0;

fn run(cf: &mut Crossfeed, l: &[f64], r: &[f64]) -> (Vec<f64>, Vec<f64>) {
    let mut ol = Vec::with_capacity(l.len());
    let mut or = Vec::with_capacity(l.len());
    for i in 0..l.len() {
        let mut fr = [l[i], r[i]];
        cf.process_frame(&mut fr);
        ol.push(fr[0]);
        or.push(fr[1]);
    }
    (ol, or)
}
fn sine(f: f64, n: usize) -> Vec<f64> {
    (0..n)
        .map(|i| 0.5 * (2.0 * std::f64::consts::PI * f * i as f64 / FS).sin())
        .collect()
}
fn rms(x: &[f64]) -> f64 {
    (x.iter().map(|v| v * v).sum::<f64>() / x.len() as f64).sqrt()
}

#[test]
fn off_is_bit_exact() {
    let mut cf = Crossfeed::new(FS);
    cf.set(CrossfeedLevel::Off);
    assert!(cf.is_bypassed());
    let l = sine(440.0, 4800);
    let r = sine(660.0, 4800);
    let (ol, or) = run(&mut cf, &l, &r);
    assert_eq!((ol, or), (l, r));
}

#[test]
fn hard_panned_bass_reaches_the_other_ear_treble_mostly_does_not() {
    for (level, min_bass_feed) in [
        (CrossfeedLevel::Light, -14.0),
        (CrossfeedLevel::Medium, -10.5),
        (CrossfeedLevel::Strong, -9.0),
    ] {
        let mut cf = Crossfeed::new(FS);
        cf.set(level);
        cf.snap();
        let n = 48_000;
        let zero = vec![0.0; n];
        let (bl, br) = run(&mut cf, &sine(100.0, n), &zero);
        let feed_bass = 20.0 * (rms(&br[24_000..]) / rms(&bl[24_000..])).log10();
        let mut cf2 = Crossfeed::new(FS);
        cf2.set(level);
        cf2.snap();
        let (tl, tr) = run(&mut cf2, &sine(8000.0, n), &zero);
        let feed_treble = 20.0 * (rms(&tr[24_000..]) / rms(&tl[24_000..])).log10();
        assert!(
            feed_bass > min_bass_feed && feed_bass < -3.0,
            "{level:?}: bass feed {feed_bass} dB"
        );
        assert!(
            feed_treble < feed_bass - 12.0,
            "{level:?}: treble feed {feed_treble} dB vs bass {feed_bass}"
        );
    }
}

#[test]
fn centred_mono_keeps_its_level() {
    let mut cf = Crossfeed::new(FS);
    cf.set(CrossfeedLevel::Strong);
    cf.snap();
    let x = sine(1000.0, 48_000);
    let (ol, _) = run(&mut cf, &x, &x);
    let change = 20.0 * (rms(&ol[24_000..]) / rms(&x[24_000..])).log10();
    // bs2b keeps centred sound within ~1.5 dB (it normalises for the bass it adds)
    assert!(change.abs() < 2.0, "mono level change {change} dB");
}

#[test]
fn switching_levels_is_click_free_and_off_returns_to_bypass() {
    let mut cf = Crossfeed::new(FS);
    let l = sine(300.0, 48_000);
    let zero = vec![0.0; 48_000];
    let mut ol = Vec::new();
    let mut or = Vec::new();
    for i in 0..l.len() {
        match i {
            4800 => cf.set(CrossfeedLevel::Strong),
            19_200 => cf.set(CrossfeedLevel::Light),
            33_600 => cf.set(CrossfeedLevel::Off),
            _ => {}
        }
        let mut fr = [l[i], zero[i]];
        cf.process_frame(&mut fr);
        ol.push(fr[0]);
        or.push(fr[1]);
    }
    let max_step = |x: &[f64]| {
        x.windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0, f64::max)
    };
    // a 300 Hz sine at 0.5 moves at most 0.5·2π·300/48000 ≈ 0.0196 per sample
    assert!(max_step(&ol) < 0.03, "left steps {}", max_step(&ol));
    assert!(max_step(&or) < 0.03, "right steps {}", max_step(&or));
    assert!(cf.is_bypassed());
    assert_eq!(&ol[40_000..], &l[40_000..]);
}
