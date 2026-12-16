import { describe, expect, it } from 'vitest';
import { APP_CONFIG } from '../../src/config/app.config';
import { EngineCore, type TelemetrySink } from '../../src/audio/engine/engineCore';
import type { EngineCoreConfig } from '../../src/audio/engine/protocol';
import { MF } from '../../src/audio/telemetry/meterBallistics';
import { gainToDb } from '../../src/audio/dsp/units';
import { denseTruePeak, sine, whiteNoise } from '../helpers/signals';
import { CONVOLUTION_PARTITION_SIZE, prepareImpulse } from '../../src/audio/dsp/convolution';

const SR = 48000;
const BLOCK = 128;

function config(over: Partial<EngineCoreConfig['limiter']> = {}): EngineCoreConfig {
  const L = APP_CONFIG.audio.limiter;
  return {
    sampleRate: SR,
    crossfadeMs: APP_CONFIG.audio.abCrossfadeMs,
    declickMs: APP_CONFIG.audio.declickMs,
    fftSize: 1024,
    hopFraction: 0.25,
    analyzeSpectrum: true,
    limiter: { enabled: true, ceilingDbtp: -1, lookaheadMs: L.lookaheadMs, releaseMs: L.releaseMs, oversample: 4, ...over },
  };
}

function recordingSink() {
  const meters: Float32Array[] = [];
  let columns = 0;
  let ended = 0;
  let gapless = 0;
  const sink: TelemetrySink = {
    meter: (f) => meters.push(f.slice()),
    spectrum: () => columns++,
    transport: () => undefined,
    ended: () => ended++,
    gaplessAdvanced: () => gapless++,
  };
  return { sink, meters, get columns() { return columns; }, get ended() { return ended; }, get gapless() { return gapless; } };
}

function render(core: EngineCore, blocks: number, onBlock?: (b: number) => void): Float32Array[] {
  const L = new Float32Array(blocks * BLOCK);
  const R = new Float32Array(blocks * BLOCK);
  for (let b = 0; b < blocks; b++) {
    onBlock?.(b);
    const outL = new Float32Array(BLOCK);
    const outR = new Float32Array(BLOCK);
    core.render([outL, outR], BLOCK);
    L.set(outL, b * BLOCK);
    R.set(outR, b * BLOCK);
  }
  return [L, R];
}

function startedCore(src: Float32Array[], cfg = config()) {
  const rec = recordingSink();
  const core = new EngineCore(cfg, rec.sink);
  core.load(src);
  core.setVolumeDb(0);
  core.snapVolume();
  core.play();
  return { core, rec };
}

