import { useEffect, useRef, type MouseEvent } from 'react';
import { APP_CONFIG } from '../../config/app.config';
import { MF } from '../../audio/telemetry/meterBallistics';
import { GainReductionModel, MasterMeterModel, type ChannelMeterModel } from '../../audio/telemetry/meterModel';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { useVuReference } from '../../state/useVuReference';
import { themeColors, useCanvasSurface } from '../visual/useCanvas';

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
      else if (modeRef.current === 'vu') drawVu(s.ctx, s.width, s.height, master.current, colors);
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
      const zone = segTopDb > 0 ? '#ff3b5c' : segTopDb > -9 ? '#ffd166' : c.primary;
      ctx.globalAlpha = lit ? (rmsLit ? 1 : 0.55) : 0.08;
      ctx.fillStyle = rmsLit ? zone : lit ? zone : c.muted;
      ctx.fillRect(x, yy + 1, barW, segH - 1.5);
    }
    ctx.globalAlpha = 1;
    // RMS marker line
    ctx.fillStyle = c.secondary;
    ctx.fillRect(x, y(ch.rmsDb) - 1, barW, 2);
    // peak hold
    ctx.fillStyle = ch.hold.value > 0 ? '#ff3b5c' : c.text;
    ctx.fillRect(x, y(ch.hold.value) - 1, barW, 2);
    // clip LED
    ctx.fillStyle = ch.clipped ? '#ff3b5c' : 'rgba(255,59,92,0.15)';
    ctx.fillRect(x, 2, barW, 9);
    hits.push({ x, y: 2, w: barW, h: 9 });
  }
  // scale
  ctx.fillStyle = c.muted;
  ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const sx = 4 + 2 * barW + 14;
  for (const t of spacedTicks(TICKS, y)) ctx.fillText(t > 0 ? `+${t}` : `${t}`, sx, y(t));
  return hits;
}

/** Vintage cream-faced VU movements: −20…+3 VU scale, red zone, OVER lamp, black needle. */
function drawVu(ctx: CanvasRenderingContext2D, w: number, h: number, m: MasterMeterModel, _c: Colors) {
  ctx.clearRect(0, 0, w, h);
  const gap = Math.max(8, w * 0.02);
  const dw = (w - gap) / 2;
  const { min, max } = M.vuRangeDb;
  // Classic VU scale is non-linear; map dB through the needle's linear voltage deflection.
  const defl = (db: number) => {
    const lo = Math.pow(10, min / 20);
    const hi = Math.pow(10, max / 20);
    return (Math.pow(10, db / 20) - lo) / (hi - lo);
  };
  [m.left, m.right].forEach((ch, i) => {
    const x0 = i * (dw + gap);
    const r6 = Math.min(14, dw * 0.04);
    // bezel
    ctx.fillStyle = '#16181d';
    roundRect(ctx, x0, 0, dw, h, r6 + 4);
    ctx.fill();
    // cream face with soft vignette
    const fx = x0 + 6;
    const fy = 6;
    const fw = dw - 12;
    const fh = h - 12;
    const g = ctx.createRadialGradient(fx + fw / 2, fy + fh * 0.75, fw * 0.1, fx + fw / 2, fy + fh * 0.6, fw * 0.75);
    g.addColorStop(0, '#f4ecd2');
    g.addColorStop(1, '#d8c99f');
    ctx.fillStyle = g;
    roundRect(ctx, fx, fy, fw, fh, r6);
    ctx.fill();
    const cx = fx + fw / 2;
    const cy = fy + fh * 0.92;
    const r = Math.min(fw * 0.46, fh * 0.78);
    const a0 = Math.PI * 1.22;
    const a1 = Math.PI * 1.78;
    const ang = (db: number) => a0 + (a1 - a0) * Math.max(-0.03, Math.min(1.04, defl(db)));
    // scale arc: black to 0, red above
    ctx.lineWidth = Math.max(1.5, r * 0.012);
    ctx.strokeStyle = '#1b1b1b';
    ctx.beginPath();
    ctx.arc(cx, cy, r, ang(min), ang(0));
    ctx.stroke();
    ctx.strokeStyle = '#b3261e';
    ctx.lineWidth = Math.max(4, r * 0.05);
    ctx.beginPath();
    ctx.arc(cx, cy, r + r * 0.02, ang(0), ang(max));
    ctx.stroke();
    // ticks + labels
    const fs = Math.max(9, r * 0.11);
    ctx.font = `600 ${fs}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const t of [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3]) {
      const a = ang(t);
      const red = t > 0;
      const major = [-20, -10, -7, -5, -3, -1, 0, 1, 2, 3].includes(t);
      ctx.strokeStyle = red ? '#b3261e' : '#1b1b1b';
      ctx.lineWidth = Math.max(1.2, r * (major ? 0.014 : 0.009));
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      ctx.lineTo(cx + Math.cos(a) * (r - r * (major ? 0.1 : 0.06)), cy + Math.sin(a) * (r - r * (major ? 0.1 : 0.06)));
      ctx.stroke();
      if (major && t !== -1 && t !== -7) {
        ctx.fillStyle = red ? '#b3261e' : '#1b1b1b';
        ctx.fillText(t > 0 ? `+${t}` : `${Math.abs(t)}`, cx + Math.cos(a) * (r + r * 0.12), cy + Math.sin(a) * (r + r * 0.12));
      }
    }
    // legends
    ctx.fillStyle = '#1b1b1b';
    ctx.font = `700 ${Math.max(14, r * 0.2)}px ui-sans-serif, system-ui, sans-serif`;
    ctx.fillText('VU', cx, cy - r * 0.42);
    ctx.font = `600 ${Math.max(9, r * 0.085)}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#5b5446';
    ctx.fillText(i === 0 ? 'OUT · L' : 'OUT · R', fx + 12, fy + 14);
    ctx.textAlign = 'right';
    ctx.fillText('OVER', fx + fw - 26, fy + 14);
    // OVER lamp (latched sample clip)
    ctx.fillStyle = ch.clipped ? '#ff3b2f' : '#5a2a22';
    ctx.beginPath();
    ctx.arc(fx + fw - 14, fy + 14, 5, 0, 2 * Math.PI);
    ctx.fill();
    // needle
    const a = ang(Math.max(min - 1, Math.min(max + 0.5, ch.vu.vu)));
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = Math.max(1.4, r * 0.012);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * r * 1.02, cy + Math.sin(a) * r * 1.02);
    ctx.stroke();
    ctx.lineCap = 'butt';
    ctx.fillStyle = '#141414';
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(5, r * 0.07), 0, 2 * Math.PI);
    ctx.fill();
    // glass sheen
    const sheen = ctx.createLinearGradient(fx, fy, fx, fy + fh * 0.5);
    sheen.addColorStop(0, 'rgba(255,255,255,0.18)');
    sheen.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sheen;
    roundRect(ctx, fx, fy, fw, fh * 0.5, r6);
    ctx.fill();
  });
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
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
  ctx.font = '9px ui-monospace, Menlo, monospace';
  ctx.textBaseline = 'middle';
  for (const t of spacedTicks([0, 1, 3, 6, 9, 12, 18, 24].filter((t) => t <= range), y)) ctx.fillText(t === 0 ? '0' : `-${t}`, barX + barW + 4, y(t));
}
