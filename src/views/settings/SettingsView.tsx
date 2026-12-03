import { useEffect } from 'react';
import { APP_CONFIG, type FftSize, type KnobFinish, type RouteProfileId } from '../../config/app.config';
import { THEME_DEFAULTS } from '../../config/theme';
import { samplesToMs } from '../../audio/engine/latency';
import type { CapabilityGroup } from '../../audio/capabilities';
import { KnobSwatch } from '../../components/hardware/HardwareKnob';
import { PresetSelector, type PresetOption } from '../../components/hardware/PresetSelector';
import { CEILING_PRESETS, MODE_PRESETS, TARGET_PRESETS } from '../../components/hardware/presets';
import { CapabilityBadge } from '../../components/shell/CapabilityBadge';
import { toggleScreenMode } from '../../platform/screenMode.web';
import { useEngineStore } from '../../state/engine.store';
import { useLibraryStore } from '../../state/library.store';
import { FilePickerButton } from '../../components/shell/FileDrop';
import { useUiStore } from '../../state/ui.store';
import { useVuReference } from '../../state/useVuReference';
import { HealthPanel } from './HealthPanel';

export function SettingsView() {
  const sub = useUiStore((s) => s.subTab.settings);
  return (
    <div className="view settings">
      <header className="section-head">
        <div>
          <div className="eyebrow eyebrow--accent">Preferences</div>
          <h2>Settings</h2>
        </div>
      </header>
      {sub === 'playback' && <PlaybackPanel />}
      {sub === 'loudness' && <LoudnessPanel />}
      {sub === 'output' && <OutputPanel />}
      {sub === 'library' && <LibraryPanel />}
      {sub === 'appearance' && <AppearancePanel />}
      {sub === 'system' && (
        <>
          <HealthPanel />
          <DspPanel />
          <DiagnosticsPanel />
        </>
      )}
    </div>
  );
}

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange(v: boolean): void; label: string; hint?: string }) {
  return (
    <label className="setting-toggle">
      <span>
        <span className="setting-row__label">{label}</span>
        {hint && <span className="muted small setting-toggle__hint">{hint}</span>}
      </span>
      <input type="checkbox" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function PlaybackPanel() {
  const lib = useLibraryStore();
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Playback</h3>
        <Toggle label="Continue to next track" hint="When a track ends, play the next one in the queue." checked={lib.autoAdvance} onChange={lib.setAutoAdvance} />
        <Toggle label="Shuffle" hint="Pick the next track at random from the queue." checked={lib.shuffle} onChange={() => lib.toggleShuffle()} />
        <label className="setting-toggle">
          <span>
            <span className="setting-row__label">Repeat</span>
            <span className="muted small setting-toggle__hint">Off, whole queue, or the current track.</span>
          </span>
          <select className="select" value={lib.repeat} onChange={(e) => lib.setRepeat(e.target.value as 'off' | 'all' | 'one')}>
            <option value="off">Off</option>
            <option value="all">Queue</option>
            <option value="one">Track</option>
          </select>
        </label>
      </section>
      <section className="panel">
        <h3>Transitions</h3>
        <p className="small muted">
          Pause, seek and loop use a {APP_CONFIG.audio.declickMs} ms click-free ramp; A/B switching uses a {APP_CONFIG.audio.abCrossfadeMs} ms crossfade.
        </p>
        <p className="small muted">Gapless playback and crossfade between tracks aren’t built yet, so they aren’t offered here.</p>
      </section>
    </div>
  );
}

function LoudnessPanel() {
  const s = useEngineStore();
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Normalization</h3>
        <Toggle label="Normalize loudness" hint="Measures each track (ITU-R BS.1770 loudness, 4× oversampled true peak) and brings it to the target; the true-peak limiter shaves any peaks that pushes over the ceiling." checked={s.normalize.enabled} onChange={(v) => s.setNormalize({ enabled: v })} />
        <div className="row">
          <PresetSelector label="Normalize mode (settings)" value={s.normalize.mode} options={MODE_PRESETS} onChange={(v) => s.setNormalize({ mode: v })} disabled={!s.normalize.enabled} />
        </div>
        <p className="small muted">
          Max clean raises every song until its true peak meets the limiter ceiling: the loudest it can play with zero limiting at flat tone (songs differ in loudness). Tone boosts never lower the gain; the limiter catches any peaks they add. Target brings every song to a LUFS level,
          with the limiter taking up to 8 dB off the peaks where needed.
        </p>
        {s.normalize.mode === 'target' && (
          <div className="row">
            <PresetSelector label="Normalize target (LUFS)" value={s.normalize.targetLufs} options={TARGET_PRESETS} onChange={(v) => s.setNormalize({ targetLufs: v })} disabled={!s.normalize.enabled} />
          </div>
        )}
      </section>
      <section className="panel">
        <h3>A/B</h3>
        <Toggle
          label="Level-matched A/B"
          hint="With normalize on, the Original is played at the same loudness as the result, so A/B compares sound, not volume."
          checked={s.staging.levelMatch}
          onChange={(v) => s.setStaging({ levelMatch: v })}
        />
      </section>
      <section className="panel">
        <h3>Protection</h3>
        <Toggle label="True-peak limiter" hint="Holds every peak at the ceiling; in Target mode it shaves the peaks a loud target pushes over." checked={s.limiterEnabled} onChange={s.setLimiterEnabled} />
        <div className="row">
          <span className="muted small">Ceiling</span>
          <PresetSelector label="Limiter ceiling (settings)" value={s.ceilingDbtp} options={CEILING_PRESETS} onChange={s.setCeilingDbtp} disabled={!s.limiterEnabled} />
        </div>
      </section>
    </div>
  );
}

