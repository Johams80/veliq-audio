import { LOCKED_HINT, processingReasons, useBitPerfectLocked, useBitPerfectMode } from '../../state/bitPerfect';
import { OnOff } from '../../components/controls/OnOff';
import { isNativeFile } from '../../platform/nativeFile';
import { useEffect, useState, type CSSProperties } from 'react';
import { useFidelityStore } from '../../state/fidelity.store';
import { useShallow } from 'zustand/react/shallow';
import { APP_CONFIG, type FftSize, type KnobFinish, type RouteProfileId } from '../../config/app.config';
import { THEMES, THEME_GROUPS, knobFinishForTheme, type ThemeId } from '../../config/theme';
import { samplesToMs } from '../../audio/engine/latency';
import type { CapabilityGroup } from '../../audio/capabilities';
import { KnobSwatch } from '../../components/hardware/HardwareKnob';
import { PresetSelector, type PresetOption } from '../../components/hardware/PresetSelector';
import { CEILING_PRESETS, MODE_PRESETS, TARGET_PRESETS } from '../../components/hardware/presets';
import { CapabilityBadge } from '../../components/shell/CapabilityBadge';
import { Tabs } from '../../components/shell/Tabs';
import { goToScreenMode } from '../../platform/screenMode.web';
import { useEngineStore } from '../../state/engine.store';
import { invoke, isTauri } from '../../platform/tauri';
import { useLibraryStore } from '../../state/library.store';
import { FilePickerButton } from '../../components/shell/FileDrop';
import { useUiStore } from '../../state/ui.store';
import { useVuReference } from '../../state/useVuReference';
import { HealthPanel } from './HealthPanel';

export function SettingsView() {
  const sub = useUiStore((s) => s.subTab.settings);
  return (
    <div className="view settings">
      {sub === 'playback' && <PlaybackPanel />}
      {sub === 'loudness' && <LoudnessPanel />}
      {sub === 'output' && <OutputPanel />}
      {sub === 'library' && <LibraryPanel />}
      {sub === 'appearance' && <AppearancePanel />}
      {sub === 'system' && <SystemPanel />}
    </div>
  );
}

function Toggle({ checked, onChange, label, hint, disabled, title }: { checked: boolean; onChange(v: boolean): void; label: string; hint?: string; disabled?: boolean; title?: string }) {
  return (
    <label className="setting-toggle" title={title}>
      <span>
        <span className="setting-row__label">{label}</span>
        {hint && <span className="muted small setting-toggle__hint">{hint}</span>}
      </span>
      <input type="checkbox" className="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function PlaybackPanel() {
  const lib = useLibraryStore(
    useShallow((st) => ({
      autoAdvance: st.autoAdvance,
      setAutoAdvance: st.setAutoAdvance,
      crossfadeSec: st.crossfadeSec,
      setCrossfadeSec: st.setCrossfadeSec,
      shuffle: st.shuffle,
      toggleShuffle: st.toggleShuffle,
      repeat: st.repeat,
      setRepeat: st.setRepeat,
    })),
  );
  const native = useEngineStore((st) => st.native !== null);
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Playback</h3>
        <Toggle label="Continue to next track" hint="When a track ends, play the next one in the queue." checked={lib.autoAdvance} onChange={lib.setAutoAdvance} />
        <div className="setting-slider">
          <div className="setting-slider__head">
            <label className="setting-row__label" htmlFor="crossfade-slider">
              Crossfade
            </label>
            <span className="mono setting-slider__value">{lib.crossfadeSec === 0 ? 'Off' : `${lib.crossfadeSec} s`}</span>
          </div>
          <input
            id="crossfade-slider"
            type="range"
            className="seek__range"
            min={0}
            max={APP_CONFIG.audio.trackCrossfadeMaxSec}
            step={1}
            value={lib.crossfadeSec}
            disabled={!lib.autoAdvance}
            onChange={(e) => lib.setCrossfadeSec(Number(e.target.value))}
            style={{ '--progress': `${(lib.crossfadeSec / APP_CONFIG.audio.trackCrossfadeMaxSec) * 100}%` } as CSSProperties}
            aria-valuetext={lib.crossfadeSec === 0 ? 'Off' : `${lib.crossfadeSec} seconds`}
          />
          <span className="muted small setting-toggle__hint">
            Overlap the end of each track with the start of the next. At 0 every track plays untouched end to end.
            {native ? ' In the native app, tracks at different sample rates change over without overlap, so output stays bit-perfect.' : ''}
          </span>
        </div>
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
        <p className="small muted">Consecutive tracks at the same sample rate play gaplessly when crossfade is at 0, or overlap with equal-power gains when crossfade is on. Tracks whose sample rate requires reopening the output switch bit-perfectly between tracks.</p>
      </section>
    </div>
  );
}

