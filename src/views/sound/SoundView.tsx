import { ParametricEqPanel } from '../../components/sound/ParametricEqPanel';
import { ListeningPanel } from '../../components/sound/ListeningPanel';
import { useUiStore } from '../../state/ui.store';
import { HardwareKnob } from '../../components/hardware/HardwareKnob';
import { STAGING_LIMITS } from '../../audio/engine/gainStaging';
import { HardwareMeter } from '../../components/hardware/HardwareMeter';
import { PresetSelector } from '../../components/hardware/PresetSelector';
import { CEILING_PRESETS, MODE_PRESETS, TARGET_PRESETS } from '../../components/hardware/presets';
import { Artwork, qualityText } from '../../components/transport/PlaybackControls';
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
  const track = useEngineStore((s) => s.track);
  const analysis = useEngineStore((s) => s.analysis);
  const tone = useEngineStore((s) => s.tone);
  const setTone = useEngineStore((s) => s.setTone);
  const normalize = useEngineStore((s) => s.normalize);
  const setNormalize = useEngineStore((s) => s.setNormalize);
  const limiterEnabled = useEngineStore((s) => s.limiterEnabled);
  const setLimiterEnabled = useEngineStore((s) => s.setLimiterEnabled);
  const ceiling = useEngineStore((s) => s.ceilingDbtp);
  const setCeiling = useEngineStore((s) => s.setCeilingDbtp);
  const staging = useEngineStore((s) => s.staging);
  const vu = useVuReference();
  const m = track?.metadata;
  const lufs = analysis?.loudness;

  return (
    <div className="sound">
      <header className="hero card">
        <Artwork url={track?.artworkUrl ?? null} size={64} alt="" />
        <div className="hero__text">
          <h2 className="hero__title">{m ? (m.title ?? track?.fileName.replace(/\.[^.]+$/, '')) : 'Nothing playing'}</h2>
          <div className="np-artist">{m ? [m.artist ?? 'Unknown artist', m.album].filter(Boolean).join(' · ') : track ? 'Unknown artist' : 'Controls apply to whatever you play next.'}</div>
          {m && (
            <div className="np-chips">
              <span className={`chip chip--${m.lossless ? 'lossless' : 'lossy'}`}>{m.lossless ? 'Lossless' : 'Lossy'}</span>
              <span className="chip mono">{qualityText(m)}</span>
              {lufs && <span className="chip mono">{`${lufs.integratedLufs.toFixed(1)} LUFS · LRA ${lufs.loudnessRangeLu.toFixed(1)}`}</span>}
              <ClipChip />
            </div>
          )}
        </div>
      </header>

      <section className="card levels">
        <header className="card__head">
          <span className="eyebrow">Levels</span>
          <span className="chip mono">
            0 VU = {vu.dbfs} dBFS{vu.auto ? ' · auto' : ''}
          </span>
          <span className="spacer" />
          <GainStagingStrip />
        </header>
        <div className="levels__body">
          <div className="levels__main">
            <HardwareMeter variant="master" label="Analog VU · 300 ms" mode="vu" fill />
          </div>
          <div className="levels__side">
            <HardwareMeter variant="master" label="Peak / RMS" mode="bar" width={96} fill />
            <HardwareMeter variant="gr" label="Limiter GR" grRangeDb={12} width={68} fill />
          </div>
        </div>
      </section>

      <div className="sound__row">
        <section className="card">
          <header className="card__head">
            <span className="eyebrow">Tone & balance</span>
            <span className="spacer" />
            <button type="button" className="btn btn--small" onClick={() => setTone({ bassDb: 0, trebleDb: 0, balance: 0 })} disabled={tone.bassDb === 0 && tone.trebleDb === 0 && tone.balance === 0}>
              Flat
            </button>
          </header>
          <div className="knob-row">
            <HardwareKnob label="Bass" value={tone.bassDb} min={-12} max={12} defaultValue={0} step={0.5} size={100} onChange={(v) => setTone({ bassDb: v })} format={(v) => `${signed(v)} dB`} description="Low shelf at 105 Hz." />
            <HardwareKnob label="Treble" value={tone.trebleDb} min={-12} max={12} defaultValue={0} step={0.5} size={100} onChange={(v) => setTone({ trebleDb: v })} format={(v) => `${signed(v)} dB`} description="High shelf at 9 kHz." />
            <HardwareKnob
              label="Balance"
              value={tone.balance}
              min={-1}
              max={1}
              defaultValue={0}
              step={0.02}
              size={100}
              accent="secondary"
              onChange={(v) => setTone({ balance: v })}
              format={(v) => (Math.abs(v) < 0.005 ? 'C' : `${v < 0 ? 'L' : 'R'} ${Math.round(Math.abs(v) * 100)}`)}
              description="Left/right balance; centre leaves both channels at full level."
            />
          </div>
          <p className="muted small">Flat settings bypass these filters entirely, so the signal is untouched.</p>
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
              <OnOff label="Normalize" value={normalize.enabled} onChange={(v) => setNormalize({ enabled: v })} />
              <div className="setting-row__presets">
                <span className="muted small">Mode</span>
                <PresetSelector label="Normalize mode" value={normalize.mode} options={MODE_PRESETS} onChange={(v) => setNormalize({ mode: v })} disabled={!normalize.enabled} />
                {normalize.mode === 'target' && (
                  <>
                    <span className="muted small">Target</span>
                    <PresetSelector label="Normalize target (LUFS)" value={normalize.targetLufs} options={TARGET_PRESETS} onChange={(v) => setNormalize({ targetLufs: v })} disabled={!normalize.enabled} />
                  </>
                )}
              </div>
            </div>
            <div className="setting-row">
              <div>
                <div className="setting-row__label">True-peak limiter</div>
                <div className="muted small">Holds every peak at the ceiling (4× oversampled, look-ahead). In Target mode it shaves the peaks a loud target pushes over; in Max clean it only catches inter-sample overs.</div>
              </div>
              <OnOff label="Limiter" value={limiterEnabled} onChange={setLimiterEnabled} />
              <div className="setting-row__presets">
                <span className="muted small">Ceiling</span>
                <PresetSelector label="Limiter ceiling" value={ceiling} options={CEILING_PRESETS} onChange={setCeiling} disabled={!limiterEnabled} />
              </div>

            </div>
          </div>
          <p className="muted small">Target brings every song to the chosen loudness; the limiter shaves the peaks (up to 8 dB) so nothing clips. Max clean is the purist option: as loud as each song goes with zero limiting at flat tone, so quieter masters stay quieter. Raising bass or treble never turns the song down; the limiter catches any peaks a boost adds.</p>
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
    return `${g} · peaks at ${st.expectedPeakDbtp.toFixed(1)} dBTP: as loud as this song goes with no limiting`;
  }
  if (st.sourceLufs === null) return 'Waiting for this track’s loudness measurement…';
  const lim = st.limitingDb > 0.05 ? ` · limiter takes up to ${st.limitingDb.toFixed(1)} dB off the peaks` : ' · no limiting needed';
  return st.headroomLimited
    ? `${st.sourceLufs.toFixed(1)} → ${(st.expectedLufs ?? st.sourceLufs).toFixed(1)} LUFS (${g})${lim} · stops short of ${n.targetLufs}: more would need over ${STAGING_LIMITS.maxLimitingDb} dB of limiting`
    : `${st.sourceLufs.toFixed(1)} → ${n.targetLufs} LUFS (${g})${lim}`;
}
