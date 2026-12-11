import { describe, expect, it } from 'vitest';
import { Crossfeed } from '../../src/audio/dsp/crossfeed';
import { compensationDb, iso226Spl, loudnessShelves } from '../../src/audio/dsp/loudnessCompensation';
import { parametricUrl, parseAutoEqIndex, parseParametricEq } from '../../src/audio/dsp/autoEq';

const FS = 48000;
const sine = (f: number, n: number) => Float64Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * f * i) / FS));
const rms = (x: ArrayLike<number>, from: number) => {
  let s = 0;
  for (let i = from; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / (x.length - from));
};
function run(cf: Crossfeed, l: Float64Array, r: Float64Array) {
  const ol = new Float64Array(l.length);
  const or = new Float64Array(l.length);
  const fr = new Float64Array(2);
  for (let i = 0; i < l.length; i++) {
    fr[0] = l[i];
    fr[1] = r[i];
    cf.processFrame(fr);
    ol[i] = fr[0];
    or[i] = fr[1];
  }
  return [ol, or] as const;
}

describe('Crossfeed (same design as the native engine)', () => {
  it('off is bit-exact', () => {
    const cf = new Crossfeed(FS);
    cf.set(0);
    expect(cf.isBypassed).toBe(true);
    const l = sine(440, 4800);
    const r = sine(660, 4800);
    const [ol, or] = run(cf, l, r);
    expect(Array.from(ol)).toEqual(Array.from(l));
    expect(Array.from(or)).toEqual(Array.from(r));
  });

  it('feeds bass to the other ear, much less treble', () => {
    const cf = new Crossfeed(FS);
    cf.set(3);
    cf.snap();
    const zero = new Float64Array(48000);
    const [bl, br] = run(cf, sine(100, 48000), zero);
    const bass = 20 * Math.log10(rms(br, 24000) / rms(bl, 24000));
    const cf2 = new Crossfeed(FS);
    cf2.set(3);
    cf2.snap();
    const [tl, tr] = run(cf2, sine(8000, 48000), zero);
    const treble = 20 * Math.log10(rms(tr, 24000) / rms(tl, 24000));
    expect(bass).toBeGreaterThan(-9);
    expect(bass).toBeLessThan(-3);
    expect(treble).toBeLessThan(bass - 12);
  });

  it('switching is click-free and Off returns to bypass', () => {
    const cf = new Crossfeed(FS);
    const l = sine(300, 48000);
    const zero = new Float64Array(48000);
    const ol: number[] = [];
    const fr = new Float64Array(2);
    for (let i = 0; i < l.length; i++) {
      if (i === 4800) cf.set(3);
      if (i === 19200) cf.set(1);
      if (i === 33600) cf.set(0);
      fr[0] = l[i];
      fr[1] = zero[i];
      cf.processFrame(fr);
      ol.push(fr[0]);
    }
    let max = 0;
    for (let i = 1; i < ol.length; i++) max = Math.max(max, Math.abs(ol[i] - ol[i - 1]));
    expect(max).toBeLessThan(0.03);
    expect(cf.isBypassed).toBe(true);
  });
});

describe('Loudness compensation (ISO 226:2003)', () => {
  it('the contours pass through their phon value at 1 kHz', () => {
    for (const p of [20, 40, 60, 80]) expect(iso226Spl(1000, p)).toBeCloseTo(p, 0);
  });

  it('quiet listening needs more bass; nothing at the reference', () => {
    expect(compensationDb(40, 80, 80)).toBeCloseTo(0, 6);
    const at60 = compensationDb(40, 60, 80);
    const at40 = compensationDb(40, 40, 80);
    expect(at60).toBeGreaterThan(3);
    expect(at40).toBeGreaterThan(at60);
    expect(Math.abs(compensationDb(1000, 40, 80))).toBeLessThan(1e-9);
  });

  it('shelves follow the knob and are capped', () => {
    expect(loudnessShelves(0, 80).bands).toEqual([]);
    const q = loudnessShelves(-20, 80);
    const qq = loudnessShelves(-40, 80);
    expect(q.bassDb).toBeGreaterThan(0);
    expect(qq.bassDb).toBeGreaterThan(q.bassDb);
    expect(qq.bassDb).toBeLessThanOrEqual(12);
    expect(qq.trebleDb).toBeLessThanOrEqual(6);
    expect(q.bands[0]).toMatchObject({ kind: 'lowShelf', freq: 100 });
  });
});

describe('AutoEq', () => {
  it('reads the results index', () => {
    const md = [
      '# Index',
      '- [Sennheiser HD 650](./oratory1990/over-ear/Sennheiser%20HD%20650) by oratory1990',
      '- [Apple AirPods Pro (2nd generation)](./crinacle/711%20in-ear/Apple%20AirPods%20Pro%20%282nd%20generation%29) by crinacle on 711',
      '- [site](https://example.com)',
    ].join('\n');
    const idx = parseAutoEqIndex(md);
    expect(idx).toHaveLength(2);
    expect(idx[0]).toEqual({ name: 'Sennheiser HD 650', source: 'oratory1990', path: 'oratory1990/over-ear/Sennheiser HD 650' });
    expect(parametricUrl(idx[0])).toBe(
      'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/oratory1990/over-ear/Sennheiser%20HD%20650/Sennheiser%20HD%20650%20ParametricEQ.txt',
    );
    expect(idx[1].path).toBe('crinacle/711 in-ear/Apple AirPods Pro (2nd generation)');
  });

  it('preserves parentheses in DT 770 Pro profile URLs from the live index format', () => {
    const model = 'Beyerdynamic DT 770 Pro (80 Ohm)';
    const catalog = [
      ['crinacle/GRAS%2043AG-7%20over-ear', 'crinacle on GRAS 43AG-7'],
      ['Kuulokenurkka/over-ear', 'Kuulokenurkka'],
      ['Auriculares%20Argentina/over-ear', 'Auriculares Argentina'],
    ];
    const folder = 'Beyerdynamic%20DT%20770%20Pro%20(80%20Ohm)';
    const md = catalog.map(([directory, source]) => `- [${model}](./${directory}/${folder}) by ${source}`).join('\r\n');
    const entries = parseAutoEqIndex(md);
    expect(entries.map((e) => e.source)).toEqual(catalog.map(([, source]) => source));
    expect(entries.map(parametricUrl)).toEqual(catalog.map(([directory]) =>
      `https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/${directory}/${folder}/${folder}%20ParametricEQ.txt`,
    ));
  });

  it('reads a ParametricEQ.txt', () => {
    const txt = ['Preamp: -6.4 dB', 'Filter 1: ON LSC Fc 105 Hz Gain 6.1 dB Q 0.70', 'Filter 2: ON PK Fc 2450 Hz Gain -3.2 dB Q 1.85', 'Filter 3: OFF HSC Fc 10000 Hz Gain -2.0 dB Q 0.70', 'Filter 4: ON HP Fc 20 Hz'].join('\r\n');
    const r = parseParametricEq(txt);
    expect(r.preampDb).toBe(-6.4);
    expect(r.bands).toEqual([
      { kind: 'lowShelf', freq: 105, gainDb: 6.1, q: 0.7, enabled: true },
      { kind: 'bell', freq: 2450, gainDb: -3.2, q: 1.85, enabled: true },
      { kind: 'highShelf', freq: 10000, gainDb: -2, q: 0.7, enabled: false },
      { kind: 'lowCut', freq: 20, gainDb: 0, q: 0.71, enabled: true },
    ]);
  });
});
