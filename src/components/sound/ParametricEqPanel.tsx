import { LOCKED_HINT, useBitPerfectLocked } from '../../state/bitPerfect';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';
import { bandIsEffective, bandResponseDb, eqResponseDb, logFreqs, EQ_FREQ_MAX, EQ_FREQ_MIN, EQ_GAIN_RANGE, EQ_MAX_BANDS, type EqBandKind } from '../../audio/dsp/parametricEq';
import { EQ_PRESETS } from '../../audio/dsp/eqPresets';
import { effectivePreamp, useEngineStore, type UiEqBand } from '../../state/engine.store';
import { OnOff } from '../controls/OnOff';
import { CapabilityBadge } from '../shell/CapabilityBadge';

const KINDS: { value: EqBandKind; label: string }[] = [
  { value: 'bell', label: 'Bell' },
  { value: 'lowShelf', label: 'Low shelf' },
  { value: 'highShelf', label: 'High shelf' },
  { value: 'lowCut', label: 'Low cut' },
  { value: 'highCut', label: 'High cut' },
];
const isCut = (k: EqBandKind) => k === 'lowCut' || k === 'highCut';
const RANGE = 15; // dB shown above and below 0 (handles move within ±12)
const PAD = { l: 34, r: 12, t: 10, b: 20 };
const FREQ_TICKS = [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
const DB_TICKS = [12, 6, 0, -6, -12];
const GRID = logFreqs(360);
const fmtHz = (f: number) => (f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 1 : 2)}k` : `${Math.round(f)}`);

export function ParametricEqPanel() {
  const locked = useBitPerfectLocked();
  const eq = useEngineStore((s) => s.eq);
  const native = useEngineStore((s) => s.native);
  const userPresets = useEngineStore((s) => s.userPresets);
  const perDevice = useEngineStore((s) => s.perDevice);
  const deviceKey = useEngineStore((s) => s.deviceKey);
  const loudness = useEngineStore((s) => s.loudness);
  const { setEqEnabled, addEqBand, updateEqBand, removeEqBand, selectEqBand, setEqPreamp, setEqAutoPreamp, loadEqPreset, saveUserPreset, deleteUserPreset, loadUserPreset } = useEngineStore.getState();
  const [naming, setNaming] = useState<string | null>(null);
  const pre = effectivePreamp(eq);
  const active = eq.bands.filter(bandIsEffective).length;
  const selectedBand = eq.bands.find((band) => band.id === eq.selected) ?? eq.bands[0];
  const selectedIndex = selectedBand ? eq.bands.findIndex((band) => band.id === selectedBand.id) : -1;

  return (
    <section className="card peq">
      <header className="card__head">
        <span className="eyebrow">Parametric EQ</span>
        <span className="chip mono peq__count">{eq.enabled ? `${active} active` : 'off'}</span>
        <CapabilityBadge status={native ? 'REALTIME_NATIVE' : 'REALTIME_JS'} />
        {eq.presetName && eq.preset?.startsWith('autoeq:') && <span className="chip peq__corr">Correction · {eq.presetName}</span>}
        {perDevice && deviceKey && (
          <span className="chip mono small" title="EQ and crossfeed are remembered for each output device (Sound → Listening)">
            profile · {deviceKey}
          </span>
        )}
        {loudness.enabled && (loudness.bassDb > 0 || loudness.trebleDb > 0) && (
          <span className="chip mono small" title="Loudness compensation adds these shelves on top of your bands (Sound → Listening)">
            loudness +{loudness.bassDb.toFixed(1)} / +{loudness.trebleDb.toFixed(1)} dB
          </span>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="btn btn--small"
          onClick={() => setNaming(eq.preset?.startsWith('user:') ? (eq.presetName ?? '') : '')}
          disabled={eq.bands.length === 0}
          title={eq.bands.length === 0 ? 'Add a band or pick a preset first' : 'Save the current bands, pre-amp and auto pre-amp as your own preset'}
        >
          Save preset
        </button>
        <button type="button" className="btn btn--small" onClick={() => addEqBand()} disabled={eq.bands.length >= EQ_MAX_BANDS}>
          + Band
        </button>
        <span title={locked ? LOCKED_HINT : undefined}>
          <OnOff label="EQ" value={eq.enabled} onChange={setEqEnabled} disabled={locked} />
        </span>
      </header>

      <div className="peq__presets">
        <label className="eyebrow" htmlFor="peq-preset">Preset</label>
        <select id="peq-preset" className="peq__preset-select" value={eq.preset ?? ''} onChange={(e) => {
          const id = e.target.value;
          if (EQ_PRESETS.some((p) => p.id === id)) loadEqPreset(id);
          else if (userPresets.some((p) => p.id === id)) loadUserPreset(id);
        }}>
          <option value="" disabled>Custom settings</option>
          {eq.preset && !EQ_PRESETS.some((p) => p.id === eq.preset) && !userPresets.some((p) => p.id === eq.preset) && <option value={eq.preset}>{eq.presetName ?? 'Imported correction'}</option>}
          <optgroup label="Built in">{EQ_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</optgroup>
          {userPresets.length > 0 && <optgroup label="Your presets">{userPresets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>}
        </select>
        {eq.preset?.startsWith('user:') && <button type="button" className="btn btn--small btn--ghost" onClick={() => deleteUserPreset(eq.preset!)} aria-label="Delete selected EQ preset" title="Delete selected preset">×</button>}
        {naming === null ? (
          <button type="button" className="peq__chip peq__chip--save" onClick={() => setNaming('')} disabled={eq.bands.length === 0} title="Save the current bands as your own preset">
            + Save preset
          </button>
        ) : (
          <form
            className="peq__save"
            onSubmit={(e) => {
              e.preventDefault();
              saveUserPreset(naming);
              setNaming(null);
            }}
          >
            <input autoFocus value={naming} placeholder="Preset name" maxLength={40} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setNaming(null)} aria-label="Preset name" />
            <button type="submit" className="btn btn--small">
              {userPresets.some((p) => p.name.toLowerCase() === (naming.trim() || 'My preset').toLowerCase()) ? 'Update' : 'Save'}
            </button>
            <button type="button" className="btn btn--small btn--ghost" onClick={() => setNaming(null)}>
              Cancel
            </button>
          </form>
        )}
      </div>

      <EqGraph bands={eq.bands} preampDb={pre} enabled={eq.enabled} selected={eq.selected} onSelect={selectEqBand} onChange={updateEqBand} onAdd={addEqBand} />

      <div className="peq__bandbar" aria-label="EQ bands">
        <span className="eyebrow">Bands</span>
        {eq.bands.map((band, i) => <button key={band.id} type="button" className={`peq__band-tab peq__dot--${i % 10}${selectedBand?.id === band.id ? ' is-selected' : ''}${band.enabled ? '' : ' is-disabled'}`} onClick={() => selectEqBand(band.id)} aria-pressed={selectedBand?.id === band.id} aria-label={`Select band ${i + 1}`} title={`Band ${i + 1} · ${fmtHz(band.freq)} Hz`}><span className="led" />{i + 1}</button>)}
        {eq.bands.length === 0 && <span className="muted small">Add a band or choose a preset to begin.</span>}
      </div>

      {selectedBand && <div className="peq__selected">
        <label className="toggle"><input type="checkbox" checked={selectedBand.enabled} onChange={(e) => updateEqBand(selectedBand.id, { enabled: e.target.checked })} /><span>Band {selectedIndex + 1}</span></label>
        <label className="peq__field"><span>Filter</span><select value={selectedBand.kind} onChange={(e) => updateEqBand(selectedBand.id, { kind: e.target.value as EqBandKind, q: isCut(e.target.value as EqBandKind) ? 0.71 : selectedBand.q })}>{KINDS.map((kind) => <option key={kind.value} value={kind.value}>{kind.label}</option>)}</select></label>
        <label className="peq__field"><span>Frequency</span><NumberField value={selectedBand.freq} step={1} min={EQ_FREQ_MIN} max={EQ_FREQ_MAX} digits={0} onCommit={(v) => updateEqBand(selectedBand.id, { freq: v })} label={`Band ${selectedIndex + 1} frequency`} /></label>
        <label className="peq__field"><span>Gain</span><NumberField value={selectedBand.gainDb} step={0.1} min={-EQ_GAIN_RANGE} max={EQ_GAIN_RANGE} digits={1} disabled={isCut(selectedBand.kind)} onCommit={(v) => updateEqBand(selectedBand.id, { gainDb: v })} label={`Band ${selectedIndex + 1} gain`} /></label>
        <label className="peq__field"><span>Q</span><NumberField value={selectedBand.q} step={0.05} min={0.1} max={24} digits={2} onCommit={(v) => updateEqBand(selectedBand.id, { q: v })} label={`Band ${selectedIndex + 1} Q`} /></label>
        <button type="button" className="btn btn--small btn--ghost peq__del" onClick={() => removeEqBand(selectedBand.id)} aria-label={`Remove band ${selectedIndex + 1}`} title="Remove selected band">Remove</button>
      </div>}

      <div className="peq__bottom">
        <div className="peq__bands">
          {eq.bands.length === 0 ? (
            <p className="muted small">No bands: the EQ passes every sample untouched. Pick a preset, press “+ Band”, or double-click the graph.</p>
          ) : (
            <table className="table table--compact peq__table">
              <thead>
                <tr>
                  <th />
                  <th>On</th>
                  <th>Type</th>
                  <th>Freq (Hz)</th>
                  <th>Gain (dB)</th>
                  <th>Q</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {eq.bands.map((b, i) => (
                  <tr key={b.id} className={eq.selected === b.id ? 'is-selected' : undefined} onClick={() => selectEqBand(b.id)}>
                    <td>
                      <span className={`peq__dot peq__dot--${i % 10}`}>{i + 1}</span>
                    </td>
                    <td>
                      <input type="checkbox" checked={b.enabled} onChange={(e) => updateEqBand(b.id, { enabled: e.target.checked })} aria-label={`Band ${i + 1} on`} />
                    </td>
                    <td>
                      <select value={b.kind} onChange={(e) => updateEqBand(b.id, { kind: e.target.value as EqBandKind, q: isCut(e.target.value as EqBandKind) ? 0.71 : b.q })} aria-label={`Band ${i + 1} type`}>
                        {KINDS.map((k) => (
                          <option key={k.value} value={k.value}>
                            {k.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <NumberField value={b.freq} step={1} min={EQ_FREQ_MIN} max={EQ_FREQ_MAX} digits={0} onCommit={(v) => updateEqBand(b.id, { freq: v })} label={`Band ${i + 1} frequency`} />
                    </td>
                    <td>
                      <NumberField value={b.gainDb} step={0.1} min={-EQ_GAIN_RANGE} max={EQ_GAIN_RANGE} digits={1} disabled={isCut(b.kind)} onCommit={(v) => updateEqBand(b.id, { gainDb: v })} label={`Band ${i + 1} gain`} />
                    </td>
                    <td>
                      <NumberField value={b.q} step={0.05} min={0.1} max={24} digits={2} onCommit={(v) => updateEqBand(b.id, { q: v })} label={`Band ${i + 1} Q`} />
                    </td>
                    <td>
                      <button type="button" className="btn btn--small peq__del" onClick={(e) => (e.stopPropagation(), removeEqBand(b.id))} aria-label={`Remove band ${i + 1}`} title="Remove band">
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="peq__preamp">
          <label className="toggle">
            <input type="checkbox" checked={eq.autoPreamp} onChange={(e) => setEqAutoPreamp(e.target.checked)} />
            <span>Auto pre-amp</span>
          </label>
          <div className="peq__preamp-row">
            <span className="muted small">Pre-amp</span>
            <span className="mono">{`${pre > 0 ? '+' : ''}${pre.toFixed(1)} dB`}</span>
          </div>
          <input
            type="range"
            min={-24}
            max={6}
            step={0.1}
            value={pre}
            disabled={eq.autoPreamp}
            onChange={(e) => setEqPreamp(Number(e.target.value))}
            aria-label="EQ pre-amp"
          />
          <p className="muted small">
            {eq.autoPreamp
              ? 'Cuts just enough that the EQ’s biggest boost adds no level: nothing clips and the limiter has nothing extra to do, at the cost of overall loudness.'
              : 'Boosts are kept at full loudness; the true-peak limiter catches any peaks they push over the ceiling.'}
          </p>
        </div>
      </div>
    </section>
  );
}

/** Text input that commits on Enter/blur and steps with the arrow keys. */
function NumberField({ value, step, min, max, digits, onCommit, disabled, label }: { value: number; step: number; min: number; max: number; digits: number; onCommit(v: number): void; disabled?: boolean; label: string }) {
  const [text, setText] = useState(value.toFixed(digits));
  useEffect(() => setText(value.toFixed(digits)), [value, digits]);
  const commit = (v: number) => {
    if (!Number.isFinite(v)) return setText(value.toFixed(digits));
    onCommit(Math.min(max, Math.max(min, v)));
  };
  return (
    <input
      className="peq__num mono"
      value={text}
      disabled={disabled}
      aria-label={label}
      inputMode="decimal"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => commit(Number(text))}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit(Number(text));
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          commit(value + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1));
        }
      }}
    />
  );
}

function EqGraph({
  bands,
  preampDb,
  enabled,
  selected,
  onSelect,
  onChange,
  onAdd,
}: {
  bands: UiEqBand[];
  preampDb: number;
  enabled: boolean;
  selected: number | null;
  onSelect(id: number | null): void;
  onChange(id: number, b: Partial<UiEqBand>): void;
  onAdd(b: Partial<UiEqBand>): void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 800, h: 260 });
  const drag = useRef<{ id: number; cut: boolean } | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: Math.max(200, el.clientWidth), h: Math.max(140, el.clientHeight) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plotW = size.w - PAD.l - PAD.r;
  const plotH = size.h - PAD.t - PAD.b;
  const fx = (f: number) => PAD.l + (Math.log(f / EQ_FREQ_MIN) / Math.log(EQ_FREQ_MAX / EQ_FREQ_MIN)) * plotW;
  const xf = (x: number) => EQ_FREQ_MIN * Math.pow(EQ_FREQ_MAX / EQ_FREQ_MIN, Math.min(1, Math.max(0, (x - PAD.l) / plotW)));
  const gy = (db: number) => PAD.t + ((RANGE - Math.max(-RANGE, Math.min(RANGE, db))) / (2 * RANGE)) * plotH;
  const yg = (y: number) => RANGE - ((y - PAD.t) / plotH) * 2 * RANGE;

  const total = useMemo(() => eqResponseDb(bands, preampDb, GRID), [bands, preampDb]);
  const path = useMemo(() => GRID.map((f, i) => `${i ? 'L' : 'M'}${fx(f).toFixed(1)},${gy(total[i]).toFixed(1)}`).join(''), [total, size]); // eslint-disable-line react-hooks/exhaustive-deps
  const selBand = bands.find((b) => b.id === selected);
  const selPath = useMemo(() => {
    if (!selBand || !bandIsEffective(selBand)) return '';
    const r = bandResponseDb(selBand, GRID);
    return `M${fx(GRID[0])},${gy(0)}` + GRID.map((f, i) => `L${fx(f).toFixed(1)},${gy(r[i]).toFixed(1)}`).join('') + `L${fx(GRID[GRID.length - 1])},${gy(0)}Z`;
  }, [selBand, size]); // eslint-disable-line react-hooks/exhaustive-deps
  const bandPaths = useMemo(() => bands.map((band, i) => {
    if (!bandIsEffective(band) || band.id === selected) return null;
    const response = bandResponseDb(band, GRID);
    const d = GRID.map((f, j) => `${j ? 'L' : 'M'}${fx(f).toFixed(1)},${gy(response[j]).toFixed(1)}`).join('');
    return <path key={band.id} d={d} className={`peq__band-curve peq__dot--${i % 10}`} />;
  }), [bands, selected, size]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live spectrum underlay (smoothed), drawn on a canvas behind the curve.
  useEffect(() => {
    const cv = canvas.current;
    const ctx = cv?.getContext('2d');
    if (!cv || !ctx) return;
    let smooth: Float32Array | null = null;
    let latest: { col: Float32Array; bins: number; sr: number } | null = null;
    const offSpec = telemetryHub.onSpectrum((col, bins, sr) => {
      latest = { col: col.slice(0, bins), bins, sr };
    });
    const offFrame = telemetryHub.onFrame(() => {
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(size.w * dpr);
      const H = Math.round(size.h * dpr);
      if (cv.width !== W || cv.height !== H) {
        cv.width = W;
        cv.height = H;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size.w, size.h);
      if (!latest) return;
      const { col, bins, sr } = latest;
      const binHz = bins % 2 === 1 ? sr / ((bins - 1) * 2) : sr / (bins * 2);
      const n = Math.max(2, Math.round(plotW / 3));
      if (!smooth || smooth.length !== n) smooth = new Float32Array(n).fill(-120);
      for (let i = 0; i < n; i++) {
        const f0 = xf(PAD.l + (i / n) * plotW);
        const f1 = xf(PAD.l + ((i + 1) / n) * plotW);
        const b0 = Math.max(1, Math.floor(f0 / binHz));
        const b1 = Math.min(bins - 1, Math.max(b0, Math.ceil(f1 / binHz)));
        let m = -120;
        for (let b = b0; b <= b1; b++) m = Math.max(m, col[b]);
        smooth[i] = m > smooth[i] ? m : smooth[i] * 0.85 + m * 0.15;
      }
      // −84 … 0 dBFS mapped onto the plot height
      ctx.beginPath();
      ctx.moveTo(PAD.l, PAD.t + plotH);
      for (let i = 0; i < n; i++) {
        const v = Math.max(0, Math.min(1, (smooth[i] + 84) / 84));
        ctx.lineTo(PAD.l + ((i + 0.5) / n) * plotW, PAD.t + plotH - v * plotH);
      }
      ctx.lineTo(PAD.l + plotW, PAD.t + plotH);
      ctx.closePath();
      ctx.fillStyle = 'rgba(140, 160, 190, 0.14)';
      ctx.fill();
    });
    return () => {
      offSpec();
      offFrame();
    };
  }, [size]); // eslint-disable-line react-hooks/exhaustive-deps

  const pointFor = (b: UiEqBand, i: number) => {
    const x = fx(b.freq);
    const y = isCut(b.kind) ? gy(total[Math.min(GRID.length - 1, Math.max(0, Math.round((Math.log(b.freq / EQ_FREQ_MIN) / Math.log(EQ_FREQ_MAX / EQ_FREQ_MIN)) * (GRID.length - 1))))]) : gy(b.gainDb);
    return { x, y, i };
  };

  const local = (e: { clientX: number; clientY: number }) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = local(e);
    const freq = Math.round(xf(p.x));
    if (d.cut) onChange(d.id, { freq });
    else onChange(d.id, { freq, gainDb: Math.round(Math.max(-EQ_GAIN_RANGE, Math.min(EQ_GAIN_RANGE, yg(p.y))) * 10) / 10 });
  };

  const onWheel = (e: ReactWheelEvent, b: UiEqBand) => {
    e.stopPropagation();
    const q = Math.max(0.1, Math.min(24, b.q * Math.pow(1.1, e.deltaY < 0 ? 1 : -1)));
    onChange(b.id, { q: Math.round(q * 100) / 100 });
  };

  return (
    <div
      ref={wrap}
      className={`peq__graph${enabled ? '' : ' is-off'}`}
      onDoubleClick={(e) => {
        if ((e.target as Element).closest('.peq__handle')) return;
        const p = local(e);
        onAdd({ freq: Math.round(xf(p.x)), gainDb: Math.round(Math.max(-EQ_GAIN_RANGE, Math.min(EQ_GAIN_RANGE, yg(p.y))) * 10) / 10 });
      }}
      onPointerMove={onMove}
      onPointerUp={() => (drag.current = null)}
      onPointerLeave={() => (drag.current = null)}
      onClick={(e) => {
        if (!(e.target as Element).closest('.peq__handle')) onSelect(null);
      }}
    >
      <canvas ref={canvas} className="peq__spectrum" style={{ width: size.w, height: size.h }} />
      <svg width={size.w} height={size.h} className="peq__svg">
        {DB_TICKS.map((d) => (
          <g key={d}>
            <line x1={PAD.l} x2={PAD.l + plotW} y1={gy(d)} y2={gy(d)} className={d === 0 ? 'peq__zero' : 'peq__grid'} />
            <text x={PAD.l - 6} y={gy(d) + 3} className="peq__axis" textAnchor="end">
              {d > 0 ? `+${d}` : d}
            </text>
          </g>
        ))}
        {FREQ_TICKS.map((f) => (
          <g key={f}>
            <line x1={fx(f)} x2={fx(f)} y1={PAD.t} y2={PAD.t + plotH} className="peq__grid" />
            <text x={fx(f)} y={size.h - 6} className="peq__axis" textAnchor="middle">
              {fmtHz(f)}
            </text>
          </g>
        ))}
        {selPath && <path d={selPath} className="peq__band-fill" />}
        {bandPaths}
        <path d={path} className="peq__curve" />
        {bands.map((b, i) => {
          const p = pointFor(b, i);
          return (
            <g
              key={b.id}
              className={`peq__handle peq__dot--${i % 10}${selected === b.id ? ' is-selected' : ''}${b.enabled ? '' : ' is-disabled'}`}
              transform={`translate(${p.x},${p.y})`}
              onPointerDown={(e) => {
                e.stopPropagation();
                (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
                drag.current = { id: b.id, cut: isCut(b.kind) };
                onSelect(b.id);
              }}
              onWheel={(e) => onWheel(e, b)}
            >
              <circle r={selected === b.id ? 11 : 9} />
              <text y={3.5} textAnchor="middle">
                {i + 1}
              </text>
              <title>{`${KINDS.find((k) => k.value === b.kind)?.label} · ${fmtHz(b.freq)} Hz${isCut(b.kind) ? '' : ` · ${b.gainDb > 0 ? '+' : ''}${b.gainDb.toFixed(1)} dB`} · Q ${b.q.toFixed(2)} (drag to move, scroll to change Q)`}</title>
            </g>
          );
        })}
        <text x={PAD.l + 8} y={PAD.t + 14} className="peq__readout">
          {`${bands.length}/${EQ_MAX_BANDS} bands · pre-amp ${preampDb > 0 ? '+' : ''}${preampDb.toFixed(1)} dB · double-click to add a band · scroll a handle to change Q`}
        </text>
      </svg>
    </div>
  );
}
