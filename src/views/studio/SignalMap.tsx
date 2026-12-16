import { useLayoutEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { samplesToMs } from '../../audio/engine/latency';
import { bandIsEffective, eqResponseDb, logFreqs } from '../../audio/dsp/parametricEq';
import { effectivePreamp } from '../../state/engine.store';
import { useEngineStore } from '../../state/engine.store';

/**
 * The real signal path as a live map: every block shows what it is doing right now, bypassed
 * blocks are drawn dashed, and the branch the A/B switch is listening to is lit.
 */

type State = 'active' | 'bypassed' | 'off' | 'warn';
interface Node {
  key: string;
  title: string;
  lines: string[];
  state: State;
  badge: string;
}

const W = 140; // node width
const GAP = 20; // connector length
const H = 112; // node height
const ROW1 = 34; // top of the main row
const ROW2 = 186; // top of the Original branch
const H2 = 54;
const PAD = 12; // text inset inside a node

const khz = (hz?: number | null) => (hz && hz > 0 ? `${+(hz / 1000).toFixed(1)} kHz` : '—');
const db = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} dB`;
const fit = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function SignalMap() {
  const s = useEngineStore(
    useShallow((st) => ({
      track: st.track,
      native: st.native,
      signalPath: st.signalPath,
      tone: st.tone,
      normalize: st.normalize,
      ab: st.ab,
      eq: st.eq,
      loudness: st.loudness,
      crossfeed: st.crossfeed,
      convolution: st.convolution,
      volumeDb: st.volumeDb,
      limiterEnabled: st.limiterEnabled,
      ceilingDbtp: st.ceilingDbtp,
      staging: st.staging,
    })),
  );
  const t = s.track;
  const n = s.native;
  const meta = t?.metadata;
  const stages = new Map((s.signalPath?.chain?.stages ?? []).map((x) => [x.stage, x.samples]));
  const engineRate = n?.engineRate || s.signalPath?.contextRate || 48000;
  const limSamples = [...stages.entries()].find(([k]) => /limit/i.test(k))?.[1] ?? s.signalPath?.chain?.totalSamples;

  const toneOn = s.tone.bassDb !== 0 || s.tone.trebleDb !== 0 || s.tone.balance !== 0;
  const gain = s.normalize.enabled ? (s.normalize.gainDb ?? 0) : 0;
  const normOn = Math.abs(gain) > 0.005;
  const raw = s.ab === 'raw';
  const eqBands = s.eq.enabled ? s.eq.bands.filter(bandIsEffective) : [];
  const eqPre = s.eq.enabled ? effectivePreamp(s.eq) : 0;
  const ldOn = s.loudness.enabled && (s.loudness.bassDb > 0 || s.loudness.trebleDb > 0);
  const xf = s.crossfeed;
  const convolutionOn = s.convolution.enabled && s.convolution.impulse !== null;
  const eqOn = eqBands.length > 0 || Math.abs(eqPre) > 1e-6 || ldOn || xf > 0;
  const eqPeak = eqOn ? Math.max(...eqResponseDb(eqBands, eqPre, logFreqs(120))) : 0;

  const nodes: Node[] = [
    {
      key: 'source',
      title: 'Source',
      lines: t
        ? [
            `${(meta?.codec || meta?.container || 'audio').toUpperCase()} · ${khz(meta?.sampleRate ?? t.decodedRate)}`,
            meta?.lossless ? `${meta.bitDepth ?? '?'}-bit lossless` : `lossy${meta?.bitrate ? ` · ${Math.round(meta.bitrate / 1000)} kbps` : ''}`,
            `${t.sourceChannels === 1 ? 'mono' : t.sourceChannels === 2 ? 'stereo' : `${t.sourceChannels} ch`}`,
          ]
        : ['no track loaded'],
      state: t ? 'active' : 'off',
      badge: t ? (meta?.lossless ? 'lossless' : 'lossy') : 'idle',
    },
    {
      key: 'decode',
      title: 'Decode',
      lines: [n ? 'to 64-bit float' : 'to 32-bit float', n ? 'native decoder' : t?.resampledOnDecode ? `resampled ${khz(t.contextRate)}` : 'browser decoder'],
      state: t?.resampledOnDecode && !n ? 'warn' : t ? 'active' : 'off',
      badge: t?.resampledOnDecode ? 'resampled' : 'PCM',
    },
    n
      ? {
          key: 'rate',
          title: 'Rate conversion',
          lines: n.upsampled || n.converted
            ? [`${khz(n.sourceRate)} → ${khz(n.streamRate)}`, 'before DSP', 'band-limited sinc']
            : ['file’s own rate'],
          state: n.converted ? 'warn' : n.upsampled ? 'active' : 'bypassed',
          badge: n.converted ? 'converted' : n.upsampled ? `×${n.upsampleFactor}` : 'bypassed',
        }
      : {
          key: 'rate',
          title: 'Context rate',
          lines: [khz(s.signalPath?.contextRate), 'hardware rate unknown'],
          state: t?.resampledOnDecode ? 'warn' : 'bypassed',
          badge: t?.resampledOnDecode ? 'resampled' : 'context',
        },
    {
      key: 'tone',
      title: 'Tone',
      lines: toneOn ? [`bass ${db(s.tone.bassDb)}`, `treble ${db(s.tone.trebleDb)}`, s.tone.balance ? `balance ${s.tone.balance > 0 ? 'R' : 'L'} ${Math.abs(Math.round(s.tone.balance * 100))}%` : 'balance centre'] : ['flat · 0 dB', 'unity gain'],
      state: toneOn ? 'active' : 'bypassed',
      badge: toneOn ? 'on' : 'unity',
    },
    {
      key: 'eq',
      title: 'EQ · crossfeed',
      lines: eqOn
        ? [
            eqBands.length ? `${eqBands.length} band${eqBands.length === 1 ? '' : 's'} · peak ${db(eqPeak)}` : 'EQ flat',
            ldOn ? `loudness +${s.loudness.bassDb.toFixed(1)}/+${s.loudness.trebleDb.toFixed(1)} dB` : `pre-amp ${db(eqPre)}`,
            xf > 0 ? `crossfeed ${['off', 'light', 'medium', 'strong'][xf]}` : 'crossfeed off',
          ]
        : [s.eq.enabled ? 'flat' : 'off', 'skipped'],
      state: eqOn ? 'active' : s.eq.enabled ? 'bypassed' : 'off',
      badge: eqOn ? (eqBands.length ? `${eqBands.length} bands` : 'on') : s.eq.enabled ? 'bypassed' : 'off',
    },
    {
      key: 'convolution',
      title: 'FIR convolution',
      lines: convolutionOn ? [s.convolution.name ?? 'Impulse response loaded', `wet ${Math.round(s.convolution.wet * 100)}%`, 'mono/stereo · independent L/R'] : ['no active impulse response'],
      state: convolutionOn ? 'active' : 'bypassed',
      badge: convolutionOn ? 'on' : 'off',
    },
    {
      key: 'normalize',
      title: 'Normalize',
      lines: !s.normalize.enabled
        ? ['off', '±0 dB']
        : [s.normalize.mode === 'target' ? `target ${s.normalize.targetLufs} LUFS` : 'max clean', normOn ? `gain ${db(gain)}` : '±0 dB', s.staging.expectedLufs !== null ? `→ ${s.staging.expectedLufs.toFixed(1)} LUFS` : ''],
      state: normOn ? 'active' : s.normalize.enabled ? 'bypassed' : 'off',
      badge: normOn ? db(gain) : s.normalize.enabled ? 'unity' : 'off',
    },
    {
      key: 'limiter',
      title: 'True-peak limiter',
      lines: s.limiterEnabled
        ? [`ceiling ${s.ceilingDbtp.toFixed(1)} dBTP`, 'live reduction on GR meter', limSamples ? `4× · ${samplesToMs(limSamples, engineRate).toFixed(1)} ms ahead` : '4× oversampled']
        : ['off'],
      state: s.limiterEnabled ? 'active' : 'off',
      badge: s.limiterEnabled ? 'enabled' : 'off',
    },
    {
      key: 'ab',
      title: 'A/B switch',
      lines: [raw ? 'A · Original' : 'B · Processed', raw ? 'unprotected' : s.limiterEnabled ? 'limiter enabled' : 'unprotected', s.staging.levelMatch ? 'shared normalize gain' : 'original at unity gain'],
      state: raw ? 'warn' : 'active',
      badge: raw ? 'A' : 'B',
    },
    n
      ? {
          key: 'output',
          title: n.deviceName || 'Output',
          lines: [
            `${n.exclusiveHeld ? 'Exclusive' : 'Shared'} · ${khz(n.deviceRate)}`,
            n.deviceBits ? `${n.deviceBits}-bit ${n.deviceFloat ? 'float' : 'integer'}` : 'format not reported',
            n.hwVolume ? `volume ${n.hwVolume.muted ? 'muted' : `${n.hwVolume.db.toFixed(1)} dB`}` : 'digital volume',
          ],
          state: 'active',
          badge: n.exclusiveHeld ? 'exclusive' : 'shared',
        }
      : {
          key: 'output',
          title: 'Browser output',
          lines: [`OS mixer · ${khz(s.signalPath?.contextRate)}`, 'no exclusive mode'],
          state: 'warn',
          badge: 'shared',
        },
  ];

  const x = (i: number) => 8 + i * (W + GAP);
  const width = x(nodes.length) - GAP + 8;
  const mid = ROW1 + H / 2;
  const splitX = x(3) - GAP / 2; // between rate conversion and Tone
  const mergeX = x(7) - GAP / 2; // between Limiter and A/B
  const procLit = !raw;

  // Fonts differ per machine: squeeze any line that would leave its block.
  const svgRef = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    svgRef.current?.querySelectorAll<SVGTextElement>('text[data-max]').forEach((el) => {
      el.removeAttribute('textLength');
      const max = Number(el.dataset.max);
      if (max > 0 && typeof el.getComputedTextLength === 'function' && el.getComputedTextLength() > max) {
        el.setAttribute('textLength', String(max));
        el.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
    });
  });

  const alignSamples = s.signalPath?.chain?.totalSamples ?? 0;

  return (
    <section className="card signal-map">
      <header className="card__head">
        <span className="eyebrow">Real-time signal path</span>
        <span className="spacer" />
        <span className="signal-map__legend small muted">
          <i className="is-active" /> working <i className="is-bypassed" /> bypassed (bit-exact) <i className="is-warn" /> changes the signal
        </span>
      </header>
      <svg ref={svgRef} className="signal-map__svg" viewBox={`0 0 ${width} ${ROW2 + H2 + 4}`} role="img" aria-label="Signal path map">
        <defs>
          <marker id="sm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" fill="var(--text-muted)" />
          </marker>
          <marker id="sm-arrow-lit" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" fill="var(--accent-primary)" />
          </marker>
        </defs>

        {/* main-row connectors */}
        {nodes.slice(0, -1).map((_, i) => {
          const onProcessedOnly = i >= 2 && i <= 6; // Rate conversion → Tone … Limiter → A/B
          const lit = onProcessedOnly ? procLit : true;
          return (
            <line
              key={`c${i}`}
              x1={x(i) + W}
              y1={mid}
              x2={x(i + 1) - 2}
              y2={mid}
              className={`signal-map__wire${lit ? ' is-lit' : ''}`}
              markerEnd={`url(#${lit ? 'sm-arrow-lit' : 'sm-arrow'})`}
            />
          );
        })}

        {/* Original branch: splits after rate conversion, rejoins at the A/B switch */}
        <path
          d={`M${splitX},${mid} V${ROW2 + H2 / 2} H${x(3)}`}
          className={`signal-map__wire${raw ? ' is-lit' : ''}`}
          markerEnd={`url(#${raw ? 'sm-arrow-lit' : 'sm-arrow'})`}
          fill="none"
        />
        <path
          d={`M${x(6) + W},${ROW2 + H2 / 2} H${mergeX} V${mid + 10} H${x(7) - 2}`}
          className={`signal-map__wire${raw ? ' is-lit' : ''}`}
          markerEnd={`url(#${raw ? 'sm-arrow-lit' : 'sm-arrow'})`}
          fill="none"
        />
        <g className={`signal-map__node is-branch${raw ? ' is-active' : ' is-bypassed'}`}>
          <rect x={x(3)} y={ROW2} width={x(6) + W - x(3)} height={H2} rx="10" />
          <text x={x(3) + 14} y={ROW2 + 22} className="signal-map__title" data-max={x(6) + W - x(3) - 28}>
            A · Original
          </text>
          <text x={x(3) + 14} y={ROW2 + 40} className="signal-map__line" data-max={x(6) + W - x(3) - 28}>
            {`limiter bypassed · delayed ${samplesToMs(alignSamples, engineRate).toFixed(2)} ms${s.staging.levelMatch && s.staging.rawGainDb ? ` · normalize gain ${db(s.staging.rawGainDb)}` : ''}`}
          </text>
        </g>

        {nodes.map((nd, i) => (
          <g key={nd.key} className={`signal-map__node is-${nd.state}${i >= 3 && i <= 6 && raw ? ' is-unheard' : ''}`}>
            <rect x={x(i)} y={ROW1} width={W} height={H} rx="10" />
            <text x={x(i) + PAD} y={ROW1 + 22} className="signal-map__title" data-max={W - 2 * PAD}>
              {fit(nd.title, 22)}
            </text>
            {nd.lines.slice(0, 3).map((line, k) => (
              <text key={k} x={x(i) + PAD} y={ROW1 + 42 + k * 16} className="signal-map__line" data-max={W - 2 * PAD}>
                {fit(line, 26)}
              </text>
            ))}
            <g className="signal-map__badge">
              <rect x={x(i) + PAD} y={ROW1 + 84} width={Math.min(W - 2 * PAD, Math.max(34, nd.badge.length * 6.6 + 14))} height="18" rx="9" />
              <text x={x(i) + PAD + 7} y={ROW1 + 97} data-max={W - 2 * PAD - 14}>
                {nd.badge}
              </text>
            </g>
          </g>
        ))}

        <text x={x(3)} y={ROW1 - 12} className="signal-map__group">
          B · Processed
        </text>
      </svg>
    </section>
  );
}

