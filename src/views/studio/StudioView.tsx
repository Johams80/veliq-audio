import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { APP_CONFIG } from '../../config/app.config';
import { samplesToMs } from '../../audio/engine/latency';
import { Tabs } from '../../components/shell/Tabs';
import { HardwareMeter } from '../../components/hardware/HardwareMeter';
import { formatTime } from '../../components/transport/SeekBar';
import { SpectrogramCanvas, SpectrogramLegend } from '../../components/visual/SpectrogramCanvas';
import { SpectrumBandsCanvas, SpectrumCanvas } from '../../components/visual/SpectrumCanvas';
import { WaveformCanvas } from '../../components/visual/WaveformCanvas';
import { useEngineStore } from '../../state/engine.store';
import { useUiStore } from '../../state/ui.store';
import { PeakHistoryPanel } from './PeakHistoryPanel';
import { LoudnessPanel, SourceMeasurements, StereoPanel } from './OutputAnalyzers';
import { SignalDetails, SignalMap } from './SignalMap';

export function AbSwitch() {
  const ab = useEngineStore((s) => s.ab);
  const setAb = useEngineStore((s) => s.setAb);
  return (
    <div className="segmented" role="radiogroup" aria-label="A/B monitoring">
      {(['raw', 'processed'] as const).map((mode) => (
        <button key={mode} type="button" role="radio" aria-checked={ab === mode} className={ab === mode ? 'is-on' : undefined} onClick={() => setAb(mode)}>
          <span className="led" aria-hidden="true" />
          {mode === 'raw' ? 'A · Original (unprotected)' : 'B · Processed'}
        </button>
      ))}
    </div>
  );
}

type AnalyzeSection = keyof typeof APP_CONFIG.analyzeGraphs;

function isAnalyzeSection(section: string): section is AnalyzeSection {
  return Object.prototype.hasOwnProperty.call(APP_CONFIG.analyzeGraphs, section);
}

export function StudioView() {
  const sub = useUiStore((s) => s.subTab.studio);
  const title = APP_CONFIG.subTabs.studio.find((tab) => tab.id === sub)?.label ?? 'Spectrogram';
  const [selection, setSelection] = useState<Partial<Record<AnalyzeSection, string>>>({});
  const graphSection = isAnalyzeSection(sub) ? sub : null;
  const tabs = graphSection ? APP_CONFIG.analyzeGraphs[graphSection] : null;
  const graph = graphSection && tabs ? selection[graphSection] ?? tabs[0].id : null;
  const graphPrefix = `analyze-${sub}`;
  const trackId = useEngineStore((s) => s.track?.id);
  const chain = useEngineStore((s) => s.signalPath?.chain);
  const enableSourceDirect = useEngineStore((s) => s.enableSourceDirect);
  const sr = useEngineStore((s) => s.native?.engineRate || s.signalPath?.contextRate || 48000);
  return (
    <div className="view studio">
      {graphSection && tabs && graph && (
        <nav className="studio__graph-nav" aria-label={`${title} graphs`}>
          <Tabs tabs={tabs} active={graph} onSelect={(id) => setSelection((current) => ({ ...current, [graphSection]: id }))} ariaLabel={`${title} graphs`} level="graph" idPrefix={graphPrefix} />
        </nav>
      )}
      <header className="section-head">
        <div>
          <div className="eyebrow eyebrow--accent">Analyze</div>
          <h2>{title}</h2>
        </div>
        <span className="section-head__actions">
          <button type="button" className="btn btn--small" title="Preserves your volume. Bypasses listening DSP and disables optional upsampling." onClick={() => void enableSourceDirect()}>Source Direct</button>
          <AbSwitch />
          {chain && (
            <span className="chip mono" title="The Original path is delayed by exactly this much so A/B never shifts in time">
              aligned · {chain.totalSamples} smp ({samplesToMs(chain.totalSamples, sr).toFixed(2)} ms)
            </span>
          )}
        </span>
      </header>
      {sub === 'spectrogram' && (
        <div className="studio__spectrogram" key={trackId}>
          <SpectrogramPanel />
          <WaveformPanel />
        </div>
      )}
      {tabs?.map(({ id }) => (
        <div key={`${graphPrefix}-${id}`} className="studio__graph-panel" role="tabpanel" id={`${graphPrefix}-panel-${id}`} aria-labelledby={`${graphPrefix}-tab-${id}`} tabIndex={0} hidden={graph !== id}>
          {(graph === id || graphSection === 'peakHold') && <AnalyzeGraph key={trackId} graph={id} />}
        </div>
      ))}
      {sub === 'chain' && (
        <div className="signal-path">
          <SignalMap />
          <SignalDetails />
        </div>
      )}
    </div>
  );
}

