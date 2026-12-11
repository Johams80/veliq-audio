import { useEffect, useRef, useState } from 'react';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import type { OutputAnalysisFrame } from '../../audio/telemetry/outputAnalysis';
import { loudnessFromPower, MOMENTARY_SECONDS, OutputPowerHistory, SHORT_TERM_SECONDS, stereoReadout } from '../../audio/telemetry/analysisReadouts';
import { gainToDb } from '../../audio/dsp/units';
import { themeColors, useCanvasSurface, type CanvasSurface } from '../../components/visual/useCanvas';
import { useEngineStore } from '../../state/engine.store';
import { formatTime } from '../../components/transport/SeekBar';

const historySeconds = 30;
const chartFont = '11px ui-monospace, monospace';
type Colors = ReturnType<typeof themeColors>;
type LoudnessPoint = { at: number; momentary: number | null; shortTerm: number | null; peak: number };

const number = (value: number | null | undefined, digits = 1) => value != null && Number.isFinite(value) ? value.toFixed(digits) : '—';

function useLiveAnalysis(onData: (frame: OutputAnalysisFrame) => void, draw: (colors: Colors) => void) {
  const callbacks = useRef({ onData, draw });
  callbacks.current = { onData, draw };
  useEffect(() => {
    let colors = themeColors();
    let index = 0;
    const stopData = telemetryHub.onOutputAnalysis((frame) => callbacks.current.onData(frame));
    const stopDraw = telemetryHub.onFrame(() => {
      if (++index % 30 === 0) colors = themeColors();
      callbacks.current.draw(colors);
    });
    return () => { stopData(); stopDraw(); };
  }, []);
}

function clear({ ctx, width, height }: CanvasSurface, colors: Colors): void {
  ctx.fillStyle = colors.base;
  ctx.fillRect(0, 0, width, height);
  ctx.font = chartFont;
  ctx.textBaseline = 'middle';
}

function readouts(surface: CanvasSurface, colors: Colors, fields: readonly [string, string][]): void {
  clear(surface, colors);
  const { ctx, width, height } = surface;
  ctx.textAlign = 'center';
  fields.forEach(([label, value], index) => {
    const x = (width / fields.length) * (index + 0.5);
    ctx.fillStyle = colors.muted;
    ctx.font = chartFont;
    ctx.fillText(label, x, height * 0.3);
    ctx.fillStyle = colors.text;
    ctx.font = `600 ${width < 430 ? 13 : 18}px ui-monospace, monospace`;
    ctx.fillText(value, x, height * 0.7);
  });
}

export function LoudnessPanel() {
  const route = useEngineStore((s) => s.ab);
  const hasTrack = useEngineStore((s) => s.track !== null);
  const graph = useCanvasSurface();
  const meters = useCanvasSurface();
  const accumulator = useRef(new OutputPowerHistory());
  const points = useRef<LoudnessPoint[]>([]);
  const clock = useRef(0);
  const activeRate = useRef(0);

  const reset = () => {
    accumulator.current.reset();
    points.current = [];
    clock.current = 0;
    activeRate.current = 0;
  };

  useLiveAnalysis((frame) => {
    if (activeRate.current && activeRate.current !== frame.sampleRate) reset();
    activeRate.current = frame.sampleRate;
    accumulator.current.push(frame);
    clock.current += frame.frames / frame.sampleRate;
    const history = points.current;
    history.push({
      at: clock.current,
      momentary: loudnessFromPower(accumulator.current.average(MOMENTARY_SECONDS)?.weightedPower),
      shortTerm: loudnessFromPower(accumulator.current.average(SHORT_TERM_SECONDS)?.weightedPower),
      peak: gainToDb(frame.peak),
    });
    while (history.length && history[0].at < clock.current - historySeconds) history.shift();
  }, (colors) => {
    const history = points.current;
    const latest = history.at(-1);
    if (meters.surface.current) readouts(meters.surface.current, colors, [
      ['Momentary', latest?.momentary != null ? `${number(latest.momentary)} LUFS` : '—'],
      ['Short-term', latest?.shortTerm != null ? `${number(latest.shortTerm)} LUFS` : '—'],
      ['Sample peak', latest && latest.peak > -120 ? `${number(latest.peak)} dBFS` : '—'],
    ]);
    if (graph.surface.current) drawLoudnessHistory(graph.surface.current, colors, history);
  });

  return (
    <section className="card analyze-panel">
      <header className="card__head">
        <h3 className="eyebrow">Output loudness</h3>
        <span className="small muted">{route === 'raw' ? 'A · Original' : 'B · Processed'}</span>
        <span className="spacer" />
        <button type="button" className="btn btn--small" onClick={reset} disabled={!hasTrack}>Clear history</button>
      </header>
      <canvas ref={meters.canvasRef} className="analyze-readouts" role="img" aria-label="Live momentary loudness, short-term loudness and output sample peak" />
      <canvas ref={graph.canvasRef} className="analyze-chart" role="img" aria-label="Output loudness over the last 30 seconds" />
      <div className="analyze-legend small muted">
        <span>Momentary · 400 ms</span>
        <span>Short-term · 3 s</span>
      </div>
    </section>
  );
}