describe('EngineCore — latency-compensated A/B', () => {
  it('includes the FIR hop in chain latency and keeps Raw sample-aligned', () => {
    const x = sine(SR, 440, SR, 0.1);
    const rec = recordingSink();
    const core = new EngineCore(config(), rec.sink);
    core.load([x, x]);
    core.setConvolutionKernel(prepareImpulse(Float32Array.of(1)));
    core.setConvolutionState(1, true);
    core.setAb('raw');
    core.setVolumeDb(0);
    core.snapVolume();
    core.play();
    const [out] = render(core, 200);
    const latency = core.latency.totalSamples;
    expect(core.latency.stages.some((s) => s.stage.includes('FIR convolution') && s.samples === CONVOLUTION_PARTITION_SIZE)).toBe(true);
    const from = Math.round((APP_CONFIG.audio.declickMs / 1000) * SR) + CONVOLUTION_PARTITION_SIZE + 2;
    for (let i = from; i < 20_000; i++) expect(out[i + latency]).toBeCloseTo(x[i]!, 5);
  });

  it('Raw Original output is the source delayed by exactly the chain latency', () => {
    const x = sine(SR, 440, SR, 0.25);
    const { core } = startedCore([x, x]);
    core.setAb('raw');
    const [L] = render(core, 200);
    const lat = core.latency.totalSamples;
    // Skip the declick fade-in at the very start.
    const from = Math.round((APP_CONFIG.audio.declickMs / 1000) * SR) + 2;
    for (let i = from; i < 20000; i++) expect(L[i + lat]).toBeCloseTo(x[i], 6);
  });

  it('Processed and Raw are sample-aligned (below the ceiling they are identical)', () => {
    const x = sine(SR, 1000, SR, 0.1);
    const a = startedCore([x, x]);
    const b = startedCore([x, x]);
    b.core.setAb('raw');
    // Let b's crossfade complete from processed → raw before comparing.
    const [pa] = render(a.core, 200);
    const [pb] = render(b.core, 200);
    let maxDiff = 0;
    for (let i = 2000; i < pa.length; i++) maxDiff = Math.max(maxDiff, Math.abs(pa[i] - pb[i]));
    expect(gainToDb(maxDiff)).toBeLessThan(-100);
  });

  it('A/B switching is click-free: crossfade spans the configured duration with no discontinuity', () => {
    // Loud signal so the processed path is actively limited and differs from raw.
    const x = sine(SR, 200, SR, 1.5);
    const { core } = startedCore([x, x]);
    const switchBlock = 100;
    const [L] = render(core, 200, (b) => b === switchBlock && core.setAb('raw'));
    const s = switchBlock * BLOCK;
    const fade = Math.round((APP_CONFIG.audio.abCrossfadeMs / 1000) * SR);
    // Largest sample-to-sample step around the switch must not exceed the signal's own max slope (+ margin).
    const maxSlope = 1.5 * 2 * Math.PI * (200 / SR);
    let maxStep = 0;
    for (let i = s - 10; i < s + fade + 10; i++) maxStep = Math.max(maxStep, Math.abs(L[i + 1] - L[i]));
    expect(maxStep).toBeLessThan(maxSlope * 1.6);
    expect(core.abMix).toBe(0);
  });
});

describe('EngineCore — True-Peak Limiter in the output chain', () => {
  it('Processed output never exceeds the ceiling on inter-sample overs; Raw path does', () => {
    const x = sine(SR, SR / 4, SR, 1.25, Math.PI / 4); // sample peaks ≈ −1.1 dBFS, true peak ≈ +1.9 dBTP
    const proc = startedCore([x, x]);
    const [p] = render(proc.core, 120);
    expect(gainToDb(denseTruePeak(p.subarray(2000, 9000)))).toBeLessThanOrEqual(-0.9);

    const raw = startedCore([x, x]);
    raw.core.setAb('raw');
    const [r] = render(raw.core, 120);
    expect(gainToDb(denseTruePeak(r.subarray(2000, 9000)))).toBeGreaterThan(1);
  });

  it('meter frames carry real PCM peak/RMS and limiter gain reduction', () => {
    const x = sine(SR, SR / 4, SR, 1.25, Math.PI / 4);
    const { core, rec } = startedCore([x, x]);
    render(core, 60);
    const last = rec.meters[rec.meters.length - 1];
    expect(last[MF.frames]).toBe(BLOCK);
    expect(last[MF.peakL]).toBeGreaterThan(0.5);
    expect(last[MF.msL]).toBeGreaterThan(0.1);
    expect(gainToDb(last[MF.gain])).toBeLessThan(-2);
  });

  it('feeds the spectrogram analyser (one column per hop)', () => {
    const x = whiteNoise(SR, 0.3);
    const { core, rec } = startedCore([x, x]);
    render(core, 64); // 8192 samples, hop 256
    expect(rec.columns).toBe(8192 / 256);
  });
});

describe('EngineCore — tone & normalize gain on the processed path only', () => {
  it('normalize gain changes Processed but never the Raw Original', () => {
    const x = sine(SR, 1000, SR, 0.1);
    const a = startedCore([x, x]);
    a.core.setGainDb(-6);
    a.core.snapVolume();
    const [p] = render(a.core, 200);
    const b = startedCore([x, x]);
    b.core.setGainDb(-6);
    b.core.snapVolume();
    b.core.setAb('raw');
    const [r] = render(b.core, 200);
    let pk = 0;
    let rk = 0;
    for (let i = 10000; i < p.length; i++) {
      pk = Math.max(pk, Math.abs(p[i]));
      rk = Math.max(rk, Math.abs(r[i]));
    }
    expect(gainToDb(pk / rk)).toBeCloseTo(-6, 1);
  });

  it('tone and gain add no latency (A/B stays aligned)', () => {
    const x = sine(SR, 440, SR, 0.2);
    const { core } = startedCore([x, x]);
    const stage = (re: RegExp) => core.latency.stages.find((s) => re.test(s.stage))!.samples;
    expect(core.latency.totalSamples).toBe(stage(/^True-Peak/)); // only switched-on look-ahead stages count
    core.setTone({ bassDb: 3, trebleDb: -3, balance: 0 });
    expect(core.latency.stages.find((s) => s.stage.startsWith('Tone'))!.samples).toBe(0);
  });
});