function LibraryPanel() {
  const lib = useLibraryStore();
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>This session</h3>
        <p className="small">
          {lib.items.length} tracks · {lib.queue.length} in queue
        </p>
        <div className="row">
          <FilePickerButton mode="files" />
          <FilePickerButton mode="folder" />
          <button type="button" className="btn btn--danger" onClick={lib.clear} disabled={lib.items.length === 0}>
            Clear library
          </button>
        </div>
        <p className="small muted">Browsers can’t reopen your files on the next visit, so tracks are imported per session. The desktop app will remember and re-scan folders.</p>
      </section>
      <section className="panel">
        <h3>Saved on this device</h3>
        <p className="small">
          {lib.favorites.length} favorites · {lib.playlists.length} playlists · loudness for {Object.keys(lib.loudness).length} tracks
        </p>
        <p className="small muted">These are stored by file path and size, and reconnect automatically when you import the same files again.</p>
        <button type="button" className="btn btn--danger" onClick={() => lib.forgetLoudness()} disabled={Object.keys(lib.loudness).length === 0}>
          Forget measured loudness
        </button>
      </section>
    </div>
  );
}

/** Native app: exclusive mode, the real-time buffer and what the hardware actually runs at. */
function NativeOutputPanel() {
  const s = useEngineStore();
  const n = s.native;
  const excl = s.capabilities.find((c) => c.id === 'output.exclusive');
  if (!n) return null;
  const khz = (hz: number) => (hz > 0 ? `${+(hz / 1000).toFixed(1)} kHz` : '—');
  const bufMs = n.streamRate > 0 ? (1000 * n.bufferFrames) / n.streamRate : 0;
  return (
    <section className="panel" data-panel="native-output">
      <h3>
        Native output {excl && <CapabilityBadge status={excl.status} title={excl.detail} />}
      </h3>
      <table className="table table--compact mono small">
        <tbody>
          <tr>
            <td>Device</td>
            <td data-k="native-device">{n.deviceName || '—'}{n.followDefault ? ' (system default)' : ''}</td>
          </tr>
          <tr>
            <td>File → stream → hardware</td>
            <td data-k="native-rates">
              {khz(n.sourceRate)} → {khz(n.streamRate)} → {n.deviceRate > 0 ? khz(n.deviceRate) : 'not reported'}
              {n.converted
                ? ' (converted: the device cannot run at the file’s rate)'
                : n.upsampled
                  ? ` · upsampled ${n.upsampleFactor}×, the highest rate this device runs`
                  : n.sourceRate > 0 && n.sourceRate === n.deviceRate
                    ? ' · file’s own rate'
                    : ''}
            </td>
          </tr>
          <tr>
            <td>Bit depth</td>
            <td data-k="native-bits">
              engine 64-bit float math → 32-bit float stream → {n.deviceBits ? `${n.deviceBits}-bit ${n.deviceFloat ? 'float' : 'integer'} at the hardware (its highest format)` : 'hardware format not reported'}
            </td>
          </tr>
          <tr>
            <td>Mixing</td>
            <td data-k="native-mixing">{n.exclusiveHeld ? 'Exclusive: nothing else is mixed in (macOS sends other sounds to another output)' : 'Shared with other apps (OS mixer)'}</td>
          </tr>
          <tr>
            <td>Buffer</td>
            <td data-k="native-buffer">
              {n.bufferFrames} frames{bufMs ? ` = ${bufMs.toFixed(1)} ms` : ''} · set automatically for the stream rate
              {n.bufferFixed ? '' : ' (the device used its own default)'}
            </td>
          </tr>
        </tbody>
      </table>
      {n.exclusiveSupported ? (
        <label className="toggle">
          <input type="checkbox" checked={s.exclusive} onChange={(e) => void s.setExclusive(e.target.checked)} />
          <span>Exclusive output (hog mode): only VELIQ plays through this device. macOS sends other apps and system sounds to another output instead.</span>
        </label>
      ) : (
        <p className="small muted">Exclusive output is implemented for macOS in this build.</p>
      )}
      {n.error && <p className="notice small">{n.error}</p>}
      <label className="toggle">
        <input type="checkbox" checked={n.upsample} onChange={(e) => void s.setUpsample(e.target.checked)} />
        <span>
          Upsample to the highest rate this device runs (an integer multiple of the file’s rate: 44.1 kHz → 88.2 / 176.4 / 352.8 kHz). A band-limited filter, flat to 20 kHz, does the
          reconstruction in VELIQ instead of in the DAC. It adds no detail beyond what the file holds; turn it off to play every file at its own rate.
        </span>
      </label>
    </section>
  );
}

