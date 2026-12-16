import { useEffect, useRef, useState } from 'react';
import { gainToDb, powerToDb } from '../../audio/dsp/units';
import { MF } from '../../audio/telemetry/meterBallistics';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { themeColors, useCanvasSurface, type CanvasSurface } from '../../components/visual/useCanvas';

const modes = [{ id: 'peak', label: 'Sample peak' }, { id: 'rms', label: 'RMS' }, { id: 'reduction', label: 'Limiter reduction' }] as const;
type Mode = (typeof modes)[number]['id'];
type Pair = [number, number];
type Point = { time: number; peak: Pair; rms: Pair; reduction: number };
const historySeconds = 30;
const blank = () => ({ seconds: 0, peak: [0, 0] as Pair, powerSeconds: [0, 0] as Pair, limiter: 1 });

export function PeakHistoryPanel({ reset, onReset }: { reset: number; onReset(): void }) {
  const [mode, setMode] = useState<Mode>('peak');
  const selected = useRef(mode);
  selected.current = mode;
  const chart = useCanvasSurface();
  const summary = useCanvasSurface();

  useEffect(() => {
    const points: Point[] = [];
    let time = 0;
    let bucket = blank();
    const maximum: Pair = [0, 0];
    let haveAudio = false;
    let colors = themeColors();
    let frameNumber = 0;
    const offMeter = telemetryHub.onMeter((frame, rate) => {
      if (rate <= 0 || frame[MF.frames] <= 0) return;
      const duration = frame[MF.frames] / rate;
      haveAudio ||= frame[MF.peakL] > 0 || frame[MF.peakR] > 0;
      if (!haveAudio) return;
      time += duration;
      bucket.seconds += duration;
      bucket.peak[0] = Math.max(bucket.peak[0], frame[MF.peakL]);
      bucket.peak[1] = Math.max(bucket.peak[1], frame[MF.peakR]);
      maximum[0] = Math.max(maximum[0], bucket.peak[0]);
      maximum[1] = Math.max(maximum[1], bucket.peak[1]);
      bucket.powerSeconds[0] += frame[MF.msL] * duration;
      bucket.powerSeconds[1] += frame[MF.msR] * duration;
      bucket.limiter = Math.min(bucket.limiter, frame[MF.gain]);
      if (bucket.seconds < 0.08) return;
      points.push({
        time,
        peak: [gainToDb(bucket.peak[0]), gainToDb(bucket.peak[1])],
        rms: [powerToDb(bucket.powerSeconds[0] / bucket.seconds), powerToDb(bucket.powerSeconds[1] / bucket.seconds)],
        reduction: gainToDb(bucket.limiter),
      });
      bucket = blank();
      while (points.length > 1 && points[0].time < time - historySeconds) points.shift();
    });
    const offFrame = telemetryHub.onFrame(() => {
      if (++frameNumber % 30 === 0) colors = themeColors();
      if (chart.surface.current) drawHistory(chart.surface.current, colors, points, selected.current);
      if (summary.surface.current) drawMaximum(summary.surface.current, colors, maximum);
    });
    return () => { offMeter(); offFrame(); };
  }, [chart.surface, reset, summary.surface]);

  return (
    <section className="card analyze-panel">
      <header className="card__head">
        <h3 className="eyebrow">Output level history</h3>
        <div className="segmented" role="group" aria-label="Output history measurement">
          {modes.map(({ id, label }) => (
            <button type="button" key={id} className={mode === id ? 'is-on' : undefined} aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>
          ))}
        </div>
        <span className="spacer" />
        <button type="button" className="btn btn--small" onClick={onReset}>Reset peaks</button>
      </header>
      <canvas ref={summary.canvasRef} className="analyze-readouts" role="img" aria-label="Highest left and right output sample peaks since reset" />
      <canvas ref={chart.canvasRef} className="analyze-chart" role="img" aria-label={`Output ${modes.find((item) => item.id === mode)?.label.toLowerCase()} over the last 30 seconds`} />
      <div className="analyze-legend small muted">
        {mode === 'reduction' ? <span>Gain applied by the limiter</span> : <><span>Left</span><span>Right</span></>}
      </div>
    </section>
  );
}
type Colors = ReturnType<typeof themeColors>;

function drawMaximum(s: CanvasSurface, colors: Colors, maximum: Pair): void {
  const { ctx, width, height } = s;
  ctx.fillStyle = colors.base;
  ctx.fillRect(0, 0, width, height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const channel of [0, 1] as const) {
    const x = width * (channel === 0 ? 0.25 : 0.75);
    ctx.fillStyle = colors.muted;
    ctx.font = '12px ui-monospace, monospace';
    ctx.fillText(channel === 0 ? 'Left peak hold' : 'Right peak hold', x, height * 0.3);
    ctx.fillStyle = channel === 0 ? colors.primary : colors.secondary;
    ctx.font = '600 15px ui-monospace, monospace';
    ctx.fillText(maximum[channel] > 0 ? `${gainToDb(maximum[channel]).toFixed(1)} dBFS` : '—', x, height * 0.7);
  }
}

function drawHistory(s: CanvasSurface, colors: Colors, points: Point[], mode: Mode): void {
  const { ctx, width, height } = s;
  const left = 42;
  const right = width - 17;
  const top = 10;
  const bottom = height - 26;
  if (right <= left || bottom <= top) return;
  const limit = mode === 'reduction';
  let floor = -60;
  if (limit) {
    floor = -12;
    for (const point of points) floor = Math.min(floor, 6 * Math.floor(point.reduction / 6));
  }
  const ceiling = limit ? 0 : 3;
  const y = (db: number) => top + (ceiling - Math.min(ceiling, Math.max(floor, db))) / (ceiling - floor) * (bottom - top);
  const latest = points.at(-1)?.time ?? 0;
  const x = (offset: number) => right - offset / historySeconds * (right - left);
  ctx.fillStyle = colors.base;
  ctx.fillRect(0, 0, width, height);
  ctx.font = '11.5px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  for (const db of (limit ? [0, floor / 4, floor / 2, floor * 0.75, floor] : [0, -12, -24, -36, -48, -60])) {
    ctx.fillStyle = colors.muted;
    ctx.fillText(Number(db.toFixed(1)).toString(), left - 6, y(db));
    ctx.globalAlpha = 0.18;
    ctx.fillRect(left, y(db), right - left, 1);
    ctx.globalAlpha = 1;
  }
  for (const sec of [30, 20, 10, 0]) {
    ctx.fillStyle = colors.muted;
    ctx.textAlign = sec === 30 ? 'left' : sec === 0 ? 'right' : 'center';
    ctx.fillText(sec ? `−${sec}s` : 'Now', x(sec), height - 11);
    ctx.globalAlpha = 0.18;
    ctx.fillRect(x(sec), top, 1, bottom - top);
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'left';
  ctx.fillText(limit ? 'dB' : 'dBFS', 6, height - 11);
  if (points.length === 0) {
    ctx.textAlign = 'center';
    ctx.fillText('Waiting for output audio', (left + right) / 2, (top + bottom) / 2);
    return;
  }
  ctx.lineWidth = 1.5;
  for (const channel of (limit ? [0] : [0, 1])) {
    ctx.strokeStyle = channel === 0 ? colors.primary : colors.secondary;
    ctx.beginPath();
    points.forEach((point, index) => {
      const px = x(latest - point.time);
      const py = y(mode === 'reduction' ? point.reduction : point[mode][channel]);
      if (index === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
  }
}
