import { useEffect } from 'react';
import { APP_CONFIG } from '../../config/app.config';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { useEngineStore } from '../../state/engine.store';
import { parseHex } from '../../config/theme';
import { themeColors, useCanvasSurface } from './useCanvas';

const S = APP_CONFIG.spectrogram;
const AXIS_W = 44;
const FREQ_TICKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 40000];

interface RowMap {
  lo: Int32Array;
  hi: Int32Array;
  frac: Float32Array;
  key: string;
}

/** Row → bin mapping on a logarithmic frequency axis (top = Nyquist). */
function buildRowMap(height: number, bins: number, sampleRate: number): RowMap {
  // Worklet columns carry N/2+1 bins (odd); AnalyserNode carries N/2 (even).
  const binHz = bins % 2 === 1 ? sampleRate / ((bins - 1) * 2) : sampleRate / (bins * 2);
  const nyq = sampleRate / 2;
  const lo = new Int32Array(height);
  const hi = new Int32Array(height);
  const frac = new Float32Array(height);
  const ratio = nyq / S.minHz;
  for (let y = 0; y < height; y++) {
    const fTop = S.minHz * Math.pow(ratio, 1 - y / height);
    const fBot = S.minHz * Math.pow(ratio, 1 - (y + 1) / height);
    const bTop = fTop / binHz;
    const bBot = fBot / binHz;
    if (bTop - bBot >= 1) {
      // Several bins per row: take the max over the band.
      lo[y] = Math.max(0, Math.floor(bBot));
      hi[y] = Math.min(bins - 1, Math.ceil(bTop));
      frac[y] = -1;
    } else {
      // Sub-bin resolution: interpolate between neighbouring bins.
      const b = (bTop + bBot) / 2;
      lo[y] = Math.min(bins - 1, Math.floor(b));
      hi[y] = Math.min(bins - 1, lo[y] + 1);
      frac[y] = b - Math.floor(b);
    }
  }
  return { lo, hi, frac, key: `${height}:${bins}:${sampleRate}` };
}

export function buildLut(): Uint8ClampedArray {
  const c = themeColors();
  const stops = [parseHex(c.base)!, { r: 40, g: 18, b: 80 }, parseHex(c.secondary)!, parseHex(c.primary)!, { r: 255, g: 255, b: 255 }];
  const pos = [0, 0.28, 0.55, 0.82, 1];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < pos.length - 2 && t > pos[k + 1]) k++;
    const u = (t - pos[k]) / (pos[k + 1] - pos[k]);
    const a = stops[k];
    const b = stops[k + 1];
    lut[i * 3] = a.r + (b.r - a.r) * u;
    lut[i * 3 + 1] = a.g + (b.g - a.g) * u;
    lut[i * 3 + 2] = a.b + (b.b - a.b) * u;
  }
  return lut;
}

/**
 * Scrolling high-resolution logarithmic spectrogram. Columns come from the
 * worklet STFT ring (or the AnalyserNode fallback) via the telemetry hub.
 */