export function SourceMeasurements() {
  const summary = useEngineStore((s) => s.analysis?.loudness ?? null);
  const track = useEngineStore((s) => s.track);
  const scan = track?.scan;
  const truePeak = summary?.truePeakDbtp ?? scan?.truePeakDbtp;
  return (
    <section className="card analyze-panel">
      <header className="card__head"><h3 className="eyebrow">Source measurements</h3></header>
      {track ? <p className="analyze-track">{track.metadata.title || track.fileName}</p> : <p className="small muted">Load a track to analyze the source.</p>}
      <dl className="analyze-facts">
        <Fact label="Integrated loudness" value={summary?.integratedLufs ?? scan?.integratedLufs} unit="LUFS" />
        <Fact label="Loudness range" value={summary?.durationSec && summary.durationSec >= 3 ? summary.loudnessRangeLu : null} unit="LU" />
        <Fact label="True peak" value={truePeak} unit="dBTP" />
        <Fact label="Headroom to 0 dBTP" value={truePeak != null ? -truePeak : null} unit="dB" />
        <Fact label="Sample peak" value={summary?.samplePeakDbfs ?? scan?.samplePeakDbfs} unit="dBFS" />
        <Fact label="RMS level" value={summary?.rmsDbfs} unit="dBFS" />
        <Fact label="Crest factor" value={summary?.crestFactorDb} unit="dB" />
        <Fact label="Full-scale runs" value={scan?.clipEvents} digits={0} />
        <div><dt>Duration</dt><dd>{track ? formatTime(track.durationSec, false) : '—'}</dd></div>
      </dl>
      <p className="small muted">Source measurements are taken before playback processing.</p>
    </section>
  );
}

function Fact({ label, value, unit, digits }: { label: string; value?: number | null; unit?: string; digits?: number }) {
  const formatted = number(value, digits);
  return <div><dt>{label}</dt><dd>{formatted}{formatted !== '—' && unit ? ` ${unit}` : ''}</dd></div>;
}

