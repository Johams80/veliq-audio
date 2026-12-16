import { LOCKED_HINT, useBitPerfectLocked } from '../../state/bitPerfect';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AUTOEQ_RAW, parametricUrl, parseAutoEqIndex, parseParametricEq, type AutoEqEntry } from '../../audio/dsp/autoEq';
import { CROSSFEED_LEVELS } from '../../audio/dsp/crossfeed';
import { decodeImpulseWav, MAX_IMPULSE_FRAMES, type ImpulseResponse } from '../../audio/dsp/convolution';
import { loadPersisted, savePersisted } from '../../state/persist';
import { useEngineStore } from '../../state/engine.store';
import { useUiStore } from '../../state/ui.store';
import { OnOff } from '../controls/OnOff';
import { PresetSelector } from '../hardware/PresetSelector';
import { HardwareKnob } from '../hardware/HardwareKnob';

const REF_OPTIONS = [
  { value: 75, label: '75 phon', hint: 'You usually listen fairly quietly' },
  { value: 80, label: '80 phon', hint: 'Typical: 0 dB on the knob is a loud, full listening level' },
  { value: 85, label: '85 phon', hint: 'Your full-volume level is very loud (studio reference)' },
];
const INDEX_KEY = 'autoeq.index.v2';
const LEGACY_INDEX_KEY = 'autoeq.index.v1';
const WEEK = 7 * 24 * 3600 * 1000;

export function ListeningPanel() {
  return (
    <div className="listening">
      <section className="card listening__intro">
        <span className="eyebrow">Signal processing</span>
        <p className="muted small">
          Tailor playback to your headphones, speakers, room and listening level. Device correction and equalization shape frequency response; crossfeed changes headphone spatiality; tone, balance and loudness compensation adjust how the system sounds in your setup.
        </p>
      </section>
      <div className="listening__col">
        <DeviceCorrection />
        <ConvolutionCard />
        <CrossfeedCard />
      </div>
      <div className="listening__col">
        <LoudnessCard />
        <ProfilesCard />
      </div>
    </div>
  );
}