describe('EngineCore — clean playback path', () => {
  const peakFrom = (x: Float32Array, from = 10000) => {
    let p = 0;
    for (let i = from; i < x.length; i++) p = Math.max(p, Math.abs(x[i]));
    return p;
  };

  it('bit-exact: tone flat, normalize 0 dB, volume 0 dB, under the ceiling → every sample is the source (delayed)', () => {
    const x = whiteNoise(SR, 0.2, 31);
    const { core } = startedCore([x, x]);
    const [L] = render(core, 300);
    const lat = core.latency.totalSamples;
    const from = Math.round((APP_CONFIG.audio.declickMs / 1000) * SR) + 2;
    let exact = 0;
    for (let i = from; i < L.length - lat; i++) if (L[i + lat] === x[i]) exact++;
    expect(exact).toBe(L.length - lat - from);
  });

  it('applies the full normalization gain on both paths', () => {
    const x = sine(SR, 1000, SR, 0.05);
    for (const mode of ['processed', 'raw'] as const) {
      const { core } = startedCore([x, x]);
      core.setAb(mode);
      core.setGainDb(18);
      core.setRawGainDb(18);
      const [out] = render(core, 120);
      const peak = Math.max(...out.subarray(6000).map(Math.abs));
      expect(gainToDb(peak / 0.05)).toBeCloseTo(18, 4);
    }
  });

  it('raw gain level-matches the Original without touching Processed', () => {
    const x = sine(SR, 1000, SR, 0.2);
    const a = startedCore([x, x]);
    a.core.setRawGainDb(-4);
    a.core.setAb('raw');
    a.core.snapVolume();
    expect(gainToDb(peakFrom(render(a.core, 200)[0]) / 0.2)).toBeCloseTo(-4, 1);
    const b = startedCore([x, x]);
    b.core.setRawGainDb(-4);
    b.core.snapVolume();
    expect(gainToDb(peakFrom(render(b.core, 200)[0]) / 0.2)).toBeCloseTo(0, 2);
  });

  it('applies tone to Processed and feeds Original the unfiltered samples', () => {
    const x = sine(SR, 60, SR, 0.1);
    const power = (out: Float32Array) => out.subarray(4800, 9600).reduce((sum, value) => sum + value * value, 0);

    const processed = startedCore([x, x]);
    processed.core.setTone({ bassDb: 6, trebleDb: 0, balance: 0 });
    const [processedOut] = render(processed.core, 96);

    const original = startedCore([x, x]);
    original.core.setTone({ bassDb: 6, trebleDb: 0, balance: 0 });
    original.core.setAb('raw');
    const [originalOut] = render(original.core, 96);

    expect(10 * Math.log10(power(processedOut) / power(originalOut))).toBeCloseTo(4.9, 1);
    expect(power(originalOut)).toBeCloseTo(power(x), 4);
  });

  it('the chain is tone → EQ → normalize → limiter, and only the limiter adds latency', () => {
    const { core } = startedCore([sine(SR, 440, SR, 0.2)]);
    const st = core.latency.stages;
    expect(st.map((x) => x.stage.split(' ')[0])).toEqual(['Tone', 'Parametric', 'Clean', 'True-Peak']);
    expect(st[0].samples + st[1].samples + st[2].samples).toBe(0);
  });
});

