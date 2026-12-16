import { useEffect } from 'react';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { useEngineStore } from '../../state/engine.store';
import { themeColors, useCanvasSurface } from './useCanvas';

const frequencies = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 40000];
const levelMarks = [0, -15, -30, -45, -60, -75, -90];

const bandCenters = [31.25, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const binWidth = (count: number, sampleRate: number) => sampleRate / (2 * (count % 2 ? count - 1 : count));
const formatHz = (hz: number) => hz >= 1000 ? `${hz / 1000}k` : String(Math.round(hz));

const useSpectrumUnit = () => useEngineStore((s) => s.signalPath?.spectrumSource === 'analyser-node' ? 'dB' : 'dBFS');

export function SpectrumCanvas({ hold, reset }: { hold: boolean; reset: number }) {
  const { canvasRef, surface } = useCanvasSurface();
  const unit = useSpectrumUnit();
  useEffect(() => {
    let current = new Float32Array(0);
    let peak = new Float32Array(0);
    let bins = 0;
    let rate = 0;
    let colors = themeColors();
    let frame = 0;
    const offSpec = telemetryHub.onSpectrum((data, n, sr) => {
      if (bins !== n || rate !== sr) {
        bins = n;
        rate = sr;
        current = new Float32Array(n);
        peak = new Float32Array(n).fill(-Infinity);
      }
      current.set(data.subarray(0, n));
      if (hold) for (let i = 0; i < n; i++) peak[i] = Math.max(peak[i], current[i]);
    });

    const offFrame = telemetryHub.onFrame(() => {
      const s = surface.current;
      if (!s || s.width < 80 || s.height < 50) return;
      if (++frame % 30 === 0) colors = themeColors();
      const { ctx, width, height } = s;
      const left = 42;
      const right = width - 13;
      const bottom = height - 30;
      const top = 13;
      const maxHz = rate ? rate / 2 : 24_000;
      const minHz = 20;
      const ratio = Math.log(maxHz / minHz);
      const y = (db: number) => top + ((3 - Math.max(-90, Math.min(3, db))) / 93) * (bottom - top);
      const x = (hz: number) => left + Math.log(hz / minHz) / ratio * (right - left);
      ctx.fillStyle = colors.base;
      ctx.fillRect(0, 0, width, height);
      ctx.font = '11.5px ui-monospace, monospace';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      for (const level of levelMarks) {
        const at = y(level);
        ctx.fillStyle = colors.muted;
        ctx.fillText(String(level), left - 7, at);
        ctx.globalAlpha = 0.17;
        ctx.fillRect(left, at, right - left, 1);
        ctx.globalAlpha = 1;
      }
      ctx.textAlign = 'center';
      let lastLabel = -Infinity;
      for (const hz of frequencies) {
        if (hz > maxHz) break;
        const at = x(hz);
        ctx.fillStyle = colors.muted;
        if (at - lastLabel >= 33) {
          ctx.fillText(formatHz(hz), at, bottom + 12);
          lastLabel = at;
        }
        ctx.globalAlpha = 0.17;
        ctx.fillRect(at, top, 1, bottom - top);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = colors.muted;
      ctx.textAlign = 'left';
      ctx.fillText(unit, 6, height - 8);
      ctx.textAlign = 'center';
      ctx.fillText('Frequency (Hz)', (left + right) / 2, height - 8);
      if (bins < 2) {
        ctx.fillStyle = colors.muted;
        ctx.fillText('Play a track to see its spectrum', (left + right) / 2, (top + bottom) / 2);
        return;
      }
      const binHz = binWidth(bins, rate);
      const trace = (values: Float32Array, color: string) => {
        ctx.strokeStyle = color;
        ctx.beginPath();
        for (let px = left; px <= right; px++) {
          const f0 = minHz * Math.exp(ratio * (px - left) / (right - left));
          const f1 = minHz * Math.exp(ratio * (px - left + 1) / (right - left));
          const a = Math.max(1, Math.min(bins - 1, Math.ceil(f0 / binHz)));
          const b = Math.max(a, Math.min(bins - 1, Math.floor(f1 / binHz)));
          let db = -Infinity;
          for (let i = a; i <= b; i++) db = Math.max(db, values[i]);
          if (px === left) ctx.moveTo(px, y(db));
          else ctx.lineTo(px, y(db));
        }
        ctx.stroke();
      };
      if (hold) trace(peak, colors.secondary);
      trace(current, colors.primary);
      let loudest = Math.max(1, Math.ceil(minHz / binHz));
      for (let i = loudest + 1; i < bins; i++) if (current[i] > current[loudest]) loudest = i;
      if (current[loudest] > -90) {
        ctx.textAlign = 'right';
        ctx.fillStyle = colors.text;
        ctx.fillText(`Peak ${Math.round(loudest * binHz)} Hz`, right, height - 8);
      }
    });
    return () => { offSpec(); offFrame(); };
  }, [hold, reset, surface, unit]);

  return <canvas ref={canvasRef} className="analyze-chart" role="img" aria-label={hold ? 'Live FFT spectrum and highest magnitude recorded at each frequency' : 'Live FFT spectrum of the mono fold-down'} />;
}


/** Displays the maximum FFT magnitude within each true octave interval. */
export function SpectrumBandsCanvas() {
  const { canvasRef, surface } = useCanvasSurface();
  const unit = useSpectrumUnit();
  useEffect(() => {
    const peaks = new Float32Array(bandCenters.length).fill(-Infinity);
    let colors = themeColors();
    let frame = 0;
    let received = false;
    const stopData = telemetryHub.onSpectrum((data, bins, rate) => {
      if (bins < 2) return;
      const step = binWidth(bins, rate);
      received = true;
      peaks.fill(-Infinity);
      for (let band = 0; band < bandCenters.length; band++) {
        const center = bandCenters[band];
        const first = Math.ceil(center * Math.SQRT1_2 / step);
        const end = Math.min(bins, Math.ceil(center * Math.SQRT2 / step));
        for (let bin = first; bin < end; bin++) peaks[band] = Math.max(peaks[band], data[bin]);
      }
    });
    const stopDraw = telemetryHub.onFrame(() => {
      const s = surface.current;
      if (!s || s.width < 100 || s.height < 75) return;
      if (++frame % 30 === 0) colors = themeColors();
      const { ctx, width, height } = s;
      const left = 40;
      const right = width - 12;
      const top = 12;
      const bottom = height - 36;
      const step = (right - left) / bandCenters.length;
      const y = (db: number) => top + (3 - Math.max(-90, Math.min(3, db))) / 93 * (bottom - top);
      ctx.fillStyle = colors.base;
      ctx.fillRect(0, 0, width, height);
      ctx.font = '11.5px ui-monospace, monospace';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      for (const db of [0, -30, -60, -90]) {
        ctx.fillStyle = colors.muted;
        ctx.fillText(String(db), left - 6, y(db));
        ctx.globalAlpha = 0.19;
        ctx.fillRect(left, y(db), right - left, 1);
        ctx.globalAlpha = 1;
      }
      ctx.textAlign = 'center';
      bandCenters.forEach((center, index) => {
        const x = left + step * (index + 0.5);
        if (Number.isFinite(peaks[index])) {
          const barW = Math.min(54, step * 0.58);
          const barY = y(peaks[index]);
          ctx.fillStyle = colors.primary;
          ctx.globalAlpha = 0.67;
          ctx.fillRect(x - barW / 2, barY, barW, bottom - barY);
          ctx.globalAlpha = 1;
        }
        ctx.fillStyle = colors.muted;
        ctx.fillText(formatHz(center), x, bottom + 12);
      });
      ctx.fillText('Band center (Hz)', (left + right) / 2, height - 9);
      ctx.textAlign = 'left';
      ctx.fillText(unit, 5, height - 9);
      if (!received) {
        ctx.textAlign = 'center';
        ctx.fillText('Waiting for output audio', (left + right) / 2, (top + bottom) / 2);
      }
    });
    return () => { stopData(); stopDraw(); };
  }, [surface, unit]);
  return <canvas ref={canvasRef} className="analyze-chart" role="img" aria-label={`Live octave-band graph showing the strongest FFT bin in each band in ${unit}`} />;
}
