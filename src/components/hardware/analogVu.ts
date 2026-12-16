import { APP_CONFIG } from '../../config/app.config';
import type { MasterMeterModel } from '../../audio/telemetry/meterModel';
import type { CanvasSurface } from '../visual/useCanvas';

const { min, max } = APP_CONFIG.meter.vuRangeDb;
const minVoltage = 10 ** (min / 20);
const voltageSpan = 10 ** (max / 20) - minVoltage;
const scaleTicks = [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3];

function angle(db: number): number {
  const position = (10 ** (db / 20) - minVoltage) / voltageSpan;
  return Math.PI * (1.22 + 0.56 * Math.max(-0.03, Math.min(1.04, position)));
}

interface MeterFace {
  x: number;
  y: number;
  width: number;
  height: number;
  corner: number;
  cx: number;
  cy: number;
  radius: number;
}

interface MeterLayers {
  surface: CanvasSurface;
  base: string;
  faceplate: HTMLCanvasElement;
  glass: HTMLCanvasElement;
  faces: MeterFace[];
}

/** The faceplate and glass are painted once per size, then composed around the live needle. */
export function createAnalogVuRenderer() {
  let layers: MeterLayers | undefined;
  return (surface: CanvasSurface, meter: MasterMeterModel, base: string): void => {
    const { ctx, width, height } = surface;
    ctx.clearRect(0, 0, width, height);
    if (width < 48 || height < 28) return;
    if (layers?.surface !== surface || layers.base !== base) {
      layers = buildLayers(surface, base);
    }
    const { faceplate, glass, faces } = layers;
    ctx.drawImage(faceplate, 0, 0, width, height);
    drawMovement(ctx, faces[0], meter.left.vu.vu, meter.left.clipped);
    drawMovement(ctx, faces[1], meter.right.vu.vu, meter.right.clipped);
    ctx.drawImage(glass, 0, 0, width, height);
  };
}

function canvasLayer({ width, height, dpr }: CanvasSurface): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.scale(dpr, dpr);
  return [canvas, ctx];
}

function buildLayers(surface: CanvasSurface, base: string): MeterLayers {
  const { width, height } = surface;
  const [faceplate, faceCtx] = canvasLayer(surface);
  const [glass, glassCtx] = canvasLayer(surface);
  const gap = Math.max(8, width * 0.02);
  const caseWidth = (width - gap) / 2;
  const inset = Math.min(8, caseWidth * 0.12, height * 0.15);
  const faces = [0, caseWidth + gap].map((left, channel) => {
    const fw = caseWidth - 2 * inset;
    const fh = height - 2 * inset;
    const corner = Math.min(11, fw * 0.065, fh * 0.13);
    const face = {
      x: left + inset, y: inset, width: fw, height: fh, corner,
      cx: left + caseWidth / 2, cy: inset + fh * 0.92, radius: Math.min(fw * 0.46, fh * 0.78),
    };
    const metal = faceCtx.createLinearGradient(0, 0, 0, height);
    metal.addColorStop(0, '#575a60');
    metal.addColorStop(0.075, '#2a2d33');
    metal.addColorStop(0.52, base);
    metal.addColorStop(1, '#393c42');
    faceCtx.fillStyle = metal;
    rounded(faceCtx, left, 0, caseWidth, height, corner + inset / 2);
    faceCtx.fill();
    faceCtx.strokeStyle = base;
    faceCtx.lineWidth = 2;
    rounded(faceCtx, face.x, face.y, fw, fh, corner);
    faceCtx.stroke();

    drawIlluminatedFace(faceCtx, face);
    drawScale(faceCtx, face, channel);
    drawGlass(glassCtx, face);
    return face;
  });
  return { surface, base, faceplate, glass, faces };
}

