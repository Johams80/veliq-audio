import { useEffect, useRef, type MouseEvent } from 'react';
import { APP_CONFIG } from '../../config/app.config';
import { MF } from '../../audio/telemetry/meterBallistics';
import { GainReductionModel, MasterMeterModel, type ChannelMeterModel } from '../../audio/telemetry/meterModel';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { useVuReference } from '../../state/useVuReference';
import { themeColors, useCanvasSurface } from '../visual/useCanvas';
import { createAnalogVuRenderer } from './analogVu';

export type HardwareMeterVariant = 'master' | 'gr';

export interface HardwareMeterProps {
  variant: HardwareMeterVariant;
  label: string;
  /** master only: LED bar meter or analog VU needles. */
  mode?: 'bar' | 'vu';
  /** gr only: full-scale gain reduction shown (dB). */
  grRangeDb?: number;
  height?: number;
  width?: number;
  /** Grow to fill the parent's height (parent must have a definite height). */
  fill?: boolean;
}

const M = APP_CONFIG.meter;

function dbToFrac(db: number, lo: number, hi: number): number {
  return Math.min(1, Math.max(0, (db - lo) / (hi - lo)));
}

/**
 * Canvas meter driven at display refresh rate from the engine's real PCM
 * telemetry (never React state). Master: stereo peak + RMS LED bars with
 * peak-hold and latching clip LEDs, or analog VU needles (300 ms; 0 VU reference follows playback level, see vuReference.ts).
 * GR: gain reduction of a dynamics stage (currently the True-Peak Limiter).
 */

export function HardwareMeter({ variant, label, mode = 'bar', grRangeDb = 12, height = 140, width, fill = false }: HardwareMeterProps) {
  const { canvasRef, surface } = useCanvasSurface();
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const master = useRef(new MasterMeterModel());
  const vuRef = useVuReference().dbfs;
  useEffect(() => master.current.setVuReferenceDbfs(vuRef), [vuRef]);
  const gr = useRef(new GainReductionModel(MF.gain));
  const clipHit = useRef<{ x: number; y: number; w: number; h: number }[]>([]);

  useEffect(() => {
    let colors = themeColors();
    const drawVu = createAnalogVuRenderer();
    let frameCount = 0;
    const offMeter = telemetryHub.onMeter((f, sr) => {
      if (variant === 'master') master.current.consume(f, sr);
      else gr.current.consume(f, sr);
    });
    const offFrame = telemetryHub.onFrame(() => {
      const s = surface.current;
      if (!s) return;
      if (++frameCount % 30 === 0) colors = themeColors();
      if (variant === 'gr') drawGr(s.ctx, s.width, s.height, gr.current, grRangeDb, colors);
      else if (modeRef.current === 'vu') drawVu(s, master.current, colors.base);
      else clipHit.current = drawBars(s.ctx, s.width, s.height, master.current, colors);
    });
    return () => {
      offMeter();
      offFrame();
    };
  }, [variant, grRangeDb, surface]);

  const onClick = (e: MouseEvent<HTMLCanvasElement>) => {
    if (variant !== 'master') return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const hit = clipHit.current.some((b) => x >= b.x - 4 && x <= b.x + b.w + 4 && y >= b.y - 4 && y <= b.y + b.h + 4);
    if (hit || modeRef.current === 'vu') {
      master.current.left.resetClip();
      master.current.right.resetClip();
    }
  };

  return (
    <figure className={`hw-meter hw-meter--${variant}${fill ? ' hw-meter--fill' : ''}`} style={{ width }}>
      <canvas
        ref={canvasRef}
        className="hw-meter__canvas"
        style={fill ? undefined : { height }}
        onClick={onClick}
        role="img"
        aria-label={variant === 'master' ? `${label}: ${mode === 'vu' ? 'analog VU' : 'peak and RMS'} meter, click clip LED to reset` : `${label}: gain reduction meter`}
      />
      <figcaption className="hw-meter__label">{label}</figcaption>
    </figure>
  );
}

type Colors = ReturnType<typeof themeColors>;
const TICKS = [3, 0, -3, -6, -9, -12, -18, -24, -30, -40, -50, -60];