describe('EngineCore — transport', () => {
  it('mono sources are duplicated to both channels', () => {
    const x = sine(SR, 500, SR, 0.2);
    const { core } = startedCore([x]);
    const [L, R] = render(core, 50);
    for (let i = 0; i < L.length; i++) expect(R[i]).toBe(L[i]);
  });

  it('pause ramps down without a click and stops advancing', () => {
    const x = new Float32Array(SR).fill(0.5);
    const { core } = startedCore([x, x]);
    const [L] = render(core, 100, (b) => b === 50 && core.pause());
    expect(core.isPlaying).toBe(false);
    let maxStep = 0;
    for (let i = 50 * BLOCK; i < L.length - 1; i++) maxStep = Math.max(maxStep, Math.abs(L[i + 1] - L[i]));
    expect(maxStep).toBeLessThan(0.5 / ((APP_CONFIG.audio.declickMs / 1000) * SR) + 1e-3);
  });

  it('seek lands sample-accurately after the declick ramp', () => {
    const x = new Float32Array(SR);
    for (let i = 0; i < x.length; i++) x[i] = i / x.length;
    const { core } = startedCore([x, x]);
    render(core, 10);
    core.seek(30000);
    render(core, 10);
    const declick = Math.round((APP_CONFIG.audio.declickMs / 1000) * SR);
    // After the jump the position advanced from exactly 30000.
    expect(core.positionSamples).toBe(30000 + (20 * BLOCK - (10 * BLOCK + declick)));
  });

  it('A-B loop wraps back to A and never plays past B', () => {
    const x = new Float32Array(SR);
    const { core } = startedCore([x, x]);
    core.setLoop(1000, 5000, true);
    core.seek(1000);
    let maxPos = 0;
    render(core, 200, () => (maxPos = Math.max(maxPos, core.positionSamples)));
    expect(maxPos).toBeLessThanOrEqual(5000);
    expect(core.isPlaying).toBe(true);
  });

  it('signals end of track', () => {
    const x = new Float32Array(BLOCK * 10);
    const { core, rec } = startedCore([x, x]);
    render(core, 20);
    expect(rec.ended).toBe(1);
    expect(core.isPlaying).toBe(false);
  });
});

describe('EngineCore — switching the limiter', () => {
  it('latency counts the limiter only while it is on', () => {
    const x = sine(SR, 1000, SR, 0.3);
    const { core } = startedCore([x, x]);
    const base = core.latency.totalSamples;
    expect(base).toBeGreaterThan(0);
    core.setLimiter(false, -1);
    expect(core.latency.totalSamples).toBe(0);
    core.setLimiter(true, -1);
    expect(core.latency.totalSamples).toBe(base);
  });

  it('switching it mid-play: no click, reports the new latency, Processed re-aligns with Raw', () => {
    const x = sine(SR, 100, SR * 2, 0.3);
    const rec = recordingSink();
    const seen: number[] = [];
    rec.sink.latency = (l) => seen.push(l.totalSamples);
    const core = new EngineCore(config(), rec.sink);
    core.load([x, x]);
    core.snapVolume();
    core.play();
    const [p] = render(core, 600, (b) => {
      if (b === 100) core.setLimiter(false, -1);
      if (b === 300) core.setLimiter(true, -1);
    });
    expect(seen.length).toBe(2);
    let maxStep = 0;
    for (let i = 5000; i < p.length; i++) maxStep = Math.max(maxStep, Math.abs(p[i] - p[i - 1]));
    expect(maxStep).toBeLessThan(0.01); // a 100 Hz, 0.3 sine steps ≤ 0.004 per sample; a jump would be ≫
    const raw = new EngineCore(config(), recordingSink().sink);
    raw.load([x, x]);
    raw.snapVolume();
    raw.play();
    raw.setAb('raw');
    const [r] = render(raw, 600);
    for (let i = 450 * 128; i < p.length; i++) expect(Math.abs(p[i] - r[i])).toBeLessThan(1e-4);
  });
});

describe('EngineCore — rapid layout changes', () => {
  it('a change requested while a previous switch is still fading in is applied afterwards', () => {
    const x = sine(SR, 300, SR * 2, 0.2);
    const { core } = startedCore([x, x]);
    const base = core.latency.totalSamples;
    render(core, 50);
    core.setLimiter(false, -1);
    render(core, 3); // inside the dip
    core.setLimiter(true, -1);
    render(core, 4); // inside the fade-in of the first switch
    core.setLimiter(false, -1);
    render(core, 60);
    expect(core.latency.totalSamples).toBe(0);
    core.setLimiter(true, -1);
    render(core, 60);
    expect(core.latency.totalSamples).toBe(base);
  });
});