function LoudnessPanel() {
  const locked = useBitPerfectLocked();
  const s = useEngineStore(
    useShallow((st) => ({
      normalize: st.normalize,
      setNormalize: st.setNormalize,
      staging: st.staging,
      setStaging: st.setStaging,
      limiterEnabled: st.limiterEnabled,
      setLimiterEnabled: st.setLimiterEnabled,
      ceilingDbtp: st.ceilingDbtp,
      setCeilingDbtp: st.setCeilingDbtp,
    })),
  );
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Normalization</h3>
        <Toggle label="Normalize loudness" hint="Measures each track’s loudness and true peak and sets one gain for the whole track." checked={s.normalize.enabled} onChange={(v) => s.setNormalize({ enabled: v })} disabled={locked} title={locked ? LOCKED_HINT : undefined} />
        <div className="row">
          <PresetSelector label="Normalize mode (settings)" value={s.normalize.mode} options={MODE_PRESETS} onChange={(v) => s.setNormalize({ mode: v })} disabled={!s.normalize.enabled} />
        </div>
        <p className="small muted">
          Max clean never limits: each song as loud as its own true peak allows. Target brings every song to the selected loudness; the true-peak limiter holds any peaks that would pass the ceiling (with the limiter off, Target stops at the clean headroom).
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
          label="Match normalization gain"
          hint="Applies the same normalization gain to Original. EQ, crossfeed, and limiting can still change perceived loudness."
          checked={s.staging.levelMatch}
          onChange={(v) => s.setStaging({ levelMatch: v })}
        />
      </section>
      <section className="panel">
        <h3>Protection</h3>
        <Toggle label="True-peak limiter" hint="Look-ahead protection on the Processed path. Original bypasses it." checked={s.limiterEnabled} onChange={s.setLimiterEnabled} />
        <div className="row">
          <span className="muted small">Ceiling</span>
          <PresetSelector label="Limiter ceiling (settings)" value={s.ceilingDbtp} options={CEILING_PRESETS} onChange={s.setCeilingDbtp} disabled={!s.limiterEnabled} />
        </div>
      </section>
    </div>
  );
}