function SpectrumSource() {
  const fftSize = useEngineStore((s) => s.fftSize);
  const source = useEngineStore((s) => s.signalPath?.spectrumSource);
  if (!source) return null;
  const names = { 'analyser-node': 'Browser analyzer', 'native-stft': 'Native STFT', 'worklet-stft': 'Worklet STFT' };
  return <span className="muted small">FFT {fftSize} · {names[source]}</span>;
}

function AnalyzeGraph({ graph }: { graph: string }) {
  switch (graph) {
    case 'fft': return <FrequencyPanel key={graph} />;
    case 'octaves': return (
      <section className="card analyze-panel">
        <header className="card__head"><h3 className="eyebrow">Octave bands</h3></header>
        <SpectrumBandsCanvas />
        <p className="small muted">Strongest FFT bin in each band</p>
      </section>
    );
    case 'vector':
    case 'scope':
    case 'phase': return <StereoPanel key={graph} graph={graph} />;
    case 'output': return <OutputPeaks />;
    case 'frequency': return <FrequencyPanel key={graph} peakHold />;
    case 'loudness': return <LoudnessPanel />;
    case 'source': return <SourceMeasurements />;
    default: return null;
  }
}

function OutputPeaks() {
  const [reset, setReset] = useState(0);
  return <PeakHistoryPanel reset={reset} onReset={() => setReset((count) => count + 1)} />;
}

function FrequencyPanel({ peakHold = false }: { peakHold?: boolean }) {
  const [reset, setReset] = useState(0);
  return (
    <section className="card analyze-panel">
      <header className="card__head">
        <h3 className="eyebrow">{peakHold ? 'Frequency peaks' : 'Live FFT spectrum'}</h3>
        <span className="spacer" />
        <SpectrumSource />
        {peakHold && <button type="button" className="btn btn--small" onClick={() => setReset((count) => count + 1)}>Reset peaks</button>}
      </header>
      <SpectrumCanvas hold={peakHold} reset={reset} />
      <div className="analyze-chart-foot">
        <div className="analyze-legend small muted"><span>Live magnitude</span>{peakHold && <span>Held maximum per frequency</span>}</div>
        <span className="small muted">Mono fold-down</span>
      </div>
    </section>
  );
}

function SpectrogramPanel() {
  const ab = useEngineStore((s) => s.ab);
  const limiterEnabled = useEngineStore((s) => s.limiterEnabled);
  const [analog, setAnalog] = useState(false);
  return (
    <section className="card card--flush analysis__spectro">
      <header className="card__head">
        <h3 className="eyebrow">Live spectrogram</h3>
        <SpectrumSource />
        <span className="spacer" />
        <button type="button" className={`btn btn--small${analog ? ' is-on' : ''}`} aria-pressed={analog} onClick={() => setAnalog(!analog)}>Analog VU</button>
      </header>
      <div className="spectro-layout">
        <div className="spectro-plot">
          <div className="spectro-surface"><SpectrogramCanvas /></div>
          <div className="spectro-direction small muted"><span>Earlier</span><span>Latest</span></div>
        </div>
        <div className="meter-strip">
          <HardwareMeter variant="master" label="Output" mode={analog ? 'vu' : 'bar'} width={analog ? 224 : 104} fill />
          {ab === 'processed' && limiterEnabled && <HardwareMeter variant="gr" label="Live limiter GR" grRangeDb={12} width={68} fill />}
        </div>
      </div>
      <SpectrogramLegend />
    </section>
  );
}

function WaveformPanel() {
  const s = useEngineStore(
    useShallow((st) => ({
      track: st.track,
      analysis: st.analysis,
      loop: st.loop,
      markLoop: st.markLoop,
      toggleLoop: st.toggleLoop,
      clearLoop: st.clearLoop,
      seek: st.seek,
    })),
  );
  const hasTrack = s.track !== null;
  return (
    <section className="card card--flush analysis__wave">
      <header className="card__head">
        <h3 className="eyebrow">Source waveform</h3>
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
      <div className="analyze-legend analyze-wave-legend small muted">
        <span>Source amplitude</span><span>A/B loop markers</span><span className="legend-playhead">Playhead</span>
      </div>
    </section>
  );
}