describe('EngineCore — clean transitions between songs (no pops)', () => {
  /** Largest sample-to-sample step in the output, ignoring the source's own motion. */
  const maxStep = (x: Float32Array, from = 1) => {
    let m = 0;
    for (let i = from; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]));
    return m;
  };
  // Constant DC-ish signal: any jump in the output is a transport step, not the music.
  const flat = (n: number, v = 0.5) => new Float32Array(n).fill(v);
  const declick = Math.round((APP_CONFIG.audio.declickMs / 1000) * SR);
  const rampStep = 0.5 / declick;

  it('fades the last few ms of a track instead of stepping to silence', () => {
    const { core, rec } = startedCore([flat(BLOCK * 40), flat(BLOCK * 40)], config({ enabled: false }));
    const [L] = render(core, 60);
    expect(rec.ended).toBe(1);
    expect(core.isPlaying).toBe(false);
    expect(maxStep(L)).toBeLessThan(rampStep * 1.5);
  });

  it('loading a new track while playing ramps out first, then swaps (skip / auto-advance)', () => {
    const { core } = startedCore([flat(SR), flat(SR)], config({ enabled: false }));
    const [L] = render(core, 120, (b) => {
      if (b === 60) {
        core.pause();
        core.load([flat(SR, -0.5), flat(SR, -0.5)]);
        core.play();
      }
    });
    expect(maxStep(L)).toBeLessThan(rampStep * 1.5);
    // The new track is actually playing afterwards.
    expect(core.isPlaying).toBe(true);
    expect(L[L.length - 1]).toBeCloseTo(-0.5, 3);
  });

  it('a seek requested during the swap applies to the new track', () => {
    const { core } = startedCore([flat(SR), flat(SR)], config({ enabled: false }));
    render(core, 10, (b) => {
      if (b === 5) {
        core.load([flat(SR, 0.2), flat(SR, 0.2)]);
        core.seek(10000);
        core.play();
      }
    });
    expect(core.positionSamples).toBeGreaterThan(10000);
    expect(core.positionSamples).toBeLessThan(10000 + 6 * BLOCK);
  });
});

describe('track crossfade', () => {
  const dc = (v: number, n: number) => [new Float32Array(n).fill(v), new Float32Array(n).fill(v)];
  const FADE = 4800; // 100 ms
  const PRE = 20; // blocks to let the start ramp finish

  it('mixes both tracks with equal-power gains, then plays only the new one', () => {
    const { core, rec } = startedCore(dc(0.5, SR), config({ enabled: false }));
    render(core, PRE);
    core.crossfadeTo(dc(0.5, SR), FADE);
    expect(core.crossfading).toBe(true);
    const [L] = render(core, Math.ceil(FADE / BLOCK) + 4);
    for (let i = 0; i < FADE; i += 97) {
      const t = (i + 0.5) / FADE;
      expect(L[i]).toBeCloseTo(0.5 * (Math.sin((t * Math.PI) / 2) + Math.cos((t * Math.PI) / 2)), 5);
    }
    expect(L[FADE + 10]).toBeCloseTo(0.5, 6);
    expect(core.crossfading).toBe(false);
    expect(rec.ended).toBe(0);
  });

  it('keeps the outgoing track at its own normalize gain when the new track’s gain arrives', () => {
    const cfg = config({ enabled: false });
    const { core } = startedCore(dc(0.5, SR), cfg);
    core.setGainDb(-6);
    core.snapVolume();
    render(core, PRE);
    core.crossfadeTo(dc(0, SR), FADE); // silent new track: only the outgoing one is heard
    core.setGainDb(0);
    core.snapVolume();
    const [L] = render(core, 8);
    const i = 500;
    const t = (i + 0.5) / FADE;
    expect(L[i]).toBeCloseTo(0.5 * 10 ** (-6 / 20) * Math.cos((t * Math.PI) / 2), 5);
  });

  it('caps the fade at what is left of the outgoing track, and is a plain start when paused', () => {
    const { core } = startedCore(dc(0.5, PRE * BLOCK + 1000), config({ enabled: false }));
    render(core, PRE);
    core.crossfadeTo(dc(0.25, SR), FADE);
    render(core, Math.ceil(1000 / BLOCK) + 1);
    expect(core.crossfading).toBe(false);

    const paused = new EngineCore(config({ enabled: false }), recordingSink().sink);
    paused.load(dc(0.5, SR));
    paused.crossfadeTo(dc(0.25, SR), FADE);
    expect(paused.crossfading).toBe(false);
    const [L] = render(paused, PRE);
    expect(L[PRE * BLOCK - 1]).toBeCloseTo(0.25, 6);
  });
});