function ConvolutionCard() {
  const locked = useBitPerfectLocked();
  const convolution = useEngineStore((s) => s.convolution);
  const setConvolution = useEngineStore((s) => s.setConvolution);
  const fileRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<string | null>(null);
  const importFile = async (file: File) => {
    try {
      const impulse: ImpulseResponse = decodeImpulseWav(await file.arrayBuffer());
      const seconds = impulse.left.length / impulse.sampleRate;
      const name = file.name.replace(/\.wav$/i, '');
      setConvolution(impulse, true, convolution.wet, name);
      setStatus(`${name} loaded · ${impulse.sampleRate.toLocaleString()} Hz · ${seconds.toFixed(2)} s · ${impulse.left.length.toLocaleString()} taps/channel.`);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">FIR convolution</span>
        <span className="spacer" />
        {convolution.impulse && (
          <span title={locked ? LOCKED_HINT : undefined}>
            <OnOff label="Convolution correction" value={convolution.enabled} onChange={(on) => setConvolution(convolution.impulse, on, convolution.wet)} disabled={locked} />
          </span>
        )}
      </header>
      <p className="muted small">Load a measured mono or stereo WAV impulse response for room, speaker or headphone correction. Each channel is convolved independently; the 128-sample processing hop is compensated in A/B.</p>
      <div className="listening__row">
        <button type="button" className="btn btn--small" onClick={() => fileRef.current?.click()}>Import impulse WAV</button>
        <input ref={fileRef} type="file" accept=".wav,audio/wav,audio/x-wav" hidden onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
        {convolution.impulse && <button type="button" className="btn btn--small btn--ghost" onClick={() => { setConvolution(null, false, 1, null); setStatus('Impulse response cleared.'); }}>Clear</button>}
        {convolution.impulse && <HardwareKnob label="Wet" value={convolution.wet * 100} min={0} max={100} defaultValue={100} step={1} size={66} onChange={(v) => setConvolution(convolution.impulse, convolution.enabled, v / 100)} format={(v) => `${Math.round(v)}%`} description="Blend between dry playback and the measured impulse response." />}
      </div>
      {convolution.name && <p className="mono small">{convolution.name}{convolution.enabled ? ' · active' : ' · bypassed'} · max {MAX_IMPULSE_FRAMES.toLocaleString()} samples</p>}
      {status && <p className="muted small" role="status">{status}</p>}
      <p className="muted small">WAV: PCM 16/24/32-bit or float 32-bit, mono/stereo, up to 16,384 samples. Convolution runs on the processed path and is saved locally.</p>
    </section>
  );
}

function DeviceCorrection() {
  const applyCorrection = useEngineStore((s) => s.applyCorrection);
  const eq = useEngineStore((s) => s.eq);
  const [index, setIndex] = useState<AutoEqEntry[] | null>(() => {
    const c = loadPersisted<{ at: number; entries: AutoEqEntry[] } | null>(INDEX_KEY, null);
    return c && Date.now() - c.at < WEEK ? c.entries : null;
  });
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadIndex = useCallback(async () => {
    setBusy(true);
    setStatus('Downloading the AutoEq headphone list…');
    try {
      const r = await fetch(`${AUTOEQ_RAW}/INDEX.md`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const entries = parseAutoEqIndex(await r.text());
      if (entries.length === 0) throw new Error('the list was empty or in an unexpected format');
      savePersisted(INDEX_KEY, { at: Date.now(), entries });
      setIndex(entries);
      setStatus(`${entries.length.toLocaleString()} headphones available.`);
    } catch (e) {
      setStatus(`Could not download the list (${e instanceof Error ? e.message : String(e)}). Check the internet connection, or import a parametric EQ text file.`);
    } finally {
      setBusy(false);
    }
  }, []);

  const refreshLegacyIndex = useRef(false);
  useEffect(() => {
    // A cached v1 entry may already have a truncated path. Fetch the source list again.
    if (!index && !refreshLegacyIndex.current && loadPersisted(LEGACY_INDEX_KEY, null)) {
      refreshLegacyIndex.current = true;
      void loadIndex();
    }
  }, [index, loadIndex]);

  const pick = async (e: AutoEqEntry) => {
    setBusy(true);
    setStatus(`Loading ${e.name}…`);
    try {
      const r = await fetch(parametricUrl(e));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { bands, preampDb } = parseParametricEq(await r.text());
      if (!bands.length) throw new Error('no filters in the file');
      applyCorrection(`${e.name} (${e.source})`, bands, preampDb);
      setStatus(`${e.name} loaded: ${bands.length} bands, pre-amp ${preampDb.toFixed(1)} dB. Fine-tune it in Equalizer.`);
    } catch (err) {
      setStatus(`Could not load ${e.name} (${err instanceof Error ? err.message : String(err)}).`);
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (f: File) => {
    try {
      const { bands, preampDb } = parseParametricEq(await f.text());
      if (!bands.length) return setStatus('No supported parametric filters found. Expected Equalizer APO style lines such as “Filter 1: ON PK Fc 105 Hz Gain 6 dB Q 0.7”.');
      const name = f.name.replace(/\s*ParametricEQ\.(txt|eq|apo)$/i, '').replace(/\.(txt|eq|apo)$/i, '');
      applyCorrection(name, bands, preampDb);
      setStatus(`${name} imported: ${Math.min(bands.length, 10)} of ${bands.length} filters applied, pre-amp ${preampDb.toFixed(1)} dB.`);
    } catch (e) {
      setStatus(`Could not read that correction file (${e instanceof Error ? e.message : String(e)}).`);
    }
  };

  const results = useMemo(() => {
    if (!index) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return index.filter((e) => words.every((w) => e.name.toLowerCase().includes(w))).slice(0, 60);
  }, [index, query]);

  return (
    <section className="card listening__corr">
      <header className="card__head">
        <span className="eyebrow">Headphone & speaker correction</span>
        <span className="spacer" />
        <button type="button" className="btn btn--small" onClick={() => fileRef.current?.click()}>
          Import measured EQ
        </button>
        <input ref={fileRef} type="file" accept=".txt,.eq,.apo,text/plain" hidden onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
      </header>
      <p className="muted small">
        Search AutoEq’s measured headphone profiles, or import a parametric correction exported from a measurement tool such as Room EQ Wizard or Equalizer APO. VELIQ applies it in the Equalizer, where you can inspect and adjust each filter. Measurement position, fit and your individual device affect the result, so treat correction as a starting point.
      </p>
      {eq.preset?.startsWith('autoeq:') && <p className="small">Active: {eq.presetName}</p>}
      {index ? (
        <>
          <input className="listening__search" placeholder="Search measured headphones, e.g. HD 650 or AirPods Pro" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search measured headphones" />
          <ul className="listening__results">
            {results.map((e) => (
              <li key={e.path}>
                <button type="button" disabled={busy} onClick={() => void pick(e)}>
                  <span>{e.name}</span>
                  <span className="muted small">{e.source}</span>
                </button>
              </li>
            ))}
            {query && results.length === 0 && <li className="muted small">No match. Try fewer words.</li>}
          </ul>
        </>
      ) : (
        <button type="button" className="btn" disabled={busy} onClick={() => void loadIndex()}>
          Download the headphone list
        </button>
      )}
      {status && <p className="small muted">{status}</p>}
      <p className="small muted">AutoEq data by Jaakko Pasanen (MIT licence) is downloaded from GitHub when you search. Imported speaker/room files must contain Equalizer APO style parametric filters; FIR impulse responses are not supported here.</p>
    </section>
  );
}

function CrossfeedCard() {
  const locked = useBitPerfectLocked();
  const crossfeed = useEngineStore((s) => s.crossfeed);
  const setCrossfeed = useEngineStore((s) => s.setCrossfeed);
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">Crossfeed</span>
      </header>
      <span title={locked ? LOCKED_HINT : undefined}>
        <PresetSelector label="Crossfeed" value={crossfeed} options={CROSSFEED_LEVELS} onChange={setCrossfeed} disabled={locked} />
      </span>
      <p className="muted small">
        On headphones, sounds panned to one side reach only one ear, which speakers never do. Crossfeed lets each ear hear a little of the other channel, low-passed and slightly
        delayed, as from speakers (Bauer/bs2b design). Easier on long sessions with older stereo mixes. Off passes the signal untouched.
      </p>
    </section>
  );
}

function LoudnessCard() {
  const locked = useBitPerfectLocked();
  const loudness = useEngineStore((s) => s.loudness);
  const setLoudness = useEngineStore((s) => s.setLoudness);
  const volumeDb = useEngineStore((s) => s.volumeDb);
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">Loudness compensation</span>
        <span className="spacer" />
        <span title={locked ? LOCKED_HINT : undefined}>
          <OnOff label="Loudness compensation" value={loudness.enabled} onChange={(v) => setLoudness({ enabled: v })} disabled={locked} />
        </span>
      </header>
      <div className="listening__ref">
        <span className="muted small">0 dB on the knob ≈</span>
        <PresetSelector label="Reference level" value={loudness.refPhon} options={REF_OPTIONS} onChange={(v) => setLoudness({ refPhon: v })} disabled={!loudness.enabled} />
      </div>
      <p className="mono small">
        {loudness.enabled
          ? volumeDb >= -0.5
            ? 'At the reference level: nothing added.'
            : `Volume ${volumeDb.toFixed(1)} dB → bass +${loudness.bassDb.toFixed(1)} dB, treble +${loudness.trebleDb.toFixed(1)} dB`
          : 'Off.'}
      </p>
      <p className="muted small">
        As you turn down, your ears lose bass (and a little of the extreme treble) faster than midrange: the ISO 226 equal-loudness contours. This adds back exactly what is lost at
        the current volume, so music keeps its balance when quiet. The boost is made with the volume, not added to the samples, so it never causes clipping.
      </p>
    </section>
  );
}

function ProfilesCard() {
  const perDevice = useEngineStore((s) => s.perDevice);
  const setPerDevice = useEngineStore((s) => s.setPerDevice);
  const profiles = useEngineStore((s) => s.profiles);
  const deviceKey = useEngineStore((s) => s.deviceKey);
  const forget = useEngineStore((s) => s.forgetProfile);
  const setSub = useUiStore((s) => s.setSubTab);
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">Per-device profiles</span>
        <span className="spacer" />
        <OnOff label="Remember per device" value={perDevice} onChange={setPerDevice} />
      </header>
      <p className="muted small">EQ and crossfeed are remembered for each output and switch automatically, e.g. correction and crossfeed on headphones, flat on speakers.</p>
      <ul className="listening__profiles">
        {Object.entries(profiles).map(([k, p]) => (
          <li key={k} className={k === deviceKey ? 'is-current' : undefined}>
            <span>
              {k}
              {k === deviceKey && <span className="muted small"> · playing</span>}
            </span>
            <span className="muted small">
              {p.eq.enabled && p.eq.bands.length ? p.eq.presetName ?? `${p.eq.bands.length} bands` : 'EQ flat'} · crossfeed {CROSSFEED_LEVELS[p.crossfeed]?.label.toLowerCase()}
            </span>
            <button type="button" className="btn btn--small" onClick={() => forget(k)} title="Forget this device's settings">
              Forget
            </button>
          </li>
        ))}
        {Object.keys(profiles).length === 0 && <li className="muted small">No profiles yet: they are saved as you adjust the EQ on each output.</li>}
      </ul>
      <button type="button" className="btn btn--small" onClick={() => setSub('sound', 'eq')}>
        Open Equalizer
      </button>
    </section>
  );
}