/** Drop tick labels that would collide (keeps ≥ minGap px between labels). */
function spacedTicks(ticks: number[], y: (v: number) => number, minGap = 11): number[] {
  const out: number[] = [];
  let lastY = -Infinity;
  // `ticks` are in priority order; earlier ticks win collisions.
  for (const t of ticks) {
    const yy = y(t);
    if (Math.abs(yy - lastY) >= minGap) {
      out.push(t);
      lastY = yy;
    }
  }
  return out;
}

function drawBars(ctx: CanvasRenderingContext2D, w: number, h: number, m: MasterMeterModel, c: Colors) {
  ctx.clearRect(0, 0, w, h);
  const top = 16;
  const bottom = h - 4;
  const scaleW = 26;
  const barW = Math.max(8, (w - scaleW - 16) / 2);
  const chans: [ChannelMeterModel, number][] = [
    [m.left, 4],
    [m.right, 4 + barW + 8],
  ];
  const y = (db: number) => bottom - dbToFrac(db, M.floorDb, M.topDb) * (bottom - top);
  const hits: { x: number; y: number; w: number; h: number }[] = [];
  const segs = 48;
  const segH = (bottom - top) / segs;
  for (const [ch, x] of chans) {
    // LED segments
    for (let i = 0; i < segs; i++) {
      const segTopDb = M.floorDb + ((i + 1) / segs) * (M.topDb - M.floorDb);
      const yy = bottom - (i + 1) * segH;
      const lit = ch.peakDb >= segTopDb - (M.topDb - M.floorDb) / segs;
      const rmsLit = ch.rmsDb >= segTopDb - (M.topDb - M.floorDb) / segs;
      const zone = segTopDb > 0 ? c.danger : segTopDb > -9 ? c.warn : c.primary;
      ctx.globalAlpha = lit ? (rmsLit ? 1 : 0.55) : 0.08;
      ctx.fillStyle = rmsLit ? zone : lit ? zone : c.muted;
      ctx.fillRect(x, yy + 1, barW, segH - 1.5);
    }
    ctx.globalAlpha = 1;
    // RMS marker line
    ctx.fillStyle = c.secondary;
    ctx.fillRect(x, y(ch.rmsDb) - 1, barW, 2);
    // peak hold
    ctx.fillStyle = ch.hold.value > 0 ? c.danger : c.text;
    ctx.fillRect(x, y(ch.hold.value) - 1, barW, 2);
    // clip LED
    ctx.fillStyle = ch.clipped ? c.danger : 'rgba(255, 77, 106, 0.15)';
    ctx.fillRect(x, 2, barW, 9);
    hits.push({ x, y: 2, w: barW, h: 9 });
  }
  // scale
  ctx.fillStyle = c.muted;
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const sx = 4 + 2 * barW + 14;
  for (const t of spacedTicks(TICKS, y)) ctx.fillText(t > 0 ? `+${t}` : `${t}`, sx, y(t));
  return hits;
}

function drawGr(ctx: CanvasRenderingContext2D, w: number, h: number, g: GainReductionModel, range: number, c: Colors) {
  ctx.clearRect(0, 0, w, h);
  const top = 4;
  const bottom = h - 4;
  const barX = 4;
  const barW = Math.max(10, w - 34);
  const amount = Math.min(range, -g.grDb);
  const y = (db: number) => top + (db / range) * (bottom - top);
  ctx.fillStyle = c.muted;
  ctx.globalAlpha = 0.1;
  ctx.fillRect(barX, top, barW, bottom - top);
  ctx.globalAlpha = 1;
  ctx.fillStyle = c.secondary;
  ctx.fillRect(barX, top, barW, y(amount) - top);
  ctx.fillStyle = c.text;
  ctx.fillRect(barX, y(Math.min(range, g.heldDb)) - 1, barW, 2);
  ctx.fillStyle = c.muted;
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.textBaseline = 'middle';
  for (const t of spacedTicks([0, 1, 3, 6, 9, 12, 18, 24].filter((t) => t <= range), y)) ctx.fillText(t === 0 ? '0' : `-${t}`, barX + barW + 4, y(t));
}
