use crate::loudness::KWeightingFilter;

const SNAPSHOT_FRAMES: usize = 512;

#[derive(Clone)]
pub struct OutputAnalysisFrame {
    pub sample_rate: f64,
    pub frames: usize,
    pub weighted: f64,
    pub left: f64,
    pub right: f64,
    pub cross: f64,
    pub peak: f32,
    pub samples: [f32; SNAPSHOT_FRAMES * 2],
    pub sample_count: usize,
}

impl OutputAnalysisFrame {
    fn new(sample_rate: f64) -> Self {
        Self {
            sample_rate,
            frames: 0,
            weighted: 0.0,
            left: 0.0,
            right: 0.0,
            cross: 0.0,
            peak: 0.0,
            samples: [0.0; SNAPSHOT_FRAMES * 2],
            sample_count: 0,
        }
    }

    /// Merge audio durations if the UI thread has not consumed the previous packet.
    pub fn merge(slot: &mut Option<Self>, frame: Self) {
        if let Some(previous) = slot.as_mut().filter(|f| f.sample_rate == frame.sample_rate) {
            previous.frames += frame.frames;
            previous.weighted += frame.weighted;
            previous.left += frame.left;
            previous.right += frame.right;
            previous.cross += frame.cross;
            previous.peak = previous.peak.max(frame.peak);
            previous.samples = frame.samples;
            previous.sample_count = frame.sample_count;
        } else {
            *slot = Some(frame);
        }
    }
}

pub struct OutputAnalysisTap {
    filters: [KWeightingFilter; 2],
    frame: OutputAnalysisFrame,
    packet_frames: usize,
}

impl OutputAnalysisTap {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            filters: [KWeightingFilter::new(sample_rate), KWeightingFilter::new(sample_rate)],
            frame: OutputAnalysisFrame::new(sample_rate),
            packet_frames: (sample_rate / 30.0).round().max(1.0) as usize,
        }
    }

    pub fn push(&mut self, left: &[f32], right: &[f32], mut publish: impl FnMut(OutputAnalysisFrame)) {
        for (&left, &right) in left.iter().zip(right) {
            self.push_sample(f64::from(left), f64::from(right), &mut publish);
        }
    }

    pub fn push_f64(&mut self, left: &[f64], right: &[f64], mut publish: impl FnMut(OutputAnalysisFrame)) {
        for (&left, &right) in left.iter().zip(right) {
            self.push_sample(left, right, &mut publish);
        }
    }

    #[inline]
    fn push_sample(&mut self, l: f64, r: f64, publish: &mut impl FnMut(OutputAnalysisFrame)) {
        let a = self.filters[0].tick(l);
        let b = self.filters[1].tick(r);
        let frame = &mut self.frame;
        frame.weighted += a * a + b * b;
        frame.left += l * l;
        frame.right += r * r;
        frame.cross += l * r;
        frame.peak = frame.peak.max(l.abs() as f32).max(r.abs() as f32);
        if frame.frames < SNAPSHOT_FRAMES {
            let offset = frame.frames * 2;
            frame.samples[offset] = l as f32;
            frame.samples[offset + 1] = r as f32;
        }
        frame.frames += 1;
        if frame.frames == self.packet_frames {
            frame.sample_count = frame.frames.min(SNAPSHOT_FRAMES) * 2;
            let rate = frame.sample_rate;
            publish(std::mem::replace(frame, OutputAnalysisFrame::new(rate)));
        }
    }
}
