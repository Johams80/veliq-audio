import { samplesToMs } from '../../audio/engine/latency';
import { HardwareMeter } from '../../components/hardware/HardwareMeter';
import { formatTime } from '../../components/transport/SeekBar';
import { SpectrogramCanvas } from '../../components/visual/SpectrogramCanvas';
import { WaveformCanvas } from '../../components/visual/WaveformCanvas';
import { useEngineStore } from '../../state/engine.store';
import { useUiStore } from '../../state/ui.store';
import { SignalDetails, SignalMap } from './SignalMap';

export function AbSwitch() {
  const ab = useEngineStore((s) => s.ab);
  const setAb = useEngineStore((s) => s.setAb);
  return (
    <div className="segmented" role="radiogroup" aria-label="A/B monitoring">
      {(['raw', 'processed'] as const).map((mode) => (
        <button key={mode} type="button" role="radio" aria-checked={ab === mode} className={ab === mode ? 'is-on' : undefined} onClick={() => setAb(mode)}>
          <span className="led" aria-hidden="true" />
          {mode === 'raw' ? 'A · Original' : 'B · Processed'}
        </button>
      ))}
    </div>
  );
}

export function StudioView() {
  const sub = useUiStore((s) => s.subTab.studio);
  const chain = useEngineStore((s) => s.signalPath?.chain);
  const sr = useEngineStore((s) => s.signalPath?.contextRate ?? 48000);
  return (
    <div className="view studio">
      <header className="section-head">
        <div>
          <div className="eyebrow eyebrow--accent">Analyze</div>
          <h2>{sub === 'chain' ? 'Signal path' : 'Analysis'}</h2>
        </div>
        <span className="section-head__actions">
          <AbSwitch />
          {chain && (
            <span className="chip mono" title="The Original path is delayed by exactly this much so A/B never shifts in time">
              aligned · {chain.totalSamples} smp ({samplesToMs(chain.totalSamples, sr).toFixed(2)} ms)
            </span>
          )}
        </span>
      </header>
      {sub === 'analysis' && <AnalysisPanel />}
      {sub === 'chain' && (
        <div className="signal-path">
          <SignalMap />
          <SignalDetails />
        </div>
      )}
    </div>
  );
}

function AnalysisPanel() {
  const s = useEngineStore();
  const hasTrack = s.track !== null;
  return (
    <div className="analysis">
      <section className="card card--flush analysis__spectro">
        <header className="card__head">
          <span className="eyebrow">Spectrogram</span>
          <span className="muted small">
            FFT {s.fftSize} · {s.signalPath?.spectrumSource === 'analyser-node' ? 'AnalyserNode fallback' : s.signalPath?.spectrumSource === 'native-stft' ? 'native engine STFT' : 'worklet STFT'}
          </span>
        </header>
        <div className="spectro-layout">
          <SpectrogramCanvas />
          <div className="meter-strip">
            <HardwareMeter variant="master" label="Output" mode="bar" width={104} fill />
            <HardwareMeter variant="gr" label="Limiter GR" grRangeDb={12} width={68} fill />
          </div>
        </div>
      </section>
      <section className="card card--flush analysis__wave">
        <header className="card__head">
          <span className="eyebrow">Waveform</span>
          <span className="row row--tight">
            <button type="button" className="btn btn--small" onClick={() => s.markLoop('a')} disabled={!hasTrack} aria-label="Set loop start A">
              A{s.loop.a !== null ? ` ${formatTime(s.loop.a)}` : ''}
            </button>
            <button type="button" className="btn btn--small" onClick={() => s.markLoop('b')} disabled={!hasTrack} aria-label="Set loop end B">
              B{s.loop.b !== null ? ` ${formatTime(s.loop.b)}` : ''}
            </button>
            <button type="button" className={`btn btn--small${s.loop.enabled ? ' is-on' : ''}`} aria-pressed={s.loop.enabled} onClick={s.toggleLoop} disabled={s.loop.a === null || s.loop.b === null}>
              Loop A–B
            </button>
            <button type="button" className="btn btn--small" onClick={s.clearLoop} disabled={s.loop.a === null && s.loop.b === null}>
              Clear
            </button>
          </span>
        </header>
        <WaveformCanvas peaks={s.analysis?.peaks ?? null} durationSec={s.track?.durationSec ?? 0} loop={s.loop} onSeek={s.seek} height={110} />
      </section>
    </div>
  );
}