describe('gapless queue transitions', () => {
  const dc = (v: number, n: number) => [new Float32Array(n).fill(v), new Float32Array(n).fill(v)];
  const declick = Math.round((APP_CONFIG.audio.declickMs / 1000) * SR);

  it('plays pre-queued next track bit-exactly with zero dropout and applies queued normalize gains', () => {
    const lenA = BLOCK * 8 + 37;
    const lenB = BLOCK * 45;
    const { core, rec } = startedCore(dc(0.25, lenA), config({ enabled: false }));
    render(core, 3); // finish start declick ramp cleanly
    core.queueNext(dc(-0.5, lenB), { gainDb: -6, rawGainDb: 0 });
    const [L] = render(core, 40);
    expect(rec.gapless).toBe(1);
    expect(rec.ended).toBe(0);
    const boundaryInL = lenA - 3 * BLOCK;
    // Last sample of A is untouched 0.25.
    expect(L[boundaryInL - 1]).toBeCloseTo(0.25, 6);
    // The first sample of B plays at its own gain, without a fade or zero gap.
    expect(L[boundaryInL]).toBeCloseTo(-0.5 * 10 ** (-6 / 20), 6);
    expect(L[L.length - 1]).toBeCloseTo(-0.5 * 10 ** (-6 / 20), 4);
  });

  it('fades cleanly to ended if clearQueued is called inside the end-of-track window', () => {
    const lenA = BLOCK * 10;
    const { core, rec } = startedCore(dc(0.4, lenA), config({ enabled: false }));
    render(core, 5);
    core.queueNext(dc(0.4, BLOCK * 4));
    // Advance inside the last declickSamples window while queued.
    const nearEndBlocks = Math.floor((lenA - Math.floor(declick / 2)) / BLOCK) - 5;
    render(core, nearEndBlocks);
    core.clearQueued();
    render(core, 6);
    expect(rec.gapless).toBe(0);
    expect(rec.ended).toBe(1);
    expect(core.isPlaying).toBe(false);
  });

  it('cancels an in-flight end fade if queueNext arrives late', () => {
    const lenA = BLOCK * 10;
    const { core, rec } = startedCore(dc(0.4, lenA), config({ enabled: false }));
    // Advance into the final declick window so Pending.End starts.
    const intoEndBlocks = Math.ceil((lenA - declick + 16) / BLOCK);
    render(core, intoEndBlocks);
    core.queueNext(dc(0.4, BLOCK * 8));
    const [L] = render(core, 6);
    expect(rec.gapless).toBe(1);
    expect(rec.ended).toBe(0);
    expect(core.isPlaying).toBe(true);
    expect(L[L.length - 1]).toBeCloseTo(0.4, 5);
  });
});

it('Source Direct crossfade keeps the outgoing track at unity', () => {
  const dc = (value: number) => [new Float32Array(SR).fill(value), new Float32Array(SR).fill(value)];
  const { core } = startedCore(dc(0.5), config({ enabled: false }));
  core.setAb('raw');
  core.setRawGainDb(0);
  core.setGainDb(-6);
  core.snapVolume();
  render(core, 20);
  core.crossfadeTo(dc(0), 4800);
  core.setGainDb(0);
  core.snapVolume();
  const [out] = render(core, 8);
  expect(out[500]).toBeCloseTo(0.5 * Math.cos((500.5 * Math.PI) / 9600), 5);
});