function drawIlluminatedFace(ctx: CanvasRenderingContext2D, face: MeterFace): void {
  const { x, y, width, height, corner, cx } = face;
  ctx.save();
  rounded(ctx, x, y, width, height, corner);
  ctx.clip();

  const dial = ctx.createLinearGradient(0, y, 0, y + height);
  dial.addColorStop(0, '#d9a65e');
  dial.addColorStop(0.24, '#efcd89');
  dial.addColorStop(0.62, '#f3dfac');
  dial.addColorStop(1, '#c7a677');
  ctx.fillStyle = dial;
  ctx.fillRect(x, y, width, height);

  // An incandescent strip recessed just behind the top edge illuminates the paper dial.
  const glowRadius = Math.max(width * 0.56, height * 0.8);
  const glow = ctx.createRadialGradient(cx, y + 1, width * 0.04, cx, y + 1, glowRadius);
  glow.addColorStop(0, 'rgba(255, 244, 196, 0.97)');
  glow.addColorStop(0.26, 'rgba(255, 221, 149, 0.65)');
  glow.addColorStop(0.66, 'rgba(255, 192, 93, 0.16)');
  glow.addColorStop(1, 'rgba(255, 182, 81, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(x, y, width, height);

  const recess = ctx.createLinearGradient(x, 0, x + width, 0);
  recess.addColorStop(0, 'rgba(58, 34, 16, 0.42)');
  recess.addColorStop(0.14, 'rgba(88, 57, 29, 0.06)');
  recess.addColorStop(0.5, 'rgba(88, 57, 29, 0)');
  recess.addColorStop(0.86, 'rgba(88, 57, 29, 0.06)');
  recess.addColorStop(1, 'rgba(58, 34, 16, 0.42)');
  ctx.fillStyle = recess;
  ctx.fillRect(x, y, width, height);

  const filament = ctx.createLinearGradient(x, 0, x + width, 0);
  filament.addColorStop(0, 'rgba(255, 215, 134, 0)');
  filament.addColorStop(0.24, 'rgba(255, 215, 134, 0.13)');
  filament.addColorStop(0.5, '#fff0bd');
  filament.addColorStop(0.76, 'rgba(255, 215, 134, 0.13)');
  filament.addColorStop(1, 'rgba(255, 215, 134, 0)');
  ctx.fillStyle = filament;
  ctx.shadowColor = '#ffd284';
  ctx.shadowBlur = 10;
  ctx.fillRect(x + width * 0.1, y, width * 0.8, 1.5);
  ctx.restore();
}

function drawScale(ctx: CanvasRenderingContext2D, face: MeterFace, channel: number): void {
  const { x, y, cx, cy, radius: r } = face;
  ctx.lineWidth = Math.max(1.5, r * 0.012);
  ctx.strokeStyle = '#211912';
  ctx.beginPath();
  ctx.arc(cx, cy, r, angle(min), angle(0));
  ctx.stroke();
  ctx.strokeStyle = '#9c251c';
  ctx.lineWidth = Math.max(4, r * 0.05);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 1.02, angle(0), angle(max));
  ctx.stroke();

  ctx.font = `600 ${Math.max(11, r * 0.11)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const t of scaleTicks) {
    const a = angle(t);
    const ink = t > 0 ? '#9c251c' : '#211912';
    const major = t !== -2;
    ctx.strokeStyle = ink;
    ctx.lineWidth = Math.max(1.2, r * (major ? 0.014 : 0.009));
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    const inner = r * (major ? 0.9 : 0.94);
    ctx.lineTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
    ctx.stroke();
    if (major && t !== -1 && t !== -7) {
      ctx.fillStyle = ink;
      ctx.fillText(t > 0 ? `+${t}` : `${Math.abs(t)}`, cx + Math.cos(a) * r * 1.12, cy + Math.sin(a) * r * 1.12);
    }
  }

  ctx.fillStyle = '#211912';
  ctx.font = `700 ${Math.max(14, r * 0.2)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.fillText('VU', cx, cy - r * 0.42);
  ctx.font = `600 ${Math.max(11, r * 0.085)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textAlign = 'left';
  ctx.fillText(channel === 0 ? 'OUT · L' : 'OUT · R', x + 12, y + 14);
}

function drawMovement(ctx: CanvasRenderingContext2D, face: MeterFace, vu: number, clipped: boolean): void {
  const { x, y, width, cx, cy, radius } = face;
  const clipX = x + width - 14;
  const clipY = y + 14;
  const a = angle(Math.max(min - 1, Math.min(max + 0.5, vu)));
  const tipX = cx + Math.cos(a) * radius * 1.02;
  const tipY = cy + Math.sin(a) * radius * 1.02;

  ctx.save();
  ctx.font = `700 ${Math.max(11, radius * 0.085)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = clipped ? '#a7140b' : '#544332';
  ctx.fillText('OVER', clipX - 13, clipY);

  ctx.fillStyle = '#39221d';
  ctx.beginPath();
  ctx.arc(clipX, clipY, 7, 0, 2 * Math.PI);
  ctx.fill();

  ctx.fillStyle = clipped ? '#ff140b' : '#4b2522';
  if (clipped) {
    ctx.shadowColor = '#ff160c';
    ctx.shadowBlur = 15;
  }
  ctx.beginPath();
  ctx.arc(clipX, clipY, 5.8, 0, 2 * Math.PI);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.fillStyle = clipped ? '#ff5448' : '#865144';
  ctx.beginPath();
  ctx.arc(clipX - 0.5, clipY - 0.7, clipped ? 3.6 : 1.4, 0, 2 * Math.PI);
  ctx.fill();
  if (clipped) {
    ctx.fillStyle = '#ffd2c9';
    ctx.beginPath();
    ctx.arc(clipX - 1.2, clipY - 1.6, 1.6, 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.restore();

  ctx.lineCap = 'round';
  ctx.lineWidth = Math.max(1.4, radius * 0.012);
  ctx.strokeStyle = 'rgba(80, 53, 26, 0.32)';
  ctx.beginPath();
  ctx.moveTo(cx + 1.5, cy + 1.5);
  ctx.lineTo(tipX + 1.5, tipY + 1.5);
  ctx.stroke();
  ctx.strokeStyle = '#211912';
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(tipX, tipY);
  ctx.stroke();

  const hub = Math.max(5, radius * 0.07);
  ctx.fillStyle = '#493e30';
  ctx.beginPath();
  ctx.arc(cx, cy, hub, 0, 2 * Math.PI);
  ctx.fill();
  ctx.fillStyle = '#211912';
  ctx.beginPath();
  ctx.arc(cx + 0.5, cy + 0.5, hub * 0.69, 0, 2 * Math.PI);
  ctx.fill();
}

function drawGlass(ctx: CanvasRenderingContext2D, { x, y, width, height, corner }: MeterFace): void {
  ctx.save();
  rounded(ctx, x, y, width, height, corner);
  ctx.clip();
  const reflection = ctx.createLinearGradient(x + width * 0.38, y, x + width * 0.76, y + height);
  reflection.addColorStop(0, 'rgba(255, 255, 255, 0.15)');
  reflection.addColorStop(0.29, 'rgba(255, 255, 255, 0.045)');
  reflection.addColorStop(0.56, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = reflection;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + width, y);
  ctx.lineTo(x + width, y + height * 0.21);
  ctx.quadraticCurveTo(x + width * 0.63, y + height * 0.22, x, y + height * 0.7);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 238, 200, 0.34)';
  ctx.lineWidth = 1;
  rounded(ctx, x + 1, y + 1, width - 2, height - 2, Math.max(0, corner - 1));
  ctx.stroke();
  ctx.restore();
}

function rounded(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}
