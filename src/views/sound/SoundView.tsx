import { LOCKED_HINT, useBitPerfectLocked } from '../../state/bitPerfect';
import { BASS_HZ, TREBLE_HZ, shelfMidpoint } from '../../audio/dsp/toneControl';
import { ParametricEqPanel } from '../../components/sound/ParametricEqPanel';
import { ListeningPanel } from '../../components/sound/ListeningPanel';
import { useUiStore } from '../../state/ui.store';
import { HardwareKnob } from '../../components/hardware/HardwareKnob';
import { HardwareMeter } from '../../components/hardware/HardwareMeter';
import { PresetSelector } from '../../components/hardware/PresetSelector';
import { CEILING_PRESETS, MODE_PRESETS, TARGET_PRESETS } from '../../components/hardware/presets';
import { qualityText } from '../../components/transport/PlaybackControls';
import { ClipChip, GainStagingStrip } from '../../components/sound/GainStagingStrip';
import { useVuReference } from '../../state/useVuReference';
import { OnOff } from '../../components/controls/OnOff';
import { useEngineStore, type EngineState } from '../../state/engine.store';

const signed = (v: number, d = 1) => `${v > 0 ? '+' : ''}${v.toFixed(d)}`;

/**
 * Listening controls. Everything here runs in the real-time engine on the
 * Processed path (A/B still compares against the untouched original).
 */
export function SoundView() {
  const sub = useUiStore((st) => st.subTab.sound);
  if (sub === 'listening') {
    return (
      <div className="sound sound--eq">
        <ListeningPanel />
      </div>
    );
  }
  if (sub === 'eq') {
    return (
      <div className="sound sound--eq">
        <ParametricEqPanel />
      </div>
    );
  }
  return <SoundLevelsView />;
}