export function SpectrogramCanvas({ height }: { height?: number }) {
  const { canvasRef, surface } = useCanvasSurface();

  useEffect(() => {
    let rowMap: RowMap | null = null;
    let lut = buildLut();
    let column: ImageData | null = null;
    let pending: { col: Float32Array; bins: number; sr: number }[] = [];
    let sr = 48000;
    let frame = 0;

    const off = document.createElement('canvas');
    const octx = off.getContext('2d');

    const offSpec = telemetryHub.onSpectrum((col, bins, rate) => {
      sr = rate;
      // Copy: ring memory is reused by the producer.
      if (pending.length < 64) pending.push({ col: col.slice(0, bins), bins, sr: rate });
    });

    const offFrame = telemetryHub.onFrame(() => {
      const s = surface.current;
      if (!s || !octx) return;
      if (++frame % 60 === 0) lut = buildLut();
      const plotW = Math.max(1, s.width - AXIS_W);
      const plotH = Math.max(1, s.height);
      const pxW = Math.round(plotW * s.dpr);
      const pxH = Math.round(plotH * s.dpr);
      if (off.width !== pxW || off.height !== pxH) {
        off.width = pxW;
        off.height = pxH;
        octx.fillStyle = themeColors().base;
        octx.fillRect(0, 0, pxW, pxH);
        column = null;
      }
      if (pending.length) {
        const n = pending.length;
        octx.drawImage(off, -n, 0);
        for (let i = 0; i < n; i++) {
          const p = pending[i];
          const key = `${pxH}:${p.bins}:${p.sr}`;
          if (!rowMap || rowMap.key !== key) rowMap = buildRowMap(pxH, p.bins, p.sr);
          if (!column || column.height !== pxH) column = octx.createImageData(1, pxH);
          const d = column.data;
          const span = S.ceilDb - S.floorDb;
          for (let y = 0; y < pxH; y++) {
            let db: number;
            if (rowMap.frac[y] < 0) {
              db = -Infinity;
              for (let b = rowMap.lo[y]; b <= rowMap.hi[y]; b++) if (p.col[b] > db) db = p.col[b];
            } else {
              const a = Math.max(S.floorDb, p.col[rowMap.lo[y]]);
              const b = Math.max(S.floorDb, p.col[rowMap.hi[y]]);
              db = a + (b - a) * rowMap.frac[y];
            }
            const v = Number.isFinite(db) ? Math.max(0, Math.min(255, Math.round(((db - S.floorDb) / span) * 255))) : 0;
            d[y * 4] = lut[v * 3];
            d[y * 4 + 1] = lut[v * 3 + 1];
            d[y * 4 + 2] = lut[v * 3 + 2];
            d[y * 4 + 3] = 255;
          }
          octx.putImageData(column, pxW - n + i, 0);
        }
        pending = [];
      }
      const ctx = s.ctx;
      ctx.clearRect(0, 0, s.width, s.height);
      ctx.drawImage(off, AXIS_W, 0, plotW, plotH);
      // Frequency axis
      const c = themeColors();
      ctx.fillStyle = c.elevated;
      ctx.fillRect(0, 0, AXIS_W, s.height);
      ctx.font = '11.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const nyq = sr / 2;
      for (const f of FREQ_TICKS) {
        if (f > nyq) break;
        const y = plotH * (1 - Math.log(f / S.minHz) / Math.log(nyq / S.minHz));
        ctx.fillStyle = c.muted;
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, AXIS_W - 6, Math.min(plotH - 6, Math.max(6, y)));
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        ctx.fillRect(AXIS_W, y, plotW, 1);
      }
    });
    return () => {
      offSpec();
      offFrame();
    };
  }, [surface]);

  return <canvas ref={canvasRef} className={`viz-canvas${height ? '' : ' viz-canvas--fill'}`} style={height ? { height } : undefined} role="img" aria-label="Logarithmic spectrogram of the output signal" />;
}


/** Paint the color key from the exact same palette as the spectrogram. */
export function SpectrogramLegend() {
  const { canvasRef, surface } = useCanvasSurface();
  const unit = useEngineStore((s) => s.signalPath?.spectrumSource === 'analyser-node' ? 'dB' : 'dBFS');
  useEffect(() => {
    let previous = '';
    return telemetryHub.onFrame(() => {
      const s = surface.current;
      if (!s) return;
      const colors = themeColors();
      const key = `${s.width}:${s.height}:${s.dpr}:${colors.base}:${colors.primary}:${colors.secondary}:${colors.muted}`;
      if (previous === key) return;
      previous = key;
      const lut = buildLut();
      const { ctx, width, height } = s;
      const left = 14;
      const right = width - 14;
      const gradient = ctx.createLinearGradient(left, 0, right, 0);
      for (let i = 0; i <= 16; i++) {
        const offset = Math.round(i * 255 / 16) * 3;
        gradient.addColorStop(i / 16, `rgb(${lut[offset]}, ${lut[offset + 1]}, ${lut[offset + 2]})`);
      }
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = gradient;
      ctx.fillRect(left, 3, right - left, 7);
      ctx.fillStyle = colors.muted;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '11.5px ui-monospace, monospace';
      for (let i = 0; i <= 4; i++) {
        const x = left + i * (right - left) / 4;
        ctx.fillRect(x, 10, 1, 3);
        ctx.fillText(String(S.floorDb + i * (S.ceilDb - S.floorDb) / 4), x, height - 6);
      }
    });
  }, [surface]);
  return (
    <div className="spectro-legend small muted">
      <span>Frequency (Hz) · Level ({unit})</span>
      <canvas ref={canvasRef} role="img" aria-label={`Spectrogram color scale from minus 120 to 0 ${unit}`} />
    </div>
  );
}