function LibraryPanel() {
  const lib = useLibraryStore(
    useShallow((st) => ({
      itemsCount: st.items.length,
      queueCount: st.queue.length,
      favoritesCount: st.favorites.length,
      playlistsCount: st.playlists.length,
      loudnessCount: Object.keys(st.loudness).length,
      clear: st.clear,
      storageStatus: st.storageStatus,
      storageError: st.storageError,
      forgetLoudness: st.forgetLoudness,
      roots: st.roots,
      rescan: st.rescan,
      removeRoot: st.removeRoot,
      copies: st.items.filter((i) => !isNativeFile(i.file)).length,
      missing: st.items.filter((i) => i.missing).length,
    })),
  );
  const native = isTauri();
  const [rescanning, setRescanning] = useState(false);
  const rescan = async () => {
    setRescanning(true);
    try {
      await lib.rescan();
    } finally {
      setRescanning(false);
    }
  };
  return (
    <div className="grid-2">
      <section className="panel">
        <h3>Local library</h3>
        <p className="small">
          {lib.itemsCount} tracks · {lib.queueCount} in queue
        </p>
        <div className="row">
          <FilePickerButton mode="files" />
          <FilePickerButton mode="folder" />
          <button type="button" className="btn btn--danger" onClick={lib.clear} disabled={lib.itemsCount === 0}>
            Clear library
          </button>
        </div>
        {native ? (
          <>
            <p className="small muted">
              VELIQ remembers where your files are and plays them straight from disk; nothing is copied. Clearing the library forgets the tracks, never your files.
            </p>
            {lib.roots.length > 0 && (
              <ul className="library-roots small mono" data-k="library-roots">
                {lib.roots.map((r) => (
                  <li key={r}>
                    <span title={r}>{r}</span>
                    <button type="button" className="btn btn--small" onClick={() => lib.removeRoot(r)} aria-label={`Stop watching ${r}`}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="row">
              <button type="button" className="btn" onClick={() => void rescan()} disabled={rescanning || lib.itemsCount + lib.roots.length === 0}>
                {rescanning ? 'Rescanning…' : 'Rescan'}
              </button>
              {lib.missing > 0 && <span className="small notice">{lib.missing} track{lib.missing === 1 ? '' : 's'} not found on disk</span>}
            </div>
            {lib.copies > 0 && (
              <p className="small notice" data-k="library-copies">
                {lib.copies} track{lib.copies === 1 ? ' was' : 's were'} imported before VELIQ read files from disk and {lib.copies === 1 ? 'is' : 'are'} still stored as a copy. Open {lib.copies === 1 ? 'its' : 'their'} folder again: the
                tracks switch to the files on disk (favorites, playlists and loudness stay) and the copies are freed.
              </p>
            )}
          </>
        ) : (
          <p className="small muted">VELIQ saves a local copy of imported files and restores the queue on startup. Clearing the library removes those copies.</p>
        )}
        {lib.storageStatus === 'saving' && <p className="small muted" role="status">Saving library…</p>}
        {lib.storageError && <p className="notice small" role="alert">Library storage failed. Recent changes may only last for this session. {lib.storageError}</p>}
      </section>
      <section className="panel">
        <h3>Saved on this device</h3>
        <p className="small">
          {lib.favoritesCount} favorites · {lib.playlistsCount} playlists · loudness for {lib.loudnessCount} tracks
        </p>
        <p className="small muted">Favorites, playlists, and loudness data follow the track’s import path and size.</p>
        <button type="button" className="btn btn--danger" onClick={() => lib.forgetLoudness()} disabled={lib.loudnessCount === 0}>
          Forget measured loudness
        </button>
      </section>
    </div>
  );
}

/** Native app: exclusive mode, the real-time buffer and what the hardware actually runs at. */
function NativeOutputPanel() {
  const locked = useBitPerfectLocked();
  const s = useEngineStore(
    useShallow((st) => ({
      native: st.native,
      capabilities: st.capabilities,
      outputBufferMs: st.outputBufferMs,
      setOutputBuffer: st.setOutputBuffer,
      exclusive: st.exclusive,
      setExclusive: st.setExclusive,
      setUpsample: st.setUpsample,
      trackMeta: st.track?.metadata ?? null,
    })),
  );
  const n = s.native;
  const dsd = s.trackMeta && (s.trackMeta.container === 'dsf' || s.trackMeta.container === 'dff') ? s.trackMeta : null;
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
              {dsd ? `${dsd.codec} (${((dsd.sampleRate ?? 0) / 1e6).toFixed(4)} MHz 1-bit) → PCM ` : ''}
              {khz(n.sourceRate)} → {khz(n.streamRate)} → {n.deviceRate > 0 ? khz(n.deviceRate) : 'not reported'}
              {n.converted
                ? ' (converted: the device cannot run at the file’s rate)'
                : n.upsampled
                  ? ` · upsampled ${n.upsampleFactor}× before DSP`
                  : n.sourceRate > 0 && n.sourceRate === n.deviceRate
                    ? ' · file’s own rate'
                    : ''}
            </td>
          </tr>
          <tr>
            <td>Channel layout</td>
            <td data-k="native-channels">{n.streamChannels} discrete output channels</td>
          </tr>
          <tr>
            <td>Bit depth</td>
            <td data-k="native-bits">
              engine 64-bit float math → {n.streamBits ? `${n.streamBits}-bit ${n.streamFloat ? 'float' : 'integer'}` : '32-bit float'} stream → {n.deviceBits ? `${n.deviceBits}-bit ${n.deviceFloat ? 'float' : 'integer'} reported at the hardware` : 'hardware format not reported'}
              {n.deviceBits > 0 && n.deviceBits <= 24 && !n.deviceFloat ? ` · TPDF dither to ${n.deviceBits}-bit only when the signal is processed` : ''}
            </td>
          </tr>
          <tr>
            <td>Mixing</td>
            <td data-k="native-mixing">{n.exclusiveHeld ? 'Exclusive: nothing else is mixed in (macOS sends other sounds to another output)' : 'Shared with other apps (OS mixer)'}</td>
          </tr>
          <tr>
            <td>Buffer</td>
            <td data-k="native-buffer">
              {n.bufferFrames > 0 ? `${n.bufferFrames} frames · ${bufMs.toFixed(1)} ms` : 'Actual size unavailable'}
              {!n.bufferFixed && ' · device default'}
            </td>
          </tr>
        </tbody>
      </table>
      <div className="segmented" role="radiogroup" aria-label="Native output buffer">
        {[0, 20, 50, 100, 200].map((ms) => (
          <button key={ms} type="button" role="radio" aria-checked={s.outputBufferMs === ms} className={s.outputBufferMs === ms ? 'is-on' : undefined} onClick={() => void s.setOutputBuffer(ms)}>
            {ms === 0 ? 'Automatic' : `${ms} ms`}
          </button>
        ))}
      </div>
      <p className="small muted">The device may round or decline a buffer request.</p>
      {n.exclusiveSupported ? (
        <label className="toggle">
          <input type="checkbox" checked={s.exclusive} onChange={(e) => void s.setExclusive(e.target.checked)} />
          <span>Exclusive output (hog mode): only VELIQ plays through this device. macOS sends other apps and system sounds to another output instead.</span>
        </label>
      ) : (
        <p className="small muted">Exclusive output is implemented for macOS in this build.</p>
      )}
      {n.error && <p className="notice small">{n.error}</p>}
      <div className="setting-rows">
        <div className="setting-row">
          <div>
            <div className="setting-row__label">Upsampling</div>
            <div className="muted small">
              Band-limited upsampling by a supported integer multiple before processing (linear phase, flat to 20 kHz, images and aliases below −160 dB). Off: VELIQ requests the source rate when the device supports it.
            </div>
          </div>
          <span title={locked ? LOCKED_HINT : undefined}>
            <OnOff label="Upsampling" value={n.upsample} onChange={(v) => void s.setUpsample(v)} disabled={locked} />
          </span>
        </div>
        <BitPerfectControl />
      </div>
    </section>
  );
}

/** One switch for a bit-perfect chain, plus the engine's measured verdict. */
function BitPerfectControl() {
  const mode = useBitPerfectMode();
  const fidelity = useFidelityStore((st) => st.fidelity);
  const dithered = useFidelityStore((st) => st.dithered);
  // A string, so the selector result is stable between renders.
  const reasons = useEngineStore((st) => processingReasons(st, dithered).join('; '));
  return (
    <>
      <div className="setting-row">
        <div>
          <div className="setting-row__label">Bit-perfect mode</div>
          <div className="muted small">
            Turns off normalize, loudness compensation, tone, EQ, crossfeed, convolution and upsampling so the file reaches the DAC untouched. While it is on, those settings are locked; Off restores them.
          </div>
        </div>
        <OnOff
          label="Bit-perfect mode"
          value={mode.on}
          disabled={mode.on && !mode.canRestore}
          onChange={(v) => {
            if (v !== mode.on) void mode.toggle();
          }}
        />
      </div>
      <p className="small muted" data-k="native-fidelity">
        {fidelity === 'bit-perfect'
          ? 'Verified bit-perfect: every sample leaves VELIQ exactly as decoded from the file.'
          : fidelity === 'processed'
            ? `Processed${reasons ? `: ${reasons}` : ''}.`
            : 'Play a track to verify the output.'}
      </p>
    </>
  );
}

function OutputPanel() {
  const s = useEngineStore(
    useShallow((st) => ({
      capabilities: st.capabilities,
      refreshCapabilities: st.refreshCapabilities,
      selectedSink: st.selectedSink,
      selectSink: st.selectSink,
      native: st.native,
      devices: st.devices,
      refreshDevices: st.refreshDevices,
      labelsAvailable: st.labelsAvailable,
      requestLabels: st.requestLabels,
      outputBufferMs: st.outputBufferMs,
      setOutputBuffer: st.setOutputBuffer,
      signalPath: st.signalPath,
      autoSwitch: st.autoSwitch,
      setAutoSwitch: st.setAutoSwitch,
      activeProfile: st.activeProfile,
      routeLog: st.routeLog,
    })),
  );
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
  const s = useEngineStore(
    useShallow((st) => ({
      signalPath: st.signalPath,
      fftSize: st.fftSize,
      setFftSize: st.setFftSize,
      limiterEnabled: st.limiterEnabled,
      setLimiterEnabled: st.setLimiterEnabled,
      ceilingDbtp: st.ceilingDbtp,
      setCeilingDbtp: st.setCeilingDbtp,
    })),
  );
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
  { value: 'auto', label: 'Auto', hint: 'Follows track level' },
  ...APP_CONFIG.meter.vuReferenceOptions.map((v) => ({
    value: String(v),
    label: `${v} dBFS`,
    hint: v === -18 ? 'Studio' : undefined,
  })),
];

function VuReferencePanel() {
  const setting = useUiStore((s) => s.vuReference);
  const setVuReference = useUiStore((s) => s.setVuReference);
  const vu = useVuReference();
  return (
    <section className="panel appearance__vu">
      <h3>VU meter reference</h3>
      <PresetSelector
        label="VU meter reference"
        options={VU_REFERENCE_PRESETS}
        value={String(setting)}
        onChange={(v) => setVuReference(v === 'auto' ? 'auto' : Number(v))}
      />
      <p className="small muted" title={`Auto leaves ${APP_CONFIG.meter.vuAutoHeadroomDb} dB above the estimated track loudness. Higher references give loud tracks more room on the dial. Needle response is ${APP_CONFIG.meter.vuIntegrationMs} ms.`}>
        Now 0 VU = {vu.dbfs} dBFS.
      </p>
    </section>
  );
}

function AppearancePanel() {
  const ui = useUiStore(
    useShallow((st) => ({
      theme: st.theme,
      themeId: st.themeId,
      themeNotice: st.themeNotice,
      setAccent: st.setAccent,
      setTheme: st.setTheme,
      resetTheme: st.resetTheme,
      knobFinish: st.knobFinish,
      setKnobFinish: st.setKnobFinish,
      screenMode: st.screenMode,
    })),
  );
  const themeFinish = knobFinishForTheme(ui.theme);
  return (
    <div className="appearance-grid">
      <section className="panel appearance__themes">
        <div className="appearance__heading">
          <h3>Color themes</h3>
          <span className="appearance__count">{Object.keys(THEMES).length} palettes</span>
        </div>
        <div className="theme-groups" role="radiogroup" aria-label="Color theme">
          {THEME_GROUPS.map((group) => (
            <div key={group.id} className="theme-group" role="group" aria-label={`${group.label} themes`}>
              <p className="theme-group__label">{group.label}</p>
              <div className="theme-grid">
                {(Object.entries(THEMES) as [ThemeId, typeof THEMES[ThemeId]][]).filter(([, preset]) => preset.group === group.id).map(([id, preset]) => (
                  <button key={id} type="button" role="radio" aria-checked={ui.themeId === id} title={`${preset.name} · ${preset.mood}`} className={`theme-card theme-card--${preset.group}${ui.themeId === id ? ' is-on' : ''}`} onClick={() => ui.setTheme(id)}>
                    <span className="theme-card__preview" style={{ '--swatch-bg': preset.tokens.bgBase, '--swatch-panel': preset.tokens.bgElevated, '--swatch-primary': preset.tokens.accentPrimary, '--swatch-secondary': preset.tokens.accentSecondary } as React.CSSProperties} aria-hidden="true"><i /><b /><em /></span>
                    <span className="theme-card__meta"><strong>{preset.name}</strong></span>
                    <span className="theme-card__check" aria-hidden="true">{ui.themeId === id ? '✓' : ''}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
      <section className="panel appearance__knobs">
        <h3>Knob finish</h3>
        <div className="finish-picker" role="radiogroup" aria-label="Knob finish">
          {(['auto', ...(Object.keys(APP_CONFIG.knobFinishes) as KnobFinish[])] as const).map((f) => {
            const on = ui.knobFinish === f;
            const shown: KnobFinish = f === 'auto' ? themeFinish : f;
            return (
              <button
                key={f}
                type="button"
                role="radio"
                aria-checked={on}
                title={f === 'auto' ? `Auto: ${APP_CONFIG.knobFinishes[themeFinish].label} for this theme. Auto picks the metal that suits the theme's colors and changes with it; choose a finish to keep it on every theme.` : APP_CONFIG.knobFinishes[f].label}
                className={`finish-picker__opt${on ? ' is-on' : ''}${f === 'auto' ? ' finish-picker__opt--auto' : ''}`}
                onClick={() => ui.setKnobFinish(f)}
              >
                <KnobSwatch finish={shown} size={40} />
                <span className="finish-picker__name">{f === 'auto' ? 'Auto' : APP_CONFIG.knobFinishes[f].label}</span>
                {f === 'auto' && <small className="finish-picker__hint">{APP_CONFIG.knobFinishes[themeFinish].label}</small>}
              </button>
            );
          })}
        </div>
      </section>
      <section className="panel appearance__accents">
        <h3 title="Your custom accents update highlights, controls, meters, and visualizer details throughout VELIQ.">Accent colors</h3>
        <div className="accent-fields">
        {(['accentPrimary', 'accentSecondary'] as const).map((k) => (
          <label key={k} className="field field--color">
            <span className="accent-label"><i className={`accent-label__dot accent-label__dot--${k}`} />{k === 'accentPrimary' ? 'Primary' : 'Secondary'}</span>
            <input type="color" value={ui.theme[k].toLowerCase()} onChange={(e) => ui.setAccent(k, e.target.value)} />
            <span className="mono">{ui.theme[k]}</span>
          </label>
        ))}
        </div>
        <div className="appearance__footer">{ui.themeNotice && <p className="small notice">{ui.themeNotice}</p>}<button type="button" className="btn btn--small" onClick={ui.resetTheme}>Reset appearance</button></div>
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
              onClick={() => void goToScreenMode(m)}
            >
              {m === 'default' ? 'Default (locked)' : m === 'fullscreen' ? 'Fullscreen' : 'Mini player'}
            </button>
          ))}
        </div>
        <p className="small muted" title="Default mode locks the layout to a size derived from your display; resizing the window scales it instead of reflowing. The mini player keeps just the transport in a small window that stays on top (in a browser it is shown inside the page).">Default keeps a fixed layout sized to your display.</p>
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

const SYSTEM_VIEWS = [
  { id: 'health', label: 'Health' },
  { id: 'engine', label: 'Engine' },
  { id: 'capabilities', label: 'Capabilities' },
  { id: 'remote', label: 'Remote' },
] as const;
type SystemView = (typeof SYSTEM_VIEWS)[number]['id'];

/** System is three one-screen views instead of one long page. */
function SystemPanel() {
  const [view, setView] = useState<SystemView>('health');
  const refreshCapabilities = useEngineStore((st) => st.refreshCapabilities);
  useEffect(() => {
    refreshCapabilities();
  }, [refreshCapabilities]);
  return (
    <div className="system">
      <nav className="studio__graph-nav" aria-label="System views">
        <Tabs tabs={SYSTEM_VIEWS} active={view} onSelect={(id) => setView(id as SystemView)} ariaLabel="System views" level="graph" idPrefix="system" />
      </nav>
      <div className="system__body" role="tabpanel" id={`system-panel-${view}`} aria-labelledby={`system-tab-${view}`}>
        {view === 'health' && <HealthPanel />}
        {view === 'engine' && (
          <div className="system-engine">
            <DspPanel />
            <SignalPathPanel />
          </div>
        )}
        {view === 'capabilities' && <CapabilitiesPanel />}
        {view === 'remote' && <RemotePanel />}
      </div>
    </div>
  );
}

function RemotePanel() {
  const native = isTauri();
  const eq = useEngineStore((st) => st.eq);
  const [remote, setRemote] = useState<{ active: boolean; url?: string; pairingCode?: string }>({ active: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (native) void invoke<typeof remote>('remote_status').then(setRemote).catch(() => undefined);
  }, [native]);
  const start = async () => {
    setBusy(true); setError(null);
    try { setRemote(await invoke<typeof remote>('remote_start')); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const stop = async () => {
    setBusy(true);
    try { await invoke('remote_stop'); setRemote({ active: false }); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <section className="panel remote-panel">
    <h3>EQ remote</h3>
    {!native ? <p className="small muted">A phone remote is available when VELIQ is running in its native desktop app.</p> : <>
      <p className="small muted">Control the active 10-band EQ from a phone browser on the same Wi‑Fi. The LAN listener stays off until you start it. Pairing is one-time for each server session.</p>
      {remote.active ? <>
        <div className="setting-row"><span className="setting-row__label">Open this address on your phone</span><code>{remote.url}</code></div>
        <div className="setting-row"><span className="setting-row__label">One-time pairing code</span><code className="remote-panel__code">{remote.pairingCode}</code></div>
        <p className="small muted">Enter the code on the phone. Keep the remote active only while you need it.</p>
        <button type="button" className="btn btn--small" disabled={busy} onClick={() => void stop()}>Stop remote</button>
      </> : <button type="button" className="btn btn--small" disabled={busy} onClick={() => void start()}>{busy ? 'Starting…' : 'Start phone remote'}</button>}
      {error && <p role="alert" className="small" style={{ color: 'var(--danger)' }}>{error}</p>}
      <p className="small muted">EQ changes from the paired phone update the active device profile and local EQ settings.</p>
      <span className="muted small">{eq.bands.length} / 10 bands ready</span>
    </>}
  </section>;
}

function SignalPathPanel() {
  const p = useEngineStore((st) => st.signalPath);
  const hz = (v: number | null | undefined) => (v ? `${v} Hz` : 'not observable');
  return (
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
    </section>
  );
}

function CapabilitiesPanel() {
  const s = useEngineStore(
    useShallow((st) => ({
      capabilities: st.capabilities,
      refreshCapabilities: st.refreshCapabilities,
    })),
  );
  const groups = Object.keys(GROUP_LABELS) as CapabilityGroup[];
  return (
    <section className="panel caps-panel">
      <header className="caps-panel__head">
        <h3>Capabilities</h3>
        <span className="small muted">Hover an item for how it was detected.</span>
        <span className="spacer" />
        <button type="button" className="btn btn--small" onClick={s.refreshCapabilities}>
          Re-probe
        </button>
      </header>
      <div className="caps-grid">
        {groups.map((g) => {
          const items = s.capabilities.filter((c) => c.group === g);
          if (items.length === 0) return null;
          return (
            <div key={g} className="caps-group">
              <p className="caps-group__label">{GROUP_LABELS[g]}</p>
              <ul className="caps-list">
                {items.map((c) => (
                  <li key={c.id} data-cap={c.id} title={`${c.detail} [${c.detectedBy}]`}>
                    <span className="caps-list__label">{c.label}</span>
                    <CapabilityBadge status={c.status} title={`${c.detail} [${c.detectedBy}]`} />
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}
