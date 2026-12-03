import { useEffect, useRef, type PointerEvent } from 'react';
import type { WaveformPeaks } from '../../audio/dsp/waveformPeaks';
import { peekEngine } from '../../audio/engine/engineInstance';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { themeColors, useCanvasSurface } from './useCanvas';

export interface WaveformCanvasProps {
  peaks: WaveformPeaks | null;
  durationSec: number;
  loop: { a: number | null; b: number | null; enabled: boolean };
  onSeek(sec: number): void;
  height?: number;
}

/** Static min/max waveform (from the analysis worker) + live playhead from engine telemetry. */
export function WaveformCanvas({ peaks, durationSec, loop, onSeek, height }: WaveformCanvasProps) {
  const { canvasRef, surface } = useCanvasSurface();
  const props = useRef({ peaks, durationSec, loop });
  props.current = { peaks, durationSec, loop };

  useEffect(() => {
    let cache: { key: string; canvas: HTMLCanvasElement } | null = null;
    return telemetryHub.onFrame(() => {
      const s = surface.current;
      if (!s) return;
      const { peaks: pk, durationSec: dur, loop: lp } = props.current;
      const c = themeColors();
      const ctx = s.ctx;
      ctx.clearRect(0, 0, s.width, s.height);
      if (!pk) {
        ctx.fillStyle = c.muted;
        ctx.font = '12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(dur > 0 ? 'Analysing waveform…' : 'Load a track to see its waveform', s.width / 2, s.height / 2);
        return;
      }
      const key = `${s.width}x${s.height}@${s.dpr}:${pk.buckets}:${pk.channels.length}:${c.primary}`;
      if (!cache || cache.key !== key) cache = { key, canvas: renderPeaks(pk, s.width, s.height, s.dpr, c.primary) };
      if (lp.a !== null && lp.b !== null && dur > 0) {
        ctx.fillStyle = lp.enabled ? 'rgba(139,92,246,0.18)' : 'rgba(139,92,246,0.07)';
        ctx.fillRect((lp.a / dur) * s.width, 0, ((lp.b - lp.a) / dur) * s.width, s.height);
      }
      ctx.drawImage(cache.canvas, 0, 0, s.width, s.height);
      const t = peekEngine()?.telemetry();
      if (t && dur > 0) {
        const x = (t.positionSamples() / t.sampleRate() / dur) * s.width;
        ctx.fillStyle = c.text;
        ctx.fillRect(Math.round(x), 0, 1.5, s.height);
      }
      for (const m of [lp.a, lp.b]) {
        if (m === null || dur <= 0) continue;
        ctx.fillStyle = c.secondary;
        ctx.fillRect((m / dur) * s.width - 0.5, 0, 1, s.height);
      }
    });
  }, [surface]);

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (durationSec <= 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    onSeek(((e.clientX - r.left) / r.width) * durationSec);
  };

  return (
    <canvas
      ref={canvasRef}
      className={`viz-canvas viz-canvas--seekable${height ? '' : ' viz-canvas--fill'}`}
      style={height ? { height } : undefined}
      onPointerDown={onPointerDown}
      role="img"
      aria-label="Waveform overview; click to seek"
    />
  );
}

function renderPeaks(pk: WaveformPeaks, w: number, h: number, dpr: number, color: string): HTMLCanvasElement {
  const cv = document.createElement('canvas');
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const lanes = pk.channels.length;
  const laneH = h / lanes;
  ctx.fillStyle = color;
  pk.channels.forEach((ch, li) => {
    const mid = laneH * li + laneH / 2;
    const amp = laneH / 2 - 2;
    for (let x = 0; x < w; x++) {
      const b0 = Math.floor((x / w) * pk.buckets);
      const b1 = Math.max(b0 + 1, Math.floor(((x + 1) / w) * pk.buckets));
      let lo = 0;
      let hi = 0;
      for (let b = b0; b < b1 && b < pk.buckets; b++) {
        lo = Math.min(lo, ch[2 * b]);
        hi = Math.max(hi, ch[2 * b + 1]);
      }
      ctx.globalAlpha = 0.85;
      ctx.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
    }
    ctx.globalAlpha = 0.15;
    ctx.fillRect(0, mid, w, 1);
  });
  return cv;
}