function OutputPanel() {
  const s = useEngineStore();
  const caps = s.capabilities;
  const sel = caps.find((c) => c.id === 'output.deviceSelection');
  const route = caps.find((c) => c.id === 'output.routeDetection');
  const excl = caps.find((c) => c.id === 'output.exclusive');
  useEffect(() => {
    if (caps.length === 0) s.refreshCapabilities();
  }, [caps.length, s]);

  return (
    <div className="grid-2">
      <section className="panel">
        <h3>
          Output device {sel && <CapabilityBadge status={sel.status} title={sel.detail} />}
        </h3>
        <p className="small muted">{sel?.detail}</p>
        <label className="field">
          <span>Device</span>
          <select value={s.selectedSink} onChange={(e) => void s.selectSink(e.target.value)} disabled={sel?.status === 'UNSUPPORTED_ON_PLATFORM'}>
            {s.devices.length === 0 && <option value="default">{s.native ? 'Automatic' : 'System default'}</option>}
            {s.devices.map((d) => (
              <option key={d.deviceId || d.label} value={d.deviceId}>
                {d.label}
                {d.classification.profile
                  ? ` — ${APP_CONFIG.routeProfiles[d.classification.profile].label} (${d.classification.detectedBy === 'native-port-type' ? 'port type' : 'heuristic'})`
                  : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="row">
          <button type="button" className="btn" onClick={() => void s.refreshDevices()}>
            Refresh devices
          </button>
          {!s.labelsAvailable && (
            <button type="button" className="btn" onClick={() => void s.requestLabels()}>
              Show device names…
            </button>
          )}
        </div>
        {!s.labelsAvailable && (
          <p className="small muted">The browser hides device names until you grant access. Chromium asks via a microphone prompt; VELIQ stops the track immediately and never records.</p>
        )}
      </section>

      {s.native ? (
        <NativeOutputPanel />
      ) : (
      <section className="panel" data-panel="output-buffer">
        <h3>Output buffer</h3>
        <p className="small muted">
          How much audio the browser keeps queued ahead of the speakers. Bigger buffers ride out moments when the computer briefly starves the audio thread (switching apps, background tabs) at
          the cost of a slightly later response to play, pause and A/B. Browsers may round or ignore the request; the result below is what you actually got.
        </p>
        <div className="segmented" role="radiogroup" aria-label="Output buffer">
          {[0, 20, 50, 100, 200].map((ms) => (
            <button key={ms} type="button" role="radio" aria-checked={s.outputBufferMs === ms} className={s.outputBufferMs === ms ? 'is-on' : undefined} onClick={() => void s.setOutputBuffer(ms)}>
              {ms === 0 ? 'Browser default' : `${ms} ms`}
            </button>
          ))}
        </div>
        <p className="small mono">
          Granted: base {s.signalPath?.baseLatencySec != null ? `${(s.signalPath.baseLatencySec * 1000).toFixed(1)} ms` : '—'} · output{' '}
          {s.signalPath?.outputLatencySec != null ? `${(s.signalPath.outputLatencySec * 1000).toFixed(1)} ms` : 'not reported'}
        </p>
      </section>
      )}

      <section className="panel">
        <h3>
          Route auto-switching {route && <CapabilityBadge status={route.status} title={route.detail} />}
        </h3>
        <p className="small muted">{route?.detail}</p>
        <label className="toggle">
          <input type="checkbox" checked={s.autoSwitch} onChange={(e) => s.setAutoSwitch(e.target.checked)} />
          <span>Apply route profiles automatically</span>
        </label>
        <table className="table table--compact">
          <thead>
            <tr>
              <th>Profile</th>
              <th>TP ceiling</th>
              <th>Exclusive</th>
            </tr>
          </thead>
          <tbody>
            {(Object.keys(APP_CONFIG.routeProfiles) as RouteProfileId[]).map((id) => {
              const p = APP_CONFIG.routeProfiles[id];
              return (
                <tr key={id} className={s.activeProfile === id ? 'is-current' : undefined}>
                  <td title={p.note}>
                    {p.label}
                    {s.activeProfile === id ? ' ●' : ''}
                  </td>
                  <td className="mono">{p.limiterCeilingDbtp.toFixed(1)} dBTP</td>
                  <td>{p.requestExclusive ? (excl && <CapabilityBadge status={excl.status} title={excl.detail} />) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="small muted">{excl?.detail}</p>
        <h4>Route log</h4>
        <ul className="log mono small">
          {s.routeLog.length === 0 && <li className="muted">No route events yet.</li>}
          {s.routeLog.map((e) => (
            <li key={e.at + e.message}>
              {new Date(e.at).toLocaleTimeString()} — {e.message}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function DspPanel() {
  const s = useEngineStore();
  const sr = s.signalPath?.contextRate ?? 48000;
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Analysis FFT size</h3>
        <div className="segmented" role="radiogroup" aria-label="FFT window size">
          {APP_CONFIG.audio.fftSizes.map((n) => (
            <button key={n} type="button" role="radio" aria-checked={s.fftSize === n} className={s.fftSize === n ? 'is-on' : undefined} onClick={() => s.setFftSize(n as FftSize)}>
              {n}
            </button>
          ))}
        </div>
        <p className="small muted">
          Drives the spectrogram display only ({((sr / s.fftSize) || 0).toFixed(2)} Hz/bin at {sr} Hz); it never touches the audio.
        </p>
      </section>
      <section className="panel">
        <h3>True-Peak Limiter</h3>
        <div className="row">
          <PresetSelector label="Limiter ceiling" value={s.ceilingDbtp} options={CEILING_PRESETS} onChange={s.setCeilingDbtp} disabled={!s.limiterEnabled} />
          <label className="toggle">
            <input type="checkbox" checked={s.limiterEnabled} onChange={(e) => s.setLimiterEnabled(e.target.checked)} />
            <span>Enabled</span>
          </label>
        </div>
      </section>
      <section className="panel">
        <h3>Latency & A/B alignment</h3>
        <table className="table table--compact">
          <tbody>
            {(s.signalPath?.chain?.stages ?? []).map((st) => (
              <tr key={st.stage}>
                <td>{st.stage}</td>
                <td className="mono">
                  {st.samples} smp · {samplesToMs(st.samples, sr).toFixed(2)} ms
                </td>
              </tr>
            ))}
            <tr>
              <td>A/B crossfade</td>
              <td className="mono">{APP_CONFIG.audio.abCrossfadeMs} ms linear</td>
            </tr>
          </tbody>
        </table>
        {!s.signalPath?.chain && <p className="muted small">The engine starts when you load a track.</p>}
      </section>
    </div>
  );
}

const VU_REFERENCE_PRESETS: readonly PresetOption<string>[] = [
  { value: 'auto', label: 'Auto', hint: 'Follows level' },
  ...APP_CONFIG.meter.vuReferenceOptions.map((v) => ({
    value: String(v),
    label: `${v} dBFS`,
    hint: v === -18 ? 'Studio' : v === -14 ? 'Streaming' : 'Loud',
  })),
];

function VuReferencePanel() {
  const setting = useUiStore((s) => s.vuReference);
  const setVuReference = useUiStore((s) => s.setVuReference);
  const vu = useVuReference();
  return (
    <section className="panel">
      <h3>VU meter reference</h3>
      <PresetSelector
        label="VU meter reference"
        options={VU_REFERENCE_PRESETS}
        value={String(setting)}
        onChange={(v) => setVuReference(v === 'auto' ? 'auto' : Number(v))}
      />
      <p className="small muted">
        Now: 0 VU = {vu.dbfs} dBFS. Auto sets 0 VU to the level you are listening at (the Normalize target, or the track’s own loudness when Normalize is off), so music
        swings around 0 instead of pinning. Fixed values suit calibrated studio work. Needle ballistics: {APP_CONFIG.meter.vuIntegrationMs} ms.
      </p>
    </section>
  );
}

function AppearancePanel() {
  const ui = useUiStore();
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Accent colours</h3>
        {(['accentPrimary', 'accentSecondary'] as const).map((k) => (
          <label key={k} className="field field--color">
            <span>{k === 'accentPrimary' ? 'Primary accent' : 'Secondary accent'}</span>
            <input type="color" value={ui.theme[k].toLowerCase()} onChange={(e) => ui.setAccent(k, e.target.value)} />
            <span className="mono">{ui.theme[k]}</span>
          </label>
        ))}
        {ui.themeNotice && <p className="small notice">{ui.themeNotice}</p>}
        <button type="button" className="btn" onClick={ui.resetTheme}>
          Reset to Cyan / Violet ({THEME_DEFAULTS.accentPrimary} / {THEME_DEFAULTS.accentSecondary})
        </button>
      </section>
      <section className="panel">
        <h3>Knob finish</h3>
        <div className="finish-picker" role="radiogroup" aria-label="Knob finish">
          {(Object.keys(APP_CONFIG.knobFinishes) as KnobFinish[]).map((f) => (
            <button key={f} type="button" role="radio" aria-checked={ui.knobFinish === f} className={`finish-picker__opt${ui.knobFinish === f ? ' is-on' : ''}`} onClick={() => ui.setKnobFinish(f)}>
              <KnobSwatch finish={f} size={68} />
              <span>{APP_CONFIG.knobFinishes[f].label}</span>
            </button>
          ))}
        </div>
      </section>
      <section className="panel">
        <h3>Screen mode</h3>
        <div className="segmented" role="radiogroup" aria-label="Screen mode">
          {APP_CONFIG.screenModes.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={ui.screenMode === m}
              className={ui.screenMode === m ? 'is-on' : undefined}
              onClick={() => ui.screenMode !== m && void toggleScreenMode()}
            >
              {m === 'default' ? 'Default (locked)' : 'Fullscreen'}
            </button>
          ))}
        </div>
        <p className="small muted">Default mode locks the layout to a size derived from your display; resizing the window scales it instead of reflowing.</p>
      </section>
      <VuReferencePanel />
    </div>
  );
}

const GROUP_LABELS: Record<CapabilityGroup, string> = {
  engine: 'Engine',
  dsp: 'DSP',
  output: 'Output & routing',
  visual: 'Visualisation',
  screen: 'Screen',
  library: 'Library',
  codec: 'Codecs',
};

function DiagnosticsPanel() {
  const s = useEngineStore();
  useEffect(() => {
    s.refreshCapabilities();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const p = s.signalPath;
  const groups = Object.keys(GROUP_LABELS) as CapabilityGroup[];
  const hz = (v: number | null | undefined) => (v ? `${v} Hz` : 'not observable');
  return (
    <div className="diagnostics">
      <section className="panel">
        <h3>Signal path</h3>
        <ol className="path mono small">
          <li>Source file: {hz(p?.sourceRate)}</li>
          <li>
            AudioContext: {hz(p?.contextRate)}
            {p?.sourceRate && p.contextRate && p.sourceRate !== p.contextRate ? ' ⚠ resampled by the browser' : ''}
          </li>
          <li>VELIQ chain: {p?.chain ? `${p.chain.totalSamples} samples latency` : 'idle'}</li>
          <li>OS mixer: shared (browser output always passes through the OS mixer; it may resample)</li>
          <li>Device rate: {hz(p?.deviceRate)}</li>
          <li>
            Browser latency: base {p?.baseLatencySec != null ? `${(p.baseLatencySec * 1000).toFixed(1)} ms` : '—'} · output{' '}
            {p?.outputLatencySec != null ? `${(p.outputLatencySec * 1000).toFixed(1)} ms` : 'not reported'}
          </li>
          <li>Telemetry: {p?.telemetry ?? '—'} · spectrum: {p?.spectrumSource ?? '—'}</li>
        </ol>
        <button type="button" className="btn btn--small" onClick={s.refreshCapabilities}>
          Re-probe
        </button>
      </section>
      {groups.map((g) => (
        <section key={g} className="panel">
          <h3>{GROUP_LABELS[g]}</h3>
          <table className="table table--compact caps">
            <tbody>
              {s.capabilities
                .filter((c) => c.group === g)
                .map((c) => (
                  <tr key={c.id} data-cap={c.id}>
                    <td>{c.label}</td>
                    <td>
                      <CapabilityBadge status={c.status} />
                    </td>
                    <td className="small muted">
                      {c.detail} <span className="mono">[{c.detectedBy}]</span>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