function drawLoudnessHistory(surface: CanvasSurface, colors: Colors, history: LoudnessPoint[]): void {
  clear(surface, colors);
  const { ctx, width, height } = surface;
  if (width < 100 || height < 70) return;
  const left = 42;
  const right = width - 16;
  const top = 12;
  const bottom = height - 25;
  const y = (level: number) => top + (3 - Math.max(-60, Math.min(3, level))) / 63 * (bottom - top);
  const latest = history.at(-1)?.at ?? 0;

  for (const db of [0, -10, -20, -30, -40, -50, -60]) {
    ctx.textAlign = 'right';
    ctx.fillStyle = colors.muted;
    ctx.fillText(String(db), left - 6, y(db));
    ctx.globalAlpha = 0.19;
    ctx.fillRect(left, y(db), right - left, 1);
    ctx.globalAlpha = 1;
  }
  for (const sec of [30, 20, 10, 0]) {
    ctx.textAlign = sec === 0 ? 'right' : sec === 30 ? 'left' : 'center';
    ctx.fillStyle = colors.muted;
    ctx.fillText(sec ? `−${sec}s` : 'Now', right - sec / historySeconds * (right - left), bottom + 12);
  }
  for (const [key, color] of [['momentary', colors.primary], ['shortTerm', colors.secondary]] as const) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let havePrevious = false;
    for (const point of history) {
      const level = point[key];
      if (level === null) {
        havePrevious = false;
        continue;
      }
      const x = right - (latest - point.at) / historySeconds * (right - left);
      if (havePrevious) ctx.lineTo(x, y(level));
      else ctx.moveTo(x, y(level));
      havePrevious = true;
    }
    ctx.stroke();
  }
  if (!history.some((p) => p.momentary !== null)) {
    ctx.fillStyle = colors.muted;
    ctx.textAlign = 'center';
    ctx.fillText('Waiting for output audio', (left + right) / 2, (top + bottom) / 2);
  }
}

const phaseHistorySeconds = 10;
type PhasePoint = { time: number; value: number | null };
const emptyStereo = { correlation: null, balanceDb: null, sideToMidDb: null };

export function StereoPanel({ graph }: { graph: 'vector' | 'scope' | 'phase' }) {
  const scope = useCanvasSurface();
  const vector = useCanvasSurface();
  const metrics = useCanvasSurface();
  const phase = useCanvasSurface();
  const phaseGraph = useCanvasSurface();
  const phaseHistory = useRef<PhasePoint[]>([]);
  const phaseTime = useRef(0);
  const latest = useRef<OutputAnalysisFrame | null>(null);
  const power = useRef(new OutputPowerHistory());
  const stereo = useRef<ReturnType<typeof stereoReadout>>(emptyStereo);
  const [frozen, setFrozen] = useState(false);
  const [autoScale, setAutoScale] = useState(false);

  useLiveAnalysis((frame) => {
    if (frozen) return;
    latest.current = frame;
    power.current.push(frame);
    stereo.current = stereoReadout(power.current.average(MOMENTARY_SECONDS) ?? frame);
    if (graph !== 'phase') return;
    phaseTime.current += frame.frames / frame.sampleRate;
    const history = phaseHistory.current;
    history.push({ time: phaseTime.current, value: stereo.current.correlation });
    while (history.length > 1 && history[0].time < phaseTime.current - phaseHistorySeconds) history.shift();
  }, (colors) => {
    const frame = latest.current;
    if (scope.surface.current) drawOscilloscope(scope.surface.current, colors, frame, autoScale);
    if (vector.surface.current) drawVectorscope(vector.surface.current, colors, frame, autoScale);
    if (phase.surface.current) drawCorrelation(phase.surface.current, colors, stereo.current.correlation);
    if (phaseGraph.surface.current) drawPhaseHistory(phaseGraph.surface.current, colors, phaseHistory.current);
    if (metrics.surface.current) {
      const { correlation, balanceDb, sideToMidDb } = stereo.current;
      readouts(metrics.surface.current, colors, [
        ['Correlation', number(correlation, 2)],
        ['Balance', balanceDb === null ? '—' : Math.abs(balanceDb) < 0.05 ? 'Centered' : `${number(Math.abs(balanceDb))} dB ${balanceDb > 0 ? 'R' : 'L'}`],
        ['Side / mid', sideToMidDb === null ? '—' : `${number(sideToMidDb)} dB`],
      ]);
    }
  });

  return (
    <div className="analyze-stereo">
      <section className="card analyze-panel">
        <header className="card__head">
          <h3 className="eyebrow">Stereo image</h3>
          <span className="spacer" />
          {graph !== 'phase' && <button type="button" className={`btn btn--small${autoScale ? ' is-on' : ''}`} aria-pressed={autoScale} onClick={() => setAutoScale(!autoScale)}>Auto zoom</button>}
          <button type="button" className={`btn btn--small${frozen ? ' is-on' : ''}`} aria-pressed={frozen} onClick={() => {
            if (frozen) power.current.reset();
            setFrozen(!frozen);
          }}>{frozen ? 'Resume' : 'Freeze'}</button>
        </header>
        <canvas ref={metrics.canvasRef} className="analyze-readouts" role="img" aria-label="Live stereo correlation, balance and side-to-mid ratio" />
      </section>
      {graph === 'vector' && (
        <section className="card analyze-panel">
          <header className="card__head"><h3 className="eyebrow">Vectorscope</h3><span className="small muted">Mid / side</span></header>
          <canvas ref={vector.canvasRef} className="analyze-chart" role="img" aria-label="Vectorscope of the actual stereo output, showing side on the horizontal axis and mid vertically" />
          <canvas ref={phase.canvasRef} className="analyze-phase" role="img" aria-label="Phase correlation meter, from anti-phase at minus one to in phase at plus one" />
        </section>
      )}
      {graph === 'scope' && (
        <section className="card analyze-panel">
          <header className="card__head"><h3 className="eyebrow">Oscilloscope</h3><span className="small muted">Left / right</span></header>
          <canvas ref={scope.canvasRef} className="analyze-chart" role="img" aria-label="Oscilloscope of recent left and right output samples" />
          <div className="analyze-legend small muted"><span>Left</span><span>Right</span></div>
        </section>
      )}
      {graph === 'phase' && (
        <section className="card analyze-panel">
          <header className="card__head"><h3 className="eyebrow">Phase correlation history</h3></header>
          <canvas ref={phaseGraph.canvasRef} className="analyze-chart" role="img" aria-label="Stereo phase correlation over the last 10 seconds" />
          <canvas ref={phase.canvasRef} className="analyze-phase" role="img" aria-label="Phase correlation meter, from anti-phase at minus one to in phase at plus one" />
          <div className="analyze-legend small muted"><span>Positive correlation</span><span>Negative correlation</span></div>
        </section>
      )}
    </div>
  );
}