/** Three plain answers under the map: is it bit-exact, how late is it, and what format is it at each step. */
export function SignalDetails() {
  const s = useEngineStore(
    useShallow((st) => ({
      track: st.track,
      native: st.native,
      ab: st.ab,
      signalPath: st.signalPath,
      normalize: st.normalize,
      staging: st.staging,
      tone: st.tone,
      eq: st.eq,
      crossfeed: st.crossfeed,
      convolution: st.convolution,
      loudness: st.loudness,
      limiterEnabled: st.limiterEnabled,
      volumeDb: st.volumeDb,
    })),
  );
  const t = s.track;
  const n = s.native;
  const raw = s.ab === 'raw';
  const engineRate = n?.engineRate || s.signalPath?.contextRate || 48000;
  const streamRate = n?.streamRate || s.signalPath?.contextRate || engineRate;
  const stages = [...(s.signalPath?.chain?.stages ?? [])];
  // The limiter's look-ahead is the only latency inside the engine; the chain total is exactly it.
  const limSamples = s.signalPath?.chain?.totalSamples ?? stages.find((x) => /limit/i.test(x.stage))?.samples ?? 0;
  const convolutionOn = s.convolution.enabled && s.convolution.impulse !== null;
  const gain = s.normalize.enabled ? (s.normalize.gainDb ?? 0) : 0;

  // What changes the samples on the route you are hearing.
  const checks: { label: string; ok: boolean }[] = [];
  if (raw) {
    checks.push({ label: 'Original route bypasses tone, EQ, crossfeed, convolution and peak protection', ok: true });
    if (s.staging.levelMatch && Math.abs(s.staging.rawGainDb) > 0.005) checks.push({ label: `matched normalization gain ${db(s.staging.rawGainDb)}`, ok: false });
  } else {
    const toneOn = s.tone.bassDb !== 0 || s.tone.trebleDb !== 0 || s.tone.balance !== 0;
    checks.push({ label: toneOn ? 'tone controls are shaping the sound' : 'tone flat at unity gain', ok: !toneOn });
    const eqActive = s.eq.enabled && (s.eq.bands.some(bandIsEffective) || Math.abs(effectivePreamp(s.eq)) > 1e-6);
    checks.push({ label: eqActive ? 'parametric EQ is shaping the sound' : 'EQ flat: skipped', ok: !eqActive });
    checks.push({ label: s.crossfeed > 0 ? 'crossfeed is mixing the channels' : 'crossfeed off: skipped', ok: s.crossfeed === 0 });
    checks.push({ label: convolutionOn ? `FIR convolution active · ${s.convolution.name ?? 'IR'}` : 'FIR convolution bypassed', ok: !convolutionOn });
    if (s.loudness.enabled) checks.push({ label: s.loudness.bassDb > 0 || s.loudness.trebleDb > 0 ? 'loudness compensation shaping bass/treble for the volume' : 'loudness compensation idle at reference volume', ok: !(s.loudness.bassDb > 0 || s.loudness.trebleDb > 0) });
    checks.push({ label: Math.abs(gain) > 0.005 ? `normalize gain ${db(gain)}` : 'normalize at unity', ok: Math.abs(gain) <= 0.005 });
    checks.push({ label: s.limiterEnabled ? 'True-peak protection enabled. The GR meter shows actual reduction.' : 'True-peak protection off', ok: !s.limiterEnabled });
  }
  if (n) {
    checks.push({ label: n.hwVolume ? 'volume set on the device, not in the samples' : 'digital volume in the engine', ok: !!n.hwVolume || s.volumeDb === 0 });
    checks.push({
      label: n.converted ? `converted ${khz(n.sourceRate)} → ${khz(n.streamRate)} (device limit)` : n.upsampled ? `upsampled ×${n.upsampleFactor} to ${khz(n.streamRate)} (your setting)` : 'played at the file’s own rate',
      ok: !n.converted && !n.upsampled,
    });
    checks.push({ label: n.exclusiveHeld ? 'Exclusive device access held' : 'Shared OS output', ok: n.exclusiveHeld });
    if (t) {
      const rateMatch = n.deviceRate > 0 && Math.abs(n.deviceRate - n.streamRate) < 0.5;
      checks.push({ label: n.deviceRate > 0 ? `Hardware reports ${khz(n.deviceRate)}` : 'Hardware rate unavailable', ok: rateMatch });
      const bits = t.metadata.bitDepth;
      const depthMatch = !!bits && bits <= 32 && !!n.deviceBits && n.deviceBits >= bits;
      checks.push({ label: `File depth ${bits ?? 'unknown'} · hardware depth ${n.deviceBits || 'unknown'}`, ok: depthMatch });
    }
  } else {
    checks.push({ label: s.volumeDb === 0 ? 'volume at 0 dB' : `digital volume ${db(s.volumeDb)}`, ok: s.volumeDb === 0 });
    checks.push({ label: t?.resampledOnDecode ? `browser resampled to ${khz(t.contextRate)}` : 'browser decode rate matches when the file rate is known', ok: !!t?.metadata.sampleRate && !t.resampledOnDecode });
    checks.push({ label: 'browser output always goes through the OS mixer', ok: false });
  }
  const hasPathLimits = checks.some((c) => !c.ok);

  const bufferMs = s.signalPath?.baseLatencySec != null ? s.signalPath.baseLatencySec * 1000 : null;
  const osMs = s.signalPath?.outputLatencySec != null ? s.signalPath.outputLatencySec * 1000 : null;
  const limMs = s.limiterEnabled ? samplesToMs(limSamples, engineRate) : 0;
  const latency = [
    { label: 'Limiter look-ahead', ms: limMs },
    { label: n ? 'Output buffer' : 'Browser buffer', ms: bufferMs },
    ...(n ? [] : [{ label: 'OS output', ms: osMs }]),
  ];
  const knownLatency = latency.reduce((sum, item) => sum + (item.ms ?? 0), 0);
  const hasUnknownLatency = latency.some((item) => item.ms === null);

  const formats = [
    { label: 'File', value: t ? `${khz(t.metadata.sampleRate ?? t.decodedRate)} · ${t.metadata.lossless ? `${t.metadata.bitDepth ?? '?'}-bit` : 'lossy'}` : '—' },
    { label: 'Engine', value: `${khz(engineRate)} · 64-bit float math` },
    { label: 'Stream', value: `${khz(streamRate)} · ${n?.streamBits ? `${n.streamBits}-bit ${n.streamFloat ? 'float' : 'integer'}` : '32-bit float'}` },
    { label: 'Hardware', value: n ? `${khz(n.deviceRate)} · ${n.deviceBits ? `${n.deviceBits}-bit ${n.deviceFloat ? 'float' : 'integer'}` : 'format not reported'}` : 'Unavailable from the browser' },
  ];

  return (
    <div className="signal-details">
      <section className="card signal-details__card">
        <header className="card__head">
          <span className="eyebrow" title="Device sample identity is unverified. Same-rate tracks transition gaplessly; declick ramps apply on play, pause, seek, loop, and unqueued track ends.">Source integrity</span>
        </header>
        <p className={`signal-details__verdict${hasPathLimits ? ' is-no' : ' is-yes'}`}>
          {!t ? 'Load a track to inspect its output path.' : hasPathLimits ? 'Review the active path and output limits.' : 'The reported path is consistent with source-rate playback.'}
        </p>
        <ul className="signal-details__list">
          {checks.map((c) => (
            <li key={c.label} className={c.ok ? 'is-ok' : 'is-change'}>
              {c.label}
            </li>
          ))}
        </ul>
      </section>

      <section className="card signal-details__card">
        <header className="card__head">
          <span className="eyebrow" title="Delay from the engine to the device. A/B stays in time: the Original route is delayed by the same look-ahead.">Latency</span>
        </header>
        <p className="signal-details__verdict mono">{hasUnknownLatency ? 'Known: ' : ''}{knownLatency.toFixed(1)} ms</p>
        <table className="table table--compact mono small">
          <tbody>
            {latency.map((l) => (
              <tr key={l.label}>
                <td>{l.label}</td>
                <td>{l.ms === null ? 'Unavailable' : `${l.ms.toFixed(2)} ms`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card signal-details__card">
        <header className="card__head">
          <span className="eyebrow" title={n ? 'The native engine decodes and processes in 64-bit float and writes directly to the device’s native 32-bit integer or 64/32-bit float stream.' : '32-bit float can represent 24-bit integer PCM before gain or other processing.'}>Rate & bit depth, step by step</span>
        </header>
        <table className="table table--compact mono small signal-details__formats">
          <tbody>
            {formats.map((f) => (
              <tr key={f.label}>
                <td>{f.label}</td>
                <td>{f.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