function SoundLevelsView() {
  const locked = useBitPerfectLocked();
  const track = useEngineStore((s) => s.track);
  const analysis = useEngineStore((s) => s.analysis);
  const tone = useEngineStore((s) => s.tone);
  const toneRate = useEngineStore((s) => s.native?.engineRate || s.signalPath?.contextRate);
  const trebleHz = toneRate ? shelfMidpoint(TREBLE_HZ, toneRate) : TREBLE_HZ;
  const setTone = useEngineStore((s) => s.setTone);
  const normalize = useEngineStore((s) => s.normalize);
  const setNormalize = useEngineStore((s) => s.setNormalize);
  const limiterEnabled = useEngineStore((s) => s.limiterEnabled);
  const ab = useEngineStore((s) => s.ab);
  const setLimiterEnabled = useEngineStore((s) => s.setLimiterEnabled);
  const ceiling = useEngineStore((s) => s.ceilingDbtp);
  const setCeiling = useEngineStore((s) => s.setCeilingDbtp);
  const staging = useEngineStore((s) => s.staging);
  const vu = useVuReference();
  const m = track?.metadata;
  const lufs = analysis?.loudness;

  return (
    <div className="sound">
      <section className="card levels">
        <header className="card__head">
          <span className="eyebrow">Levels</span>
          <span className="chip mono">
            0 VU = {vu.dbfs} dBFS{vu.auto ? ' · auto' : ''}
          </span>
          {/* What is playing is shown in the player bar; its quality and loudness stay visible here. */}
          {m && (
            <>
              <span className={`chip chip--${m.lossless ? 'lossless' : 'lossy'}`}>{m.lossless ? 'Lossless' : 'Lossy'}</span>
              <span className="chip mono">{qualityText(m)}</span>
              {lufs && <span className="chip mono">{`${lufs.integratedLufs.toFixed(1)} LUFS · LRA ${lufs.loudnessRangeLu.toFixed(1)}`}</span>}
              <ClipChip />
            </>
          )}
          <span className="spacer" />
          <GainStagingStrip />
        </header>
        <div className="levels__body">
          <div className="levels__main">
            <HardwareMeter variant="master" label="Analog VU · 300 ms" mode="vu" fill />
          </div>
          <div className="levels__side">
            <HardwareMeter variant="master" label="Peak / RMS" mode="bar" width={96} fill />
            {ab === 'processed' && limiterEnabled && <HardwareMeter variant="gr" label="Live limiter GR" grRangeDb={12} width={68} fill />}
          </div>
        </div>
      </section>

      <div className="sound__row">
        <section className="card">
          <header className="card__head">
            <span className="eyebrow">Tone & balance</span>
            <span className="spacer" />
            {locked && <span className="muted small">Locked: Bit-perfect mode</span>}
            <button type="button" className="btn btn--small" onClick={() => setTone({ bassDb: 0, trebleDb: 0, balance: 0 })} disabled={tone.bassDb === 0 && tone.trebleDb === 0 && tone.balance === 0}>
              Flat
            </button>
          </header>
          <div className="knob-row">
            <HardwareKnob label="Bass" value={tone.bassDb} min={-12} max={12} defaultValue={0} step={0.5} size={100} disabled={locked} onChange={(v) => setTone({ bassDb: v })} format={(v) => `${signed(v)} dB`} description={`Low-shelf midpoint at ${BASS_HZ} Hz.`} />
            <HardwareKnob label="Treble" value={tone.trebleDb} min={-12} max={12} defaultValue={0} step={0.5} size={100} disabled={locked} onChange={(v) => setTone({ trebleDb: v })} format={(v) => `${signed(v)} dB`} description={`High-shelf midpoint at ${trebleHz / 1000} kHz.`} />
            <HardwareKnob
              label="Balance"
              value={tone.balance}
              min={-1}
              max={1}
              defaultValue={0}
              step={0.02}
              size={100}
              accent="secondary"
              disabled={locked}
              onChange={(v) => setTone({ balance: v })}
              format={(v) => (Math.abs(v) < 0.005 ? 'C' : `${v < 0 ? 'L' : 'R'} ${Math.round(Math.abs(v) * 100)}`)}
              description="Left/right balance; centre leaves both channels at full level."
            />
          </div>
          <p className="muted small">{ab === 'raw' ? 'Original bypasses tone. Select Processed to hear these controls.' : `Bass ${BASS_HZ} Hz and treble ${trebleHz / 1000} kHz shelf midpoints. At 0 dB, each shelf is neutral.`}</p>
        </section>

        <section className="card">
          <header className="card__head">
            <span className="eyebrow">Loudness & protection</span>
          </header>
          <div className="setting-rows">
            <div className="setting-row">
              <div>
                <div className="setting-row__label">Normalize</div>
                <div className="muted small">{normalizeSummary(normalize, staging)}</div>
              </div>
              <span title={locked ? LOCKED_HINT : undefined}>
                <OnOff label="Normalize" value={normalize.enabled} onChange={(v) => setNormalize({ enabled: v })} disabled={locked} />
              </span>
              <div className="setting-row__presets">
                <span className="muted small">Mode</span>
                <PresetSelector label="Normalize mode" value={normalize.mode} options={MODE_PRESETS} onChange={(v) => setNormalize({ mode: v })} disabled={!normalize.enabled} />
                {normalize.mode === 'target' && (
                  <label className="target-pick">
                    <span className="muted small">Target</span>
                    <select className="select select--compact mono" aria-label="Normalize target (LUFS)" value={normalize.targetLufs} onChange={(e) => setNormalize({ targetLufs: Number(e.target.value) })} disabled={!normalize.enabled}>
                      {TARGET_PRESETS.map((o) => (
                        <option key={o.value} value={o.value}>{`${o.label} LUFS · ${o.hint ?? ''}`}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            </div>
            <div className="setting-row">
              <div>
                <div className="setting-row__label">True-peak limiter</div>
                <div className="muted small">4× oversampled look-ahead protection on the Processed path. Original bypasses peak protection.</div>
              </div>
              <OnOff label="Limiter" value={limiterEnabled} onChange={setLimiterEnabled} />
              <div className="setting-row__presets">
                <span className="muted small">Ceiling</span>
                <PresetSelector label="Limiter ceiling" value={ceiling} options={CEILING_PRESETS} onChange={setCeiling} disabled={!limiterEnabled} />
              </div>

            </div>
          </div>
          <p className="muted small">Target brings every song to the chosen loudness; the limiter holds any peaks that would pass the ceiling. Max clean never limits: each song as loud as its own peaks allow.</p>
        </section>
      </div>
    </div>
  );
}


function normalizeSummary(n: EngineState['normalize'], st: EngineState['staging']): string {
  if (!n.enabled) return 'Plays every track at its mastered level.';
  const g = `${n.gainDb >= 0 ? '+' : ''}${n.gainDb.toFixed(1)} dB`;
  if (n.mode === 'maxClean') {
    if (st.expectedPeakDbtp === null) return 'Waiting for this track’s peak measurement…';
    return `${g} · estimated peak ${st.expectedPeakDbtp.toFixed(1)} dBTP`;
  }
  if (st.sourceLufs === null) return 'Waiting for this track’s loudness measurement…';
  let target = '';
  if (st.headroomLimited) {
    const peaks = st.truePeakDbtp !== null ? ` (peaks already at ${st.truePeakDbtp > 0 ? '+' : ''}${st.truePeakDbtp.toFixed(1)} dBTP)` : '';
    target = n.gainDb >= 17.95
      ? ` · short of ${n.targetLufs} LUFS: +18 dB is the most VELIQ adds`
      : ` · short of ${n.targetLufs} LUFS: the limiter is off, so gain stops at the clean headroom${peaks}`;
  }
  const limiting = st.limitingDb > 0.05 ? ` · limiter holds ${st.limitingDb.toFixed(1)} dB of overs` : '';
  return `${st.sourceLufs.toFixed(1)} → ${(st.expectedLufs ?? st.sourceLufs).toFixed(1)} LUFS (${g})${target}${limiting}`;
}