function drawPhaseHistory(s: CanvasSurface, colors: Colors, points: PhasePoint[]): void {
  clear(s, colors);
  const { ctx, width, height } = s;
  const left = 35;
  const right = width - 16;
  const top = 12;
  const bottom = height - 24;
  if (right <= left || bottom <= top) return;
  const y = (value: number) => top + (1 - value) * (bottom - top) / 2;
  const latest = points.at(-1)?.time ?? 0;
  const x = (offset: number) => right - offset / phaseHistorySeconds * (right - left);

  ctx.textAlign = 'right';
  for (const value of [1, 0, -1]) {
    ctx.fillStyle = colors.muted;
    ctx.fillText(value === 1 ? '+1' : String(value), left - 7, y(value));
    ctx.globalAlpha = value === 0 ? 0.45 : 0.2;
    ctx.fillRect(left, y(value), right - left, 1);
    ctx.globalAlpha = 1;
  }
  for (const seconds of [10, 5, 0]) {
    ctx.textAlign = seconds === 10 ? 'left' : seconds === 0 ? 'right' : 'center';
    ctx.fillText(seconds ? `−${seconds}s` : 'Now', x(seconds), height - 10);
  }
  const middle = y(0);
  for (const [color, start, end] of [[colors.primary, top - 1, middle], [colors.secondary, middle, bottom + 1]] as const) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, start, right - left, end - start);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let connected = false;
    for (const point of points) {
      if (point.value === null) {
        connected = false;
        continue;
      }
      const px = x(latest - point.time);
      if (connected) ctx.lineTo(px, y(point.value));
      else ctx.moveTo(px, y(point.value));
      connected = true;
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawCorrelation(s: CanvasSurface, colors: Colors, correlation: number | null): void {
  clear(s, colors);
  const { ctx, width, height } = s;
  const left = 15;
  const right = width - 15;
  const center = width / 2;
  ctx.fillStyle = colors.muted;
  ctx.globalAlpha = 0.35;
  ctx.fillRect(left, 7, right - left, 3);
  ctx.globalAlpha = 1;
  if (correlation !== null) {
    const marker = center + correlation * (center - left);
    ctx.fillStyle = correlation < 0 ? colors.secondary : colors.primary;
    ctx.fillRect(Math.min(center, marker), 7, Math.abs(marker - center), 3);
    ctx.fillRect(marker - 1, 4, 2, 9);
  }
  ctx.fillStyle = colors.muted;
  ctx.textAlign = 'left';
  ctx.fillText('−1', left, height - 7);
  ctx.textAlign = 'center';
  ctx.fillText('0', center, height - 7);
  ctx.textAlign = 'right';
  ctx.fillText('+1', right, height - 7);
}

function sampleScale(frame: OutputAnalysisFrame, autoScale: boolean): number {
  return autoScale ? 1 / Math.max(0.03, frame.peak) : 1;
}

function stroke(ctx: CanvasRenderingContext2D, x: number, y: number, right: number, bottom: number): void {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(right, bottom);
  ctx.stroke();
}

function drawVectorscope(s: CanvasSurface, colors: Colors, frame: OutputAnalysisFrame | null, autoScale: boolean): void {
  clear(s, colors);
  const { ctx, width, height } = s;
  const cx = width / 2;
  const cy = height / 2;
  const size = Math.min(width, height) * 0.4;
  ctx.strokeStyle = colors.muted;
  ctx.globalAlpha = 0.35;
  ctx.strokeRect(cx - size, cy - size, size * 2, size * 2);
  stroke(ctx, cx - size, cy, cx + size, cy);
  stroke(ctx, cx, cy - size, cx, cy + size);
  stroke(ctx, cx - size, cy - size, cx + size, cy + size);
  stroke(ctx, cx - size, cy + size, cx + size, cy - size);
  ctx.globalAlpha = 1;
  ctx.fillStyle = colors.muted;
  ctx.textAlign = 'center';
  ctx.fillText('MID', cx, 12);
  ctx.fillText('SIDE', cx + size + 22, cy);
  if (!frame) return;
  const scale = sampleScale(frame, autoScale) * size;
  ctx.fillStyle = colors.primary;
  ctx.globalAlpha = 0.62;
  ctx.beginPath();
  for (let i = 0; i < frame.samples.length; i += 2) {
    const l = frame.samples[i];
    const r = frame.samples[i + 1];
    ctx.rect(cx + (l - r) * scale / 2, cy - (l + r) * scale / 2, 1.4, 1.4);
  }
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawOscilloscope(s: CanvasSurface, colors: Colors, frame: OutputAnalysisFrame | null, autoScale: boolean): void {
  clear(s, colors);
  const { ctx, width, height } = s;
  const left = 18;
  const right = width - 16;
  const bottom = height - 24;
  const centers = [bottom * 0.27, bottom * 0.73];
  const span = bottom * 0.19;
  ctx.strokeStyle = colors.muted;
  ctx.globalAlpha = 0.28;
  for (const center of centers) stroke(ctx, left, center, right, center);
  for (let i = 0; i <= 4; i++) stroke(ctx, left + i * (right - left) / 4, 10, left + i * (right - left) / 4, bottom);
  ctx.globalAlpha = 1;
  ctx.textAlign = 'left';
  if (!frame || frame.samples.length < 4) return;
  const scale = sampleScale(frame, autoScale) * span;
  const frames = frame.samples.length / 2;
  for (const [channel, color] of [[0, colors.primary], [1, colors.secondary]] as const) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    for (let i = 0; i < frames; i++) {
      const x = left + i / (frames - 1) * (right - left);
      const y = centers[channel] - frame.samples[i * 2 + channel] * scale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.fillStyle = colors.muted;
  ctx.fillText('0 ms', left, height - 10);
  ctx.textAlign = 'right';
  ctx.fillText(`${((frames - 1) * 1000 / frame.sampleRate).toFixed(1)} ms`, right, height - 10);
}
